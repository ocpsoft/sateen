---
title: Web Worker & RxJS Bridge Guide
group: Official Plugins
description: Jakarta EJB-style @RemoteWorker session beans, @SerializableBean hydration, zero-copy Transferable and BinaryArena memory, RxJS Observable streaming, and single-pass worker bundle splitting for @sateen/cdi.
---

# Web Worker & RxJS Bridge (`@sateen/plugin-worker`)

Offloading heavy search, indexing, PDF rendering, or simulation to Web Workers normally forces you to hand-author `.worker.ts` entrypoints, wire manual message switches without DI, lose class prototypes across `postMessage`, and juggle separate worker-pool libraries. `@sateen/plugin-worker` models the thread boundary after Jakarta EJB + CDI—separating **Remote Session Beans (`@RemoteWorker`, pass-by-proxy)** from **Serializable Value Beans (`@SerializableBean`, pass-by-value)** with full constructor DI inside every worker and zero `node:*` imports in the runtime.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../README.md) &nbsp;·&nbsp; [Plugins Hub](../../../docs/plugins.md) &nbsp;·&nbsp; [Docs Hub](../../../docs/README.md)

---

## Quickstart

Install `@sateen/plugin-worker` alongside `@sateen/cdi` and `rxjs`:

```bash
pnpm add @sateen/cdi @sateen/plugin-worker rxjs
pnpm add -D @sateen/test-harness
```

Define a pass-by-value `@SerializableBean`, a service contract, and a `@RemoteWorker` implementation. When you run `npx sateen generate`, `WorkerCdiExtension` automatically emits an isolated `cdi-order-search.worker.gen.ts` host bundle and a main-thread client stub in `cdi-container.worker-client.gen.ts`—so main-thread services inject `OrderSearchEngine` directly and `container.dispose()` terminates all workers cleanly:

```ts
// src/order-search.ts
import { Singleton } from '@sateen/cdi';
import { RemoteWorker, SerializableBean } from '@sateen/plugin-worker';
import { map, type Observable } from 'rxjs';

@SerializableBean('OrderMatchBatch')
export class OrderMatchBatch {
  public constructor(public readonly orderIds: readonly string[]) {}

  public count(): number {
    return this.orderIds.length;
  }
}

export interface OrderSearchEngine {
  search$(queries$: Observable<string>): Observable<OrderMatchBatch>;
  countAll(): Promise<number>;
}

@Singleton()
export class OrderIndex {
  private readonly orders = ['ord-100', 'ord-101', 'inv-200'];
  public match(prefix: string): readonly string[] {
    return this.orders.filter(id => id.startsWith(prefix));
  }
  public total(): number {
    return this.orders.length;
  }
}

@RemoteWorker({ name: 'order-search', mode: 'singleton' })
export class OrderSearchWorkerBean implements OrderSearchEngine {
  // Injected inside the isolated worker container—never bundled on the main thread
  public constructor(private readonly index: OrderIndex) {}

  public search$(queries$: Observable<string>): Observable<OrderMatchBatch> {
    return queries$.pipe(map(prefix => new OrderMatchBatch(this.index.match(prefix))));
  }

  public async countAll(): Promise<number> {
    return this.index.total();
  }
}
```

```ts
// src/main.ts
import { firstValueFrom, of } from 'rxjs';
import { bootstrapAppContainer } from './cdi-container.gen';
import { OrderMatchBatch } from './order-search';

await using container = await bootstrapAppContainer();

const batch = await firstValueFrom(container.orderSearchEngine.search$(of('ord-')));
console.log(batch instanceof OrderMatchBatch, batch.count()); // true, 2
// Leaving `await using` disposes the main container and terminates the worker via `@PreDestroy()`
```

---

## Core Patterns

### 1. Execution Modes: Singleton, Pool & Stateful Sessions

`@RemoteWorker(options?)` supports three execution topologies and applies the matching scope automatically (`@Singleton()` for `'singleton'` and `'pool'`, `@WorkerSessionScoped()` for `'stateful'`). On `'pool'` workers, decorate fan-out methods with `@Broadcast(reducer)` to execute across all shards in parallel and reduce the results; on `'stateful'` workers, declare a factory interface extending `RemoteSessionFactory<Port>` and dispose each session via `await using`.

