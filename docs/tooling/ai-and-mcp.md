---
title: AI Agents, MCP Server & Agent Kit
group: Tooling & AI
description: Prime coding agents with proportionality-gated @sateen/agent-kit rules, greenfield design and TestDeployment skills, dynamic sateenAgent plugin discovery, auto-emitted cdi-meta.json, the 7-tool sateen-mcp server, and @sateen/mcp/runtime.
---

# AI Agents, MCP Server & Agent Kit

Give coding agents (Google Antigravity, Claude Code, Cursor, Codex, Windsurf) deterministic visibility into your dependency graph without burning context tokens on generated files or over-engineered boilerplate. `@sateen/agent-kit` ships proportionality-gated rules, four on-demand skills, and dynamic `"sateenAgent"` plugin discovery, while `@sateen/mcp` emits progressive-disclosure `cdi-meta.json`, exposes 7 graph/simulation MCP tools, and provides a bounded dev/production runtime probe.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README (`@sateen/mcp`)](../../packages/mcp/README.md) &nbsp;·&nbsp; [Package README (`@sateen/agent-kit`)](../../packages/agent-kit/README.md) &nbsp;·&nbsp; [Docs Hub](../README.md) &nbsp;·&nbsp; [`llms.txt`](../llms.txt)

---

## Quickstart

Install both packages as dev dependencies, scaffold rules and skills with `sateen-agents init`, and generate your `mcp_config.json`:

```bash
pnpm add -D @sateen/agent-kit @sateen/mcp

# 1. Install .agents/rules + .agents/skills (plus fenced AGENTS.md / CLAUDE.md blocks)
npx sateen-agents init --agents-md --claude-md

# 2. Emit node_modules/.cache/sateen/cdi-meta.json automatically on buildgen
npx sateen generate

# 3. Print ready-to-use mcp_config.json (for Antigravity, Claude Code, or Cursor)
npx sateen-mcp --print-mcp-config --allow-workspace-roots
```

If you also want live runtime telemetry (`@sateen/mcp/runtime`), install `@sateen/mcp` as a runtime dependency and wrap your container scope:

```ts
import { attachMcpRuntimeProbe } from '@sateen/mcp/runtime';
import { createAppScope, resolveCheckoutService } from './.cdi/index.gen';

const rawScope = createAppScope({ stripeSecret: process.env.STRIPE_SECRET ?? '' });
await using probe = await attachMcpRuntimeProbe(rawScope, {
  containerName: 'CheckoutApi',
  socketPath: '.cache/sateen-probe.sock'
});

await probe.scope.init();
const checkout = resolveCheckoutService(probe.scope);
await checkout.chargeOrder('ord-1', 2500);
await probe.scope.dispose();
```

## Core Patterns

### 1. Proportionality-Gated Rules, Skills & Dynamic `"sateenAgent"` Discovery (`@sateen/agent-kit`)

Instead of dumping thousands of lines of framework docs into every prompt—or pushing agents to over-abstract plain TypeScript—`@sateen/agent-kit` pairs lean always-on rules (≤ 55 lines each, enforcing OCPsoft *"Earn Your Abstraction"* proportionality gates) with four on-demand skills (`sateen-design-feature`, `sateen-setup`, `sateen-phased-refactoring`, `sateen-tdd-test-deployment`) and dynamic `"sateenAgent"` discovery across installed official and third-party plugins.

