/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CdiDeploymentError, createContainerScope } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { describe, expect, it } from 'vitest';
import { type FastifyErrorHookHandler, type FastifyHookHandler, requireRequestScope } from '../src/index';
import {
  createFastifyTestServer,
  type FastifyInjectOptions,
  type FastifyListenOptions,
  type FastifyTestInstanceLike
} from '../src/testing';
import { OrderCatalogService, RequestAuditTracker } from './fixtures/http-testing-fixtures';

type TestFastifyRequest = {
  readonly id: string;
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
};

type TestFastifyReply = {
  statusCode: number;
};

type TestFastifyInjectResult = {
  readonly statusCode: number;
  readonly body: string;
};

type TestFastifyRoute = (req: TestFastifyRequest, reply: TestFastifyReply) => Promise<string> | string;

class StructuralFastifyApp implements FastifyTestInstanceLike<TestFastifyRequest, TestFastifyReply> {
  private readonly onRequestHooks: Array<FastifyHookHandler<TestFastifyRequest, TestFastifyReply>> = [];
  private readonly onResponseHooks: Array<FastifyHookHandler<TestFastifyRequest, TestFastifyReply>> = [];
  private readonly onErrorHooks: Array<FastifyErrorHookHandler<TestFastifyRequest, TestFastifyReply>> = [];
  private readonly routes = new Map<string, TestFastifyRoute>();
  private httpServer: Server | undefined;
  private requestCounter = 0;
  public closedCount = 0;
  public closeError: Error | undefined;

  public get(path: string, handler: TestFastifyRoute): this {
    this.routes.set(`GET ${path}`, handler);
    return this;
  }

  public addHook(
    name: 'onRequest' | 'onResponse' | 'onError',
    hook:
      | FastifyHookHandler<TestFastifyRequest, TestFastifyReply>
      | FastifyErrorHookHandler<TestFastifyRequest, TestFastifyReply>
  ): this {
    if (name === 'onRequest') {
      this.onRequestHooks.push(hook as FastifyHookHandler<TestFastifyRequest, TestFastifyReply>);
    } else if (name === 'onResponse') {
      this.onResponseHooks.push(hook as FastifyHookHandler<TestFastifyRequest, TestFastifyReply>);
    } else {
      this.onErrorHooks.push(hook as FastifyErrorHookHandler<TestFastifyRequest, TestFastifyReply>);
    }
    return this;
  }

  public async inject(options: string | FastifyInjectOptions): Promise<TestFastifyInjectResult> {
    const normalized: FastifyInjectOptions = typeof options === 'string' ? { url: options } : options;
    const method = normalized.method ?? 'GET';
    const headers: Record<string, string | undefined> = {};
    if (normalized.headers !== undefined) {
      for (const [key, value] of Object.entries(normalized.headers)) {
        headers[key.toLowerCase()] = typeof value === 'string' || value === undefined ? value : value.join(', ');
      }
    }
    this.requestCounter += 1;
    const request: TestFastifyRequest = {
      id: `req-${this.requestCounter}`,
      url: normalized.url,
      method,
      headers
    };
    const reply: TestFastifyReply = { statusCode: 200 };
    return this.dispatch(request, reply);
  }

