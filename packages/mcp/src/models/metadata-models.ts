/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BeanScope, ObserverReception } from '@sateen/cdi';

/**
 * Default relative output path inside a project root for the LLM-friendly buildgen metadata manifest.
 */
export const DEFAULT_MCP_METADATA_RELATIVE_PATH = 'node_modules/.cache/sateen/cdi-meta.json';

/**
 * Runtime probe operating mode controlling telemetry depth and sensitive-data redaction.
 */
export type CdiMcpRuntimeMode = 'disabled' | 'dev' | 'production';

/**
 * Project-level `@sateen/mcp` configuration block (`cdi.config.json` / `package.json#cdi.mcp`).
 */
export type CdiMcpConfig = {
  /**
   * Enables or disables automatic `cdi-meta.json` emission during buildgen (defaults to `true` when `@sateen/mcp` is installed).
   */
  readonly enabled?: boolean;

  /**
   * Relative output path within `rootDir` for the generated LLM metadata JSON file (defaults to `'node_modules/.cache/sateen/cdi-meta.json'`).
   */
  readonly metadataOutput?: string;

  /**
   * Default operating mode for runtime container probes (`'disabled'`, `'dev'`, or `'production'`).
   */
  readonly runtimeMode?: CdiMcpRuntimeMode;

  /**
   * Minimum dependency count (constructor + member injections) flagging a bean as an SRP fan-out candidate (defaults to `6`).
   */
  readonly srpDependencyThreshold?: number;
};

/**
 * Dependency wiring modality recorded on a {@link CdiLlmDependencyEdge}.
 */
export type CdiLlmEdgeMode =
  | 'eager'
  | 'provider'
  | 'async-provider'
  | 'lazy-proxy'
  | 'ambient-proxy'
  | 'collection'
  | 'instance'
  | 'event'
  | 'external'
  | 'injection-point'
  | 'optional-missing';

/**
 * Outbound dependency edge on a {@link CdiLlmBeanRecord}.
 */
export type CdiLlmDependencyEdge = {
  /**
   * Constructor parameter, injected field, observer parameter, or disposer parameter name.
   */
  readonly slot: string;

  /**
   * Wiring modality (`'eager'`, `'provider'`, `'async-provider'`, `'lazy-proxy'`, `'ambient-proxy'`, `'collection'`, `'instance'`, `'event'`, `'external'`, `'injection-point'`, or `'optional-missing'`).
   */
  readonly mode: CdiLlmEdgeMode;

  /**
   * Resolved target bean readable name(s), external property key, or event channel key.
   */
  readonly targets: readonly string[];

  /**
   * Declared TypeScript target type label when available.
   */
  readonly declaredType?: string;

  /**
   * Optional `@Named` qualifier constraint on this injection point.
   */
  readonly qualifier?: string;

  /**
   * Ordered `@Decorator` bean names wrapping this injection point from innermost to outermost.
   */
  readonly decorators?: readonly string[];
};

/**
 * Resolved `@Startup()` or `defineStartup()` orchestration metadata projected onto a {@link CdiLlmBeanRecord}.
 */
export type CdiLlmStartupMetadata = {
  /**
   * Resolved startup phase (`'blocking'`, `'background'`, `'idle'`, or custom `@MapKey` phase name).
   */
  readonly phase: string;

  /**
   * Optional activation delay in milliseconds before executing the startup task.
   */
  readonly delayMs?: number;

  /**
   * Optional maximum idle callback timeout in milliseconds when `phase === 'idle'`.
   */
  readonly timeoutMs?: number;

  /**
   * Optional canonical event bus channel key triggering lazy activation on first matching event.
   */
  readonly onEvent?: string;
};

/**
 * Summary entry describing a `@Startup()` or `defineStartup()` bean in container overview responses.
 */
