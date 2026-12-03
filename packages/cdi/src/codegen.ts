/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { TsModuleConfigTranspiler } from './codegen/compiler/config-script-transpiler';
import { WorkspaceFileScanner } from './codegen/file-scanner';
import { createIncrementalCompiler } from './codegen/incremental-compiler';
import type { BeansJsonConfig, CdiConfig, GenerateContainerResult } from './codegen/models';
import { normalizeRootPath, resolveWithinBoundary } from './codegen/security-paths';

export { TsAstSourceParser } from './codegen/ast-parser';
export type {
  AsyncContractAnalysis,
  AsyncContractInspectorOptions,
  InspectContractOptions
} from './codegen/async-contract-inspector';
export { AsyncContractInspector, formatNonAsyncMembersReason } from './codegen/async-contract-inspector';
export type {
  EmitCodeOptions,
  EmitDirectoryCodeOptions,
  EmittedDirectoryBundle,
  EmittedGeneratedFile
} from './codegen/code-emitter';
export { TreeShakableCodeEmitter } from './codegen/code-emitter';
export { TsModuleConfigTranspiler } from './codegen/compiler/config-script-transpiler';
export { JsoncTsConfigResolver } from './codegen/compiler/jsonc-tsconfig-resolver';
export { resolveJsTypeScriptApi } from './codegen/compiler/ts-runtime-loader';
export type {
  ContainerOutputTarget,
  EmitArtifactOptions,
  EmittedContainerArtifact,
  ResolveContainerOutputTargetOptions,
  SynchronizedContainerOutput
} from './codegen/emitter/output-artifact-synchronizer';
export {
  OutputArtifactSynchronizer,
  resolveContainerOutputTarget
} from './codegen/emitter/output-artifact-synchronizer';
export type { ScannedSourceFileStat, SourceFileScanner, SourceFileScanOptions } from './codegen/file-scanner';
export { readFileStatStamp, WorkspaceFileScanner } from './codegen/file-scanner';
export type { CanonicalTypeExpr } from './codegen/generic-types';
export {
  canonicalizeTypeExpr,
  collectWorkspaceTypeImports,
  formatCanonicalKey,
  formatReadableType,
  formatSpecializationSuffix,
  substituteTypeExpr,
  unifyTypeExpr
} from './codegen/generic-types';
export type { ResolvedStartupTask } from './codegen/graph/graph-node-types';
export type {
  BuildGraphOptions,
  ExposedAbstractClassBinding,
  ExposedContractSpecialization,
  ExposedGenericInterfaceDeclaration,
  ExposedInterfaceBinding,
  OpenGenericClassInfo,
  ReferencedWorkspaceTypeImport,
  ResolvedAssistedFactoryBinding,
  ResolvedAssistedFactoryMethod,
  ResolvedBeanNode,
  ResolvedConstructInterceptorBinding,
  ResolvedConstructorDep,
  ResolvedDisposerBinding,
  ResolvedExternalSlot,
  ResolvedInitializerMethod,
  ResolvedInstanceCandidate,
  ResolvedInterceptorBinding,
  ResolvedMemberDep,
  ResolvedObserverBinding,
  ResolvedProducerBinding,
  ValidatedBeanGraph,
  ValidatedEntrypointSlice
} from './codegen/graph-builder';
export { BeanGraphBuilder } from './codegen/graph-builder';
export type { ContainerCompiler } from './codegen/incremental-compiler';
export {
  createIncrementalCompiler,
  DEFAULT_CONTAINER_OUTPUT,
  IncrementalContainerCompiler
} from './codegen/incremental-compiler';
export type {
  AstSourceSpan,
  BeansJsonConfig,
  CdiAlternativesConfig,
  CdiAngularComponentInterceptorConfig,
  CdiAngularComponentPointcut,
  CdiAngularHostDirectiveConfig,
  CdiAngularPluginConfig,
  CdiAngularPointcutOptionValue,
  CdiConfig,
  CdiExtension,
  CdiIdeCodeFix,
  CdiIdeDiagnostic,
  CdiIdeFileEntry,
  CdiIdeRelatedLocation,
  CdiIdeSessionOptions,
  CdiIdeTextEdit,
  CdiIdeWorkspaceSnapshot,
  CdiMcpPluginConfig,
  CdiPluginConfigs,
  ConfigScriptTranspiler,
  ConsumerInjectionFnKind,
  DiscoveryContext,
  EnhancementContext,
  ExternalDependencyConfig,
  GenerateContainerResult,
  GenerateSpiManifestOptions,
  GenerateSpiManifestResult,
  GetIdeCodeFixesOptions,
  ImportExtensionMode,
  IncrementalCompileDiagnostics,
  IncrementalGenerateResult,
  ModuleResolver,
  MutableBeanMetadata,
  ParsedAssistedFactoryMethod,
  ParsedBoundInterceptorFactory,
  ParsedBoundQualifierFactory,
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
  ParsedStereotypeDefinition,
  ParsedTypeExpr,
  ParsedTypeRef,
  PointcutInterceptorOptions,
  ResolveDefaultOutputDirOptions,
  ResolvedTsConfigMetadata,
  ResolveProjectConfigOptions,
  ResolveTypeScriptApiOptions,
  SateenPluginConfig,
  SerializedParsedSourceFile,
  ServiceProviderDependencyDescriptor,
  ServiceProviderDescriptor,
  SourceParser,
  SpiManifest,
  SymbolId,
  TranspileConfigScriptOptions,
  TsConfigResolver,
  TsModuleConfigTranspilerOptions,
  TypeResolutionMode,
  ValidationContext,
  ValidationErrorOptions,
  ValidationExecutionOptions
} from './codegen/models';
export { isAnalyzableFileOrigin } from './codegen/models';
export { resolveEffectiveTsConfigPath, WorkspaceModuleResolver } from './codegen/module-resolver';
export {
  assertSafePropertyKey,
  canonicalizeWorkspacePath,
  normalizeRootPath,
  resolveWithinBoundary
} from './codegen/security-paths';
export { SpiManifestCompiler } from './codegen/spi/spi-manifest-compiler';
export type { PreparedSpiEnvironment, PrepareSpiAndExtensionsOptions } from './codegen/spi-loader';
export {
  deserializeParsedSourceFile,
  generateSpiManifest,
  prepareSpiAndExtensions,
  runValidationExtensions,
  serializeParsedSourceFile
} from './codegen/spi-loader';
export type { TypeCheckerFallbackOptions, TypeCheckerFallbackResult } from './codegen/typechecker-bridge';
export { TypeCheckerFallbackResolver } from './codegen/typechecker-bridge';

