# `@sateen` Runner-Agnostic TestDeployment Rules

Follow these testing rules whenever authoring unit or integration tests in a `@sateen` workspace:

## 1. Test Pure Logic Directly (No Container Needed)
- Test pure functions, calculations, mappers, parsers, validators, and immutable value objects directly with plain assertions.
- **Do not** boot `TestDeployment` for stateless helpers that have no DI graph, scope, lifecycle, or collaborator seams.

## 2. Zero Runner Lock-In (`@sateen/test-harness`)
- Never use `vi.mock()`, `jest.mock()`, `vi.fn()`, `jest.fn()`, or `spyOn()` to stub DI collaborators.
- Keep tests 100% portable across Vitest, Jest, and `node:test`, always disposing containers automatically via `TestDeployment.setup(...)` or `await using _ = await TestDeployment.boot({ ... })`.

## 3. Suite Setup, Layered `describe()`, Ambient `inject()` & Stateful Fakes
- Declare shared suite containers at the file top-level or inside `describe()` with `TestDeployment.setup(...)` and pull beans directly with ambient `inject(...)` (import `TestDeployment` from `@sateen/test-harness/vitest` when Vitest has `globals: false`):
  ```ts
  import { inject } from '@sateen/cdi';
  import { TestDeployment } from '@sateen/test-harness';

  describe('CheckoutCoordinator', () => {
    TestDeployment.setup({
      slices: [billingCoreSlice],
      classes: [CheckoutCoordinator],
      alternatives: [InMemoryPaymentGateway],
      externals: { apiOrigin: 'https://sandbox.example.test' }
    });

    it('charges orders through the fake gateway', async () => {
      const checkout = inject(CheckoutCoordinator);
      const gateway = inject(InMemoryPaymentGateway);
      expect(await checkout.charge('ord-1', 2500)).toBe('tx-1');
      expect(gateway.charges).toHaveLength(1);
    });

    describe('when gateway declines', () => {
      TestDeployment.setup({ alternatives: [DecliningPaymentGateway] }); // merges & outranks outer fake
    });
  });
  ```
- Nested `describe()` calls to `TestDeployment.setup(...)` merge additively and inner `alternatives` automatically outrank outer ones (pass `isolate: true` to replace the outer setup cleanly).
- For single-test overrides without `describe()`, use `await using _ = await TestDeployment.boot({ classes: [...], alternatives: [...] })` + ambient `inject(...)` (or `deployment.resolve({ ... })`).
- For zero-token pure-interface/generic `inject<PaymentGateway>()` or `inject<Repository<Order>>()` in tests, enable `sateenTestPlugin()` (`@sateen/test-harness/vite`) or `@sateen/test-harness/jest`; otherwise use classes, `defineContract<T>` tokens, or `TestDeployment.current().getByName<Repository<Order>>('Repository<Order>')`.
- Use `TestDeployment.current()` inside `it(...)` for `recordEvents(OrderPlaced)`, `await getAsync(LazyToken)`, `await runStartupTasks(filter?)`, and plugin harnesses (`@sateen/plugin-*/testing`). For concurrent Vitest tests (`it.concurrent`), use `createCdiTest(factory, fixtures?)` (`@sateen/test-harness/vitest`).
- Implement test doubles as real stateful `@Alternative()` classes and assert observable state, return values, and `@PreDestroy()` cleanup rather than call-count spies.
- Assert negative wiring with `await TestDeployment.create()...expectFailure('MISSING_BINDING')` (`96501`), keep bindings lean (`UNUSED_TEST_DEPLOYMENT_BINDING` `96527`), and never rely on fake timers for deferred `@Startup()` phases.
