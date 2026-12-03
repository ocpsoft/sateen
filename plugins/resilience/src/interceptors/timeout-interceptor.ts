/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { bindInterceptor, type InvocationContext, type MethodInterceptor, Singleton } from '@sateen/cdi';
import { type ResilienceClock, SystemResilienceClock } from '../clock';
import { ResilienceTimeoutError } from '../errors';
import { err, isPromiseLike } from '../result';

/**
 * Failure reporting mode when a `@Timeout` deadline expires (`'throw'` rejects/throws, `'result'` returns `err(...)`).
 */
export type TimeoutMode = 'throw' | 'result';

/**
 * Metadata supplied to custom {@link TimeoutOptions.createError} factories on deadline expiry.
 */
export type TimeoutErrorContext = {
  /**
   * Intercepted bean class name.
   */
  readonly className: string;

  /**
   * Intercepted method name.
   */
  readonly methodName: string;

  /**
   * Configured deadline in milliseconds.
   */
  readonly timeoutMs: number;
};

/**
 * Detailed timeout configuration accepted by {@link Timeout}.
 */
export type TimeoutOptions = {
  /**
   * Maximum allowed execution duration in milliseconds.
   */
  readonly timeoutMs: number;

  /**
   * Whether to throw/reject (`'throw'`, default) or return an `ErrResult` (`'result'`) on timeout.
   */
  readonly mode?: TimeoutMode;

  /**
   * Optional factory building a custom domain error when the deadline expires (defaults to {@link ResilienceTimeoutError}).
   */
  readonly createError?: (context: TimeoutErrorContext) => unknown;
};

/**
 * Shorthand millisecond number or structured {@link TimeoutOptions} accepted by `@Timeout(...)`.
 */
export type TimeoutInput = number | TimeoutOptions;

/**
 * CDI {@link MethodInterceptor} enforcing execution deadlines using an injectable {@link ResilienceClock} and `AbortController` timer cleanup.
 */
@Singleton()
export class TimeoutInterceptor implements MethodInterceptor<TimeoutInput> {
  private readonly activeClock: ResilienceClock;

  /**
   * Creates a timeout interceptor backed by an optional DI-supplied {@link ResilienceClock}.
   *
   * @param clock - Optional custom or virtual clock (defaults to {@link SystemResilienceClock}).
   */
  public constructor(clock?: ResilienceClock) {
    this.activeClock = clock ?? new SystemResilienceClock();
  }

  /**
   * Enforces the configured deadline across asynchronous `Promise` outcomes and synchronous calls.
   */
  public intercept(context: InvocationContext<TimeoutInput>): unknown {
    const normalized: TimeoutOptions =
      typeof context.options === 'number' ? { timeoutMs: context.options } : context.options;
    const mode: TimeoutMode = normalized.mode ?? 'throw';
    const startMs = this.activeClock.now();
    const outcome = context.proceed();

    if (isPromiseLike(outcome)) {
      return this.raceAsync(Promise.resolve(outcome), context.className, context.methodName, normalized, mode);
    }

    const elapsedMs = this.activeClock.now() - startMs;
    if (elapsedMs > normalized.timeoutMs) {
      const failure = this.buildFailure(context.className, context.methodName, normalized);
      if (mode === 'result') {
        return err(failure);
      }
      throw failure;
    }
    return outcome;
  }

  private raceAsync(
    targetPromise: Promise<unknown>,
    className: string,
    methodName: string,
    options: TimeoutOptions,
    mode: TimeoutMode
  ): Promise<unknown> {
    const abortController = new AbortController();
    return new Promise<unknown>((resolve, reject) => {
      let settled = false;

      targetPromise.then(
        value => {
          settled = true;
          abortController.abort();
          resolve(value);
        },
        reason => {
          settled = true;
          abortController.abort();
          reject(reason);
        }
      );

      void this.activeClock.sleep(options.timeoutMs, abortController.signal).then(() => {
        if (settled || abortController.signal.aborted) {
          return;
        }
        settled = true;
        const failure = this.buildFailure(className, methodName, options);
        if (mode === 'result') {
          resolve(err(failure));
          return;
        }
        reject(failure);
      });
    });
  }

  private buildFailure(className: string, methodName: string, options: TimeoutOptions): unknown {
    if (options.createError !== undefined) {
      return options.createError({
        className,
        methodName,
        timeoutMs: options.timeoutMs
      });
    }
    return new ResilienceTimeoutError(className, methodName, options.timeoutMs);
  }
}

/**
 * Class or method decorator binding {@link TimeoutInterceptor} around business methods.
 */
export const Timeout = bindInterceptor<TimeoutInput>(TimeoutInterceptor);
