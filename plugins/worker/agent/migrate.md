# Strangler-Fig Migration Playbook: `@sateen/plugin-worker`

Adopt `@sateen/plugin-worker` incrementally inside an existing browser, Electron, Capacitor, or Node codebase—replacing hand-rolled `.worker.ts` `postMessage` switches or isolating profiled CPU hotspots one slice at a time.

## Leave Untouched

Do **not** move the following onto `@RemoteWorker` threads:
- Fast synchronous helpers (< a few milliseconds), small mappers/formatters, and lightweight I/O wrappers—structured-clone and RPC overhead outweigh thread offloading.
- DOM manipulation, UI component state, and framework hooks—keep them on the main thread.
- Pure computational kernels (parsers, search scorers, math engines) should stay plain TypeScript functions/classes injected *inside* the worker bean rather than coupled to worker messaging APIs.

## Phase 1: Profile & Extract One Worker Seam

1. Confirm a real CPU bottleneck or choose one existing manual `new Worker(...)` file to strangle first.
2. Define a narrow async / RxJS `Observable` contract interface (`OrderSearchEngine`) and mark any class payloads crossing the thread boundary with `@SerializableBean('...')` (pure value DTOs or `Error` subclasses only—no DI decorators or bean dependencies, avoiding `NON_SERIALIZABLE_WORKER_BEAN` `96520`).
3. Wrap the worker implementation in `@RemoteWorker({ name: 'order-search', mode: 'singleton' })`, injecting worker-only dependencies via standard constructor DI:

```ts
import { RemoteWorker, SerializableBean } from '@sateen/plugin-worker';

@SerializableBean('OrderMatchBatch')
export class OrderMatchBatch {
  public constructor(public readonly orderIds: readonly string[]) {}
}

export interface OrderSearchEngine {
  findByPrefix(prefix: string): Promise<OrderMatchBatch>;
}

@RemoteWorker({ name: 'order-search', mode: 'singleton' })
export class OrderSearchWorker implements OrderSearchEngine {
  public async findByPrefix(prefix: string): Promise<OrderMatchBatch> {
    return new OrderMatchBatch([`${prefix}:1`]);
  }
}
```

## Phase 2: Replace Manual `postMessage` Plumbing with Generated Stubs

1. Run `npx sateen generate`—`WorkerCdiExtension` emits `cdi-order-search.worker.gen.ts` and `cdi-container.worker-client.gen.ts` in one pass while vetoing worker-only collaborators out of the main-thread bundle.
2. Inject `OrderSearchEngine` into main-thread services and delete the hand-maintained `.worker.ts` switch, manual correlation IDs, and `worker.terminate()` teardown (now handled by `container.dispose()`).
3. Keep `plugins.worker.moduleFormat` on `'auto'` so ESM browsers, CommonJS/Jest, and Capacitor WebViews resolve worker URLs without extra config; set `fallback: 'inline'` if SSR runs without `globalThis.Worker`.

## Phase 3: Scale Topologies, Zero-Copy Memory & Loopback Tests

1. Upgrade stateless CPU-heavy pipelines to `mode: 'pool'` (+ `@Broadcast`) or isolated per-document workloads to `mode: 'stateful'` (`RemoteSessionFactory<Port>` + `await using`).
2. Replace large binary/array copies with `@ZeroCopy()`, `Transfer<T>` / `transfer(...)`, `BinaryArena`, and `StringTable`.
3. Lock worker RPCs, streams, crashes, and generated client stubs in Vitest/Jest with real Node `MessageChannel` ports via `createWorkerLoopbackBridge`:

```ts
import { createWorkerLoopbackBridge } from '@sateen/plugin-worker/testing';
import { TestDeployment } from '@sateen/test-harness';

await using workerDeployment = await TestDeployment.create().addClasses(OrderSearchWorker).boot();
await using bridge = createWorkerLoopbackBridge(workerDeployment);
const client = bridge.createClient<OrderSearchEngine>(OrderSearchWorker);
```

## Verification Gate

- Run `npx sateen check`, confirm zero `96520` / `96517` diagnostics, verify main-thread bundles exclude worker-only code, and confirm `createWorkerLoopbackBridge` tests pass.
- Reference: [Package README](../README.md) · [Web Worker & RxJS Bridge Guide](../docs/guide.md)
