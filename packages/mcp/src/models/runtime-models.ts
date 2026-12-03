/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CdiDeploymentErrorCode } from '@sateen/cdi';
import type { CdiMcpRuntimeMode } from './metadata-models';

/**
 * Options configuring `attachMcpRuntimeProbe` on a `ContainerScope`, generated container, or `TestDeployment` instance.
 */
export type RuntimeProbeOptions = {
  /**
   * Telemetry operating mode:
   * - `'disabled'`: zero-overhead no-op (default when `NODE_ENV === 'production'` and `mode` is omitted).
   * - `'dev'`: full structural timing, warm bean tracking, external key listing, and leak diagnostics (default outside production).
   * - `'production'`: strictly read-only, bounded ring buffers, redacts all `externals` keys/values and payload details.
   */
  readonly mode?: CdiMcpRuntimeMode;

  /**
   * Diagnostic container label reported in snapshots (defaults to `'AppContainer'`).
   */
  readonly containerName?: string;

  /**
   * Maximum entries retained in bounded event and resolution ring buffers (defaults to `100`, minimum `1`).
   */
  readonly maxBufferEntries?: number;

  /**
   * Optional local filesystem Unix domain socket (or Windows named pipe) path exposing read-only IPC snapshots to `sateen-mcp`.
   */
  readonly socketPath?: string;

  /**
   * Optional project/allowed root directory used to validate relative `socketPath` boundaries.
   */
  readonly rootDir?: string;
};

/**
 * Recorded resolution metric for a single bean token inside an instrumented scope.
 */
export type RuntimeBeanResolutionMetric = {
  /**
   * Sanitized token label (`'StripeGateway'`, `'Interface:PaymentGateway'`).
   */
  readonly tokenLabel: string;

  /**
   * Target scope name (`'singleton'`, `'request'`, etc.).
   */
  readonly targetScope: string;

  /**
   * Whether resolved via `getOrCreateAsync` (`true`) or synchronous `getOrCreate` (`false`).
   */
  readonly async: boolean;

  /**
   * Number of cold factory instantiations executed for this token.
   */
  readonly coldCount: number;

  /**
   * Number of warm cached hits served for this token.
   */
  readonly warmHitCount: number;

  /**
   * Duration in milliseconds of the most recent cold instantiation.
   */
  readonly lastColdDurationMs: number;
};

/**
 * Recorded `@Observes` / `@ObservesAsync` dispatch entry in the bounded event trace ring buffer.
 */
export type RuntimeEventTraceEntry = {
  /**
   * Primary or polymorphic channel keys notified.
   */
  readonly channels: readonly string[];

  /**
   * Dispatch mode (`'sync'` for `fire` or `'async'` for `fireAsync`).
   */
  readonly dispatchMode: 'sync' | 'async';

  /**
   * Scope name from which the event was fired.
   */
  readonly firingScope: string;

  /**
   * Dispatch execution duration in milliseconds.
   */
  readonly durationMs: number;

  /**
   * ISO-8601 timestamp when dispatch completed.
   */
  readonly timestampIso: string;
};

/**
 * Snapshot of an active or recently disposed `ContainerScope` in the instrumented hierarchy.
 */
export type RuntimeScopeSnapshot = {
  /**
   * Unique monotonic scope identifier (`'scope-1'`, `'scope-2'`).
   */
  readonly scopeId: string;

  /**
   * CDI scope name (`'singleton'`, `'request'`, `'tenant'`, etc.).
   */
  readonly scopeName: string;

  /**
   * Parent scope identifier when created via `createChildScope` / `runScope`.
   */
  readonly parentScopeId?: string;

  /**
   * Whether `dispose()` has completed on this scope.
   */
  readonly disposed: boolean;

  /**
   * ISO-8601 creation timestamp.
   */
  readonly createdAtIso: string;

  /**
   * Elapsed lifetime in milliseconds (until disposal or current snapshot time).
   */
  readonly ageMs: number;

  /**
   * Sanitized labels of warm bean instances currently cached in this scope.
   */
  readonly warmBeans: readonly string[];

  /**
   * Count of `@Dependent` instances created in this scope that have not yet been destroyed via `destroyInstance` or `dispose`.
   */
  readonly liveDependentInstances: number;

  /**
   * Cumulative `@PostConstruct` (`init()`) execution time in milliseconds on this scope.
   */
  readonly initDurationMs: number;

  /**
   * Dynamically registered runtime plugin contracts (`contractName` + optional `@qualifier`) on this scope.
   */
  readonly registeredPlugins: readonly string[];

  /**
   * External dependency property keys visible on this scope (`undefined` when redacted in `'production'` mode).
   */
  readonly externalKeys?: readonly string[];
};