/**
 * Disposable handle returned by {@link watchContainer} and {@link WatchDirectoryAdapter}.
 */
export interface ContainerWatchHandle {
  /**
   * Stops directory watching and releases underlying filesystem handles.
   */
  close(): void;
}

/**
 * Recursive directory watch adapter signature used by {@link watchContainer} (Open/Closed for deterministic test harnesses).
 */
export type WatchDirectoryAdapter = (
  directoryPath: string,
  listener: (eventType: string, filename: string | null) => void
) => ContainerWatchHandle;

const defaultWatchAdapter: WatchDirectoryAdapter = (directoryPath, listener) =>
  fs.watch(directoryPath, { recursive: true }, listener);

const defaultFileScanner = new WorkspaceFileScanner();

/**
 * Identity helper providing IDE autocompletion for `sateen.config.ts` files.
 *
 * @param config - CDI codegen configuration object.
 */
export function defineConfig(config: CdiConfig): CdiConfig {
  return config;
}

function loadBeansJsonDescriptor(rootDir: string): CdiConfig {
  const beansJsonPath = resolveWithinBoundary(rootDir, 'beans.json', [rootDir]);
  if (!fs.existsSync(beansJsonPath)) {
    return {};
  }
  const raw = JSON.parse(fs.readFileSync(beansJsonPath, 'utf8')) as BeansJsonConfig;
  return {
    ...(raw.discoveryMode !== undefined ? { discoveryMode: raw.discoveryMode } : {}),
    ...(raw.profiles !== undefined ? { profiles: raw.profiles } : {}),
    ...(raw.alternatives !== undefined ? { alternatives: raw.alternatives } : {}),
    ...(raw.interceptors !== undefined ? { interceptors: raw.interceptors } : {}),
    ...(raw.decorators !== undefined ? { decorators: raw.decorators } : {}),
    ...(raw.exclude !== undefined ? { exclude: raw.exclude } : {}),
    ...(raw.roots !== undefined ? { roots: raw.roots } : {}),
    ...(raw.pruneUnreachable !== undefined ? { pruneUnreachable: raw.pruneUnreachable } : {})
  };
}

function evaluateTypeScriptConfigFile(tsConfigPath: string): CdiConfig {
  const sourceText = fs.readFileSync(tsConfigPath, 'utf8');
  const transpiledText = new TsModuleConfigTranspiler().transpileToCommonJs(sourceText, {
    filePath: tsConfigPath
  });
  const localRequire = createRequire(tsConfigPath);
  const exportsObj: Record<string, unknown> = {};
  const moduleObj: { exports: unknown } = { exports: exportsObj };
  const customRequire = (specifier: string): unknown => {
    if (specifier === '@sateen/cdi/codegen') {
      return { defineConfig };
    }
    return localRequire(specifier);
  };
  const evaluator = new Function('exports', 'require', 'module', '__filename', '__dirname', transpiledText) as (
    exportsParam: Record<string, unknown>,
    requireParam: (id: string) => unknown,
    moduleParam: { exports: unknown },
    filenameParam: string,
    dirnameParam: string
  ) => void;
  evaluator(exportsObj, customRequire, moduleObj, tsConfigPath, path.dirname(tsConfigPath));
  const exported = moduleObj.exports as { readonly default?: CdiConfig } & CdiConfig;
  return exported.default ?? exported;
}

