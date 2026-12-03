/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { formatQualifierRecord, formatQualifierSetKey, type QualifierValue } from '@sateen/cdi';
import { type ParsedImportBinding, type ParsedSourceFile, TsAstSourceParser } from '@sateen/cdi/codegen';
import ts from 'typescript';
import type { AngularTransformCatalog } from './angular-transform-catalog';
import { AngularBridgeLookupEmitter } from './bridge-lookup-emitter';
import type { SourceFileImportSession } from './consumer-import-hygiene';
import { peelErasedCdiTypeWrappers, synthesizeCleanTypeNode } from './inject-call-rewriter';

const ANGULAR_CLASS_DECORATORS = new Set<string>(['Component', 'Directive', 'Pipe', 'Injectable']);
const CDI_CLASS_BEAN_DECORATORS = new Set<string>([
  'Alternative',
  'ApplicationScoped',
  'AssistedFactory',
  'Decorator',
  'Dependent',
  'RequestScoped',
  'Scoped',
  'SessionScoped',
  'Singleton'
]);

type ResolvedDecoratorMatch = {
  readonly importedName: string;
  readonly rootIdent: string;
  readonly callExpr?: ts.CallExpression;
};

type SynthesizedTokenSpec = {
  readonly mode: 'contract' | 'lazy' | 'async';
  readonly lookupName: string;
  readonly qualifier?: string;
  readonly optional: boolean;
  readonly targetTypeNode: ts.TypeNode;
};

/**
 * Deduplicated module-level bridge token declaration emitted for a rewritten Angular constructor `@Inject(...)` parameter.
 */
export type SynthesizedTokenDeclarationEntry = {
  /**
   * Collision-safe local identifier bound to the synthesized `InjectionToken` constant.
   */
  readonly identName: string;

  /**
   * Top-level `const` variable statement initializing the synthesized `InjectionToken`.
   */
  readonly statement: ts.VariableStatement;
};

/**
 * Contextual options passed to {@link AngularDecoratedMemberRewriter.rewriteClass}.
 */
export type RewriteDecoratedClassOptions = {
  /**
   * Original `ts.SourceFile` owning the class declaration.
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
   * Active per-file import tracking and allocation session.
   */
  readonly session: SourceFileImportSession;

  /**
   * Deduplicated module-level token declaration cache shared across classes in the same file.
   */
  readonly tokenDeclarations: Map<string, SynthesizedTokenDeclarationEntry>;

  /**
   * When `true` (active `ts.transpileModule` / `ts-jest` emit with `emitDecoratorMetadata: true`), replaces rewritten
   * constructor parameter type annotations with `unknown` so TypeScript's `design:paramtypes` emitter never re-introduces
   * a static `require(...)` of the pruned lazy implementation module.
   */
  readonly stripRewrittenParamType?: boolean;
};

/**
 * Rewrite outcome returned by {@link AngularDecoratedMemberRewriter.rewriteClass}.
 */
export type RewriteDecoratedClassResult = {
  /**
   * Updated (or original) `ts.ClassDeclaration`.
   */
  readonly classNode: ts.ClassDeclaration;

  /**
   * True when at least one constructor parameter or `@Inject()` field was rewritten.
   */
  readonly changed: boolean;

  /**
   * Local value identifiers whose runtime references were eliminated and should be demoted to `import type`.
   */
  readonly demotableIdents: readonly string[];

  /**
   * Stripped CDI decorator or wrapper identifiers eligible for unused-import pruning.
   */
  readonly prunableIdents: readonly string[];
};

function exprToDottedIdent(expr: ts.Expression): string | undefined {
  if (ts.isIdentifier(expr)) {
    return expr.text;
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const left = exprToDottedIdent(expr.expression);
    return left !== undefined ? `${left}.${expr.name.text}` : undefined;
  }
  return undefined;
}

function entityNameRootIdent(name: ts.EntityName): string {
  return ts.isIdentifier(name) ? name.text : entityNameRootIdent(name.left);
}

