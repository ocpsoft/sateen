/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Fixed-capacity O(1) circular ring buffer preventing unbounded telemetry memory growth in long-lived containers.
 */
export class BoundedRingBuffer<ItemType> {
  /**
   * Maximum number of items retained before overwriting oldest entries (`>= 1`).
   */
  public readonly capacity: number;
  private readonly slots: Array<ItemType | undefined>;
  private head = 0;
  private count = 0;

  public constructor(requestedCapacity: number) {
    this.capacity = Math.max(1, Math.floor(requestedCapacity));
    this.slots = new Array<ItemType | undefined>(this.capacity);
  }

  /**
   * Number of items currently retained (`0 <= size <= capacity`).
   */
  public get size(): number {
    return this.count;
  }

  /**
   * Appends `item`, overwriting the oldest retained item in O(1) when full.
   */
  public push(item: ItemType): void {
    if (this.count < this.capacity) {
      const writeIndex = (this.head + this.count) % this.capacity;
      this.slots[writeIndex] = item;
      this.count += 1;
      return;
    }
    this.slots[this.head] = item;
    this.head = (this.head + 1) % this.capacity;
  }

  /**
   * Returns retained items ordered from oldest to newest.
   */
  public toArray(): readonly ItemType[] {
    const result: ItemType[] = [];
    for (let offset = 0; offset < this.count; offset += 1) {
      const idx = (this.head + offset) % this.capacity;
      result.push(this.slots[idx] as ItemType);
    }
    return result;
  }

  /**
   * Releases all retained references and resets size to `0`.
   */
  public clear(): void {
    this.slots.fill(undefined);
    this.head = 0;
    this.count = 0;
  }
}
