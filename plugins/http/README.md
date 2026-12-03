# @sateen/plugin-http

Zero-dependency HTTP request-scope adapters for Web Standards Fetch (Cloudflare Workers, Bun, Deno, Next.js, Hono), Fastify, and Express—plus idempotent `SIGTERM` / `SIGINT` graceful container shutdown for `@sateen/cdi`.

[Full Guide](./docs/guide.md) &nbsp;·&nbsp; [Plugins Hub](../../docs/plugins.md) &nbsp;·&nbsp; [Docs Hub](../../docs/README.md) &nbsp;·&nbsp; [Apache-2.0](./LICENSE)

---

## Install

```bash
pnpm add @sateen/cdi @sateen/plugin-http
```

## Quickstart

Boot your generated Sateen container once, wire graceful shutdown, and wrap incoming HTTP requests so every request gets an isolated `'request'` scope with automatic `@PreDestroy()` cleanup:

```ts
import { registerGracefulShutdown, withFetchRequestScope } from '@sateen/plugin-http';
import { bootstrapAppContainer, resolveOrderController } from './.cdi/index.gen';

const container = await bootstrapAppContainer();
const shutdown = registerGracefulShutdown(container);

export const handleRequest = withFetchRequestScope(
  container,
  async (reqScope, request) => {
    const controller = resolveOrderController(reqScope);
    return controller.createOrder(await request.json());
  },
  {
    extractExternals: request => ({
      requestId: request.headers.get('x-request-id') ?? crypto.randomUUID()
    })
  }
);

// During manual teardown (tests or custom server close hooks):
shutdown.unregister();
await container.dispose();
```

## What's Included

- **Typed per-request externals (`CdiScopeExternals<'request'>`)** — Inject raw `Request` objects, trace IDs, or authenticated callers into `@RequestScoped()` beans without manual plumbing ([Request-Scoped Beans](./docs/guide.md#1-request-scoped-beans--typed-externals)).
- **Web Standards Fetch & Hono adapters** — Wrap standalone edge handlers with `withFetchRequestScope` or mount `createFetchScopeMiddleware` on Hono apps ([Fetch, Edge & Hono](./docs/guide.md#2-web-standards-fetch-edge--hono)).
- **Fastify lifecycle & route adapters** — Bind `onRequest` / `onResponse` / `onError` hooks via `registerFastifyRequestScope` or wrap single routes with `withFastifyRequestScope` ([Fastify](./docs/guide.md#3-fastify-lifecycle-hooks--route-wrappers)).
- **Express / Connect adapters** — Use `createExpressScopeMiddleware` (disposing on `finish` / `close`) or `withExpressRequestScope` with automatic `next(err)` forwarding ([Express](./docs/guide.md#4-express-middleware--route-wrappers)).
- **Graceful container shutdown** — Coalesce `SIGTERM` and `SIGINT` into a single `container.dispose()` pass with `registerGracefulShutdown` ([Graceful Shutdown](./docs/guide.md#5-graceful-shutdown-on-sigterm--sigint)).
- **Disposable HTTP test adapters (`@sateen/plugin-http/testing`)** — Exercise request-scoped Fetch, Fastify, and Express handlers against `TestDeployment` in-process or on ephemeral `127.0.0.1:0` servers with `await using` teardown ([Testing](./docs/guide.md#testing)).

## Exported Subpaths

| Subpath | Purpose |
| :--- | :--- |
| `@sateen/plugin-http` | Fetch/Hono, Fastify, and Express request-scope adapters, `WeakMap` scope accessors (`getRequestScope`, `requireRequestScope`, `attachRequestScope`, `extractRootScope`), and `registerGracefulShutdown`. |
| `@sateen/plugin-http/testing` | Zero-dependency `AsyncDisposable` test adapters (`createFetchTestClient`, `createFastifyTestServer`, `createExpressTestServer`) for in-process and ephemeral-port `TestDeployment` HTTP testing. |

## Documentation

- [HTTP Server & Edge Integration Guide](./docs/guide.md)
- [Official Plugins Hub](../../docs/plugins.md)
- [Sateen Documentation Hub](../../docs/README.md)
- [Apache-2.0 License](./LICENSE)
