/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { EmitDirectoryCodeOptions, EmittedDirectoryBundle, EmittedGeneratedFile } from '../code-emitter';
import type { ExposedContractSpecialization, ValidatedBeanGraph } from '../graph-builder';
import type { BeanResolverEmitter } from './bean-resolver-emitter';
import {
  ChunkPartitionPlanner,
  compareGeneratedRelativePaths,
  type PlannedBeanChunk,
  type PlannedSliceFile
} from './chunk-partition-planner';
import type { ContainerSurfaceEmitter, EmittedContainerSurface } from './container-surface-emitter';
import type { InterfaceAndObserverEmitter } from './interface-and-observer-emitter';
import type { BeanSymbolNames, EmitterNamingHelpers, SymbolAndImportPlanner } from './symbol-and-import-planner';

const IDENTIFIER_COLLATOR = new Intl.Collator();

const RUNTIME_TYPE_SYMBOLS = [
  'ContainerScope',
  'InjectionPoint',
  'PluginContract',
  'QualifierFilter',
  'RuntimePluginRegistration',
  'StartupExecutionMode',
  'StartupRunFilter'
] as const;

const RUNTIME_VALUE_SYMBOLS = [
  'createCdiInstance',
  'createContainerScope',
  'createInterceptedInterfaceProxy',
  'createLazyBeanProxy',
  'createLiteContainerScope',
  'createNormalScopeProxy',
  'createStartupCoordinator',
  'invokeAroundConstruct',
  'requireActiveScope',
  'resolveMultiBinding',
  'runScopeStartupTasks',
  'withInjectionContext'
] as const;

type WorkspaceTypeCandidate = {
  readonly filePath: string;
  readonly exportedName: string;
  readonly localAlias: string;
};

type BundleSymbolCatalog = {
  readonly externalPkgByTypeIdent: ReadonlyMap<string, string>;
  readonly workspaceTypeByAlias: ReadonlyMap<string, WorkspaceTypeCandidate>;
  readonly internalTypeFileByIdent: ReadonlyMap<string, string>;
  readonly internalValueFileByIdent: ReadonlyMap<string, string>;
  readonly publicTypes: readonly string[];
  readonly publicValues: readonly string[];
};

/**
 * Synthesizes deterministic multi-file `.cdi/` directory bundles (`contracts.gen.ts`, `chunks/*.gen.ts`, `slices/*.slice.gen.ts`, and `index.gen.ts`).
 */
export class DirectoryCodeEmitter {
  private readonly chunkPlanner = new ChunkPartitionPlanner();

  /**
   * Creates a {@link DirectoryCodeEmitter} wired to shared code-emission collaborators.
   *
   * @param naming - Shared identifier-casing and specifier-formatting helper.
   * @param importPlanner - Shared bean alias planner and scoped header import emitter.
   * @param beanResolverEmitter - Shared per-bean resolver, decorator, and assisted-target emitter.
   * @param surfaceEmitter - Shared externals, overrides, scope, and container-facade emitter.
   * @param interfaceAndObserverEmitter - Shared interface resolver and observer registrar emitter.
   */
  public constructor(
    private readonly naming: EmitterNamingHelpers,
    private readonly importPlanner: SymbolAndImportPlanner,
    private readonly beanResolverEmitter: BeanResolverEmitter,
    private readonly surfaceEmitter: ContainerSurfaceEmitter,
    private readonly interfaceAndObserverEmitter: InterfaceAndObserverEmitter
  ) {}

