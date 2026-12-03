/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ParsedConsumerInjection,
  ParsedImportBinding,
  ParsedSourceFile,
  ParsedTypeExpr
} from '@sateen/cdi/codegen';
import ts from 'typescript';
import type { AngularTransformCatalog } from './angular-transform-catalog';
import { AngularBridgeLookupEmitter } from './bridge-lookup-emitter';

/**
 * Active `@angular/core` and `@sateen/plugin-angular` consumer import bindings and lazy import allocators for a `ts.SourceFile`.
 */
export interface AngularConsumerImportBindings {
  /**
   * Direct imported injection function map (`localIdent -> 'inject' | 'injectLazy' | 'injectLazySignal'`).
   */
  readonly directFns: ReadonlyMap<string, 'inject' | 'injectLazy' | 'injectLazySignal'>;

  /**
   * Namespace import map (`localNamespaceIdent -> '@angular/core' | '@sateen/plugin-angular'`).
   */
  readonly namespaceModules: ReadonlyMap<string, string>;

  /**
   * Returns a valid runtime AST expression referencing `@angular/core`'s `inject` function (registering an import if absent).
   */
  ensureNgInjectExpr(): ts.Expression;

  /**
   * Returns a valid runtime AST expression referencing `CDI_CONTAINER_BRIDGE` from `@sateen/plugin-angular` (registering an import if absent).
   */
  ensureBridgeTokenExpr(): ts.Expression;
}

/**
 * Contextual options passed to {@link AngularInjectCallRewriter.tryRewriteCall}.
 */
export type RewriteInjectCallOptions = {
  /**
   * Original `ts.SourceFile` containing the call expression.
   */
  readonly sourceFile: ts.SourceFile;

  /**
   * Canonical or virtual file path of the consumer `.ts` file.
   */
  readonly filePath: string;

  /**
   * Parsed syntax summary of the consumer `.ts` file.
   */
  readonly parsedFile: ParsedSourceFile;

  /**
   * Pre-indexed `ParsedConsumerInjection` entries keyed by `start:length` span.
   */
  readonly injectionsBySpan: ReadonlyMap<string, ParsedConsumerInjection>;

  /**
   * Active import bindings and import allocators for this file.
   */
  readonly bindings: AngularConsumerImportBindings;

  /**
   * Generic type parameter identifiers declared on enclosing classes, functions, or methods.
   */
  readonly typeParamScope: ReadonlySet<string>;

  /**
   * Original unvisited `ts.CallExpression` from `sourceFile` (used for accurate `TypeChecker` span lookups).
   */
  readonly originalCall: ts.CallExpression;

  /**
   * Optional active TypeScript `ts.Program` for semantic `TypeChecker` fallback classification.
   */
  readonly program?: ts.Program;

  /**
   * Optional explicit type annotation on an immediately enclosing property or variable declaration (`pdf: Lazy<PdfExporter> = inject(PdfExporter)`).
   */
  readonly enclosingTypeNode?: ts.TypeNode;
};

/**
 * Rewrite outcome returned by {@link AngularInjectCallRewriter.tryRewriteCall}.
 */
export type RewrittenInjectCallResult = {
  /**
   * Synthesized `CDI_CONTAINER_BRIDGE` lookup expression replacing the original `CallExpression`.
   */
  readonly expression: ts.Expression;

  /**
   * Root value identifier (such as `'PaymentGateway'`, `'Repository'`, or namespace `'contractsNs'`) whose runtime reference was replaced.
   */
  readonly demotableValueIdent?: string;

  /**
   * Local `injectLazy` or unwrapped `Named`/`Qualified` brand identifiers whose references were eliminated (eligible for unused-import pruning).
   */
  readonly prunableImportIdents: readonly string[];
};

function exprToEntityName(expr: ts.Expression): ts.EntityName {
  if (ts.isIdentifier(expr)) {
    return ts.factory.createIdentifier(expr.text);
  }
  const prop = expr as ts.PropertyAccessExpression;
  return ts.factory.createQualifiedName(exprToEntityName(prop.expression), ts.factory.createIdentifier(prop.name.text));
}

function entityNameToText(name: ts.EntityName): string {
  return ts.isIdentifier(name) ? name.text : `${entityNameToText(name.left)}.${name.right.text}`;
}

function cloneEntityName(name: ts.EntityName): ts.EntityName {
  if (ts.isIdentifier(name)) {
    return ts.factory.createIdentifier(name.text);
  }
  return ts.factory.createQualifiedName(cloneEntityName(name.left), ts.factory.createIdentifier(name.right.text));
}

