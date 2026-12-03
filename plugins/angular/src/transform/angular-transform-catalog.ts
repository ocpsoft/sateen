/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  type CdiAngularComponentPointcut,
  canonicalizeTypeExpr,
  formatReadableType,
  type ImportExtensionMode,
  loadProjectConfig,
  normalizeRootPath,
  type ParsedSourceFile,
  type ParsedTypeExpr,
  prepareSpiAndExtensions,
  resolveWithinBoundary,
  type SymbolId,
  TsAstSourceParser,
  WorkspaceFileScanner,
  WorkspaceModuleResolver
} from '@sateen/cdi/codegen';
import type ts from 'typescript';
import { ConsumerOverlayModuleResolver, TypeCheckerInterfaceClassifier } from './consumer-symbol-resolver';

/**
 * Classification result returned when a consumer token or generic specialization maps to a CDI lookup target.
 */
export type ClassifiedCdiToken = {
  /**
   * Canonical CDI bridge lookup name (`'PaymentGateway'`, `'Repository<Order>'`, `'SqlRepository<Order>'`).
   */
  readonly lookupName: string;

  /**
   * True when the referenced value identifier originated from a pure TypeScript `interface` without a runtime JS export.
   */
  readonly syntheticValueImport: boolean;

  /**
   * True when the referenced runtime value import (for example a `@Lazy()` bean class) should be demoted to `import type`
   * after rewriting so bundlers can code-split the implementation module cleanly.
   */
  readonly demotableValueImport?: boolean;
};

/**
 * Resolved `defineContract<T>(...)` token lookup metadata returned by {@link AngularTransformCatalog.resolveContractTokenInfo}.
 */
export type ResolvedContractTokenInfo = {
  /**
   * Canonical CDI bridge lookup name (`'PdfExporter'`, `'Repository<Order>'`).
   */
  readonly lookupName: string;

  /**
   * Optional default `@Named` or canonical structured qualifier baked into `defineContract`.
   */
  readonly qualifier?: string;
};

/**
 * Configuration options accepted by {@link AngularTransformCatalog} and {@link createAngularTransformCatalog}.
 */
export type AngularTransformCatalogOptions = {
  /**
   * Optional workspace project root directory used to discover CDI interfaces, generic beans, `tsconfig.json` paths, and `cdi-spi.json` manifests.
   */
  readonly rootDir?: string;

  /**
   * Optional path to `tsconfig.json` relative to `rootDir`.
   */
  readonly tsconfig?: string;

  /**
   * Optional scan directories or `.ts` file paths relative to `rootDir` (defaults to `CdiConfig.scan` or `['src']`).
   */
  readonly scan?: readonly string[];

  /**
   * Optional glob exclusion patterns applied during workspace scanning.
   */
  readonly exclude?: readonly string[];

  /**
   * Optional explicit SPI package names or `cdi-spi.json` manifest paths.
   */
  readonly spiPackages?: readonly string[];

  /**
   * Whether to auto-discover `cdi-spi.json` manifests from `<rootDir>/package.json` dependencies (defaults to `true` when `rootDir` is provided).
   */
  readonly autoDiscoverPackages?: boolean;

  /**
   * Import specifier extension policy for synthesized pointcut imports (`'auto'`, `'none'`, `'.js'`, or `'.ts'`).
   */
  readonly importExtension?: ImportExtensionMode;

  /**
   * Explicit pure CDI `interface` symbol names (`['PaymentGateway', 'Repository']`) recognized without scanning a workspace on disk.
   */
  readonly contracts?: readonly string[];

  /**
   * Explicit generic CDI bean class or `abstract class` symbol names (`['SqlRepository']`) recognized without scanning a workspace on disk.
   */
  readonly genericBeans?: readonly string[];

  /**
   * Explicit `@Lazy()` CDI bean class symbol names (`['PdfExporter']`) recognized without scanning a workspace on disk.
   */
  readonly lazyBeans?: readonly string[];

  /**
   * Explicit `@Component` pointcut rules overriding project-level `angular.componentPointcuts`.
   */
  readonly componentPointcuts?: readonly CdiAngularComponentPointcut[];
};

/**
 * Contextual options passed to {@link AngularTransformCatalog.classifyValueToken}.
 */