```ts
export interface PdfSessionFactory extends RemoteSessionFactory<PdfSession> {}

@RemoteWorker({ name: 'pdf-session', mode: 'stateful', maxConcurrentSessions: 8 })
export class PdfSessionWorker implements PdfSession {
  @PreDestroy()
  public cleanup(): void { /* runs inside worker on session dispose or port disconnect */ }
}
```

| Mode | Scope Applied | Main-Thread Injection | Behavior |
| :--- | :--- | :--- | :--- |
| `'singleton'` *(default)* | `@Singleton()` | Contract interface (`OrderSearchEngine`) | One warm worker holding resident state across multiplexed concurrent calls. |
| `'pool'` | `@Singleton()` | Contract interface (`OrderSearchEngine`) | Dispatches across `poolSize` (default `4`) workers using least-in-flight routing; supports `@Broadcast(reducer)`. |
| `'stateful'` | `@WorkerSessionScoped()` | `RemoteSessionFactory<Port>` subtype | `await using session = await factory.openSession()` opens an isolated `'worker-session'` child scope with worker-side `@PreDestroy()` cleanup. |

<details>
<summary>Full runnable example (sharded pool with @Broadcast + stateful session with await using)</summary>

```ts
import { PreDestroy, Singleton } from '@sateen/cdi';
import { Broadcast, type RemoteSessionFactory, RemoteWorker } from '@sateen/plugin-worker';
import { bootstrapAppContainer } from './cdi-container.gen';

// 1. Pooled worker with @Broadcast map-reduce
export interface CatalogSearchPool {
  countMatches(prefix: string): Promise<number>;
}

@RemoteWorker({ name: 'catalog-pool', mode: 'pool', poolSize: 4 })
export class CatalogSearchWorker implements CatalogSearchPool {
  @Broadcast(shardCounts => shardCounts.reduce((sum, count) => sum + count, 0))
  public async countMatches(prefix: string): Promise<number> {
    return prefix.length;
  }
}

// 2. Stateful session bean with isolated 'worker-session' child scope
export interface DocumentEditorSession {
  appendLine(text: string): Promise<number>;
}
export interface DocumentEditorSessionFactory extends RemoteSessionFactory<DocumentEditorSession> {}

@RemoteWorker({ name: 'editor-session', mode: 'stateful', maxConcurrentSessions: 16 })
export class DocumentEditorWorker implements DocumentEditorSession {
  private readonly lines: string[] = [];

  public async appendLine(text: string): Promise<number> {
    this.lines.push(text);
    return this.lines.length;
  }

  @PreDestroy()
  public releaseBuffers(): void {
    this.lines.length = 0;
  }
}

@Singleton()
export class WorkspaceCoordinator {
  public constructor(
    private readonly searchPool: CatalogSearchPool,
    private readonly editorFactory: DocumentEditorSessionFactory
  ) {}

  public async run(): Promise<number> {
    const matches = await this.searchPool.countMatches('inv-');
    await using session = await this.editorFactory.openSession();
    const lineCount = await session.appendLine(`Found ${matches} matches`);
    return lineCount; // Worker runs @PreDestroy() on exit
  }
}

await using container = await bootstrapAppContainer();
await container.workspaceCoordinator.run();
```

</details>

### 2. Multiplexed `Promise` RPC & Full-Duplex RxJS Streaming

Every worker connection multiplexes concurrent unary `Promise` calls and RxJS `Observable` streams over `u32` `channelId` frames (`CALL`, `STREAM_OPEN`, `INPUT_NEXT`/`ERROR`/`COMPLETE`, `OUTPUT_NEXT`/`ERROR`/`COMPLETE`, `STREAM_CANCEL`). Completing an upstream input `Observable` sends half-close `INPUT_COMPLETE` while downstream keeps emitting, whereas unsubscribing downstream immediately sends `STREAM_CANCEL` to tear down work inside the worker.

```ts
export interface LogStreamAnalyzer {
  // Server streaming (unary input -> Observable output)
  watchAlerts(tenantId: string): Observable<string>;
  // Full-duplex streaming (Observable input -> Observable output)
  filterStream$(lines$: Observable<string>, keyword: string): Observable<string>;
}
```

<details>
<summary>Full runnable example (full-duplex Observable stream with early downstream cancellation)</summary>

