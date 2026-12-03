/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DestroyRef,
  type EnvironmentProviders,
  InjectionToken,
  Injector,
  inject,
  makeEnvironmentProviders,
  runInInjectionContext
} from '@angular/core';
import {
  type CdiContract,
  CdiDeploymentError,
  type Constructable,
  type ContainerScope,
  createLazyBeanProxy,
  type HostInstantiationWrapper,
  normalizeQualifierFilter,
  qualifierSetMatches,
  readContractMetadata,
  type StartupRunFilter
} from '@sateen/cdi';
import type { ResolvedBeanNode } from '@sateen/cdi/codegen';
import type { ScopedTestContext, TestDeployment } from '@sateen/test-harness';
import {
  assertNotErasedGenericToken,
  CDI_CONTAINER_BRIDGE,
  type CdiBridgeLookup,
  type CdiLookupToken,
  formatGenericTokenErasedMessage,
  readAngularContractMetadata
} from '../tokens';
import { DeploymentTokenMapper, type ProvideTestDeploymentOptions } from './deployment-token-mapper';

/**
 * Shared lookup surface implemented by both root {@link TestDeployment} and child {@link ScopedTestContext} instances.
 */
export interface TestDeploymentLookupTarget {
  /**
   * Optional underlying `ContainerScope` backing this deployment or child context.
   */
  readonly scope?: ContainerScope<Record<string, unknown>, Record<string, never>>;

  /**
   * Synchronously resolves a class constructor or {@link CdiContract} token.
   */
  get<InstanceType>(target: Constructable<InstanceType> | CdiContract<InstanceType>, qualifier?: string): InstanceType;

  /**
   * Asynchronously resolves a `@Lazy()` or regular class constructor or {@link CdiContract} token.
   */
  getAsync<InstanceType>(
    target: Constructable<InstanceType> | CdiContract<InstanceType>,
    qualifier?: string
  ): Promise<InstanceType>;

  /**
   * Synchronously resolves an interface or bean by TypeScript declaration name.
   */
  getByName<InstanceType>(typeName: string, qualifier?: string): InstanceType;

  /**
   * Asynchronously resolves a `@Lazy()` or regular interface or bean by TypeScript declaration name.
   */
  getByNameAsync<InstanceType>(typeName: string, qualifier?: string): Promise<InstanceType>;

  /**
   * Starts a child contextual scope under this lookup target.
   */
  beginScope(scopeName: string, externals?: Readonly<Record<string, unknown>>): ScopedTestContext;

  /**
   * Deterministically executes and awaits `@Startup()` tasks targeting this lookup target's scope.
   */
  runStartupTasks(filter?: StartupRunFilter): Promise<void>;

  /**
   * Disposes all contextual instances owned by this lookup target in reverse creation order.
   */
  dispose(): Promise<void>;
}

/**
 * Sealed {@link CdiBridgeLookup} adapter backed by a {@link TestDeployment} or child {@link ScopedTestContext}.
 */
export class TestDeploymentBridgeAdapter implements CdiBridgeLookup {
  public readonly scope: ContainerScope<Record<string, unknown>, Record<string, unknown>> | undefined;
  private readonly erasedByToken = new Map<
    object,
    { readonly name: string; readonly typeParameters: readonly string[] }
  >();
  private readonly hostWrapper: HostInstantiationWrapper | undefined;
  private disposePromise: Promise<void> | undefined;

  public constructor(
    private readonly rootDeployment: TestDeployment,
    private readonly target: TestDeploymentLookupTarget = rootDeployment,
    private readonly ngInjector?: Injector
  ) {
    this.scope = target.scope as ContainerScope<Record<string, unknown>, Record<string, unknown>> | undefined;
    this.hostWrapper = ngInjector !== undefined ? fn => runInInjectionContext(ngInjector, fn) : undefined;
    for (const erased of rootDeployment.erasedGenericTokens ?? []) {
      this.erasedByToken.set(erased.token, { name: erased.name, typeParameters: erased.typeParameters });
    }
    if (this.hostWrapper !== undefined) {
      this.scope?.setHostInstantiationWrapper(this.hostWrapper);
    }
  }

