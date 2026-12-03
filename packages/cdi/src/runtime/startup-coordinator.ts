/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '../errors';
import type { ContainerScope } from '../scope';
import type {
  AttachStartupOptions,
  StartupCoordinator,
  StartupCoordinatorConfig,
  StartupPhaseContext,
  StartupRegistrationDescriptor,
  StartupRunFilter,
  StartupTask
} from '../types';
import type { ContextualScopeHandle } from './scope-context';

type UntypedScope = ContainerScope<object, object>;
type TaskDesc = StartupRegistrationDescriptor;
type ActivationMap = Map<TaskDesc, Promise<unknown>>;
type PhaseErrorCallback = (task: StartupTask, error: unknown) => Promise<void> | void;
type IdleHost = {
  readonly requestIdleCallback?: (callback: () => void, options?: { readonly timeout?: number }) => unknown;
  readonly cancelIdleCallback?: (handle: never) => void;
};

const EMPTY_OPTIONS: Readonly<Record<string, unknown>> = /* @__PURE__ */ Object.freeze({});
const scopeCoordinators = /* @__PURE__ */ new WeakMap<ContextualScopeHandle, StartupCoordinator>();

function waitAbortableDelay(delayMs: number, signal: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function pushPhaseBucket(map: Map<string, TaskDesc[]>, desc: TaskDesc): void {
  const bucket = map.get(desc.phase) ?? [];
  bucket.push(desc);
  map.set(desc.phase, bucket);
}

class ScopedStartupCoordinator implements StartupCoordinator {
  private readonly descriptors: readonly TaskDesc[];
  private readonly maxConcurrency: number;
  private readonly scopeActivations = new WeakMap<ContextualScopeHandle, ActivationMap>();

  public constructor(private readonly config: StartupCoordinatorConfig) {
    this.maxConcurrency = Math.max(1, config.maxBackgroundConcurrency ?? 2);
    this.descriptors = config.tasks
      .map((d, idx) => ({ d, idx }))
      .sort((a, b) => (b.d.priority !== a.d.priority ? b.d.priority - a.d.priority : a.idx - b.idx))
      .map(entry => entry.d);
  }

  public async attachToScope<E extends object, O extends object>(
    rootScope: ContainerScope<E, O>,
    options?: AttachStartupOptions
  ): Promise<void> {
    const mode = options?.mode ?? 'all';
    const root = rootScope as unknown as UntypedScope;
    scopeCoordinators.set(root, this);
    root.onChildScopeCreated(child => {
      scopeCoordinators.set(child, this);
      if (mode !== 'none') {
        for (const desc of this.descriptors) {
          if (desc.scopeName === child.scopeName && desc.phase === 'blocking' && desc.onEventChannelKey === undefined) {
            void this.executeNonBlocking(child, desc);
          }
        }
        child.flushSyncInits();
        if (mode === 'all') {
          this.dispatchNonBlockingPhases(child);
        }
      }
    });
    if (mode === 'none') {
      return;
    }
    this.registerEventTriggers(root);
    for (const desc of this.descriptors) {
      if (desc.scopeName === root.scopeName && desc.phase === 'blocking' && desc.onEventChannelKey === undefined) {
        await this.activateDescriptor(root, desc);
      }
    }
    await root.init();
    if (mode === 'all') {
      this.dispatchNonBlockingPhases(root);
    }
  }

  public async runStartupTasks<E extends object, O extends object>(
    scope: ContainerScope<E, O>,
    filter?: StartupRunFilter
  ): Promise<void> {
    const target = scope as unknown as UntypedScope;
    const customBuckets = new Map<string, TaskDesc[]>();
    for (const desc of this.descriptors) {
      if (
        desc.scopeName !== target.scopeName ||
        (filter?.phase !== undefined && desc.phase !== filter.phase) ||
        (filter?.beanName !== undefined && desc.beanName !== filter.beanName) ||
        (desc.onEventChannelKey !== undefined && filter?.beanName === undefined)
      ) {
        continue;
      }
      const isBuiltIn = desc.phase === 'blocking' || desc.phase === 'background' || desc.phase === 'idle';
      if (desc.onEventChannelKey === undefined && !isBuiltIn) {
        pushPhaseBucket(customBuckets, desc);
      } else {
        await this.activateDescriptor(target, desc);
      }
    }
    for (const [phaseName, bucket] of customBuckets) {
      let failure: unknown;
      await this.runCustomPhase(target, phaseName, bucket, (_t, err) => {
        failure ??= err;
      });
      if (failure !== undefined) {
        throw failure;
      }
    }
    await target.init();
  }

  private registerEventTriggers(root: UntypedScope): void {
    for (const desc of this.descriptors) {
      if (desc.onEventChannelKey !== undefined) {
        const trigger = (_event: unknown, firing: UntypedScope): Promise<void> | void =>
          firing.hasScope(desc.scopeName)
            ? this.executeNonBlocking(desc.scopeName === root.scopeName ? root : firing, desc)
            : undefined;
        root.registerObserver(desc.onEventChannelKey, trigger, desc.priority);
        root.registerObserver(desc.onEventChannelKey, trigger, desc.priority, { asyncOnly: true });
      }
    }
  }

  private dispatchNonBlockingPhases(scope: UntypedScope): void {
    const backgroundTasks: TaskDesc[] = [];
    const customBuckets = new Map<string, TaskDesc[]>();
    for (const desc of this.descriptors) {
      if (desc.scopeName !== scope.scopeName || desc.onEventChannelKey !== undefined || desc.phase === 'blocking') {
        continue;
      }
      if (desc.phase === 'background') {
        backgroundTasks.push(desc);
      } else if (desc.phase === 'idle') {
        this.scheduleIdleTask(scope, desc);
      } else {
        pushPhaseBucket(customBuckets, desc);
      }
    }
    if (backgroundTasks.length > 0) {
      this.scheduleBackgroundPool(scope, backgroundTasks);
    }
    for (const [phaseName, bucket] of customBuckets) {
      void this.runCustomPhase(scope, phaseName, bucket, (task, err) => this.handleTaskError(scope, task, err));
    }
  }

  private scheduleBackgroundPool(scope: UntypedScope, tasks: readonly TaskDesc[]): void {
    let cursor = 0;
    const runWorker = async (): Promise<void> => {
      while (cursor < tasks.length && !scope.abortSignal.aborted) {
        const desc = tasks[cursor++];
        const delayed = desc.delayMs !== undefined && desc.delayMs > 0;
        if (delayed && !(await waitAbortableDelay(desc.delayMs as number, scope.abortSignal))) {
          return;
        }
        await this.executeNonBlocking(scope, desc);
      }
    };
    for (let idx = 0, count = Math.min(this.maxConcurrency, tasks.length); idx < count; idx++) {
      void runWorker();
    }
  }

  private scheduleIdleTask(scope: UntypedScope, desc: TaskDesc): void {
    const signal = scope.abortSignal;
    const host = globalThis as IdleHost;
    let cancel: () => void;
    const onAbort = (): void => cancel();
    const run = (): void => {
      signal.removeEventListener('abort', onAbort);
      void this.executeNonBlocking(scope, desc);
    };
    if (typeof host.requestIdleCallback === 'function') {
      const opts = desc.timeoutMs !== undefined ? { timeout: desc.timeoutMs } : undefined;
      const handle = host.requestIdleCallback(run, opts);
      cancel = () => host.cancelIdleCallback?.(handle as never);
    } else {
      const timer = setTimeout(run, desc.delayMs ?? 1);
      cancel = () => clearTimeout(timer);
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  private async runCustomPhase(
    scope: UntypedScope,
    phaseName: string,
    descriptors: readonly TaskDesc[],
    onError: PhaseErrorCallback
  ): Promise<void> {
    const firstTask = this.toBoundTask(scope, descriptors[0]);
    const resolveHandler = this.config.phaseHandlers?.[phaseName];
    if (resolveHandler === undefined) {
      const msg = `No @MapKey('${phaseName}') StartupPhaseHandler registered for custom startup phase '${phaseName}'.`;
      await onError(firstTask, new CdiDeploymentError('MISSING_BINDING', msg));
      return;
    }
    const context: StartupPhaseContext = {
      scope,
      signal: scope.abortSignal,
      reportError: (failedTask, err) => void onError(failedTask as unknown as StartupTask, err)
    };
    try {
      const handler = await resolveHandler(scope);
      await handler.schedule(
        descriptors.map(d => this.toBoundTask<never>(scope, d)),
        context
      );
    } catch (error) {
      await onError(firstTask, error);
    }
  }

  private executeNonBlocking(scope: UntypedScope, desc: TaskDesc): Promise<void> {
    return this.activateDescriptor(scope, desc).then(
      () => undefined,
      err => this.handleTaskError(scope, this.toBoundTask(scope, desc), err)
    );
  }

  private activateDescriptor(scope: UntypedScope, desc: TaskDesc): Promise<unknown> {
    const map = this.scopeActivations.get(scope) ?? new Map<TaskDesc, Promise<unknown>>();
    this.scopeActivations.set(scope, map);
    const existing = map.get(desc);
    if (existing !== undefined) {
      return existing;
    }
    const promise = (async () => desc.activate(scope))().catch(error => {
      map.delete(desc);
      throw error;
    });
    map.set(desc, promise);
    return promise;
  }

  private toBoundTask<T = Readonly<Record<string, unknown>>>(scope: UntypedScope, desc: TaskDesc): StartupTask<T> {
    const { activate: _activate, options, ...metadata } = desc;
    return {
      ...metadata,
      options: (options ?? EMPTY_OPTIONS) as unknown as T,
      activate: () => this.activateDescriptor(scope, desc)
    };
  }

  private async handleTaskError(scope: UntypedScope, task: StartupTask, error: unknown): Promise<void> {
    if (scope.abortSignal.aborted) {
      return;
    }
    const handler = await this.config.resolveErrorHandler?.(scope);
    if (handler !== undefined) {
      handler.handleStartupError(error, task);
      return;
    }
    this.config.onUnhandledError?.(error, task);
  }
}

/**
 * Creates a standalone, tree-shakable {@link StartupCoordinator} orchestrating `@Startup()` and `defineStartup()` beans.
 * @param config - Startup task descriptors and optional phase/error handler resolvers.
 * @returns Configured {@link StartupCoordinator} instance.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createStartupCoordinator(config: StartupCoordinatorConfig): StartupCoordinator {
  return new ScopedStartupCoordinator(config);
}

/**
 * Executes and awaits `@Startup()` tasks registered on `scope` matching optional `filter`, or flushes pending `@PostConstruct` hooks.
 * @typeParam ScopeExternals - External runtime inputs attached to `scope`.
 * @typeParam ScopeOverrides - Optional bean overrides attached to `scope`.
 * @param scope - Active root or child {@link ContainerScope}.
 * @param filter - Optional phase and/or bean name filter.
 * @returns Promise resolving when matching startup tasks and `@PostConstruct` hooks settle.
 */
/* @__NO_SIDE_EFFECTS__ */
export async function runScopeStartupTasks<ScopeExternals extends object, ScopeOverrides extends object>(
  scope: ContainerScope<ScopeExternals, ScopeOverrides>,
  filter?: StartupRunFilter
): Promise<void> {
  const coordinator = scopeCoordinators.get(scope);
  return coordinator !== undefined ? coordinator.runStartupTasks(scope, filter) : scope.init();
}