export type CdiLlmStartupBeanSummary = {
  /**
   * Human-readable bean name (`'SearchIndexWarmup'`).
   */
  readonly bean: string;

  /**
   * Owning CDI lifecycle scope (`'singleton'`, `'session'`, `'route'`, etc.).
   */
  readonly scope: BeanScope;

  /**
   * Effective `@Priority(n)` rank ordering startup execution (higher runs earlier).
   */
  readonly priority: number;

  /**
   * Whether declared `@Lazy()` (code-split into a dynamic chunk).
   */
  readonly lazy: boolean;

  /**
   * Resolved startup phase, delay, idle timeout, and event trigger metadata.
   */
  readonly startup: CdiLlmStartupMetadata;
};

/**
 * Compact LLM-friendly descriptor for a validated managed, produced, or SPI bean.
 */
export type CdiLlmBeanRecord = {
  /**
   * Canonical `<relativeFile>#<symbol>` identifier.
   */
  readonly id: string;

  /**
   * Human-readable bean name (`'StripeGateway'`, `'MemoryCache<Order>'`, or `'InfraModule.createPool'`).
   */
  readonly name: string;

  /**
   * Root-relative POSIX file path or `pkg://<package>` origin.
   */
  readonly source: string;

  /**
   * Origin category (`'workspace'`, `'producer'`, `'spi'`, or `'decorator'`).
   */
  readonly origin: 'workspace' | 'producer' | 'spi' | 'decorator';

  /**
   * Effective CDI scope (`'singleton'`, `'dependent'`, or custom scope name).
   */
  readonly scope: BeanScope;

  /**
   * Optional `@Named` qualifier string.
   */
  readonly qualifier?: string;

  /**
   * Whether `@Primary()` is active.
   */
  readonly primary: boolean;

  /**
   * Whether `@Alternative()` is active.
   */
  readonly alternative: boolean;

  /**
   * Effective `@Priority(n)` value.
   */
  readonly priority: number;

  /**
   * Whether declared `@Lazy()` or produced by an `async @Produces()` method.
   */
  readonly lazy: boolean;

  /**
   * Whether excluded from synchronous top-level resolution and loaded exclusively via `resolve*Async`.
   */
  readonly asyncOnly: boolean;

  /**
   * Whether dynamically code-split (`import type` only + `await import(...)` inside `resolve*Async`),
   * true for `@Lazy()` beans, `async @Produces()` beans, their exclusive dependencies, and consumer-only `Lazy<T>` targets.
   */
  readonly requiresDynamicImport: boolean;

  /**
   * Whether this `@Dependent` bean (or a transitive `@Dependent` child) registers `@PreDestroy` or `@Disposes` hooks.
   */
  readonly needsDependentTracking: boolean;

  /**
   * Injectable supertypes and interfaces exposed by this bean after `@Typed(...)` filtering.
   */
  readonly exposedTypes: readonly string[];

  /**
   * Outbound constructor, member, observer, and disposer dependency edges.
   */
  readonly dependencies: readonly CdiLlmDependencyEdge[];

  /**
   * Readable names of consumer beans that depend on this bean.
   */
  readonly dependents: readonly string[];

  /**
   * Active method interceptor bindings (`methodName -> ordered interceptor bean names`).
   */
  readonly interceptors: Readonly<Record<string, readonly string[]>>;

  /**
   * Lifecycle hook summary (`postConstruct`, `asyncPostConstruct`, `preDestroy`, `disposer`).
   */
  readonly lifecycle: {
    /**
     * `@PostConstruct` method names.
     */
    readonly postConstruct: readonly string[];

    /**
     * Subset of `@PostConstruct` methods returning a `Promise` (triggers the compile-time async container guard when eager).
     */
    readonly asyncPostConstruct: readonly string[];

    /**
     * `@PreDestroy` method names.
     */
    readonly preDestroy: readonly string[];

    /**
     * Paired `@Disposes` method name on the producer host when applicable.
     */
    readonly disposer?: string;
  };

  /**
   * Optional `@Startup()` or `defineStartup()` orchestration metadata when this bean participates in scope startup.
   */
  readonly startup?: CdiLlmStartupMetadata;
};

