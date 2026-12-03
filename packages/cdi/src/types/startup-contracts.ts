/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CdiContract } from '../runtime/contract-token';
import type { ContextualScopeHandle } from '../runtime/scope-context';
import type { ContainerScope } from '../scope';
import type { BeanScope, Constructable } from './injection-contracts';

/**
 * Built-in `@Startup()` lifecycle execution phases orchestrated by `@sateen/cdi`.
 *
 * - `'blocking'`: Synchronously or asynchronously awaited before container bootstrap completes.
 * - `'background'`: Cooperatively dispatched after bootstrap with bounded concurrency and optional delay.
 * - `'idle'`: Scheduled via `globalThis.requestIdleCallback` (or bounded timer fallback) after initial render/boot.
 */
export type BuiltInStartupPhase = 'blocking' | 'background' | 'idle';

/**
 * Execution policy controlling which `@Startup()` phases automatically dispatch when a container or test archive boots.
 *
 * - `'all'`: Runs `'blocking'` tasks during boot, registers `onEvent` observers, and dispatches `'background'`, `'idle'`, and custom phase tasks.
 * - `'blocking'`: Runs `'blocking'` tasks and registers `onEvent` observers during boot while deferring non-blocking phases until `runStartupTasks`.
 * - `'none'`: Skips automatic startup activation so callers can trigger phases manually via `runStartupTasks`.
 */
export type StartupExecutionMode = 'all' | 'blocking' | 'none';

/**
 * JSON-serializable option value types supported inside custom {@link defineStartup} specification shapes.
 */
export type StartupOptionValue =
  | string
  | number
  | boolean
  | null
  | readonly StartupOptionValue[]
  | { readonly [key: string]: StartupOptionValue | undefined };

/**
 * Homomorphic constraint verifying that every attribute declared on a custom `defineStartup` specification
 * `type` or `interface` resolves to a JSON-serializable {@link StartupOptionValue} (or `undefined` for optional attributes).
 *
 * @typeParam Spec - Structured custom startup options `type` or `interface` shape.
 */
export type StartupCustomSpecShape<Spec extends object = Readonly<Record<string, StartupOptionValue | undefined>>> = {
  readonly [Key in keyof Spec]: StartupOptionValue | undefined;
};

/**
 * Extracts the required (non-optional) property keys of a custom `defineStartup` specification shape `Spec`.
 *
 * @typeParam Spec - Custom startup specification object shape.
 */
export type StartupRequiredKeys<Spec extends object> = {
  [Key in keyof Spec]-?: Record<never, never> extends Pick<Spec, Key> ? never : Key;
}[keyof Spec];

/**
 * Configuration options accepted by `defineStartup<Spec>(phase, options)` when declaring a reusable custom phase decorator factory.
 *
 * @typeParam Spec - Structured custom startup options shape.
 */
export type DefineStartupOptions<Spec extends StartupCustomSpecShape<Spec>> = {
  /**
   * Default attribute values merged underneath call-site attributes.
   */
  readonly defaults?: Partial<Spec>;

  /**
   * Explicit opt-in allowing beans annotated with this custom startup decorator to remain in the synchronous initial bundle without `@Lazy()`.
   */
  readonly eagerBundle?: boolean;
};

/**
 * Configuration options accepted by `@Startup(options)` on managed classes and `@Produces()` members.
 */
export type StartupOptions = {
  /**
   * Execution phase (`'blocking'` by default; or `'background'`, `'idle'`, or a custom `@MapKey` phase name).
   */
  readonly phase?: BuiltInStartupPhase | (string & {});

  /**
   * Optional delay in milliseconds before activating (`'background'`, `'idle'`, or custom phases).
   */
  readonly delayMs?: number;

  /**
   * Optional maximum idle wait timeout in milliseconds passed to `requestIdleCallback` when `phase === 'idle'`.
   */
  readonly timeoutMs?: number;

  /**
   * Optional typed CDI event class, {@link CdiContract} token, or channel string whose emission triggers lazy activation via `ContainerScope.registerObserver`.
   */
  readonly onEvent?: Constructable<unknown> | CdiContract<unknown> | string;

  /**
   * Explicit opt-in allowing a non-blocking startup bean to remain in the synchronous initial bundle without `@Lazy()`.
   */
  readonly eagerBundle?: boolean;
};

/**
 * Normalized runtime metadata recorded on a bean class or `@Produces()` member by `@Startup(...)` or `defineStartup(...)`.
 */
