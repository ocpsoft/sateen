---
title: IDE Diagnostics, tsserver Plugin & @sateen/lsp
group: Tooling & AI
description: Get live unsaved CDI bean-graph diagnostics (96501–96527), TestDeployment test squiggles, 1-click Quick Fixes, and hybrid TypeChecker resolution across TypeScript 5, 6, and 7 (tsgo).
---

# IDE Diagnostics, `tsserver` Plugin & `@sateen/lsp`

Catch missing bindings, circular dependencies, captive scopes, `@Lazy()` leaks, `@Startup()` errors, and unused `TestDeployment` bindings **as you type on unsaved buffers**—before saving or running a build. Both `@sateen/cdi/ts-plugin` (for TypeScript 5/6 `tsserver`) and `@sateen/lsp` (for TypeScript 7.0 `tsgo` and multi-LSP editors) share the same protocol-neutral `CdiIdeDiagnosticsSession` engine.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README (`@sateen/lsp`)](../../packages/lsp/README.md) &nbsp;·&nbsp; [Docs Hub](../README.md) &nbsp;·&nbsp; [Plugins Hub](../plugins.md)

---

## Quickstart

Choose the adapter matching your TypeScript compiler:

### TypeScript 5.x / 6.x (`@sateen/cdi/ts-plugin`)

Register `@sateen/cdi/ts-plugin` in `tsconfig.json`:

```json
{
  "compilerOptions": {
    "strict": true,
    "plugins": [
      { "name": "@sateen/cdi/ts-plugin" }
    ]
  }
}
```

In VS Code or Cursor, select **TypeScript: Select TypeScript Version -> Use Workspace Version** so `tsserver` loads workspace plugins. In WebStorm, enable **Settings > Languages & Frameworks > TypeScript** and click **Restart TypeScript Service**.

### TypeScript 7.0 `tsgo` or Multi-LSP Editors (`@sateen/lsp`)

Install `@sateen/lsp` (plus `@typescript/typescript6` when running TypeScript `7.0.x` native-only packages) and launch `npx sateen-lsp --stdio` alongside `tsgo`:

```bash
pnpm add -D @sateen/lsp @typescript/typescript6
```

```lua
-- Neovim 0.11+
vim.lsp.config('sateen', {
  cmd = { 'npx', 'sateen-lsp', '--stdio' },
  filetypes = { 'typescript' },
  root_markers = { 'sateen.config.ts', 'sateen.config.json', 'beans.json', 'tsconfig.json' },
})
vim.lsp.enable('sateen')
```

## Core Patterns

### 1. Editor Setup for `@sateen/lsp` (WebStorm, VS Code, Neovim, Zed)

Because TypeScript 7.0 (`tsgo`) replaces Node `tsserver` with a native Go LSP server that does not load JavaScript `compilerOptions.plugins`, `@sateen/lsp` runs side-by-side over standard LSP 3.17 `stdio` framing with zero runtime dependencies.

```json
// Zed settings.json
{
  "languages": {
    "TypeScript": { "language_servers": ["tsgo", "sateen", "..."] }
  },
  "lsp": {
    "sateen": { "binary": { "path": "npx", "arguments": ["sateen-lsp", "--stdio"] } }
  }
}
```

<details>
<summary>Full runnable example (WebStorm, VS Code, Neovim & programmatic CdiLspServer)</summary>

- **WebStorm / IntelliJ IDEA:** Under **Settings > Languages & Frameworks > Language Servers**, add a stdio language server for `*.ts` with Command `npx` and Arguments `sateen-lsp --stdio`.
- **VS Code / Cursor:** Run `@typescript/native-preview` (`tsgo`) as your primary TypeScript server and register `npx sateen-lsp --stdio` in a multi-LSP client extension for `typescript`.
- **Programmatic Embedding:**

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

</details>

### 2. Hybrid `ts.TypeChecker` Resolution (`typeResolution`)