/**
 * Interface-to-implementation disambiguation ledger entry.
 */
export type CdiLlmInterfaceBinding = {
  /**
   * Exported TypeScript interface name.
   */
  readonly interfaceName: string;

  /**
   * Root-relative POSIX file path declaring the interface.
   */
  readonly source: string;

  /**
   * Winning bean readable name backing unqualified resolution of this interface.
   */
  readonly winner: string;

  /**
   * Explanation of why `winner` was selected (`'alternative-priority'`, `'primary'`, or `'sole-candidate'`).
   */
  readonly reason: 'alternative-priority' | 'primary' | 'sole-candidate';

  /**
   * Competing beans assignable to `interfaceName` that were not selected as the unqualified winner, with reasons.
   */
  readonly shadowedCandidates: readonly {
    /**
     * Competing bean readable name.
     */
    readonly bean: string;

    /**
     * Reason this candidate did not win unqualified resolution.
     */
    readonly reason: string;
  }[];

  /**
   * Ordered `@Decorator` bean names wrapping this interface from innermost to outermost.
   */
  readonly decorators: readonly string[];

  /**
   * Whether resolving this interface requires `resolve<Interface>Async`.
   */
  readonly asyncOnly: boolean;
};

/**
 * Summary of either the root container or a `@ContainerRoot` / `entrypoints` subgraph slice.
 */
export type CdiLlmSliceSummary = {
  /**
   * Container or slice prefix (`'App'`, `'EdgeCheckout'`, `'AdminWorker'`).
   */
  readonly name: string;

  /**
   * Whether this entry represents the root container (`true`) or a scoped `@ContainerRoot` slice (`false`).
   */
  readonly isRoot: boolean;

  /**
   * Reachable bean count in this slice.
   */
  readonly beanCount: number;

  /**
   * Topologically ordered bean readable names included in this slice.
   */
  readonly beans: readonly string[];

  /**
   * Beans belonging *exclusively* to this slice across all declared `@ContainerRoot` slices.
   */
  readonly exclusiveBeans: readonly string[];

  /**
   * External dependency property names required by this slice.
   */
  readonly externals: readonly string[];

  /**
   * Exposed interface names wired on this slice's facade.
   */
  readonly exposedInterfaces: readonly string[];

  /**
   * Whether synchronous `create<Name>Container` is emitted (`false` when an eager singleton has an `async @PostConstruct` hook).
   */
  readonly syncCreateAvailable: boolean;

  /**
   * Shortest dependency chain from an eager singleton in this slice to the bean with an `async @PostConstruct` hook when `syncCreateAvailable === false`.
   */
  readonly asyncBlockerChain: readonly string[];
};

/**
 * Active `AsyncProvider<T>` / `@Lazy()` code-splitting boundary and its isolated async chunk beans.
 */
export type CdiLlmActiveAsyncBoundary = {
  /**
   * Consumer bean holding the `AsyncProvider<T>` injection point.
   */
  readonly consumer: string;

  /**
   * Parameter or field slot name on `consumer`.
   */
  readonly slot: string;

  /**
   * Target `@Lazy()` or `async @Produces()` bean loaded dynamically.
   */
  readonly targetBean: string;

  /**
   * Transitive beans loaded *exclusively* behind async boundaries (eligible for separate bundler ESM chunks).
   */
  readonly isolatedAsyncBeans: readonly string[];

  /**
   * Transitive dependencies of `targetBean` that are already retained in the synchronous boot graph.
   */
  readonly sharedEagerBeans: readonly string[];
};

/**
 * Warning emitted when a bean marked `@Lazy()` is still retained on a synchronous path or lacks exclusive chunk isolation.
 */
export type CdiLlmLeakedLazyBean = {
  /**
   * Bean marked `@Lazy()`.
   */
  readonly bean: string;

  /**
   * Diagnostic explanation of how the bean or its dependencies interact with eager paths.
   */
  readonly reason: string;
};

