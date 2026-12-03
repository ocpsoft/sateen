---
title: Resilience & Checked Throws Guide
group: Official Plugins
description: Fault-tolerance CDI method interceptors (@Retry, @Timeout, @CircuitBreaker, @Fallback), Result<V, E> helpers, and opt-in compile-time/IDE checked @throws validation for @sateen/cdi.
---

# Resilience & Checked `@throws` (`@sateen/plugin-resilience`)

Distributed calls fail in predictable ways—transient network blips, slow upstreams, cascading outages, and unhandled domain errors. `@sateen/plugin-resilience` gives you composable CDI fault-tolerance interceptors (`@Retry`, `@Timeout`, `@CircuitBreaker`, `@Fallback`), zero-dependency `Result<Value, Error>` helpers, and opt-in compile-time checked `@throws` verification across `sateen generate` and live IDE buffers.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../README.md) &nbsp;·&nbsp; [Plugins Hub](../../../docs/plugins.md) &nbsp;·&nbsp; [Docs Hub](../../../docs/README.md)

---

## Quickstart

Install `@sateen/plugin-resilience` alongside `@sateen/cdi`. Its published `cdi-spi.json` manifest registers all four interceptors automatically during `sateen generate`:

```bash
pnpm add @sateen/cdi @sateen/plugin-resilience
```

Decorate an external-facing service with stacked resilience policies—outer decorators wrap inner decorators—and boot/dispose your generated container:

```ts
// src/payment-gateway.ts
import { Singleton } from '@sateen/cdi';
import { CircuitBreaker, err, Fallback, ok, type Result, Retry, Timeout } from '@sateen/plugin-resilience';

export type ChargeReceipt = { readonly orderId: string; readonly source: 'live' | 'fallback' };

@Singleton()
export class PaymentGateway {
  @Fallback({ fallbackMethod: 'queueOfflineCharge' })
  @CircuitBreaker({ name: 'payments.charge', failureThreshold: 5, resetTimeoutMs: 30_000, mode: 'result' })
  @Retry({ maxAttempts: 3, baseDelayMs: 50, multiplier: 2, jitter: 0.1 })
  @Timeout({ timeoutMs: 1_500, mode: 'result' })
  public async charge(orderId: string): Promise<Result<ChargeReceipt, Error>> {
    const response = await fetch(`https://payments.example/orders/${orderId}`, { method: 'POST' });
    return response.ok ? ok({ orderId, source: 'live' }) : err(new Error(`HTTP ${response.status}`));
  }

  public queueOfflineCharge(orderId: string, _failure: unknown): Result<ChargeReceipt, Error> {
    return ok({ orderId, source: 'fallback' });
  }
}
```

```ts
// src/main.ts
import { bootstrapAppContainer } from './cdi-container.gen';

await using container = await bootstrapAppContainer();
const outcome = await container.paymentGateway.charge('ord-42');
console.log(outcome);
// Container disposes automatically at block exit (or call `await container.dispose()`)
```

---

## Core Patterns

### 1. Retrying Transient Failures with `@Retry`

`@Retry(options?)` re-executes synchronous and asynchronous methods up to `maxAttempts` (default `3`), sleeping between async attempts via injectable `BackoffStrategy` (`ExponentialBackoffStrategy`) and `ResilienceClock` (`SystemResilienceClock`). Both thrown exceptions and returned `ErrResult` values trigger retries by default (`retryOnResultErr: true`), filtered by an optional `retryIf(failure, attempt)` predicate.

```ts
@Singleton()
export class EmailSender {
  @Retry({ maxAttempts: 4, baseDelayMs: 100, maxDelayMs: 2_000, retryIf: err => err instanceof TransientError })
  public async sendInvoice(invoiceId: string): Promise<void> {
    // Retries up to 4 total attempts on TransientError with exponential backoff
  }
}
```

<details>
<summary>Full runnable example (selective retries across exceptions and Result errors)</summary>

```ts
import { Singleton } from '@sateen/cdi';
import { err, ok, type Result, Retry } from '@sateen/plugin-resilience';
import { bootstrapAppContainer } from './cdi-container.gen';

