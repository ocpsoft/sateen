/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { DestroyRef, InjectionToken, inject, type Signal, signal } from '@angular/core';
import { type AsyncProvider, CdiDeploymentError } from '@sateen/cdi';
import {
  type AngularContractOptions,
  assertNotErasedGenericToken,
  assertValidAngularContractName,
  CDI_CONTAINER_BRIDGE,
  type CdiAbstractToken,
  type CdiLookupToken
} from './tokens';

/**
 * Angular `InjectionToken` resolving to a CDI `AsyncProvider<InstanceType>` (`() => Promise<InstanceType>`).
 */
export type AsyncContractToken<InstanceType> = InjectionToken<AsyncProvider<InstanceType>>;

/**
 * Qualifier string or options object accepted by {@link injectLazy}.
 */
export type InjectLazyQualifierInput =
  | string
  | {
      /**
       * Optional `@Named` or structured qualifier override.
       */
      readonly qualifier?: string;
    };

/**
 * Options accepted by {@link injectLazySignal}.
 */
export type InjectLazySignalOptions = {
  /**
   * When `true`, starts loading the `@Lazy()` bean immediately upon injection so templates re-render automatically when settled.
   */
  readonly immediate?: boolean;

  /**
   * Optional `@Named` qualifier override.
   */
  readonly qualifier?: string;
};

/**
 * Reactive Angular `Signal<InstanceType | undefined>` handle returned by {@link injectLazySignal} for both Zone.js and Zoneless Angular apps.
 */
export type LazyBeanSignal<InstanceType> = Signal<InstanceType | undefined> & {
  /**
   * Read-only signal holding the resolved bean instance (`undefined` until settled).
   */
  readonly value: Signal<InstanceType | undefined>;

  /**
   * Read-only signal indicating whether an asynchronous resolution is currently in flight.
   */
  readonly loading: Signal<boolean>;

  /**
   * Read-only signal holding the last rejection error (`undefined` when idle or succeeded).
   */
  readonly error: Signal<unknown>;

  /**
   * Triggers (or deduplicates) asynchronous resolution of the `@Lazy()` bean and resolves with the settled instance.
   */
  load(): Promise<InstanceType>;
};

/**
 * Captures the active {@link CDI_CONTAINER_BRIDGE} inside an Angular injection context (constructor or class field initializer) and returns a zero-boilerplate `AsyncProvider<InstanceType>` (`() => Promise<InstanceType>`) for `@Lazy()` code-split beans and contracts.
 *
 * @param contractOrCtor - Pure or generic CDI interface token (`ReportExporter<Order>`), `CdiContract`, `abstract class`, `@Lazy()` class constructor, `InjectionToken`, or string contract name.
 * @param qualifier - Optional `@Named` qualifier override.
 */
export function injectLazy<InstanceType>(
  contractOrCtor: CdiAbstractToken<InstanceType>,
  qualifier?: InjectLazyQualifierInput
): AsyncProvider<InstanceType>;
/**
 * Captures the active {@link CDI_CONTAINER_BRIDGE} inside an Angular injection context and returns an `AsyncProvider<InstanceType>` for a standard `CdiLookupToken`.
 *
 * @param contractOrCtor - `CdiContract`, `abstract class`, `@Lazy()` class constructor, `InjectionToken`, or string contract name.
 * @param qualifier - Optional `@Named` qualifier string or `{ qualifier }` options object.
 */
export function injectLazy<InstanceType>(
  contractOrCtor: CdiLookupToken<InstanceType>,
  qualifier?: InjectLazyQualifierInput
): AsyncProvider<InstanceType>;
/**
 * Captures the active {@link CDI_CONTAINER_BRIDGE} inside an Angular injection context using an explicit type argument (`injectLazy<ReportExporter<Order>>()`).
 *
 * @param args - Optional `@Named` qualifier string or `{ qualifier }` options object when `InstanceType` is provided explicitly.
 */
export function injectLazy<InstanceType = never>(
  ...args: [InstanceType] extends [never] ? [missingTypeArgument: never] : [qualifier?: InjectLazyQualifierInput]
): AsyncProvider<InstanceType>;
export function injectLazy<InstanceType>(
  contractOrCtor?: CdiLookupToken<InstanceType> | InjectLazyQualifierInput,
  qualifier?: InjectLazyQualifierInput
): AsyncProvider<InstanceType> {
  assertNotErasedGenericToken(contractOrCtor);
  const bridge = inject(CDI_CONTAINER_BRIDGE);
  const resolvedQualifier = typeof qualifier === 'string' ? qualifier : qualifier?.qualifier;
  return () => bridge.getAsync(contractOrCtor as CdiLookupToken<InstanceType>, resolvedQualifier);
}

/**
 * Captures the active {@link CDI_CONTAINER_BRIDGE} inside an Angular injection context and returns a Signal-native
 * {@link LazyBeanSignal} driving reactive template updates in both Zone.js and Angular 20+ Zoneless (`provideZonelessChangeDetection()`) apps.
 *
 * @param contractOrCtor - Pure or generic CDI interface token (`ReportExporter<Invoice>`), `CdiContract`, `abstract class`, `@Lazy()` class constructor, `InjectionToken`, or string contract name.
 * @param options - Optional `{ immediate?: boolean; qualifier?: string }` configuration.
 */
