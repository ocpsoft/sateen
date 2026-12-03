---
trigger: always_on
description: Mandatory 100% V8 test coverage, SOLID architecture, tree-shaking, TSDoc, and verification standards for @sateen packages.
---

# `@sateen` Code Standards & Quality Bar (MANDATORY)

Every publishable package, plugin, compiler pass, runtime module, test suite, and documentation asset in `@sateen` must satisfy all standards in this file before any task or phase is considered complete.

---

## 1. 100% V8 Test Coverage & Runner-Agnostic TDD

1. **Non-Negotiable 100.00% V8 Coverage Gate**:
   - Every executable source file across all `@sateen` packages and plugins MUST maintain **100% Lines, 100% Statements, 100% Branches (all `if`/`else`, `switch`, ternary `? :`, `??`, `?.`, and `&&`/`||` paths), and 100% Functions** under `@vitest/coverage-v8` (`all: true`).
   - **Zero Coverage Suppressions**: Never add `/* v8 ignore ... */`, `/* c8 ignore ... */`, or `/* istanbul ignore ... */` comments.
   - **Strict `coverage.exclude` Discipline**: Only pure compile-time type/interface declaration modules with zero runtime statements and test files (`**/*.test.ts`, `**/*.spec.ts`) may appear in `coverage.exclude`. Never exclude runtime, parser, graph, emitter, CLI, bundler, or plugin implementation files.
   - **Eliminate Dead Defensive Branches**: Do not write unreachable fallback branches (`x ?? fallback` when `x` is statically guaranteed defined). Deduplicate shared conditional logic across sync/async or class/method code paths via a cohesive collaborator or deep helper (see §2.2).

2. **Strict Red -> Green -> Refactor TDD & Real Integrations (Zero Mocks/Spies)**:
   - Write failing behavioral tests first (**Red**), implement the minimal SOLID code to pass (**Green**), and clean up duplication while preserving 100% coverage (**Refactor**).
   - **No Mocks or Spies**: Never use `vi.mock()`, `jest.mock()`, `vi.fn()`, `jest.fn()`, or `spyOn()`. Test against real collaborators:
     - In-memory micro-deployments with stateful test-double beans rather than mocked services.
     - Real temporary workspace code generation paired with strict `tsc` typechecking (`strict: true`, `verbatimModuleSyntax: true`, `noImplicitOverride: true`).
     - Real TypeScript `LanguageService` hosts with in-memory unsaved buffer overlays for IDE diagnostics and quick fixes.
     - Real bundler builds (`splitting: true`, `treeShaking: true`) for bundle-size and multi-chunk code-splitting verification.
     - Real transport, worker, HTTP, and UI framework hosts for integration plugins.

3. **Zero Plan or Ephemeral Metadata Leakage in Tests**:
   - Test `describe` / `it` names, comments, and helper/fixture identifiers must read as permanent specifications of DI and domain behavior—never reference planning documents, phase/step/option labels, or ephemeral issue numbers.

4. **Universal, Domain-Neutral Examples & Test Fixtures**:
   - Use universally understood software engineering concepts (`User`, `Order`, `Invoice`, `Product`, `PaymentGateway`, `AuditLogger`, `DocumentExporter`) in test fixtures, TSDoc `@example` blocks, guides, `README.md` files, and `agent-kit` examples—never leak host-application, niche vertical, or proprietary product domain terminology.

---

## 2. SOLID Architecture, Strict Typing & Code Hygiene

1. **SOLID Design Principles Across All Layers**:
   - **Single Responsibility (`SRP`)**: Each class or module owns one cohesive responsibility and reason to change. Keep bean and compiler service constructors focused (`<= 5` constructor dependencies where practical).
   - **Open/Closed (`OCP`)**: Extend compilation, validation, and runtime behavior through composable extension contracts, validation passes, interceptors, decorators, and multi-bindings rather than growing monolithic conditional dispatchers.
   - **Liskov Substitution (`LSP`)**: Subtypes, generated interceptor/proxy subclasses, specialization overrides, stateful test doubles, and pluggable infrastructure adapters must preserve all behavioral invariants of their base contracts.
   - **Interface Segregation (`ISP`)**: Keep behavioral interfaces narrow and role-specific so clients never depend on methods they do not invoke. Use `interface` for behavioral contracts with methods and `type` (with `readonly` properties) for immutable data shapes and unions.
   - **Dependency Inversion (`DIP`)**: Core runtime and domain modules must never depend on Node.js built-ins, TypeScript compiler APIs, bundler APIs, or UI frameworks. Inject infrastructure adapters via `private readonly` constructor parameters.

