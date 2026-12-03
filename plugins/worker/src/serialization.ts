/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError, type Constructable } from '@sateen/cdi';
import { WorkerSessionLimitError } from './errors';

const SERIALIZABLE_TAG = '__sateenBean';
const CODEC_TAG = '__sateenCodec';
const ERROR_TAG = '__sateenError';

/**
 * Custom wire serialization contract for value objects that require explicit state packing across `postMessage`.
 */
export interface ValueCodec<ValueType, WireType = unknown> {
  /**
   * Stable cross-bundle wire identifier for `target`.
   */
  readonly typeId: string;

  /**
   * Class constructor hydrated by this codec.
   */
  readonly target: Constructable<ValueType>;

  /**
   * Converts an in-memory domain instance into a `structuredClone`-compatible wire representation.
   *
   * @param value - Domain instance to encode.
   */
  toWire(value: ValueType): WireType;

  /**
   * Reconstructs a live domain instance from its wire representation.
   *
   * @param wire - Structured-cloned wire state.
   */
  fromWire(wire: WireType): ValueType;
}

type InternalCodecEntry = {
  readonly typeId: string;
  readonly target: Constructable<unknown>;
  readonly toWire: (value: unknown) => unknown;
  readonly fromWire: (wire: unknown) => unknown;
};

type TaggedBeanEnvelope = {
  readonly [SERIALIZABLE_TAG]: string;
  readonly state: Record<string, unknown>;
};

type TaggedCodecEnvelope = {
  readonly [CODEC_TAG]: string;
  readonly wire: unknown;
};

type TaggedErrorEnvelope = {
  readonly [ERROR_TAG]: string;
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly beanTypeId?: string;
  readonly extra: Record<string, unknown>;
};

const beanByTypeId = new Map<string, Constructable<unknown>>();
const typeIdByBean = new Map<Constructable<unknown>, string>();
const codecByTypeId = new Map<string, InternalCodecEntry>();
const codecByTarget = new Map<Constructable<unknown>, InternalCodecEntry>();

/**
 * Registers a value class for prototype rehydration across `structuredClone` (`@SerializableBean` backing store).
 *
 * Registration is HMR-idempotent when called repeatedly with the identical `target` constructor and `typeId`,
 * and throws `CdiDeploymentError('CONFIGURATION_ERROR', ...)` if a distinct constructor collides on `typeId`.
 *
 * @param target - Value class constructor.
 * @param explicitTypeId - Optional explicit wire identifier (defaults to `target.name`).
 */
export function registerSerializableBean(target: Constructable<unknown>, explicitTypeId?: string): string {
  const resolvedId = explicitTypeId ?? target.name;
  const existingTarget = beanByTypeId.get(resolvedId);
  if (existingTarget !== undefined && existingTarget !== target) {
    throw new CdiDeploymentError(
      'CONFIGURATION_ERROR',
      `@SerializableBean typeId '${resolvedId}' is already registered to class '${existingTarget.name}'.`
    );
  }
  beanByTypeId.set(resolvedId, target);
  typeIdByBean.set(target, resolvedId);
  return resolvedId;
}

/**
 * Reads the registered `@SerializableBean` wire `typeId` for `target`, if registered.
 *
 * @param target - Class constructor to inspect.
 */
export function getSerializableBeanTypeId(target: Constructable<unknown>): string | undefined {
  return typeIdByBean.get(target);
}

/**
 * Registers a custom {@link ValueCodec} for pass-by-value conversion across worker boundaries.
 *
 * Registration is HMR-idempotent for the identical `codec.target` and throws `CdiDeploymentError('CONFIGURATION_ERROR', ...)`
 * if another constructor already claimed `codec.typeId`.
 *
 * @param codec - Custom value codec definition.
 */
