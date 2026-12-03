/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

declare const TRANSFER_BRAND: unique symbol;

/**
 * Compile-time brand marking a value whose underlying `ArrayBuffer` slabs will be transferred zero-copy via `postMessage`.
 */
export type Transfer<ValueType> = ValueType & {
  /**
   * Nominal phantom brand distinguishing {@link Transfer}-wrapped payloads at the type level.
   */
  readonly [TRANSFER_BRAND]?: true;
};

/**
 * Options controlling {@link extractTransferables}.
 */
export type ExtractTransferablesOptions = {
  /**
   * When `true`, scans `ArrayBuffer` and `TypedArray` / `DataView` slabs even if the root object was not wrapped with {@link transfer}.
   */
  readonly autoScan?: boolean;
};

/**
 * Options controlling {@link createWorkerBuffer}.
 */
export type WorkerBufferOptions = {
  /**
   * Whether to prefer `SharedArrayBuffer` when supported by the runtime (defaults to `true`).
   */
  readonly preferShared?: boolean;

  /**
   * Optional override for `globalThis.crossOriginIsolated` detection (defaults to runtime `crossOriginIsolated !== false`).
   */
  readonly crossOriginIsolated?: boolean;
};

/**
 * Result returned by {@link createWorkerBuffer} pairing the allocated buffer with a `Uint8Array` view and sharing status.
 */
export type AllocatedWorkerBuffer = {
  /**
   * Underlying `SharedArrayBuffer` (zero-copy shared memory) or fallback `ArrayBuffer` (transferable memory).
   */
  readonly buffer: SharedArrayBuffer | ArrayBuffer;

  /**
   * True when `buffer` is a `SharedArrayBuffer` usable simultaneously across worker pools without copying.
   */
  readonly shared: boolean;

  /**
   * Byte-level view spanning the entire allocated buffer.
   */
  readonly bytes: Uint8Array;
};

const markedTransferables = new WeakMap<object, readonly Transferable[] | 'AUTO'>();

function isDetachedBuffer(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength > 0) {
    return false;
  }
  // `ArrayBuffer.prototype.detached` is unavailable on Node 20 (V8 11.3); ECMA-262 `slice` throws TypeError on detached buffers across all engines.
  try {
    buffer.slice(0, 0);
    return false;
  } catch {
    return true;
  }
}

function collectBufferCandidate(candidate: unknown, seenBuffers: Set<ArrayBuffer>, output: Transferable[]): void {
  if (typeof SharedArrayBuffer === 'function' && candidate instanceof SharedArrayBuffer) {
    return;
  }
  if (candidate instanceof ArrayBuffer) {
    if (!(isDetachedBuffer(candidate) || seenBuffers.has(candidate))) {
      seenBuffers.add(candidate);
      output.push(candidate);
    }
    return;
  }
  if (ArrayBuffer.isView(candidate)) {
    const backing = candidate.buffer;
    if (typeof SharedArrayBuffer === 'function' && backing instanceof SharedArrayBuffer) {
      return;
    }
    if (backing instanceof ArrayBuffer && !isDetachedBuffer(backing) && !seenBuffers.has(backing)) {
      seenBuffers.add(backing);
      output.push(backing);
    }
  }
}

