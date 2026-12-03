/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ResolvedBeanNode, ResolvedConstructorDep } from '../graph-builder';
import type { SymbolId } from '../models';
import type { DependencyExpressionRenderer } from './dependency-expression-renderer';
import { InterceptorCodeEmitter } from './interceptor-code-emitter';
import type { BeanSymbolNames, EmitterNamingHelpers } from './symbol-and-import-planner';

/**
 * Options passed to {@link BeanResolverEmitter.emitBeanResolverFunction}.
 */
export type EmitBeanResolverOptions = {
  readonly prefix: string;
  readonly beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>;
  readonly emitOverrides: boolean;
  readonly pureAnnotation?: boolean;
};

/**
 * Options passed to {@link BeanResolverEmitter.emitAsyncBeanResolverFunction}.
 */
export type EmitAsyncBeanResolverOptions = EmitBeanResolverOptions & {
  readonly outputDir: string;
  readonly extSuffix: string;
};

/**
 * Emits `@Decorator` wrapper factories, synchronous and asynchronous bean resolver functions, and lifecycle hooks.
 */
export class BeanResolverEmitter {
  private readonly interceptorEmitter: InterceptorCodeEmitter;

  public constructor(
    private readonly naming: EmitterNamingHelpers,
    private readonly exprRenderer: DependencyExpressionRenderer
  ) {
    this.interceptorEmitter = new InterceptorCodeEmitter(naming);
  }

  /**
   * Emits a `wrapWith<Decorator>(scope, delegateInstance)` function for a `@Decorator()` bean.
   */
  public emitDecoratorFactoryFunction(
    lines: string[],
    prefix: string,
    meta: BeanSymbolNames,
    beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>,
    options?: { readonly exportHelper?: boolean }
  ): void {
    const delegateType = meta.bean.delegateTypeText as string;
    const fnDecl = options?.exportHelper === true ? 'export /* @__NO_SIDE_EFFECTS__ */ function' : 'function';

    lines.push(
      `${fnDecl} ${meta.decoratorFnName}(scope: ${prefix}Scope, delegateInstance: ${delegateType}): ${meta.instanceTypeText} {`
    );
    lines.push('  void scope;');
    const args = meta.bean.dependencies.map(dep => {
      if (dep.kind === 'delegate') {
        return 'delegateInstance as never';
      }
      return this.exprRenderer.renderDependencyExpr(dep, 'scope', beanMetaMap, prefix);
    });
    const initMembers = meta.bean.memberDependencies.filter(m => m.bindingMode === 'initializer');
    const propMembers = meta.bean.memberDependencies.filter(m => m.bindingMode === 'property');
    const slotThunks = initMembers.map(
      m => `() => ${this.exprRenderer.renderDependencyExpr(m.dependency, 'scope', beanMetaMap, prefix)}`
    );
    const initMethodCalls = meta.bean.initializerMethods.map(im => ({
      methodName: im.methodName,
      argExprs: im.dependencies.map(dep => this.exprRenderer.renderDependencyExpr(dep, 'scope', beanMetaMap, prefix))
    }));
    const instantiationExpr = this.interceptorEmitter.buildClassInstantiationExpr(lines, meta, {
      indent: '  ',
      scopeVar: 'scope',
      baseCtorRef: meta.classImportAlias,
      ctorArgs: args,
      slotThunks,
      beanMetaMap
    });
    lines.push(`  const instance = ${instantiationExpr};`);
    for (const pm of propMembers) {
      lines.push(
        `  Reflect.set(instance, '${pm.memberName}', ${this.exprRenderer.renderDependencyExpr(pm.dependency, 'scope', beanMetaMap, prefix)});`
      );
    }
    this.emitInitializerMethodCalls(lines, '  ', initMethodCalls);
    this.emitLifecycleHooks(lines, 'scope', 'instance', meta.bean, '  ');
    lines.push('  return instance;');
    lines.push('}');
  }