2. **No God Files or Arbitrary Slicing — Module Cohesion, ~600-Line File Ceiling & Deep-Helper Rules**:
   - **Target File Ceiling (`<= ~600` Lines; `~450–500` Early-Warning Trigger)**: Keep source files under **~600 physical lines** (~300–400 executable SLOC). When an existing module crosses **~450–500 lines**, evaluate whether new work introduces a second reason to change (`SRP`) before appending to it.
   - **Never Penalize TSDoc**: Never omit, delete, or compress public API TSDoc (`@param`, `@typeParam`, `@remarks`, `@example`) to stay under ~600 physical lines. TSDoc-dense public contract files either extract pure data shapes into dedicated type modules or qualify for the cohesion escape hatch below.
   - **Evaluate Methods by Cognitive Complexity, NEVER Arbitrary Line Caps**:
     - **Healthy Long Methods (Keep Inline)**: Flat linear pipelines, sequential code-emission passes, declarative builders, and exhaustive `switch` / discriminated-union dispatchers may exceed 80–150+ lines whenever each branch or stage is shallow and self-contained.
     - **True God-Method Signals (Refactor)**: Refactor a method when it mixes multiple levels of abstraction, nests control flow beyond `3` levels (`if`/`for`/`while`/`try`), or coordinates distant blocks through mutable flag variables.
     - **Choose the Right Architectural Mechanism (Never Default Blindly to Private Helpers)**:
       - *Keep Inline* when control flow is flat and sequential (`switch`, linear pass, emitter).
       - *Collaborator Class / Strategy (`SRP` / `OCP` / `DIP`)* when multiple steps share lifecycle, configuration, or accumulator state.
       - *Domain Type / Value Object* when related values and invariants travel together.
       - *Helper Function / Method* when isolating a stateless domain question/sub-algorithm or deduplicating `2+` callers.
     - **Mandatory 3-Gate "Deep Helper" Check Before Extracting Any Helper Function/Method**:
       1. *Simpler Signature Than Body*: A reader of the call site must understand what the helper guarantees from its name, natural domain input(s), and return type without reading its implementation.
       2. *Zero Local-Accumulator State Dumps*: Distinguish clean domain inputs (and read-only `options` contracts) from mutable caller state. If extraction requires threading 5+ local variables or dumping caller loop accumulators into a single-caller continuation helper, **keep the flow inline** or extract a cohesive collaborator class instead.
       3. *Genuine Domain Seam or Reuse*: Extract only to isolate a self-contained domain predicate/sub-algorithm or to deduplicate logic shared across `2+` call sites.
     - **Negative Constraints**: **NEVER** invent single-caller continuation splits (`processRest`, `emitPart2`, `validateRemaining`), split one `switch` into arbitrary half-switches, or slice files into `*-part1.ts` / `*-part2.ts` or unfocused `*-utils.ts` / `*-helpers.ts` grab-bags.
   - **Decompose Files Along SOLID Seams**:
     - **Contracts & Shapes vs. Execution (`ISP`)**: Isolate pure AST/graph/SPI data shapes and narrow behavioral interfaces in dedicated type/contract modules.
     - **Thin Orchestrators & Focused Collaborators (`SRP` / `OCP` / `DIP`)**: Keep high-level coordinators (graph builders, incremental compilers, code emitters, framework scanners/transformers) as thin pipelines delegating distinct stages to focused collaborators or strategy implementations.
     - **Granular Runtime Capabilities (Tree-Shaking)**: Isolate distinct runtime capabilities (scoping, event dispatch, dynamic lookup, interception, lifecycle tracking) in separate single-purpose modules so unused features tree-shake to **0 bytes**.
     - **Capability-Scoped Test Suites**: Partition `*.test.ts` suites by domain capability or specification slice rather than appending unrelated scenarios onto a monolithic test file (fixture-heavy end-to-end compiler suites may exceed 600 physical lines only when exercising one cohesive capability).
   - **Cohesion Escape Hatch**: Exceeding ~600 physical lines is permissible **only** when a file owns a genuinely indivisible single responsibility (for example, an exhaustively TSDoc-documented public API surface or a tightly coupled single-pass algorithm whose split would leak private invariants across modules), and that cohesion justification must be explicitly stated in code review.

