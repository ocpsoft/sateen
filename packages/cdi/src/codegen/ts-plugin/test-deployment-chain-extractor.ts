/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import type { CdiDeploymentErrorCode } from '../../errors';
import type { BeanScope, DiscoveryMode, UnannotatedScope } from '../../types';
import type {
  AstSourceSpan,
  ExternalDependencyConfig,
  ParsedInterfaceInfo,
  ParsedSourceFile,
  ServiceProviderDescriptor,
  TypeResolutionMode
} from '../models';
import type { TestDeploymentServiceProviderArgNode } from './test-deployment-diagnostic-mapper';

const NEGATIVE_EXPECT_MATCHERS = new Set(['rejects', 'toThrow', 'toThrowError']);

/**
 * Supported terminal execution methods on a `TestDeployment.create()...` fluent chain.
 */
export type TestDeploymentTerminalMethod = 'boot' | 'validate' | 'expectFailure';

/**
 * Statically extracted fluent `TestDeployment.create()...` call-site configuration and AST anchor nodes.
 */
export type ExtractedTestDeploymentChain = {
  readonly terminalCall: ts.CallExpression;
  readonly terminalMethodName: TestDeploymentTerminalMethod;
  readonly terminalMethodIdent: ts.MemberName;
  readonly expectedFailureNumericCodes: ReadonlySet<number>;
  readonly discoveryMode: DiscoveryMode;
  readonly defaultUnannotatedScope: UnannotatedScope;
  readonly typeResolution: TypeResolutionMode;
  readonly warnUnusedBindings: boolean;
  readonly scanDirs: readonly string[];
  readonly addedIdentifiers: readonly string[];
  readonly addedArgumentNodes: ReadonlyMap<string, readonly ts.Identifier[]>;
  readonly classArgumentNodes: ReadonlyMap<string, readonly ts.Identifier[]>;
  readonly alternativeArgumentNodes: ReadonlyMap<string, readonly ts.Identifier[]>;
  readonly alternativeIdentifiers: ReadonlySet<string>;
  readonly rootIdentifiers: ReadonlySet<string>;
  readonly profiles: readonly string[];
  readonly spiPackages: readonly string[];
  readonly spiPackageNodes: ReadonlyMap<string, readonly ts.Node[]>;
  readonly serviceProviders: readonly ServiceProviderDescriptor[];
  readonly serviceProviderNodes: readonly TestDeploymentServiceProviderArgNode[];
  readonly boundRootExternals: ReadonlySet<string>;
  readonly boundExternalKeyNodes: ReadonlyMap<string, readonly ts.Node[]>;
  readonly programmaticExternals: readonly ExternalDependencyConfig[];
  readonly hasDynamicExternals: boolean;
};

/**
 * Lexical `{ ... }` block span within a test source buffer.
 */
export type TestLexicalBlockRange = {
  readonly start: number;
  readonly end: number;
};

/**
 * Pure AST extractor for `TestDeployment.create()...boot()/.validate()/.expectFailure(...)` fluent chains,
 * expected failure diagnostic code sets, suppression directives, and lexical scope visibility slices.
 */
export class TestDeploymentChainExtractor {
  public constructor(private readonly tsModule: typeof ts) {}

  public collectChains(
    targetSf: ts.SourceFile,
    diagnosticCodes: Readonly<Record<CdiDeploymentErrorCode, number>>
  ): readonly ExtractedTestDeploymentChain[] {
    const results: ExtractedTestDeploymentChain[] = [];

    const visit = (node: ts.Node): void => {
      if (this.tsModule.isCallExpression(node) && this.tsModule.isPropertyAccessExpression(node.expression)) {
        const methodName = node.expression.name.text;
        if (
          (node.arguments.length === 0 && (methodName === 'boot' || methodName === 'validate')) ||
          (node.arguments.length === 1 && methodName === 'expectFailure')
        ) {
          const extracted = this.tryExtractFluentChain(
            node,
            methodName as TestDeploymentTerminalMethod,
            node.expression.name,
            targetSf,
            diagnosticCodes
          );
          if (extracted !== undefined) {
            results.push(extracted);
          }
        }
      }
      this.tsModule.forEachChild(node, visit);
    };

    this.tsModule.forEachChild(targetSf, visit);
    return results;
  }

