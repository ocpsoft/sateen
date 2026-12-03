/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import type { CdiConfig, CdiExtension } from '@sateen/cdi/codegen';
import { createAngularCdiExtension } from '../codegen/angular-cdi-extension';
import {
  type AngularTransformCatalog,
  type AngularTransformCatalogOptions,
  createAngularTransformCatalog
} from '../transform/angular-transform-catalog';
import {
  type AngularApplicationBuilderFn,
  type AngularArchitectHostPackages,
  type AngularBrowserBuilderFn,
  type AngularDevServerBuilderFn,
  ARCHITECT_BUILDER_SYMBOL,
  type ArchitectBuilderContextLike,
  type CdiAngularBuilderInput,
  type CdiBuilderDelegateSpec,
  type WrappedArchitectBuilder
} from './builder-contracts';

/**
 * Options accepted by {@link wrapArchitectBuilder}.
 */
export type WrapArchitectBuilderOptions = {
  /**
   * Optional anchor file path passed to `createRequire(...)` when probing for `@angular-devkit/architect` (defaults to `<cwd>/package.json`).
   */
  readonly resolveFrom?: string;
};

/**
 * Wraps a builder handler function using `@angular-devkit/architect`'s `createBuilder` when installed in the host workspace,
 * falling back to an import-safe `Symbol.for('@angular-devkit/architect:builder')` descriptor when `@angular-devkit/architect` is absent.
 *
 * @param handler - Builder execution function accepting `(input, context)`.
 * @param options - Optional module resolution anchor path.
 */
/* @__NO_SIDE_EFFECTS__ */
export function wrapArchitectBuilder<OptionsType extends Record<string, unknown> = CdiAngularBuilderInput>(
  handler: (input: OptionsType, context: ArchitectBuilderContextLike) => unknown,
  options?: WrapArchitectBuilderOptions
): WrappedArchitectBuilder<OptionsType> {
  const anchor = options?.resolveFrom ?? path.join(process.cwd(), 'package.json');
  try {
    const req = createRequire(anchor);
    const architectMod = req('@angular-devkit/architect') as {
      readonly createBuilder: (
        fn: (input: OptionsType, context: ArchitectBuilderContextLike) => unknown
      ) => WrappedArchitectBuilder<OptionsType>;
    };
    return architectMod.createBuilder(handler);
  } catch {
    return {
      handler,
      [ARCHITECT_BUILDER_SYMBOL]: true
    };
  }
}

/**
 * Ensures `@sateen/plugin-angular`'s `AngularCdiExtension` is included in `baseConfig.extensions` without duplicating it when already present.
 *
 * @param baseConfig - Optional user-supplied `CdiConfig` overrides.
 * @param options - Workspace root directory bound onto the merged config.
 */
export function ensureAngularExtensionConfig(
  baseConfig: CdiConfig | undefined,
  options: { readonly rootDir: string }
): CdiConfig {
  const existingExtensions: readonly CdiExtension[] = baseConfig?.extensions ?? [];
  const hasAngularExt = existingExtensions.some(ext => ext.name === '@sateen/plugin-angular/codegen');
  const extensions = hasAngularExt ? existingExtensions : [...existingExtensions, createAngularCdiExtension()];
  return {
    ...baseConfig,
    rootDir: baseConfig?.rootDir ?? options.rootDir,
    extensions
  };
}

/**
 * Options accepted by {@link createCatalogFromCdiConfig}.
 */
export type CreateCatalogFromCdiConfigOptions = AngularTransformCatalogOptions & {
  /**
   * Optional pre-built {@link AngularTransformCatalog} reused directly when provided.
   */
  readonly catalog?: AngularTransformCatalog;
};

/**
 * Builds or reuses an {@link AngularTransformCatalog} from a {@link CdiConfig} and optional overrides.
 *
 * @param cdiConfig - Optional `@sateen/cdi` configuration block.
 * @param options - Optional workspace root, explicit catalog, and catalog option overrides.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createCatalogFromCdiConfig(
  cdiConfig: CdiConfig | undefined,
  options: CreateCatalogFromCdiConfigOptions = {}
): AngularTransformCatalog {
  if (options.catalog !== undefined) {
    return options.catalog;
  }
  const { catalog: _unused, ...restOptions } = options;
  return createAngularTransformCatalog({
    rootDir: restOptions.rootDir ?? cdiConfig?.rootDir,
    tsconfig: restOptions.tsconfig ?? cdiConfig?.tsconfig,
    scan: restOptions.scan ?? cdiConfig?.scan,
    exclude: restOptions.exclude ?? cdiConfig?.exclude,
    spiPackages: restOptions.spiPackages ?? cdiConfig?.spiPackages,
    autoDiscoverPackages: restOptions.autoDiscoverPackages ?? cdiConfig?.autoDiscoverPackages,
    importExtension: restOptions.importExtension ?? cdiConfig?.importExtension,
    contracts: restOptions.contracts,
    genericBeans: restOptions.genericBeans,
    componentPointcuts:
      restOptions.componentPointcuts ??
      cdiConfig?.angular?.componentPointcuts ??
      cdiConfig?.plugins?.angular?.componentPointcuts
  });
}

/**
 * Separates the `@sateen`-specific `cdi` property (including declarative `delegate`, `webpackConfig`, and `esbuildPlugins`)
 * from standard Angular CLI builder options.
 */
