/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CdiContract,
  CdiDeploymentError,
  type ConcreteConstructor,
  type Constructable,
  type ContainerScope,
  type InjectionPoint,
  normalizeQualifierFilter,
  type PluginContract,
  type QualifierFilter,
  qualifierSetMatches,
  type RuntimePluginRegistration,
  readContractMetadata,
  resolveMultiBinding,
  resolveStoredQualifiers,
  runScopeStartupTasks,
  type StartupRunFilter
} from '@sateen/cdi';
import type { ResolvedBeanNode, SymbolId, ValidatedBeanGraph } from '@sateen/cdi/codegen';
import { createScopedEventRecorder, type EventRecorder } from './event-recorder';
import type { ErasedGenericRuntimeToken, ScopedTestContext, TestDeployment } from './index';
import { type ResolvedTokenMap, resolveTokensFromLookup, type TokenMap } from './token-resolution';

/**
 * Behavioral contract exposed by the in-memory bean executor to {@link DeploymentLookupFacade}.
 */
export interface BeanInstanceEngine {
  /**
   * Validated dependency graph backing this deployment.
   */
  readonly graph: ValidatedBeanGraph;

  /**
   * Loaded concrete class constructors indexed by base `SymbolId`.
   */
  readonly ctorByBaseSymbolId: ReadonlyMap<SymbolId, ConcreteConstructor>;

  /**
   * Default child-scope external values registered via `bindExternal(..., { scope })`.
   */
  readonly defaultScopedExternals: ReadonlyMap<string, Readonly<Record<string, unknown>>>;

  /**
   * Synchronous runtime tokens (`CdiContract<T>`, `abstract class` constructors, and concrete bean constructors) exposed to host DI frameworks.
   */
  readonly runtimeTokens: readonly (Constructable<unknown> | CdiContract<unknown>)[];

  /**
   * Open generic bean constructors loaded in this deployment for host DI generic-erasure guards.
   */
  readonly erasedGenericTokens?: readonly ErasedGenericRuntimeToken[];

  /**
   * Synchronously resolves a bean by its canonical `SymbolId`.
   */
  resolveBean(
    beanId: SymbolId,
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>,
    injectionPoint?: InjectionPoint
  ): object;

  /**
   * Asynchronously resolves a `@Lazy()` or regular bean by its canonical `SymbolId`.
   */
  resolveBeanAsync(
    beanId: SymbolId,
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>,
    injectionPoint?: InjectionPoint
  ): Promise<object>;

  /**
   * Wraps `baseInstance` with the ordered `@Decorator()` chain.
   */
  applyDecorators(
    baseInstance: object,
    decoratorChainIds: readonly SymbolId[],
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>
  ): unknown;
}

/**
 * Builds `TestDeployment` and `ScopedTestContext` handles with JSR-365 disambiguation over a {@link BeanInstanceEngine}.
 */
export class DeploymentLookupFacade {
  public constructor(private readonly engine: BeanInstanceEngine) {}

