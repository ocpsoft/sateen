/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import type { CdiDeploymentErrorCode } from '../../errors';
import type { ModuleResolver, ParsedSourceFile } from '../models';
import {
  collectAngularImportBindings,
  collectAngularInterfaceCtorParams,
  isAngularInjectCallee
} from './angular-ast-scanner';

/**
 * Stable `ts.CodeFixAction.fixName` identifiers registered by `@sateen/cdi/ts-plugin`.
 */
export const CDI_CODE_FIX_NAMES = {
  /**
   * Rewrites synchronous `inject(...)` on a non-proxyable `@Lazy()` contract/bean to `inject<AsyncProvider<T>>()` with `AsyncProvider` imported from `'@sateen/cdi'`.
   */
  REPLACE_WITH_INJECT_ASYNC_PROVIDER: 'cdiReplaceWithInjectAsyncProvider',

  /**
   * Rewrites synchronous `inject(...)` on a `@Lazy()` contract/bean to `injectLazy(...)` from `'@sateen/plugin-angular'`.
   */
  REPLACE_WITH_INJECT_LAZY: 'cdiReplaceWithInjectLazy',

  /**
   * Rewrites synchronous `inject(...)` on a `@Lazy()` contract/bean to `injectLazySignal(...)` from `'@sateen/plugin-angular'`.
   */
  REPLACE_WITH_INJECT_LAZY_SIGNAL: 'cdiReplaceWithInjectLazySignal',

  /**
   * Converts an undecorated Angular constructor `interface` parameter into a `private readonly field = inject(...)` field initializer.
   */
  CONVERT_CTOR_INTERFACE_TO_FIELD_INJECT: 'cdiConvertCtorInterfaceToFieldInject'
} as const;

/**
 * Union of supported `@sateen/cdi/ts-plugin` code-fix action identifiers.
 */
export type CdiCodeFixName = (typeof CDI_CODE_FIX_NAMES)[keyof typeof CDI_CODE_FIX_NAMES];

/**
 * Execution context passed to {@link AngularConsumerCodeFixProvider.getCodeFixes}.
 */
export type ComputeAngularCodeFixesOptions = {
  /**
   * Target TypeScript `SourceFile` where Quick Fixes were requested.
   */
  readonly targetSf: ts.SourceFile;

  /**
   * Canonical filesystem path of `targetSf`.
   */
  readonly canonicalFilePath: string;

  /**
   * Requested selection start offset in `targetSf`.
   */
  readonly start: number;

  /**
   * Requested selection end offset in `targetSf`.
   */
  readonly end: number;

  /**
   * Diagnostic numeric error codes overlapping `[start, end]`.
   */
  readonly errorCodes: readonly number[];

  /**
   * Numeric diagnostic code table mapped from {@link CdiDeploymentErrorCode}.
   */
  readonly diagnosticCodes: Readonly<Record<CdiDeploymentErrorCode, number>>;

  /**
   * Workspace module symbol resolver populated with the active snapshot.
   */
  readonly resolver: ModuleResolver;

  /**
   * Memoized AST parser shared with `SateenLanguageServiceEngine`.
   */
  readonly parseCached: (canonicalPath: string, sourceText: string) => ParsedSourceFile;
};

type ResolvedImportBindingEdit = {
  readonly calleeText: string;
  readonly importChange?: ts.TextChange;
};

/**
 * Computes 1-click IDE `ts.CodeFixAction` Quick Fixes for `LAZY_SYNC_INJECTION` and `ANGULAR_CTOR_INTERFACE` diagnostics.
 */
export class AngularConsumerCodeFixProvider {
  /**
   * Creates an Angular consumer Quick Fix provider backed by `tsModule`.
   *
   * @param tsModule - Host TypeScript compiler API object.
   */
  public constructor(private readonly tsModule: typeof ts) {}

