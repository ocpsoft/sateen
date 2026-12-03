/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type { BeanScope } from '@sateen/cdi';
import type {
  ExposedAbstractClassBinding,
  ExposedContractSpecialization,
  ExposedGenericInterfaceDeclaration,
  ExposedInterfaceBinding,
  ModuleResolver,
  OpenGenericClassInfo,
  ParsedSourceFile,
  ResolvedBeanNode,
  ResolvedExternalSlot,
  ResolvedStartupTask,
  SymbolId,
  ValidatedBeanGraph
} from '@sateen/cdi/codegen';
import ts from 'typescript';
import type {
  BarrelExportTypeViolation,
  ScannedAngularBinding,
  ScannedAngularGraphResult,
  ScannedAngularSurface,
  ScannedExternalSlot,
  ScannedInterfaceAugmentation,
  ScannedNamedScopeProvider,
  ScannedTokenImport
} from './angular-scanner-models';
import { scanAngularSurfaceStartup } from './angular-startup-codegen';
import { BarrelExportTypeDetector } from './barrel-export-type-detector';

export type {
  BarrelExportTypeViolation,
  ScannedAngularBinding,
  ScannedAngularGraphResult,
  ScannedAngularSurface,
  ScannedExternalSlot,
  ScannedInterfaceAugmentation,
  ScannedNamedScopeProvider,
  ScannedTokenImport
} from './angular-scanner-models';

type AssignedBeanMeta = {
  readonly bean: ResolvedBeanNode;
  readonly rootExportName: string;
  readonly memberSuffix: string;
  readonly resolverFnName: string;
  readonly asyncResolverFnName: string;
};

type SurfaceStartupSource = {
  readonly tasks: readonly ResolvedStartupTask[];
  readonly phaseHandlers?: ReadonlyMap<string, SymbolId>;
  readonly errorHandlerBeanId?: SymbolId;
};

function toIdentifierPart(name: string): string {
  return name.replace(/\./g, '_');
}

function toPascalCase(name: string): string {
  return name
    .split(/[^A-Za-z0-9]+/)
    .filter(part => part.length > 0)
    .map(part => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join('');
}

function isExternalSymbolRuntimeValue(moduleSpecifier: string, symbolName: string, rootDir?: string): boolean {
  if (rootDir === undefined) {
    return true;
  }
  const probeFile = path.join(rootDir, '__cdi_ng_probe__.ts');
  const resolved = ts.resolveModuleName(
    moduleSpecifier,
    probeFile,
    { moduleResolution: ts.ModuleResolutionKind.Bundler },
    ts.sys
  ).resolvedModule?.resolvedFileName;
  if (resolved === undefined) {
    return true;
  }
  const sourceText = fs.readFileSync(resolved, 'utf8');
  const sf = ts.createSourceFile(resolved, sourceText, ts.ScriptTarget.Latest, false);
  let hasValueDecl = false;
  let hasTypeOnlyDecl = false;

  for (const stmt of sf.statements) {
    if (
      (ts.isClassDeclaration(stmt) || ts.isFunctionDeclaration(stmt) || ts.isEnumDeclaration(stmt)) &&
      stmt.name?.text === symbolName
    ) {
      hasValueDecl = true;
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === symbolName) {
          hasValueDecl = true;
        }
      }
    } else if ((ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) && stmt.name.text === symbolName) {
      hasTypeOnlyDecl = true;
    }
  }

  return hasValueDecl || !hasTypeOnlyDecl;
}

function isRouterPackageResolvable(rootDir?: string): boolean {
  if (rootDir === undefined) {
    return false;
  }
  const probeFile = path.join(rootDir, '__cdi_ng_probe__.ts');
  return (
    ts.resolveModuleName('@angular/router', probeFile, { moduleResolution: ts.ModuleResolutionKind.Bundler }, ts.sys)
      .resolvedModule !== undefined
  );
}

