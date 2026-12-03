/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ExposedInterfaceBinding,
  ResolvedBeanNode,
  ResolvedConstructorDep,
  SymbolId,
  ValidatedBeanGraph
} from '@sateen/cdi/codegen';
import type {
  CdiLlmActiveAsyncBoundary,
  CdiLlmCutPointCandidate,
  CdiLlmCutPointReport,
  CdiLlmLeakedLazyBean,
  CdiLlmSliceSummary
} from '../models';
import { formatRootRelativePosixPath } from '../security/path-guard';

const COLLATOR = new Intl.Collator();

/**
 * Collects every outbound dependency edge declared on `bean` (constructor, field, observer, and disposer).
 */
export function collectAllBeanEdges(bean: ResolvedBeanNode): readonly {
  /**
   * Parameter, property, observer, or disposer slot label.
   */
  readonly slot: string;
  /**
   * Resolved dependency descriptor for `slot`.
   */
  readonly dep: ResolvedConstructorDep;
}[] {
  const edges: { readonly slot: string; readonly dep: ResolvedConstructorDep }[] = [];
  for (const dep of bean.dependencies) {
    edges.push({ slot: dep.paramName, dep });
  }
  for (const member of bean.memberDependencies) {
    edges.push({ slot: member.memberName, dep: member.dependency });
  }
  for (const obs of bean.observers) {
    for (const extra of obs.extraDependencies) {
      edges.push({ slot: `${obs.methodName}.${extra.paramName}`, dep: extra });
    }
  }
  if (bean.disposer !== undefined) {
    for (const extra of bean.disposer.extraDependencies) {
      edges.push({ slot: `${bean.disposer.methodName}.${extra.paramName}`, dep: extra });
    }
  }
  return edges;
}

/**
 * Analyzes `@ContainerRoot` slice boundaries, async `@PostConstruct` blocker chains, `@Lazy()` chunk isolation,
 * and ranked synchronous cut-point candidates.
 */
export class CutPointAndSliceAnalyzer {
  /**
   * Projects the root container and all validated `@ContainerRoot` / `entrypoints` slices into {@link CdiLlmSliceSummary} records.
   */
  public buildSlices(graph: ValidatedBeanGraph, containerPrefix: string): readonly CdiLlmSliceSummary[] {
    const rootBlockerChain = this.findShortestAsyncBlockerChain(
      graph.topologicalOrder,
      graph.beans,
      graph.exposedInterfaces
    );
    const rootSlice: CdiLlmSliceSummary = {
      name: containerPrefix,
      isRoot: true,
      beanCount: graph.topologicalOrder.length,
      beans: graph.topologicalOrder.map(id => (graph.beans.get(id) as ResolvedBeanNode).readableName),
      exclusiveBeans: [],
      externals: graph.externals.map(ext => ext.propertyName),
      exposedInterfaces: graph.exposedInterfaces.map(exp => exp.interfaceName),
      syncCreateAvailable: !graph.hasEagerAsyncLifecycle,
      asyncBlockerChain: rootBlockerChain
    };

    const sliceMembershipCount = new Map<SymbolId, number>();
    for (const slice of graph.slices) {
      for (const id of slice.beanIds) {
        sliceMembershipCount.set(id, (sliceMembershipCount.get(id) ?? 0) + 1);
      }
    }

    const childSlices: CdiLlmSliceSummary[] = [];
    for (const slice of graph.slices) {
      const exclusiveBeans = slice.beanIds
        .filter(id => sliceMembershipCount.get(id) === 1)
        .map(id => (graph.beans.get(id) as ResolvedBeanNode).readableName);
      const sliceBlockerChain = this.findShortestAsyncBlockerChain(slice.beanIds, graph.beans, slice.exposedInterfaces);
      childSlices.push({
        name: slice.name,
        isRoot: false,
        beanCount: slice.beanIds.length,
        beans: slice.beanIds.map(id => (graph.beans.get(id) as ResolvedBeanNode).readableName),
        exclusiveBeans,
        externals: slice.externals.map(ext => ext.propertyName),
        exposedInterfaces: slice.exposedInterfaces.map(exp => exp.interfaceName),
        syncCreateAvailable: !slice.hasEagerAsyncLifecycle,
        asyncBlockerChain: sliceBlockerChain
      });
    }

    return [rootSlice, ...childSlices];
  }

