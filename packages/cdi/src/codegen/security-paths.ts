/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { CdiSecurityError } from '../errors';

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Returns `true` when `fileOrigin` refers to an analyzable local source path (`/abs/...`) or a virtual SPI package (`pkg://...`).
 *
 * @param fileOrigin - Leading file or package origin before `#` in a `SymbolId`.
 */
export function isAnalyzableFileOrigin(fileOrigin: string): boolean {
  return fileOrigin.startsWith('/') || fileOrigin.startsWith('pkg://');
}

/**
 * Normalizes a base directory to its canonical real path if it exists on disk, or `path.resolve` otherwise.
 *
 * @param dirPath - Directory path to canonicalize.
 */
export function normalizeRootPath(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  return fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
}

/**
 * Resolves `targetPath` to a canonical absolute path, resolving symlinks on its nearest existing ancestor directory
 * when `targetPath` itself is an unsaved in-memory editor buffer that does not yet exist on disk.
 *
 * @param targetPath - Candidate file or directory path to canonicalize.
 */
export function canonicalizeWorkspacePath(targetPath: string): string {
  const rawResolved = path.resolve(targetPath);
  const existingParent = findNearestExistingParent(rawResolved);
  return path.join(fs.realpathSync(existingParent), path.relative(existingParent, rawResolved));
}

/**
 * Resolves `candidatePath` relative to `baseDir` and verifies that the resolved path stays strictly within
 * at least one of `allowedRoots` (preventing `../` traversal and partial-prefix bypasses).
 *
 * @param baseDir - Base directory for relative path resolution.
 * @param candidatePath - Relative or absolute candidate path to validate.
 * @param allowedRoots - Permitted workspace root directories (defaults to `[baseDir]`).
 */
export function resolveWithinBoundary(
  baseDir: string,
  candidatePath: string,
  allowedRoots: readonly string[] = [baseDir]
): string {
  const normalizedRoots = allowedRoots.map(normalizeRootPath);
  const canonicalCandidate = canonicalizeWorkspacePath(path.resolve(normalizeRootPath(baseDir), candidatePath));

  for (const root of normalizedRoots) {
    if (canonicalCandidate === root || canonicalCandidate.startsWith(`${root}${path.sep}`)) {
      return canonicalCandidate;
    }
  }

  throw new CdiSecurityError(
    `Path '${candidatePath}' resolves outside permitted workspace roots (${normalizedRoots.join(', ')}).`
  );
}

function findNearestExistingParent(targetPath: string): string {
  let current = targetPath;
  while (!fs.existsSync(current)) {
    current = path.dirname(current);
  }
  return current;
}

/**
 * Rejects unsafe property names (`__proto__`, `constructor`, `prototype`) to prevent prototype pollution or invalid code emission.
 *
 * @param key - Identifier property name to validate.
 */
export function assertSafePropertyKey(key: string): void {
  if (UNSAFE_OBJECT_KEYS.has(key) || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) {
    throw new CdiSecurityError(`Unsafe or invalid identifier key '${key}'.`);
  }
}
