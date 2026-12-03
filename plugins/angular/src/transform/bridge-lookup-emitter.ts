/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { formatQualifierSetKey } from '@sateen/cdi';
import type { ConsumerInjectionFnKind } from '@sateen/cdi/codegen';
import ts from 'typescript';
import type { AngularConsumerImportBindings } from './inject-call-rewriter';

/**
 * Contextual options passed to {@link AngularBridgeLookupEmitter.emitLookupExpression}.
 */
export type EmitBridgeLookupOptions = {
  /**
   * Canonical CDI bridge lookup name (`'PaymentGateway'`, `'Repository<Order>'`).
   */
  readonly lookupName: string;

  /**
   * Target TypeScript `TypeNode` preserved as the generic type argument on `.getByName<T>` / `.getByNameAsync<T>` / `injectLazySignal<T>`.
   */
  readonly targetTypeNode: ts.TypeNode;

  /**
   * Original call callee expression (reused for `injectLazySignal`).
   */
  readonly originalCallee: ts.Expression;

  /**
   * Whether the lookup is optional (`{ optional: true }` or `T | undefined` / `T | null`).
   */
  readonly optional: boolean;

  /**
   * Static qualifier tokens extracted from `{ qualifier: ... }`, `'...'`, or `Named<T, ...>` / `Qualified<T, ...>`.
   */
  readonly qualifiers: readonly string[];

  /**
   * Optional dynamic runtime qualifier expression when `{ qualifier: dynamicVar }` is non-literal.
   */
  readonly dynamicQualifierExpr?: ts.Expression;

  /**
   * Non-CDI Angular `InjectOptions` properties (`self`, `skipSelf`, `host`) forwarded to `inject(CDI_CONTAINER_BRIDGE, ...)`.
   */
  readonly angularFlagProperties: readonly ts.ObjectLiteralElementLike[];

  /**
   * Original options object literal passed to `injectLazySignal` (`{ immediate: true }`).
   */
  readonly rawOptionsObject?: ts.ObjectLiteralExpression;

  /**
   * When `true`, emits a lazy client proxy lookup (`getLazyProxyByName`) instead of synchronous `getByName`.
   */
  readonly lazyProxy?: boolean;

  /**
   * When `true`, emits an `AsyncProvider<T>` thunk (`() => bridge.getByNameAsync<T>(...)`) capturing the active bridge eagerly in Angular's injection context.
   */
  readonly asyncProvider?: boolean;

  /**
   * Value returned when `optional` is `true` and the bridge or binding is absent (`'null'` by default for Angular `inject`, `'undefined'` for optional `@Inject()` fields).
   */
  readonly missingReturnValue?: 'null' | 'undefined';

  /**
   * Active file import bindings allocating `inject` and `CDI_CONTAINER_BRIDGE` expressions on demand.
   */
  readonly bindings: AngularConsumerImportBindings;
};

/**
 * Synthesizes `CDI_CONTAINER_BRIDGE` TypeScript AST expressions for `inject`, `injectLazy`, and `injectLazySignal` call sites.
 */
