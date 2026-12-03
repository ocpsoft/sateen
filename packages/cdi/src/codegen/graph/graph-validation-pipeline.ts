/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError, type CdiDiagnosticLocation } from '../../errors';
import { type AsyncContractInspector, formatNonAsyncMembersReason } from '../async-contract-inspector';
import type { CanonicalTypeExpr } from '../generic-types';
import type { SymbolId } from '../models';
import type { GraphValidationPass } from './graph-contract-types';
import type { ResolvedBeanNode, ResolvedConstructorDep } from './graph-node-types';

const IDENTIFIER_COLLATOR = new Intl.Collator();

/**
 * Collects all outgoing dependency edges (constructor, member, observer extra params, and disposer extra params) of `bean`.
 */
export function collectAllBeanDependencyEdges(bean: ResolvedBeanNode): readonly ResolvedConstructorDep[] {
  const initDeps = bean.initializerMethods.flatMap(im => im.dependencies);
  const extraObs = bean.observers.flatMap(o => o.extraDependencies);
  const extraDisp = bean.disposer !== undefined ? bean.disposer.extraDependencies : [];
  return [
    ...bean.dependencies,
    ...bean.memberDependencies.map(m => m.dependency),
    ...initDeps,
    ...extraObs,
    ...extraDisp
  ];
}

/**
 * Validates and resolves all 3 lazy injection tiers (Tier 1 transparent 100%-async `@Lazy()` proxies,
 * Tier 2 explicit `Lazy<T>` / `@Lazy()` injection sites, and Tier 3 universal `AsyncProvider<T>`),
 * rejecting invalid non-async lazy proxy sites, synchronous `Provider<T>` on `@Lazy()` beans,
 * and eager multi-binding collections/maps containing `@Lazy()` beans (`EAGER_DEPENDENCY_ON_LAZY_BEAN`).
 */
export class LazyDependencyValidationPass {
  /**
   * Resolves Tier 1 transparent and Tier 2 explicit lazy client proxy edges on `beans`, validating each contract
   * surface via `inspector` and returning the enriched bean map.
   */
  public resolveAndValidate(
    beans: ReadonlyMap<SymbolId, ResolvedBeanNode>,
    inspector: AsyncContractInspector,
    contractExprById: ReadonlyMap<SymbolId, CanonicalTypeExpr>
  ): Map<SymbolId, ResolvedBeanNode> {
    const updated = new Map<SymbolId, ResolvedBeanNode>();

    for (const [beanId, bean] of beans.entries()) {
      const validateDep = (dep: ResolvedConstructorDep): ResolvedConstructorDep => {
        if (dep.kind === 'bean') {
          if (dep.asyncProvider) {
            return dep;
          }
          const target = beans.get(dep.beanId) as ResolvedBeanNode;
          const contractId = dep.targetContractId ?? target.id;
          const contractExpr =
            contractExprById.get(contractId) ?? ({ kind: 'symbol', symbolId: contractId, typeArgs: [] } as const);
          const contractLabel = dep.injectionPointMeta.declaredType;

          if (dep.explicitLazyProxy === true) {
            if (dep.lazyProvider) {
              throw new CdiDeploymentError(
                'EAGER_DEPENDENCY_ON_LAZY_BEAN',
                `Synchronous Provider injection '${bean.className}.${dep.paramName}' cannot be combined with Lazy<${contractLabel}>. Inject Lazy<${contractLabel}> or AsyncProvider<${contractLabel}> instead.`,
                dep.location
              );
            }
            const analysis = inspector.inspectContract(contractExpr, {
              referenceFilePath: dep.location?.filePath,
              referenceOffset: dep.location?.start
            });
            if (!analysis.proxyable) {
              throw new CdiDeploymentError(
                'EAGER_DEPENDENCY_ON_LAZY_BEAN',
                `Lazy proxy injection '${bean.className}.${dep.paramName}' targeting '${contractLabel}' is invalid because ${formatNonAsyncMembersReason(analysis)}. Inject AsyncProvider<${contractLabel}> instead.`,
                dep.location
              );
            }
            return {
              ...dep,
              lazyProxy: true,
              lazyProxyMethods: analysis.asyncMethods
            };
          }

          if (target.lazy) {
            if (dep.lazyProvider) {
              throw new CdiDeploymentError(
                'EAGER_DEPENDENCY_ON_LAZY_BEAN',
                `Synchronous injection '${bean.className}.${dep.paramName}' cannot depend on @Lazy bean '${target.readableName}'. Inject AsyncProvider<${contractLabel}> instead.`,
                dep.location
              );
            }
            if (bean.lazy) {
              return dep;
            }
            const analysis = inspector.inspectContract(contractExpr, {
              referenceFilePath: dep.location?.filePath,
              referenceOffset: dep.location?.start
            });
            if (!analysis.proxyable) {
              throw new CdiDeploymentError(
                'EAGER_DEPENDENCY_ON_LAZY_BEAN',
                `Synchronous injection '${bean.className}.${dep.paramName}' cannot transparently proxy @Lazy bean '${target.readableName}' via '${contractLabel}' because ${formatNonAsyncMembersReason(analysis)}. Inject AsyncProvider<${contractLabel}> instead.`,
                dep.location
              );
            }
            return {
              ...dep,
              lazyProxy: true,
              lazyProxyMethods: analysis.asyncMethods
            };
          }

          return dep;
        }

        if (dep.kind === 'collection') {
          for (const item of dep.itemBeans) {
            const target = beans.get(item.beanId) as ResolvedBeanNode;
            if (target.lazy) {
              throw new CdiDeploymentError(
                'EAGER_DEPENDENCY_ON_LAZY_BEAN',
                `Multi-binding array '${bean.className}.${dep.paramName}' cannot include @Lazy bean '${target.readableName}'.`,
                dep.location
              );
            }
          }
        } else if (dep.kind === 'map' && dep.valueMode === 'eager') {
          for (const entry of dep.entries) {
            const target = beans.get(entry.beanId) as ResolvedBeanNode;
            if (target.lazy) {
              throw new CdiDeploymentError(
                'EAGER_DEPENDENCY_ON_LAZY_BEAN',
                `Keyed multi-binding map '${bean.className}.${dep.paramName}' cannot eagerly include @Lazy bean '${target.readableName}'. Inject ReadonlyMap<K, AsyncProvider<V>> instead.`,
                dep.location
              );
            }
          }
        }

        return dep;
      };

      updated.set(beanId, {
        ...bean,
        dependencies: bean.dependencies.map(validateDep),
        memberDependencies: bean.memberDependencies.map(m => ({
          ...m,
          dependency: validateDep(m.dependency)
        })),
        initializerMethods: bean.initializerMethods.map(im => ({
          ...im,
          dependencies: im.dependencies.map(validateDep)
        })),
        observers: bean.observers.map(obs => ({
          ...obs,
          extraDependencies: obs.extraDependencies.map(validateDep)
        })),
        disposer:
          bean.disposer !== undefined
            ? {
                ...bean.disposer,
                extraDependencies: bean.disposer.extraDependencies.map(validateDep)
              }
            : undefined
      });
    }

    return updated;
  }
}

