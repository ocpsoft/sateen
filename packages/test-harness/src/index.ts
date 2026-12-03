/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CdiContract,
  CdiDeploymentError,
  ConcreteConstructor,
  Constructable,
  ContainerScope,
  DiscoveryMode,
  PluginContract,
  QualifierFilter,
  RuntimePluginRegistration,
  StartupExecutionMode,
  StartupRunFilter,
  UnannotatedScope
} from '@sateen/cdi';
import type {
  CdiExtension,
  ServiceProviderDescriptor,
  TypeResolutionMode,
  ValidatedBeanGraph
} from '@sateen/cdi/codegen';
import {
  getCurrentTestDeployment,
  isTestDeploymentBuilder,
  resolveTestTypeContract,
  setupTestDeployment,
  type TestDeploymentConfig,
  type TestDeploymentSetupHandle,
  type TestDeploymentSetupInput,
  type TestDeploymentSetupOptions
} from './ambient-test-deployment';
import type { EventRecorder } from './event-recorder';
import type { ExpectedDeploymentFailure } from './failure-expectation';
import type { RuntimeBeanLoader } from './module-loader';
import { DefaultTestDeploymentBuilder, HARNESS_SOURCE_DIR } from './test-deployment-builder';
import type { ResolvedTokenMap, TokenMap } from './token-resolution';
import { detectCallerTestFile, type WorkspaceIndexStrategy } from './workspace-index';

/**
 * Reusable subsystem preset function that configures classes, SPI packages, alternatives, or externals on a {@link TestDeploymentBuilder}.
 */
export type TestDeploymentSlice = (builder: TestDeploymentBuilder) => void;

/**
 * Configuration options when creating a new {@link TestDeploymentBuilder}.
 */
export interface TestDeploymentOptions {
  /**
   * Optional root directory boundary for resolving project source files (auto-detected from caller `tsconfig.json` when omitted).
   */
  readonly rootDir?: string;

  /**
   * Optional explicit path of the calling `.test.ts` file (auto-detected from stack trace when omitted).
   */
  readonly callerFile?: string;

  /**
   * Additional source directories to scan when fallback or eager indexing is used.
   */
  readonly scanDirs?: readonly string[];

  /**
   * Optional path to `tsconfig.json` (relative to `rootDir` or inside `rootDir`) used to resolve `paths` aliases and `TypeChecker` options.
   */
  readonly tsconfig?: string;

  /**
   * Workspace file indexing strategy (`'demand'` by default so unrelated files are never parsed on cold startup, or `'eager'` to scan `scanDirs` upfront).
   */
  readonly indexStrategy?: WorkspaceIndexStrategy;

  /**
   * Optional custom {@link RuntimeBeanLoader} used to load unpassed or `@Lazy()` beans across ESM and CommonJS test VMs.
   */
  readonly loader?: RuntimeBeanLoader;

  /**
   * Bean discovery policy inside the test deployment (defaults to `'all'` so unannotated test doubles satisfy interfaces without decorators).
   */
  readonly discoveryMode?: DiscoveryMode;

  /**
   * Default scope assigned to unannotated classes in the deployment (defaults to `'dependent'`).
   */
  readonly defaultUnannotatedScope?: UnannotatedScope;

  /**
   * Type resolution policy used when building the deployment dependency graph (defaults to `'hybrid'`).
   */
  readonly typeResolution?: TypeResolutionMode;

  /**
   * `@Startup()` phase execution policy applied during {@link TestDeploymentBuilder.boot} (defaults to `'blocking'` so unit tests deterministically await blocking startup tasks without firing background or idle timers unless opted in).
   */
  readonly startupMode?: StartupExecutionMode;

  /**
   * Compile-time IDE diagnostic flag controlling whether unused `.addClasses(...)`, `.addAlternatives(...)`, or `.bindExternal(...)` bindings surface `[CDI:UNUSED_TEST_DEPLOYMENT_BINDING]` warnings (`true` by default; set `false` or call {@link TestDeploymentBuilder.allowUnusedBindings} to silence).
   */
  readonly warnUnusedBindings?: boolean;
}

