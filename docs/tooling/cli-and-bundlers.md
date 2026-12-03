---
title: CLI, Bundlers & TypeScript 5/6/7 Compatibility
group: Tooling & AI
description: Configure the sateen CLI, sateen.config.ts, Vite/Rollup/esbuild/Webpack bundler plugins, --erasableSyntaxOnly JSDoc syntax, and TypeScript 7.0 (tsgo).
---

# CLI, Bundlers & TypeScript 5/6/7 Compatibility

`@sateen/cdi` never patches TypeScript (`ts-patch`) and never needs `emitDecoratorMetadata` or `reflect-metadata`. Because generated `.cdi/*.gen.ts` modules are plain, strict TypeScript, they work identically across TypeScript 5.x, 6.x, native TypeScript 7.0 (`tsgo`), Node.js native type stripping (`--erasableSyntaxOnly`), and every major bundler.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../../packages/cdi/README.md) &nbsp;·&nbsp; [Docs Hub](../README.md) &nbsp;·&nbsp; [Plugins Hub](../plugins.md)

---

## Quickstart

Run `npx sateen generate` to emit your validated container under `src/.cdi/`, wire `sateenPlugin()` into Vite (or `sateenEsbuildPlugin()` / `sateenWebpackPlugin()`), and boot + dispose the generated container:

```bash
# Generate src/.cdi/ (default) or watch incrementally during development
npx sateen generate
npx sateen watch --initial

# Enforce freshness in CI without mutating disk (exits 1 if stale)
npx sateen check
```

```ts
// vite.config.ts
import { sateenPlugin } from '@sateen/cdi/bundler';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [sateenPlugin()]
});
```

```ts
// src/main.ts
import { bootstrapAppContainer } from './.cdi/index.gen';

await using app = await bootstrapAppContainer();
await app.checkoutService.chargeOrder('ord-1', 4900);
```

## Core Patterns

### 1. Typed Project Configuration (`sateen.config.ts` & `beans.json`)

Sateen works zero-config out of the box (scanning `src/` and emitting `src/.cdi/`). When you need custom scan roots, `@Profile` activation, `roots` pruning, or plugin config, layer `sateen.config.ts` (with `defineConfig`) or `sateen.config.json` on top of optional `beans.json`.

```ts
import { defineConfig } from '@sateen/cdi/codegen';

export default defineConfig({
  scan: ['src'],
  roots: ['CheckoutController'],
  pruneUnreachable: true,
  profiles: ['prod']
});
```

<details>
<summary>Full runnable example (configuration precedence & beans.json deployment descriptor)</summary>

`loadProjectConfig(cwd, overrides)` resolves configuration in deterministic order:
1. Base `beans.json` deployment descriptor (if present)
2. First matching config file: `sateen.config.ts` -> `sateen.config.json` -> `cdi.config.json` -> `package.json#cdi`
3. Explicit CLI flags (`--output`) or programmatic overrides

```json
// beans.json
{
  "$schema": "./node_modules/@sateen/cdi/beans.schema.json",
  "discoveryMode": "smart",
  "profiles": ["prod"],
  "alternatives": ["StripeGateway"],
  "exclude": ["src/legacy/**"]
}
```

```ts
// sateen.config.ts
import { defineConfig } from '@sateen/cdi/codegen';

export default defineConfig({
  scan: ['src'],
  output: 'src/.cdi',
  containerPrefix: 'App',
  emitPluginRegistry: false,
  roots: ['CheckoutController'],
  pruneUnreachable: true
});
```

</details>

### 2. Bundler Plugins (`Vite`, `Rollup`, `esbuild`, `tsup`, `Webpack 5`)

Every bundler adapter in `@sateen/cdi/bundler` maintains a stateful `IncrementalContainerCompiler` session so method-body edits short-circuit in ~2 ms without touching `.cdi/` on disk, while structural DI edits rewrite only the affected feature chunk.

