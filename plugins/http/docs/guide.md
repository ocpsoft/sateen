---
title: HTTP Server & Edge Integration Guide
group: Official Plugins
description: Zero-dependency Web Standards Fetch, Hono, Fastify, and Express request-scope adapters plus graceful SIGTERM/SIGINT container shutdown for @sateen/cdi.
---

# HTTP Server & Edge Integration (`@sateen/plugin-http`)

Every incoming HTTP request needs its own isolated CDI scope for per-request state (caller identity, request IDs, unit-of-work connections) and guaranteed `@PreDestroy()` cleanup when the response finishes or errors. `@sateen/plugin-http` bridges Web Standards Fetch, Hono, Fastify, and Express into `@sateen/cdi` child `'request'` scopes with zero runtime dependencies.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../README.md) &nbsp;·&nbsp; [Plugins Hub](../../../docs/plugins.md) &nbsp;·&nbsp; [Docs Hub](../../../docs/README.md)

---

## Quickstart

Install `@sateen/plugin-http` alongside `@sateen/cdi`:

```bash
pnpm add @sateen/cdi @sateen/plugin-http
```

Declare your per-request externals and a `@RequestScoped()` controller, then boot your generated container and wrap incoming requests with `withFetchRequestScope` and `registerGracefulShutdown`:

```ts
// src/order-controller.ts
import { type CdiScopeExternals, type Named, PreDestroy, RequestScoped, Singleton } from '@sateen/cdi';

export interface HttpRequestExternals extends CdiScopeExternals<'request'> {
  readonly request: Request;
  readonly requestId: Named<string, 'requestId'>;
}

@Singleton()
export class OrderRepository {
  public async save(sku: string, requestId: string): Promise<string> {
    return `order:${sku}:${requestId}`;
  }
}

@RequestScoped()
export class OrderController {
  public constructor(
    private readonly orders: OrderRepository,
    private readonly requestId: Named<string, 'requestId'>
  ) {}

  public async createOrder(body: { readonly sku: string }): Promise<Response> {
    const orderId = await this.orders.save(body.sku, this.requestId);
    return Response.json({ orderId, requestId: this.requestId }, { status: 201 });
  }

  @PreDestroy()
  public cleanup(): void {
    // Runs automatically after the HTTP response settles or throws
  }
}
```

```ts
// src/server.ts
import { registerGracefulShutdown, withFetchRequestScope } from '@sateen/plugin-http';
import { bootstrapAppContainer, resolveOrderController } from './.cdi/index.gen';

const container = await bootstrapAppContainer();
const shutdown = registerGracefulShutdown(container, {
  onDisposed: signal => console.log(`Sateen container disposed cleanly on ${signal}`)
});

export const fetchHandler = withFetchRequestScope(
  container,
  async (reqScope, request) => {
    const body = (await request.json()) as { readonly sku: string };
    return resolveOrderController(reqScope).createOrder(body);
  },
  {
    extractExternals: request => ({
      requestId: request.headers.get('x-request-id') ?? crypto.randomUUID()
    })
  }
);

// Explicit teardown when stopping the host server programmatically:
export async function stopServer(): Promise<void> {
  shutdown.unregister();
  await container.dispose();
}
```

---

## Core Patterns

### 1. Request-Scoped Beans & Typed Externals

Every HTTP adapter merges `{ request, ...(await extractExternals(request)) }` into a child `'request'` scope (`options.scopeName` defaults to `'request'`). Declare those values with `CdiScopeExternals<'request'>` so `@RequestScoped()` beans inject them with full compile-time validation.

```ts
export interface HttpRequestExternals extends CdiScopeExternals<'request'> {
  readonly request: Request;
  readonly requestId: Named<string, 'requestId'>;
}

@RequestScoped()
export class RequestAuditTrail {
  public constructor(private readonly requestId: Named<string, 'requestId'>) {}
}
```

<details>
<summary>Full runnable example (async externals extraction + ambient proxy injection)</summary>

