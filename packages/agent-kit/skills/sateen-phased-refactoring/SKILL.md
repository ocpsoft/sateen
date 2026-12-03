---
name: CDI - Phased Refactoring
description: Domain-agnostic Strangler-Fig refactoring router for incrementally migrating legacy TypeScript workspaces to @sateen with mandatory Do-Not-Touch triage, @sateen/mcp cut-point simulation, TestDeployment safety nets, and plugin-specific migration playbooks.
---

# CDI - Phased Refactoring

Act as a Principal JSR-365 (CDI 2.0) Refactoring Architect. Migrate existing codebases to `@sateen` **incrementally and reversibly** using the Strangler-Fig pattern—leaving pure and low-churn code untouched, establishing macro outer cut-points first, simulating graph changes before editing, and locking every seam under `TestDeployment` coverage.

**CRITICAL NEGATIVE CONSTRAINTS:**
- NEVER attempt a "big-bang" rewrite across dozens of modules at once; compilation and tests MUST stay green after every phase.
- NEVER decorate pure functions, immutable DTOs, or stable leaf helpers just for DI uniformity—run Step 0 ("Do-Not-Touch" Triage) first.
- NEVER pass `ContainerScope` or generated containers into domain services as a Service Locator.
- NEVER use `vi.mock()`, `jest.mock()`, `vi.fn()`, `jest.fn()`, or `spyOn()` to mask tight coupling—extract narrow `interface` contracts only at real seams and test with stateful `alternatives: [FakePort]` classes in `TestDeployment.setup(...)`.
- NEVER introduce eager dependencies on `@Lazy()` beans (`96505`) or narrower unproxied scopes (`96504`).
- Wait for explicit user approval on the Triage table and phased roadmap before modifying application source files.

## Step 0: Mandatory "Do-Not-Touch" Triage (Before Phase 1)

Classify every file or subsystem in the target scope into one of three buckets before proposing any edits:

1. **Leave Untouched**: Pure calculations, parsers, mappers, validators, immutable DTOs/types, local UI component state, and stable leaf utilities with no external I/O or lifecycle concerns.
2. **Wrap at Perimeter Only**: Third-party SDKs, legacy singletons, or opaque modules—expose them via `CdiExternals`, `cdi.services.json`, or `@Produces()` + `@Disposes()` without rewriting their internals.
3. **Refactor Incrementally**: High-fan-out orchestrators (`> 5` constructor dependencies), hard-coded global/env reads, untestable I/O seams, heavy eager subsystems (`@Lazy()`), and repeated cross-cutting boilerplate (`>= 3` sites).

## Step 1: Reconnaissance & Load Installed Migration Playbooks

1. **Query Live Graph Telemetry (`@sateen/mcp`)**:
   - When `@sateen/mcp` is active, run `cdi_get_overview`, `cdi_analyze_cut_points`, and `cdi_audit_solid_and_health` (passing `projectDir` in monorepos).
   - If `@sateen/mcp` is unavailable, inspect `package.json`, `node_modules/.cache/sateen/cdi-meta.json`, manual `new` call graphs, global singletons, and high-fan-out constructors in `src/`.
2. **Load ONLY Active Playbook(s) Under `./references/`**:
   - Always load `./references/migrate-pure-ts.md` for core TypeScript and Node.js Strangler-Fig mechanics.
   - Check which plugin playbooks exist under `./references/migrate-*.md` (auto-synced by `npx sateen-agents init` from installed plugins' `"sateenAgent"` manifests, such as `migrate-angular.md`, `migrate-react.md`, `migrate-http.md`, `migrate-worker.md`, `migrate-resilience.md`, `migrate-otel.md`, or third-party `migrate-<id>.md`).
   - Load **only** the playbook(s) matching plugins installed in this workspace—do NOT load or apply migration steps for frameworks that are not present.
3. **Present Roadmap & Pause**:
   - Share the Step 0 Triage table + phased Strangler-Fig sequence (outer `CdiExternals` -> real interface seams + `TestDeployment` safety nets -> `@Lazy()`/`@ContainerRoot` slices -> internal decomposition) and wait for user approval.

## Step 2: Execute One Reversible Slice at a Time

1. **Simulate Before Cutting**: Call `cdi_simulate_refactoring({ markLazy: [...], sliceRoots: [...] })` (when `@sateen/mcp` is active) to locate eager callers that need `Lazy<T>` or `AsyncProvider<T>` before marking heavy subsystems `@Lazy()`.
2. **Lock Each Seam Under Tests**: Test untouched pure functions directly; write a minimal `TestDeployment` safety net (`../sateen-tdd-test-deployment/SKILL.md`) before refactoring stateful collaborators.
3. **Apply Proportionality Gates**: Consult the Symptom → Capability table in `../sateen-design-feature/SKILL.md` (and `docs/getting-started/migration.md`) so refactored code stays simpler, never more abstract than earned.
4. **Verify Every Slice**: After each slice, run `npx sateen generate`, `tsc --noEmit`, lint, tests, and `cdi_audit_solid_and_health` (`healthy: true`) before advancing.
