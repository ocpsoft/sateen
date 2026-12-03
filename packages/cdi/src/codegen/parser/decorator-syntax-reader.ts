/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import { formatQualifierRecord } from '../../runtime/qualifier-utils';
import type { MapKeyValue, ObserverReception, QualifierRecord } from '../../types';
import type { AstSourceSpan, ParsedImportBinding, ParsedStartupAnnotation, ParsedTypeExpr } from '../models';
import type { AstSyntaxHelpers, LexicalScope } from './lexical-utils';
import type { TypeExpressionParser } from './type-expression-parser';

/**
 * Low-level syntax shape of a TypeScript `@Decorator` or `@Decorator(...)` expression.
 */
export type ExtractedDecoratorCall = {
  readonly ident: string;
  readonly callExpr?: ts.CallExpression;
  readonly firstStringArg?: string;
  readonly firstNumberArg?: number;
  readonly firstIdentArg?: string;
  readonly firstRawArg?: string;
  readonly secondRawArg?: string;
};

/**
 * Low-level AST reader for decorator call expressions, `@Typed` type arguments, JSDoc type lists, and `@Observes` reception options.
 */
export class DecoratorSyntaxReader {
  public constructor(
    private readonly syntax: AstSyntaxHelpers,
    private readonly typeParser: TypeExpressionParser,
    private readonly tsModule: typeof ts
  ) {}

  /**
   * Unpacks a `@Decorator` identifier or `@Decorator(arg0, arg1)` call expression.
   */
  public extractDecoratorCall(decoratorNode: ts.Decorator, sf: ts.SourceFile): ExtractedDecoratorCall | undefined {
    const expr = decoratorNode.expression;
    const bareIdent = this.syntax.exprToDottedIdent(expr);
    if (bareIdent !== undefined) {
      return { ident: bareIdent };
    }
    if (this.tsModule.isCallExpression(expr)) {
      const calleeIdent = this.syntax.exprToDottedIdent(expr.expression);
      if (calleeIdent !== undefined) {
        const arg0 = expr.arguments[0];
        const arg1 = expr.arguments[1];
        return {
          ident: calleeIdent,
          callExpr: expr,
          firstStringArg: arg0 !== undefined && this.tsModule.isStringLiteral(arg0) ? arg0.text : undefined,
          firstNumberArg: arg0 !== undefined ? this.syntax.extractNumericLiteral(arg0) : undefined,
          firstIdentArg: arg0 !== undefined ? this.syntax.exprToDottedIdent(arg0) : undefined,
          firstRawArg: arg0 !== undefined ? arg0.getText(sf) : undefined,
          secondRawArg: arg1 !== undefined ? arg1.getText(sf) : undefined
        };
      }
    }
    return undefined;
  }

  /**
   * Extracts type expressions from `@Typed<A | B>()` or `@Typed(ClassA, ClassB)`.
   */
  public extractTypedDecoratorArgs(
    callExpr: ts.CallExpression,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): readonly ParsedTypeExpr[] {
    const collected: ParsedTypeExpr[] = [];
    for (const typeArg of callExpr.typeArguments ?? []) {
      const parsed = this.typeParser.parseTypeExpr(typeArg, sf, imports, scope, localDeclarations);
      if (parsed.kind === 'union') {
        collected.push(...parsed.types);
      } else if (parsed.kind === 'tuple') {
        collected.push(...parsed.elements);
      } else {
        collected.push(parsed);
      }
    }
    for (const valArg of callExpr.arguments) {
      const rawVal = this.syntax.exprToDottedIdent(valArg);
      if (rawVal !== undefined) {
        collected.push({
          kind: 'ref',
          name: this.syntax.qualifyLexicalName(rawVal, scope, localDeclarations),
          typeArgs: []
        });
      }
    }
    return collected;
  }

  /**
   * Parses comma-separated type names from a `/** @typed TypeA, TypeB *\/` JSDoc tag.
   */
  public parseJsDocTypeNames(
    comment: string,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): readonly ParsedTypeExpr[] {
    if (comment.length === 0) {
      return [];
    }
    return comment
      .split(',')
      .map(s => s.trim())
      .filter(s => s.length > 0)
      .map(name => ({
        kind: 'ref' as const,
        name: this.syntax.qualifyLexicalName(name, scope, localDeclarations),
        typeArgs: []
      }));
  }

