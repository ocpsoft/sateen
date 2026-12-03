/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeRootPath,
  type ParsedSourceFile,
  resolveWithinBoundary,
  TsAstSourceParser,
  WorkspaceFileScanner,
  WorkspaceModuleResolver
} from '@sateen/cdi/codegen';
import { ImportGraphCrawler } from './import-graph-crawler';

const defaultFileScanner = new WorkspaceFileScanner();

/**
 * Controls how {@link TestWorkspaceIndex} discovers TypeScript files inside a workspace.
 *
 * - `'demand'` (default): Crawls imports transitively starting from the test file and deployment classes without scanning unrelated directories.
 * - `'eager'`: Scans all `scanDirs` upfront on cold startup.
 */
export type WorkspaceIndexStrategy = 'demand' | 'eager';

/**
 * Configuration options for {@link TestWorkspaceIndex.forWorkspace}.
 */
export interface TestWorkspaceIndexOptions {
  /**
   * Optional `tsconfig.json` path relative to `rootDir` (or inside `rootDir`) used to resolve `paths` aliases.
   */
  readonly tsconfig?: string;

  /**
   * File indexing mode (`'demand'` by default).
   */
  readonly indexStrategy?: WorkspaceIndexStrategy;
}

/**
 * Cached per-root AST and module resolution index shared across `TestDeployment` test cases in a worker process.
 */
export class TestWorkspaceIndex {
  private static readonly cacheByRoot = new Map<string, TestWorkspaceIndex>();

  /**
   * Canonical project root directory managed by this workspace index.
   */
  public readonly rootDir: string;

  /**
   * Underlying workspace module and barrel symbol resolver.
   */
  public readonly resolver: WorkspaceModuleResolver;
  private readonly resolvedScans: readonly string[];
  private readonly crawler: ImportGraphCrawler;
  private readonly scannedFiles = new Map<string, ParsedSourceFile>();
  private readonly classSymbolLookup = new Map<string, string[]>();
  private readonly interfaceSymbolLookup = new Map<string, string[]>();
  private eagerlyScanned = false;

  private constructor(rootDir: string, scanDirs: readonly string[], options: TestWorkspaceIndexOptions) {
    this.rootDir = normalizeRootPath(rootDir);
    const parser = new TsAstSourceParser();
    this.resolvedScans = scanDirs.map(dir => resolveWithinBoundary(this.rootDir, dir, [this.rootDir]));
    this.resolver = new WorkspaceModuleResolver(this.rootDir, parser, options.tsconfig, this.resolvedScans);
    this.crawler = new ImportGraphCrawler(this.resolver, parsed => this.recordParsedFile(parsed));

    if (options.indexStrategy === 'eager') {
      this.ensureEagerlyScanned();
    }
  }

  /**
   * Returns a cached or newly created {@link TestWorkspaceIndex} for `rootDir`, `scanDirs`, and `options`.
   */
  public static forWorkspace(
    rootDir: string,
    scanDirs: readonly string[] = ['src'],
    options?: TestWorkspaceIndexOptions
  ): TestWorkspaceIndex {
    const normalizedRoot = normalizeRootPath(rootDir);
    const strategy = options?.indexStrategy ?? 'demand';
    const tsconfigKey = options?.tsconfig ?? '';
    const cacheKey = `${normalizedRoot}::${[...scanDirs].sort().join(',')}::${tsconfigKey}::${strategy}`;
    const existing = TestWorkspaceIndex.cacheByRoot.get(cacheKey);
    if (existing !== undefined) {
      return existing;
    }
    const created = new TestWorkspaceIndex(normalizedRoot, scanDirs, {
      tsconfig: options?.tsconfig,
      indexStrategy: strategy
    });
    TestWorkspaceIndex.cacheByRoot.set(cacheKey, created);
    return created;
  }

  /**
   * Returns `true` when `filePath` resolves inside `rootDir`.
   */
  public isWithinWorkspace(filePath: string): boolean {
    const resolved = fs.existsSync(filePath) ? fs.realpathSync(filePath) : path.resolve(this.rootDir, filePath);
    return resolved === this.rootDir || resolved.startsWith(`${this.rootDir}${path.sep}`);
  }

  /**
   * Crawls the transitive import graph starting from `seedFiles` and returns all reachable {@link ParsedSourceFile} records.
   */
  public crawlFromSeeds(seedFiles: readonly string[]): readonly ParsedSourceFile[] {
    const canonicalSeeds = seedFiles.map(seed => resolveWithinBoundary(this.rootDir, seed, [this.rootDir]));
    return this.crawler.crawlFromSeeds(canonicalSeeds);
  }

  /**
   * Scans all configured `scanDirs` once when eager indexing or fallback class discovery is needed.
   */
  public ensureEagerlyScanned(): void {
    if (this.eagerlyScanned) {
      return;
    }
    this.eagerlyScanned = true;
    for (const discoveredFile of defaultFileScanner.scanFiles(this.resolvedScans, { includeTestFiles: true })) {
      this.ensureFileIndexed(discoveredFile);
    }
  }

  /**
   * Ensures `filePath` inside `rootDir` has been parsed and indexed, returning its {@link ParsedSourceFile}.
   */
  public ensureFileIndexed(filePath: string): ParsedSourceFile | undefined {
    const canonical = resolveWithinBoundary(this.rootDir, filePath, [this.rootDir]);
    const existing = this.scannedFiles.get(canonical);
    if (existing !== undefined) {
      return existing;
    }
    const parsed = this.resolver.getParsedFile(canonical);
    if (parsed !== undefined) {
      this.recordParsedFile(parsed);
    }
    return parsed;
  }

