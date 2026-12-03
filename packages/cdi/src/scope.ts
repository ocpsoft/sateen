/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { createCdiInstance } from './runtime/cdi-instance';
import { createContainerScope } from './runtime/default-container-scope';
import {
  type EventEmitterOptions,
  HierarchicalScopedEventBus,
  type ObserverRegistrationOptions
} from './runtime/event-bus';
import {
  enterTokenInjectionContext,
  inject,
  withInjectedMembers,
  withInjectionContext,
  withTokenInjectionContext
} from './runtime/injection-context';
import { createLiteContainerScope } from './runtime/lite-container-scope';
import {
  definePluginContract,
  type PluginContract,
  type RuntimePluginRegistration,
  resolveMultiBinding,
  ScopedPluginRegistry
} from './runtime/plugin-registry';
import {
  type ContextualScopeHandle,
  configureAmbientScopeStorage,
  createDefaultAmbientScopeStorage,
  createNormalScopeProxy,
  getActiveScope,
  getAmbientScopeStorage,
  LexicalScopeStorage,
  requireActiveScope,
  runInScope
} from './runtime/scope-context';
import { createStartupCoordinator, runScopeStartupTasks } from './runtime/startup-coordinator';
import type {
  AttachStartupOptions,
  CdiInstanceCandidate,
  EventEmitter,
  EventMetadata,
  QualifierFilter,
  StartupCoordinator,
  StartupCoordinatorConfig,
  StartupRegistrationDescriptor
} from './types';

export type {
  EventEmitterOptions,
  ObserverRegistrationOptions,
  ScopedEventBusOptions,
  ScopedObserverRegistry
} from './runtime/event-bus';
export type { TokenInjectionResolver } from './runtime/injection-context';
export type {
  PluginContract,
  RuntimePluginCommonOptions,
  RuntimePluginRegistration,
  StaticMultiBindingCandidate,
  ZeroArgPluginConstructor
} from './runtime/plugin-registry';
export type {
  AmbientGlobalHost,
  AmbientScopeStorage,
  AmbientScopeStorageConstructor,
  BuiltinAsyncHooksModule,
  ContextualScopeHandle
} from './runtime/scope-context';
export type { AttachStartupOptions, StartupCoordinator, StartupCoordinatorConfig, StartupRegistrationDescriptor };
export {
  configureAmbientScopeStorage,
  createCdiInstance,
  createContainerScope,
  createDefaultAmbientScopeStorage,
  createLiteContainerScope,
  createNormalScopeProxy,
  createStartupCoordinator,
  definePluginContract,
  enterTokenInjectionContext,
  getActiveScope,
  getAmbientScopeStorage,
  HierarchicalScopedEventBus,
  inject,
  LexicalScopeStorage,
  requireActiveScope,
  resolveMultiBinding,
  runInScope,
  runScopeStartupTasks,
  ScopedPluginRegistry,
  withInjectedMembers,
  withInjectionContext,
  withTokenInjectionContext
};

/**
 * Host DI execution wrapper (for example Angular's `runInInjectionContext(ngInjector, fn)`) invoked synchronously around bean instantiation and synchronous `@PostConstruct` hooks.
 */
export type HostInstantiationWrapper = <ResultType>(factory: () => ResultType) => ResultType;

/**
 * Runtime execution scope backing generated tree-shakable resolvers, lifecycle callbacks,
 * typed event buses, programmatic `Instance<T>` handles, and child contextual scopes.
 */
export interface ContainerScope<
  ExternalsType extends object = Record<string, never>,
  OverridesType extends object = Record<string, never>