3. **OCPsoft *"Simpler is better."* — Anti-Overengineering Standard**:
   - **No Speculative Abstractions for One Caller**: Keep compiler passes, runtime helpers, and plugin adapters concrete and direct until a genuine boundary, external I/O seam, plugin SPI, or `>= 2` concrete implementations exist today. Never invent `Foo` / `FooImpl` pairs, strategy registries, or abstract factories for a single internal implementation.
   - **No Pass-Through Wrapper Chains**: Do not stack delegating facades or forwarding wrappers that add call hops without enforcing an invariant, narrowing a dependency boundary, or improving tree-shaking.
   - **Minimal, Self-Shaking Generated `.gen.ts` Output**: Emit only the exact resolver code and runtime imports required by the resolved bean graph—no redundant boilerplate helpers, dead branches, or unused imports in generated containers.
   - **Eliminate Dead Branches Over Padding Tests**: When a branch cannot occur under valid invariants, simplify the code and narrow the types rather than adding unreachable fallback paths or contrived tests solely to satisfy coverage.

4. **Type Safety, Solution-Style `tsconfig` Isolation & Formatting**:
   - **Zero `any` & Zero Error Suppressions**: Never use `any`, `@ts-ignore`, `@ts-expect-error`, or `biome-ignore`. Avoid `unknown` except at genuine untyped JS/JSON/proxy boundaries, narrowing immediately via type guards.
   - **Descriptive Type Parameters**: Name generic type parameters descriptively (`BeanType`, `PayloadType`, `OptionsType`, `InstanceType`) or use `T` only when trivial—never use `T`-prefixed Hungarian names (`TBeanType`).
   - **Solution-Style `tsconfig` Boundaries**: Maintain strict separation between build configs (`src/` only, emitting `.d.ts` and `.d.ts.map` declarations) and test/IDE configs (`src/` + `tests/` with language-service plugins enabled, `noEmit: true`), routed via root `tsconfig.json` `"references"`. Never import private `/src` subpaths across package boundaries.
   - **Primary Input(s) + Typed `options` Arguments**: When a function or method accepts configuration, flags, thresholds, or secondary modifiers beyond its primary input(s), group those modifiers into a trailing typed `options` object—even when there is only one option beyond the primary input(s). Do not force 0-arg, primary-input-only (`parse(source)`), symmetric multi-operand (`equals(left, right)`), callback, or constructor DI signatures into `options: {}`.
   - **Idiomatic Control Flow & Formatting**: Favor `private readonly` constructor parameter properties, `for (const item of items)` loops over `.forEach(...)`, `??` nullish coalescing over `||` defaults, positive boolean naming (`*Enabled`, `show*`, `can*`), and clean compliance with the workspace `biome.json` configuration.

---

## 3. 100% Tree-Shakability, Code-Splitting & Lazy Loading

1. **Zero-Side-Effect Package & Module Architecture**:
   - Every publishable `package.json` MUST set `"sideEffects": false` and expose explicit `"exports"` subpaths cleanly isolating browser/edge-safe runtime entrypoints from Node.js, compiler, CLI, bundler, and test-transform tooling.
   - **Zero Import-Time Side Effects**: Never execute top-level state mutations, I/O, or eager global registry allocations at module import time. Lazy-initialize metadata symbols and stores on first use, and annotate exported runtime factory/helper functions with `/* @__NO_SIDE_EFFECTS__ */` (and `/* @__PURE__ */` on call sites where needed).
   - **Standalone Consumer Bundle Discipline**:
     - Importing erased compile-time marker/wrapper types or unused sibling exports MUST contribute **0 runtime bytes** to bundled output.
     - Manually instantiating runtime-decorated classes outside the container MUST tree-shake all unused container scope, event-bus, plugin-registry, and deployment-error runtime machinery completely.

2. **Self-Shaking Generated Container Output**:
   - Emit standalone exported per-bean synchronous and asynchronous resolver functions (rather than monolithic lookup tables) so bundlers drop unreferenced beans and entrypoint slices.
   - Emit container runtime value and type imports in generated `.gen.ts` modules strictly on demand—only when at least one resolved bean in the graph uses that capability.

