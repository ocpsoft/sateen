/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { ContainerRoot, PostConstruct, Singleton } from '@sateen/cdi';

/**
 * Asynchronous `@ContainerRoot('WarmupSlice')` entrypoint whose `async @PostConstruct()` triggers `@sateen`'s
 * compile-time async lifecycle guard (omitting synchronous `createWarmupSliceContainer`).
 */
@Singleton()
@ContainerRoot('WarmupSlice')
export class AsyncCatalogWarmupEndpoint {
  /**
   * Bundle marker used by tree-shaking tests to verify slice isolation.
   */
  public static readonly SLICE_MARKER = 'WARMUP_SLICE_MARKER';

  /**
   * Whether the asynchronous catalog warmup hook has completed.
   */
  public warmedUp = false;

  @PostConstruct()
  public async warmCatalog(): Promise<void> {
    await Promise.resolve(AsyncCatalogWarmupEndpoint.SLICE_MARKER);
    this.warmedUp = true;
  }
}
