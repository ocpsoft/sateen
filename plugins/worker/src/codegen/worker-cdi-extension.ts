/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  BeanGraphBuilder,
  type CdiExtension,
  type CdiPluginConfigs,
  DEFAULT_CONTAINER_OUTPUT,
  type DiscoveryContext,
  type EnhancementContext,
  type ImportExtensionMode,
  normalizeRootPath,
  type ParsedSourceFile,
  type ResolvedBeanNode,
  type ResolvedConstructorDep,
  resolveWithinBoundary,
  type SymbolId,
  TreeShakableCodeEmitter,
  TsAstSourceParser,
  TypeCheckerFallbackResolver,
  type ValidationContext,
  WorkspaceModuleResolver
} from '@sateen/cdi/codegen';
import type { RemoteWorkerMode } from '../decorators';
import {
  detectEffectiveWorkerModuleFormat,
  FORBIDDEN_DTO_WRAPPER_TYPES,
  scanWorkspaceWorkerAsts
} from './worker-ast-scanner';
import type {
  CdiWorkerPluginConfig,
  RemoteWorkerAstRecord,
  ScannedWorkspaceWorkerMetadata,
  WorkerCdiExtensionOptions,
  WorkerModuleFormat
} from './worker-codegen-models';
import {
  buildClientServiceDescriptors,
  composeWorkerEntrypointSource,
  formatRelativeWorkerImport,
  synthesizeClientStubModule
} from './worker-source-synthesizer';

export type { CdiWorkerPluginConfig, WorkerCdiExtensionOptions, WorkerModuleFormat };

function resolveExtSuffix(mode: ImportExtensionMode | undefined, prefersJs: boolean | undefined): string {
  if (mode === '.js') {
    return '.js';
  }
  if (mode === '.ts') {
    return '.ts';
  }
  if (mode === 'none') {
    return '';
  }
  return prefersJs === true ? '.js' : '';
}

function collectOutgoingTargetBeanIds(node: ResolvedBeanNode): readonly SymbolId[] {
  const targets: SymbolId[] = [];
  if (node.producer !== undefined) {
    targets.push(node.producer.hostBeanId);
  }
  for (const interceptor of node.interceptors) {
    targets.push(interceptor.interceptorBeanId);
  }
  const allDeps: readonly ResolvedConstructorDep[] = [
    ...node.dependencies,
    ...node.memberDependencies.map(m => m.dependency),
    ...node.observers.flatMap(o => o.extraDependencies),
    ...(node.disposer !== undefined ? node.disposer.extraDependencies : [])
  ];
  for (const dep of allDeps) {
    if (dep.kind === 'bean') {
      targets.push(dep.beanId, ...dep.decoratorChainIds);
    } else if (dep.kind === 'collection') {
      for (const item of dep.itemBeans) {
        targets.push(item.beanId, ...item.decoratorChainIds);
      }
    } else if (dep.kind === 'map') {
      for (const entry of dep.entries) {
        targets.push(entry.beanId, ...entry.decoratorChainIds);
      }
    }
  }
  return targets;
}

function writeFileIfChanged(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8') === content) {
    return;
  }
  fs.writeFileSync(filePath, content, 'utf8');
}

/**
 * Single-pass CDI build-compatible extension (`@sateen/plugin-worker/codegen`) that:
 * 1. Validates `@SerializableBean` value purity (`NON_SERIALIZABLE_WORKER_BEAN`).
 * 2. Vetoes `@RemoteWorker` beans and worker-exclusive collaborators from the main-thread container.
 * 3. Emits isolated `cdi-<slice>.worker.gen.ts` host entrypoints and `cdi-container.worker-client.gen.ts` proxy stubs.
 */
export class WorkerCdiExtension implements CdiExtension {
  public readonly name = '@sateen/plugin-worker/codegen';
  private readonly options: WorkerCdiExtensionOptions;
  private cachedScan: ScannedWorkspaceWorkerMetadata | undefined;
  private mainThreadVetoSymbols = new Set<SymbolId>();

