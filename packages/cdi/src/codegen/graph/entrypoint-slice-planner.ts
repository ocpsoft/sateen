/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '../../errors';
import { hasDefaultQualifier } from '../../runtime/qualifier-utils';
import type { ParsedSourceFile, SymbolId } from '../models';
import { assertSafePropertyKey } from '../security-paths';
import type { DependencySelector } from './candidate-disambiguator';
import type { CandidateTypeIndex } from './candidate-type-index';
import type {
  ExposedAbstractClassBinding,
  ExposedContractSpecialization,
  ExposedGenericInterfaceDeclaration,
  ExposedInterfaceBinding,
  ValidatedEntrypointSlice
} from './graph-contract-types';
import type {
  ResolvedBeanNode,
  ResolvedConstructorDep,
  ResolvedExternalSlot,
  ResolvedStartupTask
} from './graph-node-types';
import { collectAllBeanDependencyEdges } from './graph-validation-pipeline';

const IDENTIFIER_COLLATOR = new Intl.Collator();

/**
 * Input parameters passed to {@link EntrypointSlicePlanner.planSlices}.
 */
export type PlanSlicesInput = {
  readonly parsedFiles: readonly ParsedSourceFile[];
  readonly entrypointsConfig?: Readonly<Record<string, readonly string[]>>;
  readonly rootPrefix: string;
  readonly allowedClasses?: ReadonlySet<SymbolId>;
  readonly beans: ReadonlyMap<SymbolId, ResolvedBeanNode>;
  readonly topologicalOrder: readonly SymbolId[];
  readonly externals: readonly ResolvedExternalSlot[];
  readonly scopedExternals: ReadonlyMap<string, readonly ResolvedExternalSlot[]>;
  readonly exposedInterfaces: readonly ExposedInterfaceBinding[];
  readonly exposedAbstractClasses: readonly ExposedAbstractClassBinding[];
  readonly exposedGenericInterfaces: readonly ExposedGenericInterfaceDeclaration[];
  readonly exposedSpecializations: readonly ExposedContractSpecialization[];
  readonly augmentableInterfaces: readonly ExposedInterfaceBinding[];
  readonly interfaceDeclarations: ReadonlyMap<SymbolId, { readonly name: string; readonly filePath: string }>;
  readonly typeIndex: CandidateTypeIndex;
  readonly startupTasks: readonly ResolvedStartupTask[];
  readonly startupPhaseHandlers: ReadonlyMap<string, SymbolId>;
  readonly startupErrorHandlerBeanId?: SymbolId;
};

/**
 * Plans Dagger `@Component`-style scoped entrypoint slices (`@ContainerRoot` / `CdiConfig.entrypoints`)
 * and computes eager asynchronous `@PostConstruct` lifecycle requirements.
 */
export class EntrypointSlicePlanner {
  public constructor(private readonly selector: DependencySelector) {}

