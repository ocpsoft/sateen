/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

export type {
  CdiAngularComponentInterceptorConfig,
  CdiAngularComponentPointcut,
  CdiAngularHostDirectiveConfig,
  CdiAngularPluginConfig,
  CdiAngularPointcutOptionValue
} from '@sateen/cdi/codegen';
export type { EmitAngularBridgeOptions } from './codegen/angular-bridge-emitter';
export { AngularBridgeEmitter } from './codegen/angular-bridge-emitter';
export type {
  AngularCdiExtensionOptions,
  GeneratedAngularBridgeFile
} from './codegen/angular-cdi-extension';
export {
  AngularCdiExtension,
  createAngularCdiExtension,
  createAutoDiscoveredCdiExtension,
  DEFAULT_ANGULAR_CONTAINER_OUTPUT,
  deriveAngularOutputPath,
  generateAngularBridge
} from './codegen/angular-cdi-extension';
export type {
  BarrelExportTypeViolation,
  ScannedAngularBinding,
  ScannedAngularGraphResult,
  ScannedAngularSurface,
  ScannedExternalSlot,
  ScannedInterfaceAugmentation,
  ScannedNamedScopeProvider,
  ScannedTokenImport
} from './codegen/angular-contract-scanner';
export { AngularContractScanner } from './codegen/angular-contract-scanner';
export type {
  ScannedAngularStartupConfig,
  ScannedAngularStartupErrorHandler,
  ScannedAngularStartupPhaseHandler,
  ScannedAngularStartupTask
} from './codegen/angular-scanner-models';
export { BarrelExportTypeDetector } from './codegen/barrel-export-type-detector';
export type {
  AngularPreErasureTransformerOptions,
  TransformAngularConsumerResult,
  TransformAngularConsumerSourceOptions
} from './transform/angular-consumer-transformer';
export {
  AngularConsumerTransformer,
  createAngularPreErasureTransformer,
  transformAngularConsumerSource
} from './transform/angular-consumer-transformer';
export type {
  AngularTransformCatalogOptions,
  ClassifiedCdiToken,
  ClassifyTokenExpressionOptions,
  ResolvedContractTokenInfo,
  ResolvePointcutSpecifierOptions
} from './transform/angular-transform-catalog';
export {
  AngularTransformCatalog,
  createAngularTransformCatalog
} from './transform/angular-transform-catalog';
export type { EmitBridgeLookupOptions } from './transform/bridge-lookup-emitter';
export { AngularBridgeLookupEmitter } from './transform/bridge-lookup-emitter';
export type {
  WeaveClassMethodsOptions,
  WeaveClassMethodsResult
} from './transform/component-method-interceptor-emitter';
export { ComponentMethodInterceptorEmitter } from './transform/component-method-interceptor-emitter';
export type {
  AllocatedPointcutImport,
  RequiredPointcutImport,
  WeaveComponentClassOptions,
  WeaveComponentClassResult
} from './transform/component-pointcut-weaver';
export { AngularComponentPointcutWeaver } from './transform/component-pointcut-weaver';
export type {
  ApplyImportHygieneOptions,
  ApplyImportHygieneResult
} from './transform/consumer-import-hygiene';
export { ConsumerImportHygienePass, SourceFileImportSession } from './transform/consumer-import-hygiene';
export type { TypeCheckerClassifyOptions } from './transform/consumer-symbol-resolver';
export { ConsumerOverlayModuleResolver, TypeCheckerInterfaceClassifier } from './transform/consumer-symbol-resolver';
export type {
  RewriteDecoratedClassOptions,
  RewriteDecoratedClassResult,
  SynthesizedTokenDeclarationEntry
} from './transform/decorated-member-rewriter';
export { AngularDecoratedMemberRewriter } from './transform/decorated-member-rewriter';
export type {
  AngularConsumerImportBindings,
  PeeledCdiTypeWrappers,
  RewriteInjectCallOptions,
  RewrittenInjectCallResult
} from './transform/inject-call-rewriter';
export {
  AngularInjectCallRewriter,
  peelErasedCdiTypeWrappers,
  synthesizeCleanTypeNode
} from './transform/inject-call-rewriter';
