/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import { resolveJsTypeScriptApi } from './compiler/ts-runtime-loader';
import type { CanonicalTypeExpr } from './generic-types';
import { HeritageHierarchyResolver } from './graph/heritage-hierarchy-resolver';
import {
  isAnalyzableFileOrigin,
  type ModuleResolver,
  type ParsedClassInfo,
  type ParsedContractSurfaceSummary
} from './models';

/**
 * Structured 100%-async contract eligibility analysis produced by {@link AsyncContractInspector}.
 */
export type AsyncContractAnalysis = {
  /**
   * `true` iff the contract declares at least one public async (`Promise` / `PromiseLike`) method,
   * zero public data properties, zero public getters/setters, and zero synchronous or `void` methods.
   */
  readonly proxyable: boolean;

  /**
   * Sorted list of public async method names on the contract's surface.
   */
  readonly asyncMethods: readonly string[];

  /**
   * Sorted list of offending public non-async member names disqualifying the contract from lazy proxying.
   */
  readonly nonAsyncMembers: readonly string[];
};

/**
 * Constructor options for {@link AsyncContractInspector}.
 */
export type AsyncContractInspectorOptions = {
  /**
   * Optional pre-built TypeScript `Program` used when inspecting type aliases, utility types (`Pick`/`Omit`/`Readonly`),
   * generic instantiations, inferred method return types, or external `.d.ts` contracts.
   */
  readonly program?: ts.Program;

  /**
   * Optional lazy callback providing a TypeScript `Program` only when fast-path AST inspection encounters
   * an unresolved contract shape requiring semantic `TypeChecker` inspection.
   */
  readonly getProgram?: () => ts.Program | undefined;

  /**
   * Optional TypeScript compiler API object (lazily resolved via {@link resolveJsTypeScriptApi} when semantic fallback runs).
   */
  readonly tsModule?: typeof ts;
};

/**
 * Per-call inspection options passed to {@link AsyncContractInspector.inspectContract}.
 */
export type InspectContractOptions = {
  /**
   * Optional canonical file path containing the injection site referencing the contract (enables `TypeChecker` fallback for parameterized or utility type references).
   */
  readonly referenceFilePath?: string;

  /**
   * Optional UTF-16 start offset of the injection site node in `referenceFilePath`.
   */
  readonly referenceOffset?: number;
};

/**
 * Formats a concise human-readable reason explaining why an {@link AsyncContractAnalysis} failed the 100%-async proxy contract check.
 *
 * @param analysis - Non-proxyable contract analysis result.
 */
export function formatNonAsyncMembersReason(analysis: AsyncContractAnalysis): string {
  if (analysis.nonAsyncMembers.length > 0) {
    return `contract exposes non-async member(s): ${analysis.nonAsyncMembers.join(', ')}`;
  }
  return 'contract declares no public async (Promise-returning) methods';
}

/**
 * Inspects an injected CDI contract's public surface (interface, abstract class, concrete class, or type alias)
 * to determine whether it is 100%-async proxyable for transparent `@Lazy()` or explicit `Lazy<T>` client proxies.
 *
 * Uses zero-overhead AST summaries on the fast path and falls back to TypeScript's `TypeChecker` for
 * type aliases (`Pick`/`Omit`/`Readonly`), generic substitutions, inferred class method returns, and external declarations.
 */
export class AsyncContractInspector {
  private readonly heritage: HeritageHierarchyResolver;

  /**
   * Creates an {@link AsyncContractInspector} backed by `resolver` and optional `TypeChecker` fallback hooks.
   *
   * @param resolver - Active workspace module symbol resolver.
   * @param options - Optional TypeScript `Program` provider and compiler API reference.
   */
  public constructor(
    private readonly resolver: ModuleResolver,
    private readonly options: AsyncContractInspectorOptions = {}
  ) {
    this.heritage = new HeritageHierarchyResolver(resolver);
  }

  /**
   * Analyzes the public surface of `contractExpr` (following `extends` hierarchies and falling back to `TypeChecker` when needed).
   *
   * @param contractExpr - Canonical type expression of the injected contract.
   * @param inspectOptions - Optional injection-site location hints for semantic fallback on parameterized/utility types.
   */
  public inspectContract(
    contractExpr: CanonicalTypeExpr,
    inspectOptions?: InspectContractOptions
  ): AsyncContractAnalysis {
    const astResult = this.tryInspectFromAst(contractExpr);
    if (astResult !== undefined && !astResult.needsTypeChecker) {
      return astResult.analysis;
    }

    const program = this.options.program ?? this.options.getProgram?.();
    if (program !== undefined) {
      const semantic = this.tryInspectWithTypeChecker(contractExpr, program, inspectOptions);
      if (semantic !== undefined) {
        return semantic;
      }
    }

    if (astResult !== undefined) {
      return astResult.analysis;
    }

    return { proxyable: false, asyncMethods: [], nonAsyncMembers: [] };
  }

