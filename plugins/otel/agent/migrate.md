# Strangler-Fig Migration Playbook: `@sateen/plugin-otel`

Adopt `@sateen/plugin-otel` incrementally inside an existing OpenTelemetry-instrumented TypeScript service—removing scattered `startActiveSpan` and timer boilerplate without replacing your OpenTelemetry SDK setup.

## Leave Untouched

Do **not** replace or instrument the following:
- Existing OpenTelemetry SDK bootstrap (`NodeSDK`, OTLP exporters, resource detectors) and automatic HTTP/database driver instrumentation.
- Trivial leaf helpers, getters, pure data mappers, DTO constructors, and tight inner loops—instrumenting fine-grained helpers creates trace noise and latency overhead.
- Shared domain libraries should remain free of `@opentelemetry/api` dependencies; keep SDK imports strictly in the application root.

## Phase 1: Bind `OtelTracer` & `OtelMeter` Once at the App Root

1. Install `@sateen/plugin-otel`—its `cdi-spi.json` manifest automatically registers `TracedInterceptor`, `MeteredInterceptor`, and `OtelEventSpanObserver` during `sateen generate`.
2. Add one `@Singleton()` provider bean at the application root bridging your existing `@opentelemetry/api` tracer and meter into Sateen's structural contracts:

```ts
import { Produces, Singleton } from '@sateen/cdi';
import type { OtelMeter, OtelTracer } from '@sateen/plugin-otel';
import { metrics, trace } from '@opentelemetry/api';

@Singleton()
export class TelemetryProviders {
  @Produces()
  public tracer(): OtelTracer {
    return trace.getTracer('orders-service');
  }

  @Produces()
  public meter(): OtelMeter {
    return metrics.getMeter('orders-service');
  }
}
```

## Phase 2: Replace Manual Span & Timer Boilerplate Boundary by Boundary

1. Pick one service cluttered with manual `tracer.startActiveSpan(...)`, `try/catch/finally`, `span.recordException`, and histogram timing code.
2. Replace the wrapper boilerplate on coarse-grained public methods with `@Traced(...)` and `@Metered(...)` using low-cardinality static attributes (adding `recordResultError: true` / `countResultError: true` for `Result`-returning methods and `trackInFlight: true` where concurrency matters):

```ts
import { Singleton } from '@sateen/cdi';
import { Metered, Traced } from '@sateen/plugin-otel';

@Singleton()
export class PaymentGateway {
  @Traced({ name: 'payments.charge', attributes: { provider: 'stripe' } })
  @Metered({ name: 'payments.charge', trackInFlight: true })
  public async charge(orderId: string): Promise<string> {
    return `receipt:${orderId}`;
  }
}
```

3. Optionally implement `OtelTracedEvent` on high-value CDI domain events and wrap root/child scopes with `instrumentScopeLifecycle(scope, { tracer })` to trace container startup and disposal.

## Phase 3: Lock Telemetry Behavior with In-Memory Recorders

1. Add deterministic `TestDeployment` assertions using `@Singleton()` subclasses of `InMemoryOtelTracer` and `InMemoryOtelMeter` (plus a fake `OtelClock`)—requiring zero OTLP collector or SDK initialization:

```ts
import { Singleton } from '@sateen/cdi';
import {
  InMemoryOtelMeter,
  InMemoryOtelTracer,
  MeteredInterceptor,
  type OtelMeter,
  type OtelTracer,
  TracedInterceptor
} from '@sateen/plugin-otel';
import { TestDeployment } from '@sateen/test-harness';

@Singleton() class TestTracer extends InMemoryOtelTracer implements OtelTracer {}
@Singleton() class TestMeter extends InMemoryOtelMeter implements OtelMeter {}

await using deployment = await TestDeployment.create()
  .addClasses(PaymentGateway, TracedInterceptor, MeteredInterceptor, TestTracer, TestMeter)
  .boot();
```

## Verification Gate

- Run `npx sateen check`, confirm zero `96502` / `96507` diagnostics, and verify spans/metrics via `TestDeployment`.
- Reference: [Package README](../README.md) · [OpenTelemetry Tracing & Metrics Guide](../docs/guide.md)
