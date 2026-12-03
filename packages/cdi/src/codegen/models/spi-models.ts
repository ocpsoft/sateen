/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CdiDeploymentErrorCode, CdiDiagnosticLocation } from '../../errors';
import type { BeanScope, MapKeyValue, QualifierFilter, QualifierRecord } from '../../types';
import type { ValidatedBeanGraph } from '../graph-builder';
import type {
  ModuleResolver,
  ParsedBoundInterceptorFactory,
  ParsedBoundQualifierFactory,
  ParsedClassInfo,
  ParsedConsumerInjection,
  ParsedContractToken,
  ParsedDependencyKind,
  ParsedExternalProperty,
  ParsedImportBinding,
  ParsedInterfaceInfo,
  ParsedReExport,
  ParsedSourceFile,
  ParsedStereotypeDefinition,
  ParsedTypeExpr
} from './ast-models';
import type {
  CdiAngularPluginConfig,
  CdiPluginConfigs,
  ExternalDependencyConfig,
  ImportExtensionMode
} from './config-models';

/**
 * Constructor dependency descriptor for unannotated external classes registered via {@link ServiceProviderDescriptor} or `cdi.services.json`.
 */
export type ServiceProviderDependencyDescriptor = {
  /**
   * Optional parameter identifier used in diagnostics and `InjectionPoint` metadata (defaults to `'arg0'`, `'arg1'`, ...).
   */
  readonly paramName?: string;

  /**
   * Target TypeScript type expression (`'PaymentHttpClient'`, `'Repository<User>'`, `'string'`).
   */
  readonly typeName: string;

  /**
   * Optional module path or package specifier exporting `typeName` (auto-matched from scanned workspace/SPI exports when omitted).
   */
  readonly from?: string;

  /**
   * Optional `@Named` string, structured {@link QualifierRecord}, or stacked qualifier array.
   */
  readonly qualifier?: QualifierFilter;

  /**
   * Optional wrapper mode (`'single'`, `'provider'`, `'asyncProvider'`, `'collection'`, `'event'`, or `'instance'`).
   */
  readonly kind?: Exclude<ParsedDependencyKind, 'delegate' | 'injectionPoint'>;

  /**
   * Whether the dependency is optional (`undefined` when unbound).
   */
  readonly optional?: boolean;
};

/**
 * Declarative `ServiceLoader` registration binding a local or third-party class into the CDI container (`cdi.services.json` or `CdiConfig.services`).
 */
export type ServiceProviderDescriptor = {
  /**
   * Exported class identifier (`'StripeSdkGateway'` or `'Billing.StripeSdkGateway'`).
   */
  readonly implementation: string;

  /**
   * Relative module path (`'./adapters/stripe'`) or npm package specifier (`'@vendor/stripe-sdk'`) exporting `implementation`.
   */
  readonly from: string;

  /**
   * Service interfaces or supertypes exposed by this provider (`['PaymentGateway']` or `[{ typeName: 'PaymentGateway', from: './contracts' }]`).
   */
  readonly provides?: readonly (
    | string
    | {
        /**
         * Interface or base class TypeScript type expression.
         */
        readonly typeName: string;

        /**
         * Optional module specifier exporting `typeName`.
         */
        readonly from?: string;
      }
  )[];

  /**
   * Lifecycle scope assigned to this provider (defaults to `'singleton'`).
   */
  readonly scope?: BeanScope;

  /**
   * Optional `@Named` string, structured {@link QualifierRecord}, or stacked qualifier array.
   */
  readonly qualifier?: QualifierFilter;

  /**
   * Optional `@MapKey` primitive key literal associating this provider with `ReadonlyMap<K, V>` multi-bindings.
   */
  readonly mapKey?: MapKeyValue;

  /**
   * Whether to mark this provider as `@Primary()`.
   */
  readonly primary?: boolean;

  /**
   * Whether to mark this provider as `@Alternative()`.
   */
  readonly alternative?: boolean;

  /**
   * Optional numeric `@Priority(n)` value.
   */
  readonly priority?: number;

  /**
   * Whether to mark this provider as `@Lazy()` for async dynamic `import(...)` code-splitting.
   */
  readonly lazy?: boolean;

  /**
   * Explicit constructor parameter bindings when `from` points to an external npm package without a `cdi-spi.json` manifest.
   */
  readonly dependencies?: readonly ServiceProviderDependencyDescriptor[];
};

