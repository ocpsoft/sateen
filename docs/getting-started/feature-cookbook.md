---
title: Feature Quickstart Cookbook
group: Getting Started
description: Copy-pasteable 6–15 line recipes for every core @sateen/cdi feature, verified against TypeScript source with direct links to deep guides.
---

# Feature Quickstart Cookbook

Scannable, copy-pasteable recipes for every core `@sateen/cdi` capability—from zero-token interface injection and scoped externals to `@Startup()` phases, `@Lazy()` code splitting, `CdiBuilder`, and `TestDeployment`. Every recipe links straight to its deep guide.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../../packages/cdi/README.md) &nbsp;·&nbsp; [Docs Hub](../README.md) &nbsp;·&nbsp; [Plugins Hub](../plugins.md)

---

## Quickstart

Declare a plain interface and implementation, run `npx sateen generate`, and boot and dispose the container with `await using`:

```ts
import { ApplicationScoped } from '@sateen/cdi';

export interface EmailSender {
  send(to: string, body: string): void;
}

@ApplicationScoped()
export class SmtpEmailSender implements EmailSender {
  public send(to: string, body: string): void {
    console.log(`[mail] -> ${to}: ${body}`);
  }
}

@ApplicationScoped()
export class WelcomeService {
  public constructor(private readonly sender: EmailSender) {}

  public greet(email: string): void {
    this.sender.send(email, 'Welcome!');
  }
}
```

```ts
// main.ts — boot and automatically dispose on scope exit
import { bootstrapAppContainer } from './.cdi/index.gen';

await using app = await bootstrapAppContainer();
app.welcomeService.greet('ada@example.com');
```

---

## Core Patterns

### 1. Member Injection & Plural Collections (`inject()` & `@Inject()`)

Inject fields without constructors or `!` assertions using `= inject()`, or stack `@Inject()` with `@Named` / `@Qualifier` / `@Any` for plural multi-binding arrays ordered by descending `@Priority()`. Full guide: [Injection & Member Fields](../core-cdi/injection.md).

```ts
import { ApplicationScoped, Inject, inject, Named } from '@sateen/cdi';

@ApplicationScoped()
export class CheckoutPipeline {
  private readonly primaryGuard: PaymentGuard = inject();
  @Inject() @Named('fraud') private readonly fraudGuard!: PaymentGuard;
  @Inject() private readonly allGuards!: readonly PaymentGuard[];
}
```

### 2. Scopes & Request Externals (`@RequestScoped`, `CdiScopeExternals`)

Attach request-specific inputs to `'request'` child scopes with `CdiScopeExternals<'request'>` so root `bootstrapAppContainer()` never asks for per-request values. Full guide: [Scopes, Externals & `beans.json`](../core-cdi/scopes-and-externals.md).

```ts
import { type CdiScopeExternals, type Named, RequestScoped } from '@sateen/cdi';

export interface RequestInputs extends CdiScopeExternals<'request'> {
  readonly requestId: Named<string, 'requestId'>;
}

@RequestScoped()
export class RequestLogger {
  public constructor(private readonly requestId: Named<string, 'requestId'>) {}
  public log(msg: string): void {
    console.log(`[${this.requestId}] ${msg}`);
  }
}
```

### 3. Qualifiers, Alternatives & Keyed Maps (`defineQualifier`, `@MapKey`)

Build strongly-typed structured qualifiers with `defineQualifier<Spec>()`, override defaults with `@Alternative()` + `@Priority(n)`, and expose O(1) `ReadonlyMap<K, V>` registries via `@MapKey`. Full guide: [Qualifiers, Alternatives & Multi-Bindings](../core-cdi/qualifiers-and-multibindings.md).

```ts
import { Alternative, ApplicationScoped, defineQualifier, MapKey, Priority } from '@sateen/cdi';

export const Region = defineQualifier<{ readonly region: 'us' | 'eu' }>();

@ApplicationScoped() @Region({ region: 'eu' }) @MapKey('eu')
export class EuTaxCalculator implements TaxCalculator { /* ... */ }

@Alternative() @Priority(100) @ApplicationScoped() @Region({ region: 'eu' })
export class FixedEuTaxCalculator implements TaxCalculator { /* ... */ }
```

### 4. Producers & Disposers (`@Produces`, `@Disposes`)

Expose third-party SDK clients, pools, or configuration primitives as CDI beans and pair them with a `@Disposes()` teardown method on the same host class. Full guide: [Producers & Disposers](../core-cdi/producers-and-disposers.md).

```ts
import { ApplicationScoped, Disposes, Produces } from '@sateen/cdi';

@ApplicationScoped()
export class DatabaseProducer {
  @Produces() @ApplicationScoped()
  public createPool(): DbPool { return openDbPool(); }

  @Disposes()
  public closePool(pool: DbPool): Promise<void> { return pool.close(); }
}
```

### 5. Method Interceptors & Interface Decorators

Implement `MethodInterceptor<Options>` (`intercept` and/or `aroundConstruct`) for zero-proxy subclass interception, or `@Decorator()` + `Delegate<T>` for domain-level interface wrapping. Full guide: [Interceptors & Decorators](../core-cdi/interceptors-and-decorators.md).

