/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Observable, Subject, type Subscription } from 'rxjs';
import type { RemoteWorkerMode } from './decorators';
import { WorkerSessionLimitError } from './errors';
import { extractTransferables } from './memory';
import { adaptWorkerEndpoint, type WorkerEndpointLike, type WorkerWireFrame } from './protocol';
import { decodeWirePayload, encodeWirePayload } from './serialization';

/**
 * Minimal container/deployment lifecycle contract required by {@link attachWorkerHost} to serve worker targets and
 * optionally open/dispose isolated `'worker-session'` child scopes for `@Stateful` worker beans.
 */
export interface WorkerHostScopeParent {
  /**
   * Optional container or deployment teardown hook shared by generated `<Prefix>Container` facades and `TestDeployment`.
   */
  dispose?(): Promise<void>;

  /**
   * Optional child-scope factory for `'worker-session'` (omitted on self-shaken singleton/pool containers that declare no custom contextual scopes).
   *
   * @param scopeName - Contextual scope identifier (`'worker-session'`).
   */
  beginScope?(scopeName: string): {
    /**
     * Disposes all beans and `@PreDestroy` hooks bound to this child scope.
     */
    dispose(): Promise<void>;
  };
}

/**
 * Registration binding a `@RemoteWorker` target slice inside a worker host process.
 */
export type WorkerHostTargetBinding<BeanType extends object = Record<string, unknown>> = {
  /**
   * Logical `@RemoteWorker` slice identifier.
   */
  readonly targetName: string;

  /**
   * Execution mode (`'singleton'`, `'pool'`, or `'stateful'`).
   */
  readonly mode: RemoteWorkerMode;

  /**
   * Optional upper bound on concurrent open sessions when `mode` is `'stateful'` (unbounded when omitted).
   */
  readonly maxConcurrentSessions?: number;

  /**
   * Method names decorated with `@ZeroCopy()` on this worker bean.
   */
  readonly zeroCopyMethods?: readonly string[];

  /**
   * Resolves the singleton/shard bean instance when `mode` is `'singleton'` or `'pool'`.
   */
  readonly resolveSingleton?: () => BeanType | Promise<BeanType>;

  /**
   * Resolves a session-scoped bean instance from a newly opened `'worker-session'` child scope when `mode` is `'stateful'`.
   */
  readonly resolveSession?: (sessionScope: unknown) => BeanType | Promise<BeanType>;
};

/**
 * Active host listener handle returned by {@link attachWorkerHost}.
 */
export interface WorkerHostSubscription {
  /**
   * Detaches frame listeners, cancels active worker streams, and disposes any remaining open `@Stateful` sessions.
   */
  dispose(): Promise<void>;
}

type ActiveHostStream = {
  readonly inputSubject?: Subject<unknown>;
  outputSubscription?: Subscription;
};

type ActiveHostSession = {
  readonly targetName: string;
  readonly sessionScope: { dispose(): Promise<void> };
  readonly instance: Record<string, unknown>;
};

/**
 * Attaches a CDI container or `TestDeployment` inside a worker endpoint (`self`, `parentPort`, or `MessagePort`)
 * to serve multiplexed `CALL`, `STREAM_OPEN`, `SESSION_OPEN`, and `SESSION_DISPOSE` frames.
 *
 * Automatically disposes all open `@Stateful` `'worker-session'` scopes (running `@PreDestroy` hooks) if the endpoint disconnects.
 *
 * @param scopeParent - Generated worker CDI container or `TestDeployment`.
 * @param rawEndpoint - Worker `MessagePort` or global worker scope.
 * @param bindings - Registered `@RemoteWorker` bean descriptors served by this host.
 */
