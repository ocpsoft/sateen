/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { defineContract, Vetoed } from '@sateen/cdi';

/**
 * Injectable monotonic/wall clock and cancellable sleep contract used by `@Retry`, `@Timeout`, and `@CircuitBreaker`.
 */
export interface ResilienceClock {
  /**
   * Returns the current timestamp in milliseconds.
   */
  now(): number;

  /**
   * Resolves after `delayMs` milliseconds or settles early when `signal` aborts.
   *
   * @param delayMs - Non-negative delay duration in milliseconds.
   * @param signal - Optional cancellation signal clearing any underlying timer immediately.
   */
  sleep(delayMs: number, signal?: AbortSignal): Promise<void>;
}

/**
 * Runtime contract token for injecting or overriding {@link ResilienceClock} in CDI scopes and `TestDeployment` tests.
 */
export const ResilienceClock = defineContract<ResilienceClock>('ResilienceClock');

/**
 * Parameters passed to {@link BackoffStrategy.computeDelayMs} for each retry wait interval.
 */
export type BackoffContext = {
  /**
   * One-based retry sleep index (`1` after the first failed attempt, `2` after the second, etc.).
   */
  readonly attempt: number;

  /**
   * Base backoff delay in milliseconds before exponential scaling.
   */
  readonly baseDelayMs: number;

  /**
   * Optional upper bound ceiling in milliseconds.
   */
  readonly maxDelayMs?: number;

  /**
   * Exponential growth factor per attempt (defaults to `2`).
   */
  readonly multiplier?: number;

  /**
   * Proportional jitter factor in `[0, 1]` applied around the scaled delay (defaults to `0`).
   */
  readonly jitter?: number;
};

/**
 * Injectable retry delay calculation strategy consumed by {@link RetryInterceptor}.
 */
export interface BackoffStrategy {
  /**
   * Computes the non-negative sleep duration in milliseconds before the next retry attempt.
   *
   * @param context - Retry attempt number and configured backoff parameters.
   */
  computeDelayMs(context: BackoffContext): number;
}

/**
 * Runtime contract token for injecting or overriding {@link BackoffStrategy} in CDI scopes and `TestDeployment` tests.
 */
export const BackoffStrategy = defineContract<BackoffStrategy>('BackoffStrategy');

/**
 * Default wall-clock {@link ResilienceClock} backed by `Date.now()` and `setTimeout` with immediate `AbortSignal` cleanup.
 */
@Vetoed()
export class SystemResilienceClock implements ResilienceClock {
  /**
   * Returns `Date.now()`.
   */
  public now(): number {
    return Date.now();
  }

