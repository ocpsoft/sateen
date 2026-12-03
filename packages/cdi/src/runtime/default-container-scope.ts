/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '../errors';
import type { ContainerScope, HostInstantiationWrapper } from '../scope';
import type { CdiInstanceCandidate, EventEmitter, EventMetadata, QualifierFilter } from '../types';
import { ScopedDependentLifecycleTracker } from './dependent-lifecycle-tracker';
import { type EventEmitterOptions, HierarchicalScopedEventBus, type ObserverRegistrationOptions } from './event-bus';
import { type PluginContract, type RuntimePluginRegistration, ScopedPluginRegistry } from './plugin-registry';
import { runInScope } from './scope-context';

type AsyncActivationContext = {
  readonly inits: Array<() => Promise<void> | void>;
  readonly disposables: Array<() => Promise<void>>;
};

async function drainDisposablesReverse(disposables: Array<() => Promise<void>>): Promise<void> {
  while (disposables.length > 0) {
    const hook = disposables.pop() as () => Promise<void>;
    await hook();
  }
}

class DefaultContainerScope<
  ExternalsType extends object = Record<string, never>,
  OverridesType extends object = Record<string, never>
> implements ContainerScope<ExternalsType, OverridesType>
{
  private readonly instances = new Map<symbol | string, unknown>();
  private readonly pendingAsync = new Map<symbol | string, Promise<unknown>>();
  private readonly resolving = new Set<symbol | string>();
  private readonly pendingInits: Array<() => Promise<void> | void> = [];
  private readonly disposables: Array<() => Promise<void>> = [];
  private abortController?: AbortController;
  private childScopeListeners?: Set<(childScope: ContainerScope<object, object>) => void>;
  private disposing = false;
  private disposed = false;

  public constructor(
    public readonly scopeName: string,
    public readonly externals: ExternalsType,
    public readonly overrides: OverridesType | undefined,
    private readonly dependentTracker: ScopedDependentLifecycleTracker,
    private readonly eventBus: HierarchicalScopedEventBus,
    private readonly pluginRegistry: ScopedPluginRegistry,
    private readonly parent?: DefaultContainerScope<object, OverridesType>,
    private readonly lifecycleOwner?: DefaultContainerScope<object, OverridesType>,
    private hostWrapper?: HostInstantiationWrapper,
    private readonly activation?: AsyncActivationContext
  ) {}

  public get abortSignal(): AbortSignal {
    if (this.lifecycleOwner !== undefined) {
      return this.lifecycleOwner.abortSignal;
    }
    if (this.abortController === undefined) {
      this.abortController = new AbortController();
      if (this.disposing) {
        this.abortController.abort();
      }
    }
    return this.abortController.signal;
  }

  public onChildScopeCreated(listener: (childScope: ContainerScope<object, object>) => void): () => void {
    if (this.lifecycleOwner !== undefined) {
      return this.lifecycleOwner.onChildScopeCreated(listener);
    }
    this.childScopeListeners ??= new Set();
    this.childScopeListeners.add(listener);
    return () => {
      this.childScopeListeners?.delete(listener);
    };
  }

  public hasScope(targetScope: string): boolean {
    return this.tryFindScopeOwner(targetScope) !== undefined;
  }

  public hasInstance(token: symbol | string, targetScope = 'singleton'): boolean {
    const owner = this.tryFindScopeOwner(targetScope);
    return owner?.instances.has(token) ?? false;
  }

  public getOrCreate<BeanType>(
    token: symbol | string,
    factory: (scope: ContainerScope<ExternalsType, OverridesType>) => BeanType,
    targetScope = 'singleton'
  ): BeanType {
    const owner = this.findScopeOwner(targetScope);
    const factoryScope =
      (owner as unknown) === (this.lifecycleOwner ?? this) ? this : this.withLifecycleOwner(owner, this.activation);
    return owner.resolveLocal(token, () => factory(factoryScope));
  }

  public getOrCreateAsync<BeanType>(
    token: symbol | string,
    factory: (scope: ContainerScope<ExternalsType, OverridesType>) => Promise<BeanType>,
    targetScope = 'singleton'
  ): Promise<BeanType> {
    const owner = this.findScopeOwner(targetScope);
    return owner.resolveLocalAsync(token, activation => factory(this.withLifecycleOwner(owner, activation)));
  }

  public trackDependentInstance<BeanType>(factory: () => BeanType): BeanType {
    if (this.lifecycleOwner !== undefined) {
      return this.lifecycleOwner.trackDependentInstance(factory);
    }
    return this.dependentTracker.trackSync(() => this.runInHostContext(factory));
  }

  public trackDependentInstanceAsync<BeanType>(factory: () => Promise<BeanType>): Promise<BeanType> {
    if (this.lifecycleOwner !== undefined) {
      return this.lifecycleOwner.trackDependentInstanceAsync(factory);
    }
    return this.dependentTracker.trackAsync(factory);
  }

  public destroyInstance(instance: unknown): Promise<void> {
    return this.dependentTracker.destroyInstance(instance);
  }

  public registerInit(callback: () => Promise<void> | void): void {
    if (this.activation !== undefined) {
      this.activation.inits.push(callback);
      return;
    }
    if (this.lifecycleOwner !== undefined) {
      this.lifecycleOwner.registerInit(callback);
      return;
    }
    this.pendingInits.push(callback);
  }

  public registerDisposable(callback: () => Promise<void> | void): void {
    if (this.lifecycleOwner !== undefined && this.activation === undefined) {
      this.lifecycleOwner.registerDisposable(callback);
      return;
    }
    let executed = false;
    const runOnce = async (): Promise<void> => {
      if (executed) {
        return;
      }
      executed = true;
      await callback();
    };
    if (this.activation !== undefined) {
      this.activation.disposables.push(runOnce);
    } else {
      this.disposables.push(runOnce);
    }
    this.dependentTracker.captureDisposable(runOnce);
  }

  public registerObserver<PayloadType>(
    eventKey: string,
    listener: (
      event: PayloadType,
      firingScope: ContainerScope<ExternalsType, OverridesType>,
      metadata: EventMetadata
    ) => Promise<void> | void,
    priority = 0,
    options?: ObserverRegistrationOptions
  ): void {
    this.eventBus.register(eventKey, listener, priority, options);
  }

  public getEventEmitter<PayloadType>(
    eventKeys: string | readonly string[],
    options?: EventEmitterOptions
  ): EventEmitter<PayloadType> {
    return this.eventBus.createEmitter(eventKeys, this as unknown as ContainerScope<object, object>, options);
  }

  public async registerPlugin<PluginType extends object>(
    contract: PluginContract<PluginType> | string,
    registration: RuntimePluginRegistration<PluginType, ContainerScope<ExternalsType, OverridesType>>
  ): Promise<PluginType> {
    if (this.disposed) {
      throw this.createDisposedScopeError();
    }
    return this.pluginRegistry.register(contract, registration, this);
  }

  public getPlugins<PluginType>(
    contract: PluginContract<PluginType> | string,
    qualifier?: QualifierFilter
  ): readonly PluginType[] {
    return this.pluginRegistry.getPlugins(contract, qualifier);
  }

  public getPluginCandidates<PluginType>(typeName: string): readonly CdiInstanceCandidate<PluginType>[] {
    return this.pluginRegistry.getCandidates<PluginType>(typeName);
  }

  public createChildScope<ChildExternalsType extends object = ExternalsType>(
    scopeName: string,
    childExternals?: ChildExternalsType
  ): ContainerScope<ChildExternalsType, OverridesType> {
    const mergedExternals = (childExternals === undefined
      ? this.externals
      : { ...this.externals, ...childExternals }) as unknown as ChildExternalsType;
    const child = new DefaultContainerScope<ChildExternalsType, OverridesType>(
      scopeName,
      mergedExternals,
      this.overrides,
      new ScopedDependentLifecycleTracker(this.dependentTracker),
      new HierarchicalScopedEventBus(this.eventBus),
      new ScopedPluginRegistry(this.pluginRegistry),
      this as unknown as DefaultContainerScope<object, OverridesType>,
      undefined,
      this.hostWrapper
    );
    this.notifyChildScopeCreated(child as unknown as ContainerScope<object, object>);
    return child;
  }

  public setHostInstantiationWrapper(wrapper: HostInstantiationWrapper | undefined): void {
    if (this.lifecycleOwner !== undefined) {
      this.lifecycleOwner.setHostInstantiationWrapper(wrapper);
      return;
    }
    this.hostWrapper = wrapper;
  }

  public runInHostContext<ResultType>(factory: () => ResultType): ResultType {
    if (this.lifecycleOwner !== undefined) {
      return this.lifecycleOwner.runInHostContext(factory);
    }
    return this.hostWrapper !== undefined ? this.hostWrapper(factory) : factory();
  }

  public flushSyncInits(): void {
    if (this.lifecycleOwner !== undefined) {
      this.lifecycleOwner.flushSyncInits();
      return;
    }
    for (const hook of this.pendingInits.splice(0)) {
      const maybePromise = this.runInHostContext(hook);
      if (maybePromise instanceof Promise) {
        this.pendingInits.push(() => maybePromise);
      }
    }
  }

  public async runScope<ChildExternalsType extends object = ExternalsType, ResultType = unknown>(
    scopeName: string,
    externalsOrCallback:
      | ChildExternalsType
      | undefined
      | ((scope: ContainerScope<ExternalsType, OverridesType>) => Promise<ResultType> | ResultType),
    maybeCallback?: (scope: ContainerScope<ChildExternalsType, OverridesType>) => Promise<ResultType> | ResultType
  ): Promise<ResultType> {
    const isTwoArg = typeof externalsOrCallback === 'function';
    const childExternals = isTwoArg ? undefined : (externalsOrCallback as ChildExternalsType | undefined);
    const callback = (isTwoArg ? externalsOrCallback : maybeCallback) as (
      scope: ContainerScope<ChildExternalsType, OverridesType>
    ) => Promise<ResultType> | ResultType;
    const childScope = this.createChildScope<ChildExternalsType>(scopeName, childExternals);
    try {
      return await runInScope(childScope, async () => {
        const result = await callback(childScope);
        await childScope.init();
        return result;
      });
    } finally {
      await childScope.dispose();
    }
  }

  public async init(): Promise<void> {
    while (this.pendingInits.length > 0) {
      const next = this.pendingInits.shift() as () => Promise<void> | void;
      await next();
    }
  }

  public async dispose(): Promise<void> {
    if (this.disposing) {
      return;
    }
    this.disposing = true;
    this.abortController?.abort();
    await drainDisposablesReverse(this.disposables);
    this.disposed = true;
    this.childScopeListeners?.clear();
    this.pluginRegistry.clear();
    this.dependentTracker.clear();
    this.instances.clear();
  }

  public async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }

  private notifyChildScopeCreated(child: ContainerScope<object, object>): void {
    if (this.childScopeListeners !== undefined) {
      for (const listener of this.childScopeListeners) {
        listener(child);
      }
    }
    this.parent?.notifyChildScopeCreated(child);
  }

  private createDisposedScopeError(): CdiDeploymentError {
    return new CdiDeploymentError('UNKNOWN_SCOPE', `Scope '${this.scopeName}' has already been disposed.`);
  }

  private withLifecycleOwner(
    owner: DefaultContainerScope<object, OverridesType>,
    activation?: AsyncActivationContext
  ): ContainerScope<ExternalsType, OverridesType> {
    const sameScope = (owner as unknown) === (this.lifecycleOwner ?? this);
    return new DefaultContainerScope<ExternalsType, OverridesType>(
      sameScope ? owner.scopeName : '',
      this.externals,
      this.overrides,
      this.dependentTracker,
      this.eventBus,
      owner.pluginRegistry,
      sameScope ? owner.parent : (this as unknown as DefaultContainerScope<object, OverridesType>),
      owner,
      undefined,
      activation
    );
  }

  private tryFindScopeOwner(targetScope: string): DefaultContainerScope<object, OverridesType> | undefined {
    if (this.scopeName === targetScope) {
      return (this.lifecycleOwner ?? this) as unknown as DefaultContainerScope<object, OverridesType>;
    }
    return this.parent?.tryFindScopeOwner(targetScope);
  }

  private findScopeOwner(targetScope: string): DefaultContainerScope<object, OverridesType> {
    const found = this.tryFindScopeOwner(targetScope);
    if (found !== undefined) {
      return found;
    }
    throw new CdiDeploymentError(
      'UNKNOWN_SCOPE',
      `Scope '${targetScope}' is not active in the current container context.`
    );
  }

  private resolveLocal<BeanType>(token: symbol | string, build: () => BeanType): BeanType {
    if (this.disposed) {
      throw this.createDisposedScopeError();
    }
    if (this.instances.has(token)) {
      return this.instances.get(token) as BeanType;
    }
    if (this.resolving.has(token)) {
      throw new CdiDeploymentError(
        'CIRCULAR_DEPENDENCY',
        `Circular dependency encountered at runtime while resolving '${String(token)}'.`
      );
    }
    this.resolving.add(token);
    try {
      const created = this.runInHostContext(build);
      this.instances.set(token, created);
      if (this.scopeName !== 'singleton' && this.pendingAsync.size === 0) {
        this.flushSyncInits();
      }
      return created;
    } finally {
      this.resolving.delete(token);
    }
  }

  private resolveLocalAsync<BeanType>(
    token: symbol | string,
    build: (activation: AsyncActivationContext) => Promise<BeanType>
  ): Promise<BeanType> {
    if (this.disposing) {
      return Promise.reject(this.createDisposedScopeError());
    }
    if (this.instances.has(token)) {
      return Promise.resolve(this.instances.get(token) as BeanType);
    }
    const inFlight = this.pendingAsync.get(token);
    if (inFlight !== undefined) {
      return inFlight as Promise<BeanType>;
    }
    const activation: AsyncActivationContext = { inits: [], disposables: [] };
    const loadPromise = (async (): Promise<BeanType> => {
      try {
        try {
          const created = await build(activation);
          while (!this.disposing && activation.inits.length > 0) {
            const next = activation.inits.shift() as () => Promise<void> | void;
            await next();
          }
          if (this.disposing) {
            throw this.createDisposedScopeError();
          }
          this.disposables.push(...activation.disposables);
          this.instances.set(token, created);
          return created;
        } finally {
          this.pendingAsync.delete(token);
        }
      } catch (error) {
        if (this.disposing) {
          await drainDisposablesReverse(activation.disposables);
        }
        throw error;
      }
    })();
    this.pendingAsync.set(token, loadPromise);
    return loadPromise;
  }
}

/**
 * Creates a new root {@link ContainerScope} for tree-shakable bean resolvers.
 *
 * @param externals - External runtime values required by the container graph.
 * @param overrides - Optional bean instance overrides.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createContainerScope<
  ExternalsType extends object = Record<string, never>,
  OverridesType extends object = Record<string, never>
>(externals?: ExternalsType, overrides?: OverridesType): ContainerScope<ExternalsType, OverridesType> {
  return new DefaultContainerScope<ExternalsType, OverridesType>(
    'singleton',
    (externals ?? {}) as ExternalsType,
    overrides,
    new ScopedDependentLifecycleTracker(),
    new HierarchicalScopedEventBus(),
    new ScopedPluginRegistry()
  );
}