  /**
   * Reads `{ reception: 'IF_EXISTS' | 'ALWAYS' }` from an `@Observes(...)` or `@ObservesAsync(...)` call expression.
   */
  public extractObserveReception(callExpr: ts.CallExpression | undefined): ObserverReception {
    const firstArg = callExpr?.arguments[0];
    if (firstArg !== undefined && this.tsModule.isObjectLiteralExpression(firstArg)) {
      for (const prop of firstArg.properties) {
        if (
          this.tsModule.isPropertyAssignment(prop) &&
          this.tsModule.isIdentifier(prop.name) &&
          prop.name.text === 'reception' &&
          this.tsModule.isStringLiteral(prop.initializer) &&
          prop.initializer.text === 'IF_EXISTS'
        ) {
          return 'IF_EXISTS';
        }
      }
    }
    return 'ALWAYS';
  }

  /**
   * Reads `{ proxy?: boolean; parent?: string }` from `@RequestScoped(options)` or `@SessionScoped(options)`.
   */
  public extractScopeOptions(callExpr: ts.CallExpression | undefined): {
    readonly proxy?: boolean;
    readonly parent?: string;
  } {
    const firstArg = callExpr?.arguments[0];
    if (firstArg === undefined || !this.tsModule.isObjectLiteralExpression(firstArg)) {
      return {};
    }
    let proxy: boolean | undefined;
    let parent: string | undefined;
    for (const prop of firstArg.properties) {
      if (this.tsModule.isPropertyAssignment(prop) && this.tsModule.isIdentifier(prop.name)) {
        if (prop.name.text === 'proxy' && prop.initializer.kind === this.tsModule.SyntaxKind.TrueKeyword) {
          proxy = true;
        } else if (
          prop.name.text === 'parent' &&
          this.tsModule.isStringLiteral(prop.initializer) &&
          prop.initializer.text.length > 0
        ) {
          parent = prop.initializer.text;
        }
      }
    }
    return {
      ...(proxy !== undefined ? { proxy } : {}),
      ...(parent !== undefined ? { parent } : {})
    };
  }

  /**
   * Reads a canonical structured qualifier string from `@Qualifier({ ... })`.
   */
  public extractStructuredQualifierArg(callExpr: ts.CallExpression | undefined): string {
    const rec = this.syntax.extractQualifierObjectLiteral(callExpr?.arguments[0]) ?? {};
    return formatQualifierRecord(rec);
  }

  /**
   * Parses a JSON object literal from a `/** @qualifier {"region":"eu"} *\/` JSDoc tag.
   */
  public parseJsDocQualifier(comment: string): string {
    const parsed = JSON.parse(comment) as QualifierRecord;
    return formatQualifierRecord(parsed);
  }

  /**
   * Reads a literal `string | number | boolean` key from `@MapKey(key)`.
   */
  public extractMapKeyArg(callExpr: ts.CallExpression | undefined): MapKeyValue | undefined {
    const firstArg = callExpr?.arguments[0];
    return firstArg !== undefined ? this.syntax.extractPrimitiveLiteralValue(firstArg) : undefined;
  }

