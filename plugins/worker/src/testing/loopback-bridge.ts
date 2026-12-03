/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { MessageChannel, type MessagePort } from 'node:worker_threads';
import type { Constructable } from '@sateen/cdi';
import type { TestDeployment } from '@sateen/test-harness';
import {
  attachWorkerHost,
  type BroadcastReducer,
  createRemoteSessionFactory,
  createRemoteWorkerClient,
  deriveWorkerSliceName,
  getAllBroadcastReducers,
  getRemoteWorkerMetadata,
  getZeroCopyMethods,
  type ManagedRemoteSessionFactory,
  type RemoteWorkerClientHandle,
  type RemoteWorkerClientOptions,
  useWorkerFactoryOverride,
  type WorkerEndpointLike,
  type WorkerFactory,
  type WorkerFactoryOverrideHandle,
  type WorkerHostSubscription,
  type WorkerHostTargetBinding
} from '../index';

/**
 * Input deployment or per-worker factory accepted by {@link createWorkerLoopbackBridge}.
 */
export type WorkerDeploymentSource = TestDeployment | (() => Promise<TestDeployment> | TestDeployment);

/**
 * In-memory real-`MessageChannel` loopback test harness returned by {@link createWorkerLoopbackBridge}.
 */
export interface WorkerLoopbackBridge extends AsyncDisposable {
  /**
   * Creates a typed main-thread `@RemoteWorker` client proxy (`'singleton'` or `'pool'`) connected via `MessageChannel`.
   *
   * @param workerBeanClass - `@RemoteWorker`-decorated class constructor.
   * @param overrides - Optional client supervisor overrides (`keepAlive`, `clock`, `poolSize`).
   */
  createClient<PortType extends object>(
    workerBeanClass: Constructable<PortType>,
    overrides?: Partial<RemoteWorkerClientOptions<PortType>>
  ): PortType;

  /**
   * Creates a `@Stateful` {@link ManagedRemoteSessionFactory} (`openSession()`) connected via `MessageChannel`.
   *
   * @param workerBeanClass - `@RemoteWorker({ mode: 'stateful' })` class constructor.
   * @param overrides - Optional client supervisor overrides.
   */
  createSessionFactory<PortType extends object>(
    workerBeanClass: Constructable<PortType>,
    overrides?: Partial<RemoteWorkerClientOptions<PortType>>
  ): ManagedRemoteSessionFactory<PortType>;

  /**
   * Builds a {@link WorkerFactory} routing generated `cdi-container.worker-client.gen.ts` stubs for `workerBeanClasses`
   * over real `MessageChannel` pairs without requiring `globalThis.Worker` or `import.meta.url` in Jest/Vitest.
   *
   * @param workerBeanClasses - One or more `@RemoteWorker` bean classes served by this loopback deployment.
   */
  createWorkerFactory(...workerBeanClasses: readonly Constructable<object>[]): WorkerFactory;

  /**
   * Installs a scoped {@link useWorkerFactoryOverride} routing generated worker client stubs for `workerBeanClasses`
   * over this loopback bridge until disposed (`using _override = bridge.installWorkerFactoryOverride(...)`).
   *
   * @param workerBeanClasses - One or more `@RemoteWorker` bean classes served by this loopback deployment.
   */
  installWorkerFactoryOverride(...workerBeanClasses: readonly Constructable<object>[]): WorkerFactoryOverrideHandle;

  /**
   * Emits a synthetic worker crash error across all currently active client `MessagePort` endpoints
   * to test `WorkerCrashedError` rejection and lazy worker respawn.
   *
   * @param reason - Optional crash message.
   */
  crashActiveWorkers(reason?: string): void;

  /**
   * Closes all active loopback `MessageChannel` ports to verify automatic worker-side `@PreDestroy` session cleanup on disconnect.
   */
  simulateTransportDisconnect(): Promise<void>;

  /**
   * Disposes all active client handles, loopback `MessageChannel` ports, and factory-created `TestDeployment`s.
   */
  dispose(): Promise<void>;
}

type ActiveLoopbackPeer = {
  readonly channel: MessageChannel;
  hostSub?: WorkerHostSubscription;
  disposed: boolean;
};