  /**
   * Emits a `createAssisted<Bean>(scope, ...assistedArgs)` helper function for a bean with `Assisted<T>` constructor parameters.
   */
  public emitAssistedTargetHelperFunction(
    lines: string[],
    prefix: string,
    meta: BeanSymbolNames,
    beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>,
    options?: { readonly exportHelper?: boolean }
  ): void {
    const assistedParams = meta.bean.dependencies
      .filter((dep): dep is Extract<ResolvedConstructorDep, { readonly kind: 'assisted' }> => dep.kind === 'assisted')
      .map(dep => `assistedArg${dep.paramIndex}: ${dep.typeText}`);
    const sigParams = [`scope: ${prefix}Scope`, ...assistedParams].join(', ');
    const fnDecl = options?.exportHelper === true ? 'export /* @__NO_SIDE_EFFECTS__ */ function' : 'function';
    lines.push(`${fnDecl} ${meta.assistedHelperFnName}(${sigParams}): ${meta.instanceTypeText} {`);
    if (meta.bean.needsDependentTracking) {
      lines.push('  return scope.trackDependentInstance(() => {');
      this.emitBeanInstantiationBody(lines, '    ', 'scope', prefix, meta, beanMetaMap, true);
      lines.push('  });');
    } else {
      this.emitBeanInstantiationBody(lines, '  ', 'scope', prefix, meta, beanMetaMap, true);
    }
    lines.push('}');
  }

  /**
   * Emits a synchronous `resolve<Bean>(scope)` function.
   */
  public emitBeanResolverFunction(lines: string[], meta: BeanSymbolNames, options: EmitBeanResolverOptions): void {
    const { prefix, beanMetaMap, emitOverrides, pureAnnotation } = options;
    if (meta.bean.assistedFactory !== undefined) {
      this.emitAssistedFactoryResolverFunction(
        lines,
        prefix,
        meta,
        beanMetaMap,
        emitOverrides,
        pureAnnotation === true
      );
      return;
    }
    if (meta.bean.exported && meta.bean.producer === undefined) {
      lines.push(`/** @see {@link ${meta.classImportAlias}} */`);
    }
    const fnDecl = pureAnnotation === true ? 'export /* @__NO_SIDE_EFFECTS__ */ function' : 'export function';
    const scopeParam = this.naming.bindResolverScopeParam(prefix, meta.sliceNames);
    if (meta.bean.scope === 'dependent') {
      const ipParam = this.exprRenderer.renderDefaultInjectionPointParam(meta);
      lines.push(`${fnDecl} ${meta.resolverFnName}(${scopeParam.paramDecl}${ipParam}): ${meta.instanceTypeText} {`);
      this.naming.emitScopeNarrowing(lines, scopeParam.narrowingLine);
      this.emitOverrideGuard(lines, '  ', 'scope', meta.propertyKey, emitOverrides);
      if (meta.bean.needsDependentTracking) {
        lines.push('  return scope.trackDependentInstance(() => {');
        this.emitBeanInstantiationBody(lines, '    ', 'scope', prefix, meta, beanMetaMap, false);
        lines.push('  });');
      } else {
        this.emitBeanInstantiationBody(lines, '  ', 'scope', prefix, meta, beanMetaMap, false);
      }
      lines.push('}');
      return;
    }

    lines.push(`${fnDecl} ${meta.resolverFnName}(${scopeParam.paramDecl}): ${meta.instanceTypeText} {`);
    this.naming.emitScopeNarrowing(lines, scopeParam.narrowingLine);
    lines.push(`  return scope.getOrCreate(${meta.tokenConst}, currentScope => {`);
    this.emitOverrideGuard(lines, '    ', 'currentScope', meta.propertyKey, emitOverrides);
    this.emitBeanInstantiationBody(lines, '    ', 'currentScope', prefix, meta, beanMetaMap, false);
    lines.push(`  }, '${meta.bean.scope}');`);
    lines.push('}');
  }

