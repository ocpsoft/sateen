/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { isObservable, Observable } from 'rxjs';
import type {
  BroadcastReducer,
  RemoteSessionFactory,
  RemoteSessionHandle,
  RemoteWorkerMode,
  WorkerFallbackMode,
  WorkerKeepAlivePolicy
} from './decorators';
import { WorkerCrashedError, WorkerUnavailableError } from './errors';
import { extractTransferables } from './memory';
import { encodeWirePayload } from './serialization';
import { systemWorkerClock, type WorkerClock, WorkerSlotSupervisor } from './worker-slot-supervisor';
import { getWorkerFactoryOverride, type WorkerFactory, type WorkerSpawnContext } from './worker-url';

export type { WorkerClock } from './worker-slot-supervisor';

/**
 * Configuration passed to {@link createRemoteWorkerClient} and {@link createRemoteSessionFactory}.
 */
export type RemoteWorkerClientOptions<PortType extends object> = {
  /**
   * Logical `@RemoteWorker` slice identifier.
   */
  readonly targetName: string;

  /**
   * Execution topology (`'singleton'`, `'pool'`, or `'stateful'`).
   */
  readonly mode?: RemoteWorkerMode;

  /**
   * Number of worker shards when `mode` is `'pool'` (defaults to `4`).
   */
  readonly poolSize?: number;

  /**
   * Worker retention policy (`'permanent'` by default).
   */
  readonly keepAlive?: WorkerKeepAlivePolicy;

  /**
   * Fallback mode when `Worker` is unavailable (`'error'` by default).
   */
  readonly fallback?: WorkerFallbackMode;

  /**
   * Explicit override indicating whether Web `Worker` execution is available.
   */
  readonly workerAvailable?: boolean;

  /**
   * When `true` (used by generated browser `new Worker(...)` stubs), checks `typeof globalThis.Worker === 'function'`
   * unless overridden via {@link useWorkerFactoryOverride} or explicit `workerAvailable`.
   */
  readonly requiresGlobalWorker?: boolean;

  /**
   * Optional lazy URL resolver forwarded via {@link WorkerSpawnContext.resolveScriptUrl} to custom {@link WorkerFactory} overrides.
   */
  readonly resolveScriptUrl?: () => URL;

  /**
   * Factory spawning a new worker endpoint (`() => new Worker(new URL('./cdi-<slice>.worker.gen', import.meta.url), { type: 'module' })`).
   */
  readonly workerFactory?: WorkerFactory;

  /**
   * Optional main-thread fallback bean factory invoked when `Worker` is unavailable and `fallback === 'inline'`.
   */
  readonly inlineFactory?: () => PortType | Promise<PortType>;

  /**
   * Method names returning RxJS `Observable<Out>` (used for zero-argument or non-`Observable`-input server-streaming methods).
   */
  readonly observableMethods?: readonly string[];

  /**
   * Method names decorated with `@ZeroCopy()`.
   */
  readonly zeroCopyMethods?: readonly string[];

  /**
   * Map of `@Broadcast(reducer)` methods on a `'pool'` worker.
   */
  readonly broadcastReducers?: Readonly<Record<string, BroadcastReducer<unknown, unknown>>>;

  /**
   * Optional timer clock override for deterministic idle-eviction testing.
   */
  readonly clock?: WorkerClock;
};

/**
 * Managed remote worker client handle wrapping a typed service `proxy` and lifecycle `dispose()` teardown.
 */
export interface RemoteWorkerClientHandle<PortType extends object> extends AsyncDisposable {
  /**
   * Typed proxy implementing `PortType` over multiplexed RPC and RxJS `Observable` streams.
   */
  readonly proxy: PortType;

  /**
   * Terminates all pooled/singleton workers managed by this client.
   */
  dispose(): Promise<void>;
}

/**
 * Managed `@Stateful` remote worker session factory handle with `openSession()` and `dispose()`.
 */
export interface ManagedRemoteSessionFactory<PortType extends object>
  extends RemoteSessionFactory<PortType>,
    AsyncDisposable {
  /**
   * Terminates the underlying session worker endpoint.
   */
  dispose(): Promise<void>;
}

