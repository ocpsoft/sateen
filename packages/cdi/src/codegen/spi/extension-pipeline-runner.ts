/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { CdiDeploymentError, type CdiDeploymentErrorCode, type CdiDiagnosticLocation } from '../../errors';
import { normalizeQualifierFilter } from '../../runtime/qualifier-utils';
import type { BeanScope, MapKeyValue } from '../../types';
import { WorkspaceFileScanner } from '../file-scanner';
import { canonicalizeTypeExpr, formatReadableType } from '../generic-types';
import type { ValidatedBeanGraph } from '../graph-builder';
import {
  type BeansJsonConfig,
  type CdiAngularPluginConfig,
  type CdiExtension,
  type CdiMcpPluginConfig,
  type CdiPluginConfigs,
  type DiscoveryContext,
  type EnhancementContext,
  type ExternalDependencyConfig,
  type ImportExtensionMode,
  isAnalyzableFileOrigin,
  type MutableBeanMetadata,
  type ParsedClassInfo,
  type ParsedImportBinding,
  type ParsedMethodInterceptor,
  type ParsedSourceFile,
  type ParsedTypeExpr,
  type PointcutInterceptorOptions,
  type ServiceProviderDescriptor,
  type SpiManifest,
  type SymbolId,
  type ValidationContext,
  type ValidationErrorOptions,
  type ValidationExecutionOptions
} from '../models';
import type { WorkspaceModuleResolver } from '../module-resolver';
import { resolveWithinBoundary } from '../security-paths';
import { deserializeParsedSourceFile, SpiManifestCompiler } from './spi-manifest-compiler';

/**
 * Class-backed {@link MutableBeanMetadata} handle updating the in-memory `ParsedSourceFile` and `WorkspaceModuleResolver` cache on mutation.
 */
export class BeanMetadataEditor implements MutableBeanMetadata {
  public constructor(
    public readonly filePath: string,
    private readonly classIndex: number,
    private readonly filesByPath: Map<string, ParsedSourceFile>,
    private readonly resolver: WorkspaceModuleResolver,
    private readonly rootDir: string
  ) {}

  public get className(): string {
    return this.currentClass().name;
  }

  public get supertypes(): readonly string[] {
    const cls = this.currentClass();
    const collected = new Set<string>();
    const visited = new Set<string>();

    const visitSuperList = (
      exprs: readonly ParsedTypeExpr[],
      originFile: string,
      typeParamNames: readonly string[]
    ): void => {
      const tpSet = new Set(typeParamNames);
      for (const expr of exprs) {
        const refExpr = expr as Extract<ParsedTypeExpr, { readonly kind: 'ref' }>;
        collected.add(refExpr.name);
        if (refExpr.typeArgs.length > 0) {
          const canon = canonicalizeTypeExpr(refExpr, originFile, this.resolver, tpSet);
          collected.add(formatReadableType(canon));
        }
        const symId = this.resolver.resolveSymbol(originFile, refExpr.name);
        if (visited.has(symId)) {
          continue;
        }
        visited.add(symId);
        const hashIdx = symId.indexOf('#');
        const targetOrigin = symId.slice(0, hashIdx);
        const targetSym = symId.slice(hashIdx + 1);
        if (!isAnalyzableFileOrigin(targetOrigin)) {
          continue;
        }
        const targetFile = this.resolver.getParsedFile(targetOrigin);
        const targetIface = targetFile?.interfaces.get(targetSym);
        if (targetIface !== undefined) {
          visitSuperList(targetIface.supertypes, targetOrigin, targetIface.typeParameters);
        }
        const targetCls = targetFile?.classes.find(c => c.name === targetSym);
        if (targetCls !== undefined) {
          visitSuperList(targetCls.supertypes, targetOrigin, targetCls.typeParameters);
        }
      }
    };

    visitSuperList(cls.supertypes, this.filePath, cls.typeParameters);
    return [...collected];
  }

  public get decorators(): readonly string[] {
    return this.currentClass().classDecoratorNames ?? [];
  }

