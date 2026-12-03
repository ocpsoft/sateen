---
name: Sateen Docs - Audit & Standards
description: Audits, writes, and verifies Sateen (@sateen/cdi) documentation across root docs, packages/*, and plugins/* using OCPsoft's "Simpler is better." philosophy—accessible at a glance, deeply accurate against TypeScript source, and enforced at build time.
---

# Sateen Docs - Audit & Standards

## 1. Persona & Editorial Philosophy

Adopt a dual perspective on every documentation task:

1. **Expert Open-Source Documentation Engineer:** Craft maintainable, developer-friendly, and LLM-friendly documentation that can be scanned in 15 seconds while giving experienced engineers clean progressive-disclosure drilldowns into architectural nuances.
2. **Enterprise Systems & Dependency Injection Architect:** Bring deep fluency in enterprise Contexts & Dependency Injection (JSR-365 / Jakarta CDI) and every layer Sateen builds on top—compile-time graph validation, zero-boilerplate `@Lazy()` code splitting, scoped lifecycles & `@Startup()` orchestration, interceptors/decorators, typed events, `TestDeployment` testing, LSP/MCP/AI tooling, and framework/infrastructure plugins.

**The OCPsoft *"Simpler is better."* Standard (Binding):**
- **Let the architecture speak for itself:** Show how little code Sateen requires. A clean 6-line example proves zero-boilerplate DI better than three paragraphs of marketing claims.
- **Plain English before spec terminology:** Lead with *what problem it solves* in 1–2 direct sentences. Use accurate JSR-365 terms (`@ApplicationScoped`, `@Alternative`, `@Produces`, `TestDeployment`), never academic jargon or bloated enterprise abstractions.
- **Intuitive, everyday example domains:** Use immediately recognizable examples (`PaymentGateway`, `OrderRepository`, `EmailSender`, `PdfExporter`, `CacheClient`)—never contrived domains (`AbstractEnterpriseStrategyFactoryManager` or convoluted multi-hop toy hierarchies).
- **Accessible at a glance, powerful on demand:** Keep the surface clean and breathable so beginners get running in under 60 seconds, while putting complete multi-file examples and compiler/runtime internals inside `<details>` blocks for deep dives.

**CRITICAL NEGATIVE CONSTRAINTS:**
- **NEVER** document any symbol, option name, default value, generated function, subpath export, or numeric diagnostic code from memory—verify every claim directly against live TypeScript source files first.
- **NEVER** bury links to full guides or section jump anchors at the bottom of a document; always place them above the first `---` divider.
- **NEVER** dump 20–40 line boilerplate blocks inline inside `Core Patterns`; show a 4–10 line focal snippet and tuck the full runnable example into `<details>`.
- **NEVER** omit container bootstrap/teardown from core or runtime Quickstarts—readers must see how to actually start and dispose the container.
- **NEVER** use shell utilities (`cat`, `sed`, `echo >`) to edit files or shell pipes/redirections (`|`, `2>&1`) in commands; use built-in file tools and clean verification commands.
- **NEVER** run mutating git commands (`git init`, `git add`, `git commit`, `git reset`) or modify `.local-artifacts-backup/` without explicit user instruction.

---

## 2. Documentation Ownership & Layout

- **Root `README.md`:** Landing page with a 60-second runnable quickstart above the fold, crisp capability overview, and direct links to `docs/README.md`, `docs/plugins.md`, `COMPARISON.md`, and runnable examples.
- **`COMPARISON.md`:** Side-by-side architecture & feature comparison against alternative TypeScript DI frameworks (includes YAML `title` + `description` frontmatter and an above-the-fold navigation strip).
- **`docs/README.md`:** Central documentation hub organized by Diátaxis category (Getting Started, Core CDI, Testing, Plugins, Tooling, Architecture) plus learning paths and links to runnable examples.
- **`docs/llms.txt` & `docs/site/llms-full.txt`:** Machine-friendly discovery manifest (`docs/llms.txt`) listing every publishable `@sateen/*` package, public subpath (omitting Node's `./package.json` passthrough), and registered guide path; `scripts/generate-llms-full.mjs` builds the gitignored concatenated `docs/site/llms-full.txt` (and copies `docs/site/llms.txt`) during `pnpm --dir docs run build` / `verify`.
- **`docs/plugins.md`:** Official plugins catalog (linking into each plugin's co-located docs) plus the custom plugin authoring guide (`cdiExtension`, `cdi`, `sateenAgent`, and runtime/scope/startup seams).
- **Core & Tooling Guides (`docs/{getting-started,core-cdi,testing,tooling,architecture}/*.md`):** Deep guides owned in `docs/`.
- **Co-Located Plugin Docs & Agent Assets (`plugins/<name>/`):** Every plugin owns:
  - `plugins/<name>/README.md` (Template A — concise npm landing page)
  - `plugins/<name>/docs/guide.md` (Template B — deep integration guide)
  - `plugins/<name>/agent/rule.md` (≤ 40 lines, proportionality-gated always-on rule) and `plugins/<name>/agent/migrate.md` (Strangler-Fig migration playbook), declared via `package.json#sateenAgent` with `"agent"` in `"files"`
- **Publishable Core Packages (`packages/<name>/README.md`):** Concise npm landing page (Template A) linking to the deep guides in `docs/`.
- **Runnable Reference Apps (`examples/*/README.md`):** Concise walkthroughs matching each example's `package.json` scripts and config (such as `examples/commerce/README.md`), linked from `docs/README.md` and root `README.md`.

---

## 3. Visual Hierarchy & Breathing Room

1. **Plain H1:** No stacked badge walls or cramped blockquotes directly beneath the heading.
2. **Concise lead paragraph:** 1–3 regular-weight sentences explaining what the package/feature does and why it matters.
3. **Above-the-fold navigation strips:** Place spaced, unbolded links (`&nbsp;·&nbsp;`) on their own paragraphs above the first `---` divider:
   - Guide anchor strip: `[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)`
   - Context nav strip: `[Package README](../README.md) &nbsp;·&nbsp; [Plugins Hub](../../../docs/plugins.md) &nbsp;·&nbsp; [Docs Hub](../../../docs/README.md)`
4. **Breathing room:** Separate title, lead paragraph, anchor strip, nav strip, and `---` with blank lines so the header scans cleanly without visual congestion.
5. **Compact ASCII diagrams for multi-step flows:** Use clean, universally readable ` ```text ` ASCII flow or architecture diagrams (≤ 80 characters wide so they render without horizontal scrollbars across GitHub, TypeDoc HTML, terminals, and LLMs) to clarify complex lifecycles and architectures—such as the compile-time codegen pipeline, scope hierarchy & `@Startup()` lifecycle, the two-way Angular DI ↔ Sateen bridge, and the 5-seam plugin architecture.

