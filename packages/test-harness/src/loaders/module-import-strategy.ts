/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Behavioral strategy contract for importing runtime bean modules across ESM and CommonJS test environments.
 */
export interface ModuleImportStrategy {
  /**
   * Human-readable strategy identifier used in diagnostics.
   */
  readonly name: string;

  /**
   * Returns `true` when this strategy supports attempting to load `specifierOrFilePath`.
   *
   * @param specifierOrFilePath - Canonical filesystem path or bare module specifier.
   */
  canLoad(specifierOrFilePath: string): boolean;

  /**
   * Imports `specifierOrFilePath` relative to `contextDir` and returns its exported namespace record.
   *
   * @param specifierOrFilePath - Canonical filesystem path or bare module specifier.
   * @param contextDir - Workspace root directory anchoring module resolution.
   */
  importModule(specifierOrFilePath: string, contextDir: string): Promise<Record<string, unknown>>;
}
