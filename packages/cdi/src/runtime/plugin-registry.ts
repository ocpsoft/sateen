/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { getBeanMetadata } from '../decorators';
import type { ContainerScope } from '../scope';
import type { CdiInstanceCandidate, Constructable, QualifierFilter } from '../types';
import {
  formatQualifierSetKey,
  normalizeQualifierFilter,
  qualifierSetMatches,
  resolveStoredQualifiers
} from './qualifier-utils';

/**
 * Type-safe runtime plugin contract pairing a TypeScript interface or base class with its canonical CDI type name.
 *
 * Created via {@link definePluginContract}.
 *
 * @typeParam PluginType - Plugin contract interface or class type.
 */
export type PluginContract<PluginType> = {
  /**
   * Canonical CDI type name matching `Instance<PluginType>` and `readonly PluginType[]` channels.
   */
  readonly typeName: string;

  /**
   * Phantom covariance/contravariance brand preserving `PluginType` across type inference.
   */
  readonly __pluginBrand?: (plugin: PluginType) => PluginType;
};

/**
 * Defines a type-safe {@link PluginContract} token for dynamically registering and querying runtime plugins on a {@link ContainerScope}.
 *
 * @typeParam PluginType - Interface or base class implemented by runtime plugins on this channel.
 * @param typeName - Canonical TypeScript interface or parameterized type name (for example `'PaymentExtension'`).
 */
export function definePluginContract<PluginType>(typeName: string): PluginContract<PluginType> {
  return { typeName };
}

/**
 * Shared metadata overrides and teardown hook options for a dynamically registered runtime plugin.
 *
 * @typeParam PluginType - Registered plugin instance type.
 */
export type RuntimePluginCommonOptions<PluginType> = {
  /**
   * Optional human-readable plugin identifier used for deterministic tie-breaking and diagnostics.
   */
  readonly name?: string;

  /**
   * Optional `@Named` qualifier string, structured `@Qualifier` record, or array of qualifiers (overrides class-level qualifier metadata when set).
   */
  readonly qualifier?: QualifierFilter;

  /**
   * Optional `@Priority` ordering rank (higher runs/appears earlier; overrides class-level `@Priority` metadata when set).
   */
  readonly priority?: number;

  /**
   * Optional `@Primary` disambiguation flag (overrides class-level `@Primary` metadata when set).
   */
  readonly primary?: boolean;

  /**
   * Optional `@Alternative` override flag (overrides class-level `@Alternative` metadata when set).
   */
  readonly alternative?: boolean;

  /**
   * Optional teardown callback registered on the owning `ContainerScope` and executed during `scope.dispose()`.
   */
  readonly onDestroy?: (instance: PluginType) => Promise<void> | void;
};

/**
 * Zero-argument constructor signature for dynamically registered runtime plugin classes.
 *
 * @typeParam PluginType - Instantiated plugin type.
 */
export interface ZeroArgPluginConstructor<PluginType> {
  /**
   * Constructs a new `PluginType` instance with zero constructor arguments.
   */
  new (): PluginType;
}

/**
 * Descriptor passed to `scope.registerPlugin(...)` supporting zero-arg plugin classes (`useClass`),
 * synchronous/asynchronous factory functions (`factory`), or pre-instantiated plugin objects (`instance`).
 *
 * @typeParam PluginType - Registered plugin instance type.
 * @typeParam ScopeType - Owning `ContainerScope` passed to factory callbacks.
 */
export type RuntimePluginRegistration<PluginType, ScopeType> =
  | (RuntimePluginCommonOptions<PluginType> & {
      /**
       * Zero-argument plugin class constructor whose `@Named`, `@Priority`, `@Primary`, `@Alternative`,
       * `@PostConstruct`, and `@PreDestroy` decorators are honored automatically.
       */
      readonly useClass: ZeroArgPluginConstructor<PluginType>;
    })
  | (RuntimePluginCommonOptions<PluginType> & {
      /**
       * Synchronous or asynchronous factory function producing the plugin instance within the owning `ContainerScope`.
       */
      readonly factory: (scope: ScopeType) => Promise<PluginType> | PluginType;
    })
  | (RuntimePluginCommonOptions<PluginType> & {
      /**
       * Pre-constructed plugin instance bound to the owning `ContainerScope`.
       */
      readonly instance: PluginType;
    });

/**
 * Pre-compiled static element descriptor passed to {@link resolveMultiBinding} in generated `.gen.ts` resolvers.
 *
 * @typeParam BeanType - Element bean type.
 */
export type StaticMultiBindingCandidate<BeanType> = {
  /**
   * Human-readable bean name used as tie-breaker when priorities match.
   */
  readonly name: string;

  /**
   * Effective compile-time `@Priority` value.
   */
  readonly priority: number;

  /**
   * Thunk resolving the static bean instance within the active `ContainerScope`.
   */
  readonly resolve: () => BeanType;
};

/**
 * Hierarchical per-scope runtime plugin registry storing dynamically loaded plugins and merging them with parent scopes.
 */
export class ScopedPluginRegistry {
  private readonly entriesByType = new Map<string, CdiInstanceCandidate<unknown>[]>();

  public constructor(private readonly parent?: ScopedPluginRegistry) {}

