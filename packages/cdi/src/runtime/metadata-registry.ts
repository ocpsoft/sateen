/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  BeanRuntimeMetadata,
  BeanScope,
  ClassInterceptorMetadata,
  Constructable,
  MapKeyValue,
  MethodInterceptorMetadata,
  ObserverRuntimeMetadata,
  ProducerMemberRuntimeMetadata,
  StartupMetadataRecord
} from '../types';
import { formatQualifierSetKey } from './qualifier-utils';

/**
 * Mutable per-member `@Produces()` metadata accumulated during decorator evaluation.
 */
export type MutableProducerRecord = {
  memberName: string;
  markedProduces?: boolean;
  scope?: BeanScope;
  scopeProxy?: boolean;
  scopeParent?: string;
  hasExplicitScope?: boolean;
  qualifier?: string;
  qualifiers?: string[];
  explicitDefault?: boolean;
  nonbindingKeys?: string[];
  mapKey?: MapKeyValue;
  profiles?: string[];
  primary?: boolean;
  alternative?: boolean;
  priority?: number;
  hasExplicitPriority?: boolean;
  lazy?: boolean;
  typed?: readonly Constructable[];
  startup?: StartupMetadataRecord;
};

/**
 * Mutable class-level CDI metadata accumulated across Stage 3 or legacy decorators.
 */
export type MutableClassMetadataRecord = {
  scope?: BeanScope;
  scopeProxy?: boolean;
  scopeParent?: string;
  assistedFactory?: boolean;
  containerRoots?: string[];
  hasExplicitScope?: boolean;
  qualifier?: string;
  qualifiers?: string[];
  explicitDefault?: boolean;
  nonbindingKeys?: string[];
  mapKey?: MapKeyValue;
  profiles?: string[];
  primary?: boolean;
  alternative?: boolean;
  priority?: number;
  hasExplicitPriority?: boolean;
  decorator?: boolean;
  lazy?: boolean;
  vetoed?: boolean;
  specializes?: boolean;
  typed?: readonly Constructable[];
  startup?: StartupMetadataRecord;
  injectedProperties?: string[];
  injectedMethods?: string[];
  postConstructMethods?: string[];
  preDestroyMethods?: string[];
  observerMethods?: string[];
  asyncObserverMethods?: string[];
  observerBindings?: ObserverRuntimeMetadata[];
  producersByMember?: Map<string, MutableProducerRecord>;
  disposerMethods?: string[];
  classInterceptors?: ClassInterceptorMetadata[];
  interceptors?: MethodInterceptorMetadata[];
};

const stage3Map = new WeakMap<object, MutableClassMetadataRecord>();
const legacyMap = new WeakMap<Constructable, MutableClassMetadataRecord>();

/**
 * Resolves or creates the mutable metadata record associated with a TC39 Stage 3 `context.metadata` object.
 *
 * Kept separate from {@link readBeanMetadata} so standalone consumers of annotated classes tree-shake metadata readers completely.
 */
export function forStage3Metadata(metadataObj: object): MutableClassMetadataRecord {
  const existing = stage3Map.get(metadataObj);
  if (existing !== undefined) {
    return existing;
  }
  const fresh: MutableClassMetadataRecord = {};
  stage3Map.set(metadataObj, fresh);
  return fresh;
}

/**
 * Resolves or creates the mutable metadata record associated with a legacy class constructor.
 */
export function forLegacyMetadata(ctor: Constructable): MutableClassMetadataRecord {
  const existing = legacyMap.get(ctor);
  if (existing !== undefined) {
    return existing;
  }
  const fresh: MutableClassMetadataRecord = {};
  legacyMap.set(ctor, fresh);
  return fresh;
}

/**
 * Resolves or creates a mutable `@Produces` member entry inside `meta`.
 */
export function forProducerMemberMetadata(meta: MutableClassMetadataRecord, memberName: string): MutableProducerRecord {
  meta.producersByMember ??= new Map();
  const existing = meta.producersByMember.get(memberName);
  if (existing !== undefined) {
    return existing;
  }
  const created: MutableProducerRecord = { memberName };
  meta.producersByMember.set(memberName, created);
  return created;
}

/**
 * Resolves or initializes `Symbol.metadata` on a Symbol-like host object.
 *
 * @internal
 */
export function ensureMetadataSymbol(symbolHost: { metadata?: symbol }): symbol {
  if (symbolHost.metadata !== undefined) {
    return symbolHost.metadata;
  }
  const fallback = Symbol.for('Symbol.metadata');
  Object.defineProperty(symbolHost, 'metadata', {
    value: fallback,
    configurable: true
  });
  return fallback;
}