export function injectLazySignal<InstanceType>(
  contractOrCtor: CdiAbstractToken<InstanceType>,
  options?: InjectLazySignalOptions
): LazyBeanSignal<InstanceType>;
/**
 * Captures the active {@link CDI_CONTAINER_BRIDGE} inside an Angular injection context and returns a {@link LazyBeanSignal} for a standard `CdiLookupToken`.
 *
 * @param contractOrCtor - `CdiContract`, `abstract class`, `@Lazy()` class constructor, `InjectionToken`, or string contract name.
 * @param options - Optional `{ immediate?: boolean; qualifier?: string }` configuration.
 */
export function injectLazySignal<InstanceType>(
  contractOrCtor: CdiLookupToken<InstanceType>,
  options?: InjectLazySignalOptions
): LazyBeanSignal<InstanceType>;
/**
 * Captures the active {@link CDI_CONTAINER_BRIDGE} inside an Angular injection context using an explicit type argument (`injectLazySignal<ReportExporter<Invoice>>(options)`).
 *
 * @param args - Optional {@link InjectLazySignalOptions} when `InstanceType` is provided explicitly.
 */
export function injectLazySignal<InstanceType = never>(
  ...args: [InstanceType] extends [never] ? [missingTypeArgument: never] : [options?: InjectLazySignalOptions]
): LazyBeanSignal<InstanceType>;
export function injectLazySignal<InstanceType>(
  contractOrCtor?: CdiLookupToken<InstanceType> | InjectLazySignalOptions,
  options?: InjectLazySignalOptions
): LazyBeanSignal<InstanceType> {
  assertNotErasedGenericToken(contractOrCtor);
  const bridge = inject(CDI_CONTAINER_BRIDGE);
  const valueState = signal<InstanceType | undefined>(undefined);
  const loadingState = signal<boolean>(false);
  const errorState = signal<unknown>(undefined);

  let destroyed = false;
  let inFlight: Promise<InstanceType> | undefined;

  inject(DestroyRef).onDestroy(() => {
    destroyed = true;
  });

  const load = (): Promise<InstanceType> => {
    const existing = valueState();
    if (existing !== undefined) {
      return Promise.resolve(existing);
    }
    if (inFlight !== undefined) {
      return inFlight;
    }
    loadingState.set(true);
    errorState.set(undefined);

    const request = bridge.getAsync(contractOrCtor as CdiLookupToken<InstanceType>, options?.qualifier).then(
      resolved => {
        inFlight = undefined;
        if (!destroyed) {
          valueState.set(resolved);
          loadingState.set(false);
        }
        return resolved;
      },
      err => {
        inFlight = undefined;
        if (!destroyed) {
          errorState.set(err);
          loadingState.set(false);
        }
        throw err;
      }
    );
    inFlight = request;
    return request;
  };

  if (options?.immediate === true) {
    load().catch(() => undefined);
  }

  const readonlyValue = valueState.asReadonly();
  return Object.assign(readonlyValue, {
    value: readonlyValue,
    loading: loadingState.asReadonly(),
    error: errorState.asReadonly(),
    load
  });
}

/**
 * Creates a tree-shakable Angular `InjectionToken<AsyncProvider<ContractType>>` for `@Lazy()` plain TypeScript interfaces or code-split beans that resolve asynchronously via {@link CDI_CONTAINER_BRIDGE}.
 *
 * @param name - Exported TypeScript interface or `@Lazy()` bean identifier.
 * @param options - Optional `@Named` qualifier and `optional` resolution settings.
 */
/* @__NO_SIDE_EFFECTS__ */
export function defineAsyncContract<ContractType>(
  name: string,
  options?: AngularContractOptions
): AsyncContractToken<ContractType> {
  const trimmed = assertValidAngularContractName(name);
  return new InjectionToken<AsyncProvider<ContractType>>(`@sateen/plugin-angular:async:${trimmed}`, {
    providedIn: 'root',
    factory: () => {
      if (options?.optional === true) {
        const bridge = inject(CDI_CONTAINER_BRIDGE, { optional: true });
        if (bridge === null || !bridge.hasByName(trimmed, options.qualifier)) {
          return null as unknown as AsyncProvider<ContractType>;
        }
        return () => bridge.getByNameAsync<ContractType>(trimmed, options.qualifier);
      }
      return injectLazy<ContractType>(trimmed, options?.qualifier);
    }
  });
}

/**
 * Creates a tree-shakable Angular `InjectionToken<ContractType>` resolving a non-thenable lazy client proxy backed by
 * {@link CDI_CONTAINER_BRIDGE} without retaining a static value import of the target bean implementation.
 *
 * @param name - Exported TypeScript interface, abstract class, or concrete bean identifier.
 * @param options - Optional `@Named` qualifier and `optional` resolution settings.
 */
/* @__NO_SIDE_EFFECTS__ */
export function defineLazyContract<ContractType>(
  name: string,
  options?: AngularContractOptions
): InjectionToken<ContractType> {
  const trimmed = assertValidAngularContractName(name);
  return new InjectionToken<ContractType>(`@sateen/plugin-angular:lazy:${trimmed}`, {
    providedIn: 'root',
    factory: () => {
      const bridge = inject(CDI_CONTAINER_BRIDGE, { optional: true });
      if (bridge === null) {
        if (options?.optional === true) {
          return null as unknown as ContractType;
        }
        throw new CdiDeploymentError(
          'CONFIGURATION_ERROR',
          `Cannot resolve lazy Angular contract '${trimmed}': no @sateen/plugin-angular provider (provide<Prefix>Cdi or provideTestDeployment) is registered in the active EnvironmentInjector.`
        );
      }
      if (options?.optional === true && !bridge.hasByName(trimmed, options.qualifier)) {
        return null as unknown as ContractType;
      }
      return bridge.getLazyProxyByName<ContractType>(trimmed, options?.qualifier);
    }
  });
}