  /**
   * Emits a deterministic multi-file `.cdi/` bundle from a validated dependency graph.
   *
   * @param graph - Validated bean graph produced by `BeanGraphBuilder`.
   * @param options - Directory target, project root, scan directories, and codegen flags.
   */
  public emitDirectory(graph: ValidatedBeanGraph, options: EmitDirectoryCodeOptions): EmittedDirectoryBundle {
    const outputDir = options.outputDir;
    const projectRoot = options.projectRoot ?? path.dirname(outputDir);
    const prefix = options.containerPrefix ?? 'App';
    const allowUnawaitedAsyncCreate = options.allowUnawaitedAsyncCreate === true;
    const emitPluginRegistry = options.emitPluginRegistry !== false;
    const emitOverrides = options.emitOverrides !== false;
    const extSuffix = this.naming.resolveExtensionSuffix(
      options.importExtension ?? 'auto',
      options.prefersJsExtension ?? false
    );

    const { map: beanMetaMap, ordered: orderedBeans } = this.importPlanner.assignBeanSymbolNames(graph);
    const stableOrderedBeans = [...orderedBeans].sort((left, right) =>
      IDENTIFIER_COLLATOR.compare(left.uniqueBeanKey, right.uniqueBeanKey)
    );
    const rootHasObservers = this.interfaceAndObserverEmitter.hasSurfaceObservers(stableOrderedBeans);
    const usesEvents =
      rootHasObservers ||
      orderedBeans.some(entry => this.importPlanner.collectAllDepsOfBean(entry.bean).some(d => d.kind === 'event'));
    const usesCustomScopes =
      options.emitChildScopes === true ||
      graph.customScopes.length > 0 ||
      this.surfaceEmitter.requiresFullContainerScope(graph.startupTasks) ||
      orderedBeans.some(entry =>
        this.importPlanner
          .collectAllDepsOfBean(entry.bean)
          .some(d => d.kind === 'bean' && d.ambientProxyScope !== undefined)
      );
    const usesDependentTracking = orderedBeans.some(entry => entry.bean.needsDependentTracking);
    const useLiteScope = !(emitPluginRegistry || usesEvents || usesCustomScopes || usesDependentTracking);

    const rootSurface: EmittedContainerSurface = {
      prefix,
      rootPrefix: prefix,
      externals: graph.externals,
      scopedExternals: graph.scopedExternals,
      exposedInterfaces: graph.exposedInterfaces,
      orderedBeans: stableOrderedBeans,
      hasEagerAsyncLifecycle: graph.hasEagerAsyncLifecycle,
      allowUnawaitedAsyncCreate,
      hasObservers: rootHasObservers,
      emitChildScopes: options.emitChildScopes === true || graph.customScopes.length > 0,
      emitPluginRegistry,
      emitOverrides,
      useLiteScope,
      startupTasks: graph.startupTasks ?? [],
      startupPhaseHandlers: graph.startupPhaseHandlers,
      startupErrorHandlerBeanId: graph.startupErrorHandlerBeanId
    };

    const chunks = this.chunkPlanner.planChunks(stableOrderedBeans, { projectRoot, scanDirs: options.scanDirs });
    const plannedSlices = this.chunkPlanner.planSlices(graph.slices);

    const sliceSurfaces = new Map<string, EmittedContainerSurface>();
    for (const { slice } of plannedSlices) {
      const sliceOrderedBeans = slice.beanIds
        .map(id => beanMetaMap.get(id) as BeanSymbolNames)
        .sort((left, right) => IDENTIFIER_COLLATOR.compare(left.uniqueBeanKey, right.uniqueBeanKey));
      const sliceHasCustomScopes =
        options.emitChildScopes === true ||
        slice.scopedExternals.size > 0 ||
        sliceOrderedBeans.some(m => m.bean.scope !== 'singleton' && m.bean.scope !== 'dependent');
      sliceSurfaces.set(slice.name, {
        prefix: slice.name,
        rootPrefix: prefix,
        externals: slice.externals,
        scopedExternals: slice.scopedExternals,
        exposedInterfaces: slice.exposedInterfaces,
        orderedBeans: sliceOrderedBeans,
        hasEagerAsyncLifecycle: slice.hasEagerAsyncLifecycle,
        allowUnawaitedAsyncCreate,
        hasObservers: this.interfaceAndObserverEmitter.hasSurfaceObservers(sliceOrderedBeans),
        emitChildScopes: sliceHasCustomScopes,
        emitPluginRegistry,
        emitOverrides,
        useLiteScope,
        startupTasks: slice.startupTasks ?? [],
        startupPhaseHandlers: slice.startupPhaseHandlers,
        startupErrorHandlerBeanId: slice.startupErrorHandlerBeanId
      });
    }

    const catalog = this.buildBundleSymbolCatalog({
      outputDir,
      rootSurface,
      allowUnawaitedAsyncCreate,
      graph,
      beanMetaMap,
      orderedBeans: stableOrderedBeans,
      chunks,
      plannedSlices,
      sliceSurfaces
    });

    const emittedFiles: EmittedGeneratedFile[] = [];
    const pushEmittedFile = (
      relativePath: string,
      bodyLines: readonly string[],
      directValueBeans: readonly BeanSymbolNames[] = [],
      extraReferencedIdents: readonly string[] = []
    ): string => {
      const absolutePath = path.join(outputDir, relativePath);
      emittedFiles.push({
        relativePath,
        absolutePath,
        content: this.assembleGeneratedFile({
          fileAbsPath: absolutePath,
          extSuffix,
          bodyLines,
          directValueBeans,
          orderedBeans,
          catalog,
          extraReferencedIdents
        })
      });
      return absolutePath;
    };

    const contractsBody: string[] = [];
    this.surfaceEmitter.emitExternalsAndOverridesInterfaces(contractsBody, rootSurface);
    this.surfaceEmitter.emitModuleTokens(contractsBody, graph, beanMetaMap, stableOrderedBeans, { exported: true });
    this.surfaceEmitter.emitScopeFactory(contractsBody, rootSurface);
    pushEmittedFile('contracts.gen.ts', contractsBody);

    for (const chunk of chunks) {
      const chunkDir = path.dirname(path.join(outputDir, chunk.relativePath));
      const chunkBody: string[] = [];
      const directValueBeans: BeanSymbolNames[] = [];

      for (const meta of chunk.beans) {
        if (meta.bean.producer === undefined && meta.bean.exported && !meta.bean.asyncOnly) {
          directValueBeans.push(meta);
        }
        if (meta.bean.decorator) {
          this.beanResolverEmitter.emitDecoratorFactoryFunction(chunkBody, prefix, meta, beanMetaMap, {
            exportHelper: true
          });
          chunkBody.push('');
          continue;
        }
        if (meta.bean.assistedTarget === true) {
          this.beanResolverEmitter.emitAssistedTargetHelperFunction(chunkBody, prefix, meta, beanMetaMap, {
            exportHelper: true
          });
          chunkBody.push('');
          continue;
        }
        if (!meta.bean.asyncOnly) {
          this.beanResolverEmitter.emitBeanResolverFunction(chunkBody, meta, {
            prefix,
            beanMetaMap,
            emitOverrides,
            pureAnnotation: true
          });
          chunkBody.push('');
        }
        if (meta.bean.needsAsyncResolver) {
          this.beanResolverEmitter.emitAsyncBeanResolverFunction(chunkBody, meta, {
            prefix,
            beanMetaMap,
            emitOverrides,
            outputDir: chunkDir,
            extSuffix,
            pureAnnotation: true
          });
          chunkBody.push('');
        }
      }

      this.interfaceAndObserverEmitter.emitInterfaceResolvers(chunkBody, graph, {
        prefix,
        beanMetaMap,
        emitOverrides,
        targetBeanIds: chunk.beanIds,
        pureAnnotation: true
      });
      pushEmittedFile(chunk.relativePath, chunkBody, directValueBeans);
    }

    for (const plannedSlice of plannedSlices) {
      const sliceSurface = sliceSurfaces.get(plannedSlice.slice.name) as EmittedContainerSurface;
      const sliceBody: string[] = [];
      this.surfaceEmitter.emitExternalsAndOverridesInterfaces(sliceBody, sliceSurface);
      this.surfaceEmitter.emitScopeFactory(sliceBody, sliceSurface);
      this.interfaceAndObserverEmitter.emitObserversRegistrationFn(sliceBody, sliceSurface, beanMetaMap);
      this.surfaceEmitter.emitContainerFacade(sliceBody, sliceSurface, beanMetaMap);
      pushEmittedFile(plannedSlice.relativePath, sliceBody);
    }

    const indexBody: string[] = [];
    this.interfaceAndObserverEmitter.emitObserversRegistrationFn(indexBody, rootSurface, beanMetaMap);
    this.surfaceEmitter.emitContainerFacade(indexBody, rootSurface, beanMetaMap);
    indexBody.push('');
    indexBody.push(`export type { ${catalog.publicTypes.join(', ')} };`);
    indexBody.push(`export { ${catalog.publicValues.join(', ')} };`);
    const entryFilePath = pushEmittedFile(
      'index.gen.ts',
      indexBody,
      [],
      [...catalog.publicTypes, ...catalog.publicValues]
    );

    emittedFiles.sort((left, right) => compareGeneratedRelativePaths(left.relativePath, right.relativePath));
    return { outputDir, entryFilePath, files: emittedFiles };
  }