export type ClassifyTokenExpressionOptions = {
  /**
   * Canonical or virtual file path of the consumer `.ts` file.
   */
  readonly fromFilePath: string;

  /**
   * Parsed syntax summary of the consumer `.ts` file.
   */
  readonly parsedFile: ParsedSourceFile;

  /**
   * Parsed generic type arguments when invoked via an instantiation expression (`Repository<Order>`).
   */
  readonly typeArgs?: readonly ParsedTypeExpr[];

  /**
   * Whether an explicit CDI `{ qualifier: ... }` filter was supplied at the call site.
   */
  readonly hasExplicitQualifier: boolean;

  /**
   * Optional consumer `ts.SourceFile` owning `expressionNode` when `program` is provided.
   */
  readonly sourceFile?: ts.SourceFile;

  /**
   * Optional AST expression node used for `ts.TypeChecker` fallback inspection when `program` is provided.
   */
  readonly expressionNode?: ts.Expression;

  /**
   * Optional active TypeScript `ts.Program` from `ngtsc` or `ts-jest`.
   */
  readonly program?: ts.Program;
};

/**
 * Contextual options passed to {@link AngularTransformCatalog.resolvePointcutModuleSpecifier}.
 */
export type ResolvePointcutSpecifierOptions = {
  /**
   * Consumer `.ts` file path receiving the synthesized `import` declaration.
   */
  readonly consumerFilePath: string;

  /**
   * Optional per-transform import extension override.
   */
  readonly importExtension?: ImportExtensionMode;
};

type IndexedWorkspaceState = {
  readonly rootDir: string;
  readonly resolver: WorkspaceModuleResolver;
  readonly parsedByPath: Map<string, ParsedSourceFile>;
  readonly pureInterfaceSymbolIds: Set<SymbolId>;
  readonly companionInterfaceSymbolIds: Set<SymbolId>;
  readonly genericBeanSymbolIds: Set<SymbolId>;
  readonly cdiBeanSymbolIds: Set<SymbolId>;
  readonly lazyBeanSymbolIds: Set<SymbolId>;
  readonly contractTokenBySymbolId: Map<SymbolId, ResolvedContractTokenInfo>;
  readonly componentPointcuts: readonly CdiAngularComponentPointcut[];
  readonly importExtension: ImportExtensionMode;
  readonly prefersJsExtension: boolean;
};

function resolveExtensionSuffix(mode: ImportExtensionMode, options: { readonly prefersJs: boolean }): string {
  if (mode === '.js') {
    return '.js';
  }
  if (mode === '.ts') {
    return '.ts';
  }
  if (mode === 'none') {
    return '';
  }
  return options.prefersJs ? '.js' : '';
}

/**
 * Indexes workspace and SPI CDI interfaces, generic bean classes, and `@Component` pointcut rules for pre-erasure consumer AST transforms.
 */
export class AngularTransformCatalog {
  private readonly parser = new TsAstSourceParser();
  private readonly scanner = new WorkspaceFileScanner();
  private readonly semanticClassifier = new TypeCheckerInterfaceClassifier();
  private readonly explicitContracts: ReadonlySet<string>;
  private readonly explicitGenericBeans: ReadonlySet<string>;
  private readonly explicitLazyBeans: ReadonlySet<string>;
  private readonly memoryOverlays = new Map<string, ParsedSourceFile>();
  private indexedState: IndexedWorkspaceState | undefined;

  /**
   * Creates an {@link AngularTransformCatalog} instance.
   *
   * @param options - Optional workspace, SPI, contract, and pointcut configuration.
   */
  public constructor(public readonly options: AngularTransformCatalogOptions = {}) {
    this.explicitContracts = new Set(options.contracts ?? []);
    this.explicitGenericBeans = new Set(options.genericBeans ?? []);
    this.explicitLazyBeans = new Set(options.lazyBeans ?? []);
  }

  /**
   * Active `@Component` pointcut rules resolved from explicit options or project configuration.
   */
  public get componentPointcuts(): readonly CdiAngularComponentPointcut[] {
    if (this.options.componentPointcuts !== undefined) {
      return this.options.componentPointcuts;
    }
    return this.ensureWorkspaceIndexed()?.componentPointcuts ?? [];
  }

  /**
   * Evicts cached workspace scan state so subsequent transforms re-index workspace files.
   */
  public invalidate(): void {
    this.indexedState = undefined;
  }

