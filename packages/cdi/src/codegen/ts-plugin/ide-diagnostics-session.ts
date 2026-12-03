/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type ts from 'typescript';
import { loadProjectConfig } from '../../codegen';
import { CdiDeploymentError, type CdiDeploymentErrorCode } from '../../errors';
import { TsAstSourceParser } from '../ast-parser';
import { resolveJsTypeScriptApi } from '../compiler/ts-runtime-loader';
import { type ContainerOutputTarget, resolveContainerOutputTarget } from '../emitter/output-artifact-synchronizer';
import { readFileStatStamp, type SourceFileScanOptions, WorkspaceFileScanner } from '../file-scanner';
import { BeanGraphBuilder } from '../graph-builder';
import type {
  CdiConfig,
  CdiIdeCodeFix,
  CdiIdeDiagnostic,
  CdiIdeSessionOptions,
  CdiIdeWorkspaceSnapshot,
  GetIdeCodeFixesOptions,
  ParsedSourceFile,
  SateenPluginConfig
} from '../models';
import { WorkspaceModuleResolver } from '../module-resolver';
import { canonicalizeWorkspacePath, normalizeRootPath, resolveWithinBoundary } from '../security-paths';
import { prepareSpiAndExtensions, runValidationExtensions } from '../spi-loader';
import { TestDeploymentCallSiteAnalyzer } from '../test-deployment-analyzer';
import { TypeCheckerFallbackResolver } from '../typechecker-bridge';
import { isAngularTransformConfigured } from './angular-ast-scanner';
import { AngularConsumerCodeFixProvider } from './angular-consumer-code-fixes';
import { AngularConsumerAnalyzer } from './angular-consumer-diagnostics';
import { StartupAndTestDeploymentCodeFixProvider } from './startup-and-test-deployment-code-fixes';
import { TestDeploymentDiagnosticMapper } from './test-deployment-diagnostic-mapper';

/**
 * Numeric TypeScript diagnostic codes mapped 1-to-1 from {@link CdiDeploymentErrorCode} for `tsserver` and `@sateen/lsp` IDE squiggles.
 */
export const CDI_DIAGNOSTIC_CODES: Readonly<Record<CdiDeploymentErrorCode, number>> = {
  MISSING_BINDING: 96501,
  AMBIGUOUS_BINDING: 96502,
  CIRCULAR_DEPENDENCY: 96503,
  CAPTIVE_DEPENDENCY: 96504,
  EAGER_DEPENDENCY_ON_LAZY_BEAN: 96505,
  DUPLICATE_QUALIFIER: 96506,
  INVALID_INTERCEPTOR_TARGET: 96507,
  INVALID_DECORATOR: 96508,
  INVALID_PRODUCER: 96509,
  INVALID_DISPOSER: 96510,
  INVALID_TYPED_RESTRICTION: 96511,
  INVALID_SPECIALIZATION: 96512,
  INVALID_INJECTION_POINT_METADATA: 96513,
  INVALID_OBSERVER: 96514,
  UNKNOWN_SCOPE: 96515,
  SCOPE_NOT_ACTIVE: 96516,
  CONFIGURATION_ERROR: 96517,
  DUPLICATE_MAP_KEY: 96518,
  UNHANDLED_THROWS: 96519,
  NON_SERIALIZABLE_WORKER_BEAN: 96520,
  GENERIC_TOKEN_ERASED: 96521,
  GENERIC_TOKEN_ERASURE: 96522,
  LAZY_SYNC_INJECTION: 96523,
  ANGULAR_CTOR_INTERFACE: 96524,
  DEFERRED_STARTUP_REQUIRES_LAZY: 96525,
  INVALID_STARTUP_CONFIGURATION: 96526,
  UNUSED_TEST_DEPLOYMENT_BINDING: 96527
};

/**
 * Stringified diagnostic codes advertising 1-click Quick Fix support to `tsserver`.
 */