  public isSuppressedNode(node: ts.Node, targetSf: ts.SourceFile): boolean {
    let current: ts.Node | undefined = node;
    while (current !== undefined && !this.tsModule.isSourceFile(current)) {
      if (this.tsModule.isStatement(current)) {
        const triviaText = targetSf.text.slice(current.getFullStart(), current.getStart(targetSf));
        if (triviaText.includes('@sateen-expect-error')) {
          return true;
        }
      }
      if (this.tsModule.isCallExpression(current)) {
        if (
          this.tsModule.isPropertyAccessExpression(current.expression) &&
          this.tsModule.isIdentifier(current.expression.expression) &&
          current.expression.expression.text === 'assert' &&
          (current.expression.name.text === 'rejects' || current.expression.name.text === 'throws')
        ) {
          return true;
        }
        if (
          this.tsModule.isIdentifier(current.expression) &&
          current.expression.text === 'expect' &&
          this.tsModule.isPropertyAccessExpression(current.parent) &&
          NEGATIVE_EXPECT_MATCHERS.has(current.parent.name.text)
        ) {
          return true;
        }
      }
      current = current.parent;
    }
    return false;
  }

  public collectBlockRanges(targetSf: ts.SourceFile): readonly TestLexicalBlockRange[] {
    const blocks: TestLexicalBlockRange[] = [];
    const visit = (node: ts.Node): void => {
      if (this.tsModule.isBlock(node)) {
        blocks.push({ start: node.getStart(targetSf), end: node.getEnd() });
      }
      this.tsModule.forEachChild(node, visit);
    };
    this.tsModule.forEachChild(targetSf, visit);
    return blocks;
  }

  public filterTestFileByLexicalScope(
    baseParsed: ParsedSourceFile,
    blockRanges: readonly TestLexicalBlockRange[],
    callOffset: number
  ): ParsedSourceFile {
    const isVisibleAtCallSite = (declOffset: number): boolean => {
      const enclosing = blockRanges.filter(block => block.start <= declOffset && declOffset <= block.end);
      if (enclosing.length === 0) {
        return true;
      }
      const innermost = enclosing.at(-1) as TestLexicalBlockRange;
      return innermost.start <= callOffset && callOffset <= innermost.end;
    };

    const visibleClasses = baseParsed.classes.filter(cls => isVisibleAtCallSite((cls.nameSpan as AstSourceSpan).start));
    const visibleInterfaces = new Map<string, ParsedInterfaceInfo>();
    for (const [ifaceName, iface] of baseParsed.interfaces.entries()) {
      if (isVisibleAtCallSite((iface.nameSpan as AstSourceSpan).start)) {
        visibleInterfaces.set(ifaceName, iface);
      }
    }

    const removedNames = new Set<string>();
    for (const cls of baseParsed.classes) {
      removedNames.add(cls.name);
    }
    for (const ifaceName of baseParsed.interfaces.keys()) {
      removedNames.add(ifaceName);
    }
    for (const cls of visibleClasses) {
      removedNames.delete(cls.name);
    }
    for (const ifaceName of visibleInterfaces.keys()) {
      removedNames.delete(ifaceName);
    }

    const localDeclarations = new Set(baseParsed.localDeclarations);
    for (const removed of removedNames) {
      localDeclarations.delete(removed);
    }

    return {
      ...baseParsed,
      classes: visibleClasses,
      interfaces: visibleInterfaces,
      localDeclarations
    };
  }