export type StartupMetadataRecord = {
  /**
   * Resolved startup phase identifier (`'blocking'`, `'background'`, `'idle'`, or custom `@MapKey` phase name).
   */
  readonly phase: string;

  /**
   * Optional activation delay in milliseconds.
   */
  readonly delayMs?: number;

  /**
   * Optional maximum idle wait timeout in milliseconds when `phase === 'idle'`.
   */
  readonly timeoutMs?: number;

  /**
   * Optional raw event class, {@link CdiContract} token, or channel string configured via `StartupOptions.onEvent`.
   */
  readonly onEvent?: Constructable<unknown> | CdiContract<unknown> | string;

  /**
   * Canonical runtime event bus channel key derived from `onEvent`, when configured.
   */
  readonly onEventChannelKey?: string;

  /**
   * Explicit opt-in permitting deferred startup without `@Lazy()`.
   */
  readonly eagerBundle?: boolean;

  /**
   * Merged custom startup options object supplied via `defineStartup(...)` (empty frozen object for plain `@Startup(...)`).
   */
  readonly options: Readonly<Record<string, unknown>>;
};

/**
 * Bound startup activation descriptor passed to {@link StartupPhaseHandler.schedule} and {@link StartupErrorHandler.handleStartupError}.
 *
 * @typeParam OptionsType - Custom startup options payload shape associated with this phase.
 */
export interface StartupTask<OptionsType = Readonly<Record<string, unknown>>> {
  /**
   * Human-readable target bean identifier (`'SearchIndexWarmup'`).
   */
  readonly beanName: string;

  /**
   * Owning lifecycle scope identifier (`'singleton'`, `'session'`, `'route'`, etc.).
   */
  readonly scopeName: string;

  /**
   * Target startup phase identifier.
   */
  readonly phase: string;

  /**
   * Effective `@Priority` rank (higher executes earlier).
   */
  readonly priority: number;

  /**
   * Whether the underlying bean is marked `@Lazy()`.
   */
  readonly lazy: boolean;

  /**
   * Optional delay in milliseconds before activation.
   */
  readonly delayMs?: number;

  /**
   * Optional maximum idle callback wait timeout in milliseconds.
   */
  readonly timeoutMs?: number;

  /**
   * Optional canonical event channel key when triggered via `onEvent`.
   */
  readonly onEventChannelKey?: string;

  /**
   * Custom phase options payload merged from `defineStartup` defaults and decorator call-site arguments.
   */
  readonly options: OptionsType;

  /**
   * Instantiates (or returns the cached instance of) the target bean in the active scope and runs its `@PostConstruct` hooks.
   *
   * @returns Resolved bean instance promise.
   */
  activate(): Promise<unknown>;
}

/**
 * Execution and cancellation context supplied to custom {@link StartupPhaseHandler.schedule} implementations.
 */
export interface StartupPhaseContext {
  /**
   * Active {@link ContextualScopeHandle} owning the scheduled startup tasks.
   */
  readonly scope: ContextualScopeHandle;

  /**
   * Cancellation signal aborted automatically when the owning scope begins `dispose()`.
   */
  readonly signal: AbortSignal;

  /**
   * Routes a non-blocking startup failure to the container's {@link StartupErrorHandler} (when bound).
   *
   * @typeParam TaskOptions - Custom options shape carried by `task`.
   * @param task - Failed startup task descriptor.
   * @param error - Thrown or rejected error value.
   */
  reportError<TaskOptions = Readonly<Record<string, unknown>>>(task: StartupTask<TaskOptions>, error: unknown): void;
}

/**
 * Composable scheduler contract for custom `@Startup` phases bound via `@MapKey('myPhase')`.
 *
 * @typeParam OptionsType - Custom startup options payload shape declared via `defineStartup<OptionsType>('myPhase')`.
 */
export interface StartupPhaseHandler<OptionsType = Readonly<Record<string, unknown>>> {
  /**
   * Schedules `tasks` within `context`, honoring `context.signal` cancellation and routing failures through `context.reportError`.
   *
   * @param tasks - Priority-sorted startup tasks targeting this phase in `context.scope`.
   * @param context - Scope handle, cancellation `AbortSignal`, and error-reporting callback.
   */
  schedule(tasks: readonly StartupTask<OptionsType>[], context: StartupPhaseContext): Promise<void> | void;
}

/**
 * Optional managed bean contract invoked when a non-blocking (`'background'`, `'idle'`, `onEvent`, or custom phase) startup task fails.
 */
export interface StartupErrorHandler {
  /**
   * Handles an asynchronous rejection or exception raised while activating `task`.
   *
   * @param error - Thrown or rejected failure reason.
   * @param task - Startup task descriptor whose activation failed.
   */
  handleStartupError(error: unknown, task: StartupTask): void;
}