  /**
   * Returns applicable `@sateen` `ts.CodeFixAction` entries for the requested span and diagnostic error codes.
   *
   * @param options - File, selection span, error codes, and workspace module resolver.
   */
  public getCodeFixes(options: ComputeAngularCodeFixesOptions): readonly ts.CodeFixAction[] {
    const { targetSf, canonicalFilePath, start, end, errorCodes, diagnosticCodes, resolver, parseCached } = options;
    const wantsLazyFix = errorCodes.includes(diagnosticCodes.LAZY_SYNC_INJECTION);
    const wantsCtorFix = errorCodes.includes(diagnosticCodes.ANGULAR_CTOR_INTERFACE);
    if (!(wantsLazyFix || wantsCtorFix)) {
      return [];
    }

    const parsed = parseCached(canonicalFilePath, targetSf.text);
    const bindings = collectAngularImportBindings(parsed.imports);
    const actions: ts.CodeFixAction[] = [];

    if (wantsLazyFix) {
      const matchedCall = this.findOverlappingInjectCall(targetSf, start, end, bindings);
      if (matchedCall !== undefined) {
        actions.push(
          this.buildReplaceAsyncProviderFix(targetSf, matchedCall),
          this.buildReplaceLazyCallFix(
            targetSf,
            matchedCall,
            'injectLazy',
            CDI_CODE_FIX_NAMES.REPLACE_WITH_INJECT_LAZY
          ),
          this.buildReplaceLazyCallFix(
            targetSf,
            matchedCall,
            'injectLazySignal',
            CDI_CODE_FIX_NAMES.REPLACE_WITH_INJECT_LAZY_SIGNAL
          )
        );
      }
    }

    if (wantsCtorFix) {
      const ctorHits = collectAngularInterfaceCtorParams(
        this.tsModule,
        targetSf,
        canonicalFilePath,
        bindings,
        resolver
      );
      for (const hit of ctorHits) {
        const paramStart = hit.param.getStart(targetSf);
        const paramEnd = hit.param.getEnd();
        if (start <= paramEnd && end >= paramStart) {
          actions.push(
            this.buildCtorInterfaceToFieldFix(
              targetSf,
              hit.ctor,
              hit.param,
              hit.paramName,
              hit.cleanTypeText,
              hit.isOptional
            )
          );
          break;
        }
      }
    }

    return actions;
  }

  private findOverlappingInjectCall(
    sf: ts.SourceFile,
    start: number,
    end: number,
    bindings: ReturnType<typeof collectAngularImportBindings>
  ): ts.CallExpression | undefined {
    let found: ts.CallExpression | undefined;
    const visit = (node: ts.Node): void => {
      if (found !== undefined) {
        return;
      }
      if (
        this.tsModule.isCallExpression(node) &&
        isAngularInjectCallee(this.tsModule, node.expression, bindings) &&
        (node.arguments.length > 0 || (node.typeArguments !== undefined && node.typeArguments.length > 0))
      ) {
        const callStart = node.getStart(sf);
        const callEnd = node.getEnd();
        if (start <= callEnd && end >= callStart) {
          found = node;
          return;
        }
      }
      this.tsModule.forEachChild(node, visit);
    };
    this.tsModule.forEachChild(sf, visit);
    return found;
  }

  private buildReplaceAsyncProviderFix(sf: ts.SourceFile, callNode: ts.CallExpression): ts.CodeFixAction {
    const { calleeText: asyncProviderType, importChange } = this.resolveOrInsertModuleImport(
      sf,
      '@sateen/cdi',
      'AsyncProvider',
      { typeOnly: true }
    );
    const calleeText = callNode.expression.getText(sf);
    const { targetTypeText, optionsArgsText } = this.extractInjectTargetAndOptions(sf, callNode);
    const replacement = `${calleeText}<${asyncProviderType}<${targetTypeText}>>(${optionsArgsText})`;
    const callStart = callNode.getStart(sf);
    const callChange: ts.TextChange = {
      span: { start: callStart, length: callNode.getEnd() - callStart },
      newText: replacement
    };
    return {
      fixName: CDI_CODE_FIX_NAMES.REPLACE_WITH_INJECT_ASYNC_PROVIDER,
      description: `Replace with '${calleeText}<AsyncProvider<${targetTypeText}>>(${optionsArgsText})'`,
      changes: [
        {
          fileName: sf.fileName,
          textChanges: importChange !== undefined ? [importChange, callChange] : [callChange]
        }
      ]
    };
  }

