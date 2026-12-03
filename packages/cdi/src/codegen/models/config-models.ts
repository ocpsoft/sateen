/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DiscoveryMode, QualifierFilter, UnannotatedScope } from '../../types';
import type { CdiExtension, ServiceProviderDescriptor } from './spi-models';

/**
 * Import extension rewrite policy for generated `.gen.ts` modules.
 *
 * - `'auto'` (default): Emits `.js` specifiers when `tsconfig.json` uses `node16` or `nodenext`, and extensionless specifiers otherwise.
 * - `'none'`: Emits extensionless relative specifiers (`./service`).
 * - `'.js'`: Emits `.js` relative specifiers (`./service.js`).
 * - `'.ts'`: Emits `.ts` relative specifiers (`./service.ts` for `allowImportingTsExtensions`).
 */
export type ImportExtensionMode = 'auto' | 'none' | '.js' | '.ts';

/**
 * Type resolution strategy for CDI dependency graph construction.
 *
 * - `'syntactic'`: Fast single-file AST parsing only; requires explicit return types on `@Produces()` and does not expand complex `type` aliases or utility types.
 * - `'hybrid'` (default): Keeps single-file AST parsing on the primary path and lazily initializes a cached `ts.Program` + `ts.TypeChecker` only when omitted `@Produces()` types, non-trivial `type` aliases, or utility/indexed/mapped/conditional types are encountered.
 * - `'typechecker'`: Eagerly resolves injectable sites and `@Produces()` members through `ts.TypeChecker`.
 */
export type TypeResolutionMode = 'syntactic' | 'hybrid' | 'typechecker';

/**
 * External dependency specification supplied programmatically in {@link CdiConfig}.
 */
export type ExternalDependencyConfig = {
  /**
   * Property name on the `externals` input object.
   */
  readonly name: string;

  /**
   * Imported or primitive TypeScript type name.
   */
  readonly typeName: string;

  /**
   * Module path or package specifier exporting `typeName` (omit for built-in primitive types like `string`).
   */
  readonly from?: string;

  /**
   * Optional string, structured, or stacked qualifier matching `Named<Type, 'qualifier'>` or `Qualified<Type, Spec>`.
   */
  readonly qualifier?: QualifierFilter;

  /**
   * Optional child contextual scope name owning this external value (`undefined` for root container externals).
   */
  readonly scope?: string;

  /**
   * Whether this external slot is optional (`undefined` when omitted).
   */
  readonly optional?: boolean;
};

/**
 * JSON-serializable option value forwarded as `InvocationContext.options` by a {@link CdiAngularComponentInterceptorConfig}.
 */
export type CdiAngularPointcutOptionValue =
  | string
  | number
  | boolean
  | null
  | readonly CdiAngularPointcutOptionValue[]
  | { readonly [key: string]: CdiAngularPointcutOptionValue };

/**
 * Standalone Angular `@Directive` descriptor injected into matched `@Component({ hostDirectives: [...] })` declarations by a {@link CdiAngularComponentPointcut}.
 */
export type CdiAngularHostDirectiveConfig = {
  /**
   * Exported standalone Angular `@Directive` class identifier (`'ScreenTrackingDirective'`).
   */
  readonly directive: string;

  /**
   * Bare package specifier (`'@acme/telemetry'`) or `rootDir`-relative module path (`'./src/telemetry/screen-tracking.directive'`) exporting `directive`.
   */
  readonly from: string;

  /**
   * Optional Angular host directive input mappings (`['trackId', 'trackId: publicTrackId']`).
   */
  readonly inputs?: readonly string[];

  /**
   * Optional Angular host directive output mappings (`['tracked', 'tracked: componentTracked']`).
   */
  readonly outputs?: readonly string[];
};

/**
 * CDI `MethodInterceptor` binding wrapped around matched `@Component` instance methods by a {@link CdiAngularComponentPointcut}.
 */
