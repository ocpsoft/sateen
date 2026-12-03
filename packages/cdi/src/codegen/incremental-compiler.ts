/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { TsAstSourceParser } from './ast-parser';
import { TreeShakableCodeEmitter } from './code-emitter';
import {
  type ContainerOutputTarget,
  type EmittedContainerArtifact,
  OutputArtifactSynchronizer,
  resolveContainerOutputTarget
} from './emitter/output-artifact-synchronizer';
import {
  readFileStatStamp,
  type SourceFileScanner,
  type SourceFileScanOptions,
  WorkspaceFileScanner
} from './file-scanner';
import { BeanGraphBuilder } from './graph-builder';
import type {
  CdiConfig,
  IncrementalCompileDiagnostics,
  IncrementalGenerateResult,
  ParsedSourceFile,
  SerializedParsedSourceFile
} from './models';
import { WorkspaceModuleResolver } from './module-resolver';
import { normalizeRootPath, resolveWithinBoundary } from './security-paths';
import {
  deserializeParsedSourceFile,
  prepareSpiAndExtensions,
  runValidationExtensions,
  serializeParsedSourceFile
} from './spi-loader';
import { TypeCheckerFallbackResolver } from './typechecker-bridge';

const AST_CACHE_SCHEMA_VERSION = 13;
const DEFAULT_AST_CACHE_RELATIVE_PATH = 'node_modules/.cache/sateen/ast-cache.json';

/**
 * Conventional single-file `.gen.ts` relative path constant (`'src/cdi-container.gen.ts'`).
 */
export const DEFAULT_CONTAINER_OUTPUT = 'src/cdi-container.gen.ts';

type CachedFileRecord = {
  readonly filePath: string;
  readonly statStamp: string;
  readonly structuralSignature: string;
  readonly serialized: SerializedParsedSourceFile;
  readonly persistedRowJson: string;
  readonly parsed: ParsedSourceFile;
};

type PersistedAstCacheEntry = {
  readonly statStamp: string;
  readonly structuralSignature: string;
  readonly serialized: SerializedParsedSourceFile;
};

type PersistedAstCachePayload = {
  readonly schemaVersion: number;
  readonly entries: readonly (readonly [string, PersistedAstCacheEntry])[];
};

type SynthesizedArtifact = {
  readonly emitted: EmittedContainerArtifact;
  readonly beanCount: number;
  readonly combinedSignature: string;
  readonly typeCheckerUsed: boolean;
};

/**
 * Behavioral contract for stateful and disk-cached incremental CDI container compilation.
 */
export interface ContainerCompiler {
  /**
   * Canonical project root directory.
   */
  readonly rootDir: string;

  /**
   * Canonical `.gen.ts` entrypoint output file path (`<outputDir>/index.gen.ts` in chunked directory mode).
   */
  readonly outputPath: string;

  /**
   * Canonical generated output directory path when operating in chunked directory mode (`undefined` in single-file `.ts` mode).
   */
  readonly outputDir?: string;

  /**
   * Canonical scan directory or `.ts` file entry paths.
   */
  readonly scanPaths: readonly string[];

  /**
   * Incrementally scans configured paths, re-parses only new/modified `.ts` files, short-circuits unchanged graphs, and updates `.gen.ts` if needed.
   *
   * @param overrides - Optional per-invocation configuration overrides merged over the base compiler configuration.
   */
  compile(overrides?: CdiConfig): IncrementalGenerateResult;

  /**
   * Fast single-file HMR/watcher incremental rebuild that re-parses only `changedFilePath` (or evicts it when deleted) without re-scanning unchanged files.
   *
   * @param changedFilePath - Absolute or `rootDir`-relative file path reported by a file watcher or bundler HMR hook.
   */
  compileChangedFile(changedFilePath: string): IncrementalGenerateResult;

  /**
   * Verifies whether the on-disk `.gen.ts` file matches the synthesized container output byte-for-byte without modifying `.gen.ts`.
   */
  checkFreshness(): boolean;
}