export class TransientNetworkError extends Error {}
export class PaymentDeclinedError extends Error {}

@Singleton()
export class BillingClient {
  @Retry({
    maxAttempts: 3,
    baseDelayMs: 50,
    multiplier: 2,
    jitter: 0.1,
    retryIf: failure => failure instanceof TransientNetworkError
  })
  public async capture(orderId: string): Promise<string> {
    return `captured:${orderId}`;
  }

  @Retry({
    maxAttempts: 3,
    baseDelayMs: 25,
    retryOnResultErr: true,
    retryIf: failure => failure !== 'fatal'
  })
  public async verifyBalance(accountId: string): Promise<Result<number, 'transient' | 'fatal'>> {
    return accountId.startsWith('acct-') ? ok(10_000) : err('fatal');
  }
}

await using container = await bootstrapAppContainer();
await container.billingClient.capture('ord-100');
```

</details>

### 2. Enforcing Deadlines with `@Timeout`

`@Timeout(timeoutMs | options)` races asynchronous calls against an `AbortController`-cleaned clock deadline (and checks elapsed duration on synchronous calls). By default (`mode: 'throw'`), expiry throws or rejects with `ResilienceTimeoutError`; set `mode: 'result'` to return `err(ResilienceTimeoutError)` (or supply `createError` for a domain-specific error).

```ts
@Singleton()
export class PdfExporter {
  @Timeout({ timeoutMs: 2_000, mode: 'result' })
  public async exportInvoice(invoiceId: string): Promise<Result<Uint8Array, ResilienceTimeoutError>> {
    return ok(new TextEncoder().encode(invoiceId));
  }
}
```

<details>
<summary>Full runnable example (shorthand deadline and custom domain timeout error)</summary>

```ts
import { Singleton } from '@sateen/cdi';
import { ok, type Result, Timeout } from '@sateen/plugin-resilience';
import { bootstrapAppContainer } from './cdi-container.gen';

export class ReportDeadlineError extends Error {
  public constructor(public readonly deadlineMs: number) {
    super(`Report exceeded ${deadlineMs}ms deadline`);
  }
}

@Singleton()
export class ReportGenerator {
  // Shorthand numeric deadline — rejects with ResilienceTimeoutError on expiry
  @Timeout(1_000)
  public async quickSummary(orderId: string): Promise<string> {
    return `summary:${orderId}`;
  }

  // Structured deadline returning ErrResult<ReportDeadlineError>
  @Timeout({
    timeoutMs: 3_000,
    mode: 'result',
    createError: ctx => new ReportDeadlineError(ctx.timeoutMs)
  })
  public async fullLedger(accountId: string): Promise<Result<string, ReportDeadlineError>> {
    return ok(`ledger:${accountId}`);
  }
}

await using container = await bootstrapAppContainer();
await container.reportGenerator.fullLedger('acct-9');
```

</details>

### 3. Isolating Failing Dependencies with `@CircuitBreaker`

`@CircuitBreaker(options?)` tracks consecutive failures per circuit key (`name ?? '<ClassName>.<methodName>'`) in an injectable `CircuitBreakerRegistry` (`InMemoryCircuitBreakerRegistry` by default). After `failureThreshold` failures (default `5`), the circuit opens for `resetTimeoutMs` (default `30_000`), short-circuiting calls with `CircuitBreakerOpenError` (`mode: 'throw'` or `'result'`) before probing up to `halfOpenMaxCalls` (default `1`) requests in `'half-open'` state.

```ts
@Singleton()
export class CacheClient {
  @CircuitBreaker({ name: 'redis.get', failureThreshold: 3, resetTimeoutMs: 10_000, halfOpenMaxCalls: 2 })
  public async get(key: string): Promise<string | undefined> {
    return key;
  }
}
```

<details>
<summary>Full runnable example (shared circuit key, filtering failures, and inspecting circuit snapshots)</summary>

```ts
import { Singleton } from '@sateen/cdi';
import {
  CircuitBreaker,
  CircuitBreakerRegistry,
  InMemoryCircuitBreakerRegistry
} from '@sateen/plugin-resilience';
import { bootstrapAppContainer } from './cdi-container.gen';