export const CDI_SUPPORTED_CODE_FIX_CODES: readonly string[] = [
  String(CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION),
  String(CDI_DIAGNOSTIC_CODES.ANGULAR_CTOR_INTERFACE),
  String(CDI_DIAGNOSTIC_CODES.DEFERRED_STARTUP_REQUIRES_LAZY),
  String(CDI_DIAGNOSTIC_CODES.UNUSED_TEST_DEPLOYMENT_BINDING)
];

const DEFAULT_IDE_CODE_FIX_NUMERIC_CODES: readonly number[] = [
  CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION,
  CDI_DIAGNOSTIC_CODES.ANGULAR_CTOR_INTERFACE,
  CDI_DIAGNOSTIC_CODES.DEFERRED_STARTUP_REQUIRES_LAZY,
  CDI_DIAGNOSTIC_CODES.UNUSED_TEST_DEPLOYMENT_BINDING
];

type CachedSyntaxEntry = {
  readonly sourceText: string;
  readonly sf: ts.SourceFile;
  readonly parsed: ParsedSourceFile;
};

/**
 * Protocol-neutral IDE diagnostics and Quick Fix session shared across `@sateen/cdi/ts-plugin` (`tsserver`)
 * and `@sateen/lsp` (`sateen-lsp --stdio`), operating directly over {@link CdiIdeWorkspaceSnapshot} without requiring `ts.LanguageService`.
 */
export class CdiIdeDiagnosticsSession {
  private readonly tsModule: typeof ts;
  private readonly rootDir: string;
  private readonly pluginConfig: SateenPluginConfig;
  private config: CdiConfig;
  private lastConfigStamp = '';
  private scanPaths: readonly string[] = [];
  private outputTarget: ContainerOutputTarget = { mode: 'file', outputPath: '' };
  private readonly fileScanner = new WorkspaceFileScanner();
  private readonly parser: TsAstSourceParser;
  private resolver: WorkspaceModuleResolver;
  private readonly typeCheckerResolver: TypeCheckerFallbackResolver;
  private graphBuilder: BeanGraphBuilder;
  private readonly diagnosticMapper: TestDeploymentDiagnosticMapper;
  private readonly testDeploymentAnalyzer: TestDeploymentCallSiteAnalyzer;
  private readonly angularConsumerAnalyzer: AngularConsumerAnalyzer;
  private readonly angularCodeFixProvider: AngularConsumerCodeFixProvider;
  private readonly startupAndTestDeploymentCodeFixProvider: StartupAndTestDeploymentCodeFixProvider;
  private readonly errorCodeByNumeric = new Map<number, CdiDeploymentErrorCode>();
  private readonly syntaxCache = new Map<string, CachedSyntaxEntry>();
  private lastSnapshotKey = '';
  private lastWorkspaceDiagnostics: ReadonlyMap<string, readonly CdiIdeDiagnostic[]> = new Map();
  private lastTestSnapshotKey = '';
  private readonly lastTestDiagnostics = new Map<string, readonly CdiIdeDiagnostic[]>();

  /**
   * Creates a protocol-neutral CDI IDE diagnostics session anchored to `projectRoot`.
   *
   * @param projectRoot - Workspace project root directory.
   * @param options - Optional inline `pluginConfig` overrides and explicit `tsModule`.
   */
  public constructor(projectRoot: string, options?: CdiIdeSessionOptions) {
    this.tsModule = resolveJsTypeScriptApi(options?.tsModule);
    this.pluginConfig = options?.pluginConfig ?? {};
    this.rootDir = normalizeRootPath(projectRoot);
    this.config = { rootDir: this.rootDir };

    for (const [errCode, numeric] of Object.entries(CDI_DIAGNOSTIC_CODES)) {
      this.errorCodeByNumeric.set(numeric, errCode as CdiDeploymentErrorCode);
    }

    this.parser = new TsAstSourceParser(this.tsModule);
    this.applyLoadedConfig();
    this.lastConfigStamp = this.computeConfigStamp();
    this.resolver = new WorkspaceModuleResolver(this.rootDir, this.parser, this.config.tsconfig, this.scanPaths);
    this.typeCheckerResolver = new TypeCheckerFallbackResolver(this.tsModule);
    this.graphBuilder = new BeanGraphBuilder(this.resolver);
    this.diagnosticMapper = new TestDeploymentDiagnosticMapper(this.tsModule);
    this.testDeploymentAnalyzer = new TestDeploymentCallSiteAnalyzer(
      this.tsModule,
      this.rootDir,
      this.parser,
      this.fileScanner,
      this.typeCheckerResolver
    );
    this.angularConsumerAnalyzer = new AngularConsumerAnalyzer(this.tsModule);
    this.angularCodeFixProvider = new AngularConsumerCodeFixProvider(this.tsModule);
    this.startupAndTestDeploymentCodeFixProvider = new StartupAndTestDeploymentCodeFixProvider(this.tsModule);
  }

