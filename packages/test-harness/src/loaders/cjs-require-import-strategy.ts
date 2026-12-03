/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { createRequire, Module } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import type { ModuleImportStrategy } from './module-import-strategy';

/**
 * Factory creating a CommonJS `require` function anchored at `anchorFilePath`.
 */
export type RequireFunctionFactory = (anchorFilePath: string) => (specifierOrFilePath: string) => unknown;

function normalizeCjsExports(loaded: unknown): Record<string, unknown> {
  if (typeof loaded === 'object' && loaded !== null) {
    return loaded as Record<string, unknown>;
  }
  if (typeof loaded === 'function') {
    return {
      ...(loaded as unknown as Record<string, unknown>),
      default: loaded,
      [loaded.name]: loaded
    };
  }
  return { default: loaded };
}

function hasParameterDecoratorInAst(sourceText: string, filePath: string): boolean {
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.ES2022, false, ts.ScriptKind.TS);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) {
      return;
    }
    if (ts.isParameter(node) && (ts.getDecorators(node)?.length ?? 0) > 0) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function resolveRelativeSourceCandidate(fromDir: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) {
    return undefined;
  }
  const stem = specifier.replace(/\.(?:[cm]?js|[cm]?ts)$/u, '');
  const base = path.resolve(fromDir, stem);
  for (const candidate of [`${base}.ts`, `${base}.cts`, path.join(base, 'index.ts')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * CommonJS `createRequire` fallback strategy supporting Jest CommonJS VMs, `.cjs` packages, and CJS TypeScript compilation.
 */
export class CjsRequireImportStrategy implements ModuleImportStrategy {
  public readonly name = 'cjs-require';
  private readonly transpiledModuleCache = new Map<string, Record<string, unknown>>();

  /**
   * Creates a CommonJS `require` strategy with an optional custom anchor factory.
   *
   * @param requireFactory - Optional factory creating an anchored `require` function.
   */
  public constructor(private readonly requireFactory: RequireFunctionFactory = anchor => createRequire(anchor)) {}

  public canLoad(specifierOrFilePath: string): boolean {
    return !(specifierOrFilePath.endsWith('.mjs') || specifierOrFilePath.endsWith('.mts'));
  }

  public async importModule(specifierOrFilePath: string, contextDir: string): Promise<Record<string, unknown>> {
    const anchoredRequire = this.requireFactory(path.join(contextDir, '__test-deployment__.cjs'));
    try {
      return normalizeCjsExports(anchoredRequire(specifierOrFilePath));
    } catch (primaryError) {
      if (!(path.isAbsolute(specifierOrFilePath) && fs.existsSync(specifierOrFilePath))) {
        throw primaryError;
      }
      if (specifierOrFilePath.endsWith('.js')) {
        const siblingCjs = `${specifierOrFilePath.slice(0, -3)}.cjs`;
        if (fs.existsSync(siblingCjs)) {
          return normalizeCjsExports(anchoredRequire(siblingCjs));
        }
      }
      return this.loadTranspiledCjsFile(specifierOrFilePath);
    }
  }

  private loadTranspiledCjsFile(filePath: string): Record<string, unknown> {
    const resolvedPath = path.resolve(filePath);
    const cached = this.transpiledModuleCache.get(resolvedPath);
    if (cached !== undefined) {
      return cached;
    }

    const sourceText = fs.readFileSync(resolvedPath, 'utf8');
    const transpiled = ts.transpileModule(sourceText, {
      fileName: resolvedPath,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
        experimentalDecorators: hasParameterDecoratorInAst(sourceText, resolvedPath)
      }
    });

    const initialExports: Record<string, unknown> = {};
    this.transpiledModuleCache.set(resolvedPath, initialExports);

    const cjsModule = new Module(resolvedPath);
    cjsModule.filename = resolvedPath;
    cjsModule.exports = initialExports;

    const fileDir = path.dirname(resolvedPath);
    const localRequire = createRequire(resolvedPath);
    cjsModule.require = ((id: string): unknown => {
      const relativeSource = resolveRelativeSourceCandidate(fileDir, id);
      if (relativeSource !== undefined) {
        return this.loadTranspiledCjsFile(relativeSource);
      }
      return localRequire(id);
    }) as NodeJS.Require;

    (cjsModule as Module & { _compile(code: string, filename: string): void })._compile(
      transpiled.outputText,
      resolvedPath
    );

    const finalized = normalizeCjsExports(cjsModule.exports);
    this.transpiledModuleCache.set(resolvedPath, finalized);
    return finalized;
  }
}