  private tryExtractFluentChain(
    terminalCall: ts.CallExpression,
    terminalMethodName: TestDeploymentTerminalMethod,
    terminalMethodIdent: ts.MemberName,
    targetSf: ts.SourceFile,
    diagnosticCodes: Readonly<Record<CdiDeploymentErrorCode, number>>
  ): ExtractedTestDeploymentChain | undefined {
    const steps: ts.CallExpression[] = [];
    let current: ts.Expression = this.unwrapParens((terminalCall.expression as ts.PropertyAccessExpression).expression);
    let createCall: ts.CallExpression | undefined;

    while (this.tsModule.isCallExpression(current) && this.tsModule.isPropertyAccessExpression(current.expression)) {
      const receiver = this.unwrapParens(current.expression.expression);
      if (
        this.tsModule.isIdentifier(receiver) &&
        receiver.text === 'TestDeployment' &&
        current.expression.name.text === 'create'
      ) {
        createCall = current;
        break;
      }
      steps.unshift(current);
      current = receiver;
    }

    if (createCall === undefined || this.isSuppressedNode(terminalCall, targetSf)) {
      return undefined;
    }

    let discoveryMode: DiscoveryMode = 'all';
    let defaultUnannotatedScope: UnannotatedScope = 'dependent';
    let typeResolution: TypeResolutionMode = 'hybrid';
    let warnUnusedBindings = true;
    let scanDirs: readonly string[] = ['src'];

    if (createCall.arguments.length > 0) {
      const optsArg = createCall.arguments[0];
      if (!this.tsModule.isObjectLiteralExpression(optsArg)) {
        return undefined;
      }
      for (const prop of optsArg.properties) {
        if (this.tsModule.isPropertyAssignment(prop) && this.tsModule.isIdentifier(prop.name)) {
          const propName = prop.name.text;
          if (propName === 'discoveryMode' && this.tsModule.isStringLiteral(prop.initializer)) {
            discoveryMode = prop.initializer.text as DiscoveryMode;
          } else if (propName === 'defaultUnannotatedScope' && this.tsModule.isStringLiteral(prop.initializer)) {
            defaultUnannotatedScope = prop.initializer.text as UnannotatedScope;
          } else if (propName === 'typeResolution' && this.tsModule.isStringLiteral(prop.initializer)) {
            typeResolution = prop.initializer.text as TypeResolutionMode;
          } else if (propName === 'warnUnusedBindings') {
            warnUnusedBindings = prop.initializer.kind !== this.tsModule.SyntaxKind.FalseKeyword;
          } else if (propName === 'scanDirs' && this.tsModule.isArrayLiteralExpression(prop.initializer)) {
            scanDirs = prop.initializer.elements
              .filter((el): el is ts.StringLiteral => this.tsModule.isStringLiteral(el))
              .map(el => el.text);
          }
        }
      }
    }

    const addedIdentifiers: string[] = [];
    const addedArgumentNodes = new Map<string, ts.Identifier[]>();
    const classArgumentNodes = new Map<string, ts.Identifier[]>();
    const alternativeArgumentNodes = new Map<string, ts.Identifier[]>();
    const alternativeIdentifiers = new Set<string>();
    const rootIdentifiers = new Set<string>();
    const profiles: string[] = [];
    const spiPackages: string[] = [];
    const spiPackageNodes = new Map<string, ts.Node[]>();
    const serviceProviders: ServiceProviderDescriptor[] = [];
    const serviceProviderNodes: TestDeploymentServiceProviderArgNode[] = [];
    const boundRootExternals = new Set<string>();
    const boundExternalKeyNodes = new Map<string, ts.Node[]>();
    const programmaticExternals: ExternalDependencyConfig[] = [];
    let hasDynamicExternals = false;

    const recordNode = <NodeType extends ts.Node>(map: Map<string, NodeType[]>, key: string, node: NodeType): void => {
      const existing = map.get(key);
      if (existing !== undefined) {
        existing.push(node);
      } else {
        map.set(key, [node]);
      }
    };

    for (const step of steps) {
      if (step.arguments.some(arg => this.tsModule.isSpreadElement(arg))) {
        return undefined;
      }
      const methodName = (step.expression as ts.PropertyAccessExpression).name.text;
      if (methodName === 'apply' || methodName === 'addExtensions') {
        return undefined;
      }
      if (methodName === 'addClasses' || methodName === 'addAlternatives' || methodName === 'addRoots') {
        for (const arg of step.arguments) {
          if (this.tsModule.isIdentifier(arg)) {
            if (!addedArgumentNodes.has(arg.text)) {
              addedIdentifiers.push(arg.text);
            }
            recordNode(addedArgumentNodes, arg.text, arg);
            if (methodName === 'addClasses') {
              recordNode(classArgumentNodes, arg.text, arg);
            } else if (methodName === 'addAlternatives') {
              recordNode(alternativeArgumentNodes, arg.text, arg);
              alternativeIdentifiers.add(arg.text);
            } else {
              rootIdentifiers.add(arg.text);
            }
          }
        }
      } else if (methodName === 'allowUnusedBindings') {
        warnUnusedBindings = false;
      } else if (methodName === 'withProfiles') {
        for (const arg of step.arguments) {
          if (this.tsModule.isStringLiteral(arg)) {
            profiles.push(arg.text);
          }
        }
      } else if (methodName === 'addSpiPackages') {
        for (const arg of step.arguments) {
          if (this.tsModule.isStringLiteral(arg)) {
            spiPackages.push(arg.text);
            recordNode(spiPackageNodes, arg.text, arg);
          }
        }
      } else if (methodName === 'addServiceProviders') {
        for (const arg of step.arguments) {
          const record = this.parseStaticStringRecord(arg);
          if (record === undefined) {
            return undefined;
          }
          serviceProviders.push({
            implementation: record.implementation,
            from: record.from,
            ...(record.scope !== undefined ? { scope: record.scope as BeanScope } : {})
          });
          serviceProviderNodes.push({ implementation: record.implementation, node: arg });
        }
      } else if (methodName === 'withDiscoveryMode' && this.tsModule.isStringLiteral(step.arguments[0])) {
        discoveryMode = step.arguments[0].text as DiscoveryMode;
      } else if (methodName === 'withDefaultUnannotatedScope' && this.tsModule.isStringLiteral(step.arguments[0])) {
        defaultUnannotatedScope = step.arguments[0].text as UnannotatedScope;
      } else if (methodName === 'withTypeResolution' && this.tsModule.isStringLiteral(step.arguments[0])) {
        typeResolution = step.arguments[0].text as TypeResolutionMode;
      } else if (methodName === 'bindExternals') {
        const extObj = step.arguments[0];
        if (extObj !== undefined && this.tsModule.isObjectLiteralExpression(extObj)) {
          for (const prop of extObj.properties) {
            if (this.tsModule.isPropertyAssignment(prop) && this.tsModule.isIdentifier(prop.name)) {
              boundRootExternals.add(prop.name.text);
              recordNode(boundExternalKeyNodes, prop.name.text, prop.name);
            }
          }
        } else {
          hasDynamicExternals = true;
        }
      } else if (methodName === 'bindExternal') {
        const keyArg = step.arguments[0];
        if (keyArg !== undefined && this.tsModule.isStringLiteral(keyArg)) {
          boundRootExternals.add(keyArg.text);
          recordNode(boundExternalKeyNodes, keyArg.text, keyArg);
          const optsRecord =
            step.arguments[2] !== undefined ? this.parseStaticStringRecord(step.arguments[2]) : undefined;
          if (optsRecord?.typeName !== undefined) {
            programmaticExternals.push({
              name: keyArg.text,
              typeName: optsRecord.typeName,
              qualifier: optsRecord.qualifier,
              scope: optsRecord.scope
            });
          }
        } else {
          hasDynamicExternals = true;
        }
      }
    }

    const expectedFailureNumericCodes =
      terminalMethodName === 'expectFailure'
        ? this.extractExpectedFailureNumericCodes(terminalCall.arguments[0], diagnosticCodes)
        : new Set<number>();

    return {
      terminalCall,
      terminalMethodName,
      terminalMethodIdent,
      expectedFailureNumericCodes,
      discoveryMode,
      defaultUnannotatedScope,
      typeResolution,
      warnUnusedBindings,
      scanDirs,
      addedIdentifiers,
      addedArgumentNodes,
      classArgumentNodes,
      alternativeArgumentNodes,
      alternativeIdentifiers,
      rootIdentifiers,
      profiles,
      spiPackages,
      spiPackageNodes,
      serviceProviders,
      serviceProviderNodes,
      boundRootExternals,
      boundExternalKeyNodes,
      programmaticExternals,
      hasDynamicExternals
    };
  }

