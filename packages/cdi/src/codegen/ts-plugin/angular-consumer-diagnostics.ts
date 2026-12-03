/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import type { CdiDeploymentErrorCode } from '../../errors';
import { formatQualifierSetKey, qualifierSetMatches, resolveStoredQualifiers } from '../../runtime/qualifier-utils';
import { AsyncContractInspector, formatNonAsyncMembersReason } from '../async-contract-inspector';
import { type CanonicalTypeExpr, canonicalizeTypeExpr, formatCanonicalKey, formatReadableType } from '../generic-types';
import { formatMissingInterfaceHint, type InterfaceHintCandidate } from '../graph/candidate-disambiguator';
import { HeritageHierarchyResolver } from '../graph/heritage-hierarchy-resolver';
import type { ResolvedBeanNode, ValidatedBeanGraph } from '../graph-builder';
import {
  type AstSourceSpan,
  isAnalyzableFileOrigin,
  type ModuleResolver,
  type ParsedClassInfo,
  type ParsedConsumerInjection,
  type ParsedSourceFile,
  type SymbolId
} from '../models';
import {
  collectAngularImportBindings,
  collectAngularInterfaceCtorParams,
  isAngularInjectCallee
} from './angular-ast-scanner';
import { type AngularDecoratedConsumerSite, collectAngularDecoratedConsumerSites } from './angular-lazy-site-scanner';

/**
 * Options passed to {@link AngularConsumerAnalyzer.analyzeAstConsumers}.
 */
export type AnalyzeAngularAstOptions = {
  /**
   * Canonical path -> TypeScript `SourceFile` map for open/compiled program files.
   */
  readonly sourceFileByCanonicalPath: ReadonlyMap<string, ts.SourceFile>;

  /**
   * Canonical path -> `ParsedSourceFile` map for workspace source files.
   */
  readonly parsedByCanonicalPath: ReadonlyMap<string, ParsedSourceFile>;

  /**
   * Workspace module resolver populated with the current snapshot.
   */
  readonly resolver: ModuleResolver;

  /**
   * Numeric diagnostic code lookup table.
   */
  readonly diagnosticCodes: Readonly<Record<CdiDeploymentErrorCode, number>>;

  /**
   * Mutable per-file diagnostic map receiving emitted `@sateen` diagnostics.
   */
  readonly diagnosticsByFile: Map<string, ts.Diagnostic[]>;
};

/**
 * Options passed to {@link AngularConsumerAnalyzer.analyzeGraphConsumers}.
 */
export type AnalyzeAngularGraphOptions = AnalyzeAngularAstOptions & {
  /**
   * Validated CDI dependency graph for the current workspace snapshot.
   */
  readonly graph: ValidatedBeanGraph;

  /**
   * All parsed workspace/SPI files included in `graph`.
   */
  readonly activeFiles: readonly ParsedSourceFile[];

  /**
   * Whether `@sateen/plugin-angular` pre-erasure build transform is active for this project.
   */
  readonly angularTransformEnabled: boolean;

  /**
   * Optional lazy TypeScript `Program` provider used by `AsyncContractInspector` for semantic contract fallback.
   */
  readonly getProgram?: () => ts.Program | undefined;
};

/**
 * Analyzes Angular consumer `.ts` files in `tsserver` to emit live diagnostics for `GENERIC_TOKEN_ERASURE`,
 * `LAZY_SYNC_INJECTION`, `ANGULAR_CTOR_INTERFACE`, bare `inject()`, and consumer `MISSING_BINDING` / `AMBIGUOUS_BINDING`.
 */
export class AngularConsumerAnalyzer {
  /**
   * Creates an Angular consumer diagnostic analyzer backed by `tsModule`.
   *
   * @param tsModule - Host TypeScript compiler API object.
   */
  public constructor(private readonly tsModule: typeof ts) {}