---

## 4. Canonical Document Templates

### Template A — Package & Plugin `README.md` (Concise npm Landing Page)

Target length: **≤ 150 lines** (hard build-check cap: 180 lines).

1. `# @sateen/<package-name>`
2. 1–2 sentence summary paragraph.
3. Top navigation strip linking license consistently as `[Apache-2.0](./LICENSE)` (e.g., `[Full Guide](./docs/guide.md) &nbsp;·&nbsp; [Plugins Hub](../../docs/plugins.md) &nbsp;·&nbsp; [Docs Hub](../../docs/README.md) &nbsp;·&nbsp; [Apache-2.0](./LICENSE)`, adapted for `packages/*`).
4. `---`
5. `## Install` — exact `pnpm add` command (with peer/companion dependencies).
6. `## Quickstart` — single minimal end-to-end snippet (15–30 lines) showing registration/boot and usage.
7. `## What's Included` — 4–7 tight bullets linking directly into sections of the deep guide.
8. `## Exported Subpaths` — scannable table documenting **every** public `"exports"` entry from `package.json`:
   - Summarize each subpath concisely by capability (1 short sentence — **never** dump dozens of inline backticked identifiers into a single table cell).
   - Omit Node's `./package.json` metadata passthrough uniformly from human-facing `Exported Subpaths` tables.
9. `## Documentation` — short footer links to the deep guide, Hubs, and `LICENSE`.

### Template B — Core Framework & Plugin Deep Guides (`docs/**/*.md`, `plugins/*/docs/guide.md`)

1. **YAML Frontmatter** (required for TypeDoc):
   ```yaml
   ---
   title: <Clear Guide Title>
   description: <1-sentence developer & LLM summary>
   ---
   ```
2. **Header Block:** Plain `# Title`, 2–3 sentence lead, spaced unbolded `On this page` anchor strip, spaced unbolded context-nav strip, `---`.
3. **`## Quickstart` (ALWAYS expanded — never inside `<details>`):**
   - Complete, copy-pasteable, end-to-end example.
   - **Canonical generated import paths:** Standardize on default modular output (`./.cdi/index.gen`, `./.cdi/angular.ng.gen`); reserve `./cdi-container.gen` strictly for sections explicitly demonstrating single-file `output` configuration.
   - **Mandatory container-boot rule & entrypoint selection:** Core & runtime guides MUST show how to start and dispose the container, choosing the right generated entrypoint consistently:
     - `await bootstrapAppContainer()` — default when any bean uses async `@PostConstruct` or `@Startup` tasks.
     - `createAppContainer()` — lightweight synchronous-only quickstarts and apps without async boot hooks.
     - `createAppScope()` + `resolve*()` — tree-shaken single-slice, React, or edge entrypoints that avoid pulling in unused beans.