/**
 * Unwrapped CDI type wrapper inspection result returned by {@link peelErasedCdiTypeWrappers}.
 */
export type PeeledCdiTypeWrappers = {
  /**
   * Innermost target TypeScript `TypeNode` after peeling `Named`, `Qualified`, `Lazy`, `AsyncProvider`, `Any`, `Default`, parentheses, and `| undefined` / `| null`.
   */
  readonly innerNode: ts.TypeNode;

  /**
   * True when an enclosing union included `undefined` or `null`.
   */
  readonly hadNullishUnion: boolean;

  /**
   * True when an enclosing union included `undefined`.
   */
  readonly hadUndefinedUnion: boolean;

  /**
   * True when an enclosing union included `null`.
   */
  readonly hadNullUnion: boolean;

  /**
   * True when a `Lazy<T>` wrapper was peeled.
   */
  readonly hasLazyWrapper: boolean;

  /**
   * True when an `AsyncProvider<T>` wrapper was peeled.
   */
  readonly hasAsyncProviderWrapper: boolean;

  /**
   * Root local identifiers of peeled CDI brand types (`Named`, `Qualified`, `Lazy`, `AsyncProvider`, `Any`, `Default`).
   */
  readonly brandRootIdents: readonly string[];

  /**
   * Literal `@Named` string qualifiers peeled from `Named<T, 'qualifier'>` wrappers.
   */
  readonly qualifiers: readonly string[];
};

/**
 * Clones `node` into a detached synthetic `ts.TypeNode` safe for reuse inside rewritten AST expressions.
 *
 * @param node - Original TypeScript type node from `sf`.
 * @param sf - Owning `ts.SourceFile`.
 */
export function synthesizeCleanTypeNode(node: ts.TypeNode, sf: ts.SourceFile): ts.TypeNode {
  if (ts.isTypeReferenceNode(node)) {
    const args = node.typeArguments?.map(arg => synthesizeCleanTypeNode(arg, sf));
    return ts.factory.createTypeReferenceNode(cloneEntityName(node.typeName), args);
  }
  const reparsed = ts.createSourceFile(
    '__type_clone__.ts',
    `type __Clone = ${node.getText(sf)};`,
    ts.ScriptTarget.ES2022,
    false
  );
  return (reparsed.statements[0] as ts.TypeAliasDeclaration).type;
}

function resolveCdiBuiltinBrand(rawName: string, imports: ReadonlyMap<string, ParsedImportBinding>): string {
  const direct = imports.get(rawName);
  if (direct?.moduleSpecifier.startsWith('@sateen/cdi')) {
    return direct.importedName;
  }
  const dotIdx = rawName.indexOf('.');
  if (dotIdx !== -1) {
    const ns = imports.get(rawName.slice(0, dotIdx));
    if (ns?.moduleSpecifier.startsWith('@sateen/cdi') && ns.importedName === '*') {
      return rawName.slice(dotIdx + 1);
    }
  }
  return rawName;
}

/**
 * Peels erased `@sateen/cdi` type brands (`Named`, `Qualified`, `Lazy`, `AsyncProvider`, `Any`, `Default`), parentheses,
 * and `| undefined` / `| null` unions in any nesting order.
 *
 * @param typeNode - Input TypeScript `TypeNode`.
 * @param imports - Parsed import table of the enclosing source file.
 */
