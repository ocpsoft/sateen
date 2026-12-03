# `@sateen/plugin-worker` Rules

Follow these rules when offloading work to Web Workers or Node worker threads with `@sateen/cdi`:

1. **Only Offload Genuinely CPU-Heavy Work (Proportionality Gate)**:
   - Apply `@RemoteWorker` only to genuinely CPU-bound, main-thread-blocking, or large-dataset pipelines (search/indexing, PDF/image rendering, parsing large slabs, simulations).
   - Never wrap trivial fast sync helpers, small mappers, or I/O-only wrappers in `@RemoteWorker`—serialization and message-passing overhead outweighs any concurrency benefit.

2. **Separate Remote Session Beans (`@RemoteWorker`) from Value DTOs (`@SerializableBean`)**:
   - Choose the simplest topology: `'singleton'` (resident worker state), `'pool'` (`poolSize` + `@Broadcast(reducer)` map-reduce), or `'stateful'` (`RemoteSessionFactory<Port>` + `@WorkerSessionScoped()` disposed via `await using`).
   - Keep `@SerializableBean(typeId?)` classes strictly pure pass-by-value DTOs or `Error` subclasses with unique `typeId`s (`CONFIGURATION_ERROR` `96517`)—never add `@Singleton()`, `@Inject()`, `@PostConstruct()`, or bean dependencies (`NON_SERIALIZABLE_WORKER_BEAN` `96520`). Use `registerValueCodec` for third-party value classes.

3. **Use Zero-Copy Memory for Large Payloads & Keep Builds Portable**:
   - Use `@ZeroCopy()`, `Transfer<T>` / `transfer(...)`, `createWorkerBuffer`, `BinaryArena` / `BinaryArenaReader`, and `StringTable` for large binary/columnar payloads instead of copying arrays across threads.
   - Keep `plugins.worker.moduleFormat` on `'auto'` (portable across ESM, CJS/Jest, and Capacitor/Ionic via `resolveWorkerScriptUrl`), set `fallback: 'inline'` when SSR lacks `globalThis.Worker`, and handle `WorkerCrashedError` / `WorkerSessionLimitError` / `WorkerUnavailableError`.

4. **Test with `createWorkerLoopbackBridge` (Zero Hand-Mocked Workers)**:
   - Exercise real `postMessage`, `structuredClone`, `@SerializableBean` hydration, `Transferable` detachment, RxJS cancellation, crashes, and generated client stubs (`installWorkerFactoryOverride`) in-process using `createWorkerLoopbackBridge` from `@sateen/plugin-worker/testing` with `TestDeployment`.

See [Package README](../README.md) and [Web Worker & RxJS Bridge Guide](../docs/guide.md) for full examples.
