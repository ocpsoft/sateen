/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { CdiDeploymentError, type ConcreteConstructor } from '@sateen/cdi';
import { type ResolvedBeanNode, resolveWithinBoundary } from '@sateen/cdi/codegen';
import { CjsRequireImportStrategy } from './loaders/cjs-require-import-strategy';
import { EsmDynamicImportStrategy } from './loaders/esm-dynamic-import-strategy';
import type { ModuleImportStrategy } from './loaders/module-import-strategy';

/**
 * Behavioral contract for dynamically importing bean constructors from workspace files or `pkg://` SPI packages.
 */
export interface RuntimeBeanLoader {
  /**
   * Resolves and dynamically imports an exported runtime symbol (class constructor or `CdiContract` token) from `filePath`.
   */
  loadExportedSymbol(
    filePath: string,
    symbolName: string,
    rootDir: string,
    spiPackageDirs: ReadonlyMap<string, string>
  ): Promise<unknown>;

  /**
   * Resolves and dynamically imports the concrete class constructor for `beanNode`.
   */
  loadBeanConstructor(
    beanNode: ResolvedBeanNode,
    rootDir: string,
    spiPackageDirs: ReadonlyMap<string, string>
  ): Promise<ConcreteConstructor>;
}

function readExportProperty(holder: unknown, key: string): unknown {
  if ((typeof holder === 'object' && holder !== null) || typeof holder === 'function') {
    return (holder as Record<string, unknown>)[key];
  }
  return undefined;
}

function resolveExportedSymbolFromNamespace(mod: Record<string, unknown>, symbolName: string): unknown {
  const segments = symbolName.split('.');
  const rootKey = segments[0] as string;
  let cursor = readExportProperty(mod, rootKey);

  if (cursor === undefined) {
    const firstDefault = readExportProperty(mod, 'default');
    cursor = readExportProperty(firstDefault, rootKey);
    if (cursor === undefined) {
      const nestedDefault = readExportProperty(firstDefault, 'default');
      cursor = readExportProperty(nestedDefault, rootKey);
    }
    if (
      cursor === undefined &&
      segments.length === 1 &&
      typeof firstDefault === 'function' &&
      firstDefault.name === rootKey
    ) {
      return firstDefault;
    }
  }

  for (let index = 1; index < segments.length; index++) {
    cursor = readExportProperty(cursor, segments[index] as string);
  }
  return cursor;
}

function collectExportLeafStrings(target: unknown, output: string[]): void {
  if (typeof target === 'string') {
    output.push(target);
    return;
  }
  if (typeof target === 'object' && target !== null) {
    for (const [condKey, condVal] of Object.entries(target)) {
      if (condKey !== 'types') {
        collectExportLeafStrings(condVal, output);
      }
    }
  }
}

function extractPackageExportTargets(exportsField: unknown, exportKey: string): readonly string[] {
  if (typeof exportsField === 'string') {
    return exportKey === '.' ? [exportsField] : [];
  }
  if (typeof exportsField !== 'object' || exportsField === null) {
    return [];
  }
  const output: string[] = [];
  collectExportLeafStrings((exportsField as Record<string, unknown>)[exportKey], output);
  return output;
}

/**
 * Strategy-based {@link RuntimeBeanLoader} supporting ESM `import()`, CommonJS `require`, multi-subpath `pkg://` SPI packages,
 * `default` / `module.exports` interop unwrapping, and dotted TypeScript namespaces.
 */
export class NodeRuntimeBeanLoader implements RuntimeBeanLoader {
  /**
   * Creates a runtime bean loader backed by ordered {@link ModuleImportStrategy} implementations.
   *
   * @param strategies - Ordered module import strategies attempted until one succeeds.
   */
  public constructor(
    private readonly strategies: readonly ModuleImportStrategy[] = [
      new EsmDynamicImportStrategy(),
      new CjsRequireImportStrategy()
    ]
  ) {}

