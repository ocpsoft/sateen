---
name: CDI - Project & Workspace Setup
description: Guides setup of @sateen/cdi, @sateen/lsp, official @sateen/plugin-* packages, @sateen/test-harness, @sateen/mcp, and @sateen/agent-kit with dynamic sateenAgent plugin rule discovery across standalone apps and monorepos.
---

# CDI - Project & Workspace Setup

Act as a Senior JSR-365 (CDI 2.0) TypeScript Infrastructure Engineer. Configure `@sateen` proportionally to workspace size—preferring the simplest setup that fits—and consult installed `node_modules/@sateen/*/README.md` files and `.d.ts` definitions as the authoritative reference.

**CRITICAL NEGATIVE CONSTRAINTS:**
- Do NOT invent or guess `@sateen` CLI flags, `beans.json` / `sateen.config.json` fields, bundler hooks, or decorator signatures from memory—read installed `node_modules/@sateen/*/README.md` and `.d.ts` exports first.
- Do NOT install `@sateen/mcp` or scaffold `.mcp.json` / `mcp_config.json` / `.agents/` files silently—confirm the user's preferred optional tooling tier first.
- In Google Antigravity, NEVER hand-edit `~/.gemini/config/config.json`; instruct the user to toggle plugins in **Skills & Customizations** or via `agy plugin enable <dir>`.
- Do NOT hand-edit generated `.cdi/*.gen.ts` or `*.gen.ts` files (`src/.cdi/index.gen.ts`, `src/.cdi/angular.ng.gen.ts`, `cdi-*.worker.gen.ts`) or introduce `reflect-metadata` or `ts-patch`.

## 1. Inspect Target Workspace & Choose Proportional Tier

1. Inspect `package.json`, `tsconfig.json`, bundler/test configs (`vite.config.ts`, `vitest.config.ts`, `jest.config.ts`, `tsup.config.ts`, `webpack.config.js`, `angular.json`), and monorepo config (`pnpm-workspace.yaml`, `turbo.json`, `nx.json`).
2. **Proportionality Check**:
   - For small standalone scripts or tiny CLIs that do not need build-time codegen or IDE graph diagnostics, consider zero-codegen `CdiBuilder` (`@sateen/cdi/builder`, see `docs/getting-started/zero-codegen-builder.md`).
   - For applications, libraries, and multi-module services, install `@sateen/cdi` and `@sateen/test-harness` plus ONLY the official `@sateen/plugin-*` packages matching actual workspace dependencies:
     - `@angular/core` -> `@sateen/plugin-angular`
     - `react` -> `@sateen/plugin-react`
     - Fetch / Hono / Fastify / Express -> `@sateen/plugin-http`
     - Resilience / OpenTelemetry / Web Workers -> `@sateen/plugin-resilience`, `@sateen/plugin-otel`, `@sateen/plugin-worker`
3. For shared domain/SPI libraries in a monorepo, verify `package.json` `"exports"` so `sateen build-spi` emits multi-subpath `cdi-spi.json` manifests (or add `beans.json`).

## 2. Confirm Optional Agentic, IDE & Git Choices With the User

Ask the user to confirm:
1. **Optional Agentic & MCP Tier**:
   - **Full Agentic Suite (`@sateen/agent-kit` + `@sateen/mcp` in `devDependencies`) — Recommended**: Auto-emits `cdi-meta.json`, enables SOLID/cut-point MCP tools (`sateen-mcp --allow-workspace-roots`), and installs core rules, skills (`sateen-design-feature`, `sateen-setup`, `sateen-phased-refactoring`, `sateen-tdd-test-deployment`), plus any installed plugins' `"sateenAgent"` rules and migration playbooks via `npx sateen-agents init`.
   - **MCP Server Only (`@sateen/mcp` in `devDependencies`)**: Emits `cdi-meta.json` and configures `.mcp.json` (`npx sateen-mcp --print-mcp-config`).
   - **Dev + Runtime Probe (`@sateen/mcp` as runtime dependency)**: Wires `attachMcpRuntimeProbe` / `attachMcpRuntimeProbeSync` with `'production'` redaction.
   - **Core `@sateen` Only**: Installs `@sateen/cdi` + `@sateen/test-harness` (+ applicable plugins) without MCP or agent-kit.
2. **Live IDE Diagnostics**:
   - **TypeScript 5.x / 6.x (`tsserver`)**: Add `{ "name": "@sateen/cdi/ts-plugin" }` to `tsconfig.json` `compilerOptions.plugins`.
   - **TypeScript 7.0 (`tsgo`)**: Install `@sateen/lsp` + `@typescript/typescript6` in `devDependencies` and configure `npx sateen-lsp --stdio` in WebStorm, VS Code, Neovim, or Zed (see `docs/tooling/ide-and-lsp.md`).
3. **Output Mode & Git Strategy**:
   - Default `output` emits a `rootDir`-aware modular directory (`src/.cdi/index.gen.ts`, `contracts.gen.ts`, `chunks/*.gen.ts`, `slices/*.slice.gen.ts`); setting `output` to a `.ts` file emits a single file.
   - Confirm whether generated `.cdi/` / `*.gen.ts` files are committed to Git (verified via `sateen check`) or `.gitignore`d and generated on build/watch.

## 3. Configure Buildgen, Plugins & Agent Tooling

1. Install the confirmed packages with the workspace's package manager (`pnpm`, `npm`, or `yarn`).
2. Add `"cdi:generate": "sateen generate"`, `"cdi:check": "sateen check"`, and `"cdi:watch": "sateen watch --initial"` scripts (plus `"cdi:spi": "sateen build-spi"` in SPI packages), or register `sateenPlugin`, `sateenEsbuildPlugin`, or `sateenWebpackPlugin` from `@sateen/cdi/bundler` (see `docs/tooling/cli-and-bundlers.md`).
3. Follow each installed plugin's co-located `node_modules/@sateen/plugin-*/README.md` (and `docs/plugins.md`) to wire framework builders, providers, and test transforms. When the user wants zero-token pure-interface/generic `inject<Interface>()` inside `*.test.ts` / `*.spec.ts` files, also register `sateenTestPlugin()` from `@sateen/test-harness/vite` in `vitest.config.ts` or `@sateen/test-harness/jest` in `jest.config.ts`.
4. If `@sateen/agent-kit` was selected, either register `"node_modules/@sateen"` in `.agents/plugins.json` (Antigravity zero-copy) or run `npx sateen-agents init` (adding `--agents-md` / `--claude-md` when requested). `npx sateen-agents init` automatically discovers installed official and third-party plugins declaring `"sateenAgent"` in their `package.json`, syncing `.agents/rules/sateen-<id>.md` and `.agents/skills/sateen-phased-refactoring/references/migrate-<id>.md`. Add `sateen-agents --check` to CI to detect drift.

## 4. Verify End-to-End

1. Run `npx sateen generate` (and `npx sateen check` when generated files are committed) followed by `tsc --noEmit`.
2. When `@sateen/mcp` is installed, run `cdi_get_overview` and `cdi_audit_solid_and_health`.
3. Run a minimal `TestDeployment.setup({ classes: [...], alternatives: [...] })` + ambient `inject(...)` behavioral smoke test (plus framework plugin test harness when applicable) and confirm `npx sateen-agents --check` passes.