```ts
import { RemoteWorker } from '@sateen/plugin-worker';
import { filter, firstValueFrom, from, type Observable, take } from 'rxjs';
import { bootstrapAppContainer } from './cdi-container.gen';

export interface LogAnalyzer {
  filterStream$(lines$: Observable<string>, keyword: string): Observable<string>;
}

@RemoteWorker({ name: 'log-analyzer' })
export class LogAnalyzerWorker implements LogAnalyzer {
  public filterStream$(lines$: Observable<string>, keyword: string): Observable<string> {
    return lines$.pipe(filter(line => line.includes(keyword)));
  }
}

await using container = await bootstrapAppContainer();

// `take(1)` unsubscribes downstream and sends STREAM_CANCEL to the worker immediately
const firstError = await firstValueFrom(
  container.logAnalyzer.filterStream$(from(['INFO boot', 'ERROR timeout', 'ERROR retry']), 'ERROR').pipe(take(1))
);
console.log(firstError); // 'ERROR timeout'
```

</details>

### 3. Pass-by-Value Hydration with `@SerializableBean` & `ValueCodec`

Decorate pure value DTOs and custom `Error` subclasses with `@SerializableBean(typeId?)` so they ride on native `structuredClone` (preserving `Uint8Array`, `Map`, `Set`, and `Date` without JSON overhead) and automatically rehydrate their `Class.prototype` on the receiving thread. For third-party or custom-packed types, register an HMR-idempotent `ValueCodec` via `registerValueCodec`.

```ts
@SerializableBean('InvoiceSummary')
export class InvoiceSummary {
  public constructor(public readonly id: string, public readonly totalCents: number) {}
  public formattedTotal(): string { return `$${(this.totalCents / 100).toFixed(2)}`; }
}
```

<details>
<summary>Full runnable example (@SerializableBean Error subclass + custom ValueCodec registration)</summary>

```ts
import { registerValueCodec, SerializableBean, type ValueCodec } from '@sateen/plugin-worker';

@SerializableBean('OrderNotFoundError')
export class OrderNotFoundError extends Error {
  public constructor(public readonly orderId: string) {
    super(`Order not found: ${orderId}`);
    this.name = 'OrderNotFoundError';
  }
}

export class MoneyAmount {
  public constructor(
    public readonly cents: number,
    public readonly currency: string
  ) {}

  public label(): string {
    return `${this.currency} ${(this.cents / 100).toFixed(2)}`;
  }
}

export const moneyAmountCodec: ValueCodec<MoneyAmount, readonly [number, string]> = {
  typeId: 'MoneyAmount',
  target: MoneyAmount,
  toWire: value => [value.cents, value.currency] as const,
  fromWire: ([cents, currency]) => new MoneyAmount(cents, currency)
};

// HMR-idempotent for the same constructor; throws CONFIGURATION_ERROR on distinct-class typeId collision
registerValueCodec(moneyAmountCodec);
```

</details>

### 4. Zero-Copy Transferables, `SharedArrayBuffer` & `BinaryArena`

Use `@ZeroCopy()` on worker methods (or wrap individual values with `transfer(payload)`) to automatically unwrap `TypedArray` / `DataView` backing `ArrayBuffer` slabs, deduplicate shared backing buffers (avoiding `DataCloneError`), and skip `SharedArrayBuffer` or already-detached buffers. For multi-shard pool reads or large columnar batches, allocate shared/fallback memory with `createWorkerBuffer` or pack flat slabs with `BinaryArena`, `BinaryArenaReader`, and `StringTable`.

```ts
@RemoteWorker({ name: 'pdf-renderer' })
export class PdfRendererWorker implements PdfRenderer {
  @ZeroCopy()
  public async render(inputSlab: Transfer<Uint8Array>): Promise<Transfer<Uint8Array>> {
    const reader = new BinaryArenaReader(inputSlab);
    return transfer(new Uint8Array(reader.readU32(0)));
  }
}
```

<details>
<summary>Full runnable example (BinaryArena + StringTable packing and createWorkerBuffer)</summary>

