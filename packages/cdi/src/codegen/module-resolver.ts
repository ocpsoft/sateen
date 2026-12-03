/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { TsAstSourceParser } from './ast-parser';
import { JsoncTsConfigResolver } from './compiler/jsonc-tsconfig-resolver';
import type { ModuleResolver, ParsedSourceFile, SourceParser, SymbolId } from './models';
import { normalizeRootPath, resolveWithinBoundary } from './security-paths';

/**
 * Workspace-aware module and barrel re-export symbol resolver with strict directory boundary checks.
 */
export class WorkspaceModuleResolver implements ModuleResolver {
  private readonly rootDir: string;
  private readonly allowedRoots: readonly string[];
  private readonly parser: SourceParser;
  private readonly cache = new Map<string, ParsedSourceFile>();
  private readonly virtualFiles = new Map<string, ParsedSourceFile>();
  private readonly resolvedSymbolCache = new Map<string, SymbolId>();
  private readonly resolvedModuleCache = new Map<string, string | undefined>();
  private readonly pathsMap: Readonly<Record<string, readonly string[]>>;
  private readonly baseUrlDir: string;

  /**
   * Whether the active `tsconfig.json` specifies `moduleResolution: Node16 | NodeNext`, preferring `.js` import specifiers.
   */
  public readonly prefersJsExtension: boolean;

  /**
   * Canonical directory resolved from `compilerOptions.rootDir` when configured in `tsconfig.json`.
   */
  public readonly configuredRootDir?: string;

  /**
   * Creates a workspace-bounded module and barrel re-export symbol resolver.
   *
   * @param rootDir - Workspace root directory.
   * @param parser - Syntax-only TypeScript AST parser.
   * @param tsconfigPath - Optional explicit `tsconfig.json` path.
   * @param allowedDirs - Optional additional permitted scan/source directories.
   */
  public constructor(
    rootDir: string,
    parser: SourceParser = new TsAstSourceParser(),
    tsconfigPath?: string,
    allowedDirs?: readonly string[]
  ) {
    this.rootDir = normalizeRootPath(rootDir);
    const extraRoots = (allowedDirs ?? []).map(dir => normalizeRootPath(dir));
    this.allowedRoots = [this.rootDir, ...extraRoots];
    this.parser = parser;

    const loadedTsConfig = new JsoncTsConfigResolver().resolveProjectConfig(this.rootDir, {
      tsconfigPath,
      allowedRoots: this.allowedRoots
    });
    this.pathsMap = loadedTsConfig.paths;
    this.baseUrlDir = loadedTsConfig.baseUrlDir;
    this.prefersJsExtension = loadedTsConfig.prefersJsExtension;
    this.configuredRootDir = loadedTsConfig.configuredRootDir;
  }

  public getParsedFile(filePath: string): ParsedSourceFile | undefined {
    if (filePath.startsWith('pkg://')) {
      return this.virtualFiles.get(filePath);
    }
    const directHit = this.cache.get(filePath);
    if (directHit !== undefined) {
      return directHit;
    }
    const canonical = resolveWithinBoundary(this.rootDir, filePath, this.allowedRoots);
    const cached = this.cache.get(canonical);
    if (cached !== undefined) {
      return cached;
    }
    if (!(fs.existsSync(canonical) && fs.statSync(canonical).isFile())) {
      return undefined;
    }
    const content = fs.readFileSync(canonical, 'utf8');
    const parsed = this.parser.parseFile(canonical, content);
    this.cache.set(canonical, parsed);
    return parsed;
  }

  /**
   * Registers or updates a pre-parsed workspace or virtual `pkg://` {@link ParsedSourceFile} in the resolver cache.
   *
   * @param parsed - Parsed source summary to store.
   */
  public registerParsedFile(parsed: ParsedSourceFile): void {
    this.resolvedSymbolCache.clear();
    if (parsed.filePath.startsWith('pkg://')) {
      this.virtualFiles.set(parsed.filePath, parsed);
      this.resolvedModuleCache.clear();
    } else {
      this.cache.set(parsed.filePath, parsed);
    }
  }