  /**
   * Returns `true` when any eager `'singleton'` bean in `targetBeanIds` (or any bean synchronously instantiated during its construction)
   * declares an `async` or `Promise`-returning `@PostConstruct()` lifecycle hook.
   */
  public computeHasEagerAsyncLifecycle(
    targetBeanIds: readonly SymbolId[],
    beans: ReadonlyMap<SymbolId, ResolvedBeanNode>,
    exposedInterfaces: readonly ExposedInterfaceBinding[]
  ): boolean {
    const visited = new Set<SymbolId>();
    const queue: SymbolId[] = [];

    const enqueue = (id: SymbolId): void => {
      if (!visited.has(id)) {
        visited.add(id);
        queue.push(id);
      }
    };

    for (const id of targetBeanIds) {
      const bean = beans.get(id) as ResolvedBeanNode;
      if (!(bean.decorator || bean.asyncOnly) && bean.scope === 'singleton') {
        enqueue(id);
      }
    }

    for (const exp of exposedInterfaces) {
      const targetBean = beans.get(exp.targetBeanId) as ResolvedBeanNode;
      if (!exp.asyncOnly && targetBean.scope === 'singleton') {
        for (const decId of exp.decoratorChainIds) {
          enqueue(decId);
        }
      }
    }

    for (const currentId of queue) {
      const bean = beans.get(currentId) as ResolvedBeanNode;
      if (bean.asyncPostConstructMethods.length > 0) {
        return true;
      }
      if (bean.producer !== undefined) {
        enqueue(bean.producer.hostBeanId);
      }
      for (const intBinding of bean.interceptors) {
        enqueue(intBinding.interceptorBeanId);
      }
      for (const ctorInt of bean.constructInterceptors) {
        enqueue(ctorInt.interceptorBeanId);
      }
      const syncDeps = [
        ...bean.dependencies,
        ...bean.memberDependencies.map(m => m.dependency),
        ...bean.initializerMethods.flatMap(im => im.dependencies)
      ];
      for (const dep of syncDeps) {
        if (dep.kind === 'bean') {
          if (
            !(dep.lazyProvider || dep.asyncProvider || dep.lazyProxy === true) &&
            dep.ambientProxyScope === undefined
          ) {
            enqueue(dep.beanId);
            for (const decId of dep.decoratorChainIds) {
              enqueue(decId);
            }
          }
        } else if (dep.kind === 'collection') {
          for (const item of dep.itemBeans) {
            enqueue(item.beanId);
            for (const decId of item.decoratorChainIds) {
              enqueue(decId);
            }
          }
        } else if (dep.kind === 'map' && dep.valueMode === 'eager') {
          for (const entry of dep.entries) {
            enqueue(entry.beanId);
            for (const decId of entry.decoratorChainIds) {
              enqueue(decId);
            }
          }
        }
      }
    }

    return false;
  }

  /**
   * Resolves and validates all `@ContainerRoot` and `entrypoints` slices into closed, topologically ordered subgraphs.
   */
  public planSlices(input: PlanSlicesInput): readonly ValidatedEntrypointSlice[] {
    const rawRootsBySlice = new Map<string, Set<SymbolId>>();

    const addSliceTarget = (rawSliceName: string, targetId: SymbolId): void => {
      assertSafePropertyKey(rawSliceName);
      const normalized = this.normalizeSlicePrefix(rawSliceName);
      if (normalized === input.rootPrefix) {
        throw new CdiDeploymentError(
          'CONFIGURATION_ERROR',
          `Entrypoint slice prefix '${normalized}' collides with root containerPrefix '${input.rootPrefix}'.`
        );
      }
      let targets = rawRootsBySlice.get(normalized);
      if (targets === undefined) {
        targets = new Set<SymbolId>();
        rawRootsBySlice.set(normalized, targets);
      }
      targets.add(targetId);
    };

    for (const file of input.parsedFiles) {
      for (const cls of file.classes) {
        const clsId = `${file.filePath}#${cls.name}`;
        if (cls.vetoed || cls.isAbstract || (input.allowedClasses !== undefined && !input.allowedClasses.has(clsId))) {
          continue;
        }
        for (const sliceName of cls.containerRoots) {
          addSliceTarget(sliceName, clsId);
        }
      }
      for (const [ifaceName, ifaceInfo] of file.interfaces.entries()) {
        const ifaceId = `${file.filePath}#${ifaceName}`;
        for (const sliceName of ifaceInfo.containerRoots) {
          addSliceTarget(sliceName, ifaceId);
        }
      }
    }

    if (input.entrypointsConfig !== undefined) {
      for (const [rawSliceName, rootNames] of Object.entries(input.entrypointsConfig)) {
        assertSafePropertyKey(rawSliceName);
        const normalized = this.normalizeSlicePrefix(rawSliceName);
        if (rootNames.length === 0) {
          throw new CdiDeploymentError(
            'CONFIGURATION_ERROR',
            `Entrypoint slice '${normalized}' must declare at least one root class or interface.`
          );
        }
        for (const rootName of rootNames) {
          const matchedIds = this.findMatchingSymbolIdsByName(rootName, input.beans, input.interfaceDeclarations);
          if (matchedIds.length === 0) {
            throw new CdiDeploymentError(
              'CONFIGURATION_ERROR',
              `Entrypoint slice '${normalized}' references unknown bean or interface '${rootName}'.`
            );
          }
          for (const id of matchedIds) {
            addSliceTarget(normalized, id);
          }
        }
      }
    }

    if (rawRootsBySlice.size === 0) {
      return [];
    }

    const sortedSliceNames = [...rawRootsBySlice.keys()].sort(IDENTIFIER_COLLATOR.compare);
    const slices: ValidatedEntrypointSlice[] = [];
    for (const sliceName of sortedSliceNames) {
      const rootTargets = rawRootsBySlice.get(sliceName) as ReadonlySet<SymbolId>;
      slices.push(this.buildSliceSubgraph(sliceName, rootTargets, input));
    }
    return slices;
  }