```ts
import {
  BinaryArena,
  BinaryArenaReader,
  createWorkerBuffer,
  StringTable,
  type Transfer,
  transfer
} from '@sateen/plugin-worker';

// Pack columnar records + interned strings into one transferable ArrayBuffer
const strings = new StringTable();
const skuId = strings.intern('SKU-42');

const arena = new BinaryArena(1024);
const countOffset = arena.writeU32(1);
const skuOffset = arena.writeU32(skuId);
const priceOffset = arena.writeF64(49.99);
const stringSlice = arena.writeBytes(strings.encode());

const slab: Transfer<ArrayBuffer> = transfer(arena.toTransferableBuffer());

// Decode on the worker side with zero copies
const reader = new BinaryArenaReader(new Uint8Array(slab));
const count = reader.readU32(countOffset);
const decodedStrings = StringTable.decode(reader.readBytes(stringSlice.offset, stringSlice.length));
console.log(count, decodedStrings.get(reader.readU32(skuOffset)), reader.readF64(priceOffset));

// Allocate SharedArrayBuffer when crossOriginIsolated (Node/Electron/COOP+COEP), else ArrayBuffer
const sharedSlab = createWorkerBuffer(4096);
console.log(sharedSlab.shared, sharedSlab.bytes.byteLength);
```

</details>

### 5. Crash Supervision, Keep-Alive & Inline Fallback

When a worker emits `error`, `messageerror`, or exits unexpectedly, in-flight calls and streams reject with `WorkerCrashedError`, the dead slot is evicted, and the next call respawns a fresh worker lazily. Configure `keepAlive: 'per-call'` or `{ idleTimeoutMs }` to reclaim worker memory while idle, and set `fallback: 'inline'` (with `inlineFactory` on manual clients) when running in SSR or environments without `globalThis.Worker`.

```ts
@RemoteWorker({
  name: 'report-builder',
  keepAlive: { idleTimeoutMs: 60_000 },
  fallback: 'inline'
})
export class ReportBuilderWorker implements ReportBuilder { /* ... */ }
```

<details>
<summary>Full runnable example (manual createRemoteWorkerClient with idle eviction and inline fallback)</summary>

```ts
import { createRemoteWorkerClient, WorkerCrashedError } from '@sateen/plugin-worker';

interface PdfBuilder {
  build(invoiceId: string): Promise<string>;
}

await using client = createRemoteWorkerClient<PdfBuilder>({
  targetName: 'pdf-builder',
  mode: 'singleton',
  keepAlive: { idleTimeoutMs: 30_000 },
  fallback: 'inline',
  requiresGlobalWorker: true,
  inlineFactory: () => ({
    build: async invoiceId => `inline-pdf:${invoiceId}`
  }),
  workerFactory: () => new Worker(new URL('./cdi-pdf-builder.worker.gen.js', import.meta.url), { type: 'module' })
});

try {
  console.log(await client.proxy.build('inv-42'));
} catch (error) {
  if (error instanceof WorkerCrashedError) {
    // Next call respawns a clean worker automatically
    console.log(await client.proxy.build('inv-42'));
  }
}
```

</details>

### 6. Single-Pass Codegen & ESM/CJS/Capacitor URL Portability

`WorkerCdiExtension` auto-discovers via `"cdiExtension": "./dist/codegen.cjs"` and runs inside `sateen generate` with no second build step. Configure `plugins.worker` in `beans.json` / `sateen.config.json` to override `enabled` (default `true`) or `moduleFormat` (`'auto'` inspects `tsconfig.json` `compilerOptions.module`, emitting pure CommonJS `__filename` resolution under `'cjs'` to avoid `TS1343` in Jest, and bundler-friendly `import.meta.url` guarded by `isDirectWorkerBaseUrl` + `resolveWorkerScriptUrl` under `'esm'` for browsers and `capacitor://localhost` / `ionic://localhost` WebViews).

```json
{
  "plugins": {
    "worker": {
      "enabled": true,
      "moduleFormat": "auto"
    }
  }
}
```

<details>
<summary>Full runnable example (portable URL resolution + scoped WorkerFactory override)</summary>

```ts
import {
  isDirectWorkerBaseUrl,
  resolveWorkerScriptUrl,
  useWorkerFactoryOverride
} from '@sateen/plugin-worker';

// Works across Vite/esbuild ESM, CommonJS/ts-jest, and Capacitor/Ionic WebViews:
const workerUrl = resolveWorkerScriptUrl('./cdi-order-search.worker.gen.js', {
  metaUrl: isDirectWorkerBaseUrl(import.meta.url) ? import.meta.url : undefined,
  locationHref: 'capacitor://localhost/orders'
});
console.log(workerUrl.href); // 'capacitor://localhost/cdi-order-search.worker.gen.js'

// Intercept worker creation inside generated client stubs (disposes synchronously via `using`):
{
  using _override = useWorkerFactoryOverride(ctx => {
    const resolved = ctx?.resolveScriptUrl?.();
    return new Worker(resolved ?? workerUrl, { type: 'module' });
  });
  // Generated client stubs created or spawned here use the custom factory
}
```