  /**
   * Updates or evicts a single `.ts` file in the catalog's incremental workspace cache.
   *
   * @param filePath - Absolute or `rootDir`-relative `.ts` file path.
   * @param options - Optional in-memory source text override.
   */
  public refreshFile(filePath: string, options?: { readonly sourceText?: string }): void {
    const state = this.ensureWorkspaceIndexed();
    if (state === undefined) {
      const normalized = path.resolve(filePath);
      if (options?.sourceText !== undefined) {
        this.memoryOverlays.set(normalized, this.parser.parseFile(normalized, options.sourceText));
      } else {
        this.memoryOverlays.delete(normalized);
      }
      return;
    }

    const canonical = resolveWithinBoundary(state.rootDir, filePath, [state.rootDir]);
    if (options?.sourceText !== undefined) {
      const parsed = this.parser.parseFile(canonical, options.sourceText);
      state.resolver.registerParsedFile(parsed);
      state.parsedByPath.set(canonical, parsed);
    } else if (fs.existsSync(canonical)) {
      const parsed = this.parser.parseFile(canonical, fs.readFileSync(canonical, 'utf8'));
      state.resolver.registerParsedFile(parsed);
      state.parsedByPath.set(canonical, parsed);
    } else {
      state.resolver.evictFile(canonical);
      state.parsedByPath.delete(canonical);
    }
    this.rebuildSymbolSets(state);
  }

  /**
   * Formats a parsed type expression (`Repository<Order>`) into its canonical CDI bridge lookup string.
   *
   * @param target - Unwrapped parsed type expression.
   * @param options - Consumer file path and parsed summary.
   */
  public formatTypeLookupName(
    target: ParsedTypeExpr,
    options: { readonly fromFilePath: string; readonly parsedFile: ParsedSourceFile }
  ): string {
    const resolver = this.createOverlayResolver(options.parsedFile, this.ensureWorkspaceIndexed());
    return formatReadableType(canonicalizeTypeExpr(target, options.fromFilePath, resolver));
  }

  /**
   * Returns `true` when `localIdent` in `options.parsedFile` resolves to a known pure TypeScript `interface` with zero runtime JS exports.
   *
   * @param localIdent - Local imported or declared identifier in the consumer file.
   * @param options - Consumer file path and parsed summary.
   */
  public isSyntheticPureInterfaceSymbol(
    localIdent: string,
    options: { readonly fromFilePath: string; readonly parsedFile: ParsedSourceFile }
  ): boolean {
    const localIface = options.parsedFile.interfaces.get(localIdent);
    if (localIface !== undefined) {
      return localIface.hasContractToken !== true && localIface.hasValueDeclaration !== true;
    }
    const state = this.ensureWorkspaceIndexed();
    const symbolId = this.createOverlayResolver(options.parsedFile, state).resolveSymbol(
      options.fromFilePath,
      localIdent
    );
    const canonicalName = symbolId.slice(symbolId.indexOf('#') + 1);
    if (this.explicitContracts.has(canonicalName)) {
      return true;
    }
    return state?.pureInterfaceSymbolIds.has(symbolId) === true;
  }

  /**
   * Returns `true` when `localIdent` in `options.parsedFile` resolves to a known `@Lazy()` CDI bean class.
   *
   * @param localIdent - Local imported or declared identifier in the consumer file.
   * @param options - Consumer file path and parsed summary.
   */
  public isLazyBeanSymbol(
    localIdent: string,
    options: { readonly fromFilePath: string; readonly parsedFile: ParsedSourceFile }
  ): boolean {
    const state = this.ensureWorkspaceIndexed();
    const symbolId = this.createOverlayResolver(options.parsedFile, state).resolveSymbol(
      options.fromFilePath,
      localIdent
    );
    const canonicalName = symbolId.slice(symbolId.indexOf('#') + 1);
    return this.matchesLazyBeanSymbol(localIdent, symbolId, canonicalName, options.parsedFile, state);
  }

