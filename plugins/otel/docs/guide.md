---
title: OpenTelemetry Tracing & Metrics Guide
group: Official Plugins
description: Zero-dependency OpenTelemetry @Traced and @Metered CDI method interceptors, @Observes event/lifecycle span bridges, and in-memory test recorders for @sateen/cdi.
---

# OpenTelemetry Tracing & Metrics (`@sateen/plugin-otel`)

Instrumenting TypeScript services with OpenTelemetry usually means scattering `tracer.startActiveSpan(...)`, `try/catch/finally`, and histogram timers across every method—and coupling domain packages directly to `@opentelemetry/api`. `@sateen/plugin-otel` moves tracing and metrics into declarative `@Traced` and `@Metered` CDI interceptors backed by minimal structural contracts that accept real `@opentelemetry/api` `Tracer` and `Meter` instances directly.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../README.md) &nbsp;·&nbsp; [Plugins Hub](../../../docs/plugins.md) &nbsp;·&nbsp; [Docs Hub](../../../docs/README.md)

---

## Quickstart

Install `@sateen/plugin-otel` alongside `@sateen/cdi`. Its published `cdi-spi.json` manifest registers `TracedInterceptor`, `MeteredInterceptor`, and `OtelEventSpanObserver` automatically during `sateen generate`:

```bash
pnpm add @sateen/cdi @sateen/plugin-otel
```

Provide `OtelTracer` and `OtelMeter` from `@opentelemetry/api` in your application root, decorate your business methods, and boot/dispose the generated container:

```ts
// src/telemetry.ts
import { Produces, Singleton } from '@sateen/cdi';
import type { OtelMeter, OtelTracer } from '@sateen/plugin-otel';
import { metrics, trace } from '@opentelemetry/api';

@Singleton()
export class OpenTelemetryProviders {
  @Produces()
  public createTracer(): OtelTracer {
    return trace.getTracer('order-service');
  }

  @Produces()
  public createMeter(): OtelMeter {
    return metrics.getMeter('order-service');
  }
}
```

```ts
// src/order-service.ts
import { Singleton } from '@sateen/cdi';
import { Metered, Traced } from '@sateen/plugin-otel';

@Singleton()
export class OrderService {
  @Traced({ name: 'orders.place', attributes: { subsystem: 'checkout' } })
  @Metered({ name: 'orders.place', trackInFlight: true })
  public async placeOrder(orderId: string): Promise<string> {
    return `confirmed:${orderId}`;
  }
}
```

```ts
// src/main.ts
import { bootstrapAppContainer } from './cdi-container.gen';

await using container = await bootstrapAppContainer();
const receipt = await container.orderService.placeOrder('ord-42');
console.log(receipt);
// Container disposes automatically when leaving scope (or call `await container.dispose()`)
```

---

## Core Patterns

### 1. Tracing Business Methods with `@Traced`

`@Traced` wraps synchronous and asynchronous methods in OpenTelemetry spans via `TracedInterceptor`, automatically attaching `'code.namespace'` and `'code.function'` while never serializing raw method arguments (preventing accidental PII or token leakage). When the injected tracer implements `startActiveSpan` and `useActiveSpan` is `true` (default), nested `@Traced` calls become child spans automatically.

```ts
@Singleton()
export class PaymentGateway {
  @Traced('payments.authorize')
  public async authorize(amountCents: number): Promise<string> {
    return `auth:${amountCents}`;
  }
}
```

<details>
<summary>Full runnable example (nested active spans, custom attributes, and Result error recording)</summary>

