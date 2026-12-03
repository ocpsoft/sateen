/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type ts from 'typescript';
import {
  CdiDeploymentError,
  type CdiDeploymentErrorCode,
  type CdiDiagnosticLocation,
  CdiSecurityError
} from '../errors';
import type { TsAstSourceParser } from './ast-parser';
import type { WorkspaceFileScanner } from './file-scanner';
import type { CanonicalTypeExpr } from './generic-types';
import { collectAllBeanDependencyEdges } from './graph/graph-validation-pipeline';
import { HeritageHierarchyResolver } from './graph/heritage-hierarchy-resolver';
import { BeanGraphBuilder, type ValidatedBeanGraph } from './graph-builder';
import {
  type CdiConfig,
  type ExternalDependencyConfig,
  isAnalyzableFileOrigin,
  type ParsedSourceFile,
  type SymbolId
} from './models';
import { WorkspaceModuleResolver } from './module-resolver';
import { canonicalizeWorkspacePath, resolveWithinBoundary } from './security-paths';
import { prepareSpiAndExtensions, runValidationExtensions } from './spi-loader';
import {
  type ExtractedTestDeploymentChain,
  TestDeploymentChainExtractor,
  type TestLexicalBlockRange
} from './ts-plugin/test-deployment-chain-extractor';
import { TestDeploymentDiagnosticMapper } from './ts-plugin/test-deployment-diagnostic-mapper';
import {
  TestDeploymentUnusedBindingDetector,
  type TestDeploymentUsage
} from './ts-plugin/test-deployment-unused-binding-detector';
import type { TypeCheckerFallbackResolver } from './typechecker-bridge';

const ALL_DEPLOYMENT_LOOKUP_METHODS = new Set(['get', 'getAsync', 'getByName', 'getByNameAsync', 'getAllByName']);

/**
 * Execution context passed into {@link TestDeploymentCallSiteAnalyzer.analyzeTestFile}.
 */
export type AnalyzeTestDeploymentOptions = {
  /** Optional host TypeScript `Program` supplying in-memory `SourceFile` buffers. */
  readonly program?: ts.Program;
  /** Optional map of canonical workspace file paths to live UTF-16 buffer text when `program` is omitted. */
  readonly workspaceBuffers?: ReadonlyMap<string, string>;
  /** Optional callback resolving a cached syntax `ts.SourceFile` for a canonical path. */
  readonly resolveSourceFile?: (canonicalPath: string) => ts.SourceFile | undefined;
  /** Parsed TypeScript `SourceFile` of the `.test.ts` or `.spec.ts` buffer under analysis. */
  readonly targetSf: ts.SourceFile;
  /** Canonical filesystem path of `targetSf`. */
  readonly canonicalTestFile: string;
  /** Active project {@link CdiConfig}. */
  readonly config: CdiConfig;
  /** Numeric IDE diagnostic code lookup keyed by {@link CdiDeploymentErrorCode}. */
  readonly diagnosticCodes: Readonly<Record<CdiDeploymentErrorCode, number>>;
  /** Cached syntax parser callback returning a {@link ParsedSourceFile} for `(canonicalPath, sourceText)`. */
  readonly parseCached: (canonicalPath: string, sourceText: string) => ParsedSourceFile;
};

/**
 * Statically analyzes isolated `TestDeployment.create(...)...boot()` / `.validate()` / `.expectFailure(...)` micro-deployments
 * and downstream `deployment.get(...)` / `deployment.resolve(...)` lookups inside live unsaved `.test.ts` and `.spec.ts` editor buffers.
 */
export class TestDeploymentCallSiteAnalyzer {
  private readonly chainExtractor: TestDeploymentChainExtractor;
  private readonly diagnosticMapper: TestDeploymentDiagnosticMapper;
  private readonly unusedDetector: TestDeploymentUnusedBindingDetector;

