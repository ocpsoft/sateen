/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  bindInterceptor,
  CdiDeploymentError,
  type InvocationContext,
  type MethodInterceptor,
  Singleton
} from '@sateen/cdi';
import { isPromiseLike, isResult } from '../result';

/**
 * Callback invoked by {@link FallbackInterceptor} to compute a recovery value when a guarded method fails.
 */
export type FallbackHandler = (failure: unknown, context: InvocationContext<FallbackInput>) => unknown;

/**
 * Structured fallback configuration accepted by {@link Fallback}.
 */
export type FallbackOptions = {
  /**
   * Inline recovery callback invoked with `(failure, context)`.
   */
  readonly fallback?: FallbackHandler;

  /**
   * Name of a sibling method on `context.target` invoked with `(...context.args, failure)`.
   */
  readonly fallbackMethod?: string;

  /**
   * Whether `Result` return values with `ok: false` trigger the fallback handler (defaults to `true`).
   */
  readonly handleResultErr?: boolean;

  /**
   * Optional predicate filtering which thrown errors or `ErrResult.error` values activate the fallback.
   */
  readonly fallbackIf?: (failure: unknown) => boolean;
};

/**
 * Inline {@link FallbackHandler} function or structured {@link FallbackOptions} accepted by `@Fallback(...)`.
 */
export type FallbackInput = FallbackHandler | FallbackOptions;

/**
 * CDI {@link MethodInterceptor} recovering from thrown exceptions and `Result` errors via an inline callback or sibling bean method.
 */
@Singleton()
export class FallbackInterceptor implements MethodInterceptor<FallbackInput> {
  /**
   * Executes `context.proceed()` and delegates matching failures to the configured fallback handler or sibling method.
   */
  public intercept(context: InvocationContext<FallbackInput>): unknown {
    const normalized: FallbackOptions =
      typeof context.options === 'function' ? { fallback: context.options } : context.options;
    const handleResultErr = normalized.handleResultErr ?? true;

    try {
      const outcome = context.proceed();
      if (isPromiseLike(outcome)) {
        return Promise.resolve(outcome).then(
          resolved => {
            if (handleResultErr && isResult(resolved) && !resolved.ok && this.matches(normalized, resolved.error)) {
              return this.invokeFallback(normalized, resolved.error, context);
            }
            return resolved;
          },
          rejected => {
            if (this.matches(normalized, rejected)) {
              return this.invokeFallback(normalized, rejected, context);
            }
            throw rejected;
          }
        );
      }

      if (handleResultErr && isResult(outcome) && !outcome.ok && this.matches(normalized, outcome.error)) {
        return this.invokeFallback(normalized, outcome.error, context);
      }
      return outcome;
    } catch (thrown) {
      if (this.matches(normalized, thrown)) {
        return this.invokeFallback(normalized, thrown, context);
      }
      throw thrown;
    }
  }

  private matches(options: FallbackOptions, failure: unknown): boolean {
    return options.fallbackIf === undefined || options.fallbackIf(failure);
  }

  private invokeFallback(
    options: FallbackOptions,
    failure: unknown,
    context: InvocationContext<FallbackInput>
  ): unknown {
    if (options.fallback !== undefined) {
      return options.fallback(failure, context);
    }
    if (options.fallbackMethod !== undefined) {
      const candidate = (context.target as Record<string, unknown>)[options.fallbackMethod];
      if (typeof candidate === 'function') {
        return (candidate as (...fnArgs: unknown[]) => unknown).apply(context.target, [...context.args, failure]);
      }
    }
    throw new CdiDeploymentError(
      'CONFIGURATION_ERROR',
      `FallbackInterceptor on '${context.className}.${context.methodName}' requires either a fallback function or a valid fallbackMethod on the target bean.`
    );
  }
}

/**
 * Class or method decorator binding {@link FallbackInterceptor} around business methods.
 */
export const Fallback = bindInterceptor<FallbackInput>(FallbackInterceptor);