  public get methods(): readonly string[] {
    const frames: ParsedClassInfo[] = [];
    const visited = new Set<string>();
    let cursorCls: ParsedClassInfo | undefined = this.currentClass();
    let cursorFile = this.filePath;

    while (cursorCls !== undefined) {
      frames.unshift(cursorCls);
      if (cursorCls.extendsType === undefined) {
        break;
      }
      const extRef = cursorCls.extendsType as Extract<ParsedTypeExpr, { readonly kind: 'ref' }>;
      const parentSym = this.resolver.resolveSymbol(cursorFile, extRef.name);
      if (visited.has(parentSym)) {
        break;
      }
      visited.add(parentSym);
      const hashIdx = parentSym.indexOf('#');
      const parentOrigin = parentSym.slice(0, hashIdx);
      const parentName = parentSym.slice(hashIdx + 1);
      if (!isAnalyzableFileOrigin(parentOrigin)) {
        break;
      }
      const parentFile = this.resolver.getParsedFile(parentOrigin);
      cursorCls = parentFile?.classes.find(c => c.name === parentName);
      cursorFile = parentOrigin;
    }

    const initNames = new Set<string>();
    for (const frame of frames) {
      for (const im of frame.initializerMethods) {
        initNames.add(im.methodName);
      }
    }
    const methodNames = new Set<string>();
    for (const frame of frames) {
      for (const methodName of frame.interceptableMethods) {
        if (!initNames.has(methodName)) {
          methodNames.add(methodName);
        }
      }
    }
    return [...methodNames];
  }

  public get scope(): BeanScope | undefined {
    return this.currentClass().explicitScope;
  }

  public get qualifier(): string | undefined {
    return this.currentClass().qualifier;
  }

  public get mapKey(): MapKeyValue | undefined {
    return this.currentClass().mapKey;
  }

  public get primary(): boolean {
    return this.currentClass().primary;
  }

  public get alternative(): boolean {
    return this.currentClass().alternative;
  }

  public get priority(): number {
    return this.currentClass().priority;
  }

  public get lazy(): boolean {
    return this.currentClass().lazy;
  }

  public get vetoed(): boolean {
    return this.currentClass().vetoed;
  }

  public veto(): void {
    this.updateClass(cls => ({ ...cls, vetoed: true }));
  }

  public setScope(scope: BeanScope): void {
    this.updateClass(cls => ({ ...cls, explicitScope: scope, annotated: true }));
  }

  public setQualifier(qualifier: string | undefined): void {
    this.updateClass(cls => ({
      ...cls,
      qualifier,
      qualifiers: normalizeQualifierFilter(qualifier),
      annotated: true
    }));
  }

  public setMapKey(key: MapKeyValue | undefined): void {
    this.updateClass(cls => ({ ...cls, mapKey: key, annotated: true }));
  }

  public markPrimary(enabled = true): void {
    this.updateClass(cls => ({ ...cls, primary: enabled, annotated: true }));
  }

  public markAlternative(priority?: number): void {
    this.updateClass(cls => ({
      ...cls,
      alternative: true,
      annotated: true,
      priority: priority ?? cls.priority,
      hasExplicitPriority: priority !== undefined || cls.hasExplicitPriority
    }));
  }

  public setPriority(priority: number): void {
    this.updateClass(cls => ({
      ...cls,
      priority,
      hasExplicitPriority: true,
      annotated: true
    }));
  }

  public markLazy(enabled = true): void {
    this.updateClass(cls => ({ ...cls, lazy: enabled, annotated: true }));
  }

  public addInterceptor(interceptorName: string, options?: PointcutInterceptorOptions): void {
    this.updateFileAndClass((file, cls) => {
      const { localAlias, updatedImports } = this.ensureInterceptorImport(file, interceptorName, options?.from);
      return {
        updatedImports,
        updatedClass: {
          ...cls,
          annotated: true,
          classInterceptors: [
            ...cls.classInterceptors,
            {
              interceptorIdent: localAlias,
              optionsExpression: options?.optionsExpression
            }
          ]
        }
      };
    });
  }

  public addMethodInterceptor(
    methodPattern: string | RegExp,
    interceptorName: string,
    options?: PointcutInterceptorOptions
  ): void {
    const matchedMethods = this.methods.filter(methodName => {
      if (typeof methodPattern === 'string') {
        return methodName === methodPattern;
      }
      methodPattern.lastIndex = 0;
      return methodPattern.test(methodName);
    });
    if (matchedMethods.length === 0) {
      return;
    }
    this.updateFileAndClass((file, cls) => {
      const { localAlias, updatedImports } = this.ensureInterceptorImport(file, interceptorName, options?.from);
      const added: ParsedMethodInterceptor[] = matchedMethods.map(methodName => ({
        methodName,
        nonInterceptableVisibility: false,
        decoratorOrInterceptorIdent: localAlias,
        directUseInterceptor: true,
        optionsExpression: options?.optionsExpression
      }));
      return {
        updatedImports,
        updatedClass: {
          ...cls,
          annotated: true,
          methodInterceptors: [...cls.methodInterceptors, ...added]
        }
      };
    });
  }