  /**
   * Computes active `AsyncProvider<T>` chunk boundaries, leaked `@Lazy()` beans, and ranked synchronous cut-points.
   */
  public analyzeCutPoints(graph: ValidatedBeanGraph, rootDir: string): CdiLlmCutPointReport {
    const activeAsyncBoundaries: CdiLlmActiveAsyncBoundary[] = [];
    const asyncTargetedBeanIds = new Set<SymbolId>();
    const instanceSlotByType = new Map<string, string>();
    const directEagerConsumers = new Map<SymbolId, Set<SymbolId>>();

    for (const id of graph.topologicalOrder) {
      const bean = graph.beans.get(id) as ResolvedBeanNode;
      for (const { slot, dep } of collectAllBeanEdges(bean)) {
        if (dep.kind === 'bean') {
          if (dep.asyncProvider || dep.lazyProxy === true) {
            asyncTargetedBeanIds.add(dep.beanId);
            const targetBean = graph.beans.get(dep.beanId) as ResolvedBeanNode;
            const closure = this.collectTransitiveBeanClosure(dep.beanId, graph.beans);
            const isolatedAsyncBeans: string[] = [];
            const sharedEagerBeans: string[] = [];
            for (const memberId of closure) {
              const memberNode = graph.beans.get(memberId) as ResolvedBeanNode;
              if (memberNode.asyncOnly) {
                isolatedAsyncBeans.push(memberNode.readableName);
              } else {
                sharedEagerBeans.push(memberNode.readableName);
              }
            }
            isolatedAsyncBeans.sort(COLLATOR.compare);
            sharedEagerBeans.sort(COLLATOR.compare);
            activeAsyncBoundaries.push({
              consumer: bean.readableName,
              slot,
              targetBean: targetBean.readableName,
              isolatedAsyncBeans,
              sharedEagerBeans
            });
          } else if (!(dep.lazyProvider || bean.lazy) && dep.ambientProxyScope === undefined) {
            this.recordEagerConsumer(directEagerConsumers, dep.beanId, id);
          }
        } else if (dep.kind === 'instance') {
          if (!instanceSlotByType.has(dep.label)) {
            instanceSlotByType.set(dep.label, `${bean.readableName}.${slot}`);
          }
        } else if (dep.kind === 'collection' && !bean.lazy) {
          for (const item of dep.itemBeans) {
            this.recordEagerConsumer(directEagerConsumers, item.beanId, id);
          }
        }
      }
    }

    const leakedLazyBeans: CdiLlmLeakedLazyBean[] = [];
    for (const id of graph.topologicalOrder) {
      const bean = graph.beans.get(id) as ResolvedBeanNode;
      if (!bean.lazy) {
        continue;
      }
      const omittedInstanceType = bean.exposedTypeNames.find(typeName => instanceSlotByType.has(typeName));
      if (omittedInstanceType !== undefined) {
        const slotSite = instanceSlotByType.get(omittedInstanceType) as string;
        leakedLazyBeans.push({
          bean: bean.readableName,
          reason: `Omitted from synchronous Instance<${omittedInstanceType}> lookup at '${slotSite}' because @Lazy() beans require AsyncProvider<${omittedInstanceType}>.`
        });
      } else if (!(asyncTargetedBeanIds.has(id) || bean.startup !== undefined)) {
        leakedLazyBeans.push({
          bean: bean.readableName,
          reason:
            'Marked @Lazy() without any AsyncProvider<...> consumer; only reachable via top-level async resolution.'
        });
      }
    }

    const recommendedCutPoints = this.computeRecommendedCutPoints(graph, rootDir, directEagerConsumers);
    return {
      activeAsyncBoundaries,
      leakedLazyBeans,
      recommendedCutPoints
    };
  }

