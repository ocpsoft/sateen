/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { bindInterceptor, type InvocationContext, type MethodInterceptor, Singleton } from '@sateen/cdi';
import {
  type BackoffStrategy,
  ExponentialBackoffStrategy,
  type ResilienceClock,
  SystemResilienceClock
} from '../clock';
import { isPromiseLike, isResult } from '../result';

/**
 * Static retry policy configuration accepted by {@link Retry} (`@Retry(options?)`).
 */
export type RetryOptions = {
  /**
   * Maximum total execution attempts including the initial call (defaults to `3`; values `< 1` clamp to `1`).
   */
  readonly maxAttempts?: number;

  /**
   * Initial backoff sleep duration in milliseconds before the second attempt (defaults to `50`).
   */
  readonly baseDelayMs?: number;

  /**
   * Optional maximum backoff sleep ceiling in milliseconds.
   */
  readonly maxDelayMs?: number;

  /**
   * Exponential delay multiplier between consecutive attempts (defaults to `2`).
   */
  readonly multiplier?: number;

  /**
   * Optional proportional jitter in `[0, 1]` applied to retry delays (defaults to `0`).
   */
  readonly jitter?: number;

  /**
   * Whether `Result` values with `ok: false` trigger retries automatically (defaults to `true`).
   */
  readonly retryOnResultErr?: boolean;

  /**
   * Optional predicate deciding whether `failure` (either a thrown error or `ErrResult.error`) should be retried on `attempt`.
   */
  readonly retryIf?: (failure: unknown, attempt: number) => boolean;
};

const DEFAULT_RETRY_OPTIONS: RetryOptions = {
  maxAttempts: 3,
  baseDelayMs: 50
};

/**
 * CDI {@link MethodInterceptor} retrying transient thrown exceptions and `Result` error branches using injectable {@link ResilienceClock} and {@link BackoffStrategy} collaborators.
 */
@Singleton()
export class RetryInterceptor implements MethodInterceptor<RetryOptions | undefined> {
  private readonly activeClock: ResilienceClock;
  private readonly activeBackoff: BackoffStrategy;

  /**
   * Creates a retry interceptor backed by optional DI-supplied clock and backoff strategies.
   *
   * @param clock - Optional custom or virtual clock (defaults to {@link SystemResilienceClock}).
   * @param backoff - Optional custom backoff strategy (defaults to {@link ExponentialBackoffStrategy}).
   */
  public constructor(clock?: ResilienceClock, backoff?: BackoffStrategy) {
    this.activeClock = clock ?? new SystemResilienceClock();
    this.activeBackoff = backoff ?? new ExponentialBackoffStrategy();
  }

  /**
   * Executes `context.proceed()` up to `maxAttempts` times across synchronous and asynchronous methods.
   */
  public intercept(context: InvocationContext<RetryOptions | undefined>): unknown {
    const opts = context.options ?? DEFAULT_RETRY_OPTIONS;
    const maxAttempts = Math.max(1, opts.maxAttempts ?? 3);
    const retryOnResultErr = opts.retryOnResultErr ?? true;

    let syncAttempt = 1;
    while (true) {
      try {
        const outcome = context.proceed();
        if (isPromiseLike(outcome)) {
          return this.continueAsync(
            Promise.resolve(outcome),
            context,
            opts,
            maxAttempts,
            retryOnResultErr,
            syncAttempt
          );
        }
        if (retryOnResultErr && isResult(outcome) && !outcome.ok) {
          const canRetry =
            syncAttempt < maxAttempts && (opts.retryIf === undefined || opts.retryIf(outcome.error, syncAttempt));
          if (!canRetry) {
            return outcome;
          }
          syncAttempt += 1;
          continue;
        }
        return outcome;
      } catch (thrown) {
        const canRetry = syncAttempt < maxAttempts && (opts.retryIf === undefined || opts.retryIf(thrown, syncAttempt));
        if (!canRetry) {
          throw thrown;
        }
        syncAttempt += 1;
      }
    }
  }

  private async continueAsync(
    firstAttemptPromise: Promise<unknown>,
    context: InvocationContext<RetryOptions | undefined>,
    opts: RetryOptions,
    maxAttempts: number,
    retryOnResultErr: boolean,
    initialAttempt: number
  ): Promise<unknown> {
    let attempt = initialAttempt;
    let currentPromise = firstAttemptPromise;

    while (true) {
      try {
        const resolved = await currentPromise;
        if (retryOnResultErr && isResult(resolved) && !resolved.ok) {
          const canRetry =
            attempt < maxAttempts && (opts.retryIf === undefined || opts.retryIf(resolved.error, attempt));
          if (!canRetry) {
            return resolved;
          }
          await this.sleepBeforeRetry(attempt, opts);
          attempt += 1;
          currentPromise = Promise.resolve().then(() => context.proceed());
          continue;
        }
        return resolved;
      } catch (rejected) {
        const canRetry = attempt < maxAttempts && (opts.retryIf === undefined || opts.retryIf(rejected, attempt));
        if (!canRetry) {
          throw rejected;
        }
        await this.sleepBeforeRetry(attempt, opts);
        attempt += 1;
        currentPromise = Promise.resolve().then(() => context.proceed());
      }
    }
  }

  private sleepBeforeRetry(attempt: number, opts: RetryOptions): Promise<void> {
    const delayMs = this.activeBackoff.computeDelayMs({
      attempt,
      baseDelayMs: opts.baseDelayMs ?? 50,
      maxDelayMs: opts.maxDelayMs,
      multiplier: opts.multiplier,
      jitter: opts.jitter
    });
    return this.activeClock.sleep(delayMs);
  }
}

/**
 * Class or method decorator binding {@link RetryInterceptor} around business methods.
 */
export const Retry = bindInterceptor<RetryOptions>(RetryInterceptor, {
  maxAttempts: 3,
  baseDelayMs: 50
});