3. **First-Class Code-Splitting & Lazy-Binding Enforcement**:
   - For lazy beans, asynchronous/lazy producers, and lazy service descriptors:
     - Emit **only** `import type` declarations at the top of generated container modules—never a top-level value import.
     - Emit dynamic `await import(...)` expressions exclusively inside asynchronous resolver functions so bundlers (`splitting: true`) place lazy beans and their exclusive transitive dependencies into separate on-demand chunks.
     - Deduplicate concurrent in-flight loads per scope while preserving decorator chains, constructor/method interception, post-construction hooks, and reverse-order destruction/disposal lifecycles.
   - Enforce compile-time eager-on-lazy dependency diagnostics in both the build compiler and IDE language-service plugin whenever a non-lazy consumer injects a lazy target without an asynchronous provider handle.

---

## 4. Full API JSDoc / TSDoc & Developer Documentation

1. **100% Public API TSDoc Coverage (Zero TypeDoc Warnings)**:
   - Every exported symbol across every documented package entrypoint—interfaces, type aliases, classes, constructors, methods, properties, functions, constants, `@typeParam`, and `@param`—MUST have accurate, self-contained TSDoc comments with valid `{@link ...}` cross-references.
   - Every symbol referenced in a public signature MUST also be exported from a documented entrypoint.
   - TypeDoc builds must treat all undocumented, unexported, and invalid-link warnings as errors—never weaken strict TypeDoc validation flags.
   - In implementation files, avoid redundant inline comments explaining obvious mechanics; reserve inline comments for non-obvious algorithmic invariants and `/* @__NO_SIDE_EFFECTS__ */` bundler annotations.

2. **Generated IDE Navigation & Source Maps**:
   - Generated container resolvers and properties for exported beans must preserve `@see {@link ...}` JSDoc links to their source declarations, and publishable libraries must emit `.d.ts` + `.d.ts.map` (`declarationMap: true`) so IDE hover docs and Go-to-Definition resolve cleanly.

3. **Synchronized Developer Guides, Package READMEs & Agent Rules**:
   - Whenever adding or changing public decorators, configuration schemas, CLI flags, bundler/framework integrations, diagnostic codes, or specification capabilities, update the corresponding developer guides, package `README.md` files, comparison docs, and bundled agent-kit rules/skills in lockstep (using strictly domain-neutral examples per §1.4) so user and LLM documentation never drifts from the implementation.

---

## 5. Verification Protocol Before Completing Changes

Run localized verification in dependency order for every modified `@sateen` package:

1. **Modified Core / Plugin Package(s)**:
   - Run `pnpm check:fix && pnpm verify` inside each modified package directory (verifying Biome lint/formatting, build and test `tsconfig` typechecking, test suites with 100% V8 coverage where configured, and clean ESM + CJS + `.d.ts` build output).
2. **Core TCK & 100% Coverage Gate** (whenever core packages covered by the TCK suite change):
   - Run `pnpm check:fix && pnpm verify` in `spec-tck` (must exit `0` with `100 | 100 | 100 | 100` V8 coverage).
3. **API TSDoc, Docs & Agent-Standards Gate** (whenever exported API surfaces, TSDoc links, agent rules/skills, or documentation change):
   - Run `pnpm run docs:check` at the workspace root (enforces all documentation and agent-standards invariants with `0` violations).
   - Run `pnpm verify` in `docs` (must exit `0` with `0` TypeDoc errors or warnings).

## Co-Located Documentation & Agent Assets (MANDATORY)

- Every publishable plugin in `plugins/<name>/` owns both its co-located documentation (`plugins/<name>/README.md`, `plugins/<name>/docs/guide.md`) and its co-located coding-agent assets (`plugins/<name>/agent/rule.md` ≤ 40 lines, `plugins/<name>/agent/migrate.md`), declared in `package.json` under `"sateenAgent": { "id", "rule", "migrate" }` with `"agent"` included in `"files"`.
- **Co-Maintained Agent Assets Mandate**: Whenever adding or changing any public API, decorator, configuration option, diagnostic code (`CDI_DIAGNOSTIC_CODES`), or plugin across `packages/*` or `plugins/*`, update the co-located `README.md`, `docs/` guide, `plugins/<name>/agent/rule.md`, `plugins/<name>/agent/migrate.md`, and `@sateen/agent-kit`'s Symptom → Capability router (along with core rules ≤ 55 lines, skills, `docs/plugins.md`, and `docs/llms.txt`) in the same change so human and agent documentation never drifts from TypeScript source.