  /**
   * Instantiates (if needed), runs `@PostConstruct` hooks on, registers `@PreDestroy` / `onDestroy` hooks for,
   * and indexes a runtime plugin under `contract` in this scope.
   */
  public async register<
    PluginType extends object,
    ScopeType extends Pick<ContainerScope<object, object>, 'registerDisposable'>
  >(
    contract: PluginContract<PluginType> | string,
    registration: RuntimePluginRegistration<PluginType, ScopeType>,
    scope: ScopeType
  ): Promise<PluginType> {
    const typeName = typeof contract === 'string' ? contract : contract.typeName;
    let pluginInstance: PluginType;
    if ('useClass' in registration) {
      pluginInstance = new registration.useClass();
    } else if ('factory' in registration) {
      pluginInstance = await registration.factory(scope);
    } else {
      pluginInstance = registration.instance;
    }

    const ctor = (pluginInstance as { readonly constructor: Constructable }).constructor;
    const classMeta = getBeanMetadata(ctor);

    if (classMeta !== undefined) {
      const targetRecord = pluginInstance as Record<string, () => Promise<void> | void>;
      for (const initMethod of classMeta.postConstructMethods) {
        await targetRecord[initMethod].call(pluginInstance);
      }
      for (let idx = classMeta.preDestroyMethods.length - 1; idx >= 0; idx--) {
        const destroyMethod = classMeta.preDestroyMethods[idx];
        scope.registerDisposable(() => targetRecord[destroyMethod].call(pluginInstance));
      }
    }

    if (registration.onDestroy !== undefined) {
      const onDestroy = registration.onDestroy;
      scope.registerDisposable(() => onDestroy(pluginInstance));
    }

    const pluginQualifiers =
      registration.qualifier !== undefined
        ? normalizeQualifierFilter(registration.qualifier)
        : resolveStoredQualifiers(classMeta?.qualifiers, classMeta?.qualifier);
    const candidate: CdiInstanceCandidate<PluginType> = {
      name: registration.name ?? (ctor !== Object ? ctor.name : typeName),
      qualifier: formatQualifierSetKey(pluginQualifiers),
      qualifiers: pluginQualifiers,
      ...(classMeta?.explicitDefault ? { explicitDefault: true } : {}),
      ...(classMeta?.nonbindingKeys !== undefined ? { nonbindingKeys: classMeta.nonbindingKeys } : {}),
      primary: registration.primary ?? classMeta?.primary ?? false,
      alternative: registration.alternative ?? classMeta?.alternative ?? false,
      priority: registration.priority ?? classMeta?.priority ?? 0,
      isOpenSpecialization: false,
      resolve: () => pluginInstance
    };

    let bucket = this.entriesByType.get(typeName);
    if (bucket === undefined) {
      bucket = [];
      this.entriesByType.set(typeName, bucket);
    }
    bucket.push(candidate as CdiInstanceCandidate<unknown>);
    return pluginInstance;
  }

  /**
   * Collects all dynamic plugin candidates registered for `typeName` across this scope and any ancestor scopes.
   */
  public getCandidates<PluginType>(typeName: string): readonly CdiInstanceCandidate<PluginType>[] {
    const parentCandidates = this.parent !== undefined ? this.parent.getCandidates<PluginType>(typeName) : [];
    const localCandidates = (this.entriesByType.get(typeName) ?? []) as readonly CdiInstanceCandidate<PluginType>[];
    return parentCandidates.length === 0 ? localCandidates : [...parentCandidates, ...localCandidates];
  }

  /**
   * Resolves all dynamically registered plugin instances matching `contract` (and optional `qualifier`) sorted by descending `@Priority`.
   */
  public getPlugins<PluginType>(
    contract: PluginContract<PluginType> | string,
    qualifier?: QualifierFilter
  ): readonly PluginType[] {
    const typeName = typeof contract === 'string' ? contract : contract.typeName;
    const all = this.getCandidates<PluginType>(typeName);
    const requestedQualifiers = normalizeQualifierFilter(qualifier);
    const filtered = all.filter(item =>
      qualifierSetMatches(
        resolveStoredQualifiers(item.qualifiers, item.qualifier),
        requestedQualifiers,
        item.explicitDefault === true,
        item.nonbindingKeys
      )
    );
    filtered.sort((left, right) =>
      right.priority !== left.priority ? right.priority - left.priority : left.name.localeCompare(right.name)
    );
    return filtered.map(item => item.resolve());
  }

  /**
   * Clears local plugin registrations when the owning scope is disposed.
   */
  public clear(): void {
    this.entriesByType.clear();
  }
}

/**
 * Merges static compile-time multi-binding candidates with dynamically registered runtime plugins on `scope`
 * in descending `@Priority` order (with deterministic alphabetical tie-breaking).
 *
 * @param scope - Active `ContainerScope` queried for dynamic plugins.
 * @param typeName - Canonical element interface or base class name.
 * @param staticCandidates - Pre-sorted compile-time bean descriptors.
 * @param qualifier - Optional qualifier or multi-qualifier filter.
 */
export function resolveMultiBinding<BeanType>(
  scope: Pick<ContainerScope<object, object>, 'getPluginCandidates'>,
  typeName: string,
  staticCandidates: readonly StaticMultiBindingCandidate<BeanType>[],
  qualifier?: QualifierFilter
): BeanType[] {
  const dynamicCandidates = scope.getPluginCandidates<BeanType>(typeName);
  if (dynamicCandidates.length === 0) {
    return staticCandidates.map(item => item.resolve());
  }
  const requestedQualifiers = normalizeQualifierFilter(qualifier);
  const merged: Array<{ readonly name: string; readonly priority: number; readonly resolve: () => BeanType }> = [
    ...staticCandidates
  ];
  for (const dyn of dynamicCandidates) {
    if (
      qualifierSetMatches(
        resolveStoredQualifiers(dyn.qualifiers, dyn.qualifier),
        requestedQualifiers,
        dyn.explicitDefault === true,
        dyn.nonbindingKeys
      )
    ) {
      merged.push(dyn);
    }
  }
  merged.sort((left, right) =>
    right.priority !== left.priority ? right.priority - left.priority : left.name.localeCompare(right.name)
  );
  return merged.map(item => item.resolve());
}