  /**
   * Resolves `defineContract<T>(...)` lookup metadata when `localIdent` references a known CDI contract token; returns `undefined` otherwise.
   *
   * @param localIdent - Local imported or declared identifier in the consumer file.
   * @param options - Consumer file path and parsed summary.
   */
  public resolveContractTokenInfo(
    localIdent: string,
    options: { readonly fromFilePath: string; readonly parsedFile: ParsedSourceFile }
  ): ResolvedContractTokenInfo | undefined {
    const state = this.ensureWorkspaceIndexed();
    const resolver = this.createOverlayResolver(options.parsedFile, state);
    const localToken = options.parsedFile.contractTokens.get(localIdent);
    if (localToken !== undefined) {
      const lookupName =
        localToken.targetType !== undefined
          ? formatReadableType(canonicalizeTypeExpr(localToken.targetType, options.fromFilePath, resolver))
          : localToken.contractName;
      return { lookupName, qualifier: localToken.qualifier };
    }
    const symbolId = resolver.resolveSymbol(options.fromFilePath, localIdent);
    return state?.contractTokenBySymbolId.get(symbolId);
  }

  /**
   * Classifies a consumer value token (`PaymentGateway`, `Repository<Order>`) as a CDI lookup target or `undefined` when it is a standard Angular token.
   *
   * @param rawTokenIdent - Dotted identifier written in expression position.
   * @param options - File context, parsed summary, generic type arguments, qualifier flag, and optional `ts.Program`.
   */
  public classifyValueToken(
    rawTokenIdent: string,
    options: ClassifyTokenExpressionOptions
  ): ClassifiedCdiToken | undefined {
    const state = this.ensureWorkspaceIndexed();
    const symbolId = this.createOverlayResolver(options.parsedFile, state).resolveSymbol(
      options.fromFilePath,
      rawTokenIdent
    );
    const canonicalName = symbolId.slice(symbolId.indexOf('#') + 1);
    const hasTypeArgs = (options.typeArgs?.length ?? 0) > 0;
    const lookupName = hasTypeArgs
      ? this.formatTypeLookupName(
          { kind: 'ref', name: rawTokenIdent, typeArgs: options.typeArgs as readonly ParsedTypeExpr[] },
          { fromFilePath: options.fromFilePath, parsedFile: options.parsedFile }
        )
      : canonicalName;

    const localIface = options.parsedFile.interfaces.get(rawTokenIdent);
    if (localIface !== undefined) {
      const pureLocal = localIface.hasContractToken !== true && localIface.hasValueDeclaration !== true;
      if (pureLocal) {
        return { lookupName, syntheticValueImport: true };
      }
      return hasTypeArgs || options.hasExplicitQualifier ? { lookupName, syntheticValueImport: false } : undefined;
    }

    if (this.matchesLazyBeanSymbol(rawTokenIdent, symbolId, canonicalName, options.parsedFile, state)) {
      return { lookupName, syntheticValueImport: false, demotableValueImport: true };
    }

    if (
      hasTypeArgs &&
      options.parsedFile.classes.some(cls => cls.name === rawTokenIdent && cls.typeParameters.length > 0)
    ) {
      return { lookupName, syntheticValueImport: false };
    }

    if (this.explicitContracts.has(canonicalName)) {
      return { lookupName, syntheticValueImport: true };
    }
    if (hasTypeArgs && this.explicitGenericBeans.has(canonicalName)) {
      return { lookupName, syntheticValueImport: false };
    }

    const originPath = symbolId.slice(0, symbolId.indexOf('#'));
    const overlayIface = this.memoryOverlays.get(originPath)?.interfaces.get(canonicalName);
    if (
      overlayIface !== undefined &&
      overlayIface.hasContractToken !== true &&
      overlayIface.hasValueDeclaration !== true
    ) {
      return { lookupName, syntheticValueImport: true };
    }

    if (state !== undefined) {
      if (state.pureInterfaceSymbolIds.has(symbolId)) {
        return { lookupName, syntheticValueImport: true };
      }
      if (hasTypeArgs && state.genericBeanSymbolIds.has(symbolId)) {
        return { lookupName, syntheticValueImport: false };
      }
      if (
        options.hasExplicitQualifier &&
        (state.companionInterfaceSymbolIds.has(symbolId) || state.cdiBeanSymbolIds.has(symbolId))
      ) {
        return { lookupName, syntheticValueImport: false };
      }
    }

    if (options.program !== undefined && options.expressionNode !== undefined && options.sourceFile !== undefined) {
      const semantic = this.semanticClassifier.classifySymbol(lookupName, {
        sourceFile: options.sourceFile,
        fromFilePath: options.fromFilePath,
        expressionNode: options.expressionNode,
        hasExplicitQualifier: options.hasExplicitQualifier,
        program: options.program
      });
      if (semantic !== undefined) {
        return semantic;
      }
    }

    return options.hasExplicitQualifier ? { lookupName, syntheticValueImport: false } : undefined;
  }

