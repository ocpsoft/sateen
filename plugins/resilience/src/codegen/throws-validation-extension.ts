/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import type { CdiDiagnosticLocation } from '@sateen/cdi';
import type { CdiExtension, CdiPluginConfigs, ResolvedBeanNode, ValidationContext } from '@sateen/cdi/codegen';
import ts from 'typescript';

/**
 * Compile-time and IDE plugin configuration block under `CdiConfig.plugins.resilience`.
 */
export type CdiResiliencePluginConfig = {
  /**
   * Enables `ThrowsValidationExtension` during `sateen generate`, `sateen check`, and live `ts-plugin` editing.
   */
  readonly enabled?: boolean;

  /**
   * Alias flag enabling compile-time `Throws<R, E>` and `@throws` verification.
   */
  readonly enforceThrows?: boolean;
};

declare module '@sateen/cdi/codegen' {
  interface CdiPluginConfigs {
    /**
     * Optional `@sateen/plugin-resilience` compile-time validation configuration.
     */
    readonly resilience?: CdiResiliencePluginConfig;
  }
}

/**
 * Options accepted by {@link ThrowsValidationExtension} and {@link createThrowsValidationExtension}.
 */
export type ThrowsValidationExtensionOptions = {
  /**
   * Whether `Throws<R, E>` and `@throws` verification is active (defaults to `true` when constructed directly).
   */
  readonly enabled?: boolean;
};

type ParsedMethodThrows = {
  readonly methodName: string;
  readonly errors: ReadonlySet<string>;
  readonly isAsync: boolean;
  readonly location: CdiDiagnosticLocation;
};

type ParsedTypeDeclarationThrows = {
  readonly name: string;
  readonly sourceFile: ts.SourceFile;
  readonly classNode?: ts.ClassDeclaration;
  readonly methods: ReadonlyMap<string, ParsedMethodThrows>;
};

function createSpan(node: ts.Node, sourceFile: ts.SourceFile): CdiDiagnosticLocation {
  const start = node.getStart(sourceFile);
  return {
    filePath: sourceFile.fileName,
    start,
    length: node.getEnd() - start
  };
}

function isWildcardErrorSet(errors: ReadonlySet<string>): boolean {
  return errors.has('Error') || errors.has('unknown');
}

function collectErrorTypeNames(typeNode: ts.TypeNode, sourceFile: ts.SourceFile, target: Set<string>): void {
  if (ts.isParenthesizedTypeNode(typeNode)) {
    collectErrorTypeNames(typeNode.type, sourceFile, target);
    return;
  }
  if (ts.isUnionTypeNode(typeNode)) {
    for (const branch of typeNode.types) {
      collectErrorTypeNames(branch, sourceFile, target);
    }
    return;
  }
  const text = typeNode.getText(sourceFile).trim();
  if (text !== 'never') {
    target.add(text);
  }
}

function inspectReturnTypeNode(
  typeNode: ts.TypeNode | undefined,
  sourceFile: ts.SourceFile,
  errors: Set<string>
): boolean {
  if (typeNode === undefined) {
    return false;
  }
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return inspectReturnTypeNode(typeNode.type, sourceFile, errors);
  }
  if (ts.isUnionTypeNode(typeNode)) {
    let anyAsync = false;
    for (const branch of typeNode.types) {
      if (inspectReturnTypeNode(branch, sourceFile, errors)) {
        anyAsync = true;
      }
    }
    return anyAsync;
  }
  if (ts.isTypeReferenceNode(typeNode)) {
    const typeName = ts.isIdentifier(typeNode.typeName) ? typeNode.typeName.text : typeNode.typeName.right.text;
    const typeArgs = typeNode.typeArguments;
    if (typeName === 'Throws' && typeArgs !== undefined && typeArgs.length === 2) {
      collectErrorTypeNames(typeArgs[1], sourceFile, errors);
      return inspectReturnTypeNode(typeArgs[0], sourceFile, errors);
    }
    const isPromiseWrapper = typeName === 'Promise' || typeName === 'PromiseLike';
    if (typeArgs !== undefined) {
      for (const arg of typeArgs) {
        inspectReturnTypeNode(arg, sourceFile, errors);
      }
    }
    return isPromiseWrapper;
  }
  return false;
}

