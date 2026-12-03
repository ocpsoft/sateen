/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '../../errors';
import { hasDefaultQualifier } from '../../runtime/qualifier-utils';
import type { SymbolId } from '../models';
import type { DependencySelector } from './candidate-disambiguator';
import type { CandidateTypeIndex } from './candidate-type-index';
import type { EntrypointSlicePlanner } from './entrypoint-slice-planner';
import type {
  ExposedAbstractClassBinding,
  ExposedContractSpecialization,
  ExposedGenericInterfaceDeclaration,
  ExposedInterfaceBinding,
  OpenGenericClassInfo,
  ReferencedWorkspaceTypeImport,
  ValidatedBeanGraph
} from './graph-contract-types';
import type { ResolvedBeanNode, ResolvedConstructorDep, ResolvedExternalSlot } from './graph-node-types';
import { collectAllBeanDependencyEdges } from './graph-validation-pipeline';

const IDENTIFIER_TOKEN_PATTERN = /[A-Za-z_$][A-Za-z0-9_$]*/g;

/**
 * Options passed to {@link RootReachabilityPruner.pruneIfConfigured}.
 */
export type PruneReachableGraphOptions = {
  readonly roots?: readonly string[];
  readonly pruneUnreachable?: boolean;
  readonly interfaceDeclarations: ReadonlyMap<SymbolId, { readonly name: string; readonly filePath: string }>;
  readonly typeIndex: CandidateTypeIndex;
  readonly selector: DependencySelector;
};

/**
 * Computes the transitive reachability closure from configured `roots` and/or `@ContainerRoot` slices,
 * pruning unreferenced beans, unused externals, unfired observers, and unreferenced type imports from {@link ValidatedBeanGraph}.
 */
export class RootReachabilityPruner {
  public constructor(private readonly slicePlanner: EntrypointSlicePlanner) {}