  /**
   * Creates a static analyzer for `TestDeployment` call sites in test source buffers.
   *
   * @param tsModule - Active TypeScript compiler API instance.
   * @param rootDir - Canonical workspace project root directory.
   * @param parser - Shared AST source parser.
   * @param fileScanner - Workspace filesystem source scanner.
   * @param typeCheckerResolver - Hybrid TypeChecker fallback resolver.
   */
  public constructor(
    private readonly tsModule: typeof ts,
    private readonly rootDir: string,
    private readonly parser: TsAstSourceParser,
    private readonly fileScanner: WorkspaceFileScanner,
    private readonly typeCheckerResolver: TypeCheckerFallbackResolver
  ) {
    this.chainExtractor = new TestDeploymentChainExtractor(tsModule);
    this.diagnosticMapper = new TestDeploymentDiagnosticMapper(tsModule);
    this.unusedDetector = new TestDeploymentUnusedBindingDetector(tsModule);
  }

  /**
   * Analyzes all static, non-suppressed `TestDeployment` chains in `options.targetSf` and returns `@sateen` `ts.Diagnostic` squiggles.
   *
   * @param options - Source buffer, workspace overlays, project config, and diagnostic code table.
   */
  public analyzeTestFile(options: AnalyzeTestDeploymentOptions): readonly ts.Diagnostic[] {
    const { program, targetSf, canonicalTestFile, config, diagnosticCodes, parseCached } = options;
    const chains = this.chainExtractor.collectChains(targetSf, diagnosticCodes);
    if (chains.length === 0) {
      return [];
    }

    const sourceFileByCanonicalPath = new Map<string, ts.SourceFile>();
    sourceFileByCanonicalPath.set(canonicalTestFile, targetSf);
    const workspaceBuffers = new Map<string, string>();
    if (program !== undefined) {
      for (const sf of program.getSourceFiles()) {
        if (sf.isDeclarationFile) {
          continue;
        }
        const canonicalPath = canonicalizeWorkspacePath(sf.fileName);
        sourceFileByCanonicalPath.set(canonicalPath, sf);
        if (canonicalPath.startsWith(`${this.rootDir}${path.sep}`)) {
          workspaceBuffers.set(canonicalPath, sf.text);
        }
      }
    } else {
      for (const [canonicalPath, text] of (options.workspaceBuffers as ReadonlyMap<string, string>).entries()) {
        workspaceBuffers.set(canonicalPath, text);
      }
    }

    const baseTestParsed = parseCached(canonicalTestFile, targetSf.text);
    const blockRanges = this.chainExtractor.collectBlockRanges(targetSf);
    const diagnostics: ts.Diagnostic[] = [];

    for (const chain of chains) {
      this.analyzeSingleChain(
        chain,
        targetSf,
        canonicalTestFile,
        baseTestParsed,
        blockRanges,
        sourceFileByCanonicalPath,
        options.resolveSourceFile,
        workspaceBuffers,
        config,
        diagnosticCodes,
        parseCached,
        diagnostics
      );
    }

    return this.diagnosticMapper.mergeDiagnostics(diagnostics);
  }

