/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  bindInterceptor,
  defineContract,
  type InvocationContext,
  type MethodInterceptor,
  Singleton,
  Vetoed
} from '@sateen/cdi';
import { type ResilienceClock, SystemResilienceClock } from '../clock';
import { CircuitBreakerOpenError, type CircuitState } from '../errors';
import { err, isPromiseLike, isResult } from '../result';

/**
 * Read-only point-in-time diagnostic snapshot of a single circuit breaker state machine.
 */
export type CircuitBreakerSnapshot = {
  /**
   * Unique circuit identifier.
   */
  readonly key: string;

  /**
   * Current state (`'closed'`, `'open'`, or `'half-open'`).
   */
  readonly state: CircuitState;

  /**
   * Consecutive failures recorded in the current `'closed'` window.
   */
  readonly consecutiveFailures: number;

  /**
   * Number of probe calls currently in flight while `'half-open'`.
   */
  readonly halfOpenInFlight: number;

  /**
   * Number of completed successful probes in the current `'half-open'` window.
   */
  readonly halfOpenSuccesses: number;

  /**
   * Timestamp in milliseconds when the circuit most recently transitioned to `'open'`.
   */
  readonly openedAtMs: number | undefined;
};

/**
 * Static configuration accepted by {@link CircuitBreaker} (`@CircuitBreaker(options?)`).
 */
export type CircuitBreakerOptions = {
  /**
   * Explicit circuit key shared across methods if desired (defaults to `'<ClassName>.<methodName>'`).
   */
  readonly name?: string;

  /**
   * Consecutive failure count in `'closed'` state that trips the circuit `'open'` (defaults to `5`).
   */
  readonly failureThreshold?: number;

  /**
   * Cooldown duration in milliseconds before an `'open'` circuit transitions to `'half-open'` (defaults to `30000`).
   */
  readonly resetTimeoutMs?: number;

  /**
   * Maximum concurrent probe invocations permitted while `'half-open'` (defaults to `1`).
   */
  readonly halfOpenMaxCalls?: number;

  /**
   * Successful probe count required in `'half-open'` state to close the circuit (defaults to `halfOpenMaxCalls`).
   */
  readonly halfOpenSuccessThreshold?: number;

  /**
   * Whether short-circuited calls throw/reject {@link CircuitBreakerOpenError} (`'throw'`, default) or return `err(CircuitBreakerOpenError)` (`'result'`).
   */
  readonly mode?: 'throw' | 'result';

  /**
   * Optional hint forcing short-circuited open responses to wrap in `Promise` before any initial invocation has been observed.
   */
  readonly async?: boolean;

  /**
   * Whether `Result` return values with `ok: false` count as circuit failures (defaults to `true`).
   */
  readonly tripOnResultErr?: boolean;

  /**
   * Optional predicate deciding whether `failure` counts toward tripping or re-opening the circuit.
   */
  readonly recordFailureIf?: (failure: unknown) => boolean;
};

/**
 * Mutable internal state record managed by {@link CircuitBreakerRegistry}.
 */
export type MutableCircuitEntry = {
  /**
   * Current operational state (`'closed'`, `'open'`, or `'half-open'`).
   */
  state: CircuitState;

  /**
   * Consecutive counted failures recorded in the current `'closed'` window.
   */
  consecutiveFailures: number;

  /**
   * Number of concurrent probe calls currently executing in `'half-open'` state.
   */
  halfOpenInFlight: number;

  /**
   * Number of probe calls that have succeeded in the current `'half-open'` window.
   */
  halfOpenSuccesses: number;

  /**
   * Timestamp in milliseconds when the circuit transitioned to `'open'`, or `undefined` when `'closed'`.
   */
  openedAtMs: number | undefined;

  /**
   * Whether at least one invocation on this circuit returned a `PromiseLike` outcome.
   */
  observedAsync: boolean;
};

/**
 * Injectable state store managing circuit breaker state machines per circuit key within a CDI container.
 */
export interface CircuitBreakerRegistry {
  /**
   * Retrieves or initializes the mutable state entry for `key`.
   */
  getOrCreateEntry(key: string): MutableCircuitEntry;

  /**
   * Returns an immutable point-in-time {@link CircuitBreakerSnapshot} for `key`, or `undefined` if never accessed.
   */
  getSnapshot(key: string): CircuitBreakerSnapshot | undefined;

  /**
   * Clears state for a single circuit `key`.
   */
  reset(key: string): void;