```ts
import { type CdiScopeExternals, type Named, PreDestroy, RequestScoped, Singleton } from '@sateen/cdi';
import { withFetchRequestScope } from '@sateen/plugin-http';
import { bootstrapAppContainer, resolveInvoiceController } from './.cdi/index.gen';

export interface HttpRequestExternals extends CdiScopeExternals<'request'> {
  readonly request: Request;
  readonly tenantId: Named<string, 'tenantId'>;
}

@RequestScoped({ proxy: true })
export class TenantContext {
  public constructor(public readonly tenantId: Named<string, 'tenantId'>) {}

  @PreDestroy()
  public close(): void {
    // Disposed automatically when the request scope closes
  }
}

@Singleton()
export class AuditLogger {
  // Injects a normal-scope proxy that resolves the active request's TenantContext via AsyncLocalStorage
  public constructor(private readonly tenant: TenantContext) {}

  public record(action: string): string {
    return `[${this.tenant.tenantId}] ${action}`;
  }
}

@RequestScoped()
export class InvoiceController {
  public constructor(private readonly audit: AuditLogger) {}

  public async handle(): Promise<Response> {
    return Response.json({ entry: this.audit.record('invoice.viewed') });
  }
}

const container = await bootstrapAppContainer();

export const handler = withFetchRequestScope(
  container,
  async reqScope => resolveInvoiceController(reqScope).handle(),
  {
    extractExternals: async request => ({
      tenantId: request.headers.get('x-tenant-id') ?? 'public'
    })
  }
);
```

</details>

### 2. Web Standards Fetch, Edge & Hono

Use `withFetchRequestScope` for standalone `fetch(request, ...rest)` runtimes (Cloudflare Workers, Bun, Deno, Next.js Route Handlers) where your handler receives `(reqScope, request, ...rest)`. For middleware-based Fetch routers like Hono, mount `createFetchScopeMiddleware` and read the active scope with `requireRequestScope(c)` (attached to both `c` and `c.req.raw`).

```ts
app.use('*', createFetchScopeMiddleware(container, {
  extractExternals: req => ({ requestId: req.headers.get('x-request-id') ?? crypto.randomUUID() })
}));

app.post('/orders', async c => {
  const reqScope = requireRequestScope(c);
  return resolveOrderController(reqScope).createOrder(await c.req.json());
});
```

<details>
<summary>Full runnable example (Hono app + container boot and shutdown)</summary>

```ts
import { createFetchScopeMiddleware, registerGracefulShutdown, requireRequestScope } from '@sateen/plugin-http';
import { Hono } from 'hono';
import { bootstrapAppContainer, resolveOrderController } from './.cdi/index.gen';

const container = await bootstrapAppContainer();
registerGracefulShutdown(container);

const app = new Hono();

app.use(
  '*',
  createFetchScopeMiddleware(container, {
    extractExternals: req => ({
      requestId: req.headers.get('x-request-id') ?? crypto.randomUUID()
    })
  })
);

app.post('/orders', async c => {
  const reqScope = requireRequestScope(c);
  const body = await c.req.json<{ readonly sku: string }>();
  return resolveOrderController(reqScope).createOrder(body);
});

export default app;
```

</details>

### 3. Fastify Lifecycle Hooks & Route Wrappers

Call `registerFastifyRequestScope(fastify, container, options)` to open a `'request'` scope in `onRequest`, propagate ambient `AsyncLocalStorage` context via `runInScope`, and dispose deterministically in `onResponse` and `onError`. For isolated routes without global hooks, wrap individual handlers with `withFastifyRequestScope(container, (reqScope, request, reply) => ...)`.

```ts
registerFastifyRequestScope(fastify, container, {
  extractExternals: req => ({ requestId: String(req.id) })
});

fastify.get('/orders/:id', async req => {
  const reqScope = requireRequestScope(req);
  return resolveOrderController(reqScope).findById(req.params.id);
});
```

<details>
<summary>Full runnable example (Fastify hooks and per-route wrapper)</summary>

