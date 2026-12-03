/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import type { CdiDeploymentError, CdiDeploymentErrorCode, CdiDiagnosticLocation } from '../../errors';
import { formatQualifierSetKey, qualifierSetMatches, resolveStoredQualifiers } from '../../runtime/qualifier-utils';
import { type CanonicalTypeExpr, canonicalizeTypeExpr } from '../generic-types';
import { formatMissingInterfaceHint, type InterfaceHintCandidate } from '../graph/candidate-disambiguator';
import type { HeritageHierarchyResolver } from '../graph/heritage-hierarchy-resolver';
import type { ResolvedBeanNode, ValidatedBeanGraph } from '../graph-builder';
import {
  isAnalyzableFileOrigin,
  type ParsedClassInfo,
  type ParsedContractToken,
  type ParsedSourceFile,
  type SymbolId
} from '../models';
import type { WorkspaceModuleResolver } from '../module-resolver';
import { AstSyntaxHelpers } from '../parser/lexical-utils';

/**
 * Service-provider argument node tracked on `.addServiceProviders({ implementation, from })`.
 */
export type TestDeploymentServiceProviderArgNode = {
  readonly implementation: string;
  readonly node: ts.Node;
};

/**
 * Context required by {@link TestDeploymentDiagnosticMapper.mapChainError} to project a {@link CdiDeploymentError}
 * onto exact AST argument spans across `.addClasses(...)`, `.addAlternatives(...)`, `.addRoots(...)`,
 * `.addSpiPackages(...)`, `.addServiceProviders(...)`, and `.bindExternal(...)`.
 */
export type MapTestDeploymentChainErrorOptions = {
  readonly terminalMethodIdent: ts.MemberName;
  readonly targetSf: ts.SourceFile;
  readonly canonicalTestFile: string;
  readonly argumentNodesBySymbolId: ReadonlyMap<SymbolId, readonly ts.Node[]>;
  readonly spiPackageNodes: ReadonlyMap<string, readonly ts.Node[]>;
  readonly serviceProviderNodes: readonly TestDeploymentServiceProviderArgNode[];
  readonly externalKeyNodes: ReadonlyMap<string, readonly ts.Node[]>;
  readonly sourceFileByCanonicalPath: ReadonlyMap<string, ts.SourceFile>;
  readonly diagnosticCodes: Readonly<Record<CdiDeploymentErrorCode, number>>;
};

/**
 * Context passed to {@link TestDeploymentDiagnosticMapper.validateLookupCall}.
 */
export type ValidateTestDeploymentLookupOptions = {
  readonly methodName: 'get' | 'getAsync' | 'getByName' | 'getByNameAsync';
  readonly targetSf: ts.SourceFile;
  readonly canonicalTestFile: string;
  readonly graph: ValidatedBeanGraph;
  readonly resolver: WorkspaceModuleResolver;
  readonly heritage: HeritageHierarchyResolver;
  readonly potentialCandidates: readonly InterfaceHintCandidate[];
  readonly diagnosticCodes: Readonly<Record<CdiDeploymentErrorCode, number>>;
  readonly diagnostics: ts.Diagnostic[];
};

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Maps `TestDeployment` deployment errors, workspace errors, and `deployment.get*` lookup violations onto exact IDE AST spans.
 */
export class TestDeploymentDiagnosticMapper {
  private readonly syntaxHelpers: AstSyntaxHelpers;

  public constructor(private readonly tsModule: typeof ts) {
    this.syntaxHelpers = new AstSyntaxHelpers(tsModule);
  }