  /**
   * Computes protocol-neutral `@sateen` diagnostics for `filePath` against `snapshot`.
   *
   * @param snapshot - Active in-memory editor workspace snapshot.
   * @param filePath - Target `.ts` file path.
   */
  public getDiagnostics(snapshot: CdiIdeWorkspaceSnapshot, filePath: string): readonly CdiIdeDiagnostic[] {
    const canonicalTarget = canonicalizeWorkspacePath(filePath);
    const entry = this.readEntry(snapshot, canonicalTarget);
    if (entry === undefined || entry.isDeclarationFile) {
      return [];
    }
    if (this.isAnalyzableTestSource(canonicalTarget)) {
      return this.getTestDiagnosticsForFile(snapshot, canonicalTarget, entry.sourceText);
    }
    if (!this.isAnalyzableWorkspaceSource(canonicalTarget)) {
      return [];
    }
    const byFile = this.getWorkspaceDiagnostics(snapshot);
    return byFile.get(canonicalTarget) ?? [];
  }

  /**
   * Computes protocol-neutral `@sateen` diagnostics for every open buffer in `snapshot.listOpenFiles()`, keyed by canonical file path.
   *
   * @param snapshot - Active in-memory editor workspace snapshot.
   */
  public getOpenFilesDiagnostics(snapshot: CdiIdeWorkspaceSnapshot): ReadonlyMap<string, readonly CdiIdeDiagnostic[]> {
    const out = new Map<string, readonly CdiIdeDiagnostic[]>();
    for (const openEntry of snapshot.listOpenFiles()) {
      const canonical = canonicalizeWorkspacePath(openEntry.canonicalPath);
      out.set(canonical, this.getDiagnostics(snapshot, canonical));
    }
    return out;
  }

