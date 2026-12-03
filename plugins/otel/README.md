# @sateen/plugin-otel

Zero-dependency OpenTelemetry `@Traced` and `@Metered` CDI method interceptors, `@Observes` event/lifecycle span bridges, and in-memory test recorders for `@sateen/cdi`—typed against structural contracts directly compatible with `@opentelemetry/api`.

[Full Guide](./docs/guide.md) &nbsp;·&nbsp; [Plugins Hub](../../docs/plugins.md) &nbsp;·&nbsp; [Docs Hub](../../docs/README.md) &nbsp;·&nbsp; [Apache-2.0](./LICENSE)

---

## Install

```bash
pnpm add @sateen/cdi @sateen/plugin-otel
```

Install `@opentelemetry/api` (and your exporter SDK) only in your application entrypoint—shared domain libraries need zero OpenTelemetry dependencies.

## Quickstart

Decorate service methods with `@Traced` and `@Metered`, expose your OpenTelemetry `Tracer` / `Meter` via `@Produces()`, and boot the container:

```ts
import { Produces, Singleton } from '@sateen/cdi';
import { Metered, type OtelMeter, type OtelTracer, Traced } from '@sateen/plugin-otel';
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

@Singleton()
export class PaymentGateway {
  @Traced({ name: 'payments.charge', attributes: { provider: 'stripe' } })
  @Metered({ name: 'payments.charge', trackInFlight: true })
  public async charge(orderId: string): Promise<string> {
    return `receipt:${orderId}`;
  }
}

// Boot & dispose the generated container:
// await using container = await bootstrapAppContainer();
// await container.paymentGateway.charge('ord-101');
```

## What's Included

- **Active-context method tracing (`@Traced`)** — Starts active spans with `code.namespace` and `code.function`, propagates parent-child trace context across `await`, and never leaks raw method arguments ([Tracing with `@Traced`](./docs/guide.md#1-tracing-business-methods-with-traced)).
- **Call, error, duration & concurrency metrics (`@Metered`)** — Records `<name>.calls`, `<name>.errors`, `<name>.duration` histograms, and optional `<name>.active` up-down counters via `trackInFlight: true` ([Metrics with `@Metered`](./docs/guide.md#2-recording-counters-latency--in-flight-metrics-with-metered)).
- **Zero-lock-in structural contracts** — `OtelTracer`, `OtelMeter`, and `OtelClock` match `@opentelemetry/api` structurally and fall back safely to `NOOP_OTEL_TRACER`, `NOOP_OTEL_METER`, and `SystemOtelClock` ([Structural Contracts](./docs/guide.md#3-binding-opentelemetryapi-through-structural-contracts)).
- **CDI event & scope lifecycle spans** — `OtelEventSpanObserver` turns `OtelTracedEvent` CDI events into spans, while `instrumentScopeLifecycle` traces `scope.init()` and `scope.dispose()` ([Events & Lifecycles](./docs/guide.md#4-bridging-cdi-events--scope-lifecycles-into-spans)).
- **In-memory test recorders** — Assert span hierarchies, statuses, exceptions, and metric points deterministically using `InMemoryOtelTracer` and `InMemoryOtelMeter` ([Testing](./docs/guide.md#testing)).

## Exported Subpaths

| Subpath | Purpose |
| :--- | :--- |
| `@sateen/plugin-otel` | `@Traced`, `@Metered`, `TracedInterceptor`, `MeteredInterceptor`, `OtelEventSpanObserver`, `CdiLifecycleSpanEvent`, `instrumentScopeLifecycle`, structural `OtelTracer` / `OtelMeter` / `OtelClock` contracts, no-op defaults, and in-memory test recorders. |

## Documentation

- [OpenTelemetry Tracing & Metrics Guide](./docs/guide.md)
- [Official Plugins Hub](../../docs/plugins.md)
- [Sateen Documentation Hub](../../docs/README.md)
- [Apache-2.0 License](./LICENSE)
