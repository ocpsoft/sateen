---
title: Framework Comparison & Architectural Trade-Offs
group: Architecture & Reference
pageClass: sateen-wide-page
description: Side-by-side comparison of Sateen (@sateen/cdi) against InversifyJS, TSyringe, TypeDI, NestJS, Angular DI, Needle DI, Awilix, Brandi, iti, Effect, and @wessberg/di.
---

# TypeScript DI / IoC Framework Comparison & Trade-Offs

This document compares `@sateen` side by side against established TypeScript Dependency Injection (DI) and Inversion of Control (IoC) libraries based on each project's official documentation and `@sateen`'s verified source packages (`@sateen/cdi`, `@sateen/test-harness`, `@sateen/plugin-*`, `@sateen/lsp`, `@sateen/mcp`, and `@sateen/agent-kit`). It covers both where JSR-365 compile-time code generation (and `@sateen`'s zero-codegen builder) provides capabilities unavailable to traditional runtime containers and where architectural trade-offs remain.

[Architectural Families](#1-architectural-families-in-the-typescript-ecosystem) &nbsp;·&nbsp; [Feature Matrix](#2-side-by-side-feature-matrix) &nbsp;·&nbsp; [Honest Trade-Offs](#3-honest-trade-offs-of-sateen-vs-alternatives) &nbsp;·&nbsp; [Decision Guide](#4-quick-decision-guide) &nbsp;·&nbsp; [References](#5-official-documentation-referenced)

[Project README](./README.md) &nbsp;·&nbsp; [Docs Hub](./docs/README.md) &nbsp;·&nbsp; [Migration Guide](./docs/getting-started/migration.md)

---

## 1. Architectural Families in the TypeScript Ecosystem

TypeScript erases `interface` declarations, `type` aliases, and generic type parameters (`Repository<User>`) when emitting JavaScript. Every TypeScript DI solution works around type erasure using one of five mechanisms:

1. **Legacy Decorator Reflection (`InversifyJS`, `TSyringe`, `TypeDI`, `NestJS`)**: Relies on `"experimentalDecorators": true`, `"emitDecoratorMetadata": true`, and the `reflect-metadata` polyfill for concrete class constructors, combined with manual `Symbol` / string / `Token<T>` identifiers (`@inject(TOKEN)`) wherever interfaces, generics, or primitives are injected.
2. **Explicit Token / Cradle / Functional Registries (`Needle DI`, `Brandi`, `Awilix`, `iti`)**: Avoids `reflect-metadata` and `emitDecoratorMetadata` by passing explicit runtime tokens (`inject(FooToken)`, `injected(Class, tokenA)`), destructuring/parsing parameter names (`Awilix` `PROXY` / `CLASSIC`), or chaining factory builders (`iti` `.add()`).
3. **Functional Requirement Channels (`Effect` `Context` & `Layer`)**: Encodes every service dependency (`R`) and checked failure (`E`) directly in the return type (`Effect<A, E, R>`) and wires implementations via memoized `Layer<ROut, E, RIn>` values with zero codegen and zero decorators.
4. **Compiler-Plugin Transformers (`Angular` AOT `ngtsc`, `@wessberg/di`)**: Rewrites classes during compilation (`ɵfac` static factories in Angular; custom `tsc` AST transformers via `ts-patch` / `ttypescript` in `@wessberg/di`).
5. **Standalone AST + Hybrid `TypeChecker` Code Generation + Zero-Codegen Builder (`@sateen`)**: Scans standard TypeScript sources to emit plain, human-readable, tree-shakable TypeScript wiring modules under `src/.cdi/` (with optional single-file `.gen.ts` output), while also offering a <2 KB browser-safe fluent `CdiBuilder` (`@sateen/cdi/builder`) with compile-time phantom `UnsatisfiedDependenciesError<Missing>` verification and dual-mode `defineContract<T>` + `inject(Contract)` parity when zero buildgen is preferred.

---

## 2. Side-by-Side Feature Matrix

> **Legend:** `✅` Native / first-class support · `🟡` Partial or manual boilerplate required · `❌` Not built-in (requires external library or pattern). Each category is split into two focused tables—**Decorator & Enterprise DI** and **Modern Token, Functional & AOT DI**—for quick side-by-side scanning.

### A. Type System, Injection Ergonomics & Compiler Compatibility

#### vs. Decorator & Enterprise DI

| Capability | `@sateen` | `InversifyJS` (v7) | `TSyringe` | `TypeDI` | `NestJS` | `Angular` DI |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Token-free `interface` injection** | **✅ Native** | ❌ Symbol / string | ❌ Token | ❌ `Token<T>` | ❌ Token / abstract class | ❌ `InjectionToken<T>` |
| **Parameterized generics (`Repo<User>`)** | **✅ Native** | ❌ Manual tokens | ❌ Manual tokens | ❌ Manual tokens | ❌ Manual tokens | ❌ Manual tokens |
| **Open generic beans (`Cache<T>`)** | **✅ Auto-specialized** | ❌ No | ❌ No | ❌ No | ❌ No | ❌ No |
| **Utility / mapped types (`Pick<...>`)** | **✅ Hybrid checker** | ❌ Manual token | ❌ Manual token | ❌ Manual token | ❌ Manual token | ❌ Manual token |
| **Unannotated concrete classes** | **✅ Auto `@Dependent`** | ❌ `@injectable()` | 🟡 Consumer needs `@injectable()` | ❌ `@Service()` | ❌ `@Injectable()` | ❌ `@Injectable()` |
| **Injection styles** | Ctor, `= inject()`, `@Inject()`, JSDoc | Ctor + property | Ctor only | Ctor + property | Ctor + property | Ctor + `inject()` |
| **Qualifiers, `@Alternative`, `@Profile`** | **✅ Compile-time** | 🟡 `@named` / `.when()` | 🟡 Tokens | 🟡 Named IDs | 🟡 Runtime modules | 🟡 Provider overrides |
| **Zero `reflect-metadata`** | **✅ 0 deps** | ❌ Required | ❌ Required | ❌ Required | ❌ Required | **✅ AOT `ɵfac`** |
| **TC39 Stage 3 decorators** | **✅ Stage 3, legacy & JSDoc** | ❌ Legacy only | ❌ Legacy only | ❌ Legacy only | ❌ Legacy only | 🟡 AOT transform |
| **Node `--erasableSyntaxOnly`** | **✅ JSDoc / `CdiBuilder`** | ❌ No | ❌ No | ❌ No | ❌ No | ❌ AOT required |
| **`esbuild` / Vite / `tsgo` (TS 7)** | **✅ Full** | 🟡 Needs metadata emit | 🟡 Needs metadata emit | 🟡 Needs metadata emit | 🟡 Needs metadata emit | 🟡 Angular CLI (`ngtsc`) |

#### vs. Modern Token, Functional & AOT DI

| Capability | `@sateen` | `Needle DI` | `Awilix` | `Brandi` | `iti` | `Effect` (`Layer`) | `@wessberg/di` |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Token-free `interface` injection** | **✅ Native** | ❌ `InjectionToken` | 🟡 By param name | ❌ `token<T>()` | 🟡 By key name | ❌ `Context.Tag` | **✅ `tsc` plugin** |
| **Parameterized generics (`Repo<User>`)** | **✅ Native** | ❌ Manual tokens | ❌ Distinct keys | ❌ Manual tokens | ❌ Distinct keys | ❌ Manual `Tag`s | **✅ Yes** |
| **Open generic beans (`Cache<T>`)** | **✅ Auto-specialized** | ❌ No | ❌ No | ❌ No | 🟡 Manual fn | 🟡 Manual `Layer` fn | 🟡 Partial |
| **Utility / mapped types (`Pick<...>`)** | **✅ Hybrid checker** | ❌ Manual token | ❌ Manual key | ❌ Manual token | ✅ Factory inference | ❌ Manual `Tag` | 🟡 Partial |
| **Unannotated concrete classes** | **✅ Auto `@Dependent`** | 🟡 Explicit bind | ✅ `asClass` | ❌ `injected(...)` | ✅ `new` in `.add()` | ✅ Wrapped in `Layer` | ✅ Yes |
| **Injection styles** | Ctor, `= inject()`, `@Inject()`, JSDoc | Default `= inject()` + field | Proxy cradle / param names | Positional `injected()` | Factory `(ctx) =>` | `yield* Tag` | Ctor via `tsc` |
| **Qualifiers, `@Alternative`, `@Profile`** | **✅ Compile-time** | 🟡 Tokens | 🟡 Cradle keys | 🟡 Tokens | 🟡 `.upsert()` | 🟡 `Layer` swap | 🟡 Last wins |
| **Zero `reflect-metadata`** | **✅ 0 deps** | **✅ Yes** | **✅ Yes** | **✅ Yes** | **✅ Yes** | **✅ Yes** | **✅ Yes** |
| **TC39 Stage 3 decorators** | **✅ Stage 3, legacy & JSDoc** | **✅ Stage 3** | N/A (no decorators) | N/A (no decorators) | N/A (no decorators) | N/A (no decorators) | N/A (no decorators) |
| **Node `--erasableSyntaxOnly`** | **✅ JSDoc / `CdiBuilder`** | 🟡 Needs transpile | **✅ Yes** | **✅ Yes** | **✅ Yes** | **✅ Yes** | ❌ `tsc` plugin |
| **`esbuild` / Vite / `tsgo` (TS 7)** | **✅ Full** | **✅ Full** | 🟡 `CLASSIC` minifier risk | **✅ Full** | **✅ Full** | **✅ Full** | ❌ Locked to `ts-patch` |

<details>
<summary>Detailed notes on Type System & Compiler Compatibility</summary>

- **Pure interfaces & generics in `@sateen`**: Static interface and parameterized generic bindings work token-free in CDI beans and Angular `inject(Contract)` / `inject(Repo<Order>)` via `@sateen/plugin-angular`, with optional `defineContract<T>` parity for `CdiBuilder` and React.
- **Open generics**: `@sateen` auto-specializes open generic beans (`class Cache<T> implements Store<T>`) and open `@Decorator<T>` chains per closed type argument at compile time.
- **Qualifiers & profiles**: `@sateen` supports `Named<T, 'x'>`, composable multi-qualifiers `Qualified<T, readonly [...]>` with `@Nonbinding`, `@Primary`, `@Alternative` + `@Priority`, `@Specializes`, and compile-time `@Profile(...)` pruning.

</details>

---

### B. Validation Timing, Scopes, Lifecycle & Bundling

#### vs. Decorator & Enterprise DI

| Capability | `@sateen` | `InversifyJS` (v7) | `TSyringe` | `TypeDI` | `NestJS` | `Angular` DI |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Missing / ambiguous binding check** | **✅ Build + live IDE + `CdiBuilder`** | ❌ Runtime | ❌ Runtime | ❌ Runtime | ❌ App bootstrap | ❌ Runtime (`NullInjectorError`) |
| **Circular dependency check** | **✅ Compile-time** (`Provider<T>`) | ❌ Runtime | ❌ Runtime (`delay`) | 🟡 Property / fn | 🟡 `forwardRef()` | ❌ Runtime (`NG0200`) |
| **Captive scope check** | **✅ Compile-time** | ❌ Not checked | ❌ Not checked | ❌ Not checked | 🟡 Bubbles upward | 🟡 Tree-enforced |
| **Hierarchical & custom scopes** | **✅ `defineScope` + `{ proxy: true }`** | Singleton, Request, child | Singleton, Transient, Resolution | Singleton, Transient, `of(id)` | Default, Request, Transient | Root, Route, Component |
| **Lifecycle & `await using` disposal** | **✅ `@PostConstruct` / `@PreDestroy` / LIFO** | ✅ Hooks + `unloadAsync` | 🟡 `Disposable` | ❌ `Container.reset()` | 🟡 Skipped on lazy modules | ✅ `DestroyRef` / `ngOnDestroy` |
| **Zero-codegen runtime option** | **✅ `CdiBuilder` (<2 KB, 0 deps)** | ✅ Runtime (+ polyfill) | ✅ Runtime (+ polyfill) | ✅ Runtime (+ polyfill) | ✅ Server runtime | ❌ Requires AOT |
| **Bundler dead-code tree-shaking** | **✅ 100%** (chunked + `@ContainerRoot`) | ❌ Container retains all | ❌ Registry retains all | ❌ Registry retains all | ❌ Module graph retains all | **✅ `providedIn: 'root'`** |
| **Built-in `@Lazy()` code-splitting** | **✅ Dynamic `import()` + compile guard** | 🟡 Manual `getAsync()` | 🟡 Manual factory | 🟡 Manual factory | 🟡 `LazyModuleLoader` | **✅ Route `loadComponent`** |

#### vs. Modern Token, Functional & AOT DI

| Capability | `@sateen` | `Needle DI` | `Awilix` | `Brandi` | `iti` | `Effect` (`Layer`) | `@wessberg/di` |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Missing / ambiguous binding check** | **✅ Build + live IDE + `CdiBuilder`** | ❌ Runtime | ❌ Runtime | ❌ Runtime | **✅ Compile-time** | **✅ Compile-time (`R`)** | 🟡 Partial |
| **Circular dependency check** | **✅ Compile-time** (`Provider<T>`) | 🟡 `lazy: true` | 🟡 Proxy defer | ❌ Runtime | **✅ Acyclic chain** | **✅ Acyclic DAG** | ❌ Runtime |
| **Captive scope check** | **✅ Compile-time** | 🟡 Manual child | 🟡 Manual | 🟡 Manual | ❌ N/A | **✅ Typed `Scope`** | ❌ Not checked |
| **Hierarchical & custom scopes** | **✅ `defineScope` + `{ proxy: true }`** | Singleton, child | Transient, Scoped, Singleton | Singleton, Transient, Container | Lazy singleton | Memoized `Layer`, `Scope` | Singleton, Transient |
| **Lifecycle & `await using` disposal** | **✅ `@PostConstruct` / `@PreDestroy` / LIFO** | ❌ Manual | 🟡 `disposer` | ❌ Manual | ✅ `dispose()` + events | **✅ `acquireRelease` LIFO** | ❌ Manual |
| **Zero-codegen runtime option** | **✅ `CdiBuilder` (<2 KB, 0 deps)** | ✅ ~2–3 KB, 0 deps | ✅ 0 deps | ✅ ~1–2 KB, 0 deps | ✅ <1 KB, 0 deps | ✅ Full `effect` runtime | ❌ `tsc` plugin |
| **Bundler dead-code tree-shaking** | **✅ 100%** (chunked + `@ContainerRoot`) | **✅ Token factories** | ❌ Registry retains all | ❌ Registry retains all | 🟡 Per container | **✅ Unused `Layer`s** | ❌ Registry retains all |
| **Built-in `@Lazy()` code-splitting** | **✅ Dynamic `import()` + compile guard** | 🟡 `async` factory | 🟡 Manual factory | 🟡 Manual factory | **✅ Native `import()`** | 🟡 `Effect.promise` | 🟡 Manual |

<details>
<summary>Detailed notes on Validation, Scopes, Lifecycle & Bundling</summary>

- **Live diagnostics**: `@sateen/cdi/ts-plugin` (`tsserver`) and `@sateen/lsp` (`tsgo`) report missing bindings, ambiguous bindings, circular dependencies, captive scopes, `@Lazy()` leaks (`EAGER_DEPENDENCY_ON_LAZY_BEAN`), and unused `TestDeployment` bindings on unsaved editor buffers with 1-click Quick Fixes.
- **Scopes**: `@sateen` includes `@Singleton`, `@Dependent`, `@RequestScoped`, `@SessionScoped`, `@RouteScoped`, `@ComponentScoped`, `<CdiChildScope>`, custom `defineScope(..., { parent, proxy })`, and typed `CdiScopeExternals<Scope>`.
- **Zero-byte omission**: Generated containers import only `createLiteContainerScope` (~1 KB) when custom scopes, events, `@Startup()`, and dynamic plugins are unused.

</details>

---

### C. Enterprise Patterns, Ecosystem, Resilience, Observability & AI Tooling

#### vs. Decorator & Enterprise DI

| Capability | `@sateen` | `InversifyJS` (v7) | `TSyringe` | `TypeDI` | `NestJS` | `Angular` DI |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Multi-bindings (`T[]` & `Map`)** | **✅ `T[]`, `@MapKey`, `Instance<T>`** | ✅ `@multiInject` | ✅ `@injectAll` | ✅ `multiple: true` | 🟡 `useFactory` | ✅ `multi: true` |
| **Assisted injection (`Assisted<T>`)** | **✅ `@AssistedFactory()`** | 🟡 Manual factory | 🟡 Manual factory | 🟡 Manual factory | 🟡 Manual factory | 🟡 Manual factory |
| **Method / constructor AOP** | **✅ Static subclasses** (`MethodInterceptor`) | 🟡 `onActivation` proxy | ❌ Resolution only | ❌ Resolution only | 🟡 Route boundary | 🟡 HTTP only |
| **Interface `@Decorator` chains** | **✅ `@Priority` + `Delegate<T>`** | 🟡 `onActivation` | ❌ No | ❌ No | ❌ No | ❌ No |
| **Typed pub/sub events** | **✅ `@Observes` / `@ObservesAsync`** | ❌ No | ❌ No | ❌ No | 🟡 `@nestjs/event-emitter` | 🟡 Signals / RxJS |
| **Checked errors & resilience** | **✅ `@sateen/plugin-resilience`** | ❌ External lib | ❌ External lib | ❌ External lib | 🟡 HTTP filters | ❌ External lib |
| **OpenTelemetry tracing & metrics** | **✅ `@sateen/plugin-otel`** | 🟡 HTTP only | ❌ External lib | ❌ External lib | 🟡 `@nestjs/observe` | ❌ External lib |
| **UI & HTTP framework bridges** | **✅ Angular, React, Fetch/Hono/Fastify/Express** | ✅ Express/Fastify/Hono | ❌ Manual | ❌ Manual | ✅ Express/Fastify | ✅ Native UI + SSR |
| **Web Worker DI + RxJS** | **✅ `@sateen/plugin-worker`** | ❌ No | ❌ No | ❌ No | 🟡 Node IPC only | ❌ No |
| **Cross-package SPI & plugins** | **✅ `cdi-spi.json`, `beans.json`, `CdiExtension`** | 🟡 `ContainerModule` | 🟡 Child container | ❌ Manual | ✅ `@Module` | ✅ `provide*()` |
| **Dedicated test harness** | **✅ `TestDeployment`** (Vitest/Jest/`node:test`) | 🟡 `rebind()` | 🟡 Child container | 🟡 `of('test')` | ✅ `Test.createTestingModule` | ✅ `TestBed` |
| **AI / MCP graph tooling** | **✅ `@sateen/mcp` + `@sateen/agent-kit`** | ❌ No | ❌ No | ❌ No | ❌ No | ✅ `ng mcp` |

#### vs. Modern Token & Functional DI

| Capability | `@sateen` | `Needle DI` | `Awilix` | `Brandi` | `iti` | `Effect` (`Layer`) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Multi-bindings (`T[]` & `Map`)** | **✅ `T[]`, `@MapKey`, `Instance<T>`** | ✅ `multi: true` | 🟡 Manual array | 🟡 Manual factory | 🟡 Manual array | 🟡 Manual `Tag` |
| **Assisted injection (`Assisted<T>`)** | **✅ `@AssistedFactory()`** | 🟡 Manual factory | 🟡 Manual factory | 🟡 Manual factory | 🟡 Closure | 🟡 Function → `Effect` |
| **Method / constructor AOP** | **✅ Static subclasses** (`MethodInterceptor`) | ❌ No | ❌ No | ❌ No | ❌ No | 🟡 Combinators / `Supervisor` |
| **Interface `@Decorator` chains** | **✅ `@Priority` + `Delegate<T>`** | ❌ No | ❌ No | ❌ No | ❌ No | 🟡 Wrapper `Layer` |
| **Typed pub/sub events** | **✅ `@Observes` / `@ObservesAsync`** | ❌ No | ❌ No | ❌ No | 🟡 Container events | ✅ `PubSub` / `Queue` |
| **Checked errors & resilience** | **✅ `@sateen/plugin-resilience`** | ❌ External lib | ❌ External lib | ❌ External lib | ❌ External lib | **✅ Built-in `E` + `Schedule`** |
| **OpenTelemetry tracing & metrics** | **✅ `@sateen/plugin-otel`** | ❌ External lib | ❌ External lib | ❌ External lib | ❌ External lib | **✅ `@effect/opentelemetry`** |
| **UI & HTTP framework bridges** | **✅ Angular, React, Fetch/Hono/Fastify/Express** | ❌ Manual | ✅ Express/Koa/Fastify | ✅ `brandi-react` | ✅ `iti-react` | ✅ `@effect/platform` |
| **Web Worker DI + RxJS** | **✅ `@sateen/plugin-worker`** | ❌ No | ❌ No | ❌ No | ❌ No | ✅ `@effect/platform` Worker |
| **Cross-package SPI & plugins** | **✅ `cdi-spi.json`, `beans.json`, `CdiExtension`** | 🟡 Manual bind | 🟡 Node globs | 🟡 `DependencyModule` | 🟡 Composition | **✅ `Layer.provide` / `merge`** |
| **Dedicated test harness** | **✅ `TestDeployment`** (Vitest/Jest/`node:test`) | 🟡 Child overrides | 🟡 Scoped overrides | 🟡 `clone()` | 🟡 `.upsert()` | **✅ Test `Layer`s + `@effect/vitest`** |
| **AI / MCP graph tooling** | **✅ `@sateen/mcp` + `@sateen/agent-kit`** | ❌ No | ❌ No | ❌ No | ❌ No | 🟡 `@effect/ai` SDK |

<details>
<summary>Detailed notes on Enterprise Patterns, Plugins & AI Tooling</summary>

- **Resilience & Checked Throws (`@sateen/plugin-resilience`)**: Compile-time + live `tsserver` `Throws<T, E>` (`UNHANDLED_THROWS`), `Result<V, E>`, `@Retry`, `@Timeout`, `@CircuitBreaker`, `@Fallback`, and zero-sleep `VirtualResilienceClock`.
- **OpenTelemetry (`@sateen/plugin-otel`)**: Zero-dependency `@Traced`, `@Metered`, `@Observes` event/lifecycle span bridge, and `InMemoryOtelTracer` / `InMemoryOtelMeter` test recorders.
- **Web Workers (`@sateen/plugin-worker`)**: `@RemoteWorker` (`singleton` / `pool` / `stateful`), duplex RxJS `Observable` streaming, `@Broadcast`, `@SerializableBean`, and zero-copy `Transfer<T>` / `BinaryArena`.
- **AI Tooling (`@sateen/mcp` & `@sateen/agent-kit`)**: Auto-emitted `cdi-meta.json`, redacted dev/prod runtime probe, `sateen-mcp` graph/simulation server, and `npx sateen-agents` rules & skills.

</details>

---

## 3. Honest Trade-Offs of `@sateen` vs. Alternatives

With `@sateen/cdi/builder`, `@sateen/plugin-angular`, `@sateen/plugin-react`, `@sateen/plugin-http`, `@sateen/plugin-resilience`, `@sateen/plugin-otel`, `@sateen/plugin-worker`, `@sateen/mcp`, and `@sateen/agent-kit`, previous ecosystem integration gaps are covered by first-party zero-bloat packages. The remaining trade-offs are genuine architectural choices inherent to TypeScript's type erasure and runtime execution model:

### Trade-Off 1: Token-Free Codegen (`src/.cdi/`) vs. Explicit Tokens in Zero-Codegen Mode (`CdiBuilder`)
- **What `@sateen` resolved**: Small scripts, edge handlers, and incremental migrations no longer require a build step—**`@sateen/cdi/builder` (`CdiBuilder`)** (<2 KB minified, browser-safe) verifies missing bindings (`UnsatisfiedDependenciesError<Missing>`) and unregistered lookups (`UnregisteredTokenError<T>`) at `tsc` compile time, and beans using `defineContract<T>` + `inject(Contract)` migrate to `sateen generate` with zero edits to domain classes (see [Zero-Codegen Builder](./docs/getting-started/zero-codegen-builder.md)). Furthermore, `IncrementalContainerCompiler` caches AST summaries (~50 ms warm checks on 2,000+ files; ~2 ms method-body HMR), `@sateen/cdi/ts-plugin` and `@sateen/lsp` (`tsgo`) report live errors on unsaved buffers, and `TestDeployment` runs tests in memory without pre-generating files.
- **Remaining trade-off**: Because JavaScript erases pure TypeScript `interface` declarations and generic type arguments (`Repository<User>`), **token-free** `interface` / open-generic injection (`constructor(repo: Repository<User>)`), pure-function `resolve<Bean>(scope)` dead-code tree-shaking, `@Profile(...)` compile-time pruning, and static `Throws<T, E>` call-graph checks still require running `sateen generate` (or `sateenPlugin()` / `sateenEsbuildPlugin()` + `sateen check` in CI). In `CdiBuilder`, contracts require explicit `defineContract<T>` tokens and `[deps]` tuples. If you never need JSR-365 decorators, interceptors, or scopes and only want a minimal functional key/factory chain, **`iti`** (<1 kB) has a smaller surface area.

### Trade-Off 2: Ambient Normal-Scope Proxies (`{ proxy: true }`) Across Bare Browser `await` Boundaries
- **What `@sateen` resolved**:
  - On Node.js, Bun, and Deno (including **`@sateen/plugin-http`**), `defineScope('request', { proxy: true })` uses `node:async_hooks` `AsyncLocalStorage` so concurrent `async`/`await` workflows inside `container.runScope(...)` stay isolated.
  - In Zone.js Angular apps, **`@sateen/plugin-angular/zone`** (`provideCdiZoneAmbientScopes()` + `runInZoneScope`) preserves ambient normal scopes across `await` boundaries via `Zone.current.fork(...)`.
  - In Zoneless Angular 20+ and React 18/19 apps, `@RouteScoped()` / `@ComponentScoped()` (`@sateen/plugin-angular`) and `<StrictMode>`-safe `<CdiChildScope>` (`@sateen/plugin-react`) bind child `ContainerScope` instances directly to UI subtree lifecycles without global async state.
- **Remaining trade-off**: Until browsers ship native TC39 `AsyncContext`, invoking a `{ proxy: true }` ambient normal-scope proxy *after* a bare `await` in a Zoneless browser app (where neither `AsyncLocalStorage` nor `Zone.js` is active) cannot rely on implicit async-stack propagation—prefer `@ComponentScoped()` / `<CdiChildScope>` or explicit `ContainerScope` passing in Zoneless browser code.

### Trade-Off 3: Idiomatic OOP `Promise<T>` + Static `Throws<T, E>` vs. Pervasive Monadic Fibers (`Effect`)
- **What `@sateen` resolved**: **`@sateen/plugin-resilience`** brings discriminated `Result<V, E>` helpers, `@Retry` / `@Timeout` / `@CircuitBreaker` / `@Fallback` `MethodInterceptor`s, `VirtualResilienceClock` zero-sleep testing, and zero-cost erased `Throws<ReturnType, ErrorUnion>` (`@throws`) contracts verified at compile time and live in `tsserver` (`UNHANDLED_THROWS`; see [Resilience & OTel](./docs/plugins.md)), while domain classes stay plain OOP/SOLID TypeScript (`Promise<T>` and synchronous methods).
- **Remaining trade-off**: `Throws<T, E>` inspects statically resolved CDI bean call edges rather than arbitrary higher-order callbacks passed through third-party functions, and native `Promise`s do not provide `Effect`'s structured fiber cancellation, resource scopes on arbitrary expressions, or software transactional memory (`STM`). Teams building a purely functional codebase around `Effect<Success, Error, Requirements>` should choose **`Effect`**.

### Trade-Off 4: Composable UI & HTTP Runtime Adapters vs. Monolithic All-in-One Frameworks (`NestJS`, Native `Angular` DOM DI)
- **What `@sateen` resolved**:
  - **`@sateen/plugin-angular`** emits `src/.cdi/angular.ng.gen.ts` (`provideAppCdi`), ships drop-in Angular CLI builders (`application`, `browser`, `dev-server`) plus Jest/Vitest pre-erasure transforms so Angular components call native `inject(PaymentGateway)`, `inject(Repository<Order>)`, and Signal-native `injectLazySignal(Bean)` with zero `@angular/core` or `defineContract` boilerplate in domain packages, weaves declarative `@Component` `componentPointcuts` (`hostDirectives` + CDI `MethodInterceptor`s), binds `@RouteScoped()` / `@ComponentScoped()` to router/component destruction, and provides runner-agnostic `provideTestDeployment(deployment)` `TestBed` testing across Vitest and Jest (see [Angular & `TestBed` Integration](./plugins/angular/docs/guide.md)).
  - **`@sateen/plugin-react`** provides `<CdiScopeProvider>`, `<CdiChildScope>`, `useBean`, `<Suspense>`-integrated `useLazyBean`, and `createTestDeploymentWrapper`.
  - **`@sateen/plugin-http`** wires `'request'` scopes, typed `CdiScopeExternals<'request'>`, and `registerGracefulShutdown` into Web Standards Fetch/Hono, Fastify, and Express—without NestJS's upward `Scope.REQUEST` bubbling (which converts singleton consumers into per-request instances) or `LazyModuleLoader`'s skipped `onModuleInit` hooks (see [React & HTTP Guide](./docs/plugins.md)).
- **Remaining trade-off**: `@sateen` intentionally separates IoC, resilience, observability (`@sateen/plugin-otel`), and worker RPC (`@sateen/plugin-worker`) from HTTP routing decorators (`@Controller`, `@Get`), request validation pipes, and OpenAPI/GraphQL code generators (`NestJS`), and it complements rather than replaces Angular's DOM directive `ElementInjector` tree. On Node/Edge backends you pair `@sateen/plugin-http` with Hono, Fastify, or Express; if you want a single opinionated framework owning routing, validation, guards, and GraphQL out of the box, **`NestJS`** provides that batteries-included server layer.

### Trade-Off 5: Sealed Static Graphs + Scoped Plugin Channels vs. Unrestricted Runtime Rebinding (`InversifyJS`)
- **What `@sateen` resolved**: `definePluginContract<T>()` + `scope.registerPlugin(...)` enables post-compile dynamic `await import(...)` plugins to join multi-bindings and `Instance<T>` with full `@PostConstruct` / `@PreDestroy` lifecycle, while zero-XML `beans.json` and `@Profile(...)` handle environment-specific binding selection cleanly.
- **Remaining trade-off**: Generated `@sateen` containers intentionally do not expose arbitrary mid-flight `container.unbind(X)` / `container.rebind(X)` mutation on existing singleton slots so static graph proofs and bundler tree-shaking stay sound. Systems that rely on mutating arbitrary singleton bindings in place at runtime fit dynamic mutable containers such as **`InversifyJS` (v7)** or **`iti`** (`.upsert()`).

---

## 4. Quick Decision Guide

| Primary Goal | Strongest Fit |
| :--- | :--- |
| **OOP/SOLID TypeScript architecture** needing token-free `interface` & generic injection (or <2 KB zero-codegen `CdiBuilder`), compile-time + live `tsserver`/`@sateen/lsp` graph & `@throws` checks, bundler tree-shaking/code-splitting, AOP resilience/OTel interceptors, Angular/React/HTTP/Web Worker bridges, MCP agent tooling, and runner-agnostic `TestDeployment` tests | **`@sateen`** |
| **Purely functional TypeScript** with pervasive monadic error channels (`Effect<A, E, R>`), structured fiber concurrency/interruption, and zero codegen | **`Effect` (`Context` & `Layer`)** |
| **Tiny (<1 kB) zero-codegen key-map container** for small widgets with compile-time key safety, `.upsert()`, and async `import()` chunks | **`iti`** (`+ iti-react`) |
| **Zero-codegen Stage 3 decorator container** with explicit `inject(ClassOrToken)` constructor default parameters and zero buildgen | **`@needle-di/core`** |
| **Node.js backend preferring convention-based parameter/cradle naming** (`{ userRepo }`) and filesystem glob auto-loading without decorators | **`Awilix`** (`+ awilix-express` / `@fastify/awilix`) |
| **Batteries-included Node.js server framework** bundling DI with opinionated `@Controller`/`@Get` routing, pipes, guards, OpenAPI, and GraphQL | **`NestJS`** |
| **DOM/directive-level Angular template injection** | **`Angular` DI** paired with **`@sateen/plugin-angular`** for framework-free domain packages and Jest/Vitest-portable `provideTestDeployment` `TestBed` suites |
| **Runtime-mutable dynamic container** reliant on mid-flight `bind`/`unbind`/`rebind` and `@inversifyjs/http-*` legacy decorator metadata | **`InversifyJS` (v7)** |

---

## 5. Official Documentation Referenced

All feature rows and behavioral notes above were compiled directly from each project's official documentation and verified `@sateen` source packages:

- **`@sateen`**: [Project README](./README.md), [Plugins & Integrations Hub](./docs/plugins.md), & [Guides (`@sateen/docs`)](./docs/getting-started/quickstart.md)
- **`InversifyJS` (v7 & `@inversifyjs/http-*`)**: https://inversify.io/docs/
- **`TSyringe`**: https://github.com/microsoft/tsyringe
- **`TypeDI`**: https://docs.typestack.community/typedi/
- **`NestJS`**: https://docs.nestjs.com/fundamentals/custom-providers, https://docs.nestjs.com/fundamentals/injection-scopes, https://docs.nestjs.com/fundamentals/lazy-loading-modules, https://docs.nestjs.com/fundamentals/circular-dependency
- **`Angular` Dependency Injection & CLI MCP**: https://angular.dev/guide/di & https://angular.dev/ai/mcp
- **`Needle DI` (`@needle-di/core`)**: https://needle-di.io/
- **`Awilix` (`awilix-express`, `awilix-koa`, `@fastify/awilix`)**: https://github.com/jeffijoe/awilix & https://github.com/fastify/fastify-awilix
- **`Brandi` (`brandi` & `brandi-react`)**: https://brandi.js.org/
- **`iti` (`iti` & `iti-react`)**: https://itijs.org/
- **`Effect` (`Services`, `Layers`, `@effect/opentelemetry`, `@effect/ai`)**: https://effect.website/docs/requirements-management/services/ & https://effect.website/docs/requirements-management/layers/
- **`@wessberg/di`**: https://github.com/wessberg/di
- **TypeScript Compiler Options (`experimentalDecorators`, `emitDecoratorMetadata`, `erasableSyntaxOnly`, `isolatedDeclarations`)**: https://www.typescriptlang.org/tsconfig/
