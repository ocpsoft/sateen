---
title: Quickstart
group: Getting Started
description: Install @sateen/cdi, generate a tree-shakable TypeScript DI container with zero config, set up @sateen/agent-kit and @sateen/mcp for AI-native workflows, wire bundlers and frameworks, and test with TestDeployment.
---

# Quickstart

Sateen (`@sateen/cdi`) compiles plain TypeScript interfaces and classes into a strongly-typed, zero-reflection DI container (`src/.cdi/index.gen.ts` + per-feature `chunks/*.gen.ts`). No `reflect-metadata`, no `ts-patch`, and no manual `InjectionToken` boilerplate are required.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../../packages/cdi/README.md) &nbsp;·&nbsp; [Docs Hub](../README.md) &nbsp;·&nbsp; [Plugins Hub](../plugins.md)

---

## Quickstart

### 1. Install

`@sateen/cdi` has zero runtime dependencies (`"sideEffects": false`). Bundled apps (Vite, Angular, React, Next.js, esbuild, tsup, Webpack) can even install it in `devDependencies` so the ~1 KB scope runtime is inlined and tree-shaken automatically.

```bash
pnpm add @sateen/cdi
pnpm add -D @sateen/test-harness typescript
```

### 2. Say Hello With `@Inject()` & `@Startup()`

Write a plain TypeScript class (no decorator or interface required—Sateen auto-wires it as `@Dependent`) and inject it into a `@Singleton() @Startup()` bean that runs automatically on boot:

```ts
// src/hello.ts
import { Inject, PostConstruct, Singleton, Startup } from '@sateen/cdi';

export class Greeter {
  public greet(name: string): string {
    return `Hello, ${name}! Welcome to Sateen.`;
  }
}

@Singleton()
@Startup()
export class HelloApp {
  @Inject()
  private readonly greeter!: Greeter;

  @PostConstruct()
  public sayHello(): void {
    console.log(this.greeter.greet('World'));
  }
}
```

*(Prefer constructor injection or no `!` assertions? Sateen also wires `constructor(private readonly greeter: Greeter)` automatically and supports `private readonly greeter: Greeter = inject()` — see [Injection & Member Fields](../core-cdi/injection.md).)*

### 3. Generate, Boot & Dispose

Run `npx sateen generate` to emit `src/.cdi/index.gen.ts` (and deterministic `chunks/*.gen.ts` modules), then boot and dispose the container with `await using`:

```ts
// src/main.ts
import { bootstrapAppContainer } from './.cdi/index.gen';

await using _app = await bootstrapAppContainer();
// -> "Hello, World! Welcome to Sateen." (HelloApp ran automatically via @Startup())
// Leaving the block awaits _app.dispose() and runs @PreDestroy hooks in reverse order.
```

You never have to pull beans out of the container manually for startup orchestration—though every exported bean is still available directly on the container (e.g. `app.helloApp`) when you need it. For browser bundles or edge workers that only need a single service, import its standalone `resolve*` function so bundlers drop every unreferenced bean:

```ts
import { createAppScope, resolveHelloApp } from './.cdi/index.gen';

await using scope = createAppScope();
const helloApp = resolveHelloApp(scope);
```

### 4. Grow Into Interfaces, Externals & Decorators

Once the minimal container is running, layer in runtime externals (`CdiExternals`), interface `@Decorator()` chains, and unannotated `@Dependent` helpers without changing your call sites:

```ts
// src/welcome-decorated.ts
import {
  type CdiExternals,
  Decorator,
  type Delegate,
  type Named,
  Primary,
  Priority,
  Singleton
} from '@sateen/cdi';

export interface AppExternals extends CdiExternals {
  readonly appName: Named<string, 'appName'>;
}

export interface EmailSender {
  send(recipient: string, message: string): string;
}

@Singleton()
@Primary()
export class SmtpEmailSender implements EmailSender {
  public send(recipient: string, message: string): string {
    return `email:${recipient}:${message}`;
  }
}

@Decorator()
@Priority(10)
export class LoggingEmailSender implements EmailSender {
  public constructor(private readonly delegate: Delegate<EmailSender>) {}

  public send(recipient: string, message: string): string {
    return `[sent] ${this.delegate.send(recipient, message)}`;
  }
}

// Unannotated concrete classes are auto-wired as @Dependent in default 'smart' mode
export class GreetingFormatter {
  public constructor(private readonly appName: Named<string, 'appName'>) {}

  public format(name: string): string {
    return `[${this.appName}] Welcome, ${name}!`;
  }
}
```

Then pass externals at boot with `await bootstrapAppContainer({ appName: 'Acme' })` (which also awaits any async `@PostConstruct()` hooks and `@Startup()` tasks).

### 5. Prime Your Coding Agent (`@sateen/agent-kit` & `@sateen/mcp`)

Sateen is designed around an AI-native development workflow from day one. Install `@sateen/agent-kit` and `@sateen/mcp` so your coding agent (Google Antigravity, Claude Code, Cursor, Codex, or Windsurf) follows OCPsoft *"Simpler is better."* proportionality gates, writes mock-free `TestDeployment` tests, and inspects the live DI graph without reading generated `.gen.ts` files:

```bash
pnpm add -D @sateen/agent-kit @sateen/mcp

# Scaffold .agents/rules, .agents/skills, installed plugin packs, and fenced AGENTS.md / CLAUDE.md blocks
npx sateen-agents init --agents-md --claude-md

# Verify rules & skills stay in sync with installed @sateen/* versions in CI
npx sateen-agents --check
```

What this gives your workspace automatically:
- **Proportionality-Gated Always-On Rules (≤ 55 lines):** Keeps pure logic as plain functions/`type`s, prevents speculative `Foo`/`FooImpl` pairs, and enforces stateful `@Alternative()` fakes instead of `vi.mock()` / `jest.mock()`.
- **Four Workflow Skills:** Greenfield feature design (`sateen-design-feature`), workspace setup (`sateen-setup`), Strangler-Fig refactoring (`sateen-phased-refactoring`), and Red/Green/Refactor testing (`sateen-tdd-test-deployment`).
- **Auto-Discovered Plugin Packs:** Automatically syncs co-located rules and migration playbooks for every installed `@sateen/plugin-*` (Angular, React, HTTP, Resilience, OTel, Web Workers).
- **Live Graph Telemetry (`@sateen/mcp`):** `sateen generate` automatically emits `node_modules/.cache/sateen/cdi-meta.json` so MCP tools can explain bindings, audit SOLID health, and simulate `@Lazy()` cut-points before editing code.

