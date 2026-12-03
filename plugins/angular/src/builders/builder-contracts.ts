/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CdiConfig } from '@sateen/cdi/codegen';
import type { AngularConsumerTransformer } from '../transform/angular-consumer-transformer';
import type { AngularTransformCatalog } from '../transform/angular-transform-catalog';

/**
 * Global `Symbol.for('@angular-devkit/architect:builder')` marker used by `@angular-devkit/architect` to recognize valid Architect builders.
 */
export const ARCHITECT_BUILDER_SYMBOL: unique symbol = Symbol.for('@angular-devkit/architect:builder') as never;

/**
 * Explicit module and optional named export specifier used to resolve a custom Angular builder delegate.
 */
export type CdiBuilderModuleReference = {
  /**
   * Package specifier or workspace-relative module path (for example `'@nx/angular/executors'` or `'./tools/custom-builder.cjs'`).
   */
  readonly module: string;

  /**
   * Exported function or wrapped Architect builder symbol name inside `module` (defaults to `'default'` when present, otherwise the module value itself).
   */
  readonly export?: string;
};

/**
 * Custom Angular builder delegate specification: either an Architect `'@scope/pkg:builderName'` target string
 * or an explicit {@link CdiBuilderModuleReference}.
 */
export type CdiBuilderDelegateSpec = string | CdiBuilderModuleReference;

/**
 * Combined `@sateen` configuration and declarative builder delegation options accepted under `"cdi"` in `angular.json` or `project.json`.
 */
export type CdiAngularBuilderOptions = CdiConfig & {
  /**
   * Optional custom Angular builder delegate (`'@scope/pkg:builderName'` or `{ module, export? }`) overriding the default `@angular/build` / `@angular-devkit/build-angular` engine.
   */
  readonly delegate?: CdiBuilderDelegateSpec;

  /**
   * Optional workspace-relative or package module path exporting `(config, options) => config` chained after `applyCdiToWebpackConfig` in `browser` and `dev-server` builders.
   */
  readonly webpackConfig?: string;

  /**
   * Optional workspace-relative or package module paths exporting an `EsbuildPluginLike` object or `(options) => EsbuildPluginLike` factory appended after `@sateen/plugin-angular`'s plugin in `application` and `dev-server` builders.
   */
  readonly esbuildPlugins?: readonly string[];
};

/**
 * Optional `cdi` configuration block accepted inside `angular.json` target options for `@sateen/plugin-angular` builders.
 */
export type CdiAngularBuilderInput = Readonly<Record<string, unknown>> & {
  /**
   * Optional `@sateen/cdi`, `@sateen/plugin-angular`, and declarative builder delegation overrides.
   */
  readonly cdi?: CdiAngularBuilderOptions;
};

/**
 * Narrow structural representation of an Angular Architect target coordinate (`project:target[:configuration]`).
 */
export type ArchitectTargetLike = {
  /**
   * Angular workspace project name.
   */
  readonly project: string;

  /**
   * Target name (`'build'`, `'serve'`).
   */
  readonly target: string;

  /**
   * Optional active configuration name (`'production'`, `'development'`).
   */
  readonly configuration?: string;
};

/**
 * Narrow structural representation of an Angular Architect `BuilderContext`.
 */
export type ArchitectBuilderContextLike = {
  /**
   * Absolute workspace root directory path.
   */
  readonly workspaceRoot: string;

  /**
   * Optional current working directory.
   */
  readonly currentDirectory?: string;

  /**
   * Optional scheduled Architect target coordinate.
   */
  readonly target?: ArchitectTargetLike;
};

/**
 * Narrow structural representation of an Angular Architect `BuilderOutput` event.
 */
export type ArchitectBuilderOutput = Readonly<Record<string, unknown>> & {
  /**
   * Whether the build or dev-server emission succeeded.
   */
  readonly success: boolean;

  /**
   * Optional error message when `success` is `false`.
   */
  readonly error?: string;
};

/**
 * Arguments passed to an `esbuild` `onLoad` callback.
 */
export type EsbuildOnLoadArgs = {
  /**
   * Resolved absolute source file path on disk.
   */
  readonly path: string;
};

/**
 * Result returned by an `esbuild` `onLoad` callback when source text was rewritten.
 */
export type EsbuildOnLoadResult = {
  /**
   * Transformed TypeScript or TSX source text.
   */
  readonly contents: string;

  /**
   * Downstream `esbuild` syntax loader (`'ts'` or `'tsx'`).
   */
  readonly loader: 'ts' | 'tsx';
};

/**
 * Filter options passed to `esbuild`'s `build.onLoad(...)`.
 */
export type EsbuildOnLoadFilter = {
  /**
   * Regular expression matched against candidate file paths.
   */
  readonly filter: RegExp;
};

/**
 * Narrow structural contract for `esbuild`'s `PluginBuild` setup argument.
 */