  /**
   * Emits AST-level Angular consumer diagnostics (`ANGULAR_CTOR_INTERFACE` and bare zero-argument `inject()`).
   *
   * @param options - Source files, parsed ASTs, module resolver, and diagnostic accumulator.
   */
  public analyzeAstConsumers(options: AnalyzeAngularAstOptions): void {
    const { sourceFileByCanonicalPath, parsedByCanonicalPath, resolver, diagnosticCodes, diagnosticsByFile } = options;

    for (const [canonicalPath, sf] of sourceFileByCanonicalPath.entries()) {
      const parsed = parsedByCanonicalPath.get(canonicalPath);
      if (parsed === undefined) {
        continue;
      }
      const bindings = collectAngularImportBindings(parsed.imports);
      if (
        bindings.classDecorators.size === 0 &&
        bindings.directInjectFns.size === 0 &&
        bindings.angularCoreNamespaces.size === 0
      ) {
        continue;
      }

      for (const hit of collectAngularInterfaceCtorParams(this.tsModule, sf, canonicalPath, bindings, resolver)) {
        const injectCallText = hit.isOptional ? `${hit.cleanTypeText}, { optional: true }` : hit.cleanTypeText;
        const start = hit.param.getStart(sf);
        this.pushDiagnostic(
          diagnosticsByFile,
          canonicalPath,
          sf,
          { start, length: hit.param.getEnd() - start },
          diagnosticCodes.ANGULAR_CTOR_INTERFACE,
          `[CDI:ANGULAR_CTOR_INTERFACE] Angular's compiler erases undecorated interface constructor parameter '${hit.paramName}: ${hit.fullTypeText}'. Prefer field injection 'private readonly ${hit.paramName} = inject(${injectCallText})' (or add '@Inject(${hit.baseIdent})').`
        );
      }

      if (bindings.directInjectFns.size > 0 || bindings.angularCoreNamespaces.size > 0) {
        const walkBareInject = (node: ts.Node): void => {
          if (
            this.tsModule.isCallExpression(node) &&
            isAngularInjectCallee(this.tsModule, node.expression, bindings) &&
            node.arguments.length === 0 &&
            (node.typeArguments === undefined || node.typeArguments.length === 0)
          ) {
            const start = node.getStart(sf);
            this.pushDiagnostic(
              diagnosticsByFile,
              canonicalPath,
              sf,
              { start, length: node.getEnd() - start },
              diagnosticCodes.CONFIGURATION_ERROR,
              "[CDI:CONFIGURATION_ERROR] Pass a token ('inject(MyContract)') or explicit type argument ('inject<MyContract>()')."
            );
          }
          this.tsModule.forEachChild(node, walkBareInject);
        };
        this.tsModule.forEachChild(sf, walkBareInject);
      }
    }
  }

  /**
   * Validates consumer `inject(...)`, `injectLazy(...)`, and `injectLazySignal(...)` call sites against the active `ValidatedBeanGraph`.
   *
   * @param options - Graph, active files, transform flag, resolver, and diagnostic accumulator.
   */
  public analyzeGraphConsumers(options: AnalyzeAngularGraphOptions): void {
    const {
      sourceFileByCanonicalPath,
      parsedByCanonicalPath,
      resolver,
      graph,
      activeFiles,
      angularTransformEnabled,
      getProgram,
      diagnosticCodes,
      diagnosticsByFile
    } = options;

    const heritage = new HeritageHierarchyResolver(resolver);
    const contractInspector = new AsyncContractInspector(resolver, { getProgram, tsModule: this.tsModule });
    const hintCandidates = this.buildHintCandidates(graph, activeFiles);

    for (const [canonicalPath, sf] of sourceFileByCanonicalPath.entries()) {
      const parsed = parsedByCanonicalPath.get(canonicalPath);
      if (parsed === undefined) {
        continue;
      }

      for (const ci of parsed.consumerInjections ?? []) {
        this.validateSingleConsumerInjection(
          ci,
          parsed,
          sf,
          canonicalPath,
          resolver,
          heritage,
          contractInspector,
          graph,
          hintCandidates,
          angularTransformEnabled,
          diagnosticCodes,
          diagnosticsByFile
        );
      }

      for (const site of collectAngularDecoratedConsumerSites(this.tsModule, sf, parsed)) {
        const classSymbolId: SymbolId = `${canonicalPath}#${site.className}`;
        if (graph.beans.has(classSymbolId)) {
          continue;
        }
        this.validateAngularDecoratedSite(
          site,
          parsed,
          sf,
          canonicalPath,
          resolver,
          heritage,
          contractInspector,
          graph,
          diagnosticCodes,
          diagnosticsByFile
        );
      }
    }
  }