  public async listen(options: FastifyListenOptions): Promise<string> {
    const server = createServer((req, res) => {
      const headers: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        headers[key.toLowerCase()] = typeof value === 'string' || value === undefined ? value : value.join(', ');
      }
      this.requestCounter += 1;
      const request: TestFastifyRequest = {
        id: `http-${this.requestCounter}`,
        url: req.url ?? '/',
        method: req.method ?? 'GET',
        headers
      };
      const reply: TestFastifyReply = { statusCode: 200 };
      void this.dispatch(request, reply).then(result => {
        res.statusCode = result.statusCode;
        res.setHeader('content-type', 'text/plain; charset=utf-8');
        res.end(result.body);
      });
    });
    this.httpServer = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port, options.host, () => resolve());
    });
    const address = server.address() as AddressInfo;
    return `http://${options.host}:${address.port}`;
  }

  public async close(): Promise<void> {
    this.closedCount += 1;
    if (this.httpServer !== undefined) {
      const target = this.httpServer;
      this.httpServer = undefined;
      await new Promise<void>(resolve => {
        target.close(() => resolve());
        target.closeAllConnections();
      });
    }
    if (this.closeError !== undefined) {
      throw this.closeError;
    }
  }

  private async dispatch(request: TestFastifyRequest, reply: TestFastifyReply): Promise<TestFastifyInjectResult> {
    const route = this.routes.get(`${request.method} ${request.url}`);
    let index = 0;
    const runNextHook = (): Promise<string> => {
      if (index < this.onRequestHooks.length) {
        const hook = this.onRequestHooks[index];
        index += 1;
        return new Promise<string>((resolve, reject) => {
          hook(request, reply, (error?: unknown) => {
            if (error !== undefined && error !== null) {
              reject(error);
              return;
            }
            runNextHook().then(resolve, reject);
          });
        });
      }
      if (route === undefined) {
        reply.statusCode = 404;
        return Promise.resolve('not-found');
      }
      return Promise.resolve().then(() => route(request, reply));
    };

    try {
      const body = await runNextHook();
      await this.runResponseHooks(request, reply);
      return { statusCode: reply.statusCode, body };
    } catch (error) {
      for (const hook of this.onErrorHooks) {
        await new Promise<void>(resolve => {
          hook(request, reply, error, () => resolve());
        });
      }
      await this.runResponseHooks(request, reply);
      return {
        statusCode: 500,
        body: error instanceof Error ? error.message : String(error)
      };
    }
  }

  private async runResponseHooks(request: TestFastifyRequest, reply: TestFastifyReply): Promise<void> {
    for (const hook of this.onResponseHooks) {
      await new Promise<void>(resolve => {
        hook(request, reply, () => resolve());
      });
    }
  }
}

