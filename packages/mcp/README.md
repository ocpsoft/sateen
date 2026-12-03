# @sateen/mcp

Self-registering buildgen metadata plugin (`cdi-meta.json`), bounded dev/production runtime telemetry probe, and zero-dependency Model Context Protocol (MCP) server for `@sateen/cdi`.

[Full Guide](../../docs/tooling/ai-and-mcp.md) &nbsp;·&nbsp; [Docs Hub](../../docs/README.md) &nbsp;·&nbsp; [Plugins Hub](../../docs/plugins.md) &nbsp;·&nbsp; [Apache-2.0](./LICENSE)

---

## Install

```bash
# Dev-only buildgen metadata + local MCP server (zero production footprint)
pnpm add -D @sateen/mcp

# Or as a runtime dependency when using @sateen/mcp/runtime telemetry
pnpm add @sateen/mcp
```

## Quickstart

Once installed, `sateen generate` automatically emits `node_modules/.cache/sateen/cdi-meta.json` via `"cdiExtension": "./dist/plugin.cjs"`. Print a ready-to-use `mcp_config.json` for Google Antigravity, Claude Code, or Cursor:

```bash
npx sateen-mcp --print-mcp-config --allow-workspace-roots
```

Optionally attach the bounded runtime probe to inspect warm singletons, cold-start latencies, child scopes, and `@Dependent` leaks over a local `0o600` socket:

```ts
import { attachMcpRuntimeProbe } from '@sateen/mcp/runtime';
import { createAppScope, resolveCheckoutService } from './.cdi/index.gen';

const rawScope = createAppScope({ stripeSecret: process.env.STRIPE_SECRET ?? '' });

await using probe = await attachMcpRuntimeProbe(rawScope, {
  mode: process.env.CDI_PROBE === 'prod' ? 'production' : undefined,
  containerName: 'CheckoutApi',
  socketPath: '.cache/sateen-probe.sock'
});

await probe.scope.init();
const checkout = resolveCheckoutService(probe.scope);
await checkout.submitOrder('ord-42');
await probe.scope.dispose();
```

## What's Included

- **Auto-Discovered Buildgen Metadata (`@sateen/mcp/plugin`):** Emits progressive-disclosure `cdi-meta.json` with bean graphs, `@ContainerRoot` slices, `async @PostConstruct` blocker chains, disambiguation ledgers, `@Startup()` summaries, and SOLID signals ([Core Patterns](../../docs/tooling/ai-and-mcp.md#core-patterns)).
- **7 Deterministic MCP Tools (`sateen-mcp`):** `cdi_get_overview`, `cdi_explain_binding`, `cdi_trace_path`, `cdi_analyze_cut_points`, `cdi_audit_solid_and_health`, `cdi_simulate_refactoring`, and `cdi_runtime_inspect` ([Configuration & API Surface](../../docs/tooling/ai-and-mcp.md#configuration--api-surface)).
- **Non-Mutating Refactoring Simulator:** Test marking classes `@Lazy()`, vetoing beans, or extracting `@ContainerRoot` slices in memory before touching disk ([Core Patterns](../../docs/tooling/ai-and-mcp.md#core-patterns)).
- **Safe Dev & Production Runtime Probe (`@sateen/mcp/runtime`):** Fixed-capacity `BoundedRingBuffer` (default `100` entries), `WeakMap`-backed `@Dependent` leak tracking, and automatic `externalKeys` redaction in `'production'` mode ([Core Patterns](../../docs/tooling/ai-and-mcp.md#core-patterns)).
- **Multi-Workspace & Agent Plugin Support:** Pass `projectDir` per tool call and `--allow-workspace-roots` for toggleable Antigravity `.agents/plugins/` bundles ([Quickstart](../../docs/tooling/ai-and-mcp.md#quickstart)).

## Exported Subpaths

| Subpath | Exports | Purpose |
| :--- | :--- | :--- |
| `@sateen/mcp` (`.`) | `MetadataManifestBuilder`, `CdiGraphQueryService`, `InMemoryRefactoringSimulator`, `CdiMcpServer`, `attachMcpRuntimeProbe`, `runMcpCli`, all metadata & runtime models | Unified barrel exporting buildgen metadata, graph analysis, runtime probe, MCP server, and CLI APIs. |
| `@sateen/mcp/plugin` | `McpMetadataBuildExtension`, `createMcpMetadataExtension`, `createAutoDiscoveredCdiExtension`, `MetadataManifestBuilder`, `CdiGraphQueryService`, `InMemoryRefactoringSimulator` | Auto-discovered `CdiExtension` (`package.json#cdiExtension`) and programmatic graph query/simulation services. |
| `@sateen/mcp/runtime` | `attachMcpRuntimeProbe`, `attachMcpRuntimeProbeSync`, `queryRuntimeProbeSocket`, `BoundedRingBuffer` | Lightweight runtime container instrumentation and local Unix socket / named-pipe IPC client. |
| `@sateen/mcp/server` | `CdiMcpServer`, `createCdiMcpServer`, `createMcpPluginConfig`, `CDI_MCP_TOOL_DEFINITIONS` | Zero-dependency JSON-RPC 2.0 MCP stream server and `mcp_config.json` generator. |
| `@sateen/mcp/cli` | `runMcpCli`, `McpCliIo` (bin: `sateen-mcp`) | Standard `stdio` MCP binary supporting `--root`, `--socket`, `--allow-workspace-roots`, `--print-mcp-config`, `--help`, and `--version`. |

## Documentation

- [AI Agents, MCP Server & Agent Kit Guide](../../docs/tooling/ai-and-mcp.md)
- [Docs Hub](../../docs/README.md) · [Plugins Hub](../../docs/plugins.md) · [License (Apache-2.0)](./LICENSE)