/**
 * Two-tier incremental CDI compiler combining an in-memory structural HMR session with a persistent on-disk AST summary cache.
 */
export class IncrementalContainerCompiler implements ContainerCompiler {
  private currentRootDir = '';
  private currentTarget: ContainerOutputTarget = { mode: 'file', outputPath: '' };
  private currentScanPaths: readonly string[] = [];
  private currentCacheFilePath = '';
  private currentLayoutKey = '';
  private cacheEnabled = true;
  private activeConfig: CdiConfig = {};

  private readonly parser: TsAstSourceParser;
  private resolver!: WorkspaceModuleResolver;
  private readonly typeCheckerResolver: TypeCheckerFallbackResolver;
  private graphBuilder!: BeanGraphBuilder;
  private readonly artifactSynchronizer: OutputArtifactSynchronizer;
  private readonly fileRecords = new Map<string, CachedFileRecord>();
  private readonly extraTrackedFiles = new Map<string, string>();
  private lastArtifact: SynthesizedArtifact | undefined;

  public constructor(
    private readonly baseConfig: CdiConfig = {},
    private readonly fileScanner: SourceFileScanner = new WorkspaceFileScanner()
  ) {
    this.parser = new TsAstSourceParser();
    this.typeCheckerResolver = new TypeCheckerFallbackResolver();
    this.artifactSynchronizer = new OutputArtifactSynchronizer(new TreeShakableCodeEmitter());
    this.applyConfiguration(baseConfig);
  }

  public get rootDir(): string {
    return this.currentRootDir;
  }

  public get outputPath(): string {
    return this.currentTarget.outputPath;
  }

  public get outputDir(): string | undefined {
    return this.currentTarget.outputDir;
  }

  public get scanPaths(): readonly string[] {
    return this.currentScanPaths;
  }

  public compile(overrides?: CdiConfig): IncrementalGenerateResult {
    if (overrides !== undefined) {
      this.applyConfiguration({ ...this.baseConfig, ...overrides });
    }
    const { artifact, diagnostics } = this.synchronizeAndSynthesize(false);
    return this.writeOrSkipArtifact(artifact, diagnostics);
  }

  public compileChangedFile(changedFilePath: string): IncrementalGenerateResult {
    if (this.lastArtifact === undefined) {
      return this.compile();
    }

    const canonicalTarget = resolveWithinBoundary(this.rootDir, changedFilePath, [this.rootDir]);
    if (
      !canonicalTarget.endsWith('.ts') ||
      this.fileScanner.isExcludedSourceFile(canonicalTarget, this.buildScanOptions()) ||
      !this.isWithinScanPaths(canonicalTarget)
    ) {
      return this.skipChangedFileRebuild(this.lastArtifact);
    }

    if (!fs.existsSync(canonicalTarget)) {
      if (!this.fileRecords.has(canonicalTarget)) {
        return this.skipChangedFileRebuild(this.lastArtifact);
      }
      this.fileRecords.delete(canonicalTarget);
      this.persistAstCache();
      const sortedPaths = [...this.fileRecords.keys()].sort();
      const { artifact, graphRebuilt, typeCheckerUsed } = this.buildOrReuseArtifact(sortedPaths, false, false);
      return this.writeOrSkipArtifact(artifact, {
        totalFiles: sortedPaths.length,
        reparsedFiles: 0,
        cachedFiles: sortedPaths.length,
        graphRebuilt,
        typeCheckerUsed
      });
    }

    const prevRecord = this.fileRecords.get(canonicalTarget);
    const statStamp = readFileStatStamp(canonicalTarget);
    const nextRecord = this.parseAndBuildRecord(canonicalTarget, statStamp);
    this.fileRecords.set(canonicalTarget, nextRecord);

    if (prevRecord?.structuralSignature !== nextRecord.structuralSignature) {
      this.persistAstCache();
    }

    const sortedPaths = [...this.fileRecords.keys()].sort();
    const { artifact, graphRebuilt, typeCheckerUsed } = this.buildOrReuseArtifact(sortedPaths, false, false);
    return this.writeOrSkipArtifact(artifact, {
      totalFiles: sortedPaths.length,
      reparsedFiles: 1,
      cachedFiles: sortedPaths.length - 1,
      graphRebuilt,
      typeCheckerUsed
    });
  }