  private validateSingleConsumerInjection(
    ci: ParsedConsumerInjection,
    parsed: ParsedSourceFile,
    sf: ts.SourceFile,
    canonicalPath: string,
    resolver: ModuleResolver,
    heritage: HeritageHierarchyResolver,
    contractInspector: AsyncContractInspector,
    graph: ValidatedBeanGraph,
    hintCandidates: readonly InterfaceHintCandidate[],
    angularTransformEnabled: boolean,
    diagnosticCodes: Readonly<Record<CdiDeploymentErrorCode, number>>,
    diagnosticsByFile: Map<string, ts.Diagnostic[]>
  ): void {
    const callText = sf.text.slice(ci.span.start, ci.span.start + ci.span.length);

    if (
      ci.valueTokenIdent !== undefined &&
      ci.target.kind === 'ref' &&
      ci.target.typeArgs.length > 0 &&
      !angularTransformEnabled
    ) {
      const targetExpr = canonicalizeTypeExpr(ci.target, parsed.filePath, resolver);
      const instantiationText = formatReadableType(targetExpr);
      const calleeText = callText.slice(0, callText.indexOf('(')).trim();
      this.pushDiagnostic(
        diagnosticsByFile,
        canonicalPath,
        sf,
        ci.span,
        diagnosticCodes.GENERIC_TOKEN_ERASURE,
        `[CDI:GENERIC_TOKEN_ERASURE] Type arguments on '${calleeText}(${instantiationText})' are erased by standard TypeScript compilation unless '@sateen/plugin-angular' build transform is enabled (or use 'inject<${instantiationText}>()' with transform enabled).`
      );
      return;
    }

    const explicitQualifiers = resolveStoredQualifiers(ci.qualifiers, ci.qualifier);
    let targetExpr: CanonicalTypeExpr;
    let requestedQualifiers = explicitQualifiers;
    let isKnownContractToken = false;

    if (ci.valueTokenIdent !== undefined) {
      const resolvedTokenSym = resolver.resolveSymbol(parsed.filePath, ci.valueTokenIdent);
      const [tokenFile, tokenExport] = heritage.splitSymbolId(resolvedTokenSym);
      if (!isAnalyzableFileOrigin(tokenFile)) {
        return;
      }
      const contractToken = resolver.getParsedFile(tokenFile)?.contractTokens.get(tokenExport);
      if (contractToken !== undefined) {
        isKnownContractToken = true;
        targetExpr =
          contractToken.targetType !== undefined
            ? canonicalizeTypeExpr(contractToken.targetType, tokenFile, resolver, new Set())
            : {
                kind: 'symbol',
                symbolId: resolver.resolveSymbol(tokenFile, contractToken.contractName),
                typeArgs: []
              };
        if (requestedQualifiers.length === 0) {
          requestedQualifiers = resolveStoredQualifiers(contractToken.qualifiers, contractToken.qualifier);
        }
      } else {
        targetExpr = canonicalizeTypeExpr(ci.target, parsed.filePath, resolver);
      }
    } else {
      targetExpr = canonicalizeTypeExpr(ci.target, parsed.filePath, resolver);
    }

    if (targetExpr.kind !== 'symbol') {
      return;
    }
    const [declFile, declName] = heritage.splitSymbolId(targetExpr.symbolId);
    if (!isAnalyzableFileOrigin(declFile)) {
      return;
    }

    const targetId = formatCanonicalKey(targetExpr);
    const readableTarget = formatReadableType(targetExpr);

    const candidates = [...graph.beans.values()].filter(
      bean =>
        !bean.decorator &&
        bean.assistedTarget !== true &&
        bean.exposedTypeIds.includes(targetId) &&
        qualifierSetMatches(bean.qualifiers, requestedQualifiers, bean.explicitDefault === true, bean.nonbindingKeys)
    );

    if (candidates.length === 0) {
      const satisfiedByExternal = graph.externals.some(
        ext => ext.targetSymbolId === targetId && qualifierSetMatches(ext.qualifiers, requestedQualifiers, false, [])
      );
      if (
        satisfiedByExternal ||
        ci.optional === true ||
        !(
          isKnownContractToken ||
          this.isKnownWorkspaceCdiTarget(declFile, declName, targetExpr.symbolId, resolver, graph)
        )
      ) {
        return;
      }
      const reqKey = formatQualifierSetKey(requestedQualifiers);
      const qualDesc = reqKey !== undefined ? ` with qualifier '${reqKey}'` : '';
      const hint = formatMissingInterfaceHint(resolver, heritage, targetExpr, targetId, readableTarget, hintCandidates);
      this.pushDiagnostic(
        diagnosticsByFile,
        canonicalPath,
        sf,
        ci.span,
        diagnosticCodes.MISSING_BINDING,
        `[CDI:MISSING_BINDING] No CDI bean matching '${readableTarget}'${qualDesc} found for '${callText}'. Ensure a @Singleton() / @Scoped(...) implementation is registered in scan paths or pass '{ optional: true }'.${hint}`
      );
      return;
    }

    const pool = this.narrowCandidates(candidates);
    if (pool.length > 1) {
      const candidateLabels = pool
        .map(bean => bean.readableName)
        .sort((left, right) => left.localeCompare(right))
        .join(', ');
      this.pushDiagnostic(
        diagnosticsByFile,
        canonicalPath,
        sf,
        ci.span,
        diagnosticCodes.AMBIGUOUS_BINDING,
        `[CDI:AMBIGUOUS_BINDING] Ambiguous CDI beans matching '${readableTarget}' for '${callText}': [${candidateLabels}]. Mark the default implementation with '@Primary()' or disambiguate with '{ qualifier: '...' }'.`
      );
      return;
    }

    const selected = pool[0];
    if (ci.fnKind !== 'inject' || ci.isAsyncProvider === true) {
      return;
    }

    if (ci.isLazyProxy === true || selected.lazy || selected.asyncOnly) {
      const analysis = contractInspector.inspectContract(targetExpr, {
        referenceFilePath: canonicalPath,
        referenceOffset: ci.span.start
      });
      if (analysis.proxyable) {
        return;
      }
      const openParenIdx = callText.indexOf('(');
      const openAngleIdx = callText.indexOf('<');
      const suffixIdx = openAngleIdx !== -1 && openAngleIdx < openParenIdx ? openAngleIdx : openParenIdx;
      const callSuffix = callText.slice(suffixIdx);
      const reason = formatNonAsyncMembersReason(analysis);
      const prefix =
        ci.isLazyProxy === true
          ? `Lazy proxy 'inject${callSuffix}' targeting '${readableTarget}' is invalid because ${reason}.`
          : `'${readableTarget}' is @Lazy() (async code-split) and cannot be transparently proxied because ${reason}.`;
      this.pushDiagnostic(
        diagnosticsByFile,
        canonicalPath,
        sf,
        ci.span,
        diagnosticCodes.LAZY_SYNC_INJECTION,
        `[CDI:LAZY_SYNC_INJECTION] ${prefix} Replace with 'inject<AsyncProvider<${readableTarget}>>()', 'injectLazy(${readableTarget})', or 'injectLazySignal(${readableTarget})'.`
      );
    }
  }

