/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Constructable,
  defineScope,
  ensureMetadataSymbol,
  Singleton,
  type UniversalClassDecorator,
  type UniversalMethodDecorator
} from '@sateen/cdi';
import { registerSerializableBean } from './serialization';

const METADATA_SYMBOL = ensureMetadataSymbol(Symbol as typeof Symbol & { metadata?: symbol });

/**
 * Execution topology for a `@RemoteWorker` session bean.
 *
 * - `'singleton'`: Single dedicated worker holding warm worker-resident state across multiplexed calls.
 * - `'pool'`: `@Stateless` worker pool dispatching calls across `poolSize` workers by least-in-flight load.
 * - `'stateful'`: `@Stateful` session bean allocating an isolated `worker-session` child scope per `openSession()`.
 */
export type RemoteWorkerMode = 'singleton' | 'pool' | 'stateful';

/**
 * Worker lifecycle retention policy controlling memory reclamation when idle.
 */
export type WorkerKeepAlivePolicy =
  | 'permanent'
  | 'per-call'
  | {
      /**
       * Milliseconds an idle worker (zero in-flight calls and zero open sessions) remains alive before termination.
       */
      readonly idleTimeoutMs: number;
    };

/**
 * Main-thread fallback policy when `Worker` is unavailable in the host runtime (such as SSR or restricted sandboxes).
 */
export type WorkerFallbackMode = 'inline' | 'error';

/**
 * Configuration options accepted by {@link RemoteWorker}.
 */
export type RemoteWorkerOptions = {
  /**
   * Optional slice identifier used for generated `cdi-<name>.worker.gen.ts` entrypoints (defaults to kebab-case of class name).
   */
  readonly name?: string;

  /**
   * Execution topology (`'singleton'` by default).
   */
  readonly mode?: RemoteWorkerMode;

  /**
   * Number of worker instances managed when `mode` is `'pool'` (defaults to `4`).
   */
  readonly poolSize?: number;

  /**
   * Optional upper bound on simultaneous open `@Stateful` sessions (`undefined` / unbounded by default).
   */
  readonly maxConcurrentSessions?: number;

  /**
   * Worker retention policy (`'permanent'` by default).
   */
  readonly keepAlive?: WorkerKeepAlivePolicy;

  /**
   * Behavior when `Worker` is unavailable (`'error'` by default).
   */
  readonly fallback?: WorkerFallbackMode;
};

/**
 * Aggregation function combining per-shard responses from a `@Broadcast` call across a `'pool'` worker.
 */
export type BroadcastReducer<ShardResultType, AggregatedType = ShardResultType> = (
  shardResults: readonly ShardResultType[]
) => AggregatedType;

/**
 * Handle returned by {@link RemoteSessionFactory.openSession} wrapping a pinned `@Stateful` worker session bean
 * with `await using` (`Symbol.asyncDispose`) and explicit `disposeSession()` teardown.
 */
export type RemoteSessionHandle<PortType extends object> = PortType &
  AsyncDisposable & {
    /**
     * Disposes the remote `worker-session` child scope inside the worker, running `@PreDestroy` hooks.
     */
    disposeSession(): Promise<void>;
  };

/**
 * Main-thread factory contract for opening isolated `@Stateful` remote worker sessions (`await using session = await factory.openSession()`).
 */
export interface RemoteSessionFactory<PortType extends object> {
  /**
   * Allocates a fresh `worker-session` child scope inside a worker and returns its remote session proxy.
   */
  openSession(): Promise<RemoteSessionHandle<PortType>>;
}

/**
 * Custom CDI scope (`'worker-session'`) bound to each `@Stateful` remote worker session handle.
 */
export const WorkerSessionScoped = defineScope('worker-session');

const remoteWorkerMetaByClass = new WeakMap<
  Constructable<unknown>,
  Required<Pick<RemoteWorkerOptions, 'mode'>> & RemoteWorkerOptions