- **Always-on core rules (≤ 55 lines):** `sateen-solid-ioc.md` (plain functions/`type`s before beans, concrete classes before speculative `Foo`/`FooImpl` interfaces, closed `switch` before multi-binding, direct calls before events/AOP, `<= 5` ctor deps cohesion check without fake `*Deps` wrappers), `sateen-test-deployment.md` (direct tests for pure code; `TestDeployment` + stateful `@Alternative()` fakes for beans), and `AGENTS.md`.
- **On-demand skills:** `sateen-design-feature` (`CDI - Greenfield Feature Design`, featuring the 13-row Symptom → Capability decision table), `sateen-phased-refactoring` (mandatory Step 0 *"Do-Not-Touch"* triage + `references/migrate-pure-ts.md`), `sateen-setup`, and `sateen-tdd-test-deployment`.
- **Dynamic `"sateenAgent"` plugin packs:** `npx sateen-agents init` scans `dependencies`, `devDependencies`, and `peerDependencies` (including hoisted `node_modules` and pnpm symlinks) for `package.json#sateenAgent` (`{ id, rule, migrate }`), verifies paths inside each plugin boundary, and installs `.agents/rules/sateen-<id>.md` (≤ 40 lines) and `.agents/skills/sateen-phased-refactoring/references/migrate-<id>.md`.
- **Build-time agent-standards gate:** In the Sateen monorepo, `pnpm run docs:check` (`scripts/docs-check/agent-standards-checker.mjs`) automatically enforces plugin `"sateenAgent"` manifest completeness, rule line caps (≤ 40 plugin / ≤ 55 core), skill frontmatter/H1/Title Case/`**CRITICAL NEGATIVE CONSTRAINTS:**` structure, and live `@sateen/*` imports, named symbols, `965xx` diagnostic codes, and doc/reference paths across all agent assets.

```json
// Zero-copy Google Antigravity plugin discovery (.agents/plugins.json)
{
  "entries": [
    { "path": "node_modules/@sateen" }
  ]
}
```

<details>
<summary>Full runnable example (CLI scaffolder flags & programmatic installer API)</summary>

```bash
# Auto-discovers installed sateenAgent plugins (Angular, React, HTTP, Worker, Resilience, OTel, or third-party):
npx sateen-agents init

# Force-include or omit Angular rules (with built-in fallback if @sateen/plugin-angular is absent):
npx sateen-agents init --with-angular --agents-md --claude-md
npx sateen-agents init --no-angular --agents-md

# Print the bundled plugin.json directory for .agents/plugins.json:
npx sateen-agents print-plugin-path

# Verify freshness of core rules, skills, and discovered plugin packs in CI (exits 1 if stale):
npx sateen-agents --check
```

```ts
import {
  checkAgentKitFreshness,
  getAgentKitMcpConfigPath,
  getAgentKitPluginManifestPath,
  installAgentKit
} from '@sateen/agent-kit';

const installed = installAgentKit({
  rootDir: process.cwd(),
  agentsMdEnabled: true,
  claudeMdEnabled: true
});

const freshness = checkAgentKitFreshness({ rootDir: process.cwd() });
console.log(
  installed.writtenFiles,
  installed.discoveredPlugins,
  freshness.fresh,
  getAgentKitPluginManifestPath(),
  getAgentKitMcpConfigPath()
);
```

</details>

### 2. Self-Registering Buildgen Metadata (`cdi-meta.json`)

`@sateen/mcp` declares `"cdiExtension": "./dist/plugin.cjs"` in `package.json`. Whenever `@sateen/mcp` is installed in `dependencies`, `devDependencies`, or `peerDependencies`, `sateen generate`, `sateen watch`, and bundler plugins automatically emit `node_modules/.cache/sateen/cdi-meta.json` during the `validation` phase (`sateen check` runs with `readOnlyCheck: true` and skips disk writes).

```json
// sateen.config.json (optional overrides)
{
  "mcp": {
    "enabled": true,
    "metadataOutput": "node_modules/.cache/sateen/cdi-meta.json",
    "srpDependencyThreshold": 6
  }
}
```

<details>
<summary>Full runnable example (what cdi-meta.json captures & programmatic CdiGraphQueryService)</summary>

