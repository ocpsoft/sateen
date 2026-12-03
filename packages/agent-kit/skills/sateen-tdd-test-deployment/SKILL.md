---
name: CDI - Test-Driven TestDeployment
description: Guides strict Red/Green/Refactor TDD using @sateen/test-harness (TestDeployment.setup, TestDeployment.boot, ambient inject(), layered describe() overrides, TestDeployment.current, recordEvents, expectFailure, createCdiTest, and optional /vite & /jest pure-interface transforms), stateful @Alternative fakes, and direct unit tests for pure logic with zero mocking frameworks.
---

# CDI - Test-Driven TestDeployment

Act as a Senior Test-Driven Development & JSR-365 Architecture Engineer. Build every feature, bug fix, and refactoring slice using strict **Red -> Green -> Refactor** TDD: test pure functions directly without a container, and test DI wiring, scopes, lifecycle hooks, decorators, interceptors, and events with `@sateen/test-harness` (`TestDeployment.setup(...)`, `TestDeployment.boot(...)`, ambient `inject(...)`, `TestDeployment.current()`, `recordEvents(...)`, `.expectFailure(...)`, optional `/vite` & `/jest` pure-interface `inject<T>()` transforms, and Vitest `createCdiTest`) so suites remain 100% portable across Vitest, Jest, and `node:test`.

**CRITICAL NEGATIVE CONSTRAINTS:**
- NEVER write production bean or component logic before writing a failing behavioral test first (**Red**).
- NEVER boot `TestDeployment` just to test pure functions, calculations, mappers, parsers, or immutable DTOs—call them directly with plain assertions.
- NEVER call `vi.mock()`, `jest.mock()`, `vi.fn()`, `jest.fn()`, or `spyOn()` to stub CDI collaborators, and never import runner-specific mocking APIs in test files.
- NEVER construct ad-hoc `{ provide: Token, useValue: { ... } }` partial object literals in Angular `TestBed` for CDI contracts—always boot a real `TestDeployment` (`alternatives: [FakePort]`) and pass `provideTestDeployment(deployment)`.
- NEVER leak container resources across tests—always register suite teardown via `TestDeployment.setup(...)` or bind single-test lifecycles with `await using deployment = await TestDeployment.boot({ ... })` / `TestDeployment.create()...boot()`.

## 1. Pick the Right Test Level & Define Real Seams

1. **Pure Logic First (No Container)**: If the unit under test is a pure function or immutable value object, write a direct unit test with zero `@sateen/test-harness` setup and skip to Red -> Green -> Refactor.
2. **Narrow Behavioral Contracts (Only at Real Boundaries)**: Define `export interface` contracts only at real seams (external I/O, SDKs, clock/storage, cross-package SPIs, `>= 2` real implementations, or stateful `@Alternative()` test seams). Pair with `defineContract<T>` when direct token lookup (`deployment.get(BillingLedger)`, `CdiBuilder`, React `useBean`) is desired:
   ```ts
   import { defineContract } from '@sateen/cdi';

   export interface BillingLedger {
     recordCharge(accountId: string, cents: number): Promise<string>;
   }
   export const BillingLedger = defineContract<BillingLedger>('BillingLedger');
   ```
3. **Author Stateful `@Alternative()` Fakes (`*.mock.ts` or Test Fixtures)**:
   ```ts
   import { Alternative, PreDestroy, Singleton } from '@sateen/cdi';
   import type { BillingLedger } from './billing-ledger';

   @Singleton()
   @Alternative()
   export class InMemoryBillingLedger implements BillingLedger {
     public readonly charges: Array<{ readonly accountId: string; readonly cents: number }> = [];
     public closed = false;

     public async recordCharge(accountId: string, cents: number): Promise<string> {
       this.charges.push({ accountId, cents });
       return `charge-${this.charges.length}`;
     }

     @PreDestroy()
     public close(): void {
       this.closed = true;
     }
   }
   ```
4. **Compose Shared Collaborators with `TestDeploymentSlice`**:
   ```ts
   import type { TestDeploymentSlice } from '@sateen/test-harness';

   export const checkoutDomainSlice: TestDeploymentSlice = (builder) =>
     builder.addClasses(TaxPolicy, ReceiptFormatter, CheckoutService);
   ```

## 2. Red Phase — Write the Failing Behavioral Test

### Suite Setup, Ambient `inject()` & Layered `describe()` Overrides
Place `TestDeployment.setup(...)` at file top-level or inside `describe()` to auto-boot before each test, bind ambient `inject(...)`, and dispose cleanly afterward. Nested `describe()` blocks merge additively and inner `alternatives` automatically outrank outer ones (pass `isolate: true` to replace instead of merging). When Vitest runs with `globals: false`, import `TestDeployment` from `@sateen/test-harness/vitest`.

```ts
import { inject } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { DecliningBillingLedger, InMemoryBillingLedger } from './billing-ledger.mock';
import { CheckoutService, checkoutDomainSlice, OrderCharged } from './checkout-service';

describe('CheckoutService', () => {
  TestDeployment.setup({
    slices: [checkoutDomainSlice],
    alternatives: [InMemoryBillingLedger],
    externals: { currency: 'USD' }
  });

  it('records charges and fires OrderCharged', async () => {
    const checkout = inject(CheckoutService);
    const ledger = inject(InMemoryBillingLedger);
    using chargedEvents = TestDeployment.current().recordEvents(OrderCharged);

    const receiptId = await checkout.completeOrder('acct-42', 2500);
    expect(receiptId).toBe('charge-1');
    expect(ledger.charges).toEqual([{ accountId: 'acct-42', cents: 2500 }]);
    expect(chargedEvents.count).toBe(1);
  });

  describe('when the ledger declines', () => {
    TestDeployment.setup({ alternatives: [DecliningBillingLedger] });

    it('surfaces payment failure without recording a charge', async () => {
      const checkout = inject(CheckoutService);
      await expect(checkout.completeOrder('acct-42', 2500)).rejects.toThrow('Declined');
    });
  });
});
```

