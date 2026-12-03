# @sateen/test-harness

Real-DI micro-deployment testing for `@sateen/cdi`. Boot isolated dependency graphs in milliseconds across Vitest, Jest, and `node:test`—with zero pre-test codegen and zero mocking frameworks.

[Full Guide](../../docs/testing/test-deployment.md) &nbsp;·&nbsp; [Docs Hub](../../docs/README.md) &nbsp;·&nbsp; [Plugins Hub](../../docs/plugins.md) &nbsp;·&nbsp; [Apache-2.0](./LICENSE)

---

## Install

```bash
pnpm add -D @sateen/test-harness
```

Requires `@sateen/cdi` and `typescript >= 5.0.0`.

## Quickstart

Assemble only the real classes under test, replace external I/O boundaries with plain stateful fakes via `.addAlternatives(...)`, and let `await using` dispose every `@PreDestroy` hook automatically:

```ts
import { TestDeployment, type TestDeploymentSlice } from '@sateen/test-harness';
import { CheckoutService, LoyaltyDiscountRule, PaymentGateway } from './billing';

class FakePaymentGateway implements PaymentGateway {
  public readonly charges: Array<{ orderId: string; cents: number }> = [];

  public charge(orderId: string, cents: number): string {
    this.charges.push({ orderId, cents });
    return `fake:${orderId}`;
  }
}

const billingSlice: TestDeploymentSlice = builder =>
  builder.addClasses(CheckoutService, LoyaltyDiscountRule);

await using deployment = await TestDeployment.create()
  .apply(billingSlice)
  .addAlternatives(FakePaymentGateway)
  .bindExternals({ currency: 'USD' })
  .boot();

const receipt = deployment.get(CheckoutService).chargeOrder('ord-100', 4200);
expect(deployment.get(PaymentGateway)).toBeInstanceOf(FakePaymentGateway);
expect(deployment.get(FakePaymentGateway).charges).toHaveLength(1);
expect(receipt.status).toBe('settled');
```

## What's Included

- **Test Enrichment (`createCdiTest` & `deployment.resolve(...)`):** Inject resolved beans directly into Vitest tests via `@sateen/test-harness/vitest` with automatic per-test teardown, or destructure typed token maps runner-agnostically with `deployment.resolve(...)` ([Core Patterns](../../docs/testing/test-deployment.md#core-patterns)).
- **Deterministic Event Recording (`deployment.recordEvents(...)`):** Capture synchronous and asynchronous CDI events into a disposable `EventRecorder` with `events`, `last`, `count`, `clear()`, and `waitForNext({ timeoutMs?, predicate? })` ([Core Patterns](../../docs/testing/test-deployment.md#core-patterns)).
- **Negative Deployment Assertions (`.expectFailure(...)`):** Assert expected `CdiDeploymentError` symbolic or numeric diagnostic codes while automatically suppressing matching IDE/LSP squiggles on that test chain ([Core Patterns](../../docs/testing/test-deployment.md#core-patterns)).
- **Reusable Slices & Stateful `@Alternative` Fakes:** Compose collaborator sets via `TestDeploymentSlice`, swap external boundaries with plain unannotated fakes, and run deterministic `@Startup()` phases via `runStartupTasks(...)` ([Core Patterns](../../docs/testing/test-deployment.md#core-patterns)).
- **Runner-Agnostic Dual ESM + CJS Loading:** Runs identically across Vitest, Jest, and `node:test` with demand-driven import crawling and live IDE unused-binding warnings (`96527`) ([Diagnostics & Common Pitfalls](../../docs/testing/test-deployment.md#diagnostics--common-pitfalls)).

## Exported Subpaths

| Subpath | Purpose |
| :--- | :--- |
| `@sateen/test-harness` (`.`) | Fluent `TestDeployment` builder, `TestDeploymentSlice`, `deployment.resolve(...)`, `deployment.recordEvents(...)`, `.expectFailure(...)`, scoped contexts, demand-driven workspace indexer, and dual ESM/CJS runtime loaders. |
| `@sateen/test-harness/vitest` | Optional Vitest fixture adapter (`createCdiTest`) booting and disposing an isolated `TestDeployment` per test with typed injected bean fixtures. |

## Documentation

- [In-Container Testing with `TestDeployment`](../../docs/testing/test-deployment.md)
- [Docs Hub](../../docs/README.md) · [Plugins Hub](../../docs/plugins.md) · [License (Apache-2.0)](./LICENSE)
