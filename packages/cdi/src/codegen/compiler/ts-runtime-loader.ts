/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { createRequire } from 'node:module';
import type ts from 'typescript';
import { CdiDeploymentError } from '../../errors';
import type { ResolveTypeScriptApiOptions } from '../models/compiler-models';

const COMPILER_PACKAGE_CANDIDATES = ['typescript', '@typescript/typescript6'] as const;

let cachedDefaultTsApi: typeof ts | undefined;

function isJsTypeScriptApi(candidate: unknown): candidate is typeof ts {
  if (candidate === null || typeof candidate !== 'object') {
    return false;
  }
  return typeof (candidate as { readonly createSourceFile?: unknown }).createSourceFile === 'function';
}

/**
 * Lazily resolves a JavaScript TypeScript compiler API (`ts.createSourceFile`, `ts.createProgram`, `ts.transpileModule`)
 * with zero module-import-time side effects.
 *
 * Probes in priority order:
 * 1. Explicit `explicitTsModule` passed by the caller (for example `modules.typescript` from `tsserver`).
 * 2. `'typescript'` via `createRequire` when `typeof mod.createSourceFile === 'function'` (skipping TypeScript `7.0.x` native-only packages).
 * 3. `'@typescript/typescript6'` via `createRequire` (official companion JS compiler package for TypeScript `7.0` workspaces).
 * 4. Throws a `CdiDeploymentError('CONFIGURATION_ERROR', ...)` with installation guidance when neither package provides a programmatic API.
 *
 * @param explicitTsModule - Optional caller-supplied TypeScript module instance.
 * @param options - Optional custom module loader override for isolated testing.
 */
export function resolveJsTypeScriptApi(explicitTsModule?: typeof ts, options?: ResolveTypeScriptApiOptions): typeof ts {
  if (isJsTypeScriptApi(explicitTsModule)) {
    return explicitTsModule;
  }

  const customRequire = options?.moduleRequire;
  if (customRequire === undefined && cachedDefaultTsApi !== undefined) {
    return cachedDefaultTsApi;
  }

  const loader = customRequire ?? createRequire(import.meta.url);
  for (const packageName of COMPILER_PACKAGE_CANDIDATES) {
    try {
      const loaded = loader(packageName);
      if (isJsTypeScriptApi(loaded)) {
        if (customRequire === undefined) {
          cachedDefaultTsApi = loaded;
        }
        return loaded;
      }
    } catch {
      // Candidate package is not installed; continue probing fallback packages.
    }
  }

  throw new CdiDeploymentError(
    'CONFIGURATION_ERROR',
    "No programmatic TypeScript compiler API was found. Install 'typescript' (5.x/6.x) or add '@typescript/typescript6' as a devDependency when using TypeScript 7.0 ('tsgo')."
  );
}