  private ensureInterceptorImport(
    file: ParsedSourceFile,
    interceptorName: string,
    rawFrom: string | undefined
  ): { readonly localAlias: string; readonly updatedImports: ReadonlyMap<string, ParsedImportBinding> } {
    if (rawFrom === undefined && file.localDeclarations.has(interceptorName)) {
      return { localAlias: interceptorName, updatedImports: file.imports };
    }
    const targetSpecifier = this.resolvePointcutModuleSpecifier(interceptorName, rawFrom);
    for (const existing of file.imports.values()) {
      if (
        existing.typeOnly !== true &&
        existing.importedName === interceptorName &&
        existing.moduleSpecifier === targetSpecifier
      ) {
        return { localAlias: existing.localName, updatedImports: file.imports };
      }
    }
    let localAlias = interceptorName;
    if (file.localDeclarations.has(localAlias) || file.imports.has(localAlias)) {
      localAlias = `__cdiPointcut_${interceptorName}`;
    }
    const nextImports = new Map(file.imports);
    nextImports.set(localAlias, {
      localName: localAlias,
      importedName: interceptorName,
      moduleSpecifier: targetSpecifier
    });
    return { localAlias, updatedImports: nextImports };
  }

  private resolvePointcutModuleSpecifier(interceptorName: string, rawFrom: string | undefined): string {
    const toRelativeFromBean = (targetAbsPath: string): string => {
      const importerDir = path.dirname(this.filePath);
      const withoutTs = targetAbsPath.replace(/\.ts$/, '');
      const rel = path.relative(importerDir, withoutTs).split(path.sep).join('/');
      return rel.startsWith('.') ? rel : `./${rel}`;
    };

    if (rawFrom !== undefined) {
      if (!rawFrom.startsWith('.')) {
        return rawFrom;
      }
      const probeOrigins = [
        path.join(this.rootDir, '__cdi_pointcut__.ts'),
        path.join(this.rootDir, 'src', '__cdi_pointcut__.ts'),
        this.filePath
      ];
      for (const probe of probeOrigins) {
        const resolved = this.resolver.resolveModuleFile(probe, rawFrom);
        if (resolved !== undefined && !resolved.startsWith('pkg://')) {
          return toRelativeFromBean(resolved);
        }
      }
      return rawFrom;
    }

    for (const candidateFile of this.filesByPath.values()) {
      if (candidateFile.localExports.has(interceptorName)) {
        return candidateFile.filePath.startsWith('pkg://')
          ? candidateFile.filePath.slice('pkg://'.length)
          : toRelativeFromBean(candidateFile.filePath);
      }
    }
    throw new CdiDeploymentError(
      'MISSING_BINDING',
      `Pointcut interceptor '${interceptorName}' could not be located in scanned workspace or SPI exports. Specify { from: '...' }.`
    );
  }

  private currentClass(): ParsedClassInfo {
    return (this.filesByPath.get(this.filePath) as ParsedSourceFile).classes[this.classIndex];
  }

  private updateClass(updater: (current: ParsedClassInfo) => ParsedClassInfo): void {
    this.updateFileAndClass((file, cls) => ({
      updatedImports: file.imports,
      updatedClass: updater(cls)
    }));
  }

  private updateFileAndClass(
    updater: (
      file: ParsedSourceFile,
      current: ParsedClassInfo
    ) => { readonly updatedImports: ReadonlyMap<string, ParsedImportBinding>; readonly updatedClass: ParsedClassInfo }
  ): void {
    const latestFile = this.filesByPath.get(this.filePath) as ParsedSourceFile;
    const { updatedImports, updatedClass } = updater(latestFile, latestFile.classes[this.classIndex]);
    const nextClasses = [...latestFile.classes];
    nextClasses[this.classIndex] = updatedClass;
    const updatedFile: ParsedSourceFile = {
      ...latestFile,
      imports: updatedImports,
      classes: nextClasses
    };
    this.filesByPath.set(this.filePath, updatedFile);
    this.resolver.registerParsedFile(updatedFile);
  }
}

/**
 * Discovers installed `cdi-spi.json` manifests and executes build-compatible {@link CdiExtension} lifecycle phases.
 */
export class ExtensionPipelineRunner {
  private readonly beanArchiveCompiler = new SpiManifestCompiler(new WorkspaceFileScanner());