```ts
// tsup.config.ts (esbuild / tsup)
import { sateenEsbuildPlugin } from '@sateen/cdi/bundler';
import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  splitting: true,
  esbuildPlugins: [sateenEsbuildPlugin()]
});
```

<details>
<summary>Full runnable example (Webpack 5 & Angular CLI / Jest / Vitest integration)</summary>

```ts
// webpack.config.ts
import { sateenWebpackPlugin } from '@sateen/cdi/bundler';

export default {
  plugins: [
    sateenWebpackPlugin(
      { scan: ['src'] },
      {
        onRebuild(result) {
          if (result.written) {
            console.log(`Updated ${result.outputPath} (${result.beanCount} beans)`);
          }
        }
      }
    )
  ]
};
```

```ts
// vitest.config.ts (Angular + Vitest)
import { sateenAngularVitePlugin } from '@sateen/plugin-angular/vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [sateenAngularVitePlugin()]
});
```

```ts
// jest.config.ts (Angular + Jest)
import { withCdiJestConfig } from '@sateen/plugin-angular/jest';

export default withCdiJestConfig({
  preset: 'jest-preset-angular'
});
```

</details>

### 3. TypeScript 7.0 (`tsgo`) Compatibility

Because TypeScript `7.0.x` ships the native Go compiler (`tsgo`) without a JS programmatic `createSourceFile` / `createProgram` API, `@sateen/cdi` loads no `typescript` dependency at import time and resolves the JS AST API lazily via `resolveJsTypeScriptApi` (`tsModule` -> `'typescript'` -> `'@typescript/typescript6'`). Install `@typescript/typescript6` alongside `@sateen/lsp` on `tsgo` workspaces:

```bash
pnpm add -D @typescript/typescript6 @sateen/lsp
```

- `JsoncTsConfigResolver` parses JSONC `tsconfig.json` (`extends`, `${configDir}`, `references`, `paths`, `baseUrl`, `moduleResolution`, `rootDir`) with zero `typescript` dependency.
- `TsModuleConfigTranspiler` evaluates `sateen.config.ts` via `ts.transpileModule` when present, falling back automatically to Node.js `node:module` `stripTypeScriptTypes`.

### 4. Zero-Decorator `--erasableSyntaxOnly` (Node.js Native Type Stripping)

Projects running under Node 22.6+/24 native type stripping or TypeScript `--erasableSyntaxOnly` can replace every decorator with its 1:1 JSDoc tag (`/** @singleton */`, `/** @primary */`, `/** @lazy */`, `/** @postConstruct */`, `/** @observes */`, etc.), requiring zero runtime imports in domain files.

```ts
import type { Named } from '@sateen/cdi';

/** @singleton @primary */
export class SmtpSender implements EmailSender {
  public constructor(private readonly host: Named<string, 'smtpHost'>) {}
  public send(to: string, body: string): void { /* ... */ }
}
```

<details>
<summary>Full runnable example (--erasableSyntaxOnly domain module + generated boot)</summary>

```ts
import type { Named } from '@sateen/cdi';

export interface EmailSender {
  send(to: string, subject: string): void;
}

/**
 * @singleton
 * @primary
 */
export class SmtpSender implements EmailSender {
  public send(to: string, subject: string): void {
    console.log(`Sending "${subject}" to ${to}`);
  }
}

/**
 * @singleton
 */
export class NotificationService {
  private readonly sender: EmailSender;
  private readonly fromAddress: Named<string, 'senderEmail'>;

  public constructor(sender: EmailSender, fromAddress: Named<string, 'senderEmail'>) {
    this.sender = sender;
    this.fromAddress = fromAddress;
  }

  public notify(to: string, subject: string): void {
    this.sender.send(to, `[${this.fromAddress}] ${subject}`);
  }
}
```

</details>

### 5. Self-Shaking Bundles, `roots` Pruning & `.gitignore` Workflows

