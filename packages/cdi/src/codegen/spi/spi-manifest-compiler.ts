/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { CdiDeploymentError } from '../../errors';
import { TsAstSourceParser } from '../ast-parser';
import type { SourceFileScanner } from '../file-scanner';
import type {
  BeansJsonConfig,
  GenerateSpiManifestOptions,
  GenerateSpiManifestResult,
  ParsedAssistedFactoryMethod,
  ParsedBoundInterceptorFactory,
  ParsedBoundQualifierFactory,
  ParsedBoundStartupFactory,
  ParsedClassInfo,
  ParsedConstructorParam,
  ParsedContractToken,
  ParsedDisposerMethod,
  ParsedExternalProperty,
  ParsedImportBinding,
  ParsedInterfaceInfo,
  ParsedMemberInjection,
  ParsedObserverMethod,
  ParsedProducerMember,
  ParsedReExport,
  ParsedSourceFile,
  ParsedStereotypeDefinition,
  ParsedTypeExpr,
  SerializedParsedSourceFile,
  SpiManifest
} from '../models';
import { WorkspaceModuleResolver } from '../module-resolver';
import { normalizeRootPath, resolveWithinBoundary } from '../security-paths';
import { PackageExportsMapper } from './package-exports-mapper';

/**
 * Serializes an in-memory {@link ParsedSourceFile} into a JSON-compatible {@link SerializedParsedSourceFile}.
 *
 * @param parsed - In-memory parsed source summary.
 */
export function serializeParsedSourceFile(parsed: ParsedSourceFile): SerializedParsedSourceFile {
  return {
    filePath: parsed.filePath,
    imports: [...parsed.imports.entries()],
    localDeclarations: [...parsed.localDeclarations],
    localExports: [...parsed.localExports],
    localExportAliases: [...parsed.localExportAliases.entries()],
    typeOnlyDeclarations: [...parsed.typeOnlyDeclarations],
    nonTrivialTypeAliases: [...parsed.nonTrivialTypeAliases],
    interfaces: [...parsed.interfaces.entries()],
    interfaceSupertypes: [...parsed.interfaceSupertypes.entries()],
    reExports: parsed.reExports,
    classes: parsed.classes,
    externals: parsed.externals,
    externalsInterfaces: parsed.externalsInterfaces,
    boundInterceptorFactories: [...parsed.boundInterceptorFactories.entries()],
    boundQualifierFactories: [...parsed.boundQualifierFactories.entries()],
    ...(parsed.qualifierTypeNonbinding !== undefined
      ? { qualifierTypeNonbinding: [...parsed.qualifierTypeNonbinding.entries()] }
      : {}),
    boundScopeFactories: [...parsed.boundScopeFactories.entries()],
    proxiedScopes: [...parsed.proxiedScopes],
    scopeParents: [...parsed.scopeParents.entries()],
    stereotypes: [...parsed.stereotypes.entries()],
    contractTokens: [...parsed.contractTokens.entries()],
    ...(parsed.boundStartupFactories !== undefined
      ? { boundStartupFactories: [...parsed.boundStartupFactories.entries()] }
      : {}),
    ...(parsed.consumerInjections !== undefined ? { consumerInjections: parsed.consumerInjections } : {})
  };
}

/**
 * Restores an in-memory {@link ParsedSourceFile} from a {@link SerializedParsedSourceFile} payload.
 *
 * @param raw - Deserialized JSON source summary from `cdi-spi.json` or the incremental AST cache.
 */
export function deserializeParsedSourceFile(raw: SerializedParsedSourceFile): ParsedSourceFile {
  return {
    filePath: raw.filePath,
    imports: new Map(raw.imports),
    localDeclarations: new Set(raw.localDeclarations),
    localExports: new Set(raw.localExports),
    localExportAliases: new Map(raw.localExportAliases),
    typeOnlyDeclarations: new Set(raw.typeOnlyDeclarations),
    nonTrivialTypeAliases: new Set(raw.nonTrivialTypeAliases),
    interfaces: new Map(raw.interfaces),
    interfaceSupertypes: new Map(raw.interfaceSupertypes),
    reExports: raw.reExports,
    classes: raw.classes,
    externals: raw.externals,
    externalsInterfaces: raw.externalsInterfaces,
    boundInterceptorFactories: new Map(raw.boundInterceptorFactories),
    boundQualifierFactories: new Map(raw.boundQualifierFactories ?? []),
    ...(raw.qualifierTypeNonbinding !== undefined
      ? { qualifierTypeNonbinding: new Map(raw.qualifierTypeNonbinding) }
      : {}),
    boundScopeFactories: new Map(raw.boundScopeFactories),
    proxiedScopes: new Set(raw.proxiedScopes),
    scopeParents: new Map(raw.scopeParents ?? []),
    stereotypes: new Map(raw.stereotypes),
    contractTokens: new Map(raw.contractTokens ?? []),
    ...(raw.boundStartupFactories !== undefined ? { boundStartupFactories: new Map(raw.boundStartupFactories) } : {}),
    ...(raw.consumerInjections !== undefined ? { consumerInjections: raw.consumerInjections } : {})
  };
}

