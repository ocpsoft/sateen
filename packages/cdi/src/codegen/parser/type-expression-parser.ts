/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import {
  ANY_QUALIFIER,
  DEFAULT_QUALIFIER,
  formatQualifierRecord,
  formatQualifierSetKey
} from '../../runtime/qualifier-utils';
import type { MapKeyValue, QualifierRecord } from '../../types';
import type { ParsedDependencyKind, ParsedImportBinding, ParsedMapValueMode, ParsedTypeExpr } from '../models';
import type { AstSyntaxHelpers, LexicalScope } from './lexical-utils';

/**
 * Unwrapped CDI injection point type shape produced by {@link TypeExpressionParser.unwrapTypeNode}.
 */
export type UnwrappedDependencyType = {
  readonly kind: ParsedDependencyKind;
  readonly target: ParsedTypeExpr;
  readonly qualifier?: string;
  readonly qualifiers?: readonly string[];
  readonly qualifierAttributes?: QualifierRecord;
  readonly outerOptional: boolean;
  readonly innerOptional: boolean;
  readonly assisted?: boolean;
  readonly isLazyProxy?: boolean;
  readonly mapKeyType?: ParsedTypeExpr;
  readonly mapValueMode?: ParsedMapValueMode;
  readonly hasUnresolvedQualifierAlias?: boolean;
};

/**
 * Behavioral contract for parsing TypeScript `TypeNode` trees and unwrapping CDI wrapper types.
 */
export interface TypeExpressionParser {
  /**
   * Parses a recursive TypeScript `TypeNode` into a syntax-level {@link ParsedTypeExpr}.
   */
  parseTypeExpr(
    node: ts.TypeNode,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): ParsedTypeExpr;

  /**
   * Unwraps `| undefined`, `Named<T, 'q'>`, `Provider<T>`, `AsyncProvider<T>`, `Instance<T>`, `Delegate<T>`, `EventEmitter<T>`, `InjectionPoint`, and collection types.
   */
  unwrapTypeNode(
    typeNode: ts.TypeNode,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): UnwrappedDependencyType;

  /**
   * Parses an `extends` or `implements` heritage reference expression and its generic type arguments.
   */
  parseHeritageExpr(
    name: string,
    typeArguments: ts.NodeArray<ts.TypeNode> | undefined,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): ParsedTypeExpr;

  /**
   * Extracts the produced bean type from a `@Produces()` method return annotation (unwrapping `Promise<T>` when `isAsync` is `true`).
   */
  extractProducedReturnType(
    returnTypeNode: ts.TypeNode | undefined,
    isAsync: boolean,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): ParsedTypeExpr | undefined;

  /**
   * Parses a standalone TypeScript type expression string (`'PaymentGateway'`, `'Repository<User>'`, `'string'`).
   */
  parseTypeExpressionText(typeText: string): ParsedTypeExpr;
}

/**
 * Recursive descent {@link TypeExpressionParser} backed by TypeScript syntax nodes.
 */
export class AstTypeExpressionParser implements TypeExpressionParser {
  private readonly primitiveKeywordMap: ReadonlyMap<ts.SyntaxKind, string>;

  public constructor(
    private readonly syntax: AstSyntaxHelpers,
    private readonly tsModule: typeof ts
  ) {
    this.primitiveKeywordMap = new Map<ts.SyntaxKind, string>([
      [this.tsModule.SyntaxKind.StringKeyword, 'string'],
      [this.tsModule.SyntaxKind.NumberKeyword, 'number'],
      [this.tsModule.SyntaxKind.BooleanKeyword, 'boolean'],
      [this.tsModule.SyntaxKind.BigIntKeyword, 'bigint'],
      [this.tsModule.SyntaxKind.SymbolKeyword, 'symbol'],
      [this.tsModule.SyntaxKind.UndefinedKeyword, 'undefined'],
      [this.tsModule.SyntaxKind.VoidKeyword, 'void']
    ]);
  }

