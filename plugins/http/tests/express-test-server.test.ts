/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { CdiDeploymentError } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { describe, expect, it } from 'vitest';
import { type ExpressMiddleware, requireRequestScope } from '../src/index';
import { createExpressTestServer, type ExpressTestAppLike } from '../src/testing';
import { OrderCatalogService, RequestAuditTracker } from './fixtures/http-testing-fixtures';

type ExpressRouteHandler = (request: IncomingMessage, response: ServerResponse) => void;

interface StructuralExpressApp extends ExpressTestAppLike<IncomingMessage, ServerResponse> {
  get(path: string, handler: ExpressRouteHandler): StructuralExpressApp;
}

function createStructuralExpressApp(): StructuralExpressApp {
  const middlewares: Array<ExpressMiddleware<IncomingMessage, ServerResponse>> = [];
  const routes = new Map<string, ExpressRouteHandler>();

  const app = ((request: IncomingMessage, response: ServerResponse): void => {
    let index = 0;
    const next = (error?: unknown): void => {
      if (error !== undefined && error !== null) {
        response.statusCode = 500;
        response.setHeader('content-type', 'text/plain; charset=utf-8');
        response.end(error instanceof Error ? error.message : String(error));
        return;
      }
      if (index < middlewares.length) {
        const current = middlewares[index];
        index += 1;
        current(request, response, next);
        return;
      }
      const routeKey = `${request.method ?? 'GET'} ${request.url ?? '/'}`;
      const handler = routes.get(routeKey);
      if (handler === undefined) {
        response.statusCode = 404;
        response.end('not-found');
        return;
      }
      handler(request, response);
    };
    next();
  }) as StructuralExpressApp;

  app.use = (middleware: ExpressMiddleware<IncomingMessage, ServerResponse>): StructuralExpressApp => {
    middlewares.push(middleware);
    return app;
  };

  app.get = (path: string, handler: ExpressRouteHandler): StructuralExpressApp => {
    routes.set(`GET ${path}`, handler);
    return app;
  };

  return app;
}

describe('@sateen/plugin-http/testing — createExpressTestServer', () => {
  it('mounts request-scope middleware on a callable Express app, binds ephemeral node:http, isolates requests, and disposes both server and deployment', async () => {
    RequestAuditTracker.disposedTraceIds = [];
    const deployment = await TestDeployment.create().addClasses(OrderCatalogService, RequestAuditTracker).boot();
    const catalog = deployment.get(OrderCatalogService);
    const app = createStructuralExpressApp();
    let capturedServer: { readonly listening: boolean } | undefined;

    {
      await using server = await createExpressTestServer(deployment, app, {
        extractExternals: req => ({
          traceId: String(req.headers['x-trace-id'] ?? 'express-anon')
        })
      });

      expect(server.app).toBe(app);
      expect(server.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(server.server.listening).toBe(true);
      capturedServer = server.server;

      server.app.get('/invoices', (req, res) => {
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
        tracker.record('express-route');
        const delayMs = req.headers['x-slow'] === 'true' ? 15 : 2;
        setTimeout(() => {
          const code = catalog.nextOrderCode('express');
          tracker.record(code);
          res.statusCode = 200;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ traceId: tracker.traceId, code, events: tracker.events }));
        }, delayMs);
      });

      const [slowRes, fastRes] = await Promise.all([
        server.fetch('/invoices', { headers: { 'x-trace-id': 'exp-slow', 'x-slow': 'true' } }),
        server.fetch('/invoices', { headers: { 'x-trace-id': 'exp-fast' } })
      ]);

      const slowBody = (await slowRes.json()) as {
        readonly traceId: string;
        readonly events: readonly string[];
      };
      const fastBody = (await fastRes.json()) as {
        readonly traceId: string;
        readonly events: readonly string[];
      };

      expect(slowBody.traceId).toBe('exp-slow');
      expect(slowBody.events[0]).toBe('exp-slow:express-route');
      expect(fastBody.traceId).toBe('exp-fast');
      expect(fastBody.events[0]).toBe('exp-fast:express-route');

      // Allow response 'finish'/'close' disposal microtasks to flush
      await new Promise<void>(resolve => setTimeout(resolve, 10));
      expect(RequestAuditTracker.disposedTraceIds).toContain('exp-slow');
      expect(RequestAuditTracker.disposedTraceIds).toContain('exp-fast');
    }

    expect(capturedServer?.listening).toBe(false);
    expect(catalog.disposed).toBe(true);
  });

  it('supports disposeDeployment: false, custom scopeName, idempotent dispose(), and validates root scope', async () => {
    const emptyDeployment = {
      scope: undefined,
      dispose: async () => undefined
    };
    await expect(createExpressTestServer(emptyDeployment, createStructuralExpressApp())).rejects.toThrowError(
      CdiDeploymentError
    );

    const deployment = await TestDeployment.create().addClasses(OrderCatalogService).boot();
    const catalog = deployment.get(OrderCatalogService);
    const app = createStructuralExpressApp();

    const server = await createExpressTestServer(deployment, app, {
      scopeName: 'http-tx',
      disposeDeployment: false
    });

    server.app.get('/scope-check', (req, res) => {
      const reqScope = requireRequestScope(req);
      res.statusCode = 200;
      res.end(reqScope.scopeName);
    });

    const response = await server.fetch('/scope-check');
    expect(await response.text()).toBe('http-tx');

    await server.dispose();
    await server.dispose();
    expect(server.server.listening).toBe(false);
    expect(catalog.disposed).toBe(false);

    await deployment.dispose();
    expect(catalog.disposed).toBe(true);
  });
});
