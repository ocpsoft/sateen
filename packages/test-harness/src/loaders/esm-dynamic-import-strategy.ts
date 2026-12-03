/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ModuleImportStrategy } from './module-import-strategy';

/**
 * Function signature performing an asynchronous ECMAScript `import(...)` lookup.
 */
export type DynamicModuleImporter = (specifierOrUrl: string) => Promise<Record<string, unknown>>;

/**
 * Native ECMAScript dynamic `import()` strategy for Vitest, Node ESM, and ESM-enabled test runners.
 */
export class EsmDynamicImportStrategy implements ModuleImportStrategy {
  public readonly name = 'esm-dynamic-import';

  public constructor(
    private readonly importer: DynamicModuleImporter = target => import(target) as Promise<Record<string, unknown>>
  ) {}

  public canLoad(specifierOrFilePath: string): boolean {
    return !(specifierOrFilePath.endsWith('.cjs') || specifierOrFilePath.endsWith('.cts'));
  }

  public async importModule(specifierOrFilePath: string, _contextDir: string): Promise<Record<string, unknown>> {
    const target = path.isAbsolute(specifierOrFilePath) ? pathToFileURL(specifierOrFilePath).href : specifierOrFilePath;
    return this.importer(target);
  }
}
