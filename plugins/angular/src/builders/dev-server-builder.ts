/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AngularArchitectHostPackages,
  AngularDevServerBuilderFn,
  ArchitectBuilderContextLike,
  CdiAngularBuilderInput,
  EsbuildPluginLike,
  WebpackConfigurationLike,
  WrappedArchitectBuilder
} from './builder-contracts';
import { createAngularCdiEsbuildPlugin } from './cdi-esbuild-code-plugin';
import { applyCdiToWebpackConfig } from './cdi-webpack-adapter';
import { CustomBuilderExtensionResolver, chainWebpackTransform } from './custom-delegate-resolver';
import { splitCdiBuilderInput, WorkspaceAngularHostLoader, wrapArchitectBuilder } from './host-package-loader';

/**
 * Programmatic execution options accepted by {@link runCdiDevServerBuilder}.
 */
export type RunCdiDevServerBuilderOptions = {
  /**
   * Optional injected {@link AngularArchitectHostPackages} overriding `node_modules` lookup when `cdi.delegate` is omitted.
   */
  readonly hostPackages?: AngularArchitectHostPackages;

  /**
   * Optional extra `esbuild` `buildPlugins` appended after `@sateen/plugin-angular` and `cdi.esbuildPlugins`.
   */
  readonly buildPlugins?: readonly EsbuildPluginLike[];

  /**
   * Optional custom Webpack configuration transformer composed after `@sateen/plugin-angular` and `cdi.webpackConfig`.
   */
  readonly webpackConfiguration?: (
    config: WebpackConfigurationLike
  ) => WebpackConfigurationLike | Promise<WebpackConfigurationLike>;
};

/**
 * Executes Angular's `dev-server` builder (or a custom `cdi.delegate` builder) hooking both Vite/`esbuild` `buildPlugins`
 * (including `cdi.esbuildPlugins`) and Webpack `webpackConfiguration` transforms (including `cdi.webpackConfig`) so HMR
 * and consumer AST rewrites work automatically without a separate `sateen watch` process.
 *
 * @param input - Angular `dev-server` builder options plus optional `cdi` block.
 * @param context - Angular Architect `BuilderContext`.
 * @param options - Optional host package loader, `buildPlugins`, and `webpackConfiguration` transform.
 */
export function runCdiDevServerBuilder(
  input: CdiAngularBuilderInput,
  context: ArchitectBuilderContextLike,
  options?: RunCdiDevServerBuilderOptions
): unknown {
  const { angularOptions, cdiConfig, delegate, webpackConfig, esbuildPlugins } = splitCdiBuilderInput(input);
  const resolver = new CustomBuilderExtensionResolver(context.workspaceRoot);
  const serveDev: AngularDevServerBuilderFn =
    delegate !== undefined
      ? resolver.resolveDelegate<AngularDevServerBuilderFn>(delegate)
      : (options?.hostPackages ?? new WorkspaceAngularHostLoader(context.workspaceRoot)).loadDevServerBuilder();
  const declarativeWebpackTransform =
    webpackConfig !== undefined ? resolver.loadWebpackConfigTransform(webpackConfig) : undefined;
  const declarativePlugins =
    esbuildPlugins !== undefined ? resolver.loadEsbuildPlugins(esbuildPlugins, { angularOptions }) : [];
  const cdiEsbuildPlugin = createAngularCdiEsbuildPlugin({
    rootDir: context.workspaceRoot,
    cdiConfig
  });
  const userWebpackTransform = options?.webpackConfiguration;

  return serveDev(
    angularOptions,
    context,
    {
      webpackConfiguration: config => {
        const withCdi = applyCdiToWebpackConfig(config, {
          rootDir: context.workspaceRoot,
          cdiConfig
        });
        const afterDeclarative = chainWebpackTransform(
          withCdi,
          declarativeWebpackTransform !== undefined
            ? cfg => declarativeWebpackTransform(cfg, angularOptions)
            : undefined
        );
        return chainWebpackTransform(afterDeclarative, userWebpackTransform);
      }
    },
    {
      buildPlugins: [cdiEsbuildPlugin, ...declarativePlugins, ...(options?.buildPlugins ?? [])]
    }
  );
}

/**
 * Registered `@sateen/plugin-angular:dev-server` Architect builder entrypoint.
 */
export const executeCdiDevServerBuilder: WrappedArchitectBuilder<CdiAngularBuilderInput> =
  /* @__PURE__ */ wrapArchitectBuilder((input, context) => runCdiDevServerBuilder(input, context));

export default executeCdiDevServerBuilder;
