---
title: Angular Integration Guide
group: Official Plugins
description: Connect framework-free @sateen/cdi services to Angular with two-way DI, @Lazy() Signals, route/component scopes, CLI builders, and runner-agnostic TestBed testing.
---

# Angular Integration (`@sateen/plugin-angular`)

Keep your domain services 100% pure TypeScript while injecting interfaces, generic contracts, and `@Lazy()` chunks directly into Angular components with native `inject(...)`. `@sateen/plugin-angular` connects Sateen's compile-time container to Angular's `EnvironmentInjector`, standalone components, lazy routes, Zone.js and Zoneless Signals, Angular CLI / Nx builders, and `TestBed`.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../README.md) &nbsp;·&nbsp; [Plugins Hub](../../../docs/plugins.md) &nbsp;·&nbsp; [Docs Hub](../../../docs/README.md)

---

## Quickstart

Install the plugin alongside `@sateen/cdi`:

```bash
pnpm add @sateen/cdi @sateen/plugin-angular
pnpm add -D @sateen/test-harness typescript
```

1. **Enable the Angular CLI builder in `angular.json`** (or `project.json` in Nx) so incremental codegen (`src/.cdi/index.gen.ts` + `src/.cdi/angular.ng.gen.ts`) and pre-erasure `inject(...)` transforms run automatically on `ng build` and `ng serve`:

```json
{
  "architect": {
    "build": {
      "builder": "@sateen/plugin-angular:application",
      "options": {
        "browser": "src/main.ts",
        "tsConfig": "tsconfig.app.json"
      }
    },
    "serve": {
      "builder": "@sateen/plugin-angular:dev-server",
      "options": {
        "buildTarget": "web-app:build"
      }
    }
  }
}
```

2. **Bootstrap the container in `src/app/app.config.ts`** using the generated `provideAppCdi()` provider. It initializes eager singletons and blocking `@Startup()` tasks inside Angular's `APP_INITIALIZER`, forwards Angular's `Injector` into CDI bean instantiation, and automatically runs `@PreDestroy()` / `@Disposes()` cleanup when the `EnvironmentInjector` is destroyed (`DestroyRef.onDestroy`):

```ts
import type { ApplicationConfig } from '@angular/core';
import { provideAppCdi } from '../.cdi/angular.ng.gen';

export const appConfig: ApplicationConfig = {
  providers: [
    provideAppCdi({
      externals: () => ({ apiOrigin: 'https://api.example.com' })
    })
  ]
};
```

3. **Inject pure interfaces, generics, and 3-tier `@Lazy()` beans in components**:

```ts
import { Component, inject } from '@angular/core';
import type { AsyncProvider } from '@sateen/cdi';
import { injectLazySignal } from '@sateen/plugin-angular';
import { type Order, PaymentGateway, Repository } from '../domain/billing';
import { CsvExporter, PdfExporter } from '../domain/exporters';

@Component({
  standalone: true,
  selector: 'app-checkout',
  template: `<button (click)="pay('ord-1')">Pay</button>`
})
export class CheckoutComponent {
  private readonly gateway = inject(PaymentGateway);
  private readonly orders = inject(Repository<Order>);
  private readonly pdf = inject(PdfExporter);                           // Tier 1: transparent @Lazy() proxy
  private readonly loadCsv = inject<AsyncProvider<CsvExporter>>();      // Tier 3: universal AsyncProvider<T>
  protected readonly pdfSignal = injectLazySignal(PdfExporter);         // Reactive Zoneless signal

  public async pay(orderId: string): Promise<string> {
    const order = this.orders.findById(orderId);
    const receipt = this.gateway.charge(order?.accountId ?? 'guest', 2500);
    const csv = await this.loadCsv();
    return `${await this.pdf.exportPdf(receipt)}:${csv.format(receipt)}`;
  }
}
```

---

## Core Patterns

### 1. Pure Interfaces and Generic Contracts in Components

Define domain contracts as plain TypeScript interfaces—no `@Injectable()`, `InjectionToken<T>`, or `defineContract<T>()` wrapper required. `AngularCdiExtension` emits `declare module` augmentations in `src/.cdi/angular.ng.gen.ts` while the pre-erasure transform rewrites CDI `inject(...)` calls to `CDI_CONTAINER_BRIDGE` lookups before TypeScript strips generic type arguments.

```ts
export class BillingPanelComponent {
  private readonly gateway = inject(PaymentGateway);
  private readonly orders = inject(Repository<Order>);
  private readonly sandbox = inject(PaymentGateway, { qualifier: 'sandbox', optional: true });
  private readonly invoices = inject<Repository<Invoice>>();
}
```

<details>
<summary>Full runnable example (domain interfaces, CDI implementations, and standalone component)</summary>

```ts
// src/domain/billing.ts
import { Named, Singleton } from '@sateen/cdi';

export type Order = { readonly id: string; readonly accountId: string };
export type Invoice = { readonly id: string; readonly totalCents: number };

export interface PaymentGateway {
  charge(accountId: string, amountCents: number): string;
}

export interface Repository<EntityType> {
  findById(id: string): EntityType | undefined;
}

@Singleton()
export class StripePaymentGateway implements PaymentGateway {
  public charge(accountId: string, amountCents: number): string {
    return `stripe:${accountId}:${amountCents}`;
  }
}

@Singleton()
@Named('sandbox')
export class SandboxPaymentGateway implements PaymentGateway {
  public charge(accountId: string, amountCents: number): string {
    return `sandbox:${accountId}:${amountCents}`;
  }
}

@Singleton()
export class OrderRepository implements Repository<Order> {
  public findById(id: string): Order | undefined {
    return { id, accountId: 'acct-1' };
  }
}

// src/app/billing-panel.component.ts
import { Component, inject } from '@angular/core';
import { type Order, PaymentGateway, Repository } from '../domain/billing';

@Component({
  standalone: true,
  selector: 'app-billing-panel',
  template: `<p>{{ receipt }}</p>`
})
export class BillingPanelComponent {
  private readonly gateway = inject(PaymentGateway);
  private readonly orders = inject(Repository<Order>);
  private readonly sandbox = inject(PaymentGateway, { qualifier: 'sandbox', optional: true });
  protected readonly receipt = this.gateway.charge(
    this.orders.findById('ord-1')?.accountId ?? 'guest',
    1900
  );
}
```

