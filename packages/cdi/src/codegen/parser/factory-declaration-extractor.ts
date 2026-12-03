/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import { formatQualifierSetKey } from '../../runtime/qualifier-utils';
import type { BeanScope, QualifierRecord } from '../../types';
import type {
  ParsedBoundInterceptorFactory,
  ParsedBoundQualifierFactory,
  ParsedBoundStartupFactory,
  ParsedContractToken,
  ParsedExternalProperty,
  ParsedImportBinding,
  ParsedStereotypeDefinition
} from '../models';
import { assertSafePropertyKey } from '../security-paths';
import type { AstSyntaxHelpers, LexicalScope } from './lexical-utils';
import type { TypeExpressionParser } from './type-expression-parser';

/**
 * Behavioral contract for extracting module-level CDI declarations (`bindInterceptor`, `defineQualifier`, `defineScope`, `defineStereotype`, and `CdiExternals`).
 */
export interface FactoryAndExternalsExtractor {
  /**
   * Collects `bindInterceptor`, `defineQualifier`, `defineScope`, `defineStereotype`, and `defineContract` factory declarations from a `const` / `let` statement.
   */
  collectVariableFactories(
    stmt: ts.VariableStatement,
    sf: ts.SourceFile,
    isExported: boolean,
    nsSegments: readonly string[],
    imports: ReadonlyMap<string, ParsedImportBinding>,
    localDeclarations: Set<string>,
    localExports: Set<string>,
    boundInterceptorFactories: Map<string, ParsedBoundInterceptorFactory>,
    boundQualifierFactories: Map<string, ParsedBoundQualifierFactory>,
    boundScopeFactories: Map<string, string>,
    proxiedScopes: Set<string>,
    scopeParents: Map<string, string>,
    stereotypes: Map<string, ParsedStereotypeDefinition>,
    contractTokens: Map<string, ParsedContractToken>,
    boundStartupFactories: Map<string, ParsedBoundStartupFactory>
  ): void;

  /**
   * Collects external dependency properties when `stmt` extends `CdiExternals`.
   */
  collectExternalsInterface(
    stmt: ts.InterfaceDeclaration,
    qualifiedIfaceName: string,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>,
    externals: ParsedExternalProperty[],
    externalsInterfaces: string[]
  ): void;
}

/**
 * Default AST extractor for `bindInterceptor`, `defineScope`, `defineStereotype`, and `CdiExternals` declarations.
 */
export class AstFactoryAndExternalsExtractor implements FactoryAndExternalsExtractor {
  public constructor(
    private readonly syntax: AstSyntaxHelpers,
    private readonly typeParser: TypeExpressionParser,
    private readonly tsModule: typeof ts
  ) {}