function toPublicMetadata(meta: MutableClassMetadataRecord): BeanRuntimeMetadata {
  const producerMembers: ProducerMemberRuntimeMetadata[] = [];
  if (meta.producersByMember !== undefined) {
    for (const prod of meta.producersByMember.values()) {
      if (prod.markedProduces) {
        const sortedProdQualifiers = [...new Set(prod.qualifiers ?? [])].sort();
        const prodQualifier = formatQualifierSetKey(sortedProdQualifiers);
        const sortedProdNonbinding =
          prod.nonbindingKeys !== undefined && prod.nonbindingKeys.length > 0
            ? [...new Set(prod.nonbindingKeys)].sort()
            : undefined;
        producerMembers.push({
          memberName: prod.memberName,
          ...(prod.scope !== undefined ? { scope: prod.scope } : {}),
          ...(prod.scopeProxy !== undefined ? { scopeProxy: prod.scopeProxy } : {}),
          ...(prod.scopeParent !== undefined ? { scopeParent: prod.scopeParent } : {}),
          ...(prodQualifier !== undefined ? { qualifier: prodQualifier } : {}),
          ...(sortedProdQualifiers.length > 1 ? { qualifiers: sortedProdQualifiers } : {}),
          ...(prod.explicitDefault ? { explicitDefault: true } : {}),
          ...(sortedProdNonbinding !== undefined ? { nonbindingKeys: sortedProdNonbinding } : {}),
          ...(prod.mapKey !== undefined ? { mapKey: prod.mapKey } : {}),
          ...(prod.profiles !== undefined ? { profiles: [...prod.profiles] } : {}),
          primary: prod.primary === true,
          alternative: prod.alternative === true,
          priority: prod.priority ?? 0,
          lazy: prod.lazy === true,
          ...(prod.typed !== undefined ? { typed: prod.typed } : {}),
          ...(prod.startup !== undefined ? { startup: prod.startup } : {})
        });
      }
    }
  }
  const sortedClassQualifiers = [...new Set(meta.qualifiers ?? [])].sort();
  const classQualifier = formatQualifierSetKey(sortedClassQualifiers);
  const sortedClassNonbinding =
    meta.nonbindingKeys !== undefined && meta.nonbindingKeys.length > 0
      ? [...new Set(meta.nonbindingKeys)].sort()
      : undefined;
  return {
    ...(meta.scope !== undefined ? { scope: meta.scope } : {}),
    ...(meta.scopeProxy !== undefined ? { scopeProxy: meta.scopeProxy } : {}),
    ...(meta.scopeParent !== undefined ? { scopeParent: meta.scopeParent } : {}),
    ...(meta.assistedFactory ? { assistedFactory: true } : {}),
    ...(meta.containerRoots !== undefined ? { containerRoots: [...meta.containerRoots] } : {}),
    ...(classQualifier !== undefined ? { qualifier: classQualifier } : {}),
    ...(sortedClassQualifiers.length > 1 ? { qualifiers: sortedClassQualifiers } : {}),
    ...(meta.explicitDefault ? { explicitDefault: true } : {}),
    ...(sortedClassNonbinding !== undefined ? { nonbindingKeys: sortedClassNonbinding } : {}),
    ...(meta.mapKey !== undefined ? { mapKey: meta.mapKey } : {}),
    ...(meta.profiles !== undefined ? { profiles: [...meta.profiles] } : {}),
    primary: meta.primary === true,
    alternative: meta.alternative === true,
    priority: meta.priority ?? 0,
    decorator: meta.decorator === true,
    lazy: meta.lazy === true,
    vetoed: meta.vetoed === true,
    specializes: meta.specializes === true,
    ...(meta.typed !== undefined ? { typed: meta.typed } : {}),
    ...(meta.startup !== undefined ? { startup: meta.startup } : {}),
    injectedProperties: [...(meta.injectedProperties ?? [])],
    ...(meta.injectedMethods !== undefined ? { injectedMethods: [...meta.injectedMethods] } : {}),
    postConstructMethods: [...(meta.postConstructMethods ?? [])],
    preDestroyMethods: [...(meta.preDestroyMethods ?? [])],
    observerMethods: [...(meta.observerMethods ?? [])],
    asyncObserverMethods: [...(meta.asyncObserverMethods ?? [])],
    ...(meta.observerBindings !== undefined ? { observerBindings: [...meta.observerBindings] } : {}),
    producerMembers,
    disposerMethods: [...(meta.disposerMethods ?? [])],
    classInterceptors: [...(meta.classInterceptors ?? [])],
    interceptors: [...(meta.interceptors ?? [])]
  };
}

/**
 * Reads a defensive immutable snapshot of the CDI runtime metadata registered on `target`, if any.
 */
export function readBeanMetadata(target: Constructable): BeanRuntimeMetadata | undefined {
  const legacy = legacyMap.get(target);
  if (legacy !== undefined) {
    return toPublicMetadata(legacy);
  }
  const metadataSymbol = ensureMetadataSymbol(Symbol as typeof Symbol & { metadata?: symbol });
  const metadataHolder = (target as unknown as Record<symbol, object | undefined>)[metadataSymbol];
  if (metadataHolder !== undefined) {
    const stage3 = stage3Map.get(metadataHolder);
    if (stage3 !== undefined) {
      return toPublicMetadata(stage3);
    }
  }
  return undefined;
}