  /**
   * Evicts a canonical or relative workspace `.ts` file from the resolver cache and resets memoized symbol/module lookups.
   *
   * @param filePath - Workspace file path to evict.
   */
  public evictFile(filePath: string): void {
    const canonical = resolveWithinBoundary(this.rootDir, filePath, this.allowedRoots);
    this.cache.delete(canonical);
    this.resolvedSymbolCache.clear();
    this.resolvedModuleCache.clear();
  }

  /**
   * Restores the resolver's workspace AST cache to a clean snapshot and clears virtual `pkg://` / memoized resolution state.
   *
   * @param cleanFiles - Map of canonical file paths to unenhanced {@link ParsedSourceFile} records.
   */
  public resetSnapshot(cleanFiles: ReadonlyMap<string, ParsedSourceFile>): void {
    this.cache.clear();
    this.virtualFiles.clear();
    this.resolvedSymbolCache.clear();
    this.resolvedModuleCache.clear();
    for (const [fp, parsed] of cleanFiles.entries()) {
      this.cache.set(fp, parsed);
    }
  }

  /**
   * Returns all canonical workspace `.ts` file paths currently held in the resolver cache.
   */
  public getCachedWorkspaceFilePaths(): readonly string[] {
    return [...this.cache.keys()];
  }

  /**
   * Registers an already in-memory source file (useful for dynamic test evaluation).
   */
  public primeFile(filePath: string, sourceText: string): ParsedSourceFile {
    const canonical = resolveWithinBoundary(this.rootDir, filePath, this.allowedRoots);
    const parsed = this.parser.parseFile(canonical, sourceText);
    this.cache.set(canonical, parsed);
    this.resolvedSymbolCache.clear();
    this.resolvedModuleCache.clear();
    return parsed;
  }

  public resolveSymbol(fromFilePath: string, localName: string): SymbolId {
    const cacheKey = `${fromFilePath}\0${localName}`;
    const cachedSym = this.resolvedSymbolCache.get(cacheKey);
    if (cachedSym !== undefined) {
      return cachedSym;
    }
    const resolved = this.computeResolvedSymbol(fromFilePath, localName);
    this.resolvedSymbolCache.set(cacheKey, resolved);
    return resolved;
  }

  private computeResolvedSymbol(fromFilePath: string, localName: string): SymbolId {
    const parsed = this.getParsedFile(fromFilePath);
    if (parsed === undefined) {
      return `${fromFilePath}#${localName}`;
    }
    const importBinding = parsed.imports.get(localName);
    if (importBinding !== undefined) {
      return this.resolveImportBindingTarget(
        parsed.filePath,
        importBinding.moduleSpecifier,
        importBinding.importedName
      );
    }
    if (parsed.localDeclarations.has(localName)) {
      return `${parsed.filePath}#${localName}`;
    }
    if (localName.includes('.')) {
      const dotIdx = localName.indexOf('.');
      const firstSeg = localName.slice(0, dotIdx);
      const rest = localName.slice(dotIdx + 1);
      const prefixImport = parsed.imports.get(firstSeg);
      if (prefixImport !== undefined) {
        const targetExportedName = prefixImport.importedName === '*' ? rest : `${prefixImport.importedName}.${rest}`;
        return this.resolveImportBindingTarget(parsed.filePath, prefixImport.moduleSpecifier, targetExportedName);
      }
    }
    return `global#${localName}`;
  }

  private resolveImportBindingTarget(fromFilePath: string, moduleSpecifier: string, importedName: string): SymbolId {
    if (moduleSpecifier === '@sateen/cdi' || moduleSpecifier.startsWith('@sateen/cdi/')) {
      return `${moduleSpecifier}#${importedName}`;
    }
    const targetParsed = this.resolveAndParseModule(fromFilePath, moduleSpecifier);
    if (targetParsed === undefined) {
      return `${moduleSpecifier}#${importedName}`;
    }
    return this.traceExportedSymbol(targetParsed, importedName, new Set<string>());
  }