  /**
   * Constructs the root {@link TestDeployment} API bound to `rootScope`.
   */
  public createDeploymentHandle(
    rootScope: ContainerScope<Record<string, unknown>, Record<string, never>>
  ): TestDeployment {
    return {
      graph: this.engine.graph,
      scope: rootScope,
      runtimeTokens: this.engine.runtimeTokens,
      erasedGenericTokens: this.engine.erasedGenericTokens,
      get: <InstanceType>(
        target: Constructable<InstanceType> | CdiContract<InstanceType>,
        qualifier?: QualifierFilter
      ): InstanceType => this.lookupByConstructor(target, normalizeQualifierFilter(qualifier), rootScope),
      resolve: <MapType extends TokenMap>(tokens: MapType): ResolvedTokenMap<MapType> =>
        resolveTokensFromLookup(tokens, token => this.lookupByConstructor(token, [], rootScope)),
      getAsync: <InstanceType>(
        target: Constructable<InstanceType> | CdiContract<InstanceType>,
        qualifier?: QualifierFilter
      ): Promise<InstanceType> => this.lookupByConstructorAsync(target, normalizeQualifierFilter(qualifier), rootScope),
      getByName: <InstanceType>(typeName: string, qualifier?: QualifierFilter): InstanceType =>
        this.lookupByName(typeName, normalizeQualifierFilter(qualifier), rootScope),
      getByNameAsync: <InstanceType>(typeName: string, qualifier?: QualifierFilter): Promise<InstanceType> =>
        this.lookupByNameAsync(typeName, normalizeQualifierFilter(qualifier), rootScope),
      getAllByName: <InstanceType>(typeName: string, qualifier?: QualifierFilter): readonly InstanceType[] =>
        this.lookupAllByName(typeName, normalizeQualifierFilter(qualifier), rootScope),
      registerPlugin: <PluginType extends object>(
        contract: PluginContract<PluginType> | string,
        registration: RuntimePluginRegistration<
          PluginType,
          ContainerScope<Record<string, unknown>, Record<string, never>>
        >
      ): Promise<PluginType> => rootScope.registerPlugin(contract, registration),
      getPlugins: <PluginType>(
        contract: PluginContract<PluginType> | string,
        qualifier?: QualifierFilter
      ): readonly PluginType[] => rootScope.getPlugins(contract, qualifier),
      beginScope: (scopeName: string, externals?: Readonly<Record<string, unknown>>): ScopedTestContext =>
        this.beginChildScope(rootScope, scopeName, externals),
      runScope: <ResultType>(
        scopeName: string,
        externalsOrCallback:
          | Readonly<Record<string, unknown>>
          | undefined
          | ((scope: ScopedTestContext) => Promise<ResultType> | ResultType),
        maybeCallback?: (scope: ScopedTestContext) => Promise<ResultType> | ResultType
      ): Promise<ResultType> => this.runChildScope(rootScope, scopeName, externalsOrCallback, maybeCallback),
      fireEvent: <PayloadType>(eventTypeName: string, payload: PayloadType): void => {
        rootScope.getEventEmitter<PayloadType>(eventTypeName).fire(payload);
      },
      fireEventAsync: <PayloadType>(eventTypeName: string, payload: PayloadType): Promise<void> =>
        rootScope.getEventEmitter<PayloadType>(eventTypeName).fireAsync(payload),
      recordEvents: <PayloadType>(eventTypeOrClass: string | Constructable<PayloadType>): EventRecorder<PayloadType> =>
        createScopedEventRecorder(rootScope, eventTypeOrClass),
      runStartupTasks: (filter?: StartupRunFilter): Promise<void> => runScopeStartupTasks(rootScope, filter),
      dispose: () => rootScope.dispose(),
      [Symbol.asyncDispose]: () => rootScope.dispose()
    };
  }

  private createScopedTestContext(
    childScope: ContainerScope<Record<string, unknown>, Record<string, never>>
  ): ScopedTestContext {
    return {
      scope: childScope,
      get: <InstanceType>(
        target: Constructable<InstanceType> | CdiContract<InstanceType>,
        qualifier?: QualifierFilter
      ): InstanceType => this.lookupByConstructor(target, normalizeQualifierFilter(qualifier), childScope),
      resolve: <MapType extends TokenMap>(tokens: MapType): ResolvedTokenMap<MapType> =>
        resolveTokensFromLookup(tokens, token => this.lookupByConstructor(token, [], childScope)),
      getAsync: <InstanceType>(
        target: Constructable<InstanceType> | CdiContract<InstanceType>,
        qualifier?: QualifierFilter
      ): Promise<InstanceType> =>
        this.lookupByConstructorAsync(target, normalizeQualifierFilter(qualifier), childScope),
      getByName: <InstanceType>(typeName: string, qualifier?: QualifierFilter): InstanceType =>
        this.lookupByName(typeName, normalizeQualifierFilter(qualifier), childScope),
      getByNameAsync: <InstanceType>(typeName: string, qualifier?: QualifierFilter): Promise<InstanceType> =>
        this.lookupByNameAsync(typeName, normalizeQualifierFilter(qualifier), childScope),
      registerPlugin: <PluginType extends object>(
        contract: PluginContract<PluginType> | string,
        registration: RuntimePluginRegistration<
          PluginType,
          ContainerScope<Record<string, unknown>, Record<string, never>>
        >
      ): Promise<PluginType> => childScope.registerPlugin(contract, registration),
      getPlugins: <PluginType>(
        contract: PluginContract<PluginType> | string,
        qualifier?: QualifierFilter
      ): readonly PluginType[] => childScope.getPlugins(contract, qualifier),
      beginScope: (scopeName: string, externals?: Readonly<Record<string, unknown>>): ScopedTestContext =>
        this.beginChildScope(childScope, scopeName, externals),
      runScope: <ResultType>(
        scopeName: string,
        externalsOrCallback:
          | Readonly<Record<string, unknown>>
          | undefined
          | ((scope: ScopedTestContext) => Promise<ResultType> | ResultType),
        maybeCallback?: (scope: ScopedTestContext) => Promise<ResultType> | ResultType
      ): Promise<ResultType> => this.runChildScope(childScope, scopeName, externalsOrCallback, maybeCallback),
      runStartupTasks: (filter?: StartupRunFilter): Promise<void> => runScopeStartupTasks(childScope, filter),
      dispose: () => childScope.dispose(),
      [Symbol.asyncDispose]: () => childScope.dispose()
    };
  }