function scanTransferablesDeep(
  current: unknown,
  autoScanActive: boolean,
  visitedObjects: Set<object>,
  seenBuffers: Set<ArrayBuffer>,
  output: Transferable[]
): void {
  if (current === null || typeof current !== 'object') {
    return;
  }
  if (visitedObjects.has(current)) {
    return;
  }
  visitedObjects.add(current);

  const explicitMarker = markedTransferables.get(current);
  if (explicitMarker !== undefined && explicitMarker !== 'AUTO') {
    for (const item of explicitMarker) {
      if (item instanceof ArrayBuffer) {
        collectBufferCandidate(item, seenBuffers, output);
      } else {
        output.push(item);
      }
    }
    return;
  }

  const shouldScan = autoScanActive || explicitMarker === 'AUTO';
  if (
    current instanceof ArrayBuffer ||
    ArrayBuffer.isView(current) ||
    (typeof SharedArrayBuffer === 'function' && current instanceof SharedArrayBuffer)
  ) {
    if (shouldScan) {
      collectBufferCandidate(current, seenBuffers, output);
    }
    return;
  }

  if (current instanceof Date || current instanceof RegExp) {
    return;
  }

  if (Array.isArray(current)) {
    for (const item of current) {
      scanTransferablesDeep(item, shouldScan, visitedObjects, seenBuffers, output);
    }
    return;
  }
  if (current instanceof Map) {
    for (const [k, v] of current.entries()) {
      scanTransferablesDeep(k, shouldScan, visitedObjects, seenBuffers, output);
      scanTransferablesDeep(v, shouldScan, visitedObjects, seenBuffers, output);
    }
    return;
  }
  if (current instanceof Set) {
    for (const item of current.values()) {
      scanTransferablesDeep(item, shouldScan, visitedObjects, seenBuffers, output);
    }
    return;
  }

  for (const val of Object.values(current)) {
    scanTransferablesDeep(val, shouldScan, visitedObjects, seenBuffers, output);
  }
}

/**
 * Marks `value` for zero-copy `postMessage` transfer without mutating or wrapping `value` (safe on frozen objects and `TypedArray`s).
 *
 * When `explicitTransferables` is omitted, all `ArrayBuffer` and `TypedArray`/`DataView` backing slabs inside `value`
 * are automatically unwrapped, deduplicated via a `Set`, and filtered to exclude `SharedArrayBuffer` and detached buffers.
 *
 * @param value - Payload object, `TypedArray`, or `ArrayBuffer` to transfer.
 * @param explicitTransferables - Optional explicit `Transferable` list overriding automatic buffer discovery.
 */
export function transfer<ValueType extends object>(
  value: ValueType,
  explicitTransferables?: readonly Transferable[]
): Transfer<ValueType> {
  markedTransferables.set(value, explicitTransferables ?? 'AUTO');
  return value as Transfer<ValueType>;
}

/**
 * Extracts a deduplicated `Transferable[]` list from `payload`, unwrapping `TypedArray` / `DataView` views to their
 * backing `ArrayBuffer` while skipping `SharedArrayBuffer` and already-detached buffers.
 *
 * @param payload - Outgoing argument tuple, return value, or stream emission.
 * @param options - Optional `{ autoScan: true }` flag used by `@ZeroCopy()` methods.
 */
export function extractTransferables(payload: unknown, options?: ExtractTransferablesOptions): Transferable[] {
  const output: Transferable[] = [];
  const seenBuffers = new Set<ArrayBuffer>();
  const visitedObjects = new Set<object>();
  scanTransferablesDeep(payload, options?.autoScan === true, visitedObjects, seenBuffers, output);
  return output;
}

/**
 * Allocates a `SharedArrayBuffer` when supported and cross-origin isolated (Node, Electron, COOP/COEP web origins),
 * falling back transparently to a standard transferable `ArrayBuffer` on non-isolated runtimes.
 *
 * @param byteLength - Buffer size in bytes.
 * @param options - Optional sharing preference and isolation overrides.
 */
export function createWorkerBuffer(byteLength: number, options?: WorkerBufferOptions): AllocatedWorkerBuffer {
  const preferShared = options?.preferShared ?? true;
  const runtimeIsolated = (globalThis as { readonly crossOriginIsolated?: boolean }).crossOriginIsolated;
  const isolatedAllowed = (options?.crossOriginIsolated ?? runtimeIsolated) !== false;

  if (preferShared && isolatedAllowed && typeof SharedArrayBuffer === 'function') {
    const sharedBuffer = new SharedArrayBuffer(byteLength);
    return {
      buffer: sharedBuffer,
      shared: true,
      bytes: new Uint8Array(sharedBuffer)
    };
  }

  const plainBuffer = new ArrayBuffer(byteLength);
  return {
    buffer: plainBuffer,
    shared: false,
    bytes: new Uint8Array(plainBuffer)
  };
}