  public parseHeritageExpr(
    name: string,
    typeArguments: ts.NodeArray<ts.TypeNode> | undefined,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): ParsedTypeExpr {
    return {
      kind: 'ref',
      name: this.syntax.qualifyLexicalName(name, scope, localDeclarations),
      typeArgs: (typeArguments ?? []).map(arg => this.parseTypeExpr(arg, sf, imports, scope, localDeclarations))
    };
  }

  public extractProducedReturnType(
    returnTypeNode: ts.TypeNode | undefined,
    isAsync: boolean,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): ParsedTypeExpr | undefined {
    if (returnTypeNode === undefined || returnTypeNode.kind === this.tsModule.SyntaxKind.VoidKeyword) {
      return undefined;
    }
    if (isAsync) {
      if (
        this.tsModule.isTypeReferenceNode(returnTypeNode) &&
        this.syntax.entityNameToString(returnTypeNode.typeName) === 'Promise' &&
        returnTypeNode.typeArguments?.length === 1
      ) {
        const inner = returnTypeNode.typeArguments[0];
        if (inner.kind !== this.tsModule.SyntaxKind.VoidKeyword) {
          return this.parseTypeExpr(inner, sf, imports, scope, localDeclarations);
        }
      }
      return undefined;
    }
    return this.parseTypeExpr(returnTypeNode, sf, imports, scope, localDeclarations);
  }