```ts
import { Singleton } from '@sateen/cdi';
import { Traced } from '@sateen/plugin-otel';
import { err, ok, type Result } from '@sateen/plugin-resilience';
import { bootstrapAppContainer } from './cdi-container.gen';

@Singleton()
export class InventoryClient {
  @Traced({ name: 'inventory.reserve', kind: 2, attributes: { 'service.tier': 'core' } })
  public async reserve(sku: string): Promise<boolean> {
    return sku.length > 0;
  }
}

@Singleton()
export class CheckoutService {
  public constructor(private readonly inventory: InventoryClient) {}

  // Set recordResultError: true to mark { ok: false, error } returns with OTEL_SPAN_STATUS_CODE.ERROR
  @Traced({ name: 'checkout.submit', recordResultError: true })
  public async submit(sku: string): Promise<Result<string, Error>> {
    const reserved = await this.inventory.reserve(sku);
    return reserved ? ok(`reserved:${sku}`) : err(new Error(`Out of stock: ${sku}`));
  }
}

await using container = await bootstrapAppContainer();
await container.checkoutService.submit('SKU-100');
```

</details>

### 2. Recording Counters, Latency & In-Flight Metrics with `@Metered`

`@Metered` instruments each method with three cached OpenTelemetry instruments—`<name>.calls` (`Counter`), `<name>.errors` (`Counter`), and `<name>.duration` (`Histogram`, defaulting to `'ms'`)—plus an optional `<name>.active` (`UpDownCounter`) when `trackInFlight: true`. Durations are measured via the injectable `OtelClock` contract (`SystemOtelClock` using `performance.now()` by default).

```ts
@Singleton()
export class PdfExporter {
  @Metered({ name: 'pdf.render', unit: 'ms', trackInFlight: true, countResultError: true })
  public async renderInvoice(invoiceId: string): Promise<Uint8Array> {
    return new TextEncoder().encode(`invoice:${invoiceId}`);
  }
}
```

<details>
<summary>Full runnable example (combining @Traced and @Metered with low-cardinality attributes)</summary>

```ts
import { Singleton } from '@sateen/cdi';
import { Metered, Traced } from '@sateen/plugin-otel';
import { bootstrapAppContainer } from './cdi-container.gen';

@Singleton()
export class EmailSender {
  @Traced('email.send')
  @Metered({
    name: 'email.send',
    description: 'Transactional email delivery latency and volume',
    unit: 'ms',
    attributes: { channel: 'smtp' },
    trackInFlight: true
  })
  public async sendReceipt(recipient: string, orderId: string): Promise<void> {
    void recipient;
    void orderId;
  }
}

await using container = await bootstrapAppContainer();
await container.emailSender.sendReceipt('buyer@example.com', 'ord-77');
```

</details>

### 3. Binding `@opentelemetry/api` Through Structural Contracts

`TracedInterceptor`, `MeteredInterceptor`, and `OtelEventSpanObserver` declare optional constructor dependencies on `OtelTracer`, `OtelMeter`, and `OtelClock`. If no provider is bound in the container, they fall back silently to zero-allocation `NOOP_OTEL_TRACER`, `NOOP_OTEL_METER`, and `SystemOtelClock`—so shared domain libraries work out of the box without importing any OpenTelemetry SDK.

```ts
@Singleton()
export class OtelBindings {
  @Produces()
  public tracer(): OtelTracer {
    return trace.getTracer('billing-app');
  }

  @Produces()
  public meter(): OtelMeter {
    return metrics.getMeter('billing-app');
  }
}
```

<details>
<summary>Full runnable example (binding real @opentelemetry/api Tracer, Meter, and custom OtelClock)</summary>

```ts
import { Produces, Singleton } from '@sateen/cdi';
import type { OtelClock, OtelMeter, OtelTracer } from '@sateen/plugin-otel';
import { metrics, trace } from '@opentelemetry/api';
import { bootstrapAppContainer } from './cdi-container.gen';

@Singleton()
export class ObservabilityConfig {
  @Produces()
  public provideTracer(): OtelTracer {
    return trace.getTracer('billing-service', '1.0.0');
  }

  @Produces()
  public provideMeter(): OtelMeter {
    return metrics.getMeter('billing-service', '1.0.0');
  }

  @Produces()
  public provideClock(): OtelClock {
    return { now: () => performance.now() };
  }
}

await using container = await bootstrapAppContainer();
```

</details>

### 4. Bridging CDI Events & Scope Lifecycles into Spans

