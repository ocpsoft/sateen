/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { canonicalizeWorkspacePath, createIncrementalCompiler, loadProjectConfig } from './codegen';
import type { CdiConfig, IncrementalGenerateResult } from './codegen/models';

export type { CdiConfig, IncrementalGenerateResult };

/**
 * Source transformation output returned by {@link CdiBundlerTransformHook} in Vite and Rollup pipelines.
 */
export type CdiBundlerTransformResult =
  | {
      /**
       * Transformed JavaScript or TypeScript module source text.
       */
      readonly code: string;

      /**
       * Optional source map JSON string (or `null` when no source map is emitted).
       */
      readonly map?: string | null;
    }
  | string
  | null
  | undefined;

/**
 * Per-module source transformation callback delegated by {@link sateenPlugin}.
 */
export type CdiBundlerTransformHook = (
  code: string,
  id: string
) => CdiBundlerTransformResult | Promise<CdiBundlerTransformResult>;

/**
 * Vite HMR update payload passed to {@link CdiRollupVitePlugin.handleHotUpdate}.
 */
export type CdiRollupViteHotUpdateContext = {
  /**
   * Changed file path reported by Vite's dev server.
   */
  readonly file: string;
};

/**
 * Optional extension hooks accepted by {@link sateenPlugin}.
 */
export type CdiRollupVitePluginOptions = {
  /**
   * Optional module transform hook composed onto the returned Rollup/Vite plugin.
   */
  readonly transform?: CdiBundlerTransformHook;
};

/**
 * Minimal universal Rollup / Vite plugin contract returned by {@link sateenPlugin}.
 */
export interface CdiRollupVitePlugin {
  /**
   * Plugin identifier.
   */
  readonly name: string;

  /**
   * Runs container code generation at build start.
   */
  buildStart(): void;

  /**
   * Regenerates container module incrementally when a non-generated `.ts` source file changes during Vite HMR.
   *
   * @param ctx - Vite HMR file change context.
   */
  handleHotUpdate(ctx: CdiRollupViteHotUpdateContext): void;

  /**
   * Optional module source transformation hook delegated when {@link CdiRollupVitePluginOptions.transform} is configured.
   *
   * @param code - Input module source text.
   * @param id - Resolved module identifier.
   */
  transform?(code: string, id: string): CdiBundlerTransformResult | Promise<CdiBundlerTransformResult>;
}

/**
 * Structural `esbuild` `PluginBuild` lifecycle receiver passed to {@link CdiEsbuildPlugin.setup}.
 */
export interface CdiEsbuildPluginBuild {
  /**
   * Registers a callback executed before each `esbuild` compilation begins.
   *
   * @param callback - Pre-build hook invoked by `esbuild`.
   */
  onStart(callback: () => void): void;
}

/**
 * Minimal esbuild / tsup plugin contract returned by {@link sateenEsbuildPlugin}.
 */
export interface CdiEsbuildPlugin {
  /**
   * Plugin identifier.
   */
  readonly name: string;

  /**
   * Registers an `onStart` build hook on esbuild's `PluginBuild` object.
   *
   * @param build - `esbuild` plugin build lifecycle object.
   */
  setup(build: CdiEsbuildPluginBuild): void;
}

/**
 * Structural Tapable hook contract matching Webpack 5 `AsyncSeriesHook` (`tapAsync` / `tap`) and `SyncHook` (`tap`).
 *
 * @typeParam ArgType - Hook argument payload forwarded by Tapable.
 */
export interface CdiWebpackHookLike<ArgType = unknown> {
  /**
   * Registers a synchronous Tapable listener.
   *
   * @param name - Registered plugin name.
   * @param listener - Synchronous hook listener.
   */
  tap?(name: string, listener: (arg: ArgType) => void): void;

  /**
   * Registers a callback-based asynchronous Tapable listener (standard on Webpack 5 `beforeCompile` and `watchRun`).
   *
   * @param name - Registered plugin name.
   * @param listener - Asynchronous Tapable callback listener.
   */
  tapAsync?(name: string, listener: (arg: ArgType, callback: (error?: Error | null) => void) => void): void;
}