/**
 * Scoped view created by {@link TestDeployment.beginScope} for testing custom contextual scopes (`'request'`, `'tenant'`, etc.).
 */
export interface ScopedTestContext extends AsyncDisposable {
  /**
   * Underlying contextual {@link ContainerScope} backing this child test context.
   */
  readonly scope?: ContainerScope<Record<string, unknown>, Record<string, never>>;

  /**
   * Resolves a managed bean or {@link CdiContract} within this child contextual scope.
   *
   * @param target - Class constructor or {@link CdiContract} token to resolve.
   * @param qualifier - Optional `@Named` or structured qualifier override.
   */
  get<InstanceType>(
    target: Constructable<InstanceType> | CdiContract<InstanceType>,
    qualifier?: QualifierFilter
  ): InstanceType;

  /**
   * Resolves a map of named class constructors or {@link CdiContract} tokens within this child contextual scope into a strongly typed object.
   *
   * @typeParam MapType - Record mapping fixture keys to {@link TestToken} entries.
   * @param tokens - Object mapping property keys to class constructors or {@link CdiContract} tokens.
   */
  resolve<MapType extends TokenMap>(tokens: MapType): ResolvedTokenMap<MapType>;

  /**
   * Asynchronously resolves a `@Lazy()` or regular managed bean or {@link CdiContract} within this child scope.
   *
   * @param target - Class constructor or {@link CdiContract} token to resolve.
   * @param qualifier - Optional `@Named` or structured qualifier override.
   */
  getAsync<InstanceType>(
    target: Constructable<InstanceType> | CdiContract<InstanceType>,
    qualifier?: QualifierFilter
  ): Promise<InstanceType>;

  /**
   * Resolves a managed bean or interface binding (including parameterized names like `'Repository<User>'`) within this child scope.
   */
  getByName<InstanceType>(typeName: string, qualifier?: QualifierFilter): InstanceType;

  /**
   * Asynchronously resolves a `@Lazy()` or regular bean/interface binding by name within this child scope.
   */
  getByNameAsync<InstanceType>(typeName: string, qualifier?: QualifierFilter): Promise<InstanceType>;

  /**
   * Dynamically loads, initializes (`@PostConstruct`), and registers a runtime plugin inside this child contextual scope.
   */
  registerPlugin<PluginType extends object>(
    contract: PluginContract<PluginType> | string,
    registration: RuntimePluginRegistration<PluginType, ContainerScope<Record<string, unknown>, Record<string, never>>>
  ): Promise<PluginType>;

  /**
   * Returns all dynamically registered runtime plugins matching `contract` (and optional `qualifier`) visible in this child scope.
   */
  getPlugins<PluginType>(
    contract: PluginContract<PluginType> | string,
    qualifier?: QualifierFilter
  ): readonly PluginType[];

  /**
   * Starts a nested child contextual scope (for example `'route'` inside `'session'`) inheriting this scope's instances and externals.
   */
  beginScope(scopeName: string, externals?: Readonly<Record<string, unknown>>): ScopedTestContext;

  /**
   * Creates a nested child contextual scope, binds it as the active ambient scope, awaits `callback`, and disposes it automatically.
   */
  runScope<ResultType>(
    scopeName: string,
    callback: (scope: ScopedTestContext) => Promise<ResultType> | ResultType
  ): Promise<ResultType>;

  /**
   * Creates a nested child contextual scope with `externals`, binds it as the active ambient scope, awaits `callback`, and disposes it automatically.
   */
  runScope<ResultType>(
    scopeName: string,
    externals: Readonly<Record<string, unknown>> | undefined,
    callback: (scope: ScopedTestContext) => Promise<ResultType> | ResultType
  ): Promise<ResultType>;

  /**
   * Deterministically executes and awaits `@Startup()` tasks targeting this child contextual scope matching optional `filter`.
   *
   * @param filter - Optional phase and/or bean name filter.
   */
  runStartupTasks(filter?: StartupRunFilter): Promise<void>;