/**
 * Byte-slice descriptor returned by {@link BinaryArena.writeBytes}.
 */
export type ArenaByteSlice = {
  /**
   * Starting byte offset inside the arena slab.
   */
  readonly offset: number;

  /**
   * Length in bytes of the written slice.
   */
  readonly length: number;
};

/**
 * Lightweight zero-dependency columnar binary slab allocator for packing large record batches into a single transferable `ArrayBuffer`.
 */
export class BinaryArena {
  private slab: ArrayBuffer;
  private bytes: Uint8Array;
  private view: DataView;
  private cursor = 0;

  /**
   * Creates a growable binary arena slab.
   *
   * @param initialCapacityBytes - Initial `ArrayBuffer` capacity in bytes (defaults to `1024`).
   */
  public constructor(initialCapacityBytes = 1024) {
    const capacity = Math.max(8, initialCapacityBytes);
    this.slab = new ArrayBuffer(capacity);
    this.bytes = new Uint8Array(this.slab);
    this.view = new DataView(this.slab);
  }

  /**
   * Number of bytes written to the arena so far.
   */
  public get byteLength(): number {
    return this.cursor;
  }

  /**
   * Appends an unsigned 8-bit integer and returns its byte offset.
   *
   * @param value - Unsigned 8-bit integer (`0..255`).
   */
  public writeU8(value: number): number {
    const offset = this.reserve(1);
    this.view.setUint8(offset, value);
    return offset;
  }

  /**
   * Appends a little-endian unsigned 32-bit integer and returns its byte offset.
   *
   * @param value - Unsigned 32-bit integer.
   */
  public writeU32(value: number): number {
    const offset = this.reserve(4);
    this.view.setUint32(offset, value >>> 0, true);
    return offset;
  }

  /**
   * Appends a little-endian IEEE-754 64-bit float and returns its byte offset.
   *
   * @param value - Numeric 64-bit float value.
   */
  public writeF64(value: number): number {
    const offset = this.reserve(8);
    this.view.setFloat64(offset, value, true);
    return offset;
  }

  /**
   * Appends raw `source` bytes into the slab and returns `{ offset, length }`.
   *
   * @param source - Byte slice to copy into the arena.
   */
  public writeBytes(source: Uint8Array): ArenaByteSlice {
    const offset = this.reserve(source.byteLength);
    this.bytes.set(source, offset);
    return { offset, length: source.byteLength };
  }

  /**
   * Returns a tight `ArrayBuffer` containing `[0 .. byteLength)` ready for zero-copy `postMessage` transfer.
   */
  public toTransferableBuffer(): ArrayBuffer {
    return this.slab.slice(0, this.cursor);
  }

  private reserve(sizeBytes: number): number {
    const required = this.cursor + sizeBytes;
    if (required > this.slab.byteLength) {
      let nextCap = this.slab.byteLength * 2;
      while (nextCap < required) {
        nextCap *= 2;
      }
      const nextSlab = new ArrayBuffer(nextCap);
      const nextBytes = new Uint8Array(nextSlab);
      nextBytes.set(this.bytes.subarray(0, this.cursor));
      this.slab = nextSlab;
      this.bytes = nextBytes;
      this.view = new DataView(nextSlab);
    }
    const offset = this.cursor;
    this.cursor = required;
    return offset;
  }
}

/**
 * Zero-copy binary reader over a `Uint8Array` produced by {@link BinaryArena}.
 */
export class BinaryArenaReader {
  private readonly view: DataView;

