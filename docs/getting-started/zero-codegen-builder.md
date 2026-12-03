---
title: Zero-Codegen Builder & Dual-Mode inject()
group: Getting Started
description: Wire type-safe dependency injection with @sateen/cdi/builder (<2 KB, zero build step) using phantom compile-time verification and dual-mode inject().
---

# Zero-Codegen `CdiBuilder` & Dual-Mode `inject()`

Small scripts, serverless handlers, CLI utilities, and incremental migrations often want compile-time verified dependency injection without adding a code generation step. `@sateen/cdi/builder` delivers a fluent, browser-safe (`<2 KB`, `"sideEffects": false`) container builder backed by the exact same `ContainerScope`, proxy, lifecycle, `@Startup`, event, and interceptor runtime as `sateen generate`.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../../packages/cdi/README.md) &nbsp;·&nbsp; [Docs Hub](../README.md) &nbsp;·&nbsp; [Plugins Hub](../plugins.md)

---

## Quickstart

Define a runtime contract token with `defineContract<T>`, wire implementations with `CdiBuilder`, and boot/dispose the container with `await using`:

```ts
import { defineContract, inject, PreDestroy, Singleton } from '@sateen/cdi';
import { CdiBuilder } from '@sateen/cdi/builder';

export interface OrderRepository {
  save(orderId: string): void;
}
export const OrderRepository = defineContract<OrderRepository>('OrderRepository');

@Singleton()
export class MemoryOrderRepository implements OrderRepository {
  public readonly saved: string[] = [];

  public save(orderId: string): void {
    this.saved.push(orderId);
  }

  @PreDestroy()
  public clear(): void {
    this.saved.length = 0;
  }
}

@Singleton()
export class OrderService {
  private readonly repo = inject(OrderRepository);

  public place(orderId: string): string {
    this.repo.save(orderId);
    return `placed:${orderId}`;
  }
}

await using container = await CdiBuilder.create()
  .bind(OrderRepository, MemoryOrderRepository)
  .bindClass(OrderService)
  .boot();

console.log(container.get(OrderService).place('ord-100'));
// Disposes @PreDestroy hooks in reverse instantiation order on block exit
```

---

## Core Patterns

### 1. Dual-Mode `inject(Token)` — Zero Migration Friction

Beans authored with `defineContract<T>` and `inject(Contract)` (or standard constructor parameters) run identically under zero-codegen `CdiBuilder`, `TestDeployment`, `withInjectedMembers`, and `sateen generate`. When a prototype grows into a full application, switching to `npx sateen generate` requires zero edits to your domain classes.

```ts
@Singleton()
export class InvoiceService {
  private readonly repo = inject(OrderRepository);
  private readonly cache = inject(CacheClient, { optional: true });
}
```

### 2. Compile-Time Missing Dependency & Token Verification

`CdiBuilder<Provided, Missing>` tracks every bound token (`Provided`) and every unsatisfied constructor or factory dependency (`Missing`) at the TypeScript type level. Calling `.buildSync()` or `.boot()` while `Missing` is non-empty fails compilation with `UnsatisfiedDependenciesError<Missing>`, and calling `container.get(Unregistered)` fails with `UnregisteredTokenError<T>`.

```ts
const builder = CdiBuilder.create()
  .bindClass(OrderService, [OrderRepository]);

// Compile-time error: UnsatisfiedDependenciesError<InvariantTokenTag<OrderRepository>>
// builder.buildSync();

const container = builder.bind(OrderRepository, MemoryOrderRepository).buildSync();
const service = container.get(OrderService);
```

### 3. Dependency Modifiers (`dep.*`), Factories, Decorators & Interceptors

Use the `dep` namespace (`dep.optional`, `dep.provider`, `dep.all`, `dep.qualified`) to declare optional, lazy `Provider<T>`, multi-binding, and qualified dependencies on `.bind()`, `.bindClass()`, `.bindFactory()`, `.decorate()`, and `.intercept()`. Factory bindings also support a reverse-order `dispose` teardown callback.