  public async loadExportedSymbol(
    filePath: string,
    symbolName: string,
    rootDir: string,
    spiPackageDirs: ReadonlyMap<string, string>
  ): Promise<unknown> {
    const targetFile = this.resolveRuntimeFilePath(filePath, rootDir, spiPackageDirs);
    const mod = await this.importWithStrategies(targetFile, filePath, rootDir);
    return resolveExportedSymbolFromNamespace(mod, symbolName);
  }

  public async loadBeanConstructor(
    beanNode: ResolvedBeanNode,
    rootDir: string,
    spiPackageDirs: ReadonlyMap<string, string>
  ): Promise<ConcreteConstructor> {
    const cursor = await this.loadExportedSymbol(beanNode.filePath, beanNode.className, rootDir, spiPackageDirs);
    if (typeof cursor !== 'function') {
      throw new CdiDeploymentError(
        'MISSING_BINDING',
        `Could not dynamically load class '${beanNode.className}' from '${beanNode.filePath}'. Pass it to .addClasses(...) if it is not exported.`
      );
    }
    return cursor as ConcreteConstructor;
  }

  private async importWithStrategies(
    targetFile: string,
    displaySource: string,
    rootDir: string
  ): Promise<Record<string, unknown>> {
    let lastError: unknown;
    for (const strategy of this.strategies) {
      if (!strategy.canLoad(targetFile)) {
        continue;
      }
      try {
        return await strategy.importModule(targetFile, rootDir);
      } catch (err) {
        lastError = err;
      }
    }
    const detail = lastError instanceof Error ? `: ${lastError.message}` : '';
    throw new CdiDeploymentError('MISSING_BINDING', `Could not load runtime module '${displaySource}'${detail}`);
  }

  private resolveRuntimeFilePath(
    filePath: string,
    rootDir: string,
    spiPackageDirs: ReadonlyMap<string, string>
  ): string {
    if (!filePath.startsWith('pkg://')) {
      return filePath;
    }
    const packageSpecifier = filePath.slice('pkg://'.length);
    try {
      const req = createRequire(path.join(rootDir, '__test-deployment__.cjs'));
      return req.resolve(packageSpecifier);
    } catch {
      const explicitDir = spiPackageDirs.get(packageSpecifier);
      if (explicitDir !== undefined) {
        const resolvedSubpath = this.resolveExplicitSpiSubpath(explicitDir, packageSpecifier);
        if (resolvedSubpath !== undefined) {
          return resolvedSubpath;
        }
      }
      throw new CdiDeploymentError(
        'MISSING_BINDING',
        `Could not resolve runtime module entry for package '${packageSpecifier}' from '${rootDir}'.`
      );
    }
  }

  private resolveExplicitSpiSubpath(explicitDir: string, packageSpecifier: string): string | undefined {
    const pkgJsonPath = path.join(explicitDir, 'package.json');
    let subpathSuffix = '';
    const exportTargets: string[] = [];

    if (fs.existsSync(pkgJsonPath)) {
      const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
        readonly name?: string;
        readonly exports?: unknown;
      };
      if (pkgJson.name !== undefined && packageSpecifier.startsWith(`${pkgJson.name}/`)) {
        subpathSuffix = packageSpecifier.slice(pkgJson.name.length + 1);
      }
      const exportKey = subpathSuffix === '' ? '.' : `./${subpathSuffix}`;
      exportTargets.push(...extractPackageExportTargets(pkgJson.exports, exportKey));
    }

    const fallbackTargets =
      subpathSuffix === ''
        ? ['src/index.ts', 'index.js', 'index.cjs']
        : [`src/${subpathSuffix}.ts`, `src/${subpathSuffix}/index.ts`, `${subpathSuffix}.js`, `${subpathSuffix}.cjs`];

    for (const relTarget of [...exportTargets, ...fallbackTargets]) {
      const candidate = resolveWithinBoundary(explicitDir, relTarget, [explicitDir]);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return undefined;
  }
}
