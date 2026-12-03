/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter as NodeEventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import {
  CdiDeploymentError,
  type CdiScopeExternals,
  type ContainerScope,
  createContainerScope,
  createNormalScopeProxy,
  Singleton
} from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { describe, expect, it } from 'vitest';
import {
  createExpressScopeMiddleware,
  createFetchScopeMiddleware,
  extractRootScope,
  type FastifyErrorHookHandler,
  type FastifyHookHandler,
  type FastifyInstanceLike,
  getRequestScope,
  registerFastifyRequestScope,
  registerGracefulShutdown,
  requireRequestScope,
  type ShutdownSignal,
  type SignalProcessLike,
  withExpressRequestScope,
  withFastifyRequestScope,
  withFetchRequestScope
} from '../src/index';
import { ScopedTraceBean } from './fixtures/http-fixtures';

interface HttpRequestExternals extends CdiScopeExternals<'request'> {
  readonly request: unknown;
  readonly requestId?: string;
  readonly tenantId?: string;
}

const REQUEST_CONTEXT_TOKEN = Symbol('RequestAuditContext');

class RequestAuditContext {
  public readonly entries: string[] = [];
  public initialized = false;
  public disposedCount = 0;

  public constructor(
    public readonly requestId: string,
    public readonly tenantId: string
  ) {}

  public record(step: string): void {
    this.entries.push(`${this.tenantId}:${this.requestId}:${step}`);
  }
}

function resolveRequestAuditContext(scope: ContainerScope<HttpRequestExternals>): RequestAuditContext {
  return scope.getOrCreate(
    REQUEST_CONTEXT_TOKEN,
    currentScope => {
      const instance = new RequestAuditContext(
        currentScope.externals.requestId ?? 'anonymous-req',
        currentScope.externals.tenantId ?? 'public'
      );
      currentScope.registerInit(() => {
        instance.initialized = true;
      });
      currentScope.registerDisposable(() => {
        instance.disposedCount += 1;
      });
      return instance;
    },
    'request'
  );
}

@Singleton()
class AmbientAuditService {
  public constructor(private readonly requestContextProxy: RequestAuditContext) {}

  public append(action: string): readonly string[] {
    this.requestContextProxy.record(action);
    return this.requestContextProxy.entries;
  }
}

class InMemoryHttpResponse extends NodeEventEmitter {
  public statusCode = 200;
  public body = '';

  public send(payload: string): void {
    this.body = payload;
    this.emit('finish');
    this.emit('close');
  }
}

class MinimalOnOnlyResponse {
  private readonly listeners = new Map<string, Array<() => void>>();

  public on(event: 'finish' | 'close', listener: () => void): this {
    const bucket = this.listeners.get(event) ?? [];
    bucket.push(listener);
    this.listeners.set(event, bucket);
    return this;
  }

  public trigger(event: 'finish' | 'close'): void {
    const bucket = this.listeners.get(event) ?? [];
    for (const listener of bucket) {
      listener();
    }
  }
}

type FakeFastifyReq = {
  readonly id: string;
  readonly headers: Readonly<Record<string, string>>;
};

type FakeFastifyReply = {
  statusCode: number;
};

class FakeFastifyServer implements FastifyInstanceLike<FakeFastifyReq, FakeFastifyReply> {
  private readonly onRequestHooks: Array<FastifyHookHandler<FakeFastifyReq, FakeFastifyReply>> = [];
  private readonly onResponseHooks: Array<FastifyHookHandler<FakeFastifyReq, FakeFastifyReply>> = [];
  private readonly onErrorHooks: Array<FastifyErrorHookHandler<FakeFastifyReq, FakeFastifyReply>> = [];