  /**
   * Creates a `@RemoteWorker` buildgen and validation extension.
   *
   * @param options - Optional root/output overrides, module format, and enablement flags.
   */
  public constructor(options: WorkerCdiExtensionOptions = {}) {
    this.options = options;
  }

  private resolveRootAndOutputPaths(context: { readonly rootDir?: string; readonly outputPath?: string }): {
    readonly rootDir: string;
    readonly outputPath: string;
  } {
    const rootDir = normalizeRootPath(this.options.rootDir ?? context.rootDir ?? process.cwd());
    const outputPath = resolveWithinBoundary(
      rootDir,
      this.options.outputPath ?? context.outputPath ?? DEFAULT_CONTAINER_OUTPUT,
      [rootDir]
    );
    return { rootDir, outputPath };
  }

  public discovery(context: DiscoveryContext): void {
    if (!this.isEnabled(context.plugins)) {
      return;
    }

    const { rootDir, outputPath } = this.resolveRootAndOutputPaths(context);
    const readOnly = this.options.readOnlyCheck === true || context.readOnlyCheck === true;
    const extSuffix = resolveExtSuffix(context.importExtension, context.prefersJsExtension);

    const scan = scanWorkspaceWorkerAsts(rootDir, outputPath, { fileOverlays: context.fileOverlays });
    this.cachedScan = scan;
    this.mainThreadVetoSymbols = new Set<SymbolId>();

    for (const dto of scan.serializableBeans) {
      this.mainThreadVetoSymbols.add(`${dto.filePath}#${dto.className}`);
    }

    if (scan.remoteWorkers.length === 0) {
      return;
    }

    for (const rw of scan.remoteWorkers) {
      this.mainThreadVetoSymbols.add(`${rw.filePath}#${rw.className}`);
    }

    const outputDir = path.dirname(outputPath);
    const workerClientPath = path.join(outputDir, 'cdi-container.worker-client.gen.ts');

    this.computeSlicesAndMaybeEmitWorkers(scan, {
      rootDir,
      outputDir,
      extSuffix,
      readOnly,
      fileOverlays: context.fileOverlays
    });

    if (!readOnly) {
      const moduleFormat = detectEffectiveWorkerModuleFormat(
        rootDir,
        this.options.moduleFormat ?? context.plugins?.worker?.moduleFormat
      );
      const clientCode = synthesizeClientStubModule(scan, { outputDir, extSuffix, moduleFormat });
      writeFileIfChanged(workerClientPath, clientCode);
    }

    const useOnDiskClient = !readOnly || fs.existsSync(workerClientPath);
    const clientFromRoot = useOnDiskClient
      ? `./${path.relative(rootDir, workerClientPath.replace(/\.ts$/u, '')).split(path.sep).join('/')}`
      : '@sateen/plugin-worker/__virtual_worker_client_stubs__';

    for (const descriptor of buildClientServiceDescriptors(scan, { rootDir, clientFromRoot })) {
      context.registerServiceProvider(descriptor);
    }
  }

  public enhancement(context: EnhancementContext): void {
    if (this.mainThreadVetoSymbols.size === 0) {
      return;
    }
    for (const bean of context.getBeans()) {
      const symbolId: SymbolId = `${bean.filePath}#${bean.className}`;
      if (this.mainThreadVetoSymbols.has(symbolId)) {
        bean.veto();
      }
    }
  }