/**
 * JSON-serializable representation of a flattened package `ParsedSourceFile` inside a {@link SpiManifest}.
 */
export type SerializedParsedSourceFile = {
  /**
   * Virtual `pkg://<packageName>` module identifier.
   */
  readonly filePath: string;

  /**
   * External package import bindings keyed by `[localName, binding]`.
   */
  readonly imports: readonly (readonly [string, ParsedImportBinding])[];

  /**
   * Declared symbol names in the package.
   */
  readonly localDeclarations: readonly string[];

  /**
   * Publicly exported symbol names in the package.
   */
  readonly localExports: readonly string[];

  /**
   * Local `export { internal as exported }` alias pairs `[exportedName, localTargetName]`.
   */
  readonly localExportAliases: readonly (readonly [string, string])[];

  /**
   * Exported pure-type (`interface` / `type`) symbol names.
   */
  readonly typeOnlyDeclarations: readonly string[];

  /**
   * Non-trivial `type` alias names recorded in this module.
   */
  readonly nonTrivialTypeAliases?: readonly string[];

  /**
   * Parsed interface definitions as `[name, info]` pairs.
   */
  readonly interfaces: readonly (readonly [string, ParsedInterfaceInfo])[];

  /**
   * Interface supertype expressions as `[name, supertypes]` pairs.
   */
  readonly interfaceSupertypes: readonly (readonly [string, readonly ParsedTypeExpr[]])[];

  /**
   * Barrel wildcard, namespace, and named re-export declarations.
   */
  readonly reExports: readonly ParsedReExport[];

  /**
   * Exported classes, beans, decorators, interceptors, and producer hosts.
   */
  readonly classes: readonly ParsedClassInfo[];

  /**
   * External dependency properties declared via `extends CdiExternals`.
   */
  readonly externals: readonly ParsedExternalProperty[];

  /**
   * Interface names extending `CdiExternals`.
   */
  readonly externalsInterfaces: readonly string[];

  /**
   * Bound interceptor decorator factories (`bindInterceptor`) as `[name, info]` pairs.
   */
  readonly boundInterceptorFactories: readonly (readonly [string, ParsedBoundInterceptorFactory])[];

  /**
   * Custom structured qualifier factories (`defineQualifier`) as `[name, info]` pairs.
   */
  readonly boundQualifierFactories?: readonly (readonly [string, ParsedBoundQualifierFactory])[];

  /**
   * `@nonbinding` JSDoc property names indexed by exported `type` alias or `interface` name.
   */
  readonly qualifierTypeNonbinding?: readonly (readonly [string, readonly string[]])[];

  /**
   * Custom scope decorator factories (`defineScope`) as `[name, scopeName]` pairs.
   */
  readonly boundScopeFactories: readonly (readonly [string, string])[];

  /**
   * Custom scope identifiers declared with `{ proxy: true }` in `defineScope(scopeName, { proxy: true })`.
   */
  readonly proxiedScopes?: readonly string[];

  /**
   * Hierarchical child-to-parent scope pairs `[childScope, parentScope]` declared via `defineScope(scopeName, { parent })`.
   */
  readonly scopeParents?: readonly (readonly [string, string])[];

  /**
   * Stereotype decorator factories (`defineStereotype`) as `[name, info]` pairs.
   */
  readonly stereotypes: readonly (readonly [string, ParsedStereotypeDefinition])[];

  /**
   * Runtime contract companion tokens (`defineContract`) as `[name, info]` pairs.
   */
  readonly contractTokens?: readonly (readonly [string, ParsedContractToken])[];

  /**
   * Custom startup decorator factories (`defineStartup`) as `[name, info]` pairs.
   */
  readonly boundStartupFactories?: readonly (readonly [
    string,
    {
      /** Exported or local constant name of the custom startup decorator factory. */
      readonly factoryName: string;
      /** Custom startup phase identifier passed to `defineStartup(...)`. */
      readonly phase: string;
      /** Optional JSON-serialized default attributes passed in `{ defaults: { ... } }`. */
      readonly defaultsJson?: string;
      /** Optional `eagerBundle` flag configured in `defineStartup(...)` options. */
      readonly eagerBundle?: boolean;
    }
  ])[];

  /**
   * External consumer injection call sites (`inject(...)`, `inject<...>()`, `injectLazy(...)`, `injectLazySignal(...)`) discovered in this file.
   */
  readonly consumerInjections?: readonly ParsedConsumerInjection[];
};