export function peelErasedCdiTypeWrappers(
  typeNode: ts.TypeNode,
  imports: ReadonlyMap<string, ParsedImportBinding>
): PeeledCdiTypeWrappers {
  let cursor = typeNode;
  let hadNullishUnion = false;
  let hadUndefinedUnion = false;
  let hadNullUnion = false;
  let hasLazyWrapper = false;
  let hasAsyncProviderWrapper = false;
  const brandRootIdents: string[] = [];
  const qualifiers: string[] = [];

  while (true) {
    if (ts.isParenthesizedTypeNode(cursor)) {
      cursor = cursor.type;
      continue;
    }
    if (ts.isUnionTypeNode(cursor)) {
      const nonNullish: ts.TypeNode[] = [];
      let sawUndef = false;
      let sawNull = false;
      for (const part of cursor.types) {
        if (part.kind === ts.SyntaxKind.UndefinedKeyword) {
          sawUndef = true;
        } else if (ts.isLiteralTypeNode(part) && part.literal.kind === ts.SyntaxKind.NullKeyword) {
          sawNull = true;
        } else {
          nonNullish.push(part);
        }
      }
      if (nonNullish.length === 1 && (sawUndef || sawNull)) {
        cursor = nonNullish[0];
        hadNullishUnion = true;
        hadUndefinedUnion ||= sawUndef;
        hadNullUnion ||= sawNull;
        continue;
      }
    }
    if (ts.isTypeReferenceNode(cursor) && cursor.typeArguments !== undefined && cursor.typeArguments.length >= 1) {
      const rawName = entityNameToText(cursor.typeName);
      const canon = resolveCdiBuiltinBrand(rawName, imports);
      if ((canon === 'Named' || canon === 'Qualified') && cursor.typeArguments.length === 2) {
        if (canon === 'Named') {
          const qualArg = cursor.typeArguments[1];
          if (ts.isLiteralTypeNode(qualArg) && ts.isStringLiteral(qualArg.literal)) {
            qualifiers.push(qualArg.literal.text);
          }
        }
        brandRootIdents.push(rawName.split('.')[0]);
        cursor = cursor.typeArguments[0];
        continue;
      }
      if (canon === 'Lazy' && cursor.typeArguments.length === 1) {
        hasLazyWrapper = true;
        brandRootIdents.push(rawName.split('.')[0]);
        cursor = cursor.typeArguments[0];
        continue;
      }
      if (canon === 'AsyncProvider' && cursor.typeArguments.length === 1) {
        hasAsyncProviderWrapper = true;
        brandRootIdents.push(rawName.split('.')[0]);
        cursor = cursor.typeArguments[0];
        continue;
      }
      if ((canon === 'Any' || canon === 'Default') && cursor.typeArguments.length === 1) {
        brandRootIdents.push(rawName.split('.')[0]);
        cursor = cursor.typeArguments[0];
        continue;
      }
    }
    break;
  }

  return {
    innerNode: cursor,
    hadNullishUnion,
    hadUndefinedUnion,
    hadNullUnion,
    hasLazyWrapper,
    hasAsyncProviderWrapper,
    brandRootIdents,
    qualifiers
  };
}

function unwrapNullUnionTarget(target: ParsedTypeExpr): ParsedTypeExpr {
  if (target.kind !== 'union') {
    return target;
  }
  const nonNull = target.types.filter(part => !(part.kind === 'literal' && part.literalText === 'null'));
  return nonNull.length === 1 ? nonNull[0] : target;
}

function containsBoundTypeParam(expr: ParsedTypeExpr, typeParamScope: ReadonlySet<string>): boolean {
  if (typeParamScope.size === 0) {
    return false;
  }
  if (expr.kind === 'ref') {
    if (expr.typeArgs.length === 0 && typeParamScope.has(expr.name)) {
      return true;
    }
    return expr.typeArgs.some(arg => containsBoundTypeParam(arg, typeParamScope));
  }
  return false;
}

/**
 * Rewrites Angular `inject(...)`, `inject<...>()` , `injectLazy(...)`, and `injectLazySignal(...)` call sites targeting CDI pure interfaces,
 * generic contracts/beans, or CDI qualifiers into `CDI_CONTAINER_BRIDGE` lookups.
 */
export class AngularInjectCallRewriter {
  private readonly emitter = new AngularBridgeLookupEmitter();

  /**
   * Creates an {@link AngularInjectCallRewriter}.
   *
   * @param catalog - Workspace and SPI contract classification catalog.
   */
  public constructor(private readonly catalog: AngularTransformCatalog) {}

  /**
   * Indexes `parsedFile.consumerInjections` by `start:length` span for $O(1)$ lookup during AST traversal.
   *
   * @param parsedFile - Parsed consumer source file summary.
   */
  public indexConsumerInjections(parsedFile: ParsedSourceFile): ReadonlyMap<string, ParsedConsumerInjection> {
    const bySpan = new Map<string, ParsedConsumerInjection>();
    for (const item of parsedFile.consumerInjections ?? []) {
      bySpan.set(`${item.span.start}:${item.span.length}`, item);
    }
    return bySpan;
  }

