/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  APP_INITIALIZER,
  DestroyRef,
  type EnvironmentProviders,
  Injector,
  inject,
  makeEnvironmentProviders,
  type Provider,
  type ProviderToken,
  runInInjectionContext
} from '@angular/core';
import {
  type BeanScope,
  CdiDeploymentError,
  type ContainerScope,
  createLazyBeanProxy,
  type HostInstantiationWrapper,
  readContractMetadata,
  runScopeStartupTasks,
  type StartupExecutionMode,
  type StartupRunFilter
} from '@sateen/cdi';
import {
  assertNotErasedGenericToken,
  CDI_CONTAINER_BRIDGE,
  type CdiBridgeLookup,
  type CdiLookupToken,
  formatGenericTokenErasedMessage,
  readAngularContractMetadata
} from './tokens';

/**
 * Single contract, abstract class, concrete bean, or `@Lazy()` resolver entry registered in {@link ProvideCdiScopeConfig}.
 */
export type CdiBridgeBindingEntry<ScopeType> = {
  /**
   * Optional runtime token (`CdiContract<T>`, `abstract class`, concrete class constructor, or `InjectionToken<T>`) exposed directly to Angular's `inject(...)`.
   */
  readonly token?: ProviderToken<unknown>;

  /**
   * Canonical TypeScript contract or class name.
   */
  readonly name: string;

  /**
   * Optional `@Named` qualifier string.
   */
  readonly qualifier?: string;

  /**
   * Effective CDI scope of the backing bean (`'singleton'`, `'dependent'`, or custom scope name).
   */
  readonly scope?: BeanScope;

  /**
   * Whether this binding should be eagerly instantiated during `APP_INITIALIZER` bootstrap.
   */
  readonly eagerSingleton?: boolean;

  /**
   * Synchronous resolver function emitted in `cdi-container.gen.ts` (omitted for `@Lazy()` async-only beans).
   */
  readonly resolve?: (scope: ScopeType) => unknown;

  /**
   * Asynchronous resolver function emitted in `cdi-container.gen.ts` for `@Lazy()` code-split beans.
   */
  readonly resolveAsync?: (scope: ScopeType) => Promise<unknown>;

  /**
   * Sorted public async method names when this binding's contract is 100%-async and eligible for a transparent `@Lazy()` client proxy.
   */
  readonly lazyProxyMethods?: readonly string[];

  /**
   * Optional generic type parameter names attached to open generic bean constructors (`['EntityType']`) so unrewritten runtime `inject(Repo)` calls fail fast with `GENERIC_TOKEN_ERASED`.
   */
  readonly erasedGenericParams?: readonly string[];
};

/**
 * User-facing configuration options accepted by generated `provide<Prefix>Cdi(options)` functions.
 */
export type ProvideCdiOptions<ExternalsType extends object, OverridesType extends object> = {
  /**
   * Factory executed inside Angular's injection context (`inject(HttpClient)`, etc.) to supply CDI external dependencies.
   */
  readonly externals?: () => ExternalsType;

  /**
   * Optional compile-time-typed bean or interface instance overrides.
   */
  readonly overrides?: OverridesType;

  /**
   * Optional `@Startup()` phase execution policy (`'all'` by default in Angular applications, `'blocking'`, or `'none'`).
   */
  readonly startupMode?: StartupExecutionMode;
};

/**
 * Optional startup orchestration settings passed to {@link ContainerScopeBridge}.
 */
export type ContainerScopeBridgeOptions<ScopeType> = {
  /**
   * Optional `@Startup()` coordinator registration callback invoked during {@link ContainerScopeBridge.init}.
   */
  readonly registerStartup?: (scope: ScopeType, options?: { readonly mode?: StartupExecutionMode }) => Promise<void>;

  /**
   * Optional `@Startup()` execution mode (`'all'` by default).
   */
  readonly startupMode?: StartupExecutionMode;
};

/**
 * Full runtime bridge configuration consumed by {@link provideCdiScope}.
 */
export type ProvideCdiScopeConfig<
  ExternalsType extends object,
  OverridesType extends object,
  ScopeType extends ContainerScope<ExternalsType, OverridesType>
