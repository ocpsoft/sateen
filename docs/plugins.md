---
title: Official Plugins & Authoring Extensions
group: Official Plugins
description: Explore all 6 official @sateen/plugin-* integrations and learn the 6 composable extension seams—including cdiExtension, SPI manifests, and sateenAgent—for authoring custom Sateen plugins without patching the compiler.
---

# Official Plugins & Authoring Extensions

Every official Sateen plugin lives in `plugins/<name>/` with its own concise npm `README.md`, deep-dive `docs/guide.md`, and co-located `agent/` coding-agent rules (`"sateenAgent"`). Third-party and internal platform plugins build on the exact same six open extension seams in `@sateen/cdi` and `@sateen/agent-kit`.

[Official Plugins](#official-plugins) &nbsp;·&nbsp; [6 Extension Seams](#authoring-a-custom-sateen-plugin-6-seams) &nbsp;·&nbsp; [Docs & Agent Convention](#plugin-documentation--agent-convention)

[Docs Hub](./README.md) &nbsp;·&nbsp; [SPI & Extensions](./architecture/spi-and-extensions.md) &nbsp;·&nbsp; [AI & Agent Kit](./tooling/ai-and-mcp.md)

---

## Official Plugins

| Plugin | npm Package | Purpose | Docs |
| :--- | :--- | :--- | :--- |
| **Angular** | `@sateen/plugin-angular` | Native pure-interface & generic `inject()`, CLI/Nx builders, `@Component` pointcuts, `@RouteScoped` / `@ComponentScoped`, Zone/Zoneless adapters, Jest/Vitest transforms, and `TestBed` `provideTestDeployment`. | [README](../plugins/angular/README.md) &nbsp;·&nbsp; [Full Guide](../plugins/angular/docs/guide.md) |
| **React** | `@sateen/plugin-react` | `<CdiScopeProvider>`, `<StrictMode>`-safe `<CdiChildScope>`, `useBean`, `<Suspense>`-integrated `useLazyBean`, and `createTestDeploymentWrapper`. | [README](../plugins/react/README.md) &nbsp;·&nbsp; [Full Guide](../plugins/react/docs/guide.md) |
| **HTTP** | `@sateen/plugin-http` | Zero-dependency Web Standards Fetch / Hono, Fastify, and Express `'request'` scope adapters, graceful `SIGTERM`/`SIGINT` shutdown, and `@sateen/plugin-http/testing` Fetch/Fastify/Express test adapters. | [README](../plugins/http/README.md) &nbsp;·&nbsp; [Full Guide](../plugins/http/docs/guide.md) |
| **Resilience** | `@sateen/plugin-resilience` | Discriminated `Result<V, E>`, `@Retry`, `@Timeout`, `@CircuitBreaker`, `@Fallback`, and compile-time/IDE checked `Throws<T, E>` (`@throws`) verification. | [README](../plugins/resilience/README.md) &nbsp;·&nbsp; [Full Guide](../plugins/resilience/docs/guide.md) |
| **OpenTelemetry** | `@sateen/plugin-otel` | Zero-dependency `@Traced` and `@Metered` interceptors, `@Observes` span bridge, and in-memory test recorders. | [README](../plugins/otel/README.md) &nbsp;·&nbsp; [Full Guide](../plugins/otel/docs/guide.md) |
| **Web Workers** | `@sateen/plugin-worker` | Jakarta EJB-style `@RemoteWorker` (`singleton`/`pool`/`stateful`), `@Broadcast`, `@SerializableBean`, zero-copy `Transfer<T>` / `BinaryArena`, RxJS `Observable` streaming, and `MessageChannel` loopback tests. | [README](../plugins/worker/README.md) &nbsp;·&nbsp; [Full Guide](../plugins/worker/docs/guide.md) |

## Authoring a Custom Sateen Plugin (6 Seams)

Sateen exposes six composable extension seams so libraries and platform teams can integrate cleanly across compile time, runtime, and coding agents without patching the compiler or breaking `"sideEffects": false` tree-shaking:

```text
                   ┌───────────────────────────────────┐
                   │    Your Custom Sateen Plugin      │
                   └─────────────────┬─────────────────┘
                                     │
         ┌───────────────────────────┴───────────────────────────┐
         ▼  Compile Time & Tooling (0 bytes)                     ▼  Runtime
  ┌────────────────────────────────────┐   ┌───────────────────────────────────┐
  │ 1. CdiExtension ("cdiExtension")   │   │ 3. Scope & Test Bridges           │
  │    discovery -> enhance -> validate│   │    ContainerScope / TestDeployment│
  ├────────────────────────────────────┤   ├───────────────────────────────────┤
  │ 2. SPI Manifest ("cdi")            │   │ 4. Custom @Startup() Phases       │
  │    cdi-spi.json / defineContract   │   │    defineStartup + Handler        │
  ├────────────────────────────────────┤   ├───────────────────────────────────┤
  │ 6. Agent Assets ("sateenAgent")    │   │ 5. Custom Ambient Scopes          │
  │    agent/rule.md + agent/migrate.md│   │    defineScope + Storage          │
  └────────────────────────────────────┘   └───────────────────────────────────┘
```

| Seam | Package / API Contract | When to Use It |
| :--- | :--- | :--- |
| **1. Build-Compatible Codegen Extensions** | `package.json#cdiExtension`, `CdiExtension`, `CdiPluginConfigs` (`@sateen/cdi/codegen`) | Emit companion `.gen.ts` / metadata files, apply zero-decorator AOP pointcuts, or enforce custom compile-time and live IDE rules (`readOnlyCheck`). |
| **2. Cross-Package SPI Manifests** | `package.json#cdi` (`cdi-spi.json`), `sateen build-spi`, `beans.json`, `defineContract<T>` | Publish pre-parsed beans, interceptors, decorators, custom scopes, qualifiers, and multi-subpath exports for zero-config auto-discovery. |
| **3. Runtime Scope & Testing Bridges** | `ContainerScope`, `BuiltScope`, `TestDeployment`, `setHostInstantiationWrapper` | Bridge UI frameworks, HTTP servers, or worker runtimes to Sateen's lifecycle (`init`, `dispose`, `beginScope`, `runScope`) and in-container `TestDeployment` suites. |
| **4. Custom `@Startup()` Phases** | `defineStartup<Spec>(phase, options)` + `@MapKey(phase)` `StartupPhaseHandler<Spec>` | Orchestrate domain-specific boot phases (migrations, cron jobs, route registration, warmups) with cancellation `AbortSignal` and `StartupErrorHandler`. |
| **5. Custom Ambient Scopes** | `defineScope(name, { proxy?, parent? })` + `configureAmbientScopeStorage(...)` | Bind custom scopes (`@RouteScoped`, `@JobScoped`, `@TenantScoped`) to host async contexts (`AsyncLocalStorage`, Zone.js, React Context, Workers). |
| **6. Coding-Agent Assets** | `package.json#sateenAgent` (`{ id, rule, migrate }`), `"files": [..., "agent"]` | Ship concise always-on plugin guardrails (`agent/rule.md` ≤ 40 lines) and Strangler-Fig migration playbooks (`agent/migrate.md`) auto-discovered by `npx sateen-agents init`. |

### Seam 1: Build-Compatible Codegen Extensions (`"cdiExtension"` & `CdiExtension`)

Any installed package declaring `"cdiExtension": "./dist/codegen.cjs"` in `package.json` and exporting `createAutoDiscoveredCdiExtension(context)` is discovered automatically by `sateen generate`, `sateen watch`, `@sateen/cdi/ts-plugin`, `@sateen/lsp`, and `@sateen/cdi/bundler`:

- **`discovery(ctx)`:** Calls `ctx.registerServiceProvider(...)`, `ctx.registerExternal(...)`, or `ctx.loadSpiPackage(...)` before bean graph indexing.
- **`enhancement(ctx)`:** Iterates `ctx.getBeans()` / `ctx.findBeans(...)` to mutate `MutableBeanMetadata` (`veto()`, `setScope(...)`, `markAlternative(...)`, `markLazy()`, `addInterceptor(...)`, `addMethodInterceptor(...)`).
- **`validation(ctx)`:** Inspects the resolved `ValidatedBeanGraph`, reports span-aware errors via `ctx.addDeploymentError(msg, { code, location })`, and emits companion files when `ctx.readOnlyCheck !== true`.
- **`CdiPluginConfigs` Augmentation:** Extend `CdiConfig['plugins']` with strict TypeScript types via `declare module '@sateen/cdi/codegen' { interface CdiPluginConfigs { ... } }`.

<details>
<summary>Full runnable example (auto-discovered plugin package.json + CdiExtension)</summary>

```json
// package.json
{
  "name": "@acme/sateen-plugin-routes",
  "sideEffects": false,
  "cdi": "./dist/cdi-spi.json",
  "cdiExtension": "./dist/codegen.cjs",
  "sateenAgent": {
    "id": "routes",
    "rule": "./agent/rule.md",
    "migrate": "./agent/migrate.md"
  },
  "files": ["dist", "agent", "README.md", "LICENSE"],
  "exports": {
    ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js", "require": "./dist/index.cjs" },
    "./codegen": { "types": "./dist/codegen.d.ts", "import": "./dist/codegen.js", "require": "./dist/codegen.cjs" }
  }
}
```

```ts
// src/codegen.ts
import type { CdiExtension, ValidationContext } from '@sateen/cdi/codegen';

declare module '@sateen/cdi/codegen' {
  interface CdiPluginConfigs {
    readonly routes?: { readonly strictPrefix?: string };
  }
}

export function createAutoDiscoveredCdiExtension(): CdiExtension {
  return {
    name: '@acme/sateen-plugin-routes',
    enhancement(ctx) {
      for (const bean of ctx.findBeans(b => b.className.endsWith('Controller'))) {
        bean.addMethodInterceptor(/^handle/, 'RouteTelemetryInterceptor');
      }
    },
    validation(ctx: ValidationContext) {
      if (ctx.readOnlyCheck) {
        return;
      }
      // Emit companion route manifest safely inside ctx.rootDir
    }
  };
}
```

</details>

### Seam 2: Cross-Package SPI Manifests (`cdi-spi.json`, `beans.json` & `defineContract<T>`)

Run `npx sateen build-spi --output dist/cdi-spi.json` in your library build script and point `"cdi": "./dist/cdi-spi.json"` in `package.json`. `PackageExportsMapper` records every `"exports"` subpath so consumers import cleanly from subpaths while participating in one unified `ContainerScope`. Pairing TypeScript `interface` declarations with `defineContract<T>('Name')` gives contracts a zero-dependency runtime identity across `TestDeployment`, `CdiBuilder`, React `useBean`, and Angular `inject` (see [ServiceLoader, Cross-Package SPI & Extensions](./architecture/spi-and-extensions.md)).

### Seam 3: Runtime Scope & Testing Bridges (`ContainerScope` & `TestDeployment`)

Generated containers (`createAppScope`), zero-codegen `CdiBuilder` instances (`BuiltScope`), and `@sateen/test-harness` deployments (`TestDeployment`) expose `init()`, `dispose()`, `Symbol.asyncDispose`, `beginScope(...)`, `runScope(...)`, `setHostInstantiationWrapper(...)`, and runtime token maps. Wrap these primitives to bridge any UI, HTTP, or worker runtime without coupling domain classes to the host framework.

### Seam 4: Custom `@Startup()` Phases (`defineStartup` + `StartupPhaseHandler`)

Declare strongly-typed domain startup decorators with `defineStartup<Spec>('myPhase', { defaults?, eagerBundle? })` and bind a `@MapKey('myPhase')` `StartupPhaseHandler<Spec>` bean to schedule activation during scope boot with automatic `AbortSignal` cancellation on `dispose()`. See [Lifecycle Hooks, `@Startup()` & Typed Events](./core-cdi/lifecycle-startup-and-events.md).

### Seam 5: Custom Ambient Scopes (`defineScope` + `AmbientScopeStorage`)

Declare custom contextual scopes (`defineScope('tenant', { proxy: true, parent: 'singleton' })`) and integrate host async execution contexts (`AsyncLocalStorage`, Zone.js, React Context, Web Workers) via `configureAmbientScopeStorage(...)`. See [Scopes, Externals, Assisted Injection & `beans.json`](./core-cdi/scopes-and-externals.md).

### Seam 6: Coding-Agent Assets (`"sateenAgent"`)

Declare `"sateenAgent"` in `package.json` and include `"agent"` in `"files"` so `npx sateen-agents init` and `npx sateen-agents --check` discover and install your plugin's coding-agent rules automatically—whether your package is an official `@sateen/plugin-*` or a third-party/internal platform plugin:

```json
{
  "sateenAgent": {
    "id": "routes",
    "rule": "./agent/rule.md",
    "migrate": "./agent/migrate.md"
  },
  "files": ["dist", "agent", "README.md", "LICENSE"]
}
```

When installed in a consumer workspace, `@sateen/agent-kit` copies `rule` to `.agents/rules/sateen-<id>.md` (always-on, kept **≤ 40 lines** with explicit proportionality boundaries) and `migrate` to `.agents/skills/sateen-phased-refactoring/references/migrate-<id>.md` (loaded on demand during migrations), rejecting any path escaping the plugin directory boundary. See [AI Agents, MCP Server & Agent Kit](./tooling/ai-and-mcp.md).

## Plugin Documentation & Agent Convention

Every official plugin in `plugins/<name>/` (and community plugin following Sateen conventions) co-locates its documentation and coding-agent assets beside its source:

- `plugins/<name>/README.md` — concise npm landing page (`## Install`, `## Quickstart`, `## What's Included`, `## Exported Subpaths`, `## Documentation`, ≤ 150 lines).
- `plugins/<name>/docs/guide.md` — deep architectural and usage guide registered in `docs/typedoc.json` and `docs/llms.txt`.
- `plugins/<name>/agent/rule.md` — always-on proportionality-gated coding-agent rule (**≤ 40 lines**), declared via `package.json#sateenAgent.rule`.
- `plugins/<name>/agent/migrate.md` — Strangler-Fig migration playbook (with an explicit `Leave Untouched` section), declared via `package.json#sateenAgent.migrate`.
