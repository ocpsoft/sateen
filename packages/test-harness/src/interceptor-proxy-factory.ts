/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type ClassInterceptorMetadata,
  type ConcreteConstructor,
  type ConstructInterceptorStep,
  type ContainerScope,
  createInterceptedInterfaceProxy,
  getBeanMetadata,
  type InterceptedInterfaceStep,
  type MethodInterceptor
} from '@sateen/cdi';
import type { ResolvedBeanNode, ResolvedProducerBinding, SymbolId } from '@sateen/cdi/codegen';

/**
 * Behavioral contract for synthesizing dynamic intercepted bean subclasses and interface proxies in memory.
 */
export interface InterceptorSubclassFactory {
  /**
   * Builds a subclass of `BaseCtor` overriding intercepted methods with their ordered `MethodInterceptor` dispatch chains.
   */
  buildInterceptedSubclass(
    BaseCtor: ConcreteConstructor,
    bean: ResolvedBeanNode,
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>,
    ctorByBaseSymbolId: ReadonlyMap<SymbolId, ConcreteConstructor>,
    resolveInterceptorBean: (
      interceptorBeanId: SymbolId,
      activeScope: ContainerScope<Record<string, unknown>, Record<string, never>>
    ) => MethodInterceptor<unknown>
  ): ConcreteConstructor;

  /**
   * Builds the ordered `@AroundConstruct` step chain for `bean` reading runtime class/stereotype interceptor options from `BaseCtor`.
   */
  buildConstructInterceptorSteps(
    BaseCtor: ConcreteConstructor,
    bean: ResolvedBeanNode,
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>,
    ctorByBaseSymbolId: ReadonlyMap<SymbolId, ConcreteConstructor>,
    resolveInterceptorBean: (
      interceptorBeanId: SymbolId,
      activeScope: ContainerScope<Record<string, unknown>, Record<string, never>>
    ) => MethodInterceptor<unknown>
  ): readonly ConstructInterceptorStep[];

  /**
   * Wraps an interface-typed `@Produces()` return value in an intercepted delegator `Proxy`.
   */
  wrapProducedInterfaceInstance(
    produced: object,
    bean: ResolvedBeanNode,
    HostCtor: ConcreteConstructor,
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>,
    ctorByBaseSymbolId: ReadonlyMap<SymbolId, ConcreteConstructor>,
    resolveInterceptorBean: (
      interceptorBeanId: SymbolId,
      activeScope: ContainerScope<Record<string, unknown>, Record<string, never>>
    ) => MethodInterceptor<unknown>
  ): object;
}

/**
 * Default {@link InterceptorSubclassFactory} reading runtime decorator metadata across the prototype chain.
 */
export class RuntimeInterceptorSubclassFactory implements InterceptorSubclassFactory {
  public buildInterceptedSubclass(
    BaseCtor: ConcreteConstructor,
    bean: ResolvedBeanNode,
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>,
    ctorByBaseSymbolId: ReadonlyMap<SymbolId, ConcreteConstructor>,
    resolveInterceptorBean: (
      interceptorBeanId: SymbolId,
      activeScope: ContainerScope<Record<string, unknown>, Record<string, never>>
    ) => MethodInterceptor<unknown>
  ): ConcreteConstructor {
    const protoChain = this.collectPrototypeChain(BaseCtor);
    const runtimeClassInterceptors = this.collectRuntimeClassInterceptors(protoChain);
    const runtimeMethodInterceptors = protoChain.flatMap((ctor, protoIdx) => {
      const entries = getBeanMetadata(ctor)?.interceptors ?? [];
      return entries.filter(
        entry => !protoChain.slice(protoIdx + 1).some(derived => Object.hasOwn(derived.prototype, entry.methodName))
      );
    });
    const usedClassIndicesByMethod = new Map<string, Set<number>>();
    const methodCursors = new Map<string, number>();

    const chainsByMethod = new Map<
      string,
      Array<{ readonly interceptor: MethodInterceptor<unknown>; readonly options: unknown }>
    >();

    for (const binding of bean.interceptors) {
      const interceptorInstance = resolveInterceptorBean(binding.interceptorBeanId, scope);
      const interceptorCtor = ctorByBaseSymbolId.get(binding.interceptorBeanId);
      let options: unknown;

      if (binding.bindingSource === 'method') {
        const cursor = methodCursors.get(binding.methodName) ?? 0;
        const matchingForMethod = runtimeMethodInterceptors.filter(i => i.methodName === binding.methodName);
        options = matchingForMethod[cursor]?.options;
        methodCursors.set(binding.methodName, cursor + 1);
      } else {
        let usedSet = usedClassIndicesByMethod.get(binding.methodName);
        if (usedSet === undefined) {
          usedSet = new Set<number>();
          usedClassIndicesByMethod.set(binding.methodName, usedSet);
        }
        options = this.matchInterceptorOptions(runtimeClassInterceptors, usedSet, interceptorCtor);
      }

      let list = chainsByMethod.get(binding.methodName);
      if (list === undefined) {
        list = [];
        chainsByMethod.set(binding.methodName, list);
      }
      list.push({
        interceptor: interceptorInstance,
        options
      });
    }

    const Subclass = class extends (BaseCtor as unknown as new (...ctorArgs: unknown[]) => object) {};
    for (const [methodName, chain] of chainsByMethod.entries()) {
      const originalFn = (BaseCtor.prototype as Record<string, (...fnArgs: unknown[]) => unknown>)[methodName];
      Object.defineProperty(Subclass.prototype, methodName, {
        configurable: true,
        writable: true,
        value(this: object, ...callArgs: unknown[]): unknown {
          let nextDispatch = (): unknown => originalFn.apply(this, callArgs);
          for (let index = chain.length - 1; index >= 0; index--) {
            const step = chain[index];
            const downstream = nextDispatch;
            nextDispatch = (): unknown =>
              (step.interceptor.intercept as NonNullable<MethodInterceptor<unknown>['intercept']>).call(
                step.interceptor,
                {
                  className: bean.className,
                  methodName,
                  target: this,
                  args: [...callArgs],
                  options: step.options as never,
                  proceed: downstream
                }
              );
          }
          return nextDispatch();
        }
      });
    }

    return Subclass as unknown as ConcreteConstructor;
  }

