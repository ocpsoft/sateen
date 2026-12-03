/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ContainerScope } from '../scope';
import type { Constructable, EventEmitter, EventMetadata, InjectionPoint, QualifierInput } from '../types';
import { type CdiContract, readContractMetadata } from './contract-token';
import {
  ANY_QUALIFIER,
  buildEventEmitterChannelKeys,
  canonicalizeQualifier,
  resolveStoredQualifiers
} from './qualifier-utils';

/**
 * Registration options for observer callbacks on {@link ContainerScope.registerObserver}.
 */
export interface ObserverRegistrationOptions {
  /**
   * When `true`, invokes the listener exclusively during `fireAsync` and skips it during synchronous `fire`.
   */
  readonly asyncOnly?: boolean;
}

/**
 * Optional metadata and subtype hierarchy configuration accepted by {@link ContainerScope.getEventEmitter}.
 */
export type EventEmitterOptions = {
  /**
   * Static {@link InjectionPoint} metadata of the {@link EventEmitter} injection site exposed via {@link EventMetadata.injectionPoint}.
   */
  readonly injectionPoint?: InjectionPoint;

  /**
   * Optional compile-time subtype-to-supertypes map enabling `EventEmitter.select(...)` to notify erased intermediate interfaces.
   */
  readonly subtypeSupertypes?: Readonly<Record<string, readonly string[]>>;
};

/**
 * Configuration options for {@link HierarchicalScopedEventBus}.
 */
export type ScopedEventBusOptions = {
  /**
   * When `true`, `fireAsync` invokes both `@ObservesAsync()` and synchronous `@Observes()` listeners.
   * Defaults to `false` (strict JSR-365 §10.2 observer isolation where `fire` invokes only `@Observes` and `fireAsync` invokes only `@ObservesAsync`).
   */
  readonly combinedAsyncDispatch?: boolean;
};

type RegisteredObserver = {
  readonly priority: number;
  readonly asyncOnly: boolean;
  readonly listener: (
    event: unknown,
    firingScope: ContainerScope<object, object>,
    metadata: EventMetadata
  ) => Promise<void> | void;
};