  /**
   * Emits an asynchronous `resolve<Bean>Async(scope)` function supporting dynamic `await import(...)` code-splitting and `async @Produces`.
   */
  public emitAsyncBeanResolverFunction(
    lines: string[],
    meta: BeanSymbolNames,
    options: EmitAsyncBeanResolverOptions
  ): void {
    const { prefix, beanMetaMap, emitOverrides, outputDir, extSuffix, pureAnnotation } = options;
    if (meta.bean.exported && meta.bean.producer === undefined) {
      lines.push(`/** @see {@link ${meta.classImportAlias}} */`);
    }
    const asyncFnDecl =
      pureAnnotation === true ? 'export /* @__NO_SIDE_EFFECTS__ */ async function' : 'export async function';
    const scopeParam = this.naming.bindResolverScopeParam(prefix, meta.sliceNames);
    if (meta.bean.scope === 'dependent') {
      const ipParam = this.exprRenderer.renderDefaultInjectionPointParam(meta);
      lines.push(
        `${asyncFnDecl} ${meta.asyncResolverFnName}(${scopeParam.paramDecl}${ipParam}): Promise<${meta.instanceTypeText}> {`
      );
      this.naming.emitScopeNarrowing(lines, scopeParam.narrowingLine);
      this.emitOverrideGuard(lines, '  ', 'scope', meta.propertyKey, emitOverrides);
      if (meta.bean.needsDependentTracking) {
        lines.push('  return scope.trackDependentInstanceAsync(async () => {');
        this.emitAsyncBeanInstantiationBody(
          lines,
          '    ',
          'scope',
          prefix,
          meta,
          beanMetaMap,
          outputDir,
          extSuffix,
          true
        );
        lines.push('  });');
      } else {
        this.emitAsyncBeanInstantiationBody(
          lines,
          '  ',
          'scope',
          prefix,
          meta,
          beanMetaMap,
          outputDir,
          extSuffix,
          true
        );
      }
      lines.push('}');
      return;
    }

    lines.push(
      `${asyncFnDecl} ${meta.asyncResolverFnName}(${scopeParam.paramDecl}): Promise<${meta.instanceTypeText}> {`
    );
    this.naming.emitScopeNarrowing(lines, scopeParam.narrowingLine);
    lines.push(`  return scope.getOrCreateAsync(${meta.tokenConst}, async currentScope => {`);
    this.emitOverrideGuard(lines, '    ', 'currentScope', meta.propertyKey, emitOverrides);
    this.emitAsyncBeanInstantiationBody(
      lines,
      '    ',
      'currentScope',
      prefix,
      meta,
      beanMetaMap,
      outputDir,
      extSuffix,
      false
    );
    lines.push(`  }, '${meta.bean.scope}');`);
    lines.push('}');
  }

  private emitAssistedFactoryResolverFunction(
    lines: string[],
    prefix: string,
    meta: BeanSymbolNames,
    beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>,
    emitOverrides: boolean,
    pureAnnotation: boolean
  ): void {
    const factory = meta.bean.assistedFactory as NonNullable<ResolvedBeanNode['assistedFactory']>;
    if (factory.kind === 'interface') {
      const ifaceDecl = pureAnnotation ? 'export /* @__NO_SIDE_EFFECTS__ */ function' : 'function';
      lines.push(`${ifaceDecl} ${meta.resolverFnName}(scope: ${prefix}Scope): ${meta.instanceTypeText} {`);
      lines.push('  return {');
      for (let i = 0; i < factory.methods.length; i++) {
        const method = factory.methods[i];
        const targetMeta = beanMetaMap.get(method.targetBeanId) as BeanSymbolNames;
        const paramSig = method.params.map(p => `${p.paramName}: ${p.typeText}`).join(', ');
        const argNames = ['scope', ...method.params.map(p => p.paramName)].join(', ');
        const comma = i < factory.methods.length - 1 ? ',' : '';
        lines.push(
          `    ${method.methodName}: (${paramSig}): ${targetMeta.instanceTypeText} => ${targetMeta.assistedHelperFnName}(${argNames})${comma}`
        );
      }
      lines.push('  };');
      lines.push('}');
      return;
    }

    if (meta.bean.exported) {
      lines.push(`/** @see {@link ${meta.classImportAlias}} */`);
    }
    const classDecl = pureAnnotation ? 'export /* @__NO_SIDE_EFFECTS__ */ function' : 'export function';
    const scopeParam = this.naming.bindResolverScopeParam(prefix, meta.sliceNames);
    lines.push(`${classDecl} ${meta.resolverFnName}(${scopeParam.paramDecl}): ${meta.instanceTypeText} {`);
    this.naming.emitScopeNarrowing(lines, scopeParam.narrowingLine);
    this.emitOverrideGuard(lines, '  ', 'scope', meta.propertyKey, emitOverrides);
    lines.push(`  class ${meta.uniqueBeanKey}$Impl extends ${meta.classImportAlias} {`);
    for (const method of factory.methods) {
      const targetMeta = beanMetaMap.get(method.targetBeanId) as BeanSymbolNames;
      const paramSig = method.params.map(p => `${p.paramName}: ${p.typeText}`).join(', ');
      const argNames = ['scope', ...method.params.map(p => p.paramName)].join(', ');
      lines.push(`    public override ${method.methodName}(${paramSig}): ${targetMeta.instanceTypeText} {`);
      lines.push(`      return ${targetMeta.assistedHelperFnName}(${argNames});`);
      lines.push('    }');
    }
    lines.push('  }');
    lines.push(`  return new ${meta.uniqueBeanKey}$Impl();`);
    lines.push('}');
  }