  private beginChildScope(
    parentScope: ContainerScope<Record<string, unknown>, Record<string, never>>,
    scopeName: string,
    externals?: Readonly<Record<string, unknown>>
  ): ScopedTestContext {
    const prepared = this.prepareChildScopeExternals(scopeName, externals);
    const childScope = parentScope.createChildScope(scopeName, prepared);
    return this.createScopedTestContext(childScope);
  }

  private runChildScope<ResultType>(
    parentScope: ContainerScope<Record<string, unknown>, Record<string, never>>,
    scopeName: string,
    externalsOrCallback:
      | Readonly<Record<string, unknown>>
      | undefined
      | ((scope: ScopedTestContext) => Promise<ResultType> | ResultType),
    maybeCallback?: (scope: ScopedTestContext) => Promise<ResultType> | ResultType
  ): Promise<ResultType> {
    if (typeof externalsOrCallback === 'function') {
      const prepared = this.prepareChildScopeExternals(scopeName, undefined);
      return parentScope.runScope(scopeName, prepared, childScope =>
        externalsOrCallback(this.createScopedTestContext(childScope))
      );
    }
    const prepared = this.prepareChildScopeExternals(scopeName, externalsOrCallback);
    const callback = maybeCallback as (scope: ScopedTestContext) => Promise<ResultType> | ResultType;
    return parentScope.runScope(scopeName, prepared, childScope => callback(this.createScopedTestContext(childScope)));
  }

  private prepareChildScopeExternals(
    scopeName: string,
    provided: Readonly<Record<string, unknown>> | undefined
  ): Record<string, unknown> {
    const defaults = this.engine.defaultScopedExternals.get(scopeName);
    const merged: Record<string, unknown> = { ...(defaults ?? {}), ...(provided ?? {}) };
    const slots = this.engine.graph.scopedExternals.get(scopeName);
    if (slots !== undefined) {
      for (const slot of slots) {
        if (slot.optional !== true && !(slot.propertyName in merged)) {
          const needed = [...this.engine.graph.beans.values()].some(bean =>
            [
              ...bean.dependencies,
              ...bean.memberDependencies.map(m => m.dependency),
              ...bean.observers.flatMap(o => o.extraDependencies),
              ...(bean.disposer !== undefined ? bean.disposer.extraDependencies : [])
            ].some(
              dep =>
                dep.kind === 'external' && dep.externalScope === scopeName && dep.externalProperty === slot.propertyName
            )
          );
          if (needed) {
            throw new CdiDeploymentError(
              'MISSING_BINDING',
              `Missing required '${scopeName}' scope external '${slot.propertyName}' in TestDeployment. Pass { ${slot.propertyName}: ... } to beginScope('${scopeName}', ...) or runScope('${scopeName}', ...).`
            );
          }
        }
      }
    }
    return merged;
  }