function parseMethodThrows(
  member: ts.MethodDeclaration | ts.MethodSignature,
  sourceFile: ts.SourceFile
): ParsedMethodThrows | undefined {
  if (!ts.isIdentifier(member.name)) {
    return undefined;
  }
  const errors = new Set<string>();
  const returnTypeIsAsync = inspectReturnTypeNode(member.type, sourceFile, errors);
  const hasAsyncModifier =
    ts.isMethodDeclaration(member) && (member.modifiers?.some(mod => mod.kind === ts.SyntaxKind.AsyncKeyword) ?? false);

  for (const tag of ts.getJSDocTags(member)) {
    if (ts.isJSDocThrowsTag(tag) && tag.typeExpression !== undefined) {
      collectErrorTypeNames(tag.typeExpression.type, sourceFile, errors);
    }
  }

  return {
    methodName: member.name.text,
    errors,
    isAsync: hasAsyncModifier || returnTypeIsAsync,
    location: createSpan(member.name, sourceFile)
  };
}

function hasFallbackDecorator(node: ts.ClassDeclaration | ts.MethodDeclaration): boolean {
  const decorators = ts.getDecorators(node);
  if (decorators === undefined) {
    return false;
  }
  return decorators.some(
    dec =>
      ts.isCallExpression(dec.expression) &&
      ts.isIdentifier(dec.expression.expression) &&
      dec.expression.expression.text === 'Fallback'
  );
}

function isCallLocallyHandled(
  callExpr: ts.CallExpression,
  methodBody: ts.Block,
  targetIsAsync: boolean,
  sourceFile: ts.SourceFile
): boolean {
  // Check chained `.catch(...)` or 2-argument `.then(onFulfilled, onRejected)`
  let chainNode: ts.Node = callExpr;
  while (chainNode.parent !== methodBody) {
    const parent = chainNode.parent;
    if (ts.isParenthesizedExpression(parent)) {
      chainNode = parent;
      continue;
    }
    if (
      ts.isPropertyAccessExpression(parent) &&
      parent.expression === chainNode &&
      ts.isCallExpression(parent.parent) &&
      parent.parent.expression === parent
    ) {
      const propName = parent.name.text;
      const outerCall = parent.parent;
      if (propName === 'catch' && outerCall.arguments.length >= 1) {
        return true;
      }
      if (propName === 'then' && outerCall.arguments.length >= 2) {
        return true;
      }
      chainNode = outerCall;
      continue;
    }
    break;
  }

  // Check enclosing `trySync(...)` / `tryAsync(...)` or `try { ... } catch`
  let current: ts.Node = callExpr.parent;
  let sawAwait = false;
  const callStart = callExpr.getStart(sourceFile);
  const callEnd = callExpr.getEnd();

  while (current !== methodBody) {
    if (ts.isAwaitExpression(current)) {
      sawAwait = true;
    }
    if (ts.isCallExpression(current) && ts.isIdentifier(current.expression)) {
      const helperName = current.expression.text;
      if (helperName === 'tryAsync' || (helperName === 'trySync' && !targetIsAsync)) {
        return true;
      }
    }
    if (ts.isArrowFunction(current) || ts.isFunctionExpression(current) || ts.isFunctionDeclaration(current)) {
      current = current.parent;
      continue;
    }
    if (
      ts.isTryStatement(current) &&
      current.catchClause !== undefined &&
      callStart >= current.tryBlock.getStart(sourceFile) &&
      callEnd <= current.tryBlock.getEnd()
    ) {
      if (!targetIsAsync || sawAwait) {
        return true;
      }
    }
    current = current.parent;
  }

  return false;
}

function parseWorkspaceDeclarations(context: ValidationContext): ReadonlyMap<string, ParsedTypeDeclarationThrows> {
  const filePaths = new Set<string>();
  if (context.fileOverlays !== undefined) {
    for (const overlayPath of context.fileOverlays.keys()) {
      filePaths.add(overlayPath);
    }
  }
  for (const bean of context.graph.beans.values()) {
    if (!bean.filePath.startsWith('pkg://')) {
      filePaths.add(bean.filePath);
    }
    for (const superId of bean.supertypeIds) {
      const superFile = superId.slice(0, superId.indexOf('#'));
      if (!superFile.startsWith('pkg://')) {
        filePaths.add(superFile);
      }
    }
  }

  const declarations = new Map<string, ParsedTypeDeclarationThrows>();
  for (const filePath of filePaths) {
    const text =
      context.fileOverlays?.get(filePath) ?? (fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : undefined);
    if (text === undefined) {
      continue;
    }
    const sourceFile = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    for (const statement of sourceFile.statements) {
      if (ts.isInterfaceDeclaration(statement)) {
        const methods = new Map<string, ParsedMethodThrows>();
        for (const member of statement.members) {
          if (ts.isMethodSignature(member)) {
            const parsed = parseMethodThrows(member, sourceFile);
            if (parsed !== undefined) {
              methods.set(parsed.methodName, parsed);
            }
          }
        }
        declarations.set(`${filePath}#${statement.name.text}`, {
          name: statement.name.text,
          sourceFile,
          methods
        });
      } else if (ts.isClassDeclaration(statement) && statement.name !== undefined) {
        const methods = new Map<string, ParsedMethodThrows>();
        for (const member of statement.members) {
          if (ts.isMethodDeclaration(member)) {
            const parsed = parseMethodThrows(member, sourceFile);
            if (parsed !== undefined) {
              methods.set(parsed.methodName, parsed);
            }
          }
        }
        declarations.set(`${filePath}#${statement.name.text}`, {
          name: statement.name.text,
          sourceFile,
          classNode: statement,
          methods
        });
      }
    }
  }

  return declarations;
}