  private emitBeanInstantiationBody(
    lines: string[],
    indent: string,
    scopeVar: string,
    prefix: string,
    meta: BeanSymbolNames,
    beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>,
    immediatePostConstruct: boolean
  ): void {
    if (meta.bean.producer !== undefined) {
      const prod = meta.bean.producer;
      const hostMeta = beanMetaMap.get(prod.hostBeanId) as BeanSymbolNames;
      const prodArgs = meta.bean.dependencies.map(dep =>
        this.exprRenderer.renderDependencyExpr(dep, scopeVar, beanMetaMap, prefix)
      );
      lines.push(`${indent}const host = ${hostMeta.resolverFnName}(${scopeVar});`);
      const accessExpr =
        prod.memberKind === 'method' ? `host.${prod.memberName}(${prodArgs.join(', ')})` : `host.${prod.memberName}`;
      this.emitProducedReturnLines(lines, indent, scopeVar, prefix, meta, beanMetaMap, accessExpr);
      return;
    }

    const ctorArgs = this.trimTrailingDefaultArgs(
      meta.bean.dependencies,
      meta.bean.dependencies.map(dep => this.exprRenderer.renderDependencyExpr(dep, scopeVar, beanMetaMap, prefix))
    );
    const initMembers = meta.bean.memberDependencies.filter(m => m.bindingMode === 'initializer');
    const propMembers = meta.bean.memberDependencies.filter(m => m.bindingMode === 'property');
    const slotThunks = initMembers.map(
      m => `() => ${this.exprRenderer.renderDependencyExpr(m.dependency, scopeVar, beanMetaMap, prefix)}`
    );
    const initMethodCalls = meta.bean.initializerMethods.map(im => ({
      methodName: im.methodName,
      argExprs: im.dependencies.map(dep => this.exprRenderer.renderDependencyExpr(dep, scopeVar, beanMetaMap, prefix))
    }));

    if (
      meta.bean.interceptors.length === 0 &&
      meta.bean.constructInterceptors.length === 0 &&
      ctorArgs.every(arg => !arg.includes(scopeVar)) &&
      initMembers.length === 0 &&
      propMembers.length === 0 &&
      initMethodCalls.every(call => call.argExprs.every(arg => !arg.includes(scopeVar))) &&
      (immediatePostConstruct || meta.bean.postConstructMethods.length === 0) &&
      meta.bean.preDestroyMethods.length === 0
    ) {
      lines.push(`${indent}void ${scopeVar};`);
    }

    const instantiationExpr = this.interceptorEmitter.buildClassInstantiationExpr(lines, meta, {
      indent,
      scopeVar,
      baseCtorRef: meta.classImportAlias,
      ctorArgs,
      slotThunks,
      beanMetaMap
    });
    lines.push(`${indent}const instance = ${instantiationExpr};`);

    for (const pm of propMembers) {
      lines.push(
        `${indent}Reflect.set(instance, '${pm.memberName}', ${this.exprRenderer.renderDependencyExpr(pm.dependency, scopeVar, beanMetaMap, prefix)});`
      );
    }
    this.emitInitializerMethodCalls(lines, indent, initMethodCalls);
    this.emitLifecycleHooks(lines, scopeVar, 'instance', meta.bean, indent, immediatePostConstruct);
    lines.push(`${indent}return instance;`);
  }