  private lookupByConstructor<InstanceType>(
    target: Constructable<InstanceType> | CdiContract<InstanceType>,
    requestedQualifiers: readonly string[],
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>
  ): InstanceType {
    const contractMeta = readContractMetadata(target);
    if (contractMeta !== undefined) {
      const effectiveQuals =
        requestedQualifiers.length > 0
          ? requestedQualifiers
          : resolveStoredQualifiers(contractMeta.qualifiers, contractMeta.qualifier);
      return this.lookupByName<InstanceType>(contractMeta.contractName, effectiveQuals, scope);
    }
    for (const [beanId, node] of this.engine.graph.beans.entries()) {
      const ctor = this.engine.ctorByBaseSymbolId.get(node.baseSymbolId);
      if (
        node.producer === undefined &&
        node.assistedTarget !== true &&
        (ctor as unknown) === (target as unknown) &&
        !node.decorator &&
        node.specializationSuffix === undefined &&
        node.exposedTypeIds.includes(node.id) &&
        qualifierSetMatches(node.qualifiers, requestedQualifiers, node.explicitDefault === true, node.nonbindingKeys)
      ) {
        return this.engine.resolveBean(beanId, scope) as InstanceType;
      }
    }
    return this.lookupByName<InstanceType>(target.name, requestedQualifiers, scope);
  }

  private async lookupByConstructorAsync<InstanceType>(
    target: Constructable<InstanceType> | CdiContract<InstanceType>,
    requestedQualifiers: readonly string[],
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>
  ): Promise<InstanceType> {
    const contractMeta = readContractMetadata(target);
    if (contractMeta !== undefined) {
      const effectiveQuals =
        requestedQualifiers.length > 0
          ? requestedQualifiers
          : resolveStoredQualifiers(contractMeta.qualifiers, contractMeta.qualifier);
      return this.lookupByNameAsync<InstanceType>(contractMeta.contractName, effectiveQuals, scope);
    }
    for (const [beanId, node] of this.engine.graph.beans.entries()) {
      const ctor = this.engine.ctorByBaseSymbolId.get(node.baseSymbolId);
      if (
        node.producer === undefined &&
        node.assistedTarget !== true &&
        (ctor as unknown) === (target as unknown) &&
        !node.decorator &&
        node.specializationSuffix === undefined &&
        node.exposedTypeIds.includes(node.id) &&
        qualifierSetMatches(node.qualifiers, requestedQualifiers, node.explicitDefault === true, node.nonbindingKeys)
      ) {
        return (await this.engine.resolveBeanAsync(beanId, scope)) as InstanceType;
      }
    }
    return this.lookupByNameAsync<InstanceType>(target.name, requestedQualifiers, scope);
  }

  private lookupByName<InstanceType>(
    typeName: string,
    requestedQualifiers: readonly string[],
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>
  ): InstanceType {
    if (requestedQualifiers.length === 0) {
      const exposed = this.engine.graph.exposedInterfaces.find(item => item.interfaceName === typeName);
      if (exposed !== undefined) {
        const base = this.engine.resolveBean(exposed.targetBeanId, scope);
        return this.engine.applyDecorators(base, exposed.decoratorChainIds, scope) as InstanceType;
      }
    }

    const candidates = this.filterMatchingBeans(typeName, requestedQualifiers);
    const selected = this.pickBestBean(candidates, typeName);
    const matchingSuper = this.findMatchingSupertypeId(selected, typeName);
    const baseInstance = this.engine.resolveBean(selected.id, scope);
    if (matchingSuper !== undefined) {
      const decIds = this.findDecoratorsForInterface(matchingSuper);
      return this.engine.applyDecorators(baseInstance, decIds, scope) as InstanceType;
    }
    return baseInstance as InstanceType;
  }

