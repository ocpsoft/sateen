# `@sateen/plugin-otel` Rules

Follow these rules when instrumenting `@sateen/cdi` services with OpenTelemetry tracing and metrics:

1. **Instrument Service & I/O Boundaries Only (Proportionality Gate)**:
   - Apply `@Traced` and `@Metered` only at coarse-grained service boundaries, external I/O gateways, job/event entrypoints, and expensive operations.
   - Never decorate trivial leaf helpers, getters, pure mappers, or tight inner loops—excessive spans add noise and overhead without diagnostic value.

2. **Keep Domain Packages Free of `@opentelemetry/api`**:
   - Shared domain libraries should import only `@sateen/plugin-otel` decorators and structural contracts (`OtelTracer`, `OtelMeter`, `OtelClock`), never `@opentelemetry/api` or exporter SDKs.
   - Bind real `trace.getTracer(...)` and `metrics.getMeter(...)` once via `@Produces()` in the application root; unbound containers safely fall back to `NOOP_OTEL_TRACER`, `NOOP_OTEL_METER`, and `SystemOtelClock`.
   - Keep a single production provider per contract (`AMBIGUOUS_BINDING` `96502`) and decorate only public methods of CDI-managed beans (`INVALID_INTERCEPTOR_TARGET` `96507`).

3. **Guard Cardinality, `Result` Errors & Lifecycle Spans**:
   - Keep static `attributes` strictly low-cardinality (`provider`, `subsystem`, `channel`); never put user IDs, order IDs, or PII in metric attributes (`@Traced` never serializes raw arguments).
   - Enable `recordResultError: true` (`@Traced`) and `countResultError: true` (`@Metered`) on methods returning `{ ok: false, error }` (`Result`) values; set `trackInFlight: true` when tracking concurrent executions.
   - Implement `OtelTracedEvent` on CDI domain events that merit spans (`OtelEventSpanObserver`) and wrap scopes with `instrumentScopeLifecycle(scope, ...)` when tracing startup/teardown.

4. **Test Deterministically with In-Memory Recorders (Zero Mocks)**:
   - Subclass `@Vetoed()` `InMemoryOtelTracer` and `InMemoryOtelMeter` (plus a fake `OtelClock`) as `@Singleton()` test beans in `TestDeployment` to assert `finishedSpans`, `parentSpanId`, `OTEL_SPAN_STATUS_CODE`, and metric points.

See [Package README](../README.md) and [OpenTelemetry Tracing & Metrics Guide](../docs/guide.md) for full examples.
