---
title: Lazy Beans, Code-Splitting & Scoped Entrypoint Slices
group: Core CDI
description: Split heavy beans into dynamic import() chunks across 3 lazy consumption tiers—transparent @Lazy() proxies, explicit Lazy<T>, and universal AsyncProvider<T>—plus @ContainerRoot entrypoint slices.
---

# Lazy Beans, Code-Splitting & Scoped Entrypoint Slices

Heavy subsystems (PDF/canvas renderers, chart engines, CSV/XLSX exporters) should never inflate your initial synchronous bundle. Sateen splits lazy beans into dynamic `await import(...)` chunks across three ergonomic tiers—from zero-boilerplate transparent proxies on 100%-async contracts to universal `AsyncProvider<T>` handles—while `@ContainerRoot` slices ship only the beans and externals each entrypoint reaches.

[3-Tier Model](#choosing-the-right-lazy-tier) &nbsp;·&nbsp; [Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../../packages/cdi/README.md) &nbsp;·&nbsp; [Docs Hub](../README.md) &nbsp;·&nbsp; [Plugins Hub](../plugins.md)

---

## Choosing the Right Lazy Tier

Pick the simplest tier your contract allows—all three emit `import type` + dynamic `await import(...)` chunks and deduplicate concurrent loads per scope:

| Tier | How You Write It | Works On | Call Site | Code-Splits Chunk? |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1: Transparent `@Lazy()` Proxy** | Mark target bean `@Lazy()`; consumer injects `PdfExporter` directly | `@Lazy()` beans whose injected contract is **100% async** (all public members are `Promise`-returning methods) | `await this.pdf.exportPdf(id)` (zero wrapper) | **Yes** — always |
| **Tier 2: Explicit Consumer `Lazy<T>` / `@Lazy()`** | Consumer writes `Lazy<PdfExporter>`, `@Inject() @Lazy()`, or ctor `@Lazy()` | `@Lazy()` **or eager** beans whose injected contract is **100% async** | `await this.pdf.exportPdf(id)` (zero runtime cost brand) | **Yes** when all consumers are lazy; defers instantiation even if eager elsewhere |
| **Tier 3: Universal `AsyncProvider<T>`** | Consumer writes `AsyncProvider<PdfExporter>` (`() => Promise<T>`) | **Any** bean or contract—including sync methods, `void` methods, properties, and getters | `const pdf = await this.loadPdf(); pdf.render(id)` | **Yes** when all consumers are lazy |

---

## Quickstart

When a `@Lazy()` bean exposes a 100%-async contract, consumers inject the interface directly with **zero wrapper boilerplate** (Tier 1). Sateen injects a lightweight non-thenable client proxy that downloads the chunk, constructs the bean, and runs `@PostConstruct()` on the first method call:

```ts
// src/pdf-exporter.ts
import { Lazy, PostConstruct, PreDestroy, Singleton } from '@sateen/cdi';

export interface PdfExporter {
  exportPdf(orderId: string): Promise<string>;
}

@Lazy()
@Singleton()
export class HeavyPdfExporter implements PdfExporter {
  @PostConstruct()
  public async warmFonts(): Promise<void> {
    // Runs once on the first exportPdf() call—never during app startup
  }

  @PreDestroy()
  public async releaseBuffers(): Promise<void> {
    // Runs automatically when the owning ContainerScope disposes
  }

  public async exportPdf(orderId: string): Promise<string> {
    return `PDF:${orderId}`;
  }
}

@Singleton()
export class OrderExportService {
  // Tier 1: transparent lazy proxy—no AsyncProvider<T> wrapper needed
  public constructor(private readonly pdfExporter: PdfExporter) {}

  public downloadPdf(orderId: string): Promise<string> {
    return this.pdfExporter.exportPdf(orderId);
  }
}
```

```ts
// src/main.ts
import { bootstrapAppContainer, resolvePdfExporterAsync } from './.cdi/index.gen';

await using app = await bootstrapAppContainer();
// HeavyPdfExporter chunk is NOT downloaded until downloadPdf() or resolvePdfExporterAsync() runs:
console.log(await app.orderExportService.downloadPdf('ord-42'));
const direct = await resolvePdfExporterAsync(app.scope);
void direct;
```

---

## Core Patterns

### 1. Consumer-Side `Lazy<T>` and Widened `@Lazy()` (Tier 2)

Request a lazy client proxy at any consumer injection site—even when the target bean is not annotated `@Lazy()`—using the erased `Lazy<T>` type brand or the widened `@Lazy()` decorator on fields, constructor parameters, or `/** @lazy */` JSDoc. `Lazy<T>` composes in any nesting order with `Named<T, Q>`, `Qualified<T, S>`, `Any<T>`, `Default<T>`, and optional `| undefined`, and breaks circular dependencies just like `Provider<T>`.

```ts
@Singleton()
export class ReportController {
  private readonly pdf: Lazy<Named<PdfExporter, 'pdf'>> = inject();
  @Inject() @Lazy() private readonly archive!: ArchiveExporter;

  public constructor(@Lazy() private readonly watermarker: WatermarkService) {}

  public exportPdf(orderId: string): Promise<string> {
    return this.pdf.exportPdf(orderId);
  }
}
```

<details>
<summary>Full runnable example (widened @Lazy() on classes, @Produces(), fields, and constructor params)</summary>

```ts
import { Inject, inject, Lazy, type Named, Produces, Singleton } from '@sateen/cdi';

export interface PdfExporter {
  exportPdf(orderId: string): Promise<string>;
}

export interface AuditExporter {
  writeAudit(orderId: string): Promise<void>;
}

// 1. Producer-side @Lazy() on a @Produces() member
@Singleton()
export class ExporterProducer {
  @Produces()
  @Lazy()
  @Singleton()
  public createAuditExporter(): AuditExporter {
    return {
      async writeAudit(orderId: string): Promise<void> {
        console.log(`audit:${orderId}`);
      }
    };
  }
}

// 2. Consumer-side Lazy<T> and widened @Lazy() on field + constructor parameter
@Singleton()
export class ComplianceController {
  private readonly pdf = inject<Lazy<Named<PdfExporter, 'eu'>>>();
  @Inject() @Lazy() private readonly audit!: AuditExporter;

  public constructor(@Lazy() private readonly backupPdf: PdfExporter) {}

  public async archive(orderId: string): Promise<string> {
    await this.audit.writeAudit(orderId);
    return (await this.pdf.exportPdf(orderId)) || (await this.backupPdf.exportPdf(orderId));
  }
}
```

When **every** consumer of an eager bean injects it via `Lazy<T>`, `@Lazy()`, or `AsyncProvider<T>` (and it is not a blocking `@Startup()` bean), Sateen marks the bean for dynamic `await import(...)` code-splitting automatically. If another consumer injects it eagerly, the lazy consumer still defers instantiation until first call.

</details>

### 2. Universal `AsyncProvider<T>` & Exact 100%-Async Rules (Tier 3)

Whenever a contract exposes **any** synchronous member, `void` method, public property, getter/setter, call/construct/index signature, or a `then` method, transparent proxying is impossible—use universal `AsyncProvider<T>` (`() => Promise<T>`) instead. Sateen validates the contract's public surface at compile time (AST fast path plus `TypeChecker` fallback for `Pick`/`Omit`, aliases, inferred returns, and custom `Promise` subclasses) and fails fast with diagnostic `96505` naming every offending member.

```ts
@Singleton()
export class LegacyReportController {
  public constructor(
    // Works for ANY contract—even sync methods, void methods, or readonly properties:
    private readonly csv: AsyncProvider<Named<CsvExporter, 'csv'>>,
    private readonly optionalXlsx?: AsyncProvider<XlsxExporter>
  ) {}
}
```

<details>
<summary>Exact 100%-async contract eligibility rules (what qualifies vs. what triggers 96505)</summary>

| Contract Surface | Eligible for Tier 1 / Tier 2 Lazy Proxy? | Notes |
| :--- | :--- | :--- |
| Public `async` methods / methods returning `Promise<R>` or `PromiseLike<R>` | **Yes** | Includes `CustomPromise<R> extends Promise<R>` and unions of Promises; contract must have at least 1 public async method. |
| `private`, `protected`, `#private`, and `static` class members | **Ignored** | Internal implementation state on a class does not disqualify the public contract. |
| Public data properties (including `public` / `readonly` constructor parameter properties) | **No (`96505`)** | Property access is synchronous; use `AsyncProvider<T>` or narrow the contract to an async interface. |
| Public getters or setters (`get` / `set`) | **No (`96505`)** | Accessor reads/writes are synchronous. |
| Synchronous or `void` public methods (or any non-Promise overload) | **No (`96505`)** | Cannot return a deferred `Promise` without breaking the method signature. |
| Public `then` method | **No (`96505`)** | A `.then` property would turn the proxy into a JavaScript thenable and trigger unintended `Promise` assimilation. |
| Call (`[call]`), construct (`[construct]`), or index (`[index]`) signatures | **No (`96505`)** | Cannot be safely forwarded through a method-only stub. |
| Empty interface/class with zero public async methods | **No (`96505`)** | Reported as `contract declares no public async (Promise-returning) methods`. |

Additional graph rules:
- Combining `Provider<T>` with `Lazy<T>` or a `@Lazy()` target is rejected with `96505`—use `Lazy<T>` or `AsyncProvider<T>`.
- Eager multi-binding arrays (`T[]`) and eager maps (`ReadonlyMap<K, V>`) cannot include `@Lazy()` beans—inject `ReadonlyMap<K, AsyncProvider<V>>` or `Instance<T>` (`getAsync()` / `toArrayAsync()`).

</details>

### 3. Zero-Codegen `CdiBuilder` Lazy Proxies (`dep.lazy` & `{ lazy: true }`)

In zero-codegen `@sateen/cdi/builder` containers, pass `{ lazy: true }` on bindings to skip eager singleton warming during `.boot()`, and inject consumer-side lazy proxies via `dep.lazy(Contract, options?)`. `dep.lazy(...)` breaks eager cycles, memoizes `@Dependent()` targets per injection point, and accepts optional `{ qualifier, methods }`.

```ts
import { defineContract } from '@sateen/cdi';
import { CdiBuilder, dep } from '@sateen/cdi/builder';

await using app = await CdiBuilder.create()
  .bind(PdfExporter, HeavyPdfExporter, [], { scope: 'singleton', lazy: true })
  .bindClass(OrderExportService, [dep.lazy(PdfExporter)])
  .boot();
```

<details>
<summary>Full runnable example (CdiBuilder with dep.lazy, qualifier, and deferred @PostConstruct)</summary>

```ts
import { defineContract, PostConstruct } from '@sateen/cdi';
import { CdiBuilder, dep } from '@sateen/cdi/builder';

export interface PdfExporter {
  exportPdf(orderId: string): Promise<string>;
}
export const PdfExporter = defineContract<PdfExporter>('PdfExporter');

export class HeavyPdfExporter implements PdfExporter {
  public warmed = false;

  @PostConstruct()
  public init(): void {
    this.warmed = true;
  }

  public async exportPdf(orderId: string): Promise<string> {
    return `PDF:${orderId}`;
  }
}

export class OrderExportService {
  public constructor(private readonly pdf: PdfExporter) {}

  public downloadPdf(orderId: string): Promise<string> {
    return this.pdf.exportPdf(orderId);
  }
}

await using app = await CdiBuilder.create()
  .bind(PdfExporter, HeavyPdfExporter, [], { scope: 'singleton', lazy: true, qualifier: 'pdf' })
  .bindClass(OrderExportService, [dep.lazy(PdfExporter, { qualifier: 'pdf', methods: ['exportPdf'] })])
  .boot();

// HeavyPdfExporter is not instantiated until downloadPdf() runs:
console.log(await app.get(OrderExportService).downloadPdf('ord-99'));
```

</details>

### 4. Deferred `@Lazy() @Startup(...)` & Bundle Guard (`96525`)

Background warmups, idle pre-hydrators, and event-triggered exporters must not silently drag heavy code into `main.js`. Combining `@Lazy()` with deferred `@Startup(...)` keeps the bean in a dynamic chunk while scheduling post-boot activation—enforced at compile time and in the IDE via `DEFERRED_STARTUP_REQUIRES_LAZY` (`96525`).

```ts
@Lazy()
@Singleton()
@Startup({ phase: 'idle', delayMs: 50, timeoutMs: 300 })
export class SearchIndexWarmup {
  @PostConstruct()
  public async warmIndex(): Promise<void> { /* downloaded via dynamic import() during idle */ }
}
```

Pass `{ eagerBundle: true }` on `@Startup(...)` or `defineStartup(...)` only when keeping a deferred startup bean inside the synchronous bundle is intentional.

### 5. Scoped Entrypoint Slices (`@ContainerRoot` & `entrypoints`)

When one codebase serves multiple entrypoints (API server, serverless handler, queue worker, CLI), mark slice roots with `@ContainerRoot('QuoteSlice')` (or `/** @containerRoot QuoteSlice */`, or `entrypoints` in `sateen.config.json`). Sateen emits a dedicated facade family (`createQuoteSliceScope`, `createQuoteSliceContainer`, `bootstrapQuoteSliceContainer`) requiring **only** the `CdiExternals` reachable from that slice and allowing bundlers to tree-shake everything else to 0 bytes.

```ts
@Singleton()
@ContainerRoot('QuoteSlice')
export class QuotePreviewEndpoint {
  public constructor(private readonly taxCalculator: TaxCalculator) {}
  public preview(subtotalCents: number): number { return this.taxCalculator.withTax(subtotalCents); }
}
```

<details>
<summary>Full runnable example (declarative entrypoints config &amp; booting a minimal slice)</summary>

```json
// sateen.config.json
{
  "scan": ["src"],
  "entrypoints": {
    "QuoteSlice": ["QuotePreviewEndpoint"],
    "BillingWorker": ["InvoiceSettlementWorker", "DeadLetterReprocessor"]
  }
}
```

```ts
// Only externals reachable by QuoteSlice are required — databaseUrl / stripeSecretKey are omitted:
import { bootstrapQuoteSliceContainer } from './.cdi/index.gen';

await using quote = await bootstrapQuoteSliceContainer({ taxBasisPoints: 700 });
console.log(quote.quotePreviewEndpoint.preview(1_000));
```

</details>

### 6. Compile-Time Async Lifecycle Guard

If any eager `@Singleton` (or `@Dependent` bean synchronously injected into one) declares an `async` `@PostConstruct()` hook, Sateen **omits** synchronous `create<Prefix>Container()` so callers must `await bootstrap<Prefix>Container()` instead of risking partially initialized singletons. Synchronous `@ContainerRoot` slices in the same build that do not reach the async bean keep their synchronous `create<Slice>Container()`, and `@Lazy()` beans with `async @PostConstruct()` never penalize synchronous containers.

```ts
// WarmupSlice reaches an eager async @PostConstruct() -> must await bootstrap:
await using warmup = await bootstrapWarmupSliceContainer();

// QuoteSlice is purely synchronous -> createQuoteSliceContainer() remains available:
await using quote = createQuoteSliceContainer({ taxBasisPoints: 500 });
```

Set `allowUnawaitedAsyncCreate: true` in `CdiConfig` only as a migration escape hatch when legacy call sites intentionally manage `await container.init()` manually.

---

## Configuration & API Surface

| Symbol / Option | Subpath / Type | Purpose |
| :--- | :--- | :--- |
| `@Lazy()` (`UniversalLazyDecorator`) | `@sateen/cdi` (`/** @lazy */`) | Marks a bean class or `@Produces()` member as async code-split, or annotates an `@Inject()` field / constructor parameter to request a Tier 2 lazy client proxy. |
| `Lazy<TargetType>` (`LazyBrand`) | `@sateen/cdi` (erased type) | Zero-runtime-cost type brand requesting a Tier 2 lazy client proxy for a 100%-async contract; declaration-merged with `@Lazy()`. |
| `AsyncProvider<BeanType>` | `@sateen/cdi` (`() => Promise<BeanType>`) | Universal Tier 3 on-demand async loader working for any contract (including sync/`void`/properties). |
| `createLazyBeanProxy(loader, methodNames?, options?)` | `@sateen/cdi` (`/* @__NO_SIDE_EFFECTS__ */`) | Creates a non-thenable forwarding stub (plain object when `methodNames` is known, or `Proxy` omitting `then`/`catch`/`finally`). Accepts `CreateLazyBeanProxyOptions` (`{ memoize?: boolean }` for `@Dependent()`). |
| `dep.lazy(token, options?)` | `@sateen/cdi/builder` (`LazyDepOptions`) | Zero-codegen `CdiBuilder` lazy client proxy modifier (`{ qualifier?, methods? }`). |
| `ZeroCodegenBindOptions.lazy` | `@sateen/cdi/builder` (`boolean`, default `false`) | Skips eager singleton warming during `CdiBuilder.boot()` until first resolution or `dep.lazy(...)` invocation. |
| `AsyncContractInspector` / `formatNonAsyncMembersReason` | `@sateen/cdi/codegen` | Inspects contract surfaces (AST fast path + `TypeChecker` fallback) to compute `AsyncContractAnalysis` (`{ proxyable, asyncMethods, nonAsyncMembers }`). |
| `resolve<Bean>Async(scope)` / `resolve<Interface>Async(scope)` | Generated `.cdi/index.gen.ts` | Standalone tree-shakable async resolvers emitted for lazy beans and interfaces. |
| `@ContainerRoot(sliceName?)` | `@sateen/cdi` (`/** @containerRoot Name */`) | Declares an entrypoint slice root (defaults to class name when `sliceName` is omitted). |
| `CdiConfig.entrypoints` | `@sateen/cdi/codegen` (`Readonly<Record<string, readonly string[]>>`) | Declarative slice map mapping PascalCase slice names to root bean class or interface names. |
| `CdiConfig.roots` / `pruneUnreachable` | `@sateen/cdi/codegen` (`readonly string[]` / `boolean`) | Prunes beans unreachable from configured roots, `@ContainerRoot`s, and observed event channels. |
| `CdiConfig.allowUnawaitedAsyncCreate` | `@sateen/cdi/codegen` (`boolean`, default `false`) | Escape hatch emitting synchronous `create<Prefix>Container` even when eager beans have `async @PostConstruct()`. |
| `ServiceProviderDescriptor.lazy` | `@sateen/cdi/codegen` (`boolean`, default `false`) | Marks a `cdi.services.json` third-party provider for dynamic `await import(...)` code-splitting. |

---

## Testing

`TestDeployment` executes all 3 lazy tiers identically to generated code—transparent `@Lazy()` proxies, consumer `Lazy<T>` / `@Lazy()` sites (deferring instantiation and `@PostConstruct()` until first method call), and `AsyncProvider<T>`—and validates non-async proxy violations with `.expectFailure(96505)`:

```ts
import { TestDeployment } from '@sateen/test-harness';
import { expect, it } from 'vitest';
import { HeavyPdfExporter, OrderExportService, type PdfExporter } from './pdf-exporter';

it('defers @Lazy bean instantiation behind a transparent proxy until first method call', async () => {
  await using app = await TestDeployment.create()
    .addClasses(OrderExportService, HeavyPdfExporter)
    .boot();

  expect(await app.get(OrderExportService).downloadPdf('ord-2')).toBe('PDF:ord-2');
  const direct = await app.getByNameAsync<PdfExporter>('PdfExporter');
  expect(await direct.exportPdf('ord-1')).toBe('PDF:ord-1');
});
```

---

## Diagnostics & Common Pitfalls

| Code | Error Constant | Cause & Fix |
| :--- | :--- | :--- |
| `96505` | `EAGER_DEPENDENCY_ON_LAZY_BEAN` | A consumer injects a non-async `@Lazy()` contract directly, applies `Lazy<T>` / `@Lazy()` to a contract with non-async members (message names every offending member), combines `Provider<T>` with a lazy target, or puts a `@Lazy()` bean into an eager `T[]` / `ReadonlyMap<K, V>`. Switch to `AsyncProvider<T>` (or `ReadonlyMap<K, AsyncProvider<V>>`), or narrow the contract to 100%-async methods. |
| `96523` | `LAZY_SYNC_INJECTION` | An Angular consumer uses `inject(LazyService)` / `inject<Lazy<T>>()` / `@Inject(Contract)` on a non-proxyable `@Lazy()` contract (message names exact offending non-async members). Use one of the **3 IDE Quick Fixes**: `inject<AsyncProvider<T>>()` (`cdiReplaceWithInjectAsyncProvider`), `injectLazy(...)` (`cdiReplaceWithInjectLazy`), or `injectLazySignal(...)` (`cdiReplaceWithInjectLazySignal`). |
| `96525` | `DEFERRED_STARTUP_REQUIRES_LAZY` | Declaring non-blocking `@Startup` without `@Lazy()`. Add `@Lazy()` (**1-click IDE Quick Fix available**) or `{ eagerBundle: true }`. |

---

## Under the Hood

<details>
<summary>How TreeShakableCodeEmitter emits non-thenable lazy proxies and isolated bundler chunks</summary>

1. **Type-Only Top-Level Imports:** For every bean requiring dynamic import (`@Lazy()`, `async @Produces()`, or a bean whose only consumers use `Lazy<T>` / `@Lazy()` / `AsyncProvider<T>`), `TreeShakableCodeEmitter` emits only `import type { HeavyPdfExporter } from './pdf-exporter'` at the top of the generated module—zero static value edges.
2. **Non-Thenable Proxy Generation:** For Tier 1 and Tier 2 injection sites, generated resolvers pass `createLazyBeanProxy(() => resolveHeavyPdfExporterAsync(scope), ['exportPdf'])` directly into the consumer constructor/field—using a plain object stub with exact validated method names (zero `Proxy` overhead and zero `.then` property so `Promise` assimilation never unwraps it).
   - For `@Dependent()` lazy targets, codegen passes `{ memoize: true }` so repeated method calls on the same proxy target the same `@Dependent()` instance for that injection point.
   - For normal-scoped (`{ proxy: true }`) `@Lazy()` targets, the loader thunk resolves the active ambient scope via `requireActiveScope(...)` on each call.
3. **Concurrent Deduplication & Chunk Isolation:** `resolveHeavyPdfExporterAsync(scope)` calls `scope.getOrCreateAsync(TOKEN, async currentScope => { const { HeavyPdfExporter } = await import('./pdf-exporter'); ... })`. Concurrent calls share one in-flight `Promise`, running `import()`, construction, and `@PostConstruct()` once per scope. Under `esbuild` (`splitting: true, format: 'esm'`), Vite, Rollup, Webpack, or Angular CLI, the lazy bean and its exclusive transitive dependencies emit into a separate on-demand chunk absent from the initial bundle.

</details>

---

## Related Guides

- [Injection & Member Fields (`inject()` & `@Inject()`)](./injection.md)
- [Lifecycle Hooks, `@Startup()` & Typed Events](./lifecycle-startup-and-events.md)
- [Producers & Disposers](./producers-and-disposers.md)
- [Programmatic Lookup (`Instance<T>`), Normal-Scope Proxies & Dynamic Plugins](./programmatic-lookup-and-proxies.md)
- [Angular Integration Guide](../../plugins/angular/docs/guide.md)
- [Incremental Codegen, HMR, Monorepos & Scale](../architecture/incremental-codegen.md)