@Singleton()
export class AppCircuitRegistry extends InMemoryCircuitBreakerRegistry implements CircuitBreakerRegistry {}

@Singleton()
export class ShippingQuoteClient {
  @CircuitBreaker({
    name: 'shipping.api',
    failureThreshold: 3,
    resetTimeoutMs: 15_000,
    halfOpenMaxCalls: 2,
    halfOpenSuccessThreshold: 2,
    recordFailureIf: failure => !(failure instanceof RangeError)
  })
  public async fetchRates(postalCode: string): Promise<number> {
    return postalCode.length * 100;
  }
}

await using container = await bootstrapAppContainer();
await container.shippingQuoteClient.fetchRates('27601');
const snapshot = container.appCircuitRegistry.getSnapshot('shipping.api');
console.log(snapshot?.state, snapshot?.consecutiveFailures);
```

</details>

### 4. Graceful Degradation with `@Fallback`

`@Fallback(handler | options)` intercepts thrown exceptions and `ErrResult` returns (`handleResultErr: true` by default) and recovers via either an inline callback `(failure, context) => value` or a sibling bean method `fallbackMethod` invoked with `(...args, failure)`. Use `fallbackIf(failure)` to recover only from selected errors while letting fatal errors propagate.

```ts
@Singleton()
export class ShippingEstimator {
  @Fallback({ fallbackMethod: 'defaultFlatRate', fallbackIf: err => !(err instanceof RangeError) })
  public async estimate(postalCode: string): Promise<number> {
    throw new Error(`Carrier offline for ${postalCode}`);
  }

  public defaultFlatRate(postalCode: string, _failure: unknown): number {
    return postalCode.startsWith('9') ? 1_299 : 899;
  }
}
```

<details>
<summary>Full runnable example (inline fallback handler and sibling fallbackMethod)</summary>

```ts
import { Singleton } from '@sateen/cdi';
import { Fallback, ok, type Result } from '@sateen/plugin-resilience';
import { bootstrapAppContainer } from './cdi-container.gen';

@Singleton()
export class CatalogClient {
  // Inline fallback callback
  @Fallback(() => ok({ priceCents: 0, cached: true }))
  public async fetchPrice(_sku: string): Promise<Result<{ priceCents: number; cached: boolean }, Error>> {
    throw new Error('Catalog unavailable');
  }

  // Sibling method receives original arguments followed by the caught failure
  @Fallback({ fallbackMethod: 'fallbackDescription' })
  public async describe(sku: string): Promise<string> {
    throw new Error(`Timeout fetching ${sku}`);
  }

  public fallbackDescription(sku: string, failure: unknown): string {
    const reason = failure instanceof Error ? failure.message : String(failure);
    return `Unavailable item ${sku} (${reason})`;
  }
}

await using container = await bootstrapAppContainer();
console.log(await container.catalogClient.describe('SKU-7'));
```

</details>

### 5. Discriminated `Result` Helpers

Model expected domain failures as plain values with `ok(value)` and `err(error)`, narrow them with `isOk` / `isErr` / `isResult`, unwrap defaults with `unwrapOr`, and bridge throwing libraries cleanly via `trySync(fn, mapError?)` and `tryAsync(fn, mapError?)`.

```ts
const parsed = trySync(() => JSON.parse(rawPayload) as { readonly id: string }, cause => new Error(String(cause)));
const orderId = isOk(parsed) ? parsed.value.id : 'unknown';
const total = unwrapOr(await tryAsync(() => loadOrderTotal(orderId)), 0);
```

<details>
<summary>Full runnable example (wrapping throwing calls into typed Result values)</summary>

```ts
import { err, isErr, isOk, ok, type Result, tryAsync, trySync, unwrapOr } from '@sateen/plugin-resilience';

export class ParseError extends Error {}