  /**
   * Computes 1-click protocol-neutral {@link CdiIdeCodeFix} Quick Fix edits overlapping `[options.start, options.end]`.
   *
   * @param snapshot - Active in-memory editor workspace snapshot.
   * @param options - File path, UTF-16 range offsets, and optional diagnostic code filter.
   */
  public getCodeFixes(snapshot: CdiIdeWorkspaceSnapshot, options: GetIdeCodeFixesOptions): readonly CdiIdeCodeFix[] {
    const canonicalTarget = canonicalizeWorkspacePath(options.filePath);
    const entry = this.readEntry(snapshot, canonicalTarget);
    const isTestFile = this.isAnalyzableTestSource(canonicalTarget);
    const isWorkspaceFile = !isTestFile && this.isAnalyzableWorkspaceSource(canonicalTarget);
    if (entry === undefined || entry.isDeclarationFile || !(isTestFile || isWorkspaceFile)) {
      return [];
    }
    this.getWorkspaceDiagnostics(snapshot);
    const activeDiagnostics = isTestFile
      ? this.getTestDiagnosticsForFile(snapshot, canonicalTarget, entry.sourceText)
      : (this.lastWorkspaceDiagnostics.get(canonicalTarget) ?? []);
    const { sf } = this.getOrParseSyntax(canonicalTarget, entry.sourceText);
    const effectiveCodes = options.errorCodes ?? DEFAULT_IDE_CODE_FIX_NUMERIC_CODES;
    const parseCached = (canonicalPath: string, sourceText: string): ParsedSourceFile =>
      this.getOrParseSyntax(canonicalPath, sourceText).parsed;

    const angularFixes: CdiIdeCodeFix[] = isWorkspaceFile
      ? this.angularCodeFixProvider
          .getCodeFixes({
            targetSf: sf,
            canonicalFilePath: canonicalTarget,
            start: options.start,
            end: options.end,
            errorCodes: effectiveCodes,
            diagnosticCodes: CDI_DIAGNOSTIC_CODES,
            resolver: this.resolver,
            parseCached
          })
          .map(action => ({
            fixName: action.fixName,
            description: action.description,
            edits: action.changes.flatMap(change =>
              change.textChanges.map(tc => ({
                filePath: canonicalizeWorkspacePath(change.fileName),
                start: tc.span.start,
                length: tc.span.length,
                newText: tc.newText
              }))
            )
          }))
      : [];

    const startupAndTestDeploymentFixes = this.startupAndTestDeploymentCodeFixProvider.getCodeFixes({
      targetSf: sf,
      canonicalFilePath: canonicalTarget,
      start: options.start,
      end: options.end,
      errorCodes: effectiveCodes,
      diagnosticCodes: CDI_DIAGNOSTIC_CODES,
      activeDiagnostics,
      resolver: this.resolver,
      parseCached,
      resolveSourceFile: filePath => this.getSyntaxSourceFile(filePath)
    });

    return [...angularFixes, ...startupAndTestDeploymentFixes];
  }

  /**
   * Forces an immediate reload of project configuration (`beans.json`, `sateen.config.*`, `tsconfig.json`, `angular.json`)
   * and invalidates cached snapshot diagnostics.
   */
  public invalidateConfig(): void {
    this.applyLoadedConfig();
    this.lastConfigStamp = this.computeConfigStamp();
    this.resolver = new WorkspaceModuleResolver(this.rootDir, this.parser, this.config.tsconfig, this.scanPaths);
    this.graphBuilder = new BeanGraphBuilder(this.resolver);
    this.lastSnapshotKey = '';
    this.lastTestSnapshotKey = '';
    this.lastTestDiagnostics.clear();
  }

  /**
   * Retrieves the cached syntax-only `ts.SourceFile` for `canonicalPath` (or `undefined` when `canonicalPath` has not been parsed).
   *
   * @param canonicalPath - Canonical filesystem path to resolve.
   */
  public getSyntaxSourceFile(canonicalPath: string): ts.SourceFile | undefined {
    return this.syntaxCache.get(canonicalPath)?.sf;
  }

  private readEntry(
    snapshot: CdiIdeWorkspaceSnapshot,
    canonicalPath: string
  ): { readonly sourceText: string; readonly isDeclarationFile: boolean } | undefined {
    const openEntry = snapshot.getFile(canonicalPath);
    if (openEntry !== undefined) {
      return {
        sourceText: openEntry.sourceText,
        isDeclarationFile: openEntry.isDeclarationFile === true || canonicalPath.endsWith('.d.ts')
      };
    }
    if (fs.existsSync(canonicalPath) && fs.statSync(canonicalPath).isFile()) {
      return {
        sourceText: fs.readFileSync(canonicalPath, 'utf8'),
        isDeclarationFile: canonicalPath.endsWith('.d.ts')
      };
    }
    return undefined;
  }

  private getOrParseSyntax(canonicalPath: string, sourceText: string): CachedSyntaxEntry {
    const cached = this.syntaxCache.get(canonicalPath);
    if (cached !== undefined && cached.sourceText === sourceText) {
      return cached;
    }
    const sf = this.tsModule.createSourceFile(
      canonicalPath,
      sourceText,
      this.tsModule.ScriptTarget.Latest,
      true,
      this.tsModule.ScriptKind.TS
    );
    const parsed = this.parser.parseSourceFile(canonicalPath, sf);
    const nextEntry: CachedSyntaxEntry = { sourceText, sf, parsed };
    this.syntaxCache.set(canonicalPath, nextEntry);
    return nextEntry;
  }