</details>

### 2. Two-Way Angular DI Integration

Sateen beans can depend directly on Angular DI services (`HttpClient`, `Router`, `ActivatedRoute`, `ChangeDetectorRef`, `ElementRef`) without coupling your container bootstrap to manual boilerplate. Declare Angular services on interfaces extending `CdiExternals` (root) or `CdiScopeExternals<'route' | 'component'>` (scoped), and generated providers auto-wire them with Angular's `inject(...)` while keeping your beans testable in headless `TestDeployment` tests.

```text
Angular Component / Route / Guard
  |  inject(PaymentGateway) / injectLazy(...) / injectLazySignal(...)
  |  (pre-erasure transform rewrites interface & generic calls)
  v
+------------------------------------------------------------------------+
| CDI_CONTAINER_BRIDGE  (ContainerScopeBridge in EnvironmentInjector)    |
+------------------------------------------------------------------------+
  |  resolves eager or @Lazy() ESM chunk      ^  DestroyRef.onDestroy()
  v                                           |  -> scope.dispose()
+------------------------------------------------------------------------+
| Sateen ContainerScope  (singleton -> route -> component)                |
|  - Auto-wired CdiExternals / CdiScopeExternals<'route' | 'component'>  |
|  - HostInstantiationWrapper: runInInjectionContext(ngInjector, fn)     |
+------------------------------------------------------------------------+
  |  supplies Angular DI services to pure CDI beans
  v
Angular Injector  (HttpClient, Router, ActivatedRoute, ChangeDetectorRef)
```

```ts
export interface AppAngularExternals extends CdiExternals {
  readonly http: HttpClient;
  readonly router: Router;
}

@Singleton()
export class OrderApiClient {
  public constructor(private readonly http: HttpClient, private readonly router: Router) {}
}
// Generated provideAppCdi() auto-wires inject(HttpClient) and inject(Router)—zero args needed!
```

<details>
<summary>Full runnable example (auto-wired root, route, and component Angular externals)</summary>

```ts
// src/domain/angular-externals.ts
import { HttpClient } from '@angular/common/http';
import { ChangeDetectorRef, ElementRef } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { type CdiExternals, type CdiScopeExternals, Singleton } from '@sateen/cdi';
import { ComponentScoped, RouteScoped } from '@sateen/plugin-angular';

export interface AppAngularExternals extends CdiExternals {
  readonly http: HttpClient;
  readonly router: Router;
  readonly apiOrigin: string;
}

export interface CheckoutRouteExternals extends CdiScopeExternals<'route'> {
  readonly activatedRoute: ActivatedRoute;
}

export interface WidgetComponentExternals extends CdiScopeExternals<'component'> {
  readonly cdr: ChangeDetectorRef;
  readonly hostEl: ElementRef<HTMLElement>;
}

@Singleton()
export class OrderApiClient {
  public constructor(private readonly http: HttpClient, private readonly router: Router) {}
}

@RouteScoped()
export class CheckoutRoutePresenter {
  public constructor(
    private readonly api: OrderApiClient,
    private readonly activatedRoute: ActivatedRoute
  ) {}
}

@ComponentScoped()
export class WidgetPresenter {
  public constructor(
    private readonly routePresenter: CheckoutRoutePresenter,
    private readonly cdr: ChangeDetectorRef,
    private readonly hostEl: ElementRef<HTMLElement>
  ) {}
}

// src/app/app.config.ts — only non-Angular externals (apiOrigin) are required;
// HttpClient and Router are auto-wired via inject(...) and remain overridable.
import type { ApplicationConfig } from '@angular/core';
import { provideAppCdi } from '../.cdi/angular.ng.gen';

export const appConfig: ApplicationConfig = {
  providers: [provideAppCdi({ externals: () => ({ apiOrigin: 'https://api.example.com' }) })]
};
```

Because `ContainerScopeBridge` also registers `runInInjectionContext(ngInjector, fn)` as the scope's `HostInstantiationWrapper`, CDI beans instantiated inside Angular can also call Angular's `inject(...)` directly during construction or `@Lazy()` async instantiation. Prefer `CdiExternals` / `CdiScopeExternals` whenever you want compile-time `CAPTIVE_DEPENDENCY` (`96504`) enforcement and zero-Angular headless `TestDeployment` tests.

</details>

### 3. Zero-Boilerplate `@Lazy()` Code Splitting and Signals

Sateen supports all **3 lazy consumption tiers** directly in Angular—keeping heavy `@Lazy()` beans and their exclusive dependencies in separate on-demand ESM chunks while automatically pruning static value imports before `ngtsc` runs:

| Tier | Angular Usage | Works On | Notes |
| :--- | :--- | :--- | :--- |
| **Tier 1: Transparent `@Lazy()` Proxy** | `inject(PdfExporter)` | 100%-async `@Lazy()` contracts/beans | Resolves a non-thenable lazy proxy synchronously; zero wrapper boilerplate at call sites. |
| **Tier 2: Explicit Consumer `Lazy<T>`** | `inject<Lazy<ArchiveExporter>>()` | `@Lazy()` **or eager** 100%-async contracts | Opts a component into lazy loading without annotating the bean class. |
| **Tier 3: Universal `AsyncProvider<T>` / Signals** | `inject<AsyncProvider<CsvExporter>>()`, `injectLazy(...)`, `injectLazySignal(...)` | **Any** contract (including sync/`void`/properties) | Supports `{ qualifier?, optional? }` and reactive Zoneless template rendering via `LazyBeanSignal<T>`. |

```ts
export class InvoiceActionsComponent {
  private readonly pdf = inject(PdfExporter);                           // Tier 1: transparent proxy
  private readonly archive = inject<Lazy<ArchiveExporter>>();           // Tier 2: explicit Lazy<T>
  private readonly loadCsv = inject<AsyncProvider<CsvExporter>>();      // Tier 3: universal AsyncProvider<T>
  private readonly loadReport = injectLazy(ReportExporter);             // Tier 3: helper shorthand
  protected readonly pdfSignal = injectLazySignal(PdfExporter, { immediate: true });
}
```

<details>
<summary>Full runnable example (3-tier lazy injection and Zoneless injectLazySignal template)</summary>

```ts
// src/domain/exporters.ts
import { Lazy, Singleton } from '@sateen/cdi';

export interface PdfExporter {
  exportPdf(invoiceId: string): Promise<string>;
}

@Lazy()
@Singleton()
export class HeavyPdfExporter implements PdfExporter {
  public async exportPdf(invoiceId: string): Promise<string> {
    return `PDF:${invoiceId}`;
  }
}

@Lazy()
@Singleton()
export class CsvExporter {
  public format(invoiceId: string): string {
    return `CSV:${invoiceId}`;
  }
}

// src/app/invoice-actions.component.ts
import { Component, inject } from '@angular/core';
import type { AsyncProvider, Lazy } from '@sateen/cdi';
import { injectLazy, injectLazySignal } from '@sateen/plugin-angular';
import { CsvExporter, PdfExporter } from '../domain/exporters';

@Component({
  standalone: true,
  selector: 'app-invoice-actions',
  template: `
    @if (pdfSignal.loading()) {
      <span>Loading exporter...</span>
    } @else if (pdfSignal.error()) {
      <span>Failed to load exporter</span>
    } @else if (pdfSignal(); as exporter) {
      <button (click)="preview(exporter)">Preview</button>
    }
    <button (click)="download('inv-42')">Download</button>
  `
})
export class InvoiceActionsComponent {
  private readonly pdf = inject(PdfExporter);
  private readonly lazyPdf = inject<Lazy<PdfExporter>>();
  private readonly loadCsv = inject<AsyncProvider<CsvExporter>>();
  private readonly loadCsvAlt = injectLazy(CsvExporter);
  protected readonly pdfSignal = injectLazySignal(PdfExporter, { immediate: true });

  public preview(exporter: PdfExporter): Promise<string> {
    return exporter.exportPdf('inv-42');
  }

  public async download(invoiceId: string): Promise<string> {
    const csv = await this.loadCsv();
    const alt = await this.loadCsvAlt();
    return `${await this.pdf.exportPdf(invoiceId)}:${await this.lazyPdf.exportPdf(invoiceId)}:${csv.format(invoiceId)}:${alt.format(invoiceId)}`;
  }
}
```

`injectLazySignal` works seamlessly in both Zone.js and Angular 20+ Zoneless (`provideZonelessChangeDetection()`) apps, deduplicates concurrent `load()` calls, and guards against signal updates after `DestroyRef.onDestroy`. All lazy forms (`inject<Lazy<T>>()`, `inject<AsyncProvider<T>>()`, `injectLazy`, and `injectLazySignal`) support pure/generic interfaces and `{ qualifier, optional }` options. Calling synchronous `inject(...)` or `inject<Lazy<T>>()` on a non-proxyable contract triggers IDE diagnostic `96523` naming the exact offending non-async member(s) with **3** 1-click Quick Fixes (`cdiReplaceWithInjectAsyncProvider`, `cdiReplaceWithInjectLazy`, `cdiReplaceWithInjectLazySignal`).

</details>

#### Pre-`ngtsc` Constructor `@Inject()` + `@Lazy()` and Sateen Field `@Inject()` Lowering

Teams preferring classic Angular constructor DI or `@sateen/cdi` field decorators can use all 3 lazy tiers without sacrificing code-splitting. Before `ngtsc` compiles the class, `AngularConsumerTransformer` strips `@Lazy()` / `@Named()` / `@Qualifier()`, lowers constructor `@Inject(Contract)` parameters to bridge-backed `defineLazyContract` / `defineAsyncContract` / `defineAngularContract` tokens, lowers `@sateen/cdi` `@Inject()` fields on `@Component` / `@Directive` / `@Pipe` classes to `CDI_CONTAINER_BRIDGE` field initializers, and **prunes static value imports** so Angular's `ɵɵdirectiveInject(...)` never pulls lazy modules into the entry chunk:

```ts
@Component({ standalone: true, selector: 'app-legacy-export', template: '' })
export class LegacyExportComponent {
  @CdiInject() @Lazy() private readonly archive!: ArchiveExporter;           // Sateen field @Inject() + @Lazy()
  @CdiInject() private readonly loadCsv!: AsyncProvider<CsvExporter>;        // Sateen field AsyncProvider<T>

  public constructor(
    @Inject(PdfExporter) @Lazy() private readonly pdf: PdfExporter,          // Ctor @Inject() + @Lazy()
    @Inject(CsvExporter) private readonly csvLoader: AsyncProvider<CsvExporter>
  ) {}
}
```

<details>
<summary>Full runnable example (all 4 constructor @Inject() forms &amp; Sateen @Inject() component fields)</summary>

```ts
import { Component, Inject } from '@angular/core';
import { type AsyncProvider, Inject as CdiInject, Lazy, Named } from '@sateen/cdi';
import { ArchiveExporter, CsvExporter, PdfExporter } from '../domain/exporters';

@Component({ standalone: true, selector: 'app-export-suite', template: '' })
export class ExportSuiteComponent {
  // Sateen @Inject() fields inside @Component / @Directive / @Pipe (lowered pre-ngtsc):
  @CdiInject() @Lazy() private readonly fieldArchive!: ArchiveExporter;
  @CdiInject() private readonly fieldPdf!: Lazy<PdfExporter>;
  @CdiInject() private readonly fieldCsv!: AsyncProvider<CsvExporter>;
  @CdiInject() @Named('eu') private readonly euArchive!: Lazy<ArchiveExporter>;

  // Angular constructor @Inject(...) forms (all 4 supported with static import pruning):
  public constructor(
    @Inject(PdfExporter) private readonly transparentPdf: PdfExporter,          // Tier 1: 100%-async @Lazy()
    @Inject(ArchiveExporter) @Lazy() private readonly explicitArchive: ArchiveExporter, // Tier 2: @Lazy()
    @Inject(ArchiveExporter) private readonly brandArchive: Lazy<ArchiveExporter>,      // Tier 2: Lazy<T>
    @Inject(CsvExporter) private readonly loadCsv: AsyncProvider<CsvExporter>           // Tier 3: AsyncProvider<T>
  ) {}

  public async run(orderId: string): Promise<string> {
    const csv = await this.loadCsv();
    const fieldCsv = await this.fieldCsv();
    await this.fieldArchive.store(orderId);
    await this.explicitArchive.store(orderId);
    await this.brandArchive.store(orderId);
    await this.euArchive.store(orderId);
    return `${await this.transparentPdf.exportPdf(orderId)}:${await this.fieldPdf.exportPdf(orderId)}:${csv.format(orderId)}:${fieldCsv.format(orderId)}`;
  }
}
```

Standard Angular `@Inject(APP_TITLE_TOKEN)` parameters remain untouched, `@Injectable() @Singleton()` CDI beans are not rewritten as Angular consumers, and `emitDecoratorMetadata: true` builds (`ts-jest` CJS) strip rewritten parameter types so zero `require(...)` edge leaks to the lazy module.

</details>

### 4. Route, Component, and Startup Lifecycles

Bind contextual lifecycles directly to Angular's router and component tree using `@RouteScoped()` (`parent: 'session'`) and `@ComponentScoped()` (`parent: 'route'`). Generated `provideRouteScope()` defers bean creation until after route guards (`canMatch` / `canActivate`) succeed and disposes `@RouteScoped()` beans automatically when leaving the route branch; generated `provideComponentScope()` ties `@ComponentScoped()` lifecycles to `DestroyRef`.

```ts
@RouteScoped()
export class CheckoutWizardState {
  @PreDestroy()
  public reset(): void { /* runs automatically when leaving the route */ }
}

// In routes: { path: 'checkout', providers: [provideRouteScope()], component: CheckoutPage }
// In @Component({ providers: [provideComponentScope()] }) for @ComponentScoped() beans
```

<details>
<summary>Full runnable example (route scope, component scope, lazy route slice, and @Startup phases)</summary>

```ts
// src/domain/checkout-lifecycle.ts
import { ContainerRoot, Lazy, PreDestroy, Singleton, Startup } from '@sateen/cdi';
import { ComponentScoped, RouteScoped } from '@sateen/plugin-angular';

@Singleton()
@Startup({ phase: 'blocking' })
export class AppConfigWarmup {
  public ready = true;
}

@Lazy()
@Singleton()
@Startup({ phase: 'idle', delayMs: 50, timeoutMs: 300 })
export class SearchIndexWarmup {}

@RouteScoped()
export class CheckoutWizardState {
  public step = 1;

  @PreDestroy()
  public reset(): void {
    this.step = 1;
  }
}

@ComponentScoped()
export class StepPanelState {
  public constructor(public readonly wizard: CheckoutWizardState) {}
}

@ContainerRoot('Admin')
@Singleton()
export class AdminAuditService {}

// src/app/app.routes.ts
import type { Routes } from '@angular/router';
import { provideRouteScope } from '../.cdi/angular.ng.gen';
import { provideAdminCdi } from '../.cdi/slices/admin.ng.gen';

export const routes: Routes = [
  {
    path: 'checkout',
    providers: [provideRouteScope()],
    loadComponent: () => import('./checkout-page.component').then(m => m.CheckoutPageComponent)
  },
  {
    path: 'admin',
    providers: [provideAdminCdi()],
    loadComponent: () => import('./admin-page.component').then(m => m.AdminPageComponent)
  }
];
```