```ts
import { ApplicationScoped, type InvocationContext, type MethodInterceptor, UseInterceptor } from '@sateen/cdi';

@ApplicationScoped()
export class TimingInterceptor implements MethodInterceptor {
  public async intercept(ctx: InvocationContext): Promise<unknown> {
    return await ctx.proceed();
  }
}

@ApplicationScoped() @UseInterceptor(TimingInterceptor)
export class ReportService {
  public async generate(): Promise<string> { return 'ok'; }
}
```

### 6. Lifecycle Hooks, `@Startup()` & Custom Phases

Combine `@Startup()` with `@Priority(n)` for blocking boot tasks, pair non-blocking phases with `@Lazy()`, or define typed custom phases via `defineStartup<Spec>(phase)` + `@MapKey(phase)` `StartupPhaseHandler<Spec>`. Full guide: [Lifecycle, `@Startup` & Events](../core-cdi/lifecycle-startup-and-events.md).

```ts
import { ApplicationScoped, defineStartup, Lazy, PostConstruct, PreDestroy, Priority, Startup } from '@sateen/cdi';

export const OnMigrate = defineStartup<{ readonly order?: number }>('migrate');

@ApplicationScoped() @Priority(100) @Startup()
export class CacheWarmer {
  @PostConstruct() public async warm(): Promise<void> {}
  @PreDestroy() public async flush(): Promise<void> {}
}

@ApplicationScoped() @Lazy() @OnMigrate({ order: 1 })
export class SchemaMigrator { /* activated by @MapKey('migrate') StartupPhaseHandler */ }
```

### 7. Typed Events (`EventEmitter<T>`, `@Observes`, `@ObservesAsync`)

Inject `EventEmitter<EventType>` to broadcast strongly-typed events to synchronous `@Observes()` and asynchronous `@ObservesAsync()` listeners in descending `@Priority(n)` order. Full guide: [Lifecycle, `@Startup` & Events](../core-cdi/lifecycle-startup-and-events.md).

```ts
import { ApplicationScoped, type EventEmitter, Observes } from '@sateen/cdi';

export type OrderPlaced = { readonly orderId: string };

@ApplicationScoped()
export class OrderService {
  public constructor(private readonly events: EventEmitter<OrderPlaced>) {}
  public place(orderId: string): void { this.events.fire({ orderId }); }
}

@ApplicationScoped()
export class AuditListener {
  @Observes() public onOrderPlaced(event: OrderPlaced): void { console.log(event.orderId); }
}
```

### 8. Lazy Beans & 3-Tier Code-Splitting (`@Lazy`, `Lazy<T>`, `AsyncProvider<T>`)

Annotate heavy subsystems with `@Lazy()` to split them into dynamic `import()` chunks: 100%-async contracts inject transparently with zero wrapper (Tier 1), consumers can opt into lazy proxies for any 100%-async contract via `Lazy<T>` or `@Lazy()` (Tier 2), and `AsyncProvider<T>` (`() => Promise<T>`) works universally for contracts with sync/`void`/property members (Tier 3). Full guide: [Lazy Beans & Code-Splitting](../core-cdi/lazy-and-code-splitting.md).

```ts
import { ApplicationScoped, type AsyncProvider, Lazy } from '@sateen/cdi';

@Lazy() @ApplicationScoped()
export class PdfExporter { public async render(id: string): Promise<string> { return `pdf:${id}`; } }

@ApplicationScoped()
export class ExportController {
  public constructor(
    private readonly pdf: PdfExporter,                       // Tier 1: transparent @Lazy() proxy
    private readonly archive: Lazy<ArchiveExporter>,         // Tier 2: explicit consumer Lazy<T>
    private readonly csv: AsyncProvider<SyncCsvExporter>     // Tier 3: universal AsyncProvider<T>
  ) {}
}
```

### 9. Zero-Codegen Builder (`@sateen/cdi/builder`)

Wire contracts, factories, decorators, and scopes with zero build step using `<2 KB` `CdiBuilder`. Full guide: [Zero-Codegen Builder](./zero-codegen-builder.md).

```ts
import { defineContract } from '@sateen/cdi';
import { CdiBuilder } from '@sateen/cdi/builder';

interface Clock { now(): number }
const Clock = defineContract<Clock>('Clock');

await using app = await CdiBuilder.create()
  .bindFactory(Clock, [], () => ({ now: () => Date.now() }), { scope: 'singleton' })
  .boot();
console.log(app.get(Clock).now());
```

---

## Configuration & API Surface