  /**
   * Sleeps via `setTimeout`, clearing the timer handle immediately if `signal` aborts.
   */
  public sleep(delayMs: number, signal?: AbortSignal): Promise<void> {
    if (delayMs <= 0 || signal?.aborted === true) {
      return Promise.resolve();
    }
    return new Promise<void>(resolve => {
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, delayMs);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

/**
 * Configuration options for {@link VirtualResilienceClock}.
 */
export type VirtualClockOptions = {
  /**
   * Initial virtual timestamp in milliseconds (defaults to `0`).
   */
  readonly initialTimeMs?: number;

  /**
   * When `true` (default), `sleep(delayMs)` immediately advances virtual time by `delayMs` and resolves on the microtask queue without waiting for `advanceBy`.
   * Set to `false` when manually driving virtual timer deadlines via `advanceBy(ms)` or `setTime(ms)`.
   */
  readonly autoAdvance?: boolean;
};

type ScheduledSleeper = {
  readonly wakeAtMs: number;
  readonly resolve: () => void;
  readonly detachAbort: () => void;
};

/**
 * Deterministic zero-sleep {@link ResilienceClock} for unit and `TestDeployment` integration tests.
 */
@Vetoed()
export class VirtualResilienceClock implements ResilienceClock {
  private currentTimeMs: number;
  private readonly autoAdvance: boolean;
  private readonly delays: number[] = [];
  private readonly sleepers = new Set<ScheduledSleeper>();

  /**
   * Creates a deterministic virtual clock.
   *
   * @param options - Optional initial timestamp and auto-advance mode.
   */
  public constructor(options: VirtualClockOptions = {}) {
    this.currentTimeMs = options.initialTimeMs ?? 0;
    this.autoAdvance = options.autoAdvance ?? true;
  }

  /**
   * Ordered history of sleep durations requested against this clock since construction or last {@link reset}.
   */
  public get recordedDelays(): readonly number[] {
    return this.delays;
  }

  /**
   * Number of pending manual sleepers currently awaiting virtual time advancement.
   */
  public get pendingSleepCount(): number {
    return this.sleepers.size;
  }

  /**
   * Returns the current virtual timestamp in milliseconds.
   */
  public now(): number {
    return this.currentTimeMs;
  }

  /**
   * Records `delayMs` and either auto-advances immediately (`autoAdvance: true`) or schedules wake-up at `now() + delayMs` (`autoAdvance: false`).
   */
  public sleep(delayMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) {
      return Promise.resolve();
    }
    const normalizedDelay = Math.max(0, delayMs);
    if (normalizedDelay > 0 && this.autoAdvance && signal !== undefined) {
      return Promise.resolve().then(() => {
        if (signal.aborted) {
          return;
        }
        this.delays.push(normalizedDelay);
        this.currentTimeMs += normalizedDelay;
      });
    }
    this.delays.push(normalizedDelay);
    if (normalizedDelay === 0 || this.autoAdvance) {
      this.currentTimeMs += normalizedDelay;
      return Promise.resolve();
    }

    return new Promise<void>(resolve => {
      const onAbort = (): void => {
        this.sleepers.delete(entry);
        resolve();
      };
      const entry: ScheduledSleeper = {
        wakeAtMs: this.currentTimeMs + normalizedDelay,
        resolve,
        detachAbort: () => signal?.removeEventListener('abort', onAbort)
      };
      this.sleepers.add(entry);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Advances virtual time forward by `deltaMs` milliseconds and wakes all scheduled sleepers whose deadline has been reached.
   *
   * @param deltaMs - Positive millisecond delta to advance.
   */
  public advanceBy(deltaMs: number): void {
    if (deltaMs <= 0) {
      return;
    }
    this.setTime(this.currentTimeMs + deltaMs);
  }

  /**
   * Moves virtual time forward to `timestampMs` (ignoring values earlier than {@link now}) and flushes due sleepers in deadline order.
   *
   * @param timestampMs - Target monotonic virtual timestamp in milliseconds.
   */
  public setTime(timestampMs: number): void {
    if (timestampMs < this.currentTimeMs) {
      return;
    }
    this.currentTimeMs = timestampMs;
    const due = [...this.sleepers].filter(item => item.wakeAtMs <= this.currentTimeMs);
    due.sort((left, right) => left.wakeAtMs - right.wakeAtMs);
    for (const item of due) {
      this.sleepers.delete(item);
      item.detachAbort();
      item.resolve();
    }
  }

  /**
   * Clears recorded delays and resets virtual time to `initialTimeMs` (defaults to `0`).
   *
   * @param initialTimeMs - New baseline timestamp in milliseconds.
   */
  public reset(initialTimeMs = 0): void {
    this.currentTimeMs = initialTimeMs;
    this.delays.length = 0;
    this.sleepers.clear();
  }
}

/**
 * Standard exponential backoff calculator with optional max-delay clamping and proportional jitter.
 */
@Vetoed()
export class ExponentialBackoffStrategy implements BackoffStrategy {
  /**
   * Creates an exponential backoff calculator.
   *
   * @param randomSource - Uniform `[0, 1)` random number generator used when `jitter > 0` (defaults to `Math.random`).
   */
  public constructor(private readonly randomSource: () => number = Math.random) {}

  /**
   * Computes `baseDelayMs * (multiplier ** (attempt - 1))`, clamped by `maxDelayMs` and perturbed by `jitter`.
   */
  public computeDelayMs(context: BackoffContext): number {
    if (context.baseDelayMs <= 0) {
      return 0;
    }
    const multiplier = context.multiplier ?? 2;
    const scaled = context.baseDelayMs * multiplier ** Math.max(0, context.attempt - 1);
    const capped = context.maxDelayMs !== undefined ? Math.min(scaled, context.maxDelayMs) : scaled;
    const jitter = context.jitter ?? 0;
    if (jitter <= 0) {
      return Math.max(0, Math.round(capped));
    }
    const offset = (this.randomSource() * 2 - 1) * jitter * capped;
    return Math.max(0, Math.round(capped + offset));
  }
}