  /**
   * Inspects a resolved TypeScript `ts.Type` directly via `checker` to classify all public members.
   *
   * @param tsType - Resolved TypeScript contract type.
   * @param checker - Active `ts.TypeChecker` instance.
   */
  public inspectTsType(tsType: ts.Type, checker: ts.TypeChecker): AsyncContractAnalysis {
    const tsModule = resolveJsTypeScriptApi(this.options.tsModule);
    const asyncMethods = new Set<string>();
    const nonAsyncMembers = new Set<string>();

    if (tsType.getCallSignatures().length > 0) {
      nonAsyncMembers.add('[call]');
    }
    if (tsType.getConstructSignatures().length > 0) {
      nonAsyncMembers.add('[construct]');
    }
    if (checker.getIndexInfosOfType(tsType).length > 0) {
      nonAsyncMembers.add('[index]');
    }

    for (const propSym of checker.getPropertiesOfType(tsType)) {
      const propName = propSym.getName();
      const decls = propSym.declarations ?? [];
      if (this.isNonPublicSymbol(decls, tsModule)) {
        continue;
      }
      if (
        propName === 'then' ||
        (propSym.flags & (tsModule.SymbolFlags.GetAccessor | tsModule.SymbolFlags.SetAccessor)) !== 0
      ) {
        nonAsyncMembers.add(propName);
        continue;
      }
      const isClassDataProp = decls.some(decl => tsModule.isPropertyDeclaration(decl) || tsModule.isParameter(decl));
      if (isClassDataProp) {
        nonAsyncMembers.add(propName);
        continue;
      }

      const propType = checker.getTypeOfSymbol(propSym);
      const callSigs = propType.getCallSignatures();
      if (callSigs.length === 0) {
        nonAsyncMembers.add(propName);
        continue;
      }

      const allAsync = callSigs.every(sig =>
        this.isPromiseLikeType(checker.getReturnTypeOfSignature(sig), checker, tsModule)
      );
      if (allAsync) {
        asyncMethods.add(propName);
      } else {
        nonAsyncMembers.add(propName);
      }
    }

    const sortedAsync = [...asyncMethods].sort();
    const sortedNonAsync = [...nonAsyncMembers].sort();
    return {
      proxyable: sortedNonAsync.length === 0 && sortedAsync.length > 0,
      asyncMethods: sortedAsync,
      nonAsyncMembers: sortedNonAsync
    };
  }

  private tryInspectFromAst(
    contractExpr: CanonicalTypeExpr
  ): { readonly analysis: AsyncContractAnalysis; readonly needsTypeChecker: boolean } | undefined {
    if (contractExpr.kind !== 'symbol') {
      return undefined;
    }

    const [filePath, symbolName] = this.heritage.splitSymbolId(contractExpr.symbolId);
    if (!isAnalyzableFileOrigin(filePath)) {
      return undefined;
    }
    const parsed = this.resolver.getParsedFile(filePath);
    if (parsed === undefined) {
      return undefined;
    }

    const ifaceInfo = parsed.interfaces.get(symbolName);
    if (ifaceInfo !== undefined) {
      return this.inspectInterfaceHierarchy(contractExpr);
    }

    const clsInfo = parsed.classes.find(cls => cls.name === symbolName);
    if (clsInfo !== undefined) {
      return this.inspectClassHierarchy(clsInfo);
    }

    return undefined;
  }

  private inspectInterfaceHierarchy(contractExpr: Extract<CanonicalTypeExpr, { readonly kind: 'symbol' }>): {
    readonly analysis: AsyncContractAnalysis;
    readonly needsTypeChecker: boolean;
  } {
    const orderedIfaces = [...this.heritage.expandTransitiveSupertypesFromTypeExpr(contractExpr), contractExpr].filter(
      (expr): expr is Extract<CanonicalTypeExpr, { readonly kind: 'symbol' }> => expr.kind === 'symbol'
    );

    const asyncMethods = new Set<string>();
    const nonAsyncMembers = new Set<string>();
    let needsTypeChecker = false;

    for (const symExpr of orderedIfaces) {
      const [fp, symName] = this.heritage.splitSymbolId(symExpr.symbolId);
      const iface = isAnalyzableFileOrigin(fp) ? this.resolver.getParsedFile(fp)?.interfaces.get(symName) : undefined;
      if (iface?.surfaceSummary === undefined) {
        needsTypeChecker = true;
        continue;
      }
      this.mergeInterfaceSummary(iface.surfaceSummary, asyncMethods, nonAsyncMembers);
      if ((iface.surfaceSummary.unresolvedMethods?.length ?? 0) > 0) {
        needsTypeChecker = true;
      }
    }

    for (const bad of nonAsyncMembers) {
      asyncMethods.delete(bad);
    }
    const sortedAsync = [...asyncMethods].sort();
    const sortedNonAsync = [...nonAsyncMembers].sort();
    return {
      analysis: {
        proxyable: !needsTypeChecker && sortedNonAsync.length === 0 && sortedAsync.length > 0,
        asyncMethods: sortedAsync,
        nonAsyncMembers: sortedNonAsync
      },
      needsTypeChecker
    };
  }