export function attachWorkerHost(
  scopeParent: WorkerHostScopeParent,
  rawEndpoint: WorkerEndpointLike,
  bindings: readonly WorkerHostTargetBinding<object>[]
): WorkerHostSubscription {
  const endpoint = adaptWorkerEndpoint(rawEndpoint);
  const bindingsByName = new Map<string, WorkerHostTargetBinding<object>>();
  const zeroCopyByTarget = new Map<string, ReadonlySet<string>>();
  const singletonCache = new Map<string, Promise<Record<string, unknown>>>();

  for (const binding of bindings) {
    bindingsByName.set(binding.targetName, binding);
    zeroCopyByTarget.set(binding.targetName, new Set(binding.zeroCopyMethods ?? []));
  }

  let nextSessionId = 1;
  let disposed = false;
  const activeStreams = new Map<number, ActiveHostStream>();
  const activeSessions = new Map<number, ActiveHostSession>();
  const openCountByTarget = new Map<string, number>();

  const sendEncodedPayload = (
    channelId: number,
    kind: 'OUTPUT_NEXT' | 'OUTPUT_COMPLETE',
    rawValue: unknown,
    autoZeroCopy: boolean,
    hasValue = true
  ): void => {
    if (disposed) {
      return;
    }
    if (kind === 'OUTPUT_COMPLETE' && !hasValue) {
      endpoint.send({ type: 'OUTPUT_COMPLETE', channelId });
      return;
    }
    const transferables = extractTransferables(rawValue, { autoScan: autoZeroCopy });
    const encoded = encodeWirePayload(rawValue);
    if (kind === 'OUTPUT_NEXT') {
      endpoint.send({ type: 'OUTPUT_NEXT', channelId, value: encoded }, transferables);
    } else {
      endpoint.send({ type: 'OUTPUT_COMPLETE', channelId, value: encoded, hasValue: true }, transferables);
    }
  };

  const sendError = (channelId: number, err: unknown): void => {
    if (disposed) {
      return;
    }
    const normalizedErr = err instanceof Error ? err : new Error(String(err));
    endpoint.send({
      type: 'OUTPUT_ERROR',
      channelId,
      error: encodeWirePayload(normalizedErr)
    });
  };

  const resolveInvocationTarget = async (
    targetName: string,
    sessionId: number | undefined
  ): Promise<Record<string, unknown>> => {
    if (sessionId !== undefined) {
      const session = activeSessions.get(sessionId);
      if (session === undefined) {
        throw new Error(`Worker session ${sessionId} for '${targetName}' is not active.`);
      }
      return session.instance;
    }

    const binding = bindingsByName.get(targetName);
    if (binding === undefined || binding.resolveSingleton === undefined) {
      throw new Error(`No singleton @RemoteWorker binding registered for '${targetName}'.`);
    }
    let cached = singletonCache.get(targetName);
    if (cached === undefined) {
      cached = Promise.resolve(
        binding.resolveSingleton() as Promise<Record<string, unknown>> | Record<string, unknown>
      );
      singletonCache.set(targetName, cached);
    }
    return cached;
  };

  const disposeSingleSession = async (sessionId: number): Promise<void> => {
    const entry = activeSessions.get(sessionId);
    if (entry === undefined) {
      return;
    }
    activeSessions.delete(sessionId);
    const prevCount = Number(openCountByTarget.get(entry.targetName));
    openCountByTarget.set(entry.targetName, Math.max(0, prevCount - 1));
    await entry.sessionScope.dispose();
  };

  const cleanupAllState = async (): Promise<void> => {
    if (disposed) {
      return;
    }
    disposed = true;
    offFrame();
    offFailure();

    for (const [, stream] of activeStreams.entries()) {
      stream.outputSubscription?.unsubscribe();
      stream.inputSubject?.complete();
    }
    activeStreams.clear();

    const sessionIds = [...activeSessions.keys()];
    for (const sessionId of sessionIds) {
      await disposeSingleSession(sessionId);
    }
  };

  const handleCallFrame = async (frame: Extract<WorkerWireFrame, { type: 'CALL' }>): Promise<void> => {
    try {
      const instance = await resolveInvocationTarget(frame.targetName, frame.sessionId);
      const methodFn = instance[frame.method] as ((...args: unknown[]) => unknown) | undefined;
      if (typeof methodFn !== 'function') {
        throw new Error(`Method '${frame.method}' was not found on worker bean '${frame.targetName}'.`);
      }
      const decodedArgs = frame.args.map(arg => decodeWirePayload(arg));
      const result = await methodFn.apply(instance, decodedArgs);
      const isZeroCopy = zeroCopyByTarget.get(frame.targetName)?.has(frame.method) === true;
      sendEncodedPayload(frame.channelId, 'OUTPUT_COMPLETE', result, isZeroCopy, true);
    } catch (err) {
      sendError(frame.channelId, err);
    }
  };

  const handleStreamOpenFrame = async (frame: Extract<WorkerWireFrame, { type: 'STREAM_OPEN' }>): Promise<void> => {
    const inputSubject = frame.hasInputStream ? new Subject<unknown>() : undefined;
    const streamRecord: ActiveHostStream = { inputSubject };
    activeStreams.set(frame.channelId, streamRecord);

    try {
      const instance = await resolveInvocationTarget(frame.targetName, frame.sessionId);
      const methodFn = instance[frame.method] as ((...args: unknown[]) => Observable<unknown>) | undefined;
      if (typeof methodFn !== 'function') {
        throw new Error(`Streaming method '${frame.method}' was not found on worker bean '${frame.targetName}'.`);
      }
      const decodedExtraArgs = frame.args.map(arg => decodeWirePayload(arg));
      const callArgs =
        inputSubject !== undefined ? [inputSubject.asObservable(), ...decodedExtraArgs] : decodedExtraArgs;
      const resultObs = methodFn.apply(instance, callArgs);
      const isZeroCopy = zeroCopyByTarget.get(frame.targetName)?.has(frame.method) === true;

      if (!activeStreams.has(frame.channelId)) {
        // Cancelled while resolving target
        return;
      }

      streamRecord.outputSubscription = resultObs.subscribe({
        next: chunk => {
          sendEncodedPayload(frame.channelId, 'OUTPUT_NEXT', chunk, isZeroCopy, true);
        },
        error: err => {
          activeStreams.delete(frame.channelId);
          sendError(frame.channelId, err);
        },
        complete: () => {
          activeStreams.delete(frame.channelId);
          sendEncodedPayload(frame.channelId, 'OUTPUT_COMPLETE', undefined, false, false);
        }
      });
    } catch (err) {
      activeStreams.delete(frame.channelId);
      sendError(frame.channelId, err);
    }
  };

  const handleSessionOpenFrame = async (frame: Extract<WorkerWireFrame, { type: 'SESSION_OPEN' }>): Promise<void> => {
    try {
      const binding = bindingsByName.get(frame.targetName);
      if (binding === undefined || binding.resolveSession === undefined) {
        throw new Error(`No stateful @RemoteWorker session binding registered for '${frame.targetName}'.`);
      }
      const currentOpen = openCountByTarget.get(frame.targetName) ?? 0;
      if (binding.maxConcurrentSessions !== undefined && currentOpen >= binding.maxConcurrentSessions) {
        throw new WorkerSessionLimitError(frame.targetName, binding.maxConcurrentSessions);
      }
      if (scopeParent.beginScope === undefined) {
        throw new Error(
          `Worker host container for '${frame.targetName}' does not expose beginScope('worker-session'). Ensure @WorkerSessionScoped() beans or { emitChildScopes: true } are included in the worker container.`
        );
      }

      openCountByTarget.set(frame.targetName, currentOpen + 1);
      const sessionScope = scopeParent.beginScope('worker-session');
      try {
        const instance = (await binding.resolveSession(sessionScope)) as Record<string, unknown>;
        const sessionId = nextSessionId++;
        activeSessions.set(sessionId, {
          targetName: frame.targetName,
          sessionScope,
          instance
        });
        sendEncodedPayload(frame.channelId, 'OUTPUT_COMPLETE', sessionId, false, true);
      } catch (innerErr) {
        openCountByTarget.set(frame.targetName, currentOpen);
        await sessionScope.dispose();
        throw innerErr;
      }
    } catch (err) {
      sendError(frame.channelId, err);
    }
  };

  const handleSessionDisposeFrame = async (
    frame: Extract<WorkerWireFrame, { type: 'SESSION_DISPOSE' }>
  ): Promise<void> => {
    try {
      await disposeSingleSession(frame.sessionId);
      sendEncodedPayload(frame.channelId, 'OUTPUT_COMPLETE', undefined, false, false);
    } catch (err) {
      sendError(frame.channelId, err);
    }
  };

  const offFrame = endpoint.onFrame(frame => {
    switch (frame.type) {
      case 'CALL':
        void handleCallFrame(frame);
        break;
      case 'STREAM_OPEN':
        void handleStreamOpenFrame(frame);
        break;
      case 'INPUT_NEXT': {
        const active = activeStreams.get(frame.channelId);
        active?.inputSubject?.next(decodeWirePayload(frame.value));
        break;
      }
      case 'INPUT_ERROR': {
        const active = activeStreams.get(frame.channelId);
        active?.inputSubject?.error(decodeWirePayload(frame.error));
        break;
      }
      case 'INPUT_COMPLETE': {
        const active = activeStreams.get(frame.channelId);
        active?.inputSubject?.complete();
        break;
      }
      case 'STREAM_CANCEL': {
        const active = activeStreams.get(frame.channelId);
        if (active !== undefined) {
          activeStreams.delete(frame.channelId);
          active.outputSubscription?.unsubscribe();
          active.inputSubject?.complete();
        }
        break;
      }
      case 'SESSION_OPEN':
        void handleSessionOpenFrame(frame);
        break;
      case 'SESSION_DISPOSE':
        void handleSessionDisposeFrame(frame);
        break;
      default:
        break;
    }
  });

  const offFailure = endpoint.onFailure(() => {
    void cleanupAllState();
  });

  return {
    dispose(): Promise<void> {
      return cleanupAllState();
    }
  };
}