  private async lookupByNameAsync<InstanceType>(
    typeName: string,
    requestedQualifiers: readonly string[],
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>
  ): Promise<InstanceType> {
    if (requestedQualifiers.length === 0) {
      const exposed = this.engine.graph.exposedInterfaces.find(item => item.interfaceName === typeName);
      if (exposed !== undefined) {
        const base = await this.engine.resolveBeanAsync(exposed.targetBeanId, scope);
        return this.engine.applyDecorators(base, exposed.decoratorChainIds, scope) as InstanceType;
      }
    }

    const candidates = this.filterMatchingBeans(typeName, requestedQualifiers);
    const selected = this.pickBestBean(candidates, typeName);
    const matchingSuper = this.findMatchingSupertypeId(selected, typeName);
    const baseInstance = await this.engine.resolveBeanAsync(selected.id, scope);
    if (matchingSuper !== undefined) {
      const decIds = this.findDecoratorsForInterface(matchingSuper);
      return this.engine.applyDecorators(baseInstance, decIds, scope) as InstanceType;
    }
    return baseInstance as InstanceType;
  }

  private lookupAllByName<InstanceType>(
    typeName: string,
    requestedQualifiers: readonly string[],
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>
  ): readonly InstanceType[] {
    const matches = this.filterMatchingBeans(typeName, requestedQualifiers).sort((a, b) =>
      b.priority !== a.priority ? b.priority - a.priority : a.className.localeCompare(b.className)
    );

    const staticCandidates = matches.map(bean => ({
      name: bean.readableName,
      priority: bean.priority,
      resolve: (): InstanceType => {
        const base = this.engine.resolveBean(bean.id, scope);
        const matchingSuper = this.findMatchingSupertypeId(bean, typeName);
        if (matchingSuper !== undefined) {
          return this.engine.applyDecorators(
            base,
            this.findDecoratorsForInterface(matchingSuper),
            scope
          ) as InstanceType;
        }
        return base as InstanceType;
      }
    }));

    return resolveMultiBinding(scope, typeName, staticCandidates, requestedQualifiers);
  }

  private filterMatchingBeans(typeName: string, requestedQualifiers: readonly string[]): ResolvedBeanNode[] {
    return [...this.engine.graph.beans.values()].filter(bean => {
      if (bean.decorator || bean.assistedTarget === true) {
        return false;
      }
      const matchesName = bean.exposedTypeNames.includes(typeName);
      const matchesQual = qualifierSetMatches(
        bean.qualifiers,
        requestedQualifiers,
        bean.explicitDefault === true,
        bean.nonbindingKeys
      );
      return matchesName && matchesQual;
    });
  }

  private findMatchingSupertypeId(bean: ResolvedBeanNode, typeName: string): SymbolId | undefined {
    const idx = bean.exposedTypeNames.indexOf(typeName);
    const typeId = bean.exposedTypeIds[idx];
    return bean.producer !== undefined || typeId !== bean.id ? typeId : undefined;
  }

  private pickBestBean(candidates: readonly ResolvedBeanNode[], label: string): ResolvedBeanNode {
    if (candidates.length === 0) {
      throw new CdiDeploymentError('MISSING_BINDING', `No bean matching '${label}' found in test deployment.`);
    }
    const alts = candidates.filter(c => c.alternative);
    if (alts.length > 0) {
      const maxPrio = Math.max(...alts.map(a => a.priority));
      const topAlts = alts.filter(a => a.priority === maxPrio);
      if (topAlts.length === 1) {
        return topAlts[0];
      }
      throw new CdiDeploymentError('AMBIGUOUS_BINDING', `Ambiguous alternatives matching '${label}'.`);
    }
    const primaries = candidates.filter(c => c.primary);
    if (primaries.length === 1) {
      return primaries[0];
    }
    const closedOnly = candidates.filter(c => c.specializationSuffix === undefined);
    const pool = closedOnly.length > 0 ? closedOnly : candidates;
    if (pool.length === 1) {
      return pool[0];
    }
    throw new CdiDeploymentError('AMBIGUOUS_BINDING', `Ambiguous beans matching '${label}'.`);
  }

  private findDecoratorsForInterface(interfaceSymbolId: SymbolId): readonly SymbolId[] {
    return [...this.engine.graph.beans.values()]
      .filter(b => b.decorator && b.delegateTargetId === interfaceSymbolId)
      .sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.className.localeCompare(b.className)))
      .map(b => b.id);
  }
}
