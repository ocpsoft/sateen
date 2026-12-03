# @sateen/lsp

Zero-dependency Language Server Protocol (LSP 3.17) companion server for `@sateen/cdi`. Delivers live unsaved bean-graph diagnostics (`96501`–`96527`), `TestDeployment` test squiggles, and 1-click Quick Fixes alongside TypeScript 7 (`tsgo`), WebStorm, VS Code, Neovim, and Zed.

[Full Guide](../../docs/tooling/ide-and-lsp.md) &nbsp;·&nbsp; [Docs Hub](../../docs/README.md) &nbsp;·&nbsp; [Plugins Hub](../../docs/plugins.md) &nbsp;·&nbsp; [Apache-2.0](./LICENSE)

---

## Install

```bash
pnpm add -D @sateen/lsp
```

On TypeScript 7.0 (`tsgo`) workspaces where `typescript` ships without a JS programmatic AST API, also install `@typescript/typescript6`:

```bash
pnpm add -D @typescript/typescript6
```

## Quickstart

Launch the stdio companion server from any LSP-capable editor (for example Neovim 0.11+):

```lua
vim.lsp.config('sateen', {
  cmd = { 'npx', 'sateen-lsp', '--stdio' },
  filetypes = { 'typescript' },
  root_markers = { 'sateen.config.ts', 'sateen.config.json', 'beans.json', 'tsconfig.json' },
})
vim.lsp.enable('sateen')
```

Or embed the server programmatically over any Node.js `Readable` / `Writable` transport:

```ts
import { createCdiLspServer } from '@sateen/lsp/server';

const server = createCdiLspServer({
  rootDir: process.cwd(),
  debounceMs: 120
});

const connection = server.connectStreams(process.stdin, process.stdout);
// On shutdown:
connection.close();
```

## What's Included

- **Zero `tsserver` Dependency:** Speaks standard LSP 3.17 `Content-Length` JSON-RPC 2.0 framing directly over `stdio` so it runs cleanly beside TypeScript 7 (`tsgo`) ([Core Patterns](../../docs/tooling/ide-and-lsp.md#core-patterns)).
- **Unsaved Buffer & Cross-File Invalidation:** Applies incremental UTF-16 `textDocument/didChange` edits in memory and pushes updated `publishDiagnostics` across all open workspace and `.test.ts` / `.spec.ts` tabs ([Core Patterns](../../docs/tooling/ide-and-lsp.md#core-patterns)).
- **Complete `96501`–`96527` Diagnostics:** Surfaces missing/ambiguous bindings, cycles, captive scopes, `@Lazy()` leaks, `@Startup()` errors, `Throws<T, E>` checks, and dimmed `TestDeployment` unused-binding warnings ([Diagnostics & Common Pitfalls](../../docs/tooling/ide-and-lsp.md#diagnostics--common-pitfalls)).
- **1-Click Quick Fixes (`textDocument/codeAction`):** Rewrites sync `inject()` on `@Lazy()` beans to `injectLazy` / `injectLazySignal` (`96523`), converts Angular constructor interfaces to field `inject()` (`96524`), adds `@Lazy()` to deferred `@Startup()` beans (`96525`), and removes/moves/implements unused `TestDeployment` bindings (`96527`) ([Diagnostics & Common Pitfalls](../../docs/tooling/ide-and-lsp.md#diagnostics--common-pitfalls)).
- **Automatic Config Reload:** Watches `beans.json`, `sateen.config.*`, `tsconfig.json`, and `angular.json` via `workspace/didChangeWatchedFiles` ([Configuration & API Surface](../../docs/tooling/ide-and-lsp.md#configuration--api-surface)).

## Exported Subpaths

| Subpath | Exports | Purpose |
| :--- | :--- | :--- |
| `@sateen/lsp` (`.`) | `CdiLspServer`, `createCdiLspServer`, `LspWorkspaceCoordinator`, `LspFramingTransport`, `LspDocumentStore`, `LspOffsetConverter`, `runLspCli`, LSP 3.17 protocol types | Unified barrel exporting the LSP server, transport, document store, offset converter, CLI runner, and TypeScript protocol models. |
| `@sateen/lsp/server` | `CdiLspServer`, `createCdiLspServer`, `LspWorkspaceCoordinator`, `LspFramingTransport`, `DEFAULT_MAX_LSP_FRAME_BYTES`, `LspDocumentStore`, `LspOffsetConverter`, URI helpers | Embeddable LSP 3.17 server and framing/document primitives without CLI entrypoint overhead. |
| `@sateen/lsp/cli` | `runLspCli`, `LspCliOptions` (bin: `sateen-lsp`) | Standard `stdio` CLI runner supporting `--stdio`, `--root <dir>`, `--help`, and `--version`. |

## Documentation

- [IDE Diagnostics, `tsserver` Plugin & `@sateen/lsp`](../../docs/tooling/ide-and-lsp.md)
- [Docs Hub](../../docs/README.md) · [Plugins Hub](../../docs/plugins.md) · [License (Apache-2.0)](./LICENSE)