> extends AsyncDisposable,
    ContextualScopeHandle {
  /**
   * Strongly-typed external dependencies supplied when creating this scope.
   */
  readonly externals: ExternalsType;

  /**
   * Optional bean instance overrides supplied for testing or environment customization.
   */
  readonly overrides: OverridesType | undefined;

  /**
   * Name of this scope (`'singleton'` for root scopes, or a custom scope identifier for child scopes).
   */
  readonly scopeName: string;

  /**
   * Cancellation signal aborted automatically as soon as {@link dispose} begins on this scope.
   */
  readonly abortSignal: AbortSignal;

  /**
   * Registers a listener notified whenever a direct or nested child contextual scope is created under this scope.
   *
   * @param listener - Callback receiving each newly created child {@link ContainerScope}.
   * @returns Unsubscribe thunk removing `listener`.
   */
  onChildScopeCreated(listener: (childScope: ContainerScope<object, object>) => void): () => void;

  /**
   * Checks whether `targetScope` is active anywhere in this scope or its ancestor chain.
   *
   * @param targetScope - Scope identifier to test (for example `'request'` or `'singleton'`).
   */
  hasScope(targetScope: string): boolean;

  /**
   * Checks whether `targetScope` is active in the current scope hierarchy AND already holds a warm cached instance for `token`.
   *
   * Used by conditional `@Observes({ reception: 'IF_EXISTS' })` listeners to avoid instantiating cold beans.
   *
   * @param token - Unique symbol or string key identifying the bean slot.
   * @param targetScope - Scope owning the cached instance (defaults to `'singleton'`).
   */
  hasInstance(token: symbol | string, targetScope?: string): boolean;

  /**
   * Resolves a cached bean instance in the scope matching `targetScope` or constructs and caches it on first access.
   *
   * @param token - Unique symbol or string key identifying the bean slot.
   * @param factory - Instantiation callback executed at most once per scope instance.
   * @param targetScope - Scope that owns the cached instance (`'singleton'` delegates to root scope automatically).
   */
  getOrCreate<BeanType>(
    token: symbol | string,
    factory: (scope: ContainerScope<ExternalsType, OverridesType>) => BeanType,
    targetScope?: string
  ): BeanType;

  /**
   * Asynchronously resolves a cached bean instance in `targetScope` or constructs, runs pending `@PostConstruct` hooks,
   * deduplicates concurrent in-flight loads, and caches it on first access.
   *
   * @param token - Unique symbol or string key identifying the bean slot.
   * @param factory - Asynchronous instantiation callback executed at most once per scope instance.
   * @param targetScope - Scope that owns the cached instance (`'singleton'` delegates to root scope automatically).
   */
  getOrCreateAsync<BeanType>(
    token: symbol | string,
    factory: (scope: ContainerScope<ExternalsType, OverridesType>) => Promise<BeanType>,
    targetScope?: string
  ): Promise<BeanType>;

  /**
   * Executes a synchronous `@Dependent` bean factory while capturing any `@PreDestroy` or `@Disposes` hooks
   * registered by it or its transitive `@Dependent` dependencies so `Instance.destroy(bean)` can release them early.
   *
   * @param factory - Synchronous `@Dependent` instantiation callback.
   */
  trackDependentInstance<BeanType>(factory: () => BeanType): BeanType;

  /**
   * Executes an asynchronous `@Dependent` bean factory while capturing its `@PreDestroy` or `@Disposes` hooks
   * for early destruction via `Instance.destroy(bean)`.
   *
   * @param factory - Asynchronous `@Dependent` instantiation callback.
   */
  trackDependentInstanceAsync<BeanType>(factory: () => Promise<BeanType>): Promise<BeanType>;

  /**
   * Destroys a `@Dependent` bean instance previously tracked in this scope hierarchy, running its captured
   * `@PreDestroy` and `@Disposes` callbacks once in reverse registration order.
   *
   * @param instance - `@Dependent` instance to destroy.
   */
  destroyInstance(instance: unknown): Promise<void>;

  /**
   * Registers a `@PostConstruct` callback to run in topological order when {@link init} is awaited.
   *
   * @param callback - Synchronous or asynchronous initialization callback.
   */
  registerInit(callback: () => Promise<void> | void): void;

  /**
   * Registers a `@PreDestroy` or `@Disposes` callback to run in reverse instantiation order when {@link dispose} is awaited.
   *
   * @param callback - Synchronous or asynchronous cleanup callback.
   */
  registerDisposable(callback: () => Promise<void> | void): void;

  /**
   * Registers an `@Observes()` or `@ObservesAsync()` event listener on the scope's typed event bus.
   *
   * @param eventKey - Canonical event channel key.
   * @param listener - Observer callback invoked with `(event, firingScope, metadata)`.
   * @param priority - Observer priority (higher runs earlier; defaults to `0`).
   * @param options - Optional async-only flag for `@ObservesAsync()`.
   */
  registerObserver<PayloadType>(
    eventKey: string,
    listener: (
      event: PayloadType,
      firingScope: ContainerScope<ExternalsType, OverridesType>,
      metadata: EventMetadata
    ) => Promise<void> | void,
    priority?: number,
    options?: ObserverRegistrationOptions
  ): void;

  /**
   * Obtains a typed {@link EventEmitter} dispatching to all observers registered across `eventKeys` in this scope hierarchy.
   *
   * @param eventKeys - Single canonical channel key or array of polymorphic/qualified channel keys.
   * @param options - Optional `InjectionPoint` and subtype hierarchy metadata.
   */
  getEventEmitter<PayloadType>(
    eventKeys: string | readonly string[],
    options?: EventEmitterOptions
  ): EventEmitter<PayloadType>;

  /**
   * Dynamically loads, initializes (`@PostConstruct`), and registers a post-compile runtime plugin into `Instance<T>`
   * and multi-binding `readonly T[]` channels owned by this scope, tying `@PreDestroy` / `onDestroy` teardown to `scope.dispose()`.
   *
   * @param contract - Typed {@link PluginContract} token (`definePluginContract<T>('...')`) or canonical interface name.
   * @param registration - Plugin class, factory, or pre-built instance registration options.
   */
  registerPlugin<PluginType extends object>(
    contract: PluginContract<PluginType> | string,
    registration: RuntimePluginRegistration<PluginType, ContainerScope<ExternalsType, OverridesType>>
  ): Promise<PluginType>;

  /**
   * Returns all dynamically registered runtime plugins matching `contract` (and optional `qualifier`) across this scope hierarchy
   * in descending `@Priority` order.
   *
   * @param contract - Typed {@link PluginContract} token or canonical interface name.
   * @param qualifier - Optional qualifier or multi-qualifier filter.
   */
  getPlugins<PluginType>(
    contract: PluginContract<PluginType> | string,
    qualifier?: QualifierFilter
  ): readonly PluginType[];

  /**
   * Returns raw {@link CdiInstanceCandidate} descriptors for dynamically registered plugins matching `typeName` in this scope hierarchy.
   *
   * @param typeName - Canonical target interface or class name.
   */
  getPluginCandidates<PluginType>(typeName: string): readonly CdiInstanceCandidate<PluginType>[];

  /**
   * Creates an isolated child contextual scope (for example `'request'` or `'tenant'`) sharing root singletons.
   *
   * @param scopeName - Custom contextual scope name.
   * @param childExternals - Optional additional or overridden external values scoped to this child context.
   */
  createChildScope<ChildExternalsType extends object = ExternalsType>(
    scopeName: string,
    childExternals?: ChildExternalsType
  ): ContainerScope<ChildExternalsType, OverridesType>;

  /**
   * Creates an isolated child contextual scope, initializes it, executes `callback` with the child scope bound as the
   * ambient scope context (`runInScope`), and disposes the child scope automatically when `callback` settles.
   *
   * @param scopeName - Custom contextual scope name (such as `'request'`).
   * @param callback - Synchronous or asynchronous callback executed inside the child scope.
   */
  runScope<ResultType>(
    scopeName: string,
    callback: (scope: ContainerScope<ExternalsType, OverridesType>) => Promise<ResultType> | ResultType
  ): Promise<ResultType>;

  /**
   * Creates an isolated child contextual scope with `childExternals`, initializes it, executes `callback` with the child scope
   * bound as the ambient scope context (`runInScope`), and disposes the child scope automatically when `callback` settles.
   *
   * @param scopeName - Custom contextual scope name (such as `'request'`).
   * @param childExternals - Contextual external values merged onto this scope's externals.
   * @param callback - Synchronous or asynchronous callback executed inside the child scope.
   */
  runScope<ChildExternalsType extends object = ExternalsType, ResultType = unknown>(
    scopeName: string,
    childExternals: ChildExternalsType | undefined,
    callback: (scope: ContainerScope<ChildExternalsType, OverridesType>) => Promise<ResultType> | ResultType
  ): Promise<ResultType>;

  /**
   * Configures an optional host DI context wrapper (such as Angular's `runInInjectionContext(ngInjector, ...)`)
   * applied synchronously around bean construction and synchronous `@PostConstruct()` hooks owned by this scope.
   *
   * @param wrapper - Host wrapper callback, or `undefined` to clear.
   */
  setHostInstantiationWrapper(wrapper: HostInstantiationWrapper | undefined): void;

  /**
   * Executes `factory` inside this scope's configured {@link HostInstantiationWrapper} (when set),
   * preserving host DI contexts even after `@Lazy()` dynamic `await import(...)` continuations.
   *
   * @param factory - Synchronous instantiation callback.
   */
  runInHostContext<ResultType>(factory: () => ResultType): ResultType;

  /**
   * Executes any queued synchronous `@PostConstruct` callbacks immediately in registration order while keeping
   * asynchronous `@PostConstruct` Promises queued for {@link init}.
   */
  flushSyncInits(): void;

  /**
   * Executes all pending `@PostConstruct` callbacks in forward topological registration order (idempotent per bean).
   */
  init(): Promise<void>;

  /**
   * Disposes this scope and runs all registered `@PreDestroy` and `@Disposes` callbacks in strict reverse instantiation order (idempotent).
   */
  dispose(): Promise<void>;
}
