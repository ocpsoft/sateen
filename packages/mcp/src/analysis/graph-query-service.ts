/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError, type CdiDeploymentErrorCode } from '@sateen/cdi';
import { type CdiConfig, normalizeRootPath } from '@sateen/cdi/codegen';
import { MetadataManifestBuilder } from '../metadata/metadata-manifest-builder';
import type {
  CdiLlmBeanRecord,
  CdiLlmCutPointReport,
  CdiLlmEdgeMode,
  CdiLlmGraphSummary,
  CdiLlmInterfaceBinding,
  CdiLlmMetadataManifest,
  CdiLlmScopeSummary,
  CdiLlmSliceSummary,
  CdiLlmSolidSignals,
  CdiLlmStartupBeanSummary,
  CdiLlmStartupMetadata,
  CdiMcpConfig,
  RefactoringSimulationInput,
  RefactoringSimulationResult
} from '../models';
import {
  buildProjectGraphInMemory,
  formatDeploymentErrorRecord,
  InMemoryRefactoringSimulator
} from './refactoring-simulator';

/**
 * Binding disambiguation explanation returned by {@link CdiGraphQueryService.explainBinding}.
 */
export type BindingExplanationResult = {
  /**
   * True when at least one interface binding or bean matched `query`.
   */
  readonly found: boolean;

  /**
   * Requested interface or bean identifier.
   */
  readonly query: string;

  /**
   * Unqualified interface disambiguation record when `query` matches an exposed interface.
   */
  readonly interfaceBinding?: CdiLlmInterfaceBinding;

  /**
   * Matching bean descriptors assignable to or named `query`.
   */
  readonly matchingBeans: readonly CdiLlmBeanRecord[];
};

/**
 * Shortest dependency path result returned by {@link CdiGraphQueryService.traceDependencyPath}.
 */
export type DependencyPathTraceResult = {
  /**
   * Origin bean name.
   */
  readonly from: string;

  /**
   * Target bean name.
   */
  readonly to: string;

  /**
   * Whether a directed dependency path exists from `from` to `to`.
   */
  readonly connected: boolean;

  /**
   * Ordered hops from `from` to `to` (empty when `connected === false`).
   */
  readonly path: readonly {
    /**
     * Readable bean name at this hop.
     */
    readonly bean: string;
    /**
     * Consumer parameter or member slot leading into `bean` (omitted on the origin node).
     */
    readonly slot?: string;
    /**
     * Injection edge mode leading into `bean` (omitted on the origin node).
     */
    readonly mode?: CdiLlmEdgeMode;
  }[];
};

/**
 * Static graph health and SOLID architecture audit returned by {@link CdiGraphQueryService.auditSolidAndHealth}.
 */
export type SolidAndHealthAuditResult = {
  /**
   * True when the project's CDI dependency graph compiled and validated with zero deployment errors.
   */
  readonly healthy: boolean;

  /**
   * Structured deployment error when `healthy === false`.
   */
  readonly deploymentError?: {
    /**
     * CDI deployment error code.
     */
    readonly code: CdiDeploymentErrorCode;
    /**
     * Actionable diagnostic message.
     */
    readonly message: string;
    /**
     * Root-relative source location when anchored to an AST node.
     */
    readonly source?: string;
  };

  /**
   * High-level architectural alerts when `healthy === true`.
   */
  readonly alerts?: readonly string[];

  /**
   * Static SOLID refactoring heuristics when `healthy === true`.
   */
  readonly solidSignals?: CdiLlmSolidSignals;
};

/**
 * Optional filter options accepted by {@link CdiGraphQueryService.listBeans}.
 */
export type ListBeansQueryOptions = {
  /**
   * Restrict results to beans assigned to this CDI scope (`'singleton'`, `'session'`, `'route'`, etc.).
   */
  readonly scope?: string;

  /**
   * When `true`, returns only beans carrying `@Startup()` or `defineStartup()` orchestration metadata.
   */
  readonly startupOnly?: boolean;

  /**
   * Restrict results to startup beans targeting this phase (`'blocking'`, `'background'`, `'idle'`, or custom `@MapKey` phase).
   */
  readonly startupPhase?: string;
};

/**
 * Queries in-memory CDI dependency graphs for progressive-disclosure LLM diagnostics, path tracing,
 * and non-mutating refactoring simulations.
 */
