# Strangler-Fig Migration Playbook: `@sateen/plugin-angular`

Adopt `@sateen/cdi` and `@sateen/plugin-angular` incrementally inside an existing Angular app—coexisting side by side with Angular's built-in DI so every PR compiles, boots, and passes `TestBed`.

## Leave Untouched

Do **not** migrate the following into Sateen beans:
- Component-local UI state (`signal()`, `computed()`, reactive forms, view toggles, template refs).
- Pure presentational components, `@Input()` / `@Output()` contracts, stateless Angular pipes, and plain helper functions.
- Angular platform tokens (`HttpClient`, `Router`, `ActivatedRoute`, `ChangeDetectorRef`, `DOCUMENT`, `DestroyRef`).
- Legacy `@Injectable({ providedIn: 'root' })` services that have no testability, bundle-size, or framework-coupling pain yet—leave them in Angular DI and consume them via `CdiExternals` until their slice is prioritized.

## Phase 1: Wire the Build & Composition Root Seam

1. Swap `angular.json` (or Nx `project.json`) builders to `@sateen/plugin-angular:application` (or `:browser` with `"cdi": { "delegate": "@nx/angular:webpack-browser" }` for Nx/custom Webpack) and `@sateen/plugin-angular:dev-server`.
2. Enable the pre-erasure test transform once: `sateenAngularVitePlugin()` (`@sateen/plugin-angular/vite`) before `angular()` in `vitest.config.ts`, or `withCdiJestConfig(...)` (`@sateen/plugin-angular/jest`) in `jest.config.ts`.
3. Register generated `provideAppCdi()` in `app.config.ts` alongside existing Angular providers and declare any Angular services needed by new Sateen beans on `CdiExternals`:

```ts
import { HttpClient } from '@angular/common/http';
import { type CdiExternals, Singleton } from '@sateen/cdi';

export interface AppAngularExternals extends CdiExternals {
  readonly http: HttpClient;
  readonly apiOrigin: string;
}

@Singleton()
export class OrderApiClient {
  public constructor(private readonly http: HttpClient) {}
}
```

## Phase 2: Strangle One Domain Slice at a Time

1. Pick one high-churn or hard-to-test `@Injectable()` service (such as `PaymentGateway` or `OrderRepository`) and extract a pure TypeScript `interface` with zero `@angular/core` imports.
2. Move the implementation into a `@Singleton()` Sateen bean and update consuming components to `inject(PaymentGateway)` or `inject(Repository<Order>)` (classic constructor `@Inject(PaymentGateway)` also works unchanged via pre-`ngtsc` lowering).
3. Replace manual `TestBed` `{ provide, useValue }` mocks for that slice with a real `TestDeployment` + `provideTestDeployment(deployment)`:

```ts
import { TestBed } from '@angular/core/testing';
import { provideTestDeployment } from '@sateen/plugin-angular/testing';
import { TestDeployment } from '@sateen/test-harness';

await using deployment = await TestDeployment.create()
  .addClasses(OrderApiClient)
  .addAlternatives(FakePaymentGateway)
  .boot();

TestBed.configureTestingModule({
  imports: [CheckoutComponent],
  providers: [provideTestDeployment(deployment)]
});
```

## Phase 3: Bounded Scopes & `@Lazy()` Code Splitting

1. Migrate manual `ngOnDestroy` route/wizard state to `@RouteScoped()` (`provideRouteScope()`) and `@ComponentScoped()` (`provideComponentScope()`).
2. Mark heavy optional services `@Lazy()` (or slice lazy routes with `@ContainerRoot('<Slice>')` → `provide<Slice>Cdi()`) and consume via Tier 1 `inject(PdfExporter)`, Tier 2 `inject<Lazy<T>>()`, Tier 3 `inject<AsyncProvider<T>>()` / `injectLazySignal(...)`, or pre-`ngtsc` constructor `@Inject(Contract)` + `@Lazy()`.

## Verification Gate

- Run `ng build` and `npx sateen check`; confirm zero `96521`–`96524` diagnostics and green `TestBed` specs.
- Reference: [Package README](../README.md) · [Angular Integration Guide](../docs/guide.md)