  private buildBundleSymbolCatalog(params: {
    readonly outputDir: string;
    readonly rootSurface: EmittedContainerSurface;
    readonly allowUnawaitedAsyncCreate: boolean;
    readonly graph: ValidatedBeanGraph;
    readonly beanMetaMap: ReadonlyMap<string, BeanSymbolNames>;
    readonly orderedBeans: readonly BeanSymbolNames[];
    readonly chunks: readonly PlannedBeanChunk[];
    readonly plannedSlices: readonly PlannedSliceFile[];
    readonly sliceSurfaces: ReadonlyMap<string, EmittedContainerSurface>;
  }): BundleSymbolCatalog {
    const {
      outputDir,
      rootSurface,
      allowUnawaitedAsyncCreate,
      graph,
      beanMetaMap,
      orderedBeans,
      chunks,
      plannedSlices,
      sliceSurfaces
    } = params;

    const externalPkgByTypeIdent = new Map<string, string>();
    const workspaceTypeByAlias = new Map<string, WorkspaceTypeCandidate>();
    const internalTypeFileByIdent = new Map<string, string>();
    const internalValueFileByIdent = new Map<string, string>();
    const publicValues: string[] = [];

    const registerInternalValue = (ident: string, targetFile: string, isPublic: boolean): void => {
      internalValueFileByIdent.set(ident, targetFile);
      if (isPublic) {
        publicValues.push(ident);
      }
    };

    const registerSurfaceTypes = (
      surface: EmittedContainerSurface,
      targetFile: string,
      includeContainer: boolean
    ): void => {
      internalTypeFileByIdent.set(`${surface.prefix}GeneratedExternals`, targetFile);
      internalTypeFileByIdent.set(`${surface.prefix}Scope`, targetFile);
      if (includeContainer) {
        internalTypeFileByIdent.set(`${surface.prefix}Container`, targetFile);
      }
      if (surface.emitOverrides) {
        internalTypeFileByIdent.set(`${surface.prefix}Overrides`, targetFile);
      }
      if (surface.scopedExternals.size > 0) {
        for (const scopeName of surface.scopedExternals.keys()) {
          internalTypeFileByIdent.set(
            `${surface.prefix}${this.naming.toPascalCase(scopeName)}ScopeExternals`,
            targetFile
          );
        }
        internalTypeFileByIdent.set(`${surface.prefix}ScopeExternalsMap`, targetFile);
      }
    };

    for (const entry of orderedBeans) {
      if (entry.bean.producer === undefined && entry.bean.exported) {
        workspaceTypeByAlias.set(entry.importedRootAlias, {
          filePath: entry.bean.filePath,
          exportedName: entry.importedRootExportName,
          localAlias: entry.importedRootAlias
        });
      }
    }

    const registerPlainWorkspaceType = (filePath: string, rawName: string): void => {
      const rootName = rawName.split('<')[0].split('.')[0];
      if (!workspaceTypeByAlias.has(rootName)) {
        workspaceTypeByAlias.set(rootName, { filePath, exportedName: rootName, localAlias: rootName });
      }
    };

    for (const exposed of graph.exposedInterfaces) {
      registerPlainWorkspaceType(exposed.filePath, exposed.interfaceName);
    }
    for (const ref of graph.referencedTypeImports) {
      registerPlainWorkspaceType(ref.filePath, ref.exportedName);
    }
    for (const ext of [...graph.externals, ...[...graph.scopedExternals.values()].flat()]) {
      if (ext.typeImportFile !== undefined) {
        registerPlainWorkspaceType(ext.typeImportFile, ext.typeName);
      } else if (ext.typeModuleSpecifier !== undefined) {
        externalPkgByTypeIdent.set(ext.typeName.split('<')[0].split('.')[0], ext.typeModuleSpecifier);
      }
    }

    const contractsAbs = path.join(outputDir, 'contracts.gen.ts');
    registerSurfaceTypes(rootSurface, contractsAbs, false);
    registerInternalValue(`create${rootSurface.prefix}Scope`, contractsAbs, true);

    for (const meta of orderedBeans) {
      if (!meta.bean.decorator && meta.bean.scope !== 'dependent') {
        registerInternalValue(meta.tokenConst, contractsAbs, false);
      }
    }
    for (const exposed of graph.exposedInterfaces) {
      const targetMeta = beanMetaMap.get(exposed.targetBeanId) as BeanSymbolNames;
      if (exposed.decoratorChainIds.length > 0 && targetMeta.bean.scope !== 'dependent') {
        registerInternalValue(
          `TOKEN_IFACE_${this.naming.toScreamingSnake(exposed.interfaceName)}`,
          contractsAbs,
          false
        );
      }
    }
    for (const spec of graph.exposedSpecializations as readonly ExposedContractSpecialization[]) {
      if (spec.resolverIdentifier !== undefined) {
        const targetMeta = beanMetaMap.get(spec.targetBeanId) as BeanSymbolNames;
        if (targetMeta.bean.scope !== 'dependent') {
          registerInternalValue(
            `TOKEN_IFACE_${this.naming.toScreamingSnake(spec.resolverIdentifier)}`,
            contractsAbs,
            false
          );
        }
      }
    }

    for (const chunk of chunks) {
      const chunkAbs = path.join(outputDir, chunk.relativePath);
      for (const meta of chunk.beans) {
        if (meta.bean.decorator) {
          registerInternalValue(meta.decoratorFnName, chunkAbs, false);
          continue;
        }
        if (meta.bean.assistedTarget === true) {
          registerInternalValue(meta.assistedHelperFnName, chunkAbs, false);
          continue;
        }
        const isPublicResolver = meta.bean.assistedFactory?.kind !== 'interface';
        if (!meta.bean.asyncOnly) {
          registerInternalValue(meta.resolverFnName, chunkAbs, isPublicResolver);
        }
        if (meta.bean.needsAsyncResolver) {
          registerInternalValue(meta.asyncResolverFnName, chunkAbs, isPublicResolver);
        }
      }
      for (const exposed of graph.exposedInterfaces) {
        if (chunk.beanIds.has(exposed.targetBeanId)) {
          const ident = this.naming.toIdentifierPart(exposed.interfaceName);
          registerInternalValue(exposed.asyncOnly ? `resolve${ident}Async` : `resolve${ident}`, chunkAbs, true);
        }
      }
      for (const spec of graph.exposedSpecializations as readonly ExposedContractSpecialization[]) {
        if (spec.resolverIdentifier !== undefined && chunk.beanIds.has(spec.targetBeanId)) {
          registerInternalValue(
            spec.asyncOnly ? `resolve${spec.resolverIdentifier}Async` : `resolve${spec.resolverIdentifier}`,
            chunkAbs,
            true
          );
        }
      }
    }

    for (const plannedSlice of plannedSlices) {
      const sliceAbs = path.join(outputDir, plannedSlice.relativePath);
      const { slice } = plannedSlice;
      const sliceSurface = sliceSurfaces.get(slice.name) as EmittedContainerSurface;
      registerSurfaceTypes(sliceSurface, sliceAbs, true);
      registerInternalValue(`create${slice.name}Scope`, sliceAbs, true);
      if (sliceSurface.hasObservers) {
        registerInternalValue(`register${slice.name}Observers`, sliceAbs, true);
      }
      if (sliceSurface.startupTasks.length > 0) {
        registerInternalValue(`register${slice.name}Startup`, sliceAbs, true);
      }
      if (!slice.hasEagerAsyncLifecycle || allowUnawaitedAsyncCreate) {
        registerInternalValue(`create${slice.name}Container`, sliceAbs, true);
      }
      registerInternalValue(`bootstrap${slice.name}Container`, sliceAbs, true);
    }

    return {
      externalPkgByTypeIdent,
      workspaceTypeByAlias,
      internalTypeFileByIdent,
      internalValueFileByIdent,
      publicTypes: [...internalTypeFileByIdent.keys()].sort(IDENTIFIER_COLLATOR.compare),
      publicValues: publicValues.sort(IDENTIFIER_COLLATOR.compare)
    };
  }