```ts
import {
  registerFastifyRequestScope,
  registerGracefulShutdown,
  requireRequestScope,
  withFastifyRequestScope
} from '@sateen/plugin-http';
import Fastify from 'fastify';
import { bootstrapAppContainer, resolveOrderController } from './.cdi/index.gen';

const container = await bootstrapAppContainer();
const fastify = Fastify();

registerFastifyRequestScope(fastify, container, {
  extractExternals: req => ({ requestId: req.id })
});

fastify.get<{ Params: { id: string } }>('/orders/:id', async req => {
  const reqScope = requireRequestScope(req);
  return resolveOrderController(reqScope).findById(req.params.id);
});

// Alternative: scope a single route without global hooks
fastify.post(
  '/health-check',
  withFastifyRequestScope(container, async (reqScope, _req, reply) => {
    const controller = resolveOrderController(reqScope);
    return reply.send(await controller.health());
  })
);

registerGracefulShutdown(container, {
  onDisposed: () => void fastify.close()
});

await fastify.listen({ port: 3000 });
```

</details>

### 4. Express Middleware & Route Wrappers

Mount `createExpressScopeMiddleware(container, options)` before your routes to bind each request to a `'request'` scope that disposes idempotently when the response emits `'finish'` or `'close'`. Alternatively, wrap async handlers with `withExpressRequestScope(container, async (reqScope, req, res, next) => ...)` so rejected promises dispose the scope first and forward errors cleanly to `next(err)`.

```ts
app.use(createExpressScopeMiddleware(container, {
  extractExternals: req => ({ requestId: req.header('x-request-id') ?? crypto.randomUUID() })
}));

app.post('/orders', withExpressRequestScope(container, async (reqScope, req, res) => {
  res.json(await resolveOrderController(reqScope).createOrder(req.body));
}));
```

<details>
<summary>Full runnable example (Express server with middleware and graceful shutdown)</summary>

```ts
import {
  createExpressScopeMiddleware,
  registerGracefulShutdown,
  requireRequestScope,
  withExpressRequestScope
} from '@sateen/plugin-http';
import express from 'express';
import { bootstrapAppContainer, resolveOrderController } from './.cdi/index.gen';

const container = await bootstrapAppContainer();
const app = express();
app.use(express.json());

// Option A: Global middleware attaching a request scope to every route
app.use(
  createExpressScopeMiddleware(container, {
    extractExternals: req => ({
      requestId: req.header('x-request-id') ?? crypto.randomUUID()
    })
  })
);

app.get('/orders/:id', async (req, res, next) => {
  try {
    const reqScope = requireRequestScope(req);
    res.json(await resolveOrderController(reqScope).findById(req.params.id));
  } catch (error) {
    next(error);
  }
});

// Option B: Per-route wrapper with automatic async error forwarding to next(error)
app.post(
  '/orders',
  withExpressRequestScope(container, async (reqScope, req, res) => {
    const receipt = await resolveOrderController(reqScope).createOrder(req.body);
    res.status(201).json(receipt);
  })
);

const server = app.listen(3000);
registerGracefulShutdown(container, {
  onDisposed: () => server.close()
});
```

</details>

### 5. Graceful Shutdown on `SIGTERM` & `SIGINT`

`registerGracefulShutdown(container, optionsOrProcess?)` attaches signal listeners once and coalesces duplicate `SIGTERM` / `SIGINT` deliveries into a single `await container.dispose()` call so database pools and telemetry exporters flush cleanly. Pass a custom `SignalProcessLike` emitter in tests to verify teardown without killing the test runner.

```ts
const shutdown = registerGracefulShutdown(container, {
  signals: ['SIGTERM', 'SIGINT'],
  onDisposed: signal => console.log(`Shutdown complete (${signal})`),
  onError: (err, signal) => console.error(`Shutdown failed on ${signal}`, err)
});
```

<details>
<summary>Full runnable example (awaiting disposal and detaching listeners cleanly)</summary>