  public unwrapTypeNode(
    typeNode: ts.TypeNode,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): UnwrappedDependencyType {
    const outerPeeled = this.peelUndefinedFromUnion(typeNode);
    let current = outerPeeled.unwrappedNode;
    let outerOptional = outerPeeled.hadUndefined;
    let assisted = false;
    let isLazyProxy = false;
    const rawQualifiers: string[] = [];
    const rawQualifierAttributes: Record<string, MapKeyValue> = {};
    let hasQualifierAttributes = false;
    let hasUnresolvedQualifierAlias = false;

    if (this.tsModule.isTypeReferenceNode(current)) {
      const outerCanon = this.syntax.resolveBuiltinName(this.syntax.entityNameToString(current.typeName), imports);
      if (outerCanon === 'Assisted' && current.typeArguments?.length === 1 && current.typeArguments[0] !== undefined) {
        assisted = true;
        const innerAssisted = this.peelUndefinedFromUnion(current.typeArguments[0]);
        if (innerAssisted.hadUndefined) {
          outerOptional = true;
        }
        current = innerAssisted.unwrappedNode;
      }
    }

    const extractSpecNode = (specNode: ts.TypeNode): void => {
      if (this.tsModule.isParenthesizedTypeNode(specNode)) {
        extractSpecNode(specNode.type);
        return;
      }
      if (
        this.tsModule.isTypeOperatorNode(specNode) &&
        specNode.operator === this.tsModule.SyntaxKind.ReadonlyKeyword
      ) {
        extractSpecNode(specNode.type);
        return;
      }
      if (this.tsModule.isLiteralTypeNode(specNode) && this.tsModule.isStringLiteral(specNode.literal)) {
        rawQualifiers.push(specNode.literal.text);
        return;
      }
      if (this.tsModule.isTypeLiteralNode(specNode)) {
        const details = this.syntax.extractTypeLiteralQualifierDetails(specNode);
        if (details !== undefined) {
          Object.assign(rawQualifierAttributes, details.record);
          hasQualifierAttributes = true;
          rawQualifiers.push(formatQualifierRecord(details.record, details.nonbindingKeys));
        } else {
          hasUnresolvedQualifierAlias = true;
        }
        return;
      }
      if (this.tsModule.isTupleTypeNode(specNode)) {
        for (const el of specNode.elements) {
          extractSpecNode(el);
        }
        return;
      }
      if (this.tsModule.isIntersectionTypeNode(specNode)) {
        for (const branch of specNode.types) {
          extractSpecNode(branch);
        }
        return;
      }
      hasUnresolvedQualifierAlias = true;
    };

    const peelQualifier = (initial: ts.TypeNode): ts.TypeNode => {
      let cursor = initial;
      while (this.tsModule.isTypeReferenceNode(cursor)) {
        const canonical = this.syntax.resolveBuiltinName(this.syntax.entityNameToString(cursor.typeName), imports);
        const args = cursor.typeArguments;
        if (canonical === 'Named' && args?.length === 2 && args[0] !== undefined && args[1] !== undefined) {
          if (this.tsModule.isLiteralTypeNode(args[1]) && this.tsModule.isStringLiteral(args[1].literal)) {
            rawQualifiers.push(args[1].literal.text);
            cursor = args[0];
            continue;
          }
          hasUnresolvedQualifierAlias = true;
          break;
        }
        if (canonical === 'Qualified' && args?.length === 2 && args[0] !== undefined && args[1] !== undefined) {
          extractSpecNode(args[1]);
          cursor = args[0];
          continue;
        }
        if ((canonical === 'Any' || canonical === 'Default') && args?.length === 1 && args[0] !== undefined) {
          rawQualifiers.push(canonical === 'Any' ? ANY_QUALIFIER : DEFAULT_QUALIFIER);
          cursor = args[0];
          continue;
        }
        if (canonical === 'Lazy' && args?.length === 1 && args[0] !== undefined) {
          isLazyProxy = true;
          const innerLazy = this.peelUndefinedFromUnion(args[0]);
          if (innerLazy.hadUndefined) {
            outerOptional = true;
          }
          cursor = innerLazy.unwrappedNode;
          continue;
        }
        break;
      }
      return cursor;
    };

    const withMeta = (res: Omit<UnwrappedDependencyType, 'qualifier'>): UnwrappedDependencyType => {
      const qualifiers = [...new Set(rawQualifiers)].sort();
      const qualifier = formatQualifierSetKey(qualifiers);
      return {
        ...res,
        qualifier,
        ...(qualifiers.length > 0 ? { qualifiers } : {}),
        ...(hasQualifierAttributes ? { qualifierAttributes: rawQualifierAttributes } : {}),
        ...(assisted ? { assisted: true } : {}),
        ...(isLazyProxy ? { isLazyProxy: true } : {}),
        ...(hasUnresolvedQualifierAlias ? { hasUnresolvedQualifierAlias: true } : {})
      };
    };

    const peelOuterModifiers = (initial: ts.TypeNode): ts.TypeNode => {
      let cursor = initial;
      while (true) {
        cursor = peelQualifier(cursor);
        if (this.tsModule.isParenthesizedTypeNode(cursor)) {
          cursor = cursor.type;
          continue;
        }
        if (this.tsModule.isTypeOperatorNode(cursor) && cursor.operator === this.tsModule.SyntaxKind.ReadonlyKeyword) {
          cursor = cursor.type;
          continue;
        }
        if (this.tsModule.isTypeReferenceNode(cursor)) {
          const firstArg = cursor.typeArguments?.[0];
          if (
            firstArg !== undefined &&
            this.syntax.resolveBuiltinName(this.syntax.entityNameToString(cursor.typeName), imports) === 'Readonly'
          ) {
            cursor = firstArg;
            continue;
          }
        }
        return cursor;
      }
    };

    current = peelOuterModifiers(current);

    if (this.tsModule.isArrayTypeNode(current)) {
      const element = peelOuterModifiers(current.elementType);
      return withMeta({
        kind: 'collection',
        target: this.parseTypeExpr(element, sf, imports, scope, localDeclarations),
        outerOptional,
        innerOptional: false
      });
    }

    if (this.tsModule.isFunctionTypeNode(current) && current.parameters.length === 0) {
      const ret = current.type;
      const isPromiseReturn =
        this.tsModule.isTypeReferenceNode(ret) &&
        this.syntax.entityNameToString(ret.typeName) === 'Promise' &&
        ret.typeArguments?.[0] !== undefined;
      const targetArg = isPromiseReturn ? (ret.typeArguments as ts.NodeArray<ts.TypeNode>)[0] : ret;
      const innerPeeled = this.peelUndefinedFromUnion(targetArg);
      const inner = peelQualifier(innerPeeled.unwrappedNode);
      return withMeta({
        kind: isPromiseReturn ? 'asyncProvider' : 'provider',
        target: this.parseTypeExpr(inner, sf, imports, scope, localDeclarations),
        outerOptional,
        innerOptional: innerPeeled.hadUndefined
      });
    }

    if (this.tsModule.isTypeReferenceNode(current)) {
      const canonical = this.syntax.resolveBuiltinName(this.syntax.entityNameToString(current.typeName), imports);
      if (canonical === 'InjectionPoint' && current.typeArguments === undefined) {
        return withMeta({
          kind: 'injectionPoint',
          target: { kind: 'primitive', name: 'InjectionPoint' },
          outerOptional,
          innerOptional: false
        });
      }

      if (
        (canonical === 'ReadonlyMap' || canonical === 'Map') &&
        current.typeArguments?.length === 2 &&
        current.typeArguments[0] !== undefined &&
        current.typeArguments[1] !== undefined
      ) {
        const keyExpr = this.parseTypeExpr(current.typeArguments[0], sf, imports, scope, localDeclarations);
        const valArg = current.typeArguments[1];
        let mapValueMode: ParsedMapValueMode = 'eager';
        let innerValNode = valArg;
        if (this.tsModule.isFunctionTypeNode(valArg) && valArg.parameters.length === 0) {
          const ret = valArg.type;
          const isPromise =
            this.tsModule.isTypeReferenceNode(ret) &&
            this.syntax.entityNameToString(ret.typeName) === 'Promise' &&
            ret.typeArguments?.[0] !== undefined;
          mapValueMode = isPromise ? 'asyncProvider' : 'provider';
          innerValNode = isPromise ? (ret.typeArguments as ts.NodeArray<ts.TypeNode>)[0] : ret;
        } else if (this.tsModule.isTypeReferenceNode(valArg) && valArg.typeArguments?.[0] !== undefined) {
          const valCanon = this.syntax.resolveBuiltinName(this.syntax.entityNameToString(valArg.typeName), imports);
          if (valCanon === 'Provider' || valCanon === 'AsyncProvider') {
            mapValueMode = valCanon === 'AsyncProvider' ? 'asyncProvider' : 'provider';
            innerValNode = valArg.typeArguments[0];
          }
        }
        const peeledVal = peelQualifier(innerValNode);
        return withMeta({
          kind: 'map',
          target: this.parseTypeExpr(peeledVal, sf, imports, scope, localDeclarations),
          mapKeyType: keyExpr,
          mapValueMode,
          outerOptional,
          innerOptional: false
        });
      }

      const firstTypeArg = current.typeArguments?.[0];
      if (firstTypeArg !== undefined) {
        if (canonical === 'Provider' || canonical === 'AsyncProvider') {
          const innerPeeled = this.peelUndefinedFromUnion(firstTypeArg);
          const inner = peelQualifier(innerPeeled.unwrappedNode);
          return withMeta({
            kind: canonical === 'AsyncProvider' ? 'asyncProvider' : 'provider',
            target: this.parseTypeExpr(inner, sf, imports, scope, localDeclarations),
            outerOptional,
            innerOptional: innerPeeled.hadUndefined
          });
        }
        if (canonical === 'Instance') {
          const inner = peelQualifier(firstTypeArg);
          return withMeta({
            kind: 'instance',
            target: this.parseTypeExpr(inner, sf, imports, scope, localDeclarations),
            outerOptional,
            innerOptional: false
          });
        }
        if (canonical === 'Delegate') {
          const inner = peelQualifier(firstTypeArg);
          return withMeta({
            kind: 'delegate',
            target: this.parseTypeExpr(inner, sf, imports, scope, localDeclarations),
            outerOptional,
            innerOptional: false
          });
        }
        if (canonical === 'EventEmitter') {
          const inner = peelQualifier(firstTypeArg);
          return withMeta({
            kind: 'event',
            target: this.parseTypeExpr(inner, sf, imports, scope, localDeclarations),
            outerOptional,
            innerOptional: false
          });
        }
        if (canonical === 'Array' || canonical === 'ReadonlyArray') {
          const inner = peelQualifier(firstTypeArg);
          return withMeta({
            kind: 'collection',
            target: this.parseTypeExpr(inner, sf, imports, scope, localDeclarations),
            outerOptional,
            innerOptional: false
          });
        }
      }
    }

    return withMeta({
      kind: 'single',
      target: this.parseTypeExpr(current, sf, imports, scope, localDeclarations),
      outerOptional,
      innerOptional: false
    });
  }