  public validation(context: ValidationContext): void {
    if (!this.isEnabled(context.plugins)) {
      return;
    }

    const scan =
      this.cachedScan ??
      (() => {
        const { rootDir, outputPath } = this.resolveRootAndOutputPaths(context);
        return scanWorkspaceWorkerAsts(rootDir, outputPath, { fileOverlays: context.fileOverlays });
      })();

    const cdiTypeNames = new Set<string>();
    for (const bean of context.graph.beans.values()) {
      cdiTypeNames.add(bean.className);
    }
    for (const exposed of context.graph.exposedInterfaces) {
      cdiTypeNames.add(exposed.interfaceName);
    }
    for (const ext of context.graph.externals) {
      cdiTypeNames.add(ext.typeName);
    }

    for (const dto of scan.serializableBeans) {
      if (dto.forbiddenClassDecorators.length > 0) {
        context.addDeploymentError(
          `@SerializableBean '${dto.className}' cannot be combined with stateful CDI bean decorator(s) (${dto.forbiddenClassDecorators.map(d => `@${d}`).join(', ')}). Value beans must remain pure serializable DTOs.`,
          {
            code: 'NON_SERIALIZABLE_WORKER_BEAN',
            location: dto.classSpan
          }
        );
        continue;
      }

      const firstForbiddenMember = dto.forbiddenMemberDescriptions[0];
      if (firstForbiddenMember !== undefined) {
        context.addDeploymentError(
          `@SerializableBean '${dto.className}' declares ${firstForbiddenMember.description}, which cannot be serialized across worker boundaries.`,
          {
            code: 'NON_SERIALIZABLE_WORKER_BEAN',
            location: firstForbiddenMember.span,
            relatedLocations: [dto.classSpan]
          }
        );
        continue;
      }

      for (const param of dto.constructorParams) {
        if (
          param.hasDiDecorator ||
          FORBIDDEN_DTO_WRAPPER_TYPES.has(param.rawTypeName) ||
          cdiTypeNames.has(param.rawTypeName)
        ) {
          context.addDeploymentError(
            `@SerializableBean '${dto.className}' injects stateful CDI service '${param.rawTypeName}' via constructor parameter '${param.paramName}'. Only pure value fields may appear on @SerializableBean classes.`,
            {
              code: 'NON_SERIALIZABLE_WORKER_BEAN',
              location: param.span,
              relatedLocations: [dto.classSpan]
            }
          );
          break;
        }
      }
    }
  }

  private isEnabled(plugins?: Readonly<CdiPluginConfigs> & Readonly<Record<string, unknown>>): boolean {
    if (this.options.enabled !== undefined) {
      return this.options.enabled;
    }
    if (plugins?.worker?.enabled !== undefined) {
      return plugins.worker.enabled;
    }
    return true;
  }