- **Blocking `@Startup()`**: `phase: 'blocking'` beans are awaited inside Angular's `APP_INITIALIZER` before the root component renders.
- **Deferred `@Lazy() @Startup()`**: `'background'`, `'idle'`, `onEvent`, and custom `@MapKey` phases stay in dynamic ESM chunks and cancel automatically via `scope.abortSignal` when the injector is destroyed. Control startup behavior via `provideAppCdi({ startupMode: 'all' | 'blocking' | 'none' })` (defaults to `'all'`).
- **Lazy route slices**: `@ContainerRoot('Admin')` emits a standalone slice module at `src/.cdi/slices/admin.ng.gen.ts` (or a custom path via `plugins.angular.sliceOutputs`) so admin beans bundle exclusively into the lazy route chunk.

</details>

### 5. CLI Builders, Custom Delegates, and `@Component` Pointcuts

The drop-in builders (`:application`, `:browser`, `:dev-server`) resolve `@angular/build` or `@angular-devkit/build-angular` dynamically from your workspace `node_modules`—and support custom Nx/Webpack/esbuild delegates declaratively under `"cdi"` in `angular.json`. You can also weave Angular `hostDirectives` or CDI `MethodInterceptor` chains onto matching `@Component` classes via `plugins.angular.componentPointcuts` in `sateen.config.json`.

```json
{
  "plugins": {
    "angular": {
      "componentPointcuts": [{
        "files": ["src/app/pages/**"],
        "hostDirectives": [{ "directive": "PageImpressionDirective", "from": "./src/app/telemetry/page-impression.directive" }],
        "interceptors": [{ "interceptor": "AuditActionInterceptor", "methods": ["pay", "submit*"] }]
      }]
    }
  }
}
```

<details>
<summary>Full runnable example (custom builder delegation, Module Federation / Webpack, and AnalogJS Vite)</summary>

**Declarative builder delegation in `angular.json` / `project.json`:**

```json
{
  "architect": {
    "build": {
      "builder": "@sateen/plugin-angular:browser",
      "options": {
        "main": "src/main.ts",
        "tsConfig": "tsconfig.app.json",
        "cdi": {
          "delegate": "@nx/angular:webpack-browser",
          "webpackConfig": "./webpack.extra.cjs"
        }
      }
    },
    "build-esbuild": {
      "builder": "@sateen/plugin-angular:application",
      "options": {
        "browser": "src/main.ts",
        "tsConfig": "tsconfig.app.json",
        "cdi": {
          "delegate": { "module": "@angular/build", "export": "buildApplication" },
          "esbuildPlugins": ["./tools/license-banner-plugin.cjs"]
        }
      }
    }
  }
}
```

**Programmatic Webpack / Module Federation (`webpack.config.ts`):**

```ts
import { applyCdiToWebpackConfig, type WebpackConfigurationLike } from '@sateen/plugin-angular/builders';

export default (config: WebpackConfigurationLike): WebpackConfigurationLike =>
  applyCdiToWebpackConfig(config, { rootDir: import.meta.dirname });
```

**AnalogJS & Vite (`vite.config.ts`):**

```ts
import analog from '@analogjs/platform';
import { sateenAngularVitePlugin } from '@sateen/plugin-angular/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [sateenAngularVitePlugin(), analog()]
});
```

</details>

### 6. Zone.js Ambient Scopes

When using `{ proxy: true }` ambient normal scopes across `await`, `Promise`, or macrotask boundaries in Zone.js-enabled apps, register `provideCdiZoneAmbientScopes()` from `@sateen/plugin-angular/zone` and execute async workflows inside `runInZoneScope(scope, fn)`. In Angular 20+ Zoneless apps where `globalThis.Zone` is absent, `ZoneAmbientScopeStorage` falls back transparently to the active `AmbientScopeStorage` and restores prior storage on `DestroyRef.onDestroy`.

```ts
import type { ApplicationConfig } from '@angular/core';
import { provideCdiZoneAmbientScopes, runInZoneScope } from '@sateen/plugin-angular/zone';
import { provideAppCdi } from '../.cdi/angular.ng.gen';

export const appConfig: ApplicationConfig = {
  providers: [provideAppCdi(), provideCdiZoneAmbientScopes()]
};

// Propagate an active contextual scope across awaits and macrotasks in Zone.js apps:
// await runInZoneScope(requestScope, async () => await workflow.execute());
```

---

## Configuration & API Surface

### Runtime & Generated Providers