export interface EsbuildPluginBuildLike {
  /**
   * Registers a callback invoked before each initial or incremental `esbuild` compilation begins.
   */
  onStart(callback: () => void): void;

  /**
   * Registers a file-loading transform callback for files matching `options.filter`.
   */
  onLoad(options: EsbuildOnLoadFilter, callback: (args: EsbuildOnLoadArgs) => EsbuildOnLoadResult | undefined): void;
}

/**
 * Structural `esbuild` plugin contract compatible with `@angular/build` `codePlugins` and `dev-server` `buildPlugins`.
 */
export interface EsbuildPluginLike {
  /**
   * Unique `esbuild` plugin identifier.
   */
  readonly name: string;

  /**
   * Registers `onStart` and `onLoad` lifecycle hooks on `build`.
   */
  setup(build: EsbuildPluginBuildLike): void;
}

/**
 * Tapable hook contract exposed by Webpack 5 `compiler.hooks.beforeCompile` and `compiler.hooks.watchRun`.
 */
export interface WebpackTapableHookLike<ArgType = void> {
  /**
   * Registers a synchronous tap callback on the Webpack compiler hook.
   */
  tap(pluginName: string, callback: (arg: ArgType) => void): void;
}

/**
 * Compiler hooks map exposed on a Webpack 5 `Compiler` instance.
 */
export type WebpackCompilerHooksLike = {
  /**
   * Invoked before Webpack begins compiling modules.
   */
  readonly beforeCompile: WebpackTapableHookLike;

  /**
   * Invoked when a watched file triggers a Webpack incremental rebuild.
   */
  readonly watchRun: WebpackTapableHookLike<WebpackCompilerLike>;
};

/**
 * Narrow structural contract for a Webpack 5 `Compiler` instance.
 */
export type WebpackCompilerLike = {
  /**
   * Lifecycle hooks exposed by the Webpack compiler.
   */
  readonly hooks: WebpackCompilerHooksLike;

  /**
   * Modified file paths reported during incremental `watchRun` cycles.
   */
  readonly modifiedFiles?: ReadonlySet<string>;

  /**
   * Deleted file paths reported during incremental `watchRun` cycles.
   */
  readonly removedFiles?: ReadonlySet<string>;
};

/**
 * Narrow structural contract for a Webpack plugin instance.
 */
export interface WebpackPluginInstanceLike {
  /**
   * Attaches hooks onto `compiler`.
   */
  apply(compiler: WebpackCompilerLike): void;
}

/**
 * Loader descriptor entry inside a Webpack `RuleSetRule.use` array.
 */
export type WebpackUseEntryLike = {
  /**
   * Absolute or resolvable path to the Webpack loader module.
   */
  readonly loader: string;

  /**
   * Options forwarded to `this.getOptions()` inside the Webpack loader.
   */
  readonly options?: Readonly<Record<string, unknown>>;
};

/**
 * Narrow structural representation of a Webpack `module.rules` entry.
 */
export type WebpackRuleSetRuleLike = Readonly<Record<string, unknown>> & {
  /**
   * Optional execution phase ordering (`'pre'` executes before `@ngtools/webpack`).
   */
  readonly enforce?: 'pre' | 'post';

  /**
   * Optional filename matcher.
   */
  readonly test?: RegExp;

  /**
   * Optional path exclusion matcher.
   */
  readonly exclude?: RegExp;

  /**
   * Optional loader chain entries.
   */
  readonly use?: readonly WebpackUseEntryLike[];
};

/**
 * Module rules container inside a Webpack configuration object.
 */
export type WebpackModuleOptionsLike = Readonly<Record<string, unknown>> & {
  /**
   * Configured Webpack loader rules.
   */
  readonly rules?: readonly (WebpackRuleSetRuleLike | '...' | false | null | undefined | 0 | '')[];
};

/**
 * Narrow structural representation of a Webpack 5 `Configuration` object passed to Angular's `webpackConfiguration` transform.
 */
export type WebpackConfigurationLike = Readonly<Record<string, unknown>> & {
  /**
   * Optional Webpack module rules configuration.
   */
  readonly module?: WebpackModuleOptionsLike;

  /**
   * Optional Webpack plugin list.
   */
  readonly plugins?: readonly (WebpackPluginInstanceLike | false | null | undefined | 0 | '')[];
};

/**
 * Options read via `this.getOptions()` inside {@link cdiPreNgtscWebpackLoader}.
 */
export type CdiPreNgtscLoaderOptions = {
  /**
   * Workspace project root directory used when creating a standalone transformer instance.
   */
  readonly rootDir?: string;

  /**
   * Optional pre-built {@link AngularConsumerTransformer} shared with `CdiAngularWebpackPlugin`.
   */
  readonly transformer?: AngularConsumerTransformer;

  /**
   * Optional pre-built {@link AngularTransformCatalog}.
   */
  readonly catalog?: AngularTransformCatalog;

  /**
   * Optional `@sateen/cdi` configuration overrides.
   */
  readonly cdiConfig?: CdiConfig;
};

