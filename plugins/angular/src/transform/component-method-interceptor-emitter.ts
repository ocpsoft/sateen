/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CdiAngularComponentInterceptorConfig, CdiAngularPointcutOptionValue } from '@sateen/cdi/codegen';
import ts from 'typescript';
import type { AngularConsumerImportBindings } from './inject-call-rewriter';

const VALID_IDENT_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function normalizePatterns(value: string | readonly string[] | undefined): readonly string[] {
  if (value === undefined) {
    return [];
  }
  return Array.isArray(value) ? (value as readonly string[]) : [value as string];
}

function matchesMethodGlob(methodName: string, pattern: string): boolean {
  if (!(pattern.includes('*') || pattern.includes('?'))) {
    return methodName === pattern;
  }
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(methodName);
}

function synthesizePointcutOptionValue(value: CdiAngularPointcutOptionValue): ts.Expression {
  const f = ts.factory;
  if (value === null) {
    return f.createNull();
  }
  if (typeof value === 'boolean') {
    return value ? f.createTrue() : f.createFalse();
  }
  if (typeof value === 'number') {
    return value < 0
      ? f.createPrefixUnaryExpression(ts.SyntaxKind.MinusToken, f.createNumericLiteral(String(-value)))
      : f.createNumericLiteral(String(value));
  }
  if (typeof value === 'string') {
    return f.createStringLiteral(value);
  }
  if (Array.isArray(value)) {
    return f.createArrayLiteralExpression(
      (value as readonly CdiAngularPointcutOptionValue[]).map(item => synthesizePointcutOptionValue(item)),
      false
    );
  }
  const objEntries = Object.entries(value as Readonly<Record<string, CdiAngularPointcutOptionValue>>);
  return f.createObjectLiteralExpression(
    objEntries.map(([key, propVal]) =>
      f.createPropertyAssignment(
        VALID_IDENT_PATTERN.test(key) ? f.createIdentifier(key) : f.createStringLiteral(key),
        synthesizePointcutOptionValue(propVal)
      )
    ),
    false
  );
}

function parseRawExpressionText(expressionText: string): ts.Expression {
  const wrapped = ts.createSourceFile('__pointcut_opt__.ts', `(${expressionText});`, ts.ScriptTarget.ES2022, false);
  const stmt = wrapped.statements[0] as ts.ExpressionStatement;
  return (stmt.expression as ts.ParenthesizedExpression).expression;
}

function createStructuralInterceptorTypeNode(): ts.TypeNode {
  const f = ts.factory;
  const ro = [f.createModifier(ts.SyntaxKind.ReadonlyKeyword)];
  const ctxType = f.createTypeLiteralNode([
    f.createPropertySignature(ro, 'className', undefined, f.createKeywordTypeNode(ts.SyntaxKind.StringKeyword)),
    f.createPropertySignature(ro, 'methodName', undefined, f.createKeywordTypeNode(ts.SyntaxKind.StringKeyword)),
    f.createPropertySignature(ro, 'target', undefined, f.createKeywordTypeNode(ts.SyntaxKind.ObjectKeyword)),
    f.createPropertySignature(
      ro,
      'args',
      undefined,
      f.createArrayTypeNode(f.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword))
    ),
    f.createPropertySignature(ro, 'options', undefined, f.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword)),
    f.createMethodSignature(
      undefined,
      'proceed',
      undefined,
      undefined,
      [],
      f.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword)
    )
  ]);
  return f.createTypeLiteralNode([
    f.createMethodSignature(
      undefined,
      'intercept',
      f.createToken(ts.SyntaxKind.QuestionToken),
      undefined,
      [f.createParameterDeclaration(undefined, undefined, 'context', undefined, ctxType)],
      f.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword)
    )
  ]);
}

/**
 * Contextual options passed to {@link ComponentMethodInterceptorEmitter.weaveClassMethods}.
 */
export type WeaveClassMethodsOptions = {
  /**
   * Active `@Component` method interceptor configurations.
   */
  readonly configs: readonly CdiAngularComponentInterceptorConfig[];

  /**
   * File-level import bindings allocating `inject` and `CDI_CONTAINER_BRIDGE`.
   */
  readonly bindings: AngularConsumerImportBindings;
};

/**
 * Outcome returned by {@link ComponentMethodInterceptorEmitter.weaveClassMethods}.
 */
export type WeaveClassMethodsResult = {
  /**
   * Updated (or original) class member declarations.
   */
  readonly members: readonly ts.ClassElement[];

  /**
   * True when at least one instance method on the component class was wrapped.
   */
  readonly changed: boolean;
};

/**
 * Wraps matched `@Component` instance methods in CDI `MethodInterceptor` invocation chains backed by `CDI_CONTAINER_BRIDGE`.
 */