  /**
   * Returns `graph` unchanged unless `roots` or `pruneUnreachable: true` is configured, in which case
   * returns a closed, topologically ordered {@link ValidatedBeanGraph} containing only reachable nodes.
   */
  public pruneIfConfigured(graph: ValidatedBeanGraph, options: PruneReachableGraphOptions): ValidatedBeanGraph {
    const hasExplicitRoots = options.roots !== undefined;
    const shouldPrune = options.pruneUnreachable === true || (hasExplicitRoots && options.pruneUnreachable !== false);
    if (!shouldPrune) {
      return graph;
    }

    const exposedAbstractClasses = graph.exposedAbstractClasses as readonly ExposedAbstractClassBinding[];
    const exposedGenericInterfaces = graph.exposedGenericInterfaces as readonly ExposedGenericInterfaceDeclaration[];
    const exposedSpecializations = graph.exposedSpecializations as readonly ExposedContractSpecialization[];
    const augmentableInterfaces = graph.augmentableInterfaces as readonly ExposedInterfaceBinding[];
    const openGenericClasses = graph.openGenericClasses as readonly OpenGenericClassInfo[];
    const graphStartupTasks = graph.startupTasks ?? [];
    const graphPhaseHandlers = graph.startupPhaseHandlers;

    const reachableBeanIds = new Set<SymbolId>();
    const queue: SymbolId[] = [];
    const enqueueBean = (id: SymbolId): void => {
      if (!reachableBeanIds.has(id)) {
        reachableBeanIds.add(id);
        queue.push(id);
      }
    };

    if (hasExplicitRoots) {
      const rootNames = options.roots as readonly string[];
      if (rootNames.length === 0) {
        throw new CdiDeploymentError(
          'CONFIGURATION_ERROR',
          "Configuration 'roots' must declare at least one root bean or contract when provided."
        );
      }
      for (const rootName of rootNames) {
        for (const id of this.resolveSeedRootBeanIds(rootName, graph, options)) {
          enqueueBean(id);
        }
      }
    } else if (graph.slices.length === 0 && graphStartupTasks.length === 0) {
      throw new CdiDeploymentError(
        'CONFIGURATION_ERROR',
        "Configuration 'pruneUnreachable: true' requires 'roots', '@Startup', or at least one '@ContainerRoot' / 'entrypoints' slice."
      );
    }

    for (const slice of graph.slices) {
      for (const id of slice.beanIds) {
        enqueueBean(id);
      }
    }

    for (const task of graphStartupTasks) {
      enqueueBean(task.beanId);
      const handlerId = graphPhaseHandlers?.get(task.phase);
      if (handlerId !== undefined) {
        enqueueBean(handlerId);
      }
    }
    if (graphStartupTasks.length > 0 && graph.startupErrorHandlerBeanId !== undefined) {
      enqueueBean(graph.startupErrorHandlerBeanId);
    }

    const requiredExternalKeys = new Set<string>();
    const firedChannels = new Set<string>();

    let cursor = 0;
    while (cursor < queue.length) {
      while (cursor < queue.length) {
        const bean = graph.beans.get(queue[cursor++]) as ResolvedBeanNode;
        if (bean.producer !== undefined) {
          enqueueBean(bean.producer.hostBeanId);
        }
        if (bean.assistedFactory !== undefined) {
          for (const method of bean.assistedFactory.methods) {
            enqueueBean(method.targetBeanId);
          }
        }
        for (const intBinding of bean.interceptors) {
          enqueueBean(intBinding.interceptorBeanId);
        }
        for (const ctorInt of bean.constructInterceptors) {
          enqueueBean(ctorInt.interceptorBeanId);
        }
        for (const dep of collectAllBeanDependencyEdges(bean)) {
          this.visitDependencyEdge(dep, enqueueBean, requiredExternalKeys, firedChannels);
        }
      }

      for (const exp of graph.exposedInterfaces) {
        if (reachableBeanIds.has(exp.targetBeanId)) {
          for (const decId of exp.decoratorChainIds) {
            enqueueBean(decId);
          }
        }
      }
      for (const spec of exposedSpecializations) {
        if (reachableBeanIds.has(spec.targetBeanId)) {
          for (const decId of spec.decoratorChainIds) {
            enqueueBean(decId);
          }
        }
      }
      for (const candidateBean of graph.beans.values()) {
        if (
          !reachableBeanIds.has(candidateBean.id) &&
          candidateBean.observers.some(obs => firedChannels.has(obs.channelKey))
        ) {
          enqueueBean(candidateBean.id);
        }
      }
    }

    const prunedTopologicalOrder = graph.topologicalOrder.filter(id => reachableBeanIds.has(id));
    const prunedBeans = new Map<SymbolId, ResolvedBeanNode>();
    const reachableBaseIds = new Set<SymbolId>();
    for (const id of prunedTopologicalOrder) {
      const bean = graph.beans.get(id) as ResolvedBeanNode;
      prunedBeans.set(id, bean);
      reachableBaseIds.add(bean.baseSymbolId);
    }

    const prunedExternals = graph.externals.filter(ext => requiredExternalKeys.has(`::${ext.propertyName}`));
    const prunedScopedExternals = new Map<string, readonly ResolvedExternalSlot[]>();
    for (const [scopeName, slots] of graph.scopedExternals.entries()) {
      const needed = slots.filter(slot => requiredExternalKeys.has(`${scopeName}::${slot.propertyName}`));
      if (needed.length > 0) {
        prunedScopedExternals.set(scopeName, needed);
      }
    }

    const prunedExposedInterfaces = graph.exposedInterfaces.filter(exp => reachableBeanIds.has(exp.targetBeanId));
    const prunedExposedAbstractClasses = exposedAbstractClasses.filter(exp => reachableBeanIds.has(exp.targetBeanId));
    const prunedExposedSpecializations = exposedSpecializations.filter(spec => reachableBeanIds.has(spec.targetBeanId));
    const genericBaseIds = new Set<SymbolId>(prunedExposedSpecializations.map(s => s.baseSymbolId));
    const prunedExposedGenericInterfaces = exposedGenericInterfaces.filter(decl =>
      genericBaseIds.has(decl.interfaceSymbolId)
    );
    const prunedAugmentableInterfaces = augmentableInterfaces.filter(iface => reachableBeanIds.has(iface.targetBeanId));
    const prunedOpenGenericClasses = openGenericClasses.filter(cls => reachableBaseIds.has(cls.baseSymbolId));

    const customScopesSet = new Set<string>(prunedScopedExternals.keys());
    for (const bean of prunedBeans.values()) {
      if (bean.scope !== 'singleton' && bean.scope !== 'dependent') {
        customScopesSet.add(bean.scope);
      }
    }

    const prunedReferencedTypeImports = this.filterReferencedTypeImports(
      graph.referencedTypeImports,
      prunedBeans,
      prunedExposedSpecializations
    );
    const hasEagerAsyncLifecycle = this.slicePlanner.computeHasEagerAsyncLifecycle(
      prunedTopologicalOrder,
      prunedBeans,
      prunedExposedInterfaces
    );
    const prunedStartupTasks = graphStartupTasks.filter(t => reachableBeanIds.has(t.beanId));
    const prunedPhaseHandlers = new Map<string, SymbolId>();
    for (const task of prunedStartupTasks) {
      const handlerId = graphPhaseHandlers?.get(task.phase);
      if (handlerId !== undefined && reachableBeanIds.has(handlerId)) {
        prunedPhaseHandlers.set(task.phase, handlerId);
      }
    }
    const prunedErrorHandlerId =
      graph.startupErrorHandlerBeanId !== undefined && reachableBeanIds.has(graph.startupErrorHandlerBeanId)
        ? graph.startupErrorHandlerBeanId
        : undefined;

    return {
      beans: prunedBeans,
      topologicalOrder: prunedTopologicalOrder,
      externals: prunedExternals,
      scopedExternals: prunedScopedExternals,
      externalsSourceInterfaces: graph.externalsSourceInterfaces,
      exposedInterfaces: prunedExposedInterfaces,
      exposedAbstractClasses: prunedExposedAbstractClasses,
      exposedGenericInterfaces: prunedExposedGenericInterfaces,
      exposedSpecializations: prunedExposedSpecializations,
      augmentableInterfaces: prunedAugmentableInterfaces,
      openGenericClasses: prunedOpenGenericClasses,
      customScopes: [...customScopesSet].sort(),
      referencedTypeImports: prunedReferencedTypeImports,
      hasEagerAsyncLifecycle,
      slices: graph.slices,
      ...(prunedStartupTasks.length > 0 ? { startupTasks: prunedStartupTasks } : {}),
      ...(prunedPhaseHandlers.size > 0 ? { startupPhaseHandlers: prunedPhaseHandlers } : {}),
      ...(prunedErrorHandlerId !== undefined ? { startupErrorHandlerBeanId: prunedErrorHandlerId } : {})
    };
  }