/**
 * Loads `beans.json` (if present) as a base descriptor, layers `sateen.config.ts`, `sateen.config.json`, `cdi.config.json`,
 * or `<rootDir>/package.json` `"cdi"` on top, and merges any explicit `overrides` last.
 *
 * @param cwd - Project root directory.
 * @param overrides - Explicit configuration overrides.
 */
export function loadProjectConfig(cwd: string, overrides: CdiConfig = {}): CdiConfig {
  const rootDir = normalizeRootPath(cwd);
  const beansDescriptor = loadBeansJsonDescriptor(rootDir);

  const tsConfigFile = resolveWithinBoundary(rootDir, 'sateen.config.ts', [rootDir]);
  if (fs.existsSync(tsConfigFile)) {
    const evaluated = evaluateTypeScriptConfigFile(tsConfigFile);
    return {
      ...beansDescriptor,
      ...evaluated,
      rootDir,
      ...overrides
    };
  }

  const primaryPath = resolveWithinBoundary(rootDir, 'sateen.config.json', [rootDir]);
  const fallbackPath = resolveWithinBoundary(rootDir, 'cdi.config.json', [rootDir]);
  const jsonConfigPath = fs.existsSync(primaryPath)
    ? primaryPath
    : fs.existsSync(fallbackPath)
      ? fallbackPath
      : undefined;
  if (jsonConfigPath !== undefined) {
    const raw = JSON.parse(fs.readFileSync(jsonConfigPath, 'utf8')) as CdiConfig;
    return {
      ...beansDescriptor,
      ...raw,
      rootDir,
      ...overrides
    };
  }
  const pkgJsonPath = resolveWithinBoundary(rootDir, 'package.json', [rootDir]);
  if (fs.existsSync(pkgJsonPath)) {
    const rawPkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { readonly cdi?: unknown };
    if (typeof rawPkg.cdi === 'object' && rawPkg.cdi !== null && !Array.isArray(rawPkg.cdi)) {
      return {
        ...beansDescriptor,
        ...(rawPkg.cdi as CdiConfig),
        rootDir,
        ...overrides
      };
    }
  }
  return { ...beansDescriptor, rootDir, ...overrides };
}

/**
 * Scans configured source directories incrementally (backed by the persistent AST cache when enabled), validates the CDI dependency graph, and writes the tree-shakable `.gen.ts` module when changed.
 *
 * @param config - Optional code generation configuration (uses zero-config defaults when omitted).
 */
export function generateContainer(config: CdiConfig = {}): GenerateContainerResult {
  const { diagnostics: _diagnostics, ...result } = createIncrementalCompiler(config).compile();
  return result;
}

/**
 * Verifies whether the on-disk `.gen.ts` file matches the freshly generated container source without mutating `.gen.ts`.
 *
 * @param config - Optional code generation configuration.
 * @returns `true` if the on-disk file exists and matches byte-for-byte; `false` otherwise.
 */
export function checkContainerFreshness(config: CdiConfig = {}): boolean {
  return createIncrementalCompiler(config).checkFreshness();
}

/**
 * Starts a file watcher over configured scan directories and regenerates `.gen.ts` incrementally on `.ts` changes using an in-memory structural HMR session.
 *
 * @param config - Optional code generation configuration.
 * @param onRebuild - Optional callback invoked after each regeneration or validation error.
 * @param watchAdapter - Optional directory watcher implementation (defaults to recursive `fs.watch`).
 * @returns Handle with a `close()` method to stop watching.
 */
export function watchContainer(
  config: CdiConfig = {},
  onRebuild?: (error: Error | undefined, result?: GenerateContainerResult) => void,
  watchAdapter: WatchDirectoryAdapter = defaultWatchAdapter
): ContainerWatchHandle {
  const compiler = createIncrementalCompiler(config);
  const initial = compiler.compile();
  onRebuild?.(undefined, initial);

  const watchers: Array<{ close(): void }> = [];
  for (const target of compiler.scanPaths) {
    if (!fs.existsSync(target)) {
      continue;
    }
    const watcher = watchAdapter(target, (_eventType, filename) => {
      if (filename === null || !filename.endsWith('.ts')) {
        return;
      }
      const changedFull = path.resolve(target, filename);
      if (
        defaultFileScanner.isExcludedSourceFile(changedFull, {
          excludedFilePath: compiler.outputPath,
          excludedDirPath: compiler.outputDir,
          rootDir: compiler.rootDir,
          excludeGlobs: config.exclude
        })
      ) {
        return;
      }
      try {
        const rebuilt = compiler.compileChangedFile(changedFull);
        onRebuild?.(undefined, rebuilt);
      } catch (err) {
        onRebuild?.(err as Error);
      }
    });
    watchers.push(watcher);
  }

  return {
    close(): void {
      for (const watcher of watchers) {
        watcher.close();
      }
    }
  };
}