function splitChannelQualifiers(qualSegment: string): readonly string[] {
  const parts: string[] = [];
  let start = 0;
  let inQuotes = false;
  for (let idx = 0; idx < qualSegment.length; idx++) {
    const ch = qualSegment[idx];
    if (inQuotes) {
      if (ch === '\\') {
        idx += 1;
      } else if (ch === '"') {
        inQuotes = false;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === '&') {
      parts.push(qualSegment.slice(start, idx));
      start = idx + 1;
    }
  }
  parts.push(qualSegment.slice(start));
  return parts;
}

function parseEmitterChannelKeys(keys: readonly string[]): {
  readonly typeNames: readonly string[];
  readonly activeQualifiers: readonly string[];
} {
  const typeSet = new Set<string>();
  for (const key of keys) {
    const atIdx = key.indexOf('@');
    typeSet.add(atIdx === -1 ? key : key.slice(0, atIdx));
  }
  const firstKey = keys[0];
  const firstAt = firstKey.indexOf('@');
  const activeQualifiers = firstAt === -1 ? [] : splitChannelQualifiers(firstKey.slice(firstAt + 1));
  return {
    typeNames: [...typeSet],
    activeQualifiers
  };
}

/**
 * Hierarchical typed observer registry and event dispatcher attached to a {@link ContainerScope}.
 */
export interface ScopedObserverRegistry {
  /**
   * Registers an observer listener on `eventKey` ordered by descending `priority`.
   *
   * @param eventKey - Canonical event channel key.
   * @param listener - Observer callback receiving `(event, firingScope, metadata)`.
   * @param priority - Observer priority (higher runs earlier; defaults to `0`).
   * @param options - Optional async-only registration options.
   */
  register<PayloadType, ExternalsType extends object, OverridesType extends object>(
    eventKey: string,
    listener: (
      event: PayloadType,
      firingScope: ContainerScope<ExternalsType, OverridesType>,
      metadata: EventMetadata
    ) => Promise<void> | void,
    priority?: number,
    options?: ObserverRegistrationOptions
  ): void;

  /**
   * Creates a typed {@link EventEmitter} dispatching across this scope and any ancestor scopes.
   *
   * @param eventKeys - Single canonical channel key or array of polymorphic/qualified channel keys.
   * @param firingScope - Active {@link ContainerScope} bound to emitted events.
   * @param options - Optional `InjectionPoint` metadata and subtype hierarchy table.
   */
  createEmitter<PayloadType>(
    eventKeys: string | readonly string[],
    firingScope: ContainerScope<object, object>,
    options?: EventEmitterOptions
  ): EventEmitter<PayloadType>;
}

/**
 * Priority-sorted hierarchical observer bus supporting JSR-365 sync/async isolation, `AggregateError` aggregation,
 * `EventMetadata` delivery, and dynamic `.select(...)` subtype/qualifier narrowing.
 */
export class HierarchicalScopedEventBus implements ScopedObserverRegistry {
  private readonly observers = new Map<string, RegisteredObserver[]>();
  private readonly combinedAsyncDispatch: boolean;

  /**
   * Creates a scoped event bus optionally delegating upward to `parentBus`.
   *
   * @param parentBus - Optional parent scope event bus whose observers participate in priority-sorted dispatch.
   * @param options - Optional dispatch behavior configuration.
   */
  public constructor(
    private readonly parentBus?: HierarchicalScopedEventBus,
    options?: ScopedEventBusOptions
  ) {
    this.combinedAsyncDispatch = options?.combinedAsyncDispatch ?? parentBus?.combinedAsyncDispatch ?? false;
  }

  /**
   * Registers an observer callback on `eventKey` sorted by descending `priority`.
   *
   * @param eventKey - Canonical event channel key.
   * @param listener - Observer callback invoked with `(event, firingScope, metadata)`.
   * @param priority - Numeric observer priority (defaults to `0`).
   * @param options - Optional registration flags (`asyncOnly`).
   */
  public register<PayloadType, ExternalsType extends object, OverridesType extends object>(
    eventKey: string,
    listener: (
      event: PayloadType,
      firingScope: ContainerScope<ExternalsType, OverridesType>,
      metadata: EventMetadata
    ) => Promise<void> | void,
    priority = 0,
    options?: ObserverRegistrationOptions
  ): void {
    let bucket = this.observers.get(eventKey);
    if (bucket === undefined) {
      bucket = [];
      this.observers.set(eventKey, bucket);
    }
    bucket.push({
      priority,
      asyncOnly: options?.asyncOnly ?? false,
      listener: listener as (
        event: unknown,
        firingScope: ContainerScope<object, object>,
        metadata: EventMetadata
      ) => Promise<void> | void
    });
    bucket.sort((left, right) => right.priority - left.priority);
  }

  /**
   * Creates a typed {@link EventEmitter} bound to `firingScope` and `eventKeys`.
   *
   * @param eventKeys - Single canonical channel key or ordered list of polymorphic/qualified channel keys.
   * @param firingScope - Owning {@link ContainerScope} passed to notified observers.
   * @param options - Optional `InjectionPoint` and subtype hierarchy metadata.
   */
  public createEmitter<PayloadType>(
    eventKeys: string | readonly string[],
    firingScope: ContainerScope<object, object>,
    options?: EventEmitterOptions
  ): EventEmitter<PayloadType> {
    const keys: readonly string[] = typeof eventKeys === 'string' ? [eventKeys] : eventKeys;
    const { typeNames, activeQualifiers } = parseEmitterChannelKeys(keys);
    return this.buildEmitter<PayloadType>(typeNames, activeQualifiers, keys[0], keys, firingScope, options);
  }

  private buildEmitter<PayloadType>(
    typeNames: readonly string[],
    activeQualifiers: readonly string[],
    primaryKey: string,
    channelKeys: readonly string[],
    firingScope: ContainerScope<object, object>,
    options?: EventEmitterOptions
  ): EventEmitter<PayloadType> {
    const metadata: EventMetadata =
      options?.injectionPoint !== undefined
        ? { channel: primaryKey, qualifiers: activeQualifiers, injectionPoint: options.injectionPoint }
        : { channel: primaryKey, qualifiers: activeQualifiers };

    return {
      fire: (event: PayloadType): void => {
        for (const entry of this.collectObservers(channelKeys)) {
          if (!entry.asyncOnly) {
            entry.listener(event, firingScope, metadata);
          }
        }
      },
      fireAsync: async (event: PayloadType): Promise<void> => {
        const errors: unknown[] = [];
        for (const entry of this.collectObservers(channelKeys)) {
          if (entry.asyncOnly || this.combinedAsyncDispatch) {
            try {
              await entry.listener(event, firingScope, metadata);
            } catch (err) {
              errors.push(err);
            }
          }
        }
        if (errors.length > 0) {
          throw new AggregateError(errors, `${errors.length} async event observer(s) failed.`);
        }
      },
      select: (<SubPayload extends PayloadType = PayloadType>(
        ...qualifiersOrContract: readonly (QualifierInput | Constructable<SubPayload> | CdiContract<SubPayload>)[]
      ): EventEmitter<SubPayload> => {
        const nextTypeSet = new Set<string>();
        const addedQualifiers: string[] = [];
        const subtypeMap = options?.subtypeSupertypes;

        const pushSubtypeName = (name: string): void => {
          nextTypeSet.add(name);
          const mapped = subtypeMap?.[name];
          if (mapped !== undefined) {
            for (const sup of mapped) {
              nextTypeSet.add(sup);
            }
          }
        };

        for (const item of qualifiersOrContract) {
          if (typeof item === 'function') {
            const contractMeta = readContractMetadata(item);
            if (contractMeta !== undefined) {
              pushSubtypeName(contractMeta.contractName);
              for (const qual of resolveStoredQualifiers(contractMeta.qualifiers, contractMeta.qualifier)) {
                addedQualifiers.push(qual);
              }
            } else {
              let cursor: unknown = item;
              while (cursor !== Function.prototype) {
                pushSubtypeName((cursor as { readonly name: string }).name);
                cursor = Object.getPrototypeOf(cursor);
              }
            }
          } else {
            addedQualifiers.push(canonicalizeQualifier(item));
          }
        }

        for (const existing of typeNames) {
          nextTypeSet.add(existing);
        }
        const nextTypeNames = [...nextTypeSet];
        const mergedQualifiers = [...new Set([...activeQualifiers, ...addedQualifiers])]
          .filter(q => q !== ANY_QUALIFIER)
          .sort();
        const resolution = buildEventEmitterChannelKeys(nextTypeNames, mergedQualifiers);
        return this.buildEmitter<SubPayload>(
          nextTypeNames,
          mergedQualifiers,
          resolution.primaryKey,
          resolution.channelKeys,
          firingScope,
          options
        );
      }) as EventEmitter<PayloadType>['select']
    };
  }

  private collectObservers(eventKeys: readonly string[]): readonly RegisteredObserver[] {
    const seen = new Set<RegisteredObserver>();
    const combined: RegisteredObserver[] = [];
    let cursor: HierarchicalScopedEventBus | undefined = this;
    while (cursor !== undefined) {
      for (const key of eventKeys) {
        const local = cursor.observers.get(key);
        if (local !== undefined) {
          for (const item of local) {
            if (!seen.has(item)) {
              seen.add(item);
              combined.push(item);
            }
          }
        }
      }
      cursor = cursor.parentBus;
    }
    combined.sort((left, right) => right.priority - left.priority);
    return combined;
  }
}
