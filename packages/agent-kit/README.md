# @sateen/agent-kit

Proportionality-gated SOLID + JSR-365 CDI rules, progressive-disclosure design, refactoring, and `TestDeployment` TDD skills, dynamic `"sateenAgent"` plugin discovery, a zero-copy Google Antigravity plugin bundle (`plugin.json` + `mcp_config.json`), and an idempotent multi-agent CLI installer (`npx sateen-agents`).

[Full Guide](../../docs/tooling/ai-and-mcp.md) &nbsp;·&nbsp; [Docs Hub](../../docs/README.md) &nbsp;·&nbsp; [Plugins Hub](../../docs/plugins.md) &nbsp;·&nbsp; [Apache-2.0](./LICENSE)

---

## Install

```bash
pnpm add -D @sateen/agent-kit @sateen/mcp
```

## Quickstart

Scaffold modular `.agents/rules/` and `.agents/skills/` into your repository—automatically discovering installed official and third-party `"sateenAgent"` plugins—and enforce freshness in CI with `--check`:

```bash
# Install core rules, skills, installed plugin packs, and fenced AGENTS.md / CLAUDE.md blocks
npx sateen-agents init --agents-md --claude-md

# Verify installed rules, skills, and plugin packs match your installed versions in CI
npx sateen-agents --check
```

Or use zero-copy Google Antigravity plugin discovery by committing `.agents/plugins.json`:

```json
{
  "entries": [
    { "path": "node_modules/@sateen" }
  ]
}
```

## What's Included

- **Proportionality-Gated Always-On Rules (`rules/`, ≤ 55 lines each):** Ships `sateen-solid-ioc.md` ("Earn Your Abstraction" gates + `<= 5` ctor deps anti-gaming guardrail), `sateen-test-deployment.md` (direct pure-function testing + runner-agnostic `TestDeployment` with stateful `@Alternative()` fakes), and `AGENTS.md` ([Core Patterns](../../docs/tooling/ai-and-mcp.md#core-patterns)).
- **Dynamic `"sateenAgent"` Plugin Discovery:** Scans installed `dependencies`, `devDependencies`, and `peerDependencies` for `package.json#sateenAgent` (`{ id, rule, migrate }`), validates paths inside each plugin boundary, and installs `.agents/rules/sateen-<id>.md` (≤ 40 lines) and `.agents/skills/sateen-phased-refactoring/references/migrate-<id>.md` for official (`@sateen/plugin-*`) and third-party plugins ([Plugins & Extensions](../../docs/plugins.md#seam-6-coding-agent-assets-sateenagent)).
- **Four On-Demand Skills (`skills/`):** Bundles `sateen-design-feature` (greenfield workflow + 13-row Symptom → Capability router), `sateen-setup`, `sateen-phased-refactoring` (Step 0 "Do-Not-Touch" triage + `references/migrate-pure-ts.md`), and `sateen-tdd-test-deployment` ([Core Patterns](../../docs/tooling/ai-and-mcp.md#core-patterns)).
- **Zero-Copy Antigravity Plugin Bundle:** Includes root `plugin.json` and `mcp_config.json` launching `npx sateen-mcp --allow-workspace-roots` ([Quickstart](../../docs/tooling/ai-and-mcp.md#quickstart)).
- **Non-Destructive Fenced Sync (`FencedDocUpdater`):** Updates only `<!-- sateen:begin --> ... <!-- sateen:end -->` blocks inside `AGENTS.md` and `CLAUDE.md`, preserving team-authored rules ([Configuration & API Surface](../../docs/tooling/ai-and-mcp.md#configuration--api-surface)).
- **CI Freshness Gate (`sateen-agents check`):** Detects drifted rules, skills, or plugin packs without writing to disk and exits `1` on mismatch ([Testing](../../docs/tooling/ai-and-mcp.md#testing)).

## Exported Subpaths

| Subpath | Purpose |
| :--- | :--- |
| `@sateen/agent-kit` (`.`) | Programmatic installer (`AgentKitInstaller`, `installAgentKit`, `checkAgentKitFreshness`), `"sateenAgent"` plugin discovery (`PackageJsonProjectDetector`), bundled asset provider, fenced Markdown updater, and plugin manifest path helpers. |
| `@sateen/agent-kit/cli` | CLI entrypoint (`runAgentKitCli`, `AgentKitCliLogger`; bin: `sateen-agents`) supporting `init`, `check`, `print-plugin-path`, `--check`, `--with-angular`, `--no-angular`, `--agents-md`, `--claude-md`, and `--root <dir>`. |

## Documentation

- [AI Agents, MCP Server & Agent Kit Guide](../../docs/tooling/ai-and-mcp.md)
- [Docs Hub](../../docs/README.md) · [Plugins Hub](../../docs/plugins.md) · [License (Apache-2.0)](./LICENSE)