  public mapChainError(
    error: CdiDeploymentError,
    options: MapTestDeploymentChainErrorOptions
  ): readonly ts.Diagnostic[] {
    const {
      terminalMethodIdent,
      targetSf,
      canonicalTestFile,
      argumentNodesBySymbolId,
      spiPackageNodes,
      serviceProviderNodes,
      externalKeyNodes,
      sourceFileByCanonicalPath
    } = options;

    const termStart = terminalMethodIdent.getStart(targetSf);
    const terminalLoc: CdiDiagnosticLocation = {
      filePath: canonicalTestFile,
      start: termStart,
      length: terminalMethodIdent.getEnd() - termStart
    };

    const allLocs: CdiDiagnosticLocation[] = [
      ...(error.location !== undefined ? [error.location] : []),
      ...(error.relatedLocations ?? [])
    ];
    const localLocs = allLocs.filter(loc => loc.filePath === canonicalTestFile);
    const externalLocs = allLocs.filter(
      loc => loc.filePath !== canonicalTestFile && !loc.filePath.startsWith('pkg://')
    );

    const matchedNodes: ts.Node[] = [];
    const pushNodes = (nodes: readonly ts.Node[] | undefined): void => {
      for (const n of nodes ?? []) {
        matchedNodes.push(n);
      }
    };

    for (const loc of allLocs) {
      const enclosingSymbolId = this.findEnclosingDeclarationSymbolId(loc, sourceFileByCanonicalPath);
      if (enclosingSymbolId !== undefined) {
        pushNodes(argumentNodesBySymbolId.get(enclosingSymbolId));
      }
    }

    for (const [symId, nodes] of argumentNodesBySymbolId.entries()) {
      if (symId.startsWith('pkg://')) {
        const spiClassName = symId.slice(symId.indexOf('#') + 1);
        if (error.message.includes(`'${spiClassName}'`)) {
          pushNodes(nodes);
        }
      }
    }
    for (const [spec, nodes] of spiPackageNodes.entries()) {
      if (error.message.includes(`'${spec}'`)) {
        pushNodes(nodes);
      }
    }
    for (const entry of serviceProviderNodes) {
      if (error.message.includes(`'${entry.implementation}'`)) {
        matchedNodes.push(entry.node);
      }
    }
    for (const [key, nodes] of externalKeyNodes.entries()) {
      const tokenPattern = new RegExp(`['\\[,]\\s*${escapeRegExp(key)}\\s*['\\],]`);
      if (tokenPattern.test(error.message)) {
        pushNodes(nodes);
      }
    }

    const seenSpans = new Set<string>();
    const matchedArgLocs: CdiDiagnosticLocation[] = [];
    for (const argNode of matchedNodes) {
      const argStart = argNode.getStart(targetSf);
      const argLen = argNode.getEnd() - argStart;
      const spanKey = `${argStart}:${argLen}`;
      if (!seenSpans.has(spanKey)) {
        seenSpans.add(spanKey);
        matchedArgLocs.push({ filePath: canonicalTestFile, start: argStart, length: argLen });
      }
    }

    const emitted: ts.Diagnostic[] = [];
    const callSiteLocs = matchedArgLocs.length > 0 ? matchedArgLocs : [terminalLoc];

    if (localLocs.length > 0) {
      emitted.push(
        this.buildDiagnostic(error, localLocs[0], [...localLocs.slice(1), ...externalLocs, ...callSiteLocs], options)
      );
      for (const argLoc of matchedArgLocs) {
        emitted.push(this.buildDiagnostic(error, argLoc, [...localLocs, ...externalLocs], options));
      }
      return emitted;
    }

    for (const primaryCallSiteLoc of callSiteLocs) {
      emitted.push(this.buildDiagnostic(error, primaryCallSiteLoc, externalLocs, options));
    }
    return emitted;
  }

