/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type CdiContract,
  CdiDeploymentError,
  type ConcreteConstructor,
  type Constructable,
  createContainerScope,
  type DiscoveryMode,
  type QualifierFilter,
  readContractMetadata,
  type StartupExecutionMode,
  type UnannotatedScope
} from '@sateen/cdi';
import {
  BeanGraphBuilder,
  type CdiExtension,
  type ExposedAbstractClassBinding,
  type ExternalDependencyConfig,
  normalizeRootPath,
  type OpenGenericClassInfo,
  type ParsedSourceFile,
  prepareSpiAndExtensions,
  type ResolvedBeanNode,
  resolveWithinBoundary,
  runValidationExtensions,
  type ServiceProviderDescriptor,
  type SymbolId,
  TsAstSourceParser,
  TypeCheckerFallbackResolver,
  type TypeResolutionMode,
  type ValidatedBeanGraph,
  WorkspaceModuleResolver
} from '@sateen/cdi/codegen';
import type ts from 'typescript';
import {
  type AmbientDeploymentMetadata,
  activateAmbientDeployment,
  type LayeredTestDeploymentBuilder,
  setupTestDeploymentBuilder,
  type TestDeploymentConfig,
  type TestDeploymentSetupHandle,
  type TestDeploymentSetupOptions,
  type TestLifecycleHooks
} from './ambient-test-deployment';
import { type ExpectedDeploymentFailure, expectDeploymentFailure } from './failure-expectation';
import { InMemoryGraphExecutor } from './graph-executor';
import type { ErasedGenericRuntimeToken, TestDeployment, TestDeploymentBuilder, TestDeploymentSlice } from './index';
import { type InterceptorSubclassFactory, RuntimeInterceptorSubclassFactory } from './interceptor-proxy-factory';
import { NodeRuntimeBeanLoader, type RuntimeBeanLoader } from './module-loader';
import { activateTestDeploymentRoot, buildTestDeploymentStartupWiring } from './startup-executor';
import {
  detectCallerTestFile,
  detectNearestProjectRoot,
  TestWorkspaceIndex,
  type WorkspaceIndexStrategy
} from './workspace-index';

type BoundExternalEntry = {
  readonly propertyName: string;
  readonly value: unknown;
  readonly typeName?: string;
  readonly qualifier?: QualifierFilter;
  readonly scope?: string;
};

/**
 * Default implementation of {@link TestDeploymentBuilder} executing validated CDI bean graphs in memory.
 */
export class DefaultTestDeploymentBuilder implements LayeredTestDeploymentBuilder {
  private readonly addedItems: Array<Constructable<unknown> | CdiContract<unknown>> = [];
  private readonly rootItems: Array<Constructable<unknown> | CdiContract<unknown>> = [];
  private readonly alternativeClasses = new Set<ConcreteConstructor>();
  private readonly alternativePriorities = new Map<ConcreteConstructor, number>();
  private readonly spiPackages: string[] = [];
  private readonly serviceProviders: ServiceProviderDescriptor[] = [];
  private readonly extensions: CdiExtension[] = [];
  private readonly externalValues = new Map<string, BoundExternalEntry>();
  private activeProfiles: readonly string[] = [];
  private discoveryMode: DiscoveryMode;
  private defaultUnannotatedScope: UnannotatedScope;
  private typeResolution: TypeResolutionMode;
  private startupMode: StartupExecutionMode;
  private readonly callerFile: string | undefined;
  private readonly rootDir: string;
  private readonly scanDirs: readonly string[];
  private readonly tsconfig: string | undefined;
  private readonly indexStrategy: WorkspaceIndexStrategy;
  private readonly loader: RuntimeBeanLoader;
  private readonly interceptorFactory: InterceptorSubclassFactory;
  private readonly defaultHooks: TestLifecycleHooks | undefined;