```ts
const builder = CdiBuilder.create()
  .bind(OrderRepository, MemoryOrderRepository)
  .decorate(OrderRepository, AuditedOrderRepository, [PrefixToken], { priority: 10 })
  .bindFactory(
    ReportExporter,
    [dep.all(OrderRepository), dep.optional(CacheClient)],
    (repos, cache) => new ReportExporter(repos, cache),
    { scope: 'singleton', dispose: exporter => exporter.flush() }
  );
```

<details>
<summary>Full runnable example (decorators, interceptors, dep modifiers &amp; disposal)</summary>

```ts
import {
  Decorator,
  type Delegate,
  defineContract,
  type InvocationContext,
  type MethodInterceptor,
  Singleton
} from '@sateen/cdi';
import { CdiBuilder, dep } from '@sateen/cdi/builder';

export interface PaymentGateway {
  charge(cents: number): string;
}
export const PaymentGateway = defineContract<PaymentGateway>('PaymentGateway');
export const PrefixToken = defineContract<string>('PrefixToken');

@Singleton()
export class StripeGateway implements PaymentGateway {
  public charge(cents: number): string {
    return `stripe:${cents}`;
  }
}

@Decorator()
export class AuditedGateway implements PaymentGateway {
  public constructor(
    private readonly delegate: Delegate<PaymentGateway>,
    private readonly prefix: string
  ) {}

  public charge(cents: number): string {
    return `${this.prefix}:${this.delegate.charge(cents)}`;
  }
}

@Singleton()
export class TimingInterceptor implements MethodInterceptor<{ readonly label: string }> {
  public intercept(ctx: InvocationContext<{ readonly label: string }>): unknown {
    return ctx.proceed();
  }
}

await using container = await CdiBuilder.create()
  .bindValue(PrefixToken, 'live')
  .bind(PaymentGateway, StripeGateway)
  .decorate(PaymentGateway, AuditedGateway, [PrefixToken], { priority: 10 })
  .intercept(TimingInterceptor, {
    targets: [StripeGateway],
    methods: ['charge'],
    options: { label: 'payments' }
  })
  .bindFactory(
    defineContract<string>('Summary'),
    [dep.provider(PaymentGateway)],
    getGateway => getGateway().charge(500),
    { scope: 'singleton' }
  )
  .boot();

console.log(container.get(PaymentGateway).charge(2500)); // -> "live:stripe:2500"
```

</details>

### 4. Child Contextual Scopes, `@Startup` & Ecosystem Bridges

`BuiltContainer` / `BuiltScope` wraps a real `ContainerScope` (exposed on `container.scope`), giving you ambient child scopes, `@Startup()` execution control, `Instance<T>` narrowing, dynamic runtime plugins, and direct compatibility with `@sateen/plugin-react` and `@sateen/plugin-http`.

```ts
await using container = await CdiBuilder.create({
  scopes: { request: { proxy: true } },
  startupMode: 'blocking'
})
  .bindClass(RequestContext, [], { scope: 'request' })
  .boot();

await container.runScope('request', { requestId: 'req-1' }, async reqScope => {
  const ctx = reqScope.get(RequestContext);
  void ctx;
});
```

<details>
<summary>Full runnable example (beginScope, select, getAll &amp; runStartupTasks)</summary>

```ts
import { CdiBuilder } from '@sateen/cdi/builder';
import { CacheClient, MemoryCacheClient, OrderRepository, MemoryOrderRepository } from './domain';

await using container = await CdiBuilder.create({
  scopes: { session: { proxy: false } },
  startupMode: 'none'
})
  .bind(CacheClient, MemoryCacheClient, [], { scope: 'session' })
  .bind(OrderRepository, MemoryOrderRepository)
  .boot();

// Manually flush @Startup() tasks when startupMode is 'none' or 'blocking'
await container.runStartupTasks({ phase: 'background' });

// Explicit AsyncDisposable child scope
await using session = container.beginScope('session', { userId: 'u-7' });
const cache = session.get(CacheClient);
const allRepos = session.getAll(OrderRepository);
const selected = session.select(OrderRepository).get();
void [cache, allRepos, selected];
```