</details>

---

## Configuration & API Surface

### `@sateen/plugin-worker` — Decorators & Remote Options

| Export | Options / Signature | Defaults & Notes |
| :--- | :--- | :--- |
| `@RemoteWorker(options?)` | `name?`, `mode?`, `poolSize?`, `maxConcurrentSessions?`, `keepAlive?`, `fallback?` | Defaults: `name = deriveWorkerSliceName(Class.name)`, `mode = 'singleton'`, `poolSize = 4`, `maxConcurrentSessions = undefined` (unbounded), `keepAlive = 'permanent'`, `fallback = 'error'`. |
| `@Broadcast(reducer)` | `(shardResults: readonly ShardResultType[]) => AggregatedType` | Fans out calls across all shards on `mode: 'pool'` workers and reduces results. |
| `@ZeroCopy()` | Method decorator | Auto-scans outgoing arguments and incoming return/stream values for transferable `ArrayBuffer` slabs. |
| `@SerializableBean(typeId?)` | `typeId?: string` (defaults to `Class.name`) | Registers a pure DTO or `Error` subclass for prototype rehydration across `structuredClone`. |
| `@WorkerSessionScoped()` | Custom CDI scope (`'worker-session'`) | Applied automatically to `mode: 'stateful'` `@RemoteWorker` beans and collaborator beans scoped to a session. |
| `RemoteSessionFactory<Port>` / `RemoteSessionHandle<Port>` | `openSession(): Promise<RemoteSessionHandle<Port>>` | Handle exposes `Port & AsyncDisposable & { disposeSession(): Promise<void> }`. |

### `@sateen/plugin-worker` — Runtime, Memory, Serialization, URL & Errors

| Group | Exports |
| :--- | :--- |
| **Client & Host Runtime** | `createRemoteWorkerClient`, `createRemoteSessionFactory`, `attachWorkerHost`, `adaptWorkerEndpoint`, `isWorkerWireFrame`, `RemoteWorkerClientOptions`, `RemoteWorkerClientHandle`, `ManagedRemoteSessionFactory`, `WorkerHostScopeParent`, `WorkerHostTargetBinding`, `WorkerHostSubscription`, `WorkerEndpointLike`, `NormalizedWorkerEndpoint`, `WorkerClock`, `WorkerWireFrame` (and all 11 frame types). |
| **Zero-Copy Memory** | `transfer`, `type Transfer<T>`, `extractTransferables`, `ExtractTransferablesOptions`, `createWorkerBuffer`, `WorkerBufferOptions`, `AllocatedWorkerBuffer`, `BinaryArena`, `BinaryArenaReader`, `ArenaByteSlice`, `StringTable`. |
| **Serialization & Metadata** | `registerSerializableBean`, `getSerializableBeanTypeId`, `registerValueCodec`, `type ValueCodec`, `encodeWirePayload`, `decodeWirePayload`, `deriveWorkerSliceName`, `getRemoteWorkerMetadata`, `getAllBroadcastReducers`, `getMethodBroadcastReducer`, `getZeroCopyMethods`, `hasZeroCopyMethod`. |
| **URL Portability & Overrides** | `resolveWorkerScriptUrl`, `ResolveWorkerScriptUrlOptions`, `isDirectWorkerBaseUrl`, `useWorkerFactoryOverride`, `getWorkerFactoryOverride`, `WorkerFactory`, `WorkerSpawnContext`, `WorkerFactoryOverrideHandle`. |
| **Errors** | `WorkerCrashedError` (`targetName`, `causeReason`), `WorkerSessionLimitError` (`targetName`, `maxConcurrentSessions`), `WorkerUnavailableError` (`targetName`). |

### `@sateen/plugin-worker/codegen`

