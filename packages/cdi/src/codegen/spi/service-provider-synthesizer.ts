/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { CdiDeploymentError } from '../../errors';
import {
  formatQualifierSetKey,
  normalizeQualifierFilter,
  resolveStoredQualifiers
} from '../../runtime/qualifier-utils';
import type { TsAstSourceParser } from '../ast-parser';
import type {
  ParsedClassInfo,
  ParsedConstructorParam,
  ParsedImportBinding,
  ParsedSourceFile,
  ParsedTypeExpr,
  ServiceProviderDescriptor,
  SymbolId
} from '../models';
import type { WorkspaceModuleResolver } from '../module-resolver';

/**
 * Loads declarative `cdi.services.json` entries and synthesizes augmented or virtual `pkg://` AST summaries for `ServiceProviderDescriptor` bindings.
 */
export class ServiceProviderSynthesizer {
  public loadServicesJson(rootDir: string): readonly ServiceProviderDescriptor[] {
    const servicesJsonPath = path.join(rootDir, 'cdi.services.json');
    if (!fs.existsSync(servicesJsonPath)) {
      return [];
    }
    const parsedJson = JSON.parse(fs.readFileSync(servicesJsonPath, 'utf8')) as {
      readonly services?: readonly ServiceProviderDescriptor[];
    };
    return parsedJson.services ?? [];
  }

