/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Sateen CDI (`@sateen/cdi`) — Compile-time JSR-365 / Jakarta CDI (Contexts and Dependency Injection)
 * implementation for TypeScript, an OCPsoft Open-Source Project.
 *
 * Implements standard CDI semantics (`@Inject`, `@ApplicationScoped`, `@RequestScoped`, `@Dependent`,
 * `@Produces`, `@Disposes`, `@Observes`, `@ObservesAsync`, `@Alternative`, `@Priority`, `@Specializes`,
 * `@Qualifier`, `@UseInterceptor`, `@Decorator`, `@Startup`, `Instance<T>`, `InjectionPoint`, `beans.json`)
 * compiled ahead-of-time into strict, zero-reflection, tree-shakable TypeScript.
 *
 * @packageDocumentation
 */
export {
  Alternative,
  Any,
  ApplicationScoped,
  AssistedFactory,
  bindInterceptor,
  ContainerRoot,
  Decorator,
  Default,
  Dependent,
  Disposes,
  defineQualifier,
  defineScope,
  defineStartup,
  defineStereotype,
  ensureMetadataSymbol,
  getBeanMetadata,
  Inject,
  Lazy,
  MapKey,
  Named,
  Named as NamedBean,
  Observes,
  ObservesAsync,
  PostConstruct,
  PreDestroy,
  Primary,
  Priority,
  Produces,
  Profile,
  type Qualified,
  Qualifier,
  RequestScoped,
  Scoped,
  SessionScoped,
  Singleton,
  Specializes,
  Startup,
  Typed,
  UseInterceptor,
  Vetoed
} from './decorators';
export type { CdiDeploymentErrorCode, CdiDiagnosticLocation } from './errors';
export { CdiDeploymentError, CdiSecurityError } from './errors';
export type { ConstructInterceptorStep } from './runtime/construct-interceptor';
export { invokeAroundConstruct } from './runtime/construct-interceptor';
export type { CdiContract, ContractMetadata, ContractOptions } from './runtime/contract-token';
export { CDI_CONTRACT_METADATA, defineContract, readContractMetadata } from './runtime/contract-token';
export type { InterceptedInterfaceStep } from './runtime/interface-interceptor-proxy';
export { createInterceptedInterfaceProxy } from './runtime/interface-interceptor-proxy';
export type { CreateLazyBeanProxyOptions } from './runtime/lazy-bean-proxy';
export { createLazyBeanProxy } from './runtime/lazy-bean-proxy';
export type { EventEmitterChannelResolution } from './runtime/qualifier-utils';
export {
  ANY_QUALIFIER,
  buildEventEmitterChannelKeys,
  canonicalizeQualifier,
  DEFAULT_QUALIFIER,
  formatQualifierRecord,
  formatQualifierSetKey,
  hasDefaultQualifier,
  isCustomStructuredQualifier,
  normalizeQualifierFilter,
  normalizeQualifierSet,
  parseCanonicalQualifierRecord,
  qualifierSetMatches,
  resolveObserverChannelKey,
  resolveStoredQualifiers
} from './runtime/qualifier-utils';
export type {
  AmbientGlobalHost,
  AmbientScopeStorage,
  AmbientScopeStorageConstructor,
  AttachStartupOptions,
  BuiltinAsyncHooksModule,
  ContainerScope,
  ContextualScopeHandle,
  EventEmitterOptions,
  HostInstantiationWrapper,
  ObserverRegistrationOptions,
  PluginContract,
  RuntimePluginCommonOptions,
  RuntimePluginRegistration,
  ScopedEventBusOptions,
  ScopedObserverRegistry,
  StartupCoordinator,
  StartupCoordinatorConfig,
  StartupRegistrationDescriptor,
  StaticMultiBindingCandidate,
  TokenInjectionResolver,
  ZeroArgPluginConstructor
} from './scope';
export {
  configureAmbientScopeStorage,
  createCdiInstance,
  createContainerScope,
  createDefaultAmbientScopeStorage,
  createLiteContainerScope,
  createNormalScopeProxy,
  createStartupCoordinator,
  definePluginContract,
  enterTokenInjectionContext,
  getActiveScope,
  getAmbientScopeStorage,
  HierarchicalScopedEventBus,
  inject,
  LexicalScopeStorage,
  requireActiveScope,
  resolveMultiBinding,
  runInScope,
  runScopeStartupTasks,
  ScopedPluginRegistry,
  withInjectedMembers,
  withInjectionContext,
  withTokenInjectionContext
} from './scope';
export type {
  Any as AnyBrand,
  Assisted,
  AsyncProvider,
  BeanRuntimeMetadata,
  BeanScope,
  BuiltInStartupPhase,
  CDI_SCOPE_EXTERNALS_BRAND,
  CdiExternals,
  CdiInstanceCandidate,
  CdiInstanceDescriptor,
  CdiScopeExternals,
  ClassInterceptorMetadata,
  ConcreteConstructor,
  Constructable,
  ConstructInvocationContext,
  Default as DefaultBrand,
  DefineQualifierOptions,
  DefineStartupOptions,
  Delegate,
  DiscoveryMode,
  EventEmitter,
  EventMetadata,
  InjectableToken,
  InjectionPoint,
  InjectionPointMemberKind,
  InjectOptions,
  Instance,
  InvocationContext,
  Lazy as LazyBrand,
  MapKeyValue,
  MethodInterceptor,
  MethodInterceptorMetadata,
  ObserveOptions,
  ObserverReception,
  ObserverRuntimeMetadata,
  ProducerMemberRuntimeMetadata,
  Provider,
  QualifierFilter,
  QualifierInput,
  QualifierRecord,
  QualifierSpecShape,
  QualifierTypeSpec,
  QualifierValue,
  ScopeOptions,
  StartupCustomSpecShape,
  StartupErrorHandler,
  StartupExecutionMode,
  StartupMetadataRecord,
  StartupOptions,
  StartupOptionValue,
  StartupPhaseContext,
  StartupPhaseHandler,
  StartupRequiredKeys,
  StartupRunFilter,
  StartupTask,
  StereotypeOptions,
  UnannotatedScope,
  UniversalBeanDecorator,
  UniversalClassDecorator,
  UniversalFieldDecorator,
  UniversalInterceptorDecorator,
  UniversalLazyDecorator,
  UniversalMethodDecorator,
  UniversalProducesDecorator
} from './types';