  public collectVariableFactories(
    stmt: ts.VariableStatement,
    sf: ts.SourceFile,
    isExported: boolean,
    nsSegments: readonly string[],
    imports: ReadonlyMap<string, ParsedImportBinding>,
    localDeclarations: Set<string>,
    localExports: Set<string>,
    boundInterceptorFactories: Map<string, ParsedBoundInterceptorFactory>,
    boundQualifierFactories: Map<string, ParsedBoundQualifierFactory>,
    boundScopeFactories: Map<string, string>,
    proxiedScopes: Set<string>,
    scopeParents: Map<string, string>,
    stereotypes: Map<string, ParsedStereotypeDefinition>,
    contractTokens: Map<string, ParsedContractToken>,
    boundStartupFactories: Map<string, ParsedBoundStartupFactory>
  ): void {
    const scope: LexicalScope = { nsSegments, typeParams: new Set<string>() };
    for (const decl of stmt.declarationList.declarations) {
      if (!this.tsModule.isIdentifier(decl.name)) {
        continue;
      }
      const varName = this.syntax.qualifyWithNamespace(nsSegments, decl.name.text);
      localDeclarations.add(varName);
      if (isExported) {
        localExports.add(varName);
      }
      if (decl.initializer !== undefined && this.tsModule.isCallExpression(decl.initializer)) {
        const rawCallee = this.syntax.exprToDottedIdent(decl.initializer.expression);
        if (rawCallee === undefined) {
          continue;
        }
        const callee = this.syntax.resolveBuiltinName(rawCallee, imports);
        const firstArg = decl.initializer.arguments[0];
        if (callee === 'bindInterceptor' && firstArg !== undefined) {
          const rawInterceptorIdent = this.syntax.exprToDottedIdent(firstArg);
          if (rawInterceptorIdent !== undefined) {
            const secondArg = decl.initializer.arguments[1];
            boundInterceptorFactories.set(varName, {
              factoryName: varName,
              interceptorIdent: this.syntax.qualifyLexicalName(rawInterceptorIdent, scope, localDeclarations),
              defaultOptionsExpression: secondArg !== undefined ? secondArg.getText(sf) : undefined
            });
          }
        } else if (callee === 'defineQualifier') {
          boundQualifierFactories.set(
            varName,
            this.parseDefineQualifier(varName, decl.initializer, scope, localDeclarations)
          );
        } else if (callee === 'defineScope' && firstArg !== undefined && this.tsModule.isStringLiteral(firstArg)) {
          boundScopeFactories.set(varName, firstArg.text);
          const secondArg = decl.initializer.arguments[1];
          if (secondArg !== undefined && this.tsModule.isObjectLiteralExpression(secondArg)) {
            for (const prop of secondArg.properties) {
              if (this.tsModule.isPropertyAssignment(prop) && this.tsModule.isIdentifier(prop.name)) {
                if (prop.name.text === 'proxy' && prop.initializer.kind === this.tsModule.SyntaxKind.TrueKeyword) {
                  proxiedScopes.add(firstArg.text);
                } else if (
                  prop.name.text === 'parent' &&
                  this.tsModule.isStringLiteral(prop.initializer) &&
                  prop.initializer.text.length > 0
                ) {
                  scopeParents.set(firstArg.text, prop.initializer.text);
                }
              }
            }
          }
        } else if (
          callee === 'defineStereotype' &&
          firstArg !== undefined &&
          this.tsModule.isObjectLiteralExpression(firstArg)
        ) {
          stereotypes.set(varName, this.parseStereotypeOptions(varName, firstArg, scope, localDeclarations));
        } else if (callee === 'defineContract' && firstArg !== undefined && this.tsModule.isStringLiteral(firstArg)) {
          const secondArg = decl.initializer.arguments[1];
          const qualifiers = this.extractContractQualifiers(secondArg);
          const qualifier = qualifiers !== undefined ? formatQualifierSetKey(qualifiers) : undefined;
          const typeArg = decl.initializer.typeArguments?.[0];
          const rawTargetType =
            typeArg !== undefined
              ? this.typeParser.parseTypeExpr(typeArg, sf, imports, scope, localDeclarations)
              : undefined;
          const targetType =
            rawTargetType !== undefined &&
            !(
              rawTargetType.kind === 'ref' &&
              rawTargetType.name === firstArg.text &&
              rawTargetType.typeArgs.length === 0
            )
              ? rawTargetType
              : undefined;
          contractTokens.set(varName, {
            tokenName: varName,
            contractName: firstArg.text,
            ...(qualifier !== undefined ? { qualifier } : {}),
            ...(qualifiers !== undefined && qualifiers.length > 1 ? { qualifiers } : {}),
            ...(targetType !== undefined ? { targetType } : {}),
            exported: isExported
          });
        } else if (callee === 'defineStartup' && firstArg !== undefined && this.tsModule.isStringLiteral(firstArg)) {
          boundStartupFactories.set(varName, this.parseDefineStartup(varName, firstArg.text, decl.initializer));
        }
      }
    }
  }