export function parseDiscountPercent(raw: string): Result<number, ParseError> {
  const parsed = trySync(
    () => Number.parseFloat(raw),
    cause => new ParseError(`Invalid input: ${String(cause)}`)
  );
  if (isErr(parsed) || Number.isNaN(parsed.value) || parsed.value < 0 || parsed.value > 100) {
    return err(new ParseError(`Discount out of range: ${raw}`));
  }
  return ok(parsed.value);
}

export async function loadWithDefault(fetcher: () => Promise<number>): Promise<number> {
  const result = await tryAsync(fetcher, cause => new Error(String(cause)));
  return isOk(result) ? result.value : unwrapOr(result, 0);
}
```

</details>

### 6. Compile-Time & Live IDE Checked `@throws`

Use the erased compile-time type brand `Throws<ReturnType, ErrorUnion>` (zero runtime overhead—resolves directly to `ReturnType`, including `Promise<Throws<V, E>>` and `Throws<Promise<V>, E>`) or JSDoc `/** @throws {E} */` to declare checked domain exceptions on CDI contracts and beans. Enable `@sateen/plugin-resilience/codegen` (`ThrowsValidationExtension`) in `beans.json` or `sateen.config.json` to fail builds and surface live IDE squiggles (`UNHANDLED_THROWS`, `96519`) whenever a caller omits handling or an implementation declares an error not permitted by its interface.

```ts
export class QuotaExceededError extends Error {}

export interface LedgerWriter {
  append(entry: string): Throws<Promise<void>, QuotaExceededError>;
}
```

Enable auto-discovered checking in `beans.json` / `sateen.config.json` (**opt-in by default** so installing `@sateen/plugin-resilience` for runtime interceptors never breaks existing builds):

```json
{
  "plugins": {
    "resilience": {
      "enabled": true
    }
  }
}
```

<details>
<summary>Full runnable example (checked Throws contract, valid handling patterns, and programmatic registration)</summary>

```ts
import { Singleton } from '@sateen/cdi';
import { Fallback, type Throws, tryAsync } from '@sateen/plugin-resilience';

export class QuotaExceededError extends Error {}

export interface LedgerWriter {
  append(entry: string): Throws<Promise<void>, QuotaExceededError>;
}

@Singleton()
export class SqlLedgerWriter implements LedgerWriter {
  public async append(entry: string): Promise<Throws<void, QuotaExceededError>> {
    if (entry.length > 1_000) {
      throw new QuotaExceededError('Entry too large');
    }
  }
}

@Singleton()
export class OrderAuditService {
  public constructor(private readonly ledger: LedgerWriter) {}

  // Valid option 1: Catch locally (with `await` for async calls)
  public async recordWithTryCatch(entry: string): Promise<boolean> {
    try {
      await this.ledger.append(entry);
      return true;
    } catch {
      return false;
    }
  }

  // Valid option 2: Wrap with tryAsync(...) (or trySync for sync calls, or .catch(...))
  public async recordAsResult(entry: string) {
    return tryAsync(() => this.ledger.append(entry));
  }

  // Valid option 3: Guard with @Fallback(...) on the method or class
  @Fallback(() => undefined)
  public async recordBestEffort(entry: string): Promise<void> {
    await this.ledger.append(entry);
  }