| Manifest Section | Verified Fields (`CdiLlmMetadataManifest`) |
| :--- | :--- |
| `summary` | `beanCount`, `exposedInterfaceCount`, `externalCount`, `sliceCount`, `asyncBoundaryCount`, `observerCount`, `startupBeanCount`, `hasEagerAsyncLifecycle`, `alerts` |
| `slices` | Per-slice `name`, `isRoot`, `beanCount`, `beans`, `exclusiveBeans`, `externals`, `exposedInterfaces`, `syncCreateAvailable`, `asyncBlockerChain` |
| `bindings` | Interface disambiguation ledger: `interfaceName`, `source`, `winner`, `reason` (`'alternative-priority' \| 'primary' \| 'sole-candidate'`), `shadowedCandidates`, `decorators`, `asyncOnly` |
| `beans` | Per-bean `id`, `name`, `source`, `origin`, `scope`, `qualifier`, `primary`, `alternative`, `priority`, `lazy`, `asyncOnly`, `exposedTypes`, `dependencies`, `dependents`, `interceptors`, `lifecycle`, `startup` |
| `cutPoints` | `activeAsyncBoundaries` (`isolatedAsyncBeans`, `sharedEagerBeans`), `leakedLazyBeans`, and `recommendedCutPoints` (`transitiveEagerSubtreeSize`, `directEagerConsumerCount`, `recommendation`) |
| `events` & `scopes` | Publisher-to-observer channel topology (`channelKey`, `publishers`, `observers`) and scope distribution (`usesAmbientClientProxy`) |
| `solidSignals` | `srpHighFanOutBeans`, `dipConcreteInjectionEdges`, `dependentRetentionRisks` |

```ts
import { CdiGraphQueryService } from '@sateen/mcp/plugin';

const query = new CdiGraphQueryService(process.cwd());
const overview = query.getOverview();
const binding = query.explainBinding('PaymentGateway');
```

</details>

### 3. Connecting MCP Clients (Antigravity, Claude Code & Cursor)

Register `sateen-mcp` under the globally namespaced `"sateen-mcp"` key so a single process serves all 7 graph and runtime tools over `stdio`. Pass `--allow-workspace-roots` for multi-workspace plugin bundles (Google Antigravity), or omit it for repository-confined setups (Claude Code `.mcp.json` / Cursor `.cursor/mcp.json`).

```json
{
  "mcpServers": {
    "sateen-mcp": {
      "command": "npx",
      "args": ["sateen-mcp", "--allow-workspace-roots"]
    }
  }
}
```

<details>
<summary>Full runnable example (Google Antigravity plugin layout, Claude Code & programmatic config)</summary>

- **Google Antigravity Workspace Plugin (`.agents/plugins/sateen/`):** Package `plugin.json`, `mcp_config.json`, `rules/AGENTS.md`, and `skills/*/SKILL.md` together, or point `.agents/plugins.json` at `node_modules/@sateen` to reuse `@sateen/agent-kit`'s bundled `plugin.json` + `mcp_config.json` with zero copied files. Toggle live in **Skills & Customizations** or `agy plugin enable sateen` / `agy plugin disable sateen`.
- **Google Antigravity Global Standalone (`~/.gemini/config/mcp_config.json`):** Add the `"sateen-mcp"` block with `--allow-workspace-roots` so any opened workspace can be queried via `projectDir`.
- **Claude Code (`.mcp.json`) & Cursor (`.cursor/mcp.json`):** Omit `--allow-workspace-roots` to confine `projectDir` strictly inside `--root` / `process.cwd()` (monorepo sub-packages like `"packages/billing"` stay allowed while `../` escapes throw `CdiSecurityError`).
- **Programmatic Manifest Generation:**

```ts
import { createMcpPluginConfig } from '@sateen/mcp/server';

const manifest = createMcpPluginConfig({
  allowWorkspaceRoots: true,
  socketPath: '.cache/sateen-probe.sock'
});
```

</details>

### 4. Non-Mutating Refactoring Simulations (`cdi_simulate_refactoring`)

Before moving a heavy subsystem behind `@Lazy()` or extracting a `@ContainerRoot` slice, agents can run `cdi_simulate_refactoring` in memory—verifying exact eager-bean savings or catching `EAGER_DEPENDENCY_ON_LAZY_BEAN` violations before editing a single file on disk.

```json
{
  "name": "cdi_simulate_refactoring",
  "arguments": {
    "markLazy": ["PdfInvoiceExporter"],
    "sliceRoots": ["EdgeCheckoutHandler"]
  }
}
```

### 5. Dev & Production Runtime Container Probe (`@sateen/mcp/runtime`)