```ts
import { registerGracefulShutdown, type ShutdownSignal, type SignalProcessLike } from '@sateen/plugin-http';
import { bootstrapAppContainer } from './.cdi/index.gen';

const container = await bootstrapAppContainer();

// Default wiring against globalThis.process for ['SIGTERM', 'SIGINT']:
const handle = registerGracefulShutdown(container, {
  onDisposed: (signal: ShutdownSignal) => {
    console.log(`Disposed container on ${signal}`);
  },
  onError: (error: unknown, signal: ShutdownSignal) => {
    console.error(`Error disposing container on ${signal}:`, error);
  }
});

// Inspect in-flight or settled disposal promise after a signal arrives:
if (handle.disposal !== undefined) {
  await handle.disposal;
}

// Or detach listeners manually (idempotent):
handle.unregister();

// You can also pass a SignalProcessLike emitter directly as the second argument:
const customEmitter: SignalProcessLike = process;
const directHandle = registerGracefulShutdown(container, customEmitter);
directHandle.unregister();
```

</details>

---

## Configuration & API Surface

All exports are available from `@sateen/plugin-http` (zero runtime dependencies, `"sideEffects": false`):

| Export | Signature / Shape | Default / Behavior |
| :--- | :--- | :--- |
| `withFetchRequestScope` | `(source, handler: (reqScope, request, ...rest) => ..., options?) => (request, ...rest) => Promise<ResponseType>` | Opens `rootScope.runScope(scopeName, { request, ...extra }, ...)`, attaches scope to `request`, disposes on settlement. |
| `createFetchScopeMiddleware` | `(source, options?) => (context, next) => Promise<ResultType>` | Opens `runScope` around `await next()`, attaches scope to both `context` and `context.req.raw`. |
| `registerFastifyRequestScope` | `(fastify, source, options?) => void` | Hooks `onRequest` (`createChildScope` + `runInScope`), `onError`, and `onResponse` (`init().then(() => dispose())`). |
| `withFastifyRequestScope` | `(source, handler: (reqScope, request, reply) => ..., options?) => (request, reply) => Promise<ResultType>` | Wraps a single Fastify route handler in `rootScope.runScope(...)`. |
| `createExpressScopeMiddleware` | `(source, options?) => (req, res, next) => void` | Opens child scope, runs `next()` in `runInScope`, disposes idempotently on `res` `'finish'` or `'close'`. |
| `withExpressRequestScope` | `(source, handler: (reqScope, req, res, next) => ..., options?) => (req, res, next) => Promise<void>` | Runs handler inside `rootScope.runScope(...)` and forwards errors to `next(error)` after disposal. |
| `registerGracefulShutdown` | `(container, optionsOrProcess?) => GracefulShutdownHandle` | Intercepts `['SIGTERM', 'SIGINT']` on `globalThis.process` once, coalescing into a single `container.dispose()`. |
| `extractRootScope` | `(source: ScopeSource) => ContainerScope` | Extracts `ContainerScope` from a scope or `{ scope }` facade; throws `CONFIGURATION_ERROR` if absent. |
| `attachRequestScope` | `(target: object, scope: ContainerScope) => void` | Associates a request scope in a non-mutating `WeakMap`. |
| `getRequestScope` | `(requestOrContext: object) => ContainerScope \| undefined` | Returns the attached request scope, or `undefined` when outside an active HTTP request scope. |
| `requireRequestScope` | `(requestOrContext: object) => ContainerScope` | Returns the attached request scope or throws `CdiDeploymentError('SCOPE_NOT_ACTIVE', ...)`. |
| `isPromiseLike` | `(value) => value is Promise<ValueType>` | Type guard detecting `PromiseLike` values returned by `extractExternals`. |

### `HttpRequestScopeOptions<RequestType, ExtraExternalsType>`

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `scopeName` | `string` | `'request'` | Contextual child scope name opened per incoming HTTP request. |
| `extractExternals` | `(request: RequestType) => ExtraExternalsType \| Promise<ExtraExternalsType>` | `undefined` | Sync or async extractor merged alongside `{ request }` on the child scope's externals. |