function resolveDecoratorImport(
  dec: ts.Decorator,
  imports: ReadonlyMap<string, ParsedImportBinding>,
  source: 'angular' | 'cdi'
): ResolvedDecoratorMatch | undefined {
  const callExpr = ts.isCallExpression(dec.expression) ? dec.expression : undefined;
  const callee = callExpr !== undefined ? callExpr.expression : dec.expression;
  const ident = exprToDottedIdent(callee);
  if (ident === undefined) {
    return undefined;
  }
  const matchesModule = (modSpec: string): boolean =>
    source === 'angular' ? modSpec === '@angular/core' : modSpec.startsWith('@sateen/cdi');

  const direct = imports.get(ident);
  if (direct !== undefined) {
    return direct.typeOnly !== true && matchesModule(direct.moduleSpecifier)
      ? { importedName: direct.importedName, rootIdent: ident, callExpr }
      : undefined;
  }
  const dotIdx = ident.indexOf('.');
  if (dotIdx !== -1) {
    const nsName = ident.slice(0, dotIdx);
    const ns = imports.get(nsName);
    if (ns !== undefined && ns.typeOnly !== true && ns.importedName === '*' && matchesModule(ns.moduleSpecifier)) {
      return { importedName: ident.slice(dotIdx + 1), rootIdent: nsName, callExpr };
    }
  }
  return undefined;
}

function extractObjectLiteralQualifierRecord(expr: ts.ObjectLiteralExpression): string {
  const record: Record<string, QualifierValue> = {};
  for (const prop of expr.properties) {
    const assign = prop as ts.PropertyAssignment;
    const key = (assign.name as ts.Identifier).text;
    if (ts.isStringLiteral(assign.initializer)) {
      record[key] = assign.initializer.text;
    } else if (ts.isNumericLiteral(assign.initializer)) {
      record[key] = Number(assign.initializer.text);
    } else {
      record[key] = assign.initializer.kind === ts.SyntaxKind.TrueKeyword;
    }
  }
  return formatQualifierRecord(record);
}

function extractCdiDecoratorQualifier(match: ResolvedDecoratorMatch): string | undefined {
  const arg = match.callExpr?.arguments[0];
  if (arg === undefined) {
    return undefined;
  }
  if (match.importedName === 'Named' && ts.isStringLiteral(arg)) {
    return arg.text;
  }
  return extractObjectLiteralQualifierRecord(arg as ts.ObjectLiteralExpression);
}