export class AngularBridgeLookupEmitter {
  /**
   * Emits the rewritten `ts.Expression` for `fnKind` preserving exact static types, eager injection-context bridge capture,
   * and Angular `null` semantics on `{ optional: true }`.
   *
   * @param fnKind - Consumer injection function kind (`'inject'`, `'injectLazy'`, or `'injectLazySignal'`).
   * @param options - Lookup target, type node, qualifiers, optionality, and import bindings.
   */
  public emitLookupExpression(fnKind: ConsumerInjectionFnKind, options: EmitBridgeLookupOptions): ts.Expression {
    const f = ts.factory;
    const mergedStaticQual = formatQualifierSetKey([...new Set(options.qualifiers)].sort());
    const qualifierArgExpr: ts.Expression | undefined =
      options.dynamicQualifierExpr ??
      (mergedStaticQual !== undefined ? f.createStringLiteral(mergedStaticQual) : undefined);

    if (fnKind === 'injectLazySignal') {
      const signalArgs: ts.Expression[] = [f.createStringLiteral(options.lookupName)];
      if (options.rawOptionsObject !== undefined) {
        const keptProps = options.rawOptionsObject.properties.filter(
          prop => !(ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === 'qualifier')
        );
        const updatedProps =
          qualifierArgExpr !== undefined
            ? [...keptProps, f.createPropertyAssignment('qualifier', qualifierArgExpr)]
            : keptProps;
        if (updatedProps.length > 0) {
          signalArgs.push(f.createObjectLiteralExpression(updatedProps, false));
        }
      } else if (qualifierArgExpr !== undefined) {
        signalArgs.push(
          f.createObjectLiteralExpression([f.createPropertyAssignment('qualifier', qualifierArgExpr)], false)
        );
      }
      return f.createCallExpression(options.originalCallee, [options.targetTypeNode], signalArgs);
    }

    const ngInjectExpr = options.bindings.ensureNgInjectExpr();
    const bridgeTokenExpr = options.bindings.ensureBridgeTokenExpr();
    const lookupArgs =
      qualifierArgExpr !== undefined
        ? [f.createStringLiteral(options.lookupName), qualifierArgExpr]
        : [f.createStringLiteral(options.lookupName)];
    const missingLiteral =
      options.missingReturnValue === 'undefined' ? f.createIdentifier('undefined') : f.createNull();

    if (fnKind === 'injectLazy' || options.asyncProvider === true) {
      const bridgeParam = f.createIdentifier('__cdiBridge');
      const asyncCall = f.createCallExpression(
        f.createPropertyAccessExpression(bridgeParam, 'getByNameAsync'),
        [options.targetTypeNode],
        lookupArgs
      );
      const innerThunk = f.createArrowFunction(
        undefined,
        undefined,
        [],
        undefined,
        f.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
        asyncCall
      );
      if (options.optional) {
        const optInjectFlags = f.createObjectLiteralExpression(
          [f.createPropertyAssignment('optional', f.createTrue()), ...options.angularFlagProperties],
          false
        );
        const missingCond = f.createBinaryExpression(
          f.createBinaryExpression(bridgeParam, ts.SyntaxKind.EqualsEqualsEqualsToken, f.createNull()),
          ts.SyntaxKind.BarBarToken,
          f.createPrefixUnaryExpression(
            ts.SyntaxKind.ExclamationToken,
            f.createCallExpression(f.createPropertyAccessExpression(bridgeParam, 'hasByName'), undefined, lookupArgs)
          )
        );
        const outerOptionalIife = f.createArrowFunction(
          undefined,
          undefined,
          [f.createParameterDeclaration(undefined, undefined, bridgeParam)],
          undefined,
          f.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
          f.createConditionalExpression(
            missingCond,
            f.createToken(ts.SyntaxKind.QuestionToken),
            missingLiteral,
            f.createToken(ts.SyntaxKind.ColonToken),
            innerThunk
          )
        );
        const injectBridgeCall = f.createCallExpression(ngInjectExpr, undefined, [bridgeTokenExpr, optInjectFlags]);
        return f.createCallExpression(f.createParenthesizedExpression(outerOptionalIife), undefined, [
          injectBridgeCall
        ]);
      }
      const outerIife = f.createArrowFunction(
        undefined,
        undefined,
        [f.createParameterDeclaration(undefined, undefined, bridgeParam)],
        undefined,
        f.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
        innerThunk
      );
      const injectArgs: ts.Expression[] =
        options.angularFlagProperties.length > 0
          ? [bridgeTokenExpr, f.createObjectLiteralExpression(options.angularFlagProperties, false)]
          : [bridgeTokenExpr];
      const injectBridgeCall = f.createCallExpression(ngInjectExpr, undefined, injectArgs);
      return f.createCallExpression(f.createParenthesizedExpression(outerIife), undefined, [injectBridgeCall]);
    }

    const bridgeMethod = options.lazyProxy === true ? 'getLazyProxyByName' : 'getByName';

    if (!options.optional) {
      const injectArgs: ts.Expression[] =
        options.angularFlagProperties.length > 0
          ? [bridgeTokenExpr, f.createObjectLiteralExpression(options.angularFlagProperties, false)]
          : [bridgeTokenExpr];
      const injectBridgeCall = f.createCallExpression(ngInjectExpr, undefined, injectArgs);
      return f.createCallExpression(
        f.createPropertyAccessExpression(injectBridgeCall, bridgeMethod),
        [options.targetTypeNode],
        lookupArgs
      );
    }

    // Optional synchronous or lazy-proxy inject(...) preserving Angular `null` (or field `undefined`) semantics when bridge or binding is absent
    const bridgeId = f.createIdentifier('__cdiBridge');
    const errId = f.createIdentifier('__cdiErr');
    const optInjectFlags = f.createObjectLiteralExpression(
      [f.createPropertyAssignment('optional', f.createTrue()), ...options.angularFlagProperties],
      false
    );
    const bridgeDecl = f.createVariableStatement(
      undefined,
      f.createVariableDeclarationList(
        [
          f.createVariableDeclaration(
            bridgeId,
            undefined,
            undefined,
            f.createCallExpression(ngInjectExpr, undefined, [bridgeTokenExpr, optInjectFlags])
          )
        ],
        ts.NodeFlags.Const
      )
    );
    const nullGuard = f.createIfStatement(
      f.createBinaryExpression(bridgeId, ts.SyntaxKind.EqualsEqualsEqualsToken, f.createNull()),
      f.createBlock([f.createReturnStatement(missingLiteral)], true)
    );
    const tryBlock = f.createBlock(
      [
        f.createReturnStatement(
          f.createCallExpression(
            f.createPropertyAccessExpression(bridgeId, bridgeMethod),
            [options.targetTypeNode],
            lookupArgs
          )
        )
      ],
      true
    );
    const codeTypeNode = f.createTypeLiteralNode([
      f.createPropertySignature(
        [f.createModifier(ts.SyntaxKind.ReadonlyKeyword)],
        'code',
        f.createToken(ts.SyntaxKind.QuestionToken),
        f.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword)
      )
    ]);
    const isMissingBindingCond = f.createBinaryExpression(
      f.createBinaryExpression(
        f.createBinaryExpression(
          f.createTypeOfExpression(errId),
          ts.SyntaxKind.EqualsEqualsEqualsToken,
          f.createStringLiteral('object')
        ),
        ts.SyntaxKind.AmpersandAmpersandToken,
        f.createBinaryExpression(errId, ts.SyntaxKind.ExclamationEqualsEqualsToken, f.createNull())
      ),
      ts.SyntaxKind.AmpersandAmpersandToken,
      f.createBinaryExpression(
        f.createPropertyAccessExpression(
          f.createParenthesizedExpression(f.createAsExpression(errId, codeTypeNode)),
          'code'
        ),
        ts.SyntaxKind.EqualsEqualsEqualsToken,
        f.createStringLiteral('MISSING_BINDING')
      )
    );
    const catchClause = f.createCatchClause(
      f.createVariableDeclaration(errId),
      f.createBlock(
        [
          f.createIfStatement(isMissingBindingCond, f.createBlock([f.createReturnStatement(missingLiteral)], true)),
          f.createThrowStatement(errId)
        ],
        true
      )
    );
    const iifeArrow = f.createArrowFunction(
      undefined,
      undefined,
      [],
      undefined,
      f.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
      f.createBlock([bridgeDecl, nullGuard, f.createTryStatement(tryBlock, catchClause, undefined)], true)
    );
    return f.createCallExpression(f.createParenthesizedExpression(iifeArrow), undefined, []);
  }
}