  private buildReplaceLazyCallFix(
    sf: ts.SourceFile,
    callNode: ts.CallExpression,
    helperName: 'injectLazy' | 'injectLazySignal',
    fixName: CdiCodeFixName
  ): ts.CodeFixAction {
    const { calleeText, importChange } = this.resolveOrInsertModuleImport(sf, '@sateen/plugin-angular', helperName);
    const typeArg0 = callNode.typeArguments?.[0];
    if (
      typeArg0 !== undefined &&
      this.tsModule.isTypeReferenceNode(typeArg0) &&
      this.tsModule.isIdentifier(typeArg0.typeName) &&
      typeArg0.typeName.text === 'Lazy' &&
      typeArg0.typeArguments?.[0] !== undefined
    ) {
      const innerTypeText = typeArg0.typeArguments[0].getText(sf);
      const argsText = callNode.arguments.map(arg => arg.getText(sf)).join(', ');
      const callStart = callNode.getStart(sf);
      const callChange: ts.TextChange = {
        span: { start: callStart, length: callNode.getEnd() - callStart },
        newText: `${calleeText}<${innerTypeText}>(${argsText})`
      };
      return {
        fixName,
        description: `Replace 'inject(...)' with '${helperName}(...)'`,
        changes: [
          {
            fileName: sf.fileName,
            textChanges: importChange !== undefined ? [importChange, callChange] : [callChange]
          }
        ]
      };
    }
    const exprStart = callNode.expression.getStart(sf);
    const calleeChange: ts.TextChange = {
      span: { start: exprStart, length: callNode.expression.getEnd() - exprStart },
      newText: calleeText
    };
    return {
      fixName,
      description: `Replace 'inject(...)' with '${helperName}(...)'`,
      changes: [
        {
          fileName: sf.fileName,
          textChanges: importChange !== undefined ? [importChange, calleeChange] : [calleeChange]
        }
      ]
    };
  }

  private extractInjectTargetAndOptions(
    sf: ts.SourceFile,
    callNode: ts.CallExpression
  ): { readonly targetTypeText: string; readonly optionsArgsText: string } {
    const typeArg0 = callNode.typeArguments?.[0];
    if (typeArg0 !== undefined) {
      const unwrapped =
        this.tsModule.isTypeReferenceNode(typeArg0) &&
        this.tsModule.isIdentifier(typeArg0.typeName) &&
        typeArg0.typeName.text === 'Lazy' &&
        typeArg0.typeArguments?.[0] !== undefined
          ? typeArg0.typeArguments[0]
          : typeArg0;
      const optionsArgsText = callNode.arguments.map(arg => arg.getText(sf)).join(', ');
      return { targetTypeText: unwrapped.getText(sf), optionsArgsText };
    }
    const tokenArg = callNode.arguments[0];
    const optionsArgsText = callNode.arguments
      .slice(1)
      .map(arg => arg.getText(sf))
      .join(', ');
    return {
      targetTypeText: tokenArg.getText(sf),
      optionsArgsText
    };
  }

  private buildCtorInterfaceToFieldFix(
    sf: ts.SourceFile,
    ctor: ts.ConstructorDeclaration,
    param: ts.ParameterDeclaration,
    paramName: string,
    cleanTypeText: string,
    isOptional: boolean
  ): ts.CodeFixAction {
    const { calleeText, importChange } = this.resolveOrInsertModuleImport(sf, '@angular/core', 'inject');
    const modifiers = this.extractFieldModifiers(param);
    const injectCall = isOptional
      ? `${calleeText}(${cleanTypeText}, { optional: true })`
      : `${calleeText}(${cleanTypeText})`;
    const ctorStart = ctor.getStart(sf);
    const indent = this.readLineIndent(sf.text, ctorStart);
    const fieldDeclaration = `${modifiers.join(' ')} ${paramName} = ${injectCall};\n${indent}`;

    const fieldInsertChange: ts.TextChange = {
      span: { start: ctorStart, length: 0 },
      newText: fieldDeclaration
    };
    const paramRemoveChange: ts.TextChange = {
      span: this.computeConstructorParamRemovalSpan(sf, ctor, param),
      newText: ''
    };

    return {
      fixName: CDI_CODE_FIX_NAMES.CONVERT_CTOR_INTERFACE_TO_FIELD_INJECT,
      description: `Convert constructor parameter '${paramName}' to field '${modifiers.join(' ')} ${paramName} = ${injectCall}'`,
      changes: [
        {
          fileName: sf.fileName,
          textChanges:
            importChange !== undefined
              ? [importChange, fieldInsertChange, paramRemoveChange]
              : [fieldInsertChange, paramRemoveChange]
        }
      ]
    };
  }