/**
 * Inspects a `ValidatedBeanGraph` and classifies root and `@ContainerRoot` slice contracts, `abstract class` supertypes, concrete beans, auto-wired Angular DI externals, custom child-scope helpers, and `@Lazy()` code-split boundaries.
 */
export class AngularContractScanner {
  public constructor(private readonly barrelDetector: BarrelExportTypeDetector = new BarrelExportTypeDetector()) {}

  /**
   * Scans `graph` into a root {@link ScannedAngularSurface} and zero or more slice surfaces.
   *
   * @param graph - Validated CDI dependency graph.
   * @param rootPrefix - Root container prefix (defaults to `'App'`).
   * @param rootDir - Optional project root directory used to inspect external `.d.ts` value vs interface tokens and `@angular/router` availability.
   */
  public scanGraph(graph: ValidatedBeanGraph, rootPrefix = 'App', rootDir?: string): ScannedAngularGraphResult {
    const beanMetaMap = this.assignBeanResolverMetadata(graph);
    const routerAvailable = isRouterPackageResolvable(rootDir);
    const root = this.scanSurface(
      graph,
      rootPrefix,
      rootPrefix,
      graph.topologicalOrder,
      graph.externals,
      graph.scopedExternals,
      graph.exposedInterfaces,
      graph.exposedAbstractClasses ?? [],
      graph.exposedGenericInterfaces ?? [],
      graph.exposedSpecializations ?? [],
      graph.augmentableInterfaces ?? graph.exposedInterfaces,
      graph.openGenericClasses ?? [],
      graph.customScopes,
      {
        tasks: graph.startupTasks ?? [],
        phaseHandlers: graph.startupPhaseHandlers,
        errorHandlerBeanId: graph.startupErrorHandlerBeanId
      },
      beanMetaMap,
      routerAvailable,
      rootDir
    );

    const slices: ScannedAngularSurface[] = [];
    for (const slice of graph.slices) {
      slices.push(
        this.scanSurface(
          graph,
          slice.name,
          rootPrefix,
          slice.beanIds,
          slice.externals,
          slice.scopedExternals,
          slice.exposedInterfaces,
          slice.exposedAbstractClasses ?? [],
          slice.exposedGenericInterfaces ?? [],
          slice.exposedSpecializations ?? [],
          slice.augmentableInterfaces ?? slice.exposedInterfaces,
          graph.openGenericClasses ?? [],
          [],
          {
            tasks: slice.startupTasks ?? [],
            phaseHandlers: slice.startupPhaseHandlers,
            errorHandlerBeanId: slice.startupErrorHandlerBeanId
          },
          beanMetaMap,
          routerAvailable,
          rootDir
        )
      );
    }

    return { root, slices };
  }

  /**
   * Detects consumer `inject(Contract)` / `injectLazy(Contract)` / `injectLazySignal(Contract)` call sites where `Contract`
   * was value-imported through a barrel file using `export type`, which prevents TypeScript from merging `declare module` value tokens.
   *
   * @param graph - Validated CDI dependency graph.
   * @param parsedFiles - Parsed workspace and SPI source summaries.
   * @param resolver - Active workspace module resolver.
   */
  public findBarrelExportTypeViolations(
    graph: ValidatedBeanGraph,
    parsedFiles: readonly ParsedSourceFile[],
    resolver: ModuleResolver
  ): readonly BarrelExportTypeViolation[] {
    return this.barrelDetector.findViolations(graph, parsedFiles, resolver);
  }