| Capability | Primary APIs | Deep Guide |
| :--- | :--- | :--- |
| Injection & Fields | `inject()`, `@Inject()`, `withInjectedMembers` | [Injection & Member Fields](../core-cdi/injection.md) |
| Scopes & Externals | `@Singleton`, `@RequestScoped`, `@SessionScoped`, `defineScope`, `CdiExternals`, `CdiScopeExternals`, `@AssistedFactory`, `beans.json` | [Scopes, Externals & `beans.json`](../core-cdi/scopes-and-externals.md) |
| Qualifiers & Collections | `@Named`, `Named<T, Q>`, `@Qualifier`, `defineQualifier`, `Qualified<T, S>`, `@MapKey`, `@Primary`, `@Alternative`, `@Priority`, `Provider<T>` | [Qualifiers, Alternatives & Multi-Bindings](../core-cdi/qualifiers-and-multibindings.md) |
| Producers & Disposers | `@Produces`, `@Disposes` | [Producers & Disposers](../core-cdi/producers-and-disposers.md) |
| AOP & Decorators | `MethodInterceptor`, `@UseInterceptor`, `bindInterceptor`, `@Decorator`, `Delegate<T>` | [Interceptors & Decorators](../core-cdi/interceptors-and-decorators.md) |
| Lifecycle, Startup & Events | `@PostConstruct`, `@PreDestroy`, `@Startup`, `defineStartup`, `StartupPhaseHandler`, `StartupErrorHandler`, `EventEmitter<T>`, `@Observes`, `@ObservesAsync`, `EventMetadata` | [Lifecycle, `@Startup` & Events](../core-cdi/lifecycle-startup-and-events.md) |
| Generics & Bean Modeling | Open/closed generics, `defineStereotype`, `@Specializes`, `@Typed`, `@Vetoed` | [Generics & Bean Types](../core-cdi/generics-and-bean-types.md) |
| Lazy & Slices | `@Lazy`, `Lazy<T>`, `AsyncProvider<T>`, `createLazyBeanProxy`, `dep.lazy`, `@ContainerRoot` | [Lazy Beans & Code-Splitting](../core-cdi/lazy-and-code-splitting.md) |
| Lookup & Plugins | `Instance<T>`, `InjectionPoint`, `{ proxy: true }`, `definePluginContract`, `registerPlugin` | [Programmatic Lookup & Proxies](../core-cdi/programmatic-lookup-and-proxies.md) |

---

## Testing

Use `TestDeployment` (`@sateen/test-harness`) to boot real bean slices with stateful test doubles instead of mocks:

```ts
import { TestDeployment } from '@sateen/test-harness';
import { expect, it } from 'vitest';
import { type EmailSender, SmtpEmailSender, WelcomeService } from './welcome';

class FakeEmailSender implements EmailSender {
  public readonly sent: string[] = [];
  public send(to: string, body: string): void { this.sent.push(`${to}:${body}`); }
}

it('wires real beans and swaps alternatives cleanly', async () => {
  await using deployment = await TestDeployment.create()
    .addClasses(WelcomeService, SmtpEmailSender)
    .addAlternatives(FakeEmailSender)
    .boot();

  deployment.get(WelcomeService).greet('ada@example.com');
  expect(deployment.get(FakeEmailSender).sent).toHaveLength(1);
});
```

---

## Diagnostics & Common Pitfalls

| Code | Error Constant | Common Mistake & Fix |
| :--- | :--- | :--- |
| `96505` | `EAGER_DEPENDENCY_ON_LAZY_BEAN` | Injecting a non-async `@Lazy()` bean directly or applying `Lazy<T>` / `@Lazy()` to a contract exposing sync/`void`/property members (diagnostic names every offending member). Switch to `AsyncProvider<T>` and invoke `await this.dep()`, or narrow the contract to 100%-async methods. |
| `96510` | `INVALID_DISPOSER` | Placing `@Disposes()` on a parameter instead of the method, or mismatching the `@Produces()` type/qualifier. Decorate the method with `@Disposes()`. |
| `96525` | `DEFERRED_STARTUP_REQUIRES_LAZY` | Declaring non-blocking `@Startup({ phase: 'idle' \| 'background' })` or custom `defineStartup` without `@Lazy()`. Add `@Lazy()` (1-click IDE Quick Fix) or `{ eagerBundle: true }`. |
| `96526` | `INVALID_STARTUP_CONFIGURATION` | Applying `@Startup()` to `@Dependent`, `@Decorator`, or `@AssistedFactory`, or passing negative `delayMs`/`timeoutMs`. Use `@Singleton()` or a contextual scope. |

---

## Under the Hood

<details>
<summary>How every cookbook recipe compiles down to plain TypeScript</summary>

Every decorator and erased type marker (`Named<T, Q>`, `Qualified<T, S>`, `Provider<T>`, `Lazy<T>`, `AsyncProvider<T>`, `Delegate<T>`, `Assisted<T>`) compiles into direct static TypeScript factory functions (`resolve*`) inside `src/.cdi/`. No `reflect-metadata`, no runtime decorator scanning, and no unused runtime subsystems enter your final bundle.

</details>

---

## Related Guides

- [Getting Started & Zero-Config Setup](./quickstart.md)
- [Zero-Codegen `CdiBuilder` & Dual-Mode `inject()`](./zero-codegen-builder.md)
- [In-Container Testing with `TestDeployment`](../testing/test-deployment.md)
- [Documentation Hub](../README.md)