  /**
   * Parses a literal `string | number | boolean` key from a `/** @mapKey ... *\/` JSDoc tag.
   */
  public parseJsDocMapKey(comment: string): MapKeyValue {
    if (comment === 'true') {
      return true;
    }
    if (comment === 'false') {
      return false;
    }
    if (/^-?\d+(?:\.\d+)?$/.test(comment)) {
      return Number(comment);
    }
    return comment.replace(/^["'](.*)["']$/, '$1');
  }

  /**
   * Extracts profile names from `@Profile('dev', '!prod')`.
   */
  public extractProfileArgs(callExpr: ts.CallExpression | undefined): readonly string[] {
    const names: string[] = [];
    for (const arg of callExpr?.arguments ?? []) {
      if (this.tsModule.isStringLiteral(arg) && arg.text.length > 0) {
        names.push(arg.text);
      }
    }
    return names;
  }

  /**
   * Parses profile names from a `/** @profile dev, !prod *\/` JSDoc tag.
   */
  public parseJsDocProfiles(comment: string): readonly string[] {
    return comment.split(/[\s,]+/).filter(part => part.length > 0);
  }

  /**
   * Extracts `@Startup(options?)` configuration and source span from a decorator call expression.
   */
  public extractStartupOptions(
    callExpr: ts.CallExpression | undefined,
    options: {
      readonly scope: LexicalScope;
      readonly localDeclarations: ReadonlySet<string>;
      readonly span: AstSourceSpan;
    }
  ): ParsedStartupAnnotation {
    const firstArg = callExpr?.arguments[0];
    if (firstArg === undefined || !this.tsModule.isObjectLiteralExpression(firstArg)) {
      return { phase: 'blocking', span: options.span };
    }
    let phase = 'blocking';
    let delayMs: number | undefined;
    let timeoutMs: number | undefined;
    let onEventIdent: string | undefined;
    let onEventChannel: string | undefined;
    let eagerBundle: boolean | undefined;

    for (const prop of firstArg.properties) {
      if (this.tsModule.isPropertyAssignment(prop) && this.tsModule.isIdentifier(prop.name)) {
        const key = prop.name.text;
        const val = prop.initializer;
        if (key === 'phase' && this.tsModule.isStringLiteral(val)) {
          phase = val.text;
        } else if (key === 'delayMs') {
          delayMs = this.syntax.extractNumericLiteral(val);
        } else if (key === 'timeoutMs') {
          timeoutMs = this.syntax.extractNumericLiteral(val);
        } else if (
          key === 'eagerBundle' &&
          (val.kind === this.tsModule.SyntaxKind.TrueKeyword || val.kind === this.tsModule.SyntaxKind.FalseKeyword)
        ) {
          eagerBundle = val.kind === this.tsModule.SyntaxKind.TrueKeyword;
        } else if (key === 'onEvent') {
          if (this.tsModule.isStringLiteral(val)) {
            onEventChannel = val.text;
          } else {
            const rawIdent = this.syntax.exprToDottedIdent(val);
            if (rawIdent !== undefined) {
              onEventIdent = this.syntax.qualifyLexicalName(rawIdent, options.scope, options.localDeclarations);
            }
          }
        }
      }
    }

    return {
      phase,
      ...(delayMs !== undefined ? { delayMs } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(onEventIdent !== undefined ? { onEventIdent } : {}),
      ...(onEventChannel !== undefined ? { onEventChannel } : {}),
      ...(eagerBundle !== undefined ? { eagerBundle } : {}),
      span: options.span
    };
  }

  /**
   * Parses `/** @startup *\/`, `/** @startup idle *\/`, or `/** @startup {"phase":"idle",...} *\/` JSDoc tags.
   */
  public parseJsDocStartup(
    comment: string,
    options: {
      readonly scope: LexicalScope;
      readonly imports: ReadonlyMap<string, ParsedImportBinding>;
      readonly localDeclarations: ReadonlySet<string>;
      readonly span: AstSourceSpan;
    }
  ): ParsedStartupAnnotation {
    if (comment.length === 0) {
      return { phase: 'blocking', span: options.span };
    }
    if (!comment.startsWith('{')) {
      return { phase: comment, span: options.span };
    }
    const parsed = JSON.parse(comment) as Record<string, unknown>;
    const phase = typeof parsed.phase === 'string' ? parsed.phase : 'blocking';
    const delayMs = typeof parsed.delayMs === 'number' ? parsed.delayMs : undefined;
    const timeoutMs = typeof parsed.timeoutMs === 'number' ? parsed.timeoutMs : undefined;
    const eagerBundle = typeof parsed.eagerBundle === 'boolean' ? parsed.eagerBundle : undefined;
    let onEventIdent: string | undefined;
    let onEventChannel: string | undefined;
    if (typeof parsed.onEvent === 'string') {
      const qualified = this.syntax.qualifyLexicalName(parsed.onEvent, options.scope, options.localDeclarations);
      const rootSegment = qualified.split('.')[0];
      if (options.localDeclarations.has(qualified) || options.imports.has(rootSegment)) {
        onEventIdent = qualified;
      } else {
        onEventChannel = parsed.onEvent;
      }
    }
    const extraOptions: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (key !== 'phase' && key !== 'delayMs' && key !== 'timeoutMs' && key !== 'onEvent' && key !== 'eagerBundle') {
        extraOptions[key] = value;
      }
    }
    return {
      phase,
      ...(delayMs !== undefined ? { delayMs } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(onEventIdent !== undefined ? { onEventIdent } : {}),
      ...(onEventChannel !== undefined ? { onEventChannel } : {}),
      ...(eagerBundle !== undefined ? { eagerBundle } : {}),
      ...(Object.keys(extraOptions).length > 0 ? { optionsLiteralJson: JSON.stringify(extraOptions) } : {}),
      span: options.span
    };
  }
}