/**
 * Rejects captive contextual scope mismatches where a broader scope (`@Singleton` or a parent contextual scope)
 * directly holds a narrower `@Scoped(...)` bean or `CdiScopeExternals<Scope>` slot without `Provider<T>` or `{ proxy: true }`.
 */
export class CaptiveScopeValidationPass implements GraphValidationPass {
  public validate(
    beans: ReadonlyMap<SymbolId, ResolvedBeanNode>,
    proxiedScopes: ReadonlySet<string>,
    scopeParents?: ReadonlyMap<string, string>
  ): void {
    if (scopeParents !== undefined) {
      for (const startScope of scopeParents.keys()) {
        const seen = new Set<string>([startScope]);
        let cursor = scopeParents.get(startScope);
        while (cursor !== undefined) {
          if (seen.has(cursor)) {
            throw new CdiDeploymentError(
              'CONFIGURATION_ERROR',
              `Scope parent hierarchy cycle detected involving '${startScope}' and '${cursor}'.`
            );
          }
          seen.add(cursor);
          cursor = scopeParents.get(cursor);
        }
      }
    }

    const isBroaderScope = (consumerScope: string, targetScope: string): boolean => {
      if (consumerScope === 'dependent' || consumerScope === targetScope) {
        return false;
      }
      if (consumerScope === 'singleton') {
        return true;
      }
      let cursor = scopeParents?.get(targetScope);
      while (cursor !== undefined) {
        if (cursor === consumerScope) {
          return true;
        }
        cursor = scopeParents?.get(cursor);
      }
      return false;
    };

    type CaptiveViolation =
      | { readonly kind: 'bean'; readonly bean: ResolvedBeanNode }
      | { readonly kind: 'external'; readonly scope: string; readonly property: string };

    const findCaptiveTarget = (
      consumerScope: string,
      beanId: SymbolId,
      visited: Set<SymbolId>
    ): CaptiveViolation | undefined => {
      if (visited.has(beanId)) {
        return undefined;
      }
      visited.add(beanId);
      const node = beans.get(beanId) as ResolvedBeanNode;
      if (node.scope !== 'singleton' && node.scope !== 'dependent') {
        if (!proxiedScopes.has(node.scope) && isBroaderScope(consumerScope, node.scope)) {
          return { kind: 'bean', bean: node };
        }
        return undefined;
      }
      if (node.scope === 'dependent') {
        for (const dep of [...node.dependencies, ...nodeDepsOf(node)]) {
          if (dep.kind === 'bean' && !dep.lazyProvider && !dep.asyncProvider) {
            const nested = findCaptiveTarget(consumerScope, dep.beanId, visited);
            if (nested !== undefined) {
              return nested;
            }
          } else if (dep.kind === 'map' && dep.valueMode === 'eager') {
            for (const entry of dep.entries) {
              const nested = findCaptiveTarget(consumerScope, entry.beanId, visited);
              if (nested !== undefined) {
                return nested;
              }
            }
          } else if (
            dep.kind === 'external' &&
            dep.externalScope !== undefined &&
            !dep.lazyProvider &&
            !dep.asyncProvider &&
            isBroaderScope(consumerScope, dep.externalScope)
          ) {
            return { kind: 'external', scope: dep.externalScope, property: dep.externalProperty };
          }
        }
      }
      return undefined;
    };

    const assertNotCaptive = (
      consumerScope: string,
      ownerDesc: string,
      ownerName: string,
      targetBeanId: SymbolId,
      location: CdiDiagnosticLocation | undefined
    ): void => {
      const captive = findCaptiveTarget(consumerScope, targetBeanId, new Set<SymbolId>());
      if (captive !== undefined) {
        const msg =
          captive.kind === 'bean'
            ? `Captive scope mismatch: ${ownerDesc} '${ownerName}' cannot directly inject @Scoped('${captive.bean.scope}') bean '${captive.bean.readableName}'. Wrap it in Provider<...> or resolve it from a '${captive.bean.scope}' child scope.`
            : `Captive scope mismatch: ${ownerDesc} '${ownerName}' cannot directly inject '${captive.scope}'-scoped external '${captive.property}'. Wrap it in Provider<...> or resolve it from a '${captive.scope}' child scope.`;
        throw new CdiDeploymentError('CAPTIVE_DEPENDENCY', msg, location);
      }
    };

    for (const bean of beans.values()) {
      if (bean.scope === 'dependent') {
        continue;
      }
      const ownerDesc = bean.scope === 'singleton' ? '@Singleton' : `@Scoped('${bean.scope}')`;
      for (const dep of [...bean.dependencies, ...nodeDepsOf(bean)]) {
        if (dep.kind === 'bean' && !dep.lazyProvider && !dep.asyncProvider) {
          assertNotCaptive(bean.scope, ownerDesc, bean.readableName, dep.beanId, dep.location);
        } else if (dep.kind === 'map' && dep.valueMode === 'eager') {
          for (const entry of dep.entries) {
            assertNotCaptive(bean.scope, ownerDesc, bean.readableName, entry.beanId, dep.location);
          }
        } else if (
          dep.kind === 'external' &&
          dep.externalScope !== undefined &&
          !dep.lazyProvider &&
          !dep.asyncProvider &&
          isBroaderScope(bean.scope, dep.externalScope)
        ) {
          throw new CdiDeploymentError(
            'CAPTIVE_DEPENDENCY',
            `Captive scope mismatch: ${ownerDesc} '${bean.readableName}' cannot directly inject '${dep.externalScope}'-scoped external '${dep.externalProperty}'. Wrap it in Provider<...> or resolve it from a '${dep.externalScope}' child scope.`,
            dep.location
          );
        }
      }
    }
  }
}