  public validateLookupCall(call: ts.CallExpression, options: ValidateTestDeploymentLookupOptions): void {
    const {
      methodName,
      targetSf,
      canonicalTestFile,
      graph,
      resolver,
      heritage,
      potentialCandidates,
      diagnosticCodes,
      diagnostics
    } = options;
    const arg0 = call.arguments[0];
    const arg1 = call.arguments[1];
    const explicitQualifiers = this.syntaxHelpers.extractQualifierFilterExpression(arg1);
    if (
      arg1 !== undefined &&
      arg1.kind !== this.tsModule.SyntaxKind.UndefinedKeyword &&
      explicitQualifiers === undefined
    ) {
      return;
    }
    const isAsync = methodName === 'getAsync' || methodName === 'getByNameAsync';

    if (methodName === 'getByName' || methodName === 'getByNameAsync') {
      if (this.tsModule.isStringLiteral(arg0)) {
        this.validateLookupByName(arg0.text, explicitQualifiers ?? [], isAsync, arg0, undefined, options);
      }
      return;
    }

    if (!this.tsModule.isIdentifier(arg0)) {
      return;
    }
    const resolvedSym = resolver.resolveSymbol(canonicalTestFile, arg0.text);
    const hashIdx = resolvedSym.indexOf('#');
    const filePart = resolvedSym.slice(0, hashIdx);
    const symPart = resolvedSym.slice(hashIdx + 1);
    const targetParsed = isAnalyzableFileOrigin(filePart) ? resolver.getParsedFile(filePart) : undefined;
    const contractToken = targetParsed?.contractTokens.get(symPart);

    if (contractToken !== undefined) {
      const contractExpr = this.resolveContractTargetExpr(contractToken, filePart, resolver);
      this.validateLookupByName(
        contractToken.contractName,
        explicitQualifiers ?? resolveStoredQualifiers(contractToken.qualifiers, contractToken.qualifier),
        isAsync,
        arg0,
        contractExpr,
        options
      );
      return;
    }

    const effectiveQualifiers = explicitQualifiers ?? [];
    for (const node of graph.beans.values()) {
      if (
        node.producer === undefined &&
        node.assistedTarget !== true &&
        node.baseSymbolId === resolvedSym &&
        !node.decorator &&
        node.specializationSuffix === undefined &&
        node.exposedTypeIds.includes(node.id) &&
        qualifierSetMatches(node.qualifiers, effectiveQualifiers, node.explicitDefault === true, node.nonbindingKeys)
      ) {
        if (!isAsync && (node.lazy || node.asyncOnly)) {
          this.pushNodeDiagnostic(
            arg0,
            targetSf,
            'EAGER_DEPENDENCY_ON_LAZY_BEAN',
            `Cannot synchronously resolve @Lazy / async bean '${node.readableName}' via deployment.get(). Use await deployment.getAsync(${arg0.text}).`,
            diagnosticCodes,
            diagnostics
          );
        }
        return;
      }
    }

    this.validateLookupByName(symPart, effectiveQualifiers, isAsync, arg0, undefined, {
      ...options,
      heritage,
      potentialCandidates
    });
  }

  public resolveContractTargetExpr(
    contractToken: ParsedContractToken,
    filePart: string,
    resolver: WorkspaceModuleResolver
  ): CanonicalTypeExpr {
    if (contractToken.targetType !== undefined) {
      return canonicalizeTypeExpr(contractToken.targetType, filePart, resolver, new Set());
    }
    return {
      kind: 'symbol',
      symbolId: resolver.resolveSymbol(filePart, contractToken.contractName),
      typeArgs: []
    };
  }