function sanitizeTokenIdentSegment(lookupName: string): string {
  return lookupName.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

/**
 * Pre-`ngtsc` AST rewriter lowering Angular `@Component` / `@Directive` / `@Pipe` / `@Injectable` constructor
 * `@Inject(Contract)` + `@Lazy()` / `Lazy<T>` / `AsyncProvider<T>` parameters and Sateen field `@Inject()` declarations
 * into code-split-safe `CDI_CONTAINER_BRIDGE` lookups and `InjectionToken`s.
 */
export class AngularDecoratedMemberRewriter {
  private readonly parser = new TsAstSourceParser();
  private readonly lookupEmitter = new AngularBridgeLookupEmitter();

  /**
   * Creates an {@link AngularDecoratedMemberRewriter}.
   *
   * @param catalog - Workspace and SPI contract classification catalog.
   */
  public constructor(private readonly catalog: AngularTransformCatalog) {}

  /**
   * Inspects an Angular-decorated class declaration and rewrites eligible constructor `@Inject(...)` parameters
   * and Sateen field `@Inject()` properties prior to `ngtsc` compilation.
   *
   * @param classNode - Visited `ts.ClassDeclaration`.
   * @param options - Source file, parsed summary, import session, and file-scoped token declaration cache.
   */
  public rewriteClass(
    classNode: ts.ClassDeclaration,
    options: RewriteDecoratedClassOptions
  ): RewriteDecoratedClassResult {
    const classDecs = ts.getDecorators(classNode) ?? [];
    const isAngularClass = classDecs.some(dec => {
      const match = resolveDecoratorImport(dec, options.parsedFile.imports, 'angular');
      return match !== undefined && ANGULAR_CLASS_DECORATORS.has(match.importedName);
    });
    if (!isAngularClass) {
      return { classNode, changed: false, demotableIdents: [], prunableIdents: [] };
    }
    const isCdiManagedClass = classDecs.some(dec => {
      const match = resolveDecoratorImport(dec, options.parsedFile.imports, 'cdi');
      return match !== undefined && CDI_CLASS_BEAN_DECORATORS.has(match.importedName);
    });
    if (isCdiManagedClass) {
      return { classNode, changed: false, demotableIdents: [], prunableIdents: [] };
    }

    let changed = false;
    const demotableIdents: string[] = [];
    const prunableIdents: string[] = [];
    const nextMembers: ts.ClassElement[] = [];

    for (const member of classNode.members) {
      if (ts.isConstructorDeclaration(member)) {
        const rewrittenCtor = this.rewriteConstructor(member, options, demotableIdents, prunableIdents);
        if (rewrittenCtor !== member) {
          changed = true;
        }
        nextMembers.push(rewrittenCtor);
        continue;
      }
      if (ts.isPropertyDeclaration(member) && member.initializer === undefined) {
        const rewrittenProp = this.rewriteInjectField(member, options, demotableIdents, prunableIdents);
        if (rewrittenProp !== member) {
          changed = true;
        }
        nextMembers.push(rewrittenProp);
        continue;
      }
      nextMembers.push(member);
    }

    if (!changed) {
      return { classNode, changed: false, demotableIdents: [], prunableIdents: [] };
    }

    return {
      classNode: ts.factory.updateClassDeclaration(
        classNode,
        classNode.modifiers,
        classNode.name,
        classNode.typeParameters,
        classNode.heritageClauses,
        nextMembers
      ),
      changed: true,
      demotableIdents,
      prunableIdents
    };
  }

  private rewriteConstructor(
    ctor: ts.ConstructorDeclaration,
    options: RewriteDecoratedClassOptions,
    demotableIdents: string[],
    prunableIdents: string[]
  ): ts.ConstructorDeclaration {
    let ctorChanged = false;
    const nextParams: ts.ParameterDeclaration[] = [];

    for (const param of ctor.parameters) {
      const rewritten = this.rewriteConstructorParam(param, options, demotableIdents, prunableIdents);
      if (rewritten !== param) {
        ctorChanged = true;
      }
      nextParams.push(rewritten);
    }

    if (!ctorChanged) {
      return ctor;
    }

    return ts.factory.updateConstructorDeclaration(ctor, ctor.modifiers, nextParams, ctor.body);
  }

  private rewriteConstructorParam(
    param: ts.ParameterDeclaration,
    options: RewriteDecoratedClassOptions,
    demotableIdents: string[],
    prunableIdents: string[]
  ): ts.ParameterDeclaration {
    const modifiers = param.modifiers;
    if (modifiers === undefined) {
      return param;
    }

    let ngInjectIndex = -1;
    let ngInjectCallee: ts.Expression | undefined;
    let tokenIdent: string | undefined;
    let hasLazyDec = false;
    let hasOptionalDec = false;
    const decoratorQualifiers: string[] = [];
    const strippedIndices = new Set<number>();
    const strippedIdents: string[] = [];

    for (let idx = 0; idx < modifiers.length; idx++) {
      const mod = modifiers[idx];
      if (!ts.isDecorator(mod)) {
        continue;
      }
      const ngMatch = resolveDecoratorImport(mod, options.parsedFile.imports, 'angular');
      if (ngMatch !== undefined) {
        if (ngMatch.importedName === 'Inject' && ngMatch.callExpr?.arguments[0] !== undefined) {
          ngInjectIndex = idx;
          ngInjectCallee = ngMatch.callExpr.expression;
          tokenIdent = exprToDottedIdent(ngMatch.callExpr.arguments[0]);
        } else if (ngMatch.importedName === 'Optional') {
          hasOptionalDec = true;
        }
        continue;
      }
      const cdiMatch = resolveDecoratorImport(mod, options.parsedFile.imports, 'cdi');
      if (cdiMatch !== undefined) {
        if (cdiMatch.importedName === 'Lazy') {
          hasLazyDec = true;
          strippedIndices.add(idx);
          strippedIdents.push(cdiMatch.rootIdent);
        } else if (cdiMatch.importedName === 'Named' || cdiMatch.importedName === 'Qualifier') {
          const qual = extractCdiDecoratorQualifier(cdiMatch);
          if (qual !== undefined) {
            decoratorQualifiers.push(qual);
          }
          strippedIndices.add(idx);
          strippedIdents.push(cdiMatch.rootIdent);
        }
      }
    }

    if (ngInjectIndex === -1 || ngInjectCallee === undefined || tokenIdent === undefined) {
      return param;
    }

    const peeled =
      param.type !== undefined ? peelErasedCdiTypeWrappers(param.type, options.parsedFile.imports) : undefined;
    const isAsyncProvider = peeled?.hasAsyncProviderWrapper === true;
    const isExplicitLazy = hasLazyDec || peeled?.hasLazyWrapper === true;
    const isPureInterface = this.catalog.isSyntheticPureInterfaceSymbol(tokenIdent, {
      fromFilePath: options.filePath,
      parsedFile: options.parsedFile
    });
    const isLazyBean = this.catalog.isLazyBeanSymbol(tokenIdent, {
      fromFilePath: options.filePath,
      parsedFile: options.parsedFile
    });

    if (!(isAsyncProvider || isExplicitLazy || isPureInterface || isLazyBean)) {
      return param;
    }

    const contractInfo = this.catalog.resolveContractTokenInfo(tokenIdent, {
      fromFilePath: options.filePath,
      parsedFile: options.parsedFile
    });
    const lookupName =
      contractInfo?.lookupName ?? this.resolveLookupNameFromTypeOrIdent(peeled?.innerNode, tokenIdent, options);
    const mergedQuals = [...new Set([...(peeled?.qualifiers ?? []), ...decoratorQualifiers])].sort();
    const qualifierKey = mergedQuals.length > 0 ? formatQualifierSetKey(mergedQuals) : contractInfo?.qualifier;
    const isOptional =
      param.questionToken !== undefined ||
      param.initializer !== undefined ||
      hasOptionalDec ||
      peeled?.hadNullishUnion === true;

    const targetTypeNode =
      peeled !== undefined
        ? synthesizeCleanTypeNode(peeled.innerNode, options.sourceFile)
        : ts.factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword);
    const mode: 'contract' | 'lazy' | 'async' = isAsyncProvider ? 'async' : isExplicitLazy ? 'lazy' : 'contract';

    const tokenIdentName = this.ensureModuleTokenDeclaration(
      {
        mode,
        lookupName,
        qualifier: qualifierKey,
        optional: isOptional,
        targetTypeNode
      },
      options
    );

    const f = ts.factory;
    const nextModifiers: ts.ModifierLike[] = [];
    for (let idx = 0; idx < modifiers.length; idx++) {
      if (strippedIndices.has(idx)) {
        continue;
      }
      if (idx === ngInjectIndex) {
        nextModifiers.push(
          f.createDecorator(f.createCallExpression(ngInjectCallee, undefined, [f.createIdentifier(tokenIdentName)]))
        );
        continue;
      }
      nextModifiers.push(modifiers[idx]);
    }

    demotableIdents.push(tokenIdent.split('.')[0]);
    if (peeled !== undefined && ts.isTypeReferenceNode(peeled.innerNode)) {
      demotableIdents.push(entityNameRootIdent(peeled.innerNode.typeName));
    }
    for (const ident of strippedIdents) {
      demotableIdents.push(ident);
      prunableIdents.push(ident);
    }
    for (const brandIdent of peeled?.brandRootIdents ?? []) {
      demotableIdents.push(brandIdent);
      prunableIdents.push(brandIdent);
    }

    return f.updateParameterDeclaration(
      param,
      nextModifiers,
      param.dotDotDotToken,
      param.name,
      param.questionToken,
      options.stripRewrittenParamType === true ? undefined : param.type,
      param.initializer
    );
  }

  private rewriteInjectField(
    member: ts.PropertyDeclaration,
    options: RewriteDecoratedClassOptions,
    demotableIdents: string[],
    prunableIdents: string[]
  ): ts.PropertyDeclaration {
    const modifiers = member.modifiers;
    if (modifiers === undefined) {
      return member;
    }

    let hasCdiInject = false;
    let tokenIdent: string | undefined;
    let hasLazyDec = false;
    const decoratorQualifiers: string[] = [];
    const strippedIndices = new Set<number>();
    const strippedIdents: string[] = [];

    for (let idx = 0; idx < modifiers.length; idx++) {
      const mod = modifiers[idx];
      if (!ts.isDecorator(mod)) {
        continue;
      }
      const cdiMatch = resolveDecoratorImport(mod, options.parsedFile.imports, 'cdi');
      if (cdiMatch === undefined) {
        continue;
      }
      if (cdiMatch.importedName === 'Inject') {
        hasCdiInject = true;
        if (cdiMatch.callExpr?.arguments[0] !== undefined) {
          tokenIdent = exprToDottedIdent(cdiMatch.callExpr.arguments[0]);
        }
        strippedIndices.add(idx);
        strippedIdents.push(cdiMatch.rootIdent);
      } else if (cdiMatch.importedName === 'Lazy') {
        hasLazyDec = true;
        strippedIndices.add(idx);
        strippedIdents.push(cdiMatch.rootIdent);
      } else if (cdiMatch.importedName === 'Named' || cdiMatch.importedName === 'Qualifier') {
        const qual = extractCdiDecoratorQualifier(cdiMatch);
        if (qual !== undefined) {
          decoratorQualifiers.push(qual);
        }
        strippedIndices.add(idx);
        strippedIdents.push(cdiMatch.rootIdent);
      }
    }

    if (!hasCdiInject || (member.type === undefined && tokenIdent === undefined)) {
      return member;
    }

    const peeled =
      member.type !== undefined ? peelErasedCdiTypeWrappers(member.type, options.parsedFile.imports) : undefined;
    const contractInfo =
      tokenIdent !== undefined
        ? this.catalog.resolveContractTokenInfo(tokenIdent, {
            fromFilePath: options.filePath,
            parsedFile: options.parsedFile
          })
        : undefined;
    const lookupName =
      contractInfo?.lookupName ??
      this.resolveLookupNameFromTypeOrIdent(peeled?.innerNode, tokenIdent as string, options);
    const mergedQuals = [...new Set([...(peeled?.qualifiers ?? []), ...decoratorQualifiers])].sort();
    const effectiveQualifiers =
      mergedQuals.length > 0 ? mergedQuals : contractInfo?.qualifier !== undefined ? [contractInfo.qualifier] : [];

    const isAsyncProvider = peeled?.hasAsyncProviderWrapper === true;
    const isLazyProxy = !isAsyncProvider && (hasLazyDec || peeled?.hasLazyWrapper === true);
    const isOptional = member.questionToken !== undefined || peeled?.hadNullishUnion === true;
    const missingReturnValue: 'null' | 'undefined' =
      member.questionToken !== undefined || (peeled?.hadUndefinedUnion === true && !peeled.hadNullUnion)
        ? 'undefined'
        : 'null';
    const targetTypeNode =
      peeled !== undefined
        ? synthesizeCleanTypeNode(peeled.innerNode, options.sourceFile)
        : ts.factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword);

    const initializer = this.lookupEmitter.emitLookupExpression('inject', {
      lookupName,
      targetTypeNode,
      originalCallee: options.session.ensureNgInjectExpr(),
      optional: isOptional,
      qualifiers: effectiveQualifiers,
      angularFlagProperties: [],
      lazyProxy: isLazyProxy,
      asyncProvider: isAsyncProvider,
      missingReturnValue,
      bindings: options.session
    });

    const nextModifiers = modifiers.filter((_mod, idx) => !strippedIndices.has(idx));

    if (tokenIdent !== undefined) {
      const tokenRoot = tokenIdent.split('.')[0];
      demotableIdents.push(tokenRoot);
      prunableIdents.push(tokenRoot);
    }
    if (peeled !== undefined && ts.isTypeReferenceNode(peeled.innerNode)) {
      demotableIdents.push(entityNameRootIdent(peeled.innerNode.typeName));
    }
    for (const ident of strippedIdents) {
      demotableIdents.push(ident);
      prunableIdents.push(ident);
    }
    for (const brandIdent of peeled?.brandRootIdents ?? []) {
      demotableIdents.push(brandIdent);
      prunableIdents.push(brandIdent);
    }

    return ts.factory.updatePropertyDeclaration(
      member,
      nextModifiers,
      member.name,
      member.questionToken,
      member.type,
      initializer
    );
  }

  private resolveLookupNameFromTypeOrIdent(
    innerTypeNode: ts.TypeNode | undefined,
    fallbackIdent: string,
    options: RewriteDecoratedClassOptions
  ): string {
    if (innerTypeNode !== undefined) {
      const parsedExpr = this.parser.parseTypeExpressionText(innerTypeNode.getText(options.sourceFile));
      return this.catalog.formatTypeLookupName(parsedExpr, {
        fromFilePath: options.filePath,
        parsedFile: options.parsedFile
      });
    }
    return this.catalog.formatTypeLookupName(
      { kind: 'ref', name: fallbackIdent, typeArgs: [] },
      { fromFilePath: options.filePath, parsedFile: options.parsedFile }
    );
  }

  private ensureModuleTokenDeclaration(spec: SynthesizedTokenSpec, options: RewriteDecoratedClassOptions): string {
    const cacheKey = `${spec.mode}::${spec.lookupName}::${spec.qualifier ?? ''}::${String(spec.optional)}`;
    const existing = options.tokenDeclarations.get(cacheKey);
    if (existing !== undefined) {
      return existing.identName;
    }

    const factoryExport =
      spec.mode === 'async'
        ? 'defineAsyncContract'
        : spec.mode === 'lazy'
          ? 'defineLazyContract'
          : 'defineAngularContract';
    const prefix =
      spec.mode === 'async' ? '__cdiAsyncToken_' : spec.mode === 'lazy' ? '__cdiLazyToken_' : '__cdiContractToken_';

    const identName = options.session.reserveUniqueIdentifier(`${prefix}${sanitizeTokenIdentSegment(spec.lookupName)}`);
    const factoryLocal = options.session.allocateValueImport({
      moduleSpecifier: '@sateen/plugin-angular',
      exportedName: factoryExport
    });
    const factoryIdent = options.session.createBoundValueIdentifier(factoryLocal, {
      moduleSpecifier: '@sateen/plugin-angular',
      exportedName: factoryExport
    });

    const f = ts.factory;
    const callArgs: ts.Expression[] = [f.createStringLiteral(spec.lookupName)];
    const optProps: ts.ObjectLiteralElementLike[] = [];
    if (spec.qualifier !== undefined) {
      optProps.push(f.createPropertyAssignment('qualifier', f.createStringLiteral(spec.qualifier)));
    }
    if (spec.optional) {
      optProps.push(f.createPropertyAssignment('optional', f.createTrue()));
    }
    if (optProps.length > 0) {
      callArgs.push(f.createObjectLiteralExpression(optProps, false));
    }

    const factoryCall = ts.addSyntheticLeadingComment(
      f.createCallExpression(factoryIdent, [spec.targetTypeNode], callArgs),
      ts.SyntaxKind.MultiLineCommentTrivia,
      ' @__PURE__ ',
      false
    );

    const statement = f.createVariableStatement(
      undefined,
      f.createVariableDeclarationList(
        [f.createVariableDeclaration(f.createIdentifier(identName), undefined, undefined, factoryCall)],
        ts.NodeFlags.Const
      )
    );
    options.tokenDeclarations.set(cacheKey, { identName, statement });
    return identName;
  }
}