  private computeSlicesAndMaybeEmitWorkers(
    scan: ScannedWorkspaceWorkerMetadata,
    options: {
      readonly rootDir: string;
      readonly outputDir: string;
      readonly extSuffix: string;
      readonly readOnly: boolean;
      readonly fileOverlays?: ReadonlyMap<string, string>;
    }
  ): void {
    const { rootDir, outputDir, extSuffix, readOnly, fileOverlays } = options;
    const srcDir = path.join(rootDir, 'src');
    const parser = new TsAstSourceParser();
    const cleanMap = new Map<string, ParsedSourceFile>();
    const parsedList: ParsedSourceFile[] = [];

    const dtoIdSet = new Set<string>(scan.serializableBeans.map(d => `${d.filePath}#${d.className}`));
    const workerModeById = new Map<string, RemoteWorkerMode>();
    for (const rw of scan.remoteWorkers) {
      workerModeById.set(`${rw.filePath}#${rw.className}`, rw.mode);
    }

    for (const [fp, text] of scan.sourceFiles.entries()) {
      const rawParsed = parser.parseFile(fp, text);
      const nextScopes = new Map(rawParsed.boundScopeFactories);
      nextScopes.set('WorkerSessionScoped', 'worker-session');

      const adjustedClasses = rawParsed.classes.map(cls => {
        const clsId = `${fp}#${cls.name}`;
        if (dtoIdSet.has(clsId)) {
          return { ...cls, vetoed: true };
        }
        const workerMode = workerModeById.get(clsId);
        if (workerMode !== undefined) {
          return {
            ...cls,
            annotated: true,
            explicitScope: workerMode === 'stateful' ? 'worker-session' : 'singleton'
          };
        }
        return cls;
      });

      const updated: ParsedSourceFile = {
        ...rawParsed,
        boundScopeFactories: nextScopes,
        classes: adjustedClasses
      };
      cleanMap.set(fp, updated);
      parsedList.push(updated);
    }

    const resolver = new WorkspaceModuleResolver(rootDir, parser, undefined, [srcDir]);
    resolver.resetSnapshot(cleanMap);

    const typeChecker = new TypeCheckerFallbackResolver();
    const resolved = typeChecker.resolveIfNeeded(parsedList, resolver, {
      rootDir,
      mode: 'hybrid',
      fileOverlays
    });

    const filesForAnalysis = [...resolved.files];
    if (scan.sessionFactoriesByPort.size > 0) {
      const virtualPath = 'pkg://@sateen/plugin-worker/__slice_analysis_stubs__';
      const virtualImports = new Map<string, { localName: string; importedName: string; moduleSpecifier: string }>();
      const virtualClasses = [];
      let idx = 0;
      for (const factories of scan.sessionFactoriesByPort.values()) {
        for (const fac of factories) {
          const stubName = `VirtualSessionFactoryAnalysisStub${idx++}`;
          virtualImports.set(fac.interfaceName, {
            localName: fac.interfaceName,
            importedName: fac.interfaceName,
            moduleSpecifier: formatRelativeWorkerImport(rootDir, fac.filePath, '')
          });
          virtualClasses.push({
            name: stubName,
            filePath: virtualPath,
            exported: true,
            isAbstract: false,
            typeParameters: [],
            explicitScope: 'singleton',
            annotated: true,
            primary: false,
            alternative: false,
            priority: 0,
            hasExplicitPriority: false,
            decorator: false,
            containerRoots: [],
            lazy: false,
            vetoed: false,
            specializes: false,
            customClassDecorators: [],
            classInterceptors: [],
            supertypes: [parser.parseTypeExpressionText(fac.interfaceName)],
            hasExplicitConstructor: false,
            constructorParams: [],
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
          });
        }
      }

      const virtualFile: ParsedSourceFile = {
        filePath: virtualPath,
        imports: virtualImports,
        localDeclarations: new Set(virtualClasses.map(c => c.name)),
        localExports: new Set(virtualClasses.map(c => c.name)),
        localExportAliases: new Map(),
        typeOnlyDeclarations: new Set(),
        nonTrivialTypeAliases: new Set(),
        interfaces: new Map(),
        interfaceSupertypes: new Map(),
        reExports: [],
        classes: virtualClasses,
        externals: [],
        externalsInterfaces: [],
        boundInterceptorFactories: new Map(),
        boundQualifierFactories: new Map(),
        boundScopeFactories: new Map(),
        proxiedScopes: new Set(),
        scopeParents: new Map(),
        stereotypes: new Map(),
        contractTokens: new Map()
      };
      resolver.registerParsedFile(virtualFile);
      filesForAnalysis.push(virtualFile);
    }

    const workersBySlice = new Map<string, RemoteWorkerAstRecord[]>();
    for (const rw of scan.remoteWorkers) {
      let group = workersBySlice.get(rw.sliceName);
      if (group === undefined) {
        group = [];
        workersBySlice.set(rw.sliceName, group);
      }
      group.push(rw);
    }

    const entrypointsConfig: Record<string, readonly string[]> = {};
    const sliceMetaByPrefix = new Map<
      string,
      { readonly slug: string; readonly group: readonly RemoteWorkerAstRecord[] }
    >();
    let sliceSeq = 1;
    for (const [slug, group] of workersBySlice.entries()) {
      const slicePrefix = `WorkerSlice${sliceSeq++}`;
      sliceMetaByPrefix.set(slicePrefix, { slug, group });
      entrypointsConfig[slicePrefix] = group.map(w => w.className);
    }

    const graphBuilder = new BeanGraphBuilder(resolver);
    const analysisGraph = graphBuilder.build(filesForAnalysis, {
      entrypoints: entrypointsConfig
    });

    const allWorkerSliceBeanIds = new Set<SymbolId>();
    const remoteWorkerRootIds = new Set<SymbolId>(scan.remoteWorkers.map(w => `${w.filePath}#${w.className}`));

    for (const slice of analysisGraph.slices) {
      for (const beanId of slice.beanIds) {
        allWorkerSliceBeanIds.add(beanId);
      }
    }

    const sharedMainReachable = new Set<SymbolId>();
    const queue: SymbolId[] = [];
    for (const [beanId] of analysisGraph.beans.entries()) {
      if (!allWorkerSliceBeanIds.has(beanId)) {
        queue.push(beanId);
      }
    }
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const node = analysisGraph.beans.get(queue[cursor]);
      if (node !== undefined) {
        for (const edgeTarget of collectOutgoingTargetBeanIds(node)) {
          if (!(remoteWorkerRootIds.has(edgeTarget) || sharedMainReachable.has(edgeTarget))) {
            sharedMainReachable.add(edgeTarget);
            queue.push(edgeTarget);
          }
        }
      }
    }