  /**
   * Inspects `callNode` and returns a {@link RewrittenInjectCallResult} when it targets a CDI contract, generic specialization, or qualifier;
   * returns `undefined` for standard Angular tokens (`HttpClient`, `ElementRef<HTMLElement>`, concrete non-generic classes, `InjectionToken`s).
   *
   * @param callNode - Visited `ts.CallExpression`.
   * @param options - Consumer file context, indexed `ParsedConsumerInjection` map, active import bindings, lexical generic scope, and optional `ts.Program`.
   */
  public tryRewriteCall(
    callNode: ts.CallExpression,
    options: RewriteInjectCallOptions
  ): RewrittenInjectCallResult | undefined {
    const start = options.originalCall.getStart(options.sourceFile);
    const spanKey = `${start}:${options.originalCall.getEnd() - start}`;
    const parsedInjection = options.injectionsBySpan.get(spanKey);
    if (parsedInjection === undefined) {
      return undefined;
    }

    const effectiveTarget = unwrapNullUnionTarget(parsedInjection.target);
    if (
      effectiveTarget.kind !== 'ref' ||
      effectiveTarget.name === 'never' ||
      containsBoundTypeParam(effectiveTarget, options.typeParamScope)
    ) {
      return undefined;
    }

    const directInjectLazyIdent =
      parsedInjection.fnKind === 'injectLazy' && ts.isIdentifier(callNode.expression)
        ? callNode.expression.text
        : undefined;
    const basePrunable = directInjectLazyIdent !== undefined ? [directInjectLazyIdent] : [];

    const optionsArgIdx = parsedInjection.valueTokenIdent !== undefined ? 1 : 0;
    const astOpts = this.extractAstOptionsDetails(callNode.arguments[optionsArgIdx], parsedInjection);
    const hasExplicitQualifier =
      (parsedInjection.qualifiers !== undefined && parsedInjection.qualifiers.length > 0) ||
      astOpts.dynamicQualifierExpr !== undefined;

    if (parsedInjection.valueTokenIdent !== undefined) {
      const firstArg = callNode.arguments[0];
      const origFirstArg = options.originalCall.arguments[0];
      const isInstantiationExpr =
        ts.isExpressionWithTypeArguments(firstArg) && ts.isExpressionWithTypeArguments(origFirstArg);
      const tokenExprNode = isInstantiationExpr ? origFirstArg.expression : origFirstArg;

      const explicitTypeArg = options.originalCall.typeArguments?.[0];
      const explicitPeeled =
        explicitTypeArg !== undefined
          ? peelErasedCdiTypeWrappers(explicitTypeArg, options.parsedFile.imports)
          : undefined;
      const enclosingPeeled =
        options.enclosingTypeNode !== undefined
          ? peelErasedCdiTypeWrappers(options.enclosingTypeNode, options.parsedFile.imports)
          : undefined;
      const isExplicitLazyProxy = explicitPeeled?.hasLazyWrapper === true || enclosingPeeled?.hasLazyWrapper === true;
      const isExplicitAsyncProvider = explicitPeeled?.hasAsyncProviderWrapper === true;

      let classified = this.catalog.classifyValueToken(parsedInjection.valueTokenIdent, {
        fromFilePath: options.filePath,
        parsedFile: options.parsedFile,
        typeArgs: isInstantiationExpr ? effectiveTarget.typeArgs : undefined,
        hasExplicitQualifier,
        sourceFile: options.sourceFile,
        expressionNode: tokenExprNode,
        program: options.program
      });
      let defaultContractQualifier: string | undefined;
      if (classified === undefined && (isExplicitLazyProxy || isExplicitAsyncProvider)) {
        const contractInfo = this.catalog.resolveContractTokenInfo(parsedInjection.valueTokenIdent, {
          fromFilePath: options.filePath,
          parsedFile: options.parsedFile
        });
        defaultContractQualifier = contractInfo?.qualifier;
        classified = {
          lookupName:
            contractInfo?.lookupName ??
            this.catalog.formatTypeLookupName(effectiveTarget, {
              fromFilePath: options.filePath,
              parsedFile: options.parsedFile
            }),
          syntheticValueImport: false,
          demotableValueImport: true
        };
      }
      if (classified === undefined) {
        return undefined;
      }

      const targetTypeNode = isInstantiationExpr
        ? ts.factory.createTypeReferenceNode(
            exprToEntityName(firstArg.expression),
            (origFirstArg.typeArguments as ts.NodeArray<ts.TypeNode>).map(arg =>
              synthesizeCleanTypeNode(arg, options.sourceFile)
            )
          )
        : explicitPeeled !== undefined
          ? synthesizeCleanTypeNode(explicitPeeled.innerNode, options.sourceFile)
          : enclosingPeeled !== undefined
            ? synthesizeCleanTypeNode(enclosingPeeled.innerNode, options.sourceFile)
            : ts.factory.createTypeReferenceNode(exprToEntityName(firstArg), undefined);

      const rootIdent = parsedInjection.valueTokenIdent.split('.')[0];
      const qualifiers =
        (parsedInjection.qualifiers?.length ?? 0) > 0
          ? (parsedInjection.qualifiers as readonly string[])
          : defaultContractQualifier !== undefined
            ? [defaultContractQualifier]
            : [];
      const shouldDemote =
        isInstantiationExpr ||
        classified.syntheticValueImport ||
        classified.demotableValueImport === true ||
        isExplicitLazyProxy ||
        isExplicitAsyncProvider;
      return {
        expression: this.emitter.emitLookupExpression(parsedInjection.fnKind, {
          lookupName: classified.lookupName,
          targetTypeNode,
          originalCallee: callNode.expression,
          optional: parsedInjection.optional === true || astOpts.optional,
          qualifiers,
          dynamicQualifierExpr: astOpts.dynamicQualifierExpr,
          angularFlagProperties: astOpts.angularFlagProperties,
          rawOptionsObject: astOpts.rawOptionsObject,
          lazyProxy: isExplicitLazyProxy,
          asyncProvider: isExplicitAsyncProvider,
          bindings: options.bindings
        }),
        demotableValueIdent: shouldDemote ? rootIdent : undefined,
        prunableImportIdents: [...basePrunable, ...(explicitPeeled?.brandRootIdents ?? [])]
      };
    }

    // Explicit type-argument overload: inject<Repository<Order>>(opts?), inject<Lazy<T>>(), inject<AsyncProvider<T>>()
    const origTypeArg = (options.originalCall.typeArguments as ts.NodeArray<ts.TypeNode>)[0];
    const peeled = peelErasedCdiTypeWrappers(origTypeArg, options.parsedFile.imports);
    const lookupName = this.catalog.formatTypeLookupName(effectiveTarget, {
      fromFilePath: options.filePath,
      parsedFile: options.parsedFile
    });
    const targetTypeNode = synthesizeCleanTypeNode(peeled.innerNode, options.sourceFile);
    const isLazyProxy = parsedInjection.isLazyProxy === true || peeled.hasLazyWrapper;
    const isAsyncProvider = parsedInjection.isAsyncProvider === true || peeled.hasAsyncProviderWrapper;

    return {
      expression: this.emitter.emitLookupExpression(parsedInjection.fnKind, {
        lookupName,
        targetTypeNode,
        originalCallee: callNode.expression,
        optional: parsedInjection.optional === true || peeled.hadNullishUnion || astOpts.optional,
        qualifiers: parsedInjection.qualifiers ?? [],
        dynamicQualifierExpr: astOpts.dynamicQualifierExpr,
        angularFlagProperties: astOpts.angularFlagProperties,
        rawOptionsObject: astOpts.rawOptionsObject,
        lazyProxy: isLazyProxy,
        asyncProvider: isAsyncProvider,
        bindings: options.bindings
      }),
      demotableValueIdent: effectiveTarget.name.split('.')[0],
      prunableImportIdents: [...basePrunable, ...peeled.brandRootIdents]
    };
  }

