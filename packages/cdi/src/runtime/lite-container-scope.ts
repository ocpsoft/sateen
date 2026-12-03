/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '../errors';
import type { ContainerScope, HostInstantiationWrapper } from '../scope';
import type { CdiInstanceCandidate, EventEmitter, EventMetadata, QualifierFilter } from '../types';
import type { EventEmitterOptions, ObserverRegistrationOptions } from './event-bus';
import type { PluginContract, RuntimePluginRegistration } from './plugin-registry';

type AsyncActivationContext = {
  readonly inits: Array<() => Promise<void> | void>;
  readonly disposables: Array<() => Promise<void>>;
};

type LiteScopeState = {
  readonly instances: Map<symbol | string, unknown>;
  readonly pendingAsync: Map<symbol | string, Promise<unknown>>;
  readonly resolving: Set<symbol | string>;
  readonly pendingInits: Array<() => Promise<void> | void>;
  readonly disposables: Array<() => Promise<void>>;
  abortController?: AbortController;
  disposing: boolean;
  disposed: boolean;
  hostWrapper?: HostInstantiationWrapper;
};

async function drainLiteDisposablesReverse(disposables: Array<() => Promise<void>>): Promise<void> {
  while (disposables.length > 0) {
    const hook = disposables.pop() as () => Promise<void>;
    await hook();
  }
}

/**
 * Minimal singleton-only {@link ContainerScope} kernel omitting event-bus, runtime-plugin,
 * `@Dependent` destruction-tracking, and ambient child-scope subsystems so unused runtime modules
 * tree-shake to `0` bytes under ESM bundlers.
 */
class LiteContainerScope<
  ExternalsType extends object = Record<string, never>,
  OverridesType extends object = Record<string, never>
