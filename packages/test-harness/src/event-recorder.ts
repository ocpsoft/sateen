/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Constructable, ContainerScope } from '@sateen/cdi';

const DEFAULT_EVENT_WAIT_TIMEOUT_MS = 5000;

/**
 * Options controlling {@link EventRecorder.waitForNext} timeout and payload filtering behavior.
 *
 * @typeParam PayloadType - Event payload type captured by the recorder.
 */
export type EventWaitOptions<PayloadType> = {
  /**
   * Maximum time in milliseconds to wait for a matching event before rejecting (defaults to `5000`).
   */
  readonly timeoutMs?: number;

  /**
   * Optional predicate selecting which incoming event payload resolves the pending promise.
   */
  readonly predicate?: (payload: PayloadType) => boolean;
};

/**
 * Deterministic CDI event recorder created by {@link TestDeployment.recordEvents}.
 *
 * Captures both synchronous and asynchronous events emitted via `deployment.fireEvent`, `deployment.fireEventAsync`,
 * and injected `EventEmitter<PayloadType>` beans, and automatically stops and clears pending wait timers when disposed.
 *
 * @typeParam PayloadType - Event payload type captured by this recorder.
 */
export interface EventRecorder<PayloadType> extends Disposable {
  /**
   * Ordered immutable snapshot of all event payloads captured since creation or the last {@link clear} call.
   */
  readonly events: readonly PayloadType[];

  /**
   * Most recently captured event payload, or `undefined` when no events have been recorded.
   */
  readonly last: PayloadType | undefined;

  /**
   * Total number of events currently stored in {@link events}.
   */
  readonly count: number;

  /**
   * Empties the recorded {@link events} buffer without stopping active event capture.
   */
  clear(): void;

  /**
   * Returns a promise resolving with the next captured event payload matching `options.predicate` (when provided),
   * or rejecting if `options.timeoutMs` elapses or the recorder/deployment is stopped first.
   *
   * @param options - Optional timeout duration and payload predicate filter.
   */
  waitForNext(options?: EventWaitOptions<PayloadType>): Promise<PayloadType>;

  /**
   * Stops recording future events, rejects any pending {@link waitForNext} promises, and clears all active wait timers (idempotent).
   */
  stop(): void;
}

type PendingEventWaiter<PayloadType> = {
  readonly predicate: ((payload: PayloadType) => boolean) | undefined;
  readonly resolve: (payload: PayloadType) => void;
  readonly reject: (reason: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

class ScopedEventRecorder<PayloadType> implements EventRecorder<PayloadType> {
  private readonly recorded: PayloadType[] = [];
  private waiters: PendingEventWaiter<PayloadType>[] = [];
  private recording = true;

  public constructor(private readonly eventTypeName: string) {}

  public get events(): readonly PayloadType[] {
    return [...this.recorded];
  }

  public get last(): PayloadType | undefined {
    return this.recorded.at(-1);
  }

  public get count(): number {
    return this.recorded.length;
  }

  public clear(): void {
    this.recorded.length = 0;
  }

  public record(payload: PayloadType): void {
    if (!this.recording) {
      return;
    }
    this.recorded.push(payload);
    if (this.waiters.length === 0) {
      return;
    }
    const matched: PendingEventWaiter<PayloadType>[] = [];
    const remaining: PendingEventWaiter<PayloadType>[] = [];
    for (const waiter of this.waiters) {
      if (waiter.predicate === undefined || waiter.predicate(payload)) {
        matched.push(waiter);
      } else {
        remaining.push(waiter);
      }
    }
    this.waiters = remaining;
    for (const waiter of matched) {
      clearTimeout(waiter.timer);
      waiter.resolve(payload);
    }
  }

  public waitForNext(options?: EventWaitOptions<PayloadType>): Promise<PayloadType> {
    if (!this.recording) {
      return Promise.reject(new Error(`EventRecorder for '${this.eventTypeName}' has already been stopped.`));
    }
    const timeoutMs = options?.timeoutMs ?? DEFAULT_EVENT_WAIT_TIMEOUT_MS;
    const predicate = options?.predicate;
    return new Promise<PayloadType>((resolve, reject) => {
      const waiter: PendingEventWaiter<PayloadType> = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter(entry => entry !== waiter);
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for event '${this.eventTypeName}'.`));
        }, timeoutMs)
      };
      this.waiters.push(waiter);
    });
  }

  public stop(): void {
    if (!this.recording) {
      return;
    }
    this.recording = false;
    const pending = this.waiters;
    this.waiters = [];
    for (const waiter of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(
        new Error(`EventRecorder for '${this.eventTypeName}' was stopped before a matching event arrived.`)
      );
    }
  }

  public [Symbol.dispose](): void {
    this.stop();
  }
}

/**
 * Attaches a deterministic {@link EventRecorder} to `scope`'s event bus for both synchronous and asynchronous dispatches,
 * registering automatic teardown when `scope` is disposed.
 *
 * @typeParam PayloadType - Event payload type captured by the recorder.
 * @param scope - Root {@link ContainerScope} backing the active test deployment.
 * @param eventTypeOrClass - Event class constructor or canonical event channel name (for example `'EntitySaved<User>'`).
 */
export function createScopedEventRecorder<PayloadType>(
  scope: ContainerScope<Record<string, unknown>, Record<string, never>>,
  eventTypeOrClass: string | Constructable<PayloadType>
): EventRecorder<PayloadType> {
  const eventTypeName = typeof eventTypeOrClass === 'string' ? eventTypeOrClass : eventTypeOrClass.name;
  const recorder = new ScopedEventRecorder<PayloadType>(eventTypeName);
  const captureListener = (payload: PayloadType): void => {
    recorder.record(payload);
  };
  scope.registerObserver<PayloadType>(eventTypeName, captureListener, Number.MAX_SAFE_INTEGER, { asyncOnly: false });
  scope.registerObserver<PayloadType>(eventTypeName, captureListener, Number.MAX_SAFE_INTEGER, { asyncOnly: true });
  scope.registerDisposable(() => {
    recorder.stop();
  });
  return recorder;
}