  // Valid option 4: Propagate QuotaExceededError in this method's own Throws<..., QuotaExceededError>
  public async recordStrict(entry: string): Promise<Throws<void, QuotaExceededError>> {
    await this.ledger.append(entry);
  }
}
```

You can also pass `createThrowsValidationExtension({ enabled: true })` (from `@sateen/plugin-resilience/codegen`) directly in `CdiConfig.extensions` or `TestDeployment.create().addExtensions(...)`, or enable via the alias `plugins.resilience.enforceThrows: true`.

</details>

---

## Configuration & API Surface

### `@sateen/plugin-resilience` — Interceptors & Options

| Decorator / Class | Key Options & Defaults | Behavior |
| :--- | :--- | :--- |
| `@Retry(options?)` / `RetryInterceptor(clock?, backoff?)` | `maxAttempts = 3` (min `1`), `baseDelayMs = 50`, `maxDelayMs?`, `multiplier = 2`, `jitter = 0`, `retryOnResultErr = true`, `retryIf?: (failure, attempt) => boolean` | Retries sync calls inline and async calls with `BackoffStrategy` + `ResilienceClock` sleep. |
| `@Timeout(input)` / `TimeoutInterceptor(clock?)` | `number` shorthand OR `{ timeoutMs, mode = 'throw', createError?: (ctx: TimeoutErrorContext) => unknown }` | Races promises with `AbortController` timer cleanup; checks elapsed time on sync calls. |
| `@CircuitBreaker(options?)` / `CircuitBreakerInterceptor(clock?, registry?)` | `name = '<Class>.<method>'`, `failureThreshold = 5`, `resetTimeoutMs = 30000`, `halfOpenMaxCalls = 1`, `halfOpenSuccessThreshold = halfOpenMaxCalls`, `mode = 'throw'`, `async?`, `tripOnResultErr = true`, `recordFailureIf?: (failure) => boolean` | Three-state `closed -> open -> half-open` breaker stored in `CircuitBreakerRegistry`. |
| `@Fallback(input)` / `FallbackInterceptor()` | `FallbackHandler` shorthand OR `{ fallback?, fallbackMethod?, handleResultErr = true, fallbackIf?: (failure) => boolean }` | Recovers from thrown errors and `ErrResult` via inline callback `(failure, ctx)` or `target[fallbackMethod](...args, failure)`. |

### `@sateen/plugin-resilience` — Result, Clocks, Registries & Errors

| Export | Kind | Notes |
| :--- | :--- | :--- |
| `Result<ValueType, ErrorType = Error>`, `OkResult<V>`, `ErrResult<E>`, `Throws<ReturnType, ErrorUnion>` | Types | Discriminated result union and zero-cost erased checked-throws brand. |
| `ok`, `err`, `isOk`, `isErr`, `isResult`, `unwrapOr`, `trySync`, `tryAsync`, `isPromiseLike` | Functions | Runtime result builders, guards, unwrapper, and sync/async exception capture. |
| `ResilienceClock`, `SystemResilienceClock` (`@Vetoed()`), `VirtualResilienceClock` (`@Vetoed()`) | Contract / Classes | Wall-clock and zero-sleep virtual clock (`VirtualClockOptions`: `initialTimeMs = 0`, `autoAdvance = true`; `recordedDelays`, `pendingSleepCount`, `advanceBy`, `setTime`, `reset`). |
| `BackoffStrategy`, `BackoffContext`, `ExponentialBackoffStrategy` (`@Vetoed()`) | Contract / Type / Class | Computes `baseDelayMs * (multiplier ** (attempt - 1))` clamped by `maxDelayMs` with optional `jitter`. |
| `CircuitBreakerRegistry`, `InMemoryCircuitBreakerRegistry` (`@Vetoed()`), `CircuitBreakerSnapshot`, `MutableCircuitEntry` | Contract / Class / Types | Container-scoped state store (`getOrCreateEntry`, `getSnapshot`, `reset`, `resetAll`). |
| `ResilienceTimeoutError`, `CircuitBreakerOpenError`, `CircuitState` | Classes / Type | Typed errors carrying `className`/`methodName`/`timeoutMs` or `circuitKey`/`state`/`remainingResetMs`. |

### `@sateen/plugin-resilience/codegen`

| Export | Type / Signature | Notes |
| :--- | :--- | :--- |
| `ThrowsValidationExtension` | `new (options?: ThrowsValidationExtensionOptions)` | `CdiExtension` (`name = '@sateen/plugin-resilience/codegen'`) validating `Throws<R, E>` and `@throws` (`UNHANDLED_THROWS`, `96519`). |
| `createThrowsValidationExtension` | `(options?: { readonly enabled?: boolean }) => CdiExtension` | Factory for `CdiConfig.extensions` or `TestDeployment.create().addExtensions(...)` (`enabled` defaults to `true` when constructed directly). |
| `createAutoDiscoveredCdiExtension` | `(context) => CdiExtension` | Auto-discovery hook (`"cdiExtension": "./dist/codegen.cjs"`); opt-in unless `plugins.resilience.enabled === true` or `plugins.resilience.enforceThrows === true`. |
| `CdiResiliencePluginConfig` | `{ readonly enabled?: boolean; readonly enforceThrows?: boolean }` | Module augmentation on `CdiPluginConfigs.resilience` (`beans.json` / `sateen.config.*`). |

---

## Testing

`VirtualResilienceClock` and `InMemoryCircuitBreakerRegistry` are marked `@Vetoed()` so they never accidentally enter production containers. Subclass `VirtualResilienceClock` with `@Singleton()` in `TestDeployment` tests to execute retries, timeouts, and circuit-breaker cooldowns instantaneously with zero real `setTimeout` waits:

```ts
@Singleton()
class TestClock extends VirtualResilienceClock implements ResilienceClock {
  public constructor() { super({ autoAdvance: true, initialTimeMs: 1_000 }); }
}

