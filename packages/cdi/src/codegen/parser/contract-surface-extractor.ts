/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import type { ParsedContractSurfaceSummary } from '../models';
import type { AstSyntaxHelpers } from './lexical-utils';

type MemberReturnClassification = 'async' | 'nonAsync' | 'unresolved';

/**
 * Extracts static public-member surface summaries from TypeScript `interface` and `class` declarations
 * for fast-path 100%-async lazy proxy eligibility analysis.
 */
export class ContractSurfaceExtractor {
  public constructor(
    private readonly syntax: AstSyntaxHelpers,
    private readonly tsModule: typeof ts
  ) {}

  /**
   * Extracts the own public surface summary of an `interface` declaration.
   */
  public extractInterfaceSurface(node: ts.InterfaceDeclaration): ParsedContractSurfaceSummary {
    const asyncMethods = new Set<string>();
    const nonAsyncMembers = new Set<string>();
    const unresolvedMethods = new Set<string>();

    for (const member of node.members) {
      if (this.tsModule.isMethodSignature(member)) {
        const name = this.readMemberName(member.name);
        if (name === 'then') {
          nonAsyncMembers.add('then');
        } else {
          this.recordClassification(
            name,
            this.classifyReturnType(member.type),
            asyncMethods,
            nonAsyncMembers,
            unresolvedMethods
          );
        }
      } else if (this.tsModule.isPropertySignature(member)) {
        const name = this.readMemberName(member.name);
        if (name !== 'then' && member.type !== undefined && this.tsModule.isFunctionTypeNode(member.type)) {
          this.recordClassification(
            name,
            this.classifyReturnType(member.type.type),
            asyncMethods,
            nonAsyncMembers,
            unresolvedMethods
          );
        } else {
          nonAsyncMembers.add(name);
        }
      } else if (this.tsModule.isGetAccessorDeclaration(member) || this.tsModule.isSetAccessorDeclaration(member)) {
        nonAsyncMembers.add(this.readMemberName(member.name));
      } else if (this.tsModule.isIndexSignatureDeclaration(member)) {
        nonAsyncMembers.add('[index]');
      } else if (this.tsModule.isCallSignatureDeclaration(member)) {
        nonAsyncMembers.add('[call]');
      } else if (this.tsModule.isConstructSignatureDeclaration(member)) {
        nonAsyncMembers.add('[construct]');
      }
    }

    return this.finalizeSummary(asyncMethods, nonAsyncMembers, unresolvedMethods);
  }

  /**
   * Extracts the own public surface summary of a concrete or `abstract` `class` declaration,
   * ignoring `private`, `protected`, `#private`, and `static` members.
   */
  public extractClassSurface(node: ts.ClassDeclaration): ParsedContractSurfaceSummary {
    const asyncMethods = new Set<string>();
    const nonAsyncMembers = new Set<string>();
    const unresolvedMethods = new Set<string>();

    for (const member of node.members) {
      if (this.tsModule.isConstructorDeclaration(member)) {
        for (const param of member.parameters) {
          if (this.isPublicParameterProperty(param) && this.tsModule.isIdentifier(param.name)) {
            nonAsyncMembers.add(param.name.text);
          }
        }
        continue;
      }

      if (this.isNonPublicOrStaticMember(member)) {
        continue;
      }

      if (this.tsModule.isMethodDeclaration(member)) {
        const name = this.readMemberName(member.name);
        if (name === 'then') {
          nonAsyncMembers.add('then');
        } else if (this.syntax.hasModifier(member, this.tsModule.SyntaxKind.AsyncKeyword)) {
          asyncMethods.add(name);
        } else if (member.type === undefined && member.body === undefined) {
          nonAsyncMembers.add(name);
        } else {
          this.recordClassification(
            name,
            this.classifyReturnType(member.type),
            asyncMethods,
            nonAsyncMembers,
            unresolvedMethods
          );
        }
      } else if (this.tsModule.isPropertyDeclaration(member)) {
        nonAsyncMembers.add(this.readMemberName(member.name));
      } else if (this.tsModule.isGetAccessorDeclaration(member) || this.tsModule.isSetAccessorDeclaration(member)) {
        nonAsyncMembers.add(this.readMemberName(member.name));
      } else if (this.tsModule.isIndexSignatureDeclaration(member)) {
        nonAsyncMembers.add('[index]');
      }
    }

    return this.finalizeSummary(asyncMethods, nonAsyncMembers, unresolvedMethods);
  }