  private buildScanOptions(options: { readonly includeTestFiles: boolean }): SourceFileScanOptions {
    return {
      excludedFilePath: this.outputTarget.outputPath,
      excludedDirPath: this.outputTarget.outputDir,
      rootDir: this.rootDir,
      excludeGlobs: this.config.exclude,
      includeTestFiles: options.includeTestFiles
    };
  }

  private isAnalyzableTestSource(canonicalPath: string): boolean {
    return (
      (canonicalPath.endsWith('.test.ts') || canonicalPath.endsWith('.spec.ts')) &&
      canonicalPath.startsWith(`${this.rootDir}${path.sep}`) &&
      !this.fileScanner.isExcludedSourceFile(canonicalPath, this.buildScanOptions({ includeTestFiles: true }))
    );
  }

  private isAnalyzableWorkspaceSource(canonicalPath: string): boolean {
    if (
      !canonicalPath.endsWith('.ts') ||
      this.fileScanner.isExcludedSourceFile(canonicalPath, this.buildScanOptions({ includeTestFiles: false }))
    ) {
      return false;
    }
    return this.scanPaths.some(
      scanEntry => canonicalPath === scanEntry || canonicalPath.startsWith(`${scanEntry}${path.sep}`)
    );
  }

  private computeConfigStamp(): string {
    const parts: string[] = [];
    for (const rel of [
      'angular.json',
      'beans.json',
      'cdi.config.json',
      'sateen.config.json',
      'sateen.config.ts',
      'tsconfig.json'
    ]) {
      const full = path.join(this.rootDir, rel);
      if (fs.existsSync(full)) {
        parts.push(`${rel}:${readFileStatStamp(full)}`);
      }
    }
    return parts.join('|');
  }

  private applyLoadedConfig(): void {
    this.config = loadProjectConfig(this.rootDir, this.pluginConfig);
    const scanEntries = this.config.scan ?? ['src'];
    this.scanPaths = scanEntries.map(entry => resolveWithinBoundary(this.rootDir, entry, [this.rootDir]));
    this.outputTarget = resolveContainerOutputTarget(this.rootDir, {
      output: this.config.output,
      scanEntries,
      tsconfigPath: this.config.tsconfig
    });
  }

  private refreshConfigIfChanged(): void {
    const currentConfigStamp = this.computeConfigStamp();
    if (currentConfigStamp !== this.lastConfigStamp) {
      this.invalidateConfig();
    }
  }

  private getTestDiagnosticsForFile(
    snapshot: CdiIdeWorkspaceSnapshot,
    canonicalTarget: string,
    targetSourceText: string
  ): readonly CdiIdeDiagnostic[] {
    this.refreshConfigIfChanged();
    if (this.lastTestSnapshotKey !== snapshot.versionKey) {
      this.lastTestSnapshotKey = snapshot.versionKey;
      this.lastTestDiagnostics.clear();
    }
    const cached = this.lastTestDiagnostics.get(canonicalTarget);
    if (cached !== undefined) {
      return cached;
    }

    const { sf: targetSf } = this.getOrParseSyntax(canonicalTarget, targetSourceText);
    const workspaceBuffers = new Map<string, string>();
    for (const openEntry of snapshot.listOpenFiles()) {
      if (openEntry.isDeclarationFile === true || openEntry.canonicalPath.endsWith('.d.ts')) {
        continue;
      }
      const canonicalOpen = canonicalizeWorkspacePath(openEntry.canonicalPath);
      if (canonicalOpen.startsWith(`${this.rootDir}${path.sep}`)) {
        this.getOrParseSyntax(canonicalOpen, openEntry.sourceText);
        workspaceBuffers.set(canonicalOpen, openEntry.sourceText);
      }
    }

    const rawDiagnostics = this.testDeploymentAnalyzer.analyzeTestFile({
      workspaceBuffers,
      resolveSourceFile: filePath => this.getSyntaxSourceFile(filePath),
      targetSf,
      canonicalTestFile: canonicalTarget,
      config: this.config,
      diagnosticCodes: CDI_DIAGNOSTIC_CODES,
      parseCached: (canonicalPath, sourceText) => this.getOrParseSyntax(canonicalPath, sourceText).parsed
    });

    const converted = rawDiagnostics.map(diag => this.toIdeDiagnostic(canonicalTarget, diag));
    this.lastTestDiagnostics.set(canonicalTarget, converted);
    return converted;
  }

