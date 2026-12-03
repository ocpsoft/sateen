/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import type { AstSourceSpan, ParsedImportBinding, ParsedSourceFile, ParsedTypeExpr } from '../models';
import { AstSyntaxHelpers, type LexicalScope } from '../parser/lexical-utils';
import { AstTypeExpressionParser } from '../parser/type-expression-parser';
import { type AngularImportBindings, collectAngularImportBindings } from './angular-ast-scanner';

const ANGULAR_CLASS_DECORATORS = new Set<string>(['Component', 'Directive', 'Pipe', 'Injectable']);
const PARAMETER_TOKEN_DECORATORS = new Set<string>(['Inject', 'Attribute']);

/**
 * Constructor `@Inject(Contract)` / class parameter or `@Inject()` (`from '@sateen/cdi'`) component field
 * inspected for Angular lazy/async injection diagnostics (`96523`).
 */
export type AngularDecoratedConsumerSite = {
  /**
   * Structural kind of Angular consumer injection site.
   */
  readonly siteKind: 'constructorParam' | 'injectField';

  /**
   * Enclosing Angular class identifier.
   */
  readonly className: string;

  /**
   * Unwrapped target contract or bean type expression.
   */
  readonly target: ParsedTypeExpr;

  /**
   * Optional runtime token identifier passed inside `@Inject(Token)` on constructor parameters.
   */
  readonly tokenIdent?: string;

  /**
   * Canonical sorted qualifier set extracted from `Named<...>`, `Qualified<...>`, `@Named(...)`, or `@Qualifier(...)`.
   */
  readonly qualifiers: readonly string[];

  /**
   * True when the site uses `AsyncProvider<T>` (or `() => Promise<T>`).
   */
  readonly isAsyncProvider: boolean;

  /**
   * True when the site explicitly requests a lazy client proxy via `Lazy<T>` or `@Lazy()`.
   */
  readonly isLazyProxy: boolean;

  /**
   * True when the site permits `undefined` (`?`, `| undefined`, or `@Optional()`).
   */
  readonly optional: boolean;

  /**
   * Source span of the constructor parameter or class field declaration.
   */
  readonly span: AstSourceSpan;
};

function isAngularClassDecorator(tsModule: typeof ts, dec: ts.Decorator, bindings: AngularImportBindings): boolean {
  const target = tsModule.isCallExpression(dec.expression) ? dec.expression.expression : dec.expression;
  if (tsModule.isIdentifier(target)) {
    return bindings.classDecorators.has(target.text);
  }
  return (
    tsModule.isPropertyAccessExpression(target) &&
    tsModule.isIdentifier(target.expression) &&
    bindings.angularCoreNamespaces.has(target.expression.text) &&
    ANGULAR_CLASS_DECORATORS.has(target.name.text)
  );
}

function isParamInjectDecorator(
  tsModule: typeof ts,
  dec: ts.Decorator,
  bindings: AngularImportBindings
): ts.Expression | undefined {
  const callExpr = tsModule.isCallExpression(dec.expression) ? dec.expression : undefined;
  if (callExpr === undefined) {
    return undefined;
  }
  const target = callExpr.expression;
  const isMatch =
    (tsModule.isIdentifier(target) && bindings.paramTokenDecorators.has(target.text)) ||
    (tsModule.isPropertyAccessExpression(target) &&
      tsModule.isIdentifier(target.expression) &&
      bindings.angularCoreNamespaces.has(target.expression.text) &&
      PARAMETER_TOKEN_DECORATORS.has(target.name.text));
  return isMatch ? callExpr.arguments[0] : undefined;
}