*(Using Google Antigravity? You can skip copying files entirely via `.agents/plugins.json` — see the [AI Agents & MCP](../tooling/ai-and-mcp.md) guide or Core Pattern #5 below.)*

#### Which entrypoint should I call?

| Entrypoint | Best For | Lifecycle & Tree-Shaking |
| :--- | :--- | :--- |
| **`await bootstrapAppContainer(externals?)`** | Default for most apps and servers | Awaits async `@PostConstruct()` hooks and `@Startup()` phases before returning the container facade. |
| **`createAppContainer(externals?)`** | Synchronous-only apps with zero async `@PostConstruct()` | Returns the container facade immediately without `await` (omitted when async init is required). |
| **`createAppScope(externals?)` + `resolve*()`** | Browser bundles, React (`<CdiScopeProvider>`), and edge workers | Maximum dead-code elimination: bundlers drop every unreferenced bean and resolver chunk. |

#### Compile-Time Pipeline

```text
  src/**/*.ts (plain interfaces, classes & beans.json)
        │
        ▼  sateen generate / bundler plugin / ts-plugin / @sateen/lsp
  ┌──────────────────────────────────────────────────────────┐
  │  AST Parser + Hybrid TypeChecker + Graph Validator       │
  │  (catches 96501–96527 at build time & on unsaved edits)  │
  └──────────────────────────────────────────────────────────┘
        │
        ▼  emits deterministic, side-effect-free TypeScript
  src/.cdi/
   ├── contracts.gen.ts      (externals, tokens, createAppScope)
   ├── chunks/*.gen.ts       (/* @__NO_SIDE_EFFECTS__ */ resolve*())
   ├── slices/*.slice.gen.ts (@ContainerRoot entrypoint slices)
   └── index.gen.ts          (bootstrapAppContainer / createAppContainer)
        │
        ▼  bundler (Vite / esbuild / Rollup / Webpack / tsc)
  Zero-reflection runtime (~1 KB lite scope + dynamic @Lazy() chunks)
```

---

## Core Patterns

### 1. Build System & Bundler Integration

Keep `src/.cdi/` synchronized automatically during dev HMR and production builds without running manual CLI commands. Bundler plugins reuse an in-memory incremental compiler session (~2 ms on method-body edits) and run an initial pre-compile pass on fresh checkouts.

```ts
// vite.config.ts
import { sateenPlugin } from '@sateen/cdi/bundler';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [sateenPlugin()]
});
```

<details>
<summary>Full runnable example (esbuild/tsup, Webpack 5, plain tsc &amp; Turborepo)</summary>

```ts
// tsup.config.ts
import { sateenEsbuildPlugin } from '@sateen/cdi/bundler';
import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  esbuildPlugins: [sateenEsbuildPlugin()]
});
```

```ts
// webpack.config.mjs
import { sateenWebpackPlugin } from '@sateen/cdi/bundler';

export default {
  plugins: [sateenWebpackPlugin()]
};
```

```json
// package.json (plain tsc / Node.js)
{
  "scripts": {
    "prebuild": "sateen generate",
    "build": "tsc",
    "dev": "sateen watch --initial",
    "check:cdi": "sateen check"
  }
}
```

```json
// turbo.json
{
  "tasks": {
    "generate": {
      "dependsOn": ["^build-spi"],
      "inputs": ["src/**/*.ts", "!src/.cdi/**", "!src/**/*.gen.ts", "tsconfig.json", "package.json"],
      "outputs": ["src/.cdi/**"]
    },
    "build": {
      "dependsOn": ["generate", "^build"],
      "outputs": ["dist/**"]
    }
  }
}
```

</details>

### 2. Live IDE Diagnostics (`ts-plugin` & `@sateen/lsp`)

Surface missing bindings, cycles, captive scopes, eager-on-lazy violations, and `TestDeployment` warnings as live red squiggles on unsaved editor buffers before running a build. Register `@sateen/cdi/ts-plugin` for TypeScript 5/6 (`tsserver`), or pair `@sateen/lsp` with `@typescript/typescript6` for TypeScript 7.0 (`tsgo`).

```json
// tsconfig.json
{
  "compilerOptions": {
    "plugins": [{ "name": "@sateen/cdi/ts-plugin" }]
  }
}
```

<details>
<summary>Full runnable example (TypeScript 7.0 tsgo + @sateen/lsp setup)</summary>

```bash
pnpm add @sateen/cdi
pnpm add -D @sateen/test-harness @sateen/lsp @typescript/typescript6
```

Configure your editor (VS Code, WebStorm, Neovim, Zed) to launch `npx sateen-lsp --stdio` as a companion TypeScript language server. See [IDE Diagnostics, `tsserver` Plugin & `@sateen/lsp`](../tooling/ide-and-lsp.md) for editor-specific config.

</details>

### 3. Framework & Server Runtime Bridges

Sateen ships first-class zero-boilerplate bridges for Angular, React, and Web Standards HTTP servers (Fetch, Hono, Fastify, Express). Each bridge wires framework lifecycles directly to `ContainerScope` creation and `@PreDestroy()` disposal.

```ts
// Angular app.config.ts
import type { ApplicationConfig } from '@angular/core';
import { provideAppCdi } from './.cdi/angular.ng.gen';

export const appConfig: ApplicationConfig = {
  providers: [provideAppCdi({ externals: () => ({ appName: 'AcmeNg' }) })]
};
```

<details>
<summary>Full runnable example (React Suspense provider &amp; Express request-scoped middleware)</summary>

```tsx
// React: <StrictMode>-safe scopes & <Suspense> lazy beans
import { CdiChildScope, CdiScopeProvider, useBean, useLazyBean } from '@sateen/plugin-react';
import { type ReactNode, Suspense, useMemo } from 'react';
import { createAppScope, resolvePdfExporterAsync } from './.cdi/index.gen';
import { WelcomeService } from './welcome';

export function CdiProvider({ children }: { readonly children: ReactNode }) {
  const scope = useMemo(() => createAppScope({ appName: 'AcmeWeb' }), []);
  return (
    <CdiScopeProvider scope={scope}>
      <CdiChildScope name="panel" externals={{ panelId: 'main' }}>
        <Suspense fallback={<p>Loading...</p>}>{children}</Suspense>
      </CdiChildScope>
    </CdiScopeProvider>
  );
}

export function WelcomeBanner() {
  const welcome = useBean(WelcomeService);
  const exporter = useLazyBean(resolvePdfExporterAsync);
  return <p>{welcome.onboard('ada@example.com', 'Ada')} — {exporter.format}</p>;
}
```

```ts
// Express: @RequestScoped() + CdiScopeExternals<'request'> + graceful shutdown
import { type CdiScopeExternals, type Named, RequestScoped } from '@sateen/cdi';
import {
  createExpressScopeMiddleware,
  registerGracefulShutdown,
  requireRequestScope
} from '@sateen/plugin-http';
import express from 'express';
import { bootstrapAppContainer, resolveWelcomeController } from './.cdi/index.gen';
import { WelcomeService } from './welcome';

export interface RequestInputs extends CdiScopeExternals<'request'> {
  readonly requestId: Named<string, 'requestId'>;
}

@RequestScoped()
export class WelcomeController {
  public constructor(
    private readonly welcomeService: WelcomeService,
    private readonly requestId: Named<string, 'requestId'>
  ) {}

  public onboard(email: string, name: string) {
    return { requestId: this.requestId, message: this.welcomeService.onboard(email, name) };
  }
}

const container = await bootstrapAppContainer({ appName: 'AcmeApi' });
registerGracefulShutdown(container);

const app = express();
app.use(express.json());
app.use(
  createExpressScopeMiddleware(container, {
    extractExternals: (req: express.Request) => ({
      requestId: req.header('x-request-id') ?? 'local'
    })
  })
);

app.post('/welcome', (req, res) => {
  const reqScope = requireRequestScope(req);
  res.json(resolveWelcomeController(reqScope).onboard(req.body.email, req.body.name));
});
```

</details>

### 4. Zero-Codegen Fluent Builder (`@sateen/cdi/builder`)

For small scripts, edge handlers, or incremental migrations without a codegen step, wire the exact same beans with `<2 KB` `CdiBuilder`. Missing dependencies fail TypeScript compilation via `UnsatisfiedDependenciesError<Missing>`.

```ts
import { defineContract } from '@sateen/cdi';
import { CdiBuilder } from '@sateen/cdi/builder';
import { type EmailSender, GreetingFormatter, SmtpEmailSender, WelcomeService } from './welcome';

const AppName = defineContract<string>('AppName');
const EmailSenderToken = defineContract<EmailSender>('EmailSender');

await using container = await CdiBuilder.create()
  .bindValue(AppName, 'AcmeScript')
  .bind(EmailSenderToken, SmtpEmailSender)
  .bindClass(GreetingFormatter, [AppName])
  .bindClass(WelcomeService, [GreetingFormatter, EmailSenderToken])
  .boot();
```

See [Zero-Codegen `CdiBuilder` & Dual-Mode `inject()`](./zero-codegen-builder.md) for `dep.*` modifiers, decorators, interceptors, and child scopes.

### 5. AI Agents, Agent Kit & MCP (`@sateen/agent-kit` & `@sateen/mcp`)

Pair `@sateen/agent-kit` (rules, skills, and dynamic `"sateenAgent"` plugin pack discovery) with `@sateen/mcp` (7 live graph, cut-point simulation, and SOLID-audit tools backed by auto-emitted `node_modules/.cache/sateen/cdi-meta.json`):

```bash
pnpm add -D @sateen/agent-kit @sateen/mcp
npx sateen-agents init --agents-md --claude-md
npx sateen-mcp --print-mcp-config
```

<details>
<summary>Full runnable example (Antigravity zero-copy plugin, Claude Code &amp; Cursor MCP configs + bundled skills)</summary>

::: code-group

```json [Google Antigravity (Zero-Copy Plugin)]
// .agents/plugins.json — loads rules, skills, and sateen-mcp directly from node_modules
{
  "entries": [
    { "path": "node_modules/@sateen" }
  ]
}
```

```json [Google Antigravity (MCP Only)]
// .agents/plugins/sateen/mcp_config.json or ~/.gemini/config/mcp_config.json
{
  "mcpServers": {
    "sateen-mcp": {
      "command": "npx",
      "args": ["sateen-mcp", "--allow-workspace-roots"]
    }
  }
}
```

```json [Claude Code & Cursor]
// .mcp.json (Claude Code) or .cursor/mcp.json (Cursor)
{
  "mcpServers": {
    "sateen-mcp": {
      "command": "npx",
      "args": ["sateen-mcp"]
    }
  }
}
```

:::

All four bundled skills in `@sateen/agent-kit`:
- [CDI - Greenfield Feature Design](../../packages/agent-kit/skills/sateen-design-feature/SKILL.md)
- [CDI - Project & Workspace Setup](../../packages/agent-kit/skills/sateen-setup/SKILL.md)
- [CDI - Phased Refactoring](../../packages/agent-kit/skills/sateen-phased-refactoring/SKILL.md)
- [CDI - Test-Driven `TestDeployment`](../../packages/agent-kit/skills/sateen-tdd-test-deployment/SKILL.md)

See [AI Agents & MCP](../tooling/ai-and-mcp.md) for CI freshness checks (`sateen-agents --check`), MCP tool arguments, and `@sateen/mcp/runtime`.

</details>

---

## Configuration & API Surface

No configuration file is required for standard `src/` + `tsconfig.json` projects. When customizing behavior, Sateen loads `beans.json` (with `"$schema": "@sateen/cdi/beans.schema.json"`) as a base and layers `sateen.config.ts` (`defineConfig`), `sateen.config.json`, `cdi.config.json`, or `package.json` `"cdi"` on top:

| Option | Type | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `scan` | `readonly string[]` | `['src']` | Source directories or `.ts` files scanned for beans, interfaces, interceptors, and externals. |
| `exclude` | `readonly string[]` | `undefined` | Glob patterns excluded from discovery before graph resolution. |
| `output` | `string` | `'<rootDir>/.cdi'` *(typically `src/.cdi`)* | Output directory (`tsconfig.rootDir` or common ancestor of `scan`) in chunked mode, or single `.gen.ts` file when ending in `.ts`. |
| `tsconfig` | `string` | `'tsconfig.json'` | `tsconfig.json` path used for `paths`, `rootDir`, and `Node16`/`NodeNext` detection. |
| `discoveryMode` | `'smart' \| 'all' \| 'annotated' \| 'none'` | `'smart'` | `'smart'` wires annotated beans to interfaces and auto-wires unannotated concrete classes by class type; `'all'` also binds unannotated classes to interfaces; `'annotated'` requires explicit decorators; `'none'` disables scanning. |
| `defaultUnannotatedScope` | `'dependent' \| 'singleton'` | `'dependent'` | Default scope assigned to auto-discovered unannotated concrete classes. |
| `containerPrefix` | `string` | `'App'` | Prefix for generated symbols (`createAppScope`, `createAppContainer`, `bootstrapAppContainer`). |
| `importExtension` | `'auto' \| 'none' \| '.js' \| '.ts'` | `'auto'` | Specifier extension style in generated imports. |
| `typeResolution` | `'syntactic' \| 'hybrid' \| 'typechecker'` | `'hybrid'` | `'hybrid'` lazily invokes `ts.TypeChecker` only for complex type aliases, utility types, or inferred `@Produces()`. |
| `profiles` | `readonly string[]` | `undefined` | Active `@Profile(...)` names; inactive beans are pruned before graph resolution. |
| `alternatives` | `readonly string[] \| { classes?, stereotypes? }` | `undefined` | Explicitly enabled `@Alternative()` classes and/or stereotypes. |
| `interceptors` / `decorators` | `readonly string[]` | `undefined` | Explicit enablement and outermost-to-innermost ordering for `MethodInterceptor` / `@Decorator` classes. |
| `entrypoints` | `Record<string, readonly string[]>` | `undefined` | Declarative scoped entrypoint slices merged with `@ContainerRoot(name?)`. |
| `roots` / `pruneUnreachable` | `readonly string[]` / `boolean` | `undefined` / `false` (`true` when `roots` set) | Prunes beans unreachable from configured roots, `@ContainerRoot`s, and observed event channels. |
| `emitChildScopes` | `boolean` | `false` (auto-enabled when custom scopes exist) | Forces `beginScope` / `runScope` emission even when zero custom scopes are declared. |
| `emitPluginRegistry` | `boolean` | `true` | Emits `registerPlugin` / `getPlugins` runtime plugin methods on the container facade. |
| `emitOverrides` | `boolean` | `true` | Emits `<Prefix>Overrides` types and `scope.overrides` checks inside resolvers. |
| `allowUnawaitedAsyncCreate` | `boolean` | `false` | Escape hatch emitting synchronous `create<Prefix>Container` even when eager beans have `async @PostConstruct()`. |
| `cache` / `cacheFile` | `boolean` / `string` | `true` / `'node_modules/.cache/sateen/ast-cache.json'` | Persistent incremental AST summary cache. |
| `plugins` | `CdiPluginConfigs` | `undefined` | Open module-augmented configuration map for `@sateen/plugin-*` extensions. |

---

## Testing

Assemble isolated in-container micro-deployments with `TestDeployment.setup(...)` and ambient `inject(...)` (`@sateen/test-harness`) — automatic per-test lifecycle teardown and zero mocks or spies required:

```ts
import { Alternative, inject } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { describe, expect, it } from 'vitest';
import { type EmailSender, LoggingEmailSender, WelcomeService } from './welcome';

@Alternative()
class MemoryEmailSender implements EmailSender {
  public readonly outbox: string[] = [];
  public send(recipient: string, message: string): string {
    this.outbox.push(`${recipient}:${message}`);
    return `memory:${recipient}:${message}`;
  }
}

describe('WelcomeService', () => {
  TestDeployment.setup({
    classes: [WelcomeService, LoggingEmailSender],
    alternatives: [MemoryEmailSender],
    externals: { appName: 'TestApp' }
  });

  it('wires real beans and decorators with a stateful test double', () => {
    const welcome = inject(WelcomeService);
    const email = inject(MemoryEmailSender);

    expect(welcome.onboard('ada@example.com', 'Ada')).toBe(
      '[sent] memory:ada@example.com:[TestApp] Welcome, Ada!'
    );
    expect(email.outbox).toEqual(['ada@example.com:[TestApp] Welcome, Ada!']);
  });
});
```

See [In-Container Testing with `TestDeployment`](../testing/test-deployment.md) for nested `describe()` alternative layering, single-test `TestDeployment.boot(...)`, event recording, and optional pure-interface `inject<EmailSender>()` test transforms.

---

## Diagnostics & Common Pitfalls

| Code | Error Constant | Cause & Fix |
| :--- | :--- | :--- |
| `96501` | `MISSING_BINDING` | No active bean or external satisfies an injected type. Add an implementation, bind it on `CdiExternals`, or mark the parameter optional (`?`). |
| `96502` | `AMBIGUOUS_BINDING` | Multiple unqualified beans implement the same interface. Disambiguate with `@Primary()`, `@Alternative()` + `@Priority(n)`, or `@Named(...)` / `@Qualifier(...)`. |
| `96503` | `CIRCULAR_DEPENDENCY` | Direct constructor/field dependency cycle (`A -> B -> A`). Break one edge with `Provider<T>` (`() => T`). |
| `96517` | `CONFIGURATION_ERROR` | Invalid `beans.json`, `sateen.config.*`, or empty decorator identifier. Check paths, `output`, and `entrypoints`. |

**`.gitignore` & `tsconfig.json` `"include"` tip:** You may either commit `src/.cdi/` and run `sateen check` in CI, or add `**/.cdi/` and `**/*.gen.ts` to `.gitignore` (bundlers and `sateen watch --initial` pre-generate on startup). Because TypeScript's `"include": ["src"]` skips dot-prefixed folders until explicitly imported, add `"src/.cdi/**/*.ts"` to `"include"` if isolated files rely on ambient module augmentations before importing `./.cdi/index.gen`.

---

## Under the Hood

<details>
<summary>How zero-config scanning, chunked .cdi/ emission, and tree-shaking work</summary>

1. **Zero-Config Discovery:** `WorkspaceFileScanner` scans `src/**/*.ts` (excluding `*.test.ts`, `*.spec.ts`, `*.mock.ts`, `*.d.ts`, `*.gen.ts`, and `.cdi/**`) and parses declarations via `TsAstSourceParser`, caching structural summaries in `node_modules/.cache/sateen/ast-cache.json`.
2. **Modular `.cdi/` Output:** By default, `OutputArtifactSynchronizer` emits `<tsconfig.rootDir ?? commonAncestor(scan)>/.cdi/` containing `contracts.gen.ts`, deterministic per-folder `chunks/*.gen.ts` (`/* @__NO_SIDE_EFFECTS__ */`), `slices/*.slice.gen.ts`, and `index.gen.ts`. Only modified chunks are written and stale chunk files are pruned so HMR rebuilds stay localized.
3. **Self-Shaking Runtime:** When a graph declares zero custom scopes, zero observers, zero `@Startup()` tasks, and zero dynamic plugins, generated code imports only `createLiteContainerScope` (~1 KB) — unused subsystems contribute **0 bytes** to production bundles.

</details>

---

## Related Guides

- [Feature Quickstart Cookbook](./feature-cookbook.md)
- [Zero-Codegen `CdiBuilder` & Dual-Mode `inject()`](./zero-codegen-builder.md)
- [Migrating to Sateen (Inversify, TSyringe, NestJS, Angular)](./migration.md)
- [In-Container Testing with `TestDeployment`](../testing/test-deployment.md)
- [CLI, Bundlers & TypeScript 5/6/7 (`tsgo`) Compatibility](../tooling/cli-and-bundlers.md)
- [IDE Diagnostics, `tsserver` Plugin & `@sateen/lsp`](../tooling/ide-and-lsp.md)
- [AI Agents, MCP Server & Agent Kit](../tooling/ai-and-mcp.md)
- [Official Plugins Hub](../plugins.md)
