/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';

const IGNORED_SCAN_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.git', '.turbo']);

/**
 * Filtering options applied when discovering TypeScript source files on disk.
 */
export type SourceFileScanOptions = {
  /**
   * Canonical absolute file path to exclude (for example the generated `.gen.ts` output path).
   */
  readonly excludedFilePath?: string;

  /**
   * Canonical absolute directory path to exclude recursively (for example a `.cdi` or custom generated container directory).
   */
  readonly excludedDirPath?: string;

  /**
   * Whether `.test.ts`, `.spec.ts`, and `.mock.ts` files should be retained (defaults to `false`; enabled by `TestDeployment` workspace indexing).
   */
  readonly includeTestFiles?: boolean;

  /**
   * Project root directory used to evaluate relative `excludeGlobs` patterns.
   */
  readonly rootDir?: string;

  /**
   * Optional glob exclusion patterns (`'**\/legacy/**'`, `'src/ignored-*.ts'`) from `beans.json` or `CdiConfig.exclude`.
   */
  readonly excludeGlobs?: readonly string[];

  /**
   * Whether `.d.ts` declaration files should be retained when scanning `dist`-only `beans.json` Bean Archives.
   */
  readonly includeDeclarationFiles?: boolean;
};

function compileGlobPattern(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  const escaped = normalized
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/^\*\*\//, '__LEADING_GLOBSTAR__')
    .replace(/\/\*\*$/g, '__TRAILING_GLOBSTAR__')
    .replace(/\/\*\*\//g, '__MID_GLOBSTAR__')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/__LEADING_GLOBSTAR__/g, '(?:.*/)?')
    .replace(/__TRAILING_GLOBSTAR__/g, '(?:/.*)?')
    .replace(/__MID_GLOBSTAR__/g, '/(?:.*/)?');
  return new RegExp(`^${escaped}$`);
}

/**
 * Canonical `.ts` file path paired with a high-resolution filesystem change stamp.
 */
export type ScannedSourceFileStat = {
  /**
   * Canonical absolute `.ts` file path.
   */
  readonly filePath: string;

  /**
   * Nanosecond `mtimeNs:ctimeNs:size` stamp used to detect file edits without re-reading unchanged files.
   */
  readonly statStamp: string;
};

/**
 * Reads a nanosecond-resolution `mtimeNs:ctimeNs:size:ino` stamp for `filePath`.
 *
 * @param filePath - Existing filesystem path to stat.
 */
export function readFileStatStamp(filePath: string): string {
  const st = fs.statSync(filePath, { bigint: true });
  return `${st.mtimeNs}:${st.ctimeNs}:${st.size}:${st.ino}`;
}

/**
 * Behavioral contract for discovering analyzable `.ts` source files across workspace directories and explicit file entries.
 */
export interface SourceFileScanner {
  /**
   * Returns `true` when `filePath` should be skipped based on `.d.ts`, `.gen.ts`, test suffixes, or `options.excludedFilePath`.
   *
   * @param filePath - Candidate `.ts` path to evaluate.
   * @param options - Optional exclusion policy.
   */
  isExcludedSourceFile(filePath: string, options?: SourceFileScanOptions): boolean;

  /**
   * Recursively scans `entryPaths` (ignoring hidden directories and standard build/dependency folders) and returns sorted canonical `.ts` real paths.
   *
   * @param entryPaths - Directory or `.ts` file paths to scan.
   * @param options - Optional exclusion policy.
   */
  scanFiles(entryPaths: readonly string[], options?: SourceFileScanOptions): readonly string[];

  /**
   * Recursively scans `entryPaths` and returns sorted canonical `.ts` real paths paired with nanosecond stat stamps.
   *
   * @param entryPaths - Directory or `.ts` file paths to scan.
   * @param options - Optional exclusion policy.
   */
  scanFilesWithStats(entryPaths: readonly string[], options?: SourceFileScanOptions): readonly ScannedSourceFileStat[];
}

/**
 * Filesystem-backed {@link SourceFileScanner} shared across container codegen, SPI manifest compilation, and `TestDeployment` workspace indexing.
 */
export class WorkspaceFileScanner implements SourceFileScanner {
  public isExcludedSourceFile(filePath: string, options?: SourceFileScanOptions): boolean {
    if (options?.excludedFilePath !== undefined && filePath === options.excludedFilePath) {
      return true;
    }
    if (options?.excludedDirPath !== undefined && filePath.startsWith(`${options.excludedDirPath}${path.sep}`)) {
      return true;
    }
    if (filePath.endsWith('.gen.ts') || (options?.includeDeclarationFiles !== true && filePath.endsWith('.d.ts'))) {
      return true;
    }
    if (options?.excludeGlobs !== undefined && options.excludeGlobs.length > 0) {
      const posixFull = filePath.split(path.sep).join('/');
      const posixRel =
        options.rootDir !== undefined ? path.relative(options.rootDir, filePath).split(path.sep).join('/') : posixFull;
      for (const glob of options.excludeGlobs) {
        const regex = compileGlobPattern(glob);
        if (regex.test(posixRel) || regex.test(posixFull)) {
          return true;
        }
      }
    }
    if (options?.includeTestFiles === true) {
      return false;
    }
    return filePath.endsWith('.test.ts') || filePath.endsWith('.spec.ts') || filePath.endsWith('.mock.ts');
  }

  public scanFiles(entryPaths: readonly string[], options?: SourceFileScanOptions): readonly string[] {
    const collected: string[] = [];
    for (const entryPath of entryPaths) {
      this.scanEntry(entryPath, collected, options);
    }
    collected.sort();
    return collected;
  }

  public scanFilesWithStats(
    entryPaths: readonly string[],
    options?: SourceFileScanOptions
  ): readonly ScannedSourceFileStat[] {
    return this.scanFiles(entryPaths, options).map(filePath => ({
      filePath,
      statStamp: readFileStatStamp(filePath)
    }));
  }

  private scanEntry(entryPath: string, collected: string[], options?: SourceFileScanOptions): void {
    if (!fs.existsSync(entryPath)) {
      return;
    }
    const canonicalEntry = fs.realpathSync(entryPath);
    const stat = fs.statSync(canonicalEntry);
    if (stat.isFile()) {
      if (canonicalEntry.endsWith('.ts') && !this.isExcludedSourceFile(canonicalEntry, options)) {
        collected.push(canonicalEntry);
      }
      return;
    }
    this.walkCanonicalDirectory(canonicalEntry, collected, options);
  }

  private walkCanonicalDirectory(canonicalDir: string, collected: string[], options?: SourceFileScanOptions): void {
    if (options?.excludedDirPath !== undefined && canonicalDir === options.excludedDirPath) {
      return;
    }
    for (const dirent of fs.readdirSync(canonicalDir, { withFileTypes: true })) {
      if (dirent.isDirectory()) {
        if (!(IGNORED_SCAN_DIRS.has(dirent.name) || dirent.name.startsWith('.'))) {
          this.walkCanonicalDirectory(path.join(canonicalDir, dirent.name), collected, options);
        }
      } else if (dirent.isFile() && dirent.name.endsWith('.ts')) {
        const fullPath = path.join(canonicalDir, dirent.name);
        if (!this.isExcludedSourceFile(fullPath, options)) {
          collected.push(fullPath);
        }
      }
    }
  }
}
