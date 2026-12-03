/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

export {
  type BackoffContext,
  BackoffStrategy,
  ExponentialBackoffStrategy,
  ResilienceClock,
  SystemResilienceClock,
  type VirtualClockOptions,
  VirtualResilienceClock
} from './clock';
export {
  CircuitBreakerOpenError,
  type CircuitState,
  ResilienceTimeoutError
} from './errors';
export {
  CircuitBreaker,
  CircuitBreakerInterceptor,
  type CircuitBreakerOptions,
  CircuitBreakerRegistry,
  type CircuitBreakerSnapshot,
  InMemoryCircuitBreakerRegistry,
  type MutableCircuitEntry
} from './interceptors/circuit-breaker-interceptor';
export {
  Fallback,
  type FallbackHandler,
  type FallbackInput,
  FallbackInterceptor,
  type FallbackOptions
} from './interceptors/fallback-interceptor';
export {
  Retry,
  RetryInterceptor,
  type RetryOptions
} from './interceptors/retry-interceptor';
export {
  Timeout,
  type TimeoutErrorContext,
  type TimeoutInput,
  TimeoutInterceptor,
  type TimeoutMode,
  type TimeoutOptions
} from './interceptors/timeout-interceptor';
export {
  type ErrResult,
  err,
  isErr,
  isOk,
  isPromiseLike,
  isResult,
  type OkResult,
  ok,
  type Result,
  type Throws,
  tryAsync,
  trySync,
  unwrapOr
} from './result';
