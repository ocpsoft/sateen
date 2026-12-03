/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ExposedInterfaceBinding,
  ResolvedBeanNode,
  ResolvedConstructorDep,
  ResolvedStartupTask,
  SymbolId,
  ValidatedBeanGraph
} from '@sateen/cdi/codegen';
import type {
  CdiLlmBeanRecord,
  CdiLlmDependencyEdge,
  CdiLlmEventChannel,
  CdiLlmInterfaceBinding,
  CdiLlmMetadataManifest,
  CdiLlmScopeSummary,
  CdiLlmStartupMetadata,
  CdiMcpConfig
} from '../models';
import { formatRootRelativePosixPath } from '../security/path-guard';
import { CutPointAndSliceAnalyzer, collectAllBeanEdges } from './cut-point-analyzer';
import { SolidSignalAnalyzer } from './solid-signal-analyzer';

const COLLATOR = new Intl.Collator();

/**
 * Options controlling {@link MetadataManifestBuilder.build}.
 */
export type BuildMetadataManifestOptions = {
  /**
   * Project root directory used to format root-relative POSIX file paths.
   */
  readonly rootDir: string;

  /**
   * Container symbol prefix (defaults to `'App'`).
   */
  readonly containerPrefix?: string;

  /**
   * Optional `@sateen/mcp` threshold overrides.
   */
  readonly mcpConfig?: CdiMcpConfig;
};

/**
 * Composes slice, cut-point, binding, event, scope, and SOLID analyzers into a deterministic {@link CdiLlmMetadataManifest}.
 */
export class MetadataManifestBuilder {
  public constructor(
    private readonly cutPointAnalyzer: CutPointAndSliceAnalyzer = new CutPointAndSliceAnalyzer(),
    private readonly solidAnalyzer: SolidSignalAnalyzer = new SolidSignalAnalyzer()
  ) {}

  /**
   * Projects `graph` into a compact, deterministic {@link CdiLlmMetadataManifest}.
   */
  public build(graph: ValidatedBeanGraph, options: BuildMetadataManifestOptions): CdiLlmMetadataManifest {
    const containerPrefix = options.containerPrefix ?? 'App';
    const rootDir = options.rootDir;

    const slices = this.cutPointAnalyzer.buildSlices(graph, containerPrefix);
    const cutPoints = this.cutPointAnalyzer.analyzeCutPoints(graph, rootDir);
    const solidSignals = this.solidAnalyzer.analyze(graph, rootDir, options.mcpConfig?.srpDependencyThreshold);
    const bindings = this.buildInterfaceBindings(graph, rootDir);
    const { beans, ambientProxiedScopes } = this.buildBeansAndProxiedScopes(graph, rootDir);
    const events = this.buildEventChannels(graph);
    const scopes = this.buildScopeSummaries(graph, ambientProxiedScopes);

    let observerCount = 0;
    let startupBeanCount = 0;
    for (const bean of graph.beans.values()) {
      observerCount += bean.observers.length;
      if (bean.startup !== undefined) {
        startupBeanCount += 1;
      }
    }

    const alerts = this.buildAlerts(graph, cutPoints, solidSignals);

    return {
      schemaVersion: 1,
      containerPrefix,
      summary: {
        beanCount: graph.beans.size,
        exposedInterfaceCount: graph.exposedInterfaces.length,
        externalCount: graph.externals.length,
        sliceCount: graph.slices.length,
        asyncBoundaryCount: cutPoints.activeAsyncBoundaries.length,
        observerCount,
        startupBeanCount,
        hasEagerAsyncLifecycle: graph.hasEagerAsyncLifecycle,
        alerts
      },
      slices,
      bindings,
      beans,
      cutPoints,
      events,
      scopes,
      solidSignals
    };
  }