  private analyzeSingleChain(
    chain: ExtractedTestDeploymentChain,
    targetSf: ts.SourceFile,
    canonicalTestFile: string,
    baseTestParsed: ParsedSourceFile,
    blockRanges: readonly TestLexicalBlockRange[],
    sourceFileByCanonicalPath: Map<string, ts.SourceFile>,
    resolveSourceFile: ((canonicalPath: string) => ts.SourceFile | undefined) | undefined,
    workspaceBuffers: ReadonlyMap<string, string>,
    config: CdiConfig,
    diagnosticCodes: Readonly<Record<CdiDeploymentErrorCode, number>>,
    parseCached: (canonicalPath: string, sourceText: string) => ParsedSourceFile,
    diagnostics: ts.Diagnostic[]
  ): void {
    const callOffset = chain.terminalCall.getStart(targetSf);
    const filteredTestParsed = this.chainExtractor.filterTestFileByLexicalScope(
      baseTestParsed,
      blockRanges,
      callOffset
    );

    const resolvedScans = chain.scanDirs.map(dir => resolveWithinBoundary(this.rootDir, dir, [this.rootDir]));
    const allowedRoots = [...resolvedScans, path.dirname(canonicalTestFile)];
    const archiveResolver = new WorkspaceModuleResolver(this.rootDir, this.parser, config.tsconfig, allowedRoots);
    const fileOverlays = new Map<string, string>(workspaceBuffers);

    const allWorkspaceParsed = new Map<string, ParsedSourceFile>();
    for (const scannedPath of this.fileScanner.scanFiles(resolvedScans)) {
      const text = workspaceBuffers.get(scannedPath) ?? fs.readFileSync(scannedPath, 'utf8');
      const parsed = parseCached(scannedPath, text);
      allWorkspaceParsed.set(scannedPath, parsed);
      archiveResolver.registerParsedFile(parsed);
    }
    for (const [bufPath, bufText] of workspaceBuffers.entries()) {
      if (
        bufPath !== canonicalTestFile &&
        !this.fileScanner.isExcludedSourceFile(bufPath, { rootDir: this.rootDir, excludeGlobs: config.exclude })
      ) {
        const parsed = parseCached(bufPath, bufText);
        allWorkspaceParsed.set(bufPath, parsed);
        archiveResolver.registerParsedFile(parsed);
      }
    }
    allWorkspaceParsed.set(canonicalTestFile, filteredTestParsed);
    archiveResolver.registerParsedFile(filteredTestParsed);

    const argumentNodesBySymbolId = new Map<SymbolId, ts.Node[]>();
    const classArgBySym = new Map<SymbolId, readonly ts.Identifier[]>();
    const altArgBySym = new Map<SymbolId, readonly ts.Identifier[]>();
    const explicitRootSymbolIds = new Set<SymbolId>();
    const chainDiagnostics: ts.Diagnostic[] = [];

    const appendArgNodes = (symId: SymbolId, nodes: readonly ts.Node[]): void => {
      const existing = argumentNodesBySymbolId.get(symId);
      if (existing !== undefined) {
        existing.push(...nodes);
      } else {
        argumentNodesBySymbolId.set(symId, [...nodes]);
      }
    };

    try {
      const allowedClassIds = new Set<SymbolId>();
      const forcedAlternativeIds = new Set<SymbolId>();
      const seedFiles = new Set<string>([canonicalTestFile]);

      for (const ident of chain.addedIdentifiers) {
        const resolvedSym = archiveResolver.resolveSymbol(canonicalTestFile, ident);
        const hashIdx = resolvedSym.indexOf('#');
        const filePart = resolvedSym.slice(0, hashIdx);
        const symPart = resolvedSym.slice(hashIdx + 1);
        if (!isAnalyzableFileOrigin(filePart)) {
          continue;
        }
        const argNodes = chain.addedArgumentNodes.get(ident) as readonly ts.Identifier[];
        const targetParsed = archiveResolver.getParsedFile(filePart) as ParsedSourceFile;
        const contractToken = targetParsed.contractTokens.get(symPart);
        if (contractToken !== undefined) {
          const canonContract = this.diagnosticMapper.resolveContractTargetExpr(
            contractToken,
            filePart,
            archiveResolver
          );
          const symContract = canonContract as Extract<CanonicalTypeExpr, { readonly kind: 'symbol' }>;
          allowedClassIds.add(symContract.symbolId);
          appendArgNodes(symContract.symbolId, argNodes);
          if (chain.rootIdentifiers.has(ident)) {
            explicitRootSymbolIds.add(symContract.symbolId);
          }
          seedFiles.add(symContract.symbolId.slice(0, symContract.symbolId.indexOf('#')));
          continue;
        }
        allowedClassIds.add(resolvedSym);
        appendArgNodes(resolvedSym, argNodes);
        const clsNodes = chain.classArgumentNodes.get(ident);
        if (clsNodes !== undefined) {
          classArgBySym.set(resolvedSym, clsNodes);
        }
        const altNodes = chain.alternativeArgumentNodes.get(ident);
        if (altNodes !== undefined) {
          altArgBySym.set(resolvedSym, altNodes);
        }
        if (chain.alternativeIdentifiers.has(ident)) {
          forcedAlternativeIds.add(resolvedSym);
        }
        if (chain.rootIdentifiers.has(ident)) {
          explicitRootSymbolIds.add(resolvedSym);
        }
        seedFiles.add(filePart);
      }

      const relevantFilesMap = this.crawlRelevantFiles(seedFiles, allWorkspaceParsed, archiveResolver);
      let activeFiles: readonly ParsedSourceFile[] = [...relevantFilesMap.values()];
      let effectiveExternals: readonly ExternalDependencyConfig[] = chain.programmaticExternals;
      const effectiveExtensions = config.extensions ?? [];

      if (chain.spiPackages.length > 0 || chain.serviceProviders.length > 0 || effectiveExtensions.length > 0) {
        const prepared = prepareSpiAndExtensions({
          rootDir: this.rootDir,
          resolver: archiveResolver,
          parser: this.parser,
          initialParsedFiles: activeFiles,
          spiPackages: chain.spiPackages,
          autoDiscoverPackages: false,
          loadServicesJson: false,
          services: chain.serviceProviders,
          externals: chain.programmaticExternals,
          extensions: effectiveExtensions,
          readOnlyCheck: true,
          fileOverlays
        });
        activeFiles = prepared.parsedFiles;
        effectiveExternals = prepared.externals;
        for (const injectedId of prepared.injectedSymbolIds) {
          allowedClassIds.add(injectedId);
          for (const spNode of chain.serviceProviderNodes) {
            if (injectedId.endsWith(`#${spNode.implementation}`)) {
              appendArgNodes(injectedId, [spNode.node]);
            }
          }
          for (const [pkgName, pkgDir] of prepared.spiPackageDirs.entries()) {
            const canonPkgDir = canonicalizeWorkspacePath(pkgDir);
            if (injectedId.startsWith(`pkg://${pkgName}#`) || injectedId.startsWith(`${canonPkgDir}${path.sep}`)) {
              for (const [spec, nodes] of chain.spiPackageNodes.entries()) {
                const absSpec = canonicalizeWorkspacePath(path.resolve(this.rootDir, spec));
                if (spec === pkgName || absSpec === canonPkgDir || absSpec.startsWith(`${canonPkgDir}${path.sep}`)) {
                  appendArgNodes(injectedId, nodes);
                }
              }
            }
          }
        }
      }

      const typeResolved = this.typeCheckerResolver.resolveIfNeeded(activeFiles, archiveResolver, {
        rootDir: this.rootDir,
        tsconfigPath: config.tsconfig,
        mode: chain.typeResolution,
        fileOverlays,
        relevantClassIds: allowedClassIds
      });
      activeFiles = typeResolved.files;

      const builder = new BeanGraphBuilder(archiveResolver);
      const graph = builder.build(activeFiles, {
        discoveryMode: chain.discoveryMode,
        defaultUnannotatedScope: chain.defaultUnannotatedScope,
        allowedClasses: allowedClassIds,
        forcedAlternatives: forcedAlternativeIds,
        programmaticExternals: effectiveExternals,
        profiles: chain.profiles.length > 0 ? chain.profiles : undefined,
        resolveTypeProgram: () =>
          this.typeCheckerResolver.getOrCreateProgram(activeFiles, {
            rootDir: this.rootDir,
            tsconfigPath: config.tsconfig,
            fileOverlays,
            relevantClassIds: allowedClassIds
          })
      });

      runValidationExtensions(graph, effectiveExtensions, {
        rootDir: this.rootDir,
        readOnlyCheck: true,
        fileOverlays
      });

      if (chain.terminalMethodName !== 'validate' && !chain.hasDynamicExternals) {
        this.validateRequiredRootExternals(graph, chain.boundRootExternals);
      }

      const usage: TestDeploymentUsage =
        chain.terminalMethodName === 'expectFailure'
          ? {
              hasDeploymentVar: false,
              escaped: false,
              hasDynamicLookup: false,
              queriedIds: new Set(),
              queriedNames: new Set()
            }
          : this.inspectAndValidateDownstream(
              chain.terminalCall,
              chain.terminalMethodName === 'boot',
              targetSf,
              canonicalTestFile,
              graph,
              activeFiles,
              archiveResolver,
              diagnosticCodes,
              chainDiagnostics
            );

      if (!chain.hasDynamicExternals) {
        this.unusedDetector.detectUnusedBindings({
          terminalMethodName: chain.terminalMethodName,
          warnUnusedBindings: chain.warnUnusedBindings,
          usage,
          targetSf,
          graph,
          activeFiles,
          resolver: archiveResolver,
          classArgumentNodes: classArgBySym,
          alternativeArgumentNodes: altArgBySym,
          explicitRootSymbolIds,
          boundExternalKeyNodes: chain.boundExternalKeyNodes,
          programmaticExternalNames: new Set(chain.programmaticExternals.map(ext => ext.name)),
          diagnosticCodes,
          diagnostics: chainDiagnostics
        });
      }
    } catch (rawErr) {
      const err =
        rawErr instanceof CdiDeploymentError
          ? rawErr
          : rawErr instanceof CdiSecurityError
            ? new CdiDeploymentError('CONFIGURATION_ERROR', rawErr.message)
            : undefined;
      if (err !== undefined) {
        if (resolveSourceFile !== undefined) {
          const errLocations = [...(err.location !== undefined ? [err.location] : []), ...(err.relatedLocations ?? [])];
          for (const loc of errLocations) {
            if (!(loc.filePath.startsWith('pkg://') || sourceFileByCanonicalPath.has(loc.filePath))) {
              const externalSf = resolveSourceFile(loc.filePath);
              if (externalSf !== undefined) {
                sourceFileByCanonicalPath.set(loc.filePath, externalSf);
              }
            }
          }
        }
        const mappedDiagnostics = this.diagnosticMapper.mapChainError(err, {
          terminalMethodIdent: chain.terminalMethodIdent,
          targetSf,
          canonicalTestFile,
          argumentNodesBySymbolId,
          spiPackageNodes: chain.spiPackageNodes,
          serviceProviderNodes: chain.serviceProviderNodes,
          externalKeyNodes: chain.boundExternalKeyNodes,
          sourceFileByCanonicalPath,
          diagnosticCodes
        });
        for (const diag of mappedDiagnostics) {
          chainDiagnostics.push(diag);
        }
      }
    }

    for (const diag of chainDiagnostics) {
      if (!chain.expectedFailureNumericCodes.has(diag.code)) {
        diagnostics.push(diag);
      }
    }
  }