By default (`typeResolution: 'hybrid'`), Sateen parses individual `.ts` files syntactically in microseconds and lazily spins up a cached `ts.Program` + `ts.TypeChecker` only when it encounters complex TypeScript constructs: type aliases, utility types (`Pick`, `Omit`, `ReturnType`, `Awaited`, `Readonly`), mapped/conditional types, indexed-access types (`AppConfig['database']`), `@Produces()` members with inferred return types, or `AsyncContractInspector` 100%-async lazy proxy surface checks on aliased/inferred contracts.

```ts
// Resolved automatically under default typeResolution: 'hybrid'
export type BillingPort = Pick<PaymentGateway, 'charge'>;

@Singleton()
export class BillingProducer {
  @Produces()
  public createCurrencyTag() { return new CurrencyTag('USD'); }
}
```

<details>
<summary>Full runnable example (configuring typeResolution in sateen.config.ts or TestDeployment)</summary>

```ts
import { defineConfig } from '@sateen/cdi/codegen';

export default defineConfig({
  // 'hybrid' (default) | 'syntactic' (AST-only) | 'typechecker' (always semantic)
  typeResolution: 'hybrid'
});
```

```ts
import { TestDeployment } from '@sateen/test-harness';
import { BillingProducer, CheckoutService } from '../src/billing';

await using deployment = await TestDeployment.create({ typeResolution: 'hybrid' })
  .addClasses(BillingProducer, CheckoutService)
  .boot();
```

</details>

### 3. Live `TestDeployment`, `.expectFailure(...)` Suppression & Cross-File Open-Tab Diagnostics

Both `@sateen/cdi/ts-plugin` and `@sateen/lsp` validate three surfaces simultaneously in memory: workspace CDI bean graphs, `TestDeployment.create()...boot()` / `.validate()` / `.expectFailure(...)` chains in `*.test.ts` / `*.spec.ts`, and Angular `inject(...)` consumer call sites. Editing a bean or interface in Tab A immediately recomputes and pushes `textDocument/publishDiagnostics` to affected consumer and test tabs without saving to disk.

On negative tests ending in `.expectFailure(...)`, the static analyzer extracts expected codes from string literals (`'MISSING_BINDING'`), numeric literals (`96501`), `CDI_DIAGNOSTIC_CODES.<KEY>` property accesses, and array literals (including `as const`), suppressing **only** those expected diagnostic code(s) on that chain while continuing to surface unmatched deployment errors (such as `AMBIGUOUS_BINDING` `96502`) and unused-binding warnings (`96527`). Lookups via `deployment.resolve({ ... })` are also tracked alongside `deployment.get(...)` so resolved tokens never trigger false `96527` warnings.

```ts
// Suppresses ONLY 96501 (MISSING_BINDING) on this chain;
// any unmatched error (e.g. AMBIGUOUS_BINDING 96502) or sibling chain error still surfaces live:
await TestDeployment.create()
  .addClasses(CheckoutService)
  .expectFailure('MISSING_BINDING');
```

<details>
<summary>Full runnable example (.expectFailure selective suppression + unused-binding Quick Fix)</summary>

```ts
import { CDI_DIAGNOSTIC_CODES } from '@sateen/cdi/ts-plugin';
import { TestDeployment } from '@sateen/test-harness';
import { CheckoutService, PayPalGateway, StripeGateway } from '../src/billing';

// 1. Suppresses only 96502 (AMBIGUOUS_BINDING) on this chain:
await TestDeployment.create()
  .addClasses(CheckoutService, StripeGateway, PayPalGateway)
  .expectFailure([CDI_DIAGNOSTIC_CODES.AMBIGUOUS_BINDING] as const);

// 2. Sibling boot() chains remain fully validated; FakeGateway missing `implements PaymentGateway`
//    triggers [96527] with 1-click Quick Fix "Add 'implements PaymentGateway' to 'FakeGateway'":
await using deployment = await TestDeployment.create()
  .addClasses(CheckoutService)
  .addAlternatives(FakeGateway)
  .boot();
```