  /**
   * Resolves a relative or `tsconfig` path-mapped module specifier from `fromFilePath` to an existing `.ts` file inside allowed roots.
   *
   * @param fromFilePath - Importing file path.
   * @param moduleSpecifier - Raw import module specifier.
   */
  public resolveModuleFile(fromFilePath: string, moduleSpecifier: string): string | undefined {
    const pkgKey = `pkg://${moduleSpecifier}`;
    if (this.virtualFiles.has(pkgKey)) {
      return pkgKey;
    }

    const fromDir = fromFilePath.startsWith('pkg://') ? this.rootDir : path.dirname(fromFilePath);
    const modCacheKey = `${fromDir}\0${moduleSpecifier}`;
    if (this.resolvedModuleCache.has(modCacheKey)) {
      return this.resolvedModuleCache.get(modCacheKey);
    }
    const resolved = this.computeResolvedModuleFile(fromDir, moduleSpecifier);
    this.resolvedModuleCache.set(modCacheKey, resolved);
    return resolved;
  }

  private computeResolvedModuleFile(fromDir: string, moduleSpecifier: string): string | undefined {
    const strippedSpecifier = moduleSpecifier.replace(/\.(?:js|mjs|cjs|ts)$/, '');

    if (moduleSpecifier.startsWith('.')) {
      return this.tryCandidateFiles(path.resolve(fromDir, strippedSpecifier));
    }

    for (const [pattern, replacements] of Object.entries(this.pathsMap)) {
      const wildcardIdx = pattern.indexOf('*');
      if (wildcardIdx === -1 && pattern === moduleSpecifier) {
        for (const rep of replacements) {
          const hit = this.tryCandidateFiles(path.resolve(this.baseUrlDir, rep.replace(/\.(?:js|ts)$/, '')));
          if (hit !== undefined) {
            return hit;
          }
        }
      } else if (wildcardIdx !== -1) {
        const prefix = pattern.slice(0, wildcardIdx);
        const suffix = pattern.slice(wildcardIdx + 1);
        if (moduleSpecifier.startsWith(prefix) && moduleSpecifier.endsWith(suffix)) {
          const matchedMiddle = moduleSpecifier.slice(prefix.length, moduleSpecifier.length - suffix.length);
          for (const rep of replacements) {
            const mapped = rep.replace('*', matchedMiddle).replace(/\.(?:js|ts)$/, '');
            const hit = this.tryCandidateFiles(path.resolve(this.baseUrlDir, mapped));
            if (hit !== undefined) {
              return hit;
            }
          }
        }
      }
    }

    return undefined;
  }

  private resolveAndParseModule(fromFilePath: string, moduleSpecifier: string): ParsedSourceFile | undefined {
    const targetFile = this.resolveModuleFile(fromFilePath, moduleSpecifier);
    return targetFile !== undefined ? this.getParsedFile(targetFile) : undefined;
  }