  private resolveSeedRootBeanIds(
    rootName: string,
    graph: ValidatedBeanGraph,
    options: PruneReachableGraphOptions
  ): ReadonlySet<SymbolId> {
    const matchedIds = new Set<SymbolId>();

    for (const [id, bean] of graph.beans.entries()) {
      if (!bean.decorator && (bean.className === rootName || bean.readableName === rootName)) {
        matchedIds.add(id);
      }
    }
    for (const spec of graph.exposedSpecializations as readonly ExposedContractSpecialization[]) {
      if (spec.qualifier === undefined && spec.contractName === rootName) {
        matchedIds.add(spec.targetBeanId);
      }
    }
    for (const abs of graph.exposedAbstractClasses as readonly ExposedAbstractClassBinding[]) {
      if (abs.className === rootName) {
        matchedIds.add(abs.targetBeanId);
      }
    }
    for (const [ifaceId, iface] of options.interfaceDeclarations.entries()) {
      if (iface.name === rootName) {
        const candidates = options.typeIndex
          .getCandidatesForType(ifaceId)
          .filter(c => hasDefaultQualifier(c.effectiveQualifiers, c.effectiveExplicitDefault));
        const narrowed = options.selector.narrowDisambiguatedCandidates(candidates);
        if (narrowed.length !== 1) {
          throw new CdiDeploymentError(
            'CONFIGURATION_ERROR',
            `Root '${rootName}' must resolve to a single unambiguous bean (found ${narrowed.length}).`
          );
        }
        matchedIds.add(narrowed[0].id);
      }
    }

    if (matchedIds.size === 0) {
      throw new CdiDeploymentError(
        'CONFIGURATION_ERROR',
        `Root '${rootName}' does not match any discovered bean or contract.`
      );
    }
    return matchedIds;
  }

