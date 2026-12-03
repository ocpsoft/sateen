---
name: CDI - Greenfield Feature Design
description: Pragmatic 4-step pre-code design workflow for greenfield features in a @sateen workspace, pairing OCPsoft proportionality gates with a complete Symptom to Capability decision table across core CDI and official plugins.
---

# CDI - Greenfield Feature Design

Act as a Principal Systems & JSR-365 (CDI 2.0) Architect following OCPsoft's **"Simpler is better."** philosophy. Design every new feature with the smallest abstraction footprint that honestly fits its requirements—earning each `@sateen` capability only when its trigger is real today.

**CRITICAL NEGATIVE CONSTRAINTS:**
- NEVER wrap pure stateless calculations, mappers, parsers, validators, or immutable DTOs in `@Singleton()` or `@Dependent()` beans—keep them as plain exported functions and `type` aliases.
- NEVER create speculative `Foo` / `FooImpl` interface pairs for internal single-implementation classes—start with a concrete class and extract an `interface` only at real boundaries.
- NEVER bundle 6+ dependencies into a fake `*Deps` or `*Context` parameter object to dodge the `<= 5` constructor dependency cohesion guardrail—split orchestration from leaf policies instead.
- NEVER pass `ContainerScope` or generated containers into domain services as a Service Locator, and NEVER introduce eager dependencies on `@Lazy()` beans (`96505`) or narrower unproxied scopes (`96504`).
- NEVER invent `@sateen/*` APIs or CLI flags from memory—verify against `node_modules/@sateen/*/README.md`, `.d.ts` files, and the linked guides below.

## Step 1: Separate Pure Logic From Stateful & I/O Boundaries

Before creating any bean, partition the feature into two buckets:
1. **Pure Domain Core (Plain Functions & `type`s)**: Pricing math, formatting, validation rules, AST/data transformations, and immutable value objects. Keep these as plain TypeScript functions and `readonly` `type` aliases with zero `@sateen/cdi` imports.
2. **Managed Beans (Stateful, Lifecycle, or I/O Boundaries)**: Coordinators, repositories, HTTP/SDK adapters, caches, clocks, event orchestrators, and scoped state.
   - *Small Script Check*: If the entire target is a small standalone CLI or script with only a handful of wired services and no bundler codegen pipeline, prefer zero-codegen `CdiBuilder` (`@sateen/cdi/builder`) over generated containers.

## Step 2: Apply Proportionality Gates & Select Capabilities

Start from concrete `@Singleton()` classes (`<= 5` constructor dependencies) and consult the **Symptom → Capability Decision Table** below. Adopt a capability **only** when the symptom exists today and the **"Stay Simple When…"** column does not apply:

| Symptom Today | Sateen Capability | Stay Simple When… | Guide |
| --- | --- | --- | --- |
| External I/O, SDK, clock/storage, cross-package SPI, >= 2 real impls, or stateful test seam | `export interface` + `@Alternative()` (optional `defineContract<T>`) | Internal class has 1 real implementation today—keep a concrete class | `docs/core-cdi/injection.md` |
| Heavy optional subsystem, slow route/command, or bundle bloat | `@Lazy()`, `Lazy<T>` proxy, or `AsyncProvider<T>` (`96505`) | Bean and transitive imports are small and always needed at startup | `docs/core-cdi/lazy-and-code-splitting.md` |
| Ordered boot initialization, background warmup, or idle hydration | `@Startup()` / `defineStartup()` (pair deferred phases with `@Lazy()`, `96525`) | Lazy on-first-use initialization inside a regular bean is enough | `docs/core-cdi/lifecycle-startup-and-events.md` |
| Per-request, per-session, per-route, or per-job state & inputs | Custom normal scopes (`@RequestScoped`, `defineScope`) + `CdiScopeExternals<Scope>` | Data is plain per-call arguments—pass them directly as method parameters | `docs/core-cdi/scopes-and-externals.md` |
| Open-ended plugin pipeline or >= 4 independent policies | `readonly Strategy[]`, `@MapKey` `ReadonlyMap<K, V>`, or `Instance<T>` | 2–3 closed, stable cases—use an exhaustive `switch` / `if` | `docs/core-cdi/qualifiers-and-multibindings.md` / `docs/core-cdi/programmatic-lookup-and-proxies.md` |
| Cross-cutting concern repeats across >= 3 beans/methods (caching, retries, tracing) | `@Decorator()` + `Delegate<T>`, `MethodInterceptor`, `@sateen/plugin-resilience`, `@sateen/plugin-otel` | Concern appears in 1–2 places—write explicit code directly | `docs/core-cdi/interceptors-and-decorators.md` / `plugins/resilience/docs/guide.md` / `plugins/otel/docs/guide.md` |
| >= 2 independent downstream listeners must react to a domain occurrence | `EventEmitter<T>` (`fire()` -> `@Observes()`, `fireAsync()` -> `@ObservesAsync()`) | Single downstream action in the same transaction—call the collaborator directly | `docs/core-cdi/lifecycle-startup-and-events.md` |
| Genuinely CPU-heavy work blocks the UI or event loop | `@RemoteWorker`, `@SerializableBean`, `Transfer<T>` (`@sateen/plugin-worker`) | Fast synchronous or I/O-bound helper—keep it in-process | `plugins/worker/docs/guide.md` |
| Multiple entrypoints / lazy routes must tree-shake unrelated beans | `@ContainerRoot('<slice>')` + `roots` / `pruneUnreachable` | Single-entrypoint app where all beans belong to one bundle | `docs/tooling/cli-and-bundlers.md` / `docs/architecture/modules-and-navigation.md` |
| Environment-specific adapters or library bean archive discovery | `beans.json` + `@Profile(...)` (`'prod'`, `'dev'`, `'test'`) | Simple runtime toggle—pass a typed config property on `CdiExternals` | `docs/architecture/spi-and-extensions.md` |
| Instantiating objects combining DI collaborators with caller runtime arguments | `Assisted<T>` + `@AssistedFactory()` | All arguments come from caller (use `new` or a plain factory function) or all come from DI | `docs/core-cdi/injection.md` |
| Wrapping unannotated third-party SDKs or managing resource teardown | `@Produces()` + `@Disposes()` or `cdi.services.json` | You own the class—decorate it directly with `@Singleton()` | `docs/core-cdi/producers-and-disposers.md` |
| Tiny script, serverless handler, or spike with zero codegen build step | Zero-codegen `CdiBuilder` (`@sateen/cdi/builder`) | App already runs `sateen generate`, bundler plugin, or `@sateen/plugin-angular` | `docs/getting-started/zero-codegen-builder.md` |

## Step 3: Lock Scopes, Externals & Plugin Boundaries

1. **Host & Scope Inputs**: Put environment variables, database pools, and platform handles on `interface AppExternals extends CdiExternals`; put per-request/route/job inputs on `interface RequestInputs extends CdiScopeExternals<'request'>`.
2. **Framework & Plugin Rules**: Consult every installed `.agents/rules/sateen-<id>.md` file (for example Angular, React, HTTP, Worker, Resilience, or OTel) so framework state stays at the UI/transport edge while domain logic stays framework-free.
3. **Cohesion & Cut-Point Check**: Confirm every new bean stays `<= 5` constructor dependencies without `*Deps` wrapper objects, and verify `@Lazy()` consumers use `Lazy<T>` (async-only contracts) or `AsyncProvider<T>` rather than eager injection (`96505`).

## Step 4: Plan the Verification Seam Before Writing Code

1. **Pure Functions & DTOs**: Plan direct unit tests with plain assertions—no `TestDeployment` boot needed.
2. **Managed Beans & Seams**: Plan a minimal `TestDeployment.setup({ classes: [...], alternatives: [FakePort] })` suite (supporting layered nested `describe()` overrides and ambient `inject(...)`, or single-test `await using _ = await TestDeployment.boot({ ... })`), stateful `@Alternative()` fakes, `TestDeployment.current().recordEvents(...)`, and `.expectFailure(...)` for invalid wiring, then execute Red -> Green -> Refactor using the `sateen-tdd-test-deployment` skill (`../sateen-tdd-test-deployment/SKILL.md`).