export type CdiAngularComponentInterceptorConfig = {
  /**
   * Exported CDI `MethodInterceptor` bean identifier resolved via `CDI_CONTAINER_BRIDGE.getByName(...)`.
   */
  readonly interceptor: string;

  /**
   * Optional method name pattern or list of patterns (`'activateView'`, `'on*'`, or `['submit*', 'load*']`).
   * Supports exact method names and `*` / `?` wildcards; when omitted, wraps all non-private instance methods declared on the component class.
   */
  readonly methods?: string | readonly string[];

  /**
   * Optional `@Named` or canonical structured qualifier string passed when resolving `interceptor` from `CDI_CONTAINER_BRIDGE`.
   */
  readonly qualifier?: string;

  /**
   * Optional JSON-serializable metadata value passed as `InvocationContext.options` to `MethodInterceptor.intercept(context)`.
   */
  readonly options?: CdiAngularPointcutOptionValue;

  /**
   * Optional raw TypeScript expression passed as `InvocationContext.options` when programmatic non-JSON expressions are needed (`"{ tag: 'checkout' }"`).
   */
  readonly optionsExpression?: string;
};

/**
 * Declarative pre-`ngtsc` pointcut rule matching Angular `@Component` classes by file glob, class decorator, or supertype
 * (`extends` / `implements`) to inject Angular `hostDirectives` and/or wrap component methods with CDI `MethodInterceptor` chains.
 */
export type CdiAngularComponentPointcut = {
  /**
   * Optional diagnostic label identifying this pointcut rule.
   */
  readonly name?: string;

  /**
   * Optional file glob pattern(s) (`'src/app/pages/*.page.ts'` or `['src/pages/**']`) matched against the component source path.
   */
  readonly files?: string | readonly string[];

  /**
   * Optional file glob pattern(s) excluded from this pointcut rule.
   */
  readonly excludeFiles?: string | readonly string[];

  /**
   * Optional class-level decorator identifier(s) (`'TrackScreen'` or `['TrackScreen', 'AuditedPage']`, with or without leading `'@'`)
   * where at least one must decorate the `@Component` class.
   */
  readonly decorators?: string | readonly string[];

  /**
   * Optional base class or implemented interface name(s) (`'AuditableView'` or `['AuditableView', 'BasePage']`)
   * where at least one must appear in the `@Component` class's `extends` or `implements` clauses.
   */
  readonly supertypes?: string | readonly string[];

  /**
   * Standalone Angular `@Directive`s automatically merged into `@Component({ hostDirectives: [...] })` on matched components.
   */
  readonly hostDirectives?: readonly CdiAngularHostDirectiveConfig[];

  /**
   * CDI `MethodInterceptor` bindings automatically wrapped around matched instance methods on matched `@Component` classes.
   */
  readonly interceptors?: readonly CdiAngularComponentInterceptorConfig[];
};

/**
 * Optional configuration block forwarded to `@sateen/plugin-angular` when installed as a buildgen extension.
 */
export type CdiAngularPluginConfig = {
  /**
   * Enables or disables automatic `.ng.gen.ts` emission during buildgen (defaults to `true` when `@sateen/plugin-angular` is installed).
   */
  readonly enabled?: boolean;

  /**
   * Relative output path for the generated Angular bridge module inside `rootDir`
   * (defaults to swapping `.gen.ts` -> `.ng.gen.ts` on `CdiConfig.output`, e.g., `'src/cdi-container.ng.gen.ts'`).
   */
  readonly output?: string;

  /**
   * Optional per-slice output paths keyed by PascalCase slice name (`{ Admin: 'src/admin/cdi-admin.ng.gen.ts' }`).
   * Slices omitted from `sliceOutputs` are emitted inside the primary Angular bridge module.
   */
  readonly sliceOutputs?: Readonly<Record<string, string>>;

  /**
   * Optional declarative `@Component` pointcut rules (`hostDirectives` injection and component method `MethodInterceptor` wrapping)
   * applied by `@sateen/plugin-angular`'s pre-erasure AST transform.
   */
  readonly componentPointcuts?: readonly CdiAngularComponentPointcut[];
};

/**
 * Optional configuration block forwarded to `@sateen/mcp` when installed as a buildgen / MCP extension.
 */