  /**
   * Computes protocol-neutral `@sateen` diagnostics across all workspace source files (open buffers and scanned disk files),
   * keyed by canonical file path.
   *
   * @param snapshot - Active in-memory editor workspace snapshot.
   */
  public getWorkspaceDiagnostics(snapshot: CdiIdeWorkspaceSnapshot): ReadonlyMap<string, readonly CdiIdeDiagnostic[]> {
    this.refreshConfigIfChanged();
    if (this.lastSnapshotKey === snapshot.versionKey) {
      return this.lastWorkspaceDiagnostics;
    }

    const sourceFileByCanonicalPath = new Map<string, ts.SourceFile>();
    const fileOverlays = new Map<string, string>();
    const cleanMap = new Map<string, ParsedSourceFile>();
    const initialParsedFiles: ParsedSourceFile[] = [];

    for (const openEntry of snapshot.listOpenFiles()) {
      if (openEntry.isDeclarationFile === true || openEntry.canonicalPath.endsWith('.d.ts')) {
        continue;
      }
      const canonicalPath = canonicalizeWorkspacePath(openEntry.canonicalPath);
      fileOverlays.set(canonicalPath, openEntry.sourceText);
      if (!this.isAnalyzableWorkspaceSource(canonicalPath)) {
        continue;
      }
      const { sf, parsed } = this.getOrParseSyntax(canonicalPath, openEntry.sourceText);
      sourceFileByCanonicalPath.set(canonicalPath, sf);
      cleanMap.set(canonicalPath, parsed);
      initialParsedFiles.push(parsed);
    }

    for (const diskPath of this.fileScanner.scanFiles(
      this.scanPaths,
      this.buildScanOptions({ includeTestFiles: false })
    )) {
      if (!cleanMap.has(diskPath)) {
        const { sf, parsed } = this.getOrParseSyntax(diskPath, fs.readFileSync(diskPath, 'utf8'));
        sourceFileByCanonicalPath.set(diskPath, sf);
        cleanMap.set(diskPath, parsed);
        initialParsedFiles.push(parsed);
      }
    }

    initialParsedFiles.sort((a, b) => a.filePath.localeCompare(b.filePath));
    this.resolver.resetSnapshot(cleanMap);

    const rawDiagnosticsByFile = new Map<string, ts.Diagnostic[]>();
    this.angularConsumerAnalyzer.analyzeAstConsumers({
      sourceFileByCanonicalPath,
      parsedByCanonicalPath: cleanMap,
      resolver: this.resolver,
      diagnosticCodes: CDI_DIAGNOSTIC_CODES,
      diagnosticsByFile: rawDiagnosticsByFile
    });

    try {
      const typeResolved = this.typeCheckerResolver.resolveIfNeeded(initialParsedFiles, this.resolver, {
        rootDir: this.rootDir,
        tsconfigPath: this.config.tsconfig,
        mode: this.config.typeResolution ?? 'hybrid',
        fileOverlays
      });

      const prepared = prepareSpiAndExtensions({
        rootDir: this.rootDir,
        outputPath: this.outputTarget.outputPath,
        resolver: this.resolver,
        parser: this.parser,
        initialParsedFiles: typeResolved.files,
        spiPackages: this.config.spiPackages,
        autoDiscoverPackages: this.config.autoDiscoverPackages ?? true,
        loadServicesJson: true,
        services: this.config.services,
        externals: this.config.externals,
        extensions: this.config.extensions,
        containerPrefix: this.config.containerPrefix,
        importExtension: this.config.importExtension,
        prefersJsExtension: this.resolver.prefersJsExtension,
        mcpConfig: this.config.mcp,
        angularConfig: this.config.angular,
        plugins: this.config.plugins,
        readOnlyCheck: true,
        fileOverlays
      });

      const resolveTypeProgram = (): ts.Program | undefined =>
        this.typeCheckerResolver.getOrCreateProgram(prepared.parsedFiles, {
          rootDir: this.rootDir,
          tsconfigPath: this.config.tsconfig,
          fileOverlays
        });

      const graph = this.graphBuilder.build(prepared.parsedFiles, {
        discoveryMode: this.config.discoveryMode,
        defaultUnannotatedScope: this.config.defaultUnannotatedScope,
        programmaticExternals: prepared.externals,
        entrypoints: this.config.entrypoints,
        containerPrefix: this.config.containerPrefix,
        profiles: this.config.profiles,
        alternatives: this.config.alternatives,
        interceptors: this.config.interceptors,
        decorators: this.config.decorators,
        injectedSymbolIds: prepared.injectedSymbolIds,
        resolveTypeProgram
      });

      runValidationExtensions(graph, prepared.effectiveExtensions, {
        rootDir: this.rootDir,
        outputPath: this.outputTarget.outputPath,
        containerPrefix: this.config.containerPrefix,
        importExtension: this.config.importExtension,
        prefersJsExtension: this.resolver.prefersJsExtension,
        angularConfig: this.config.angular,
        plugins: this.config.plugins,
        readOnlyCheck: true,
        fileOverlays,
        parsedFiles: prepared.parsedFiles,
        resolver: this.resolver
      });

      const ngEnabled = this.pluginConfig.angularTransformEnabled;
      const angularTransformEnabled = isAngularTransformConfigured(this.rootDir, ngEnabled, fileOverlays);
      this.angularConsumerAnalyzer.analyzeGraphConsumers({
        sourceFileByCanonicalPath,
        parsedByCanonicalPath: cleanMap,
        resolver: this.resolver,
        graph,
        activeFiles: prepared.parsedFiles,
        angularTransformEnabled,
        getProgram: resolveTypeProgram,
        diagnosticCodes: CDI_DIAGNOSTIC_CODES,
        diagnosticsByFile: rawDiagnosticsByFile
      });
    } catch (err) {
      if (err instanceof CdiDeploymentError) {
        this.diagnosticMapper.appendWorkspaceDeploymentError(
          err,
          sourceFileByCanonicalPath,
          CDI_DIAGNOSTIC_CODES,
          rawDiagnosticsByFile
        );
      }
    }

    const mapped = new Map<string, readonly CdiIdeDiagnostic[]>();
    for (const [filePath, diags] of rawDiagnosticsByFile) {
      mapped.set(
        filePath,
        diags.map(diag => this.toIdeDiagnostic(filePath, diag))
      );
    }

    this.lastSnapshotKey = snapshot.versionKey;
    this.lastWorkspaceDiagnostics = mapped;
    return mapped;
  }

  private toIdeDiagnostic(canonicalPath: string, diag: ts.Diagnostic): CdiIdeDiagnostic {
    const numericCode = diag.code;
    return {
      filePath: canonicalPath,
      start: diag.start as number,
      length: diag.length as number,
      code: numericCode,
      errorCode: this.errorCodeByNumeric.get(numericCode) as CdiDeploymentErrorCode,
      message: this.tsModule.flattenDiagnosticMessageText(diag.messageText, '\n'),
      ...(diag.category === this.tsModule.DiagnosticCategory.Warning ? { category: 'warning' as const } : {}),
      ...(diag.reportsUnnecessary === true ? { reportsUnnecessary: true } : {}),
      relatedLocations: (diag.relatedInformation ?? []).map(rel => ({
        filePath: canonicalizeWorkspacePath((rel.file as ts.SourceFile).fileName),
        start: rel.start as number,
        length: rel.length as number,
        message: this.tsModule.flattenDiagnosticMessageText(rel.messageText, '\n')
      }))
    };
  }
}
