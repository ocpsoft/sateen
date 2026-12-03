# @sateen/plugin-worker

Jakarta EJB-style `@RemoteWorker` session beans (`singleton`, `pool`, `stateful`), `@SerializableBean` prototype hydration, zero-copy `Transfer<T>` and `BinaryArena` memory, multiplexed RxJS `Observable` streaming, single-pass worker bundle splitting, and `MessageChannel` loopback testing for `@sateen/cdi`.

[Full Guide](./docs/guide.md) &nbsp;·&nbsp; [Plugins Hub](../../docs/plugins.md) &nbsp;·&nbsp; [Docs Hub](../../docs/README.md) &nbsp;·&nbsp; [Apache-2.0](./LICENSE)

---

## Install

```bash
pnpm add @sateen/cdi @sateen/plugin-worker rxjs
pnpm add -D @sateen/test-harness
```

## Quickstart

Declare a `@SerializableBean` DTO, a contract interface, and a `@RemoteWorker` implementation—`sateen generate` automatically emits an isolated worker bundle (`cdi-order-search.worker.gen.ts`) and a main-thread client stub so consumers inject the interface directly:

```ts
import { RemoteWorker, SerializableBean } from '@sateen/plugin-worker';
import { map, type Observable } from 'rxjs';

@SerializableBean('OrderMatch')
export class OrderMatch {
  public constructor(public readonly ids: readonly string[]) {}
  public count(): number { return this.ids.length; }
}

export interface OrderSearchEngine {
  search$(queries$: Observable<string>): Observable<OrderMatch>;
}

@RemoteWorker({ name: 'order-search', mode: 'pool', poolSize: 4 })
export class WorkerOrderSearchEngine implements OrderSearchEngine {
  public search$(queries$: Observable<string>): Observable<OrderMatch> {
    return queries$.pipe(map(query => new OrderMatch([`order:${query}`])));
  }
}

// Main-thread consumer injects `OrderSearchEngine`; generated `@PreDestroy()` terminates workers on container.dispose():
// await using container = await bootstrapAppContainer();
```

## What's Included

- **Three EJB-style execution modes** — `mode: 'singleton'` (warm stateful worker), `mode: 'pool'` (least-in-flight worker pool + `@Broadcast` map-reduce), and `mode: 'stateful'` (`RemoteSessionFactory<T>` with isolated `'worker-session'` scopes) ([Execution Modes](./docs/guide.md#1-execution-modes-singleton-pool--stateful-sessions)).
- **Multiplexed RPC & full-duplex RxJS streaming** — Concurrent `u32` `channelId` multiplexing over Web `Worker`, `MessagePort`, and `node:worker_threads` with half-close vs. cancellation semantics ([RPC & Streaming](./docs/guide.md#2-multiplexed-promise-rpc--full-duplex-rxjs-streaming)).
- **`@SerializableBean` & `ValueCodec` hydration** — Restores class prototypes and custom codecs over native `structuredClone`, guarded at compile time by `NON_SERIALIZABLE_WORKER_BEAN` (`96520`) ([Value Hydration](./docs/guide.md#3-pass-by-value-hydration-with-serializablebean--valuecodec)).
- **Zero-copy memory & columnar packing** — `@ZeroCopy()`, `transfer(...)`, `createWorkerBuffer` (`SharedArrayBuffer` with `ArrayBuffer` fallback), `BinaryArena`, and `StringTable` ([Zero-Copy Memory](./docs/guide.md#4-zero-copy-transferables-sharedarraybuffer--binaryarena)).
- **ESM, CommonJS/Jest & Capacitor portability** — Auto-detected `moduleFormat: 'auto' | 'esm' | 'cjs'`, `resolveWorkerScriptUrl`, and `useWorkerFactoryOverride` ([Codegen & Portability](./docs/guide.md#6-single-pass-codegen--esmcjscapacitor-url-portability)).
- **Real `MessageChannel` loopback testing** — Test RPCs, streams, crashes, transferables, and generated client stubs in memory via `createWorkerLoopbackBridge` ([Testing](./docs/guide.md#testing)).

## Exported Subpaths

| Subpath | Purpose |
| :--- | :--- |
| `@sateen/plugin-worker` | `@RemoteWorker`, `@Broadcast`, `@ZeroCopy`, `@SerializableBean`, `@WorkerSessionScoped`, `createRemoteWorkerClient`, `createRemoteSessionFactory`, `attachWorkerHost`, memory (`transfer`, `createWorkerBuffer`, `BinaryArena`, `StringTable`), serialization (`registerValueCodec`), URL portability (`resolveWorkerScriptUrl`, `useWorkerFactoryOverride`), and errors. |
| `@sateen/plugin-worker/codegen` | Single-pass `WorkerCdiExtension`, `createWorkerCdiExtension`, `createAutoDiscoveredCdiExtension`, `CdiWorkerPluginConfig`, and `WorkerModuleFormat`. |
| `@sateen/plugin-worker/testing` | `createWorkerLoopbackBridge`, `WorkerLoopbackBridge`, and `WorkerDeploymentSource` over real Node `MessageChannel` ports. |

## Documentation

- [Web Worker & RxJS Bridge Guide](./docs/guide.md)
- [Official Plugins Hub](../../docs/plugins.md)
- [Sateen Documentation Hub](../../docs/README.md)
- [Apache-2.0 License](./LICENSE)