export type SplitCdiBuilderInputResult = {
  /**
   * Standard Angular CLI builder options with `cdi` removed.
   */
  readonly angularOptions: Record<string, unknown>;

  /**
   * Extracted `@sateen` configuration overrides when present.
   */
  readonly cdiConfig: CdiConfig | undefined;

  /**
   * Optional declarative custom builder delegate configured on `cdi.delegate`.
   */
  readonly delegate?: CdiBuilderDelegateSpec;

  /**
   * Optional declarative Webpack config transform module path configured on `cdi.webpackConfig`.
   */
  readonly webpackConfig?: string;

  /**
   * Optional declarative `esbuild` plugin module paths configured on `cdi.esbuildPlugins`.
   */
  readonly esbuildPlugins?: readonly string[];
};

/**
 * Separates the `@sateen`-specific `cdi` property from standard Angular CLI builder options.
 *
 * @param rawInput - Combined builder options received from `angular.json` or programmatic invocation.
 */
export function splitCdiBuilderInput(rawInput: CdiAngularBuilderInput): SplitCdiBuilderInputResult {
  const { cdi, ...angularOptions } = rawInput;
  if (cdi === undefined) {
    return {
      angularOptions,
      cdiConfig: undefined
    };
  }
  const { delegate, webpackConfig, esbuildPlugins, ...cdiConfig } = cdi;
  return {
    angularOptions,
    cdiConfig,
    delegate,
    webpackConfig,
    esbuildPlugins
  };
}

/**
 * Default {@link AngularArchitectHostPackages} implementation resolving `@angular/build` and `@angular-devkit/build-angular`
 * from the consumer Angular workspace's `node_modules` via `createRequire`.
 */
export class WorkspaceAngularHostLoader implements AngularArchitectHostPackages {
  private readonly workspaceRequire: NodeRequire;

  /**
   * Creates a {@link WorkspaceAngularHostLoader} anchored to `workspaceRoot`.
   *
   * @param workspaceRoot - Absolute Angular workspace root directory.
   */
  public constructor(private readonly workspaceRoot: string) {
    this.workspaceRequire = createRequire(path.join(path.resolve(workspaceRoot), 'package.json'));
  }

  /**
   * Resolves `buildApplication` from `@angular/build` (Angular 18+) or `@angular-devkit/build-angular` (Angular 17+).
   */
  public loadApplicationBuilder(): AngularApplicationBuilderFn {
    const ngBuild = this.tryRequireRecord('@angular/build');
    if (typeof ngBuild?.buildApplication === 'function') {
      return ngBuild.buildApplication as AngularApplicationBuilderFn;
    }
    const devkitBuild = this.tryRequireRecord('@angular-devkit/build-angular');
    if (typeof devkitBuild?.buildApplication === 'function') {
      return devkitBuild.buildApplication as AngularApplicationBuilderFn;
    }
    throw new Error(
      `[CDI:ANGULAR_BUILDER_HOST_MISSING] Could not resolve 'buildApplication' from '@angular/build' or '@angular-devkit/build-angular' in workspace '${this.workspaceRoot}'. Install '@angular/build' in your Angular workspace to use '@sateen/plugin-angular:application'.`
    );
  }

  /**
   * Resolves `executeBrowserBuilder` or `buildWebpackBrowser` from `@angular-devkit/build-angular`.
   */
  public loadBrowserBuilder(): AngularBrowserBuilderFn {
    const devkitBuild = this.tryRequireRecord('@angular-devkit/build-angular');
    if (typeof devkitBuild?.executeBrowserBuilder === 'function') {
      return devkitBuild.executeBrowserBuilder as AngularBrowserBuilderFn;
    }
    if (typeof devkitBuild?.buildWebpackBrowser === 'function') {
      return devkitBuild.buildWebpackBrowser as AngularBrowserBuilderFn;
    }
    throw new Error(
      `[CDI:ANGULAR_BUILDER_HOST_MISSING] Could not resolve '@angular-devkit/build-angular' in workspace '${this.workspaceRoot}'. Install '@angular-devkit/build-angular' in your Angular workspace to use '@sateen/plugin-angular:browser'.`
    );
  }

  /**
   * Resolves `executeDevServerBuilder` from `@angular-devkit/build-angular` or `@angular/build`.
   */
  public loadDevServerBuilder(): AngularDevServerBuilderFn {
    const devkitBuild = this.tryRequireRecord('@angular-devkit/build-angular');
    if (typeof devkitBuild?.executeDevServerBuilder === 'function') {
      return devkitBuild.executeDevServerBuilder as AngularDevServerBuilderFn;
    }
    const ngBuild = this.tryRequireRecord('@angular/build');
    if (typeof ngBuild?.executeDevServerBuilder === 'function') {
      return ngBuild.executeDevServerBuilder as AngularDevServerBuilderFn;
    }
    throw new Error(
      `[CDI:ANGULAR_BUILDER_HOST_MISSING] Could not resolve 'executeDevServerBuilder' from '@angular-devkit/build-angular' or '@angular/build' in workspace '${this.workspaceRoot}'. Install '@angular-devkit/build-angular' or '@angular/build' to use '@sateen/plugin-angular:dev-server'.`
    );
  }

  private tryRequireRecord(moduleId: string): Readonly<Record<string, unknown>> | undefined {
    try {
      return this.workspaceRequire(moduleId) as Readonly<Record<string, unknown>>;
    } catch {
      return undefined;
    }
  }
}