  /**
   * Disposes all beans owned by this child contextual scope in reverse instantiation order.
   */
  dispose(): Promise<void>;
}

/**
 * Runtime open-generic class constructor metadata attached to {@link TestDeployment.erasedGenericTokens} so host DI bridges (`provideTestDeployment`) report `[CDI:GENERIC_TOKEN_ERASED]` if `<Type>` was stripped at compile time.
 */
export type ErasedGenericRuntimeToken = {
  /**
   * Loaded JavaScript constructor of the open generic bean class.
   */
  readonly token: Constructable<unknown>;

  /**
   * Declared TypeScript class identifier (`'MongoRepository'`).
   */
  readonly name: string;

  /**
   * Ordered generic type parameter names declared on the class (`['EntityType']`).
   */
  readonly typeParameters: readonly string[];
};

/**
 * Live, validated in-container test deployment returned by {@link TestDeploymentBuilder.boot}.
 *
 * Implements `AsyncDisposable` for `await using deployment = await TestDeployment.create()...boot()`.
 */
export interface TestDeployment extends AsyncDisposable {
  /**
   * Underlying validated static dependency graph used to wire this deployment.
   */
  readonly graph: ValidatedBeanGraph;

  /**
   * Underlying root {@link ContainerScope} backing this deployment.
   */
  readonly scope?: ContainerScope<Record<string, unknown>, Record<string, never>>;

  /**
   * Synchronous runtime tokens (`CdiContract<T>`, `abstract class` constructors, and concrete bean constructors) loaded during {@link TestDeploymentBuilder.boot} for host DI framework integration (`provideTestDeployment`).
   */
  readonly runtimeTokens?: readonly (Constructable<unknown> | CdiContract<unknown>)[];

  /**
   * Open generic bean constructors loaded in this deployment, used by `provideTestDeployment` to surface `[CDI:GENERIC_TOKEN_ERASED]` diagnostics when type arguments were erased.
   */
  readonly erasedGenericTokens?: readonly ErasedGenericRuntimeToken[];

  /**
   * Resolves a managed bean or interface binding by its concrete/abstract class constructor or {@link CdiContract} token.
   *
   * @param target - Class constructor or {@link CdiContract} token (`defineContract<T>(...)`) to resolve.
   * @param qualifier - Optional `@Named` or structured qualifier overriding any default contract qualifier.
   */
  get<InstanceType>(
    target: Constructable<InstanceType> | CdiContract<InstanceType>,
    qualifier?: QualifierFilter
  ): InstanceType;

  /**
   * Resolves a map of named class constructors or {@link CdiContract} tokens into a strongly typed object via {@link get}.
   *
   * @typeParam MapType - Record mapping fixture keys to {@link TestToken} entries.
   * @param tokens - Object mapping property keys to class constructors or {@link CdiContract} tokens.
   */
  resolve<MapType extends TokenMap>(tokens: MapType): ResolvedTokenMap<MapType>;

  /**
   * Asynchronously resolves a `@Lazy()` or regular managed bean or interface binding by its class constructor or {@link CdiContract} token.
   *
   * @param target - Class constructor or {@link CdiContract} token (`defineContract<T>(...)`) to resolve.
   * @param qualifier - Optional `@Named` or structured qualifier overriding any default contract qualifier.
   */
  getAsync<InstanceType>(
    target: Constructable<InstanceType> | CdiContract<InstanceType>,
    qualifier?: QualifierFilter
  ): Promise<InstanceType>;

  /**
   * Resolves an interface or class binding by its TypeScript declaration or parameterized name (`'PaymentGateway'`, `'Repository<User>'`).
   *
   * @param typeName - Interface, class, or parameterized type identifier.
   * @param qualifier - Optional `@Named` or structured qualifier.
   */
  getByName<InstanceType>(typeName: string, qualifier?: QualifierFilter): InstanceType;