await using deployment = await TestDeployment.create()
  .addClasses(BillingClient, RetryInterceptor, TestClock)
  .boot();

await deployment.get(BillingClient).capture('ord-1');
expect(deployment.get(TestClock).recordedDelays).toEqual([50, 100]);
```

<details>
<summary>Full runnable example (zero-sleep circuit breaker + manual virtual time advancement + checked throws test)</summary>

```ts
import { CdiDeploymentError, Singleton } from '@sateen/cdi';
import {
  CircuitBreaker,
  CircuitBreakerInterceptor,
  CircuitBreakerOpenError,
  CircuitBreakerRegistry,
  InMemoryCircuitBreakerRegistry,
  type ResilienceClock,
  type Throws,
  VirtualResilienceClock
} from '@sateen/plugin-resilience';
import { createThrowsValidationExtension } from '@sateen/plugin-resilience/codegen';
import { TestDeployment } from '@sateen/test-harness';
import { expect, it } from 'vitest';

@Singleton()
class TestVirtualClock extends VirtualResilienceClock implements ResilienceClock {
  public constructor() {
    super({ autoAdvance: true, initialTimeMs: 1_000 });
  }
}

@Singleton()
class TestCircuitRegistry extends InMemoryCircuitBreakerRegistry implements CircuitBreakerRegistry {}

@Singleton()
class PaymentUpstream {
  public healthy = false;

  @CircuitBreaker({ name: 'payments.upstream', failureThreshold: 2, resetTimeoutMs: 5_000 })
  public async charge(): Promise<string> {
    if (!this.healthy) {
      throw new Error('upstream 503');
    }
    return 'charged';
  }
}

it('opens after threshold failures and recovers once virtual time passes resetTimeoutMs', async () => {
  await using deployment = await TestDeployment.create()
    .addClasses(PaymentUpstream, CircuitBreakerInterceptor, TestVirtualClock, TestCircuitRegistry)
    .addExtensions(createThrowsValidationExtension({ enabled: true }))
    .boot();

  const upstream = deployment.get(PaymentUpstream);
  const clock = deployment.get(TestVirtualClock);
  const registry = deployment.get(TestCircuitRegistry);

  await expect(upstream.charge()).rejects.toThrow('upstream 503');
  await expect(upstream.charge()).rejects.toThrow('upstream 503');
  expect(registry.getSnapshot('payments.upstream')?.state).toBe('open');

  // Short-circuits immediately while open
  await expect(upstream.charge()).rejects.toThrow(CircuitBreakerOpenError);

  // Advance virtual clock past 5_000ms cooldown without real sleeping
  clock.advanceBy(5_000);
  upstream.healthy = true;
  await expect(upstream.charge()).resolves.toBe('charged');
  expect(registry.getSnapshot('payments.upstream')?.state).toBe('closed');
});

class QuotaExceededError extends Error {}

@Singleton()
class StrictLedger {
  public append(_entry: string): Throws<void, QuotaExceededError> {
    throw new QuotaExceededError('quota exceeded');
  }
}

@Singleton()
class UncheckedLedgerCaller {
  public constructor(private readonly ledger: StrictLedger) {}

