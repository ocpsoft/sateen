/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Captures and releases `@PreDestroy` and `@Disposes` teardown callbacks for `@Dependent` bean graphs.
 */
export interface DependentLifecycleTracker {
  /**
   * Executes a synchronous `@Dependent` instantiation callback while capturing nested teardown hooks.
   */
  trackSync<BeanType>(factory: () => BeanType): BeanType;

  /**
   * Executes an asynchronous `@Dependent` instantiation callback while capturing nested teardown hooks.
   */
  trackAsync<BeanType>(factory: () => Promise<BeanType>): Promise<BeanType>;

  /**
   * Attaches a disposable callback to the innermost active `@Dependent` collector frame, if any.
   */
  captureDisposable(runOnce: () => Promise<void>): void;

  /**
   * Runs and removes all teardown hooks previously recorded for `instance` in reverse registration order.
   */
  destroyInstance(instance: unknown): Promise<void>;

  /**
   * Clears all tracked `@Dependent` instance mappings when the owning scope is disposed.
   */
  clear(): void;
}

/**
 * Stack-based `@Dependent` teardown collector chaining child scopes to ancestor scopes.
 */
export class ScopedDependentLifecycleTracker implements DependentLifecycleTracker {
  private readonly collectorStack: Array<Array<() => Promise<void>>> = [];
  private readonly instanceDisposables = new Map<unknown, ReadonlyArray<() => Promise<void>>>();

  public constructor(private readonly parentTracker?: ScopedDependentLifecycleTracker) {}

  public trackSync<BeanType>(factory: () => BeanType): BeanType {
    const collector: Array<() => Promise<void>> = [];
    this.collectorStack.push(collector);
    try {
      const created = factory();
      this.commitCapturedHooks(created, collector);
      return created;
    } finally {
      this.collectorStack.pop();
    }
  }

  public async trackAsync<BeanType>(factory: () => Promise<BeanType>): Promise<BeanType> {
    const collector: Array<() => Promise<void>> = [];
    this.collectorStack.push(collector);
    try {
      const created = await factory();
      this.commitCapturedHooks(created, collector);
      return created;
    } finally {
      this.collectorStack.pop();
    }
  }

  public captureDisposable(runOnce: () => Promise<void>): void {
    const activeCollector = this.collectorStack[this.collectorStack.length - 1];
    if (activeCollector !== undefined) {
      activeCollector.push(runOnce);
    }
  }

  public async destroyInstance(instance: unknown): Promise<void> {
    const hooks = this.takeInstanceDisposables(instance);
    if (hooks === undefined) {
      return;
    }
    for (let index = hooks.length - 1; index >= 0; index--) {
      await hooks[index]();
    }
  }

  public clear(): void {
    this.instanceDisposables.clear();
  }

  private commitCapturedHooks(created: unknown, collector: ReadonlyArray<() => Promise<void>>): void {
    this.instanceDisposables.set(created, [...collector]);
    const parentCollector = this.collectorStack[this.collectorStack.length - 2];
    if (parentCollector !== undefined) {
      parentCollector.push(...collector);
    }
  }

  private takeInstanceDisposables(instance: unknown): ReadonlyArray<() => Promise<void>> | undefined {
    const local = this.instanceDisposables.get(instance);
    if (local !== undefined) {
      this.instanceDisposables.delete(instance);
      return local;
    }
    return this.parentTracker?.takeInstanceDisposables(instance);
  }
}