Instrument a live `ContainerScope` with `attachMcpRuntimeProbe` (or synchronous `attachMcpRuntimeProbeSync`) to inspect cold-start bean latencies, open/disposed child scopes, event traces, and `@Dependent` leaks—locally or over a `0o600` Unix domain socket / Windows named pipe.

```ts
await using probe = await attachMcpRuntimeProbe(rawScope, {
  mode: process.env.CDI_PROBE === 'prod' ? 'production' : undefined,
  maxBufferEntries: 100,
  longLivedChildScopeThresholdMs: 30_000,
  socketPath: '.cache/sateen-probe.sock'
});
```

- **`'disabled'`** *(default when `NODE_ENV === 'production'` and `mode` is omitted)*: Zero-overhead passthrough (`probe.scope === rawScope`).
- **`'dev'`** *(default outside production)*: Full cold/warm resolution metrics, `@PostConstruct` timings, child scopes, events, registered plugins, and `externalKeys`.
- **`'production'`**: Strict opt-in hardened telemetry with `BoundedRingBuffer` (default `100` entries), `WeakMap`-backed `@Dependent` leak tracking, `externalsRedacted: true` (`externalKeys` omitted and event payloads never stored), and owner-only `0o600` socket permissions.

## Configuration & API Surface

### MCP Tools (`CDI_MCP_TOOL_DEFINITIONS`)

All 7 tools accept an optional `projectDir` argument for monorepo subdirectories or active workspace roots:

| Tool | Arguments | Purpose |
| :--- | :--- | :--- |
| `cdi_get_overview` | `{ slice?, projectDir? }` | Progressive-disclosure counts, alerts, `@ContainerRoot` slices, `async @PostConstruct` blocker chains, and scope distributions. |
| `cdi_explain_binding` | `{ target, projectDir? }` | Explains why an interface or bean resolves to a winner (`@Alternative`/`@Primary`/`@Priority`), shadowed candidates, `@Decorator` chains, and interceptors. |
| `cdi_trace_path` | `{ from, to, projectDir? }` | Shortest directed dependency chain between two beans across constructor, field, provider, collection, and `Instance<T>` edges. |
| `cdi_analyze_cut_points` | `{ projectDir? }` | Audits `@Lazy()` + `AsyncProvider<T>` chunk boundaries, flags leaked lazy beans, and ranks synchronous cut-point candidates. |
| `cdi_audit_solid_and_health` | `{ projectDir? }` | Runs an in-memory deployment check alongside `SRP`, `DIP`, and stateful-`@Dependent` SOLID signals. |
| `cdi_simulate_refactoring` | `{ markLazy?, vetoBeans?, sliceRoots?, projectDir? }` | Virtually applies `@Lazy()`, `@Vetoed()`, or hypothetical `@ContainerRoot` slices in memory without touching disk. |
| `cdi_runtime_inspect` | `{ socketPath?, projectDir? }` | Queries an attached `@sateen/mcp/runtime` probe (in-process or over local IPC) for warm beans, cold latencies, child scopes, events, and leaks. |

### CLI Binaries & Options

| Binary | Commands & Flags |
| :--- | :--- |
| `npx sateen-agents` (`@sateen/agent-kit/cli`) | `init` *(default)*, `check`, `print-plugin-path`, `--check`, `--with-angular`, `--no-angular`, `--agents-md`, `--claude-md`, `--root <dir>`, `-h` / `--help` |
| `npx sateen-mcp` (`@sateen/mcp/cli`) | `--root <dir>`, `--socket <path>`, `--allow-workspace-roots`, `--print-mcp-config`, `-h` / `--help`, `-v` / `--version` |

### Runtime Probe Options (`RuntimeProbeOptionsWithThreshold`)

| Option | Type | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `mode` | `'disabled' \| 'dev' \| 'production'` | `'disabled'` in prod, `'dev'` otherwise | Telemetry depth and redaction policy. |
| `containerName` | `string` | `'AppContainer'` | Diagnostic label reported in snapshots. |
| `maxBufferEntries` | `number` | `100` *(min `1`)* | Bounded ring buffer capacity for events and disposed scopes. |
| `longLivedChildScopeThresholdMs` | `number` | `30000` | Threshold in ms flagging stuck child scopes in `leakReport`. |
| `socketPath` / `rootDir` | `string` | `undefined` | Optional local Unix socket / named pipe path and boundary root. |

