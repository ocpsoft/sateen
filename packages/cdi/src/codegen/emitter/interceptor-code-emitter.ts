/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SymbolId } from '../models';
import type { BeanSymbolNames, EmitterNamingHelpers } from './symbol-and-import-planner';

/**
 * Options passed to {@link InterceptorCodeEmitter.buildClassInstantiationExpr}.
 */
export type BuildInterceptedInstantiationOptions = {
  readonly indent: string;
  readonly scopeVar: string;
  readonly baseCtorRef: string;
  readonly ctorArgs: readonly string[];
  readonly slotThunks: readonly string[];
  readonly beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>;
};

/**
 * Options passed to {@link InterceptorCodeEmitter.emitProducedInterceptorProxyReturn}.
 */
export type EmitProducedInterceptorProxyOptions = {
  readonly indent: string;
  readonly scopeVar: string;
  readonly beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>;
};

/**
 * Emits `$Intercepted` dynamic subclasses, `invokeAroundConstruct` pipelines, and `createInterceptedInterfaceProxy` wrappers.
 */
export class InterceptorCodeEmitter {
  public constructor(private readonly naming: EmitterNamingHelpers) {}

  /**
   * Emits any required `$Intercepted` subclass and interceptor local variables into `lines` and returns the instantiation expression.
   */
  public buildClassInstantiationExpr(
    lines: string[],
    meta: BeanSymbolNames,
    options: BuildInterceptedInstantiationOptions
  ): string {
    const { indent, scopeVar, baseCtorRef, ctorArgs, slotThunks, beanMetaMap } = options;
    const interceptorVars = new Map<SymbolId, string>();
    const typeArgs = meta.bean.typeArgumentsText !== undefined ? `<${meta.bean.typeArgumentsText}>` : '';
    const effectiveCtorRef =
      meta.bean.interceptors.length > 0
        ? this.emitInterceptedSubclass(lines, indent, scopeVar, meta, baseCtorRef, beanMetaMap, interceptorVars)
        : baseCtorRef;

    if (meta.bean.constructInterceptors.length > 0) {
      const stepsExpr = this.emitConstructInterceptorSteps(lines, indent, scopeVar, meta, beanMetaMap, interceptorVars);
      const reflectConstructExpr = `Reflect.construct(${effectiveCtorRef}, ctorParams) as ${meta.instanceTypeText}`;
      const instantiateBody =
        slotThunks.length > 0
          ? `withInjectionContext([${slotThunks.join(', ')}], () => ${reflectConstructExpr})`
          : reflectConstructExpr;
      return `invokeAroundConstruct<${meta.instanceTypeText}>(${baseCtorRef}, [${ctorArgs.join(', ')}], ${stepsExpr}, ctorParams => ${instantiateBody})`;
    }

    const targetNewExpr =
      meta.bean.interceptors.length > 0
        ? `new ${effectiveCtorRef}(${ctorArgs.join(', ')})`
        : `new ${baseCtorRef}${typeArgs}(${ctorArgs.join(', ')})`;
    return slotThunks.length > 0
      ? `withInjectionContext([${slotThunks.join(', ')}], () => ${targetNewExpr})`
      : targetNewExpr;
  }

  /**
   * Emits interceptor resolution variables and a `return createInterceptedInterfaceProxy(...)` statement for an intercepted `@Produces()` bean.
   */
  public emitProducedInterceptorProxyReturn(
    lines: string[],
    meta: BeanSymbolNames,
    options: EmitProducedInterceptorProxyOptions
  ): void {
    const { indent, scopeVar, beanMetaMap } = options;
    const uniqueInterceptors = new Map<SymbolId, string>();
    const steps = meta.bean.interceptors.map(binding => {
      const intVar = this.resolveInterceptorVar(
        lines,
        indent,
        scopeVar,
        binding.interceptorBeanId,
        beanMetaMap,
        uniqueInterceptors
      );
      const optExpr = binding.optionsExpression ?? 'undefined';
      return `{ interceptor: ${intVar}, options: ${optExpr} }`;
    });
    lines.push(
      `${indent}return createInterceptedInterfaceProxy(instance, ${this.naming.quoteString(meta.bean.readableName)}, [${steps.join(', ')}]);`
    );
  }