    for (const workerBeanId of allWorkerSliceBeanIds) {
      if (!sharedMainReachable.has(workerBeanId)) {
        this.mainThreadVetoSymbols.add(workerBeanId);
      }
    }

    if (readOnly) {
      return;
    }

    const emitter = new TreeShakableCodeEmitter();
    const emitExtMode: ImportExtensionMode = extSuffix === '.js' ? '.js' : extSuffix === '.ts' ? '.ts' : 'none';
    for (const slice of analysisGraph.slices) {
      const sliceMeta = sliceMetaByPrefix.get(slice.name) as {
        readonly slug: string;
        readonly group: readonly RemoteWorkerAstRecord[];
      };
      const workerGenPath = path.join(outputDir, `cdi-${sliceMeta.slug}.worker.gen.ts`);
      const isolatedGraph = graphBuilder.build(resolved.files, {
        allowedClasses: new Set(slice.beanIds)
      });

      const baseContainerCode = emitter.emit(isolatedGraph, {
        outputFilePath: workerGenPath,
        containerPrefix: 'WorkerSlice',
        importExtension: emitExtMode
      });

      const workerModuleCode = composeWorkerEntrypointSource(baseContainerCode, {
        outputDir,
        extSuffix,
        sliceWorkers: sliceMeta.group,
        serializableBeans: scan.serializableBeans
      });
      writeFileIfChanged(workerGenPath, workerModuleCode);
    }
  }
}

/**
 * Factory helper creating a {@link WorkerCdiExtension} instance.
 *
 * @param options - Optional extension configuration.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createWorkerCdiExtension(options?: WorkerCdiExtensionOptions): WorkerCdiExtension {
  return new WorkerCdiExtension(options);
}

/**
 * Auto-discovery hook invoked by `@sateen/cdi` when `"cdiExtension"` is declared in `@sateen/plugin-worker/package.json`.
 *
 * @param context - Compiler discovery context forwarded by `ExtensionPipelineRunner`.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createAutoDiscoveredCdiExtension(context: {
  readonly rootDir: string;
  readonly outputPath?: string;
  readonly readOnlyCheck?: boolean;
  readonly plugins?: Readonly<CdiPluginConfigs> & Readonly<Record<string, unknown>>;
}): CdiExtension {
  return new WorkerCdiExtension({
    enabled: context.plugins?.worker?.enabled,
    moduleFormat: context.plugins?.worker?.moduleFormat,
    rootDir: context.rootDir,
    outputPath: context.outputPath,
    readOnlyCheck: context.readOnlyCheck
  });
}