  /**
   * Creates a new {@link DefaultTestDeploymentBuilder} configured with `options` and the harness source directory used for caller stack filtering.
   *
   * @param options - Deployment root, scan directory, discovery, startup, and declarative binding configuration.
   * @param harnessDir - Canonical directory of the test harness package excluded during caller test-file inference.
   * @param defaultHooks - Optional default `beforeEach` / `afterEach` hooks bound when calling {@link setup}.
   */
  public constructor(options: TestDeploymentConfig, harnessDir: string, defaultHooks?: TestLifecycleHooks) {
    this.callerFile = options.callerFile ?? detectCallerTestFile(new Error().stack, harnessDir);
    this.rootDir =
      options.rootDir ?? (this.callerFile !== undefined ? detectNearestProjectRoot(this.callerFile) : process.cwd());
    this.scanDirs = options.scanDirs ?? ['src'];
    this.tsconfig = options.tsconfig;
    this.indexStrategy = options.indexStrategy ?? 'demand';
    this.discoveryMode = options.discoveryMode ?? 'all';
    this.defaultUnannotatedScope = options.defaultUnannotatedScope ?? 'dependent';
    this.typeResolution = options.typeResolution ?? 'hybrid';
    this.startupMode = options.startupMode ?? 'blocking';
    this.loader = options.loader ?? new NodeRuntimeBeanLoader();
    this.interceptorFactory = new RuntimeInterceptorSubclassFactory();
    this.defaultHooks = defaultHooks;
    this.applyConfig(options);
  }

  public clone(): LayeredTestDeploymentBuilder {
    const copy = new DefaultTestDeploymentBuilder(
      {
        callerFile: this.callerFile,
        rootDir: this.rootDir,
        scanDirs: [...this.scanDirs],
        tsconfig: this.tsconfig,
        indexStrategy: this.indexStrategy,
        discoveryMode: this.discoveryMode,
        defaultUnannotatedScope: this.defaultUnannotatedScope,
        typeResolution: this.typeResolution,
        startupMode: this.startupMode,
        loader: this.loader
      },
      HARNESS_SOURCE_DIR,
      this.defaultHooks
    );
    copy.addedItems.push(...this.addedItems);
    copy.rootItems.push(...this.rootItems);
    for (const alt of this.alternativeClasses) {
      copy.alternativeClasses.add(alt);
    }
    for (const [alt, priority] of this.alternativePriorities.entries()) {
      copy.alternativePriorities.set(alt, priority);
    }
    copy.spiPackages.push(...this.spiPackages);
    copy.serviceProviders.push(...this.serviceProviders);
    copy.extensions.push(...this.extensions);
    for (const [key, entry] of this.externalValues.entries()) {
      copy.externalValues.set(key, entry);
    }
    copy.activeProfiles = [...this.activeProfiles];
    return copy;
  }

  public applyConfig(config: TestDeploymentConfig, alternativePriority?: number): LayeredTestDeploymentBuilder {
    if (config.slices !== undefined) {
      this.apply(...config.slices);
    }
    if (config.classes !== undefined) {
      this.addClasses(...config.classes);
    }
    if (config.roots !== undefined) {
      this.addRoots(...config.roots);
    }
    if (config.alternatives !== undefined) {
      this.addAlternatives(...config.alternatives);
      if (alternativePriority !== undefined) {
        for (const ctor of config.alternatives) {
          this.alternativePriorities.set(ctor, alternativePriority);
        }
      }
    }
    if (config.spiPackages !== undefined) {
      this.addSpiPackages(...config.spiPackages);
    }
    if (config.serviceProviders !== undefined) {
      this.addServiceProviders(...config.serviceProviders);
    }
    if (config.extensions !== undefined) {
      this.addExtensions(...config.extensions);
    }
    if (config.externals !== undefined) {
      this.bindExternals(config.externals);
    }
    if (config.profiles !== undefined) {
      this.withProfiles(...config.profiles);
    }
    return this;
  }

  public mergeLayer(
    child: LayeredTestDeploymentBuilder,
    childAlternativePriority: number
  ): LayeredTestDeploymentBuilder {
    const merged = this.clone() as DefaultTestDeploymentBuilder;
    const childImpl = child as DefaultTestDeploymentBuilder;
    merged.addClasses(...childImpl.addedItems);
    merged.addRoots(...childImpl.rootItems);
    for (const alt of childImpl.alternativeClasses) {
      merged.addAlternatives(alt);
      merged.alternativePriorities.set(alt, childImpl.alternativePriorities.get(alt) ?? childAlternativePriority);
    }
    merged.addSpiPackages(...childImpl.spiPackages);
    merged.addServiceProviders(...childImpl.serviceProviders);
    merged.addExtensions(...childImpl.extensions);
    for (const [key, entry] of childImpl.externalValues.entries()) {
      merged.externalValues.set(key, entry);
    }
    if (childImpl.activeProfiles.length > 0) {
      merged.activeProfiles = [...new Set([...merged.activeProfiles, ...childImpl.activeProfiles])];
    }
    return merged;
  }