/**
 * Ranked candidate boundary where introducing an interface + `Provider<T>` or `@Lazy()` + `AsyncProvider<T>` isolates a heavy subgraph.
 */
export type CdiLlmCutPointCandidate = {
  /**
   * Candidate boundary bean readable name.
   */
  readonly bean: string;

  /**
   * Source location of `bean`.
   */
  readonly source: string;

  /**
   * Number of transitive synchronous dependencies reachable from `bean` (excluding `bean` itself).
   */
  readonly transitiveEagerSubtreeSize: number;

  /**
   * Number of direct inbound consumers injecting `bean` eagerly.
   */
  readonly directEagerConsumerCount: number;

  /**
   * Exported interfaces already implemented by `bean` (empty if introducing a new interface cut-point is recommended).
   */
  readonly existingInterfaces: readonly string[];

  /**
   * Suggested refactoring action for an LLM architect.
   */
  readonly recommendation: string;
};

/**
 * Cut-point, code-splitting, and macro-boundary analysis section of {@link CdiLlmMetadataManifest}.
 */
export type CdiLlmCutPointReport = {
  /**
   * Active `AsyncProvider<T>` boundaries in the graph.
   */
  readonly activeAsyncBoundaries: readonly CdiLlmActiveAsyncBoundary[];

  /**
   * `@Lazy()` beans whose `asyncOnly` isolation was defeated or compromised.
   */
  readonly leakedLazyBeans: readonly CdiLlmLeakedLazyBean[];

  /**
   * Top ranked synchronous cut-point candidates sorted by impact score.
   */
  readonly recommendedCutPoints: readonly CdiLlmCutPointCandidate[];
};

/**
 * Event bus channel topology mapping publishers (`EventEmitter<T>`) to ordered `@Observes` / `@ObservesAsync` listeners.
 */
export type CdiLlmEventChannel = {
  /**
   * Canonical runtime event channel key (`'OrderPlaced'` or `'OrderPlaced@urgent'`).
   */
  readonly channelKey: string;

  /**
   * Consumer beans publishing to this channel via `EventEmitter<...>`.
   */
  readonly publishers: readonly string[];

  /**
   * Ordered observer methods notified on this channel (descending `@Priority`).
   */
  readonly observers: readonly {
    /**
     * Listening bean readable name.
     */
    readonly bean: string;

    /**
     * `@Observes` or `@ObservesAsync` method name.
     */
    readonly method: string;

    /**
     * Effective numeric priority.
     */
    readonly priority: number;

    /**
     * Conditional reception mode (`'ALWAYS'` or `'IF_EXISTS'`).
     */
    readonly reception: ObserverReception;

    /**
     * True when declared via `@ObservesAsync()`.
     */
    readonly asyncOnly: boolean;
  }[];
};

/**
 * Summary of bean counts per CDI lifecycle scope.
 */
export type CdiLlmScopeSummary = {
  /**
   * Scope identifier (`'singleton'`, `'dependent'`, or custom scope name).
   */
  readonly scope: BeanScope;

  /**
   * Number of beans assigned to this scope.
   */
  readonly beanCount: number;

  /**
   * Whether this scope uses ambient normal-scope client proxies (`defineScope(..., { proxy: true })`) on any edge in the graph.
   */
  readonly usesAmbientClientProxy: boolean;
};

/**
 * SOLID & lifecycle architecture signals computed statically from `ValidatedBeanGraph`.
 */