## Testing

Verify agent-kit freshness in CI alongside container freshness, and inspect live `TestDeployment` scopes in process with `attachMcpRuntimeProbeSync`:

```ts
import { checkAgentKitFreshness } from '@sateen/agent-kit';
import { attachMcpRuntimeProbeSync } from '@sateen/mcp/runtime';
import { TestDeployment } from '@sateen/test-harness';
import { expect, it } from 'vitest';

it('verifies agent rules are current and captures runtime scope metrics', async () => {
  expect(checkAgentKitFreshness({ rootDir: process.cwd() }).fresh).toBe(true);

  await using deployment = await TestDeployment.create().addClasses(CheckoutService).boot();
  const probe = attachMcpRuntimeProbeSync(deployment.scope!, { mode: 'dev' });
  expect(probe.snapshot().mode).toBe('dev');
  await probe.close();
});
```

## Diagnostics & Common Pitfalls

| Error / Behavior | Cause | Fix |
| :--- | :--- | :--- |
| `CdiSecurityError` on `metadataOutput` or `projectDir` | Path traverses outside `rootDir` (or `socketPath` uses `tcp://` / `http://`). | Keep paths inside `rootDir` (or launch `sateen-mcp` with `--allow-workspace-roots` for multi-workspace agents) and use local filesystem sockets only. |
| `sateen-agents --check` exits `1` | `.agents/rules`, `.agents/skills`, or fenced `<!-- sateen:begin -->` blocks drifted after upgrading `@sateen/agent-kit`. | Run `npx sateen-agents init` (with `--agents-md` / `--claude-md` if used) and commit the updates. |
| `cdi-meta.json` not written during `sateen check` | Expected behavior: `sateen check` passes `readOnlyCheck: true` so CI verification never mutates disk. | Run `npx sateen generate` to write or refresh `node_modules/.cache/sateen/cdi-meta.json`. |
| `externalKeys` is `undefined` in `cdi_runtime_inspect` | Probe is running in `'production'` mode (`externalsRedacted: true`). | Expected security redaction; use `'dev'` mode locally when inspecting external property key names. |

## Under the Hood

<details>
<summary>Auto-discovery via cdiExtension, bounded ring buffers & path guards</summary>

1. **Zero-Config Extension Discovery:** `ExtensionPipelineRunner.autoDiscoverInstalledExtensions` checks `dependencies`, `devDependencies`, and `peerDependencies` for `package.json#cdiExtension`, loading `createAutoDiscoveredCdiExtension` from `@sateen/mcp/plugin` automatically.
2. **Zero-Retention Leak Tracking:** `ContainerRuntimeProbe` tracks live `@Dependent` instances using a `WeakMap` and bounded `BoundedRingBuffer` queues so instrumentation memory stays `O(maxBufferEntries)` regardless of uptime.
3. **Strict Path & IPC Hardening:** `resolveSafeWorkspacePath` and `resolveSafeSocketPath` reject symlink escapes, `../` traversals, and non-local network URLs (`tcp://`, `http://`) with `CdiSecurityError`, and create Unix sockets with `0o600` permissions.

</details>

## Related Guides

- [In-Container Testing with `TestDeployment`](../testing/test-deployment.md)
- [IDE Diagnostics, `tsserver` Plugin & `@sateen/lsp`](./ide-and-lsp.md)
- [Plugins & Authoring Extensions](../plugins.md)
- [Skill: Greenfield Feature Design](../../packages/agent-kit/skills/sateen-design-feature/SKILL.md)
- [Skill: Project & Workspace Setup](../../packages/agent-kit/skills/sateen-setup/SKILL.md)
- [Skill: Phased Refactoring](../../packages/agent-kit/skills/sateen-phased-refactoring/SKILL.md)
- [Skill: Test-Driven `TestDeployment`](../../packages/agent-kit/skills/sateen-tdd-test-deployment/SKILL.md)