  private classifyExternalSlots(
    slots: readonly ResolvedExternalSlot[],
    rootDir?: string
  ): readonly ScannedExternalSlot[] {
    const result: ScannedExternalSlot[] = [];
    for (const slot of slots) {
      let autoTokenImport: ScannedTokenImport | undefined;
      if (slot.qualifier === undefined && slot.valueTokenName !== undefined) {
        if (slot.valueTokenImportFile !== undefined) {
          autoTokenImport = {
            filePath: slot.valueTokenImportFile,
            exportName: slot.valueTokenName,
            memberSuffix: ''
          };
        } else if (
          slot.valueTokenModuleSpecifier !== undefined &&
          isExternalSymbolRuntimeValue(slot.valueTokenModuleSpecifier, slot.valueTokenName, rootDir)
        ) {
          autoTokenImport = {
            filePath: `pkg://${slot.valueTokenModuleSpecifier}`,
            exportName: slot.valueTokenName,
            memberSuffix: ''
          };
        }
      }
      result.push({
        propertyName: slot.propertyName,
        optional: slot.optional === true,
        autoTokenImport
      });
    }
    return result;
  }

  private beanTransitivelyUsesScope(
    graph: ValidatedBeanGraph,
    beanId: SymbolId,
    targetScope: string,
    visited: Set<SymbolId>
  ): boolean {
    if (visited.has(beanId)) {
      return false;
    }
    visited.add(beanId);
    const node = graph.beans.get(beanId);
    if (node === undefined) {
      return false;
    }
    if (node.scope === targetScope) {
      return true;
    }
    const edges = [...node.dependencies, ...node.memberDependencies.map(m => m.dependency)];
    for (const dep of edges) {
      if (dep.kind === 'external' && dep.externalScope === targetScope) {
        return true;
      }
      if (dep.kind === 'bean' && this.beanTransitivelyUsesScope(graph, dep.beanId, targetScope, visited)) {
        return true;
      }
    }
    return false;
  }