function collectEffectiveTargetThrows(
  targetBean: ResolvedBeanNode,
  methodName: string,
  declarations: ReadonlyMap<string, ParsedTypeDeclarationThrows>
): {
  readonly errors: ReadonlySet<string>;
  readonly isAsync: boolean;
  readonly relatedLocations: readonly CdiDiagnosticLocation[];
} {
  const errors = new Set<string>();
  const relatedLocations: CdiDiagnosticLocation[] = [];
  let isAsync = false;

  for (const symbolId of [targetBean.baseSymbolId, ...targetBean.supertypeIds]) {
    const decl = declarations.get(symbolId);
    const methodMeta = decl?.methods.get(methodName);
    if (methodMeta === undefined) {
      continue;
    }
    if (methodMeta.isAsync) {
      isAsync = true;
    }
    if (methodMeta.errors.size > 0) {
      relatedLocations.push(methodMeta.location);
      for (const errName of methodMeta.errors) {
        errors.add(errName);
      }
    }
  }

  return { errors, isAsync, relatedLocations };
}

/**
 * Build-compatible `CdiExtension` enforcing compile-time and live IDE `Throws<ReturnType, ErrorUnion>` and `/** @throws {Error} *\/` verification across CDI beans.
 */
export class ThrowsValidationExtension implements CdiExtension {
  /**
   * Unique extension identifier used for deduplication during auto-discovery.
   */
  public readonly name = '@sateen/plugin-resilience/codegen';

  /**
   * Creates a `ThrowsValidationExtension` instance.
   *
   * @param options - Optional activation configuration.
   */
  public constructor(private readonly options: ThrowsValidationExtensionOptions = {}) {}

  /**
   * Validates contract implementations and injected dependency invocations across `context.graph`.
   */
  public validation(context: ValidationContext): void {
    const pluginConfig = context.plugins?.resilience;
    const enabled = this.options.enabled ?? pluginConfig?.enabled ?? pluginConfig?.enforceThrows ?? true;
    if (!enabled) {
      return;
    }

    const declarations = parseWorkspaceDeclarations(context);

    for (const bean of context.graph.beans.values()) {
      const beanDecl = declarations.get(bean.baseSymbolId);
      if (beanDecl?.classNode === undefined) {
        continue;
      }

      this.validateContractImplementations(bean, beanDecl, declarations, context);
      this.validateCallerInvocations(bean, beanDecl, declarations, context);
    }
  }

  private validateContractImplementations(
    bean: ResolvedBeanNode,
    beanDecl: ParsedTypeDeclarationThrows,
    declarations: ReadonlyMap<string, ParsedTypeDeclarationThrows>,
    context: ValidationContext
  ): void {
    for (const supertypeId of bean.supertypeIds) {
      const superDecl = declarations.get(supertypeId);
      if (superDecl === undefined) {
        continue;
      }
      for (const [methodName, implMethod] of beanDecl.methods) {
        if (implMethod.errors.size === 0) {
          continue;
        }
        const contractMethod = superDecl.methods.get(methodName);
        if (contractMethod === undefined || isWildcardErrorSet(contractMethod.errors)) {
          continue;
        }
        const undeclared = [...implMethod.errors].filter(errName => !contractMethod.errors.has(errName));
        if (undeclared.length > 0) {
          context.addDeploymentError(
            `Method '${bean.className}.${methodName}' declares thrown error(s) [${undeclared.join(', ')}] not permitted by contract '${superDecl.name}.${methodName}'.`,
            {
              code: 'UNHANDLED_THROWS',
              location: implMethod.location,
              relatedLocations: [contractMethod.location]
            }
          );
        }
      }
    }
  }

