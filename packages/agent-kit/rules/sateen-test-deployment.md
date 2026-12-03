# `@sateen` Runner-Agnostic TestDeployment Rules

Follow these testing rules whenever authoring unit or integration tests in a `@sateen` workspace:

## 1. Test Pure Logic Directly (No Container Needed)
- Test pure functions, calculations, mappers, parsers, validators, and immutable value objects directly with plain assertions.
- **Do not** boot `TestDeployment` for stateless helpers that have no DI graph, scope, lifecycle, or collaborator seams.

## 2. Zero Runner Lock-In (`@sateen/test-harness`)
- Never use `vi.mock()`, `jest.mock()`, `vi.fn()`, `jest.fn()`, or `spyOn()` to stub DI collaborators.
- Keep tests 100% portable across Vitest, Jest, and `node:test`, always cleaning up with `await using deployment = await TestDeployment.create()...boot()`.

## 3. Micro-Deployments, `resolve()`, `createCdiTest` & Stateful `@Alternative()` Fakes
- Boot only the classes and reusable `TestDeploymentSlice` presets needed for the behavior under test:
  ```ts
  import { TestDeployment } from '@sateen/test-harness';

  await using deployment = await TestDeployment.create()
    .apply(billingCoreSlice)
    .addClasses(CheckoutCoordinator)
    .addAlternatives(InMemoryPaymentGateway)
    .bindExternals({ apiOrigin: 'https://sandbox.example.test' })
    .boot();

  const { checkout, gateway } = deployment.resolve({
    checkout: CheckoutCoordinator,
    gateway: PaymentGateway
  });
  ```
- In Vitest suites, prefer `createCdiTest(factory, fixtures?)` (`@sateen/test-harness/vitest`) for isolated per-test boot, typed fixture lookup, and automatic teardown.
- Implement test doubles as real `@Alternative()` classes fulfilling the domain contract and assert observable state, return values, and `@PreDestroy()` cleanup rather than call-count spies.
- Capture sync and async domain events via `using recorder = deployment.recordEvents(OrderPlaced)` (`recorder.events`, `recorder.last`, `recorder.count`, `await recorder.waitForNext()`).
- Assert negative wiring with `await TestDeployment.create()...expectFailure('MISSING_BINDING')` (suppresses matching IDE squiggles and disposes unexpected boots).
- Keep bindings lean (`UNUSED_TEST_DEPLOYMENT_BINDING` `96527`) and flush deferred `@Startup()` phases deterministically via `await deployment.runStartupTasks(filter?)`—never rely on fake timers.
- Use `deployment.get(Token)` / `await deployment.getAsync(LazyToken)` for classes and `defineContract<T>` tokens, `deployment.getByName<Repository<Order>>('Repository<Order>')` for pure generics, and installed plugin test harnesses (`@sateen/plugin-*/testing`) for framework edges.