  /**
   * Asynchronously resolves a `@Lazy()` or regular interface/class binding by its TypeScript declaration or parameterized name.
   *
   * @param typeName - Interface, class, or parameterized type identifier.
   * @param qualifier - Optional `@Named` or structured qualifier.
   */
  getByNameAsync<InstanceType>(typeName: string, qualifier?: QualifierFilter): Promise<InstanceType>;

  /**
   * Resolves all active beans assignable to the specified interface or parameterized type name in `@Priority` order.
   *
   * @param typeName - Interface, base class, or parameterized type identifier (such as `'Validator<Order>'`).
   * @param qualifier - Optional `@Named` or structured qualifier filter.
   */
  getAllByName<InstanceType>(typeName: string, qualifier?: QualifierFilter): readonly InstanceType[];

  /**
   * Dynamically loads, initializes (`@PostConstruct`), and registers a runtime plugin into `Instance<T>` and multi-binding channels
   * on this deployment's root scope, tying `@PreDestroy` / `onDestroy` teardown to `deployment.dispose()`.
   *
   * @param contract - Typed {@link PluginContract} token (`definePluginContract<T>('...')`) or canonical interface name.
   * @param registration - Plugin class, factory, or pre-built instance registration options.
   */
  registerPlugin<PluginType extends object>(
    contract: PluginContract<PluginType> | string,
    registration: RuntimePluginRegistration<PluginType, ContainerScope<Record<string, unknown>, Record<string, never>>>
  ): Promise<PluginType>;

  /**
   * Returns all dynamically registered runtime plugins matching `contract` (and optional `qualifier`) on this deployment's root scope.
   *
   * @param contract - Typed {@link PluginContract} token or canonical interface name.
   * @param qualifier - Optional `@Named` or structured qualifier filter.
   */
  getPlugins<PluginType>(
    contract: PluginContract<PluginType> | string,
    qualifier?: QualifierFilter
  ): readonly PluginType[];

  /**
   * Starts an isolated child contextual scope (such as `'request'` or `'job'`) backed by this deployment's singletons.
   *
   * @param scopeName - Custom scope identifier matching `@Scoped(scopeName)` or `defineScope(scopeName)`.
   * @param externals - Optional contextual external values merged for this child scope.
   */
  beginScope(scopeName: string, externals?: Readonly<Record<string, unknown>>): ScopedTestContext;

  /**
   * Creates an isolated child contextual scope, binds it as the active ambient scope (`runInScope`), awaits `callback`,
   * and disposes the child scope automatically when `callback` settles.
   *
   * @param scopeName - Custom scope identifier (such as `'request'`).
   * @param callback - Synchronous or asynchronous callback executed inside the child scope.
   */
  runScope<ResultType>(
    scopeName: string,
    callback: (scope: ScopedTestContext) => Promise<ResultType> | ResultType
  ): Promise<ResultType>;

  /**
   * Creates an isolated child contextual scope with `externals`, binds it as the active ambient scope (`runInScope`),
   * awaits `callback`, and disposes the child scope automatically when `callback` settles.
   *
   * @param scopeName - Custom scope identifier (such as `'request'`).
   * @param externals - Contextual external values merged for this child scope.
   * @param callback - Synchronous or asynchronous callback executed inside the child scope.
   */
  runScope<ResultType>(
    scopeName: string,
    externals: Readonly<Record<string, unknown>> | undefined,
    callback: (scope: ScopedTestContext) => Promise<ResultType> | ResultType
  ): Promise<ResultType>;

  /**
   * Fires a synchronous typed event to all `@Observes()` listeners matching `eventTypeName` (including `'EntitySaved<User>'`).
   */
  fireEvent<PayloadType>(eventTypeName: string, payload: PayloadType): void;

  /**
   * Fires an asynchronous typed event to all `@Observes()` listeners matching `eventTypeName` and awaits completion.
   */
  fireEventAsync<PayloadType>(eventTypeName: string, payload: PayloadType): Promise<void>;

