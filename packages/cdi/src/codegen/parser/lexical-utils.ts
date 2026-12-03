/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import { formatQualifierRecord } from '../../runtime/qualifier-utils';
import type { MapKeyValue, QualifierRecord, StartupOptionValue } from '../../types';
import { resolveJsTypeScriptApi } from '../compiler/ts-runtime-loader';
import type { ParsedImportBinding } from '../models';

/**
 * Enclosing TypeScript `namespace` path and active generic type parameter names at a lexical AST site.
 */
export type LexicalScope = {
  readonly nsSegments: readonly string[];
  readonly typeParams: ReadonlySet<string>;
};

/**
 * Shared syntax-level AST utilities for namespace qualification, dotted identifier extraction, and `@sateen/cdi` symbol resolution.
 */
export class AstSyntaxHelpers {
  public readonly tsModule: typeof ts;

  public constructor(tsModule?: typeof ts) {
    this.tsModule = resolveJsTypeScriptApi(tsModule);
  }

  public qualifyWithNamespace(nsSegments: readonly string[], name: string): string {
    return nsSegments.length === 0 ? name : `${nsSegments.join('.')}.${name}`;
  }

  public qualifyLexicalName(rawName: string, scope: LexicalScope, localDeclarations: ReadonlySet<string>): string {
    if (scope.nsSegments.length === 0 || scope.typeParams.has(rawName)) {
      return rawName;
    }
    for (let depth = scope.nsSegments.length; depth >= 1; depth--) {
      const candidate = `${scope.nsSegments.slice(0, depth).join('.')}.${rawName}`;
      if (localDeclarations.has(candidate)) {
        return candidate;
      }
    }
    return rawName;
  }

  public entityNameToString(name: ts.EntityName): string {
    if (this.tsModule.isIdentifier(name)) {
      return name.text;
    }
    return `${this.entityNameToString(name.left)}.${name.right.text}`;
  }

  public exprToDottedIdent(expr: ts.Expression): string | undefined {
    if (this.tsModule.isIdentifier(expr)) {
      return expr.text;
    }
    if (this.tsModule.isPropertyAccessExpression(expr) && this.tsModule.isIdentifier(expr.name)) {
      const left = this.exprToDottedIdent(expr.expression);
      if (left !== undefined) {
        return `${left}.${expr.name.text}`;
      }
    }
    return undefined;
  }

  public extractNumericLiteral(expr: ts.Expression): number | undefined {
    if (this.tsModule.isNumericLiteral(expr)) {
      return Number(expr.text);
    }
    if (
      this.tsModule.isPrefixUnaryExpression(expr) &&
      expr.operator === this.tsModule.SyntaxKind.MinusToken &&
      this.tsModule.isNumericLiteral(expr.operand)
    ) {
      return -Number(expr.operand.text);
    }
    return undefined;
  }

  public extractPrimitiveLiteralValue(expr: ts.Expression): MapKeyValue | undefined {
    if (this.tsModule.isStringLiteral(expr)) {
      return expr.text;
    }
    if (expr.kind === this.tsModule.SyntaxKind.TrueKeyword) {
      return true;
    }
    if (expr.kind === this.tsModule.SyntaxKind.FalseKeyword) {
      return false;
    }
    return this.extractNumericLiteral(expr);
  }

  public extractObjectLiteralRecord(expr: ts.ObjectLiteralExpression): QualifierRecord {
    const out: Record<string, MapKeyValue> = {};
    for (const prop of expr.properties) {
      if (this.tsModule.isPropertyAssignment(prop) && this.tsModule.isIdentifier(prop.name)) {
        const val = this.extractPrimitiveLiteralValue(prop.initializer);
        if (val !== undefined) {
          out[prop.name.text] = val;
        }
      }
    }
    return out;
  }

  public extractQualifierObjectLiteral(expr: ts.Expression | undefined): QualifierRecord | undefined {
    if (expr === undefined || !this.tsModule.isObjectLiteralExpression(expr)) {
      return undefined;
    }
    return this.extractObjectLiteralRecord(expr);
  }

  public extractStartupValueLiteral(expr: ts.Expression): StartupOptionValue | undefined {
    const primitive = this.extractPrimitiveLiteralValue(expr);
    if (primitive !== undefined) {
      return primitive;
    }
    if (expr.kind === this.tsModule.SyntaxKind.NullKeyword) {
      return null;
    }
    if (this.tsModule.isArrayLiteralExpression(expr)) {
      const items: StartupOptionValue[] = [];
      for (const el of expr.elements) {
        const parsed = this.extractStartupValueLiteral(el);
        if (parsed !== undefined) {
          items.push(parsed);
        }
      }
      return items;
    }
    if (this.tsModule.isObjectLiteralExpression(expr)) {
      return this.extractStartupObjectRecord(expr);
    }
    return undefined;
  }