  /**
   * Wraps `bytes` for random-access primitive and byte-slice reads.
   *
   * @param bytes - Backing byte view over a `BinaryArena` buffer.
   */
  public constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  /**
   * Reads an unsigned 8-bit integer at `offset`.
   *
   * @param offset - Zero-based byte offset.
   */
  public readU8(offset: number): number {
    return this.view.getUint8(offset);
  }

  /**
   * Reads a little-endian unsigned 32-bit integer at `offset`.
   *
   * @param offset - Zero-based byte offset.
   */
  public readU32(offset: number): number {
    return this.view.getUint32(offset, true);
  }

  /**
   * Reads a little-endian IEEE-754 64-bit float at `offset`.
   *
   * @param offset - Zero-based byte offset.
   */
  public readF64(offset: number): number {
    return this.view.getFloat64(offset, true);
  }

  /**
   * Returns a zero-copy `Uint8Array` subarray view spanning `[offset .. offset + length)`.
   *
   * @param offset - Starting byte offset.
   * @param length - Slice length in bytes.
   */
  public readBytes(offset: number, length: number): Uint8Array {
    return this.bytes.subarray(offset, offset + length);
  }
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

/**
 * Deduplicated UTF-8 string interning table that packs and decodes thousands of repeated strings in a single contiguous byte array.
 */
export class StringTable {
  private readonly strings: string[] = [];
  private readonly indexByString = new Map<string, number>();

  /**
   * Decodes a `StringTable` previously serialized with {@link StringTable.encode}.
   *
   * @param encoded - Binary table bytes.
   */
  public static decode(encoded: Uint8Array): StringTable {
    const table = new StringTable();
    const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
    const count = view.getUint32(0, true);
    const headerBytes = 4 + count * 4;
    let payloadCursor = headerBytes;
    for (let id = 0; id < count; id++) {
      const byteLen = view.getUint32(4 + id * 4, true);
      const text = utf8Decoder.decode(encoded.subarray(payloadCursor, payloadCursor + byteLen));
      payloadCursor += byteLen;
      table.indexByString.set(text, id);
      table.strings.push(text);
    }
    return table;
  }

  /**
   * Number of unique strings interned in this table.
   */
  public get size(): number {
    return this.strings.length;
  }

  /**
   * Interns `value` and returns its compact zero-based `u32` string ID.
   *
   * @param value - String to intern.
   */
  public intern(value: string): number {
    const existing = this.indexByString.get(value);
    if (existing !== undefined) {
      return existing;
    }
    const id = this.strings.length;
    this.strings.push(value);
    this.indexByString.set(value, id);
    return id;
  }

  /**
   * Resolves an interned string by its zero-based `id`.
   *
   * @param id - Interned string identifier.
   */
  public get(id: number): string {
    if (id < 0 || id >= this.strings.length) {
      throw new RangeError(`StringTable ID ${id} is out of bounds (size: ${this.strings.length}).`);
    }
    return this.strings[id] as string;
  }

  /**
   * Encodes all interned strings into a compact `[count: u32, ...byteLengths: u32[], utf8Bytes]` binary payload.
   */
  public encode(): Uint8Array {
    const count = this.strings.length;
    const chunks: Uint8Array[] = new Array(count);
    let payloadLength = 0;
    for (let index = 0; index < count; index++) {
      const encoded = utf8Encoder.encode(this.strings[index]);
      chunks[index] = encoded;
      payloadLength += encoded.byteLength;
    }

    const headerLength = 4 + count * 4;
    const out = new Uint8Array(headerLength + payloadLength);
    const view = new DataView(out.buffer);
    view.setUint32(0, count, true);

    let cursor = headerLength;
    for (let index = 0; index < count; index++) {
      const chunk = chunks[index] as Uint8Array;
      view.setUint32(4 + index * 4, chunk.byteLength, true);
      out.set(chunk, cursor);
      cursor += chunk.byteLength;
    }
    return out;
  }
}