export class ComponentMethodInterceptorEmitter {
  /**
   * Weaves `options.configs` onto eligible instance methods of `classNode` and prepends a private `CDI_CONTAINER_BRIDGE` field initializer when needed.
   *
   * @param classNode - Target `@Component` class declaration.
   * @param options - Interceptor configurations and import bindings.
   */
  public weaveClassMethods(classNode: ts.ClassDeclaration, options: WeaveClassMethodsOptions): WeaveClassMethodsResult {
    const f = ts.factory;
    const className = (classNode.name as ts.Identifier).text;
    const occupiedMemberNames = new Set<string>();
    for (const member of classNode.members) {
      if (member.name !== undefined && ts.isIdentifier(member.name)) {
        occupiedMemberNames.add(member.name.text);
      }
    }

    let bridgeFieldName = '__cdiBridge';
    let suffix = 1;
    while (occupiedMemberNames.has(bridgeFieldName)) {
      bridgeFieldName = `__cdiBridge_${suffix++}`;
    }

    let wrappedAny = false;
    const rewrittenMembers: ts.ClassElement[] = [];

    for (const member of classNode.members) {
      if (
        !ts.isMethodDeclaration(member) ||
        member.body === undefined ||
        !ts.isIdentifier(member.name) ||
        (ts.getModifiers(member) ?? []).some(
          mod => mod.kind === ts.SyntaxKind.StaticKeyword || mod.kind === ts.SyntaxKind.PrivateKeyword
        )
      ) {
        rewrittenMembers.push(member);
        continue;
      }

      const methodName = member.name.text;
      const matchingSteps = options.configs.filter(cfg => {
        const patterns = normalizePatterns(cfg.methods);
        return patterns.length === 0 || patterns.some(pat => matchesMethodGlob(methodName, pat));
      });
      if (matchingSteps.length === 0) {
        rewrittenMembers.push(member);
        continue;
      }

      wrappedAny = true;
      rewrittenMembers.push(
        this.wrapMethodDeclaration(member, {
          className,
          methodName,
          bridgeFieldName,
          steps: matchingSteps
        })
      );
    }

    if (!wrappedAny) {
      return { members: classNode.members, changed: false };
    }

    const bridgeField = f.createPropertyDeclaration(
      [f.createModifier(ts.SyntaxKind.PrivateKeyword), f.createModifier(ts.SyntaxKind.ReadonlyKeyword)],
      f.createIdentifier(bridgeFieldName),
      undefined,
      undefined,
      f.createCallExpression(options.bindings.ensureNgInjectExpr(), undefined, [
        options.bindings.ensureBridgeTokenExpr()
      ])
    );
    return {
      members: [bridgeField, ...rewrittenMembers],
      changed: true
    };
  }

  private wrapMethodDeclaration(
    method: ts.MethodDeclaration,
    options: {
      readonly className: string;
      readonly methodName: string;
      readonly bridgeFieldName: string;
      readonly steps: readonly CdiAngularComponentInterceptorConfig[];
    }
  ): ts.MethodDeclaration {
    const f = ts.factory;
    const methodModifiers = ts.getModifiers(method) ?? [];
    const isAsync = methodModifiers.some(mod => mod.kind === ts.SyntaxKind.AsyncKeyword);

    const outerParams: ts.ParameterDeclaration[] = [];
    const innerParams: ts.ParameterDeclaration[] = [];
    const argsArrayItems: ts.Expression[] = [];

    for (let idx = 0; idx < method.parameters.length; idx++) {
      const param = method.parameters[idx];
      if (ts.isIdentifier(param.name)) {
        const paramIdent = param.name.text;
        outerParams.push(param);
        innerParams.push(
          f.createParameterDeclaration(
            undefined,
            param.dotDotDotToken,
            f.createIdentifier(paramIdent),
            param.questionToken,
            param.type,
            param.initializer
          )
        );
        argsArrayItems.push(
          param.dotDotDotToken !== undefined
            ? f.createSpreadElement(f.createIdentifier(paramIdent))
            : f.createIdentifier(paramIdent)
        );
      } else {
        const synthParamName = `__cdiArg${idx}`;
        outerParams.push(
          f.createParameterDeclaration(
            ts.getDecorators(param),
            param.dotDotDotToken,
            f.createIdentifier(synthParamName),
            param.questionToken,
            param.type,
            param.initializer
          )
        );
        innerParams.push(
          f.createParameterDeclaration(
            undefined,
            param.dotDotDotToken,
            param.name,
            param.questionToken,
            param.type,
            param.initializer
          )
        );
        argsArrayItems.push(f.createIdentifier(synthParamName));
      }
    }

    const argsId = f.createIdentifier('__cdiArgs');
    const bodyId = f.createIdentifier('__cdiBody');
    const statements: ts.Statement[] = [];

    statements.push(
      f.createVariableStatement(
        undefined,
        f.createVariableDeclarationList(
          [
            f.createVariableDeclaration(
              argsId,
              undefined,
              f.createArrayTypeNode(f.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword)),
              f.createArrayLiteralExpression(argsArrayItems, false)
            )
          ],
          ts.NodeFlags.Const
        )
      )
    );