  private scanSurface(
    graph: ValidatedBeanGraph,
    prefix: string,
    rootPrefix: string,
    beanIds: readonly SymbolId[],
    externals: readonly ResolvedExternalSlot[],
    scopedExternals: ReadonlyMap<string, readonly ResolvedExternalSlot[]>,
    exposedInterfaces: readonly ExposedInterfaceBinding[],
    exposedAbstractClasses: readonly ExposedAbstractClassBinding[],
    exposedGenericInterfaces: readonly ExposedGenericInterfaceDeclaration[],
    exposedSpecializations: readonly ExposedContractSpecialization[],
    augmentableInterfaces: readonly ExposedInterfaceBinding[],
    openGenericClasses: readonly OpenGenericClassInfo[],
    declaredCustomScopes: readonly string[],
    startupSource: SurfaceStartupSource,
    beanMetaMap: ReadonlyMap<SymbolId, AssignedBeanMeta>,
    routerAvailable: boolean,
    rootDir?: string
  ): ScannedAngularSurface {
    const { startupBeanIds, startup } = scanAngularSurfaceStartup({
      ...startupSource,
      beanMetaMap
    });
    const bindings: ScannedAngularBinding[] = [];
    const moduleAugmentations: ScannedInterfaceAugmentation[] = [];
    const childScopeTokenImports: ScannedTokenImport[] = [];
    const seenChildTokenKeys = new Set<string>();
    const syncTokensWithBean: {
      readonly tokenImport: ScannedTokenImport;
      readonly scope: BeanScope;
      readonly targetBeanId: SymbolId;
    }[] = [];

    for (const iface of augmentableInterfaces) {
      if (iface.hasContractToken !== true && iface.hasValueDeclaration !== true && !iface.interfaceName.includes('.')) {
        moduleAugmentations.push({
          filePath: iface.filePath,
          interfaceName: iface.interfaceName,
          typeParameters: []
        });
      }
    }

    for (const genIface of exposedGenericInterfaces) {
      if (
        genIface.hasContractToken !== true &&
        genIface.hasValueDeclaration !== true &&
        !genIface.interfaceName.includes('.')
      ) {
        moduleAugmentations.push({
          filePath: genIface.filePath,
          interfaceName: genIface.interfaceName,
          typeParameters: genIface.typeParameters
        });
      }
    }

    const recordSyncToken = (
      tokenImport: ScannedTokenImport | undefined,
      scope: BeanScope,
      sync: boolean,
      targetBeanId: SymbolId
    ): void => {
      if (tokenImport === undefined || !sync) {
        return;
      }
      syncTokensWithBean.push({ tokenImport, scope, targetBeanId });
      if (scope === 'singleton' || scope === 'dependent') {
        return;
      }
      const key = `${tokenImport.filePath}#${tokenImport.exportName}${tokenImport.memberSuffix}`;
      if (!seenChildTokenKeys.has(key)) {
        seenChildTokenKeys.add(key);
        childScopeTokenImports.push(tokenImport);
      }
    };

    for (const exposed of exposedInterfaces) {
      const targetMeta = beanMetaMap.get(exposed.targetBeanId) as AssignedBeanMeta;
      const ident = toIdentifierPart(exposed.interfaceName);
      const tokenImport: ScannedTokenImport | undefined =
        exposed.hasContractToken === true
          ? { filePath: exposed.filePath, exportName: exposed.interfaceName, memberSuffix: '' }
          : undefined;
      const resolverFnName = exposed.asyncOnly ? undefined : `resolve${ident}`;
      const asyncResolverFnName = exposed.asyncOnly ? `resolve${ident}Async` : undefined;
      const lazyProxyMethods =
        exposed.asyncOnly && exposed.lazyProxyable === true ? exposed.lazyProxyMethods : undefined;

      bindings.push({
        tokenImport,
        name: exposed.interfaceName,
        scope: targetMeta.bean.scope,
        eagerSingleton:
          !exposed.asyncOnly && exposed.decoratorChainIds.length > 0 && targetMeta.bean.scope === 'singleton',
        resolverFnName,
        asyncResolverFnName,
        lazyProxyMethods
      });
      recordSyncToken(
        tokenImport,
        targetMeta.bean.scope,
        resolverFnName !== undefined || lazyProxyMethods !== undefined,
        exposed.targetBeanId
      );
    }

    for (const abs of exposedAbstractClasses) {
      const targetMeta = beanMetaMap.get(abs.targetBeanId) as AssignedBeanMeta;
      const tokenImport: ScannedTokenImport = {
        filePath: abs.filePath,
        exportName: abs.className,
        memberSuffix: ''
      };
      const resolverFnName = abs.asyncOnly ? undefined : targetMeta.resolverFnName;
      const asyncResolverFnName = targetMeta.bean.needsAsyncResolver ? targetMeta.asyncResolverFnName : undefined;
      const lazyProxyMethods = abs.asyncOnly && abs.lazyProxyable === true ? abs.lazyProxyMethods : undefined;

      bindings.push({
        tokenImport,
        name: abs.className,
        scope: targetMeta.bean.scope,
        eagerSingleton: false,
        resolverFnName,
        asyncResolverFnName,
        lazyProxyMethods
      });
      recordSyncToken(
        tokenImport,
        targetMeta.bean.scope,
        resolverFnName !== undefined || lazyProxyMethods !== undefined,
        abs.targetBeanId
      );
    }

    for (const spec of exposedSpecializations) {
      const targetMeta = beanMetaMap.get(spec.targetBeanId) as AssignedBeanMeta;
      const hasWrapper = spec.resolverIdentifier !== undefined;
      const resolverFnName = spec.asyncOnly
        ? undefined
        : hasWrapper
          ? `resolve${spec.resolverIdentifier}`
          : targetMeta.resolverFnName;
      const asyncResolverFnName = hasWrapper
        ? spec.asyncOnly
          ? `resolve${spec.resolverIdentifier}Async`
          : undefined
        : spec.asyncOnly || targetMeta.bean.needsAsyncResolver
          ? targetMeta.asyncResolverFnName
          : undefined;
      const lazyProxyMethods = spec.asyncOnly && spec.lazyProxyable === true ? spec.lazyProxyMethods : undefined;

      bindings.push({
        name: spec.contractName,
        qualifier: spec.qualifier,
        scope: targetMeta.bean.scope,
        eagerSingleton: !spec.asyncOnly && spec.decoratorChainIds.length > 0 && targetMeta.bean.scope === 'singleton',
        resolverFnName,
        asyncResolverFnName,
        lazyProxyMethods
      });
    }

    for (const beanId of beanIds) {
      const meta = beanMetaMap.get(beanId) as AssignedBeanMeta;
      const { bean } = meta;
      if (bean.decorator) {
        continue;
      }
      if (bean.asyncOnly) {
        const lazyProxyMethods = bean.lazyProxyable === true ? bean.lazyProxyMethods : undefined;
        bindings.push({
          name: bean.specializationSuffix === undefined ? bean.className : bean.readableName,
          qualifier: bean.qualifier,
          scope: bean.scope,
          eagerSingleton: false,
          asyncResolverFnName: meta.asyncResolverFnName,
          lazyProxyMethods
        });
        continue;
      }

      const isDirectClassToken =
        bean.producer === undefined &&
        bean.exported &&
        bean.specializationSuffix === undefined &&
        bean.exposedTypeIds.includes(bean.id);
      const tokenImport: ScannedTokenImport | undefined = isDirectClassToken
        ? {
            filePath: bean.filePath,
            exportName: meta.rootExportName,
            memberSuffix: meta.memberSuffix
          }
        : undefined;

      bindings.push({
        tokenImport,
        name: isDirectClassToken ? bean.className : bean.readableName,
        qualifier: bean.qualifier,
        scope: bean.scope,
        eagerSingleton: bean.scope === 'singleton' && !startupBeanIds.has(bean.id),
        resolverFnName: meta.resolverFnName,
        asyncResolverFnName: bean.needsAsyncResolver ? meta.asyncResolverFnName : undefined
      });
      recordSyncToken(tokenImport, bean.scope, true, bean.id);
    }

    for (const openCls of openGenericClasses) {
      if (!openCls.exported) {
        continue;
      }
      const hasSpecializationInSurface = beanIds.some(
        id => (beanMetaMap.get(id) as AssignedBeanMeta).bean.baseSymbolId === openCls.baseSymbolId
      );
      if (!hasSpecializationInSurface) {
        continue;
      }
      const dotIdx = openCls.className.indexOf('.');
      const exportName = dotIdx === -1 ? openCls.className : openCls.className.slice(0, dotIdx);
      const memberSuffix = dotIdx === -1 ? '' : openCls.className.slice(dotIdx);
      bindings.push({
        tokenImport: {
          filePath: openCls.filePath,
          exportName,
          memberSuffix
        },
        name: openCls.className,
        scope: 'singleton',
        eagerSingleton: false,
        erasedGenericParams: openCls.typeParameters
      });
    }

    const hasObservers = beanIds.some(id => (beanMetaMap.get(id) as AssignedBeanMeta).bean.observers.length > 0);
    const externalSlots = this.classifyExternalSlots(externals, rootDir);
    const hasAutoExternals = externalSlots.some(slot => slot.autoTokenImport !== undefined);
    const requiresExternals = externalSlots.some(slot => !slot.optional && slot.autoTokenImport === undefined);

    const activeCustomScopes = new Set<string>(declaredCustomScopes);
    for (const scopeKey of scopedExternals.keys()) {
      activeCustomScopes.add(scopeKey);
    }
    for (const binding of bindings) {
      if (binding.scope !== 'singleton' && binding.scope !== 'dependent') {
        activeCustomScopes.add(binding.scope);
      }
    }

    const namedScopeProviders: ScannedNamedScopeProvider[] = [];
    for (const scopeName of [...activeCustomScopes].sort()) {
      const scopePascalName = toPascalCase(scopeName);
      const rawScopeSlots = scopedExternals.get(scopeName) ?? [];
      const classifiedScopeSlots = this.classifyExternalSlots(rawScopeSlots, rootDir);
      const seenScopeTokens = new Set<string>();
      const scopeTokens: ScannedTokenImport[] = [];

      for (const candidate of syncTokensWithBean) {
        const belongsToScope =
          candidate.scope === scopeName ||
          (candidate.scope === 'dependent' &&
            this.beanTransitivelyUsesScope(graph, candidate.targetBeanId, scopeName, new Set()));
        if (!belongsToScope) {
          continue;
        }
        const tokenKey = `${candidate.tokenImport.filePath}#${candidate.tokenImport.exportName}${candidate.tokenImport.memberSuffix}`;
        if (!seenScopeTokens.has(tokenKey)) {
          seenScopeTokens.add(tokenKey);
          scopeTokens.push(candidate.tokenImport);
        }
      }

      namedScopeProviders.push({
        scopeName,
        scopePascalName,
        externalsTypeName: rawScopeSlots.length > 0 ? `${prefix}${scopePascalName}ScopeExternals` : undefined,
        externalSlots: classifiedScopeSlots,
        requiresManualExternals: classifiedScopeSlots.some(s => !s.optional && s.autoTokenImport === undefined),
        hasAutoExternals: classifiedScopeSlots.some(s => s.autoTokenImport !== undefined),
        routerTokenImport:
          scopeName === 'route' && routerAvailable
            ? { filePath: 'pkg://@angular/router', exportName: 'Router', memberSuffix: '' }
            : undefined,
        tokenImports: scopeTokens
      });
    }

    return {
      prefix,
      rootPrefix,
      hasObservers,
      startup,
      requiresExternals,
      hasAutoExternals,
      externalSlots,
      bindings,
      childScopeTokenImports,
      namedScopeProviders,
      moduleAugmentations
    };
  }