  public applyDescriptor(
    rootDir: string,
    resolver: WorkspaceModuleResolver,
    parser: TsAstSourceParser,
    filesByPath: Map<string, ParsedSourceFile>,
    loadedSpiPackages: ReadonlySet<string>,
    injectedSymbolIds: Set<SymbolId>,
    desc: ServiceProviderDescriptor
  ): void {
    const probeOrigin = path.join(rootDir, '__cdi_services__.ts');
    const resolvedTargetFile = resolver.resolveModuleFile(probeOrigin, desc.from);
    const isExistingSourceOrSpi =
      resolvedTargetFile !== undefined &&
      (!resolvedTargetFile.startsWith('pkg://') || loadedSpiPackages.has(desc.from));

    const registerReferencedTypeImports = (
      importerDir: string,
      importsMap: Map<string, ParsedImportBinding>,
      localDecls: ReadonlySet<string>,
      expr: ParsedTypeExpr,
      rawFrom: string | undefined
    ): void => {
      const explicitFrom =
        rawFrom === undefined ? undefined : this.normalizeExplicitSpecifierForImporter(rootDir, importerDir, rawFrom);
      const refs = new Set<string>();
      this.collectRefRootNames(expr, refs);
      for (const refName of refs) {
        if (!(localDecls.has(refName) || importsMap.has(refName))) {
          const targetSpec = explicitFrom ?? this.findExportingModuleSpecifier(importerDir, refName, filesByPath);
          if (targetSpec !== undefined) {
            importsMap.set(refName, {
              localName: refName,
              importedName: refName,
              moduleSpecifier: targetSpec
            });
          }
        }
      }
    };

    const parseProvidesList = (
      importerDir: string,
      importsMap: Map<string, ParsedImportBinding>,
      localDecls: ReadonlySet<string>
    ): readonly ParsedTypeExpr[] => {
      const out: ParsedTypeExpr[] = [];
      for (const rawProv of desc.provides ?? []) {
        const typeName = typeof rawProv === 'string' ? rawProv : rawProv.typeName;
        const rawFrom = typeof rawProv === 'string' ? undefined : rawProv.from;
        const expr = parser.parseTypeExpressionText(typeName);
        registerReferencedTypeImports(importerDir, importsMap, localDecls, expr, rawFrom);
        out.push(expr);
      }
      return out;
    };

    const parseDependenciesList = (
      importerDir: string,
      importsMap: Map<string, ParsedImportBinding>,
      localDecls: ReadonlySet<string>
    ): readonly ParsedConstructorParam[] =>
      (desc.dependencies ?? []).map((dep, idx) => {
        const targetExpr = parser.parseTypeExpressionText(dep.typeName);
        registerReferencedTypeImports(importerDir, importsMap, localDecls, targetExpr, dep.from);
        const depQuals = normalizeQualifierFilter(dep.qualifier);
        return {
          paramName: dep.paramName ?? `arg${idx}`,
          kind: dep.kind ?? 'single',
          target: targetExpr,
          qualifier: formatQualifierSetKey(depQuals),
          qualifiers: depQuals,
          optional: dep.optional ?? false,
          innerOptional: false
        };
      });

    if (isExistingSourceOrSpi && resolvedTargetFile !== undefined) {
      const baseFile = filesByPath.get(resolvedTargetFile) ?? resolver.getParsedFile(resolvedTargetFile);
      if (baseFile !== undefined) {
        const clsIdx = baseFile.classes.findIndex(c => c.name === desc.implementation);
        if (clsIdx === -1) {
          throw new CdiDeploymentError(
            'CONFIGURATION_ERROR',
            `ServiceProviderDescriptor implementation '${desc.implementation}' was not found in '${desc.from}'.`
          );
        }
        const existingCls = baseFile.classes[clsIdx];
        const nextImports = new Map(baseFile.imports);
        const importerDir = baseFile.filePath.startsWith('pkg://') ? rootDir : path.dirname(baseFile.filePath);
        const extraSupers = parseProvidesList(importerDir, nextImports, baseFile.localDeclarations);
        const explicitDeps =
          desc.dependencies !== undefined
            ? parseDependenciesList(importerDir, nextImports, baseFile.localDeclarations)
            : undefined;

        const descQuals = normalizeQualifierFilter(desc.qualifier);
        const effectiveQuals =
          descQuals.length > 0 ? descQuals : resolveStoredQualifiers(existingCls.qualifiers, existingCls.qualifier);
        const updatedCls: ParsedClassInfo = {
          ...existingCls,
          annotated: true,
          explicitScope: desc.scope ?? existingCls.explicitScope ?? 'singleton',
          qualifier: formatQualifierSetKey(effectiveQuals),
          qualifiers: effectiveQuals,
          ...(desc.mapKey !== undefined ? { mapKey: desc.mapKey } : {}),
          primary: desc.primary ?? existingCls.primary,
          alternative: desc.alternative ?? existingCls.alternative,
          priority: desc.priority ?? existingCls.priority,
          hasExplicitPriority: desc.priority !== undefined || existingCls.hasExplicitPriority,
          lazy: desc.lazy ?? existingCls.lazy,
          supertypes: [...existingCls.supertypes, ...extraSupers],
          hasExplicitConstructor:
            explicitDeps !== undefined ? explicitDeps.length > 0 : existingCls.hasExplicitConstructor,
          constructorParams: explicitDeps ?? existingCls.constructorParams
        };

        const nextClasses = [...baseFile.classes];
        nextClasses[clsIdx] = updatedCls;
        const updatedFile: ParsedSourceFile = {
          ...baseFile,
          imports: nextImports,
          classes: nextClasses
        };
        resolver.registerParsedFile(updatedFile);
        filesByPath.set(updatedFile.filePath, updatedFile);
        injectedSymbolIds.add(`${updatedFile.filePath}#${updatedCls.name}`);
        return;
      }
    }

    const virtualFilePath = `pkg://${desc.from}`;
    const existingVirtual = filesByPath.get(virtualFilePath);
    const nextImports = new Map<string, ParsedImportBinding>(existingVirtual?.imports ?? []);
    const nextLocalDecls = new Set<string>(existingVirtual?.localDeclarations ?? []);
    const nextLocalExports = new Set<string>(existingVirtual?.localExports ?? []);

    const supertypes = parseProvidesList(rootDir, nextImports, nextLocalDecls);
    const constructorParams = parseDependenciesList(rootDir, nextImports, nextLocalDecls);

    const rootExport = desc.implementation.includes('.')
      ? desc.implementation.slice(0, desc.implementation.indexOf('.'))
      : desc.implementation;
    nextLocalDecls.add(rootExport);
    nextLocalExports.add(rootExport);
    nextLocalDecls.add(desc.implementation);
    nextLocalExports.add(desc.implementation);

    const syntheticQuals = normalizeQualifierFilter(desc.qualifier);
    const syntheticClass: ParsedClassInfo = {
      name: desc.implementation,
      filePath: virtualFilePath,
      exported: true,
      isAbstract: false,
      typeParameters: [],
      explicitScope: desc.scope ?? 'singleton',
      annotated: true,
      qualifier: formatQualifierSetKey(syntheticQuals),
      qualifiers: syntheticQuals,
      ...(desc.mapKey !== undefined ? { mapKey: desc.mapKey } : {}),
      primary: desc.primary ?? false,
      alternative: desc.alternative ?? false,
      priority: desc.priority ?? 0,
      hasExplicitPriority: desc.priority !== undefined,
      decorator: false,
      containerRoots: [],
      lazy: desc.lazy ?? false,
      vetoed: false,
      specializes: false,
      customClassDecorators: [],
      classInterceptors: [],
      supertypes,
      hasExplicitConstructor: constructorParams.length > 0,
      constructorParams,
      memberInjections: [],
      initializerMethods: [],
      interceptableMethods: [],
      postConstructMethods: [],
      asyncPostConstructMethods: [],
      preDestroyMethods: [],
      observerMethods: [],
      producers: [],
      disposers: [],
      methodInterceptors: []
    };

    const nextClasses = [
      ...(existingVirtual?.classes ?? []).filter(c => c.name !== desc.implementation),
      syntheticClass
    ];
    const virtualFile: ParsedSourceFile = {
      filePath: virtualFilePath,
      imports: nextImports,
      localDeclarations: nextLocalDecls,
      localExports: nextLocalExports,
      localExportAliases: existingVirtual?.localExportAliases ?? new Map(),
      typeOnlyDeclarations: existingVirtual?.typeOnlyDeclarations ?? new Set(),
      nonTrivialTypeAliases: existingVirtual?.nonTrivialTypeAliases ?? new Set(),
      interfaces: existingVirtual?.interfaces ?? new Map(),
      interfaceSupertypes: existingVirtual?.interfaceSupertypes ?? new Map(),
      reExports: [],
      classes: nextClasses,
      externals: existingVirtual?.externals ?? [],
      externalsInterfaces: existingVirtual?.externalsInterfaces ?? [],
      boundInterceptorFactories: existingVirtual?.boundInterceptorFactories ?? new Map(),
      boundQualifierFactories: existingVirtual?.boundQualifierFactories ?? new Map(),
      boundScopeFactories: existingVirtual?.boundScopeFactories ?? new Map(),
      proxiedScopes: existingVirtual?.proxiedScopes ?? new Set(),
      scopeParents: existingVirtual?.scopeParents ?? new Map(),
      stereotypes: existingVirtual?.stereotypes ?? new Map(),
      contractTokens: existingVirtual?.contractTokens ?? new Map()
    };

    resolver.registerParsedFile(virtualFile);
    filesByPath.set(virtualFilePath, virtualFile);
    injectedSymbolIds.add(`${virtualFilePath}#${syntheticClass.name}`);
  }