  public extend(configOrSlice: TestDeploymentConfig | TestDeploymentSlice): TestDeploymentBuilder {
    const cloned = this.clone();
    if (typeof configOrSlice === 'function') {
      return cloned.apply(configOrSlice);
    }
    return cloned.applyConfig(configOrSlice, 1100);
  }

  public setup(options?: TestDeploymentSetupOptions): TestDeploymentSetupHandle {
    return setupTestDeploymentBuilder(this, options, this.defaultHooks);
  }

  public apply(...slices: readonly TestDeploymentSlice[]): TestDeploymentBuilder {
    for (const slice of slices) {
      slice(this);
    }
    return this;
  }

  public addClasses(...items: readonly (Constructable<unknown> | CdiContract<unknown>)[]): TestDeploymentBuilder {
    for (const item of items) {
      if (!this.addedItems.includes(item)) {
        this.addedItems.push(item);
      }
    }
    return this;
  }

  public addRoots(...items: readonly (Constructable<unknown> | CdiContract<unknown>)[]): TestDeploymentBuilder {
    this.addClasses(...items);
    for (const item of items) {
      if (!this.rootItems.includes(item)) {
        this.rootItems.push(item);
      }
    }
    return this;
  }

  public addAlternatives(...classes: readonly ConcreteConstructor[]): TestDeploymentBuilder {
    for (const ctor of classes) {
      this.addClasses(ctor);
      this.alternativeClasses.add(ctor);
    }
    return this;
  }

  public addSpiPackages(...packagesOrPaths: readonly string[]): TestDeploymentBuilder {
    for (const entry of packagesOrPaths) {
      if (!this.spiPackages.includes(entry)) {
        this.spiPackages.push(entry);
      }
    }
    return this;
  }

  public addServiceProviders(...descriptors: readonly ServiceProviderDescriptor[]): TestDeploymentBuilder {
    for (const descriptor of descriptors) {
      this.serviceProviders.push(descriptor);
    }
    return this;
  }

  public addExtensions(...extensions: readonly CdiExtension[]): TestDeploymentBuilder {
    for (const extension of extensions) {
      this.extensions.push(extension);
    }
    return this;
  }

  public bindExternal(
    propertyName: string,
    value: unknown,
    options?: { readonly typeName?: string; readonly qualifier?: QualifierFilter; readonly scope?: string }
  ): TestDeploymentBuilder {
    const slotKey = `${options?.scope ?? ''}::${propertyName}`;
    this.externalValues.set(slotKey, {
      propertyName,
      value,
      typeName: options?.typeName,
      qualifier: options?.qualifier,
      scope: options?.scope
    });
    return this;
  }

  public bindExternals(values: Readonly<Record<string, unknown>>): TestDeploymentBuilder {
    for (const [key, val] of Object.entries(values)) {
      this.externalValues.set(`::${key}`, { propertyName: key, value: val });
    }
    return this;
  }

  public withProfiles(...profiles: readonly string[]): TestDeploymentBuilder {
    this.activeProfiles = profiles;
    return this;
  }

  public withDiscoveryMode(mode: DiscoveryMode): TestDeploymentBuilder {
    this.discoveryMode = mode;
    return this;
  }

  public withDefaultUnannotatedScope(scope: UnannotatedScope): TestDeploymentBuilder {
    this.defaultUnannotatedScope = scope;
    return this;
  }

  public withTypeResolution(mode: TypeResolutionMode): TestDeploymentBuilder {
    this.typeResolution = mode;
    return this;
  }

  public withStartupMode(mode: StartupExecutionMode): TestDeploymentBuilder {
    this.startupMode = mode;
    return this;
  }

  public allowUnusedBindings(): TestDeploymentBuilder {
    return this;
  }

  public validate(): ValidatedBeanGraph {
    return this.compileDeployment().graph;
  }

  public expectFailure(expected: ExpectedDeploymentFailure): Promise<CdiDeploymentError> {
    return expectDeploymentFailure(() => this.boot(), expected);
  }

  public boot(): Promise<TestDeployment> {
    return this.bootWithMetadata();
  }