  public collectExternalsInterface(
    stmt: ts.InterfaceDeclaration,
    qualifiedIfaceName: string,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>,
    externals: ParsedExternalProperty[],
    externalsInterfaces: string[]
  ): void {
    if (stmt.heritageClauses === undefined) {
      return;
    }
    let extendsCdiExternals = false;
    let externalScope: string | undefined;
    for (const clause of stmt.heritageClauses) {
      for (const expr of clause.types) {
        const rawHeritage = this.syntax.exprToDottedIdent(expr.expression);
        if (rawHeritage !== undefined) {
          const builtinName = this.syntax.resolveBuiltinName(rawHeritage, imports);
          if (builtinName === 'CdiExternals') {
            extendsCdiExternals = true;
          } else if (
            builtinName === 'CdiScopeExternals' &&
            expr.typeArguments?.length === 1 &&
            expr.typeArguments[0] !== undefined &&
            this.tsModule.isLiteralTypeNode(expr.typeArguments[0]) &&
            this.tsModule.isStringLiteral(expr.typeArguments[0].literal) &&
            expr.typeArguments[0].literal.text.length > 0
          ) {
            extendsCdiExternals = true;
            externalScope = expr.typeArguments[0].literal.text;
          }
        }
      }
    }
    if (!extendsCdiExternals) {
      return;
    }
    externalsInterfaces.push(qualifiedIfaceName);
    for (const member of stmt.members) {
      if (
        this.tsModule.isPropertySignature(member) &&
        this.tsModule.isIdentifier(member.name) &&
        member.type !== undefined
      ) {
        assertSafePropertyKey(member.name.text);
        const unwrapped = this.typeParser.unwrapTypeNode(member.type, sf, imports, scope, localDeclarations);
        const isOptional = member.questionToken !== undefined || unwrapped.outerOptional;
        externals.push({
          propertyName: member.name.text,
          target: unwrapped.target,
          qualifier: unwrapped.qualifier,
          ...(unwrapped.qualifiers !== undefined ? { qualifiers: unwrapped.qualifiers } : {}),
          rawTypeText: member.type.getText(sf),
          ...(externalScope !== undefined ? { scope: externalScope } : {}),
          ...(isOptional ? { optional: true } : {})
        });
      }
    }
  }

  private parseStereotypeOptions(
    stereotypeName: string,
    objLiteral: ts.ObjectLiteralExpression,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): ParsedStereotypeDefinition {
    let beanScope: BeanScope | undefined;
    let alternative = false;
    let priority: number | undefined;
    let lazy = false;
    let named = false;
    const interceptorIdents: string[] = [];

    for (const prop of objLiteral.properties) {
      if (!(this.tsModule.isPropertyAssignment(prop) && this.tsModule.isIdentifier(prop.name))) {
        continue;
      }
      const key = prop.name.text;
      const val = prop.initializer;
      if (key === 'scope' && this.tsModule.isStringLiteral(val)) {
        beanScope = val.text;
      } else if (key === 'alternative' && val.kind === this.tsModule.SyntaxKind.TrueKeyword) {
        alternative = true;
      } else if (key === 'priority') {
        priority = this.syntax.extractNumericLiteral(val);
      } else if (key === 'lazy' && val.kind === this.tsModule.SyntaxKind.TrueKeyword) {
        lazy = true;
      } else if (key === 'named' && val.kind === this.tsModule.SyntaxKind.TrueKeyword) {
        named = true;
      } else if (key === 'interceptors' && this.tsModule.isArrayLiteralExpression(val)) {
        for (const el of val.elements) {
          const rawEl = this.syntax.exprToDottedIdent(el);
          if (rawEl !== undefined) {
            interceptorIdents.push(this.syntax.qualifyLexicalName(rawEl, scope, localDeclarations));
          }
        }
      }
    }

    return {
      stereotypeName,
      scope: beanScope,
      alternative,
      priority,
      lazy,
      named,
      interceptorIdents
    };
  }