</details>

---

## Configuration & API Surface

### `CdiBuilder` & `dep` (`@sateen/cdi/builder`)

| Symbol | Signature / Options | Purpose |
| :--- | :--- | :--- |
| `CdiBuilder.create(options?)` | `{ defaultScope?: BeanScope; scopes?: Record<string, ScopeOptions>; startupMode?: StartupExecutionMode }` | Initializes an empty builder (`defaultScope: 'singleton'`, `startupMode: 'all'`). |
| `.bind(contract, impl, deps?, options?)` | `ZeroCodegenBindOptions`: `{ scope?, qualifier?, primary?, alternative?, priority? }` | Binds a `CdiContract` or abstract base class to `impl`, verifying `deps` against constructor parameters. |
| `.bindClass(impl, deps?, options?)` | `ZeroCodegenBindOptions` | Binds a concrete class directly to itself. |
| `.bindFactory(token, deps, factory, options?)` | `ZeroCodegenFactoryOptions`: `ZeroCodegenBindOptions & { dispose?: (instance) => Promise<void> \| void }` | Binds a synchronous factory receiving resolved `deps` plus the owning `ContainerScope`. |
| `.bindValue(token, value, options?)` | `ZeroCodegenBindOptions` | Binds a constant value in `'singleton'` scope. |
| `.decorate(contract, decoratorCtor, deps?, options?)` | `DecorateBindOptions`: `{ priority?: number }` | Registers a `@Decorator()` wrapper (higher `priority` wraps outermost). |
| `.intercept(interceptorCtor, config?)` | `InterceptBindConfig`: `{ deps?, targets?, methods?, options? }` | Registers a `MethodInterceptor` for `@UseInterceptor` annotations or programmatic `targets`. |
| `.buildSync()` | Requires `Missing = never` | Validates cycles/captive scopes synchronously and returns `BuiltContainer<Provided>` (passive startup). |
| `.boot(options?)` | `{ startupMode?: StartupExecutionMode }` | Validates the graph, runs `@PostConstruct()` singletons, orchestrates `@Startup()`, and resolves to `BuiltContainer<Provided>`. |
| `dep.optional(token)` | `DepDescriptor<T \| undefined, never>` | Injects `undefined` when unbound without adding `token` to `Missing`. |
| `dep.provider(token)` | `DepDescriptor<() => T, Tag>` | Injects a lazy `Provider<T>` thunk to break cycles or captive-scope edges. |
| `dep.all(token)` | `DepDescriptor<readonly T[], never>` | Injects all static bindings and runtime plugins sorted by descending `@Priority`. |
| `dep.qualified(token, qualifier)` | `DepDescriptor<T, Tag>` | Selects a binding by `@Named` string, structured `@Qualifier` record, or stacked array. |

### `BuiltScope` / `BuiltContainer`

| Member | Signature | Purpose |
| :--- | :--- | :--- |
| `scope` | `ContainerScope<ExternalsType, Record<string, never>>` | Underlying runtime scope for `registerPlugin`, events, React `<CdiScopeProvider>`, and HTTP middleware. |
| `get(token, options?)` | `get(token)` / `get(token, { optional: true })` | Resolves a registered token (compile-time `UnregisteredTokenError` if missing unless `{ optional: true }`). |
| `getAll(token, qualifier?)` | `readonly BeanType[]` | Resolves all static bindings and dynamic plugins sorted by descending `@Priority`. |
| `select(token, qualifier?)` | `Instance<BeanType>` | Returns a programmatic JSR-365 `Instance<T>` handle. |
| `beginScope(scopeName, externals?)` | `BuiltScope` | Creates an explicit `AsyncDisposable` child contextual scope. |
| `runScope(scopeName, externals?, fn)` | `Promise<ResultType>` | Runs `fn` inside an ambient child scope (`runInScope`) and disposes it automatically. |
| `runStartupTasks(filter?)` | `Promise<void>` | Deterministically executes and awaits `@Startup()` tasks matching `scopeName` and `filter`. |
| `dispose()` / `[Symbol.asyncDispose]()` | `Promise<void>` | Disposes the scope and runs `@PreDestroy` / factory `dispose` hooks in reverse order. |

