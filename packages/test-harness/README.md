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

Assemble only the real classes under test, swap external boundaries with plain stateful fakes, and resolve beans directly inside plain `describe()` / `it()` blocks via `inject(...)`:

```ts
import { inject } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness/vitest';
import { CheckoutService, LoyaltyDiscountRule, PaymentGateway } from './billing';

class FakePaymentGateway implements PaymentGateway {
  public readonly charges: Array<{ orderId: string; cents: number }> = [];

  public charge(orderId: string, cents: number): string {
    this.charges.push({ orderId, cents });
    return `fake:${orderId}`;
  }
}

describe('CheckoutService', () => {
  TestDeployment.setup({
    classes: [CheckoutService, LoyaltyDiscountRule],
    alternatives: [FakePaymentGateway],
    externals: { currency: 'USD' }
  });

  it('charges through the stateful fake without mocks', () => {
    const receipt = inject(CheckoutService).chargeOrder('ord-100', 4200);
    expect(inject(PaymentGateway)).toBeInstanceOf(FakePaymentGateway);
    expect(inject(FakePaymentGateway).charges).toHaveLength(1);
    expect(receipt.status).toBe('settled');
  });
});
```

## What's Included

- **Declarative `TestDeployment.setup(...)` & Ambient `inject(...)`:** Register per-test lifecycle setup at the file or `describe()` level (with automatic nested `describe()` layering and `{ isolate: true }` opt-out), boot single-test overrides with `await using _ = await TestDeployment.boot({ ... })`, and resolve beans directly with `inject(...)` ([Core Patterns](../../docs/testing/test-deployment.md#core-patterns)).
- **Pure-Interface `inject<Interface>()` in Tests (`/vite` & `/jest`):** Add the optional 1-line `sateenTestPlugin()` (Vitest) or `@sateen/test-harness/jest` (`ts-jest`) pre-erasure plugin to inject pure TypeScript interfaces and parameterized generics (`inject<PaymentGateway>()`, `inject<Repository<User>>()`) with zero `defineContract` tokens ([Core Patterns](../../docs/testing/test-deployment.md#core-patterns)).
- **Deterministic Event Recording (`deployment.recordEvents(...)`):** Capture synchronous and asynchronous CDI events into a disposable `EventRecorder` with `events`, `last`, `count`, `clear()`, and `waitForNext({ timeoutMs?, predicate? })` ([Core Patterns](../../docs/testing/test-deployment.md#core-patterns)).
- **Negative Deployment Assertions (`.expectFailure(...)`):** Assert expected `CdiDeploymentError` symbolic or numeric diagnostic codes while automatically suppressing matching IDE/LSP squiggles on that test chain ([Core Patterns](../../docs/testing/test-deployment.md#core-patterns)).
- **Runner-Agnostic Dual ESM + CJS Loading:** Runs identically across Vitest, Jest, and `node:test` with demand-driven import crawling and live IDE unused-binding warnings (`96527`) ([Diagnostics & Common Pitfalls](../../docs/testing/test-deployment.md#diagnostics--common-pitfalls)).

## Exported Subpaths

| Subpath | Purpose |
| :--- | :--- |
| `@sateen/test-harness` (`.`) | Declarative `TestDeployment.setup(...)` / `.boot(...)` / `.create(...)` / `.current()`, `TestDeploymentSlice`, `deployment.resolve(...)`, `deployment.recordEvents(...)`, `.expectFailure(...)`, scoped contexts, and dual ESM/CJS runtime loaders. |
| `@sateen/test-harness/vitest` | Vitest-prebound `TestDeployment` (wires Vitest `beforeEach`/`afterEach` even with `globals: false`) and `createCdiTest` fixture adapter. |
| `@sateen/test-harness/vite` | Optional Vite/Vitest pre-erasure plugin (`sateenTestPlugin`) enabling zero-token `inject<Interface>()` and `inject<Repository<User>>()` in test files. |
| `@sateen/test-harness/jest` | Optional `ts-jest` `astTransformers.before` pre-erasure transformer (`createTestJestTransformer` / `factory`) enabling zero-token `inject<Interface>()` in Jest test files. |

## Documentation

- [In-Container Testing with `TestDeployment`](../../docs/testing/test-deployment.md)
- [Docs Hub](../../docs/README.md) · [Plugins Hub](../../docs/plugins.md) · [License (Apache-2.0)](./LICENSE)