Every publishable `@sateen/*` package sets `"sideEffects": false`, and default `.cdi/` directory emission partitions bean resolvers into `/* @__NO_SIDE_EFFECTS__ */` feature chunks with explicit named re-exports (`zero export *`). When a container has zero event observers, zero custom child scopes, and `emitPluginRegistry: false`, codegen switches to `createLiteContainerScope`, dropping the event bus, plugin registry, and `AsyncLocalStorage` adapter to `0` bytes.

```json
// .gitignore (optional generated-on-build workflow)
**/.cdi/
**/*.gen.ts
```

*(Note: TypeScript's default `"include": ["src"]` skips dot-prefixed directories unless imported explicitly via `'./.cdi/index.gen'`; add `"src/.cdi/**/*.ts"` to `"include"` if relying on standalone ambient `declare module` augmentations before importing the generated bridge.)*

## Configuration & API Surface

### `sateen` CLI Commands (`@sateen/cdi/cli`)

| Command | Flags | Behavior |
| :--- | :--- | :--- |
| `npx sateen generate` *(default)* | `--output <path>` | Incrementally scans configured paths, validates the CDI graph, and writes `.cdi/*.gen.ts` (or a single `.gen.ts` file when `--output` ends in `.ts`). |
| `npx sateen check` | `--output <path>` | Verifies all generated files match freshly compiled output byte-for-byte without mutating disk; exits `1` if stale or orphaned. |
| `npx sateen watch` | `--initial`, `--output <path>` | Runs an initial incremental compile, logs `[sateen] Ready and watching (...)`, and rebuilds affected chunks on `.ts` edits. |
| `npx sateen build-spi` | `--output <path>` | Compiles a library or plugin package's `cdi-spi.json` manifest (including multi-subpath `package.json` `"exports"` summaries). |

### Bundler & Compiler Matrix

| Tool / Flag | Integration / Support |
| :--- | :--- |
| **Vite & Rollup** | `sateenPlugin(config?, { transform? })` from `@sateen/cdi/bundler` (`sateenAngularVitePlugin()` from `@sateen/plugin-angular/vite` for Angular/Vitest). |
| **esbuild & tsup** | `sateenEsbuildPlugin(config?)` from `@sateen/cdi/bundler`. |
| **Webpack 5** | `sateenWebpackPlugin(config?, { name?, onRebuild? })` from `@sateen/cdi/bundler`. |
| **Angular CLI & Nx** | `@sateen/plugin-angular:application`, `:browser`, and `:dev-server` builders (plus `applyCdiToWebpackConfig` / `createAngularCdiEsbuildPlugin` from `@sateen/plugin-angular/builders`). |
| **Jest (`ts-jest` / `jest-preset-angular`)** | `withCdiJestConfig(...)` or `astTransformers.before: ['@sateen/plugin-angular/jest']`. |
| **TC39 Stage 3 & Legacy Decorators** | Full dual-mode support (`experimentalDecorators: false` and `true`). |
| **`verbatimModuleSyntax` & `noImplicitOverride`** | Full support: strict `import type` separation and explicit `public override` on generated interceptor subclasses. |
| **`moduleResolution: "Node16" \| "NodeNext"`** | Full support: `importExtension: 'auto'` appends `.js` specifiers automatically. |

### Key `CdiConfig` Options (`@sateen/cdi/codegen`)

| Option | Type | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `scan` | `readonly string[]` | `['src']` | Directories or `.ts` files to scan. |
| `output` | `string` | `<tsconfig.rootDir ?? commonAncestor(scan)>/.cdi` *(typically `src/.cdi`)* | Directory path for chunked emission, or `.ts` path for single-file emission. |
| `containerPrefix` | `string` | `'App'` | Symbol prefix (`createAppContainer`, `bootstrapAppContainer`, `createAppScope`). |
| `discoveryMode` | `'smart' \| 'annotated' \| 'all' \| 'none'` | `'smart'` | Controls unannotated class discovery. |
| `defaultUnannotatedScope` | `'dependent' \| 'singleton'` | `'dependent'` | Scope assigned to auto-discovered unannotated classes. |
| `importExtension` | `'auto' \| 'none' \| '.js' \| '.ts'` | `'auto'` | Relative specifier suffix policy in generated modules. |
| `typeResolution` | `'syntactic' \| 'hybrid' \| 'typechecker'` | `'hybrid'` | Semantic `ts.TypeChecker` fallback mode. |
| `roots` / `pruneUnreachable` | `readonly string[]` / `boolean` | `undefined` / `true` when `roots` set | Prunes beans unreachable from roots, `@ContainerRoot` slices, and observed event channels. |
| `emitPluginRegistry` / `emitOverrides` / `emitChildScopes` | `boolean` | `true` / `true` / `false` | Controls optional runtime facade methods (`createLiteContainerScope` activates when unused). |
| `cache` / `cacheFile` | `boolean` / `string` | `true` / `'node_modules/.cache/sateen/ast-cache.json'` | Persistent incremental AST summary cache. |

## Testing

Verify generated containers stay fresh in CI and test programmatic CLI/compiler behavior against temporary workspaces with zero mocks:

```ts
import { runCli } from '@sateen/cdi/cli';
import { expect, it } from 'vitest';

it('verifies generated container freshness without writing to disk', async () => {
  const logs: string[] = [];
  const exitCode = await runCli(['check'], process.cwd(), {
    info: msg => logs.push(msg),
    error: msg => logs.push(msg)
  });
  expect(exitCode).toBe(0);
});
```

## Diagnostics & Common Pitfalls

| Code / Failure | Cause | Fix |
| :--- | :--- | :--- |
| `96517` (`CONFIGURATION_ERROR`) | Invalid `sateen.config.*`, missing SPI manifest, or invalid `beans.json` entry. | Verify `scan`, `output`, `spiPackages`, and `beans.json` against `@sateen/cdi/beans.schema.json`. |
| `CdiSecurityError` | A configured `output`, `scan`, or `cacheFile` path traverses outside `rootDir`. | Keep all configured paths inside `rootDir`. |
| `sateen check` exits `1` | Generated `.cdi/*.gen.ts` files are missing, stale, or contain orphaned chunks. | Run `npx sateen generate` locally or wire a bundler plugin before CI verification. |
| `tsc` skips `src/.cdi/` ambient types | TypeScript's implicit `"include": ["src"]` ignores dot-prefixed directories until imported. | Import `'./.cdi/index.gen'` explicitly or add `"src/.cdi/**/*.ts"` to `tsconfig.json` `"include"`. |

## Under the Hood

<details>
<summary>Segregated TypeScript loader, adaptive lite scope & bundler HMR hooks</summary>

1. **Zero Import-Time `typescript` Coupling:** `@sateen/cdi` isolates `JsoncTsConfigResolver`, `TsModuleConfigTranspiler`, and `resolveJsTypeScriptApi` so lightweight config inspection and runtime container code never pull `typescript` into application bundles.
2. **Adaptive Runtime Kernel:** `TreeShakableCodeEmitter` inspects `graph.observers`, `graph.customScopes`, and `emitPluginRegistry`. When none are needed, it emits `createLiteContainerScope` instead of `createContainerScope`, allowing `esbuild`, Rollup, and Vite to eliminate unused runtime modules completely.
3. **Self-Loop Prevention in Watchers & Bundlers:** `sateenPlugin`, `sateenWebpackPlugin`, and `watchContainer` filter out `compiler.outputPath`, `*.gen.ts`, and paths inside `compiler.outputDir` so writing updated chunks never triggers infinite rebuild loops.

</details>

## Related Guides

- [Incremental Codegen, HMR & Monorepos](../architecture/incremental-codegen.md)
- [IDE Diagnostics, `tsserver` Plugin & `@sateen/lsp`](./ide-and-lsp.md)
- [Cross-Package SPI & Extensions](../architecture/spi-and-extensions.md)
- [Quickstart & Zero-Config Setup](../getting-started/quickstart.md)