  /**
   * Attaches a deterministic {@link EventRecorder} capturing both synchronous and asynchronous events on `eventTypeOrClass`
   * (fired via {@link fireEvent}, {@link fireEventAsync}, or injected `EventEmitter<PayloadType>` beans) and automatically stops on {@link dispose}.
   *
   * @typeParam PayloadType - Event payload type captured by the recorder.
   * @param eventTypeOrClass - Event class constructor or canonical event type name (such as `'EntitySaved<User>'`).
   */
  recordEvents<PayloadType>(eventTypeOrClass: string | Constructable<PayloadType>): EventRecorder<PayloadType>;

  /**
   * Deterministically executes and awaits `@Startup()` tasks registered on this deployment's root scope matching optional `filter` (including `'background'`, `'idle'`, custom `@MapKey` phases, or `onEvent` tasks when `filter.beanName` is specified).
   *
   * @param filter - Optional phase and/or bean name filter.
   */
  runStartupTasks(filter?: StartupRunFilter): Promise<void>;

  /**
   * Disposes all container instances and runs `@PreDestroy` hooks in strict reverse instantiation order.
   */
  dispose(): Promise<void>;
}

/**
 * Fluent micro-deployment builder for assembling isolated in-container CDI test environments.
 */
export interface TestDeploymentBuilder {
  /**
   * Applies one or more reusable {@link TestDeploymentSlice} subsystem presets to this deployment in order.
   *
   * @param slices - Composable slice functions configuring classes, SPI packages, alternatives, or externals.
   */
  apply(...slices: readonly TestDeploymentSlice[]): TestDeploymentBuilder;

  /**
   * Adds one or more real bean classes, abstract `@AssistedFactory` classes, `CdiContract` tokens, open generic templates, interceptors, decorators, or test doubles to the test deployment.
   */
  addClasses(...items: readonly (Constructable<unknown> | CdiContract<unknown>)[]): TestDeploymentBuilder;

  /**
   * Adds one or more bean classes or {@link CdiContract} tokens to the deployment and eagerly instantiates/resolves them during {@link boot} (even when `defaultUnannotatedScope === 'dependent'`).
   *
   * @param items - Root bean constructors or `CdiContract` tokens to instantiate on deployment boot.
   */
  addRoots(...items: readonly (Constructable<unknown> | CdiContract<unknown>)[]): TestDeploymentBuilder;

  /**
   * Adds one or more test-double classes as high-priority `@Alternative` overrides (no decorators required on the test double).
   */
  addAlternatives(...classes: readonly ConcreteConstructor[]): TestDeploymentBuilder;

  /**
   * Loads one or more pre-built `cdi-spi.json` manifests by installed npm package name or explicit manifest/directory path.
   *
   * @param packagesOrPaths - Package names (`'@acme/stripe-plugin'`) or filesystem paths to `cdi-spi.json` / plugin directories.
   */
  addSpiPackages(...packagesOrPaths: readonly string[]): TestDeploymentBuilder;

  /**
   * Registers one or more declarative {@link ServiceProviderDescriptor} bindings for unannotated third-party or local classes.
   *
   * @param descriptors - Service provider binding descriptors.
   */
  addServiceProviders(...descriptors: readonly ServiceProviderDescriptor[]): TestDeploymentBuilder;

  /**
   * Registers one or more build-compatible {@link CdiExtension} plugins (`discovery`, `enhancement`, `validation`) for this deployment.
   *
   * @param extensions - Build-compatible extensions to execute during deployment compilation.
   */
  addExtensions(...extensions: readonly CdiExtension[]): TestDeploymentBuilder;

  /**
   * Binds a named external dependency value (matching a property on an `extends CdiExternals` or `CdiScopeExternals` interface or explicit config).
   *
   * @param propertyName - External property key.
   * @param value - Runtime value injected into consumers.
   * @param options - Optional explicit `typeName`, `qualifier`, and `scope` when configuring programmatic or child-scope externals.
   */
  bindExternal(
    propertyName: string,
    value: unknown,
    options?: { readonly typeName?: string; readonly qualifier?: QualifierFilter; readonly scope?: string }
  ): TestDeploymentBuilder;