Any CDI event implementing `OtelTracedEvent` (`spanName`, optional `spanAttributes` and `spanError`) is recorded automatically as a span by `OtelEventSpanObserver` for both `fire(...)` (`@Observes`) and `fireAsync(...)` (`@ObservesAsync`). To trace container startup and teardown themselves, wrap a `ContainerScope` with `instrumentScopeLifecycle(scope, options)` before calling `init()` and `dispose()`.

```ts
export class OrderConfirmedEvent implements OtelTracedEvent {
  public readonly spanName = 'event.order.confirmed';
  public readonly spanAttributes = { region: 'us-east' };
  public constructor(public readonly orderId: string) {}
}

instrumentScopeLifecycle(scope, { tracer, spanPrefix: 'app.scope', emitEvents: true });
```

<details>
<summary>Full runnable example (event span observer + instrumented ContainerScope lifecycle)</summary>

```ts
import { createContainerScope, type EventEmitter, Singleton } from '@sateen/cdi';
import {
  instrumentScopeLifecycle,
  type OtelAttributes,
  type OtelTracedEvent,
  type OtelTracer
} from '@sateen/plugin-otel';
import { trace } from '@opentelemetry/api';
import { bootstrapAppContainer } from './cdi-container.gen';

export class OrderConfirmedEvent implements OtelTracedEvent {
  public readonly spanName = 'event.order.confirmed';
  public readonly spanAttributes: OtelAttributes;

  public constructor(
    public readonly orderId: string,
    region: string
  ) {
    this.spanAttributes = { 'order.region': region };
  }
}

@Singleton()
export class OrderPublisher {
  public constructor(private readonly events: EventEmitter<OrderConfirmedEvent>) {}

  public async publish(orderId: string): Promise<void> {
    // OtelEventSpanObserver (from @sateen/plugin-otel SPI) records a span automatically
    await this.events.fireAsync(new OrderConfirmedEvent(orderId, 'us-east'));
  }
}

// Instrumenting a raw or child ContainerScope for 'cdi.scope.init' / 'cdi.scope.dispose' spans:
const tracer: OtelTracer = trace.getTracer('lifecycle');
const childScope = instrumentScopeLifecycle(createContainerScope(), {
  tracer,
  spanPrefix: 'orders.scope',
  attributes: { 'deployment.env': 'production' },
  emitEvents: true
});
await childScope.init();
await childScope.dispose();

// Booting and disposing the full generated container:
await using container = await bootstrapAppContainer();
await container.orderPublisher.publish('ord-900');
```

</details>

---

## Configuration & API Surface

All exports live under `@sateen/plugin-otel` (`"sideEffects": false`, `"cdi": "./dist/cdi-spi.json"`):

### Decorators, Interceptors & Lifecycle Bridge

| Export | Type / Signature | Default / Behavior |
| :--- | :--- | :--- |
| `@Traced(input?)` | `string \| TracedOptions` | Binds `TracedInterceptor` on a class or method; defaults to `'<ClassName>.<methodName>'`. |
| `TracedInterceptor` | `new (tracer?: OtelTracer)` | `@Singleton()` `MethodInterceptor`; defaults to `NOOP_OTEL_TRACER`. |
| `@Metered(input?)` | `string \| MeteredOptions` | Binds `MeteredInterceptor` on a class or method; defaults to `'<ClassName>.<methodName>'`. |
| `MeteredInterceptor` | `new (meter?: OtelMeter, clock?: OtelClock)` | `@Singleton()` `MethodInterceptor`; defaults to `NOOP_OTEL_METER` and `SystemOtelClock`. |
| `OtelEventSpanObserver` | `new (tracer?: OtelTracer)` | `@Singleton()` observing `{ event: 'OtelTracedEvent' }` via both `@Observes` and `@ObservesAsync`. |
| `CdiLifecycleSpanEvent` | `new (scopeName, stage, spanName, spanAttributes?, spanError?)` | Implements `OtelTracedEvent`; fired when `instrumentScopeLifecycle` has `emitEvents: true`. |
| `instrumentScopeLifecycle` | `(scope, options?: ScopeLifecycleInstrumentationOptions) => scope` | Wraps `scope.init()` (`<prefix>.init`) and `scope.dispose()` (`<prefix>.dispose`) in spans. |