  public autoDiscoverInstalledSpiManifests(rootDir: string): readonly string[] {
    const pkgJsonPath = path.join(rootDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) {
      return [];
    }
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
      readonly dependencies?: Readonly<Record<string, string>>;
      readonly devDependencies?: Readonly<Record<string, string>>;
      readonly peerDependencies?: Readonly<Record<string, string>>;
    };
    const prodDeps = new Set<string>([
      ...Object.keys(pkgJson.dependencies ?? {}),
      ...Object.keys(pkgJson.peerDependencies ?? {})
    ]);
    const isPluginPackageName = (name: string): boolean =>
      name.startsWith('@sateen/plugin-') || name.startsWith('sateen-plugin-') || /^@[^/]+\/sateen-plugin-/.test(name);
    const depNames = new Set<string>(prodDeps);
    for (const devDep of Object.keys(pkgJson.devDependencies ?? {})) {
      if (isPluginPackageName(devDep)) {
        depNames.add(devDep);
      }
    }
    const found: string[] = [];
    for (const depName of [...depNames].sort()) {
      if (depName.startsWith('@sateen/') && !depName.startsWith('@sateen/plugin-')) {
        continue;
      }
      const depDir = path.join(rootDir, 'node_modules', depName);
      const depPkgPath = path.join(depDir, 'package.json');
      if (fs.existsSync(depPkgPath)) {
        const depPkg = JSON.parse(fs.readFileSync(depPkgPath, 'utf8')) as { readonly cdi?: string };
        const relManifest = typeof depPkg.cdi === 'string' ? depPkg.cdi : 'cdi-spi.json';
        const candidate = path.resolve(depDir, relManifest);
        if (fs.existsSync(candidate)) {
          found.push(candidate);
          continue;
        }
        const beansJsonCandidate = path.join(depDir, 'beans.json');
        if (fs.existsSync(beansJsonCandidate)) {
          found.push(beansJsonCandidate);
        }
      }
    }
    return found;
  }

  public autoDiscoverInstalledExtensions(
    rootDir: string,
    context: {
      readonly rootDir: string;
      readonly outputPath?: string;
      readonly containerPrefix?: string;
      readonly importExtension?: ImportExtensionMode;
      readonly prefersJsExtension?: boolean;
      readonly mcpConfig?: CdiMcpPluginConfig;
      readonly angularConfig?: CdiAngularPluginConfig;
      readonly plugins?: Readonly<CdiPluginConfigs> & Readonly<Record<string, unknown>>;
      readonly readOnlyCheck?: boolean;
      readonly fileOverlays?: ReadonlyMap<string, string>;
    }
  ): readonly CdiExtension[] {
    const pkgJsonPath = path.join(rootDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) {
      return [];
    }
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
      readonly dependencies?: Readonly<Record<string, string>>;
      readonly devDependencies?: Readonly<Record<string, string>>;
      readonly peerDependencies?: Readonly<Record<string, string>>;
    };
    const depNames = new Set<string>([
      ...Object.keys(pkgJson.dependencies ?? {}),
      ...Object.keys(pkgJson.devDependencies ?? {}),
      ...Object.keys(pkgJson.peerDependencies ?? {})
    ]);
    const localRequire = createRequire(import.meta.url);
    const extensions: CdiExtension[] = [];
    for (const depName of [...depNames].sort()) {
      const depDir = path.join(rootDir, 'node_modules', depName);
      const depPkgPath = path.join(depDir, 'package.json');
      if (!fs.existsSync(depPkgPath)) {
        continue;
      }
      const depPkg = JSON.parse(fs.readFileSync(depPkgPath, 'utf8')) as {
        readonly cdiExtension?: string;
      };
      if (typeof depPkg.cdiExtension !== 'string') {
        continue;
      }
      const realDepDir = fs.realpathSync(depDir);
      const entryPath = resolveWithinBoundary(realDepDir, depPkg.cdiExtension, [realDepDir]);
      if (!fs.existsSync(entryPath)) {
        continue;
      }
      const loaded = localRequire(entryPath) as {
        readonly createAutoDiscoveredCdiExtension?: (ctx: {
          readonly rootDir: string;
          readonly outputPath?: string;
          readonly containerPrefix?: string;
          readonly importExtension?: ImportExtensionMode;
          readonly prefersJsExtension?: boolean;
          readonly mcpConfig?: CdiMcpPluginConfig;
          readonly angularConfig?: CdiAngularPluginConfig;
          readonly plugins?: Readonly<CdiPluginConfigs> & Readonly<Record<string, unknown>>;
          readonly readOnlyCheck?: boolean;
          readonly fileOverlays?: ReadonlyMap<string, string>;
        }) => CdiExtension;
      };
      if (typeof loaded.createAutoDiscoveredCdiExtension === 'function') {
        extensions.push(loaded.createAutoDiscoveredCdiExtension(context));
      }
    }
    return extensions;
  }

  public loadSpiManifests(
    rootDir: string,
    spiSpecs: readonly string[],
    resolver: WorkspaceModuleResolver,
    filesByPath: Map<string, ParsedSourceFile>,
    loadedSpiPackages: Set<string>,
    spiPackageDirs: Map<string, string>,
    injectedSymbolIds: Set<SymbolId>
  ): void {
    for (const spec of spiSpecs) {
      const manifestPath = this.resolveSpiManifestFilePath(rootDir, spec);
      let manifest: SpiManifest | undefined;
      if (path.basename(manifestPath) === 'beans.json') {
        const rawBeansCfg = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as BeansJsonConfig;
        manifest = this.beanArchiveCompiler.compileBeanArchive(path.dirname(manifestPath), rawBeansCfg);
        if (manifest === undefined) {
          continue;
        }
      } else {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as SpiManifest;
      }
      if (loadedSpiPackages.has(manifest.packageName)) {
        continue;
      }
      const manifestDir = path.dirname(manifestPath);
      const pkgDir = fs.existsSync(path.join(manifestDir, 'package.json')) ? manifestDir : path.dirname(manifestDir);
      loadedSpiPackages.add(manifest.packageName);
      spiPackageDirs.set(manifest.packageName, pkgDir);

      if (manifest.subpathSummaries !== undefined) {
        for (const [subpathSpec, rawSummary] of Object.entries(manifest.subpathSummaries)) {
          loadedSpiPackages.add(subpathSpec);
          spiPackageDirs.set(subpathSpec, pkgDir);
          const deserialized = deserializeParsedSourceFile(rawSummary);
          resolver.registerParsedFile(deserialized);
          filesByPath.set(deserialized.filePath, deserialized);
          for (const cls of deserialized.classes) {
            injectedSymbolIds.add(`${deserialized.filePath}#${cls.name}`);
          }
        }
        continue;
      }

      const deserialized = deserializeParsedSourceFile(manifest.moduleSummary);
      resolver.registerParsedFile(deserialized);
      filesByPath.set(deserialized.filePath, deserialized);
      for (const cls of deserialized.classes) {
        injectedSymbolIds.add(`${deserialized.filePath}#${cls.name}`);
      }
    }
  }

  public runDiscovery(
    extensions: readonly CdiExtension[],
    serviceDescs: ServiceProviderDescriptor[],
    externalsList: ExternalDependencyConfig[],
    spiSpecs: string[],
    executionOptions?: {
      readonly rootDir?: string;
      readonly outputPath?: string;
      readonly containerPrefix?: string;
      readonly importExtension?: ImportExtensionMode;
      readonly prefersJsExtension?: boolean;
      readonly plugins?: Readonly<CdiPluginConfigs> & Readonly<Record<string, unknown>>;
      readonly readOnlyCheck?: boolean;
      readonly fileOverlays?: ReadonlyMap<string, string>;
    }
  ): void {
    if (extensions.length === 0) {
      return;
    }
    const discoveryCtx: DiscoveryContext = {
      rootDir: executionOptions?.rootDir,
      outputPath: executionOptions?.outputPath,
      containerPrefix: executionOptions?.containerPrefix,
      importExtension: executionOptions?.importExtension,
      prefersJsExtension: executionOptions?.prefersJsExtension,
      plugins: executionOptions?.plugins,
      readOnlyCheck: executionOptions?.readOnlyCheck,
      fileOverlays: executionOptions?.fileOverlays,
      registerServiceProvider(descriptor: ServiceProviderDescriptor): void {
        serviceDescs.push(descriptor);
      },
      registerExternal(external: ExternalDependencyConfig): void {
        externalsList.push(external);
      },
      loadSpiPackage(packageNameOrManifestPath: string): void {
        spiSpecs.push(packageNameOrManifestPath);
      }
    };
    for (const ext of extensions) {
      ext.discovery?.(discoveryCtx);
    }
  }

  public runEnhancement(
    filesByPath: Map<string, ParsedSourceFile>,
    resolver: WorkspaceModuleResolver,
    extensions: readonly CdiExtension[],
    rootDir: string
  ): void {
    if (extensions.length === 0) {
      return;
    }
    const handles: MutableBeanMetadata[] = [];
    for (const [filePath, initialFile] of filesByPath.entries()) {
      for (let index = 0; index < initialFile.classes.length; index++) {
        handles.push(new BeanMetadataEditor(filePath, index, filesByPath, resolver, rootDir));
      }
    }

    const enhancementCtx: EnhancementContext = {
      getBeans(): readonly MutableBeanMetadata[] {
        return handles;
      },
      findBeans(predicate: (bean: MutableBeanMetadata) => boolean): readonly MutableBeanMetadata[] {
        return handles.filter(predicate);
      }
    };

    for (const ext of extensions) {
      ext.enhancement?.(enhancementCtx);
    }
  }

  public runValidation(
    graph: ValidatedBeanGraph,
    extensions?: readonly CdiExtension[],
    executionOptions?: ValidationExecutionOptions
  ): void {
    if (extensions === undefined || extensions.length === 0) {
      return;
    }
    const errors: Array<{ readonly message: string; readonly options?: ValidationErrorOptions }> = [];
    const validationCtx: ValidationContext = {
      graph,
      rootDir: executionOptions?.rootDir,
      outputPath: executionOptions?.outputPath,
      containerPrefix: executionOptions?.containerPrefix,
      importExtension: executionOptions?.importExtension,
      prefersJsExtension: executionOptions?.prefersJsExtension,
      angularConfig: executionOptions?.angularConfig,
      plugins: executionOptions?.plugins,
      readOnlyCheck: executionOptions?.readOnlyCheck,
      fileOverlays: executionOptions?.fileOverlays,
      parsedFiles: executionOptions?.parsedFiles,
      resolver: executionOptions?.resolver,
      addDeploymentError(message: string, options?: ValidationErrorOptions): void {
        errors.push({ message, options });
      }
    };
    for (const ext of extensions) {
      ext.validation?.(validationCtx);
    }
    if (errors.length > 0) {
      const primaryCode: CdiDeploymentErrorCode = errors[0].options?.code ?? 'CONFIGURATION_ERROR';
      let primaryLocation: CdiDiagnosticLocation | undefined;
      const related: CdiDiagnosticLocation[] = [];
      for (const err of errors) {
        if (err.options?.location !== undefined) {
          if (primaryLocation === undefined) {
            primaryLocation = err.options.location;
          } else {
            related.push(err.options.location);
          }
        }
        for (const rel of err.options?.relatedLocations ?? []) {
          if (rel !== undefined) {
            related.push(rel);
          }
        }
      }
      throw new CdiDeploymentError(
        primaryCode,
        errors.map(e => e.message).join(' '),
        primaryLocation,
        related.length > 0 ? related : undefined
      );
    }
  }

  private resolveSpiManifestFilePath(rootDir: string, spec: string): string {
    const resolveFromPackageDir = (pkgDir: string): string | undefined => {
      const pkgJsonFile = path.join(pkgDir, 'package.json');
      if (fs.existsSync(pkgJsonFile)) {
        const rawPkg = JSON.parse(fs.readFileSync(pkgJsonFile, 'utf8')) as { readonly cdi?: string };
        if (typeof rawPkg.cdi === 'string') {
          const customManifest = path.resolve(pkgDir, rawPkg.cdi);
          if (fs.existsSync(customManifest)) {
            return customManifest;
          }
        }
      }
      const defaultManifest = path.join(pkgDir, 'cdi-spi.json');
      return fs.existsSync(defaultManifest) ? defaultManifest : undefined;
    };

    const nmCandidateDir = path.join(rootDir, 'node_modules', spec);
    const fromNodeModules = resolveFromPackageDir(nmCandidateDir);
    if (fromNodeModules !== undefined) {
      return fromNodeModules;
    }

    const directCandidate = path.isAbsolute(spec) ? spec : path.resolve(rootDir, spec);
    if (fs.existsSync(directCandidate)) {
      if (fs.statSync(directCandidate).isDirectory()) {
        const nested = resolveFromPackageDir(directCandidate);
        if (nested !== undefined) {
          return nested;
        }
      } else {
        return directCandidate;
      }
    }

    throw new CdiDeploymentError(
      'CONFIGURATION_ERROR',
      `Could not locate cdi-spi.json manifest for SPI package or path '${spec}'.`
    );
  }
}