  private computeRecommendedCutPoints(
    graph: ValidatedBeanGraph,
    rootDir: string,
    directEagerConsumers: ReadonlyMap<SymbolId, ReadonlySet<SymbolId>>
  ): readonly CdiLlmCutPointCandidate[] {
    const scored: { readonly score: number; readonly candidate: CdiLlmCutPointCandidate }[] = [];

    for (const id of graph.topologicalOrder) {
      const bean = graph.beans.get(id) as ResolvedBeanNode;
      if (bean.decorator || bean.lazy) {
        continue;
      }
      const consumerCount = directEagerConsumers.get(id)?.size ?? 0;
      const syncClosure = this.collectSyncSubtree(id, graph.beans);
      const subtreeSize = syncClosure.size - 1;
      if (subtreeSize === 0 && consumerCount === 0) {
        continue;
      }
      const existingInterfaces = bean.exposedTypeNames.filter(
        name => name !== bean.className && name !== bean.readableName
      );
      const recommendation =
        existingInterfaces.length > 0
          ? `Switch eager consumers of '${existingInterfaces[0]}' to AsyncProvider<${existingInterfaces[0]}> and mark '${bean.readableName}' @Lazy() to isolate ${subtreeSize} downstream dependency bean(s).`
          : `Extract an interface contract for '${bean.readableName}' and inject Provider<...> or AsyncProvider<...> across its ${consumerCount} eager consumer(s).`;
      const score = (subtreeSize + 1) * Math.max(1, consumerCount);
      scored.push({
        score,
        candidate: {
          bean: bean.readableName,
          source: formatRootRelativePosixPath(rootDir, bean.filePath),
          transitiveEagerSubtreeSize: subtreeSize,
          directEagerConsumerCount: consumerCount,
          existingInterfaces,
          recommendation
        }
      });
    }

    scored.sort((left, right) => {
      if (right.score !== left.score) {
        return right.score - left.score;
      }
      return COLLATOR.compare(left.candidate.bean, right.candidate.bean);
    });

    return scored.slice(0, 10).map(entry => entry.candidate);
  }

  private findShortestAsyncBlockerChain(
    targetBeanIds: readonly SymbolId[],
    beans: ReadonlyMap<SymbolId, ResolvedBeanNode>,
    exposedInterfaces: readonly ExposedInterfaceBinding[]
  ): readonly string[] {
    const parentByNode = new Map<SymbolId, SymbolId | null>();
    const queue: SymbolId[] = [];

    const enqueueRoot = (id: SymbolId): void => {
      if (!parentByNode.has(id)) {
        parentByNode.set(id, null);
        queue.push(id);
      }
    };

    for (const id of targetBeanIds) {
      const bean = beans.get(id) as ResolvedBeanNode;
      if (!(bean.decorator || bean.asyncOnly) && bean.scope === 'singleton') {
        enqueueRoot(id);
      }
    }
    for (const exp of exposedInterfaces) {
      const targetBean = beans.get(exp.targetBeanId) as ResolvedBeanNode;
      if (!exp.asyncOnly && targetBean.scope === 'singleton') {
        for (const decId of exp.decoratorChainIds) {
          enqueueRoot(decId);
        }
      }
    }

    let cursor = 0;
    while (cursor < queue.length) {
      const currentId = queue[cursor] as SymbolId;
      cursor += 1;
      const bean = beans.get(currentId) as ResolvedBeanNode;
      if (bean.asyncPostConstructMethods.length > 0) {
        return this.reconstructReadableChain(currentId, parentByNode, beans);
      }
      for (const nextId of this.collectImmediateSyncTargets(bean)) {
        if (!parentByNode.has(nextId)) {
          parentByNode.set(nextId, currentId);
          queue.push(nextId);
        }
      }
    }
    return [];
  }