> = ProvideCdiOptions<ExternalsType, OverridesType> & {
  /**
   * Scope factory emitted in `cdi-container.gen.ts` (`create<Prefix>Scope`).
   */
  readonly createScope: (externals: ExternalsType, overrides?: OverridesType) => ScopeType;

  /**
   * Optional `@Observes` / `@ObservesAsync` listener registration callback (`register<Prefix>Observers`).
   */
  readonly registerObservers?: (scope: ScopeType) => void;

  /**
   * Optional `@Startup()` coordinator registration callback invoked during Angular `APP_INITIALIZER` initialization.
   */
  readonly registerStartup?: (scope: ScopeType, options?: { readonly mode?: StartupExecutionMode }) => Promise<void>;

  /**
   * Static descriptor table mapping contracts and bean constructors to generated resolvers.
   */
  readonly bindings: readonly CdiBridgeBindingEntry<ScopeType>[];
};

function formatQualifiedKey(name: string, qualifier: string | undefined): string {
  return qualifier !== undefined ? `${name}@${qualifier}` : name;
}

/**
 * Concrete {@link CdiBridgeLookup} adapting a generated `ContainerScope` and static binding table into Angular DI.
 */
export class ContainerScopeBridge<
  ExternalsType extends object,
  OverridesType extends object,
  ScopeType extends ContainerScope<ExternalsType, OverridesType>