function isCdiDecoratorName(
  tsModule: typeof ts,
  dec: ts.Decorator,
  syntax: AstSyntaxHelpers,
  imports: ReadonlyMap<string, ParsedImportBinding>,
  expectedName: string
): ts.CallExpression | undefined {
  const callExpr = tsModule.isCallExpression(dec.expression) ? dec.expression : undefined;
  const ident = syntax.exprToDottedIdent(callExpr !== undefined ? callExpr.expression : dec.expression);
  if (ident === undefined) {
    return undefined;
  }
  const binding = imports.get(ident);
  if (binding !== undefined) {
    if (
      binding.typeOnly !== true &&
      binding.moduleSpecifier.startsWith('@sateen/cdi') &&
      binding.importedName === expectedName
    ) {
      return callExpr;
    }
    return undefined;
  }
  const dotIdx = ident.indexOf('.');
  if (dotIdx !== -1) {
    const nsBinding = imports.get(ident.slice(0, dotIdx));
    if (
      nsBinding !== undefined &&
      nsBinding.typeOnly !== true &&
      nsBinding.moduleSpecifier.startsWith('@sateen/cdi') &&
      nsBinding.importedName === '*' &&
      ident.slice(dotIdx + 1) === expectedName
    ) {
      return callExpr;
    }
  }
  return undefined;
}

/**
 * Collects Angular `@Component` / `@Directive` / `@Pipe` / `@Injectable` constructor parameter sites
 * (`@Inject(Contract)`, `@Lazy()`, `Lazy<T>`, `AsyncProvider<T>`, direct bean classes) and `@Inject()` (`from '@sateen/cdi'`)
 * component field sites for lazy/async consumer validation.
 *
 * @param tsModule - Host TypeScript compiler API object.
 * @param sf - Target TypeScript `SourceFile`.
 * @param parsed - Parsed syntax summary of `sf`.
 */
export function collectAngularDecoratedConsumerSites(
  tsModule: typeof ts,
  sf: ts.SourceFile,
  parsed: ParsedSourceFile
): readonly AngularDecoratedConsumerSite[] {
  const bindings = collectAngularImportBindings(parsed.imports);
  if (bindings.classDecorators.size === 0 && bindings.angularCoreNamespaces.size === 0) {
    return [];
  }

  const syntax = new AstSyntaxHelpers(tsModule);
  const typeParser = new AstTypeExpressionParser(syntax, tsModule);
  const emptyScope: LexicalScope = { nsSegments: [], typeParams: new Set() };
  const results: AngularDecoratedConsumerSite[] = [];

  const visit = (node: ts.Node): void => {
    if (tsModule.isClassDeclaration(node) && node.name !== undefined) {
      const classDecs = tsModule.getDecorators(node) ?? [];
      if (classDecs.some(dec => isAngularClassDecorator(tsModule, dec, bindings))) {
        const className = node.name.text;
        for (const member of node.members) {
          if (tsModule.isConstructorDeclaration(member) && member.body !== undefined) {
            for (const param of member.parameters) {
              const site = extractConstructorParamSite(
                tsModule,
                sf,
                className,
                param,
                parsed,
                bindings,
                syntax,
                typeParser,
                emptyScope
              );
              if (site !== undefined) {
                results.push(site);
              }
            }
          } else if (tsModule.isPropertyDeclaration(member) && member.type !== undefined) {
            const site = extractInjectFieldSite(
              tsModule,
              sf,
              className,
              member,
              parsed,
              syntax,
              typeParser,
              emptyScope
            );
            if (site !== undefined) {
              results.push(site);
            }
          }
        }
      }
    }
    tsModule.forEachChild(node, visit);
  };

  tsModule.forEachChild(sf, visit);
  return results;
}

