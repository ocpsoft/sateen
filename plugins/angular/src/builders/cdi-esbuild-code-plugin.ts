/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { type CdiConfig, createIncrementalCompiler } from '@sateen/cdi/codegen';
import { AngularConsumerTransformer } from '../transform/angular-consumer-transformer';
import type { AngularTransformCatalog } from '../transform/angular-transform-catalog';
import type { EsbuildPluginLike } from './builder-contracts';
import { createCatalogFromCdiConfig, ensureAngularExtensionConfig } from './host-package-loader';

const TS_SOURCE_FILTER = /\.(?:[cm]?ts|tsx)$/;
const NODE_MODULES_SEGMENT_PATTERN = /[\\/]node_modules[\\/]/;

/**
 * Checks whether `filePath` is a non-declaration, non-generated consumer TypeScript file outside `node_modules`.
 *
 * @param filePath - Candidate source file path.
 */
export function isTransformableConsumerPath(filePath: string): boolean {
  if (!TS_SOURCE_FILTER.test(filePath)) {
    return false;
  }
  if (filePath.endsWith('.d.ts') || filePath.endsWith('.gen.ts')) {
    return false;
  }
  if (NODE_MODULES_SEGMENT_PATTERN.test(filePath)) {
    return false;
  }
  return true;
}

/**
 * Options accepted by {@link createAngularCdiEsbuildPlugin}.
 */
export type CreateAngularCdiEsbuildPluginOptions = {
  /**
   * Angular workspace root directory.
   */
  readonly rootDir: string;

  /**
   * Optional `@sateen/cdi` configuration overrides.
   */
  readonly cdiConfig?: CdiConfig;

  /**
   * Optional pre-built {@link AngularTransformCatalog} shared across plugins.
   */
  readonly catalog?: AngularTransformCatalog;
};

/**
 * Creates an `esbuild` plugin for Angular's `application` and `dev-server` builders that runs incremental `.gen.ts` + `.ng.gen.ts`
 * code generation on `onStart` and applies pre-erasure CDI consumer AST transforms on `onLoad`.
 *
 * @param options - Workspace root, optional `CdiConfig` overrides, and optional shared catalog.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createAngularCdiEsbuildPlugin(options: CreateAngularCdiEsbuildPluginOptions): EsbuildPluginLike {
  const effectiveConfig = ensureAngularExtensionConfig(options.cdiConfig, { rootDir: options.rootDir });
  const compiler = createIncrementalCompiler(effectiveConfig);
  const catalog = createCatalogFromCdiConfig(effectiveConfig, {
    rootDir: effectiveConfig.rootDir,
    catalog: options.catalog
  });
  const transformer = new AngularConsumerTransformer({ catalog });

  return {
    name: 'sateen-angular-esbuild',
    setup(build): void {
      build.onStart(() => {
        compiler.compile();
        catalog.invalidate();
      });

      build.onLoad({ filter: TS_SOURCE_FILTER }, args => {
        if (!isTransformableConsumerPath(args.path)) {
          return undefined;
        }
        const sourceText = fs.readFileSync(args.path, 'utf8');
        const transformed = transformer.transformSource(sourceText, { filePath: args.path });
        if (!transformed.changed) {
          return undefined;
        }
        return {
          contents: transformed.code,
          loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts'
        };
      });
    }
  };
}
