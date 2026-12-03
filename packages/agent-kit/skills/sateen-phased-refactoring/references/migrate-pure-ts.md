# Pure TypeScript & Node.js Strangler-Fig Migration Playbook

Use this playbook alongside `../SKILL.md` when incrementally migrating plain TypeScript, Node.js CLI, library, or backend workspaces to `@sateen/cdi`.

## Leave Untouched

Do **not** migrate or wrap the following modules into CDI beans:
- Pure domain functions (calculators, formatters, parsers, validators, reducers) and immutable `type` / DTO definitions.
- Low-churn leaf utilities with no external I/O, clock/storage access, or lifecycle teardown (`@PreDestroy`).
- Simple 2–3 branch `switch`/`if` dispatchers—do not force them into multi-binding arrays or `@MapKey` maps unless the extension point is genuinely open-ended or reaches `>= 4` independent policies.
- Data objects constructed strictly from caller arguments (mark with `@Vetoed()` only if a class lives inside a scanned directory under `'all'` discovery mode and must never be treated as a bean).

## Phase 1: Outer Shell & `CdiExternals`

1. Identify every direct `process.env`, global singleton, database pool, clock, or filesystem handle read inside business classes.
2. Declare them on a single host boundary contract (`export interface AppExternals extends CdiExternals`) using `Named<string, '...'>` for primitive values, and declare per-job or per-request inputs on `CdiScopeExternals<Scope>`.
3. Wire the top-level composition root (`createAppContainer({ externals })` or zero-codegen `CdiBuilder` from `@sateen/cdi/builder` as a temporary bridge) while legacy callers continue invoking the existing entrypoints.

## Phase 2: Perimeter Wrapping for Legacy & Third-Party Modules

1. Wrap unannotated third-party SDK clients and legacy stateful managers at the perimeter using either:
   - `@Produces()` + `@Disposes()` factory methods for lifecycle setup and teardown, or
   - `cdi.services.json` declarations for unannotated classes without modifying their source.
2. Note that `@sateen/cdi` natively tolerates legacy constructor default parameter values, overloaded constructors, and foreign decorators during transition—avoid invasive edits to stable third-party wrappers.

## Phase 3: Real Seam Extraction & `TestDeployment` Safety Nets

1. Keep single-implementation internal classes concrete (`@Singleton() export class OrderPricer`). Extract an `export interface` only where crossing external I/O, a cross-package SPI, `>= 2` real implementations today, or a stateful `@Alternative()` test seam.
2. Lock each refactored seam with a runner-agnostic `TestDeployment.setup({ classes, alternatives, externals })` suite using ambient `inject(...)`, layered nested `describe()` overrides, and real stateful `@Alternative()` fakes (`TestDeployment.current().recordEvents(...)`, `.expectFailure(...)`) before restructuring internal methods.
3. Isolate heavy optional subsystems with `@Lazy()` (`Lazy<T>` / `AsyncProvider<T>`, `96505`), isolate independent CLI/worker entrypoints with `@ContainerRoot('<slice>')` + `roots` pruning, and switch environment adapters with `beans.json` + `@Profile(...)`.

## Phase 4: High-Fan-Out & Cross-Cutting Decomposition

1. When a service exceeds **5 constructor dependencies**, split orchestration from leaf policies—never bundle dependencies into a fake `*Deps` parameter object just to lower the count.
2. Extract repeated cross-cutting behavior (`>= 3` beans/methods) into `@Decorator()` + `Delegate<T>` (contract-specific) or `MethodInterceptor` (orthogonal aspects).
3. Replace tightly coupled multi-listener side effects (`>= 2` independent listeners) with `EventEmitter<T>` (`fire()` for `@Observes()`, `fireAsync()` for `@ObservesAsync()`). Keep single-target transactional calls direct.
4. Run `npx sateen generate`, `tsc --noEmit`, and your `TestDeployment` suite after every phase to confirm zero regressions.