  private buildInterfaceBindings(graph: ValidatedBeanGraph, rootDir: string): readonly CdiLlmInterfaceBinding[] {
    const bindings: CdiLlmInterfaceBinding[] = [];

    for (const exp of graph.exposedInterfaces) {
      const winnerNode = graph.beans.get(exp.targetBeanId) as ResolvedBeanNode;
      const competing = this.findUnqualifiedAssignableBeans(exp, graph.beans);
      const reason = this.classifyWinnerReason(winnerNode, competing.length);
      const shadowedCandidates = competing
        .filter(cand => cand.id !== winnerNode.id)
        .map(cand => ({
          bean: cand.readableName,
          reason: this.explainShadowedCandidate(winnerNode, cand)
        }));
      const decorators = exp.decoratorChainIds.map(decId => (graph.beans.get(decId) as ResolvedBeanNode).readableName);

      bindings.push({
        interfaceName: exp.interfaceName,
        source: formatRootRelativePosixPath(rootDir, exp.filePath),
        winner: winnerNode.readableName,
        reason,
        shadowedCandidates,
        decorators,
        asyncOnly: exp.asyncOnly
      });
    }

    return bindings;
  }

  private findUnqualifiedAssignableBeans(
    exp: ExposedInterfaceBinding,
    beans: ReadonlyMap<SymbolId, ResolvedBeanNode>
  ): readonly ResolvedBeanNode[] {
    const matches: ResolvedBeanNode[] = [];
    for (const bean of beans.values()) {
      if (!bean.decorator && bean.qualifier === undefined && bean.exposedTypeIds.includes(exp.interfaceSymbolId)) {
        matches.push(bean);
      }
    }
    matches.sort((left, right) => COLLATOR.compare(left.readableName, right.readableName));
    return matches;
  }

  private classifyWinnerReason(
    winner: ResolvedBeanNode,
    candidateCount: number
  ): 'alternative-priority' | 'primary' | 'sole-candidate' {
    if (candidateCount <= 1) {
      return 'sole-candidate';
    }
    return winner.alternative ? 'alternative-priority' : 'primary';
  }

  private explainShadowedCandidate(winner: ResolvedBeanNode, candidate: ResolvedBeanNode): string {
    if (winner.alternative) {
      return candidate.alternative
        ? `Lower @Priority (${candidate.priority}) than winning @Alternative() '${winner.readableName}' (${winner.priority}).`
        : `Shadowed by @Alternative() '${winner.readableName}' (priority ${winner.priority}).`;
    }
    return `Shadowed by @Primary() '${winner.readableName}'.`;
  }

  private buildBeansAndProxiedScopes(
    graph: ValidatedBeanGraph,
    rootDir: string
  ): {
    readonly beans: readonly CdiLlmBeanRecord[];
    readonly ambientProxiedScopes: ReadonlySet<string>;
  } {
    const dependentsMap = new Map<SymbolId, Set<string>>();
    const ambientProxiedScopes = new Set<string>();

    for (const id of graph.topologicalOrder) {
      const consumer = graph.beans.get(id) as ResolvedBeanNode;
      for (const { dep } of collectAllBeanEdges(consumer)) {
        if (dep.kind === 'bean') {
          if (dep.ambientProxyScope !== undefined) {
            ambientProxiedScopes.add(dep.ambientProxyScope);
          }
          this.addDependentName(dependentsMap, dep.beanId, consumer.readableName);
        } else if (dep.kind === 'collection') {
          for (const item of dep.itemBeans) {
            this.addDependentName(dependentsMap, item.beanId, consumer.readableName);
          }
        } else if (dep.kind === 'instance') {
          for (const cand of dep.candidates) {
            this.addDependentName(dependentsMap, cand.beanId, consumer.readableName);
          }
        }
      }
    }

    const beans: CdiLlmBeanRecord[] = [];
    for (const id of graph.topologicalOrder) {
      const node = graph.beans.get(id) as ResolvedBeanNode;
      const source = formatRootRelativePosixPath(rootDir, node.filePath);
      const canonicalRelId = `${source}#${node.readableName}`;
      const origin = node.decorator
        ? 'decorator'
        : node.producer !== undefined
          ? 'producer'
          : node.filePath.startsWith('pkg://')
            ? 'spi'
            : 'workspace';

      const dependencies: CdiLlmDependencyEdge[] = [];
      for (const { slot, dep } of collectAllBeanEdges(node)) {
        const converted = this.projectDependencyEdge(slot, dep, graph.beans);
        if (converted !== undefined) {
          dependencies.push(converted);
        }
      }

      const interceptorsRecord: Record<string, readonly string[]> = {};
      for (const binding of node.interceptors) {
        const interceptorName = (graph.beans.get(binding.interceptorBeanId) as ResolvedBeanNode).readableName;
        const existing = interceptorsRecord[binding.methodName] ?? [];
        interceptorsRecord[binding.methodName] = [...existing, interceptorName];
      }

      const dependents = [...(dependentsMap.get(id) ?? [])].sort(COLLATOR.compare);

      beans.push({
        id: canonicalRelId,
        name: node.readableName,
        source,
        origin,
        scope: node.scope,
        qualifier: node.qualifier,
        primary: node.primary,
        alternative: node.alternative,
        priority: node.priority,
        lazy: node.lazy,
        asyncOnly: node.asyncOnly,
        requiresDynamicImport: node.requiresDynamicImport === true,
        needsDependentTracking: node.needsDependentTracking,
        exposedTypes: node.exposedTypeNames,
        dependencies,
        dependents,
        interceptors: interceptorsRecord,
        lifecycle: {
          postConstruct: node.postConstructMethods,
          asyncPostConstruct: node.asyncPostConstructMethods,
          preDestroy: node.preDestroyMethods,
          disposer: node.disposer?.methodName
        },
        ...(node.startup !== undefined ? { startup: this.projectStartupMetadata(node.startup) } : {})
      });
    }

    return { beans, ambientProxiedScopes };
  }