  /**
   * Resolves a pointcut `from` specifier into an import module specifier valid from `options.consumerFilePath`.
   *
   * @param fromSpecifier - Configured `from` specifier on a pointcut directive.
   * @param options - Consumer file path and optional import extension override.
   */
  public resolvePointcutModuleSpecifier(fromSpecifier: string, options: ResolvePointcutSpecifierOptions): string {
    if (!fromSpecifier.startsWith('.')) {
      return fromSpecifier;
    }
    const state = this.ensureWorkspaceIndexed();
    const defaultExtMode: ImportExtensionMode =
      state !== undefined ? state.importExtension : (this.options.importExtension ?? 'auto');
    const extMode = options.importExtension ?? defaultExtMode;
    const extSuffix = resolveExtensionSuffix(extMode, { prefersJs: state?.prefersJsExtension ?? false });
    const stripped = fromSpecifier.replace(/\.(?:ts|js)$/, '');
    if (state === undefined) {
      return `${stripped}${extSuffix}`;
    }
    const targetAbs = path.resolve(state.rootDir, stripped);
    const consumerAbs = path.resolve(state.rootDir, options.consumerFilePath);
    let rel = path.relative(path.dirname(consumerAbs), targetAbs).split(path.sep).join('/');
    if (!rel.startsWith('.')) {
      rel = `./${rel}`;
    }
    return `${rel}${extSuffix}`;
  }

  /**
   * Returns `true` when `fromSpecifier` resolves to `options.consumerFilePath` itself (preventing circular self-`hostDirectives` injection).
   *
   * @param fromSpecifier - Configured `from` specifier on a pointcut directive.
   * @param options - Active consumer `.ts` file path wrapper.
   */
  public isSamePointcutTargetFile(fromSpecifier: string, options: { readonly consumerFilePath: string }): boolean {
    const state = this.ensureWorkspaceIndexed();
    if (!(fromSpecifier.startsWith('.') && state !== undefined)) {
      return false;
    }
    const targetNoExt = path.resolve(state.rootDir, fromSpecifier).replace(/\.(?:ts|js)$/, '');
    const consumerNoExt = path.resolve(state.rootDir, options.consumerFilePath).replace(/\.(?:ts|js)$/, '');
    return targetNoExt === consumerNoExt;
  }

  private ensureWorkspaceIndexed(): IndexedWorkspaceState | undefined {
    if (this.options.rootDir === undefined) {
      return undefined;
    }
    if (this.indexedState !== undefined) {
      return this.indexedState;
    }
    const rootDir = normalizeRootPath(this.options.rootDir);
    const projectCfg = loadProjectConfig(rootDir);
    const scanEntries = this.options.scan ?? projectCfg.scan ?? ['src'];
    const scanPaths = scanEntries.map(entry => resolveWithinBoundary(rootDir, entry, [rootDir]));
    const tsconfig = this.options.tsconfig ?? projectCfg.tsconfig;
    const excludeGlobs = this.options.exclude ?? projectCfg.exclude;
    const resolver = new WorkspaceModuleResolver(rootDir, this.parser, tsconfig, scanPaths);

    const filePaths = this.scanner.scanFiles(scanPaths, { rootDir, excludeGlobs });
    const initialParsed: ParsedSourceFile[] = [];
    for (const fp of filePaths) {
      const parsed = this.parser.parseFile(fp, fs.readFileSync(fp, 'utf8'));
      resolver.registerParsedFile(parsed);
      initialParsed.push(parsed);
    }

    const prepared = prepareSpiAndExtensions({
      rootDir,
      resolver,
      parser: this.parser,
      initialParsedFiles: initialParsed,
      spiPackages: this.options.spiPackages ?? projectCfg.spiPackages,
      autoDiscoverPackages: this.options.autoDiscoverPackages ?? projectCfg.autoDiscoverPackages ?? true,
      loadServicesJson: true,
      readOnlyCheck: true
    });

    const parsedByPath = new Map<string, ParsedSourceFile>();
    for (const parsed of prepared.parsedFiles) {
      parsedByPath.set(parsed.filePath, parsed);
    }

    const state: IndexedWorkspaceState = {
      rootDir,
      resolver,
      parsedByPath,
      pureInterfaceSymbolIds: new Set<SymbolId>(),
      companionInterfaceSymbolIds: new Set<SymbolId>(),
      genericBeanSymbolIds: new Set<SymbolId>(),
      cdiBeanSymbolIds: new Set<SymbolId>(),
      lazyBeanSymbolIds: new Set<SymbolId>(),
      contractTokenBySymbolId: new Map<SymbolId, ResolvedContractTokenInfo>(),
      componentPointcuts:
        this.options.componentPointcuts ??
        projectCfg.plugins?.angular?.componentPointcuts ??
        projectCfg.angular?.componentPointcuts ??
        [],
      importExtension: this.options.importExtension ?? projectCfg.importExtension ?? 'auto',
      prefersJsExtension: resolver.prefersJsExtension
    };
    this.rebuildSymbolSets(state);
    this.indexedState = state;
    return state;
  }