### `TracedOptions`

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `name` | `string` | `'<ClassName>.<methodName>'` | Explicit span operation name. |
| `kind` | `number` | `undefined` | Numeric OpenTelemetry `SpanKind` (`0` INTERNAL, `1` SERVER, `2` CLIENT, `3` PRODUCER, `4` CONSUMER). |
| `attributes` | `OtelAttributes` | `undefined` | Static attributes merged alongside `'code.namespace'` and `'code.function'`. |
| `useActiveSpan` | `boolean` | `true` | Uses `tracer.startActiveSpan` when supported; falls back to `tracer.startSpan`. |
| `recordResultError` | `boolean` | `false` | When `true`, returning `{ ok: false, error }` records an exception and sets `OTEL_SPAN_STATUS_CODE.ERROR`. |

### `MeteredOptions`

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `name` | `string` | `'<ClassName>.<methodName>'` | Base metric prefix for `.calls`, `.errors`, `.duration`, and optional `.active`. |
| `description` | `string` | `undefined` | Human-readable description forwarded to `createCounter` / `createHistogram` / `createUpDownCounter`. |
| `unit` | `string` | `'ms'` | Measurement unit for `<name>.duration` (`calls`, `errors`, and `active` use `'1'`). |
| `attributes` | `OtelAttributes` | `undefined` | Static low-cardinality attributes merged alongside `'code.namespace'` and `'code.function'`. |
| `trackInFlight` | `boolean` | `false` | When `true`, increments/decrements `<name>.active` on an `OtelUpDownCounter` (`+1` / `-1`). |
| `countResultError` | `boolean` | `false` | When `true`, returning `{ ok: false, error }` increments `<name>.errors`. |

### `ScopeLifecycleInstrumentationOptions`

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `tracer` | `OtelTracer` | `NOOP_OTEL_TRACER` | Tracer receiving `<spanPrefix>.init` and `<spanPrefix>.dispose` spans. |
| `spanPrefix` | `string` | `'cdi.scope'` | Prefix for lifecycle span names. |
| `attributes` | `OtelAttributes` | `undefined` | Static attributes merged alongside `'cdi.scope'` and `'cdi.lifecycle.stage'`. |
| `emitEvents` | `boolean` | `false` | When `true`, fires `CdiLifecycleSpanEvent` via `fireAsync` after `init()` and before `dispose()` finishes. |

### Contracts, Constants, Test Recorders & Helpers

| Export | Kind | Notes |
| :--- | :--- | :--- |
| `OtelTracer`, `OtelMeter`, `OtelClock` | `interface` + `defineContract<T>` | Structural OpenTelemetry contracts + runtime DI contract tokens. |
| `OtelSpan`, `OtelSpanOptions`, `OtelSpanStatus`, `OtelSpanStatusCode` | Types / Interfaces | Structural `Span` API and status shapes. |
| `OtelCounter`, `OtelHistogram`, `OtelUpDownCounter`, `OtelMetricOptions` | Types / Interfaces | Structural `Meter` instrument APIs. |
| `OtelAttributeScalar`, `OtelAttributeValue`, `OtelAttributes` | Types | Scalar and homogeneous array attribute types. |
| `OtelTracedEvent`, `CdiLifecycleStage` | Interface / Type | Event contract and `'init' \| 'dispose'` union. |
| `OTEL_SPAN_STATUS_CODE` | Constant | `{ UNSET: 0, OK: 1, ERROR: 2 }`. |
| `NOOP_OTEL_TRACER`, `NOOP_OTEL_METER` | Constants | Shared zero-allocation fallback implementations. |
| `SystemOtelClock` | `@Vetoed()` class | Default `performance.now()` clock. |
| `InMemoryOtelTracer`, `RecordedOtelSpan` | `@Vetoed()` class / Type | `AsyncLocalStorage`-backed parent/child span recorder (`activeSpan`, `finishedSpans`, `clear()`). |
| `InMemoryOtelMeter`, `RecordedMetricPoint` | `@Vetoed()` class / Type | In-memory metric recorder (`getCounterPoints`, `getHistogramPoints`, `getUpDownCounterPoints`, `clear()`). |
| `OtelErrResultShape`, `isErrResultLike`, `isPromiseLike`, `toRecordableException`, `toErrorMessage` | Type / Helpers | Structural `Result` error detection and exception normalization helpers. |

