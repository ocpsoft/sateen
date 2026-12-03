# Contributing to Sateen

Thank you for your interest in contributing to **Sateen** (`@sateen/cdi`), an OCPsoft open-source project.

## Development Setup

Requirements: **Node.js >= 20** and **pnpm 10+**.

```bash
pnpm install
pnpm run build
pnpm run verify
```

## Repository Layout

- `packages/cdi` — `@sateen/cdi` core runtime, AOT codegen, bundler plugins, CLI, and `tsserver` plugin
- `packages/test-harness` — `@sateen/test-harness` TestDeployment micro-deployment test harness
- `packages/lsp` — `@sateen/lsp` Language Server Protocol companion server
- `packages/mcp` — `@sateen/mcp` buildgen metadata, runtime probe, and MCP server
- `packages/agent-kit` — `@sateen/agent-kit` SOLID + JSR-365 rules, skills, and CLI scaffolder
- `plugins/*` — Official integrations (`angular`, `http`, `otel`, `react`, `resilience`, `worker`)
- `examples/*` — Reference applications
- `spec-tck` — JSR-365 Specification Technology Compatibility Kit (**100% coverage gate**)
- `docs` — Guides and TypeDoc reference builder

## Quality Gates

All pull requests must pass `pnpm run verify`, which enforces:

1. **Apache-2.0 SPDX license headers** on all handwritten `.ts`, `.tsx`, and `.mjs` files (`pnpm run license:fix` adds headers automatically).
2. **Biome** formatting and linting (`pnpm run check:fix`).
3. **Strict TypeScript type checking** (`pnpm run check-types`).
4. **100% V8 statement, branch, function, and line coverage** across core packages and plugins.
5. **Zero TypeDoc warnings** (`treatWarningsAsErrors: true`).

## Commit & Pull Request Convention

Pull requests are **squash-merged** onto `main`, and PR titles are validated in CI against [Conventional Commits](https://www.conventionalcommits.org/):

```text
<type>(<optional-scope>): <short imperative summary>
```

- **Allowed types:** `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert` (append `!` before `:` for breaking changes).
- **Recommended scopes:** Any lowercase kebab-case scope (or comma-separated scopes like `feat(cdi,mcp): ...`). Common scopes in this workspace include `cdi`, `test-harness`, `lsp`, `mcp`, `agent-kit`, `angular`, `http`, `otel`, `react`, `resilience`, `worker`, `tck`, `docs`, `example`.
- **Optional local hook:** Enable local commit-message validation with:

```bash
git config core.hooksPath .githooks
```

## Licensing & Contributor License Agreement (CLA)

Sateen is licensed under the [Apache License, Version 2.0](./LICENSE).

First-time external contributors are asked to sign the [Sateen Individual Contributor License Agreement (CLA)](./CLA.md) before their pull request can be merged. When you open your first PR, the CLA workflow will prompt you to reply once with:

```text
I have read the CLA Document and I hereby sign the CLA
```

You retain copyright ownership of your contributions and only need to sign once.