  public get<InstanceType>(token: CdiLookupToken<InstanceType>, qualifier?: string): InstanceType {
    this.guardErasedToken(token);
    const ngMeta = readAngularContractMetadata(token);
    if (ngMeta !== undefined) {
      return this.getByName<InstanceType>(ngMeta.contractName, qualifier ?? ngMeta.qualifier);
    }
    if (typeof token === 'string') {
      return this.getByName<InstanceType>(token, qualifier);
    }
    if (token instanceof InjectionToken) {
      throw new CdiDeploymentError(
        'MISSING_BINDING',
        `No TestDeployment binding registered for Angular InjectionToken '${token.toString()}'. Use defineContract<T>('${token.toString()}') or defineAngularContract<T>(...).`
      );
    }
    try {
      return this.target.get<InstanceType>(
        token as unknown as Constructable<InstanceType> | CdiContract<InstanceType>,
        qualifier
      );
    } catch (err) {
      const cdiMeta = readContractMetadata(token);
      const targetName = cdiMeta !== undefined ? cdiMeta.contractName : (token as { readonly name: string }).name;
      const effectiveQualifier = qualifier ?? cdiMeta?.qualifier;
      return this.resolveLazySyncOrThrow<InstanceType>(err, targetName, effectiveQualifier, () =>
        this.target.getAsync<InstanceType>(
          token as unknown as Constructable<InstanceType> | CdiContract<InstanceType>,
          qualifier
        )
      );
    }
  }

  public async getAsync<InstanceType>(token: CdiLookupToken<InstanceType>, qualifier?: string): Promise<InstanceType> {
    this.guardErasedToken(token);
    const ngMeta = readAngularContractMetadata(token);
    if (ngMeta !== undefined) {
      return this.target.getByNameAsync<InstanceType>(ngMeta.contractName, qualifier ?? ngMeta.qualifier);
    }
    if (typeof token === 'string') {
      return this.target.getByNameAsync<InstanceType>(token, qualifier);
    }
    if (token instanceof InjectionToken) {
      throw new CdiDeploymentError(
        'MISSING_BINDING',
        `No TestDeployment binding registered for Angular InjectionToken '${token.toString()}'. Use defineContract<T>('${token.toString()}') or defineAngularContract<T>(...).`
      );
    }
    return this.target.getAsync<InstanceType>(
      token as unknown as Constructable<InstanceType> | CdiContract<InstanceType>,
      qualifier
    );
  }

  public getByName<InstanceType>(name: string, qualifier?: string): InstanceType {
    try {
      return this.target.getByName<InstanceType>(name, qualifier);
    } catch (err) {
      return this.resolveLazySyncOrThrow<InstanceType>(err, name, qualifier, () =>
        this.target.getByNameAsync<InstanceType>(name, qualifier)
      );
    }
  }

  public getByNameAsync<InstanceType>(name: string, qualifier?: string): Promise<InstanceType> {
    return this.target.getByNameAsync<InstanceType>(name, qualifier);
  }

  public hasByName(name: string, qualifier?: string): boolean {
    return this.findMatchingBeanByName(name, qualifier) !== undefined;
  }

  public getLazyProxyByName<InstanceType>(name: string, qualifier?: string): InstanceType {
    const bean = this.findMatchingBeanByName(name, qualifier);
    if (bean === undefined) {
      throw new CdiDeploymentError(
        'MISSING_BINDING',
        `No TestDeployment binding registered for '${qualifier !== undefined ? `${name}@${qualifier}` : name}'.`
      );
    }
    const methods = this.findLazyProxyMethods(name, qualifier, bean);
    return createLazyBeanProxy<InstanceType>(
      () => this.target.getByNameAsync<InstanceType>(name, qualifier),
      methods,
      bean.scope === 'dependent' ? { memoize: true } : undefined
    );
  }

  public createChildBridge(
    scopeName: string,
    externals?: Readonly<Record<string, unknown>>,
    childNgInjector?: Injector
  ): CdiBridgeLookup {
    const effectiveInjector = childNgInjector ?? this.ngInjector;
    if (childNgInjector !== undefined) {
      this.scope?.setHostInstantiationWrapper(fn => runInInjectionContext(childNgInjector, fn));
    }
    try {
      const childContext: ScopedTestContext = this.target.beginScope(scopeName, externals);
      return new TestDeploymentBridgeAdapter(this.rootDeployment, childContext, effectiveInjector);
    } finally {
      this.scope?.setHostInstantiationWrapper(this.hostWrapper);
    }
  }

  public init(): Promise<void> {
    return Promise.resolve();
  }

  public runStartupTasks(filter?: StartupRunFilter): Promise<void> {
    return this.target.runStartupTasks(filter);
  }

  public dispose(): Promise<void> {
    if (this.disposePromise === undefined) {
      this.disposePromise = this.target.dispose();
    }
    return this.disposePromise;
  }