  private projectStartupMetadata(startup: ResolvedStartupTask): CdiLlmStartupMetadata {
    return {
      phase: startup.phase,
      ...(startup.delayMs !== undefined ? { delayMs: startup.delayMs } : {}),
      ...(startup.timeoutMs !== undefined ? { timeoutMs: startup.timeoutMs } : {}),
      ...(startup.onEventChannelKey !== undefined ? { onEvent: startup.onEventChannelKey } : {})
    };
  }

  private projectDependencyEdge(
    slot: string,
    dep: ResolvedConstructorDep,
    beans: ReadonlyMap<SymbolId, ResolvedBeanNode>
  ): CdiLlmDependencyEdge | undefined {
    if (dep.kind === 'delegate') {
      return undefined;
    }
    if (dep.kind === 'bean') {
      const targetName = (beans.get(dep.beanId) as ResolvedBeanNode).readableName;
      const mode = dep.asyncProvider
        ? 'async-provider'
        : dep.lazyProxy === true
          ? 'lazy-proxy'
          : dep.lazyProvider
            ? 'provider'
            : dep.ambientProxyScope !== undefined
              ? 'ambient-proxy'
              : 'eager';
      const decorators = dep.decoratorChainIds.map(id => (beans.get(id) as ResolvedBeanNode).readableName);
      return {
        slot,
        mode,
        targets: [targetName],
        declaredType: dep.injectionPointMeta.declaredType,
        qualifier: dep.injectionPointMeta.qualifier,
        decorators: decorators.length > 0 ? decorators : undefined
      };
    }
    if (dep.kind === 'collection') {
      return {
        slot,
        mode: 'collection',
        targets: dep.itemBeans.map(item => (beans.get(item.beanId) as ResolvedBeanNode).readableName),
        declaredType: dep.label,
        qualifier: dep.qualifier
      };
    }
    if (dep.kind === 'instance') {
      return {
        slot,
        mode: 'instance',
        targets: dep.candidates.map(cand => cand.name),
        declaredType: dep.label,
        qualifier: dep.qualifier
      };
    }
    if (dep.kind === 'event') {
      return {
        slot,
        mode: 'event',
        targets: dep.channelKeys,
        declaredType: dep.eventTypeName
      };
    }
    if (dep.kind === 'external') {
      return {
        slot,
        mode: 'external',
        targets: [dep.externalProperty]
      };
    }
    if (dep.kind === 'injectionPoint') {
      return {
        slot,
        mode: 'injection-point',
        targets: []
      };
    }
    return {
      slot,
      mode: 'optional-missing',
      targets: []
    };
  }