### `GracefulShutdownOptions` & `GracefulShutdownHandle`

| Symbol / Property | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `signals` | `readonly ('SIGTERM' \| 'SIGINT')[]` | `['SIGTERM', 'SIGINT']` | Signals to intercept once before detaching. |
| `process` | `SignalProcessLike` | `globalThis.process` | Structural signal emitter (`on`, optional `off` / `removeListener`). |
| `onDisposed` | `(signal: ShutdownSignal) => void` | `undefined` | Callback invoked after `container.dispose()` resolves. |
| `onError` | `(error: unknown, signal: ShutdownSignal) => void` | `undefined` | Callback invoked if `container.dispose()` rejects. |
| `handle.unregister()` | `() => void` | — | Detaches registered signal listeners idempotently. |
| `handle.disposal` | `Promise<void> \| undefined` | `undefined` | Active or settled `container.dispose()` promise once a signal fires. |

### Testing Adapters (`@sateen/plugin-http/testing`)

All testing helpers live in the separate `@sateen/plugin-http/testing` subpath (keeping `node:http` out of the main edge-safe `@sateen/plugin-http` entrypoint), carry zero runtime dependencies, and return `AsyncDisposable` handles that close the test server/app and dispose `deployment` (unless `disposeDeployment: false`):

| Export | Signature | Defaults & Behavior |
| :--- | :--- | :--- |
| `createFetchTestClient` | `(deployment, handler, options?: FetchTestClientOptions) => Promise<FetchTestClient>` | `listen: false`, `host: '127.0.0.1'`, `baseUrl: 'http://test.local'`, `disposeDeployment: true`. Executes in-process by default, or binds an ephemeral `node:http` loopback server on port `0` when `listen: true`. |
| `createFastifyTestServer` | `(deployment, app, options?: FastifyTestServerOptions) => Promise<FastifyTestServer>` | `listen: false`, `host: '127.0.0.1'`, `disposeDeployment: true`. Registers `registerFastifyRequestScope` for Fastify's `app.inject(...)` mode by default, or calls `app.listen({ port: 0, host })` and exposes `baseUrl` + `fetch` when `listen: true`. |
| `createExpressTestServer` | `(deployment, app, options?: ExpressTestServerOptions) => Promise<ExpressTestServer>` | `host: '127.0.0.1'`, `disposeDeployment: true`. Mounts `createExpressScopeMiddleware`, binds `node:http` on `host:0`, and exposes `app`, `baseUrl`, `server`, and `fetch`. |

---

## Testing

Use `@sateen/plugin-http/testing` with `TestDeployment` to test request-scoped controllers and middleware in-process or over ephemeral `127.0.0.1:0` loopback ports—with automatic `await using` cleanup of both the server and the CDI deployment:

```ts
const deployment = await TestDeployment.create().addClasses(RequestAuditService, TenantContext).boot();
await using client = await createFetchTestClient(
  deployment,
  async reqScope => Response.json({ entry: deployment.get(RequestAuditService).record('order.created'), scope: reqScope.scopeName }),
  { extractExternals: req => ({ tenantId: req.headers.get('x-tenant-id') ?? 'test-tenant' }) }
);

const response = await client.fetch('/orders', { headers: { 'x-tenant-id': 'acme' } });
expect(await response.json()).toEqual({ entry: '[acme] order.created', scope: 'request' });
```

<details>
<summary>Full runnable examples (Fetch in-process & ephemeral port, Fastify inject/listen, Express ephemeral server & graceful shutdown)</summary>

