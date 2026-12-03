# `@sateen` SOLID & Inversion of Control Rules

Follow the OCPsoft **"Simpler is better."** principle: **earn every abstraction** rather than introducing boilerplate speculatively.

## 1. Earn Your Abstraction (Proportionality Gates)

| Decision | Stay Simple When… | Earn It When… |
| --- | --- | --- |
| **Plain function & `type` vs. Bean** | Logic is a pure calculation, mapper, parser, validator, or immutable DTO. Keep plain functions and `type` aliases—**never** wrap stateless helpers in `@Singleton()`. | The unit owns lifecycle (`@PostConstruct`/`@PreDestroy`), stateful collaborators, I/O, or DI wiring. |
| **Concrete class vs. `interface` (`DIP`/`ISP`)** | An internal class has one real implementation today (`@Singleton() export class OrderPricer`). **Never** create speculative `Foo`/`FooImpl` pairs. | Crossing a real boundary: external I/O, third-party SDK, clock/storage, cross-package SPI, >= 2 real implementations today, or a stateful `@Alternative()` test seam. |
| **Closed `switch` vs. Multi-binding (`OCP`)** | Handling 2–3 closed, stable cases—use an exhaustive `switch`/`if`. | Open-ended extension point or >= 4 independent policies—use `readonly Strategy[]`, `@MapKey` `ReadonlyMap<K, V>`, or `Instance<T>`. |
| **Direct call vs. Events / AOP** | One downstream action runs in the same transaction—call the collaborator directly. | >= 2 independent listeners need decoupling (`EventEmitter<T>`: `fire()` -> `@Observes()`, `fireAsync()` -> `@ObservesAsync()`); or a cross-cutting concern repeats across >= 3 beans/methods (`@Decorator()` + `Delegate<T>` or `MethodInterceptor`). |
| **Eager vs. `@Lazy()` / Slices** | Core beans are small and always needed at startup. | Heavy subsystems or isolated entrypoints warrant dynamic chunks: `@Lazy()` (`Lazy<T>` / `AsyncProvider<T>`, `96505`), deferred `@Startup()` (`96525`), `@ContainerRoot('<slice>')`, or `roots` pruning. |

## 2. Single Responsibility Cohesion Guardrail (`SRP`)
- Target **<= 5 constructor dependencies** (`public constructor(private readonly port: PaymentGateway) {}`), constructor-less `= inject()` fields, or `@Inject()` initializer methods as a cohesion smell detector.
- **Anti-Gaming Rule**: **Never** bundle 6+ dependencies into a fake `*Deps` / `*Context` parameter object just to pass the count. Split orchestration from leaf policies instead, or run `cdi_audit_solid_and_health` (`@sateen/mcp`).
- Use `Assisted<T>` + `@AssistedFactory()` only when combining DI collaborators with per-call runtime arguments; use `defineContract<T>` when a pure interface needs a runtime token (`CdiBuilder`, React `useBean`, or token lookup).

## 3. Host Boundaries, Zero Service Locator & Codegen Hygiene
- **Externalize Host & Scope Inputs**: Declare root host config/handles on `interface AppExternals extends CdiExternals` and child-scope inputs on `CdiScopeExternals<Scope>`. Never read `process.env` or module globals inside domain beans.
- **Keep Domain Packages Framework-Free**: Never import UI or HTTP framework primitives (`@Injectable`, `InjectionToken`, `req`/`res`) into domain libraries.
- **Zero Service Locator**: Never pass `ContainerScope` or generated container objects into domain services—only top-level composition roots read the container (use `@sateen/cdi/builder` `CdiBuilder` for small zero-codegen scripts).
- **Zero Hand-Edited Codegen**: Never hand-edit `*.gen.ts` files (`src/.cdi/*.gen.ts`); regenerate via `npx sateen generate`, `sateen watch --initial`, or bundler/framework plugins, and verify CI freshness with `npx sateen check`.