export type CdiMcpPluginConfig = {
  /**
   * Enables or disables automatic `cdi-meta.json` generation during buildgen (defaults to `true` when `@sateen/mcp` is installed).
   */
  readonly enabled?: boolean;

  /**
   * Relative output path for the generated LLM metadata manifest inside `rootDir` (defaults to `'node_modules/.cache/sateen/cdi-meta.json'`).
   */
  readonly metadataOutput?: string;

  /**
   * Default operating mode for runtime container probes (`'disabled'`, `'dev'`, or `'production'`).
   */
  readonly runtimeMode?: 'disabled' | 'dev' | 'production';

  /**
   * Outbound dependency threshold above which a bean is flagged as a Single-Responsibility (`SRP`) decomposition candidate (defaults to `6`).
   */
  readonly srpDependencyThreshold?: number;
};

/**
 * Open module-augmentation registry for `@sateen/plugin-*` buildgen configuration blocks on {@link CdiConfig.plugins}.
 *
 * Downstream plugins augment this interface via `declare module '@sateen/cdi/codegen' { interface CdiPluginConfigs { ... } }`.
 */
export interface CdiPluginConfigs {
  /**
   * Optional Angular DI bridge emission configuration (`@sateen/plugin-angular`).
   */
  readonly angular?: CdiAngularPluginConfig;

  /**
   * Optional MCP metadata manifest emission configuration (`@sateen/mcp`).
   */
  readonly mcp?: CdiMcpPluginConfig;
}

/**
 * Explicit `@Alternative` enablement list or structured `{ classes, stereotypes }` descriptor in `beans.json` / {@link CdiConfig}.
 */
export type CdiAlternativesConfig =
  | readonly string[]
  | {
      /**
       * Enabled `@Alternative` class identifiers.
       */
      readonly classes?: readonly string[];

      /**
       * Enabled `@Stereotype` decorator identifiers whose annotated beans act as active alternatives.
       */
      readonly stereotypes?: readonly string[];
    };

/**
 * Zero-XML `beans.json` deployment descriptor and cross-package Bean Archive schema.
 */
export type BeansJsonConfig = {
  /**
   * Optional JSON Schema reference (`'@sateen/cdi/beans.schema.json'`).
   */
  readonly $schema?: string;

  /**
   * Bean discovery policy (`'smart'`, `'annotated'`, `'all'`, or `'none'`).
   */
  readonly discoveryMode?: DiscoveryMode;

  /**
   * Active `@Profile(...)` environment identifiers enabled for this deployment.
   */
  readonly profiles?: readonly string[];

  /**
   * Enabled `@Alternative` class and/or `@Stereotype` names.
   */
  readonly alternatives?: CdiAlternativesConfig;

  /**
   * Explicitly enabled `MethodInterceptor` class names in outermost-to-innermost order.
   */
  readonly interceptors?: readonly string[];

  /**
   * Explicitly enabled `@Decorator` class names in outermost-to-innermost order.
   */
  readonly decorators?: readonly string[];

  /**
   * Glob patterns excluded from workspace or Bean Archive scanning.
   */
  readonly exclude?: readonly string[];

  /**
   * Explicit root bean class, specialized contract, or interface names anchoring root-reachability pruning.
   */
  readonly roots?: readonly string[];

  /**
   * Whether unreachable beans outside `roots` and `@ContainerRoot` / `entrypoints` slices are pruned from `.gen.ts`.
   */
  readonly pruneUnreachable?: boolean;
};

/**
 * Configuration options for `@sateen/cdi` code generation, freshness checking, watching, and bundler plugins.
 */
export interface CdiConfig {
  /**
   * Root project directory used as the security boundary and base directory for relative paths (defaults to `process.cwd()`).
   */
  readonly rootDir?: string;

  /**
   * Directories or `.ts` file paths to scan for beans, interfaces, interceptors, and externals (defaults to `['src']`).
   */
  readonly scan?: readonly string[];

  /**
   * Output path for generated CDI container code, relative to `rootDir`.
   *
   * - When omitted: defaults to a chunked `.cdi` directory (`<effectiveRootDir>/.cdi`, entrypoint `<outputDir>/index.gen.ts`).
   * - When set to a directory path not ending in `.ts` (for example `'src/.cdi'` or `'src/generated-cdi'`): emits chunked directory mode.
   * - When set to a `.ts` file path (for example `'src/cdi-container.gen.ts'`): emits single-file mode.
   */
  readonly output?: string;

