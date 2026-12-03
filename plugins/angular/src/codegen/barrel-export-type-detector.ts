/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ModuleResolver, ParsedSourceFile, SymbolId, ValidatedBeanGraph } from '@sateen/cdi/codegen';
import type { BarrelExportTypeViolation } from './angular-scanner-models';

/**
 * Detects consumer `inject(...)` / `injectLazy(...)` / `injectLazySignal(...)` call sites where a pure TypeScript
 * interface contract was value-imported through an `export type` barrel that masks CDI `declare module` value tokens.
 */
export class BarrelExportTypeDetector {
  /**
   * Scans `parsedFiles` against `graph` and `resolver` for value-imported interface contracts masked by `export type` re-exports.
   *
   * @param graph - Validated CDI dependency graph.
   * @param parsedFiles - Parsed workspace and SPI source summaries.
   * @param resolver - Active workspace module resolver.
   */
  public findViolations(
    graph: ValidatedBeanGraph,
    parsedFiles: readonly ParsedSourceFile[],
    resolver: ModuleResolver
  ): readonly BarrelExportTypeViolation[] {
    const augmentedSymbolIds = new Set<SymbolId>();
    for (const iface of graph.augmentableInterfaces ?? graph.exposedInterfaces) {
      if (iface.hasContractToken !== true && iface.hasValueDeclaration !== true) {
        augmentedSymbolIds.add(iface.interfaceSymbolId);
      }
    }
    for (const genIface of graph.exposedGenericInterfaces ?? []) {
      if (genIface.hasContractToken !== true && genIface.hasValueDeclaration !== true) {
        augmentedSymbolIds.add(genIface.interfaceSymbolId);
      }
    }

    const violations: BarrelExportTypeViolation[] = [];
    for (const file of parsedFiles) {
      for (const ci of file.consumerInjections ?? []) {
        if (ci.valueTokenIdent === undefined) {
          continue;
        }
        const binding = file.imports.get(ci.valueTokenIdent);
        if (binding === undefined || binding.typeOnly === true) {
          continue;
        }
        const resolvedSym = resolver.resolveSymbol(file.filePath, ci.valueTokenIdent);
        if (!augmentedSymbolIds.has(resolvedSym)) {
          continue;
        }
        if (
          this.isMaskedByExportTypeBarrel(
            resolver,
            file.filePath,
            binding.moduleSpecifier,
            binding.importedName,
            new Set()
          )
        ) {
          violations.push({
            message: `Cannot inject contract '${ci.valueTokenIdent}' imported as a value from '${binding.moduleSpecifier}' because '${binding.moduleSpecifier}' re-exports it using 'export type', which masks CDI value-token module augmentation. Import '${ci.valueTokenIdent}' from its declaring module, change the barrel to 'export { ${binding.importedName} }', or use 'inject<${ci.valueTokenIdent}>()'.`,
            location: {
              filePath: file.filePath,
              start: ci.span.start,
              length: ci.span.length
            }
          });
        }
      }
    }
    return violations;
  }

  private isMaskedByExportTypeBarrel(
    resolver: ModuleResolver,
    fromFilePath: string,
    moduleSpecifier: string,
    symbolName: string,
    visited: Set<string>
  ): boolean {
    const targetPath = resolver.resolveModuleFile?.(fromFilePath, moduleSpecifier);
    if (targetPath === undefined) {
      return false;
    }
    const visitKey = `${targetPath}#${symbolName}`;
    if (visited.has(visitKey)) {
      return false;
    }
    visited.add(visitKey);
    const targetFile = resolver.getParsedFile(targetPath);
    if (targetFile === undefined || targetFile.localExports.has(symbolName)) {
      return false;
    }
    for (const reExport of targetFile.reExports) {
      if (reExport.kind === 'named' && reExport.mappings !== undefined) {
        for (const mapping of reExport.mappings) {
          if (mapping.exportedName === symbolName) {
            return (
              mapping.typeOnly === true ||
              this.isMaskedByExportTypeBarrel(
                resolver,
                targetFile.filePath,
                reExport.moduleSpecifier,
                mapping.localOrImportedName,
                visited
              )
            );
          }
        }
      } else if (reExport.kind === 'wildcard') {
        if (reExport.typeOnly === true) {
          return true;
        }
        if (
          this.isMaskedByExportTypeBarrel(resolver, targetFile.filePath, reExport.moduleSpecifier, symbolName, visited)
        ) {
          return true;
        }
      }
    }
    return false;
  }
}