  private inspectClassHierarchy(leafCls: ParsedClassInfo): {
    readonly analysis: AsyncContractAnalysis;
    readonly needsTypeChecker: boolean;
  } {
    const chain = this.heritage.buildHeritageChain(leafCls, new Map());
    const memberStates = new Map<string, 'async' | 'nonAsync'>();
    let needsTypeChecker = false;

    const rootFrame = chain[0];
    if (rootFrame.cls.extendsType?.kind === 'ref') {
      const resolvedSuper = this.resolver.resolveSymbol(rootFrame.filePath, rootFrame.cls.extendsType.name);
      const [superFile] = this.heritage.splitSymbolId(resolvedSuper);
      if (!isAnalyzableFileOrigin(superFile)) {
        needsTypeChecker = true;
      }
    }

    for (const frame of chain) {
      const summary = frame.cls.surfaceSummary;
      if (summary === undefined) {
        needsTypeChecker = true;
        continue;
      }
      for (const method of summary.asyncMethods) {
        memberStates.set(method, 'async');
      }
      for (const bad of summary.nonAsyncMembers) {
        memberStates.set(bad, 'nonAsync');
      }
      for (const unresolved of summary.unresolvedMethods ?? []) {
        needsTypeChecker = true;
        memberStates.set(unresolved, 'nonAsync');
      }
    }

    const asyncMethods: string[] = [];
    const nonAsyncMembers: string[] = [];
    for (const [name, state] of memberStates.entries()) {
      if (state === 'async') {
        asyncMethods.push(name);
      } else {
        nonAsyncMembers.push(name);
      }
    }
    asyncMethods.sort();
    nonAsyncMembers.sort();

    return {
      analysis: {
        proxyable: !needsTypeChecker && nonAsyncMembers.length === 0 && asyncMethods.length > 0,
        asyncMethods,
        nonAsyncMembers
      },
      needsTypeChecker
    };
  }

  private mergeInterfaceSummary(
    summary: ParsedContractSurfaceSummary,
    asyncMethods: Set<string>,
    nonAsyncMembers: Set<string>
  ): void {
    for (const method of summary.asyncMethods) {
      asyncMethods.add(method);
    }
    for (const bad of summary.nonAsyncMembers) {
      nonAsyncMembers.add(bad);
    }
    for (const unresolved of summary.unresolvedMethods ?? []) {
      nonAsyncMembers.add(unresolved);
    }
  }

  private tryInspectWithTypeChecker(
    contractExpr: CanonicalTypeExpr,
    program: ts.Program,
    inspectOptions?: InspectContractOptions
  ): AsyncContractAnalysis | undefined {
    const tsModule = resolveJsTypeScriptApi(this.options.tsModule);
    const checker = program.getTypeChecker();

    if (inspectOptions?.referenceFilePath !== undefined && inspectOptions.referenceOffset !== undefined) {
      const refSf = program.getSourceFile(inspectOptions.referenceFilePath);
      if (refSf !== undefined) {
        const refType = this.resolveInjectionSiteType(refSf, inspectOptions.referenceOffset, checker, tsModule);
        if (refType !== undefined) {
          return this.inspectTsType(refType, checker);
        }
      }
    }

    if (contractExpr.kind !== 'symbol') {
      return undefined;
    }
    const [filePath, symbolName] = this.heritage.splitSymbolId(contractExpr.symbolId);
    const sf = program.getSourceFile(filePath);
    if (sf === undefined) {
      return undefined;
    }
    const declNode = this.findDeclarationNode(sf, symbolName, tsModule);
    if (declNode === undefined) {
      return undefined;
    }
    const sym = checker.getSymbolAtLocation(declNode.name as ts.Identifier) as ts.Symbol;
    const declaredType = checker.getDeclaredTypeOfSymbol(sym);
    return this.inspectTsType(declaredType, checker);
  }

