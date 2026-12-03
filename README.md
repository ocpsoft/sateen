<p>
  <img alt="Sateen" src="./docs/assets/sateen-logo.svg" height="60" />
</p>

# Sateen (`@sateen/cdi`)

An [OCPsoft](https://ocpsoft.org) open-source, compile-time, type-safe Contexts & Dependency Injection (JSR-365 / Jakarta CDI) container for TypeScript—with zero `reflect-metadata`, zero string/symbol tokens for interfaces, and 100% tree-shakable output across TypeScript 5, 6, and native TypeScript 7 (`tsgo`).

[Documentation Hub](./docs/README.md) &nbsp;·&nbsp; [Migration Guide](./docs/getting-started/migration.md) &nbsp;·&nbsp; [Official Plugins](./docs/plugins.md) &nbsp;·&nbsp; [Commerce Example](./examples/commerce/README.md) &nbsp;·&nbsp; [Comparison](./COMPARISON.md) &nbsp;·&nbsp; [`llms.txt`](./docs/llms.txt) &nbsp;·&nbsp; [Apache-2.0](./LICENSE)

> [!NOTE]
> **Pre-release (`0.1.0`):** Sateen is currently in active pre-release dogfooding and has not yet been published to public npm. To try it today, clone this repository and run `pnpm install && pnpm run build` (or publish locally via `pnpm run registry:start`).

---

## 60-Second Quickstart

### 1. Install

```bash
pnpm add @sateen/cdi
pnpm add -D @sateen/test-harness
```

### 2. Write plain TypeScript interfaces and beans (zero tokens)

```ts
import { ApplicationScoped } from '@sateen/cdi';

export interface PaymentGateway {
  charge(amountCents: number): Promise<string>;
}

@ApplicationScoped()
export class StripeGateway implements PaymentGateway {
  public async charge(amountCents: number): Promise<string> {
    return `stripe_tx_${amountCents}`;
  }
}

@ApplicationScoped()
export class CheckoutService {
  public constructor(private readonly gateway: PaymentGateway) {}

  public checkout(amountCents: number): Promise<string> {
    return this.gateway.charge(amountCents);
  }
}
```

### 3. Generate, boot & dispose

```bash
npx sateen generate
```

```ts
import { createAppContainer } from './.cdi/index.gen';

await using app = createAppContainer();
const txId = await app.checkoutService.checkout(4900);
```

Use `createAppContainer()` for synchronous containers, or `await bootstrapAppContainer()` when beans use async `@PostConstruct()` hooks or `@Startup()` tasks (see [Quickstart](./docs/getting-started/quickstart.md#which-entrypoint-should-i-call)).

### 4. Test real wiring without mocks (`TestDeployment`)

```ts
import { TestDeployment } from '@sateen/test-harness';

class FakeGateway implements PaymentGateway {
  public async charge(amountCents: number): Promise<string> {
    return `fake_${amountCents}`;
  }
}

await using deployment = await TestDeployment.create()
  .addClasses(CheckoutService, StripeGateway)
  .addAlternatives(FakeGateway)
  .boot();

const tx = await deployment.get(CheckoutService).checkout(1200); // "fake_1200"
```

> **Want zero codegen?** Use [`CdiBuilder` (`@sateen/cdi/builder`)](./docs/getting-started/zero-codegen-builder.md) (<2 KB, browser-safe) for compile-time-verified runtime wiring without a build step.
> **Migrating an existing app or exploring a full example?** See the [Migration Guide (Inversify, TSyringe, NestJS, Angular)](./docs/getting-started/migration.md) and the runnable [Commerce Checkout Reference App](./examples/commerce/README.md).

---

## Core Capabilities

- **Zero-Boilerplate JSR-365 CDI:** Pure `interface` and open-generic injection (`Repository<User>`), `@ApplicationScoped` / `@RequestScoped` / custom scopes, `@Produces` / `@Disposes`, `@Qualifier` / `@Named` / `@MapKey`, `@Alternative` + `@Priority`, `@Decorator`, `MethodInterceptor` (`intercept` + `aroundConstruct`), `@Startup()`, and typed `@Observes` / `@ObservesAsync` events ([Docs Hub](./docs/README.md)).
- **100% Tree-Shakable & Code-Split:** Modular `src/.cdi/` chunks marked `/* @__NO_SIDE_EFFECTS__ */`, adaptive `createLiteContainerScope`, opt-in `roots` pruning, and automatic dynamic `await import(...)` chunk splitting for `@Lazy()` beans ([Lazy & Code-Splitting](./docs/core-cdi/lazy-and-code-splitting.md)).
- **Live Unsaved IDE Diagnostics (`96501`–`96527`):** Real-time squiggles and 1-click Quick Fixes in TypeScript 5/6 (`@sateen/cdi/ts-plugin`) and native TypeScript 7 `tsgo` (`@sateen/lsp`) ([IDE & LSP Guide](./docs/tooling/ide-and-lsp.md)).
- **First-Class AI Agent & MCP Tooling:** Auto-emitted `cdi-meta.json`, 7-tool `sateen-mcp` server, bounded dev/prod runtime probe, and `npx sateen-agents init` SOLID rules + `TestDeployment` TDD skills ([AI & MCP Guide](./docs/tooling/ai-and-mcp.md)).

## Packages

### Core Packages (`packages/*`)

| Package | Description | Docs |
| :--- | :--- | :--- |
| **`@sateen/cdi`** | Runtime decorators, zero-codegen `CdiBuilder` (`/builder`), AOT codegen (`/codegen`), Vite/Rollup/esbuild/Webpack plugins (`/bundler`), CLI (`sateen`), and `tsserver` plugin (`/ts-plugin`). | [README](./packages/cdi/README.md) &nbsp;·&nbsp; [Quickstart](./docs/getting-started/quickstart.md) |
| **`@sateen/test-harness`** | Real-DI micro-deployment harness (`TestDeployment.create()`, `createCdiTest`, `.resolve()`, `.recordEvents()`, `.expectFailure()`, `runStartupTasks()`) for Vitest, Jest, and `node:test`. | [README](./packages/test-harness/README.md) &nbsp;·&nbsp; [Guide](./docs/testing/test-deployment.md) |
| **`@sateen/lsp`** | Zero-dependency LSP 3.17 companion server (`npx sateen-lsp --stdio`) for live unsaved diagnostics & 1-click Quick Fixes alongside `tsgo`, VS Code, WebStorm, Neovim, and Zed. | [README](./packages/lsp/README.md) &nbsp;·&nbsp; [Guide](./docs/tooling/ide-and-lsp.md) |
| **`@sateen/mcp`** | Buildgen metadata (`cdi-meta.json`), bounded dev/prod runtime probe, and 7-tool MCP server (`npx sateen-mcp`) for AI coding agents. | [README](./packages/mcp/README.md) &nbsp;·&nbsp; [Guide](./docs/tooling/ai-and-mcp.md) |
| **`@sateen/agent-kit`** | Canonical SOLID + JSR-365 rules, `TestDeployment` TDD skills, Antigravity plugin bundle, and `npx sateen-agents init` scaffolder. | [README](./packages/agent-kit/README.md) &nbsp;·&nbsp; [Guide](./docs/tooling/ai-and-mcp.md) |

### Official Plugins (`plugins/*`)

See the [Official Plugins Hub & 5-Seam Authoring Guide](./docs/plugins.md) for the full matrix and custom extension seams.

| Plugin | Purpose | Docs |
| :--- | :--- | :--- |
| **`@sateen/plugin-angular`** | Native interface/generic `inject()`, Angular CLI/Nx builders, `@Component` pointcuts, `@RouteScoped` / `@ComponentScoped`, Zone/Zoneless adapters, Jest/Vitest transforms, and `TestBed` `provideTestDeployment`. | [README](./plugins/angular/README.md) &nbsp;·&nbsp; [Guide](./plugins/angular/docs/guide.md) |
| **`@sateen/plugin-react`** | `<CdiScopeProvider>`, `<StrictMode>`-safe `<CdiChildScope>`, `useBean`, `<Suspense>`-integrated `useLazyBean`, and `createTestDeploymentWrapper`. | [README](./plugins/react/README.md) &nbsp;·&nbsp; [Guide](./plugins/react/docs/guide.md) |
| **`@sateen/plugin-http`** | Zero-dependency Web Standards Fetch/Hono, Fastify, and Express `'request'` scope adapters, graceful shutdown, and `/testing` HTTP test clients/servers. | [README](./plugins/http/README.md) &nbsp;·&nbsp; [Guide](./plugins/http/docs/guide.md) |
| **`@sateen/plugin-resilience`** | `Result<V, E>`, `@Retry`, `@Timeout`, `@CircuitBreaker`, `@Fallback`, and compile-time/IDE checked `Throws<T, E>`. | [README](./plugins/resilience/README.md) &nbsp;·&nbsp; [Guide](./plugins/resilience/docs/guide.md) |
| **`@sateen/plugin-otel`** | Zero-dependency `@Traced` and `@Metered` interceptors, `@Observes` span bridge, and in-memory test recorders. | [README](./plugins/otel/README.md) &nbsp;·&nbsp; [Guide](./plugins/otel/docs/guide.md) |
| **`@sateen/plugin-worker`** | Jakarta EJB-style `@RemoteWorker`, `@Broadcast`, `@SerializableBean`, `Transfer<T>` / `BinaryArena`, and RxJS `Observable` streaming. | [README](./plugins/worker/README.md) &nbsp;·&nbsp; [Guide](./plugins/worker/docs/guide.md) |

## Workspace Commands

```bash
pnpm install
pnpm run build          # Sync LICENSE/NOTICE + build all packages, SPI manifests, docs & example
pnpm run check          # Verify Apache-2.0 headers, Biome formatting/lint & documentation invariants
pnpm run check:fix      # Auto-apply license headers, synced legal files & Biome fixes
pnpm run verify         # Full CI gate: license + Biome + docs:check + tsc + Vitest (100% coverage) + TypeDoc
```

An [OCPsoft](https://ocpsoft.org) Open-Source Project. See [CONTRIBUTING.md](./CONTRIBUTING.md), [SECURITY.md](./SECURITY.md), and [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md). Licensed under the [Apache License 2.0](./LICENSE).