  private isNonPublicOrStaticMember(member: ts.ClassElement): boolean {
    if (
      this.tsModule.canHaveModifiers(member) &&
      (this.syntax.hasModifier(member, this.tsModule.SyntaxKind.StaticKeyword) ||
        this.syntax.hasModifier(member, this.tsModule.SyntaxKind.PrivateKeyword) ||
        this.syntax.hasModifier(member, this.tsModule.SyntaxKind.ProtectedKeyword))
    ) {
      return true;
    }
    return member.name !== undefined && this.tsModule.isPrivateIdentifier(member.name);
  }

  private isPublicParameterProperty(param: ts.ParameterDeclaration): boolean {
    const hasPrivateOrProtected =
      this.syntax.hasModifier(param, this.tsModule.SyntaxKind.PrivateKeyword) ||
      this.syntax.hasModifier(param, this.tsModule.SyntaxKind.ProtectedKeyword);
    if (hasPrivateOrProtected) {
      return false;
    }
    return (
      this.syntax.hasModifier(param, this.tsModule.SyntaxKind.PublicKeyword) ||
      this.syntax.hasModifier(param, this.tsModule.SyntaxKind.ReadonlyKeyword) ||
      this.syntax.hasModifier(param, this.tsModule.SyntaxKind.OverrideKeyword)
    );
  }

  private readMemberName(name: ts.PropertyName): string {
    if (
      this.tsModule.isIdentifier(name) ||
      this.tsModule.isStringLiteral(name) ||
      this.tsModule.isNumericLiteral(name)
    ) {
      return name.text;
    }
    return '[computed]';
  }

  private classifyReturnType(typeNode: ts.TypeNode | undefined): MemberReturnClassification {
    if (typeNode === undefined) {
      return 'unresolved';
    }
    let current = typeNode;
    while (this.tsModule.isParenthesizedTypeNode(current)) {
      current = current.type;
    }
    if (this.tsModule.isTypeReferenceNode(current)) {
      const refName = this.syntax.entityNameToString(current.typeName);
      return refName === 'Promise' || refName === 'PromiseLike' ? 'async' : 'unresolved';
    }
    if (this.tsModule.isUnionTypeNode(current)) {
      let sawUnresolved = false;
      for (const branch of current.types) {
        const result = this.classifyReturnType(branch);
        if (result === 'nonAsync') {
          return 'nonAsync';
        }
        if (result === 'unresolved') {
          sawUnresolved = true;
        }
      }
      return sawUnresolved ? 'unresolved' : 'async';
    }
    return 'nonAsync';
  }

  private recordClassification(
    name: string,
    classification: MemberReturnClassification,
    asyncMethods: Set<string>,
    nonAsyncMembers: Set<string>,
    unresolvedMethods: Set<string>
  ): void {
    if (classification === 'async') {
      asyncMethods.add(name);
    } else if (classification === 'unresolved') {
      unresolvedMethods.add(name);
    } else {
      nonAsyncMembers.add(name);
    }
  }

  private finalizeSummary(
    asyncMethods: Set<string>,
    nonAsyncMembers: Set<string>,
    unresolvedMethods: Set<string>
  ): ParsedContractSurfaceSummary {
    for (const bad of nonAsyncMembers) {
      asyncMethods.delete(bad);
      unresolvedMethods.delete(bad);
    }
    for (const pending of unresolvedMethods) {
      asyncMethods.delete(pending);
    }
    const sortedAsync = [...asyncMethods].sort();
    const sortedNonAsync = [...nonAsyncMembers].sort();
    const sortedUnresolved = [...unresolvedMethods].sort();
    return {
      asyncMethods: sortedAsync,
      nonAsyncMembers: sortedNonAsync,
      ...(sortedUnresolved.length > 0 ? { unresolvedMethods: sortedUnresolved } : {})
    };
  }
}