export type CdiLlmSolidSignals = {
  /**
   * Beans exceeding `srpDependencyThreshold` total dependencies (Single Responsibility Principle split candidates).
   */
  readonly srpHighFanOutBeans: readonly {
    /**
     * Bean readable name.
     */
    readonly bean: string;

    /**
     * Source path of `bean`.
     */
    readonly source: string;

    /**
     * Total constructor + member dependencies.
     */
    readonly dependencyCount: number;
  }[];

  /**
   * Injection edges coupled directly to a concrete class even though that class already exposes an exported interface (Dependency Inversion Principle opportunities).
   */
  readonly dipConcreteInjectionEdges: readonly {
    /**
     * Consumer bean readable name.
     */
    readonly consumer: string;

    /**
     * Parameter or member slot name.
     */
    readonly slot: string;

    /**
     * Concrete target bean readable name.
     */
    readonly concreteTarget: string;

    /**
     * Exported interface(s) already exposed by `concreteTarget` that `consumer` could inject instead.
     */
    readonly availableInterfaces: readonly string[];
  }[];

  /**
   * `@Singleton` beans directly injecting stateful `@Dependent` beans with `@PreDestroy` / `@Disposes` teardown hooks (`needsDependentTracking === true`).
   */
  readonly dependentRetentionRisks: readonly {
    /**
     * Singleton consumer bean readable name.
     */
    readonly singletonConsumer: string;

    /**
     * Parameter or field slot name.
     */
    readonly slot: string;

    /**
     * Tracked `@Dependent` target bean retained for the lifetime of `singletonConsumer`.
     */
    readonly dependentBean: string;
  }[];
};

/**
 * High-level counts and health flags at the top of {@link CdiLlmMetadataManifest}.
 */
export type CdiLlmGraphSummary = {
  /**
   * Total managed, produced, SPI, and decorator beans in the validated graph.
   */
  readonly beanCount: number;

  /**
   * Unambiguously exposed exported 0-parameter interfaces.
   */
  readonly exposedInterfaceCount: number;

  /**
   * External dependency properties required on `GeneratedExternals`.
   */
  readonly externalCount: number;

  /**
   * Declared `@ContainerRoot` / `entrypoints` subgraph slices (excluding the root container).
   */
  readonly sliceCount: number;

  /**
   * Active `AsyncProvider<T>` code-splitting boundaries.
   */
  readonly asyncBoundaryCount: number;

  /**
   * Total `@Observes` and `@ObservesAsync` listener registrations.
   */
  readonly observerCount: number;

  /**
   * Total `@Startup()` and `defineStartup()` bean registrations in the validated graph.
   */
  readonly startupBeanCount: number;

  /**
   * Whether the root container has an eager `async @PostConstruct` hook omitting synchronous `create<Prefix>Container`.
   */
  readonly hasEagerAsyncLifecycle: boolean;

  /**
   * Actionable one-line architectural alerts surfaced immediately to LLM agents.
   */
  readonly alerts: readonly string[];
};

/**
 * Complete progressive-disclosure LLM metadata manifest (`cdi-meta.json`) emitted during `@sateen` buildgen.
 */
export type CdiLlmMetadataManifest = {
  /**
   * Schema version (`1`).
   */
  readonly schemaVersion: 1;

  /**
   * Container symbol prefix (`'App'`).
   */
  readonly containerPrefix: string;

  /**
   * High-level counts and architectural alerts.
   */
  readonly summary: CdiLlmGraphSummary;

  /**
   * Root container and `@ContainerRoot` slice projections.
   */
  readonly slices: readonly CdiLlmSliceSummary[];

  /**
   * Interface-to-implementation disambiguation ledger.
   */
  readonly bindings: readonly CdiLlmInterfaceBinding[];

  /**
   * Compact bean adjacency, scope, AOP, and lifecycle nodes.
   */
  readonly beans: readonly CdiLlmBeanRecord[];

  /**
   * Active async chunk boundaries, leaked lazy beans, and ranked cut-point candidates.
   */
  readonly cutPoints: CdiLlmCutPointReport;

  /**
   * Event bus channel publisher/observer topology.
   */
  readonly events: readonly CdiLlmEventChannel[];

  /**
   * Lifecycle scope distribution and ambient client-proxy usage.
   */
  readonly scopes: readonly CdiLlmScopeSummary[];

  /**
   * Static SOLID & lifecycle refactoring heuristics.
   */
  readonly solidSignals: CdiLlmSolidSignals;
};