  public buildConstructInterceptorSteps(
    BaseCtor: ConcreteConstructor,
    bean: ResolvedBeanNode,
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>,
    ctorByBaseSymbolId: ReadonlyMap<SymbolId, ConcreteConstructor>,
    resolveInterceptorBean: (
      interceptorBeanId: SymbolId,
      activeScope: ContainerScope<Record<string, unknown>, Record<string, never>>
    ) => MethodInterceptor<unknown>
  ): readonly ConstructInterceptorStep[] {
    const protoChain = this.collectPrototypeChain(BaseCtor);
    const runtimeClassInterceptors = this.collectRuntimeClassInterceptors(protoChain);
    const usedSet = new Set<number>();
    return bean.constructInterceptors.map(binding => ({
      interceptor: resolveInterceptorBean(binding.interceptorBeanId, scope),
      options: this.matchInterceptorOptions(
        runtimeClassInterceptors,
        usedSet,
        ctorByBaseSymbolId.get(binding.interceptorBeanId)
      )
    }));
  }

  private collectRuntimeClassInterceptors(
    protoChain: readonly ConcreteConstructor[]
  ): readonly ClassInterceptorMetadata[] {
    return protoChain.flatMap(ctor => getBeanMetadata(ctor)?.classInterceptors ?? []);
  }

  public wrapProducedInterfaceInstance(
    produced: object,
    bean: ResolvedBeanNode,
    HostCtor: ConcreteConstructor,
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>,
    ctorByBaseSymbolId: ReadonlyMap<SymbolId, ConcreteConstructor>,
    resolveInterceptorBean: (
      interceptorBeanId: SymbolId,
      activeScope: ContainerScope<Record<string, unknown>, Record<string, never>>
    ) => MethodInterceptor<unknown>
  ): object {
    const memberName = (bean.producer as ResolvedProducerBinding).memberName;
    const protoChain = this.collectPrototypeChain(HostCtor);
    const runtimeEntries = protoChain
      .flatMap(ctor => getBeanMetadata(ctor)?.interceptors ?? [])
      .filter(entry => entry.methodName === memberName);
    const usedSet = new Set<number>();
    const steps: InterceptedInterfaceStep[] = bean.interceptors.map(binding => ({
      interceptor: resolveInterceptorBean(binding.interceptorBeanId, scope),
      options: this.matchInterceptorOptions(runtimeEntries, usedSet, ctorByBaseSymbolId.get(binding.interceptorBeanId))
    }));
    return createInterceptedInterfaceProxy(produced, bean.readableName, steps);
  }

  private collectPrototypeChain(BaseCtor: ConcreteConstructor): readonly ConcreteConstructor[] {
    const protoChain: ConcreteConstructor[] = [];
    let cursorCtor: unknown = BaseCtor;
    while (typeof cursorCtor === 'function' && cursorCtor !== Function.prototype) {
      protoChain.unshift(cursorCtor as ConcreteConstructor);
      cursorCtor = Object.getPrototypeOf(cursorCtor);
    }
    return protoChain;
  }

  private matchInterceptorOptions(
    entries: readonly { readonly interceptor: unknown; readonly options: unknown }[],
    usedSet: Set<number>,
    interceptorCtor: unknown
  ): unknown {
    const matchIdx = entries.findIndex((entry, idx) => !usedSet.has(idx) && entry.interceptor === interceptorCtor);
    if (matchIdx === -1) {
      return undefined;
    }
    usedSet.add(matchIdx);
    return entries[matchIdx].options;
  }
}