  private validateCallerInvocations(
    bean: ResolvedBeanNode,
    beanDecl: ParsedTypeDeclarationThrows,
    declarations: ReadonlyMap<string, ParsedTypeDeclarationThrows>,
    context: ValidationContext
  ): void {
    const depTargets = new Map<string, ResolvedBeanNode>();
    for (const dep of bean.dependencies) {
      if (dep.kind === 'bean') {
        const target = context.graph.beans.get(dep.beanId) as ResolvedBeanNode;
        depTargets.set(dep.paramName, target);
      }
    }
    for (const memberDep of bean.memberDependencies) {
      if (memberDep.dependency.kind === 'bean') {
        const target = context.graph.beans.get(memberDep.dependency.beanId) as ResolvedBeanNode;
        depTargets.set(memberDep.memberName, target);
      }
    }
    if (depTargets.size === 0) {
      return;
    }

    const classNode = beanDecl.classNode as ts.ClassDeclaration;
    if (hasFallbackDecorator(classNode)) {
      return;
    }

    for (const member of classNode.members) {
      if (!(ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) || member.body === undefined) {
        continue;
      }
      const callerMethodName = member.name.text;
      const guardedByFallback =
        hasFallbackDecorator(member) ||
        bean.interceptors.some(
          binding =>
            binding.methodName === callerMethodName &&
            context.graph.beans.get(binding.interceptorBeanId)?.className === 'FallbackInterceptor'
        );
      if (guardedByFallback) {
        continue;
      }

      const callerDeclaredErrors = (beanDecl.methods.get(callerMethodName) as ParsedMethodThrows).errors;
      if (isWildcardErrorSet(callerDeclaredErrors)) {
        continue;
      }

      const methodBody = member.body;
      const visit = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isPropertyAccessExpression(node.expression.expression) &&
          node.expression.expression.expression.kind === ts.SyntaxKind.ThisKeyword
        ) {
          const fieldName = node.expression.expression.name.text;
          const targetMethodName = node.expression.name.text;
          const targetBean = depTargets.get(fieldName);
          if (targetBean !== undefined) {
            const targetThrows = collectEffectiveTargetThrows(targetBean, targetMethodName, declarations);
            if (
              targetThrows.errors.size > 0 &&
              !isCallLocallyHandled(node, methodBody, targetThrows.isAsync, beanDecl.sourceFile)
            ) {
              const unhandled = [...targetThrows.errors].filter(errName => !callerDeclaredErrors.has(errName));
              if (unhandled.length > 0) {
                context.addDeploymentError(
                  `Unhandled thrown error(s) [${unhandled.join(', ')}] from '${fieldName}.${targetMethodName}(...)' in '${bean.className}.${callerMethodName}'. Catch the call, wrap with trySync/tryAsync, add @Fallback, or propagate via Throws<..., ${unhandled.join(' | ')}>.`,
                  {
                    code: 'UNHANDLED_THROWS',
                    location: createSpan(node, beanDecl.sourceFile),
                    relatedLocations: targetThrows.relatedLocations
                  }
                );
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };

      ts.forEachChild(methodBody, visit);
    }
  }
}

/**
 * Factory creating a {@link ThrowsValidationExtension} for programmatic registration in `CdiConfig.extensions`.
 *
 * @param options - Optional activation settings.
 */
export function createThrowsValidationExtension(options: ThrowsValidationExtensionOptions = {}): CdiExtension {
  return new ThrowsValidationExtension(options);
}

/**
 * Auto-discovery entrypoint invoked by `@sateen/cdi` when `@sateen/plugin-resilience` (`"cdiExtension": "./dist/codegen.cjs"`) is installed.
 *
 * Opt-in by default so adding `@sateen/plugin-resilience` for runtime `@Retry` / `@CircuitBreaker` interceptors does not break builds unless
 * `plugins.resilience.enabled: true` or `plugins.resilience.enforceThrows: true` is configured.
 *
 * @param context - Project root and `plugins` configuration forwarded by `@sateen/cdi`.
 */
export function createAutoDiscoveredCdiExtension(context: {
  readonly rootDir: string;
  readonly plugins?: Readonly<CdiPluginConfigs> & Readonly<Record<string, unknown>>;
}): CdiExtension {
  const resilienceConfig = context.plugins?.resilience;
  const enabled = resilienceConfig?.enabled === true || resilienceConfig?.enforceThrows === true;
  return new ThrowsValidationExtension({ enabled });
}