---

## Testing

`InMemoryOtelTracer` and `InMemoryOtelMeter` are marked `@Vetoed()` so they never accidentally enter production containers. In `TestDeployment` tests, declare lightweight `@Singleton()` subclasses (or `@Produces()` providers) to assert recorded parent/child spans, error statuses, and deterministic latencies:

```ts
@Singleton() class TestOtelTracer extends InMemoryOtelTracer implements OtelTracer {}
@Singleton() class TestOtelMeter extends InMemoryOtelMeter implements OtelMeter {}

await using deployment = await TestDeployment.create()
  .addClasses(OrderService, TracedInterceptor, MeteredInterceptor, TestOtelTracer, TestOtelMeter)
  .boot();

await deployment.get(OrderService).placeOrder('ord-1');
expect(deployment.get(TestOtelTracer).finishedSpans.map(s => s.name)).toEqual(['orders.place']);
expect(deployment.get(TestOtelMeter).getCounterPoints('orders.place.calls')).toHaveLength(1);
```

<details>
<summary>Full runnable example (asserting parent/child spans, in-flight gauges, and deterministic OtelClock durations)</summary>

```ts
import { Singleton } from '@sateen/cdi';
import {
  InMemoryOtelMeter,
  InMemoryOtelTracer,
  Metered,
  MeteredInterceptor,
  OTEL_SPAN_STATUS_CODE,
  type OtelClock,
  type OtelMeter,
  type OtelTracer,
  Traced,
  TracedInterceptor
} from '@sateen/plugin-otel';
import { TestDeployment } from '@sateen/test-harness';
import { expect, it } from 'vitest';

@Singleton()
class TestOtelTracer extends InMemoryOtelTracer implements OtelTracer {}

@Singleton()
class TestOtelMeter extends InMemoryOtelMeter implements OtelMeter {}

@Singleton()
class FakeOtelClock implements OtelClock {
  private currentMs = 1_000;
  public advance(deltaMs: number): void {
    this.currentMs += deltaMs;
  }
  public now(): number {
    return this.currentMs;
  }
}

@Singleton()
class PriceLookupService {
  public constructor(private readonly clock: FakeOtelClock) {}

  @Traced('catalog.price')
  public getPrice(sku: string): number {
    this.clock.advance(12);
    return sku === 'BAD' ? (() => { throw new Error('Invalid SKU'); })() : 2500;
  }
}

@Singleton()
class CheckoutService {
  public constructor(
    private readonly prices: PriceLookupService,
    private readonly clock: FakeOtelClock
  ) {}

  @Traced('checkout.quote')
  @Metered({ name: 'checkout.quote', trackInFlight: true })
  public async quote(sku: string): Promise<number> {
    this.clock.advance(5);
    return this.prices.getPrice(sku);
  }
}

it('records nested parent-child spans, duration histograms, and active in-flight deltas', async () => {
  await using deployment = await TestDeployment.create()
    .addClasses(
      TestOtelTracer,
      TestOtelMeter,
      FakeOtelClock,
      TracedInterceptor,
      MeteredInterceptor,
      PriceLookupService,
      CheckoutService
    )
    .boot();

  const checkout = deployment.get(CheckoutService);
  const tracer = deployment.get(TestOtelTracer);
  const meter = deployment.get(TestOtelMeter);

  expect(await checkout.quote('SKU-1')).toBe(2500);

  const parent = tracer.finishedSpans.find(s => s.name === 'checkout.quote');
  const child = tracer.finishedSpans.find(s => s.name === 'catalog.price');
  expect(child?.parentSpanId).toBe(parent?.spanId);
  expect(parent?.status?.code).toBe(OTEL_SPAN_STATUS_CODE.OK);
  expect(meter.getHistogramPoints('checkout.quote.duration')[0]?.value).toBe(17);
  expect(meter.getUpDownCounterPoints('checkout.quote.active').map(p => p.value)).toEqual([1, -1]);
});
```