/**
 * Compiles library/plugin TypeScript exports into flattened `cdi-spi.json` Service Provider Interface manifests.
 */
export class SpiManifestCompiler {
  private readonly exportsMapper = new PackageExportsMapper();

  /**
   * Creates a `cdi-spi.json` Service Provider Interface manifest compiler.
   *
   * @param fileScanner - Workspace source file scanner.
   * @param parser - Optional TypeScript AST source parser instance (lazily constructed on first compile when omitted).
   */
  public constructor(
    private readonly fileScanner: SourceFileScanner,
    private readonly parser?: TsAstSourceParser
  ) {}

  /**
   * Scans configured TypeScript source directories and writes `cdi-spi.json` when changed.
   *
   * @param options - SPI manifest compilation options.
   */
  public compile(options: GenerateSpiManifestOptions = {}): GenerateSpiManifestResult {
    const rootDir = normalizeRootPath(options.rootDir ?? process.cwd());
    const packageName = options.packageName ?? this.readPackageNameFromDisk(rootDir);
    if (packageName === undefined) {
      throw new CdiDeploymentError(
        'CONFIGURATION_ERROR',
        `Cannot generate cdi-spi.json in '${rootDir}': specify packageName or set "name" in package.json.`
      );
    }

    const scanEntries = options.scan ?? ['src'];
    const resolvedScans = scanEntries.map(entry => resolveWithinBoundary(rootDir, entry, [rootDir]));
    const outputPath = resolveWithinBoundary(rootDir, options.output ?? 'cdi-spi.json', [rootDir]);

    const parser = this.parser ?? new TsAstSourceParser();
    const resolver = new WorkspaceModuleResolver(rootDir, parser, options.tsconfig, resolvedScans);
    const tsFiles = this.fileScanner.scanFiles(resolvedScans);

    const parsedSourceFiles: ParsedSourceFile[] = [];
    for (const fp of tsFiles) {
      const parsed = resolver.getParsedFile(fp);
      if (parsed !== undefined) {
        parsedSourceFiles.push(parsed);
      }
    }

    const flattenedFile = this.buildFlattenedSummary(
      `pkg://${packageName}`,
      undefined,
      parsedSourceFiles,
      [],
      undefined,
      resolver
    );

    const partition = this.exportsMapper.partitionByExports(
      rootDir,
      packageName,
      resolvedScans,
      parsedSourceFiles,
      resolver
    );
    let subpathSummaries: Record<string, SerializedParsedSourceFile> | undefined;
    if (partition !== undefined) {
      subpathSummaries = {};
      for (const specifier of partition.specifiers) {
        const ownedFiles = partition.filesBySpecifier.get(specifier) as readonly ParsedSourceFile[];
        const delegated = partition.reExportedSubpaths.get(specifier) as readonly string[];
        const subpathFile = this.buildFlattenedSummary(
          `pkg://${specifier}`,
          specifier,
          ownedFiles,
          delegated,
          partition.fileToSpecifier,
          resolver
        );
        subpathSummaries[specifier] = serializeParsedSourceFile(subpathFile);
      }
    }

    const qualifierFactories = this.toManifestQualifierFactories(flattenedFile.boundQualifierFactories);

    const manifest: SpiManifest = {
      schemaVersion: 1,
      packageName,
      moduleSummary: serializeParsedSourceFile(flattenedFile),
      ...(subpathSummaries !== undefined ? { subpathSummaries } : {}),
      qualifierFactories
    };

    const serializedText = `${JSON.stringify(manifest, null, 2)}\n`;
    const existingText = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, 'utf8') : undefined;
    const written = existingText !== serializedText;
    if (written) {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, serializedText, 'utf8');
    }

    return {
      outputPath,
      packageName,
      manifest,
      written,
      classCount: flattenedFile.classes.length,
      interfaceCount: flattenedFile.interfaces.size
    };
  }

  /**
   * Compiles an in-memory {@link SpiManifest} from an installed `beans.json` Bean Archive directory (`src/` or `dist/*.d.ts`).
   *
   * @param pkgRootDir - Installed package root directory containing `beans.json`.
   * @param beansConfig - Parsed `beans.json` descriptor.
   */
  public compileBeanArchive(pkgRootDir: string, beansConfig: BeansJsonConfig): SpiManifest | undefined {
    const archiveMode = beansConfig.discoveryMode ?? 'smart';
    if (archiveMode === 'none') {
      return undefined;
    }
    const rootDir = normalizeRootPath(pkgRootDir);
    const packageName = this.readPackageNameFromDisk(rootDir) as string;
    const srcDir = path.join(rootDir, 'src');
    const hasSrc = fs.existsSync(srcDir);
    const scanTarget = hasSrc ? srcDir : path.join(rootDir, 'dist');
    const resolvedScans = [resolveWithinBoundary(rootDir, scanTarget, [rootDir])];

    const parser = this.parser ?? new TsAstSourceParser();
    const resolver = new WorkspaceModuleResolver(rootDir, parser, undefined, resolvedScans);
    const tsFiles = this.fileScanner.scanFiles(resolvedScans, {
      rootDir,
      excludeGlobs: beansConfig.exclude,
      includeDeclarationFiles: !hasSrc
    });

    const parsedSourceFiles: ParsedSourceFile[] = [];
    for (const fp of tsFiles) {
      const parsed = resolver.getParsedFile(fp);
      if (parsed !== undefined) {
        parsedSourceFiles.push(parsed);
      }
    }

    const rawFlattened = this.buildFlattenedSummary(
      `pkg://${packageName}`,
      undefined,
      parsedSourceFiles,
      [],
      undefined,
      resolver
    );

    const adjustedClasses = rawFlattened.classes
      .filter(
        cls =>
          archiveMode !== 'annotated' ||
          cls.annotated ||
          cls.decorator ||
          cls.producers.length > 0 ||
          cls.customClassDecorators.length > 0
      )
      .map(cls => (!cls.isAbstract && archiveMode !== 'annotated' ? { ...cls, annotated: true } : cls));

    const flattenedFile: ParsedSourceFile = {
      ...rawFlattened,
      classes: adjustedClasses
    };

    const qualifierFactories = this.toManifestQualifierFactories(flattenedFile.boundQualifierFactories);

    return {
      schemaVersion: 1,
      packageName,
      moduleSummary: serializeParsedSourceFile(flattenedFile),
      qualifierFactories
    };
  }

  private toManifestQualifierFactories(
    factories: ReadonlyMap<string, ParsedBoundQualifierFactory>
  ): SpiManifest['qualifierFactories'] {
    return [...factories.values()].map(qf => ({
      exportName: qf.factoryName,
      defaults: qf.defaults,
      ...(qf.nonbinding !== undefined ? { nonbinding: qf.nonbinding } : {})
    }));
  }

  private buildFlattenedSummary(
    virtualPath: string,
    currentSpecifier: string | undefined,
    files: readonly ParsedSourceFile[],
    delegatedSubpaths: readonly string[],
    fileToSpecifier: ReadonlyMap<string, string> | undefined,
    resolver: WorkspaceModuleResolver
  ): ParsedSourceFile {
    const mergedImports = new Map<string, ParsedImportBinding>();
    const localDeclarations = new Set<string>();
    const localExports = new Set<string>();
    const typeOnlyDeclarations = new Set<string>();
    const interfaces = new Map<string, ParsedInterfaceInfo>();
    const interfaceSupertypes = new Map<string, readonly ParsedTypeExpr[]>();
    const classes: ParsedClassInfo[] = [];
    const externals: ParsedExternalProperty[] = [];
    const externalsInterfaces: string[] = [];
    const boundInterceptorFactories = new Map<string, ParsedBoundInterceptorFactory>();
    const boundQualifierFactories = new Map<string, ParsedBoundQualifierFactory>();
    const qualifierTypeNonbinding = new Map<string, readonly string[]>();
    const boundScopeFactories = new Map<string, string>();
    const proxiedScopes = new Set<string>();
    const scopeParents = new Map<string, string>();
    const stereotypes = new Map<string, ParsedStereotypeDefinition>();
    const contractTokens = new Map<string, ParsedContractToken>();
    const boundStartupFactories = new Map<string, ParsedBoundStartupFactory>();

    const recordExternalImport = (sym: string, moduleSpecifier: string): void => {
      const rootSym = sym.includes('.') ? sym.slice(0, sym.indexOf('.')) : sym;
      mergedImports.set(rootSym, {
        localName: rootSym,
        importedName: rootSym,
        moduleSpecifier
      });
    };

    const makeNormalizer =
      (fromFile: string) =>
      (ident: string): string => {
        const resolved = resolver.resolveSymbol(fromFile, ident);
        const hashIdx = resolved.indexOf('#');
        const origin = resolved.slice(0, hashIdx);
        const sym = resolved.slice(hashIdx + 1);
        if (origin.startsWith('/')) {
          const ownerSpec = fileToSpecifier?.get(origin);
          if (ownerSpec !== undefined && ownerSpec !== currentSpecifier) {
            recordExternalImport(sym, ownerSpec);
          }
          return sym;
        }
        if (origin !== 'global' && !origin.startsWith('@sateen/')) {
          recordExternalImport(sym, origin);
          return sym;
        }
        return ident;
      };

    for (const file of files) {
      const normalize = makeNormalizer(file.filePath);
      for (const proxied of file.proxiedScopes) {
        proxiedScopes.add(proxied);
      }
      for (const [childScope, parentScope] of file.scopeParents.entries()) {
        scopeParents.set(childScope, parentScope);
      }

      const rewriteAssistedMethod = (
        method: ParsedAssistedFactoryMethod,
        tpSet: ReadonlySet<string>
      ): ParsedAssistedFactoryMethod => ({
        ...method,
        params: method.params.map(p => ({
          ...p,
          target: this.rewriteTypeExprForSpi(p.target, normalize, tpSet)
        })),
        returnType:
          method.returnType !== undefined ? this.rewriteTypeExprForSpi(method.returnType, normalize, tpSet) : undefined
      });

      for (const [tokenName, tokenInfo] of file.contractTokens.entries()) {
        if (tokenInfo.exported) {
          localDeclarations.add(tokenName);
          localExports.add(tokenName);
          contractTokens.set(tokenName, {
            ...tokenInfo,
            ...(tokenInfo.targetType !== undefined
              ? { targetType: this.rewriteTypeExprForSpi(tokenInfo.targetType, normalize, new Set()) }
              : {})
          });
        }
      }

      for (const [ifaceName, ifaceInfo] of file.interfaces.entries()) {
        if (!file.localExports.has(ifaceName)) {
          continue;
        }
        const tpSet = new Set(ifaceInfo.typeParameters);
        const normSupers = ifaceInfo.supertypes.map(s => this.rewriteTypeExprForSpi(s, normalize, tpSet));
        localDeclarations.add(ifaceName);
        localExports.add(ifaceName);
        typeOnlyDeclarations.add(ifaceName);
        interfaces.set(ifaceName, {
          name: ifaceName,
          typeParameters: ifaceInfo.typeParameters,
          supertypes: normSupers,
          containerRoots: ifaceInfo.containerRoots,
          hasContractToken: ifaceInfo.hasContractToken,
          hasValueDeclaration: ifaceInfo.hasValueDeclaration,
          methodNames: ifaceInfo.methodNames,
          assistedFactory: ifaceInfo.assistedFactory,
          assistedFactoryMethods: ifaceInfo.assistedFactoryMethods?.map(m => rewriteAssistedMethod(m, tpSet)),
          nameSpan: ifaceInfo.nameSpan
        });
        if (normSupers.length > 0) {
          interfaceSupertypes.set(ifaceName, normSupers);
        }
      }

      for (const sym of file.typeOnlyDeclarations) {
        if (file.localExports.has(sym) && !interfaces.has(sym)) {
          localDeclarations.add(sym);
          localExports.add(sym);
          typeOnlyDeclarations.add(sym);
        }
      }

      for (const extIface of file.externalsInterfaces) {
        if (!externalsInterfaces.includes(extIface)) {
          externalsInterfaces.push(extIface);
        }
      }

      for (const ext of file.externals) {
        externals.push({
          ...ext,
          target: this.rewriteTypeExprForSpi(ext.target, normalize, new Set())
        });
      }

      for (const [factoryName, factory] of file.boundInterceptorFactories.entries()) {
        if (file.localExports.has(factoryName)) {
          localDeclarations.add(factoryName);
          localExports.add(factoryName);
          boundInterceptorFactories.set(factoryName, {
            ...factory,
            interceptorIdent: normalize(factory.interceptorIdent)
          });
        }
      }

      for (const [qualFactoryName, qualFactory] of file.boundQualifierFactories.entries()) {
        if (file.localExports.has(qualFactoryName)) {
          localDeclarations.add(qualFactoryName);
          localExports.add(qualFactoryName);
          const extraNonbinding =
            qualFactory.specTypeName !== undefined
              ? file.qualifierTypeNonbinding?.get(qualFactory.specTypeName)
              : undefined;
          const mergedNonbinding =
            qualFactory.nonbinding !== undefined || extraNonbinding !== undefined
              ? [...new Set([...(qualFactory.nonbinding ?? []), ...(extraNonbinding ?? [])])].sort()
              : undefined;
          boundQualifierFactories.set(qualFactoryName, {
            ...qualFactory,
            ...(mergedNonbinding !== undefined ? { nonbinding: mergedNonbinding } : {})
          });
        }
      }

      for (const [typeName, keys] of file.qualifierTypeNonbinding?.entries() ?? []) {
        if (file.localExports.has(typeName)) {
          qualifierTypeNonbinding.set(typeName, keys);
        }
      }

      for (const [scopeFactoryName, scopeValue] of file.boundScopeFactories.entries()) {
        if (file.localExports.has(scopeFactoryName)) {
          localDeclarations.add(scopeFactoryName);
          localExports.add(scopeFactoryName);
          boundScopeFactories.set(scopeFactoryName, scopeValue);
        }
      }

      for (const [startupFactoryName, startupFactory] of file.boundStartupFactories?.entries() ?? []) {
        if (file.localExports.has(startupFactoryName)) {
          localDeclarations.add(startupFactoryName);
          localExports.add(startupFactoryName);
          boundStartupFactories.set(startupFactoryName, startupFactory);
        }
      }

      for (const [stereoName, stereo] of file.stereotypes.entries()) {
        if (file.localExports.has(stereoName)) {
          localDeclarations.add(stereoName);
          localExports.add(stereoName);
          stereotypes.set(stereoName, {
            ...stereo,
            interceptorIdents: stereo.interceptorIdents.map(normalize)
          });
        }
      }

      for (const cls of file.classes) {
        if (!cls.exported) {
          continue;
        }
        const tpSet = new Set(cls.typeParameters);
        const rewriteParam = (p: ParsedConstructorParam): ParsedConstructorParam => ({
          ...p,
          target: this.rewriteTypeExprForSpi(p.target, normalize, tpSet)
        });
        const rewriteMember = (m: ParsedMemberInjection): ParsedMemberInjection => ({
          ...m,
          target: this.rewriteTypeExprForSpi(m.target, normalize, tpSet),
          ...(m.contractTokenIdent !== undefined ? { contractTokenIdent: normalize(m.contractTokenIdent) } : {})
        });
        const rewriteProducer = (prod: ParsedProducerMember): ParsedProducerMember => ({
          ...prod,
          producedType:
            prod.producedType !== undefined
              ? this.rewriteTypeExprForSpi(prod.producedType, normalize, tpSet)
              : undefined,
          typed: prod.typed?.map(t => this.rewriteTypeExprForSpi(t, normalize, tpSet)),
          customDecorators: prod.customDecorators.map(cd => ({ ...cd, ident: normalize(cd.ident) })),
          params: prod.params.map(rewriteParam)
        });
        const rewriteDisposer = (disp: ParsedDisposerMethod): ParsedDisposerMethod => ({
          ...disp,
          disposedType:
            disp.disposedType !== undefined
              ? this.rewriteTypeExprForSpi(disp.disposedType, normalize, tpSet)
              : undefined,
          extraParams: disp.extraParams.map(rewriteParam)
        });
        const rewriteObserver = (obs: ParsedObserverMethod): ParsedObserverMethod => ({
          ...obs,
          eventType: this.rewriteTypeExprForSpi(obs.eventType, normalize, tpSet),
          extraParams: obs.extraParams.map(rewriteParam)
        });

        const rootExport = cls.name.includes('.') ? cls.name.slice(0, cls.name.indexOf('.')) : cls.name;
        localDeclarations.add(rootExport);
        localExports.add(rootExport);
        localDeclarations.add(cls.name);
        localExports.add(cls.name);

        classes.push({
          ...cls,
          filePath: virtualPath,
          extendsType:
            cls.extendsType !== undefined ? this.rewriteTypeExprForSpi(cls.extendsType, normalize, tpSet) : undefined,
          supertypes: cls.supertypes.map(s => this.rewriteTypeExprForSpi(s, normalize, tpSet)),
          typed: cls.typed?.map(t => this.rewriteTypeExprForSpi(t, normalize, tpSet)),
          customClassDecorators: cls.customClassDecorators.map(cd => ({ ...cd, ident: normalize(cd.ident) })),
          classInterceptors: cls.classInterceptors.map(ci => ({
            ...ci,
            interceptorIdent: normalize(ci.interceptorIdent)
          })),
          methodInterceptors: cls.methodInterceptors.map(mi => ({
            ...mi,
            decoratorOrInterceptorIdent: normalize(mi.decoratorOrInterceptorIdent)
          })),
          constructorParams: cls.constructorParams.map(rewriteParam),
          assistedFactoryMethods: cls.assistedFactoryMethods?.map(m => rewriteAssistedMethod(m, tpSet)),
          memberInjections: cls.memberInjections.map(rewriteMember),
          initializerMethods: cls.initializerMethods.map(im => ({
            ...im,
            params: im.params.map(rewriteParam)
          })),
          producers: cls.producers.map(rewriteProducer),
          disposers: cls.disposers.map(rewriteDisposer),
          observerMethods: cls.observerMethods.map(rewriteObserver)
        });
      }
    }

    const reExports: ParsedReExport[] = delegatedSubpaths.map(spec => ({
      moduleSpecifier: spec,
      kind: 'wildcard'
    }));

    return {
      filePath: virtualPath,
      imports: mergedImports,
      localDeclarations,
      localExports,
      localExportAliases: new Map(),
      typeOnlyDeclarations,
      nonTrivialTypeAliases: new Set(),
      interfaces,
      interfaceSupertypes,
      reExports,
      classes,
      externals,
      externalsInterfaces,
      boundInterceptorFactories,
      boundQualifierFactories,
      ...(qualifierTypeNonbinding.size > 0 ? { qualifierTypeNonbinding } : {}),
      boundScopeFactories,
      proxiedScopes,
      scopeParents,
      stereotypes,
      contractTokens,
      ...(boundStartupFactories.size > 0 ? { boundStartupFactories } : {})
    };
  }

  private rewriteTypeExprForSpi(
    expr: ParsedTypeExpr,
    normalizeIdent: (ident: string) => string,
    typeParams: ReadonlySet<string>
  ): ParsedTypeExpr {
    if (expr.kind === 'ref') {
      const mappedName = typeParams.has(expr.name) ? expr.name : normalizeIdent(expr.name);
      return {
        kind: 'ref',
        name: mappedName,
        typeArgs: expr.typeArgs.map(arg => this.rewriteTypeExprForSpi(arg, normalizeIdent, typeParams))
      };
    }
    if (expr.kind === 'array') {
      return {
        kind: 'array',
        elementType: this.rewriteTypeExprForSpi(expr.elementType, normalizeIdent, typeParams),
        readonly: expr.readonly
      };
    }
    if (expr.kind === 'tuple') {
      return {
        kind: 'tuple',
        elements: expr.elements.map(el => this.rewriteTypeExprForSpi(el, normalizeIdent, typeParams)),
        readonly: expr.readonly
      };
    }
    if (expr.kind === 'union') {
      return {
        kind: 'union',
        types: expr.types.map(part => this.rewriteTypeExprForSpi(part, normalizeIdent, typeParams))
      };
    }
    return expr;
  }

  private readPackageNameFromDisk(rootDir: string): string | undefined {
    const pkgJsonPath = path.join(rootDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) {
      return undefined;
    }
    const raw = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { readonly name?: string };
    return typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : undefined;
  }
}