  private crawlRelevantFiles(
    seedFiles: ReadonlySet<string>,
    allWorkspaceParsed: ReadonlyMap<string, ParsedSourceFile>,
    resolver: WorkspaceModuleResolver
  ): ReadonlyMap<string, ParsedSourceFile> {
    const visited = new Map<string, ParsedSourceFile>();
    const queued = new Set<string>(seedFiles);
    const queue = [...seedFiles];

    for (const currentPath of queue) {
      const parsed = resolver.getParsedFile(currentPath) as ParsedSourceFile;
      visited.set(parsed.filePath, parsed);

      const specifiers = new Set<string>();
      for (const imp of parsed.imports.values()) {
        specifiers.add(imp.moduleSpecifier);
      }
      for (const reExp of parsed.reExports) {
        specifiers.add(reExp.moduleSpecifier);
      }
      for (const spec of specifiers) {
        const resolvedMod = resolver.resolveModuleFile(parsed.filePath, spec);
        if (resolvedMod !== undefined && !queued.has(resolvedMod)) {
          queued.add(resolvedMod);
          queue.push(resolvedMod);
        }
      }
    }

    for (const parsed of allWorkspaceParsed.values()) {
      if (
        parsed.externals.length > 0 ||
        parsed.typeOnlyDeclarations.size > 0 ||
        parsed.boundInterceptorFactories.size > 0 ||
        parsed.boundQualifierFactories.size > 0 ||
        parsed.boundScopeFactories.size > 0 ||
        parsed.stereotypes.size > 0
      ) {
        visited.set(parsed.filePath, parsed);
      }
    }

    return visited;
  }