  public record(entry: string): void {
    this.ledger.append(entry); // Unhandled QuotaExceededError -> UNHANDLED_THROWS (96519)
  }
}

it('rejects unhandled checked Throws errors during validate()', () => {
  expect(() =>
    TestDeployment.create()
      .addClasses(StrictLedger, UncheckedLedgerCaller)
      .addExtensions(createThrowsValidationExtension({ enabled: true }))
      .validate()
  ).toThrow(CdiDeploymentError);
});
```

</details>

---

## Diagnostics & Common Pitfalls

| Error Code / Symptom | Cause | Fix |
| :--- | :--- | :--- |
| `UNHANDLED_THROWS` (`96519`) | A CDI bean method calls `this.dep.method(...)` whose `Throws<R, E>` or `@throws {E}` error is unhandled, OR an implementing class declares a checked error not permitted by its interface contract. | Wrap the call in `try { await ... } catch`, `.catch(...)`, `trySync` / `tryAsync`, add `@Fallback(...)`, or propagate the error via `Throws<..., E>` / `@throws {E}` (or align the interface contract). |
| `CONFIGURATION_ERROR` (`96517`) | `@Fallback(...)` received an options object with neither `fallback` nor a valid sibling `fallbackMethod` on the target bean. | Pass an inline handler `@Fallback((err, ctx) => ...)` or a valid method name `{ fallbackMethod: 'myRecoveryMethod' }`. |
| `INVALID_INTERCEPTOR_TARGET` (`96507`) | `@Retry`, `@Timeout`, `@CircuitBreaker`, or `@Fallback` applied to a non-CDI class or private method. | Apply resilience decorators to public methods (or classes) on CDI-managed beans. |
| `@throws` checks do not run during `sateen generate` | Auto-discovered `ThrowsValidationExtension` is opt-in by default. | Add `"plugins": { "resilience": { "enabled": true } }` (or `"enforceThrows": true`) to `beans.json` or `sateen.config.json`. |
| `try { this.dep.asyncOp(); } catch` still triggers `96519` | Calling an `async` / `Promise`-returning method inside `try/catch` without `await` does not catch asynchronous rejections. | `await` the call inside the `try` block, chain `.catch(...)`, or wrap with `tryAsync(...)`. |

---

## Under the Hood

<details>
<summary>How interceptor stacking order, AbortController timeout cleanup, and ThrowsValidationExtension work</summary>

1. **Decorator Execution Order**: TypeScript evaluates stacked method interceptors outside-in. Placing `@Fallback` outermost, then `@CircuitBreaker`, `@Retry`, and `@Timeout` innermost means each retry attempt gets its own timeout budget, repeated failures count toward the circuit breaker, and any final failure or open-circuit error falls cleanly into `@Fallback`.
2. **Leak-Free Timeouts (`AbortController`)**: `TimeoutInterceptor` creates a per-call `AbortController` and passes its `signal` to `clock.sleep(timeoutMs, signal)`. As soon as the target promise resolves or rejects, `abortController.abort()` clears the underlying `setTimeout` immediately so idle handles never keep Node processes alive.
3. **AST-Based `ThrowsValidationExtension`**: During the validation phase of `sateen generate`, `sateen check`, `TestDeployment`, and live `@sateen/cdi/ts-plugin` / `@sateen/lsp` sessions, `ThrowsValidationExtension` inspects `Throws<R, E>` type references and JSDoc `@throws {E}` tags across open file overlays and workspace declarations. Wildcard `Error` or `unknown` error unions opt out of strict narrowing; `never` is ignored.

</details>

---

## Related Guides

- [Interceptors & Decorators](../../../docs/core-cdi/interceptors-and-decorators.md)
- [OpenTelemetry Tracing & Metrics Guide](../../otel/docs/guide.md)
- [Hybrid TypeChecker & IDE / LSP Diagnostics](../../../docs/tooling/ide-and-lsp.md)
- [In-Container Testing with `TestDeployment`](../../../docs/testing/test-deployment.md)
- [Official Plugins Hub](../../../docs/plugins.md)
