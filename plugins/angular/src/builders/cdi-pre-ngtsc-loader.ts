/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { AngularConsumerTransformer } from '../transform/angular-consumer-transformer';
import type { CdiPreNgtscLoaderOptions, WebpackLoaderContextLike } from './builder-contracts';
import { isTransformableConsumerPath } from './cdi-esbuild-code-plugin';
import { createCatalogFromCdiConfig } from './host-package-loader';

const standaloneTransformersByRoot = new Map<string, AngularConsumerTransformer>();

function getOrCreateStandaloneTransformer(options: CdiPreNgtscLoaderOptions): AngularConsumerTransformer {
  if (options.transformer !== undefined) {
    return options.transformer;
  }
  if (options.catalog !== undefined) {
    return new AngularConsumerTransformer({ catalog: options.catalog });
  }
  const cacheKey = options.rootDir ?? '';
  const cached = standaloneTransformersByRoot.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const catalog = createCatalogFromCdiConfig(options.cdiConfig, { rootDir: options.rootDir });
  const created = new AngularConsumerTransformer({ rootDir: options.rootDir, catalog });
  standaloneTransformersByRoot.set(cacheKey, created);
  return created;
}

/**
 * Pre-`@ngtools/webpack` Webpack 5 source loader rewriting pure-interface and generic `inject(...)`, `injectLazy(...)`,
 * and `injectLazySignal(...)` call sites, stripping synthetic value imports, and weaving `@Component` pointcuts prior to `ngtsc` compilation.
 *
 * @param sourceText - Raw TypeScript consumer source text passed by Webpack.
 */
export function cdiPreNgtscWebpackLoader(this: WebpackLoaderContextLike, sourceText: string): string {
  if (!isTransformableConsumerPath(this.resourcePath)) {
    return sourceText;
  }
  const loaderOptions = this.getOptions();
  const transformer = getOrCreateStandaloneTransformer(loaderOptions);
  return transformer.transformSource(sourceText, { filePath: this.resourcePath }).code;
}

export default cdiPreNgtscWebpackLoader;
