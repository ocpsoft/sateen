# `@sateen/plugin-http` Rules

Follow these rules when integrating `@sateen/cdi` with Fetch/Edge/Hono, Fastify, and Express servers:

1. **Keep Raw HTTP Framework Objects at the Adapter Edge (Proportionality Gate)**:
   - Keep `Request` / `Response`, Fastify `req` / `reply`, and Express `req` / `res` / `next` strictly inside route handlers, middleware, and `extractExternals`—never pass raw HTTP framework objects into domain services or repositories.
   - Keep pure payload parsers, header validators, and DTO mappers as plain functions; do not wrap stateless HTTP helpers in `@RequestScoped()` beans.

2. **Model Per-Request State with `CdiScopeExternals<'request'>` & `@RequestScoped()`**:
   - Extract typed per-request context (`requestId`, `tenantId`, caller identity) via `extractExternals` and declare it on `interface HttpRequestExternals extends CdiScopeExternals<'request'>`.
   - Resolve `@RequestScoped()` controllers/services from the active request scope so `@PreDestroy()` / `@Disposes()` run deterministically when the response finishes or throws.
   - When a `@Singleton()` injects a request-scoped bean, mark that target `@RequestScoped({ proxy: true })` to prevent `CAPTIVE_DEPENDENCY` (`96504`).

3. **Use the Framework Adapters & Graceful Shutdown Correctly**:
   - Use `withFetchRequestScope` / `createFetchScopeMiddleware` (Fetch/Edge/Hono), `registerFastifyRequestScope` / `withFastifyRequestScope` (Fastify), or `createExpressScopeMiddleware` / `withExpressRequestScope` (Express), reading the attached scope via `requireRequestScope(req)` (never mutate `req` manually; calling outside an active scope raises `SCOPE_NOT_ACTIVE` `96516`).
   - All `with*RequestScope` callbacks always receive `reqScope` as their **first** parameter: `(reqScope, request, ...)`.
   - Register `registerGracefulShutdown(container)` at server bootstrap to coalesce `SIGTERM` / `SIGINT` into one `container.dispose()`.

4. **Test Endpoints with `@sateen/plugin-http/testing` (Zero Mocks)**:
   - Exercise real request scopes against `TestDeployment` using `await using` adapters: `createFetchTestClient`, `createFastifyTestServer`, and `createExpressTestServer`—never mock `req`/`res` objects or fake middleware chains.

See [Package README](../README.md) and [HTTP Server & Edge Integration Guide](../docs/guide.md) for full examples.
