/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { type CdiConfig, type ContainerCompiler, createIncrementalCompiler } from '@sateen/cdi/codegen';
import { isTransformableConsumerPath } from './builders/cdi-esbuild-code-plugin';
import { createCatalogFromCdiConfig, ensureAngularExtensionConfig } from './builders/host-package-loader';
import {
  AngularConsumerTransformer,
  type AngularPreErasureTransformerOptions
} from './transform/angular-consumer-transformer';
import type { AngularTransformCatalog } from './transform/angular-transform-catalog';

/**
 * Minimal resolved Vite config shape inspected by {@link CdiAngularVitePlugin.configResolved}.
 */
export type ViteResolvedConfigLike = {
  /**
   * Resolved Vite workspace root directory.
   */
  readonly root?: string;
};

/**
 * Vite HMR update payload passed to {@link CdiAngularVitePlugin.handleHotUpdate}.
 */
export type ViteHotUpdateContext = {
  /**
   * Absolute path of the modified file.
   */
  readonly file: string;
};

/**
 * Transform output returned by {@link CdiAngularVitePlugin.transform}.
 */
export type ViteTransformResult = {
  /**
   * Rewritten TypeScript source text.
   */
  readonly code: string;

  /**
   * Source map placeholder (`null` when AST transform preserves logical line structure).
   */
  readonly map: null;
};

/**
 * Options accepted by {@link sateenAngularVitePlugin}.
 */
export type CdiAngularVitePluginOptions = AngularPreErasureTransformerOptions & {
  /**
   * Optional `@sateen/cdi` configuration overrides used during `buildStart` and `handleHotUpdate` code generation.
   */
  readonly cdiConfig?: CdiConfig;

  /**
   * Whether to run incremental `.gen.ts` + `.ng.gen.ts` code generation on `buildStart` and `handleHotUpdate` (defaults to `true`).
   */
  readonly runCodegen?: boolean;
};

/**
 * Pre-erasure Vite and Vitest plugin contract returned by {@link sateenAngularVitePlugin}.
 */
export interface CdiAngularVitePlugin {
  /**
   * Unique Vite plugin identifier (`'sateen-angular'`).
   */
  readonly name: string;

  /**
   * Enforces execution prior to `@analogjs/vite-plugin-angular` and Vite's built-in `esbuild` TypeScript transform.
   */
  readonly enforce: 'pre';

  /**
   * Captures Vite's resolved `root` directory when `options.rootDir` was not explicitly supplied.
   */
  configResolved(resolvedConfig: ViteResolvedConfigLike): void;

  /**
   * Executes initial incremental `.gen.ts` + `.ng.gen.ts` container compilation and invalidates the consumer transform catalog.
   */
  buildStart(): void;

  /**
   * Incrementally updates container codegen and the consumer transform catalog when a `.ts` source file changes during HMR.
   */
  handleHotUpdate(ctx: ViteHotUpdateContext): void;

  /**
   * Rewrites CDI pure-interface and generic `inject(...)`, `injectLazy(...)`, `injectLazySignal(...)`, and `@Component` pointcuts prior to type erasure.
   */
  transform(code: string, id: string): ViteTransformResult | null;
}

/**
 * Creates a Vite and Vitest (`@analogjs/vite-plugin-angular`) plugin that keeps `cdi-container.gen.ts` and `cdi-container.ng.gen.ts`
 * synchronized and runs pre-erasure consumer AST transforms inside `transform(code, id)`.
 *
 * @param options - Optional workspace root, `CdiConfig` overrides, transform catalog, and `runCodegen` toggle.
 */
/* @__NO_SIDE_EFFECTS__ */
export function sateenAngularVitePlugin(options: CdiAngularVitePluginOptions = {}): CdiAngularVitePlugin {
  const runCodegen = options.runCodegen !== false;
  let activeRootDir = options.rootDir;
  let compiler: ContainerCompiler | undefined;
  let catalog: AngularTransformCatalog | undefined = options.catalog;
  let transformer: AngularConsumerTransformer | undefined;

  const ensureSession = (): {
    readonly activeCompiler: ContainerCompiler | undefined;
    readonly activeCatalog: AngularTransformCatalog;
    readonly activeTransformer: AngularConsumerTransformer;
  } => {
    const resolvedRoot = activeRootDir ?? options.cdiConfig?.rootDir;
    if (runCodegen && compiler === undefined && resolvedRoot !== undefined) {
      const effectiveCfg = ensureAngularExtensionConfig(options.cdiConfig, { rootDir: resolvedRoot });
      compiler = createIncrementalCompiler(effectiveCfg);
    }
    if (catalog === undefined) {
      catalog = createCatalogFromCdiConfig(options.cdiConfig, {
        ...options,
        rootDir: resolvedRoot
      });
    }
    if (transformer === undefined) {
      transformer = new AngularConsumerTransformer({
        ...options,
        rootDir: resolvedRoot,
        catalog
      });
    }
    return {
      activeCompiler: compiler,
      activeCatalog: catalog,
      activeTransformer: transformer
    };
  };

  return {
    name: 'sateen-angular',
    enforce: 'pre',
    configResolved(resolvedConfig: ViteResolvedConfigLike): void {
      if (activeRootDir === undefined && resolvedConfig.root !== undefined) {
        activeRootDir = resolvedConfig.root;
      }
    },
    buildStart(): void {
      const { activeCompiler, activeCatalog } = ensureSession();
      if (activeCompiler !== undefined) {
        activeCompiler.compile();
      }
      activeCatalog.invalidate();
    },
    handleHotUpdate(ctx: ViteHotUpdateContext): void {
      const normalized = path.resolve(ctx.file);
      if (!normalized.endsWith('.ts') || normalized.endsWith('.gen.ts')) {
        return;
      }
      const { activeCompiler, activeCatalog } = ensureSession();
      if (activeCompiler !== undefined) {
        activeCompiler.compileChangedFile(normalized);
      }
      activeCatalog.refreshFile(normalized);
    },
    transform(code: string, id: string): ViteTransformResult | null {
      if (id.startsWith('\0')) {
        return null;
      }
      const cleanPath = id.split('?')[0];
      if (!isTransformableConsumerPath(cleanPath)) {
        return null;
      }
      const { activeTransformer } = ensureSession();
      const result = activeTransformer.transformSource(code, { filePath: cleanPath });
      if (!result.changed) {
        return null;
      }
      return {
        code: result.code,
        map: null
      };
    }
  };
}
