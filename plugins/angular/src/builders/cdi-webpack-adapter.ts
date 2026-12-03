/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type CdiConfig, type ContainerCompiler, createIncrementalCompiler } from '@sateen/cdi/codegen';
import { AngularConsumerTransformer } from '../transform/angular-consumer-transformer';
import type { AngularTransformCatalog } from '../transform/angular-transform-catalog';
import type {
  WebpackCompilerLike,
  WebpackConfigurationLike,
  WebpackPluginInstanceLike,
  WebpackRuleSetRuleLike
} from './builder-contracts';
import { createCatalogFromCdiConfig, ensureAngularExtensionConfig } from './host-package-loader';

const TS_RULE_TEST = /\.(?:[cm]?ts|tsx)$/;
const TS_RULE_EXCLUDE = /(?:[\\/]node_modules[\\/]|(?:\.d|\.gen)\.ts$)/;

/**
 * Resolves the sibling `cdi-pre-ngtsc-loader` filesystem path relative to an active `@sateen/plugin-angular` module path.
 *
 * @param moduleFilePath - Absolute file path of the executing builder or adapter module.
 */
export function resolveLoaderPathFromModuleFile(moduleFilePath: string): string {
  const currentDir = path.dirname(moduleFilePath);
  if (moduleFilePath.endsWith('.ts')) {
    return path.join(currentDir, 'cdi-pre-ngtsc-loader.ts');
  }
  if (path.basename(currentDir) === 'builders') {
    return path.join(currentDir, 'webpack-loader.cjs');
  }
  return path.join(currentDir, 'builders', 'webpack-loader.cjs');
}

/**
 * Options accepted by {@link CdiAngularWebpackPlugin} and {@link applyCdiToWebpackConfig}.
 */
export type ApplyCdiWebpackOptions = {
  /**
   * Angular workspace root directory.
   */
  readonly rootDir: string;

  /**
   * Optional `@sateen/cdi` configuration overrides.
   */
  readonly cdiConfig?: CdiConfig;

  /**
   * Optional pre-built {@link AngularTransformCatalog}.
   */
  readonly catalog?: AngularTransformCatalog;

  /**
   * Optional explicit filesystem path to the pre-`ngtsc` Webpack loader module.
   */
  readonly loaderPath?: string;
};

/**
 * Webpack 5 compiler plugin running incremental `sateen` `.gen.ts` + `.ng.gen.ts` generation on `beforeCompile` and `watchRun`.
 */
export class CdiAngularWebpackPlugin implements WebpackPluginInstanceLike {
  /**
   * Active incremental container compiler session.
   */
  public readonly compiler: ContainerCompiler;

  /**
   * Active consumer AST transform catalog synchronized across watch cycles.
   */
  public readonly catalog: AngularTransformCatalog;

  /**
   * Shared consumer AST transformer used by {@link cdiPreNgtscWebpackLoader}.
   */
  public readonly transformer: AngularConsumerTransformer;

  private handledInWatchRun = false;

  /**
   * Creates a {@link CdiAngularWebpackPlugin} instance.
   *
   * @param options - Workspace root, optional `CdiConfig` overrides, and optional shared catalog.
   */
  public constructor(options: ApplyCdiWebpackOptions) {
    const effectiveConfig = ensureAngularExtensionConfig(options.cdiConfig, { rootDir: options.rootDir });
    this.compiler = createIncrementalCompiler(effectiveConfig);
    this.catalog = createCatalogFromCdiConfig(effectiveConfig, {
      rootDir: effectiveConfig.rootDir,
      catalog: options.catalog
    });
    this.transformer = new AngularConsumerTransformer({ catalog: this.catalog });
  }

  /**
   * Registers `watchRun` and `beforeCompile` taps on `webpackCompiler`.
   *
   * @param webpackCompiler - Active Webpack 5 compiler instance.
   */
  public apply(webpackCompiler: WebpackCompilerLike): void {
    webpackCompiler.hooks.watchRun.tap('CdiAngularWebpackPlugin', comp => {
      const changedTsFiles = new Set<string>();
      for (const file of comp.modifiedFiles ?? []) {
        const normalized = path.resolve(file);
        if (normalized.endsWith('.ts') && !normalized.endsWith('.gen.ts')) {
          changedTsFiles.add(normalized);
        }
      }
      for (const file of comp.removedFiles ?? []) {
        const normalized = path.resolve(file);
        if (normalized.endsWith('.ts') && !normalized.endsWith('.gen.ts')) {
          changedTsFiles.add(normalized);
        }
      }
      if (changedTsFiles.size > 0) {
        for (const changedPath of changedTsFiles) {
          this.compiler.compileChangedFile(changedPath);
          this.catalog.refreshFile(changedPath);
        }
        this.handledInWatchRun = true;
      }
    });

    webpackCompiler.hooks.beforeCompile.tap('CdiAngularWebpackPlugin', () => {
      if (this.handledInWatchRun) {
        this.handledInWatchRun = false;
        return;
      }
      this.compiler.compile();
      this.catalog.invalidate();
    });
  }
}

/**
 * Injects {@link CdiAngularWebpackPlugin} and a `pre`-enforced {@link cdiPreNgtscWebpackLoader} rule (running strictly before `@ngtools/webpack`)
 * onto `webpackConfig`.
 *
 * @param webpackConfig - Base Webpack 5 configuration synthesized by `@angular-devkit/build-angular`.
 * @param options - Workspace root, `CdiConfig` overrides, and optional loader path.
 */
/* @__NO_SIDE_EFFECTS__ */
export function applyCdiToWebpackConfig(
  webpackConfig: WebpackConfigurationLike,
  options: ApplyCdiWebpackOptions
): WebpackConfigurationLike {
  const cdiPlugin = new CdiAngularWebpackPlugin(options);
  const preLoaderRule: WebpackRuleSetRuleLike = {
    enforce: 'pre',
    test: TS_RULE_TEST,
    exclude: TS_RULE_EXCLUDE,
    use: [
      {
        loader: options.loaderPath ?? resolveLoaderPathFromModuleFile(fileURLToPath(import.meta.url)),
        options: {
          rootDir: options.rootDir,
          transformer: cdiPlugin.transformer
        }
      }
    ]
  };

  const existingRules = webpackConfig.module?.rules ?? [];
  const existingPlugins = webpackConfig.plugins ?? [];

  return {
    ...webpackConfig,
    module: {
      ...webpackConfig.module,
      rules: [preLoaderRule, ...existingRules]
    },
    plugins: [...existingPlugins, cdiPlugin]
  };
}