> implements ContainerScope<ExternalsType, OverridesType>
{
  public readonly scopeName = 'singleton';

  private readonly state: LiteScopeState;

  public constructor(
    public readonly externals: ExternalsType,
    public readonly overrides: OverridesType | undefined,
    sharedState?: LiteScopeState,
    private readonly activation?: AsyncActivationContext
  ) {
    this.state = sharedState ?? {
      instances: new Map<symbol | string, unknown>(),
      pendingAsync: new Map<symbol | string, Promise<unknown>>(),
      resolving: new Set<symbol | string>(),
      pendingInits: [],
      disposables: [],
      disposing: false,
      disposed: false
    };
  }

  public get abortSignal(): AbortSignal {
    if (this.state.abortController === undefined) {
      this.state.abortController = new AbortController();
      if (this.state.disposing) {
        this.state.abortController.abort();
      }
    }
    return this.state.abortController.signal;
  }

  public onChildScopeCreated(_listener: (childScope: ContainerScope<object, object>) => void): () => void {
    return () => undefined;
  }

  public hasScope(targetScope: string): boolean {
    return targetScope === this.scopeName;
  }

  public hasInstance(token: symbol | string, targetScope = 'singleton'): boolean {
    return targetScope === this.scopeName && this.state.instances.has(token);
  }

  public getOrCreate<BeanType>(
    token: symbol | string,
    factory: (scope: ContainerScope<ExternalsType, OverridesType>) => BeanType,
    targetScope = 'singleton'
  ): BeanType {
    this.assertActiveTargetScope(targetScope, false);
    if (this.state.instances.has(token)) {
      return this.state.instances.get(token) as BeanType;
    }
    if (this.state.resolving.has(token)) {
      throw new CdiDeploymentError(
        'CIRCULAR_DEPENDENCY',
        `Circular dependency encountered at runtime while resolving '${String(token)}'.`
      );
    }
    this.state.resolving.add(token);
    try {
      const created = this.runInHostContext(() => factory(this));
      this.state.instances.set(token, created);
      return created;
    } finally {
      this.state.resolving.delete(token);
    }
  }

  public getOrCreateAsync<BeanType>(
    token: symbol | string,
    factory: (scope: ContainerScope<ExternalsType, OverridesType>) => Promise<BeanType>,
    targetScope = 'singleton'
  ): Promise<BeanType> {
    try {
      this.assertActiveTargetScope(targetScope, true);
    } catch (error) {
      return Promise.reject(error);
    }
    if (this.state.instances.has(token)) {
      return Promise.resolve(this.state.instances.get(token) as BeanType);
    }
    const inFlight = this.state.pendingAsync.get(token);
    if (inFlight !== undefined) {
      return inFlight as Promise<BeanType>;
    }
    const activation: AsyncActivationContext = { inits: [], disposables: [] };
    const activationScope = new LiteContainerScope(this.externals, this.overrides, this.state, activation);
    const loadPromise = (async (): Promise<BeanType> => {
      try {
        try {
          const created = await factory(activationScope);
          while (!this.state.disposing && activation.inits.length > 0) {
            const next = activation.inits.shift() as () => Promise<void> | void;
            await next();
          }
          if (this.state.disposing) {
            throw this.createDisposedScopeError();
          }
          this.state.disposables.push(...activation.disposables);
          this.state.instances.set(token, created);
          return created;
        } finally {
          this.state.pendingAsync.delete(token);
        }
      } catch (error) {
        if (this.state.disposing) {
          await drainLiteDisposablesReverse(activation.disposables);
        }
        throw error;
      }
    })();
    this.state.pendingAsync.set(token, loadPromise);
    return loadPromise;
  }

  public trackDependentInstance<BeanType>(factory: () => BeanType): BeanType {
    return this.runInHostContext(factory);
  }

  public trackDependentInstanceAsync<BeanType>(factory: () => Promise<BeanType>): Promise<BeanType> {
    return factory();
  }

  public destroyInstance(_instance: unknown): Promise<void> {
    return Promise.resolve();
  }

  public registerInit(callback: () => Promise<void> | void): void {
    if (this.activation !== undefined) {
      this.activation.inits.push(callback);
      return;
    }
    this.state.pendingInits.push(callback);
  }

  public registerDisposable(callback: () => Promise<void> | void): void {
    const run = async (): Promise<void> => {
      await callback();
    };
    if (this.activation !== undefined) {
      this.activation.disposables.push(run);
    } else {
      this.state.disposables.push(run);
    }
  }

  public registerObserver<PayloadType>(
    _eventKey: string,
    _listener: (
      event: PayloadType,
      firingScope: ContainerScope<ExternalsType, OverridesType>,
      metadata: EventMetadata
    ) => Promise<void> | void,
    _priority?: number,
    _options?: ObserverRegistrationOptions
  ): void {
    this.throwUnsupported('events');
  }

  public getEventEmitter<PayloadType>(
    _eventKeys: string | readonly string[],
    _options?: EventEmitterOptions
  ): EventEmitter<PayloadType> {
    return this.throwUnsupported('events');
  }

  public registerPlugin<PluginType extends object>(
    _contract: PluginContract<PluginType> | string,
    _registration: RuntimePluginRegistration<PluginType, ContainerScope<ExternalsType, OverridesType>>
  ): Promise<PluginType> {
    return Promise.reject(this.createUnsupportedError('runtime plugins'));
  }

  public getPlugins<PluginType>(
    _contract: PluginContract<PluginType> | string,
    _qualifier?: QualifierFilter
  ): readonly PluginType[] {
    return [];
  }

  public getPluginCandidates<PluginType>(_typeName: string): readonly CdiInstanceCandidate<PluginType>[] {
    return [];
  }

  public createChildScope<ChildExternalsType extends object = ExternalsType>(
    _scopeName: string,
    _childExternals?: ChildExternalsType
  ): ContainerScope<ChildExternalsType, OverridesType> {
    return this.throwUnsupported('child scopes');
  }

  public runScope<ChildExternalsType extends object = ExternalsType, ResultType = unknown>(
    _scopeName: string,
    _externalsOrCallback:
      | ChildExternalsType
      | undefined
      | ((scope: ContainerScope<ExternalsType, OverridesType>) => Promise<ResultType> | ResultType),
    _maybeCallback?: (scope: ContainerScope<ChildExternalsType, OverridesType>) => Promise<ResultType> | ResultType
  ): Promise<ResultType> {
    return Promise.reject(this.createUnsupportedError('child scopes'));
  }

  public setHostInstantiationWrapper(wrapper: HostInstantiationWrapper | undefined): void {
    this.state.hostWrapper = wrapper;
  }

  public runInHostContext<ResultType>(factory: () => ResultType): ResultType {
    return this.state.hostWrapper !== undefined ? this.state.hostWrapper(factory) : factory();
  }

  public flushSyncInits(): void {
    for (const hook of this.state.pendingInits.splice(0)) {
      const maybePromise = this.runInHostContext(hook);
      if (maybePromise instanceof Promise) {
        this.state.pendingInits.push(() => maybePromise);
      }
    }
  }

  public async init(): Promise<void> {
    while (this.state.pendingInits.length > 0) {
      const next = this.state.pendingInits.shift() as () => Promise<void> | void;
      await next();
    }
  }

  public async dispose(): Promise<void> {
    if (this.state.disposing) {
      return;
    }
    this.state.disposing = true;
    this.state.abortController?.abort();
    await drainLiteDisposablesReverse(this.state.disposables);
    this.state.disposed = true;
    this.state.instances.clear();
  }

  public async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }

  private createDisposedScopeError(): CdiDeploymentError {
    return new CdiDeploymentError('UNKNOWN_SCOPE', `Scope '${this.scopeName}' has already been disposed.`);
  }

  private assertActiveTargetScope(targetScope: string, rejectWhileDisposing: boolean): void {
    if (targetScope !== this.scopeName) {
      throw new CdiDeploymentError(
        'UNKNOWN_SCOPE',
        `Scope '${targetScope}' is not active in the current container context.`
      );
    }
    if (rejectWhileDisposing ? this.state.disposing : this.state.disposed) {
      throw this.createDisposedScopeError();
    }
  }

  private createUnsupportedError(capability: string): CdiDeploymentError {
    return new CdiDeploymentError(
      'CONFIGURATION_ERROR',
      `LiteContainerScope does not enable ${capability}; use createContainerScope or enable the corresponding CdiConfig option.`
    );
  }

  private throwUnsupported(capability: string): never {
    throw this.createUnsupportedError(capability);
  }
}

/**
 * Creates a minimal singleton-only {@link ContainerScope} backed exclusively by the core instance `Map`
 * and `@PostConstruct` / `@PreDestroy` lifecycle queues, allowing bundlers to tree-shake event-bus,
 * runtime-plugin, `@Dependent` destruction-tracking, and child-scope subsystems to `0` bytes when unused.
 *
 * @param externals - External runtime values required by the container graph.
 * @param overrides - Optional bean instance overrides.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createLiteContainerScope<
  ExternalsType extends object = Record<string, never>,
  OverridesType extends object = Record<string, never>
>(externals?: ExternalsType, overrides?: OverridesType): ContainerScope<ExternalsType, OverridesType> {
  return new LiteContainerScope<ExternalsType, OverridesType>((externals ?? {}) as ExternalsType, overrides);
}