export class CdiGraphQueryService {
  private readonly rootDir: string;
  private cachedManifest: CdiLlmMetadataManifest | undefined;

  public constructor(
    rawRootDir: string,
    private readonly config: CdiConfig = {},
    private readonly mcpConfig: CdiMcpConfig = {},
    private readonly manifestBuilder: MetadataManifestBuilder = new MetadataManifestBuilder(),
    private readonly simulator: InMemoryRefactoringSimulator = new InMemoryRefactoringSimulator()
  ) {
    this.rootDir = normalizeRootPath(rawRootDir);
  }

  /**
   * Builds (or returns cached) {@link CdiLlmMetadataManifest} for the workspace.
   *
   * @param forceRefresh - Recomputes the graph in memory even when a manifest is already cached on this instance.
   */
  public getManifest(forceRefresh = false): CdiLlmMetadataManifest {
    if (!forceRefresh && this.cachedManifest !== undefined) {
      return this.cachedManifest;
    }
    const { effectiveConfig, graph } = buildProjectGraphInMemory(this.rootDir, this.config);
    const built = this.manifestBuilder.build(graph, {
      rootDir: this.rootDir,
      containerPrefix: effectiveConfig.containerPrefix,
      mcpConfig: this.mcpConfig
    });
    this.cachedManifest = built;
    return built;
  }

  /**
   * Returns container overview counts, slice summaries (optionally filtered to `sliceName`), scope distributions, and priority-ordered `@Startup()` beans.
   */
  public getOverview(sliceName?: string): {
    /**
     * Configured container symbol prefix (`'App'`).
     */
    readonly containerPrefix: string;
    /**
     * High-level counts and architectural alerts.
     */
    readonly summary: CdiLlmGraphSummary;
    /**
     * Root and `@ContainerRoot` slice summaries matching `sliceName`.
     */
    readonly slices: readonly CdiLlmSliceSummary[];
    /**
     * Scope distribution and client-proxy summary.
     */
    readonly scopes: readonly CdiLlmScopeSummary[];
    /**
     * Priority-ordered `@Startup()` and `defineStartup()` beans active in the selected overview scope.
     */
    readonly startupBeans: readonly CdiLlmStartupBeanSummary[];
  } {
    const manifest = this.getManifest(true);
    const slices =
      sliceName === undefined
        ? manifest.slices
        : manifest.slices.filter(slice => slice.name.toLowerCase() === sliceName.toLowerCase());
    const allowedBeans = sliceName === undefined ? undefined : new Set<string>(slices.flatMap(slice => slice.beans));
    const startupBeans: CdiLlmStartupBeanSummary[] = manifest.beans
      .filter(
        (bean): bean is CdiLlmBeanRecord & { readonly startup: CdiLlmStartupMetadata } =>
          bean.startup !== undefined && (allowedBeans === undefined || allowedBeans.has(bean.name))
      )
      .sort((left, right) => right.priority - left.priority || left.name.localeCompare(right.name))
      .map(bean => ({
        bean: bean.name,
        scope: bean.scope,
        priority: bean.priority,
        lazy: bean.lazy,
        startup: bean.startup
      }));
    return {
      containerPrefix: manifest.containerPrefix,
      summary: manifest.summary,
      slices,
      scopes: manifest.scopes,
      startupBeans
    };
  }

  /**
   * Lists bean metadata records in topological order, optionally filtered by scope or `@Startup()` participation.
   *
   * @param options - Optional scope, `startupOnly`, and `startupPhase` filters.
   */
  public listBeans(options: ListBeansQueryOptions = {}): readonly CdiLlmBeanRecord[] {
    const manifest = this.getManifest(true);
    return manifest.beans.filter(bean => {
      if (options.scope !== undefined && bean.scope !== options.scope) {
        return false;
      }
      if (options.startupOnly === true && bean.startup === undefined) {
        return false;
      }
      if (options.startupPhase !== undefined && bean.startup?.phase !== options.startupPhase) {
        return false;
      }
      return true;
    });
  }

  /**
   * Returns the complete {@link CdiLlmBeanRecord} (including dependencies, lifecycle hooks, and `@Startup()` metadata) for `beanName`, or `undefined` when absent.
   *
   * @param beanName - Exact human-readable bean name (`'SearchIndexWarmup'`).
   */
  public inspectBean(beanName: string): CdiLlmBeanRecord | undefined {
    const manifest = this.getManifest(true);
    return manifest.beans.find(bean => bean.name === beanName);
  }