    const bodyArrow = f.createArrowFunction(
      isAsync ? [f.createModifier(ts.SyntaxKind.AsyncKeyword)] : undefined,
      undefined,
      innerParams,
      method.type,
      f.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
      method.body as ts.Block
    );
    statements.push(
      f.createVariableStatement(
        undefined,
        f.createVariableDeclarationList(
          [f.createVariableDeclaration(bodyId, undefined, undefined, bodyArrow)],
          ts.NodeFlags.Const
        )
      )
    );

    const stepVars: ts.Identifier[] = [];
    for (let i = 0; i < options.steps.length; i++) {
      const step = options.steps[i];
      const stepVar = f.createIdentifier(`__cdiStep${i}`);
      stepVars.push(stepVar);
      const getByNameArgs: ts.Expression[] =
        step.qualifier !== undefined
          ? [f.createStringLiteral(step.interceptor), f.createStringLiteral(step.qualifier)]
          : [f.createStringLiteral(step.interceptor)];
      const stepLookup = f.createCallExpression(
        f.createPropertyAccessExpression(
          f.createPropertyAccessExpression(f.createThis(), options.bridgeFieldName),
          'getByName'
        ),
        [createStructuralInterceptorTypeNode()],
        getByNameArgs
      );
      statements.push(
        f.createVariableStatement(
          undefined,
          f.createVariableDeclarationList(
            [f.createVariableDeclaration(stepVar, undefined, undefined, stepLookup)],
            ts.NodeFlags.Const
          )
        )
      );
    }

    const invoke0Id = f.createIdentifier('__cdiInvoke0');
    const reflectApplyExpr = f.createAsExpression(
      f.createCallExpression(f.createPropertyAccessExpression(f.createIdentifier('Reflect'), 'apply'), undefined, [
        bodyId,
        f.createThis(),
        argsId
      ]),
      f.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword)
    );
    statements.push(
      f.createVariableStatement(
        undefined,
        f.createVariableDeclarationList(
          [
            f.createVariableDeclaration(
              invoke0Id,
              undefined,
              undefined,
              f.createArrowFunction(
                undefined,
                undefined,
                [],
                f.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword),
                f.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
                reflectApplyExpr
              )
            )
          ],
          ts.NodeFlags.Const
        )
      )
    );

    let currentInvokeId = invoke0Id;
    for (let chainIdx = options.steps.length - 1; chainIdx >= 0; chainIdx--) {
      const step = options.steps[chainIdx];
      const stepVar = stepVars[chainIdx];
      const downstreamId = currentInvokeId;
      const nextInvokeId = f.createIdentifier(`__cdiInvoke${options.steps.length - chainIdx}`);
      const optionsAst: ts.Expression =
        step.optionsExpression !== undefined
          ? parseRawExpressionText(step.optionsExpression)
          : step.options !== undefined
            ? synthesizePointcutOptionValue(step.options)
            : f.createIdentifier('undefined');

      const interceptCall = f.createConditionalExpression(
        f.createBinaryExpression(
          f.createPropertyAccessExpression(stepVar, 'intercept'),
          ts.SyntaxKind.ExclamationEqualsEqualsToken,
          f.createIdentifier('undefined')
        ),
        f.createToken(ts.SyntaxKind.QuestionToken),
        f.createCallExpression(f.createPropertyAccessExpression(stepVar, 'intercept'), undefined, [
          f.createObjectLiteralExpression(
            [
              f.createPropertyAssignment('className', f.createStringLiteral(options.className)),
              f.createPropertyAssignment('methodName', f.createStringLiteral(options.methodName)),
              f.createPropertyAssignment('target', f.createThis()),
              f.createPropertyAssignment('args', argsId),
              f.createPropertyAssignment('options', optionsAst),
              f.createPropertyAssignment('proceed', downstreamId)
            ],
            true
          )
        ]),
        f.createToken(ts.SyntaxKind.ColonToken),
        f.createCallExpression(downstreamId, undefined, [])
      );

      statements.push(
        f.createVariableStatement(
          undefined,
          f.createVariableDeclarationList(
            [
              f.createVariableDeclaration(
                nextInvokeId,
                undefined,
                undefined,
                f.createArrowFunction(
                  undefined,
                  undefined,
                  [],
                  f.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword),
                  f.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
                  interceptCall
                )
              )
            ],
            ts.NodeFlags.Const
          )
        )
      );
      currentInvokeId = nextInvokeId;
    }

    const returnTypeRef = f.createTypeReferenceNode('ReturnType', [f.createTypeQueryNode(bodyId)]);
    const topCall = f.createCallExpression(currentInvokeId, undefined, []);
    const returnExpr = isAsync
      ? f.createAsExpression(
          f.createParenthesizedExpression(f.createAwaitExpression(topCall)),
          f.createTypeReferenceNode('Awaited', [returnTypeRef])
        )
      : f.createAsExpression(topCall, returnTypeRef);
    statements.push(f.createReturnStatement(returnExpr));

    return f.updateMethodDeclaration(
      method,
      [...(ts.getDecorators(method) ?? []), ...methodModifiers],
      method.asteriskToken,
      method.name,
      method.questionToken,
      method.typeParameters,
      outerParams,
      method.type,
      f.createBlock(statements, true)
    );
  }
}