  private resolveOrInsertModuleImport(
    sf: ts.SourceFile,
    moduleSpecifier: string,
    exportName: string,
    options?: { readonly typeOnly?: boolean }
  ): ResolvedImportBindingEdit {
    const typeOnly = options?.typeOnly === true;
    let lastImportStmt: ts.ImportDeclaration | undefined;
    let existingNamedImports: { readonly bindings: ts.NamedImports; readonly stmtIsTypeOnly: boolean } | undefined;

    for (const stmt of sf.statements) {
      if (this.tsModule.isImportDeclaration(stmt)) {
        lastImportStmt = stmt;
        if (
          this.tsModule.isStringLiteral(stmt.moduleSpecifier) &&
          stmt.moduleSpecifier.text === moduleSpecifier &&
          stmt.importClause !== undefined &&
          (typeOnly || !stmt.importClause.isTypeOnly) &&
          stmt.importClause.namedBindings !== undefined
        ) {
          const bindings = stmt.importClause.namedBindings;
          if (this.tsModule.isNamespaceImport(bindings)) {
            return { calleeText: `${bindings.name.text}.${exportName}` };
          }
          for (const elem of bindings.elements) {
            const imported = elem.propertyName !== undefined ? elem.propertyName.text : elem.name.text;
            if ((typeOnly || !elem.isTypeOnly) && imported === exportName) {
              return { calleeText: elem.name.text };
            }
          }
          existingNamedImports = { bindings, stmtIsTypeOnly: stmt.importClause.isTypeOnly };
        }
      }
    }

    if (existingNamedImports !== undefined) {
      const elements = existingNamedImports.bindings.elements;
      const lastElem = elements[elements.length - 1] as ts.ImportSpecifier;
      const inserted = typeOnly && !existingNamedImports.stmtIsTypeOnly ? `, type ${exportName}` : `, ${exportName}`;
      return {
        calleeText: exportName,
        importChange: {
          span: { start: lastElem.getEnd(), length: 0 },
          newText: inserted
        }
      };
    }

    const insertPos = (lastImportStmt as ts.ImportDeclaration).getEnd();
    const importPrefix = typeOnly ? 'import type' : 'import';
    return {
      calleeText: exportName,
      importChange: {
        span: { start: insertPos, length: 0 },
        newText: `\n${importPrefix} { ${exportName} } from '${moduleSpecifier}';`
      }
    };
  }

  private extractFieldModifiers(param: ts.ParameterDeclaration): readonly string[] {
    const rawModifiers = this.tsModule.getModifiers(param) ?? [];
    const tokens: string[] = [];
    for (const mod of rawModifiers) {
      if (mod.kind === this.tsModule.SyntaxKind.PrivateKeyword) {
        tokens.push('private');
      } else if (mod.kind === this.tsModule.SyntaxKind.ProtectedKeyword) {
        tokens.push('protected');
      } else if (mod.kind === this.tsModule.SyntaxKind.PublicKeyword) {
        tokens.push('public');
      } else if (mod.kind === this.tsModule.SyntaxKind.ReadonlyKeyword) {
        tokens.push('readonly');
      }
    }
    return tokens.length > 0 ? tokens : ['private', 'readonly'];
  }

  private computeConstructorParamRemovalSpan(
    sf: ts.SourceFile,
    ctor: ts.ConstructorDeclaration,
    param: ts.ParameterDeclaration
  ): ts.TextSpan {
    const params = ctor.parameters;
    const paramIdx = params.indexOf(param);
    const lastParam = params[params.length - 1] as ts.ParameterDeclaration;
    const closeParenIdx = sf.text.indexOf(')', lastParam.end);

    if (params.length === 1) {
      return { start: params.pos, length: closeParenIdx - params.pos };
    }
    if (paramIdx < params.length - 1) {
      const start = param.getStart(sf);
      const nextStart = (params[paramIdx + 1] as ts.ParameterDeclaration).getStart(sf);
      return { start, length: nextStart - start };
    }
    const prevEnd = (params[paramIdx - 1] as ts.ParameterDeclaration).getEnd();
    return { start: prevEnd, length: closeParenIdx - prevEnd };
  }

  private readLineIndent(sourceText: string, offset: number): string {
    const lineStart = sourceText.lastIndexOf('\n', offset - 1) + 1;
    const prefix = sourceText.slice(lineStart, offset);
    return (/^[ \t]*/.exec(prefix) as RegExpExecArray)[0];
  }
}