  /**
   * Optional path to `tsconfig.json` relative to `rootDir` (defaults to `'tsconfig.json'` if present).
   */
  readonly tsconfig?: string;

  /**
   * Unannotated class discovery policy (defaults to `'smart'`).
   */
  readonly discoveryMode?: DiscoveryMode;

  /**
   * Scope assigned to auto-discovered unannotated concrete classes (defaults to `'dependent'`).
   */
  readonly defaultUnannotatedScope?: UnannotatedScope;

  /**
   * Import specifier extension style for generated imports (defaults to `'auto'`).
   */
  readonly importExtension?: ImportExtensionMode;

  /**
   * Prefix used for generated container functions and types (defaults to `'App'`, yielding `createAppScope`, `createAppContainer`).
   */
  readonly containerPrefix?: string;

  /**
   * Declarative Dagger `@Component`-style scoped entrypoint slices (`{ Checkout: ['CheckoutService', 'BillingPort'] }`),
   * merged with any `@ContainerRoot(...)` or `/** @containerRoot ... *\/` source annotations.
   */
  readonly entrypoints?: Readonly<Record<string, readonly string[]>>;

  /**
   * Escape hatch restoring synchronous `create<Prefix>Container` even when an eager singleton (or its synchronous instantiation closure)
   * declares an asynchronous `@PostConstruct()` lifecycle hook (defaults to `false`).
   */
  readonly allowUnawaitedAsyncCreate?: boolean;

  /**
   * Whether generated `<Prefix>Container` facades emit `beginScope` and `runScope` even when the graph declares zero custom contextual scopes
   * (`graph.customScopes.length === 0`; defaults to `false`).
   */
  readonly emitChildScopes?: boolean;

  /**
   * Whether generated `<Prefix>Container` facades emit `registerPlugin` and `getPlugins` runtime plugin registry methods (defaults to `true`).
   */
  readonly emitPluginRegistry?: boolean;

  /**
   * Whether generated `.gen.ts` modules emit `<Prefix>Overrides` types and `scope.overrides` checks inside generated bean resolvers (defaults to `true`).
   */
  readonly emitOverrides?: boolean;

  /**
   * Explicit root bean class, specialized contract, or interface names anchoring transitive root-reachability pruning.
   */
  readonly roots?: readonly string[];

  /**
   * Whether unreachable beans outside `roots` and `@ContainerRoot` / `entrypoints` slices are pruned from `.gen.ts`
   * (defaults to `true` when `roots` is specified, and `false` otherwise).
   */
  readonly pruneUnreachable?: boolean;

  /**
   * Type resolution mode (`'syntactic'`, `'hybrid'`, or `'typechecker'`; defaults to `'hybrid'`).
   */
  readonly typeResolution?: TypeResolutionMode;

  /**
   * Additional programmatic external dependency declarations merged with any `extends CdiExternals` interfaces found in source.
   */
  readonly externals?: readonly ExternalDependencyConfig[];

  /**
   * Explicit npm package names or paths to `cdi-spi.json` manifests (or plugin directories) to load into the bean graph.
   */
  readonly spiPackages?: readonly string[];

  /**
   * Whether to automatically scan `dependencies` in `<rootDir>/package.json` for installed `cdi-spi.json` manifests (defaults to `true`).
   */
  readonly autoDiscoverPackages?: boolean;

  /**
   * Programmatic `ServiceLoader` provider bindings merged with `<rootDir>/cdi.services.json` if present.
   */
  readonly services?: readonly ServiceProviderDescriptor[];

  /**
   * Build-compatible {@link CdiExtension} plugins executed during container compilation.
   */
  readonly extensions?: readonly CdiExtension[];

  /**
   * Whether to persist an incremental AST summary cache on disk so subsequent CLI and monorepo builds skip re-parsing unchanged `.ts` files without creating extra `.gen.ts` build outputs (defaults to `true`).
   */
  readonly cache?: boolean;

