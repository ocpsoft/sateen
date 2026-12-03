---
title: Incremental Codegen, HMR & Monorepo Scale
group: Architecture & Reference
description: Understand Sateen's rootDir-aware .cdi/ chunked output, two-tier incremental AST cache, ~2 ms method-body HMR short-circuiting, and Turborepo/pnpm monorepo caching.
---

# Incremental Codegen, HMR & Monorepo Scale

`@sateen/cdi` keeps compile-time dependency injection instantaneous even in multi-thousand-file monorepos—emitting deterministic feature-folder chunks under `.cdi/` without scattering `.gen.ts` shadow files next to domain code or triggering redundant bundler rebuild loops.

[Chunked `.cdi/` Output](#1-rootdir-aware-cdi-modular-chunked-architecture) &nbsp;·&nbsp; [Two-Tier Cache](#2-two-tier-incremental-compiler-incrementalcontainercompiler) &nbsp;·&nbsp; [Bundler HMR](#3-native-hot-reloading-vite-esbuild-webpack) &nbsp;·&nbsp; [Monorepos](#4-turborepo--pnpm-monorepo-setup) &nbsp;·&nbsp; [Benchmarks](#5-enterprise-scale-benchmarks)

[Docs Hub](../README.md) &nbsp;·&nbsp; [CLI & Bundlers](../tooling/cli-and-bundlers.md) &nbsp;·&nbsp; [SPI & Extensions](./spi-and-extensions.md)

---

## 1. `rootDir`-Aware `.cdi/` Modular Chunked Architecture

Instead of emitting one monolithic barrel where editing a single bean invalidates every consumer, `@sateen/cdi` defaults to a **`rootDir`-aware `.cdi/` directory** (`<tsconfig.rootDir ?? commonAncestor(scan)>/.cdi`, typically `src/.cdi/`):

| Generated File | Responsibility |
| :--- | :--- |
| `<outputDir>/contracts.gen.ts` | `<Prefix>Externals`, `<Prefix>Overrides`, `<Prefix>Scope`, `create<Prefix>Scope`, and module tokens. |
| `<outputDir>/chunks/<feature>.gen.ts` | Deterministic per-directory bean resolvers marked `/* @__NO_SIDE_EFFECTS__ */` (`@Lazy()` beans emit `import type` + dynamic `await import(...)`). |
| `<outputDir>/slices/<slice>.slice.gen.ts` | `@ContainerRoot` / `entrypoints` slice facades importing only the chunks required by that slice. |
| `<outputDir>/index.gen.ts` | Public facade (`create<Prefix>Container`, `bootstrap<Prefix>Container`, and explicit named resolver exports—zero `export *` wildcards). |
| `<outputDir>/angular.ng.gen.ts` | Auto-colocated by `@sateen/plugin-angular` when directory mode is active. |

- **Per-Chunk Diffing & Orphan Pruning:** Changing a bean's dependencies in `src/billing/` rewrites **only** `src/.cdi/chunks/billing.gen.ts` (`result.writtenFiles`), leaving `contracts.gen.ts`, `index.gen.ts`, and sibling chunks untouched on disk. Deleting the last bean in a folder prunes its orphaned chunk while preserving sibling plugin files such as `angular.ng.gen.ts`.
- **Single-File Option:** Setting `output` to any path ending in `.ts` (for example `"output": "src/cdi-container.gen.ts"`) emits classic single-file mode.
- **Committed vs. `.gitignore`d Output:** Add `**/.cdi/` and `**/*.gen.ts` to `.gitignore` when generating via `sateen watch --initial` or bundler plugins, or commit `.cdi/` and enforce freshness in CI via `npx sateen check`.

## 2. Two-Tier Incremental Compiler (`IncrementalContainerCompiler`)

All codegen entrypoints (`generateContainer`, `checkContainerFreshness`, `watchContainer`, `sateen` CLI, `sateenPlugin`, `sateenEsbuildPlugin`, and `sateenWebpackPlugin`) run on `IncrementalContainerCompiler`:

1. **Tier 1 — Persistent On-Disk AST Summary Cache (`node_modules/.cache/sateen/ast-cache.json`):** Enabled by default (`cache: true`, customizable via `cacheFile`). Stores compact `SerializedParsedSourceFile` DI summaries keyed by canonical path and nanosecond `mtimeNs:ctimeNs:size:ino` stat stamps. Fresh CLI runs re-parse **0 unchanged `.ts` files**.
2. **Tier 2 — Stateful In-Memory HMR & SHA-1 Structural Short-Circuit:** `compileChangedFile(path)` re-parses only the single modified file (or evicts a deleted file in `O(1)`). Because `TsAstSourceParser` ignores imperative method bodies, editing business logic produces an identical SHA-1 structural signature and short-circuits **before** `BeanGraphBuilder` or code emission (`graphRebuilt: false, written: false`) in ~2 ms.

```ts
import { createIncrementalCompiler } from '@sateen/cdi/codegen';

const compiler = createIncrementalCompiler({ rootDir: process.cwd(), scan: ['src'] });
const initial = compiler.compile();
const update = compiler.compileChangedFile('src/billing/checkout-service.ts');
console.log(initial.diagnostics, update.diagnostics);
```

<details>
<summary>Walkthrough (cache schema invalidation & O(1) inverted candidate index)</summary>

- **Automatic Cache Self-Healing:** `IncrementalContainerCompiler` stamps every persisted cache with an internal `schemaVersion` and discards corrupt or outdated cache files automatically on the next pass.
- **Omitted `@Produces()` Return Types:** When a file contains a `@Produces()` member without an explicit return type annotation, the structural signature hashes both the serialized AST summary and raw source text so body edits that change inferred return types trigger `TypeCheckerFallbackResolver`.
- **Inverted Type Index (`CandidateTypeIndex`):** When a structural DI change does require rebuilding the graph, `BeanGraphBuilder` resolves interfaces, concrete classes, open generics, and externals via `O(1)` `SymbolId` hash buckets rather than linear class scans.

</details>

## 3. Native Hot Reloading (Vite, esbuild, Webpack)

Bundler plugins in `@sateen/cdi/bundler` keep a single `IncrementalContainerCompiler` instance alive across dev-server rebuilds and ignore `.gen.ts` / `outputDir` changes to prevent self-triggering loops:

```ts
// vite.config.ts
import { sateenPlugin } from '@sateen/cdi/bundler';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [sateenPlugin()]
});
```

<details>
<summary>Full examples (tsup/esbuild and Webpack 5 incremental watch hooks)</summary>

```ts
// tsup.config.ts
import { sateenEsbuildPlugin } from '@sateen/cdi/bundler';
import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  splitting: true,
  esbuildPlugins: [sateenEsbuildPlugin()]
});
```

```ts
// webpack.config.ts
import { sateenWebpackPlugin } from '@sateen/cdi/bundler';

export default {
  plugins: [sateenWebpackPlugin({ scan: ['src'] })]
};
```

</details>

## 4. Turborepo & `pnpm` Monorepo Setup

In multi-package `pnpm` + Turborepo workspaces, shared SPI libraries run `sateen build-spi` to emit `cdi-spi.json` upstream before downstream applications run `sateen generate` and `sateen check`. Exclude `src/.cdi/**` and `src/**/*.gen.ts` from `generate.inputs` so Turborepo caches codegen deterministically from domain sources.

```yaml
# pnpm-workspace.yaml
packages:
  - apps/*
  - packages/*
```

<details>
<summary>Full Turborepo pipeline (turbo.json)</summary>

```json
{
  "$schema": "https://turbo.build/schema.json",
  "tasks": {
    "build-spi": {
      "dependsOn": ["^build-spi"],
      "inputs": ["src/**/*.ts", "!src/**/*.test.ts", "tsconfig.json", "package.json"],
      "outputs": ["cdi-spi.json"]
    },
    "generate": {
      "dependsOn": ["^build-spi"],
      "inputs": [
        "src/**/*.ts",
        "!src/.cdi/**",
        "!src/**/*.gen.ts",
        "!src/**/*.test.ts",
        "cdi.services.json",
        "beans.json",
        "sateen.config.ts",
        "sateen.config.json",
        "tsconfig.json",
        "package.json"
      ],
      "outputs": ["src/.cdi/**"]
    },
    "check-cdi": {
      "dependsOn": ["^build-spi"],
      "inputs": [
        "src/**/*.ts",
        "!src/**/*.test.ts",
        "cdi.services.json",
        "beans.json",
        "sateen.config.ts",
        "sateen.config.json",
        "tsconfig.json",
        "package.json"
      ],
      "outputs": []
    },
    "build": {
      "dependsOn": ["generate", "^build"],
      "outputs": ["dist/**"]
    }
  }
}
```

</details>

## 5. Enterprise Scale Benchmarks

Measured on a multi-domain TCK fixture (**2,001 `.ts` files, 2,200 managed beans, 841 interfaces, 40 barrel modules**) exercising `@Singleton`, unannotated `@Dependent`, open generics, `@Primary`, `@Alternative`, `@Named`, `@Decorator`, `MethodInterceptor`, `@Produces`/`@Disposes`, `@Observes`, and `@Lazy` + `AsyncProvider`:

| Scenario | Pre-Optimization Baseline | Two-Tier Incremental Compiler | Speedup |
| :--- | ---: | ---: | ---: |
| **Cold Full Build** (0 cache, 2,001 files parsed + graph + emit) | `923.2 ms` | **`~220 ms`** (`0.11 ms`/file) | **4.2x** |
| **Warm CLI / Turborepo Build** (fresh process reading `ast-cache.json`) | `921.9 ms` | **`~54 ms`** (`0` AST re-parses) | **17.1x** |
| **In-Memory Full Scan No-Op** (`compiler.compile()`, 0 edits) | `921.9 ms` | **`~11.5 ms`** | **80x** |
| **HMR Add / Delete Bean** (`compileChangedFile`, graph + chunk updated) | `852.4 ms` | **`~35–39 ms`** | **22–24x** |
| **HMR Method-Body Edit** (`compileChangedFile`, signature short-circuit) | `852.4 ms` | **`~2.0 ms`** | **430x** |

## Related Guides

- [CLI, Bundlers & TypeScript 5/6/7 Compatibility](../tooling/cli-and-bundlers.md)
- [ServiceLoader, Cross-Package SPI & Build-Compatible Extensions](./spi-and-extensions.md)
- [ES Modules, Namespaces, `instanceof` & IDE Navigation](./modules-and-navigation.md)