  public checkFreshness(): boolean {
    const { artifact } = this.synchronizeAndSynthesize(true);
    return this.artifactSynchronizer.isFresh(artifact.emitted);
  }

  private applyConfiguration(nextConfig: CdiConfig): void {
    const nextRootDir = normalizeRootPath(nextConfig.rootDir ?? process.cwd());
    const scanEntries = nextConfig.scan ?? ['src'];
    const nextScanPaths = scanEntries.map(entry => resolveWithinBoundary(nextRootDir, entry, [nextRootDir]));
    const nextTarget = resolveContainerOutputTarget(nextRootDir, {
      output: nextConfig.output,
      scanEntries,
      tsconfigPath: nextConfig.tsconfig
    });
    const nextCacheFilePath = resolveWithinBoundary(
      nextRootDir,
      nextConfig.cacheFile ?? DEFAULT_AST_CACHE_RELATIVE_PATH,
      [nextRootDir]
    );
    const nextLayoutKey = JSON.stringify([nextRootDir, nextScanPaths, nextConfig.tsconfig]);

    this.activeConfig = nextConfig;
    this.currentTarget = nextTarget;
    this.cacheEnabled = nextConfig.cache !== false;
    this.currentCacheFilePath = nextCacheFilePath;

    if (nextLayoutKey !== this.currentLayoutKey) {
      this.currentLayoutKey = nextLayoutKey;
      this.currentRootDir = nextRootDir;
      this.currentScanPaths = nextScanPaths;
      this.fileRecords.clear();
      this.extraTrackedFiles.clear();
      this.lastArtifact = undefined;
      this.resolver = new WorkspaceModuleResolver(
        this.currentRootDir,
        this.parser,
        nextConfig.tsconfig,
        this.currentScanPaths
      );
      this.graphBuilder = new BeanGraphBuilder(this.resolver);
      this.loadPersistentAstCache();
    }
  }

  private synchronizeAndSynthesize(readOnlyCheck: boolean): {
    readonly artifact: SynthesizedArtifact;
    readonly diagnostics: IncrementalCompileDiagnostics;
  } {
    const scanned = this.fileScanner.scanFilesWithStats(this.scanPaths, this.buildScanOptions());
    const currentPathSet = new Set<string>();
    let reparsedFiles = 0;
    let cachedFiles = 0;
    let astCacheDirty = false;

    for (const item of scanned) {
      currentPathSet.add(item.filePath);
      const existing = this.fileRecords.get(item.filePath);
      if (existing !== undefined && existing.statStamp === item.statStamp) {
        cachedFiles += 1;
        continue;
      }
      const nextRecord = this.parseAndBuildRecord(item.filePath, item.statStamp);
      this.fileRecords.set(item.filePath, nextRecord);
      reparsedFiles += 1;
      astCacheDirty = true;
    }

    for (const oldPath of [...this.fileRecords.keys()]) {
      if (!currentPathSet.has(oldPath)) {
        this.fileRecords.delete(oldPath);
        astCacheDirty = true;
      }
    }

    let extraFilesChanged = false;
    for (const [extraPath, prevStamp] of this.extraTrackedFiles.entries()) {
      if (this.safeStatStamp(extraPath) !== prevStamp) {
        extraFilesChanged = true;
        break;
      }
    }

    if (astCacheDirty) {
      this.persistAstCache();
    }

    const sortedPaths = scanned.map(s => s.filePath);
    const { artifact, graphRebuilt, typeCheckerUsed } = this.buildOrReuseArtifact(
      sortedPaths,
      extraFilesChanged,
      readOnlyCheck
    );
    return {
      artifact,
      diagnostics: {
        totalFiles: sortedPaths.length,
        reparsedFiles,
        cachedFiles,
        graphRebuilt,
        typeCheckerUsed
      }
    };
  }