  /**
   * Locates the canonical `<filePath>#<className>` symbol ID for a class constructor passed to `TestDeployment`.
   */
  public locateClassSymbolId(className: string, preferredFile?: string): string | undefined {
    return this.locateDeclarationSymbolId(className, 'class', preferredFile);
  }

  /**
   * Locates the canonical `<filePath>#<interfaceName>` symbol ID for a `CdiContract` token passed to `TestDeployment`.
   */
  public locateInterfaceSymbolId(interfaceName: string, preferredFile?: string): string | undefined {
    return this.locateDeclarationSymbolId(interfaceName, 'interface', preferredFile);
  }

  private locateDeclarationSymbolId(
    symbolName: string,
    kind: 'class' | 'interface',
    preferredFile?: string
  ): string | undefined {
    if (preferredFile !== undefined && this.isWithinWorkspace(preferredFile)) {
      this.crawlFromSeeds([preferredFile]);
      const parsedCaller = this.ensureFileIndexed(preferredFile);
      if (parsedCaller !== undefined) {
        if (kind === 'class') {
          const localMatch = parsedCaller.classes.find(
            cls => cls.name === symbolName || cls.name.endsWith(`.${symbolName}`)
          );
          if (localMatch !== undefined) {
            return `${parsedCaller.filePath}#${localMatch.name}`;
          }
        } else if (parsedCaller.interfaces.has(symbolName)) {
          return `${parsedCaller.filePath}#${symbolName}`;
        }
        if (parsedCaller.imports.has(symbolName)) {
          const resolved = this.resolver.resolveSymbol(parsedCaller.filePath, symbolName);
          if (!resolved.startsWith('@') && resolved.includes('#')) {
            const targetFile = resolved.slice(0, resolved.indexOf('#'));
            this.crawlFromSeeds([targetFile]);
            return resolved;
          }
        }
      }
    }

    const lookupMap = kind === 'class' ? this.classSymbolLookup : this.interfaceSymbolLookup;
    const demandCandidates = lookupMap.get(symbolName);
    if (demandCandidates !== undefined) {
      return demandCandidates[0];
    }

    this.ensureEagerlyScanned();
    return lookupMap.get(symbolName)?.[0];
  }

  /**
   * Returns all currently parsed and indexed TypeScript source files in this workspace index.
   */
  public getAllIndexedFiles(): readonly ParsedSourceFile[] {
    return [...this.scannedFiles.values()];
  }

  private recordParsedFile(parsed: ParsedSourceFile): void {
    this.scannedFiles.set(parsed.filePath, parsed);
    const addLookup = (key: string, symbolId: string): void => {
      let list = this.classSymbolLookup.get(key);
      if (list === undefined) {
        list = [];
        this.classSymbolLookup.set(key, list);
      }
      if (!list.includes(symbolId)) {
        list.push(symbolId);
      }
    };
    for (const cls of parsed.classes) {
      const symbolId = `${parsed.filePath}#${cls.name}`;
      addLookup(cls.name, symbolId);
      if (cls.name.includes('.')) {
        addLookup(cls.name.slice(cls.name.lastIndexOf('.') + 1), symbolId);
      }
    }
    for (const ifaceName of parsed.interfaces.keys()) {
      const ifaceSymbolId = `${parsed.filePath}#${ifaceName}`;
      let ifaceList = this.interfaceSymbolLookup.get(ifaceName);
      if (ifaceList === undefined) {
        ifaceList = [];
        this.interfaceSymbolLookup.set(ifaceName, ifaceList);
      }
      if (!ifaceList.includes(ifaceSymbolId)) {
        ifaceList.push(ifaceSymbolId);
      }
    }
  }
}

/**
 * Infers the calling `.ts` test file from the current V8 stack trace when `callerFile` is omitted.
 */
export function detectCallerTestFile(stackText: string | undefined, harnessDir: string): string | undefined {
  if (stackText === undefined) {
    return undefined;
  }
  const normalizedHarnessDir = normalizeRootPath(harnessDir);
  const siblingSrcDir = path.join(path.dirname(normalizedHarnessDir), 'src');
  for (const line of stackText.split('\n')) {
    const match = /(?:\(|\s)((?:file:\/\/\/|\/)[^():\s]+\.[cm]?tsx?):\d+:\d+/.exec(line);
    const rawPath = match?.[1];
    if (rawPath === undefined) {
      continue;
    }
    const fsPath = rawPath.startsWith('file://') ? fileURLToPath(rawPath) : rawPath;
    if (fsPath.includes(`${path.sep}node_modules${path.sep}`)) {
      continue;
    }
    const resolved = fs.existsSync(fsPath) ? fs.realpathSync(fsPath) : path.resolve(fsPath);
    if (
      resolved === normalizedHarnessDir ||
      resolved.startsWith(`${normalizedHarnessDir}${path.sep}`) ||
      resolved.startsWith(`${siblingSrcDir}${path.sep}`)
    ) {
      continue;
    }
    return resolved;
  }
  return undefined;
}

/**
 * Walks upward from `startFileOrDir` to find the nearest directory containing `tsconfig.json` or `package.json`.
 */
export function detectNearestProjectRoot(startFileOrDir: string): string {
  let cursor =
    fs.existsSync(startFileOrDir) && fs.statSync(startFileOrDir).isFile()
      ? path.dirname(startFileOrDir)
      : path.resolve(startFileOrDir);

  while (true) {
    if (fs.existsSync(path.join(cursor, 'tsconfig.json')) || fs.existsSync(path.join(cursor, 'package.json'))) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return startFileOrDir;
    }
    cursor = parent;
  }
}
