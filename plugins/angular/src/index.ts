/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

export type {
  ActivatedRouteConfigLike,
  ActivatedRouteSnapshotLike,
  ProvideCdiChildScopeOptions,
  ProvideCdiRouteScopeOptions,
  RouterLike,
  RouterSubscribableLike,
  RouterSubscriptionLike
} from './child-scope-providers';
export { provideCdiChildScope, provideCdiRouteScope } from './child-scope-providers';
export type {
  AsyncContractToken,
  InjectLazyQualifierInput,
  InjectLazySignalOptions,
  LazyBeanSignal
} from './lazy-injection';
export { defineAsyncContract, defineLazyContract, injectLazy, injectLazySignal } from './lazy-injection';
export type {
  CdiBridgeBindingEntry,
  ContainerScopeBridgeOptions,
  ProvideCdiOptions,
  ProvideCdiScopeConfig
} from './scope-bridge';
export { ContainerScopeBridge, provideCdiScope } from './scope-bridge';
export { ComponentScoped, RouteScoped } from './scopes';
export type {
  AngularContractMetadata,
  AngularContractOptions,
  CdiAbstractToken,
  CdiBridgeLookup,
  CdiInjectOptions,
  CdiLookupToken,
  GenericContractSentinelMetadata
} from './tokens';
export {
  assertNotErasedGenericToken,
  CDI_CONTAINER_BRIDGE,
  createGenericContractSentinel,
  defineAngularContract,
  formatGenericTokenErasedMessage,
  readAngularContractMetadata,
  readGenericContractMetadata
} from './tokens';