export function registerValueCodec<ValueType, WireType>(codec: ValueCodec<ValueType, WireType>): void {
  const existing = codecByTypeId.get(codec.typeId);
  if (existing !== undefined && existing.target !== codec.target) {
    throw new CdiDeploymentError(
      'CONFIGURATION_ERROR',
      `ValueCodec typeId '${codec.typeId}' is already registered to class '${existing.target.name}'.`
    );
  }
  const internal: InternalCodecEntry = {
    typeId: codec.typeId,
    target: codec.target as Constructable<unknown>,
    toWire: codec.toWire as (value: unknown) => unknown,
    fromWire: codec.fromWire as (wire: unknown) => unknown
  };
  codecByTypeId.set(codec.typeId, internal);
  codecByTarget.set(internal.target, internal);
}

function isNativeClonePassthrough(value: object): boolean {
  return (
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    value instanceof Date ||
    value instanceof RegExp ||
    (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer)
  );
}

function encodeErrorInstance(err: Error): TaggedErrorEnvelope {
  const ctor = err.constructor as Constructable<unknown>;
  const beanTypeId = typeIdByBean.get(ctor);
  const extra: Record<string, unknown> = {};
  for (const key of Object.keys(err)) {
    extra[key] = encodeWirePayload((err as unknown as Record<string, unknown>)[key]);
  }
  return {
    [ERROR_TAG]: err instanceof WorkerSessionLimitError ? 'WorkerSessionLimitError' : 'Error',
    name: err.name,
    message: err.message,
    stack: err.stack,
    ...(beanTypeId !== undefined ? { beanTypeId } : {}),
    extra
  };
}

function decodeErrorEnvelope(envelope: TaggedErrorEnvelope): Error {
  if (envelope[ERROR_TAG] === 'WorkerSessionLimitError') {
    const targetName = typeof envelope.extra.targetName === 'string' ? envelope.extra.targetName : 'worker';
    const maxSessions =
      typeof envelope.extra.maxConcurrentSessions === 'number' ? envelope.extra.maxConcurrentSessions : 0;
    const limitErr = new WorkerSessionLimitError(targetName, maxSessions);
    if (envelope.stack !== undefined) {
      limitErr.stack = envelope.stack;
    }
    return limitErr;
  }

  const hydrated = new Error(envelope.message);
  hydrated.name = envelope.name;
  if (envelope.stack !== undefined) {
    hydrated.stack = envelope.stack;
  }
  for (const [key, val] of Object.entries(envelope.extra)) {
    (hydrated as unknown as Record<string, unknown>)[key] = decodeWirePayload(val);
  }
  if (envelope.beanTypeId !== undefined) {
    const registeredCtor = beanByTypeId.get(envelope.beanTypeId);
    if (registeredCtor !== undefined) {
      Object.setPrototypeOf(hydrated, registeredCtor.prototype);
    }
  }
  return hydrated;
}

/**
 * Prepares `payload` for native `structuredClone` / `postMessage`, wrapping `@SerializableBean`, `ValueCodec`, and `Error`
 * instances in lightweight envelopes while leaving `TypedArray`, `ArrayBuffer`, `Date`, `Map`, and `Set` untouched or natively cloneable.
 *
 * @param payload - Outgoing argument, return value, stream chunk, or error.
 */
export function encodeWirePayload(payload: unknown): unknown {
  if (payload === null || typeof payload !== 'object') {
    return payload;
  }
  if (isNativeClonePassthrough(payload)) {
    return payload;
  }
  if (payload instanceof Error) {
    return encodeErrorInstance(payload);
  }
  if (Array.isArray(payload)) {
    let mutated = false;
    const out = new Array<unknown>(payload.length);
    for (let index = 0; index < payload.length; index++) {
      const item = payload[index];
      const encoded = encodeWirePayload(item);
      if (encoded !== item) {
        mutated = true;
      }
      out[index] = encoded;
    }
    return mutated ? out : payload;
  }
  if (payload instanceof Map) {
    const nextMap = new Map<unknown, unknown>();
    for (const [k, v] of payload.entries()) {
      nextMap.set(encodeWirePayload(k), encodeWirePayload(v));
    }
    return nextMap;
  }
  if (payload instanceof Set) {
    const nextSet = new Set<unknown>();
    for (const item of payload.values()) {
      nextSet.add(encodeWirePayload(item));
    }
    return nextSet;
  }

  const ctor = (payload as { constructor?: Constructable<unknown> }).constructor;
  if (ctor !== undefined && ctor !== Object) {
    const codec = codecByTarget.get(ctor);
    if (codec !== undefined) {
      const envelope: TaggedCodecEnvelope = {
        [CODEC_TAG]: codec.typeId,
        wire: encodeWirePayload(codec.toWire(payload))
      };
      return envelope;
    }
    const beanTypeId = typeIdByBean.get(ctor);
    if (beanTypeId !== undefined) {
      const state: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(payload)) {
        state[key] = encodeWirePayload(val);
      }
      const envelope: TaggedBeanEnvelope = {
        [SERIALIZABLE_TAG]: beanTypeId,
        state
      };
      return envelope;
    }
  }

  let mutated = false;
  const plainCopy: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(payload)) {
    const encoded = encodeWirePayload(val);
    if (encoded !== val) {
      mutated = true;
    }
    plainCopy[key] = encoded;
  }
  return mutated ? plainCopy : payload;
}