> implements CdiBridgeLookup
{
  public readonly scope: ContainerScope<Record<string, unknown>, Record<string, unknown>>;
  private readonly byToken = new Map<object, CdiBridgeBindingEntry<ScopeType>>();
  private readonly byQualifiedName = new Map<string, CdiBridgeBindingEntry<ScopeType>>();
  private readonly hostWrapper: HostInstantiationWrapper | undefined;
  private initPromise: Promise<void> | undefined;
  private disposePromise: Promise<void> | undefined;

  public constructor(
    private readonly typedScope: ScopeType,
    private readonly bindings: readonly CdiBridgeBindingEntry<ScopeType>[],
    private readonly ngInjector?: Injector,
    private readonly options?: ContainerScopeBridgeOptions<ScopeType>
  ) {
    this.scope = typedScope as unknown as ContainerScope<Record<string, unknown>, Record<string, unknown>>;
    this.hostWrapper = ngInjector !== undefined ? fn => runInInjectionContext(ngInjector, fn) : undefined;
    if (this.hostWrapper !== undefined) {
      this.typedScope.setHostInstantiationWrapper(this.hostWrapper);
    }
    for (const entry of bindings) {
      if (entry.token !== undefined && !this.byToken.has(entry.token)) {
        this.byToken.set(entry.token, entry);
      }
      const key = formatQualifiedKey(entry.name, entry.qualifier);
      if (!this.byQualifiedName.has(key)) {
        this.byQualifiedName.set(key, entry);
      }
    }
  }

  public get<InstanceType>(token: CdiLookupToken<InstanceType>, qualifier?: string): InstanceType {
    assertNotErasedGenericToken(token);
    const entry = this.locateEntry(token, qualifier);
    if (entry === undefined) {
      throw new CdiDeploymentError(
        'MISSING_BINDING',
        `No CDI binding registered in @sateen/plugin-angular bridge for '${this.describeToken(token, qualifier)}'.`
      );
    }
    if (entry.erasedGenericParams !== undefined) {
      throw new CdiDeploymentError(
        'GENERIC_TOKEN_ERASED',
        formatGenericTokenErasedMessage(entry.name, entry.erasedGenericParams)
      );
    }
    return this.invokeSyncEntry<InstanceType>(entry);
  }

  public async getAsync<InstanceType>(token: CdiLookupToken<InstanceType>, qualifier?: string): Promise<InstanceType> {
    assertNotErasedGenericToken(token);
    const entry = this.locateEntry(token, qualifier);
    if (entry === undefined) {
      throw new CdiDeploymentError(
        'MISSING_BINDING',
        `No CDI binding registered in @sateen/plugin-angular bridge for '${this.describeToken(token, qualifier)}'.`
      );
    }
    if (entry.erasedGenericParams !== undefined) {
      throw new CdiDeploymentError(
        'GENERIC_TOKEN_ERASED',
        formatGenericTokenErasedMessage(entry.name, entry.erasedGenericParams)
      );
    }
    return this.invokeAsyncEntry<InstanceType>(entry);
  }

  public getByName<InstanceType>(name: string, qualifier?: string): InstanceType {
    const entry = this.byQualifiedName.get(formatQualifiedKey(name, qualifier));
    if (entry === undefined) {
      throw new CdiDeploymentError(
        'MISSING_BINDING',
        `No CDI binding registered in @sateen/plugin-angular bridge for '${formatQualifiedKey(name, qualifier)}'.`
      );
    }
    return this.invokeSyncEntry<InstanceType>(entry);
  }

  public async getByNameAsync<InstanceType>(name: string, qualifier?: string): Promise<InstanceType> {
    const entry = this.byQualifiedName.get(formatQualifiedKey(name, qualifier));
    if (entry === undefined) {
      throw new CdiDeploymentError(
        'MISSING_BINDING',
        `No CDI binding registered in @sateen/plugin-angular bridge for '${formatQualifiedKey(name, qualifier)}'.`
      );
    }
    return this.invokeAsyncEntry<InstanceType>(entry);
  }

  public hasByName(name: string, qualifier?: string): boolean {
    return this.byQualifiedName.has(formatQualifiedKey(name, qualifier));
  }

  public getLazyProxyByName<InstanceType>(name: string, qualifier?: string): InstanceType {
    const entry = this.byQualifiedName.get(formatQualifiedKey(name, qualifier));
    if (entry === undefined) {
      throw new CdiDeploymentError(
        'MISSING_BINDING',
        `No CDI binding registered in @sateen/plugin-angular bridge for '${formatQualifiedKey(name, qualifier)}'.`
      );
    }
    return this.createEntryLazyProxy<InstanceType>(entry);
  }

  public createChildBridge(
    scopeName: string,
    externals?: Readonly<Record<string, unknown>>,
    childNgInjector?: Injector
  ): CdiBridgeLookup {
    const effectiveInjector = childNgInjector ?? this.ngInjector;
    if (childNgInjector !== undefined) {
      this.typedScope.setHostInstantiationWrapper(fn => runInInjectionContext(childNgInjector, fn));
    }
    try {
      const childScope = this.typedScope.createChildScope(scopeName, externals);
      return new ContainerScopeBridge(childScope as unknown as ScopeType, this.bindings, effectiveInjector);
    } finally {
      this.typedScope.setHostInstantiationWrapper(this.hostWrapper);
    }
  }

  public init(): Promise<void> {
    if (this.initPromise === undefined) {
      this.initPromise = this.runInitialization();
    }
    return this.initPromise;
  }

  public runStartupTasks(filter?: StartupRunFilter): Promise<void> {
    return runScopeStartupTasks(this.typedScope, filter);
  }

  public dispose(): Promise<void> {
    if (this.disposePromise === undefined) {
      this.disposePromise = this.typedScope.dispose();
    }
    return this.disposePromise;
  }

  private async runInitialization(): Promise<void> {
    for (const entry of this.bindings) {
      if (entry.eagerSingleton === true && entry.resolve !== undefined) {
        this.invokeSyncEntry(entry);
      }
    }
    await this.typedScope.init();
    if (this.options?.registerStartup !== undefined) {
      await this.options.registerStartup(this.typedScope, { mode: this.options.startupMode });
    }
  }

  private locateEntry<InstanceType>(
    token: CdiLookupToken<InstanceType>,
    qualifier: string | undefined
  ): CdiBridgeBindingEntry<ScopeType> | undefined {
    if (typeof token !== 'string') {
      const direct = this.byToken.get(token);
      if (direct !== undefined) {
        return qualifier === undefined ? direct : this.byQualifiedName.get(formatQualifiedKey(direct.name, qualifier));
      }
    }
    const cdiMeta = readContractMetadata(token);
    if (cdiMeta !== undefined) {
      return this.byQualifiedName.get(formatQualifiedKey(cdiMeta.contractName, qualifier ?? cdiMeta.qualifier));
    }
    const ngMeta = readAngularContractMetadata(token);
    if (ngMeta !== undefined) {
      return this.byQualifiedName.get(formatQualifiedKey(ngMeta.contractName, qualifier ?? ngMeta.qualifier));
    }
    if (typeof token === 'string') {
      return this.byQualifiedName.get(formatQualifiedKey(token, qualifier));
    }
    const rawName = (token as { readonly name?: string }).name ?? String(token);
    return this.byQualifiedName.get(formatQualifiedKey(rawName, qualifier));
  }

  private invokeSyncEntry<InstanceType>(entry: CdiBridgeBindingEntry<ScopeType>): InstanceType {
    if (entry.resolve === undefined) {
      if (entry.lazyProxyMethods !== undefined && entry.resolveAsync !== undefined) {
        return this.createEntryLazyProxy<InstanceType>(entry);
      }
      throw new CdiDeploymentError(
        'LAZY_SYNC_INJECTION',
        `[CDI:LAZY_SYNC_INJECTION] '${entry.name}' is @Lazy() (async code-split). Replace 'inject(${entry.name})' with 'injectLazy(${entry.name})' or 'injectLazySignal(${entry.name})'.`
      );
    }
    const resolveAndFlush = (): InstanceType => {
      const instance = (entry.resolve as (scope: ScopeType) => InstanceType)(this.typedScope);
      this.typedScope.flushSyncInits();
      return instance;
    };
    return this.ngInjector !== undefined ? runInInjectionContext(this.ngInjector, resolveAndFlush) : resolveAndFlush();
  }

  private createEntryLazyProxy<InstanceType>(entry: CdiBridgeBindingEntry<ScopeType>): InstanceType {
    return createLazyBeanProxy<InstanceType>(
      () => this.invokeAsyncEntry<InstanceType>(entry),
      entry.lazyProxyMethods,
      entry.scope === 'dependent' ? { memoize: true } : undefined
    );
  }

  private async invokeAsyncEntry<InstanceType>(entry: CdiBridgeBindingEntry<ScopeType>): Promise<InstanceType> {
    if (entry.resolveAsync !== undefined) {
      return (await entry.resolveAsync(this.typedScope)) as InstanceType;
    }
    return this.invokeSyncEntry<InstanceType>(entry);
  }

  private describeToken<InstanceType>(token: CdiLookupToken<InstanceType>, qualifier: string | undefined): string {
    const cdiMeta = readContractMetadata(token);
    if (cdiMeta !== undefined) {
      return formatQualifiedKey(cdiMeta.contractName, qualifier ?? cdiMeta.qualifier);
    }
    const ngMeta = readAngularContractMetadata(token);
    if (ngMeta !== undefined) {
      return formatQualifiedKey(ngMeta.contractName, qualifier ?? ngMeta.qualifier);
    }
    const rawName = typeof token === 'string' ? token : ((token as { readonly name?: string }).name ?? String(token));
    return formatQualifiedKey(rawName, qualifier);
  }
}