  private assignBeanResolverMetadata(graph: ValidatedBeanGraph): ReadonlyMap<SymbolId, AssignedBeanMeta> {
    const map = new Map<SymbolId, AssignedBeanMeta>();
    const rootAliasByFileAndExport = new Map<string, string>();
    const usedRootAliases = new Set<string>();
    const usedBeanKeys = new Set<string>();

    for (const id of graph.topologicalOrder) {
      const bean = graph.beans.get(id) as ResolvedBeanNode;
      const dotIdx = bean.className.indexOf('.');
      const rootExportName = dotIdx === -1 ? bean.className : bean.className.slice(0, dotIdx);
      const memberSuffix = dotIdx === -1 ? '' : bean.className.slice(dotIdx);
      const fileRootKey = `${bean.filePath}#${rootExportName}`;

      let rootAlias = rootAliasByFileAndExport.get(fileRootKey);
      if (rootAlias === undefined) {
        rootAlias = rootExportName;
        let suffix = 2;
        while (usedRootAliases.has(rootAlias)) {
          rootAlias = `${rootExportName}${suffix++}`;
        }
        usedRootAliases.add(rootAlias);
        rootAliasByFileAndExport.set(fileRootKey, rootAlias);
      }

      const sanitizedClassAlias = toIdentifierPart(`${rootAlias}${memberSuffix}`);
      const rawKey =
        bean.specializationSuffix !== undefined
          ? `${sanitizedClassAlias}_${bean.specializationSuffix}`
          : sanitizedClassAlias;
      let uniqueBeanKey = rawKey;
      let keySuffix = 2;
      while (usedBeanKeys.has(uniqueBeanKey)) {
        uniqueBeanKey = `${rawKey}${keySuffix++}`;
      }
      usedBeanKeys.add(uniqueBeanKey);

      map.set(id, {
        bean,
        rootExportName,
        memberSuffix,
        resolverFnName: `resolve${uniqueBeanKey}`,
        asyncResolverFnName: `resolve${uniqueBeanKey}Async`
      });
    }

    return map;
  }
}
