/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type ts from 'typescript';
import { isAnalyzableFileOrigin, type ModuleResolver, type ParsedImportBinding } from '../models';

const ANGULAR_CLASS_DECORATORS = new Set<string>(['Component', 'Directive', 'Pipe', 'Injectable']);
const PARAMETER_TOKEN_DECORATORS = new Set<string>(['Inject', 'Attribute']);

/**
 * Imported Angular consumer symbol bindings resolved from a single `.ts` file's import table.
 */
export type AngularImportBindings = {
  /**
   * Local identifiers bound directly to `@angular/core`'s `Component`, `Directive`, `Pipe`, or `Injectable`.
   */
  readonly classDecorators: ReadonlySet<string>;

  /**
   * Local identifiers bound directly to `@angular/core` or `@sateen/cdi` `Inject` / `Attribute`.
   */
  readonly paramTokenDecorators: ReadonlySet<string>;

  /**
   * Local identifiers bound directly to `@angular/core`'s `inject` function.
   */
  readonly directInjectFns: ReadonlySet<string>;

  /**
   * Namespace import aliases bound to `'@angular/core'` (`import * as ngCore from '@angular/core'`).
   */
  readonly angularCoreNamespaces: ReadonlySet<string>;
};

/**
 * Unwrapped pure TypeScript `interface` constructor parameter metadata inspected by diagnostics and Quick Fixes.
 */
export type ResolvedInterfaceCtorParam = {
  /**
   * Enclosing constructor declaration.
   */
  readonly ctor: ts.ConstructorDeclaration;

  /**
   * Offending undecorated constructor parameter node.
   */
  readonly param: ts.ParameterDeclaration;

  /**
   * Parameter identifier text (`'gw'`).
   */
  readonly paramName: string;

  /**
   * Full parameter type annotation text as written (`'PurchaseGateway'` or `'PurchaseGateway | undefined'`).
   */
  readonly fullTypeText: string;

  /**
   * Non-`undefined` target type text passed to `inject(...)` (`'PurchaseGateway'` or `'Repository<Order>'`).
   */
  readonly cleanTypeText: string;

  /**
   * Unparameterized base interface identifier (`'PurchaseGateway'` or `'Repository'`).
   */
  readonly baseIdent: string;

  /**
   * Whether the parameter was marked optional (`?` or `| undefined`).
   */
  readonly isOptional: boolean;
};

/**
 * Determines whether `@sateen/plugin-angular`'s pre-erasure AST transform is active via explicit plugin config or `angular.json` builders.
 *
 * @param rootDir - Canonical workspace root directory.
 * @param explicitFlag - Optional explicit `angularTransformEnabled` override from `tsconfig.json` `compilerOptions.plugins`.
 * @param fileOverlays - Optional in-memory editor buffers keyed by canonical file path.
 */
export function isAngularTransformConfigured(
  rootDir: string,
  explicitFlag?: boolean,
  fileOverlays?: ReadonlyMap<string, string>
): boolean {
  if (explicitFlag !== undefined) {
    return explicitFlag;
  }
  const angularJsonPath = path.join(rootDir, 'angular.json');
  const overlayText = fileOverlays?.get(angularJsonPath);
  if (overlayText !== undefined) {
    return overlayText.includes('@sateen/plugin-angular:');
  }
  if (fs.existsSync(angularJsonPath)) {
    return fs.readFileSync(angularJsonPath, 'utf8').includes('@sateen/plugin-angular:');
  }
  return false;
}

/**
 * Extracts `@angular/core` decorator and `inject` bindings from a parsed file's import table.
 *
 * @param imports - Parsed import binding map for a source file.
 */
export function collectAngularImportBindings(imports: ReadonlyMap<string, ParsedImportBinding>): AngularImportBindings {
  const classDecorators = new Set<string>();
  const paramTokenDecorators = new Set<string>();
  const directInjectFns = new Set<string>();
  const angularCoreNamespaces = new Set<string>();

  for (const binding of imports.values()) {
    if (binding.typeOnly === true) {
      continue;
    }
    if (binding.moduleSpecifier === '@angular/core') {
      if (binding.importedName === '*') {
        angularCoreNamespaces.add(binding.localName);
      } else if (ANGULAR_CLASS_DECORATORS.has(binding.importedName)) {
        classDecorators.add(binding.localName);
      } else if (PARAMETER_TOKEN_DECORATORS.has(binding.importedName)) {
        paramTokenDecorators.add(binding.localName);
      } else if (binding.importedName === 'inject') {
        directInjectFns.add(binding.localName);
      }
    } else if (binding.moduleSpecifier === '@sateen/cdi' && PARAMETER_TOKEN_DECORATORS.has(binding.importedName)) {
      paramTokenDecorators.add(binding.localName);
    }
  }

  return {
    classDecorators,
    paramTokenDecorators,
    directInjectFns,
    angularCoreNamespaces
  };
}

/**
 * Checks whether `expr` invokes `@angular/core`'s `inject` function (directly or via namespace import).
 *
 * @param tsModule - Host TypeScript compiler API object.
 * @param expr - Call callee expression node.
 * @param bindings - Resolved `@angular/core` import bindings for the enclosing file.
 */