/**
 * Registers a generated `@sateen/cdi` `ContainerScope` inside an Angular `EnvironmentInjector`, wiring `APP_INITIALIZER` lifecycle initialization, `DestroyRef` reverse-order disposal, `runInInjectionContext` forwarding, and direct `inject(Contract)` providers.
 *
 * @param config - Generated scope factory, observer registration, externals factory, and binding descriptors.
 */
/* @__NO_SIDE_EFFECTS__ */
export function provideCdiScope<
  ExternalsType extends object,
  OverridesType extends object,
  ScopeType extends ContainerScope<ExternalsType, OverridesType>
>(config: ProvideCdiScopeConfig<ExternalsType, OverridesType, ScopeType>): EnvironmentProviders {
  const tokenProviders: Provider[] = [];
  const registeredTokens = new Set<object>();

  for (const entry of config.bindings) {
    if (entry.token !== undefined && !registeredTokens.has(entry.token)) {
      registeredTokens.add(entry.token);
      const token = entry.token;
      tokenProviders.push({
        provide: token,
        useFactory: () => inject(CDI_CONTAINER_BRIDGE).get(token as CdiLookupToken<unknown>)
      });
    }
  }

  return makeEnvironmentProviders([
    {
      provide: CDI_CONTAINER_BRIDGE,
      useFactory: () => {
        const ngInjector = inject(Injector);
        const externals = config.externals !== undefined ? config.externals() : ({} as ExternalsType);
        const scope = config.createScope(externals, config.overrides);
        config.registerObservers?.(scope);
        const bridge = new ContainerScopeBridge(scope, config.bindings, ngInjector, {
          registerStartup: config.registerStartup,
          startupMode: config.startupMode
        });
        inject(DestroyRef).onDestroy(() => {
          void bridge.dispose();
        });
        return bridge;
      }
    },
    {
      provide: APP_INITIALIZER,
      multi: true,
      useFactory: () => {
        const bridge = inject(CDI_CONTAINER_BRIDGE);
        return () => bridge.init();
      }
    },
    ...tokenProviders
  ]);
}
