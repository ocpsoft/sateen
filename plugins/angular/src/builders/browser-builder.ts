/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AngularArchitectHostPackages,
  AngularBrowserBuilderFn,
  ArchitectBuilderContextLike,
  CdiAngularBuilderInput,
  WebpackConfigurationLike,
  WrappedArchitectBuilder
} from './builder-contracts';
import { applyCdiToWebpackConfig } from './cdi-webpack-adapter';
import { CustomBuilderExtensionResolver, chainWebpackTransform } from './custom-delegate-resolver';
import { splitCdiBuilderInput, WorkspaceAngularHostLoader, wrapArchitectBuilder } from './host-package-loader';

/**
 * Programmatic execution options accepted by {@link runCdiBrowserBuilder}.
 */
export type RunCdiBrowserBuilderOptions = {
  /**
   * Optional injected {@link AngularArchitectHostPackages} overriding `node_modules` lookup when `cdi.delegate` is omitted.
   */
  readonly hostPackages?: AngularArchitectHostPackages;

  /**
   * Optional custom Webpack configuration transformer composed after `@sateen/plugin-angular` and `cdi.webpackConfig`.
   */
  readonly webpackConfiguration?: (
    config: WebpackConfigurationLike
  ) => WebpackConfigurationLike | Promise<WebpackConfigurationLike>;
};

/**
 * Executes `@angular-devkit/build-angular`'s Webpack `browser` builder (or a custom `cdi.delegate` builder) with
 * `CdiAngularWebpackPlugin`, a `pre`-enforced `cdiPreNgtscWebpackLoader` rule running prior to `@ngtools/webpack`,
 * and optional `cdi.webpackConfig` chaining.
 *
 * @param input - Angular `browser` builder options plus optional `cdi` block.
 * @param context - Angular Architect `BuilderContext`.
 * @param options - Optional host package loader and downstream `webpackConfiguration` hook.
 */
export function runCdiBrowserBuilder(
  input: CdiAngularBuilderInput,
  context: ArchitectBuilderContextLike,
  options?: RunCdiBrowserBuilderOptions
): unknown {
  const { angularOptions, cdiConfig, delegate, webpackConfig } = splitCdiBuilderInput(input);
  const resolver = new CustomBuilderExtensionResolver(context.workspaceRoot);
  const buildBrowser: AngularBrowserBuilderFn =
    delegate !== undefined
      ? resolver.resolveDelegate<AngularBrowserBuilderFn>(delegate)
      : (options?.hostPackages ?? new WorkspaceAngularHostLoader(context.workspaceRoot)).loadBrowserBuilder();
  const declarativeWebpackTransform =
    webpackConfig !== undefined ? resolver.loadWebpackConfigTransform(webpackConfig) : undefined;
  const userWebpackTransform = options?.webpackConfiguration;

  return buildBrowser(angularOptions, context, {
    webpackConfiguration: config => {
      const withCdi = applyCdiToWebpackConfig(config, {
        rootDir: context.workspaceRoot,
        cdiConfig
      });
      const afterDeclarative = chainWebpackTransform(
        withCdi,
        declarativeWebpackTransform !== undefined ? cfg => declarativeWebpackTransform(cfg, angularOptions) : undefined
      );
      return chainWebpackTransform(afterDeclarative, userWebpackTransform);
    }
  });
}

/**
 * Registered `@sateen/plugin-angular:browser` Architect builder entrypoint.
 */
export const executeCdiBrowserBuilder: WrappedArchitectBuilder<CdiAngularBuilderInput> =
  /* @__PURE__ */ wrapArchitectBuilder((input, context) => runCdiBrowserBuilder(input, context));

export default executeCdiBrowserBuilder;