| Export | Type / Signature | Default / Notes |
| :--- | :--- | :--- |
| `WorkerCdiExtension` | `new (options?: WorkerCdiExtensionOptions)` | `CdiExtension` (`name = '@sateen/plugin-worker/codegen'`) handling purity validation, main-thread vetoes, and worker/client codegen. |
| `createWorkerCdiExtension` | `(options?: WorkerCdiExtensionOptions) => WorkerCdiExtension` | Programmatic factory (`enabled = true`, `moduleFormat = 'auto'`, optional `rootDir`, `outputPath`, `readOnlyCheck`). |
| `createAutoDiscoveredCdiExtension` | `(context) => CdiExtension` | Auto-discovery entrypoint declared in `"cdiExtension": "./dist/codegen.cjs"`. |
| `CdiWorkerPluginConfig` | `{ readonly enabled?: boolean; readonly moduleFormat?: WorkerModuleFormat }` | `CdiPluginConfigs.worker` module augmentation (`enabled` defaults to `true`; `moduleFormat`: `'auto' \| 'esm' \| 'cjs'`). |

### `@sateen/plugin-worker/testing`

| Export | Signature / Members | Notes |
| :--- | :--- | :--- |
| `createWorkerLoopbackBridge` | `(source: TestDeployment \| (() => Promise<TestDeployment> \| TestDeployment)) => WorkerLoopbackBridge` | Real Node `MessageChannel` loopback executing real `postMessage`, `structuredClone`, and `Transferable` detachment. |
| `WorkerLoopbackBridge` | `createClient`, `createSessionFactory`, `createWorkerFactory`, `installWorkerFactoryOverride`, `crashActiveWorkers`, `simulateTransportDisconnect`, `dispose`, `[Symbol.asyncDispose]` | Pass a factory function `() => TestDeployment.create()...boot()` to give each pool shard its own isolated `TestDeployment`. |

---

## Testing

`@sateen/plugin-worker/testing` runs real Node `MessageChannel` ports in-process—verifying `structuredClone`, `@SerializableBean` hydration, `Transferable` detachment, RxJS cancellation, `@Broadcast` pools, crash recovery, and generated client stubs (`bridge.installWorkerFactoryOverride(...)`) without spawning OS worker files:

```ts
await using workerDeployment = await TestDeployment.create()
  .addClasses(OrderIndex, OrderSearchWorkerBean)
  .boot();
await using bridge = createWorkerLoopbackBridge(workerDeployment);

const client = bridge.createClient<OrderSearchEngine>(OrderSearchWorkerBean);
const batch = await firstValueFrom(client.search$(of('ord-')));
expect(batch).toBeInstanceOf(OrderMatchBatch);
expect(batch.count()).toBe(2);
```

<details>
<summary>Full runnable example (testing stateful sessions, worker crashes, and generated client stub overrides)</summary>

```ts
import { createWorkerLoopbackBridge } from '@sateen/plugin-worker/testing';
import { WorkerCrashedError } from '@sateen/plugin-worker';
import { TestDeployment } from '@sateen/test-harness';
import { firstValueFrom, of } from 'rxjs';
import { expect, it } from 'vitest';
import {
  DocumentEditorWorker,
  type DocumentEditorSession,
  OrderIndex,
  OrderMatchBatch,
  type OrderSearchEngine,
  OrderSearchWorkerBean
} from './order-search';

it('exercises RPC, Observable streams, stateful @PreDestroy, and crash respawn over MessageChannel', async () => {
  await using deployment = await TestDeployment.create()
    .addClasses(OrderIndex, OrderSearchWorkerBean, DocumentEditorWorker)
    .boot();
  await using bridge = createWorkerLoopbackBridge(deployment);

  // 1. Direct loopback client with prototype rehydration
  const search = bridge.createClient<OrderSearchEngine>(OrderSearchWorkerBean);
  const batch = await firstValueFrom(search.search$(of('ord-')));
  expect(batch).toBeInstanceOf(OrderMatchBatch);

  // 2. Stateful session lifecycle + automatic worker-side @PreDestroy() on exit
  const factory = bridge.createSessionFactory<DocumentEditorSession>(DocumentEditorWorker);
  await using session = await factory.openSession();
  expect(await session.appendLine('hello')).toBe(1);

  // 3. Crash supervision & lazy respawn
  const pending = search.countAll();
  bridge.crashActiveWorkers('OOM');
  await expect(pending).rejects.toThrow(WorkerCrashedError);
  expect(await search.countAll()).toBe(3); // Respawned cleanly on next call

  // 4. Intercept generated `cdi-container.worker-client.gen.ts` stubs in Jest/Vitest:
  using _override = bridge.installWorkerFactoryOverride(OrderSearchWorkerBean, DocumentEditorWorker);
  // Any generated client stub resolved while `_override` is in scope routes over this bridge
});
```

</details>

---

## Diagnostics & Common Pitfalls