/**
 * Potential memory or lifecycle retention findings surfaced by `ContainerRuntimeProbe`.
 */
export type RuntimeLeakReport = {
  /**
   * Active child scopes exceeding `longLivedChildScopeThresholdMs` without disposal.
   */
  readonly longLivedChildScopes: readonly {
    /**
     * Monotonic scope identifier.
     */
    readonly scopeId: string;

    /**
     * Child scope name (`'request'`).
     */
    readonly scopeName: string;

    /**
     * Current open duration in milliseconds.
     */
    readonly ageMs: number;
  }[];

  /**
   * Total undisposed `@Dependent` instances across active scopes.
   */
  readonly totalLiveDependentInstances: number;
};

/**
 * Read-only telemetry snapshot returned by `ContainerRuntimeProbe.snapshot()` and MCP `cdi_runtime_inspect`.
 */
export type RuntimeContainerSnapshot = {
  /**
   * Diagnostic container label.
   */
  readonly containerName: string;

  /**
   * Active operating mode (`'disabled'`, `'dev'`, or `'production'`).
   */
  readonly mode: CdiMcpRuntimeMode;

  /**
   * True when `'production'` mode redaction is active (`externalKeys` omitted, payloads stripped).
   */
  readonly externalsRedacted: boolean;

  /**
   * Active scopes currently open in the hierarchy.
   */
  readonly activeScopes: readonly RuntimeScopeSnapshot[];

  /**
   * Bounded history of recently disposed child scopes.
   */
  readonly recentlyDisposedScopes: readonly RuntimeScopeSnapshot[];

  /**
   * Per-token cold instantiation and cache-hit metrics sorted by descending cold latency.
   */
  readonly beanMetrics: readonly RuntimeBeanResolutionMetric[];

  /**
   * Bounded ring buffer of recent `EventEmitter` dispatches.
   */
  readonly recentEvents: readonly RuntimeEventTraceEntry[];

  /**
   * Live `@Dependent` instance and stuck child-scope leak diagnostics.
   */
  readonly leakReport: RuntimeLeakReport;
};

/**
 * Input specification for an in-memory, non-mutating refactoring simulation (`cdi_simulate_refactoring`).
 */
export type RefactoringSimulationInput = {
  /**
   * Class names to virtually mark `@Lazy()` during simulation.
   */
  readonly markLazy?: readonly string[];

  /**
   * Class names to virtually exclude via `@Vetoed()` during simulation.
   */
  readonly vetoBeans?: readonly string[];

  /**
   * Optional hypothetical `@ContainerRoot` slice (`sliceRoots`) to measure reachable subgraph size.
   */
  readonly sliceRoots?: readonly string[];
};

/**
 * Result of running `InMemoryRefactoringSimulator.simulate(...)`.
 */
export type RefactoringSimulationResult = {
  /**
   * Whether the simulated graph validated cleanly (`false` when a CDI invariant such as `EAGER_DEPENDENCY_ON_LAZY_BEAN` failed).
   */
  readonly valid: boolean;

  /**
   * Structured deployment violation when `valid === false` (for example telling the LLM which consumer must switch to `AsyncProvider<T>`).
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
     * Root-relative `file:line` location when anchored to an AST node.
     */
    readonly source?: string;
  };

  /**
   * Baseline vs. simulated graph metrics when `valid === true`.
   */
  readonly comparison?: {
    /**
     * Synchronous boot-graph bean count before simulation.
     */
    readonly baselineEagerBeanCount: number;

    /**
     * Synchronous boot-graph bean count after simulation.
     */
    readonly simulatedEagerBeanCount: number;

    /**
     * Beans newly isolated into async `resolve*Async` chunks (`asyncOnly === true`).
     */
    readonly newlyIsolatedAsyncBeans: readonly string[];

    /**
     * Reachable bean names inside the hypothetical `sliceRoots` slice when requested.
     */
    readonly simulatedSliceBeans?: readonly string[];
  };
};

/**
 * Primitive JSON scalar value used in MCP JSON-RPC 2.0 envelopes and schemas.
 */
export type JsonPrimitive = string | number | boolean | null;

/**
 * Recursive JSON value used in MCP JSON-RPC 2.0 envelopes and schemas.
 */
export type JsonValue = JsonPrimitive | readonly JsonValue[] | JsonObject;

/**
 * Strongly-typed JSON object dictionary used in MCP JSON-RPC 2.0 parameters, results, and tool schemas.
 */
export type JsonObject = {
  readonly [key: string]: JsonValue | undefined;
};