  /**
   * Binds multiple external dependency values at once.
   */
  bindExternals(values: Readonly<Record<string, unknown>>): TestDeploymentBuilder;

  /**
   * Activates one or more environment profile names (`@Profile(...)`) for this deployment.
   *
   * @param profiles - Active profile names (such as `'test'`, `'dev'`, or `'prod'`).
   */
  withProfiles(...profiles: readonly string[]): TestDeploymentBuilder;

  /**
   * Overrides the bean discovery mode for this deployment.
   */
  withDiscoveryMode(mode: DiscoveryMode): TestDeploymentBuilder;

  /**
   * Overrides the default scope assigned to unannotated classes in this deployment.
   */
  withDefaultUnannotatedScope(scope: UnannotatedScope): TestDeploymentBuilder;

  /**
   * Overrides the type resolution mode (`'syntactic'`, `'hybrid'`, or `'typechecker'`) for this deployment.
   */
  withTypeResolution(mode: TypeResolutionMode): TestDeploymentBuilder;

  /**
   * Overrides the `@Startup()` phase execution mode (`'blocking'`, `'all'`, or `'none'`) applied during {@link boot}.
   *
   * @param mode - Startup execution policy (`'blocking'` by default).
   */
  withStartupMode(mode: StartupExecutionMode): TestDeploymentBuilder;

  /**
   * Silences IDE `[CDI:UNUSED_TEST_DEPLOYMENT_BINDING]` warnings for intentionally unreferenced bindings in this deployment.
   */
  allowUnusedBindings(): TestDeploymentBuilder;

  /**
   * Runs static CDI dependency graph validation without instantiating any beans.
   */
  validate(): ValidatedBeanGraph;

  /**
   * Returns a cloned builder with additional declarative {@link TestDeploymentConfig} options or a {@link TestDeploymentSlice} layered on top without mutating this builder.
   *
   * @param configOrSlice - Additional classes, alternatives, externals, profiles, or reusable slice preset.
   */
  extend(configOrSlice: TestDeploymentConfig | TestDeploymentSlice): TestDeploymentBuilder;

  /**
   * Registers per-test `beforeEach` / `afterEach` lifecycle hooks for this builder inside the enclosing test file or `describe(...)` block,
   * automatically booting a fresh deployment per test, binding ambient `inject(...)`, and disposing after each test.
   *
   * @param options - Optional nesting isolation (`{ isolate: true }`) and explicit runner lifecycle hooks.
   */
  setup(options?: TestDeploymentSetupOptions): TestDeploymentSetupHandle;

  /**
   * Validates the deployment, instantiates non-lazy singletons, runs `@PostConstruct` hooks in topological order, activates ambient `inject(...)`, and returns the live {@link TestDeployment}.
   */
  boot(): Promise<TestDeployment>;

  /**
   * Validates and boots the deployment expecting it to fail with a {@link CdiDeploymentError} matching `expected`
   * (by symbolic `CdiDeploymentErrorCode` string, numeric `CDI_DIAGNOSTIC_CODES` code, or an array of either).
   *
   * Returns the matched {@link CdiDeploymentError}. If boot unexpectedly succeeds, disposes the deployment and throws an `Error`.
   *
   * @param expected - Expected symbolic or numeric diagnostic code(s).
   */
  expectFailure(expected: ExpectedDeploymentFailure): Promise<CdiDeploymentError>;
}

/**
 * Entry point for assembling isolated, boilerplate-free in-container micro-deployments in Vitest, Jest, or Node tests.
 */