  public parseTypeExpr(
    node: ts.TypeNode,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): ParsedTypeExpr {
    if (this.tsModule.isParenthesizedTypeNode(node)) {
      return this.parseTypeExpr(node.type, sf, imports, scope, localDeclarations);
    }

    const primitive = this.primitiveKeywordMap.get(node.kind);
    if (primitive !== undefined) {
      return { kind: 'primitive', name: primitive };
    }

    if (this.tsModule.isLiteralTypeNode(node)) {
      const literalText = this.tsModule.isStringLiteral(node.literal)
        ? `'${node.literal.text}'`
        : node.getText(sf).trim();
      return { kind: 'literal', literalText };
    }

    if (this.tsModule.isTypeOperatorNode(node) && node.operator === this.tsModule.SyntaxKind.ReadonlyKeyword) {
      const inner = this.parseTypeExpr(node.type, sf, imports, scope, localDeclarations);
      return { ...(inner as Extract<ParsedTypeExpr, { readonly readonly: boolean }>), readonly: true };
    }

    if (this.tsModule.isArrayTypeNode(node)) {
      return {
        kind: 'array',
        elementType: this.parseTypeExpr(node.elementType, sf, imports, scope, localDeclarations),
        readonly: false
      };
    }

    if (this.tsModule.isTupleTypeNode(node)) {
      return {
        kind: 'tuple',
        elements: node.elements.map(el => this.parseTypeExpr(el, sf, imports, scope, localDeclarations)),
        readonly: false
      };
    }

    if (this.tsModule.isUnionTypeNode(node)) {
      return {
        kind: 'union',
        types: node.types.map(part => this.parseTypeExpr(part, sf, imports, scope, localDeclarations))
      };
    }

    if (this.tsModule.isTypeReferenceNode(node)) {
      const ident = this.syntax.entityNameToString(node.typeName);
      const canonical = this.syntax.resolveBuiltinName(ident, imports);
      const parsedArgs = (node.typeArguments ?? []).map(arg =>
        this.parseTypeExpr(arg, sf, imports, scope, localDeclarations)
      );
      if ((canonical === 'Array' || canonical === 'ReadonlyArray') && parsedArgs.length === 1) {
        return {
          kind: 'array',
          elementType: parsedArgs[0],
          readonly: canonical === 'ReadonlyArray'
        };
      }
      return {
        kind: 'ref',
        name: this.syntax.qualifyLexicalName(ident, scope, localDeclarations),
        typeArgs: parsedArgs
      };
    }

    return {
      kind: 'primitive',
      name: node.getText(sf).replace(/\s+/g, ' ').trim()
    };
  }

  public parseTypeExpressionText(typeText: string): ParsedTypeExpr {
    const sf = this.tsModule.createSourceFile(
      '__type_expr__.ts',
      `type __T = ${typeText};`,
      this.tsModule.ScriptTarget.ESNext,
      true
    );
    const stmt = sf.statements[0] as ts.TypeAliasDeclaration;
    return this.parseTypeExpr(stmt.type, sf, new Map(), { nsSegments: [], typeParams: new Set() }, new Set());
  }

  private peelUndefinedFromUnion(node: ts.TypeNode): {
    readonly unwrappedNode: ts.TypeNode;
    readonly hadUndefined: boolean;
  } {
    if (this.tsModule.isUnionTypeNode(node)) {
      const nonUndefined = node.types.filter(part => part.kind !== this.tsModule.SyntaxKind.UndefinedKeyword);
      if (nonUndefined.length === 1 && nonUndefined.length < node.types.length) {
        return { unwrappedNode: nonUndefined[0], hadUndefined: true };
      }
    }
    return { unwrappedNode: node, hadUndefined: false };
  }
}
