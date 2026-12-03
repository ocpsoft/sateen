# Strangler-Fig Migration Playbook: `@sateen/plugin-resilience`

Adopt `@sateen/plugin-resilience` incrementally inside an existing TypeScript service—replacing hand-rolled retry loops, timeout races, and ad-hoc fallbacks one unreliable external boundary at a time.

## Leave Untouched

Do **not** decorate or rewrite the following:
- Pure in-memory domain calculations, deterministic validators, mappers, UI components, and internal helper functions that cannot transiently fail.
- Non-idempotent write endpoints (such as payment charges lacking an idempotency key)—never add `@Retry` until idempotency is guaranteed.
- Existing error handling in stable modules that are not part of the active migration slice (checked `@throws` validation is opt-in by default so untouched code never breaks).

## Phase 1: Wrap One Flaky External Gateway at the Perimeter

1. Install `@sateen/plugin-resilience`—its `cdi-spi.json` manifest registers `RetryInterceptor`, `TimeoutInterceptor`, `CircuitBreakerInterceptor`, and `FallbackInterceptor` automatically during `sateen generate`.
2. Pick one unreliable upstream client (HTTP API, webhook sender, external cache) and replace hand-rolled retry/timeout/fallback loops with stacked decorators in outside-in order (`@Fallback` → `@CircuitBreaker` → `@Retry` → `@Timeout`), narrowing retries with `retryIf`:

```ts
import { Singleton } from '@sateen/cdi';
import { CircuitBreaker, err, Fallback, ok, type Result, Retry, Timeout } from '@sateen/plugin-resilience';

@Singleton()
export class PaymentGateway {
  @Fallback(() => ok({ status: 'queued' as const }))
  @CircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 30_000, mode: 'result' })
  @Retry({ maxAttempts: 3, baseDelayMs: 50, jitter: 0.1 })
  @Timeout({ timeoutMs: 1_500, mode: 'result' })
  public async charge(orderId: string): Promise<Result<{ readonly status: 'paid' | 'queued' }, Error>> {
    const res = await fetch(`https://payments.example/charge/${orderId}`, { method: 'POST' });
    return res.ok ? ok({ status: 'paid' }) : err(new Error(`HTTP ${res.status}`));
  }
}
```

## Phase 2: Replace Slow Timer-Based Tests with `VirtualResilienceClock`

1. Lock the migrated gateway with a zero-sleep `TestDeployment` test binding a `@Singleton()` subclass of `@Vetoed()` `VirtualResilienceClock` (and `InMemoryCircuitBreakerRegistry` when testing breaker transitions):

```ts
import { Singleton } from '@sateen/cdi';
import { type ResilienceClock, RetryInterceptor, VirtualResilienceClock } from '@sateen/plugin-resilience';
import { TestDeployment } from '@sateen/test-harness';

@Singleton()
class TestClock extends VirtualResilienceClock implements ResilienceClock {
  public constructor() {
    super({ autoAdvance: true, initialTimeMs: 1_000 });
  }
}

await using deployment = await TestDeployment.create()
  .addClasses(PaymentGateway, RetryInterceptor, TestClock)
  .boot();
```

## Phase 3: Incrementally Adopt `Result` & Opt-In Checked `Throws<R, E>`

1. Convert expected domain failures at critical boundaries from untyped `throw`s to `Result<V, E>` (`ok`, `err`, `trySync`, `tryAsync`) or erased `Throws<Promise<V>, DomainError>` signatures.
2. Enable `"plugins": { "resilience": { "enabled": true } }` in `beans.json` / `sateen.config.json` once boundary contracts are annotated so `sateen check` and your IDE enforce `UNHANDLED_THROWS` (`96519`) across callers.

## Verification Gate

- Run `npx sateen check`, confirm zero `96507` / `96517` / `96519` diagnostics, and verify resilience tests pass instantaneously via `VirtualResilienceClock`.
- Reference: [Package README](../README.md) · [Resilience & Checked `@throws` Guide](../docs/guide.md)