/**
 * Lifecycle hooks exposed on {@link CdiWebpackCompilerLike.hooks}.
 */
export type CdiWebpackHooksRecord = {
  /**
   * Fired before a compilation begins (both single-shot `webpack` builds and `watch` cycles).
   */
  readonly beforeCompile: CdiWebpackHookLike<unknown>;

  /**
   * Fired before each watch-mode compilation pass with `modifiedFiles` / `removedFiles` populated on the compiler.
   */
  readonly watchRun: CdiWebpackHookLike<CdiWebpackCompilerLike>;
};

/**
 * Structural Webpack 5 `Compiler` contract consumed by {@link CdiWebpackPlugin.apply}.
 */
export interface CdiWebpackCompilerLike {
  /**
   * Set of modified file paths populated by Webpack 5 during incremental `watchRun` rebuilds.
   */
  readonly modifiedFiles?: ReadonlySet<string>;

  /**
   * Set of deleted file paths populated by Webpack 5 during incremental `watchRun` rebuilds.
   */
  readonly removedFiles?: ReadonlySet<string>;

  /**
   * Webpack compiler lifecycle hooks (`beforeCompile` and `watchRun`).
   */
  readonly hooks: CdiWebpackHooksRecord;
}

/**
 * Optional plugin customization settings accepted by {@link sateenWebpackPlugin}.
 */
export type CdiWebpackPluginOptions = {
  /**
   * Custom Tapable plugin registration name (defaults to `'sateen-webpack'`).
   */
  readonly name?: string;

  /**
   * Optional observer invoked after each full or incremental container compilation pass.
   */
  readonly onRebuild?: (result: IncrementalGenerateResult) => void;
};

/**
 * Webpack 5 and Angular CLI custom-webpack compatible plugin contract returned by {@link sateenWebpackPlugin}.
 */
export interface CdiWebpackPlugin {
  /**
   * Plugin identifier registered with Tapable hooks.
   */
  readonly name: string;

  /**
   * Attaches `watchRun` and `beforeCompile` incremental CDI code generation hooks to `compiler`.
   *
   * @param compiler - Webpack 5 compiler instance.
   */
  apply(compiler: CdiWebpackCompilerLike): void;
}

const TRACKED_CONFIG_BASENAMES = new Set<string>([
  'beans.json',
  'cdi.config.json',
  'cdi.services.json',
  'package.json',
  'sateen.config.json',
  'sateen.config.ts'
]);

function attachWebpackHook<ArgType>(
  hook: CdiWebpackHookLike<ArgType>,
  pluginName: string,
  handler: (arg: ArgType) => void
): void {
  if (typeof hook.tapAsync === 'function') {
    hook.tapAsync(pluginName, (arg, callback) => {
      try {
        handler(arg);
        callback();
      } catch (err) {
        callback(err as Error);
      }
    });
    return;
  }
  const syncTap = hook.tap as (name: string, listener: (arg: ArgType) => void) => void;
  syncTap(pluginName, handler);
}

/**
 * Creates a Vite and Rollup compatible build/HMR plugin that keeps `cdi-container.gen.ts` synchronized via a stateful
 * incremental compiler session and optionally delegates per-module `transform(code, id)` hooks.
 *
 * @param config - Optional `@sateen/cdi` configuration.
 * @param options - Optional Rollup/Vite transform composition options.
 */
/* @__NO_SIDE_EFFECTS__ */
export function sateenPlugin(config: CdiConfig = {}, options?: CdiRollupVitePluginOptions): CdiRollupVitePlugin {
  const compiler = createIncrementalCompiler(config);
  const customTransform = options?.transform;

  return {
    name: 'sateen',
    buildStart(): void {
      compiler.compile();
    },
    handleHotUpdate(ctx: CdiRollupViteHotUpdateContext): void {
      const normalized = canonicalizeWorkspacePath(ctx.file);
      if (
        normalized.endsWith('.ts') &&
        !normalized.endsWith('.gen.ts') &&
        normalized !== compiler.outputPath &&
        (compiler.outputDir === undefined || !normalized.startsWith(`${compiler.outputDir}${path.sep}`))
      ) {
        compiler.compileChangedFile(normalized);
      }
    },
    ...(customTransform !== undefined
      ? {
          transform(code: string, id: string): CdiBundlerTransformResult | Promise<CdiBundlerTransformResult> {
            return customTransform(code, id);
          }
        }
      : {})
  };
}