</details>

---

## Diagnostics & Common Pitfalls

| Error Code / Symptom | Cause | Fix |
| :--- | :--- | :--- |
| `AMBIGUOUS_BINDING` (`96502`) | Multiple `@Singleton()` or `@Produces()` beans implement `OtelTracer` or `OtelMeter` in the same container. | Keep one production provider per contract, or mark test overrides with `@Alternative()` (or `TestDeployment.create().addAlternatives(...)`). |
| `INVALID_INTERCEPTOR_TARGET` (`96507`) | `@Traced` or `@Metered` applied to a bean or method that cannot be subclass-intercepted (for example, a non-managed class or private method). | Apply `@Traced` / `@Metered` only on public methods (or classes) of CDI-managed beans. |
| Returned `err(...)` shows `OK` span / `0` errors | `recordResultError` (on `@Traced`) and `countResultError` (on `@Metered`) default to `false` so returned values are treated as normal completions unless opted in. | Pass `@Traced({ recordResultError: true })` and/or `@Metered({ countResultError: true })`. |
| No spans or metrics exported at runtime | No `OtelTracer` or `OtelMeter` bean is bound in the container, so interceptors fall back to `NOOP_OTEL_TRACER` / `NOOP_OTEL_METER`. | Register a `@Produces()` provider returning `trace.getTracer(...)` / `metrics.getMeter(...)`. |

---

## Under the Hood

<details>
<summary>How generated subclass interceptors, structural Result checks, and SPI auto-discovery work</summary>

1. **Zero-Overhead Generated Subclass Interception**: `@sateen/plugin-otel` publishes `"cdi": "./dist/cdi-spi.json"`, registering `TracedInterceptor`, `MeteredInterceptor`, and `OtelEventSpanObserver` with `@sateen/cdi`. When `sateen generate` compiles your project, only beans decorated with `@Traced` or `@Metered` get lightweight generated interceptor subclasses—uninstrumented beans pay zero runtime overhead and unused plugin exports tree-shake out completely.
2. **Loose Structural `Result` Integration**: `isErrResultLike(value)` checks `{ ok: false, error: ... }` structurally without importing `@sateen/plugin-resilience`. You can opt into `Result` error recording (`recordResultError: true` / `countResultError: true`) regardless of whether `@sateen/plugin-resilience` is installed.
3. **Safe `AsyncLocalStorage` Propagation in Tests**: `InMemoryOtelTracer` uses Node's `AsyncLocalStorage` inside `startActiveSpan` to link nested `parentSpanId` values accurately across `async`/`await` boundaries, matching `@opentelemetry/api` `ContextManager` behavior without installing any OpenTelemetry runtime SDK.
4. **Instrument Caching**: `MeteredInterceptor` caches `calls`, `errors`, `duration`, and optional `active` handles per `baseName|trackInFlight` key so hot paths never recreate OpenTelemetry instruments on every invocation.

</details>

---

## Related Guides

- [Interceptors & Decorators](../../../docs/core-cdi/interceptors-and-decorators.md)
- [Resilience & Checked `@throws` Guide](../../resilience/docs/guide.md)
- [Lifecycle, `@Startup` & Events](../../../docs/core-cdi/lifecycle-startup-and-events.md)
- [In-Container Testing with `TestDeployment`](../../../docs/testing/test-deployment.md)
- [Official Plugins Hub](../../../docs/plugins.md)