  private collectRefRootNames(expr: ParsedTypeExpr, out: Set<string>): void {
    if (expr.kind === 'ref') {
      const root = expr.name.includes('.') ? expr.name.slice(0, expr.name.indexOf('.')) : expr.name;
      out.add(root);
      for (const arg of expr.typeArgs) {
        this.collectRefRootNames(arg, out);
      }
    } else if (expr.kind === 'array') {
      this.collectRefRootNames(expr.elementType, out);
    } else if (expr.kind === 'tuple') {
      for (const el of expr.elements) {
        this.collectRefRootNames(el, out);
      }
    } else if (expr.kind === 'union') {
      for (const part of expr.types) {
        this.collectRefRootNames(part, out);
      }
    }
  }

  private formatRelativeFromImporter(importerDir: string, targetAbsPath: string): string {
    const rel = path.relative(importerDir, targetAbsPath).split(path.sep).join('/');
    return rel.startsWith('../') ? rel : `./${rel}`;
  }

  private normalizeExplicitSpecifierForImporter(rootDir: string, importerDir: string, rawSpec: string): string {
    if (!rawSpec.startsWith('.')) {
      return rawSpec;
    }
    return this.formatRelativeFromImporter(importerDir, path.resolve(rootDir, rawSpec));
  }

  private findExportingModuleSpecifier(
    importerDir: string,
    symbolRootName: string,
    filesByPath: ReadonlyMap<string, ParsedSourceFile>
  ): string | undefined {
    for (const file of filesByPath.values()) {
      if (file.localExports.has(symbolRootName)) {
        if (file.filePath.startsWith('pkg://')) {
          return file.filePath.slice('pkg://'.length);
        }
        return this.formatRelativeFromImporter(importerDir, file.filePath);
      }
    }
    return undefined;
  }
}
