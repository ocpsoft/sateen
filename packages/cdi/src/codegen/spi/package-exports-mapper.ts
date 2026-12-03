/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type { ParsedSourceFile } from '../models';
import type { WorkspaceModuleResolver } from '../module-resolver';

/**
 * Result of partitioning a package's scanned `.ts` files across its public `package.json` `"exports"` subpaths.
 */
export type SubpathPartitionPlan = {
  /**
   * Ordered public package specifiers (`'@acme/commerce/billing'`, `'@acme/commerce'`).
   */
  readonly specifiers: readonly string[];

  /**
   * Scanned source files owned by each public package specifier.
   */
  readonly filesBySpecifier: ReadonlyMap<string, readonly ParsedSourceFile[]>;

  /**
   * Owning public package specifier for each canonical `.ts` source file path.
   */
  readonly fileToSpecifier: ReadonlyMap<string, string>;

  /**
   * Narrower public subpaths re-exported by a broader barrel subpath (such as root `'.'` re-exporting `'./billing'`).
   */
  readonly reExportedSubpaths: ReadonlyMap<string, readonly string[]>;
};

type ResolvedSubpathEntry = {
  readonly subpathKey: string;
  readonly specifier: string;
  readonly entryFile: string;
  readonly depth: number;
};

/**
 * Maps `package.json` `"exports"` subpaths (`"."`, `"./billing"`, `"./payment"`, `"./http"`) back to scanned TypeScript
 * source files so `cdi-spi.json` preserves narrow subpath boundaries inside a single shared CDI container.
 */
export class PackageExportsMapper {
  /**
   * Partitions `parsedFiles` by their narrowest public `"exports"` subpath when `<rootDir>/package.json` defines
   * one or more `./<subpath>` entrypoints, or returns `undefined` for single-entrypoint packages.
   */
  public partitionByExports(
    rootDir: string,
    packageName: string,
    scanDirs: readonly string[],
    parsedFiles: readonly ParsedSourceFile[],
    resolver: WorkspaceModuleResolver
  ): SubpathPartitionPlan | undefined {
    const exportsMap = this.readSubpathExportsMap(rootDir);
    if (exportsMap === undefined) {
      return undefined;
    }

    const parsedByPath = new Map<string, ParsedSourceFile>();
    for (const file of parsedFiles) {
      parsedByPath.set(file.filePath, file);
    }

    const entries: ResolvedSubpathEntry[] = [];
    for (const [subpathKey, targetValue] of Object.entries(exportsMap)) {
      if (!subpathKey.startsWith('.') || subpathKey.endsWith('.json')) {
        continue;
      }
      const entryFile = this.resolveEntrySourceFile(rootDir, scanDirs, targetValue, parsedByPath);
      if (entryFile === undefined) {
        continue;
      }
      const specifier = subpathKey === '.' ? packageName : `${packageName}/${subpathKey.slice(2)}`;
      const depth = subpathKey === '.' ? 0 : subpathKey.split('/').length;
      entries.push({ subpathKey, specifier, entryFile, depth });
    }

    const hasNarrowSubpath = entries.some(entry => entry.subpathKey !== '.');
    if (!hasNarrowSubpath) {
      return undefined;
    }

    entries.sort((left, right) => right.depth - left.depth || left.specifier.localeCompare(right.specifier));

    const fileToSpecifier = new Map<string, string>();
    const filesBySpecifier = new Map<string, ParsedSourceFile[]>();
    const reExportedSubpaths = new Map<string, string[]>();

    for (const entry of entries) {
      const ownedFiles: ParsedSourceFile[] = [];
      const delegatedSpecs = new Set<string>();

      const walkReachable = (filePath: string): void => {
        const existingOwner = fileToSpecifier.get(filePath);
        if (existingOwner !== undefined) {
          if (existingOwner !== entry.specifier) {
            delegatedSpecs.add(existingOwner);
          }
          return;
        }
        const parsed = parsedByPath.get(filePath) as ParsedSourceFile;
        fileToSpecifier.set(filePath, entry.specifier);
        ownedFiles.push(parsed);

        for (const reExport of parsed.reExports) {
          const target = resolver.resolveModuleFile(filePath, reExport.moduleSpecifier);
          if (target !== undefined) {
            walkReachable(target);
          }
        }
        for (const exportedSym of parsed.localExports) {
          const aliasTarget = parsed.localExportAliases.get(exportedSym) ?? exportedSym;
          const imported = parsed.imports.get(aliasTarget);
          if (imported !== undefined) {
            const target = resolver.resolveModuleFile(filePath, imported.moduleSpecifier);
            if (target !== undefined) {
              walkReachable(target);
            }
          }
        }
      };

      walkReachable(entry.entryFile);
      filesBySpecifier.set(entry.specifier, ownedFiles);
      reExportedSubpaths.set(entry.specifier, [...delegatedSpecs].sort());
    }

    const specifiers = entries.map(entry => entry.specifier).sort();
    return {
      specifiers,
      filesBySpecifier,
      fileToSpecifier,
      reExportedSubpaths
    };
  }

  private readSubpathExportsMap(rootDir: string): Readonly<Record<string, unknown>> | undefined {
    const pkgJsonPath = path.join(rootDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) {
      return undefined;
    }
    const raw = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { readonly exports?: unknown };
    if (typeof raw.exports !== 'object' || raw.exports === null || Array.isArray(raw.exports)) {
      return undefined;
    }
    return raw.exports as Readonly<Record<string, unknown>>;
  }

  private resolveEntrySourceFile(
    rootDir: string,
    scanDirs: readonly string[],
    targetValue: unknown,
    parsedByPath: ReadonlyMap<string, ParsedSourceFile>
  ): string | undefined {
    const rawTargets: string[] = [];
    this.collectTargetStrings(targetValue, rawTargets);

    for (const rawTarget of rawTargets) {
      const stem = rawTarget.replace(/^\.\//, '').replace(/(?:\.d\.[cm]?ts|\.[cm]?[jt]s)$/, '');
      const candidates: string[] = [path.join(rootDir, `${stem}.ts`), path.join(rootDir, stem, 'index.ts')];
      const slashIdx = stem.indexOf('/');
      if (slashIdx !== -1) {
        const innerStem = stem.slice(slashIdx + 1);
        for (const scanDir of scanDirs) {
          candidates.push(path.join(scanDir, `${innerStem}.ts`), path.join(scanDir, innerStem, 'index.ts'));
        }
      }
      for (const candidate of candidates) {
        const resolved = fs.existsSync(candidate) ? fs.realpathSync(candidate) : candidate;
        if (parsedByPath.has(resolved)) {
          return resolved;
        }
      }
    }
    return undefined;
  }

  private collectTargetStrings(value: unknown, out: string[]): void {
    if (typeof value === 'string') {
      out.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        this.collectTargetStrings(item, out);
      }
      return;
    }
    if (typeof value === 'object' && value !== null) {
      for (const nested of Object.values(value)) {
        this.collectTargetStrings(nested, out);
      }
    }
  }
}