| Error Code / Runtime Error | Cause | Fix |
| :--- | :--- | :--- |
| `NON_SERIALIZABLE_WORKER_BEAN` (`96520`) | A `@SerializableBean` class also carries a stateful CDI class decorator (`@Singleton`, `@RequestScoped`, `@RemoteWorker`, etc.), a DI member decorator (`@Inject`, `@PostConstruct`, `@Observes`), an `inject()` initializer, or injects a CDI bean / wrapper (`Provider`, `Event`, `Instance`). | Keep `@SerializableBean` classes as pure pass-by-value DTOs (or `Error` subclasses) with plain value fields only. |
| `CONFIGURATION_ERROR` (`96517`) | Two distinct classes registered the same `@SerializableBean(typeId)` or `ValueCodec.typeId`. | Assign a unique, stable `typeId` string per distinct class. |
| `WorkerUnavailableError` | `globalThis.Worker` is missing (SSR / Jest without loopback override) and `fallback` is `'error'` (default). | Set `fallback: 'inline'` for SSR fallback, or install `bridge.installWorkerFactoryOverride(...)` in tests. |
| `WorkerCrashedError` | The underlying worker crashed, emitted `messageerror`, or closed while calls/streams were active. | Catch and retry—the dead slot is evicted automatically and the next call spawns a fresh worker. |
| `WorkerSessionLimitError` | Concurrent open sessions on a `mode: 'stateful'` worker reached its opt-in `maxConcurrentSessions` ceiling. | Dispose finished sessions with `await using` / `disposeSession()` or raise `maxConcurrentSessions`. |
| `TS1343` (`import.meta` in CommonJS / `ts-jest`) | Generated worker client stubs emitted `import.meta.url` under a CommonJS TypeScript build. | Leave `plugins.worker.moduleFormat` on `'auto'` (detects `CommonJS` from `tsconfig.json`) or explicitly set `"moduleFormat": "cjs"`. |

---

## Under the Hood

<details>
<summary>How single-pass worker bundle splitting, main-thread vetoing, and frame multiplexing work</summary>

1. **Single-Pass Graph Partitioning (`WorkerCdiExtension`)**:
   - In `discovery(ctx)`, `WorkerCdiExtension` scans workspace ASTs (and IDE unsaved buffers in `readOnlyCheck` mode) for `@RemoteWorker`, `@SerializableBean`, `@Broadcast`, `@ZeroCopy`, and `RemoteSessionFactory` interfaces.
   - It computes per-slice transitive dependency closures with `BeanGraphBuilder`. Every `@RemoteWorker` bean and every worker-exclusive collaborator not reachable from main-thread beans is vetoed from the main-thread container in `enhancement(ctx)`, while shared collaborators stay available on both sides.
   - For each worker slice, it emits `cdi-<slice>.worker.gen.ts` containing an isolated self-shaking `WorkerSlice` container, a `bootWorkerHostOnEndpoint(endpoint)` function, and automatic startup when `globalThis instanceof DedicatedWorkerGlobalScope`.
   - For the main thread, it emits `cdi-container.worker-client.gen.ts` declaring `@Singleton()` client stubs registered via `registerServiceProvider`, each tearing down its worker cluster inside `@PreDestroy()`.
2. **Transport-Agnostic Wire Protocol**: `adaptWorkerEndpoint` normalizes Web `Worker` / `MessagePort` (`addEventListener`) and Node `node:worker_threads` (`on`/`off`) behind one `NormalizedWorkerEndpoint`. All 11 `WorkerWireFrame` variants share a `u32` `channelId` so arbitrarily many RPCs and streams share a single worker port concurrently.
3. **Zero-Cost Pass-Through Cloning**: `encodeWirePayload` and `decodeWirePayload` pass `ArrayBuffer`, `TypedArray`, `DataView`, `SharedArrayBuffer`, `Date`, and `RegExp` straight through in `O(1)` without copying, wrapping only `@SerializableBean`, `ValueCodec`, and `Error` instances in lightweight tagged envelopes.

</details>

---

## Related Guides

- [Official Plugins Hub](../../../docs/plugins.md)
- [Lazy Loading & Code Splitting](../../../docs/core-cdi/lazy-and-code-splitting.md)
- [In-Container Testing with `TestDeployment`](../../../docs/testing/test-deployment.md)
- [SPI & Build-Compatible Extensions](../../../docs/architecture/spi-and-extensions.md)
