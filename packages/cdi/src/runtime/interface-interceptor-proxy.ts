/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MethodInterceptor } from '../types';

/**
 * Pre-resolved interceptor step passed to {@link createInterceptedInterfaceProxy} for interface-typed `@Produces()` bindings.
 */
export type InterceptedInterfaceStep = {
  /**
   * Active `MethodInterceptor` instance resolved from the owning `ContainerScope`.
   */
  readonly interceptor: MethodInterceptor<unknown>;

  /**
   * Static or decorator-supplied options forwarded to `InvocationContext.options`.
   */
  readonly options: unknown;
};

/**
 * Wraps an interface-typed `@Produces()` instance in a lightweight delegator `Proxy` that forwards non-function
 * properties directly and dispatches method calls through `chain` in outermost-to-innermost order.
 *
 * @param target - Underlying object returned by the `@Produces()` factory method.
 * @param beanName - Human-readable producer bean identifier (`'HostClass.methodName'`).
 * @param chain - Ordered interceptor steps (`chain[0]` executes outermost).
 */
/* @__NO_SIDE_EFFECTS__ */
export function createInterceptedInterfaceProxy<TargetType extends object>(
  target: TargetType,
  beanName: string,
  chain: readonly InterceptedInterfaceStep[]
): TargetType {
  return new Proxy(target, {
    get(obj: TargetType, prop: string | symbol): unknown {
      const rawValue = Reflect.get(obj, prop, obj);
      if (typeof rawValue !== 'function') {
        return rawValue;
      }
      const methodName = String(prop);
      return (...callArgs: unknown[]): unknown => {
        let nextDispatch = (): unknown => (rawValue as (...fnArgs: unknown[]) => unknown).apply(obj, callArgs);
        for (let index = chain.length - 1; index >= 0; index--) {
          const step = chain[index];
          const downstream = nextDispatch;
          nextDispatch = (): unknown =>
            (step.interceptor.intercept as NonNullable<MethodInterceptor<unknown>['intercept']>).call(
              step.interceptor,
              {
                className: beanName,
                methodName,
                target: obj,
                args: [...callArgs],
                options: step.options as never,
                proceed: downstream
              }
            );
        }
        return nextDispatch();
      };
    }
  });
}