  private emitAsyncBeanInstantiationBody(
    lines: string[],
    indent: string,
    scopeVar: string,
    prefix: string,
    meta: BeanSymbolNames,
    beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>,
    outputDir: string,
    extSuffix: string,
    flushDependentInit: boolean
  ): void {
    let asyncTempCounter = 0;
    const resolveExprForAsyncBody = (dep: ResolvedConstructorDep): string => {
      if (dep.kind === 'bean' && !dep.lazyProvider && !dep.asyncProvider && dep.lazyProxy !== true) {
        const depMeta = beanMetaMap.get(dep.beanId) as BeanSymbolNames;
        if (depMeta.bean.asyncOnly) {
          const tempVar = `asyncDep${asyncTempCounter++}`;
          const ipArg =
            depMeta.bean.scope === 'dependent' && depMeta.bean.usesInjectionPoint
              ? `, ${this.exprRenderer.renderInjectionPointLiteral(dep.injectionPointMeta)}`
              : '';
          const awaited = this.exprRenderer.wrapWithDecorators(
            `await ${depMeta.asyncResolverFnName}(${scopeVar}${ipArg})`,
            dep.decoratorChainIds,
            scopeVar,
            beanMetaMap
          );
          lines.push(`${indent}const ${tempVar} = ${awaited};`);
          return tempVar;
        }
      }
      return this.exprRenderer.renderDependencyExpr(dep, scopeVar, beanMetaMap, prefix);
    };

    if (meta.bean.producer !== undefined) {
      const prod = meta.bean.producer;
      const hostMeta = beanMetaMap.get(prod.hostBeanId) as BeanSymbolNames;
      const hostExpr = hostMeta.bean.asyncOnly
        ? `await ${hostMeta.asyncResolverFnName}(${scopeVar})`
        : `${hostMeta.resolverFnName}(${scopeVar})`;
      lines.push(`${indent}const host = ${hostExpr};`);
      const prodArgs = meta.bean.dependencies.map(resolveExprForAsyncBody);
      const rawAccess =
        prod.memberKind === 'method' ? `host.${prod.memberName}(${prodArgs.join(', ')})` : `host.${prod.memberName}`;
      const awaitedAccess = prod.isAsync ? `await ${rawAccess}` : rawAccess;
      this.emitProducedReturnLines(lines, indent, scopeVar, prefix, meta, beanMetaMap, awaitedAccess);
      return;
    }

    let ctorRef = meta.classImportAlias;
    if (meta.bean.asyncOnly) {
      const specifier = this.naming.formatRelativeSpecifier(outputDir, meta.bean.filePath, extSuffix);
      ctorRef = `${meta.uniqueBeanKey}$Ctor`;
      if (meta.bean.className.includes('.')) {
        const dotIdx = meta.bean.className.indexOf('.');
        const rootExport = meta.bean.className.slice(0, dotIdx);
        const memberAccess = meta.bean.className.slice(dotIdx);
        const nsRef = `${meta.uniqueBeanKey}$Ns`;
        lines.push(`${indent}const { ${rootExport}: ${nsRef} } = await import('${specifier}');`);
        lines.push(`${indent}const ${ctorRef} = ${nsRef}${memberAccess};`);
      } else {
        lines.push(`${indent}const { ${meta.bean.className}: ${ctorRef} } = await import('${specifier}');`);
      }
    }

    const ctorArgs = this.trimTrailingDefaultArgs(
      meta.bean.dependencies,
      meta.bean.dependencies.map(resolveExprForAsyncBody)
    );
    const initMembers = meta.bean.memberDependencies.filter(m => m.bindingMode === 'initializer');
    const propMembers = meta.bean.memberDependencies.filter(m => m.bindingMode === 'property');
    const slotThunks = initMembers.map(m => `() => ${resolveExprForAsyncBody(m.dependency)}`);
    const propMemberExprs = propMembers.map(m => ({
      memberName: m.memberName,
      expr: resolveExprForAsyncBody(m.dependency)
    }));
    const initMethodCalls = meta.bean.initializerMethods.map(im => ({
      methodName: im.methodName,
      argExprs: im.dependencies.map(resolveExprForAsyncBody)
    }));

    const instantiationExpr = this.interceptorEmitter.buildClassInstantiationExpr(lines, meta, {
      indent,
      scopeVar,
      baseCtorRef: ctorRef,
      ctorArgs,
      slotThunks,
      beanMetaMap
    });
    lines.push(`${indent}const instance = ${scopeVar}.runInHostContext(() => ${instantiationExpr});`);

    for (const pm of propMemberExprs) {
      lines.push(`${indent}Reflect.set(instance, '${pm.memberName}', ${pm.expr});`);
    }
    this.emitInitializerMethodCalls(lines, indent, initMethodCalls);
    this.emitLifecycleHooks(lines, scopeVar, 'instance', meta.bean, indent, false);
    if (flushDependentInit && meta.bean.postConstructMethods.length > 0) {
      lines.push(`${indent}await ${scopeVar}.init();`);
    }
    lines.push(`${indent}return instance;`);
  }

