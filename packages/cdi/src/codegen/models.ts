/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

export type {
  AstSourceSpan,
  ConsumerInjectionFnKind,
  ModuleResolver,
  ParsedAssistedFactoryMethod,
  ParsedBoundInterceptorFactory,
  ParsedBoundQualifierFactory,
  ParsedBoundStartupFactory,
  ParsedClassInfo,
  ParsedClassInterceptor,
  ParsedConstructorParam,
  ParsedConsumerInjection,
  ParsedContractSurfaceSummary,
  ParsedContractToken,
  ParsedCustomDecoratorUsage,
  ParsedDependencyKind,
  ParsedDisposerMethod,
  ParsedExternalProperty,
  ParsedImportBinding,
  ParsedInitializerMethod,
  ParsedInterfaceInfo,
  ParsedMapValueMode,
  ParsedMemberInjection,
  ParsedMethodInterceptor,
  ParsedObserverMethod,
  ParsedProducerMember,
  ParsedReExport,
  ParsedSourceFile,
  ParsedStartupAnnotation,
  ParsedStereotypeDefinition,
  ParsedTypeExpr,
  ParsedTypeRef,
  SourceParser,
  SymbolId
} from './models/ast-models';
export type {
  CdiIdeCodeFix,
  CdiIdeDiagnostic,
  CdiIdeFileEntry,
  CdiIdeRelatedLocation,
  CdiIdeSessionOptions,
  CdiIdeTextEdit,
  CdiIdeWorkspaceSnapshot,
  ConfigScriptTranspiler,
  GetIdeCodeFixesOptions,
  ResolveDefaultOutputDirOptions,
  ResolvedTsConfigMetadata,
  ResolveProjectConfigOptions,
  ResolveTypeScriptApiOptions,
  SateenPluginConfig,
  TranspileConfigScriptOptions,
  TsConfigResolver,
  TsModuleConfigTranspilerOptions
} from './models/compiler-models';
export type {
  BeansJsonConfig,
  CdiAlternativesConfig,
  CdiAngularComponentInterceptorConfig,
  CdiAngularComponentPointcut,
  CdiAngularHostDirectiveConfig,
  CdiAngularPluginConfig,
  CdiAngularPointcutOptionValue,
  CdiConfig,
  CdiMcpPluginConfig,
  CdiPluginConfigs,
  ExternalDependencyConfig,
  GenerateContainerResult,
  ImportExtensionMode,
  IncrementalCompileDiagnostics,
  IncrementalGenerateResult,
  TypeResolutionMode
} from './models/config-models';
export type {
  CdiExtension,
  DiscoveryContext,
  EnhancementContext,
  GenerateSpiManifestOptions,
  GenerateSpiManifestResult,
  MutableBeanMetadata,
  PointcutInterceptorOptions,
  SerializedParsedSourceFile,
  ServiceProviderDependencyDescriptor,
  ServiceProviderDescriptor,
  SpiManifest,
  ValidationContext,
  ValidationErrorOptions,
  ValidationExecutionOptions
} from './models/spi-models';
export { isAnalyzableFileOrigin } from './security-paths';