  private resolveInterceptorVar(
    lines: string[],
    indent: string,
    scopeVar: string,
    interceptorBeanId: SymbolId,
    beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>,
    uniqueInterceptors: Map<SymbolId, string>
  ): string {
    const existing = uniqueInterceptors.get(interceptorBeanId);
    if (existing !== undefined) {
      return existing;
    }
    const intMeta = beanMetaMap.get(interceptorBeanId) as BeanSymbolNames;
    const varName = `interceptor${uniqueInterceptors.size}`;
    uniqueInterceptors.set(interceptorBeanId, varName);
    lines.push(`${indent}const ${varName} = ${intMeta.resolverFnName}(${scopeVar});`);
    return varName;
  }

  private emitConstructInterceptorSteps(
    lines: string[],
    indent: string,
    scopeVar: string,
    meta: BeanSymbolNames,
    beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>,
    uniqueInterceptors: Map<SymbolId, string>
  ): string {
    const steps = meta.bean.constructInterceptors.map(binding => {
      const intVar = this.resolveInterceptorVar(
        lines,
        indent,
        scopeVar,
        binding.interceptorBeanId,
        beanMetaMap,
        uniqueInterceptors
      );
      const optExpr = binding.optionsExpression ?? 'undefined';
      return `{ interceptor: ${intVar}, options: ${optExpr} }`;
    });
    return `[${steps.join(', ')}]`;
  }

  private emitInterceptedSubclass(
    lines: string[],
    indent: string,
    scopeVar: string,
    meta: BeanSymbolNames,
    baseCtorRef: string,
    beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>,
    uniqueInterceptors: Map<SymbolId, string>
  ): string {
    for (const binding of meta.bean.interceptors) {
      this.resolveInterceptorVar(lines, indent, scopeVar, binding.interceptorBeanId, beanMetaMap, uniqueInterceptors);
    }

    const methodsMap = new Map<string, Array<{ readonly interceptorVar: string; readonly optionsExpr: string }>>();
    for (const binding of meta.bean.interceptors) {
      const intVar = uniqueInterceptors.get(binding.interceptorBeanId) as string;
      let list = methodsMap.get(binding.methodName);
      if (list === undefined) {
        list = [];
        methodsMap.set(binding.methodName, list);
      }
      list.push({
        interceptorVar: intVar,
        optionsExpr: binding.optionsExpression ?? 'undefined'
      });
    }

    const subclassName = `${meta.uniqueBeanKey}$Intercepted`;
    const typeArgs = meta.bean.typeArgumentsText !== undefined ? `<${meta.bean.typeArgumentsText}>` : '';
    lines.push(`${indent}class ${subclassName} extends ${baseCtorRef}${typeArgs} {`);
    for (const [methodName, chain] of methodsMap.entries()) {
      lines.push(
        `${indent}  public override ${methodName}(...args: Parameters<${meta.instanceTypeText}['${methodName}']>): ReturnType<${meta.instanceTypeText}['${methodName}']> {`
      );
      lines.push(`${indent}    const invoke0 = (): unknown => super.${methodName}(...args);`);
      const innerToOuter = [...chain].reverse();
      for (let i = 0; i < innerToOuter.length; i++) {
        const step = innerToOuter[i];
        const prevFn = `invoke${i}`;
        const nextFn = `invoke${i + 1}`;
        lines.push(`${indent}    const ${nextFn} = (): unknown =>`);
        lines.push(`${indent}      ${step.interceptorVar}.intercept?.({`);
        lines.push(`${indent}        className: '${meta.bean.className}',`);
        lines.push(`${indent}        methodName: '${methodName}',`);
        lines.push(`${indent}        target: this,`);
        lines.push(`${indent}        args: [...args],`);
        lines.push(`${indent}        options: ${step.optionsExpr} as never,`);
        lines.push(`${indent}        proceed: ${prevFn}`);
        lines.push(`${indent}      });`);
      }
      lines.push(
        `${indent}    return invoke${innerToOuter.length}() as ReturnType<${meta.instanceTypeText}['${methodName}']>;`
      );
      lines.push(`${indent}  }`);
    }
    lines.push(`${indent}}`);
    return subclassName;
  }
}