  public extractStartupObjectRecord(expr: ts.Expression | undefined): Readonly<Record<string, StartupOptionValue>> {
    if (expr === undefined || !this.tsModule.isObjectLiteralExpression(expr)) {
      return {};
    }
    const out: Record<string, StartupOptionValue> = {};
    for (const prop of expr.properties) {
      if (
        this.tsModule.isPropertyAssignment(prop) &&
        (this.tsModule.isIdentifier(prop.name) || this.tsModule.isStringLiteral(prop.name))
      ) {
        const val = this.extractStartupValueLiteral(prop.initializer);
        if (val !== undefined) {
          out[prop.name.text] = val;
        }
      }
    }
    return out;
  }

  public hasNonbindingJsDoc(node: ts.Node): boolean {
    return this.tsModule.getJSDocTags(node).some(tag => tag.tagName.text.toLowerCase() === 'nonbinding');
  }

  public extractTypeMembersNonbindingKeys(members: readonly ts.TypeElement[]): readonly string[] {
    const keys: string[] = [];
    for (const member of members) {
      if (
        this.tsModule.isPropertySignature(member) &&
        this.tsModule.isIdentifier(member.name) &&
        this.hasNonbindingJsDoc(member)
      ) {
        keys.push(member.name.text);
      }
    }
    return keys;
  }

  public extractTypeLiteralQualifierDetails(
    typeLiteral: ts.TypeLiteralNode
  ): { readonly record: QualifierRecord; readonly nonbindingKeys: readonly string[] } | undefined {
    const out: Record<string, MapKeyValue> = {};
    const nonbindingKeys: string[] = [];
    for (const member of typeLiteral.members) {
      if (
        !(
          this.tsModule.isPropertySignature(member) &&
          this.tsModule.isIdentifier(member.name) &&
          member.type !== undefined
        )
      ) {
        return undefined;
      }
      if (!this.tsModule.isLiteralTypeNode(member.type)) {
        return undefined;
      }
      const val = this.extractPrimitiveLiteralValue(member.type.literal);
      if (val === undefined) {
        return undefined;
      }
      out[member.name.text] = val;
      if (this.hasNonbindingJsDoc(member)) {
        nonbindingKeys.push(member.name.text);
      }
    }
    return Object.keys(out).length > 0 ? { record: out, nonbindingKeys } : undefined;
  }

  public extractQualifierFilterExpression(expr: ts.Expression | undefined): readonly string[] | undefined {
    if (expr === undefined) {
      return undefined;
    }
    if (this.tsModule.isStringLiteral(expr)) {
      return [expr.text];
    }
    if (this.tsModule.isObjectLiteralExpression(expr)) {
      const rec = this.extractObjectLiteralRecord(expr);
      return Object.keys(rec).length > 0 ? [formatQualifierRecord(rec)] : undefined;
    }
    if (this.tsModule.isArrayLiteralExpression(expr)) {
      const tokens: string[] = [];
      for (const el of expr.elements) {
        if (this.tsModule.isStringLiteral(el)) {
          tokens.push(el.text);
        } else {
          const rec = this.extractQualifierObjectLiteral(el);
          if (rec === undefined || Object.keys(rec).length === 0) {
            return undefined;
          }
          tokens.push(formatQualifierRecord(rec));
        }
      }
      return tokens.length > 0 ? [...new Set(tokens)].sort() : undefined;
    }
    return undefined;
  }

  public resolveBuiltinName(localIdent: string, imports: ReadonlyMap<string, ParsedImportBinding>): string {
    const directBinding = imports.get(localIdent);
    if (directBinding?.moduleSpecifier.startsWith('@sateen/cdi')) {
      return directBinding.importedName;
    }
    const dotIdx = localIdent.indexOf('.');
    if (dotIdx !== -1) {
      const nsAlias = localIdent.slice(0, dotIdx);
      const nsBinding = imports.get(nsAlias);
      if (nsBinding?.moduleSpecifier.startsWith('@sateen/cdi') && nsBinding.importedName === '*') {
        return localIdent.slice(dotIdx + 1);
      }
    }
    return localIdent;
  }

  public hasModifier(node: ts.HasModifiers, kind: ts.SyntaxKind): boolean {
    for (const mod of this.tsModule.getModifiers(node) ?? []) {
      if (mod.kind === kind) {
        return true;
      }
    }
    return false;
  }
}