  private assembleGeneratedFile(params: {
    readonly fileAbsPath: string;
    readonly extSuffix: string;
    readonly bodyLines: readonly string[];
    readonly directValueBeans: readonly BeanSymbolNames[];
    readonly orderedBeans: readonly BeanSymbolNames[];
    readonly catalog: BundleSymbolCatalog;
    readonly extraReferencedIdents: readonly string[];
  }): string {
    const { fileAbsPath, extSuffix, bodyLines, directValueBeans, orderedBeans, catalog, extraReferencedIdents } =
      params;
    const fromDir = path.dirname(fileAbsPath);
    const referenced = new Set<string>([
      ...this.importPlanner.collectExternalReferences(bodyLines),
      ...extraReferencedIdents
    ]);

    const valueImportsByFile = new Map<string, Map<string, string>>();
    const typeImportsByFile = new Map<string, Map<string, string>>();
    const externalPkgTypeImports = new Map<string, Set<string>>();

    const addValueImport = (targetFile: string, exportedName: string, localAlias: string): void => {
      let map = valueImportsByFile.get(targetFile);
      if (map === undefined) {
        map = new Map<string, string>();
        valueImportsByFile.set(targetFile, map);
      }
      map.set(exportedName, localAlias);
    };

    const addTypeImport = (targetFile: string, exportedName: string, localAlias: string): void => {
      if (valueImportsByFile.get(targetFile)?.get(exportedName) === localAlias) {
        return;
      }
      let map = typeImportsByFile.get(targetFile);
      if (map === undefined) {
        map = new Map<string, string>();
        typeImportsByFile.set(targetFile, map);
      }
      map.set(exportedName, localAlias);
    };

    for (const meta of directValueBeans) {
      addValueImport(meta.bean.filePath, meta.importedRootExportName, meta.importedRootAlias);
    }

    const joinedBody = bodyLines.join('\n');
    if (joinedBody.includes('createNormalScopeProxy(')) {
      for (const entry of orderedBeans) {
        if (joinedBody.includes(`, ${entry.classImportAlias})`)) {
          addValueImport(entry.bean.filePath, entry.importedRootExportName, entry.importedRootAlias);
        }
      }
    }

    const runtimeTypes = RUNTIME_TYPE_SYMBOLS.filter(sym => referenced.has(sym));
    const runtimeValues = RUNTIME_VALUE_SYMBOLS.filter(sym => referenced.has(sym));

    for (const ident of referenced) {
      const internalValTarget = catalog.internalValueFileByIdent.get(ident);
      if (internalValTarget !== undefined) {
        addValueImport(internalValTarget, ident, ident);
        continue;
      }
      const internalTypeTarget = catalog.internalTypeFileByIdent.get(ident);
      if (internalTypeTarget !== undefined) {
        addTypeImport(internalTypeTarget, ident, ident);
        continue;
      }
      const extPkg = catalog.externalPkgByTypeIdent.get(ident);
      if (extPkg !== undefined) {
        let set = externalPkgTypeImports.get(extPkg);
        if (set === undefined) {
          set = new Set<string>();
          externalPkgTypeImports.set(extPkg, set);
        }
        set.add(ident);
        continue;
      }
      const wsCand = catalog.workspaceTypeByAlias.get(ident);
      if (wsCand !== undefined) {
        addTypeImport(wsCand.filePath, wsCand.exportedName, wsCand.localAlias);
      }
    }

    const headerLines: string[] = [];
    this.importPlanner.emitScopedHeaderImports(headerLines, {
      fromDir,
      extSuffix,
      runtimeTypes,
      runtimeValues,
      externalPkgTypeImports,
      typeImportsByFile,
      valueImportsByFile
    });

    return `${[...headerLines, '', ...bodyLines].join('\n').trimEnd()}\n`;
  }
}