  public async bootWithMetadata(meta?: AmbientDeploymentMetadata): Promise<TestDeployment> {
    const { graph, ctorByBaseSymbolId, spiPackageDirs } = this.compileDeployment();

    const runtimeTokenSet = new Set<Constructable<unknown> | CdiContract<unknown>>();
    for (const beanNode of graph.beans.values()) {
      if (
        beanNode.lazy ||
        beanNode.asyncOnly ||
        beanNode.producer !== undefined ||
        beanNode.assistedFactory?.kind === 'interface'
      ) {
        continue;
      }
      let ctor = ctorByBaseSymbolId.get(beanNode.baseSymbolId);
      if (ctor === undefined) {
        ctor = await this.loader.loadBeanConstructor(beanNode, this.rootDir, spiPackageDirs);
        ctorByBaseSymbolId.set(beanNode.baseSymbolId, ctor);
      }
      if (
        !beanNode.decorator &&
        beanNode.assistedTarget !== true &&
        beanNode.specializationSuffix === undefined &&
        beanNode.exposedTypeIds.includes(beanNode.id)
      ) {
        runtimeTokenSet.add(ctor);
      }
    }

    for (const exposed of graph.exposedInterfaces) {
      if (exposed.hasContractToken === true && !exposed.asyncOnly) {
        const contractToken = await this.loader.loadExportedSymbol(
          exposed.filePath,
          exposed.interfaceName,
          this.rootDir,
          spiPackageDirs
        );
        runtimeTokenSet.add(contractToken as CdiContract<unknown>);
      }
    }

    for (const abs of graph.exposedAbstractClasses as readonly ExposedAbstractClassBinding[]) {
      if (!abs.asyncOnly) {
        const abstractCtor = await this.loader.loadExportedSymbol(
          abs.filePath,
          abs.className,
          this.rootDir,
          spiPackageDirs
        );
        runtimeTokenSet.add(abstractCtor as Constructable<unknown>);
      }
    }

    const externalsPayload: Record<string, unknown> = {};
    for (const slot of graph.externals) {
      const bound = this.externalValues.get(`::${slot.propertyName}`);
      if (bound === undefined) {
        const needed =
          slot.optional !== true &&
          [...graph.beans.values()].some(bean =>
            [
              ...bean.dependencies,
              ...bean.memberDependencies.map(m => m.dependency),
              ...bean.observers.flatMap(o => o.extraDependencies),
              ...(bean.disposer !== undefined ? bean.disposer.extraDependencies : [])
            ].some(
              dep =>
                dep.kind === 'external' && dep.externalScope === undefined && dep.externalProperty === slot.propertyName
            )
          );
        if (needed) {
          throw new CdiDeploymentError(
            'MISSING_BINDING',
            `Missing external value '${slot.propertyName}' in TestDeployment. Call .bindExternal('${slot.propertyName}', ...).`
          );
        }
      } else {
        externalsPayload[slot.propertyName] = bound.value;
      }
    }

    const defaultScopedExternals = new Map<string, Record<string, unknown>>();
    for (const entry of this.externalValues.values()) {
      if (entry.scope !== undefined) {
        let mapObj = defaultScopedExternals.get(entry.scope);
        if (mapObj === undefined) {
          mapObj = {};
          defaultScopedExternals.set(entry.scope, mapObj);
        }
        mapObj[entry.propertyName] = entry.value;
      }
    }

    const erasedGenericTokens: ErasedGenericRuntimeToken[] = [];
    for (const openCls of graph.openGenericClasses as readonly OpenGenericClassInfo[]) {
      const openCtor = ctorByBaseSymbolId.get(openCls.baseSymbolId);
      if (openCtor !== undefined) {
        erasedGenericTokens.push({
          token: openCtor,
          name: openCls.className,
          typeParameters: openCls.typeParameters
        });
      }
    }

    const rootScope = createContainerScope(externalsPayload);
    const runtime = new InMemoryGraphExecutor(
      graph,
      ctorByBaseSymbolId,
      this.rootDir,
      spiPackageDirs,
      this.loader,
      this.interceptorFactory,
      [...runtimeTokenSet],
      defaultScopedExternals,
      erasedGenericTokens
    );
    runtime.registerObservers(rootScope);
    const deployment = runtime.createDeploymentHandle(rootScope);
    const { startupBeanIds, coordinator } = buildTestDeploymentStartupWiring(runtime);

    for (const beanId of graph.topologicalOrder) {
      const bean = graph.beans.get(beanId) as ResolvedBeanNode;
      if (
        !(bean.decorator || bean.lazy || bean.asyncOnly || startupBeanIds.has(beanId)) &&
        bean.scope === 'singleton'
      ) {
        runtime.resolveBean(beanId, rootScope);
      }
    }

    await rootScope.init();
    if (coordinator !== undefined) {
      await coordinator.attachToScope(rootScope, { mode: this.startupMode });
    }
    if (this.rootItems.length > 0) {
      for (const rootItem of this.rootItems) {
        await activateTestDeploymentRoot(runtime, deployment, rootItem);
      }
      await rootScope.init();
    }
    return activateAmbientDeployment(deployment, meta);
  }