  public addHook(
    name: 'onRequest' | 'onResponse' | 'onError',
    hook:
      | FastifyHookHandler<FakeFastifyReq, FakeFastifyReply>
      | FastifyErrorHookHandler<FakeFastifyReq, FakeFastifyReply>
  ): this {
    if (name === 'onRequest') {
      this.onRequestHooks.push(hook as FastifyHookHandler<FakeFastifyReq, FakeFastifyReply>);
    } else if (name === 'onResponse') {
      this.onResponseHooks.push(hook as FastifyHookHandler<FakeFastifyReq, FakeFastifyReply>);
    } else {
      this.onErrorHooks.push(hook as FastifyErrorHookHandler<FakeFastifyReq, FakeFastifyReply>);
    }
    return this;
  }

  public async simulateRequest<ResultType>(
    request: FakeFastifyReq,
    reply: FakeFastifyReply,
    routeHandler: (req: FakeFastifyReq, rep: FakeFastifyReply) => Promise<ResultType> | ResultType
  ): Promise<ResultType> {
    let index = 0;
    const executeChain = (): Promise<ResultType> => {
      if (index < this.onRequestHooks.length) {
        const currentHook = this.onRequestHooks[index];
        index += 1;
        return new Promise<ResultType>((resolve, reject) => {
          currentHook(request, reply, (hookError?: unknown) => {
            if (hookError !== undefined && hookError !== null) {
              reject(hookError);
              return;
            }
            executeChain().then(resolve, reject);
          });
        });
      }
      return Promise.resolve().then(() => routeHandler(request, reply));
    };

    try {
      const outcome = await executeChain();
      await this.runResponseHooks(request, reply);
      return outcome;
    } catch (error) {
      for (const errorHook of this.onErrorHooks) {
        await new Promise<void>((resolve, reject) => {
          errorHook(request, reply, error, (err?: unknown) => {
            if (err !== undefined && err !== null) {
              reject(err);
            } else {
              resolve();
            }
          });
        });
      }
      await this.runResponseHooks(request, reply);
      throw error;
    }
  }