  private validateAngularDecoratedSite(
    site: AngularDecoratedConsumerSite,
    parsed: ParsedSourceFile,
    sf: ts.SourceFile,
    canonicalPath: string,
    resolver: ModuleResolver,
    heritage: HeritageHierarchyResolver,
    contractInspector: AsyncContractInspector,
    graph: ValidatedBeanGraph,
    diagnosticCodes: Readonly<Record<CdiDeploymentErrorCode, number>>,
    diagnosticsByFile: Map<string, ts.Diagnostic[]>
  ): void {
    if (site.isAsyncProvider) {
      return;
    }

    let targetExpr = canonicalizeTypeExpr(site.target, parsed.filePath, resolver);
    let requestedQualifiers = site.qualifiers;

    if (site.tokenIdent !== undefined) {
      const resolvedTokenSym = resolver.resolveSymbol(parsed.filePath, site.tokenIdent);
      const [tokenFile, tokenExport] = heritage.splitSymbolId(resolvedTokenSym);
      if (isAnalyzableFileOrigin(tokenFile)) {
        const contractToken = resolver.getParsedFile(tokenFile)?.contractTokens.get(tokenExport);
        if (contractToken !== undefined) {
          targetExpr =
            contractToken.targetType !== undefined
              ? canonicalizeTypeExpr(contractToken.targetType, tokenFile, resolver, new Set())
              : {
                  kind: 'symbol',
                  symbolId: resolver.resolveSymbol(tokenFile, contractToken.contractName),
                  typeArgs: []
                };
          if (requestedQualifiers.length === 0) {
            requestedQualifiers = resolveStoredQualifiers(contractToken.qualifiers, contractToken.qualifier);
          }
        }
      }
    }

    if (targetExpr.kind !== 'symbol') {
      return;
    }
    const [declFile] = heritage.splitSymbolId(targetExpr.symbolId);
    if (!isAnalyzableFileOrigin(declFile)) {
      return;
    }

    const targetId = formatCanonicalKey(targetExpr);
    const readableTarget = formatReadableType(targetExpr);
    const candidates = [...graph.beans.values()].filter(
      bean =>
        !bean.decorator &&
        bean.assistedTarget !== true &&
        bean.exposedTypeIds.includes(targetId) &&
        qualifierSetMatches(bean.qualifiers, requestedQualifiers, bean.explicitDefault === true, bean.nonbindingKeys)
    );
    if (candidates.length === 0) {
      return;
    }
    const pool = this.narrowCandidates(candidates);
    if (pool.length !== 1) {
      return;
    }
    const selected = pool[0];

    if (site.isLazyProxy || selected.lazy || selected.asyncOnly) {
      const analysis = contractInspector.inspectContract(targetExpr, {
        referenceFilePath: canonicalPath,
        referenceOffset: site.span.start
      });
      if (analysis.proxyable) {
        return;
      }
      const reason = formatNonAsyncMembersReason(analysis);
      const prefix = site.isLazyProxy
        ? `Lazy proxy injection for '${readableTarget}' is invalid because ${reason}.`
        : `'${readableTarget}' is @Lazy() (async code-split) and cannot be transparently proxied because ${reason}.`;
      this.pushDiagnostic(
        diagnosticsByFile,
        canonicalPath,
        sf,
        site.span,
        diagnosticCodes.LAZY_SYNC_INJECTION,
        `[CDI:LAZY_SYNC_INJECTION] ${prefix} Inject 'AsyncProvider<${readableTarget}>' instead.`
      );
    }
  }

