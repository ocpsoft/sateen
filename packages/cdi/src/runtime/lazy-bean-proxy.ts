/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Optional behavior settings accepted by {@link createLazyBeanProxy}.
 */
export type CreateLazyBeanProxyOptions = {
  /**
   * When `true`, memoizes the first `loader()` promise on this proxy instance so repeated method calls
   * target the same `@Dependent()` bean instance for this injection point.
   */
  readonly memoize?: boolean;
};

/**
 * Creates a lightweight, non-thenable client proxy for a 100%-async CDI bean contract that defers loading
 * via `loader` until an async method is invoked.
 *
 * When `methodNames` is provided, creates a plain object defining one forwarding method per contract method
 * (avoiding JavaScript `Proxy` overhead and ensuring `.then` is never defined so `Promise` assimilation never
 * unwraps the proxy). When `methodNames` is omitted, creates a non-thenable `Proxy` forwarding string method
 * lookups to `(await loader())[prop](...args)` while returning `undefined` for `'then'`, `'catch'`, `'finally'`,
 * and symbol keys.
 *
 * @typeParam ContractType - Injected 100%-async contract interface or class type.
 * @param loader - Asynchronous thunk resolving the target bean instance from its owning scope.
 * @param methodNames - Optional statically validated list of public async method names on `ContractType`.
 * @param options - Optional proxy behavior modifiers (`{ memoize: true }` for `@Dependent()` injection points).
 */
/* @__NO_SIDE_EFFECTS__ */
export function createLazyBeanProxy<ContractType>(
  loader: () => Promise<ContractType>,
  methodNames?: readonly string[],
  options?: CreateLazyBeanProxyOptions
): ContractType {
  let memoizedPromise: Promise<ContractType> | undefined;
  const resolveTarget =
    options?.memoize === true ? (): Promise<ContractType> => (memoizedPromise ??= loader()) : loader;

  if (methodNames !== undefined) {
    const stub: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    for (const methodName of methodNames) {
      stub[methodName] = (...args: unknown[]): Promise<unknown> =>
        resolveTarget().then(target =>
          (
            Reflect.get(target as object, methodName, target as object) as (...callArgs: unknown[]) => Promise<unknown>
          ).apply(target, args)
        );
    }
    return stub as unknown as ContractType;
  }

  return new Proxy({} as object, {
    get(_target, prop): unknown {
      if (typeof prop !== 'string' || prop === 'then' || prop === 'catch' || prop === 'finally') {
        return undefined;
      }
      return (...args: unknown[]): Promise<unknown> =>
        resolveTarget().then(instance =>
          (
            Reflect.get(instance as object, prop, instance as object) as (...callArgs: unknown[]) => Promise<unknown>
          ).apply(instance, args)
        );
    }
  }) as unknown as ContractType;
}