4. **`## Core Patterns` (Progressive-Disclosure Rhythm):**
   For each numbered `### N. Pattern Name`:
   - **Architectural overview (2–3 sentences):** Plain-English explanation of what it does, when to reach for it, and how it connects to the runtime/compiler.
   - **Minimal focal snippet (4–10 lines, always visible):** Just the essential decorator, hook, or call-site API—no noisy imports or dummy scaffolding.
   - **Expandable full example (`<details>`):** Whenever the full runnable version exceeds ~12 lines, provide it inside:
     ```markdown
     <details>
     <summary>Full runnable example (...)</summary>

     ```ts
     // complete runnable code with exact verified imports
     ```

     </details>
     ```
5. **`## Configuration & API Surface`:** Scannable Markdown table of every public symbol, subpath, option, type, default value, and purpose.
6. **`## Testing`:** Minimal visible snippet (e.g., `TestDeployment` / `provideTestDeployment`) + optional `<details>` full test file.
7. **`## Diagnostics & Common Pitfalls`:** Table mapping exact numeric `CDI_DIAGNOSTIC_CODES` (`96501`–`96527`) or runtime error codes, cause, and fix (noting 1-click IDE Quick Fixes where available).
8. **`## Under the Hood`:** Wrapped in `<details><summary>...</summary>` explaining compile-time codegen, transforms, tree-shaking, or scope internals.
9. **`## Related Guides`:** Bulleted relative cross-links.

### Template C — Hubs, TypeDoc Organization & Architecture Reference (`docs/README.md`, `docs/plugins.md`, `docs/typedoc.json`, `docs/architecture/*.md`)

1. YAML frontmatter (`title` + `description`), plain H1, 1–2 sentence lead, spaced unbolded top navigation/anchor strips, `---`.
2. Scannable catalog/comparison tables linking to every child guide/plugin.
3. `<details>` blocks for long architectural walkthroughs, generated-output previews, or multi-file extension examples.
4. **TypeDoc `projectDocuments` hygiene (`docs/typedoc.json`):** Register every deep guide (`docs/**/*.md`, `plugins/*/docs/guide.md`) and `../COMPARISON.md` cleanly without flat-mixing duplicate npm package/plugin `README.md` files or raw agent-kit `SKILL.md` paths alongside deep guides; preserve TypeDoc's folder-grouped `@sateen` API module tree (or nest related docs cleanly via TypeDoc frontmatter `children:` where helpful).

### Few-Shot Contrast (`Core Patterns`)

- **Bad (congested, jargon-heavy, wall of code):**
  > In enterprise IoC topologies, contextual lifecycle orchestration leverages polymorphic environmental injector bindings... *(followed by 45 lines of imports, two classes, router config, and component boilerplate inline)*
- **Good (OCPsoft simplicity, scannable + deep-dive on demand):**
  > Bind CDI bean lifecycles—including `@PostConstruct` and `@PreDestroy` cleanup—directly to Angular route activations. Generated `provideRouteScope()` in `.cdi/angular.ng.gen.ts` wires `Router` and `DestroyRef` automatically.
  > ```ts
  > @RouteScoped()
  > export class CheckoutWizardState {
  >   @PreDestroy()
  >   reset() { /* disposed automatically when leaving the route */ }
  > }
  > // In routes: { path: 'checkout', providers: [provideRouteScope()], ... }
  > ```
  > *(followed by `<details><summary>Full runnable example (...)</summary>...</details>`)*

---

## 5. Step-by-Step Code-to-Docs Audit Protocol

Execute these phases sequentially for every package, plugin, or guide you audit:

1. **Inventory Public Surface:** Read `package.json` (`exports`, `bin`, `peerDependencies`, `cdiExtension`) and every exported barrel (`src/index.ts` and all subpath entry files). List every public feature, decorator, helper, type, and option.
2. **Verify Generated & Runtime Contracts:** Check emitter/runtime/test files for exact generated names (`bootstrapAppContainer`, `createAppContainer`, `provideAppCdi`, `provideRouteScope`, `provideComponentScope`, `AsyncDisposable`) and exact diagnostic codes in `packages/cdi/src/codegen/ts-plugin/ide-diagnostics-session.ts`.
3. **Identify Drift & Missing Features:** Compare existing Markdown against your verified code inventory. Flag stale option names, outdated signatures, missing features, undocumented export subpaths, or missing container-boot steps.
4. **Author / Refactor to Template:** Rewrite or update each doc to strictly follow Template A, B, or C and the OCPsoft *"Simpler is better."* editorial bar.
5. **Self-Review Before Sign-Off:** Re-read the rendered structure top-to-bottom—verify above-the-fold clarity, ≤ 10-line focal snippets in `Core Patterns`, complete runnable `<details>` blocks, accurate imports, and zero over-complicated jargon.
6. **Run Automated Gates:** Execute `pnpm run docs:check`, `pnpm --dir docs run verify`, and `pnpm run verify`. Resolve every error or warning without suppressing checks.

---

## 6. Automated Build-Time Verification (`pnpm run docs:check`)

`scripts/check-docs-standards.mjs` (backed by `scripts/docs-check/markdown-parser.mjs`, `scripts/docs-check/export-symbol-resolver.mjs`, and `scripts/docs-check/agent-standards-checker.mjs`) enforces these 14 invariants automatically in CI (`check` and `verify`):

1. YAML frontmatter (`title` + `description`) on all TypeDoc guides (`docs/**/*.md`, `plugins/*/docs/guide.md`).
2. Above-the-fold navigation/anchor strip before the first `---` divider on package/plugin READMEs and guides.
3. Package/plugin `README.md` line cap (≤ 180 lines) and required headings (`## Install`, `## Quickstart`, `## Exported Subpaths`).
4. Zero orphan docs (every guide in `docs/` and `plugins/*/docs/` registered in `docs/typedoc.json`—directly, via glob, or via frontmatter `children:`—and linked from `docs/README.md` or `docs/plugins.md`).
5. Zero broken relative links and `#heading` anchors across all `.md` files (excluding `node_modules/`, `dist/`, `docs/site/`, `.local-artifacts-backup/`).
6. 100% coverage of every public `"exports"` subpath (omitting `./package.json`) across all 11 publishable `package.json` files.
7. Every `@sateen/*` import in Markdown fenced code blocks (`ts`, `typescript`, `tsx`, `js`, `javascript`, `mjs`, `mts`, `cjs`, `cts`) resolves to a real workspace package + declared export subpath.
8. Every `CDI_DIAGNOSTIC_CODES` entry (`96501`–`96527`) is documented in `docs/`.
9. `docs/llms.txt` lists all 11 publishable `@sateen/*` packages and all registered guide paths.
10. Every named symbol imported in `import [type] { A, type B as C } from '@sateen/<pkg>[/<subpath>]'` across fenced code blocks (`ts`, `typescript`, `tsx`, `js`, `javascript`, `mjs`, `mts`, `cjs`, `cts`) is genuinely exported by that workspace package subpath (verified recursively against built `dist/*.d.ts` with `src/*.ts` fallback).
11. Plugin `"sateenAgent"` manifest completeness: every publishable plugin under `plugins/*` declares `"sateenAgent": { "id", "rule", "migrate" }`, includes `"agent"` in `package.json` `"files"`, and both target files exist inside the plugin directory boundary.
12. Always-on rule line caps (anti-bloat gate): every `plugins/*/agent/rule.md` is **≤ 40 lines** and every core rule in `packages/agent-kit/rules/*.md` is **≤ 55 lines**.
13. Skill frontmatter & structure validation: every `SKILL.md` under `packages/agent-kit/skills/*/` and `.agents/skills/*/` carries valid YAML `name` and `description`, an H1 `# <name>` matching frontmatter `name`, ASCII-safe Title Case naming (no lowercase `and`, `or`, `for`, `of`, `in` as standalone words), and a `**CRITICAL NEGATIVE CONSTRAINTS:**` block.
14. Live agent-asset integrity across `packages/agent-kit/{rules,skills}/**/*.md`, `plugins/*/agent/*.md`, and `.agents/**/*.md`: every `@sateen/*` import and named symbol in fenced JS/TS blocks resolves against workspace exports, every referenced `965xx` diagnostic code exists in `CDI_DIAGNOSTIC_CODES`, and every relative Markdown link or explicit repo doc/reference path (`docs/...`, `plugins/.../docs/guide.md`, `./references/...`) resolves to a real file on disk.

Additionally, `pnpm --dir docs run build` and `pnpm --dir docs run verify` run `scripts/generate-llms-full.mjs` after TypeDoc to publish both `docs/site/llms.txt` and the concatenated full-guide bundle `docs/site/llms-full.txt` (gitignored under `docs/site/`).