| Symbol | Subpath / Source | Purpose |
| :--- | :--- | :--- |
| `provideAppCdi(options?)` | `src/.cdi/angular.ng.gen.ts` | Generated root `EnvironmentProviders` (`externals`, `overrides`, `startupMode`). Prefix matches `containerPrefix` (default `'App'`). |
| `provideRouteScope(externals?)` | `src/.cdi/angular.ng.gen.ts` | Generated guard-safe `Provider[]` for `@RouteScoped()` beans; auto-wires `@angular/router` `Router` and route externals. |
| `provideComponentScope(externals?)` | `src/.cdi/angular.ng.gen.ts` | Generated `Provider[]` for `@ComponentScoped()` beans; auto-wires component externals (e.g., `ChangeDetectorRef`, `ElementRef`). |
| `provide<Slice>Cdi(options?)` | `src/.cdi/slices/<slug>.ng.gen.ts` | Generated lazy route slice providers for `@ContainerRoot('<Slice>')` subgraphs. |
| `RouteScoped` / `ComponentScoped` | `@sateen/plugin-angular` | Built-in scope decorators (`'route'` with `parent: 'session'`; `'component'` with `parent: 'route'`). |
| `injectLazy(token, qualifier?)` | `@sateen/plugin-angular` | Captures `CDI_CONTAINER_BRIDGE` in an injection context and returns `AsyncProvider<T>` (`() => Promise<T>`). |
| `injectLazySignal(token, options?)` | `@sateen/plugin-angular` | Returns `LazyBeanSignal<T>` (`Signal<T \| undefined>` with `{ value, loading, error, load() }`). Options: `{ immediate?: boolean; qualifier?: string }`. |
| `provideCdiScope` / `provideCdiRouteScope` / `provideCdiChildScope` | `@sateen/plugin-angular` | Low-level provider factories backing generated `.ng.gen.ts` helpers (`ContainerScopeBridge`). |
| `defineAngularContract` / `defineLazyContract` / `defineAsyncContract` | `@sateen/plugin-angular` | Tree-shakable (`/* @__NO_SIDE_EFFECTS__ */`) bridge-backed Angular `InjectionToken` helpers accepting `AngularContractOptions` (`{ qualifier?, optional? }`), used manually or synthesized by the pre-`ngtsc` `@Inject(...)` rewriter. |
| `CDI_CONTAINER_BRIDGE` | `@sateen/plugin-angular` | Hierarchical Angular `InjectionToken<CdiBridgeLookup>` exposing `get`, `getAsync`, `getByName`, `getByNameAsync`, `hasByName`, `getLazyProxyByName`, `createChildBridge`, `init`, `runStartupTasks`, and `dispose`. |
| `provideCdiZoneAmbientScopes` / `runInZoneScope` / `ZoneAmbientScopeStorage` | `@sateen/plugin-angular/zone` | Zone.js `AmbientScopeStorage` adapter with automatic Zoneless fallback and `DestroyRef` restoration. |

### Builders, Transforms & Testing Subpaths

| Subpath | Key Exports | Purpose |
| :--- | :--- | :--- |
| `@sateen/plugin-angular/builders` | `runCdiApplicationBuilder`, `runCdiBrowserBuilder`, `runCdiDevServerBuilder`, `createAngularCdiEsbuildPlugin`, `applyCdiToWebpackConfig`, `CdiAngularWebpackPlugin`, `cdiPreNgtscWebpackLoader` | Drop-in Angular CLI / Nx builders (`:application`, `:browser`, `:dev-server`) and programmatic Webpack/esbuild composition. |
| `@sateen/plugin-angular/builders.json` | `application`, `browser`, `dev-server` | Angular Architect builder manifest referenced by `angular.json` / `project.json`. |
| `@sateen/plugin-angular/codegen` | `AngularCdiExtension`, `createAngularCdiExtension`, `generateAngularBridge`, `deriveAngularOutputPath`, `createAngularPreErasureTransformer`, `transformAngularConsumerSource`, `AngularDecoratedMemberRewriter` | Auto-discovered `CdiExtension` emitting `.ng.gen.ts` bridges + pre-erasure AST transformer & decorated constructor/field rewriter. |
| `@sateen/plugin-angular/vite` | `sateenAngularVitePlugin(options?)` | Vite/Vitest `enforce: 'pre'` plugin (`cdiConfig?`, `runCodegen?` default `true`, plus transformer options). |
| `@sateen/plugin-angular/jest` | `withCdiJestConfig(config, options?)`, `factory`, `createAngularJestTransformer` | `ts-jest` / `jest-preset-angular` pre-erasure `astTransformers.before` integration (`defaultPreset` defaults to `'jest-preset-angular'`). |
| `@sateen/plugin-angular/testing` | `provideTestDeployment(deployment, options?)`, `TestDeploymentBridgeAdapter`, `DeploymentTokenMapper` | Sealed `TestBed` integration (`options?: { tokens?, disposeOnReset?: boolean }` where `disposeOnReset` defaults to `true`). |

### Configuration Options (`sateen.config.json` & `angular.json`)

| Location | Option | Type | Default | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `plugins.angular` | `enabled` | `boolean` | `true` | Enables or disables `.ng.gen.ts` emission during codegen. |
| `plugins.angular` | `output` | `string` | `<outputDir>/angular.ng.gen.ts` | Overrides primary bridge output path (swaps `.gen.ts` -> `.ng.gen.ts` in single-file mode). |
| `plugins.angular` | `sliceOutputs` | `Record<string, string>` | `<outputDir>/slices/<slug>.ng.gen.ts` | Per-slice output overrides keyed by PascalCase slice name (e.g., `{ "Admin": "src/app/admin/admin.ng.gen.ts" }`). |
| `plugins.angular` | `componentPointcuts` | `CdiAngularComponentPointcut[]` | `[]` | Rules matching `files`, `excludeFiles`, `decorators`, or `supertypes` to inject `hostDirectives` (`{ directive, from, inputs?, outputs? }`) and/or `interceptors` (`{ interceptor, methods?, qualifier?, options?, optionsExpression? }`). |
| `angular.json` `cdi` | `delegate` | `string \| { module, export? }` | Auto-detected `@angular/build` or `@angular-devkit/build-angular` | Overrides the underlying Architect builder engine (`'@nx/angular:webpack-browser'` or `{ module, export }`). |
| `angular.json` `cdi` | `webpackConfig` | `string` | `undefined` | Module path exporting `(config, options) => config` chained after `applyCdiToWebpackConfig` (`browser`, `dev-server`). |
| `angular.json` `cdi` | `esbuildPlugins` | `string[]` | `[]` | Module paths exporting an `EsbuildPluginLike` or `(options) => plugin` appended after Sateen's plugin (`application`, `dev-server`). |

---

## Testing

Configure the pre-erasure test transform once in `vitest.config.ts` (`plugins: [sateenAngularVitePlugin(), angular()]`) or `jest.config.ts` (`export default withCdiJestConfig({ preset: 'jest-preset-angular' })`), then pass a real `TestDeployment` micro-deployment to `provideTestDeployment(deployment)` in `TestBed`.