function isTaggedBeanEnvelope(value: Record<string, unknown>): value is TaggedBeanEnvelope {
  return typeof value[SERIALIZABLE_TAG] === 'string' && typeof value.state === 'object' && value.state !== null;
}

function isTaggedCodecEnvelope(value: Record<string, unknown>): value is TaggedCodecEnvelope {
  return typeof value[CODEC_TAG] === 'string' && 'wire' in value;
}

function isTaggedErrorEnvelope(value: Record<string, unknown>): value is TaggedErrorEnvelope {
  return typeof value[ERROR_TAG] === 'string' && typeof value.message === 'string';
}

/**
 * Rehydrates `@SerializableBean` prototypes, `ValueCodec` instances, and structured `Error`s after `structuredClone` / `postMessage`,
 * leaving untagged `TypedArray` and `ArrayBuffer` payloads untouched in $O(1)$.
 *
 * @param wire - Incoming structured-cloned payload.
 */
export function decodeWirePayload(wire: unknown): unknown {
  if (wire === null || typeof wire !== 'object') {
    return wire;
  }
  if (isNativeClonePassthrough(wire)) {
    return wire;
  }
  if (Array.isArray(wire)) {
    let mutated = false;
    const out = new Array<unknown>(wire.length);
    for (let index = 0; index < wire.length; index++) {
      const item = wire[index];
      const decoded = decodeWirePayload(item);
      if (decoded !== item) {
        mutated = true;
      }
      out[index] = decoded;
    }
    return mutated ? out : wire;
  }
  if (wire instanceof Map) {
    const out = new Map<unknown, unknown>();
    for (const [k, v] of wire.entries()) {
      out.set(decodeWirePayload(k), decodeWirePayload(v));
    }
    return out;
  }
  if (wire instanceof Set) {
    const out = new Set<unknown>();
    for (const item of wire.values()) {
      out.add(decodeWirePayload(item));
    }
    return out;
  }

  const record = wire as Record<string, unknown>;
  if (isTaggedErrorEnvelope(record)) {
    return decodeErrorEnvelope(record);
  }
  if (isTaggedCodecEnvelope(record)) {
    const codec = codecByTypeId.get(record[CODEC_TAG]);
    const decodedWire = decodeWirePayload(record.wire);
    return codec !== undefined ? codec.fromWire(decodedWire) : decodedWire;
  }
  if (isTaggedBeanEnvelope(record)) {
    const hydratedState: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(record.state)) {
      hydratedState[key] = decodeWirePayload(val);
    }
    const targetCtor = beanByTypeId.get(record[SERIALIZABLE_TAG]);
    if (targetCtor !== undefined) {
      Object.setPrototypeOf(hydratedState, targetCtor.prototype);
    }
    return hydratedState;
  }

  let mutated = false;
  const plainOut: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(record)) {
    const decoded = decodeWirePayload(val);
    if (decoded !== val) {
      mutated = true;
    }
    plainOut[key] = decoded;
  }
  return mutated ? plainOut : wire;
}