function createBufferingHostEndpoint(port: MessagePort): WorkerEndpointLike {
  let liveListener: ((data: unknown) => void) | undefined;
  const earlyMessages: unknown[] = [];

  const rawOnMessage = (data: unknown): void => {
    if (liveListener !== undefined) {
      liveListener(data);
    } else {
      earlyMessages.push(data);
    }
  };
  port.on('message', rawOnMessage);

  return {
    postMessage(message: unknown, transfer?: readonly Transferable[]): void {
      port.postMessage(message, transfer as never);
    },
    on(event: string, listener: (...args: unknown[]) => void): unknown {
      if (event === 'message') {
        liveListener = listener as (data: unknown) => void;
        while (earlyMessages.length > 0) {
          const buffered = earlyMessages.shift();
          liveListener(buffered);
        }
        return port;
      }
      return port.on(event, listener);
    },
    off(event: string, listener: (...args: unknown[]) => void): unknown {
      if (event === 'message') {
        if (liveListener === listener) {
          liveListener = undefined;
        }
        return port;
      }
      return port.off(event, listener);
    },
    close(): void {
      port.off('message', rawOnMessage);
      port.close();
    }
  };
}

function inferObservableMethodNames(target: Constructable<unknown>): readonly string[] {
  const names: string[] = [];
  const proto = target.prototype as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (key === 'constructor') {
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(proto, key);
    const fn = descriptor?.value;
    if (typeof fn === 'function' && Object.prototype.toString.call(fn) !== '[object AsyncFunction]') {
      names.push(key);
    }
  }
  return names;
}

function resolveHostBindingOptions<PortType extends object>(
  workerBeanClass: Constructable<PortType>,
  overrides?: Partial<RemoteWorkerClientOptions<PortType>>
): {
  readonly targetName: string;
  readonly mode: 'singleton' | 'pool' | 'stateful';
  readonly maxConcurrentSessions?: number;
  readonly zeroCopyMethods: readonly string[];
} {
  const meta = getRemoteWorkerMetadata(workerBeanClass);
  return {
    targetName: overrides?.targetName ?? meta?.name ?? deriveWorkerSliceName(workerBeanClass.name),
    mode: overrides?.mode ?? meta?.mode ?? 'singleton',
    maxConcurrentSessions: meta?.maxConcurrentSessions,
    zeroCopyMethods: overrides?.zeroCopyMethods ?? [...getZeroCopyMethods(workerBeanClass)]
  };
}

function buildHostBindingForBean(
  deployment: TestDeployment,
  workerBeanClass: Constructable<object>,
  bindingMeta: {
    readonly targetName: string;
    readonly mode: 'singleton' | 'pool' | 'stateful';
    readonly maxConcurrentSessions?: number;
    readonly zeroCopyMethods: readonly string[];
  }
): WorkerHostTargetBinding<object> {
  return {
    targetName: bindingMeta.targetName,
    mode: bindingMeta.mode,
    maxConcurrentSessions: bindingMeta.maxConcurrentSessions,
    zeroCopyMethods: bindingMeta.zeroCopyMethods,
    resolveSingleton: () => deployment.getAsync(workerBeanClass),
    resolveSession: sessionScope =>
      (sessionScope as { getAsync<T>(token: Constructable<T>): Promise<T> }).getAsync(workerBeanClass)
  };
}