describe('@sateen/plugin-http/testing — createFastifyTestServer', () => {
  it('registers request-scope hooks in inject mode, isolates requests, and closes both app and deployment via await using', async () => {
    RequestAuditTracker.disposedTraceIds = [];
    const deployment = await TestDeployment.create().addClasses(OrderCatalogService, RequestAuditTracker).boot();
    const catalog = deployment.get(OrderCatalogService);
    const app = new StructuralFastifyApp();

    {
      await using server = await createFastifyTestServer(deployment, app, {
        extractExternals: req => ({
          traceId: req.headers['x-trace-id'] ?? req.id
        })
      });

      expect(server.app).toBe(app);
      expect(server.baseUrl).toBeUndefined();
      expect(server.fetch).toBeUndefined();

      server.app.get('/orders', async req => {
        const reqScope = requireRequestScope<{ readonly traceId: string }>(req);
        const tracker = reqScope.getOrCreate(
          'audit-tracker',
          scope => {
            const created = new RequestAuditTracker();
            created.traceId = reqScope.externals.traceId;
            scope.registerInit(() => created.initialize());
            scope.registerDisposable(() => created.cleanup());
            return created;
          },
          'request'
        );
        await Promise.resolve();
        tracker.record('fastify-inject');
        return `${tracker.traceId}:${catalog.nextOrderCode('fastify')}`;
      });

      server.app.get('/fail', req => {
        const reqScope = requireRequestScope<{ readonly traceId: string }>(req);
        reqScope.registerDisposable(() => {
          RequestAuditTracker.disposedTraceIds.push(`failed:${reqScope.externals.traceId}`);
        });
        throw new Error('fastify failure');
      });

      const res1 = await server.app.inject({ url: '/orders', headers: { 'x-trace-id': 'f-1' } });
      const res2 = await server.app.inject({ url: '/orders', headers: { 'x-trace-id': 'f-2' } });
      const failRes = await server.app.inject({ url: '/fail', headers: { 'x-trace-id': 'f-err' } });

      expect(res1.statusCode).toBe(200);
      expect(res1.body).toBe('f-1:fastify-ORD-1');
      expect(res2.body).toBe('f-2:fastify-ORD-2');
      expect(failRes.statusCode).toBe(500);
      expect(failRes.body).toBe('fastify failure');
      expect(RequestAuditTracker.disposedTraceIds).toEqual(['f-1', 'f-2', 'failed:f-err']);
    }

    expect(app.closedCount).toBe(1);
    expect(catalog.disposed).toBe(true);
  });

  it('supports listen: true ephemeral loopback mode with baseUrl and fetch, and closes both app and deployment', async () => {
    RequestAuditTracker.disposedTraceIds = [];
    const deployment = await TestDeployment.create().addClasses(OrderCatalogService, RequestAuditTracker).boot();
    const catalog = deployment.get(OrderCatalogService);
    const app = new StructuralFastifyApp();

    app.get('/invoices', req => {
      const reqScope = requireRequestScope<{ readonly traceId: string }>(req);
      reqScope.registerDisposable(() => {
        RequestAuditTracker.disposedTraceIds.push(reqScope.externals.traceId);
      });
      return `invoice:${reqScope.externals.traceId}:${catalog.nextOrderCode('inv')}`;
    });

    {
      await using server = await createFastifyTestServer(deployment, app, {
        listen: true,
        extractExternals: req => ({
          traceId: req.headers['x-trace-id'] ?? 'listen-anon'
        })
      });

      expect(server.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(server.fetch).toBeDefined();

      const res = await server.fetch?.('/invoices', { headers: { 'x-trace-id': 'fl-1' } });
      expect(res?.status).toBe(200);
      expect(await res?.text()).toBe('invoice:fl-1:inv-ORD-1');
      expect(RequestAuditTracker.disposedTraceIds).toEqual(['fl-1']);
    }

    expect(app.closedCount).toBe(1);
    expect(catalog.disposed).toBe(true);
  });

  it('handles apps without listen/close, respects disposeDeployment: false, and safely reports close and dispose failures', async () => {
    const rootScope = createContainerScope();
    const minimalApp: FastifyTestInstanceLike = {
      addHook() {
        return minimalApp;
      }
    };

    await expect(createFastifyTestServer(rootScope, minimalApp, { listen: true })).rejects.toThrowError(
      CdiDeploymentError
    );

    let disposeCalls = 0;
    const trackedDeployment = {
      scope: rootScope,
      async dispose(): Promise<void> {
        disposeCalls += 1;
      }
    };

    const minimalServer = await createFastifyTestServer(trackedDeployment, minimalApp, {
      disposeDeployment: false
    });
    await minimalServer.dispose();
    await minimalServer.dispose();
    expect(disposeCalls).toBe(0);

    const closeFailApp = new StructuralFastifyApp();
    closeFailApp.closeError = new Error('app close failed');
    let disposedDespiteCloseFailure = false;
    const okDeployment = {
      scope: createContainerScope(),
      async dispose(): Promise<void> {
        disposedDespiteCloseFailure = true;
      }
    };
    const closeFailServer = await createFastifyTestServer(okDeployment, closeFailApp);
    await expect(closeFailServer.dispose()).rejects.toThrow('app close failed');
    expect(disposedDespiteCloseFailure).toBe(true);

    const disposeFailApp = new StructuralFastifyApp();
    const failingDeployment = {
      scope: createContainerScope(),
      async dispose(): Promise<void> {
        throw new Error('deployment dispose failed');
      }
    };
    const disposeFailServer = await createFastifyTestServer(failingDeployment, disposeFailApp);
    await expect(disposeFailServer.dispose()).rejects.toThrow('deployment dispose failed');
    expect(disposeFailApp.closedCount).toBe(1);

    const bothFailApp = new StructuralFastifyApp();
    bothFailApp.closeError = new Error('close boom');
    const bothFailDeployment = {
      scope: createContainerScope(),
      async dispose(): Promise<void> {
        throw new Error('dispose boom');
      }
    };
    const bothFailServer = await createFastifyTestServer(bothFailDeployment, bothFailApp);
    let caughtAggregate: unknown;
    try {
      await bothFailServer.dispose();
    } catch (error) {
      caughtAggregate = error;
    }
    expect(caughtAggregate).toBeInstanceOf(AggregateError);
    expect((caughtAggregate as AggregateError).errors).toHaveLength(2);
  });
});
