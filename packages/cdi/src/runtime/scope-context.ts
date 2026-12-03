/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '../errors';
import type { Constructable } from '../types';

/**
 * Variance-free structural handle implemented by every `ContainerScope<Externals, Overrides>` instance.
 */
export interface ContextualScopeHandle {
  /**
   * Name of this scope (`'singleton'` for root scopes, or a custom scope identifier for child scopes).
   */
  readonly scopeName: string;

  /**
   * Checks whether `targetScope` is active anywhere in this scope or its ancestor chain.
   *
   * @param targetScope - Scope identifier to test.
   */
  hasScope(targetScope: string): boolean;
}

/**
 * Pluggable ambient scope stack storage contract (compatible with Node's `AsyncLocalStorage` and browser/Zone.js adapters).
 */
export interface AmbientScopeStorage {
  /**
   * Returns the ordered stack of active {@link ContextualScopeHandle} instances for the current execution context, if any.
   */
  getStore(): readonly ContextualScopeHandle[] | undefined;

  /**
   * Executes `callback` with `store` bound as the active scope stack across synchronous and asynchronous continuations.
   *
   * @param store - Active scope stack (outermost to innermost).
   * @param callback - Execution body to run within `store`.
   */
  run<ResultType>(store: readonly ContextualScopeHandle[], callback: () => ResultType): ResultType;
}

/**
 * Zero-argument constructor signature for host `AsyncLocalStorage` implementations.
 */
export interface AmbientScopeStorageConstructor {
  /**
   * Instantiates an {@link AmbientScopeStorage} store.
   */
  new (): AmbientScopeStorage;
}

/**
 * Minimal shape of Node's built-in `node:async_hooks` module used for zero-import detection.
 */
export interface BuiltinAsyncHooksModule {
  /**
   * Host `AsyncLocalStorage` constructor when available on the runtime.
   */
  readonly AsyncLocalStorage?: AmbientScopeStorageConstructor;
}

/**
 * Minimal global runtime host shape used to detect Node's built-in `AsyncLocalStorage` without static `node:*` imports.
 */
export interface AmbientGlobalHost {
  /**
   * Optional `process` object exposing `getBuiltinModule` on Node runtimes.
   */
  readonly process?: {
    /**
     * Resolves a built-in host module by specifier when supported by the runtime.
     */
    readonly getBuiltinModule?: (id: string) => BuiltinAsyncHooksModule | undefined;
  };
}

/**
 * Portable synchronous/Promise-stack {@link AmbientScopeStorage} used in browsers and runtimes without `AsyncLocalStorage`.
 */
export class LexicalScopeStorage implements AmbientScopeStorage {
  private readonly stackFrames: Array<readonly ContextualScopeHandle[]> = [];

  public getStore(): readonly ContextualScopeHandle[] | undefined {
    return this.stackFrames[this.stackFrames.length - 1];
  }

  public run<ResultType>(store: readonly ContextualScopeHandle[], callback: () => ResultType): ResultType {
    this.stackFrames.push(store);
    try {
      const result = callback();
      if (result instanceof Promise) {
        return result.finally(() => {
          this.stackFrames.pop();
        }) as ResultType;
      }
      this.stackFrames.pop();
      return result;
    } catch (error) {
      this.stackFrames.pop();
      throw error;
    }
  }
}

/**
 * Creates the default {@link AmbientScopeStorage} for the current platform, preferring `AsyncLocalStorage` when available
 * and falling back to {@link LexicalScopeStorage} in browser/edge environments with zero `node:*` imports.
 *
 * @param globalHost - Optional global runtime host object (defaults to `globalThis`).
 */
export function createDefaultAmbientScopeStorage(
  globalHost: AmbientGlobalHost = globalThis as AmbientGlobalHost
): AmbientScopeStorage {
  const AsyncLocalStorageCtor = globalHost.process?.getBuiltinModule?.('node:async_hooks')?.AsyncLocalStorage;
  if (AsyncLocalStorageCtor !== undefined) {
    return new AsyncLocalStorageCtor();
  }
  return new LexicalScopeStorage();
}

let activeAmbientStorage: AmbientScopeStorage | undefined;

function getAmbientStorage(): AmbientScopeStorage {
  if (activeAmbientStorage === undefined) {
    activeAmbientStorage = createDefaultAmbientScopeStorage();
  }
  return activeAmbientStorage;
}

/**
 * Returns the currently active {@link AmbientScopeStorage} (initializing the platform default if none has been configured yet).
 */
export function getAmbientScopeStorage(): AmbientScopeStorage {
  return getAmbientStorage();
}

/**
 * Configures a custom {@link AmbientScopeStorage} strategy (for example a Zone.js or browser task-context adapter),
 * or resets to the platform default when `undefined` is passed.
 *
 * @param storage - Custom storage implementation, or `undefined` to restore the platform default.
 * @returns The previously configured custom {@link AmbientScopeStorage} (or `undefined` when using the platform default).
 */
export function configureAmbientScopeStorage(storage?: AmbientScopeStorage): AmbientScopeStorage | undefined {
  const previous = activeAmbientStorage;
  activeAmbientStorage = storage;
  return previous;
}

/**
 * Binds `scope` as the active ambient scope during `callback`, enabling `@Singleton()` and wider-scoped
 * beans to dispatch normal-scope client proxies (`defineScope('request', { proxy: true })`) transparently.
 *
 * @param scope - Active child or root container scope.
 * @param callback - Synchronous or asynchronous callback executed inside `scope`.
 */