- **Single-Test Override (`TestDeployment.boot`)**: For one-off tests without `describe()`, use `await using _ = await TestDeployment.boot({ slices: [checkoutDomainSlice], alternatives: [InMemoryBillingLedger] })` and call `inject(...)` directly (or `await using deployment = await TestDeployment.boot(...)` + `deployment.resolve({ ... })`).
- **Pure-Interface / Generic `inject<BillingLedger>()` Without Tokens**: Register `sateenTestPlugin()` from `@sateen/test-harness/vite` in `vitest.config.ts` or `@sateen/test-harness/jest` in `jest.config.ts` to rewrite 0-arg `inject<Interface>()` calls in `*.test.ts` / `*.spec.ts` files before TypeScript erases types. Without the transform, pass a concrete class, `defineContract<T>` token, or `TestDeployment.current().getByName<Repository<Order>>('Repository<Order>')`.

### Concurrent Vitest Fixtures (`@sateen/test-harness/vitest`) & HTTP Testing (`@sateen/plugin-http/testing`)
For `it.concurrent` tests where an ambient container should not be shared across concurrent fibers, use `createCdiTest`:

```ts
import { createFetchTestClient } from '@sateen/plugin-http/testing';
import { TestDeployment, createCdiTest } from '@sateen/test-harness/vitest';
import { InMemoryBillingLedger } from './billing-ledger.mock';
import { CheckoutService, checkoutDomainSlice } from './checkout-service';

const cdiTest = createCdiTest(
  () => TestDeployment.boot({ slices: [checkoutDomainSlice], alternatives: [InMemoryBillingLedger] }),
  { checkout: CheckoutService, ledger: InMemoryBillingLedger }
);

cdiTest('serves request-scoped HTTP orders', async ({ deployment, checkout, ledger }) => {
  await using client = await createFetchTestClient(
    deployment,
    async () => Response.json({ receiptId: await checkout.completeOrder('acct-42', 2500) }),
    { disposeDeployment: false }
  );
  const res = await client.fetch('/orders', { method: 'POST' });
  expect(await res.json()).toEqual({ receiptId: 'charge-1' });
  expect(ledger.charges).toHaveLength(1);
});
```

### Angular Component Test (`@sateen/plugin-angular/testing`)
Ensure `sateenAngularVitePlugin()` (`@sateen/plugin-angular/vite`) or `withCdiJestConfig(...)` (`@sateen/plugin-angular/jest`) is active so generic `inject(Repository<Order>)` tokens are preserved (`96521`):

```ts
import { TestBed } from '@angular/core/testing';
import { provideTestDeployment } from '@sateen/plugin-angular/testing';
import { TestDeployment } from '@sateen/test-harness';
import { InMemoryBillingLedger } from './billing-ledger.mock';
import { checkoutDomainSlice } from './checkout-service';
import { CheckoutSummaryComponent } from './checkout-summary.component';

await using deployment = await TestDeployment.boot({
  slices: [checkoutDomainSlice],
  alternatives: [InMemoryBillingLedger],
  externals: { currency: 'USD' }
});

TestBed.configureTestingModule({
  imports: [CheckoutSummaryComponent],
  providers: [provideTestDeployment(deployment)]
});

const fixture = TestBed.createComponent(CheckoutSummaryComponent);
fixture.detectChanges();
expect(fixture.nativeElement.textContent).toContain('$25.00');
```

Run the target test file now and confirm it fails (**Red**) for the expected behavioral reason.

## 3. Green & Refactor Phases

1. **Green**: Implement the minimal SOLID class, decorator, interceptor, or component logic required to pass.
2. **Edge Cases, Lifecycles & Negative Wiring**:
   - Test `@Lazy()` beans via `await TestDeployment.current().getAsync(HeavyExporter)` and flush deferred `@Startup()` phases via `await TestDeployment.current().runStartupTasks({ phase: 'idle' })` without fake timers.
   - Keep `classes` / `alternatives` / `externals` (or builder calls) lean to stay free of `UNUSED_TEST_DEPLOYMENT_BINDING` (`96527`).
   - Assert invalid dependency graphs via `await TestDeployment.create()...expectFailure('MISSING_BINDING')` (`96501`), which disposes unexpected boots and suppresses expected IDE squiggles.
   - Verify `@PreDestroy()` / `@Disposes()` cleanup on `deployment.dispose()`, and see `docs/testing/test-deployment.md` for nested `describe()` layering (`isolate: true`), custom scopes, `registerPlugin`, `/vite` & `/jest` pure-interface transforms, and plugin test harnesses (`@sateen/plugin-react/testing`, `@sateen/plugin-worker/testing`, `VirtualResilienceClock`).
3. **Refactor & Verify**: Run `npx sateen generate` if entrypoints changed, confirm `cdi_audit_solid_and_health` is clean when `@sateen/mcp` is active, and verify lint, `tsc --noEmit`, and tests pass.