  /**
   * Clears all tracked circuit entries.
   */
  resetAll(): void;
}

/**
 * Runtime contract token for injecting or inspecting {@link CircuitBreakerRegistry} inside CDI scopes and `TestDeployment` tests.
 */
export const CircuitBreakerRegistry = defineContract<CircuitBreakerRegistry>('CircuitBreakerRegistry');

/**
 * Default container-scoped in-memory {@link CircuitBreakerRegistry}.
 */
@Vetoed()
export class InMemoryCircuitBreakerRegistry implements CircuitBreakerRegistry {
  private readonly entries = new Map<string, MutableCircuitEntry>();

  /**
   * Returns the existing entry for `key` or initializes a fresh `'closed'` entry.
   */
  public getOrCreateEntry(key: string): MutableCircuitEntry {
    let entry = this.entries.get(key);
    if (entry === undefined) {
      entry = {
        state: 'closed',
        consecutiveFailures: 0,
        halfOpenInFlight: 0,
        halfOpenSuccesses: 0,
        openedAtMs: undefined,
        observedAsync: false
      };
      this.entries.set(key, entry);
    }
    return entry;
  }

  /**
   * Reads an immutable snapshot for `key` if present.
   */
  public getSnapshot(key: string): CircuitBreakerSnapshot | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return undefined;
    }
    return {
      key,
      state: entry.state,
      consecutiveFailures: entry.consecutiveFailures,
      halfOpenInFlight: entry.halfOpenInFlight,
      halfOpenSuccesses: entry.halfOpenSuccesses,
      openedAtMs: entry.openedAtMs
    };
  }

  /**
   * Removes circuit state for `key`.
   */
  public reset(key: string): void {
    this.entries.delete(key);
  }

  /**
   * Removes all tracked circuit states.
   */
  public resetAll(): void {
    this.entries.clear();
  }
}

const DEFAULT_CIRCUIT_OPTIONS: CircuitBreakerOptions = {
  failureThreshold: 5,
  resetTimeoutMs: 30_000,
  halfOpenMaxCalls: 1
};

/**
 * CDI {@link MethodInterceptor} implementing a three-state (`closed -> open -> half-open`) circuit breaker across thrown exceptions and `Result` errors.
 */
@Singleton()
export class CircuitBreakerInterceptor implements MethodInterceptor<CircuitBreakerOptions | undefined> {
  private readonly activeClock: ResilienceClock;
  private readonly activeRegistry: CircuitBreakerRegistry;

  /**
   * Creates a circuit breaker interceptor backed by optional DI-supplied clock and registry instances.
   *
   * @param clock - Optional custom or virtual clock (defaults to {@link SystemResilienceClock}).
   * @param registry - Optional shared circuit state registry (defaults to {@link InMemoryCircuitBreakerRegistry}).
   */
  public constructor(clock?: ResilienceClock, registry?: CircuitBreakerRegistry) {
    this.activeClock = clock ?? new SystemResilienceClock();
    this.activeRegistry = registry ?? new InMemoryCircuitBreakerRegistry();
  }