  private isKnownWorkspaceCdiTarget(
    declFile: string,
    declName: string,
    baseSymbolId: SymbolId,
    resolver: ModuleResolver,
    graph: ValidatedBeanGraph
  ): boolean {
    const declParsed = resolver.getParsedFile(declFile);
    const ifaceInfo = declParsed?.interfaces.get(declName);
    if (ifaceInfo !== undefined && ifaceInfo.hasValueDeclaration !== true) {
      return true;
    }
    const clsInfo = declParsed?.classes.find(cls => cls.name === declName);
    if (clsInfo === undefined) {
      return false;
    }
    if (clsInfo.annotated || this.hasCustomCdiClassDecorator(declFile, clsInfo, resolver)) {
      return true;
    }
    for (const bean of graph.beans.values()) {
      if (bean.baseSymbolId === baseSymbolId) {
        return true;
      }
    }
    return graph.openGenericClasses?.some(openCls => openCls.baseSymbolId === baseSymbolId) === true;
  }

  private hasCustomCdiClassDecorator(declFile: string, clsInfo: ParsedClassInfo, resolver: ModuleResolver): boolean {
    for (const dec of clsInfo.customClassDecorators) {
      const resolvedSym = resolver.resolveSymbol(declFile, dec.ident);
      const hashIdx = resolvedSym.indexOf('#');
      const decFile = resolvedSym.slice(0, hashIdx);
      const decExport = resolvedSym.slice(hashIdx + 1);
      if (!isAnalyzableFileOrigin(decFile)) {
        continue;
      }
      const decParsed = resolver.getParsedFile(decFile);
      if (
        decParsed !== undefined &&
        (decParsed.boundScopeFactories.has(decExport) ||
          decParsed.stereotypes.has(decExport) ||
          decParsed.boundInterceptorFactories.has(decExport))
      ) {
        return true;
      }
    }
    return false;
  }