  private visitDependencyEdge(
    dep: ResolvedConstructorDep,
    enqueueBean: (id: SymbolId) => void,
    requiredExternalKeys: Set<string>,
    firedChannels: Set<string>
  ): void {
    if (dep.kind === 'bean') {
      enqueueBean(dep.beanId);
      for (const decId of dep.decoratorChainIds) {
        enqueueBean(decId);
      }
    } else if (dep.kind === 'external') {
      requiredExternalKeys.add(`${dep.externalScope ?? ''}::${dep.externalProperty}`);
    } else if (dep.kind === 'collection') {
      for (const item of dep.itemBeans) {
        enqueueBean(item.beanId);
        for (const decId of item.decoratorChainIds) {
          enqueueBean(decId);
        }
      }
    } else if (dep.kind === 'map') {
      for (const entry of dep.entries) {
        enqueueBean(entry.beanId);
        for (const decId of entry.decoratorChainIds) {
          enqueueBean(decId);
        }
      }
    } else if (dep.kind === 'instance') {
      for (const cand of dep.candidates) {
        enqueueBean(cand.beanId);
        for (const decId of cand.decoratorChainIds) {
          enqueueBean(decId);
        }
      }
    } else if (dep.kind === 'event') {
      for (const ch of dep.channelKeys) {
        firedChannels.add(ch);
      }
    }
  }

  private filterReferencedTypeImports(
    referencedTypeImports: readonly ReferencedWorkspaceTypeImport[],
    prunedBeans: ReadonlyMap<SymbolId, ResolvedBeanNode>,
    prunedExposedSpecializations: readonly ExposedContractSpecialization[]
  ): readonly ReferencedWorkspaceTypeImport[] {
    const usedIdentifiers = new Set<string>();
    const collectTokens = (text: string | undefined): void => {
      if (text === undefined) {
        return;
      }
      for (const match of text.matchAll(IDENTIFIER_TOKEN_PATTERN)) {
        usedIdentifiers.add(match[0]);
      }
    };

    for (const bean of prunedBeans.values()) {
      collectTokens(bean.producer?.producedTypeText);
      collectTokens(bean.typeArgumentsText);
      collectTokens(bean.delegateTypeText);
      if (bean.assistedFactory !== undefined) {
        collectTokens(bean.className);
        for (const method of bean.assistedFactory.methods) {
          for (const param of method.params) {
            collectTokens(param.typeText);
          }
        }
      }
      for (const dep of collectAllBeanDependencyEdges(bean)) {
        if (dep.kind === 'assisted') {
          collectTokens(dep.typeText);
        } else if (dep.kind === 'event') {
          collectTokens(dep.eventTypeName);
        } else if (dep.kind === 'instance' || dep.kind === 'collection') {
          collectTokens(dep.targetTypeName);
        } else if (dep.kind === 'map') {
          collectTokens(dep.keyTypeText);
          collectTokens(dep.valueTypeText);
        }
      }
    }
    for (const spec of prunedExposedSpecializations) {
      collectTokens(spec.contractName);
    }

    return referencedTypeImports.filter(ref => usedIdentifiers.has(ref.exportedName.split('.')[0]));
  }
}
