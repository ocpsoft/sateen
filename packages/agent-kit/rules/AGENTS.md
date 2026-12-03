# `@sateen` Architecture & Testing Guardrails

Follow the OCPsoft **"Simpler is better."** philosophy whenever authoring or testing code in a `@sateen` workspace:

## 1. Earn Your Abstraction (`@sateen/cdi`)
- **Plain Functions & `type`s First**: Keep pure calculations, mappers, parsers, validators, and immutable DTOs as plain functions and `type` aliases—never wrap stateless helpers in `@Singleton()`.
- **Concrete Classes Before Interfaces (`DIP`/`ISP`)**: Keep single-implementation internal classes concrete; never create speculative `Foo`/`FooImpl` pairs. Extract `interface` contracts only at real boundaries (external I/O, SDKs, clock/storage, cross-package SPIs, >= 2 real implementations today, or stateful `@Alternative()` test seams).
- **Proportionality Gates (`OCP`)**: Use exhaustive `switch`/`if` for 2–3 closed cases; earn `readonly Strategy[]`, `@MapKey`, or `Instance<T>` at >= 4 policies or open extension points. Use direct calls for 1 downstream action; earn `EventEmitter<T>` at >= 2 listeners and `@Decorator()` / `MethodInterceptor` when cross-cutting logic repeats across >= 3 beans/methods.
- **Cohesion & Boundaries (`SRP`)**: Keep `<= 5` constructor dependencies without bundling 6+ dependencies into a fake `*Deps` wrapper. Externalize host/scope inputs via `CdiExternals` / `CdiScopeExternals<Scope>`, never pass `ContainerScope` as a Service Locator, and never hand-edit `*.gen.ts` files.
- **Code-Splitting & Lifecycles**: Use `@Lazy()` (`Lazy<T>` / `AsyncProvider<T>`, `96505`) for heavy subsystems and deferred `@Startup()` tasks (`96525`), and `@ContainerRoot('<slice>')` / `roots` pruning for isolated entrypoints.

## 2. Runner-Agnostic TDD (`@sateen/test-harness`)
- **Pure Logic Directly**: Test pure functions and immutable value objects directly without booting a container.
- **Micro-Deployments, Ambient `inject()` & Stateful Fakes**: Never use `vi.mock()`, `jest.mock()`, `vi.fn()`, `jest.fn()`, or `spyOn()` on DI collaborators. Configure suites with `TestDeployment.setup({ classes, alternatives, externals, slices })` (supporting layered nested `describe()` overrides and automatic teardown) or single-test `await using _ = await TestDeployment.boot({ ... })`, resolve beans via ambient `inject(...)` (with optional `sateenTestPlugin()` / `@sateen/test-harness/jest` for pure-interface `inject<T>()`), use `TestDeployment.current()` for `recordEvents(...)` / `runStartupTasks(...)`, `createCdiTest` for concurrent Vitest tests, and `.expectFailure(...)` for negative wiring with real stateful `@Alternative()` fakes.

## 3. Installed Plugin Rules, Docs & Live Graph Tools
- **Plugin-Specific Rules**: Read every installed `.agents/rules/sateen-<id>.md` file synced from installed plugins' `agent/rule.md` manifests via `npx sateen-agents init` (and check `.agents/skills/sateen-phased-refactoring/references/migrate-<id>.md` during migrations).
- **Authoritative API Reference**: Consult installed `node_modules/@sateen/*/README.md` files and `.d.ts` exports before using unfamiliar APIs—never guess flags or signatures.
- **Live Graph Telemetry (`@sateen/mcp`)**: When `@sateen/mcp` is active, prefer `cdi_get_overview`, `cdi_audit_solid_and_health`, `cdi_analyze_cut_points`, and `cdi_simulate_refactoring` before refactoring dependency chains.