  private narrowCandidates(candidates: readonly ResolvedBeanNode[]): readonly ResolvedBeanNode[] {
    if (candidates.length <= 1) {
      return candidates;
    }
    const alternatives = candidates.filter(cand => cand.alternative);
    if (alternatives.length > 0) {
      const maxPrio = Math.max(...alternatives.map(alt => alt.priority));
      return alternatives.filter(alt => alt.priority === maxPrio);
    }
    const primaries = candidates.filter(cand => cand.primary);
    if (primaries.length > 0) {
      return primaries;
    }
    const closedOnly = candidates.filter(cand => cand.specializationSuffix === undefined);
    return closedOnly.length > 0 ? closedOnly : candidates;
  }

  private buildHintCandidates(
    graph: ValidatedBeanGraph,
    activeFiles: readonly ParsedSourceFile[]
  ): readonly InterfaceHintCandidate[] {
    const classByBaseId = new Map<SymbolId, ParsedClassInfo>();
    for (const file of activeFiles) {
      for (const cls of file.classes) {
        if (!(cls.decorator || cls.isAbstract)) {
          classByBaseId.set(`${file.filePath}#${cls.name}`, cls);
        }
      }
    }

    const hints: InterfaceHintCandidate[] = [];
    for (const bean of graph.beans.values()) {
      const clsInfo = classByBaseId.get(bean.baseSymbolId);
      if (clsInfo !== undefined) {
        hints.push({
          info: clsInfo,
          exposedTypeIds: bean.exposedTypeIds
        });
      }
    }
    return hints;
  }

  private pushDiagnostic(
    diagnosticsByFile: Map<string, ts.Diagnostic[]>,
    filePath: string,
    sf: ts.SourceFile,
    span: AstSourceSpan,
    code: number,
    messageText: string
  ): void {
    const diag: ts.Diagnostic = {
      file: sf,
      start: span.start,
      length: span.length,
      category: this.tsModule.DiagnosticCategory.Error,
      code,
      messageText,
      source: '@sateen'
    };
    const existing = diagnosticsByFile.get(filePath);
    if (existing !== undefined) {
      existing.push(diag);
    } else {
      diagnosticsByFile.set(filePath, [diag]);
    }
  }
}