  /**
   * Guards `context.proceed()` with the configured `closed -> open -> half-open` state machine.
   */
  public intercept(context: InvocationContext<CircuitBreakerOptions | undefined>): unknown {
    const opts = context.options ?? DEFAULT_CIRCUIT_OPTIONS;
    const key = opts.name ?? `${context.className}.${context.methodName}`;
    const failureThreshold = Math.max(1, opts.failureThreshold ?? 5);
    const resetTimeoutMs = Math.max(0, opts.resetTimeoutMs ?? 30_000);
    const halfOpenMaxCalls = Math.max(1, opts.halfOpenMaxCalls ?? 1);
    const halfOpenSuccessThreshold = Math.max(1, opts.halfOpenSuccessThreshold ?? halfOpenMaxCalls);
    const tripOnResultErr = opts.tripOnResultErr ?? true;
    const mode = opts.mode ?? 'throw';

    const entry = this.activeRegistry.getOrCreateEntry(key);
    const nowMs = this.activeClock.now();

    if (entry.state === 'open') {
      const elapsedMs = nowMs - (entry.openedAtMs as number);
      if (elapsedMs < resetTimeoutMs) {
        return this.shortCircuit(
          new CircuitBreakerOpenError(key, 'open', resetTimeoutMs - elapsedMs),
          mode,
          opts.async ?? entry.observedAsync
        );
      }
      entry.state = 'half-open';
      entry.halfOpenInFlight = 0;
      entry.halfOpenSuccesses = 0;
    }

    const enteredAsHalfOpen = entry.state === 'half-open';
    if (enteredAsHalfOpen) {
      if (entry.halfOpenInFlight >= halfOpenMaxCalls) {
        return this.shortCircuit(
          new CircuitBreakerOpenError(key, 'half-open', 0),
          mode,
          opts.async ?? entry.observedAsync
        );
      }
      entry.halfOpenInFlight += 1;
    }

    try {
      const outcome = context.proceed();
      if (isPromiseLike(outcome)) {
        entry.observedAsync = true;
        return Promise.resolve(outcome).then(
          resolved => {
            this.handleResolvedValue(
              entry,
              resolved,
              enteredAsHalfOpen,
              failureThreshold,
              halfOpenSuccessThreshold,
              tripOnResultErr,
              opts.recordFailureIf
            );
            return resolved;
          },
          rejected => {
            this.handleFailure(entry, rejected, enteredAsHalfOpen, failureThreshold, opts.recordFailureIf);
            throw rejected;
          }
        );
      }

      this.handleResolvedValue(
        entry,
        outcome,
        enteredAsHalfOpen,
        failureThreshold,
        halfOpenSuccessThreshold,
        tripOnResultErr,
        opts.recordFailureIf
      );
      return outcome;
    } catch (thrown) {
      this.handleFailure(entry, thrown, enteredAsHalfOpen, failureThreshold, opts.recordFailureIf);
      throw thrown;
    }
  }

  private shortCircuit(openError: CircuitBreakerOpenError, mode: 'throw' | 'result', asAsync: boolean): unknown {
    if (mode === 'result') {
      return asAsync ? Promise.resolve(err(openError)) : err(openError);
    }
    if (asAsync) {
      return Promise.reject(openError);
    }
    throw openError;
  }

  private handleResolvedValue(
    entry: MutableCircuitEntry,
    value: unknown,
    enteredAsHalfOpen: boolean,
    failureThreshold: number,
    halfOpenSuccessThreshold: number,
    tripOnResultErr: boolean,
    recordFailureIf: ((failure: unknown) => boolean) | undefined
  ): void {
    if (tripOnResultErr && isResult(value) && !value.ok) {
      this.handleFailure(entry, value.error, enteredAsHalfOpen, failureThreshold, recordFailureIf);
      return;
    }
    this.recordSuccess(entry, enteredAsHalfOpen, halfOpenSuccessThreshold);
  }

  private recordSuccess(
    entry: MutableCircuitEntry,
    enteredAsHalfOpen: boolean,
    halfOpenSuccessThreshold: number
  ): void {
    if (enteredAsHalfOpen) {
      entry.halfOpenInFlight = Math.max(0, entry.halfOpenInFlight - 1);
      entry.halfOpenSuccesses += 1;
      if (entry.halfOpenSuccesses >= halfOpenSuccessThreshold) {
        entry.state = 'closed';
        entry.consecutiveFailures = 0;
        entry.halfOpenInFlight = 0;
        entry.halfOpenSuccesses = 0;
        entry.openedAtMs = undefined;
      }
      return;
    }
    entry.consecutiveFailures = 0;
  }

  private handleFailure(
    entry: MutableCircuitEntry,
    failure: unknown,
    enteredAsHalfOpen: boolean,
    failureThreshold: number,
    recordFailureIf: ((failure: unknown) => boolean) | undefined
  ): void {
    const counted = recordFailureIf === undefined || recordFailureIf(failure);
    if (enteredAsHalfOpen) {
      entry.halfOpenInFlight = Math.max(0, entry.halfOpenInFlight - 1);
      if (counted) {
        entry.state = 'open';
        entry.openedAtMs = this.activeClock.now();
        entry.halfOpenInFlight = 0;
        entry.halfOpenSuccesses = 0;
      }
      return;
    }
    if (!counted) {
      return;
    }
    entry.consecutiveFailures += 1;
    if (entry.consecutiveFailures >= failureThreshold) {
      entry.state = 'open';
      entry.openedAtMs = this.activeClock.now();
    }
  }
}

/**
 * Class or method decorator binding {@link CircuitBreakerInterceptor} around business methods.
 */
export const CircuitBreaker = bindInterceptor<CircuitBreakerOptions>(CircuitBreakerInterceptor, {
  failureThreshold: 5,
  resetTimeoutMs: 30_000,
  halfOpenMaxCalls: 1
});
