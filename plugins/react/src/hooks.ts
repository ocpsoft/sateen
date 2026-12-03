/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CdiContract,
  type Constructable,
  type ContainerScope,
  canonicalizeQualifier,
  type QualifierInput
} from '@sateen/cdi';
import type {
  AsyncBeanResolver,
  ReactBeanTarget,
  ReactCdiBridge,
  ReactLazyBeanTarget,
  SyncBeanResolver
} from './bridge';
import { requireReactCdiBridge } from './context';

type LazyPromiseStatus = 'pending' | 'fulfilled' | 'rejected';

type LazyPromiseRecord<BeanType> = {
  status: LazyPromiseStatus;
  readonly promise: Promise<BeanType>;
  value: BeanType | undefined;
  reason: unknown;
};

const LAZY_BEAN_CACHE = new WeakMap<object, Map<unknown, Map<string, LazyPromiseRecord<unknown>>>>();

/**
 * Accepted scope or container wrapper passed to {@link evictLazyBeanCache}.
 */
export type LazyCacheOwnerInput =
  | ContainerScope<Record<string, unknown>, Record<string, never>>
  | ReactCdiBridge
  | {
      /**
       * Optional underlying `ContainerScope` exposed by a container facade.
       */
      readonly scope?: object;
    };

function getCacheOwnerKey(scopeOrBridge: LazyCacheOwnerInput): object {
  if ('scope' in scopeOrBridge && scopeOrBridge.scope !== undefined) {
    return scopeOrBridge.scope;
  }
  return scopeOrBridge;
}

function normalizeQualifierKey(qualifier: QualifierInput | undefined): string {
  return qualifier === undefined ? '' : canonicalizeQualifier(qualifier);
}

/**
 * Evicts cached `useLazyBean` promise entries for `scopeOrContainer` (either a specific `(target, qualifier)` pair or all lazy entries for that scope when `target` is omitted), enabling React Error Boundaries to retry failed `@Lazy()` loads cleanly.
 *
 * @param scopeOrContainer - `ContainerScope`, container facade `{ scope }`, or `ReactCdiBridge` whose cache should be invalidated.
 * @param target - Optional specific resolver function, `CdiContract`, class constructor, or contract name to evict.
 * @param qualifier - Optional qualifier narrowing eviction to a single qualified binding.
 */
export function evictLazyBeanCache(
  scopeOrContainer: LazyCacheOwnerInput,
  target?: unknown,
  qualifier?: QualifierInput
): void {
  const ownerKey = getCacheOwnerKey(scopeOrContainer);
  const byTarget = LAZY_BEAN_CACHE.get(ownerKey);
  if (byTarget === undefined) {
    return;
  }
  if (target === undefined) {
    LAZY_BEAN_CACHE.delete(ownerKey);
    return;
  }
  if (qualifier === undefined) {
    byTarget.delete(target);
    return;
  }
  byTarget.get(target)?.delete(normalizeQualifierKey(qualifier));
}

/**
 * Returns the nearest active CDI `ContainerScope` from `<CdiScopeProvider>` or `<CdiChildScope>`.
 */
export function useCdiScope<
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>
>(): ContainerScope<ExternalsType, OverridesType> {
  return requireReactCdiBridge().scope as unknown as ContainerScope<ExternalsType, OverridesType>;
}

/**
 * Synchronously resolves a CDI bean from the nearest active `<CdiScopeProvider>` or `<CdiChildScope>` via a generated `(scope) => BeanType` resolver function.
 *
 * @param resolver - Code-generated synchronous bean resolver function.
 */
export function useBean<
  BeanType,
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>
>(resolver: SyncBeanResolver<BeanType, ExternalsType, OverridesType>): BeanType;

/**
 * Synchronously resolves a CDI bean or interface contract from the nearest active `<CdiScopeProvider>` or `<CdiChildScope>` via a `CdiContract<T>`, class constructor, or contract name.
 *
 * @param token - `CdiContract<T>`, class constructor, or canonical contract name.
 * @param qualifier - Optional `@Named` string or structured qualifier.
 */
export function useBean<BeanType>(
  token: CdiContract<BeanType> | Constructable<BeanType> | string,
  qualifier?: QualifierInput
): BeanType;

export function useBean<
  BeanType,
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>
>(target: ReactBeanTarget<BeanType, ExternalsType, OverridesType>, qualifier?: QualifierInput): BeanType {
  return requireReactCdiBridge().resolveSync(target, qualifier);
}

/**
 * Resolves an asynchronous `@Lazy()` CDI bean inside React `<Suspense>` via a generated `(scope) => Promise<BeanType>` resolver, caching the settled promise per `(scope, resolver)` so re-renders read synchronously without re-suspending.
 *
 * @param resolver - Code-generated asynchronous `@Lazy()` bean resolver function.
 */
export function useLazyBean<
  BeanType,
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>
>(resolver: AsyncBeanResolver<BeanType, ExternalsType, OverridesType>): BeanType;

/**
 * Resolves an asynchronous `@Lazy()` CDI bean or contract inside React `<Suspense>` via a `CdiContract<T>`, class constructor, or contract name, caching the settled promise per `(scope, token, qualifier)`.
 *
 * @param token - `CdiContract<T>`, class constructor, or canonical contract name.
 * @param qualifier - Optional `@Named` string or structured qualifier.
 */
export function useLazyBean<BeanType>(
  token: CdiContract<BeanType> | Constructable<BeanType> | string,
  qualifier?: QualifierInput
): BeanType;

export function useLazyBean<
  BeanType,
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>
>(target: ReactLazyBeanTarget<BeanType, ExternalsType, OverridesType>, qualifier?: QualifierInput): BeanType {
  const bridge = requireReactCdiBridge();
  const ownerKey = bridge.scope;
  let byTarget = LAZY_BEAN_CACHE.get(ownerKey);
  if (byTarget === undefined) {
    byTarget = new Map<unknown, Map<string, LazyPromiseRecord<unknown>>>();
    LAZY_BEAN_CACHE.set(ownerKey, byTarget);
  }

  let byQualifier = byTarget.get(target);
  if (byQualifier === undefined) {
    byQualifier = new Map<string, LazyPromiseRecord<unknown>>();
    byTarget.set(target, byQualifier);
  }

  const qualifierKey = normalizeQualifierKey(qualifier);
  let record = byQualifier.get(qualifierKey) as LazyPromiseRecord<BeanType> | undefined;

  if (record === undefined) {
    const loadPromise = bridge.resolveAsync(target, qualifier);
    const createdRecord: LazyPromiseRecord<BeanType> = {
      status: 'pending',
      promise: loadPromise,
      value: undefined,
      reason: undefined
    };
    loadPromise.then(
      resolvedValue => {
        createdRecord.status = 'fulfilled';
        createdRecord.value = resolvedValue;
      },
      (rejectedReason: unknown) => {
        createdRecord.status = 'rejected';
        createdRecord.reason = rejectedReason;
      }
    );
    byQualifier.set(qualifierKey, createdRecord as LazyPromiseRecord<unknown>);
    record = createdRecord;
  }

  if (record.status === 'fulfilled') {
    return record.value as BeanType;
  }
  if (record.status === 'rejected') {
    throw record.reason;
  }
  throw record.promise;
}