/**
 * Pre-parsed cross-package CDI Service Provider Interface manifest (`cdi-spi.json`) emitted by `sateen build-spi`.
 */
export type SpiManifest = {
  /**
   * Schema version of the `cdi-spi.json` format (`1`).
   */
  readonly schemaVersion: 1;

  /**
   * Published npm package specifier (`'@acme/stripe-plugin'`).
   */
  readonly packageName: string;

  /**
   * Flattened, pre-parsed CDI metadata for the package's public exports.
   */
  readonly moduleSummary: SerializedParsedSourceFile;

  /**
   * Optional per-subpath summaries keyed by full package subpath specifier (`'@acme/commerce/billing'`, `'@acme/commerce'`)
   * when `<rootDir>/package.json` defines multiple `"exports"` entrypoints.
   */
  readonly subpathSummaries?: Readonly<Record<string, SerializedParsedSourceFile>>;

  /**
   * Exported `defineQualifier(...)` factories published by this package.
   */
  readonly qualifierFactories: readonly {
    /**
     * Publicly exported qualifier decorator factory name.
     */
    readonly exportName: string;

    /**
     * Default qualifier attributes registered in `defineQualifier`.
     */
    readonly defaults: QualifierRecord;

    /**
     * Optional `@Nonbinding` attribute keys stripped from candidate matching keys.
     */
    readonly nonbinding?: readonly string[];
  }[];
};

/**
 * Options for compiling a library/plugin package's `cdi-spi.json` manifest via `generateSpiManifest`.
 */
export type GenerateSpiManifestOptions = {
  /**
   * Plugin package root directory (defaults to `process.cwd()`).
   */
  readonly rootDir?: string;

  /**
   * Explicit npm package name override (defaults to `"name"` in `<rootDir>/package.json`).
   */
  readonly packageName?: string;

  /**
   * Source directories or files to scan (defaults to `['src']`).
   */
  readonly scan?: readonly string[];

  /**
   * Output path for the generated SPI manifest relative to `rootDir` (defaults to `'cdi-spi.json'`).
   */
  readonly output?: string;

  /**
   * Optional path to `tsconfig.json` relative to `rootDir`.
   */
  readonly tsconfig?: string;
};

/**
 * Summary returned by `generateSpiManifest` after compiling a package's `cdi-spi.json` manifest.
 */
export type GenerateSpiManifestResult = {
  /**
   * Absolute path of the `cdi-spi.json` file.
   */
  readonly outputPath: string;

  /**
   * Package name recorded in the manifest.
   */
  readonly packageName: string;

  /**
   * Parsed {@link SpiManifest} payload.
   */
  readonly manifest: SpiManifest;

  /**
   * Whether the manifest file on disk was created or updated (`false` when byte-identical).
   */
  readonly written: boolean;

  /**
   * Number of exported classes recorded in the manifest.
   */
  readonly classCount: number;

  /**
   * Number of exported interfaces recorded in the manifest.
   */
  readonly interfaceCount: number;
};

/**
 * Optional module-import and argument metadata passed to {@link MutableBeanMetadata.addInterceptor} and {@link MutableBeanMetadata.addMethodInterceptor}.
 */
export type PointcutInterceptorOptions = {
  /**
   * Optional relative module path (`'./telemetry/guard-telemetry.interceptor'`) or package specifier (`'@acme/telemetry'`) exporting the interceptor class.
   * When omitted, `BeanMetadataEditor` automatically locates the exporting module from scanned workspace and SPI files.
   */
  readonly from?: string;

  /**
   * Optional raw TypeScript expression passed as `context.options` to the interceptor (`"{ tag: 'guard' }"`).
   */
  readonly optionsExpression?: string;
};

/**
 * Mutable bean metadata handle exposed during {@link CdiExtension.enhancement} (modeled on Jakarta CDI Lite `BuildCompatibleExtension` `@Enhancement`).
 */
export interface MutableBeanMetadata {
  /**
   * Class name (`'OrderService'` or `'Commerce.Eu.VatPricingRule'`).
   */
  readonly className: string;