export function runInScope<ScopeType extends ContextualScopeHandle, ResultType>(
  scope: ScopeType,
  callback: () => ResultType
): ResultType {
  const storage = getAmbientStorage();
  const current = storage.getStore() ?? [];
  return storage.run([...current, scope], callback);
}

/**
 * Returns the innermost active ambient {@link ContextualScopeHandle}, optionally filtered to one that owns `scopeName` in its hierarchy.
 *
 * @param scopeName - Optional custom scope identifier (for example `'request'`) to match.
 */
export function getActiveScope(scopeName?: string): ContextualScopeHandle | undefined {
  const stack = getAmbientStorage().getStore();
  if (stack === undefined) {
    return undefined;
  }
  if (scopeName === undefined) {
    return stack[stack.length - 1];
  }
  for (let idx = stack.length - 1; idx >= 0; idx--) {
    const candidate = stack[idx];
    if (candidate.hasScope(scopeName)) {
      return candidate;
    }
  }
  return undefined;
}

function tryResolveActiveScope(
  scopeName: string,
  fallbackScope?: ContextualScopeHandle
): ContextualScopeHandle | undefined {
  const ambient = getActiveScope(scopeName);
  if (ambient !== undefined) {
    return ambient;
  }
  if (fallbackScope?.hasScope(scopeName)) {
    return fallbackScope;
  }
  return undefined;
}

/**
 * Resolves the active scope handle owning `scopeName` (falling back to `fallbackScope` when it already owns `scopeName`),
 * or throws `CdiDeploymentError('SCOPE_NOT_ACTIVE', ...)` when invoked outside an active scope.
 *
 * @param scopeName - Required normal scope identifier.
 * @param beanLabel - Human-readable bean name included in diagnostic messages.
 * @param fallbackScope - Optional lexical scope from the injection site.
 */
export function requireActiveScope(
  scopeName: string,
  beanLabel: string,
  fallbackScope?: ContextualScopeHandle
): ContextualScopeHandle {
  const resolved = tryResolveActiveScope(scopeName, fallbackScope);
  if (resolved !== undefined) {
    return resolved;
  }
  throw new CdiDeploymentError(
    'SCOPE_NOT_ACTIVE',
    `Normal-scoped bean '${beanLabel}' (@Scoped('${scopeName}')) cannot be accessed because no active '${scopeName}' scope is bound to the current execution context. Wrap execution in runInScope(scope, ...) or container.runScope('${scopeName}', ...).`
  );
}

/**
 * Creates a transparent JSR-365 normal-scope client proxy forwarding property accesses, method calls (preserving `this` and `#private` fields),
 * property descriptors, and `instanceof` checks to the active contextual instance for `scopeName`.
 *
 * @param scopeName - Normal scope identifier (such as `'request'`).
 * @param beanLabel - Human-readable target bean name used in `SCOPE_NOT_ACTIVE` diagnostics.
 * @param resolver - Callback resolving the underlying contextual bean instance from the active scope.
 * @param fallbackScope - Optional scope from the injection site (used when already inside `scopeName` without `runInScope`).
 * @param prototypeSource - Optional class constructor enabling `proxy instanceof Class` checks even outside an active scope.
 */
export function createNormalScopeProxy<
  BeanType extends object,
  ScopeType extends ContextualScopeHandle = ContextualScopeHandle
>(
  scopeName: string,
  beanLabel: string,
  resolver: (activeScope: ScopeType) => BeanType,
  fallbackScope?: ScopeType,
  prototypeSource?: Constructable<BeanType>
): BeanType {
  const basePrototype: object = (prototypeSource?.prototype as object | undefined) ?? Object.prototype;
  const proxyTarget = Object.create(basePrototype) as BeanType;

  const resolveContextualTarget = (): BeanType =>
    resolver(requireActiveScope(scopeName, beanLabel, fallbackScope) as ScopeType);

  return new Proxy(proxyTarget, {
    get(_target, prop): unknown {
      if (prop === 'then' && tryResolveActiveScope(scopeName, fallbackScope) === undefined) {
        return undefined;
      }
      const instance = resolveContextualTarget();
      const value = Reflect.get(instance, prop, instance);
      return typeof value === 'function' ? (value as (...args: never[]) => unknown).bind(instance) : value;
    },
    set(_target, prop, value): boolean {
      const instance = resolveContextualTarget();
      return Reflect.set(instance, prop, value, instance);
    },
    has(_target, prop): boolean {
      const instance = resolveContextualTarget();
      return Reflect.has(instance, prop);
    },
    ownKeys(_target): ArrayLike<string | symbol> {
      const instance = resolveContextualTarget();
      return Reflect.ownKeys(instance);
    },
    getOwnPropertyDescriptor(_target, prop): PropertyDescriptor | undefined {
      const instance = resolveContextualTarget();
      const desc = Reflect.getOwnPropertyDescriptor(instance, prop);
      return desc !== undefined ? { ...desc, configurable: true } : undefined;
    },
    getPrototypeOf(_target): object | null {
      const active = tryResolveActiveScope(scopeName, fallbackScope);
      if (active !== undefined) {
        return Reflect.getPrototypeOf(resolver(active as ScopeType));
      }
      return basePrototype;
    }
  });
}