  private traceExportedSymbol(parsed: ParsedSourceFile, exportedName: string, visited: Set<string>): SymbolId {
    const filePath = parsed.filePath;
    const visitKey = `${filePath}#${exportedName}`;
    if (visited.has(visitKey)) {
      return visitKey;
    }
    visited.add(visitKey);

    if (parsed.localExports.has(exportedName)) {
      const localTarget = parsed.localExportAliases.get(exportedName);
      if (localTarget !== undefined) {
        return this.traceExportedSymbol(parsed, localTarget, visited);
      }
      const reExportedImport = parsed.imports.get(exportedName);
      if (reExportedImport !== undefined) {
        if (reExportedImport.importedName === '*') {
          return `${parsed.filePath}#${exportedName}`;
        }
        const upstream = this.resolveAndParseModule(filePath, reExportedImport.moduleSpecifier);
        if (upstream !== undefined) {
          return this.traceExportedSymbol(upstream, reExportedImport.importedName, visited);
        }
      }
      return `${parsed.filePath}#${exportedName}`;
    }

    if (exportedName.includes('.')) {
      const dotIdx = exportedName.indexOf('.');
      const rootPrefix = exportedName.slice(0, dotIdx);
      const memberRest = exportedName.slice(dotIdx + 1);
      if (parsed.localExports.has(rootPrefix)) {
        const aliasTarget = parsed.localExportAliases.get(rootPrefix) ?? rootPrefix;
        const reExportedNsImport = parsed.imports.get(aliasTarget);
        if (reExportedNsImport !== undefined) {
          const upstream = this.resolveAndParseModule(filePath, reExportedNsImport.moduleSpecifier);
          if (upstream !== undefined) {
            const nextName =
              reExportedNsImport.importedName === '*' ? memberRest : `${reExportedNsImport.importedName}.${memberRest}`;
            return this.traceExportedSymbol(upstream, nextName, visited);
          }
        } else if (aliasTarget !== rootPrefix) {
          return this.traceExportedSymbol(parsed, `${aliasTarget}.${memberRest}`, visited);
        }
      }
    }

    for (const reExport of parsed.reExports) {
      if (reExport.kind === 'namespace' && reExport.namespaceExportName !== undefined) {
        if (exportedName === reExport.namespaceExportName) {
          return `${filePath}#${exportedName}`;
        }
        if (exportedName.startsWith(`${reExport.namespaceExportName}.`)) {
          const subExportName = exportedName.slice(reExport.namespaceExportName.length + 1);
          const target = this.resolveAndParseModule(filePath, reExport.moduleSpecifier);
          if (target !== undefined) {
            return this.traceExportedSymbol(target, subExportName, visited);
          }
        }
      }
      if (reExport.kind === 'named' && reExport.mappings !== undefined) {
        for (const mapping of reExport.mappings) {
          if (mapping.exportedName === exportedName) {
            const target = this.resolveAndParseModule(filePath, reExport.moduleSpecifier);
            if (target !== undefined) {
              return this.traceExportedSymbol(target, mapping.localOrImportedName, visited);
            }
          } else if (exportedName.startsWith(`${mapping.exportedName}.`)) {
            const subRest = exportedName.slice(mapping.exportedName.length + 1);
            const target = this.resolveAndParseModule(filePath, reExport.moduleSpecifier);
            if (target !== undefined) {
              return this.traceExportedSymbol(target, `${mapping.localOrImportedName}.${subRest}`, visited);
            }
          }
        }
      }
    }

    for (const reExport of parsed.reExports) {
      if (reExport.kind === 'wildcard') {
        const target = this.resolveAndParseModule(filePath, reExport.moduleSpecifier);
        if (target !== undefined) {
          const candidateId = this.traceExportedSymbol(target, exportedName, visited);
          const hashIdx = candidateId.indexOf('#');
          const candidateFile = candidateId.slice(0, hashIdx);
          const candidateSym = candidateId.slice(hashIdx + 1);
          const candidateParsed = this.getParsedFile(candidateFile);
          if (
            candidateParsed !== undefined &&
            (candidateParsed.localExports.has(candidateSym) ||
              candidateParsed.reExports.some(r => r.kind === 'namespace' && r.namespaceExportName === candidateSym))
          ) {
            return candidateId;
          }
        }
      }
    }

    return visitKey;
  }

  private tryCandidateFiles(basePathWithoutExt: string): string | undefined {
    const candidates = [`${basePathWithoutExt}.ts`, path.join(basePathWithoutExt, 'index.ts')];
    for (const candidate of candidates) {
      if (this.cache.has(candidate)) {
        return candidate;
      }
      if (!this.isInsideAllowedRoots(candidate)) {
        continue;
      }
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return fs.realpathSync(candidate);
      }
    }
    return undefined;
  }

  private isInsideAllowedRoots(candidate: string): boolean {
    const resolved = path.resolve(candidate);
    for (const root of this.allowedRoots) {
      if (resolved === root || resolved.startsWith(`${root}${path.sep}`)) {
        return true;
      }
    }
    return false;
  }
}

/**
 * Resolves Solution-Style `tsconfig.json` files (`"files": [], "references": [...]` without `"compilerOptions"`)
 * to their primary referenced project configuration (`tsconfig.app.json` / `tsconfig.build.json`, or the first existing reference).
 *
 * @param candidatePath - Candidate `tsconfig.json` file path.
 */
export function resolveEffectiveTsConfigPath(candidatePath: string): string {
  return new JsoncTsConfigResolver().resolveEffectiveConfigPath(candidatePath);
}