  private extractAstOptionsDetails(
    arg: ts.Expression | undefined,
    parsedInjection: ParsedConsumerInjection
  ): {
    readonly optional: boolean;
    readonly dynamicQualifierExpr?: ts.Expression;
    readonly angularFlagProperties: readonly ts.ObjectLiteralElementLike[];
    readonly rawOptionsObject?: ts.ObjectLiteralExpression;
  } {
    if (arg === undefined || ts.isStringLiteral(arg)) {
      return { optional: false, angularFlagProperties: [] };
    }
    if (!ts.isObjectLiteralExpression(arg)) {
      return {
        optional: false,
        dynamicQualifierExpr: arg,
        angularFlagProperties: []
      };
    }

    let optional = false;
    let dynamicQualifierExpr: ts.Expression | undefined;
    const angularFlagProperties: ts.ObjectLiteralElementLike[] = [];

    for (const prop of arg.properties) {
      if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
        if (prop.name.text === 'optional') {
          optional = prop.initializer.kind === ts.SyntaxKind.TrueKeyword;
          continue;
        }
        if (prop.name.text === 'qualifier') {
          if (parsedInjection.qualifiers === undefined) {
            dynamicQualifierExpr = prop.initializer;
          }
          continue;
        }
      }
      angularFlagProperties.push(prop);
    }

    return {
      optional,
      dynamicQualifierExpr,
      angularFlagProperties,
      rawOptionsObject: arg
    };
  }
}
