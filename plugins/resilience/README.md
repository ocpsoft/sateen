# @sateen/plugin-resilience

Zero-dependency fault-tolerance CDI interceptors (`@Retry`, `@Timeout`, `@CircuitBreaker`, `@Fallback`), discriminated `Result<Value, Error>` helpers, erased `Throws<Return, Error>` brands, and opt-in compile-time / live IDE `@throws` validation (`@sateen/plugin-resilience/codegen`) for `@sateen/cdi`.

[Full Guide](./docs/guide.md) &nbsp;·&nbsp; [Plugins Hub](../../docs/plugins.md) &nbsp;·&nbsp; [Docs Hub](../../docs/README.md) &nbsp;·&nbsp; [Apache-2.0](./LICENSE)

---

## Install

```bash
pnpm add @sateen/cdi @sateen/plugin-resilience
```

## Quickstart

Stack composable fault-tolerance interceptors on any CDI bean method—working identically across thrown exceptions and `Result` error branches—then boot and dispose your generated container:

```ts
import { Singleton } from '@sateen/cdi';
import { CircuitBreaker, err, Fallback, ok, type Result, Retry, Timeout } from '@sateen/plugin-resilience';

@Singleton()
export class PaymentGateway {
  @Fallback(() => ok({ status: 'queued' as const }))
  @CircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 30_000, mode: 'result' })
  @Retry({ maxAttempts: 3, baseDelayMs: 50, jitter: 0.1 })
  @Timeout({ timeoutMs: 1_500, mode: 'result' })
  public async charge(orderId: string): Promise<Result<{ status: 'paid' | 'queued' }, Error>> {
    const res = await fetch(`https://payments.example/charge/${orderId}`, { method: 'POST' });
    return res.ok ? ok({ status: 'paid' }) : err(new Error(`Upstream ${res.status}`));
  }
}

// Boot & dispose the generated container:
// await using container = await bootstrapAppContainer();
// const outcome = await container.paymentGateway.charge('ord-42');
```

## What's Included

- **Composable resilience interceptors** — `@Retry`, `@Timeout`, `@CircuitBreaker` (`closed -> open -> half-open`), and `@Fallback` handling both thrown exceptions and `ErrResult` values ([Retry](./docs/guide.md#1-retrying-transient-failures-with-retry), [Timeout](./docs/guide.md#2-enforcing-deadlines-with-timeout), [Circuit Breaker](./docs/guide.md#3-isolating-failing-dependencies-with-circuitbreaker), [Fallback](./docs/guide.md#4-graceful-degradation-with-fallback)).
- **Discriminated `Result` utilities** — Lightweight `ok`, `err`, `isOk`, `isErr`, `isResult`, `unwrapOr`, `trySync`, and `tryAsync` helpers with zero dependencies ([Result Helpers](./docs/guide.md#5-discriminated-result-helpers)).
- **Opt-in compile-time & IDE `@throws` checking** — Enforce `Throws<Return, Error>` and `/** @throws {E} */` contracts across builds and live IDE buffers (`UNHANDLED_THROWS`, `96519`) ([Checked `@throws`](./docs/guide.md#6-compile-time--live-ide-checked-throws)).
- **Zero-sleep deterministic testing** — Replace `ResilienceClock` with `VirtualResilienceClock` in `TestDeployment` tests to advance retries, deadlines, and circuit cooldowns instantaneously ([Testing](./docs/guide.md#testing)).

## Exported Subpaths

| Subpath | Purpose |
| :--- | :--- |
| `@sateen/plugin-resilience` | `@Retry`, `@Timeout`, `@CircuitBreaker`, `@Fallback` decorators & interceptors, `Result` / `Throws` helpers, `ResilienceClock`, `VirtualResilienceClock`, `BackoffStrategy`, `CircuitBreakerRegistry`, and error classes. |
| `@sateen/plugin-resilience/codegen` | `ThrowsValidationExtension`, `createThrowsValidationExtension`, `createAutoDiscoveredCdiExtension`, and `CdiResiliencePluginConfig` module augmentation. |

## Documentation

- [Resilience & Checked `@throws` Guide](./docs/guide.md)
- [Official Plugins Hub](../../docs/plugins.md)
- [Sateen Documentation Hub](../../docs/README.md)
- [Apache-2.0 License](./LICENSE)