```ts
import { type CdiScopeExternals, type Named, PreDestroy, RequestScoped, Singleton } from '@sateen/cdi';
import {
  registerGracefulShutdown,
  requireRequestScope,
  type ShutdownSignal,
  type SignalProcessLike
} from '@sateen/plugin-http';
import {
  createExpressTestServer,
  createFastifyTestServer,
  createFetchTestClient
} from '@sateen/plugin-http/testing';
import { TestDeployment } from '@sateen/test-harness';
import express from 'express';
import Fastify from 'fastify';
import { expect, it } from 'vitest';

interface HttpRequestExternals extends CdiScopeExternals<'request'> {
  readonly request: Request;
  readonly requestId: Named<string, 'requestId'>;
}

const disposedIds: string[] = [];

@RequestScoped({ proxy: true })
class RequestTraceBean {
  public constructor(public readonly requestId: Named<string, 'requestId'>) {}

  @PreDestroy()
  public onDestroy(): void {
    disposedIds.push(this.requestId);
  }
}

@Singleton()
class RequestAuditService {
  public constructor(private readonly trace: RequestTraceBean) {}

  public currentRequestId(): string {
    return this.trace.requestId;
  }
}

class InMemoryProcess implements SignalProcessLike {
  private readonly listeners = new Map<ShutdownSignal, Set<(signal: ShutdownSignal) => void>>();

  public on(event: ShutdownSignal, listener: (signal: ShutdownSignal) => void): void {
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener);
    this.listeners.set(event, set);
  }

  public off(event: ShutdownSignal, listener: (signal: ShutdownSignal) => void): void {
    this.listeners.get(event)?.delete(listener);
  }

  public emit(signal: ShutdownSignal): void {
    for (const listener of [...(this.listeners.get(signal) ?? [])]) {
      listener(signal);
    }
  }
}

it('tests Fetch handlers over an ephemeral loopback port and disposes both server and deployment', async () => {
  const deployment = await TestDeployment.create().addClasses(RequestTraceBean, RequestAuditService).boot();
  const audit = deployment.get(RequestAuditService);

  await using client = await createFetchTestClient(
    deployment,
    async (reqScope, request) => {
      expect(requireRequestScope(request)).toBe(reqScope);
      return Response.json({ id: audit.currentRequestId() });
    },
    {
      listen: true,
      extractExternals: req => ({ requestId: req.headers.get('x-request-id') ?? 'anon' })
    }
  );

  const res = await client.fetch('/ping', { headers: { 'x-request-id': 'req-1' } });
  expect(await res.json()).toEqual({ id: 'req-1' });
  expect(disposedIds).toContain('req-1');
});

it('tests Fastify via in-process inject() and Express via ephemeral port 0', async () => {
  const fastifyDeployment = await TestDeployment.create().addClasses(RequestTraceBean, RequestAuditService).boot();
  const fastifyApp = Fastify();
  fastifyApp.get('/trace', async () => ({ id: fastifyDeployment.get(RequestAuditService).currentRequestId() }));

  await using fastifyServer = await createFastifyTestServer(fastifyDeployment, fastifyApp, {
    extractExternals: req => ({ requestId: String(req.headers['x-request-id'] ?? 'fastify') })
  });
  const injected = await fastifyServer.app.inject({ method: 'GET', url: '/trace', headers: { 'x-request-id': 'f-1' } });
  expect(injected.json()).toEqual({ id: 'f-1' });

  const expressDeployment = await TestDeployment.create().addClasses(RequestTraceBean, RequestAuditService).boot();
  const expressApp = express();
  await using expressServer = await createExpressTestServer(expressDeployment, expressApp, {
    extractExternals: req => ({ requestId: String(req.headers['x-request-id'] ?? 'express') })
  });
  expressApp.get('/trace', (_req, res) => {
    res.json({ id: expressDeployment.get(RequestAuditService).currentRequestId() });
  });

  const expressRes = await expressServer.fetch('/trace', { headers: { 'x-request-id': 'e-1' } });
  expect(await expressRes.json()).toEqual({ id: 'e-1' });
});

it('disposes the container once on SIGTERM / SIGINT', async () => {
  await using deployment = await TestDeployment.create().addClasses(RequestTraceBean, RequestAuditService).boot();
  const fakeProcess = new InMemoryProcess();
  let disposedOn: ShutdownSignal | undefined;
  const shutdown = registerGracefulShutdown(deployment, {
    process: fakeProcess,
    onDisposed: signal => {
      disposedOn = signal;
    }
  });

  fakeProcess.emit('SIGTERM');
  fakeProcess.emit('SIGINT');
  await shutdown.disposal;
  expect(disposedOn).toBe('SIGTERM');
});
```