  private createOverlayResolver(
    parsedFile: ParsedSourceFile,
    state: IndexedWorkspaceState | undefined
  ): ConsumerOverlayModuleResolver {
    return new ConsumerOverlayModuleResolver(parsedFile, {
      backingResolver: state?.resolver,
      memoryOverlays: this.memoryOverlays
    });
  }

  private matchesLazyBeanSymbol(
    rawTokenIdent: string,
    symbolId: SymbolId,
    canonicalName: string,
    parsedFile: ParsedSourceFile,
    state: IndexedWorkspaceState | undefined
  ): boolean {
    if (parsedFile.classes.some(cls => cls.name === rawTokenIdent && cls.lazy)) {
      return true;
    }
    if (this.explicitLazyBeans.has(canonicalName)) {
      return true;
    }
    const originPath = symbolId.slice(0, symbolId.indexOf('#'));
    if (this.memoryOverlays.get(originPath)?.classes.some(cls => cls.name === canonicalName && cls.lazy) === true) {
      return true;
    }
    return state?.lazyBeanSymbolIds.has(symbolId) === true;
  }

  private rebuildSymbolSets(state: IndexedWorkspaceState): void {
    state.pureInterfaceSymbolIds.clear();
    state.companionInterfaceSymbolIds.clear();
    state.genericBeanSymbolIds.clear();
    state.cdiBeanSymbolIds.clear();
    state.lazyBeanSymbolIds.clear();
    state.contractTokenBySymbolId.clear();

    for (const parsed of state.parsedByPath.values()) {
      for (const [ifaceName, iface] of parsed.interfaces.entries()) {
        const symId = `${parsed.filePath}#${ifaceName}`;
        if (iface.hasContractToken === true || iface.hasValueDeclaration === true) {
          state.companionInterfaceSymbolIds.add(symId);
        } else {
          state.pureInterfaceSymbolIds.add(symId);
        }
      }
      for (const cls of parsed.classes) {
        const clsId = `${parsed.filePath}#${cls.name}`;
        state.cdiBeanSymbolIds.add(clsId);
        if (cls.lazy) {
          state.lazyBeanSymbolIds.add(clsId);
        }
        if (cls.typeParameters.length > 0 && !cls.decorator) {
          state.genericBeanSymbolIds.add(clsId);
        }
      }
      for (const [tokenName, tokenMeta] of parsed.contractTokens.entries()) {
        const lookupName =
          tokenMeta.targetType !== undefined
            ? formatReadableType(canonicalizeTypeExpr(tokenMeta.targetType, parsed.filePath, state.resolver))
            : tokenMeta.contractName;
        state.contractTokenBySymbolId.set(`${parsed.filePath}#${tokenName}`, {
          lookupName,
          qualifier: tokenMeta.qualifier
        });
      }
    }
  }
}

/**
 * Creates a reusable {@link AngularTransformCatalog} for multi-file Angular builds, dev servers, or test suites.
 *
 * @param options - Optional workspace, SPI, contract, and pointcut configuration.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createAngularTransformCatalog(options?: AngularTransformCatalogOptions): AngularTransformCatalog {
  return new AngularTransformCatalog(options);
}
