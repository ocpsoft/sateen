# Strangler-Fig Migration Playbook: `@sateen/plugin-http`

Adopt `@sateen/cdi` and `@sateen/plugin-http` incrementally inside an existing Fetch/Edge/Hono, Fastify, or Express service—isolating per-request state and teardown route by route without rewriting your router.

## Leave Untouched

Do **not** force the following into `@RequestScoped()` Sateen beans:
- Existing router wiring (Hono, Fastify, Express, Cloudflare Workers / Next.js Route Handlers), CORS, rate-limiting, and static healthcheck handlers.
- Pure request-body validators, schema parsers, header extractors, and response serializers—keep them as plain functions.
- Raw `Request` / `Response`, Fastify `req` / `reply`, and Express `req` / `res` / `next` objects—keep them at the route/middleware boundary and never leak them into domain services.

## Phase 1: Boot Container & Mount Request Scope at the Perimeter

1. Boot `bootstrapAppContainer()` once during server startup and register `registerGracefulShutdown(container)` to coalesce `SIGTERM` / `SIGINT` into one `container.dispose()`.
2. Mount `createFetchScopeMiddleware` (Hono), `registerFastifyRequestScope` (Fastify), or `createExpressScopeMiddleware` (Express)—or wrap one new route via `withFetchRequestScope` / `withFastifyRequestScope` / `withExpressRequestScope`. Untouched legacy routes continue running identically.

```ts
import { registerGracefulShutdown, withFetchRequestScope } from '@sateen/plugin-http';
import { bootstrapAppContainer, resolveOrderController } from './.cdi/index.gen';

const container = await bootstrapAppContainer();
registerGracefulShutdown(container);

export const handleOrders = withFetchRequestScope(
  container,
  async (reqScope, request) => resolveOrderController(reqScope).createOrder(await request.json()),
  {
    extractExternals: request => ({
      requestId: request.headers.get('x-request-id') ?? crypto.randomUUID()
    })
  }
);
```

## Phase 2: Replace Ad-Hoc `req` Mutations & Strangle One Route Group

1. Move `req.requestId`, `req.tenantId`, or authenticated caller metadata out of untyped `req` mutations into `extractExternals` + `interface HttpRequestExternals extends CdiScopeExternals<'request'>`.
2. Extract business orchestration from one route handler into a framework-free `@RequestScoped()` controller/service resolved from `requireRequestScope(req)`, leaving HTTP status mapping and response serialization in the thin route edge.
3. For per-request context read by `@Singleton()` services (such as `AuditLogger`), annotate the context bean `@RequestScoped({ proxy: true })` to prevent `CAPTIVE_DEPENDENCY` (`96504`).

## Phase 3: Lock Migrated Routes with `@sateen/plugin-http/testing`

1. Add real HTTP integration tests backed by `TestDeployment` using `await using` adapters (`createFetchTestClient`, `createFastifyTestServer`, or `createExpressTestServer`) and stateful `@Alternative()` fakes for databases and upstream APIs:

```ts
import { createFetchTestClient } from '@sateen/plugin-http/testing';
import { TestDeployment } from '@sateen/test-harness';

const deployment = await TestDeployment.create()
  .addClasses(RequestAuditService, TenantContext)
  .addAlternatives(FakeOrderRepository)
  .boot();

await using client = await createFetchTestClient(
  deployment,
  async reqScope =>
    Response.json({
      entry: deployment.get(RequestAuditService).record('order.created'),
      scope: reqScope.scopeName
    }),
  { extractExternals: req => ({ tenantId: req.headers.get('x-tenant-id') ?? 'test-tenant' }) }
);
```

2. Migrate remaining route groups incrementally and remove legacy global singletons once their last route consumer moves to Sateen.

## Verification Gate

- Run `npx sateen check`, confirm zero `96504` / `96516` diagnostics, verify `@PreDestroy()` runs after each response, and ensure `@sateen/plugin-http/testing` suites pass cleanly.
- Reference: [Package README](../README.md) · [HTTP Server & Edge Integration Guide](../docs/guide.md)