/**
 * Optional filter narrowing manual `runStartupTasks(filter)` / `runScopeStartupTasks(scope, filter)` execution.
 */
export type StartupRunFilter = {
  /**
   * Restrict execution to tasks targeting this phase name (`'blocking'`, `'background'`, `'idle'`, or a custom phase).
   */
  readonly phase?: string;

  /**
   * Restrict execution to the startup task with this `beanName` (including `onEvent` startup beans).
   */
  readonly beanName?: string;
};

/**
 * Static registration entry describing a single `@Startup()` or `defineStartup()` bean passed to `createStartupCoordinator`.
 */
export type StartupRegistrationDescriptor = {
  /**
   * Human-readable target bean identifier.
   */
  readonly beanName: string;

  /**
   * Owning lifecycle scope identifier (`'singleton'`, `'session'`, `'route'`, etc.).
   */
  readonly scopeName: BeanScope;

  /**
   * Target startup phase (`'blocking'`, `'background'`, `'idle'`, or a custom `@MapKey` phase name).
   */
  readonly phase: string;

  /**
   * Effective `@Priority` rank (higher executes earlier).
   */
  readonly priority: number;

  /**
   * Whether the target bean is marked `@Lazy()`.
   */
  readonly lazy: boolean;

  /**
   * Optional activation delay in milliseconds.
   */
  readonly delayMs?: number;

  /**
   * Optional maximum idle callback timeout in milliseconds when `phase === 'idle'`.
   */
  readonly timeoutMs?: number;

  /**
   * Optional canonical event bus channel key triggering lazy activation on first matching event.
   */
  readonly onEventChannelKey?: string;

  /**
   * Optional custom startup options object supplied via `defineStartup(...)`.
   */
  readonly options?: Readonly<Record<string, unknown>>;

  /**
   * Instantiates or resolves the target bean inside `scope`.
   *
   * @param scope - Active owning container scope.
   */
  readonly activate: (scope: ContainerScope<object, object>) => Promise<unknown> | unknown;
};

/**
 * Configuration passed to `createStartupCoordinator`.
 */
export type StartupCoordinatorConfig = {
  /**
   * Startup bean descriptors orchestrated by this coordinator.
   */
  readonly tasks: readonly StartupRegistrationDescriptor[];

  /**
   * Optional map of custom phase names to `@MapKey(phase)` {@link StartupPhaseHandler} resolver functions.
   */
  readonly phaseHandlers?: Readonly<
    Record<
      string,
      (scope: ContainerScope<object, object>) => StartupPhaseHandler<never> | Promise<StartupPhaseHandler<never>>
    >
  >;

  /**
   * Optional resolver returning the active {@link StartupErrorHandler} bean when bound in `scope`.
   */
  readonly resolveErrorHandler?: (
    scope: ContainerScope<object, object>
  ) => StartupErrorHandler | Promise<StartupErrorHandler | undefined> | undefined;

  /**
   * Optional fallback error observer invoked when a non-blocking startup task fails and no {@link StartupErrorHandler} is bound.
   */
  readonly onUnhandledError?: (error: unknown, task: StartupTask) => void;

  /**
   * Maximum concurrent `'background'` phase activations per scope (`2` by default).
   */
  readonly maxBackgroundConcurrency?: number;
};

/**
 * Execution options accepted by {@link StartupCoordinator.attachToScope}.
 */
export type AttachStartupOptions = {
  /**
   * Startup execution policy (`'all'` by default, `'blocking'`, or `'none'`).
   */
  readonly mode?: StartupExecutionMode;
};

/**
 * Scoped `@Startup()` lifecycle orchestrator managing `'blocking'`, `'background'`, `'idle'`, `onEvent`,
 * custom `@MapKey` phases, and child contextual scope startup hooks.
 */
export interface StartupCoordinator {
  /**
   * Attaches this coordinator to `rootScope` (and descendant child scopes) and executes phases permitted by `options.mode`.
   *
   * @param rootScope - Root container scope to attach and initialize.
   * @param options - Optional execution mode configuration.
   */
  attachToScope<ExternalsType extends object, OverridesType extends object>(
    rootScope: ContainerScope<ExternalsType, OverridesType>,
    options?: AttachStartupOptions
  ): Promise<void>;

  /**
   * Deterministically executes and awaits startup tasks matching `scope.scopeName` (and optional `filter`).
   *
   * @param scope - Target root or child container scope.
   * @param filter - Optional phase and/or bean name filter.
   */
  runStartupTasks<ExternalsType extends object, OverridesType extends object>(
    scope: ContainerScope<ExternalsType, OverridesType>,
    filter?: StartupRunFilter
  ): Promise<void>;
}