</details>

### 4. One-Click IDE Quick Fixes (`CDI_SUPPORTED_CODE_FIX_CODES`)

Four diagnostic codes ship built-in 1-click Quick Fixes across both `tsserver` (`getCodeFixesAtPosition`) and `@sateen/lsp` (`textDocument/codeAction`):

- **`96523` (`LAZY_SYNC_INJECTION`):** *Replace with `inject<AsyncProvider<T>>()`* (`cdiReplaceWithInjectAsyncProvider`, importing `type AsyncProvider` from `@sateen/cdi`), *Replace `inject(...)` with `injectLazy(...)`* (`cdiReplaceWithInjectLazy`), or *`injectLazySignal(...)`* (`cdiReplaceWithInjectLazySignal`), adding the required imports automatically.
- **`96524` (`ANGULAR_CTOR_INTERFACE`):** *Convert constructor parameter to `private readonly field = inject(...)`* (`cdiConvertCtorInterfaceToFieldInject`).
- **`96525` (`DEFERRED_STARTUP_REQUIRES_LAZY`):** *Add `@Lazy()` to keep deferred `@Startup` bean out of initial bundle* (`cdiAddLazyToDeferredStartup`).
- **`96527` (`UNUSED_TEST_DEPLOYMENT_BINDING`):** *Remove unused binding* (`cdiRemoveUnusedTestDeploymentBinding`), *Move to `.addRoots(...)`* (`cdiMoveTestDeploymentBindingToRoots`), or *Add `implements <Interface>`* (`cdiAddMissingImplementsClause`).

## Configuration & API Surface

### `sateen-lsp` CLI & Server Options (`@sateen/lsp`)

| Surface | Option / Flag | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `sateen-lsp` CLI | `--stdio` | Enabled | Runs LSP 3.17 `Content-Length` JSON-RPC 2.0 transport over `stdin` / `stdout`. |
| `sateen-lsp` CLI | `--root <dir>` / `--root=<dir>` | `process.cwd()` | Overrides fallback workspace root before LSP `initialize` root URIs. |
| `sateen-lsp` CLI | `--help`, `--version` | — | Prints CLI usage or version and exits `0`. |
| `createCdiLspServer(options)` | `rootDir` | From `initialize` | Explicit project root directory. |
| `createCdiLspServer(options)` | `debounceMs` | `0` | Debounce window in milliseconds before recomputing diagnostics on rapid edits. |
| `createCdiLspServer(options)` | `backend` / `backendFactory` | `CdiIdeDiagnosticsSession` | Injectable diagnostics backend for custom hosts or deterministic tests. |
| `LspFramingTransport` | `maxFrameBytes` | `DEFAULT_MAX_LSP_FRAME_BYTES` | Guards inbound `Content-Length` frames against unbounded allocation. |

### `tsserver` Plugin Config (`@sateen/cdi/ts-plugin`)

| Option (`SateenPluginConfig`) | Type | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `angularTransformEnabled` | `boolean` | Auto-detected from `angular.json` / config | Overrides whether Angular pre-erasure generic `inject(Repo<Order>)` transforms are considered active for `96522`. |
| All `CdiConfig` fields | `CdiConfig` | Loaded from `beans.json` + `sateen.config.*` | Optional inline overrides in `tsconfig.json` `compilerOptions.plugins`. |

## Testing

Test IDE diagnostics and Quick Fixes directly against in-memory snapshots using `CdiIdeDiagnosticsSession` (`@sateen/cdi/ts-plugin`) or `createCdiLspServer` (`@sateen/lsp/server`) with zero mocks:

```ts
import { CDI_DIAGNOSTIC_CODES, CdiIdeDiagnosticsSession } from '@sateen/cdi/ts-plugin';
import { expect, it } from 'vitest';

it('reports MISSING_BINDING (96501) on unsaved buffers', () => {
  const session = new CdiIdeDiagnosticsSession(workspaceDir);
  const diags = session.getDiagnostics(snapshot, consumerFile);
  expect(diags.map(d => d.code)).toContain(CDI_DIAGNOSTIC_CODES.MISSING_BINDING);
});
```

## Diagnostics & Common Pitfalls

Every numeric diagnostic code in `CDI_DIAGNOSTIC_CODES` (`packages/cdi/src/codegen/ts-plugin/ide-diagnostics-session.ts`) maps 1-to-1 to a `CdiDeploymentErrorCode`:

| Code | Constant | Cause | Fix | Quick Fix |
| :--- | :--- | :--- | :--- | :--- |
| `96501` | `MISSING_BINDING` | No active bean, external, producer, or `@MapKey` phase handler satisfies an injection point or `TestDeployment` dependency. | Register an implementing bean, `.addAlternatives(...)`, `CdiExternals` slot, or `@MapKey` `StartupPhaseHandler`. | — |
| `96502` | `AMBIGUOUS_BINDING` | Two or more active beans satisfy the same injection point without disambiguation. | Add `@Primary()`, `@Alternative()` + `@Priority(n)`, `@Named` / `@Qualifier`, or inject `readonly Contract[]`. | — |
| `96503` | `CIRCULAR_DEPENDENCY` | A synchronous cycle exists between two or more beans (across one or multiple files). | Break the cycle by injecting `Provider<T>`, `Lazy<T>`, or `AsyncProvider<T>` on one edge. | — |
| `96504` | `CAPTIVE_DEPENDENCY` | A longer-lived scope (e.g., `@Singleton`) directly injects a narrower non-proxied scope (e.g., `@RequestScoped`). | Inject `Provider<T>` or mark the narrower scope `{ proxy: true }` in `defineScope(...)`. | — |
| `96505` | `EAGER_DEPENDENCY_ON_LAZY_BEAN` | A consumer injects a non-async `@Lazy()` target directly, applies `Lazy<T>` / `@Lazy()` to a contract with sync/`void`/property members (message names every offending member), combines `Provider<T>` with a lazy target, or puts a `@Lazy()` bean into an eager `T[]` / `ReadonlyMap<K, V>`. | Switch to `AsyncProvider<T>` (or `ReadonlyMap<K, AsyncProvider<V>>`), narrow the contract to 100%-async methods, or mark the consumer `@Lazy()`. | — |
| `96506` | `DUPLICATE_QUALIFIER` | Conflicting or duplicate qualifier annotations declared on the same bean or injection point. | Remove the duplicate `@Named` or structured qualifier decorator. | — |
| `96507` | `INVALID_INTERCEPTOR_TARGET` | An interceptor targets a non-interceptable visibility (`private` / `#private`) or non-`MethodInterceptor` class. | Make the intercepted method `public` / `protected` and ensure the interceptor implements `MethodInterceptor` (with optional `aroundConstruct?` bound via `@UseInterceptor` / `bindInterceptor`). | — |
| `96508` | `INVALID_DECORATOR` | A `@Decorator()` class is missing a `Delegate<T>` parameter, declares multiple delegates, or does not implement the delegated contract. | Inject exactly one `Delegate<Contract>` parameter and implement `Contract`. | — |
| `96509` | `INVALID_PRODUCER` | A `@Produces()` member is invalid (e.g., missing return type under `'syntactic'` mode, static/private restriction, or invalid signature). | Add an explicit return type (or use default `'hybrid'` mode) and ensure the host bean is valid. | — |
| `96510` | `INVALID_DISPOSER` | A `@Disposes()` parameter does not match any `@Produces()` member on the host class, or multiple disposers target the same product. | Match the `@Disposes()` parameter type and qualifiers 1-to-1 with its `@Produces()` member. | — |
| `96511` | `INVALID_TYPED_RESTRICTION` | `@Typed(...)` lists a type that the bean class does not implement or extend. | Restrict `@Typed(...)` strictly to types in the bean's actual `extends` / `implements` hierarchy. | — |
| `96512` | `INVALID_SPECIALIZATION` | A `@Specializes()` subclass does not directly extend a managed bean or violates JSR-365 specialization rules. | Ensure the `@Specializes()` class directly extends a concrete managed bean class. | — |
| `96513` | `INVALID_INJECTION_POINT_METADATA` | `InjectionPoint` is injected into a non-`@Dependent` bean (e.g., `@Singleton`), where caller metadata is meaningless. | Change the bean (or producer) injecting `InjectionPoint` to `@Dependent()`. | — |
| `96514` | `INVALID_OBSERVER` | An `@Observes()` / `@ObservesAsync()` method has an invalid parameter signature or illegal `IF_EXISTS` / `@Dependent` combination. | Declare a single typed event payload parameter and avoid `IF_EXISTS` on `@Dependent` beans. | — |
| `96515` | `UNKNOWN_SCOPE` | A bean or `CdiScopeExternals` references a scope name not declared via built-in scopes or `defineScope(...)`. | Declare the custom scope with `defineScope('myScope')` or fix the scope name typo. | — |
| `96516` | `SCOPE_NOT_ACTIVE` | A `{ proxy: true }` normal-scope bean was invoked outside an active `runScope(...)` / `runInScope(...)` context. | Wrap execution in `container.runScope('request', ...)` or configure `AmbientScopeStorage`. | — |
| `96517` | `CONFIGURATION_ERROR` | Invalid project configuration (`sateen.config.*`, `beans.json`, `cdi-spi.json`, or custom `CdiExtension` `addDeploymentError`). | Fix the offending configuration entry or extension validation message. | — |
| `96518` | `DUPLICATE_MAP_KEY` | Two active beans assignable to the same `ReadonlyMap<K, V>` value contract declare the same `@MapKey(...)` literal. | Assign distinct `@MapKey(...)` values or disambiguate with `@Alternative()` / `@Priority()`. | — |
| `96519` | `UNHANDLED_THROWS` | A caller invokes a method declaring `Throws<T, E>` (`@sateen/plugin-resilience`) without handling or propagating error union `E`. | Catch/narrow `E` (or return `Result<V, E>`) or declare `Throws<..., E>` on the caller. | — |
| `96520` | `NON_SERIALIZABLE_WORKER_BEAN` | A `@SerializableBean` class (`@sateen/plugin-worker`) violates DTO purity by declaring stateful CDI decorators (`@Singleton`, `@RequestScoped`, `@RemoteWorker`), DI member decorators (`@Inject`, `@PostConstruct`, `@Observes`), `inject()`, or injected CDI bean/wrapper (`Provider`, `Event`, `Instance`) dependencies. | Keep `@SerializableBean` classes as pure pass-by-value DTOs (or `Error` subclasses) with zero DI scopes, lifecycle hooks, or service dependencies. | — |
| `96521` | `GENERIC_TOKEN_ERASED` | An open generic constructor was looked up at runtime (e.g., via `provideTestDeployment`) after TypeScript erased its `<Type>` arguments. | Enable `@sateen/plugin-angular/vite` or `/jest` pre-erasure transforms, or resolve via `getByName('Repo<User>')`. | — |
| `96522` | `GENERIC_TOKEN_ERASURE` | Angular consumer calls `inject(Repository<Order>)` without an active `@sateen/plugin-angular` pre-erasure builder/transform. | Enable `@sateen/plugin-angular` CLI builder, `sateenAngularVitePlugin()`, or `withCdiJestConfig(...)`. | — |
| `96523` | `LAZY_SYNC_INJECTION` | Angular consumer (`inject(...)`, constructor `@Inject(Contract)`, or `@Inject()` component field) targets a non-proxyable `@Lazy()` or `Lazy<T>` contract exposing non-async members (message names exact offending members). | Use `inject<AsyncProvider<T>>()`, `injectLazy(...)`, or `injectLazySignal(...)`, or narrow the contract to 100%-async methods for transparent proxying. | Yes (`AsyncProvider`, `injectLazy`, `injectLazySignal`) |
| `96524` | `ANGULAR_CTOR_INTERFACE` | Angular `@Component`/`@Directive`/`@Pipe`/`@Injectable` constructor declares an undecorated `interface` parameter erased by `tsc` (never fires when `@Inject(Contract)` is present). | Convert to a `private readonly svc = inject(Contract)` field initializer or add `@Inject(Contract)`. | Yes (`= inject(...)` field) |
| `96525` | `DEFERRED_STARTUP_REQUIRES_LAZY` | A non-blocking `@Startup({ phase: 'background' \| 'idle' \| ..., delayMs, onEvent })` bean lacks `@Lazy()` and `{ eagerBundle: true }`. | Add `@Lazy()` to code-split it out of the initial bundle, or pass `{ eagerBundle: true }` explicitly. | Yes (Add `@Lazy()`) |
| `96526` | `INVALID_STARTUP_CONFIGURATION` | `@Startup()` is placed on a `@Decorator`, `@AssistedFactory`, or `@Dependent` bean, or specifies an empty phase or negative `delayMs`/`timeoutMs`. | Move `@Startup()` onto a `@Singleton` or contextual scoped bean with valid phase and non-negative timings. | — |
| `96527` | `UNUSED_TEST_DEPLOYMENT_BINDING` | IDE-only dimmed warning (`DiagnosticTag.Unnecessary`) for an unreferenced `.addClasses`, `.addAlternatives`, or `.bindExternal(s)` entry in `TestDeployment`. | Remove the unused binding, move it to `.addRoots(...)`, add `implements <Contract>`, or call `.allowUnusedBindings()`. | Yes (Remove / Move to `.addRoots` / Add `implements`) |