  private buildSliceSubgraph(
    sliceName: string,
    rootTargets: ReadonlySet<SymbolId>,
    input: PlanSlicesInput
  ): ValidatedEntrypointSlice {
    const sliceBeanIds = new Set<SymbolId>();
    const queue: SymbolId[] = [];
    const requiredExternalKeys = new Set<string>();
    const firedChannels = new Set<string>();

    const enqueueBean = (id: SymbolId): void => {
      if (!sliceBeanIds.has(id)) {
        sliceBeanIds.add(id);
        queue.push(id);
      }
    };

    for (const rootId of rootTargets) {
      if (input.beans.has(rootId)) {
        enqueueBean(rootId);
      } else {
        const candidates = input.typeIndex
          .getCandidatesForType(rootId)
          .filter(c => hasDefaultQualifier(c.effectiveQualifiers, c.effectiveExplicitDefault));
        const narrowed = this.selector.narrowDisambiguatedCandidates(candidates);
        if (narrowed.length !== 1) {
          throw new CdiDeploymentError(
            'CONFIGURATION_ERROR',
            `Entrypoint slice '${sliceName}' root '${rootId}' must resolve to a single unambiguous bean (found ${narrowed.length}).`
          );
        }
        enqueueBean(narrowed[0].id);
      }
    }

    let cursor = 0;
    while (cursor < queue.length) {
      while (cursor < queue.length) {
        const beanId = queue[cursor++];
        const bean = input.beans.get(beanId) as ResolvedBeanNode;
        if (bean.producer !== undefined) {
          enqueueBean(bean.producer.hostBeanId);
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

      for (const exp of input.exposedInterfaces) {
        if (sliceBeanIds.has(exp.targetBeanId)) {
          for (const decId of exp.decoratorChainIds) {
            enqueueBean(decId);
          }
        }
      }
      for (const spec of input.exposedSpecializations) {
        if (sliceBeanIds.has(spec.targetBeanId)) {
          for (const decId of spec.decoratorChainIds) {
            enqueueBean(decId);
          }
        }
      }

      if (firedChannels.size > 0) {
        for (const candidateBean of input.beans.values()) {
          if (
            !sliceBeanIds.has(candidateBean.id) &&
            (candidateBean.observers.some(obs => firedChannels.has(obs.channelKey)) ||
              (candidateBean.startup?.onEventChannelKey !== undefined &&
                firedChannels.has(candidateBean.startup.onEventChannelKey)))
          ) {
            enqueueBean(candidateBean.id);
          }
        }
      }

      for (const sliceBeanId of [...sliceBeanIds]) {
        const sliceBean = input.beans.get(sliceBeanId) as ResolvedBeanNode;
        if (sliceBean.startup !== undefined) {
          const handlerId = input.startupPhaseHandlers.get(sliceBean.startup.phase);
          if (handlerId !== undefined) {
            enqueueBean(handlerId);
          }
          const isNonBlocking =
            sliceBean.startup.phase !== 'blocking' || sliceBean.startup.onEventChannelKey !== undefined;
          if (isNonBlocking && input.startupErrorHandlerBeanId !== undefined) {
            enqueueBean(input.startupErrorHandlerBeanId);
          }
        }
      }
    }

    const orderedSliceBeanIds = input.topologicalOrder.filter(id => sliceBeanIds.has(id));
    const sliceStartupTasks = input.startupTasks.filter(t => sliceBeanIds.has(t.beanId));
    const slicePhaseHandlers = new Map<string, SymbolId>();
    for (const task of sliceStartupTasks) {
      const handlerId = input.startupPhaseHandlers.get(task.phase);
      if (handlerId !== undefined) {
        slicePhaseHandlers.set(task.phase, handlerId);
      }
    }
    const sliceErrorHandlerId =
      input.startupErrorHandlerBeanId !== undefined && sliceBeanIds.has(input.startupErrorHandlerBeanId)
        ? input.startupErrorHandlerBeanId
        : undefined;
    const sliceExternals = input.externals.filter(ext => requiredExternalKeys.has(`::${ext.propertyName}`));
    const sliceScopedExternals = new Map<string, readonly ResolvedExternalSlot[]>();
    for (const [scopeName, slots] of input.scopedExternals.entries()) {
      const needed = slots.filter(slot => requiredExternalKeys.has(`${scopeName}::${slot.propertyName}`));
      if (needed.length > 0) {
        sliceScopedExternals.set(scopeName, needed);
      }
    }
    const sliceExposedInterfaces = input.exposedInterfaces.filter(exp => sliceBeanIds.has(exp.targetBeanId));
    const sliceExposedAbstractClasses = input.exposedAbstractClasses.filter(exp => sliceBeanIds.has(exp.targetBeanId));
    const sliceExposedSpecializations = input.exposedSpecializations.filter(spec =>
      sliceBeanIds.has(spec.targetBeanId)
    );
    const sliceGenericBaseIds = new Set<SymbolId>(sliceExposedSpecializations.map(s => s.baseSymbolId));
    const sliceExposedGenericInterfaces = input.exposedGenericInterfaces.filter(decl =>
      sliceGenericBaseIds.has(decl.interfaceSymbolId)
    );
    const sliceAugmentableInterfaces = input.augmentableInterfaces.filter(iface =>
      sliceBeanIds.has(iface.targetBeanId)
    );
    const hasEagerAsyncLifecycle = this.computeHasEagerAsyncLifecycle(
      orderedSliceBeanIds,
      input.beans,
      sliceExposedInterfaces
    );

    return {
      name: sliceName,
      beanIds: orderedSliceBeanIds,
      externals: sliceExternals,
      scopedExternals: sliceScopedExternals,
      exposedInterfaces: sliceExposedInterfaces,
      exposedAbstractClasses: sliceExposedAbstractClasses,
      exposedGenericInterfaces: sliceExposedGenericInterfaces,
      exposedSpecializations: sliceExposedSpecializations,
      augmentableInterfaces: sliceAugmentableInterfaces,
      hasEagerAsyncLifecycle,
      ...(sliceStartupTasks.length > 0 ? { startupTasks: sliceStartupTasks } : {}),
      ...(slicePhaseHandlers.size > 0 ? { startupPhaseHandlers: slicePhaseHandlers } : {}),
      ...(sliceErrorHandlerId !== undefined ? { startupErrorHandlerBeanId: sliceErrorHandlerId } : {})
    };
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

  private findMatchingSymbolIdsByName(
    targetName: string,
    beans: ReadonlyMap<SymbolId, ResolvedBeanNode>,
    interfaceDeclarations: ReadonlyMap<SymbolId, { readonly name: string; readonly filePath: string }>
  ): readonly SymbolId[] {
    const matches: SymbolId[] = [];
    for (const [id, bean] of beans.entries()) {
      if (!bean.decorator && (bean.className === targetName || bean.readableName === targetName)) {
        matches.push(id);
      }
    }
    for (const [ifaceId, iface] of interfaceDeclarations.entries()) {
      if (iface.name === targetName) {
        matches.push(ifaceId);
      }
    }
    return matches;
  }

  private normalizeSlicePrefix(rawName: string): string {
    const trimmed = rawName.trim();
    return `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`;
  }
}