export const TestDeployment = {
  /**
   * Creates a new fluent {@link TestDeploymentBuilder} optionally pre-populated from a declarative {@link TestDeploymentConfig}.
   *
   * @param config - Optional workspace root, scan directories, discovery mode, startup configuration, and declarative classes/alternatives/externals.
   */
  create(config?: TestDeploymentConfig): TestDeploymentBuilder {
    return new DefaultTestDeploymentBuilder(config ?? {}, HARNESS_SOURCE_DIR);
  },

  /**
   * Immediately boots a {@link TestDeployment} from a declarative {@link TestDeploymentConfig} or existing {@link TestDeploymentBuilder},
   * activating ambient `inject(...)` until disposed (ideal with `await using deployment = await TestDeployment.boot({ ... })`).
   *
   * @param configOrBuilder - Declarative deployment configuration or pre-configured builder.
   */
  boot(configOrBuilder: TestDeploymentConfig | TestDeploymentBuilder): Promise<TestDeployment> {
    if (isTestDeploymentBuilder(configOrBuilder)) {
      return configOrBuilder.boot();
    }
    return new DefaultTestDeploymentBuilder(configOrBuilder, HARNESS_SOURCE_DIR).boot();
  },

  /**
   * Registers per-test `beforeEach` / `afterEach` lifecycle hooks at the test file or `describe(...)` level,
   * booting a fresh isolated {@link TestDeployment} per test, layering nested `describe(...)` setups by default,
   * binding ambient `inject(...)`, and disposing automatically after each test.
   *
   * @param input - Declarative {@link TestDeploymentConfig}, fluent {@link TestDeploymentBuilder}, or factory returning one.
   * @param options - Optional `{ isolate: true }` opt-out and explicit `{ hooks: { beforeEach, afterEach } }` runner hooks.
   */
  setup(input: TestDeploymentSetupInput, options?: TestDeploymentSetupOptions): TestDeploymentSetupHandle {
    const capturedCallerFile = detectCallerTestFile(new Error().stack, HARNESS_SOURCE_DIR);
    return setupTestDeployment(
      input,
      config =>
        new DefaultTestDeploymentBuilder(
          {
            callerFile: capturedCallerFile,
            ...config
          },
          HARNESS_SOURCE_DIR
        ),
      options
    );
  },

  /**
   * Returns the active {@link TestDeployment} for the currently executing test case (set by {@link setup} or {@link boot}).
   */
  current(): TestDeployment {
    return getCurrentTestDeployment();
  },

  /**
   * Returns a cached {@link CdiContract} token representing a canonical TypeScript interface or parameterized generic type name.
   *
   * @param typeName - Canonical TypeScript interface or parameterized generic name (`'PaymentGateway'`, `'Repository<User>'`).
   */
  resolveTypeContract<TargetType>(typeName: string): CdiContract<TargetType> {
    return resolveTestTypeContract<TargetType>(typeName);
  }
};

export type {
  TestDeploymentConfig,
  TestDeploymentSetupHandle,
  TestDeploymentSetupInput,
  TestDeploymentSetupOptions,
  TestLifecycleHooks
} from './ambient-test-deployment';
export { resolveTestTypeContract } from './ambient-test-deployment';

export type { EventRecorder, EventWaitOptions } from './event-recorder';
export type { ExpectedDeploymentFailure, ExpectedDiagnosticCode } from './failure-expectation';
export { ImportGraphCrawler } from './import-graph-crawler';
export { CjsRequireImportStrategy, type RequireFunctionFactory } from './loaders/cjs-require-import-strategy';
export { type DynamicModuleImporter, EsmDynamicImportStrategy } from './loaders/esm-dynamic-import-strategy';
export type { ModuleImportStrategy } from './loaders/module-import-strategy';
export { NodeRuntimeBeanLoader, type RuntimeBeanLoader } from './module-loader';
export { DefaultTestDeploymentBuilder } from './test-deployment-builder';
export type { ResolvedTokenMap, ResolvedTokenType, TestToken, TokenMap } from './token-resolution';
export {
  detectCallerTestFile,
  detectNearestProjectRoot,
  TestWorkspaceIndex,
  type TestWorkspaceIndexOptions,
  type WorkspaceIndexStrategy
} from './workspace-index';