  private async runResponseHooks(request: FakeFastifyReq, reply: FakeFastifyReply): Promise<void> {
    for (const responseHook of this.onResponseHooks) {
      await new Promise<void>((resolve, reject) => {
        responseHook(request, reply, (err?: unknown) => {
          if (err !== undefined && err !== null) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
    }
  }
}

class InMemorySignalProcess implements SignalProcessLike {
  private readonly handlers = new Map<ShutdownSignal, Set<(signal: ShutdownSignal) => void>>();

  public on(event: ShutdownSignal, listener: (signal: ShutdownSignal) => void): this {
    const existing = this.handlers.get(event) ?? new Set<(signal: ShutdownSignal) => void>();
    existing.add(listener);
    this.handlers.set(event, existing);
    return this;
  }

  public off(event: ShutdownSignal, listener: (signal: ShutdownSignal) => void): this {
    this.handlers.get(event)?.delete(listener);
    return this;
  }

  public emitSignal(signal: ShutdownSignal): void {
    const listeners = [...(this.handlers.get(signal) ?? [])];
    for (const listener of listeners) {
      listener(signal);
    }
  }

  public listenerCount(signal: ShutdownSignal): number {
    return this.handlers.get(signal)?.size ?? 0;
  }
}

class LegacyRemoveListenerProcess implements SignalProcessLike {
  private readonly handlers = new Map<ShutdownSignal, Set<(signal: ShutdownSignal) => void>>();

  public on(event: ShutdownSignal, listener: (signal: ShutdownSignal) => void): this {
    const existing = this.handlers.get(event) ?? new Set<(signal: ShutdownSignal) => void>();
    existing.add(listener);
    this.handlers.set(event, existing);
    return this;
  }

  public removeListener(event: ShutdownSignal, listener: (signal: ShutdownSignal) => void): this {
    this.handlers.get(event)?.delete(listener);
    return this;
  }

  public listenerCount(signal: ShutdownSignal): number {
    return this.handlers.get(signal)?.size ?? 0;
  }
}

describe('@sateen/plugin-http', () => {
  describe('extractRootScope and request scope WeakMap accessors', () => {
    it('extracts a ContainerScope from direct scopes and container facades and rejects empty scope handles', () => {
      const rootScope = createContainerScope();
      expect(extractRootScope(rootScope)).toBe(rootScope);
      expect(extractRootScope({ scope: rootScope })).toBe(rootScope);

      expect(() => extractRootScope({ scope: undefined })).toThrowError(CdiDeploymentError);
    });

    it('returns undefined from getRequestScope and throws SCOPE_NOT_ACTIVE from requireRequestScope when unbound', () => {
      const untrackedRequest = { url: '/health' };
      expect(getRequestScope(untrackedRequest)).toBeUndefined();
      expect(() => requireRequestScope(untrackedRequest)).toThrowError(CdiDeploymentError);
    });
  });

  describe('Web Standards Fetch request scope adapters', () => {
    it('isolates concurrent Fetch requests, wires CdiScopeExternals, resolves ambient proxies, and disposes on completion or failure', async () => {
      const rootScope = createContainerScope<Record<string, unknown>>();
      const requestProxy = createNormalScopeProxy<RequestAuditContext, ContainerScope<HttpRequestExternals>>(
        'request',
        'RequestAuditContext',
        activeScope => resolveRequestAuditContext(activeScope),
        undefined,
        RequestAuditContext
      );
      const ambientAudit = new AmbientAuditService(requestProxy);
      const capturedContexts: RequestAuditContext[] = [];

      const containerHandle = {
        scope: rootScope,
        dispose: () => rootScope.dispose()
      };

      const fetchHandler = withFetchRequestScope(
        containerHandle,
        async (reqScope, request, env: { readonly region: string }) => {
          expect(requireRequestScope(request)).toBe(reqScope);
          const ctx = resolveRequestAuditContext(reqScope);
          capturedContexts.push(ctx);
          expect(ctx.initialized).toBe(true);
          ambientAudit.append('start');
          await new Promise<void>(resolve => setTimeout(resolve, request.headers.get('x-delay') === 'slow' ? 15 : 2));
          const entries = ambientAudit.append(`done-${env.region}`);
          if (request.headers.get('x-fail') === 'true') {
            throw new Error('simulated fetch route failure');
          }
          return new Response(JSON.stringify({ entries, url: (reqScope.externals.request as Request).url }), {
            status: 200
          });
        },
        {
          extractExternals: async request => ({
            requestId: request.headers.get('x-request-id') ?? 'missing',
            tenantId: request.headers.get('x-tenant-id') ?? 'default'
          })
        }
      );

      const [slowRes, fastRes] = await Promise.all([
        fetchHandler(
          new Request('https://api.example.test/orders', {
            headers: { 'x-request-id': 'req-1', 'x-tenant-id': 'alpha', 'x-delay': 'slow' }
          }),
          { region: 'us-east' }
        ),
        fetchHandler(
          new Request('https://api.example.test/orders', {
            headers: { 'x-request-id': 'req-2', 'x-tenant-id': 'beta', 'x-delay': 'fast' }
          }),
          { region: 'eu-west' }
        )
      ]);

      const slowBody = (await slowRes.json()) as { readonly entries: readonly string[]; readonly url: string };
      const fastBody = (await fastRes.json()) as { readonly entries: readonly string[]; readonly url: string };

      expect(slowBody.entries).toEqual(['alpha:req-1:start', 'alpha:req-1:done-us-east']);
      expect(fastBody.entries).toEqual(['beta:req-2:start', 'beta:req-2:done-eu-west']);
      expect(slowBody.url).toBe('https://api.example.test/orders');
      expect(capturedContexts[0]?.disposedCount).toBe(1);
      expect(capturedContexts[1]?.disposedCount).toBe(1);

      await expect(
        fetchHandler(
          new Request('https://api.example.test/fail', {
            headers: { 'x-request-id': 'req-3', 'x-tenant-id': 'gamma', 'x-fail': 'true' }
          }),
          { region: 'us-west' }
        )
      ).rejects.toThrow('simulated fetch route failure');
      expect(capturedContexts[2]?.disposedCount).toBe(1);
    });

    it('supports Hono-compatible Fetch middleware with default options and TestDeployment archives', async () => {
      ScopedTraceBean.disposedIds = [];
      await using deployment = await TestDeployment.create().addClasses(ScopedTraceBean).boot();

      const middleware = createFetchScopeMiddleware(deployment);
      const rawRequest = new Request('https://edge.example.test/cards');
      const honoContext = {
        req: { raw: rawRequest }
      };

      const response = await middleware(honoContext, async () => {
        const activeFromCtx = requireRequestScope(honoContext);
        const activeFromReq = requireRequestScope(rawRequest);
        expect(activeFromCtx).toBe(activeFromReq);
        const bean = activeFromCtx.getOrCreate(
          'trace',
          scope => {
            const created = new ScopedTraceBean();
            created.traceId = 'hono-req-1';
            scope.registerInit(() => created.initialize());
            scope.registerDisposable(() => created.cleanup());
            return created;
          },
          'request'
        );
        expect(bean.ready).toBe(true);
        return new Response(bean.traceId, { status: 201 });
      });

      expect(response?.status).toBe(201);
      expect(await response?.text()).toBe('hono-req-1');
      expect(ScopedTraceBean.disposedIds).toEqual(['hono-req-1']);

      const defaultFetch = withFetchRequestScope(
        deployment,
        (reqScope, req) => new Response(req.url, { status: reqScope.scopeName === 'request' ? 200 : 500 })
      );
      const defaultFetchRes = await defaultFetch(new Request('https://edge.example.test/default'));
      expect(defaultFetchRes.status).toBe(200);

      const customMiddleware = createFetchScopeMiddleware(deployment, {
        scopeName: 'edge-request',
        extractExternals: req => ({ tenantId: req.headers.get('x-edge-tenant') ?? 'none' })
      });
      const customRaw = new Request('https://edge.example.test/custom', {
        headers: { 'x-edge-tenant': 'mythic' }
      });
      await customMiddleware({ req: { raw: customRaw } }, async () => {
        const edgeScope = requireRequestScope<{ readonly tenantId: string }>(customRaw);
        expect(edgeScope.scopeName).toBe('edge-request');
        expect(edgeScope.externals.tenantId).toBe('mythic');
        return undefined;
      });
    });
  });

  describe('Fastify lifecycle hooks and route wrappers', () => {
    it('propagates request scopes across Fastify onRequest hooks, route handlers, onError, and onResponse disposal', async () => {
      const rootScope = createContainerScope<Record<string, unknown>>();
      const server = new FakeFastifyServer();
      const disposedContexts: RequestAuditContext[] = [];

      registerFastifyRequestScope(server, rootScope, {
        extractExternals: req => ({
          requestId: req.id,
          tenantId: req.headers['x-tenant'] ?? 'public'
        })
      });

      const okResult = await server.simulateRequest(
        { id: 'f-1', headers: { 'x-tenant': 'guild' } },
        { statusCode: 200 },
        async req => {
          const reqScope = requireRequestScope<HttpRequestExternals>(req);
          const ctx = resolveRequestAuditContext(reqScope);
          disposedContexts.push(ctx);
          await Promise.resolve();
          ctx.record('handled');
          return ctx.entries;
        }
      );

      expect(okResult).toEqual(['guild:f-1:handled']);
      expect(disposedContexts[0]?.disposedCount).toBe(1);

      await expect(
        server.simulateRequest({ id: 'f-2', headers: { 'x-tenant': 'guild' } }, { statusCode: 500 }, async req => {
          const reqScope = requireRequestScope<HttpRequestExternals>(req);
          const ctx = resolveRequestAuditContext(reqScope);
          disposedContexts.push(ctx);
          throw new Error('fastify route boom');
        })
      ).rejects.toThrow('fastify route boom');
      expect(disposedContexts[1]?.disposedCount).toBe(1);
    });

    it('supports async extractExternals in Fastify hooks, forwards extractor rejections, and wraps individual routes', async () => {
      const rootScope = createContainerScope<Record<string, unknown>>();
      const server = new FakeFastifyServer();

      registerFastifyRequestScope(server, rootScope, {
        extractExternals: async req => {
          await Promise.resolve();
          if (req.headers['x-reject-auth'] === 'true') {
            throw new Error('invalid auth token');
          }
          return { requestId: req.id, tenantId: 'verified' };
        }
      });

      const routeOutput = await server.simulateRequest({ id: 'f-async', headers: {} }, { statusCode: 200 }, req => {
        const reqScope = requireRequestScope<HttpRequestExternals>(req);
        return resolveRequestAuditContext(reqScope).tenantId;
      });
      expect(routeOutput).toBe('verified');

      await expect(
        server.simulateRequest({ id: 'f-bad', headers: { 'x-reject-auth': 'true' } }, { statusCode: 401 }, () => 'nope')
      ).rejects.toThrow('invalid auth token');

      const defaultServer = new FakeFastifyServer();
      registerFastifyRequestScope(defaultServer, rootScope);
      const defaultId = await defaultServer.simulateRequest(
        { id: 'f-default', headers: {} },
        { statusCode: 200 },
        req => requireRequestScope<{ readonly request: FakeFastifyReq }>(req).externals.request.id
      );
      expect(defaultId).toBe('f-default');

      const wrappedRoute = withFastifyRequestScope(
        rootScope,
        async (reqScope, req: FakeFastifyReq, reply: FakeFastifyReply) => {
          reply.statusCode = 202;
          expect(getRequestScope(req)).toBe(reqScope);
          return resolveRequestAuditContext(reqScope).requestId;
        },
        {
          extractExternals: req => ({ requestId: req.id })
        }
      );

      const replyState: FakeFastifyReply = { statusCode: 200 };
      expect(await wrappedRoute({ id: 'route-wrapped', headers: {} }, replyState)).toBe('route-wrapped');
      expect(replyState.statusCode).toBe(202);

      const defaultWrappedRoute = withFastifyRequestScope(rootScope, (reqScope, req: FakeFastifyReq) => {
        expect(reqScope.externals.request).toBe(req);
        return req.id;
      });
      expect(await defaultWrappedRoute({ id: 'route-default', headers: {} }, replyState)).toBe('route-default');
    });
  });

  describe('Express middleware and route handler wrappers', () => {
    it('binds request scopes across Express middleware chains and disposes idempotently when response finishes or closes', async () => {
      const rootScope = createContainerScope<Record<string, unknown>>();
      const capturedContexts: RequestAuditContext[] = [];

      const middleware = createExpressScopeMiddleware<
        { readonly path: string },
        InMemoryHttpResponse,
        Omit<HttpRequestExternals, 'request'>
      >(rootScope, {
        extractExternals: req => ({ requestId: `exp-${req.path}`, tenantId: 'web' })
      });

      const req = { path: '/decks' };
      const res = new InMemoryHttpResponse();

      await new Promise<void>((resolve, reject) => {
        middleware(req, res, err => {
          if (err !== undefined) {
            reject(err);
            return;
          }
          const reqScope = requireRequestScope<HttpRequestExternals>(req);
          const ctx = resolveRequestAuditContext(reqScope);
          capturedContexts.push(ctx);
          setTimeout(() => {
            ctx.record('controller');
            res.send('ok');
            resolve();
          }, 5);
        });
      });

      expect(res.body).toBe('ok');
      expect(capturedContexts[0]?.entries).toEqual(['web:exp-/decks:controller']);
      expect(capturedContexts[0]?.disposedCount).toBe(1);
    });

    it('supports async Express extractExternals, MinimalOnOnlyResponse listeners, and withExpressRequestScope error forwarding', async () => {
      const rootScope = createContainerScope<Record<string, unknown>>();
      let disposedMinimal = 0;

      const asyncMiddleware = createExpressScopeMiddleware<
        { readonly token?: string },
        MinimalOnOnlyResponse,
        { readonly tenantId: string }
      >(rootScope, {
        extractExternals: async req => {
          await Promise.resolve();
          if (req.token === 'expired') {
            throw new Error('session expired');
          }
          return { tenantId: req.token ?? 'guest' };
        }
      });

      const okReq = { token: 'pro-member' };
      const minimalRes = new MinimalOnOnlyResponse();
      await new Promise<void>((resolve, reject) => {
        asyncMiddleware(okReq, minimalRes, err => {
          if (err !== undefined) {
            reject(err);
            return;
          }
          const scope = requireRequestScope<{ readonly tenantId: string }>(okReq);
          expect(scope.externals.tenantId).toBe('pro-member');
          scope.registerDisposable(() => {
            disposedMinimal += 1;
          });
          minimalRes.trigger('close');
          minimalRes.trigger('finish');
          resolve();
        });
      });
      expect(disposedMinimal).toBe(1);

      const badReq = { token: 'expired' };
      const forwardedMiddlewareErr = await new Promise<unknown>(resolve => {
        asyncMiddleware(badReq, new MinimalOnOnlyResponse(), err => resolve(err));
      });
      expect((forwardedMiddlewareErr as Error).message).toBe('session expired');

      const defaultMiddleware = createExpressScopeMiddleware<{ readonly url: string }, InMemoryHttpResponse>(rootScope);
      const defaultReq = { url: '/ping' };
      const defaultRes = new InMemoryHttpResponse();
      defaultMiddleware(defaultReq, defaultRes, () => {
        expect(requireRequestScope(defaultReq).scopeName).toBe('request');
        defaultRes.send('pong');
      });

      let routeDisposed = 0;
      const routeHandler = withExpressRequestScope(
        rootScope,
        async (reqScope, req: { readonly fail: boolean }, res: InMemoryHttpResponse) => {
          reqScope.registerDisposable(() => {
            routeDisposed += 1;
          });
          if (req.fail) {
            throw new Error('express route failure');
          }
          res.send('success');
        }
      );

      const passErrors: unknown[] = [];
      const okExpressRes = new InMemoryHttpResponse();
      await routeHandler({ fail: false }, okExpressRes, err => passErrors.push(err));
      expect(passErrors).toEqual([]);
      expect(okExpressRes.body).toBe('success');
      expect(routeDisposed).toBe(1);

      const failErrors: unknown[] = [];
      await routeHandler({ fail: true }, new InMemoryHttpResponse(), err => failErrors.push(err));
      expect(failErrors).toHaveLength(1);
      expect((failErrors[0] as Error).message).toBe('express route failure');
      expect(routeDisposed).toBe(2);

      const customRoute = withExpressRequestScope<
        Record<string, unknown>,
        Record<string, never>,
        { readonly user: string },
        InMemoryHttpResponse,
        { readonly tenantId: string }
      >(
        rootScope,
        (reqScope, _req, res) => {
          res.send(reqScope.externals.tenantId);
        },
        {
          extractExternals: req => ({ tenantId: req.user })
        }
      );
      const customRes = new InMemoryHttpResponse();
      await customRoute({ user: 'alice' }, customRes, () => undefined);
      expect(customRes.body).toBe('alice');
    });
  });

  describe('registerGracefulShutdown', () => {
    it('disposes container once across SIGTERM and SIGINT when passed a process emitter directly', async () => {
      let disposeCalls = 0;
      const fakeProcess = new InMemorySignalProcess();
      const container = {
        async dispose(): Promise<void> {
          disposeCalls += 1;
          await Promise.resolve();
        }
      };

      const handle = registerGracefulShutdown(container, fakeProcess);
      expect(handle.disposal).toBeUndefined();
      expect(fakeProcess.listenerCount('SIGTERM')).toBe(1);
      expect(fakeProcess.listenerCount('SIGINT')).toBe(1);

      fakeProcess.emitSignal('SIGTERM');
      fakeProcess.emitSignal('SIGINT');

      await handle.disposal;
      expect(disposeCalls).toBe(1);
      expect(fakeProcess.listenerCount('SIGTERM')).toBe(0);
      expect(fakeProcess.listenerCount('SIGINT')).toBe(0);
    });

    it('invokes onDisposed and onError callbacks, supports removeListener fallbacks, and detaches cleanly on unregister', async () => {
      const completedSignals: ShutdownSignal[] = [];
      const proc1 = new InMemorySignalProcess();
      const handle1 = registerGracefulShutdown(
        {
          dispose: async () => undefined
        },
        {
          process: proc1,
          signals: ['SIGTERM'],
          onDisposed: signal => completedSignals.push(signal)
        }
      );

      proc1.emitSignal('SIGTERM');
      await handle1.disposal;
      expect(completedSignals).toEqual(['SIGTERM']);

      const capturedErrors: Array<{ readonly err: unknown; readonly sig: ShutdownSignal }> = [];
      const proc2 = new InMemorySignalProcess();
      const handle2 = registerGracefulShutdown(
        {
          dispose: async () => {
            throw new Error('shutdown failure');
          }
        },
        {
          process: proc2,
          onError: (err, sig) => capturedErrors.push({ err, sig })
        }
      );

      proc2.emitSignal('SIGINT');
      await handle2.disposal;
      expect(capturedErrors).toHaveLength(1);
      expect((capturedErrors[0]?.err as Error).message).toBe('shutdown failure');
      expect(capturedErrors[0]?.sig).toBe('SIGINT');

      const legacyProc = new LegacyRemoveListenerProcess();
      const legacyHandle = registerGracefulShutdown({ dispose: async () => undefined }, legacyProc);
      expect(legacyProc.listenerCount('SIGTERM')).toBe(1);
      legacyHandle.unregister();
      legacyHandle.unregister();
      expect(legacyProc.listenerCount('SIGTERM')).toBe(0);

      const defaultProcessHandle = registerGracefulShutdown({ dispose: async () => undefined });
      defaultProcessHandle.unregister();

      const retainedListeners: Array<(signal: ShutdownSignal) => void> = [];
      let stickyDisposeCount = 0;
      const stickyProcess: SignalProcessLike = {
        on(_event, listener) {
          retainedListeners.push(listener);
        }
      };
      const stickyHandle = registerGracefulShutdown(
        {
          dispose: async () => {
            stickyDisposeCount += 1;
          }
        },
        stickyProcess
      );
      retainedListeners[0]?.('SIGTERM');
      retainedListeners[0]?.('SIGTERM');
      await stickyHandle.disposal;
      expect(stickyDisposeCount).toBe(1);
    });
  });

  describe('CommonJS dual-package smoke compatibility', () => {
    it('loads the built CommonJS entrypoint cleanly when present', async () => {
      const fs = await import('node:fs');
      const path = await import('node:path');
      const cjsPath = path.resolve(import.meta.dirname, '../dist/index.cjs');
      if (fs.existsSync(cjsPath)) {
        const cjsRequire = createRequire(import.meta.url);
        const loaded = cjsRequire(cjsPath) as typeof import('../src/index');
        expect(typeof loaded.withFetchRequestScope).toBe('function');
        expect(typeof loaded.registerGracefulShutdown).toBe('function');
      }
    });
  });
});
