/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { inject, type Provider, type ProviderToken } from '@angular/core';
import type { TestDeployment } from '@sateen/test-harness';
import { CDI_CONTAINER_BRIDGE, type CdiLookupToken } from '../tokens';

/**
 * Optional configuration accepted by `provideTestDeployment`.
 */
export type ProvideTestDeploymentOptions = {
  /**
   * Optional additional runtime tokens (`CdiContract<T>`, `abstract class`, concrete bean constructor, or `InjectionToken<T>`) to expose as Angular providers alongside `deployment.runtimeTokens`.
   */
  readonly tokens?: readonly ProviderToken<unknown>[];

  /**
   * Whether `TestBed.resetTestingModule()` (via Angular's `DestroyRef`) automatically calls `deployment.dispose()` (defaults to `true`; idempotent alongside `await using deployment = ...`).
   */
  readonly disposeOnReset?: boolean;
};

/**
 * Maps synchronous runtime tokens (`CdiContract<T>`, `abstract class` supertypes, concrete bean constructors, and explicit `ProviderToken`s) from a {@link TestDeployment} into Angular `Provider` entries.
 */
export class DeploymentTokenMapper {
  /**
   * Builds deduplicated Angular `Provider` factories delegating resolution to the active {@link CDI_CONTAINER_BRIDGE}.
   *
   * @param deployment - Live {@link TestDeployment} returned by `TestDeployment.create()...boot()`.
   * @param extraTokens - Optional explicit tokens merged after `deployment.runtimeTokens`.
   */
  public mapDeploymentProviders(
    deployment: TestDeployment,
    extraTokens?: readonly ProviderToken<unknown>[]
  ): Provider[] {
    const providers: Provider[] = [];
    const seen = new Set<object>();
    const candidates: readonly ProviderToken<unknown>[] = [
      ...((deployment.runtimeTokens ?? []) as readonly ProviderToken<unknown>[]),
      ...((deployment.erasedGenericTokens ?? []).map(item => item.token) as readonly ProviderToken<unknown>[]),
      ...(extraTokens ?? [])
    ];

    for (const token of candidates) {
      const tokenObj = token as unknown as object;
      if (seen.has(tokenObj)) {
        continue;
      }
      seen.add(tokenObj);
      providers.push({
        provide: token,
        useFactory: () => inject(CDI_CONTAINER_BRIDGE).get(token as CdiLookupToken<unknown>)
      });
    }

    return providers;
  }
}