export function isAngularInjectCallee(
  tsModule: typeof ts,
  expr: ts.LeftHandSideExpression,
  bindings: AngularImportBindings
): boolean {
  if (tsModule.isIdentifier(expr)) {
    return bindings.directInjectFns.has(expr.text);
  }
  return (
    tsModule.isPropertyAccessExpression(expr) &&
    tsModule.isIdentifier(expr.expression) &&
    bindings.angularCoreNamespaces.has(expr.expression.text) &&
    expr.name.text === 'inject'
  );
}

/**
 * Finds undecorated pure TypeScript `interface` constructor parameters on `@Component`, `@Directive`, `@Pipe`, or `@Injectable` classes in `sf`.
 *
 * @param tsModule - Host TypeScript compiler API object.
 * @param sf - Target TypeScript `SourceFile`.
 * @param canonicalFilePath - Canonical path of `sf`.
 * @param bindings - Resolved `@angular/core` import bindings for `sf`.
 * @param resolver - Workspace module symbol resolver.
 */
export function collectAngularInterfaceCtorParams(
  tsModule: typeof ts,
  sf: ts.SourceFile,
  canonicalFilePath: string,
  bindings: AngularImportBindings,
  resolver: ModuleResolver
): readonly ResolvedInterfaceCtorParam[] {
  if (bindings.classDecorators.size === 0 && bindings.angularCoreNamespaces.size === 0) {
    return [];
  }

  const results: ResolvedInterfaceCtorParam[] = [];

  const isMatchingDecorator = (
    dec: ts.Decorator,
    directSet: ReadonlySet<string>,
    allowedNamespaceNames: ReadonlySet<string>
  ): boolean => {
    const target = tsModule.isCallExpression(dec.expression) ? dec.expression.expression : dec.expression;
    if (tsModule.isIdentifier(target)) {
      return directSet.has(target.text);
    }
    return (
      tsModule.isPropertyAccessExpression(target) &&
      tsModule.isIdentifier(target.expression) &&
      bindings.angularCoreNamespaces.has(target.expression.text) &&
      allowedNamespaceNames.has(target.name.text)
    );
  };

  const extractPrimaryTypeRef = (
    typeNode: ts.TypeNode | undefined
  ): { readonly ref: ts.TypeReferenceNode; readonly unionOptional: boolean } | undefined => {
    if (typeNode === undefined) {
      return undefined;
    }
    if (tsModule.isTypeReferenceNode(typeNode)) {
      return { ref: typeNode, unionOptional: false };
    }
    if (tsModule.isUnionTypeNode(typeNode)) {
      const hasUndefined = typeNode.types.some(part => part.kind === tsModule.SyntaxKind.UndefinedKeyword);
      const refPart = typeNode.types.find((part): part is ts.TypeReferenceNode => tsModule.isTypeReferenceNode(part));
      if (refPart !== undefined) {
        return { ref: refPart, unionOptional: hasUndefined };
      }
    }
    return undefined;
  };

  const visit = (node: ts.Node): void => {
    if (tsModule.isClassDeclaration(node)) {
      const classDecs = tsModule.getDecorators(node) ?? [];
      const isAngularClass = classDecs.some(dec =>
        isMatchingDecorator(dec, bindings.classDecorators, ANGULAR_CLASS_DECORATORS)
      );
      if (isAngularClass) {
        for (const member of node.members) {
          if (tsModule.isConstructorDeclaration(member) && member.body !== undefined) {
            for (const param of member.parameters) {
              const paramDecs = tsModule.getDecorators(param) ?? [];
              if (
                paramDecs.some(dec =>
                  isMatchingDecorator(dec, bindings.paramTokenDecorators, PARAMETER_TOKEN_DECORATORS)
                )
              ) {
                continue;
              }
              const extracted = extractPrimaryTypeRef(param.type);
              if (
                extracted === undefined ||
                !tsModule.isIdentifier(extracted.ref.typeName) ||
                !tsModule.isIdentifier(param.name)
              ) {
                continue;
              }
              const baseIdent = extracted.ref.typeName.text;
              const resolvedSym = resolver.resolveSymbol(canonicalFilePath, baseIdent);
              const hashIdx = resolvedSym.indexOf('#');
              const declFile = resolvedSym.slice(0, hashIdx);
              const declName = resolvedSym.slice(hashIdx + 1);
              if (!isAnalyzableFileOrigin(declFile)) {
                continue;
              }
              const declIface = resolver.getParsedFile(declFile)?.interfaces.get(declName);
              if (declIface === undefined || declIface.hasValueDeclaration === true) {
                continue;
              }
              const typeNode = param.type as ts.TypeNode;
              results.push({
                ctor: member,
                param,
                paramName: param.name.text,
                fullTypeText: typeNode.getText(sf),
                cleanTypeText: extracted.ref.getText(sf),
                baseIdent,
                isOptional: param.questionToken !== undefined || extracted.unionOptional
              });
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