  private buildOrReuseArtifact(
    sortedFilePaths: readonly string[],
    forceRebuild: boolean,
    readOnlyCheck: boolean
  ): {
    readonly artifact: SynthesizedArtifact;
    readonly graphRebuilt: boolean;
    readonly typeCheckerUsed: boolean;
  } {
    const filesSignature = sortedFilePaths
      .map(fp => `${fp}\0${(this.fileRecords.get(fp) as CachedFileRecord).structuralSignature}`)
      .join('\n');
    const combinedSignature = `${this.computeEnvironmentSignature()}\n---\n${filesSignature}`;
    const hasStatefulExtensions = (this.activeConfig.extensions?.length ?? 0) > 0;

    if (
      !(forceRebuild || hasStatefulExtensions) &&
      this.lastArtifact !== undefined &&
      this.lastArtifact.combinedSignature === combinedSignature
    ) {
      return { artifact: this.lastArtifact, graphRebuilt: false, typeCheckerUsed: false };
    }
    const artifact = this.rebuildGraphAndEmit(sortedFilePaths, combinedSignature, readOnlyCheck);
    return { artifact, graphRebuilt: true, typeCheckerUsed: artifact.typeCheckerUsed };
  }

  private rebuildGraphAndEmit(
    sortedFilePaths: readonly string[],
    combinedSignature: string,
    readOnlyCheck: boolean
  ): SynthesizedArtifact {
    const cleanMap = new Map<string, ParsedSourceFile>();
    const initialParsedFiles: ParsedSourceFile[] = [];
    for (const fp of sortedFilePaths) {
      const rec = this.fileRecords.get(fp) as CachedFileRecord;
      cleanMap.set(fp, rec.parsed);
      initialParsedFiles.push(rec.parsed);
    }
    this.resolver.resetSnapshot(cleanMap);
    const typeResolved = this.typeCheckerResolver.resolveIfNeeded(initialParsedFiles, this.resolver, {
      rootDir: this.rootDir,
      tsconfigPath: this.activeConfig.tsconfig,
      mode: this.activeConfig.typeResolution ?? 'hybrid'
    });
    const prepared = prepareSpiAndExtensions({
      rootDir: this.rootDir,
      outputPath: this.outputPath,
      resolver: this.resolver,
      parser: this.parser,
      initialParsedFiles: typeResolved.files,
      spiPackages: this.activeConfig.spiPackages,
      autoDiscoverPackages: this.activeConfig.autoDiscoverPackages ?? true,
      loadServicesJson: true,
      services: this.activeConfig.services,
      externals: this.activeConfig.externals,
      extensions: this.activeConfig.extensions,
      containerPrefix: this.activeConfig.containerPrefix,
      importExtension: this.activeConfig.importExtension,
      prefersJsExtension: this.resolver.prefersJsExtension,
      mcpConfig: this.activeConfig.mcp,
      angularConfig: this.activeConfig.angular,
      plugins: this.activeConfig.plugins,
      readOnlyCheck
    });

    const graph = this.graphBuilder.build(prepared.parsedFiles, {
      discoveryMode: this.activeConfig.discoveryMode,
      defaultUnannotatedScope: this.activeConfig.defaultUnannotatedScope,
      programmaticExternals: prepared.externals,
      entrypoints: this.activeConfig.entrypoints,
      containerPrefix: this.activeConfig.containerPrefix,
      profiles: this.activeConfig.profiles,
      alternatives: this.activeConfig.alternatives,
      interceptors: this.activeConfig.interceptors,
      decorators: this.activeConfig.decorators,
      injectedSymbolIds: prepared.injectedSymbolIds,
      roots: this.activeConfig.roots,
      pruneUnreachable: this.activeConfig.pruneUnreachable,
      resolveTypeProgram: () =>
        this.typeCheckerResolver.getOrCreateProgram(prepared.parsedFiles, {
          rootDir: this.rootDir,
          tsconfigPath: this.activeConfig.tsconfig
        })
    });

    runValidationExtensions(graph, prepared.effectiveExtensions, {
      rootDir: this.rootDir,
      outputPath: this.outputPath,
      containerPrefix: this.activeConfig.containerPrefix,
      importExtension: this.activeConfig.importExtension,
      prefersJsExtension: this.resolver.prefersJsExtension,
      angularConfig: this.activeConfig.angular,
      plugins: this.activeConfig.plugins,
      readOnlyCheck,
      parsedFiles: prepared.parsedFiles,
      resolver: this.resolver
    });

    const emitted = this.artifactSynchronizer.emitArtifact(graph, this.currentTarget, {
      projectRoot: this.rootDir,
      scanPaths: this.scanPaths,
      containerPrefix: this.activeConfig.containerPrefix,
      importExtension: this.activeConfig.importExtension,
      prefersJsExtension: this.resolver.prefersJsExtension,
      allowUnawaitedAsyncCreate: this.activeConfig.allowUnawaitedAsyncCreate,
      emitChildScopes: this.activeConfig.emitChildScopes,
      emitPluginRegistry: this.activeConfig.emitPluginRegistry,
      emitOverrides: this.activeConfig.emitOverrides
    });

    this.extraTrackedFiles.clear();
    for (const cachedPath of this.resolver.getCachedWorkspaceFilePaths()) {
      if (!this.fileRecords.has(cachedPath)) {
        this.extraTrackedFiles.set(cachedPath, this.safeStatStamp(cachedPath));
      }
    }

    const artifact: SynthesizedArtifact = {
      emitted,
      beanCount: graph.beans.size,
      combinedSignature,
      typeCheckerUsed: typeResolved.typeCheckerUsed
    };
    this.lastArtifact = artifact;
    return artifact;
  }