/**
 * JSON-RPC 2.0 request or notification envelope consumed by `CdiMcpServer`.
 */
export type JsonRpcRequest = {
  /**
   * Protocol version (`'2.0'`).
   */
  readonly jsonrpc: '2.0';

  /**
   * Request correlation identifier (omitted on notifications).
   */
  readonly id?: string | number | null;

  /**
   * Method name (`'initialize'`, `'ping'`, `'tools/list'`, `'tools/call'`, etc.).
   */
  readonly method: string;

  /**
   * Optional structured method parameters.
   */
  readonly params?: JsonObject;
};

/**
 * JSON-RPC 2.0 error payload.
 */
export type JsonRpcErrorObject = {
  /**
   * Standard JSON-RPC 2.0 numeric error code.
   */
  readonly code: number;

  /**
   * Safe diagnostic message.
   */
  readonly message: string;
};

/**
 * JSON-RPC 2.0 response envelope emitted by `CdiMcpServer`.
 */
export type JsonRpcResponse = {
  /**
   * Protocol version (`'2.0'`).
   */
  readonly jsonrpc: '2.0';

  /**
   * Request correlation identifier.
   */
  readonly id: string | number | null;

  /**
   * Successful method result payload.
   */
  readonly result?: JsonValue;

  /**
   * Error payload when method execution or validation fails.
   */
  readonly error?: JsonRpcErrorObject;
};

/**
 * Model Context Protocol tool schema entry returned by `tools/list`.
 */
export type McpToolDefinition = {
  /**
   * Tool identifier (`'cdi_get_overview'`, `'cdi_explain_binding'`, etc.).
   */
  readonly name: string;

  /**
   * Concise LLM-facing tool description.
   */
  readonly description: string;

  /**
   * JSON Schema object describing allowed tool arguments.
   */
  readonly inputSchema: {
    /**
     * Root JSON Schema type (`'object'`).
     */
    readonly type: 'object';
    /**
     * Named argument property schemas.
     */
    readonly properties: Readonly<Record<string, JsonObject>>;
    /**
     * Required property names.
     */
    readonly required?: readonly string[];
    /**
     * Whether undeclared properties are permitted (`false` for strict validation).
     */
    readonly additionalProperties?: boolean;
  };
};

/**
 * Model Context Protocol `tools/call` result envelope.
 */
export type McpCallToolResult = {
  /**
   * Text content blocks returned to the calling LLM agent.
   */
  readonly content: readonly {
    /**
     * Content block discriminator (`'text'`).
     */
    readonly type: 'text';
    /**
     * Serialized JSON or diagnostic text payload.
     */
    readonly text: string;
  }[];

  /**
   * True when tool execution encountered a domain or validation error.
   */
  readonly isError?: boolean;
};

/**
 * Options passed to `createMcpPluginConfig` when generating `mcp_config.json` / `.mcp.json` manifests.
 */
export type McpPluginConfigOptions = {
  /**
   * Globally namespaced MCP server key (defaults to `'sateen-mcp'` to prevent collisions across installed agent plugins).
   */
  readonly serverName?: string;

  /**
   * Executable command used to launch the stdio server (defaults to `'npx'`).
   */
  readonly command?: string;

  /**
   * Whether to append `'--allow-workspace-roots'` so a single plugin-launched MCP process can inspect active workspaces via `projectDir` (defaults to `true`).
   */
  readonly allowWorkspaceRoots?: boolean;

  /**
   * Optional explicit `--root <dir>` argument appended to the server startup flags.
   */
  readonly rootDir?: string;

  /**
   * Optional explicit `--socket <path>` argument appended to the server startup flags.
   */
  readonly socketPath?: string;

  /**
   * Optional environment variables injected into the spawned MCP process.
   */
  readonly env?: Readonly<Record<string, string>>;
};

/**
 * Stdio process launch entry inside an `mcp_config.json` or `.mcp.json` file.
 */
export type McpServerProcessEntry = {
  /**
   * Executable command (`'npx'`, `'sateen-mcp'`, etc.).
   */
  readonly command: string;

  /**
   * Command-line arguments passed to `command`.
   */
  readonly args: readonly string[];

  /**
   * Optional environment variables injected into the MCP server process.
   */
  readonly env?: Readonly<Record<string, string>>;
};

/**
 * Standard `mcp_config.json` / `.mcp.json` manifest consumed by Antigravity `.plugin` bundles, Claude Code, and Cursor.
 */
export type McpPluginConfigManifest = {
  /**
   * Map of globally unique MCP server identifiers to process launch configurations.
   */
  readonly mcpServers: Readonly<Record<string, McpServerProcessEntry>>;
};