  private resolveInjectionSiteType(
    sf: ts.SourceFile,
    offset: number,
    checker: ts.TypeChecker,
    tsModule: typeof ts
  ): ts.Type | undefined {
    let matchedTypeNode: ts.TypeNode | undefined;

    const visit = (node: ts.Node): void => {
      if (node.getStart(sf) > offset || node.getEnd() < offset) {
        return;
      }
      if (
        (tsModule.isParameter(node) || tsModule.isPropertyDeclaration(node)) &&
        node.getStart(sf) === offset &&
        node.type !== undefined
      ) {
        matchedTypeNode = node.type;
        return;
      }
      if (tsModule.isCallExpression(node) && node.getStart(sf) === offset && node.typeArguments?.[0] !== undefined) {
        matchedTypeNode = node.typeArguments[0];
        return;
      }
      tsModule.forEachChild(node, visit);
    };

    tsModule.forEachChild(sf, visit);
    if (matchedTypeNode === undefined) {
      return undefined;
    }

    const unwrappedNode = this.unwrapLazyAndQualifierTypeNode(matchedTypeNode, tsModule);
    return checker.getTypeFromTypeNode(unwrappedNode);
  }

  private unwrapLazyAndQualifierTypeNode(node: ts.TypeNode, tsModule: typeof ts): ts.TypeNode {
    let current = node;
    while (true) {
      if (tsModule.isParenthesizedTypeNode(current)) {
        current = current.type;
        continue;
      }
      if (tsModule.isUnionTypeNode(current)) {
        const nonUndef = current.types.filter(part => part.kind !== tsModule.SyntaxKind.UndefinedKeyword);
        if (nonUndef.length === 1) {
          current = nonUndef[0];
          continue;
        }
      }
      if (tsModule.isTypeReferenceNode(current) && tsModule.isIdentifier(current.typeName)) {
        const name = current.typeName.text;
        const firstArg = current.typeArguments?.[0];
        if (
          firstArg !== undefined &&
          (name === 'Lazy' || name === 'Named' || name === 'Qualified' || name === 'Any' || name === 'Default')
        ) {
          current = firstArg;
          continue;
        }
      }
      return current;
    }
  }

  private findDeclarationNode(
    sf: ts.SourceFile,
    qualifiedName: string,
    tsModule: typeof ts
  ): (ts.InterfaceDeclaration | ts.ClassDeclaration | ts.TypeAliasDeclaration) | undefined {
    const segments = qualifiedName.split('.');
    const searchStatements = (
      stmts: readonly ts.Statement[],
      segIdx: number
    ): (ts.InterfaceDeclaration | ts.ClassDeclaration | ts.TypeAliasDeclaration) | undefined => {
      const targetSeg = segments[segIdx];
      const isLeaf = segIdx === segments.length - 1;
      for (const stmt of stmts) {
        if (isLeaf) {
          if (
            (tsModule.isInterfaceDeclaration(stmt) ||
              tsModule.isClassDeclaration(stmt) ||
              tsModule.isTypeAliasDeclaration(stmt)) &&
            stmt.name?.text === targetSeg
          ) {
            return stmt;
          }
        } else if (
          tsModule.isModuleDeclaration(stmt) &&
          tsModule.isIdentifier(stmt.name) &&
          stmt.name.text === targetSeg &&
          stmt.body !== undefined &&
          tsModule.isModuleBlock(stmt.body)
        ) {
          const found = searchStatements(stmt.body.statements, segIdx + 1);
          if (found !== undefined) {
            return found;
          }
        }
      }
      return undefined;
    };
    return searchStatements(sf.statements, 0);
  }

  private isNonPublicSymbol(decls: readonly ts.Declaration[], tsModule: typeof ts): boolean {
    for (const decl of decls) {
      if (tsModule.canHaveModifiers(decl)) {
        for (const mod of tsModule.getModifiers(decl) ?? []) {
          if (mod.kind === tsModule.SyntaxKind.PrivateKeyword || mod.kind === tsModule.SyntaxKind.ProtectedKeyword) {
            return true;
          }
        }
      }
      if ('name' in decl && decl.name !== undefined && tsModule.isPrivateIdentifier(decl.name as ts.Node)) {
        return true;
      }
    }
    return false;
  }

  private isPromiseLikeType(type: ts.Type, checker: ts.TypeChecker, tsModule: typeof ts): boolean {
    if (type.isUnion()) {
      return type.types.length > 0 && type.types.every(part => this.isPromiseLikeType(part, checker, tsModule));
    }
    const symName = type.getSymbol()?.getName() ?? type.aliasSymbol?.getName();
    if (symName === 'Promise' || symName === 'PromiseLike') {
      return true;
    }
    const baseTarget =
      (type.flags & tsModule.TypeFlags.Object) !== 0 &&
      ((type as ts.ObjectType).objectFlags & tsModule.ObjectFlags.Reference) !== 0
        ? (type as ts.TypeReference).target
        : type;
    if (baseTarget.isClassOrInterface()) {
      return checker.getBaseTypes(baseTarget).some(base => this.isPromiseLikeType(base, checker, tsModule));
    }
    return false;
  }
}