  private findMatchingBeanByName(name: string, qualifier?: string): ResolvedBeanNode | undefined {
    const requestedQuals = normalizeQualifierFilter(qualifier);
    const candidates: ResolvedBeanNode[] = [];
    for (const bean of this.rootDeployment.graph.beans.values()) {
      if (
        !bean.decorator &&
        bean.assistedTarget !== true &&
        (bean.className === name || bean.readableName === name || bean.exposedTypeNames.includes(name)) &&
        qualifierSetMatches(bean.qualifiers, requestedQuals, bean.explicitDefault === true, bean.nonbindingKeys)
      ) {
        candidates.push(bean);
      }
    }
    if (candidates.length === 0) {
      return undefined;
    }
    const alternatives = candidates.filter(cand => cand.alternative);
    return (alternatives.length > 0 ? alternatives : candidates)[0];
  }

  private findLazyProxyMethods(
    name: string,
    qualifier: string | undefined,
    bean: ResolvedBeanNode
  ): readonly string[] | undefined {
    const graph = this.rootDeployment.graph;
    if (qualifier === undefined) {
      const exposedIface = graph.exposedInterfaces.find(item => item.interfaceName === name);
      if (exposedIface !== undefined) {
        return exposedIface.lazyProxyMethods;
      }
      const exposedAbs = graph.exposedAbstractClasses?.find(item => item.className === name);
      if (exposedAbs !== undefined) {
        return exposedAbs.lazyProxyMethods;
      }
    }
    const exposedSpec = graph.exposedSpecializations?.find(
      item => item.contractName === name && item.qualifier === qualifier
    );
    if (exposedSpec !== undefined) {
      return exposedSpec.lazyProxyMethods;
    }
    return bean.lazyProxyMethods;
  }

  private resolveLazySyncOrThrow<InstanceType>(
    err: unknown,
    targetName: string,
    qualifier: string | undefined,
    loader: () => Promise<InstanceType>
  ): InstanceType {
    if (err instanceof CdiDeploymentError && err.code === 'EAGER_DEPENDENCY_ON_LAZY_BEAN') {
      const bean = this.findMatchingBeanByName(targetName, qualifier) as ResolvedBeanNode;
      const methods = this.findLazyProxyMethods(targetName, qualifier, bean);
      if (methods !== undefined) {
        return createLazyBeanProxy<InstanceType>(
          loader,
          methods,
          bean.scope === 'dependent' ? { memoize: true } : undefined
        );
      }
      throw new CdiDeploymentError(
        'LAZY_SYNC_INJECTION',
        `[CDI:LAZY_SYNC_INJECTION] '${targetName}' is @Lazy() (async code-split). Replace 'inject(${targetName})' with 'injectLazy(${targetName})' or 'injectLazySignal(${targetName})'.`
      );
    }
    throw err;
  }

  private guardErasedToken(token: unknown): void {
    assertNotErasedGenericToken(token);
    if (typeof token === 'function') {
      const erased = this.erasedByToken.get(token);
      if (erased !== undefined) {
        throw new CdiDeploymentError(
          'GENERIC_TOKEN_ERASED',
          formatGenericTokenErasedMessage(erased.name, erased.typeParameters)
        );
      }
    }
  }
}

/**
 * Registers a live {@link TestDeployment} inside Angular's `TestBed.configureTestingModule({ providers: [provideTestDeployment(deployment)] })` in a 100% test-runner-agnostic manner (identical test code across Jest CJS, Jest ESM, and Vitest).
 *
 * @param deployment - Live {@link TestDeployment} returned by `await TestDeployment.create()...boot()`.
 * @param options - Optional extra tokens or `disposeOnReset` lifecycle configuration.
 */
/* @__NO_SIDE_EFFECTS__ */
export function provideTestDeployment(
  deployment: TestDeployment,
  options?: ProvideTestDeploymentOptions
): EnvironmentProviders {
  const mapper = new DeploymentTokenMapper();
  const tokenProviders = mapper.mapDeploymentProviders(deployment, options?.tokens);
  const disposeOnReset = options?.disposeOnReset ?? true;

  return makeEnvironmentProviders([
    {
      provide: CDI_CONTAINER_BRIDGE,
      useFactory: () => {
        const ngInjector = inject(Injector);
        const bridge = new TestDeploymentBridgeAdapter(deployment, deployment, ngInjector);
        inject(DestroyRef).onDestroy(() => {
          deployment.scope?.setHostInstantiationWrapper(undefined);
          if (disposeOnReset) {
            void bridge.dispose();
          }
        });
        return bridge;
      }
    },
    ...tokenProviders
  ]);
}