  /**
   * Canonical declaring file path or `pkg://<packageName>` identifier.
   */
  readonly filePath: string;

  /**
   * Implemented interfaces and base classes (both direct and transitive, including base names and parameterized generic forms).
   */
  readonly supertypes: readonly string[];

  /**
   * Class-level decorator names attached directly to this class declaration in source order.
   */
  readonly decorators: readonly string[];

  /**
   * Interceptable public and protected instance method names declared on or inherited by this class.
   */
  readonly methods: readonly string[];

  /**
   * Currently configured explicit scope, if any.
   */
  readonly scope: BeanScope | undefined;

  /**
   * Currently configured `@Named` or canonical structured qualifier, if any.
   */
  readonly qualifier: string | undefined;

  /**
   * Currently configured `@MapKey` literal value, if any.
   */
  readonly mapKey: MapKeyValue | undefined;

  /**
   * Whether currently marked `@Primary()`.
   */
  readonly primary: boolean;

  /**
   * Whether currently marked `@Alternative()`.
   */
  readonly alternative: boolean;

  /**
   * Currently configured numeric `@Priority`.
   */
  readonly priority: number;

  /**
   * Whether currently marked `@Lazy()`.
   */
  readonly lazy: boolean;

  /**
   * Whether currently excluded via `@Vetoed()` or `veto()`.
   */
  readonly vetoed: boolean;

  /**
   * Excludes this class from CDI bean discovery.
   */
  veto(): void;

  /**
   * Overrides the bean's lifecycle scope and marks it discoverable.
   *
   * @param scope - Target `BeanScope` (`'singleton'`, `'dependent'`, or custom scope name).
   */
  setScope(scope: BeanScope): void;

  /**
   * Overrides the bean's `@Named` qualifier string (pass `undefined` to clear).
   *
   * @param qualifier - Qualifier string or `undefined`.
   */
  setQualifier(qualifier: string | undefined): void;

  /**
   * Overrides the bean's `@MapKey` literal value for `ReadonlyMap<K, V>` multi-bindings (pass `undefined` to clear).
   *
   * @param key - Finite numeric, boolean, or string key literal, or `undefined`.
   */
  setMapKey(key: MapKeyValue | undefined): void;

  /**
   * Sets or clears `@Primary()` status on the bean.
   *
   * @param enabled - Whether `@Primary` is active (defaults to `true`).
   */
  markPrimary(enabled?: boolean): void;

  /**
   * Marks the bean as an `@Alternative()` and optionally assigns its `@Priority(n)`.
   *
   * @param priority - Optional priority number to assign alongside `@Alternative`.
   */
  markAlternative(priority?: number): void;

  /**
   * Sets the numeric `@Priority(n)` value on the bean.
   *
   * @param priority - Numeric priority value.
   */
  setPriority(priority: number): void;

  /**
   * Sets or clears `@Lazy()` async code-splitting status on the bean.
   *
   * @param enabled - Whether `@Lazy` is active (defaults to `true`).
   */
  markLazy(enabled?: boolean): void;

  /**
   * Attaches a class-level `MethodInterceptor` to this bean without modifying its source file (zero-point-code AOP pointcut).
   *
   * @param interceptorName - Exported `MethodInterceptor` class identifier.
   * @param options - Optional module specifier (`from`) and raw `optionsExpression`.
   */
  addInterceptor(interceptorName: string, options?: PointcutInterceptorOptions): void;

  /**
   * Attaches a method-level `MethodInterceptor` to every interceptable method on this bean matching `methodPattern`.
   *
   * @param methodPattern - Exact method name string or `RegExp` tested against each interceptable method name.
   * @param interceptorName - Exported `MethodInterceptor` class identifier.
   * @param options - Optional module specifier (`from`) and raw `optionsExpression`.
   */
  addMethodInterceptor(
    methodPattern: string | RegExp,
    interceptorName: string,
    options?: PointcutInterceptorOptions
  ): void;
}

/**
 * Compile-time discovery context passed to {@link CdiExtension.discovery}.
 */
export interface DiscoveryContext {
  /**
   * Canonical project root directory when invoked via `IncrementalContainerCompiler` or `ts-plugin`.
   */
  readonly rootDir?: string;

