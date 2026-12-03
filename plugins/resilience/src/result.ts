/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Successful branch of a discriminated {@link Result}.
 */
export type OkResult<ValueType> = {
  /**
   * Discriminant indicating a successful computation.
   */
  readonly ok: true;

  /**
   * Resolved success value.
   */
  readonly value: ValueType;
};

/**
 * Failure branch of a discriminated {@link Result}.
 */
export type ErrResult<ErrorType> = {
  /**
   * Discriminant indicating a failed computation.
   */
  readonly ok: false;

  /**
   * Domain failure payload.
   */
  readonly error: ErrorType;
};

/**
 * Lightweight discriminated union representing either a successful `OkResult<ValueType>` or a failed `ErrResult<ErrorType>`.
 */
export type Result<ValueType, ErrorType = Error> = OkResult<ValueType> | ErrResult<ErrorType>;

/**
 * Erased compile-time error-channel brand declaring the checked domain error union `ErrorUnion` that a method or function may throw.
 *
 * At runtime and to TypeScript's structural type-checker, `Throws<ReturnType, ErrorUnion>` resolves directly to `ReturnType`
 * (including inside `async` methods via `Promise<Throws<Value, Err>>` or on interfaces via `Throws<Promise<Value>, Err>`),
 * while preserving the declared error union in the AST for `ThrowsValidationExtension` and `@sateen/cdi/ts-plugin`.
 */
export type Throws<ReturnType, _ErrorUnion> = ReturnType;

/**
 * Creates a successful `OkResult<void>` without a payload.
 */
export function ok(): OkResult<void>;

/**
 * Creates a successful `OkResult<ValueType>` wrapping `value`.
 *
 * @param value - Success payload.
 */
export function ok<ValueType>(value: ValueType): OkResult<ValueType>;

export function ok<ValueType>(value?: ValueType): OkResult<ValueType> {
  return { ok: true, value: value as ValueType };
}

/**
 * Creates a failed `ErrResult<ErrorType>` wrapping `error`.
 *
 * @param error - Failure payload.
 */
export function err<ErrorType>(error: ErrorType): ErrResult<ErrorType> {
  return { ok: false, error };
}

/**
 * Type guard narrowing `result` to {@link OkResult}.
 *
 * @param result - Result instance to inspect.
 */
export function isOk<ValueType, ErrorType>(result: Result<ValueType, ErrorType>): result is OkResult<ValueType> {
  return result.ok;
}

/**
 * Type guard narrowing `result` to {@link ErrResult}.
 *
 * @param result - Result instance to inspect.
 */
export function isErr<ValueType, ErrorType>(result: Result<ValueType, ErrorType>): result is ErrResult<ErrorType> {
  return !result.ok;
}

/**
 * Runtime structural check determining whether an arbitrary return value conforms to {@link Result}.
 *
 * @param candidate - Arbitrary value returned by an intercepted method.
 */
export function isResult(candidate: unknown): candidate is Result<unknown, unknown> {
  if (typeof candidate !== 'object' || candidate === null || !('ok' in candidate)) {
    return false;
  }
  const flag = (candidate as { readonly ok: unknown }).ok;
  if (flag === true) {
    return 'value' in candidate;
  }
  if (flag === false) {
    return 'error' in candidate;
  }
  return false;
}

/**
 * Returns `result.value` when `result.ok` is `true`, or `fallbackValue` otherwise.
 *
 * @param result - Discriminated result to unwrap.
 * @param fallbackValue - Default value returned when `result` is an error branch.
 */
export function unwrapOr<ValueType, ErrorType>(
  result: Result<ValueType, ErrorType>,
  fallbackValue: ValueType
): ValueType {
  return result.ok ? result.value : fallbackValue;
}

/**
 * Executes synchronous `fn` and captures either its return value as `ok(value)` or any thrown exception as `err(...)`.
 *
 * @param fn - Synchronous callback that may throw.
 * @param mapError - Optional mapper converting the caught `unknown` value into `ErrorType`.
 */
export function trySync<ValueType, ErrorType = unknown>(
  fn: () => ValueType,
  mapError?: (cause: unknown) => ErrorType
): Result<ValueType, ErrorType> {
  try {
    return ok(fn());
  } catch (cause) {
    return err(mapError !== undefined ? mapError(cause) : (cause as ErrorType));
  }
}

/**
 * Executes asynchronous (or synchronous) `fn` and captures either its resolved value as `ok(value)` or any thrown/rejected error as `err(...)`.
 *
 * @param fn - Asynchronous or synchronous callback that may throw or reject.
 * @param mapError - Optional mapper converting the caught `unknown` cause into `ErrorType`.
 */
export async function tryAsync<ValueType, ErrorType = unknown>(
  fn: () => Promise<ValueType> | ValueType,
  mapError?: (cause: unknown) => ErrorType
): Promise<Result<ValueType, ErrorType>> {
  try {
    const resolved = await fn();
    return ok(resolved);
  } catch (cause) {
    return err(mapError !== undefined ? mapError(cause) : (cause as ErrorType));
  }
}

/**
 * Internal type guard detecting `PromiseLike` values returned by `InvocationContext.proceed()`.
 *
 * @param candidate - Return value from an intercepted method.
 */
export function isPromiseLike(candidate: unknown): candidate is PromiseLike<unknown> {
  return (
    (typeof candidate === 'object' || typeof candidate === 'function') &&
    candidate !== null &&
    typeof (candidate as { readonly then?: unknown }).then === 'function'
  );
}