  public buildInterfaceHintCandidates(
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
        hints.push({ info: clsInfo, exposedTypeIds: bean.exposedTypeIds });
      }
    }
    return hints;
  }

  public appendWorkspaceDeploymentError(
    err: CdiDeploymentError,
    sourceFileByCanonicalPath: ReadonlyMap<string, ts.SourceFile>,
    diagnosticCodes: Readonly<Record<CdiDeploymentErrorCode, number>>,
    diagnosticsByFile: Map<string, ts.Diagnostic[]>
  ): void {
    const locations = [...(err.location !== undefined ? [err.location] : []), ...(err.relatedLocations ?? [])];
    const resolvedSites: Array<{ readonly loc: CdiDiagnosticLocation; readonly sf: ts.SourceFile }> = [];
    for (const loc of locations) {
      const locSf = sourceFileByCanonicalPath.get(loc.filePath);
      if (locSf !== undefined) {
        resolvedSites.push({ loc, sf: locSf });
      }
    }
    const primaryCount =
      (err.code === 'UNHANDLED_THROWS' || err.code === 'NON_SERIALIZABLE_WORKER_BEAN') && err.location !== undefined
        ? Math.min(1, resolvedSites.length)
        : resolvedSites.length;
    for (let idx = 0; idx < primaryCount; idx += 1) {
      const { loc, sf } = resolvedSites[idx];
      const otherSites = resolvedSites.filter((_, otherIdx) => otherIdx !== idx);
      const diag: ts.Diagnostic = {
        file: sf,
        start: loc.start,
        length: loc.length,
        category: this.tsModule.DiagnosticCategory.Error,
        code: diagnosticCodes[err.code],
        messageText: err.message,
        source: '@sateen',
        ...(otherSites.length > 0
          ? {
              relatedInformation: otherSites.map(other => ({
                category: this.tsModule.DiagnosticCategory.Message,
                code: diagnosticCodes[err.code],
                file: other.sf,
                start: other.loc.start,
                length: other.loc.length,
                messageText: err.message
              }))
            }
          : {})
      };
      const existing = diagnosticsByFile.get(loc.filePath);
      if (existing !== undefined) {
        existing.push(diag);
      } else {
        diagnosticsByFile.set(loc.filePath, [diag]);
      }
    }
  }

  public mergeDiagnostics(diagnostics: readonly ts.Diagnostic[]): readonly ts.Diagnostic[] {
    const mergedByKey = new Map<string, ts.Diagnostic>();
    for (const diag of diagnostics) {
      const flatMsg = this.tsModule.flattenDiagnosticMessageText(diag.messageText, '\n');
      const key = `${diag.start}:${diag.length}:${diag.code}:${flatMsg}`;
      const existing = mergedByKey.get(key);
      if (existing === undefined) {
        mergedByKey.set(key, diag);
        continue;
      }
      const leftRelated = existing.relatedInformation as readonly ts.DiagnosticRelatedInformation[];
      const rightRelated = diag.relatedInformation as readonly ts.DiagnosticRelatedInformation[];
      mergedByKey.set(key, {
        ...existing,
        relatedInformation: this.mergeRelatedInformation(leftRelated, rightRelated)
      });
    }
    return [...mergedByKey.values()];
  }

  private validateLookupByName(
    typeName: string,
    requestedQualifiers: readonly string[],
    isAsync: boolean,
    anchorNode: ts.Node,
    contractExpr: CanonicalTypeExpr | undefined,
    options: ValidateTestDeploymentLookupOptions
  ): void {
    const { targetSf, graph, resolver, heritage, potentialCandidates, diagnosticCodes, diagnostics } = options;
    if (requestedQualifiers.length === 0) {
      const exposed = graph.exposedInterfaces.find(item => item.interfaceName === typeName);
      if (exposed !== undefined) {
        if (!isAsync && exposed.asyncOnly) {
          this.pushNodeDiagnostic(
            anchorNode,
            targetSf,
            'EAGER_DEPENDENCY_ON_LAZY_BEAN',
            `Cannot synchronously resolve @Lazy / async contract '${typeName}'. Use await deployment.getAsync(...) or deployment.getByNameAsync('${typeName}').`,
            diagnosticCodes,
            diagnostics
          );
        }
        return;
      }
    }

    const candidates = [...graph.beans.values()].filter(
      bean =>
        !bean.decorator &&
        bean.assistedTarget !== true &&
        bean.exposedTypeNames.includes(typeName) &&
        qualifierSetMatches(bean.qualifiers, requestedQualifiers, bean.explicitDefault === true, bean.nonbindingKeys)
    );

    if (candidates.length === 0) {
      const reqKey = formatQualifierSetKey(requestedQualifiers);
      const qualDesc = reqKey !== undefined ? ` with qualifier '${reqKey}'` : '';
      const hint =
        contractExpr !== undefined && contractExpr.kind === 'symbol'
          ? formatMissingInterfaceHint(
              resolver,
              heritage,
              contractExpr,
              contractExpr.symbolId,
              typeName,
              potentialCandidates
            )
          : '';
      this.pushNodeDiagnostic(
        anchorNode,
        targetSf,
        'MISSING_BINDING',
        `No bean matching '${typeName}'${qualDesc} found in TestDeployment.${hint}`,
        diagnosticCodes,
        diagnostics
      );
      return;
    }

    const pool = this.narrowLookupCandidates(candidates);
    if (pool.length > 1) {
      const names = pool.map(item => item.className).join(', ');
      this.pushNodeDiagnostic(
        anchorNode,
        targetSf,
        'AMBIGUOUS_BINDING',
        `Ambiguous beans matching '${typeName}' in TestDeployment: [${names}].`,
        diagnosticCodes,
        diagnostics
      );
      return;
    }

    const selected = pool[0];
    if (!isAsync && (selected.lazy || selected.asyncOnly)) {
      this.pushNodeDiagnostic(
        anchorNode,
        targetSf,
        'EAGER_DEPENDENCY_ON_LAZY_BEAN',
        `Cannot synchronously resolve @Lazy / async bean '${selected.readableName}'. Use await deployment.getAsync(...) or deployment.getByNameAsync('${typeName}').`,
        diagnosticCodes,
        diagnostics
      );
    }
  }

  private narrowLookupCandidates(candidates: readonly ResolvedBeanNode[]): readonly ResolvedBeanNode[] {
    if (candidates.length <= 1) {
      return candidates;
    }
    const alternatives = candidates.filter(c => c.alternative);
    if (alternatives.length > 0) {
      const maxPrio = Math.max(...alternatives.map(a => a.priority));
      return alternatives.filter(a => a.priority === maxPrio);
    }
    const primaries = candidates.filter(c => c.primary);
    if (primaries.length > 0) {
      return primaries;
    }
    const closedOnly = candidates.filter(c => c.specializationSuffix === undefined);
    return closedOnly.length > 0 ? closedOnly : candidates;
  }

  private pushNodeDiagnostic(
    anchorNode: ts.Node,
    targetSf: ts.SourceFile,
    codeKey: CdiDeploymentErrorCode,
    message: string,
    diagnosticCodes: Readonly<Record<CdiDeploymentErrorCode, number>>,
    diagnostics: ts.Diagnostic[]
  ): void {
    const start = anchorNode.getStart(targetSf);
    diagnostics.push({
      file: targetSf,
      start,
      length: anchorNode.getEnd() - start,
      category: this.tsModule.DiagnosticCategory.Error,
      code: diagnosticCodes[codeKey],
      messageText: `[${codeKey}] ${message}`,
      source: '@sateen'
    });
  }

  private buildDiagnostic(
    error: CdiDeploymentError,
    primaryLoc: CdiDiagnosticLocation,
    candidateRelated: readonly CdiDiagnosticLocation[],
    options: MapTestDeploymentChainErrorOptions
  ): ts.Diagnostic {
    const { targetSf, sourceFileByCanonicalPath, diagnosticCodes } = options;
    const relatedInformation: ts.DiagnosticRelatedInformation[] = [];

    for (const rel of candidateRelated) {
      const relSf = sourceFileByCanonicalPath.get(rel.filePath);
      if (relSf !== undefined) {
        relatedInformation.push({
          category: this.tsModule.DiagnosticCategory.Message,
          code: diagnosticCodes[error.code],
          file: relSf,
          start: rel.start,
          length: rel.length,
          messageText: error.message
        });
      }
    }

    return {
      file: targetSf,
      start: primaryLoc.start,
      length: primaryLoc.length,
      category: this.tsModule.DiagnosticCategory.Error,
      code: diagnosticCodes[error.code],
      messageText: error.message,
      source: '@sateen',
      ...(relatedInformation.length > 0 ? { relatedInformation } : {})
    };
  }

  private findEnclosingDeclarationSymbolId(
    loc: CdiDiagnosticLocation,
    sourceFileByCanonicalPath: ReadonlyMap<string, ts.SourceFile>
  ): SymbolId | undefined {
    const sf = sourceFileByCanonicalPath.get(loc.filePath);
    if (sf === undefined) {
      return undefined;
    }

    let matchedSymbolId: SymbolId | undefined;
    const visit = (node: ts.Node): void => {
      if (
        (this.tsModule.isClassDeclaration(node) || this.tsModule.isInterfaceDeclaration(node)) &&
        node.name !== undefined &&
        node.getStart(sf) <= loc.start &&
        loc.start < node.getEnd()
      ) {
        matchedSymbolId = `${loc.filePath}#${node.name.text}`;
      }
      this.tsModule.forEachChild(node, visit);
    };

    this.tsModule.forEachChild(sf, visit);
    return matchedSymbolId;
  }

  private mergeRelatedInformation(
    left: readonly ts.DiagnosticRelatedInformation[],
    right: readonly ts.DiagnosticRelatedInformation[]
  ): ts.DiagnosticRelatedInformation[] {
    const merged = [...left];
    const seenKeys = new Set(left.map(item => this.formatRelatedKey(item)));
    for (const item of right) {
      const itemKey = this.formatRelatedKey(item);
      if (!seenKeys.has(itemKey)) {
        seenKeys.add(itemKey);
        merged.push(item);
      }
    }
    return merged;
  }

  private formatRelatedKey(item: ts.DiagnosticRelatedInformation): string {
    const fileName = (item.file as ts.SourceFile).fileName;
    const flatMsg = this.tsModule.flattenDiagnosticMessageText(item.messageText, '\n');
    return `${fileName}:${item.start}:${item.length}:${flatMsg}`;
  }
}