  private emitOverrideGuard(
    lines: string[],
    indent: string,
    scopeExpr: string,
    propertyKey: string,
    emitOverrides: boolean
  ): void {
    if (!emitOverrides) {
      return;
    }
    lines.push(`${indent}if (${scopeExpr}.overrides?.${propertyKey} !== undefined) {`);
    lines.push(`${indent}  return ${scopeExpr}.overrides.${propertyKey};`);
    lines.push(`${indent}}`);
  }

  private emitInitializerMethodCalls(
    lines: string[],
    indent: string,
    methodCalls: ReadonlyArray<{ readonly methodName: string; readonly argExprs: readonly string[] }>
  ): void {
    for (const call of methodCalls) {
      lines.push(
        `${indent}Reflect.apply(Reflect.get(instance, ${this.naming.quoteString(call.methodName)}, instance) as (...args: never[]) => unknown, instance, [${call.argExprs.join(', ')}]);`
      );
    }
  }

  private emitProducedReturnLines(
    lines: string[],
    indent: string,
    scopeVar: string,
    prefix: string,
    meta: BeanSymbolNames,
    beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>,
    valueExpr: string
  ): void {
    if (meta.bean.disposer === undefined && meta.bean.interceptors.length === 0) {
      lines.push(`${indent}return ${valueExpr};`);
      return;
    }

    lines.push(`${indent}const instance = ${valueExpr};`);
    if (meta.bean.disposer !== undefined) {
      const disp = meta.bean.disposer;
      const extraArgs = disp.extraDependencies.map(dep =>
        this.exprRenderer.renderDependencyExpr(dep, scopeVar, beanMetaMap, prefix)
      );
      const dispCallArgs = ['instance', ...extraArgs].join(', ');
      lines.push(`${indent}${scopeVar}.registerDisposable(() => host.${disp.methodName}(${dispCallArgs}));`);
    }

    if (meta.bean.interceptors.length === 0) {
      lines.push(`${indent}return instance;`);
      return;
    }

    this.interceptorEmitter.emitProducedInterceptorProxyReturn(lines, meta, {
      indent,
      scopeVar,
      beanMetaMap
    });
  }

  private trimTrailingDefaultArgs(
    deps: readonly ResolvedConstructorDep[],
    renderedArgs: readonly string[]
  ): readonly string[] {
    let end = renderedArgs.length;
    while (end > 0) {
      const dep = deps[end - 1];
      if (dep.kind === 'optionalMissing' && dep.hasDefaultValue === true && renderedArgs[end - 1] === 'undefined') {
        end -= 1;
      } else {
        break;
      }
    }
    return end === renderedArgs.length ? renderedArgs : renderedArgs.slice(0, end);
  }

  private emitLifecycleHooks(
    lines: string[],
    scopeVar: string,
    instanceVar: string,
    bean: ResolvedBeanNode,
    indent: string,
    immediatePostConstruct = false
  ): void {
    for (const method of bean.postConstructMethods) {
      if (immediatePostConstruct) {
        lines.push(`${indent}${instanceVar}.${method}();`);
      } else {
        lines.push(`${indent}${scopeVar}.registerInit(() => ${instanceVar}.${method}());`);
      }
    }
    for (const method of bean.preDestroyMethods) {
      lines.push(`${indent}${scopeVar}.registerDisposable(() => ${instanceVar}.${method}());`);
    }
  }
}