</details>

---

## Diagnostics & Common Pitfalls

| Error Code / Symptom | Cause | Fix |
| :--- | :--- | :--- |
| `SCOPE_NOT_ACTIVE` (`96516`) | `requireRequestScope(req)` called outside an active HTTP adapter, or a `{ proxy: true }` request-scoped bean is accessed without an active request scope. | Register `createFetchScopeMiddleware`, `registerFastifyRequestScope`, `createExpressScopeMiddleware`, or a `with*RequestScope` wrapper before resolving request-scoped beans. |
| `CONFIGURATION_ERROR` (`96517`) | Passed a container facade to an HTTP adapter whose `.scope` property is missing (`undefined`). | Pass the booted container returned by `bootstrapAppContainer()`, a `ContainerScope`, or a booted `TestDeployment`. |
| `CAPTIVE_DEPENDENCY` (`96504`) | A `@Singleton()` bean directly injects a `@RequestScoped()` bean without `{ proxy: true }`. | Mark the request-scoped bean `@RequestScoped({ proxy: true })` so singletons receive an ambient normal-scope proxy, or resolve from `reqScope`. |
| Inverted `with*RequestScope` parameters | Passing `(request, reqScope)` instead of `(reqScope, request)` to `withFetchRequestScope` / `withFastifyRequestScope` / `withExpressRequestScope`. | All `with*RequestScope` callbacks always receive `reqScope` as the **first** argument: `(reqScope, request, ...)`. |

---

## Under the Hood

<details>
<summary>How WeakMap scope attachment, AsyncLocalStorage propagation, and idempotent disposal work</summary>

1. **Zero Request Mutation (`WeakMap` Storage)**: `attachRequestScope`, `getRequestScope`, and `requireRequestScope` store child scopes in a private module-level `WeakMap<object, ContainerScope>` rather than mutating frozen Web `Request` objects or monkey-patching Fastify/Express request properties. Entries are garbage-collected automatically when the request object is collected.
2. **Ambient Scope Propagation (`runScope` & `runInScope`)**:
   - `withFetchRequestScope`, `createFetchScopeMiddleware`, `withFastifyRequestScope`, and `withExpressRequestScope` delegate directly to `rootScope.runScope(scopeName, mergedExternals, ...)`, which opens the child scope, binds it into Node's `AsyncLocalStorage` (via `@sateen/cdi`), runs `@PostConstruct()` initializers, and disposes `@PreDestroy()` / `@Disposes()` hooks in a `finally` block.
   - Callback-based `registerFastifyRequestScope` and `createExpressScopeMiddleware` call `rootScope.createChildScope(...)` and invoke `done()` / `next()` inside `runInScope(reqScope, ...)` so downstream middleware and route handlers inherit the active ambient scope across `await` boundaries. On completion (`onResponse`/`onError` in Fastify; `'finish'`/`'close'` in Express), they call `reqScope.init().then(() => reqScope.dispose())` with an idempotency guard so dual events never double-dispose.
3. **Zero Framework Dependencies**: Structural contracts (`FetchMiddlewareContextLike`, `FastifyInstanceLike`, `ExpressResponseLike`, `SignalProcessLike`) match Hono, Fastify v4/v5, Express v4/v5, and Node's `process` purely at the TypeScript type level—keeping bundle size minimal and tree-shakable (`"sideEffects": false`, `/* @__NO_SIDE_EFFECTS__ */`).

</details>

---

## Related Guides

- [Official Plugins Hub](../../../docs/plugins.md)
- [Scopes, Externals & Assisted Injection](../../../docs/core-cdi/scopes-and-externals.md)
- [Programmatic Lookup & Ambient Proxies](../../../docs/core-cdi/programmatic-lookup-and-proxies.md)
- [In-Container Testing with `TestDeployment`](../../../docs/testing/test-deployment.md)