/**
 * Creates an `esbuild` and `tsup` compatible build plugin that runs an incremental compiler session before bundling.
 *
 * @param config - Optional `@sateen/cdi` configuration.
 */
/* @__NO_SIDE_EFFECTS__ */
export function sateenEsbuildPlugin(config: CdiConfig = {}): CdiEsbuildPlugin {
  const compiler = createIncrementalCompiler(config);

  return {
    name: 'sateen-esbuild',
    setup(build: CdiEsbuildPluginBuild): void {
      build.onStart(() => {
        compiler.compile();
      });
    }
  };
}

/**
 * Creates a Webpack 5 and Angular builder compatible plugin hooking `watchRun` and `beforeCompile` to maintain
 * `cdi-container.gen.ts` incrementally via `modifiedFiles` / `removedFiles` without self-triggering `.gen.ts` loops.
 *
 * @param config - Optional `@sateen/cdi` configuration.
 * @param options - Optional plugin name and rebuild observer settings.
 */
/* @__NO_SIDE_EFFECTS__ */
export function sateenWebpackPlugin(config: CdiConfig = {}, options: CdiWebpackPluginOptions = {}): CdiWebpackPlugin {
  const baseRootDir = config.rootDir ?? process.cwd();
  const compiler = createIncrementalCompiler(loadProjectConfig(baseRootDir, config));
  const pluginName = options.name ?? 'sateen-webpack';
  let hasCompletedInitialCompile = false;
  let handledCurrentCycleInWatchRun = false;

  const compileWithFreshProjectConfig = (): void => {
    const result = compiler.compile(loadProjectConfig(baseRootDir, config));
    options.onRebuild?.(result);
  };

  return {
    name: pluginName,
    apply(webpackCompiler: CdiWebpackCompilerLike): void {
      attachWebpackHook(webpackCompiler.hooks.watchRun, pluginName, watchCompiler => {
        handledCurrentCycleInWatchRun = true;
        if (!hasCompletedInitialCompile) {
          hasCompletedInitialCompile = true;
          compileWithFreshProjectConfig();
          return;
        }

        const modified = watchCompiler.modifiedFiles;
        const removed = watchCompiler.removedFiles;
        if (modified === undefined && removed === undefined) {
          compileWithFreshProjectConfig();
          return;
        }

        const touchedPaths = new Set<string>([...(modified ?? []), ...(removed ?? [])]);
        let requiresFullCompile = false;
        const changedTsSourceFiles: string[] = [];

        for (const rawFile of touchedPaths) {
          const normalized = canonicalizeWorkspacePath(rawFile);
          if (
            normalized === compiler.outputPath ||
            normalized.endsWith('.gen.ts') ||
            (compiler.outputDir !== undefined && normalized.startsWith(`${compiler.outputDir}${path.sep}`))
          ) {
            continue;
          }
          if (TRACKED_CONFIG_BASENAMES.has(path.basename(normalized))) {
            requiresFullCompile = true;
            break;
          }
          if (normalized.endsWith('.ts')) {
            changedTsSourceFiles.push(normalized);
          }
        }

        if (requiresFullCompile) {
          compileWithFreshProjectConfig();
          return;
        }

        for (const tsFile of changedTsSourceFiles) {
          options.onRebuild?.(compiler.compileChangedFile(tsFile));
        }
      });

      attachWebpackHook(webpackCompiler.hooks.beforeCompile, pluginName, () => {
        if (handledCurrentCycleInWatchRun) {
          handledCurrentCycleInWatchRun = false;
          return;
        }
        hasCompletedInitialCompile = true;
        compileWithFreshProjectConfig();
      });
    }
  };
}
