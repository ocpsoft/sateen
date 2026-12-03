/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * React CDI scope providers (`<CdiScopeProvider>`, `<CdiChildScope>`) and synchronous (`useBean`) / `<Suspense>`-integrated (`useLazyBean`) hooks for `@sateen/cdi`.
 *
 * @module @sateen/plugin-react
 */

export type {
  AsyncBeanResolver,
  ReactBeanTarget,
  ReactCdiBindingEntry,
  ReactCdiBridge,
  ReactContainerFacade,
  ReactLazyBeanTarget,
  ReactScopeInput,
  SyncBeanResolver
} from './bridge';
export { ContainerScopeReactBridge, isPlainBeanResolverFunction, toReactCdiBridge } from './bridge';
export type { CdiChildScopeProps, CdiScopeProviderProps } from './context';
export { CdiChildScope, CdiScopeProvider, requireReactCdiBridge, shallowEqualExternals } from './context';
export type { LazyCacheOwnerInput } from './hooks';
export { evictLazyBeanCache, useBean, useCdiScope, useLazyBean } from './hooks';