## Under the Hood

<details>
<summary>Protocol-neutral CdiIdeDiagnosticsSession, caching & LSP framing internals</summary>

1. **Shared Engine (`CdiIdeDiagnosticsSession`):** Operates strictly over an immutable `CdiIdeWorkspaceSnapshot` without depending on `ts.LanguageService`. Both `SateenLanguageServiceEngine` (`@sateen/cdi/ts-plugin`) and `LspWorkspaceCoordinator` (`@sateen/lsp`) adapt their host's open buffers into that snapshot.
2. **Per-File Syntax Memoization:** Each file's `ts.SourceFile` and `ParsedSourceFile` are cached by `(canonicalPath, sourceText)`. When `snapshot.versionKey` is unchanged, `getWorkspaceDiagnostics` returns cached diagnostics in `O(1)` time.
3. **Read-Only Extension Safety:** IDE validation runs `prepareSpiAndExtensions` and `runValidationExtensions` with `readOnlyCheck: true` and passes in-memory `fileOverlays`, so buildgen plugins (`@sateen/plugin-resilience`, `@sateen/plugin-worker`, `@sateen/plugin-angular`, `@sateen/mcp`) surface live unsaved errors without writing files to disk.
4. **Config Auto-Reload:** `CdiIdeDiagnosticsSession` stamps `angular.json`, `beans.json`, `cdi.config.json`, `sateen.config.json`, `sateen.config.ts`, and `tsconfig.json`, invalidating its cache automatically whenever any config file changes.

</details>

## Related Guides

- [CLI, Bundlers & TypeScript 5/6/7 Compatibility](./cli-and-bundlers.md)
- [In-Container Testing with `TestDeployment`](../testing/test-deployment.md)
- [Lifecycle Hooks, `@Startup()` & Typed Events](../core-cdi/lifecycle-startup-and-events.md)
- [Angular DI Bridge & `TestBed` Integration](../../plugins/angular/docs/guide.md)
