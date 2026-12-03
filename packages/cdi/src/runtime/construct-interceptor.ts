/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ConcreteConstructor, MethodInterceptor } from '../types';

/**
 * Pre-resolved constructor interceptor step passed to {@link invokeAroundConstruct}.
 */
export type ConstructInterceptorStep = {
  /**
   * Active {@link MethodInterceptor} instance implementing {@link MethodInterceptor.aroundConstruct}.
   */
  readonly interceptor: MethodInterceptor<unknown>;

  /**
   * Static or decorator-supplied options forwarded to `ConstructInvocationContext.options`.
   */
  readonly options?: unknown;
};

/**
 * Executes an outermost-to-innermost Jakarta Interceptors 1.2 `@AroundConstruct` chain around `instantiate`.
 *
 * All interceptors in `chain` share a single `contextData` state record and a mutable `parameters` array:
 * - Mutating `context.parameters` before calling `context.proceed()` alters the arguments forwarded to `instantiate(parameters)`.
 * - Returning a value other than `undefined` from `aroundConstruct` substitutes or wraps the constructed instance;
 *   returning `undefined` after calling `context.proceed()` preserves the instance produced by `proceed()`.
 *
 * @param targetConstructor - Declared target bean constructor exposed on `ConstructInvocationContext.targetConstructor`.
 * @param initialParameters - Initial resolved constructor dependency arguments.
 * @param chain - Ordered constructor interceptor steps (`chain[0]` executes outermost).
 * @param instantiate - Innermost factory invoking `new` with the (potentially mutated) `parameters` list.
 */
/* @__NO_SIDE_EFFECTS__ */
export function invokeAroundConstruct<InstanceType extends object>(
  targetConstructor: ConcreteConstructor,
  initialParameters: readonly unknown[],
  chain: readonly ConstructInterceptorStep[],
  instantiate: (parameters: readonly unknown[]) => InstanceType
): InstanceType {
  const parameters: unknown[] = [...initialParameters];
  const contextData: Record<string, unknown> = {};
  let constructed: InstanceType | undefined;

  let nextDispatch = (): unknown => {
    constructed = instantiate(parameters);
    return constructed;
  };

  for (let index = chain.length - 1; index >= 0; index--) {
    const step = chain[index];
    const downstream = nextDispatch;
    nextDispatch = (): unknown => {
      const hook = step.interceptor.aroundConstruct as NonNullable<MethodInterceptor<unknown>['aroundConstruct']>;
      const result = hook.call(step.interceptor, {
        targetConstructor,
        parameters,
        options: step.options as never,
        contextData,
        proceed: downstream
      });
      if (result !== undefined) {
        constructed = result as InstanceType;
      }
      return constructed;
    };
  }

  return nextDispatch() as InstanceType;
}