---

## Testing

Swap real implementations for stateful in-memory doubles by overriding bindings or using `withInjectedMembers` for isolated unit tests:

```ts
import { withInjectedMembers } from '@sateen/cdi';
import { CdiBuilder } from '@sateen/cdi/builder';
import { expect, it } from 'vitest';
import { MemoryOrderRepository, OrderRepository, OrderService } from './orders';

it('verifies container wiring with zero codegen', async () => {
  await using app = await CdiBuilder.create()
    .bind(OrderRepository, MemoryOrderRepository)
    .bindClass(OrderService)
    .boot();

  expect(app.get(OrderService).place('ord-1')).toBe('placed:ord-1');
});

it('instantiates constructor-less beans directly in unit tests', () => {
  const repo = new MemoryOrderRepository();
  const service = withInjectedMembers([repo], () => new OrderService());
  expect(service.place('ord-2')).toBe('placed:ord-2');
});
```

---

## Diagnostics & Common Pitfalls

| Code / Brand | Trigger | Fix |
| :--- | :--- | :--- |
| `UnsatisfiedDependenciesError<Missing>` | Compile-time TS error on `.buildSync()` / `.boot()` when a required dependency token was not bound. | Register the missing token with `.bind()`, `.bindClass()`, `.bindFactory()`, or `.bindValue()`, or mark it `dep.optional(...)`. |
| `UnregisteredTokenError<T>` | Compile-time TS error on `container.get(Token)` when `Token` was never registered. | Bind `Token` on the builder or pass `{ optional: true }`. |
| `CIRCULAR_DEPENDENCY` (`96503`) | Runtime `CdiDeploymentError` thrown on `.buildSync()` / `.boot()` for eager constructor cycles. | Wrap one edge in `dep.provider(Token)`. |
| `CAPTIVE_DEPENDENCY` (`96504`) | Singleton directly injects a narrower custom-scoped bean without `{ proxy: true }`. | Use `dep.provider(Token)` or enable `{ proxy: true }` in `CdiBuilder.create({ scopes })`. |
| `CONFIGURATION_ERROR` (`96517`) | Calling parameterless `inject()` without a runtime token inside `CdiBuilder`. | Pass the class or `CdiContract` token (`inject(OrderRepository)`), or compile with `sateen generate`. |

---

## Under the Hood

<details>
<summary>How phantom types and ZeroCodegenRegistry avoid reflection and build steps</summary>

1. **Invariant Phantom Type Tracking:** `CdiBuilder<Provided, Missing>` wraps each registered or required type in `InvariantTokenTag<T> = (value: T) => T`. This invariant function brand prevents accidental subtype widening so TypeScript computes `Exclude<Missing | RequiredTagsFromDeps<Deps>, Provided | NewTag>` accurately at every fluent step.
2. **Token Injection Context:** When constructing a bean, `ZeroCodegenRegistry` wraps instantiation in `withTokenInjectionContext(...)` so `inject(Contract, options?)` calls resolve straight from the active `ContainerScope`.
3. **Shared Runtime Parity:** `BuiltScope` delegates directly to `createContainerScope`, `createNormalScopeProxy`, `createStartupCoordinator`, and `createInterceptedInterfaceProxy` from `@sateen/cdi`, keeping bundle footprint under 2 KB minified with `"sideEffects": false`.

</details>

---

## Related Guides

- [Getting Started & Zero-Config Setup](./quickstart.md)
- [Feature Quickstart Cookbook](./feature-cookbook.md)
- [Injection & Member Fields](../core-cdi/injection.md)
- [Scopes, Externals, Assisted Injection & `beans.json`](../core-cdi/scopes-and-externals.md)
- [Official Plugins Hub](../plugins.md)