function extractConstructorParamSite(
  tsModule: typeof ts,
  sf: ts.SourceFile,
  className: string,
  param: ts.ParameterDeclaration,
  parsed: ParsedSourceFile,
  bindings: AngularImportBindings,
  syntax: AstSyntaxHelpers,
  typeParser: AstTypeExpressionParser,
  scope: LexicalScope
): AngularDecoratedConsumerSite | undefined {
  if (param.type === undefined) {
    return undefined;
  }
  const decs = tsModule.getDecorators(param) ?? [];
  let tokenIdent: string | undefined;
  let hasLazyDec = false;
  let hasOptionalDec = false;
  const extraQuals: string[] = [];

  for (const dec of decs) {
    const tokenArg = isParamInjectDecorator(tsModule, dec, bindings);
    if (tokenArg !== undefined) {
      tokenIdent = syntax.exprToDottedIdent(tokenArg);
    }
    if (isCdiDecoratorName(tsModule, dec, syntax, parsed.imports, 'Lazy') !== undefined) {
      hasLazyDec = true;
    }
    const namedCall = isCdiDecoratorName(tsModule, dec, syntax, parsed.imports, 'Named');
    if (namedCall?.arguments[0] !== undefined && tsModule.isStringLiteral(namedCall.arguments[0])) {
      extraQuals.push(namedCall.arguments[0].text);
    }
    const callExpr = tsModule.isCallExpression(dec.expression) ? dec.expression : undefined;
    const rawIdent = syntax.exprToDottedIdent(callExpr !== undefined ? callExpr.expression : dec.expression);
    if (rawIdent !== undefined && syntax.resolveBuiltinName(rawIdent, parsed.imports) === 'Optional') {
      hasOptionalDec = true;
    }
  }

  const unwrapped = typeParser.unwrapTypeNode(param.type, sf, parsed.imports, scope, parsed.localDeclarations);
  const qualifiers = [...new Set([...(unwrapped.qualifiers ?? []), ...extraQuals])].sort();
  const start = param.getStart(sf);
  return {
    siteKind: 'constructorParam',
    className,
    target: unwrapped.target,
    ...(tokenIdent !== undefined ? { tokenIdent } : {}),
    qualifiers,
    isAsyncProvider: unwrapped.kind === 'asyncProvider',
    isLazyProxy: unwrapped.isLazyProxy === true || hasLazyDec,
    optional:
      param.questionToken !== undefined || param.initializer !== undefined || hasOptionalDec || unwrapped.outerOptional,
    span: { start, length: param.getEnd() - start }
  };
}

function extractInjectFieldSite(
  tsModule: typeof ts,
  sf: ts.SourceFile,
  className: string,
  member: ts.PropertyDeclaration,
  parsed: ParsedSourceFile,
  syntax: AstSyntaxHelpers,
  typeParser: AstTypeExpressionParser,
  scope: LexicalScope
): AngularDecoratedConsumerSite | undefined {
  const decs = tsModule.getDecorators(member) ?? [];
  let hasCdiInject = false;
  let hasLazyDec = false;
  const extraQuals: string[] = [];

  for (const dec of decs) {
    if (isCdiDecoratorName(tsModule, dec, syntax, parsed.imports, 'Inject') !== undefined) {
      hasCdiInject = true;
    }
    if (isCdiDecoratorName(tsModule, dec, syntax, parsed.imports, 'Lazy') !== undefined) {
      hasLazyDec = true;
    }
    const namedCall = isCdiDecoratorName(tsModule, dec, syntax, parsed.imports, 'Named');
    if (namedCall?.arguments[0] !== undefined && tsModule.isStringLiteral(namedCall.arguments[0])) {
      extraQuals.push(namedCall.arguments[0].text);
    }
  }

  if (!hasCdiInject) {
    return undefined;
  }

  const unwrapped = typeParser.unwrapTypeNode(
    member.type as ts.TypeNode,
    sf,
    parsed.imports,
    scope,
    parsed.localDeclarations
  );
  const qualifiers = [...new Set([...(unwrapped.qualifiers ?? []), ...extraQuals])].sort();
  const start = member.getStart(sf);
  return {
    siteKind: 'injectField',
    className,
    target: unwrapped.target,
    qualifiers,
    isAsyncProvider: unwrapped.kind === 'asyncProvider',
    isLazyProxy: unwrapped.isLazyProxy === true || hasLazyDec,
    optional: member.questionToken !== undefined || unwrapped.outerOptional,
    span: { start, length: member.getEnd() - start }
  };
}