>();
const broadcastByPrototype = new WeakMap<object, Map<string, BroadcastReducer<unknown, unknown>>>();
const broadcastByStage3Meta = new WeakMap<object, Map<string, BroadcastReducer<unknown, unknown>>>();
const zeroCopyByPrototype = new WeakMap<object, Set<string>>();
const zeroCopyByStage3Meta = new WeakMap<object, Set<string>>();

function isStage3MemberContext(
  context: unknown
): context is { readonly kind: string; readonly name: string | symbol; readonly metadata?: DecoratorMetadataObject } {
  return typeof context === 'object' && context !== null && 'kind' in context;
}

/**
 * Converts a class or slice name (`'OrderSearchWorkerBean'`) into a normalized kebab-case worker slice slug (`'order-search'`).
 *
 * @param rawName - Explicit slice name or class identifier.
 */
export function deriveWorkerSliceName(rawName: string): string {
  const stripped = rawName.replace(/(WorkerBean|WorkerService|Worker|Bean)$/u, '') || rawName;
  return stripped
    .replace(/([a-z0-9])([A-Z])/gu, '$1-$2')
    .replace(/[^a-zA-Z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .toLowerCase();
}

/**
 * Marks a class as an EJB-style Remote Session Bean executed inside an isolated worker CDI `ContainerScope`.
 *
 * `@RemoteWorker` beans are never serialized across `postMessage`; main-thread consumers inject their contract interface
 * (or {@link RemoteSessionFactory} for `mode: 'stateful'`) via a generated proxy stub.
 *
 * @param options - Optional worker slice name, execution mode, pool size, keep-alive, and fallback policy.
 */
export function RemoteWorker(options: RemoteWorkerOptions = {}): UniversalClassDecorator {
  const mode: RemoteWorkerMode = options.mode ?? 'singleton';
  const baseScopeDecorator = mode === 'stateful' ? WorkerSessionScoped() : Singleton();

  return (<TargetType extends Constructable>(target: TargetType, context?: ClassDecoratorContext<TargetType>): void => {
    baseScopeDecorator(target, context as ClassDecoratorContext<TargetType>);
    const resolvedName = options.name ?? deriveWorkerSliceName(target.name);
    remoteWorkerMetaByClass.set(target, {
      ...options,
      name: resolvedName,
      mode
    });
  }) as UniversalClassDecorator;
}

/**
 * Reads the {@link RemoteWorkerOptions} metadata attached to `target`, if decorated with `@RemoteWorker`.
 *
 * @param target - Worker bean class constructor.
 */
export function getRemoteWorkerMetadata(
  target: Constructable<unknown>
): (Required<Pick<RemoteWorkerOptions, 'mode'>> & RemoteWorkerOptions) | undefined {
  return remoteWorkerMetaByClass.get(target);
}

/**
 * Marks a method on a `mode: 'pool'` `@RemoteWorker` bean to fan out concurrently across all pool shards
 * and reduce the per-shard results into a single return value.
 *
 * @param reducer - Aggregation callback receiving the ordered array of shard results.
 */
export function Broadcast<ShardResultType, AggregatedType = ShardResultType>(
  reducer: BroadcastReducer<ShardResultType, AggregatedType>
): UniversalMethodDecorator<(...args: never[]) => Promise<AggregatedType>> {
  const untypedReducer = reducer as BroadcastReducer<unknown, unknown>;
  const decorator = (first: unknown, second: unknown): void => {
    if (isStage3MemberContext(second)) {
      if (second.metadata !== undefined) {
        let map = broadcastByStage3Meta.get(second.metadata);
        if (map === undefined) {
          map = new Map();
          broadcastByStage3Meta.set(second.metadata, map);
        }
        map.set(String(second.name), untypedReducer);
      }
      return;
    }
    const proto = first as object;
    let map = broadcastByPrototype.get(proto);
    if (map === undefined) {
      map = new Map();
      broadcastByPrototype.set(proto, map);
    }
    map.set(String(second), untypedReducer);
  };
  return decorator as UniversalMethodDecorator<(...args: never[]) => Promise<AggregatedType>>;
}

/**
 * Reads all `@Broadcast` method reducers declared on `target`.
 *
 * @param target - Worker bean class constructor.
 */
export function getAllBroadcastReducers(
  target: Constructable<unknown>
): ReadonlyMap<string, BroadcastReducer<unknown, unknown>> {
  const combined = new Map<string, BroadcastReducer<unknown, unknown>>();
  const metaObj = (target as unknown as Record<symbol, object | undefined>)[METADATA_SYMBOL];
  if (metaObj !== undefined) {
    for (const [k, v] of broadcastByStage3Meta.get(metaObj) ?? []) {
      combined.set(k, v);
    }
  }
  for (const [k, v] of broadcastByPrototype.get(target.prototype as object) ?? []) {
    combined.set(k, v);
  }
  return combined;
}

/**
 * Reads the `@Broadcast` reducer registered for `methodName` on `target`, if any.
 *
 * @param target - Worker bean class constructor.
 * @param methodName - Method name to inspect.
 */
export function getMethodBroadcastReducer(
  target: Constructable<unknown>,
  methodName: string
): BroadcastReducer<unknown, unknown> | undefined {
  return getAllBroadcastReducers(target).get(methodName);
}

/**
 * Marks a `@RemoteWorker` method to automatically extract and zero-copy transfer `ArrayBuffer` slabs
 * found inside outgoing arguments and incoming return/stream values.
 */
export function ZeroCopy(): UniversalMethodDecorator {
  const decorator = (first: unknown, second: unknown): void => {
    if (isStage3MemberContext(second)) {
      if (second.metadata !== undefined) {
        let set = zeroCopyByStage3Meta.get(second.metadata);
        if (set === undefined) {
          set = new Set();
          zeroCopyByStage3Meta.set(second.metadata, set);
        }
        set.add(String(second.name));
      }
      return;
    }
    const proto = first as object;
    let set = zeroCopyByPrototype.get(proto);
    if (set === undefined) {
      set = new Set();
      zeroCopyByPrototype.set(proto, set);
    }
    set.add(String(second));
  };
  return decorator as UniversalMethodDecorator;
}

/**
 * Returns the set of method names decorated with `@ZeroCopy()` on `target`.
 *
 * @param target - Worker bean class constructor.
 */
export function getZeroCopyMethods(target: Constructable<unknown>): ReadonlySet<string> {
  const combined = new Set<string>();
  const metaObj = (target as unknown as Record<symbol, object | undefined>)[METADATA_SYMBOL];
  if (metaObj !== undefined) {
    for (const name of zeroCopyByStage3Meta.get(metaObj) ?? []) {
      combined.add(name);
    }
  }
  for (const name of zeroCopyByPrototype.get(target.prototype as object) ?? []) {
    combined.add(name);
  }
  return combined;
}

/**
 * Returns `true` when `methodName` on `target` is decorated with `@ZeroCopy()`.
 *
 * @param target - Worker bean class constructor.
 * @param methodName - Method name to inspect.
 */
export function hasZeroCopyMethod(target: Constructable<unknown>, methodName: string): boolean {
  return getZeroCopyMethods(target).has(methodName);
}

/**
 * Marks a pure value/DTO class (or custom `Error` subclass) for prototype rehydration across `postMessage` (`structuredClone`).
 *
 * Registration is HMR-idempotent for the identical constructor and rejects distinct-class `typeId` collisions.
 *
 * @param typeId - Optional stable wire type identifier (defaults to `Class.name`).
 */
export function SerializableBean(typeId?: string): UniversalClassDecorator {
  return (<TargetType extends Constructable>(target: TargetType): void => {
    registerSerializableBean(target, typeId);
  }) as UniversalClassDecorator;
}