  private writeOrSkipArtifact(
    artifact: SynthesizedArtifact,
    diagnostics: IncrementalCompileDiagnostics
  ): IncrementalGenerateResult {
    const synced = this.artifactSynchronizer.writeOrSkip(artifact.emitted);
    return {
      ...synced,
      beanCount: artifact.beanCount,
      diagnostics
    };
  }

  private skipChangedFileRebuild(artifact: SynthesizedArtifact): IncrementalGenerateResult {
    return this.writeOrSkipArtifact(artifact, {
      totalFiles: this.fileRecords.size,
      reparsedFiles: 0,
      cachedFiles: this.fileRecords.size,
      graphRebuilt: false,
      typeCheckerUsed: false
    });
  }

  private parseAndBuildRecord(canonicalPath: string, statStamp: string): CachedFileRecord {
    const sourceText = fs.readFileSync(canonicalPath, 'utf8');
    const parsed = this.parser.parseFile(canonicalPath, sourceText);
    const serialized = serializeParsedSourceFile(parsed);
    const serializedJson = JSON.stringify(serialized);
    const hasOmittedProducer = parsed.classes.some(cls => cls.producers.some(p => p.hasOmittedType === true));
    const hashInput = hasOmittedProducer ? `${serializedJson}\0${sourceText}` : serializedJson;
    const structuralSignature = crypto.createHash('sha1').update(hashInput).digest('base64url');
    const persistedRowJson = `[${JSON.stringify(canonicalPath)},{"statStamp":${JSON.stringify(statStamp)},"structuralSignature":${JSON.stringify(structuralSignature)},"serialized":${serializedJson}}]`;
    return {
      filePath: canonicalPath,
      statStamp,
      structuralSignature,
      serialized,
      persistedRowJson,
      parsed
    };
  }