  private extractExpectedFailureNumericCodes(
    arg: ts.Expression,
    diagnosticCodes: Readonly<Record<CdiDeploymentErrorCode, number>>
  ): ReadonlySet<number> {
    const validNumericCodes = new Set<number>(Object.values(diagnosticCodes));
    const expected = new Set<number>();
    const unwrapped = this.unwrapTypeExpressions(arg);
    const items = this.tsModule.isArrayLiteralExpression(unwrapped) ? unwrapped.elements : [unwrapped];
    for (const item of items) {
      const code = this.resolveExpectedFailureCode(item, diagnosticCodes, validNumericCodes);
      if (code !== undefined) {
        expected.add(code);
      }
    }
    return expected;
  }

  private resolveExpectedFailureCode(
    rawExpr: ts.Expression,
    diagnosticCodes: Readonly<Record<CdiDeploymentErrorCode, number>>,
    validNumericCodes: ReadonlySet<number>
  ): number | undefined {
    const expr = this.unwrapTypeExpressions(rawExpr);
    if (this.tsModule.isStringLiteral(expr)) {
      return Object.hasOwn(diagnosticCodes, expr.text)
        ? diagnosticCodes[expr.text as CdiDeploymentErrorCode]
        : undefined;
    }
    if (this.tsModule.isNumericLiteral(expr)) {
      const numeric = Number(expr.text);
      return validNumericCodes.has(numeric) ? numeric : undefined;
    }
    if (
      this.tsModule.isPropertyAccessExpression(expr) &&
      this.tsModule.isIdentifier(expr.expression) &&
      expr.expression.text === 'CDI_DIAGNOSTIC_CODES'
    ) {
      return Object.hasOwn(diagnosticCodes, expr.name.text)
        ? diagnosticCodes[expr.name.text as CdiDeploymentErrorCode]
        : undefined;
    }
    return undefined;
  }

  private parseStaticStringRecord(node: ts.Expression): Record<string, string> | undefined {
    if (!this.tsModule.isObjectLiteralExpression(node)) {
      return undefined;
    }
    const record: Record<string, string> = {};
    for (const rawProp of node.properties) {
      const prop = rawProp as ts.PropertyAssignment;
      const key = (prop.name as ts.Identifier).text;
      const value = (prop.initializer as ts.StringLiteral).text;
      record[key] = value;
    }
    return record;
  }

  private unwrapParens(expr: ts.Expression): ts.Expression {
    let current = expr;
    while (this.tsModule.isParenthesizedExpression(current)) {
      current = current.expression;
    }
    return current;
  }

  private unwrapTypeExpressions(expr: ts.Expression): ts.Expression {
    let current = expr;
    while (this.tsModule.isParenthesizedExpression(current) || this.tsModule.isAsExpression(current)) {
      current = current.expression;
    }
    return current;
  }
}