/**
 * Narrow structural contract for Webpack's `LoaderContext` (`this` inside a Webpack loader function).
 */
export interface WebpackLoaderContextLike {
  /**
   * Absolute path of the resource file currently being loaded.
   */
  readonly resourcePath: string;

  /**
   * Retrieves the loader options configured on the matching Webpack `RuleSetRule`.
   */
  getOptions(): CdiPreNgtscLoaderOptions;
}

/**
 * User-supplied Webpack configuration transform function loaded via `cdi.webpackConfig` or passed programmatically.
 */
export type CdiWebpackConfigTransformFn = (
  config: WebpackConfigurationLike,
  options: Record<string, unknown>
) => WebpackConfigurationLike | Promise<WebpackConfigurationLike>;

/**
 * Factory function returning an {@link EsbuildPluginLike} loaded from an entry in `cdi.esbuildPlugins`.
 */
export type CdiEsbuildPluginFactoryFn = (options: Record<string, unknown>) => EsbuildPluginLike;

/**
 * Extensions object accepted by `@angular/build`'s `buildApplication`.
 */
export type AngularApplicationExtensionsLike = {
  /**
   * Custom `esbuild` plugins injected into Angular's application code bundle compilation.
   */
  readonly codePlugins?: readonly EsbuildPluginLike[];
};

/**
 * Transforms object accepted by `@angular-devkit/build-angular`'s `executeBrowserBuilder` and `executeDevServerBuilder`.
 */
export type AngularWebpackTransformsLike = {
  /**
   * Callback mutating or replacing the synthesized Webpack configuration prior to compilation.
   */
  readonly webpackConfiguration?: (
    config: WebpackConfigurationLike
  ) => WebpackConfigurationLike | Promise<WebpackConfigurationLike>;
};

/**
 * Extensions object accepted by `@angular-devkit/build-angular`'s `executeDevServerBuilder`.
 */
export type AngularDevServerExtensionsLike = {
  /**
   * Custom `esbuild` plugins injected when serving an `application` or `browser-esbuild` target.
   */
  readonly buildPlugins?: readonly EsbuildPluginLike[];
};

/**
 * Underlying Angular `buildApplication` execution function signature.
 */
export type AngularApplicationBuilderFn = (
  options: Record<string, unknown>,
  context: ArchitectBuilderContextLike,
  extensions?: AngularApplicationExtensionsLike
) => AsyncIterable<ArchitectBuilderOutput> | Promise<ArchitectBuilderOutput> | ArchitectBuilderOutput;

/**
 * Underlying Angular `executeBrowserBuilder` / `buildWebpackBrowser` execution function signature.
 */
export type AngularBrowserBuilderFn = (
  options: Record<string, unknown>,
  context: ArchitectBuilderContextLike,
  transforms?: AngularWebpackTransformsLike
) => unknown;

/**
 * Underlying Angular `executeDevServerBuilder` execution function signature.
 */
export type AngularDevServerBuilderFn = (
  options: Record<string, unknown>,
  context: ArchitectBuilderContextLike,
  transforms?: AngularWebpackTransformsLike,
  extensions?: AngularDevServerExtensionsLike
) => unknown;

/**
 * Dependency-inverted host package loader resolving Angular CLI builder engines from the consumer workspace.
 */
export interface AngularArchitectHostPackages {
  /**
   * Resolves `buildApplication` from `@angular/build` (or `@angular-devkit/build-angular`).
   */
  loadApplicationBuilder(): AngularApplicationBuilderFn;

  /**
   * Resolves `executeBrowserBuilder` / `buildWebpackBrowser` from `@angular-devkit/build-angular`.
   */
  loadBrowserBuilder(): AngularBrowserBuilderFn;

  /**
   * Resolves `executeDevServerBuilder` from `@angular-devkit/build-angular` (or `@angular/build`).
   */
  loadDevServerBuilder(): AngularDevServerBuilderFn;
}

/**
 * Wrapped Architect builder descriptor returned by `wrapArchitectBuilder`.
 */
export type WrappedArchitectBuilder<OptionsType extends Record<string, unknown> = CdiAngularBuilderInput> = {
  /**
   * Underlying builder handler function.
   */
  readonly handler: unknown;

  /**
   * Global `@angular-devkit/architect` builder recognition symbol.
   */
  readonly [ARCHITECT_BUILDER_SYMBOL]?: boolean;

  /**
   * Phantom options type carrier matching `@angular-devkit/architect`'s `Builder<OptionT>`.
   */
  readonly __OptionT?: OptionsType;
};
