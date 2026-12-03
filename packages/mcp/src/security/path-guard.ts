/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { CdiSecurityError } from '@sateen/cdi';
import { normalizeRootPath, resolveWithinBoundary } from '@sateen/cdi/codegen';
import type { JsonValue } from '../models';

const MAX_IDENTIFIER_LENGTH = 512;

/**
 * Formats a workspace file path or `pkg://` virtual module identifier as a deterministic POSIX string relative to `rootDir`.
 *
 * @param rootDir - Canonical project root directory.
 * @param filePath - Absolute file path or `pkg://<package>` identifier.
 */
export function formatRootRelativePosixPath(rootDir: string, filePath: string): string {
  if (filePath.startsWith('pkg://')) {
    return filePath;
  }
  const normalizedRoot = normalizeRootPath(rootDir);
  const relative = path.relative(normalizedRoot, filePath);
  return relative.split(path.sep).join('/');
}

/**
 * Resolves `targetPath` strictly inside `rootDir`, throwing `CdiSecurityError` on `../` traversal or boundary escape.
 *
 * @param rootDir - Canonical or relative project root directory.
 * @param targetPath - Relative or absolute target file path inside `rootDir`.
 */
export function resolveSafeWorkspacePath(rootDir: string, targetPath: string): string {
  const normalizedRoot = normalizeRootPath(rootDir);
  return resolveWithinBoundary(normalizedRoot, targetPath, [normalizedRoot]);
}

/**
 * Validates and resolves a local Unix domain socket (or Windows named pipe) path, rejecting null bytes,
 * network URLs, and directory traversal outside `rootDir` when bounded.
 *
 * @param socketPath - Requested local IPC socket path.
 * @param rootDir - Optional project root boundary for relative or workspace-scoped sockets.
 */
export function resolveSafeSocketPath(socketPath: string, rootDir?: string): string {
  const trimmed = socketPath.trim();
  if (trimmed.length === 0 || trimmed.includes('\0') || /^[a-zA-Z]+:\/\//.test(trimmed)) {
    throw new CdiSecurityError(`Invalid or non-local IPC socket path '${socketPath}'.`);
  }
  if (trimmed.startsWith('\\\\.\\pipe\\')) {
    return trimmed;
  }
  if (rootDir !== undefined) {
    return resolveSafeWorkspacePath(rootDir, trimmed);
  }
  return path.resolve(trimmed);
}

/**
 * Validates that a JSON-RPC tool input value is a bounded, control-character-free non-empty string.
 *
 * @param value - Raw JSON argument value.
 * @param fieldName - Parameter name reported on validation failure.
 */
export function requireSafeStringArgument(value: JsonValue | undefined, fieldName: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Parameter '${fieldName}' must be a non-empty string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_IDENTIFIER_LENGTH || /[\0\r\n]/.test(trimmed)) {
    throw new Error(
      `Parameter '${fieldName}' must be a valid identifier between 1 and ${MAX_IDENTIFIER_LENGTH} chars.`
    );
  }
  return trimmed;
}

/**
 * Validates an optional string array argument on a JSON-RPC tool call.
 *
 * @param value - Raw JSON argument value.
 * @param fieldName - Parameter name reported on validation failure.
 */
export function parseOptionalStringArrayArgument(
  value: JsonValue | undefined,
  fieldName: string
): readonly string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error(`Parameter '${fieldName}' must be an array of non-empty strings.`);
  }
  const parsed: string[] = [];
  for (const entry of value) {
    parsed.push(requireSafeStringArgument(entry, fieldName));
  }
  return parsed;
}