  /**
   * Canonical `.gen.ts` output file path when invoked via `IncrementalContainerCompiler` or `ts-plugin`.
   */
  readonly outputPath?: string;

  /**
   * Active container symbol prefix (`'App'`).
   */
  readonly containerPrefix?: string;

  /**
   * Import specifier extension policy (`'auto'`, `'none'`, `'.js'`, or `'.ts'`).
   */
  readonly importExtension?: ImportExtensionMode;

  /**
   * Whether the project's `tsconfig.json` prefers `.js` specifiers (`node16` / `nodenext`).
   */
  readonly prefersJsExtension?: boolean;

  /**
   * Optional open plugin configuration map from `CdiConfig.plugins`.
   */
  readonly plugins?: Readonly<CdiPluginConfigs> & Readonly<Record<string, unknown>>;

  /**
   * True when invoked inside a non-mutating `checkFreshness()` (`sateen check`) or `ts-plugin` pass so extensions do not write sidecar files to disk.
   */
  readonly readOnlyCheck?: boolean;

  /**
   * Optional in-memory source text overlays keyed by canonical file path when invoked inside `ts-plugin` on unsaved editor buffers.
   */
  readonly fileOverlays?: ReadonlyMap<string, string>;

  /**
   * Dynamically registers a local or third-party class via a {@link ServiceProviderDescriptor}.
   *
   * @param descriptor - Service provider binding descriptor.
   */
  registerServiceProvider(descriptor: ServiceProviderDescriptor): void;

  /**
   * Dynamically registers an external runtime dependency slot.
   *
   * @param external - External dependency configuration.
   */
  registerExternal(external: ExternalDependencyConfig): void;

  /**
   * Dynamically loads an installed SPI package name or explicit `cdi-spi.json` path.
   *
   * @param packageNameOrManifestPath - Package name (`'@acme/plugin'`) or path to `cdi-spi.json` / package directory.
   */
  loadSpiPackage(packageNameOrManifestPath: string): void;
}

/**
 * Compile-time metadata enhancement context passed to {@link CdiExtension.enhancement}.
 */
export interface EnhancementContext {
  /**
   * Returns mutable handles for all classes discovered across workspace files, SPI manifests, and service providers.
   */
  getBeans(): readonly MutableBeanMetadata[];

  /**
   * Returns all discovered bean handles matching `predicate`.
   *
   * @param predicate - Filter callback tested against each {@link MutableBeanMetadata}.
   */
  findBeans(predicate: (bean: MutableBeanMetadata) => boolean): readonly MutableBeanMetadata[];
}

/**
 * Optional execution metadata forwarded to {@link ValidationContext} during container compilation or freshness checks.
 */
export type ValidationExecutionOptions = {
  /**
   * Canonical project root directory.
   */
  readonly rootDir?: string;

  /**
   * Canonical `.gen.ts` output file path.
   */
  readonly outputPath?: string;

  /**
   * Active container symbol prefix (`'App'`).
   */
  readonly containerPrefix?: string;

  /**
   * Import specifier extension policy (`'auto'`, `'none'`, `'.js'`, or `'.ts'`).
   */
  readonly importExtension?: ImportExtensionMode;

  /**
   * Whether the project's `tsconfig.json` prefers `.js` specifiers (`node16` / `nodenext`).
   */
  readonly prefersJsExtension?: boolean;

  /**
   * Optional `@sateen/plugin-angular` configuration block from `CdiConfig.angular`.
   */
  readonly angularConfig?: CdiAngularPluginConfig;

  /**
   * Optional open plugin configuration map from `CdiConfig.plugins`.
   */
  readonly plugins?: Readonly<CdiPluginConfigs> & Readonly<Record<string, unknown>>;

  /**
   * True when invoked inside a non-mutating `checkFreshness()` (`sateen check`) or `ts-plugin` pass so extensions do not write sidecar files to disk.
   */
  readonly readOnlyCheck?: boolean;

  /**
   * Optional in-memory source text overlays keyed by canonical file path when invoked inside `ts-plugin` on unsaved editor buffers.
   */
  readonly fileOverlays?: ReadonlyMap<string, string>;

  /**
   * Optional parsed workspace and SPI source summaries active during this compilation pass.
   */
  readonly parsedFiles?: readonly ParsedSourceFile[];

  /**
   * Optional workspace module resolver active during this compilation pass.
   */
  readonly resolver?: ModuleResolver;
};