function createUnavailableDualHandle(targetName: string): unknown {
  const obs = new Observable<never>(subscriber => {
    subscriber.error(new WorkerUnavailableError(targetName));
  });
  return new Proxy(obs, {
    get(target, prop, receiver) {
      if (prop === 'then') {
        return (onfulfilled?: ((value: never) => unknown) | null, onrejected?: ((reason: unknown) => unknown) | null) =>
          Promise.reject(new WorkerUnavailableError(targetName)).then(onfulfilled, onrejected);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

class SupervisorCluster<PortType extends object> {
  private readonly mode: RemoteWorkerMode;
  private readonly poolSize: number;
  private readonly keepAlive: WorkerKeepAlivePolicy;
  private readonly fallback: WorkerFallbackMode;
  private readonly clock: WorkerClock;
  private readonly observableMethods: ReadonlySet<string>;
  private readonly zeroCopyMethods: ReadonlySet<string>;
  private readonly broadcastReducers: ReadonlyMap<string, BroadcastReducer<unknown, unknown>>;
  private readonly slots: Array<WorkerSlotSupervisor | undefined>;
  private roundRobinCursor = 0;
  private inlineImmediateInstance: PortType | undefined;
  private inlineInstancePromise: Promise<PortType> | undefined;

  public constructor(private readonly options: RemoteWorkerClientOptions<PortType>) {
    this.mode = options.mode ?? 'singleton';
    this.poolSize = this.mode === 'pool' ? Math.max(1, options.poolSize ?? 4) : 1;
    this.keepAlive = options.keepAlive ?? 'permanent';
    this.fallback = options.fallback ?? 'error';
    this.clock = options.clock ?? systemWorkerClock;
    this.observableMethods = new Set(options.observableMethods ?? []);
    this.zeroCopyMethods = new Set(options.zeroCopyMethods ?? []);
    this.broadcastReducers = new Map(Object.entries(options.broadcastReducers ?? {}));
    this.slots = new Array<WorkerSlotSupervisor | undefined>(this.poolSize).fill(undefined);
  }

  public get isWorkerRuntimeAvailable(): boolean {
    if (getWorkerFactoryOverride() !== undefined) {
      return true;
    }
    if (this.options.workerAvailable !== undefined) {
      return this.options.workerAvailable;
    }
    if (this.options.requiresGlobalWorker === true) {
      return typeof (globalThis as { readonly Worker?: unknown }).Worker === 'function';
    }
    return this.options.workerFactory !== undefined;
  }

  public createProxy(pinnedSession?: { readonly slot: WorkerSlotSupervisor; readonly sessionId: number }): PortType {
    return new Proxy({} as PortType, {
      get: (_target, prop) => {
        if (typeof prop === 'symbol' || prop === 'then') {
          return undefined;
        }
        return (...args: unknown[]) => this.invokeMethod(prop, args, pinnedSession);
      }
    });
  }

  public async openStatefulSession(): Promise<RemoteSessionHandle<PortType>> {
    if (!this.isWorkerRuntimeAvailable) {
      throw new WorkerUnavailableError(this.options.targetName);
    }
    const slot = this.acquireSlot();
    slot.activeSessions += 1;
    let sessionId: number;
    try {
      sessionId = (await slot.sendUnaryRequest(channelId => ({
        type: 'SESSION_OPEN',
        channelId,
        targetName: this.options.targetName
      }))) as number;
    } catch (err) {
      slot.activeSessions = Math.max(0, slot.activeSessions - 1);
      slot.checkIdlePolicyAfterCompletion();
      throw err;
    }

    let sessionDisposed = false;
    const disposeSession = async (): Promise<void> => {
      if (sessionDisposed) {
        return;
      }
      sessionDisposed = true;
      slot.activeSessions = Math.max(0, slot.activeSessions - 1);
      if (!slot.dead) {
        await slot.sendUnaryRequest(channelId => ({
          type: 'SESSION_DISPOSE',
          channelId,
          sessionId
        }));
      }
    };

    const baseProxy = this.createProxy({ slot, sessionId });
    return new Proxy(baseProxy, {
      get: (_target, prop) => {
        if (prop === Symbol.asyncDispose || prop === 'disposeSession') {
          return disposeSession;
        }
        if (prop === 'then' || typeof prop === 'symbol') {
          return undefined;
        }
        return (...args: unknown[]) => this.invokeMethod(prop, args, { slot, sessionId });
      }
    }) as RemoteSessionHandle<PortType>;
  }

  public async dispose(): Promise<void> {
    for (let index = 0; index < this.slots.length; index++) {
      const slot = this.slots[index];
      if (slot !== undefined) {
        this.slots[index] = undefined;
        slot.terminateNow();
      }
    }
  }

  private invokeMethod(
    method: string,
    args: readonly unknown[],
    pinnedSession?: { readonly slot: WorkerSlotSupervisor; readonly sessionId: number }
  ): unknown {
    if (!this.isWorkerRuntimeAvailable) {
      return this.invokeUnavailableOrInline(method, args);
    }

    const hasInputStream = args.length > 0 && isObservable(args[0]);
    const isStream = hasInputStream || this.observableMethods.has(method);
    const autoZeroCopy = this.zeroCopyMethods.has(method);

    if (isStream) {
      return this.createStreamObservable(method, args, hasInputStream, autoZeroCopy, pinnedSession);
    }

    const broadcastReducer = this.broadcastReducers.get(method);
    if (broadcastReducer !== undefined && this.mode === 'pool') {
      return this.invokeBroadcastCall(method, args, autoZeroCopy, broadcastReducer);
    }

    const slot = pinnedSession !== undefined ? pinnedSession.slot : this.acquireSlot();
    if (slot.dead) {
      return Promise.reject(new WorkerCrashedError(this.options.targetName, 'Pinned session worker is disconnected'));
    }

    const transferables = extractTransferables(args, { autoScan: autoZeroCopy });
    const encodedArgs = args.map(arg => encodeWirePayload(arg));
    return slot.sendUnaryRequest(
      channelId => ({
        type: 'CALL',
        channelId,
        targetName: this.options.targetName,
        method,
        args: encodedArgs,
        ...(pinnedSession !== undefined ? { sessionId: pinnedSession.sessionId } : {})
      }),
      transferables
    );
  }

  private async invokeBroadcastCall(
    method: string,
    args: readonly unknown[],
    autoZeroCopy: boolean,
    reducer: BroadcastReducer<unknown, unknown>
  ): Promise<unknown> {
    const encodedArgs = args.map(arg => encodeWirePayload(arg));
    const shardPromises: Promise<unknown>[] = [];
    for (let shardIdx = 0; shardIdx < this.poolSize; shardIdx++) {
      const slot = this.ensureSlotAt(shardIdx);
      const transferables = shardIdx === 0 ? extractTransferables(args, { autoScan: autoZeroCopy }) : undefined;
      shardPromises.push(
        slot.sendUnaryRequest(
          channelId => ({
            type: 'CALL',
            channelId,
            targetName: this.options.targetName,
            method,
            args: encodedArgs
          }),
          transferables
        )
      );
    }
    const shardResults = await Promise.all(shardPromises);
    return reducer(shardResults);
  }

  private createStreamObservable(
    method: string,
    args: readonly unknown[],
    hasInputStream: boolean,
    autoZeroCopy: boolean,
    pinnedSession?: { readonly slot: WorkerSlotSupervisor; readonly sessionId: number }
  ): Observable<unknown> {
    return new Observable<unknown>(subscriber => {
      const slot = pinnedSession !== undefined ? pinnedSession.slot : this.acquireSlot();
      if (slot.dead) {
        subscriber.error(new WorkerCrashedError(this.options.targetName, 'Pinned session worker is disconnected'));
        return;
      }

      const staticArgs = hasInputStream ? args.slice(1) : args;
      const openTransferables = extractTransferables(staticArgs, { autoScan: autoZeroCopy });
      const encodedStaticArgs = staticArgs.map(arg => encodeWirePayload(arg));

      const { channelId, cancelFromClient } = slot.openStreamChannel(
        subscriber,
        id => ({
          type: 'STREAM_OPEN',
          channelId: id,
          targetName: this.options.targetName,
          method,
          args: encodedStaticArgs,
          hasInputStream,
          ...(pinnedSession !== undefined ? { sessionId: pinnedSession.sessionId } : {})
        }),
        openTransferables
      );

      const upstreamSub = hasInputStream
        ? (args[0] as Observable<unknown>).subscribe({
            next: item => {
              if (!slot.dead) {
                const itemTransfers = extractTransferables(item, { autoScan: autoZeroCopy });
                slot.endpoint.send(
                  {
                    type: 'INPUT_NEXT',
                    channelId,
                    value: encodeWirePayload(item)
                  },
                  itemTransfers
                );
              }
            },
            error: err => {
              if (!slot.dead) {
                const normalizedErr = err instanceof Error ? err : new Error(String(err));
                slot.endpoint.send({
                  type: 'INPUT_ERROR',
                  channelId,
                  error: encodeWirePayload(normalizedErr)
                });
              }
            },
            complete: () => {
              if (!slot.dead) {
                slot.endpoint.send({
                  type: 'INPUT_COMPLETE',
                  channelId
                });
              }
            }
          })
        : undefined;

      return () => {
        upstreamSub?.unsubscribe();
        cancelFromClient();
      };
    });
  }

  private invokeUnavailableOrInline(method: string, args: readonly unknown[]): unknown {
    const inlineFactory = this.options.inlineFactory;
    if (this.fallback !== 'inline' || inlineFactory === undefined) {
      if (this.observableMethods.has(method)) {
        return new Observable<never>(subscriber => {
          subscriber.error(new WorkerUnavailableError(this.options.targetName));
        });
      }
      return createUnavailableDualHandle(this.options.targetName);
    }

    const resolveInline = (): Promise<PortType> => {
      if (this.inlineInstancePromise === undefined) {
        const created = inlineFactory();
        if (!(created instanceof Promise)) {
          this.inlineImmediateInstance = created;
          this.inlineInstancePromise = Promise.resolve(created);
        } else {
          this.inlineInstancePromise = created.then(resolved => {
            this.inlineImmediateInstance = resolved;
            return resolved;
          });
        }
      }
      return this.inlineInstancePromise;
    };

    if (this.observableMethods.has(method) || (args.length > 0 && isObservable(args[0]))) {
      return new Observable<unknown>(subscriber => {
        let innerSub: { unsubscribe(): void } | undefined;
        let unsubscribed = false;
        void resolveInline().then(
          target => {
            if (unsubscribed) {
              return;
            }
            const record = target as Record<string, (...fnArgs: unknown[]) => Observable<unknown>>;
            innerSub = record[method](...args).subscribe(subscriber);
          },
          err => subscriber.error(err)
        );
        return () => {
          unsubscribed = true;
          innerSub?.unsubscribe();
        };
      });
    }

    const pendingInline = resolveInline();

    if (this.inlineImmediateInstance !== undefined) {
      try {
        const fn = (this.inlineImmediateInstance as Record<string, (...fnArgs: unknown[]) => unknown>)[method];
        const result = fn.apply(this.inlineImmediateInstance, [...args]);
        if (isObservable(result)) {
          return result;
        }
        return Promise.resolve(result);
      } catch (err) {
        return Promise.reject(err);
      }
    }

    return pendingInline.then(target => {
      const record = target as Record<string, (...fnArgs: unknown[]) => unknown>;
      return record[method](...args);
    });
  }

  private acquireSlot(): WorkerSlotSupervisor {
    let bestIndex = 0;
    let bestInFlight = Number.POSITIVE_INFINITY;

    for (let offset = 0; offset < this.poolSize; offset++) {
      const candidateIndex = (this.roundRobinCursor + offset) % this.poolSize;
      const existing = this.slots[candidateIndex];
      const load = existing === undefined ? 0 : existing.inFlightCount;
      if (load < bestInFlight) {
        bestInFlight = load;
        bestIndex = candidateIndex;
        if (load === 0) {
          break;
        }
      }
    }

    this.roundRobinCursor = (bestIndex + 1) % this.poolSize;
    return this.ensureSlotAt(bestIndex);
  }

  private ensureSlotAt(index: number): WorkerSlotSupervisor {
    const existing = this.slots[index];
    if (existing !== undefined && !existing.dead) {
      return existing;
    }
    const factory = getWorkerFactoryOverride() ?? (this.options.workerFactory as WorkerFactory);
    const spawnContext: WorkerSpawnContext = {
      targetName: this.options.targetName,
      ...(this.options.resolveScriptUrl !== undefined ? { resolveScriptUrl: this.options.resolveScriptUrl } : {})
    };
    const rawEndpoint = factory(spawnContext);
    const created = new WorkerSlotSupervisor(
      this.options.targetName,
      rawEndpoint,
      this.keepAlive,
      this.clock,
      evicted => {
        if (this.slots[index] === evicted) {
          this.slots[index] = undefined;
        }
      }
    );
    this.slots[index] = created;
    return created;
  }
}

/**
 * Creates a multiplexed main-thread `@RemoteWorker` client proxy (`'singleton'` or `'pool'`) with crash supervision,
 * `@ZeroCopy()` transferable extraction, `@Broadcast` pool fan-out, `keepAlive` eviction, and `fallback` support.
 *
 * @param options - Worker client configuration.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createRemoteWorkerClient<PortType extends object>(
  options: RemoteWorkerClientOptions<PortType>
): RemoteWorkerClientHandle<PortType> {
  const cluster = new SupervisorCluster<PortType>(options);
  return {
    proxy: cluster.createProxy(),
    dispose: () => cluster.dispose(),
    [Symbol.asyncDispose]: () => cluster.dispose()
  };
}

/**
 * Creates a `@Stateful` remote session factory (`mode: 'stateful'`) whose `openSession()` handles allocate isolated
 * `'worker-session'` child scopes inside the worker and dispose `@PreDestroy` hooks on `await using` exit.
 *
 * @param options - Stateful worker client configuration.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createRemoteSessionFactory<PortType extends object>(
  options: RemoteWorkerClientOptions<PortType>
): ManagedRemoteSessionFactory<PortType> {
  const cluster = new SupervisorCluster<PortType>({ ...options, mode: 'stateful' });
  return {
    openSession: () => cluster.openStatefulSession(),
    dispose: () => cluster.dispose(),
    [Symbol.asyncDispose]: () => cluster.dispose()
  };
}