  private compileDeployment(): {
    readonly graph: ValidatedBeanGraph;
    readonly ctorByBaseSymbolId: Map<SymbolId, ConcreteConstructor>;
    readonly spiPackageDirs: ReadonlyMap<string, string>;
  } {
    const index = TestWorkspaceIndex.forWorkspace(this.rootDir, this.scanDirs, {
      tsconfig: this.tsconfig,
      indexStrategy: this.indexStrategy
    });

    const seedFiles: string[] = [];
    if (this.callerFile !== undefined && index.isWithinWorkspace(this.callerFile)) {
      seedFiles.push(this.callerFile);
    }
    if (seedFiles.length > 0) {
      index.crawlFromSeeds(seedFiles);
    }

    const allowedClassIds = new Set<SymbolId>();
    const forcedAlternativeIds = new Set<SymbolId>();
    const forcedAlternativePriorities = new Map<SymbolId, number>();
    const ctorByBaseSymbolId = new Map<SymbolId, ConcreteConstructor>();
    const relevantFilesMap = new Map<string, ParsedSourceFile>();

    for (const item of this.addedItems) {
      const contractMeta = readContractMetadata(item);
      if (contractMeta !== undefined) {
        const ifaceSymbolId = index.locateInterfaceSymbolId(contractMeta.contractName, this.callerFile);
        if (ifaceSymbolId === undefined) {
          throw new CdiDeploymentError(
            'MISSING_BINDING',
            `TestDeployment could not locate TypeScript source declaration for contract '${contractMeta.contractName}'. Ensure scanDirs includes its directory.`
          );
        }
        allowedClassIds.add(ifaceSymbolId);
        seedFiles.push(ifaceSymbolId.slice(0, ifaceSymbolId.indexOf('#')));
        continue;
      }
      const ctor = item as ConcreteConstructor;
      const symbolId =
        index.locateClassSymbolId(ctor.name, this.callerFile) ??
        (ctor.name.startsWith('_') ? index.locateClassSymbolId(ctor.name.slice(1), this.callerFile) : undefined);
      if (symbolId === undefined) {
        throw new CdiDeploymentError(
          'MISSING_BINDING',
          `TestDeployment could not locate TypeScript source declaration for class '${ctor.name}'. Ensure scanDirs includes its directory.`
        );
      }
      allowedClassIds.add(symbolId);
      ctorByBaseSymbolId.set(symbolId, ctor);
      if (this.alternativeClasses.has(ctor)) {
        forcedAlternativeIds.add(symbolId);
        const layerPriority = this.alternativePriorities.get(ctor);
        if (layerPriority !== undefined) {
          forcedAlternativePriorities.set(symbolId, layerPriority);
        }
      }
      const filePart = symbolId.slice(0, symbolId.indexOf('#'));
      seedFiles.push(filePart);
    }

    for (const crawled of index.crawlFromSeeds(seedFiles)) {
      relevantFilesMap.set(crawled.filePath, crawled);
    }

    for (const parsed of index.getAllIndexedFiles()) {
      if (
        parsed.externals.length > 0 ||
        parsed.typeOnlyDeclarations.size > 0 ||
        parsed.boundInterceptorFactories.size > 0 ||
        parsed.boundQualifierFactories.size > 0 ||
        parsed.boundScopeFactories.size > 0 ||
        parsed.stereotypes.size > 0
      ) {
        relevantFilesMap.set(parsed.filePath, parsed);
      }
    }

    const programmaticExternals: ExternalDependencyConfig[] = [];
    for (const entry of this.externalValues.values()) {
      if (entry.typeName !== undefined) {
        programmaticExternals.push({
          name: entry.propertyName,
          typeName: entry.typeName,
          qualifier: entry.qualifier,
          scope: entry.scope
        });
      }
    }

    const hasSpiOrExtensions =
      this.spiPackages.length > 0 || this.serviceProviders.length > 0 || this.extensions.length > 0;

    let activeResolver = index.resolver;
    let activeFiles: readonly ParsedSourceFile[] = [...relevantFilesMap.values()];
    let effectiveExternals: readonly ExternalDependencyConfig[] = programmaticExternals;
    let spiPackageDirs: ReadonlyMap<string, string> = new Map();

    if (hasSpiOrExtensions) {
      const normalizedRoot = normalizeRootPath(this.rootDir);
      const resolvedScans = this.scanDirs.map(dir => resolveWithinBoundary(normalizedRoot, dir, [normalizedRoot]));
      const parser = new TsAstSourceParser();
      activeResolver = new WorkspaceModuleResolver(normalizedRoot, parser, this.tsconfig, resolvedScans);
      for (const file of index.getAllIndexedFiles()) {
        activeResolver.registerParsedFile(file);
      }
      for (const file of relevantFilesMap.values()) {
        activeResolver.registerParsedFile(file);
      }
      const prepared = prepareSpiAndExtensions({
        rootDir: normalizedRoot,
        resolver: activeResolver,
        parser,
        initialParsedFiles: [...relevantFilesMap.values()],
        spiPackages: this.spiPackages,
        autoDiscoverPackages: false,
        loadServicesJson: false,
        services: this.serviceProviders,
        externals: programmaticExternals,
        extensions: this.extensions
      });
      activeFiles = prepared.parsedFiles;
      effectiveExternals = prepared.externals;
      spiPackageDirs = prepared.spiPackageDirs;
      for (const injectedId of prepared.injectedSymbolIds) {
        allowedClassIds.add(injectedId);
      }
    }

    let resolveTypeProgram: (() => ts.Program | undefined) | undefined;
    if (this.typeResolution !== 'syntactic') {
      const normalizedRoot = normalizeRootPath(this.rootDir);
      const resolvedScans = this.scanDirs.map(dir => resolveWithinBoundary(normalizedRoot, dir, [normalizedRoot]));
      const extraAllowedDirs = this.callerFile !== undefined ? [path.dirname(this.callerFile)] : [];
      const isolatedResolver = new WorkspaceModuleResolver(normalizedRoot, new TsAstSourceParser(), this.tsconfig, [
        ...resolvedScans,
        ...extraAllowedDirs
      ]);
      for (const file of index.getAllIndexedFiles()) {
        isolatedResolver.registerParsedFile(file);
      }
      for (const file of activeFiles) {
        isolatedResolver.registerParsedFile(file);
      }
      const fallback = new TypeCheckerFallbackResolver();
      const resolved = fallback.resolveIfNeeded(activeFiles, isolatedResolver, {
        rootDir: normalizedRoot,
        tsconfigPath: this.tsconfig,
        mode: this.typeResolution,
        relevantClassIds: allowedClassIds
      });
      if (resolved.typeCheckerUsed) {
        activeResolver = isolatedResolver;
        activeFiles = resolved.files;
      }
      resolveTypeProgram = () =>
        fallback.getOrCreateProgram(activeFiles, {
          rootDir: normalizedRoot,
          tsconfigPath: this.tsconfig,
          relevantClassIds: allowedClassIds
        });
    }

    const builder = new BeanGraphBuilder(activeResolver);
    const graph = builder.build(activeFiles, {
      discoveryMode: this.discoveryMode,
      defaultUnannotatedScope: this.defaultUnannotatedScope,
      allowedClasses: allowedClassIds,
      forcedAlternatives: forcedAlternativeIds,
      forcedAlternativePriorities: forcedAlternativePriorities.size > 0 ? forcedAlternativePriorities : undefined,
      programmaticExternals: effectiveExternals,
      profiles: this.activeProfiles,
      resolveTypeProgram
    });

    runValidationExtensions(graph, this.extensions);

    return { graph, ctorByBaseSymbolId, spiPackageDirs };
  }
}

export const HARNESS_SOURCE_DIR = path.dirname(fileURLToPath(import.meta.url));