  private reconstructReadableChain(
    leafId: SymbolId,
    parentByNode: ReadonlyMap<SymbolId, SymbolId | null>,
    beans: ReadonlyMap<SymbolId, ResolvedBeanNode>
  ): readonly string[] {
    const reversed: string[] = [];
    let cursor: SymbolId | null | undefined = leafId;
    while (cursor !== null && cursor !== undefined) {
      reversed.push((beans.get(cursor) as ResolvedBeanNode).readableName);
      cursor = parentByNode.get(cursor);
    }
    reversed.reverse();
    return reversed;
  }

  private collectImmediateSyncTargets(bean: ResolvedBeanNode): readonly SymbolId[] {
    const targets: SymbolId[] = [];
    if (bean.producer !== undefined) {
      targets.push(bean.producer.hostBeanId);
    }
    for (const interceptor of bean.interceptors) {
      targets.push(interceptor.interceptorBeanId);
    }
    for (const dep of [...bean.dependencies, ...bean.memberDependencies.map(m => m.dependency)]) {
      if (
        dep.kind === 'bean' &&
        !(dep.lazyProvider || dep.asyncProvider || dep.lazyProxy === true) &&
        dep.ambientProxyScope === undefined
      ) {
        targets.push(dep.beanId);
        for (const decId of dep.decoratorChainIds) {
          targets.push(decId);
        }
      } else if (dep.kind === 'collection') {
        for (const item of dep.itemBeans) {
          targets.push(item.beanId);
          for (const decId of item.decoratorChainIds) {
            targets.push(decId);
          }
        }
      }
    }
    return targets;
  }

  private collectSyncSubtree(rootId: SymbolId, beans: ReadonlyMap<SymbolId, ResolvedBeanNode>): ReadonlySet<SymbolId> {
    const visited = new Set<SymbolId>([rootId]);
    const queue: SymbolId[] = [rootId];
    let cursor = 0;
    while (cursor < queue.length) {
      const current = beans.get(queue[cursor++] as SymbolId) as ResolvedBeanNode;
      for (const nextId of this.collectImmediateSyncTargets(current)) {
        if (!visited.has(nextId)) {
          visited.add(nextId);
          queue.push(nextId);
        }
      }
    }
    return visited;
  }

  private collectTransitiveBeanClosure(
    rootId: SymbolId,
    beans: ReadonlyMap<SymbolId, ResolvedBeanNode>
  ): ReadonlySet<SymbolId> {
    const visited = new Set<SymbolId>([rootId]);
    const queue: SymbolId[] = [rootId];
    const enqueue = (targetId: SymbolId): void => {
      if (!visited.has(targetId)) {
        visited.add(targetId);
        queue.push(targetId);
      }
    };

    let cursor = 0;
    while (cursor < queue.length) {
      const bean = beans.get(queue[cursor++] as SymbolId) as ResolvedBeanNode;
      if (bean.producer !== undefined) {
        enqueue(bean.producer.hostBeanId);
      }
      for (const interceptor of bean.interceptors) {
        enqueue(interceptor.interceptorBeanId);
      }
      for (const { dep } of collectAllBeanEdges(bean)) {
        if (dep.kind === 'bean') {
          enqueue(dep.beanId);
          for (const decId of dep.decoratorChainIds) {
            enqueue(decId);
          }
        } else if (dep.kind === 'collection') {
          for (const item of dep.itemBeans) {
            enqueue(item.beanId);
          }
        }
      }
    }
    return visited;
  }

  private recordEagerConsumer(map: Map<SymbolId, Set<SymbolId>>, targetId: SymbolId, consumerId: SymbolId): void {
    let bucket = map.get(targetId);
    if (bucket === undefined) {
      bucket = new Set<SymbolId>();
      map.set(targetId, bucket);
    }
    bucket.add(consumerId);
  }
}