  /**
   * Optional path for the persistent incremental AST cache file relative to `rootDir` (defaults to `'node_modules/.cache/sateen/ast-cache.json'`).
   */
  readonly cacheFile?: string;

  /**
   * Optional `@sateen/mcp` LLM metadata and MCP server settings forwarded to auto-discovered buildgen extensions.
   */
  readonly mcp?: CdiMcpPluginConfig;

  /**
   * Optional `@sateen/plugin-angular` Angular DI bridge emission settings forwarded to auto-discovered buildgen extensions.
   */
  readonly angular?: CdiAngularPluginConfig;

  /**
   * Active `@Profile(...)` environment names enabled during bean discovery (`beans.json` or programmatic override).
   */
  readonly profiles?: readonly string[];

  /**
   * Explicit `@Alternative` classes and/or stereotypes enabled for this deployment (`beans.json` or programmatic override).
   */
  readonly alternatives?: CdiAlternativesConfig;

  /**
   * Explicit `MethodInterceptor` class enablement and outermost-to-innermost invocation order (`beans.json` or programmatic override).
   */
  readonly interceptors?: readonly string[];

  /**
   * Explicit `@Decorator` class enablement and outermost-to-innermost wrapping order (`beans.json` or programmatic override).
   */
  readonly decorators?: readonly string[];

  /**
   * Glob patterns (`['src/legacy/**', 'src/mocks/*.ts']`) excluded from workspace source scanning.
   */
  readonly exclude?: readonly string[];

  /**
   * Open plugin configuration map forwarded to installed `@sateen/plugin-*` buildgen extensions (`declare module '@sateen/cdi/codegen'`).
   */
  readonly plugins?: Readonly<CdiPluginConfigs> & Readonly<Record<string, unknown>>;
}

/**
 * Per-compilation AST cache and graph-short-circuit telemetry returned by `IncrementalContainerCompiler`.
 */
export type IncrementalCompileDiagnostics = {
  /**
   * Total `.ts` source files discovered in configured scan paths.
   */
  readonly totalFiles: number;

  /**
   * Number of `.ts` source files parsed from source text via `ts.createSourceFile` during this compilation.
   */
  readonly reparsedFiles: number;

  /**
   * Number of `.ts` source files satisfied from the in-memory or on-disk AST cache without re-parsing.
   */
  readonly cachedFiles: number;

  /**
   * Whether the CDI dependency graph and emitted code had to be recomputed (`false` when AST structural signatures were unchanged).
   */
  readonly graphRebuilt: boolean;

  /**
   * Whether `ts.TypeChecker` semantic fallback was invoked during this compilation step.
   */
  readonly typeCheckerUsed: boolean;
};

/**
 * Extended compilation result returned by `IncrementalContainerCompiler` including incremental cache diagnostics.
 */
export type IncrementalGenerateResult = GenerateContainerResult & {
  /**
   * Incremental AST cache and structural graph short-circuit statistics for this compile step.
   */
  readonly diagnostics: IncrementalCompileDiagnostics;
};

/**
 * Result returned by `generateContainer` after analyzing source files and emitting `.gen.ts` output.
 */
export type GenerateContainerResult = {
  /**
   * Absolute path of the generated `.gen.ts` entrypoint file (`<outputDir>/index.gen.ts` in chunked directory mode).
   */
  readonly outputPath: string;

  /**
   * Canonical path of the generated output directory when emitting chunked directory mode (`undefined` in single-file `.ts` mode).
   */
  readonly outputDir?: string;

  /**
   * Full TypeScript source code emitted for the container entrypoint module.
   */
  readonly code: string;

  /**
   * Whether at least one generated `.gen.ts` file on disk was newly created or updated (`false` when unchanged).
   */
  readonly written: boolean;

  /**
   * Deterministically ordered absolute paths of generated `.gen.ts` files written during this pass in chunked directory mode (`undefined` in single-file `.ts` mode).
   */
  readonly writtenFiles?: readonly string[];

  /**
   * Number of managed beans wired in the validated dependency graph.
   */
  readonly beanCount: number;
};