  private parseDefineQualifier(
    factoryName: string,
    callExpr: ts.CallExpression,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): ParsedBoundQualifierFactory {
    const firstTypeArg = callExpr.typeArguments?.[0];
    const specTypeName =
      firstTypeArg !== undefined && this.tsModule.isTypeReferenceNode(firstTypeArg)
        ? this.syntax.qualifyLexicalName(
            this.syntax.entityNameToString(firstTypeArg.typeName),
            scope,
            localDeclarations
          )
        : undefined;
    const firstArg = callExpr.arguments[0];
    let defaults: QualifierRecord = {};
    let nonbinding: string[] | undefined;

    if (firstArg !== undefined && this.tsModule.isObjectLiteralExpression(firstArg)) {
      const props = firstArg.properties.filter(
        (p): p is ts.PropertyAssignment & { readonly name: ts.Identifier } =>
          this.tsModule.isPropertyAssignment(p) && this.tsModule.isIdentifier(p.name)
      );
      const isOptionsShape =
        props.length > 0 &&
        props.every(p => p.name.text === 'defaults' || p.name.text === 'nonbinding') &&
        props.some(
          p =>
            (p.name.text === 'defaults' && this.tsModule.isObjectLiteralExpression(p.initializer)) ||
            (p.name.text === 'nonbinding' && this.tsModule.isArrayLiteralExpression(p.initializer))
        );
      if (isOptionsShape) {
        for (const prop of props) {
          if (prop.name.text === 'defaults') {
            defaults = this.syntax.extractQualifierObjectLiteral(prop.initializer) ?? {};
          } else if (prop.name.text === 'nonbinding' && this.tsModule.isArrayLiteralExpression(prop.initializer)) {
            const keys: string[] = [];
            for (const el of prop.initializer.elements) {
              if (this.tsModule.isStringLiteral(el) && el.text.length > 0) {
                keys.push(el.text);
              }
            }
            if (keys.length > 0) {
              nonbinding = [...new Set(keys)].sort();
            }
          }
        }
      } else {
        defaults = this.syntax.extractObjectLiteralRecord(firstArg);
      }
    }

    return {
      factoryName,
      defaults,
      ...(nonbinding !== undefined ? { nonbinding } : {}),
      ...(specTypeName !== undefined ? { specTypeName } : {})
    };
  }

  private extractContractQualifiers(optionsExpr: ts.Expression | undefined): readonly string[] | undefined {
    if (optionsExpr === undefined || !this.tsModule.isObjectLiteralExpression(optionsExpr)) {
      return undefined;
    }
    for (const prop of optionsExpr.properties) {
      if (
        this.tsModule.isPropertyAssignment(prop) &&
        this.tsModule.isIdentifier(prop.name) &&
        prop.name.text === 'qualifier'
      ) {
        return this.syntax.extractQualifierFilterExpression(prop.initializer);
      }
    }
    return undefined;
  }

  private parseDefineStartup(
    factoryName: string,
    phase: string,
    callExpr: ts.CallExpression
  ): ParsedBoundStartupFactory {
    const secondArg = callExpr.arguments[1];
    let defaultsJson: string | undefined;
    let eagerBundle: boolean | undefined;
    if (secondArg !== undefined && this.tsModule.isObjectLiteralExpression(secondArg)) {
      for (const prop of secondArg.properties) {
        if (this.tsModule.isPropertyAssignment(prop) && this.tsModule.isIdentifier(prop.name)) {
          if (prop.name.text === 'defaults' && this.tsModule.isObjectLiteralExpression(prop.initializer)) {
            const record = this.syntax.extractStartupObjectRecord(prop.initializer);
            if (Object.keys(record).length > 0) {
              defaultsJson = JSON.stringify(record);
            }
          } else if (
            prop.name.text === 'eagerBundle' &&
            (prop.initializer.kind === this.tsModule.SyntaxKind.TrueKeyword ||
              prop.initializer.kind === this.tsModule.SyntaxKind.FalseKeyword)
          ) {
            eagerBundle = prop.initializer.kind === this.tsModule.SyntaxKind.TrueKeyword;
          }
        }
      }
    }
    return {
      factoryName,
      phase,
      ...(defaultsJson !== undefined ? { defaultsJson } : {}),
      ...(eagerBundle !== undefined ? { eagerBundle } : {})
    };
  }
}