  private computeEnvironmentSignature(): string {
    return JSON.stringify({
      discoveryMode: this.activeConfig.discoveryMode,
      defaultUnannotatedScope: this.activeConfig.defaultUnannotatedScope,
      containerPrefix: this.activeConfig.containerPrefix,
      entrypoints: this.activeConfig.entrypoints,
      allowUnawaitedAsyncCreate: this.activeConfig.allowUnawaitedAsyncCreate,
      emitChildScopes: this.activeConfig.emitChildScopes,
      emitPluginRegistry: this.activeConfig.emitPluginRegistry,
      emitOverrides: this.activeConfig.emitOverrides,
      roots: this.activeConfig.roots,
      pruneUnreachable: this.activeConfig.pruneUnreachable,
      typeResolution: this.activeConfig.typeResolution,
      importExtension: this.activeConfig.importExtension,
      autoDiscoverPackages: this.activeConfig.autoDiscoverPackages,
      outputPath: this.outputPath,
      outputMode: this.currentTarget.mode,
      externals: this.activeConfig.externals,
      services: this.activeConfig.services,
      spiPackages: this.activeConfig.spiPackages,
      profiles: this.activeConfig.profiles,
      alternatives: this.activeConfig.alternatives,
      interceptors: this.activeConfig.interceptors,
      decorators: this.activeConfig.decorators,
      exclude: this.activeConfig.exclude,
      mcp: this.activeConfig.mcp,
      angular: this.activeConfig.angular,
      plugins: this.activeConfig.plugins,
      pkgStamp: this.safeStatStamp(path.join(this.rootDir, 'package.json')),
      servicesStamp: this.safeStatStamp(path.join(this.rootDir, 'cdi.services.json')),
      beansJsonStamp: this.safeStatStamp(path.join(this.rootDir, 'beans.json')),
      tsConfigTsStamp: this.safeStatStamp(path.join(this.rootDir, 'sateen.config.ts')),
      sateenConfigStamp: this.safeStatStamp(path.join(this.rootDir, 'sateen.config.json')),
      cdiConfigStamp: this.safeStatStamp(path.join(this.rootDir, 'cdi.config.json'))
    });
  }

  private buildScanOptions(): SourceFileScanOptions {
    return {
      excludedFilePath: this.outputPath,
      excludedDirPath: this.outputDir,
      rootDir: this.rootDir,
      excludeGlobs: this.activeConfig.exclude
    };
  }

  private isWithinScanPaths(canonicalPath: string): boolean {
    return this.scanPaths.some(entry => canonicalPath === entry || canonicalPath.startsWith(`${entry}${path.sep}`));
  }

  private safeStatStamp(targetPath: string): string {
    return fs.existsSync(targetPath) ? readFileStatStamp(targetPath) : 'missing';
  }

  private loadPersistentAstCache(): void {
    if (!(this.cacheEnabled && fs.existsSync(this.currentCacheFilePath))) {
      return;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.currentCacheFilePath, 'utf8')) as PersistedAstCachePayload;
      if (raw.schemaVersion !== AST_CACHE_SCHEMA_VERSION) {
        return;
      }
      for (const [filePath, entry] of raw.entries) {
        const parsed = deserializeParsedSourceFile(entry.serialized);
        const persistedRowJson = JSON.stringify([filePath, entry]);
        this.fileRecords.set(filePath, {
          filePath,
          statStamp: entry.statStamp,
          structuralSignature: entry.structuralSignature,
          serialized: entry.serialized,
          persistedRowJson,
          parsed
        });
      }
    } catch {
      // Corrupt cache files are discarded and overwritten on the next compilation pass.
    }
  }

  private persistAstCache(): void {
    if (!this.cacheEnabled) {
      return;
    }
    const rows: string[] = [];
    for (const rec of this.fileRecords.values()) {
      rows.push(rec.persistedRowJson);
    }
    const payloadJson = `{"schemaVersion":${AST_CACHE_SCHEMA_VERSION},"entries":[${rows.join(',')}]}`;
    fs.mkdirSync(path.dirname(this.currentCacheFilePath), { recursive: true });
    fs.writeFileSync(this.currentCacheFilePath, payloadJson, 'utf8');
  }
}

/**
 * Creates a stateful {@link ContainerCompiler} session backed by an in-memory structural HMR cache and optional on-disk AST cache.
 *
 * @param config - Optional `@sateen/cdi` configuration.
 */
export function createIncrementalCompiler(config: CdiConfig = {}): ContainerCompiler {
  return new IncrementalContainerCompiler(config);
}