  /**
   * Explains why a given interface or bean resolves to its winning implementation and lists shadowed candidates, decorators, and interceptors.
   */
  public explainBinding(targetName: string): BindingExplanationResult {
    const manifest = this.getManifest(true);
    const interfaceBinding = manifest.bindings.find(binding => binding.interfaceName === targetName);
    const matchingBeans = manifest.beans.filter(
      bean => bean.name === targetName || bean.exposedTypes.includes(targetName)
    );
    return {
      found: interfaceBinding !== undefined || matchingBeans.length > 0,
      query: targetName,
      interfaceBinding,
      matchingBeans
    };
  }

  /**
   * Computes the shortest directed dependency chain from `fromName` to `toName` across constructor, field, collection, and instance edges.
   */
  public traceDependencyPath(fromName: string, toName: string): DependencyPathTraceResult {
    const manifest = this.getManifest(true);
    const beansByName = new Map<string, CdiLlmBeanRecord>();
    for (const bean of manifest.beans) {
      beansByName.set(bean.name, bean);
    }

    if (!(beansByName.has(fromName) && beansByName.has(toName))) {
      return { from: fromName, to: toName, connected: false, path: [] };
    }
    if (fromName === toName) {
      return { from: fromName, to: toName, connected: true, path: [{ bean: fromName }] };
    }

    const predecessor = new Map<
      string,
      { readonly parent: string; readonly slot: string; readonly mode: CdiLlmEdgeMode }
    >();
    const visited = new Set<string>([fromName]);
    const queue: string[] = [fromName];

    let cursor = 0;
    while (cursor < queue.length) {
      const currentName = queue[cursor++] as string;
      const record = beansByName.get(currentName) as CdiLlmBeanRecord;
      for (const edge of record.dependencies) {
        for (const target of edge.targets) {
          if (!beansByName.has(target) || visited.has(target)) {
            continue;
          }
          visited.add(target);
          predecessor.set(target, { parent: currentName, slot: edge.slot, mode: edge.mode });
          if (target === toName) {
            return {
              from: fromName,
              to: toName,
              connected: true,
              path: this.reconstructPath(fromName, toName, predecessor)
            };
          }
          queue.push(target);
        }
      }
    }

    return { from: fromName, to: toName, connected: false, path: [] };
  }

  /**
   * Returns active async boundaries, leaked `@Lazy()` beans, and ranked synchronous cut-point candidates.
   */
  public analyzeCutPoints(): CdiLlmCutPointReport {
    return this.getManifest(true).cutPoints;
  }

  /**
   * Validates the workspace CDI graph in memory and returns either structured deployment error diagnostics or SOLID signals.
   */
  public auditSolidAndHealth(): SolidAndHealthAuditResult {
    try {
      const manifest = this.getManifest(true);
      return {
        healthy: true,
        alerts: manifest.summary.alerts,
        solidSignals: manifest.solidSignals
      };
    } catch (err) {
      if (err instanceof CdiDeploymentError) {
        return {
          healthy: false,
          deploymentError: formatDeploymentErrorRecord(err, this.rootDir)
        };
      }
      throw err;
    }
  }

  /**
   * Simulates marking beans `@Lazy()`, vetoing beans, or extracting a `@ContainerRoot` slice purely in memory.
   */
  public simulateRefactoring(input: RefactoringSimulationInput): RefactoringSimulationResult {
    return this.simulator.simulate(this.rootDir, this.config, input);
  }

  private reconstructPath(
    fromName: string,
    toName: string,
    predecessor: ReadonlyMap<string, { readonly parent: string; readonly slot: string; readonly mode: CdiLlmEdgeMode }>
  ): readonly { readonly bean: string; readonly slot?: string; readonly mode?: CdiLlmEdgeMode }[] {
    const steps: { readonly bean: string; readonly slot?: string; readonly mode?: CdiLlmEdgeMode }[] = [];
    let current = toName;
    while (current !== fromName) {
      const step = predecessor.get(current) as {
        readonly parent: string;
        readonly slot: string;
        readonly mode: CdiLlmEdgeMode;
      };
      steps.push({ bean: current, slot: step.slot, mode: step.mode });
      current = step.parent;
    }
    steps.push({ bean: fromName });
    steps.reverse();
    return steps;
  }
}
