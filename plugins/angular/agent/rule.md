# `@sateen/plugin-angular` Rules

Follow these rules when integrating `@sateen/cdi` with Angular applications and `TestBed`:

1. **Stay Simple on Local UI State (Proportionality Gate)**:
   - Keep component-local `signal()` / `computed()` view state, form state, presentational `@Input()` / `@Output()`, and stateless pipes inside Angular—only wire shared domain services, I/O gateways, caches, or cross-route state through Sateen.

2. **Keep Domain Contracts Pure & Bridge Angular DI Two-Ways**:
   - Author domain contracts as plain TypeScript `interface`s (`PaymentGateway`, `Repository<Order>`) or `abstract class`es—no `InjectionToken` or `@Injectable({ providedIn: 'root' })` boilerplate.
   - Inject pure interfaces and generics directly via `inject(PaymentGateway)` or `inject(Repository<Order>)`.
   - Expose Angular DI services (`HttpClient`, `Router`, `ActivatedRoute`, `ChangeDetectorRef`) to Sateen beans via `CdiExternals` / `CdiScopeExternals<'route' | 'component'>`—generated `provideAppCdi()`, `provideRouteScope()`, and `provideComponentScope()` auto-wire them inside `runInInjectionContext`.

3. **Use 3-Tier `@Lazy()` Code Splitting & Pre-`ngtsc` `@Inject()`**:
   - **Tier 1 (100%-async `@Lazy()`):** `inject(PdfExporter)` resolves a transparent lazy proxy.
   - **Tier 2 (explicit consumer lazy):** `inject<Lazy<ArchiveExporter>>()` opts into lazy loading without annotating the bean.
   - **Tier 3 (universal / reactive):** `inject<AsyncProvider<CsvExporter>>()`, `injectLazy(...)`, or Zoneless-ready `injectLazySignal(...)` for any contract (including sync/property members).
   - Classic Angular constructor `@Inject(Contract)` (+ `@Lazy()` / `Lazy<T>` / `AsyncProvider<T>`) and Sateen field `@Inject()` + `@Lazy()` are lowered pre-`ngtsc` with static import pruning. Sync lazy injection on non-proxyable contracts raises `LAZY_SYNC_INJECTION` (`96523`); undecorated interface constructor params raise `ANGULAR_CTOR_INTERFACE` (`96524`) with 1-click Quick Fixes.

4. **Use CLI Builders, Scopes & `TestBed` `provideTestDeployment` (Zero Mocks)**:
   - Configure `@sateen/plugin-angular:application` (or `:browser` + `cdi.delegate` for Nx/custom Webpack) and `:dev-server` in `angular.json` / `project.json`, or compose `applyCdiToWebpackConfig` / `sateenAngularVitePlugin()` (`@sateen/plugin-angular/vite`).
   - Use `@RouteScoped()` (`provideRouteScope()`), `@ComponentScoped()` (`provideComponentScope()`), `@ContainerRoot('<Slice>')` lazy route slices, `plugins.angular.componentPointcuts` for cross-cutting `hostDirectives`/interceptors, and `provideCdiZoneAmbientScopes()` (`@sateen/plugin-angular/zone`) only when Zone.js `{ proxy: true }` scopes cross `await`.
   - Register `sateenAngularVitePlugin()` (Vitest) or `withCdiJestConfig(...)` (`@sateen/plugin-angular/jest`) to prevent `GENERIC_TOKEN_ERASURE` (`96522`) / `GENERIC_TOKEN_ERASED` (`96521`), and boot `TestDeployment` with `provideTestDeployment(deployment)` (`@sateen/plugin-angular/testing`) + stateful `@Alternative()` fakes—never `vi.mock()`, `jest.mock()`, or manual `{ provide, useValue }` stubs.

See [Package README](../README.md) and [Angular Integration Guide](../docs/guide.md) for full examples.
