/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

export type { RunCdiApplicationBuilderOptions } from './builders/application-builder';
export { executeCdiApplicationBuilder, runCdiApplicationBuilder } from './builders/application-builder';
export type { RunCdiBrowserBuilderOptions } from './builders/browser-builder';
export { executeCdiBrowserBuilder, runCdiBrowserBuilder } from './builders/browser-builder';
export type {
  AngularApplicationBuilderFn,
  AngularApplicationExtensionsLike,
  AngularArchitectHostPackages,
  AngularBrowserBuilderFn,
  AngularDevServerBuilderFn,
  AngularDevServerExtensionsLike,
  AngularWebpackTransformsLike,
  ArchitectBuilderContextLike,
  ArchitectBuilderOutput,
  ArchitectTargetLike,
  CdiAngularBuilderInput,
  CdiAngularBuilderOptions,
  CdiBuilderDelegateSpec,
  CdiBuilderModuleReference,
  CdiEsbuildPluginFactoryFn,
  CdiPreNgtscLoaderOptions,
  CdiWebpackConfigTransformFn,
  EsbuildOnLoadArgs,
  EsbuildOnLoadFilter,
  EsbuildOnLoadResult,
  EsbuildPluginBuildLike,
  EsbuildPluginLike,
  WebpackCompilerHooksLike,
  WebpackCompilerLike,
  WebpackConfigurationLike,
  WebpackLoaderContextLike,
  WebpackModuleOptionsLike,
  WebpackPluginInstanceLike,
  WebpackRuleSetRuleLike,
  WebpackTapableHookLike,
  WebpackUseEntryLike,
  WrappedArchitectBuilder
} from './builders/builder-contracts';
export { ARCHITECT_BUILDER_SYMBOL } from './builders/builder-contracts';
export type { CreateAngularCdiEsbuildPluginOptions } from './builders/cdi-esbuild-code-plugin';
export {
  createAngularCdiEsbuildPlugin,
  isTransformableConsumerPath
} from './builders/cdi-esbuild-code-plugin';
export { cdiPreNgtscWebpackLoader } from './builders/cdi-pre-ngtsc-loader';
export type { ApplyCdiWebpackOptions } from './builders/cdi-webpack-adapter';
export {
  applyCdiToWebpackConfig,
  CdiAngularWebpackPlugin,
  resolveLoaderPathFromModuleFile
} from './builders/cdi-webpack-adapter';
export type { LoadEsbuildPluginsOptions } from './builders/custom-delegate-resolver';
export { CustomBuilderExtensionResolver, chainWebpackTransform } from './builders/custom-delegate-resolver';
export type { RunCdiDevServerBuilderOptions } from './builders/dev-server-builder';
export { executeCdiDevServerBuilder, runCdiDevServerBuilder } from './builders/dev-server-builder';
export type {
  CreateCatalogFromCdiConfigOptions,
  SplitCdiBuilderInputResult,
  WrapArchitectBuilderOptions
} from './builders/host-package-loader';
export {
  createCatalogFromCdiConfig,
  ensureAngularExtensionConfig,
  splitCdiBuilderInput,
  WorkspaceAngularHostLoader,
  wrapArchitectBuilder
} from './builders/host-package-loader';