function nodeDepsOf(bean: ResolvedBeanNode): readonly ResolvedConstructorDep[] {
  return [...bean.memberDependencies.map(m => m.dependency), ...bean.initializerMethods.flatMap(im => im.dependencies)];
}

/**
 * Computes a deterministic cycle-free topological instantiation order (`CIRCULAR_DEPENDENCY` on cycles).
 */
export class TopologicalCycleAnalyzer {
  public computeTopologicalOrder(
    beans: ReadonlyMap<SymbolId, ResolvedBeanNode>,
    proxiedScopes: ReadonlySet<string>
  ): readonly SymbolId[] {
    const state = new Map<SymbolId, 'visiting' | 'visited'>();
    const stack: SymbolId[] = [];
    const ordered: SymbolId[] = [];

    const isProxiedEdge = (ownerScope: string, targetId: SymbolId): boolean => {
      const targetNode = beans.get(targetId) as ResolvedBeanNode;
      return proxiedScopes.has(targetNode.scope) && ownerScope !== targetNode.scope;
    };

    const strictDepsOf = (bean: ResolvedBeanNode): SymbolId[] => {
      const edges: SymbolId[] = [];
      if (bean.producer !== undefined) {
        edges.push(bean.producer.hostBeanId);
      }
      const syncCheckDeps = [
        ...bean.dependencies,
        ...bean.memberDependencies.map(m => m.dependency),
        ...bean.initializerMethods.flatMap(im => im.dependencies),
        ...(bean.disposer !== undefined ? bean.disposer.extraDependencies : [])
      ];
      for (const dep of syncCheckDeps) {
        if (
          dep.kind === 'bean' &&
          !(dep.lazyProvider || dep.asyncProvider || dep.lazyProxy === true || isProxiedEdge(bean.scope, dep.beanId))
        ) {
          edges.push(dep.beanId);
          for (const decId of dep.decoratorChainIds) {
            edges.push(decId);
          }
        } else if (dep.kind === 'collection') {
          for (const item of dep.itemBeans) {
            edges.push(item.beanId);
            for (const decId of item.decoratorChainIds) {
              edges.push(decId);
            }
          }
        } else if (dep.kind === 'map' && dep.valueMode === 'eager') {
          for (const entry of dep.entries) {
            if (!isProxiedEdge(bean.scope, entry.beanId)) {
              edges.push(entry.beanId);
              for (const decId of entry.decoratorChainIds) {
                edges.push(decId);
              }
            }
          }
        }
      }
      for (const interceptor of bean.interceptors) {
        edges.push(interceptor.interceptorBeanId);
      }
      for (const ctorInt of bean.constructInterceptors) {
        edges.push(ctorInt.interceptorBeanId);
      }
      return edges;
    };

    const visit = (beanId: SymbolId): void => {
      const currentState = state.get(beanId);
      if (currentState === 'visited') {
        return;
      }
      if (currentState === 'visiting') {
        const cycleStart = stack.indexOf(beanId);
        const cycleMemberIds = stack.slice(cycleStart);
        const cycleIds = [...cycleMemberIds, beanId];
        const cycleNames = cycleIds.map(id => (beans.get(id) as ResolvedBeanNode).readableName).join(' -> ');
        const primaryLocation = (beans.get(beanId) as ResolvedBeanNode).nameLocation;
        const relatedLocations = cycleMemberIds
          .filter(id => id !== beanId)
          .map(id => (beans.get(id) as ResolvedBeanNode).nameLocation);
        throw new CdiDeploymentError(
          'CIRCULAR_DEPENDENCY',
          `Circular dependency detected: ${cycleNames}. Break the cycle using Provider<T>.`,
          primaryLocation,
          relatedLocations
        );
      }

      const node = beans.get(beanId) as ResolvedBeanNode;
      state.set(beanId, 'visiting');
      stack.push(beanId);
      for (const depId of strictDepsOf(node)) {
        visit(depId);
      }
      stack.pop();
      state.set(beanId, 'visited');
      ordered.push(beanId);
    };

    const sortedBeanIds = [...beans.keys()].sort((left, right) => {
      const leftName = (beans.get(left) as ResolvedBeanNode).readableName;
      const rightName = (beans.get(right) as ResolvedBeanNode).readableName;
      return IDENTIFIER_COLLATOR.compare(leftName, rightName);
    });

    for (const id of sortedBeanIds) {
      visit(id);
    }

    return ordered;
  }
}

/**
 * Executes registered {@link GraphValidationPass} rules and topological cycle ordering over resolved beans.
 */
export class GraphValidationPipeline {
  public constructor(
    private readonly passes: readonly GraphValidationPass[],
    private readonly cycleAnalyzer: TopologicalCycleAnalyzer
  ) {}

  public validateAndOrder(
    beans: ReadonlyMap<SymbolId, ResolvedBeanNode>,
    proxiedScopes: ReadonlySet<string>,
    scopeParents?: ReadonlyMap<string, string>
  ): readonly SymbolId[] {
    for (const pass of this.passes) {
      pass.validate(beans, proxiedScopes, scopeParents);
    }
    return this.cycleAnalyzer.computeTopologicalOrder(beans, proxiedScopes);
  }
}