```ts
await using deployment = await TestDeployment.create()
  .addClasses(HeavyPdfExporter, CsvExporter, InMemoryOrderRepository)
  .addAlternatives(FakePaymentGateway)
  .boot();

TestBed.configureTestingModule({
  imports: [CheckoutComponent],
  providers: [provideTestDeployment(deployment)]
});
```

<details>
<summary>Full runnable example (Vitest/Jest config and complete TestBed spec with disposal and startup flushing)</summary>

**Vitest (`vitest.config.ts`):**

```ts
import angular from '@analogjs/vite-plugin-angular';
import { sateenAngularVitePlugin } from '@sateen/plugin-angular/vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [sateenAngularVitePlugin(), angular()]
});
```

**Jest (`jest.config.ts`):**

```ts
import { withCdiJestConfig } from '@sateen/plugin-angular/jest';

export default withCdiJestConfig({
  preset: 'jest-preset-angular',
  setupFilesAfterEnv: ['<rootDir>/setup-jest.ts']
});
```

**Runner-agnostic `TestBed` test (`checkout.component.spec.ts`):**

```ts
import { TestBed } from '@angular/core/testing';
import { Alternative, PreDestroy, Singleton } from '@sateen/cdi';
import { provideTestDeployment } from '@sateen/plugin-angular/testing';
import { TestDeployment } from '@sateen/test-harness';
import { type Order, type PaymentGateway, type Repository } from '../domain/billing';
import { CsvExporter, HeavyPdfExporter } from '../domain/exporters';
import { CheckoutComponent } from './checkout.component';

@Singleton()
class InMemoryOrderRepository implements Repository<Order> {
  public findById(id: string): Order | undefined {
    return { id, accountId: 'acct-7' };
  }
}

@Singleton()
@Alternative()
class FakePaymentGateway implements PaymentGateway {
  public readonly charges: Array<{ readonly accountId: string; readonly cents: number }> = [];
  public disposed = false;

  public charge(accountId: string, cents: number): string {
    this.charges.push({ accountId, cents });
    return `fake:${accountId}:${cents}`;
  }

  @PreDestroy()
  public close(): void {
    this.disposed = true;
  }
}

it('charges FakePaymentGateway, resolves 3-tier lazy proxies, and disposes cleanly on TestBed reset', async () => {
  await using deployment = await TestDeployment.create()
    .addClasses(HeavyPdfExporter, CsvExporter, InMemoryOrderRepository)
    .addAlternatives(FakePaymentGateway)
    .boot();

  TestBed.configureTestingModule({
    imports: [CheckoutComponent],
    providers: [provideTestDeployment(deployment)]
  });

  const fixture = TestBed.createComponent(CheckoutComponent);
  fixture.detectChanges();

  const exported = await fixture.componentInstance.pay('ord-7');
  expect(exported).toBe('PDF:fake:acct-7:2500:CSV:fake:acct-7:2500');
  expect(deployment.get(FakePaymentGateway).charges).toEqual([{ accountId: 'acct-7', cents: 2500 }]);

  TestBed.resetTestingModule();
  expect(deployment.get(FakePaymentGateway).disposed).toBe(true);
});
```

- **Full 3-tier lazy parity**: `provideTestDeployment` wires `TestDeploymentBridgeAdapter` with identical support for transparent `@Lazy()` proxies, `inject<Lazy<T>>()`, `inject<AsyncProvider<T>>()`, constructor `@Inject()` + `@Lazy()`, and Sateen field `@Inject() @Lazy()`.

- **Sealed container safety**: Unregistered dependencies fail immediately with `CdiDeploymentError('MISSING_BINDING')` rather than leaking unconfigured root singletons.
- **Deterministic lifecycle**: `provideTestDeployment` hooks `DestroyRef.onDestroy(() => void deployment.dispose())` by default (idempotent with `await using`). Pass `{ disposeOnReset: false }` when reusing a read-only deployment across multiple `TestBed` setups.
- **Deterministic `@Startup()` flushing**: Call `await deployment.runStartupTasks({ phase: 'idle' })` (or `await TestBed.inject(CDI_CONTAINER_BRIDGE).runStartupTasks(...)`) to flush deferred tasks without fake timers.

</details>

---

## Diagnostics & Common Pitfalls

