# @sateen/plugin-angular

Connect framework-free `@sateen/cdi` domain services to Angular's `EnvironmentInjector`, standalone components, lazy routes, Zone.js and Zoneless Signals, Angular CLI / Nx builders, and `TestBed`—with zero `InjectionToken` or `@Injectable()` boilerplate.

[Full Guide](./docs/guide.md) &nbsp;·&nbsp; [Plugins Hub](../../docs/plugins.md) &nbsp;·&nbsp; [Docs Hub](../../docs/README.md) &nbsp;·&nbsp; [Apache-2.0](./LICENSE)

---

## Install

```bash
pnpm add @sateen/cdi @sateen/plugin-angular
pnpm add -D @sateen/test-harness typescript
```

Peer dependencies: `@angular/core >=16.0.0`, `@sateen/cdi` (plus optional `@sateen/test-harness` for `TestBed`).

## Quickstart

Swap your Angular CLI builder to `@sateen/plugin-angular:application` (and `:dev-server` for `ng serve`), register the generated `provideAppCdi()` in `app.config.ts`, and inject pure TypeScript interfaces, generics, and `@Lazy()` beans directly inside components:

```ts
// src/app/app.config.ts
import type { ApplicationConfig } from '@angular/core';
import { provideAppCdi } from '../.cdi/angular.ng.gen';

// Auto-wires Angular DI externals (e.g., HttpClient), runs APP_INITIALIZER startup,
// and disposes @PreDestroy / @Disposes hooks on EnvironmentInjector DestroyRef.
export const appConfig: ApplicationConfig = {
  providers: [provideAppCdi()]
};
```

```ts
// src/app/checkout/checkout.component.ts
import { Component, inject } from '@angular/core';
import type { AsyncProvider, Lazy } from '@sateen/cdi';
import { injectLazySignal } from '@sateen/plugin-angular';
import { type Order, PaymentGateway, Repository } from '../domain/billing';
import { ArchiveExporter, CsvExporter, PdfExporter } from '../domain/exporters';

@Component({ standalone: true, selector: 'app-checkout', template: `<button (click)="pay('ord-1')">Pay</button>` })
export class CheckoutComponent {
  private readonly gateway = inject(PaymentGateway);
  private readonly orders = inject(Repository<Order>);
  private readonly pdf = inject(PdfExporter);                           // Tier 1: transparent @Lazy() proxy
  private readonly archive = inject<Lazy<ArchiveExporter>>();           // Tier 2: explicit consumer Lazy<T>
  private readonly loadCsv = inject<AsyncProvider<CsvExporter>>();      // Tier 3: universal AsyncProvider<T>
  protected readonly pdfSignal = injectLazySignal(PdfExporter);         // Reactive Zoneless signal

  public async pay(orderId: string): Promise<string> {
    const order = this.orders.findById(orderId);
    const receipt = this.gateway.charge(order?.accountId ?? 'guest', 2500);
    await this.archive.store(receipt);
    const csv = await this.loadCsv();
    return `${await this.pdf.exportPdf(receipt)}:${csv.format(receipt)}`;
  }
}
```

## What's Included

- **Two-way Angular DI <-> Sateen bridge** — inject pure TypeScript interfaces and generics (`inject(PaymentGateway)`, `inject(Repository<Order>)`) into components, and auto-wire Angular services (`HttpClient`, `Router`, `ChangeDetectorRef`) into Sateen beans via `CdiExternals` and `runInInjectionContext` ([Two-Way DI](./docs/guide.md#2-two-way-angular-di-integration)).
- **3-Tier `@Lazy()` code splitting, constructor/field `@Inject()` & Signals** — inject 100%-async `@Lazy()` contracts transparently (`inject(PdfExporter)`), request consumer-side `inject<Lazy<T>>()`, use universal `inject<AsyncProvider<T>>()` / `injectLazy` / `injectLazySignal`, or use pre-`ngtsc` constructor `@Inject(PdfExporter)` + `@Lazy()` and Sateen field `@Inject() @Lazy()` with automatic static import pruning and `96523` IDE Quick Fixes ([`@Lazy()` & Signals](./docs/guide.md#3-zero-boilerplate-lazy-code-splitting-and-signals)).
- **Guard-safe lifecycle scopes & `@Startup()`** — bind `@RouteScoped()` and `@ComponentScoped()` lifecycles via generated `provideRouteScope()` and `provideComponentScope()`, and run `@Startup()` phases in `APP_INITIALIZER` ([Scopes & Startup](./docs/guide.md#4-route-component-and-startup-lifecycles)).
- **Drop-in Angular CLI / Nx builders & Vite/Webpack adapters** — automatic `.cdi/angular.ng.gen.ts` codegen, pre-erasure AST rewrites, custom `cdi.delegate` / `webpackConfig` / `esbuildPlugins`, and declarative `@Component` pointcuts ([Builders & Pointcuts](./docs/guide.md#5-cli-builders-custom-delegates-and-component-pointcuts)).
- **Runner-agnostic `TestBed` testing** — boot real `TestDeployment` micro-deployments via `provideTestDeployment(deployment)` across Vitest and Jest with zero `vi.mock()` / `jest.mock()` stubs ([Testing](./docs/guide.md#testing)).

## Exported Subpaths

| Subpath | Purpose |
| :--- | :--- |
| `@sateen/plugin-angular` | Runtime Angular bridge (`provideCdiScope`, `provideCdiRouteScope`, `provideCdiChildScope`, `@RouteScoped`, `@ComponentScoped`, `injectLazy`, `injectLazySignal`, `defineAngularContract`, `defineLazyContract`, `defineAsyncContract`, `CDI_CONTAINER_BRIDGE`, and `inject(...)` overloads). |
| `@sateen/plugin-angular/builders` | Angular CLI / Nx builders (`@sateen/plugin-angular:application`, `:browser`, `:dev-server`), `createAngularCdiEsbuildPlugin`, `applyCdiToWebpackConfig`, `cdiPreNgtscWebpackLoader`, and programmatic runners. |
| `@sateen/plugin-angular/builders.json` | Angular Architect builder manifest registering `application`, `browser`, and `dev-server`. |
| `@sateen/plugin-angular/codegen` | Self-registering `CdiExtension` (`AngularCdiExtension`, `generateAngularBridge`) emitting `.ng.gen.ts` bridges plus the pre-erasure consumer AST transformer (`createAngularPreErasureTransformer`, `transformAngularConsumerSource`). |
| `@sateen/plugin-angular/jest` | `ts-jest` / `jest-preset-angular` pre-erasure AST `before` transformer (`factory`, `createAngularJestTransformer`, `withCdiJestConfig`). |
| `@sateen/plugin-angular/testing` | Runner-agnostic `TestBed` adapter (`provideTestDeployment`, `TestDeploymentBridgeAdapter`, `DeploymentTokenMapper`). |
| `@sateen/plugin-angular/vite` | Vite / Vitest `enforce: 'pre'` plugin (`sateenAngularVitePlugin`) for `@analogjs/vite-plugin-angular` and Vitest `TestBed`. |
| `@sateen/plugin-angular/zone` | Optional Zone.js `AmbientScopeStorage` (`ZoneAmbientScopeStorage`, `provideCdiZoneAmbientScopes`, `runInZoneScope`) with automatic Zoneless fallback. |

## Documentation

- [Angular Integration Guide](./docs/guide.md)
- [Official Plugins Hub](../../docs/plugins.md)
- [Documentation Hub](../../docs/README.md)
- [Apache-2.0 License](./LICENSE)