  private buildEventChannels(graph: ValidatedBeanGraph): readonly CdiLlmEventChannel[] {
    const publishersByChannel = new Map<string, Set<string>>();
    const observersByChannel = new Map<
      string,
      {
        readonly bean: string;
        readonly method: string;
        readonly priority: number;
        readonly reception: 'ALWAYS' | 'IF_EXISTS';
        readonly asyncOnly: boolean;
      }[]
    >();

    for (const bean of graph.beans.values()) {
      for (const { dep } of collectAllBeanEdges(bean)) {
        if (dep.kind === 'event') {
          for (const channelKey of dep.channelKeys) {
            let pubs = publishersByChannel.get(channelKey);
            if (pubs === undefined) {
              pubs = new Set<string>();
              publishersByChannel.set(channelKey, pubs);
            }
            pubs.add(bean.readableName);
          }
        }
      }
      for (const obs of bean.observers) {
        let list = observersByChannel.get(obs.channelKey);
        if (list === undefined) {
          list = [];
          observersByChannel.set(obs.channelKey, list);
        }
        list.push({
          bean: bean.readableName,
          method: obs.methodName,
          priority: obs.priority,
          reception: obs.reception,
          asyncOnly: obs.asyncOnly
        });
      }
    }

    const allChannelKeys = new Set<string>([...publishersByChannel.keys(), ...observersByChannel.keys()]);

    const channels: CdiLlmEventChannel[] = [];
    for (const channelKey of [...allChannelKeys].sort(COLLATOR.compare)) {
      const publishers = [...(publishersByChannel.get(channelKey) ?? [])].sort(COLLATOR.compare);
      const observers = [...(observersByChannel.get(channelKey) ?? [])].sort(
        (left, right) => right.priority - left.priority || COLLATOR.compare(left.bean, right.bean)
      );
      channels.push({
        channelKey,
        publishers,
        observers
      });
    }
    return channels;
  }

  private buildScopeSummaries(
    graph: ValidatedBeanGraph,
    ambientProxiedScopes: ReadonlySet<string>
  ): readonly CdiLlmScopeSummary[] {
    const counts = new Map<string, number>();
    for (const bean of graph.beans.values()) {
      counts.set(bean.scope, (counts.get(bean.scope) ?? 0) + 1);
    }
    const scopes: CdiLlmScopeSummary[] = [];
    for (const scopeName of [...counts.keys()].sort(COLLATOR.compare)) {
      scopes.push({
        scope: scopeName,
        beanCount: counts.get(scopeName) as number,
        usesAmbientClientProxy: ambientProxiedScopes.has(scopeName)
      });
    }
    return scopes;
  }

  private buildAlerts(
    graph: ValidatedBeanGraph,
    cutPoints: CdiLlmMetadataManifest['cutPoints'],
    solidSignals: CdiLlmMetadataManifest['solidSignals']
  ): readonly string[] {
    const alerts: string[] = [];
    if (graph.hasEagerAsyncLifecycle) {
      alerts.push(
        'Root container has eager async @PostConstruct hooks; callers must await bootstrap*Container(...) instead of synchronous create*Container(...).'
      );
    }
    if (cutPoints.leakedLazyBeans.length > 0) {
      alerts.push(
        `${cutPoints.leakedLazyBeans.length} @Lazy() bean(s) have incomplete async chunk isolation (${cutPoints.leakedLazyBeans.map(l => l.bean).join(', ')}).`
      );
    }
    if (solidSignals.srpHighFanOutBeans.length > 0) {
      alerts.push(
        `${solidSignals.srpHighFanOutBeans.length} bean(s) exceed the SRP dependency fan-out threshold (${solidSignals.srpHighFanOutBeans.map(b => b.bean).join(', ')}).`
      );
    }
    if (solidSignals.dependentRetentionRisks.length > 0) {
      alerts.push(
        `${solidSignals.dependentRetentionRisks.length} @Singleton edge(s) retain stateful @Dependent beans for the container lifetime.`
      );
    }
    return alerts;
  }

  private addDependentName(map: Map<SymbolId, Set<string>>, targetId: SymbolId, consumerName: string): void {
    let set = map.get(targetId);
    if (set === undefined) {
      set = new Set<string>();
      map.set(targetId, set);
    }
    set.add(consumerName);
  }
}
