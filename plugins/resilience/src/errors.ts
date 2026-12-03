/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Operational state of a {@link CircuitBreakerInterceptor} state machine.
 */
export type CircuitState = 'closed' | 'open' | 'half-open';

/**
 * Thrown (or wrapped in `ErrResult` when `mode: 'result'`) when an intercepted `@Timeout` invocation exceeds its configured deadline.
 */
export class ResilienceTimeoutError extends Error {
  /**
   * Creates a timeout error anchored to the intercepted bean method.
   *
   * @param className - Target bean class name.
   * @param methodName - Target method name.
   * @param timeoutMs - Deadline in milliseconds that was exceeded.
   */
  public constructor(
    public readonly className: string,
    public readonly methodName: string,
    public readonly timeoutMs: number
  ) {
    super(`Invocation '${className}.${methodName}' timed out after ${timeoutMs}ms.`);
    this.name = 'ResilienceTimeoutError';
  }
}

/**
 * Thrown (or wrapped in `ErrResult` when `mode: 'result'`) when a `@CircuitBreaker` short-circuits an incoming call in `'open'` or saturated `'half-open'` state.
 */
export class CircuitBreakerOpenError extends Error {
  /**
   * Creates an open-circuit rejection error.
   *
   * @param circuitKey - Unique circuit identifier (`'<ClassName>.<methodName>'` or explicit `options.name`).
   * @param state - Active circuit state (`'open'` or `'half-open'`).
   * @param remainingResetMs - Remaining cooldown milliseconds before probing resumes (`0` when saturated in `'half-open'`).
   */
  public constructor(
    public readonly circuitKey: string,
    public readonly state: CircuitState,
    public readonly remainingResetMs: number
  ) {
    super(`Circuit breaker '${circuitKey}' is ${state} (remaining cooldown: ${remainingResetMs}ms).`);
    this.name = 'CircuitBreakerOpenError';
  }
}