/**
 * Optional diagnostic metadata accepted by {@link ValidationContext.addDeploymentError} to surface exact IDE squiggles in `ts-plugin`.
 */
export type ValidationErrorOptions = {
  /**
   * Specific {@link CdiDeploymentErrorCode} to report (defaults to `'CONFIGURATION_ERROR'`).
   */
  readonly code?: CdiDeploymentErrorCode;

  /**
   * Primary AST source span highlighting the offending declaration or call site.
   */
  readonly location?: CdiDiagnosticLocation;

  /**
   * Additional related AST source spans participating in the violation.
   */
  readonly relatedLocations?: readonly CdiDiagnosticLocation[];
};

/**
 * Compile-time graph validation context passed to {@link CdiExtension.validation}.
 */
export interface ValidationContext {
  /**
   * Complete validated CDI dependency graph produced by `BeanGraphBuilder`.
   */
  readonly graph: ValidatedBeanGraph;

  /**
   * Canonical project root directory when invoked via `IncrementalContainerCompiler`.
   */
  readonly rootDir?: string;

  /**
   * Canonical `.gen.ts` output file path when invoked via `IncrementalContainerCompiler`.
   */
  readonly outputPath?: string;

  /**
   * Active container symbol prefix when invoked via `IncrementalContainerCompiler`.
   */
  readonly containerPrefix?: string;

  /**
   * Import specifier extension policy when invoked via `IncrementalContainerCompiler`.
   */
  readonly importExtension?: ImportExtensionMode;

  /**
   * Whether the project's `tsconfig.json` prefers `.js` specifiers (`node16` / `nodenext`).
   */
  readonly prefersJsExtension?: boolean;

  /**
   * Optional `@sateen/plugin-angular` configuration block from `CdiConfig.angular`.
   */
  readonly angularConfig?: CdiAngularPluginConfig;

  /**
   * Optional open plugin configuration map from `CdiConfig.plugins`.
   */
  readonly plugins?: Readonly<CdiPluginConfigs> & Readonly<Record<string, unknown>>;

  /**
   * True when invoked inside a non-mutating `checkFreshness()` (`sateen check`) or `ts-plugin` pass.
   */
  readonly readOnlyCheck?: boolean;

  /**
   * Optional in-memory source text overlays keyed by canonical file path when invoked inside `ts-plugin` on unsaved editor buffers.
   */
  readonly fileOverlays?: ReadonlyMap<string, string>;

  /**
   * Optional parsed workspace and SPI source summaries active during this compilation pass.
   */
  readonly parsedFiles?: readonly ParsedSourceFile[];

  /**
   * Optional workspace module resolver active during this compilation pass.
   */
  readonly resolver?: ModuleResolver;

  /**
   * Records a custom architectural or domain deployment violation (aborts compilation with `CdiDeploymentError`).
   *
   * @param message - Human-readable error diagnostic.
   * @param options - Optional error code and AST source spans for live IDE squiggles.
   */
  addDeploymentError(message: string, options?: ValidationErrorOptions): void;
}

/**
 * Build-compatible CDI extension executed purely at compile/test-assembly time with zero runtime overhead (modeled on Jakarta CDI 4.0 `BuildCompatibleExtension`).
 */
export interface CdiExtension {
  /**
   * Unique diagnostic identifier for this extension.
   */
  readonly name: string;

  /**
   * Phase 1 (`@Discovery`): registers additional service providers, externals, or SPI packages prior to bean indexing.
   *
   * @param context - Discovery registration handle.
   */
  discovery?(context: DiscoveryContext): void;

  /**
   * Phase 2 (`@Enhancement`): inspects and mutates discovered class metadata (`veto`, `setScope`, `markAlternative`, `markLazy`, etc.) prior to graph resolution.
   *
   * @param context - Metadata inspection and mutation handle.
   */
  enhancement?(context: EnhancementContext): void;

  /**
   * Phase 3 (`@Validation`): inspects the resolved `ValidatedBeanGraph` and enforces custom architectural invariants via `addDeploymentError(...)`.
   *
   * @param context - Graph inspection and error reporting handle.
   */
  validation?(context: ValidationContext): void;
}