| Code | Diagnostic / Error | Cause | Fix |
| :--- | :--- | :--- | :--- |
| `96523` | `LAZY_SYNC_INJECTION` | Using `inject(LazyBean)`, `inject<Lazy<T>>()`, constructor `@Inject(Contract)`, or `@Inject()` component field on a non-proxyable `@Lazy()` or `Lazy<T>` contract exposing non-async members (diagnostic names every offending member). | Use one of the **3** 1-click IDE Quick Fixes (`cdiReplaceWithInjectAsyncProvider` -> `inject<AsyncProvider<T>>()`, `cdiReplaceWithInjectLazy` -> `injectLazy(...)`, or `cdiReplaceWithInjectLazySignal` -> `injectLazySignal(...)`), or narrow the contract to 100%-async methods. |
| `96524` | `ANGULAR_CTOR_INTERFACE` | Undecorated TypeScript `interface` parameter in an Angular `@Component`, `@Directive`, `@Pipe`, or `@Injectable` constructor (erased by Angular's compiler; never fires when `@Inject(Contract)` is present). | Use the 1-click IDE Quick Fix (`cdiConvertCtorInterfaceToFieldInject`) to convert to `private readonly field = inject(Contract)`, or decorate with `@Inject(Contract)`. |
| `96522` | `GENERIC_TOKEN_ERASURE` | Calling `inject(Repository<Order>)` in a workspace where `@sateen/plugin-angular`'s build/test transform is not configured. | Enable `@sateen/plugin-angular:application` / `:browser` in `angular.json`, `sateenAngularVitePlugin()` in Vitest, or `withCdiJestConfig(...)` in Jest. |
| `96521` | `GENERIC_TOKEN_ERASED` | A generic contract sentinel or open generic bean class reached runtime with stripped `<Type>` arguments. | Ensure the pre-erasure transform runs on the failing file (builder, Vite, or Jest `astTransformers.before`). |
| `96504` | `CAPTIVE_DEPENDENCY` | A longer-lived bean (e.g., `@Singleton()`) injects a shorter-lived Angular external or bean (e.g., `@ComponentScoped()` `ChangeDetectorRef`). | Move the consumer into the matching scope (`@ComponentScoped()` / `@RouteScoped()`) or inject a `Provider<T>`. |
| `96517` | `CONFIGURATION_ERROR` | Bare `inject()` with no token/type argument, missing `provideAppCdi()` / `provideTestDeployment()` provider, or value-importing a pure interface through an `export type` barrel. | Pass a token or type argument (`inject<Contract>()`), register `provideAppCdi()`, or import the contract from its declaring module / change the barrel to `export { Contract }`. |
| `96501` / `96502` | `MISSING_BINDING` / `AMBIGUOUS_BINDING` | No CDI bean or multiple beans match an `inject(...)` target in an Angular consumer. | Add a matching `@Singleton()` / `@Scoped(...)` bean (or `{ optional: true }`), or disambiguate with `@Primary()` / `{ qualifier: '...' }`. |

---

## Under the Hood

<details>
<summary>How .ng.gen.ts emission, pre-erasure AST transforms, and tree-shaking work</summary>

1. **Self-registering codegen extension (`"cdiExtension": "./dist/codegen.cjs"`)**: Installing `@sateen/plugin-angular` automatically registers `AngularCdiExtension` with `@sateen/cdi`. In default chunked directory mode, it emits `src/.cdi/angular.ng.gen.ts` and per-slice modules under `src/.cdi/slices/<slug>.ng.gen.ts`. In single-file mode (`output: "src/cdi-container.gen.ts"`), it emits `src/cdi-container.ng.gen.ts`.
2. **Zero-boilerplate type augmentation**: For pure interfaces and generic interfaces (`PaymentGateway`, `Repository<T>`), `AngularBridgeEmitter` emits `declare module '...'` value declarations in `.ng.gen.ts` so `tsc` and your IDE typecheck `inject(PaymentGateway)` and `inject(Repository<Order>)` with exact return types.
3. **Pre-erasure call-site rewriting, decorated member lowering & static import pruning**: Before `ngtsc` or `esbuild` erases generic arguments or emits runtime imports, `AngularConsumerTransformer` and `AngularDecoratedMemberRewriter`:
   - Rewrite CDI `inject(...)` (including transparent 100%-async `@Lazy()` proxies, `inject<Lazy<T>>()`, and `inject<AsyncProvider<T>>()`), `injectLazy(...)`, and `injectLazySignal(...)` calls to `CDI_CONTAINER_BRIDGE` lookups while preserving `{ optional: true }` `null` semantics.
   - Rewrite Angular constructor `@Inject(Contract)` (+ `@Lazy()` / `Lazy<T>` / `AsyncProvider<T>`) parameters into deduplicated `/* @__PURE__ */` `defineLazyContract` / `defineAsyncContract` / `defineAngularContract` tokens, stripping `@Lazy()` / `@Named()` / `@Qualifier()` before `ngtsc` (and stripping rewritten parameter types under `emitDecoratorMetadata: true` for `ts-jest` CJS).
   - Lower `@sateen/cdi` `@Inject()` (+ `@Lazy()` / `Lazy<T>` / `AsyncProvider<T>`) fields inside `@Component` / `@Directive` / `@Pipe` classes into `CDI_CONTAINER_BRIDGE` field initializers.
   - Demote synthetic interface and lazy bean value imports to `import type` so zero static import of a lazy module leaks into entry chunks, while leaving standard Angular DI tokens (`HttpClient`, `ElementRef`, `InjectionToken`) completely untouched.
4. **Guard-safe route lifecycles**: `provideCdiRouteScope` wraps route tokens in epoch-tracked proxies backed by `RouteScopeBridgeController`. Navigating past a cancelled `canMatch` / `canActivate` guard never instantiates `@RouteScoped()` beans; leaving the route branch disposes the child scope immediately; re-entering transparently allocates a fresh contextual instance.
5. **On-demand codegen & tree-shaking**: Generated `.ng.gen.ts` files omit observer registration and `@Startup()` coordinator imports whenever a root container or slice declares zero listeners or startup tasks, and mark all exported provider helpers `/* @__PURE__ */`.

</details>

---

## Related Guides

- [Lazy Beans & Code Splitting](../../../docs/core-cdi/lazy-and-code-splitting.md)
- [Scopes & Externals](../../../docs/core-cdi/scopes-and-externals.md)
- [Lifecycle, `@Startup()`, and Events](../../../docs/core-cdi/lifecycle-startup-and-events.md)
- [Testing with `TestDeployment`](../../../docs/testing/test-deployment.md)
- [IDE & LSP Integration](../../../docs/tooling/ide-and-lsp.md)
- [Official Plugins Hub](../../../docs/plugins.md)