  private validateRequiredRootExternals(graph: ValidatedBeanGraph, boundRootExternals: ReadonlySet<string>): void {
    for (const slot of graph.externals) {
      if (slot.optional === true || boundRootExternals.has(slot.propertyName)) {
        continue;
      }
      const consumerLocations: CdiDiagnosticLocation[] = [];
      for (const bean of graph.beans.values()) {
        for (const dep of collectAllBeanDependencyEdges(bean)) {
          if (
            dep.kind === 'external' &&
            dep.externalScope === undefined &&
            dep.externalProperty === slot.propertyName
          ) {
            consumerLocations.push(dep.location as CdiDiagnosticLocation);
          }
        }
      }
      if (consumerLocations.length > 0) {
        throw new CdiDeploymentError(
          'MISSING_BINDING',
          `Missing external value '${slot.propertyName}' in TestDeployment. Call .bindExternal('${slot.propertyName}', ...).`,
          consumerLocations[0],
          consumerLocations.length > 1 ? consumerLocations.slice(1) : undefined
        );
      }
    }
  }

  private inspectAndValidateDownstream(
    terminalCall: ts.CallExpression,
    validateBootLookups: boolean,
    targetSf: ts.SourceFile,
    canonicalTestFile: string,
    graph: ValidatedBeanGraph,
    activeFiles: readonly ParsedSourceFile[],
    resolver: WorkspaceModuleResolver,
    diagnosticCodes: Readonly<Record<CdiDeploymentErrorCode, number>>,
    diagnostics: ts.Diagnostic[]
  ): TestDeploymentUsage {
    const queriedIds = new Set<SymbolId>();
    const queriedNames = new Set<string>();
    let parentNode: ts.Node = terminalCall.parent;
    while (this.tsModule.isAwaitExpression(parentNode) || this.tsModule.isParenthesizedExpression(parentNode)) {
      parentNode = parentNode.parent;
    }
    if (!(this.tsModule.isVariableDeclaration(parentNode) && this.tsModule.isIdentifier(parentNode.name))) {
      return { hasDeploymentVar: false, escaped: false, hasDynamicLookup: false, queriedIds, queriedNames };
    }
    const deploymentNameNode = parentNode.name;
    const deploymentVarName = deploymentNameNode.text;
    const scopeRoot = this.findEnclosingBlockOrSourceFile(parentNode);
    const heritage = new HeritageHierarchyResolver(resolver);
    const potentialCandidates = this.diagnosticMapper.buildInterfaceHintCandidates(graph, activeFiles);
    const receivers = new Set<string>([deploymentVarName]);
    let escaped = false;
    let hasDynamicLookup = false;

    const recordQueriedIdentifier = (identName: string): void => {
      const resolvedSym = resolver.resolveSymbol(canonicalTestFile, identName);
      queriedIds.add(resolvedSym);
      const hashIdx = resolvedSym.indexOf('#');
      const filePart = resolvedSym.slice(0, hashIdx);
      const symPart = resolvedSym.slice(hashIdx + 1);
      queriedNames.add(symPart);
      const token = isAnalyzableFileOrigin(filePart)
        ? resolver.getParsedFile(filePart)?.contractTokens.get(symPart)
        : undefined;
      if (token !== undefined) {
        queriedNames.add(token.contractName);
        const cExpr = this.diagnosticMapper.resolveContractTargetExpr(token, filePart, resolver);
        if (cExpr.kind === 'symbol') {
          queriedIds.add(cExpr.symbolId);
        }
      }
    };

    const visit = (node: ts.Node): void => {
      if (this.tsModule.isIdentifier(node) && node.text === deploymentVarName && node !== deploymentNameNode) {
        if (!(this.tsModule.isPropertyAccessExpression(node.parent) && node.parent.expression === node)) {
          escaped = true;
        }
      }
      if (
        this.tsModule.isCallExpression(node) &&
        this.tsModule.isPropertyAccessExpression(node.expression) &&
        this.tsModule.isIdentifier(node.expression.expression)
      ) {
        const receiverText = node.expression.expression.text;
        const methodName = node.expression.name.text;
        if (receivers.has(receiverText)) {
          const lastArg = node.arguments.at(-1);
          if (
            methodName === 'runScope' &&
            lastArg !== undefined &&
            this.tsModule.isFunctionLike(lastArg) &&
            lastArg.parameters.length > 0 &&
            this.tsModule.isIdentifier(lastArg.parameters[0].name)
          ) {
            receivers.add(lastArg.parameters[0].name.text);
          } else if (
            methodName === 'beginScope' &&
            this.tsModule.isVariableDeclaration(node.parent) &&
            this.tsModule.isIdentifier(node.parent.name)
          ) {
            receivers.add(node.parent.name.text);
          } else if (ALL_DEPLOYMENT_LOOKUP_METHODS.has(methodName) && node.arguments.length >= 1) {
            const arg0 = node.arguments[0];
            if (this.tsModule.isStringLiteral(arg0)) {
              queriedNames.add(arg0.text);
            } else if (this.tsModule.isIdentifier(arg0)) {
              recordQueriedIdentifier(arg0.text);
            } else {
              hasDynamicLookup = true;
            }
          } else if (methodName === 'resolve' && node.arguments.length >= 1) {
            const arg0 = node.arguments[0];
            if (this.tsModule.isObjectLiteralExpression(arg0)) {
              for (const prop of arg0.properties) {
                if (this.tsModule.isPropertyAssignment(prop) && this.tsModule.isIdentifier(prop.initializer)) {
                  recordQueriedIdentifier(prop.initializer.text);
                } else if (this.tsModule.isShorthandPropertyAssignment(prop)) {
                  recordQueriedIdentifier(prop.name.text);
                } else {
                  hasDynamicLookup = true;
                }
              }
            } else {
              hasDynamicLookup = true;
            }
          }
        }
        if (
          validateBootLookups &&
          receiverText === deploymentVarName &&
          node.arguments.length >= 1 &&
          !this.chainExtractor.isSuppressedNode(node, targetSf) &&
          (methodName === 'get' ||
            methodName === 'getAsync' ||
            methodName === 'getByName' ||
            methodName === 'getByNameAsync')
        ) {
          this.diagnosticMapper.validateLookupCall(node, {
            methodName,
            targetSf,
            canonicalTestFile,
            graph,
            resolver,
            heritage,
            potentialCandidates,
            diagnosticCodes,
            diagnostics
          });
        }
      }
      this.tsModule.forEachChild(node, visit);
    };

    this.tsModule.forEachChild(scopeRoot, visit);
    return { hasDeploymentVar: true, escaped, hasDynamicLookup, queriedIds, queriedNames };
  }

  private findEnclosingBlockOrSourceFile(node: ts.Node): ts.Node {
    let current: ts.Node = node.parent;
    while (!(this.tsModule.isBlock(current) || this.tsModule.isSourceFile(current))) {
      current = current.parent;
    }
    return current;
  }
}