/**
 * Creates an in-memory worker loopback harness backed by real Node `MessageChannel` (`port1` <-> `port2`)
 * so `postMessage`, native `structuredClone`, `@SerializableBean` prototype hydration, and `Transferable` `ArrayBuffer`
 * detachment execute identically to real multi-thread workers.
 *
 * @param source - Pre-built `TestDeployment` or factory creating an isolated `TestDeployment` per worker shard.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createWorkerLoopbackBridge(source: WorkerDeploymentSource): WorkerLoopbackBridge {
  const activePeers = new Set<ActiveLoopbackPeer>();
  const clientHandles: Array<{ dispose(): Promise<void> }> = [];
  const ownedDeployments: TestDeployment[] = [];

  const resolveDeployment = async (): Promise<TestDeployment> => {
    if (typeof source === 'function') {
      const created = await source();
      ownedDeployments.push(created);
      return created;
    }
    return source;
  };

  const spawnEndpointWithBindings = (
    createBindings: (deployment: TestDeployment) => readonly WorkerHostTargetBinding<object>[]
  ): WorkerEndpointLike => {
    const channel = new MessageChannel();
    const peer: ActiveLoopbackPeer = { channel, disposed: false };
    activePeers.add(peer);

    const hostEndpoint = createBufferingHostEndpoint(channel.port2);

    void resolveDeployment().then(deployment => {
      if (peer.disposed) {
        return;
      }
      peer.hostSub = attachWorkerHost(deployment, hostEndpoint, createBindings(deployment));
    });

    return {
      postMessage(message: unknown, transfer?: readonly Transferable[]): void {
        channel.port1.postMessage(message, transfer as never);
      },
      on(event: string, listener: (...args: unknown[]) => void): unknown {
        return channel.port1.on(event, listener);
      },
      off(event: string, listener: (...args: unknown[]) => void): unknown {
        return channel.port1.off(event, listener);
      },
      terminate(): void {
        peer.disposed = true;
        activePeers.delete(peer);
        void peer.hostSub?.dispose();
        hostEndpoint.close?.();
        channel.port1.close();
      }
    };
  };

  const buildSharedClientConfig = <PortType extends object>(
    workerBeanClass: Constructable<PortType>,
    overrides?: Partial<RemoteWorkerClientOptions<PortType>>
  ): RemoteWorkerClientOptions<PortType> => {
    const meta = getRemoteWorkerMetadata(workerBeanClass);
    const bindingMeta = resolveHostBindingOptions(workerBeanClass, overrides);
    const observableMethods = overrides?.observableMethods ?? inferObservableMethodNames(workerBeanClass);

    const broadcastMap: Record<string, BroadcastReducer<unknown, unknown>> = {};
    for (const [methodName, reducer] of getAllBroadcastReducers(workerBeanClass)) {
      broadcastMap[methodName] = reducer;
    }

    const spawnPeerEndpoint: WorkerFactory = () =>
      spawnEndpointWithBindings(deployment => [buildHostBindingForBean(deployment, workerBeanClass, bindingMeta)]);

    return {
      targetName: bindingMeta.targetName,
      mode: bindingMeta.mode,
      poolSize: overrides?.poolSize ?? meta?.poolSize,
      keepAlive: overrides?.keepAlive ?? meta?.keepAlive,
      fallback: overrides?.fallback ?? meta?.fallback,
      clock: overrides?.clock,
      zeroCopyMethods: bindingMeta.zeroCopyMethods,
      observableMethods,
      broadcastReducers: overrides?.broadcastReducers ?? broadcastMap,
      workerFactory: overrides?.workerFactory ?? spawnPeerEndpoint
    };
  };

  const createWorkerFactoryForClasses = (...workerBeanClasses: readonly Constructable<object>[]): WorkerFactory => {
    const bySlice = new Map<
      string,
      {
        readonly workerClass: Constructable<object>;
        readonly bindingMeta: ReturnType<typeof resolveHostBindingOptions>;
      }
    >();
    for (const workerClass of workerBeanClasses) {
      const bindingMeta = resolveHostBindingOptions(workerClass);
      bySlice.set(bindingMeta.targetName, { workerClass, bindingMeta });
    }

    return context => {
      const requestedTarget = context?.targetName ?? 'unknown';
      const matched = bySlice.get(requestedTarget);
      if (matched === undefined) {
        throw new Error(
          `No @RemoteWorker bean registered in createWorkerLoopbackBridge for target '${requestedTarget}'.`
        );
      }
      return spawnEndpointWithBindings(deployment => [
        buildHostBindingForBean(deployment, matched.workerClass, matched.bindingMeta)
      ]);
    };
  };

  const disposeAll = async (): Promise<void> => {
    for (const handle of clientHandles.splice(0)) {
      await handle.dispose();
    }
    for (const peer of [...activePeers]) {
      peer.disposed = true;
      activePeers.delete(peer);
      await peer.hostSub?.dispose();
      peer.channel.port1.close();
      peer.channel.port2.close();
    }
    for (const dep of ownedDeployments.splice(0)) {
      await dep.dispose();
    }
  };

  return {
    createClient<PortType extends object>(
      workerBeanClass: Constructable<PortType>,
      overrides?: Partial<RemoteWorkerClientOptions<PortType>>
    ): PortType {
      const handle: RemoteWorkerClientHandle<PortType> = createRemoteWorkerClient(
        buildSharedClientConfig(workerBeanClass, overrides)
      );
      clientHandles.push(handle);
      return handle.proxy;
    },

    createSessionFactory<PortType extends object>(
      workerBeanClass: Constructable<PortType>,
      overrides?: Partial<RemoteWorkerClientOptions<PortType>>
    ): ManagedRemoteSessionFactory<PortType> {
      const factory = createRemoteSessionFactory(buildSharedClientConfig(workerBeanClass, overrides));
      clientHandles.push(factory);
      return factory;
    },

    createWorkerFactory: createWorkerFactoryForClasses,

    installWorkerFactoryOverride(...workerBeanClasses: readonly Constructable<object>[]): WorkerFactoryOverrideHandle {
      return useWorkerFactoryOverride(createWorkerFactoryForClasses(...workerBeanClasses));
    },

    crashActiveWorkers(reason = 'Worker crashed'): void {
      for (const peer of [...activePeers]) {
        peer.channel.port1.emit('error', new Error(reason));
      }
    },

    async simulateTransportDisconnect(): Promise<void> {
      for (const peer of [...activePeers]) {
        peer.channel.port1.close();
      }
      await new Promise<void>(resolve => {
        setTimeout(resolve, 15);
      });
    },

    dispose: disposeAll,
    [Symbol.asyncDispose]: disposeAll
  };
}
