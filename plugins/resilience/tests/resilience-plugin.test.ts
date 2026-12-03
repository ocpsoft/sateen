/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CdiDeploymentError } from '@sateen/cdi';
import { IncrementalContainerCompiler } from '@sateen/cdi/codegen';
import initSateenPlugin from '@sateen/cdi/ts-plugin';
import { TestDeployment } from '@sateen/test-harness';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createAutoDiscoveredCdiExtension,
  createThrowsValidationExtension,
  ThrowsValidationExtension
} from '../src/codegen';
import {
  CircuitBreaker,
  CircuitBreakerInterceptor,
  CircuitBreakerOpenError,
  CircuitBreakerRegistry,
  ExponentialBackoffStrategy,
  err,
  Fallback,
  FallbackInterceptor,
  InMemoryCircuitBreakerRegistry,
  isErr,
  isOk,
  isResult,
  ok,
  ResilienceClock,
  ResilienceTimeoutError,
  type Result,
  RetryInterceptor,
  SystemResilienceClock,
  Timeout,
  TimeoutInterceptor,
  tryAsync,
  trySync,
  unwrapOr,
  VirtualResilienceClock
} from '../src/index';
import {
  FlakyBillingClient,
  InjectableVirtualClock,
  PaymentDeclinedError,
  ResilientInventoryGateway,
  TransientNetworkError
} from './fixtures/resilience-fixtures';

describe('@sateen/plugin-resilience', () => {
  const tempDirs: string[] = [];

  const createTempProject = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sateen-resilience-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  describe('discriminated Result helpers', () => {
    it('constructs, narrows, unwraps, and captures sync and async executions into Result values', async () => {
      const voidOk = ok();
      expect(voidOk).toEqual({ ok: true, value: undefined });
      expect(isOk(voidOk)).toBe(true);
      expect(isErr(voidOk)).toBe(false);

      const numOk = ok(123);
      const strErr = err('boom');
      expect(unwrapOr(numOk, 0)).toBe(123);
      expect(unwrapOr(strErr, 99)).toBe(99);
      expect(isErr(strErr)).toBe(true);
      expect(isOk(strErr)).toBe(false);

      expect(isResult(numOk)).toBe(true);
      expect(isResult(strErr)).toBe(true);
      expect(isResult(null)).toBe(false);
      expect(isResult('plain')).toBe(false);
      expect(isResult({ ok: 'yes', value: 1 })).toBe(false);
      expect(isResult({ ok: true })).toBe(false);
      expect(isResult({ ok: false })).toBe(false);

      expect(trySync(() => JSON.parse('{"count":7}') as { count: number })).toEqual({
        ok: true,
        value: { count: 7 }
      });
      const rawSyncErr = trySync(() => {
        throw new Error('bad-json');
      });
      expect(isErr(rawSyncErr) && rawSyncErr.error instanceof Error).toBe(true);
      expect(
        trySync(
          () => {
            throw new Error('raw');
          },
          cause => `mapped:${(cause as Error).message}`
        )
      ).toEqual({ ok: false, error: 'mapped:raw' });

      expect(await tryAsync(() => 'immediate')).toEqual({ ok: true, value: 'immediate' });
      expect(await tryAsync(async () => 55)).toEqual({ ok: true, value: 55 });
      const rawAsyncErr = await tryAsync(async () => {
        throw new Error('async-fail');
      });
      expect(isErr(rawAsyncErr) && rawAsyncErr.error instanceof Error).toBe(true);
      expect(
        await tryAsync(
          async () => {
            throw new Error('upstream');
          },
          cause => `async:${(cause as Error).message}`
        )
      ).toEqual({ ok: false, error: 'async:upstream' });
    });
  });

  describe('ResilienceClock and ExponentialBackoffStrategy', () => {
    it('supports system sleep/abort, virtual manual & auto-advancing clocks, and bounded jitter backoff', async () => {
      const sysClock = new SystemResilienceClock();
      expect(sysClock.now()).toBeGreaterThan(0);
      await sysClock.sleep(0);
      await sysClock.sleep(2);
      await sysClock.sleep(2, new AbortController().signal);

      const defaultVirtualClock = new VirtualResilienceClock();
      expect(defaultVirtualClock.now()).toBe(0);

      const preAborted = new AbortController();
      preAborted.abort();
      await sysClock.sleep(10_000, preAborted.signal);

      const midAbort = new AbortController();
      const pendingSysSleep = sysClock.sleep(10_000, midAbort.signal);
      midAbort.abort();
      await pendingSysSleep;

      const manualClock = new VirtualResilienceClock({ autoAdvance: false, initialTimeMs: 500 });
      expect(manualClock.now()).toBe(500);
      await manualClock.sleep(0);

      const preAbortedVirtual = new AbortController();
      preAbortedVirtual.abort();
      await manualClock.sleep(100, preAbortedVirtual.signal);
      expect(manualClock.pendingSleepCount).toBe(0);

      const cancelSleepCtrl = new AbortController();
      let cancelledResolved = false;
      const cancelledPromise = manualClock.sleep(200, cancelSleepCtrl.signal).then(() => {
        cancelledResolved = true;
      });
      expect(manualClock.pendingSleepCount).toBe(1);
      cancelSleepCtrl.abort();
      await cancelledPromise;
      expect(cancelledResolved).toBe(true);
      expect(manualClock.pendingSleepCount).toBe(0);

      const wakeOrder: number[] = [];
      const firstTimer = manualClock.sleep(100).then(() => wakeOrder.push(manualClock.now()));
      const secondTimer = manualClock.sleep(250).then(() => wakeOrder.push(manualClock.now()));
      manualClock.advanceBy(-10);
      expect(manualClock.now()).toBe(500);
      manualClock.advanceBy(100);
      await firstTimer;
      expect(wakeOrder).toEqual([600]);
      manualClock.setTime(400);
      expect(manualClock.now()).toBe(600);
      manualClock.setTime(800);
      await secondTimer;
      expect(wakeOrder).toEqual([600, 800]);
      expect(manualClock.recordedDelays).toEqual([0, 200, 100, 250]);

      manualClock.reset(0);
      expect(manualClock.now()).toBe(0);
      expect(manualClock.recordedDelays).toEqual([]);
      manualClock.reset();
      expect(manualClock.now()).toBe(0);

      const autoSignalClock = new VirtualResilienceClock({ autoAdvance: true, initialTimeMs: 10 });
      await autoSignalClock.sleep(40, new AbortController().signal);
      expect(autoSignalClock.now()).toBe(50);
      expect(autoSignalClock.recordedDelays).toEqual([40]);

      const defaultBackoff = new ExponentialBackoffStrategy();
      expect(defaultBackoff.computeDelayMs({ attempt: 1, baseDelayMs: 0 })).toBe(0);
      expect(defaultBackoff.computeDelayMs({ attempt: 3, baseDelayMs: 50, multiplier: 2, maxDelayMs: 150 })).toBe(150);

      const fixedRandomBackoff = new ExponentialBackoffStrategy(() => 0.5);
      expect(
        fixedRandomBackoff.computeDelayMs({
          attempt: 2,
          baseDelayMs: 100,
          multiplier: 2,
          jitter: 0.5
        })
      ).toBe(200);
      const maxRandomBackoff = new ExponentialBackoffStrategy(() => 1);
      expect(
        maxRandomBackoff.computeDelayMs({
          attempt: 1,
          baseDelayMs: 100,
          jitter: 0.2
        })
      ).toBe(120);
    });
  });

  describe('@Retry MethodInterceptor', () => {
    it('retries transient thrown exceptions and Result errors using injected VirtualResilienceClock without sleeping', async () => {
      await using deployment = await TestDeployment.create()
        .addClasses(FlakyBillingClient, RetryInterceptor, InjectableVirtualClock)
        .boot();

      const client = deployment.get(FlakyBillingClient);
      const clock = deployment.get(ResilienceClock) as InjectableVirtualClock;

      await expect(client.chargeWithThrow('transient-twice')).resolves.toBe('paid-on-3');
      expect(client.attempts).toBe(3);
      expect(clock.recordedDelays).toEqual([25, 50]);

      client.attempts = 0;
      await expect(client.chargeWithThrow('declined')).rejects.toThrow(PaymentDeclinedError);
      expect(client.attempts).toBe(1);

      client.attempts = 0;
      await expect(client.chargeWithThrow('always-transient')).rejects.toThrow('attempt-3');
      expect(client.attempts).toBe(3);

      expect(await client.chargeWithResult('recover')).toEqual({ ok: true, value: 'settled-2' });
      client.resultAttempts = 0;
      expect(await client.chargeWithResult('fatal')).toEqual({ ok: false, error: 'fatal' });
      expect(client.resultAttempts).toBe(1);

      client.resultAttempts = 0;
      expect(await client.chargeWithResult('exhaust')).toEqual({ ok: false, error: 'transient-3' });
      expect(client.resultAttempts).toBe(3);

      client.resultAttempts = 0;
      expect(await client.passThroughErrResult()).toEqual({ ok: false, error: 'not-retried' });
      expect(client.resultAttempts).toBe(1);

      expect(client.computeSync(2)).toEqual({ ok: true, value: 42 });
      client.syncAttempts = 0;
      expect(client.computeSync(5)).toEqual({ ok: false, error: 'sync-err-3' });

      client.syncAttempts = 0;
      expect(client.computeSyncThrowing('recover')).toBe(99);
      client.syncAttempts = 0;
      expect(() => client.computeSyncThrowing('declined')).toThrow(PaymentDeclinedError);
      client.syncAttempts = 0;
      expect(() => client.computeSyncThrowing('exhaust')).toThrow(TransientNetworkError);

      await expect(client.defaultRetrySuccess()).resolves.toBe('default-ok');

      const directRetry = new RetryInterceptor();
      let clampedRuns = 0;
      const clampedOut = directRetry.intercept({
        className: 'Direct',
        methodName: 'once',
        target: {},
        args: [],
        options: { maxAttempts: 0, baseDelayMs: 0 },
        proceed: () => {
          clampedRuns += 1;
          return 'single-run';
        }
      });
      expect(clampedOut).toBe('single-run');
      expect(clampedRuns).toBe(1);

      const fastVirtualRetry = new RetryInterceptor(new VirtualResilienceClock({ autoAdvance: true }));
      expect(
        fastVirtualRetry.intercept({
          className: 'Direct',
          methodName: 'undefinedOpts',
          target: {},
          args: [],
          options: undefined,
          proceed: () => 'default-sync'
        })
      ).toBe('default-sync');

      let syncRetryPredCalls = 0;
      expect(
        fastVirtualRetry.intercept({
          className: 'Direct',
          methodName: 'syncPred',
          target: {},
          args: [],
          options: { retryIf: failure => failure === 'retry-me' },
          proceed: () => {
            syncRetryPredCalls += 1;
            return syncRetryPredCalls === 1 ? err('retry-me') : err('stop-here');
          }
        })
      ).toEqual({ ok: false, error: 'stop-here' });

      let defaultDelayAsyncRuns = 0;
      await expect(
        fastVirtualRetry.intercept({
          className: 'Direct',
          methodName: 'defaultBaseDelayAsync',
          target: {},
          args: [],
          options: { maxAttempts: 2 },
          proceed: async () => {
            defaultDelayAsyncRuns += 1;
            if (defaultDelayAsyncRuns === 1) {
              throw new TransientNetworkError('first');
            }
            return 'recovered-default-delay';
          }
        }) as Promise<string>
      ).resolves.toBe('recovered-default-delay');
    });
  });

  describe('@Timeout MethodInterceptor', () => {
    it('enforces deadlines across async and sync methods in both throw and result modes', async () => {
      const manualClock = new VirtualResilienceClock({ autoAdvance: false, initialTimeMs: 0 });
      const interceptor = new TimeoutInterceptor(manualClock);

      // Fast async resolution cancels timeout cleanly
      const fastResult = await (interceptor.intercept({
        className: 'OrderApi',
        methodName: 'fetchFast',
        target: {},
        args: [],
        options: 250,
        proceed: () => Promise.resolve('fast-ok')
      }) as Promise<string>);
      expect(fastResult).toBe('fast-ok');
      expect(manualClock.pendingSleepCount).toBe(0);

      // Downstream async rejection before deadline rethrows original error and cancels timer
      await expect(
        interceptor.intercept({
          className: 'OrderApi',
          methodName: 'fetchFail',
          target: {},
          args: [],
          options: { timeoutMs: 250 },
          proceed: () => Promise.reject(new PaymentDeclinedError('declined_early'))
        }) as Promise<unknown>
      ).rejects.toThrow(PaymentDeclinedError);
      expect(manualClock.pendingSleepCount).toBe(0);

      // Async timeout expiry in throw mode
      let releaseNever: (() => void) | undefined;
      const hungThrowPromise = interceptor.intercept({
        className: 'OrderApi',
        methodName: 'hungCall',
        target: {},
        args: [],
        options: 150,
        proceed: () =>
          new Promise<string>(resolve => {
            releaseNever = () => resolve('late');
          })
      }) as Promise<string>;
      manualClock.advanceBy(150);
      await expect(hungThrowPromise).rejects.toThrow(ResilienceTimeoutError);
      releaseNever?.();

      // Async timeout expiry in result mode with custom error factory
      const hungResultPromise = interceptor.intercept({
        className: 'OrderApi',
        methodName: 'hungResult',
        target: {},
        args: [],
        options: {
          timeoutMs: 80,
          mode: 'result',
          createError: ctx => `${ctx.className}.${ctx.methodName}@${ctx.timeoutMs}`
        },
        proceed: () => new Promise<Result<string, string>>(() => {})
      }) as Promise<Result<string, string>>;
      manualClock.advanceBy(80);
      await expect(hungResultPromise).resolves.toEqual({
        ok: false,
        error: 'OrderApi.hungResult@80'
      });

      // Default SystemResilienceClock constructor path and sync deadline checks
      const defaultTimeout = new TimeoutInterceptor();
      expect(
        defaultTimeout.intercept({
          className: 'SyncCalc',
          methodName: 'fast',
          target: {},
          args: [],
          options: 100,
          proceed: () => 7
        })
      ).toBe(7);

      expect(() =>
        interceptor.intercept({
          className: 'SyncCalc',
          methodName: 'slowThrow',
          target: {},
          args: [],
          options: 50,
          proceed: () => {
            manualClock.advanceBy(60);
            return 7;
          }
        })
      ).toThrow(ResilienceTimeoutError);

      expect(
        interceptor.intercept({
          className: 'SyncCalc',
          methodName: 'slowResult',
          target: {},
          args: [],
          options: { timeoutMs: 50, mode: 'result' },
          proceed: () => {
            manualClock.advanceBy(60);
            return ok(7);
          }
        })
      ).toEqual({
        ok: false,
        error: expect.any(ResilienceTimeoutError)
      });

      expect(typeof Timeout(100)).toBe('function');
    });
  });

  describe('@CircuitBreaker state machine (closed -> open -> half-open -> closed / open)', () => {
    it('transitions deterministically across failure thresholds, open cooldowns, half-open probes, and Result errors', async () => {
      const clock = new VirtualResilienceClock({ autoAdvance: false, initialTimeMs: 1_000 });
      const registry = new InMemoryCircuitBreakerRegistry();
      const breaker = new CircuitBreakerInterceptor(clock, registry);

      const invokeAsync = (fn: () => Promise<string>) =>
        breaker.intercept({
          className: 'BillingGateway',
          methodName: 'authorize',
          target: {},
          args: [],
          options: {
            name: 'billing.authorize',
            failureThreshold: 2,
            resetTimeoutMs: 5_000,
            halfOpenMaxCalls: 1,
            halfOpenSuccessThreshold: 1,
            recordFailureIf: failure => !(failure instanceof PaymentDeclinedError)
          },
          proceed: fn
        }) as Promise<string>;

      // Ignored business error does not increment consecutiveFailures
      await expect(
        invokeAsync(async () => {
          throw new PaymentDeclinedError('cvv');
        })
      ).rejects.toThrow(PaymentDeclinedError);
      expect(registry.getSnapshot('billing.authorize')?.consecutiveFailures ?? 0).toBe(0);

      // Single failure then success resets consecutiveFailures
      await expect(
        invokeAsync(async () => {
          throw new TransientNetworkError('net-1');
        })
      ).rejects.toThrow(TransientNetworkError);
      expect(registry.getSnapshot('billing.authorize')?.consecutiveFailures).toBe(1);

      await expect(invokeAsync(async () => 'auth-ok')).resolves.toBe('auth-ok');
      expect(registry.getSnapshot('billing.authorize')?.consecutiveFailures).toBe(0);

      // Two consecutive transient failures trip closed -> open
      await expect(
        invokeAsync(async () => {
          throw new TransientNetworkError('net-a');
        })
      ).rejects.toThrow(TransientNetworkError);
      await expect(
        invokeAsync(async () => {
          throw new TransientNetworkError('net-b');
        })
      ).rejects.toThrow(TransientNetworkError);

      expect(registry.getSnapshot('billing.authorize')?.state).toBe('open');

      // While open before resetTimeoutMs, short-circuits without calling proceed
      let targetCalledWhileOpen = false;
      await expect(
        invokeAsync(async () => {
          targetCalledWhileOpen = true;
          return 'never';
        })
      ).rejects.toThrow(CircuitBreakerOpenError);
      expect(targetCalledWhileOpen).toBe(false);

      // Advance past resetTimeoutMs -> half-open; concurrent second call is rejected while probe is in flight
      clock.advanceBy(5_000);
      let resolveProbe!: (val: string) => void;
      const inFlightProbe = invokeAsync(
        () =>
          new Promise<string>(resolve => {
            resolveProbe = resolve;
          })
      );
      expect(registry.getSnapshot('billing.authorize')?.state).toBe('half-open');
      await expect(invokeAsync(async () => 'excess-call')).rejects.toThrow(CircuitBreakerOpenError);

      // Resolve probe -> transitions half-open -> closed!
      resolveProbe('probe-recovered');
      await expect(inFlightProbe).resolves.toBe('probe-recovered');
      expect(registry.getSnapshot('billing.authorize')?.state).toBe('closed');

      // Trip again, advance to half-open, fail probe -> immediately re-opens!
      await expect(
        invokeAsync(async () => {
          throw new TransientNetworkError('trip-1');
        })
      ).rejects.toThrow(TransientNetworkError);
      await expect(
        invokeAsync(async () => {
          throw new TransientNetworkError('trip-2');
        })
      ).rejects.toThrow(TransientNetworkError);
      clock.advanceBy(5_000);
      await expect(
        invokeAsync(async () => {
          throw new TransientNetworkError('probe-failed');
        })
      ).rejects.toThrow(TransientNetworkError);
      expect(registry.getSnapshot('billing.authorize')?.state).toBe('open');

      // Sync Result mode + sync throw mode + registry reset/resetAll
      const invokeSyncResult = (res: Result<number, string>, tripOnResultErr = true) =>
        breaker.intercept({
          className: 'SyncQuote',
          methodName: 'quote',
          target: {},
          args: [],
          options: {
            failureThreshold: 1,
            resetTimeoutMs: 1_000,
            mode: 'result',
            tripOnResultErr
          },
          proceed: () => res
        }) as Result<number, unknown>;

      expect(invokeSyncResult(err('ignored'), false)).toEqual({ ok: false, error: 'ignored' });
      expect(invokeSyncResult(err('trip-now'), true)).toEqual({ ok: false, error: 'trip-now' });
      const shortCircuitedResult = invokeSyncResult(ok(1), true);
      expect(isErr(shortCircuitedResult) && shortCircuitedResult.error instanceof CircuitBreakerOpenError).toBe(true);

      clock.advanceBy(1_000);
      expect(invokeSyncResult(ok(77), true)).toEqual({ ok: true, value: 77 });

      // Async Result mode when open returns Promise<ErrResult>
      const invokeAsyncResult = (res: Result<number, string>) =>
        breaker.intercept({
          className: 'AsyncQuote',
          methodName: 'quoteAsync',
          target: {},
          args: [],
          options: {
            failureThreshold: 1,
            resetTimeoutMs: 1_000,
            mode: 'result',
            async: true
          },
          proceed: async () => res
        }) as Promise<Result<number, unknown>>;

      await expect(invokeAsyncResult(err('async-trip'))).resolves.toEqual({ ok: false, error: 'async-trip' });
      const asyncOpenRes = await invokeAsyncResult(ok(10));
      expect(isErr(asyncOpenRes) && asyncOpenRes.error instanceof CircuitBreakerOpenError).toBe(true);

      // Sync throw when open
      const defaultBreaker = new CircuitBreakerInterceptor();
      expect(() =>
        defaultBreaker.intercept({
          className: 'SyncThrow',
          methodName: 'exec',
          target: {},
          args: [],
          options: { failureThreshold: 1, resetTimeoutMs: 60_000 },
          proceed: () => {
            throw new Error('boom-sync');
          }
        })
      ).toThrow('boom-sync');
      expect(() =>
        defaultBreaker.intercept({
          className: 'SyncThrow',
          methodName: 'exec',
          target: {},
          args: [],
          options: { failureThreshold: 1, resetTimeoutMs: 60_000 },
          proceed: () => 'unreachable'
        })
      ).toThrow(CircuitBreakerOpenError);

      // Sync half-open failure re-opens
      registry.reset('SyncQuote.quote');
      expect(registry.getSnapshot('SyncQuote.quote')).toBeUndefined();
      invokeSyncResult(err('trip-again'), true);
      clock.advanceBy(1_000);
      expect(invokeSyncResult(err('half-open-sync-fail'), true)).toEqual({
        ok: false,
        error: 'half-open-sync-fail'
      });
      expect(registry.getSnapshot('SyncQuote.quote')?.state).toBe('open');

      registry.resetAll();
      expect(registry.getSnapshot('billing.authorize')).toBeUndefined();
      expect(typeof CircuitBreaker()).toBe('function');
      expect(CircuitBreakerRegistry).toBeDefined();

      expect(
        defaultBreaker.intercept({
          className: 'DefaultOpts',
          methodName: 'none',
          target: {},
          args: [],
          options: undefined,
          proceed: () => 'ok-undef'
        })
      ).toBe('ok-undef');
      expect(
        defaultBreaker.intercept({
          className: 'DefaultOpts',
          methodName: 'emptyObj',
          target: {},
          args: [],
          options: {},
          proceed: () => 'ok-empty'
        })
      ).toBe('ok-empty');
    });
  });

  describe('@Fallback and full stacked resilience interceptor pipeline', () => {
    it('executes fallback functions and sibling methods across thrown errors, Result errors, and stacked CDI interceptors', async () => {
      const fallbackInt = new FallbackInterceptor();

      // Direct function handler on sync throw & sync Result err
      expect(
        fallbackInt.intercept({
          className: 'Catalog',
          methodName: 'load',
          target: {},
          args: ['books'],
          options: (failure, ctx) => `fallback:${String(ctx.args[0])}:${(failure as Error).message}`,
          proceed: () => {
            throw new Error('db-down');
          }
        })
      ).toBe('fallback:books:db-down');

      expect(
        fallbackInt.intercept({
          className: 'Catalog',
          methodName: 'loadResult',
          target: {},
          args: [],
          options: {
            fallback: failure => ok(`recovered:${String(failure)}`),
            fallbackIf: failure => failure !== 'skip'
          },
          proceed: () => err('cache-miss')
        })
      ).toEqual({ ok: true, value: 'recovered:cache-miss' });

      // Filtered out by fallbackIf or handleResultErr: false passes through untouched
      expect(
        fallbackInt.intercept({
          className: 'Catalog',
          methodName: 'loadResultSkip',
          target: {},
          args: [],
          options: {
            fallback: () => ok('unused'),
            fallbackIf: failure => failure !== 'skip'
          },
          proceed: () => err('skip')
        })
      ).toEqual({ ok: false, error: 'skip' });

      expect(
        fallbackInt.intercept({
          className: 'Catalog',
          methodName: 'loadResultDisabled',
          target: {},
          args: [],
          options: {
            handleResultErr: false,
            fallback: () => ok('unused')
          },
          proceed: () => err('raw-err')
        })
      ).toEqual({ ok: false, error: 'raw-err' });

      expect(() =>
        fallbackInt.intercept({
          className: 'Catalog',
          methodName: 'unmatchedSyncThrow',
          target: {},
          args: [],
          options: {
            fallback: () => 'unused',
            fallbackIf: () => false
          },
          proceed: () => {
            throw new PaymentDeclinedError('fatal');
          }
        })
      ).toThrow(PaymentDeclinedError);

      await expect(
        fallbackInt.intercept({
          className: 'Catalog',
          methodName: 'asyncErrResult',
          target: {},
          args: [],
          options: {
            fallback: failure => ok(`async-recovered:${String(failure)}`)
          },
          proceed: async () => err('async-miss')
        }) as Promise<Result<string, string>>
      ).resolves.toEqual({ ok: true, value: 'async-recovered:async-miss' });

      await expect(
        fallbackInt.intercept({
          className: 'Catalog',
          methodName: 'asyncUnmatchedReject',
          target: {},
          args: [],
          options: {
            fallback: () => 'unused',
            fallbackIf: () => false
          },
          proceed: async () => {
            throw new PaymentDeclinedError('unmatched-async');
          }
        }) as Promise<string>
      ).rejects.toThrow(PaymentDeclinedError);

      expect(() =>
        fallbackInt.intercept({
          className: 'Catalog',
          methodName: 'misconfigured',
          target: {},
          args: [],
          options: {},
          proceed: () => {
            throw new Error('fail');
          }
        })
      ).toThrow(/FallbackInterceptor/);

      expect(typeof Fallback(() => 'ok')).toBe('function');

      // Full stacked CDI container test: @Fallback -> @CircuitBreaker -> @Retry -> @Timeout
      await using deployment = await TestDeployment.create()
        .addClasses(
          ResilientInventoryGateway,
          FallbackInterceptor,
          CircuitBreakerInterceptor,
          RetryInterceptor,
          TimeoutInterceptor,
          InjectableVirtualClock
        )
        .boot();

      const gateway = deployment.get(ResilientInventoryGateway);
      await expect(gateway.reserveStock('SKU-1')).resolves.toBe('reserved:SKU-1:1');

      gateway.shouldFail = true;
      // Call 1 fails 2 retry attempts -> circuit failure #1 -> fallback handles TransientNetworkError
      await expect(gateway.reserveStock('SKU-2')).resolves.toBe('cached:SKU-2:TransientNetworkError');
      expect(gateway.invocations).toBe(3);

      // Call 2 fails 2 retry attempts -> circuit failure #2 (trips open!) -> fallback handles TransientNetworkError
      await expect(gateway.reserveStock('SKU-3')).resolves.toBe('cached:SKU-3:TransientNetworkError');
      expect(gateway.invocations).toBe(5);

      // Call 3 hits open circuit immediately (0 new invocations!) -> fallback handles CircuitBreakerOpenError
      await expect(gateway.reserveStock('SKU-4')).resolves.toBe('cached:SKU-4:CircuitBreakerOpenError');
      expect(gateway.invocations).toBe(5);
    });
  });

  describe('ThrowsValidationExtension (@sateen/plugin-resilience/codegen) and live ts-plugin diagnostics', () => {
    it('rejects unhandled Throws and @throws domain errors across callers and contract implementations while allowing valid handlers', () => {
      const rootDir = createTempProject();
      fs.mkdirSync(path.join(rootDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(rootDir, 'package.json'),
        JSON.stringify({ name: '@acme/throws-app', type: 'module' }),
        'utf8'
      );

      fs.writeFileSync(
        path.join(rootDir, 'src/contracts.ts'),
        `
        import { Singleton } from '@sateen/cdi';
        import type { Throws } from '@sateen/plugin-resilience';

        export class CardDeclinedError extends Error {}
        export class FraudSuspectedError extends Error {}

        export interface BillingPort {
          charge(cents: number): Throws<Promise<string>, CardDeclinedError | FraudSuspectedError>;
          /**
           * @throws {CardDeclinedError}
           */
          validateCard(pan: string): boolean;
        }

        @Singleton()
        export class StripeBillingPort implements BillingPort {
          public async charge(cents: number): Promise<string> {
            return String(cents);
          }
          public validateCard(pan: string): boolean {
            return pan.length > 0;
          }
        }
        `,
        'utf8'
      );

      // 1. Unhandled async call triggers UNHANDLED_THROWS with AST span on call expression
      fs.writeFileSync(
        path.join(rootDir, 'src/checkout.ts'),
        `
        import { Singleton } from '@sateen/cdi';
        import type { BillingPort } from './contracts';

        @Singleton()
        export class CheckoutService {
          public constructor(private readonly billing: BillingPort) {}

          public async submit(cents: number): Promise<string> {
            return await this.billing.charge(cents);
          }
        }
        `,
        'utf8'
      );

      const compiler = new IncrementalContainerCompiler({
        rootDir,
        extensions: [createThrowsValidationExtension()]
      });

      let caughtError: CdiDeploymentError | undefined;
      try {
        compiler.compile();
      } catch (err) {
        caughtError = err as CdiDeploymentError;
      }
      expect(caughtError).toBeInstanceOf(CdiDeploymentError);
      expect(caughtError?.code).toBe('UNHANDLED_THROWS');
      expect(caughtError?.message).toContain('CardDeclinedError');
      expect(caughtError?.message).toContain('FraudSuspectedError');
      expect(caughtError?.location?.filePath).toContain('checkout.ts');
      expect(caughtError?.relatedLocations?.length).toBeGreaterThan(0);

      // 2. Returning un-awaited promise inside try/catch still flags async rejection leak
      fs.writeFileSync(
        path.join(rootDir, 'src/checkout.ts'),
        `
        import { Singleton } from '@sateen/cdi';
        import type { BillingPort } from './contracts';

        @Singleton()
        export class CheckoutService {
          public constructor(private readonly billing: BillingPort) {}

          public async submit(cents: number): Promise<string> {
            try {
              return this.billing.charge(cents);
            } catch {
              return 'fallback';
            }
          }
        }
        `,
        'utf8'
      );
      expect(() => compiler.compile()).toThrow(/UNHANDLED_THROWS/);

      // 3. Partial propagation (missing FraudSuspectedError) still flags remaining unhandled error
      fs.writeFileSync(
        path.join(rootDir, 'src/checkout.ts'),
        `
        import { Singleton } from '@sateen/cdi';
        import type { Throws } from '@sateen/plugin-resilience';
        import type { BillingPort, CardDeclinedError } from './contracts';

        @Singleton()
        export class CheckoutService {
          public constructor(private readonly billing: BillingPort) {}

          public async submit(cents: number): Throws<Promise<string>, CardDeclinedError> {
            return await this.billing.charge(cents);
          }
        }
        `,
        'utf8'
      );
      expect(() => compiler.compile()).toThrow(/FraudSuspectedError/);

      // 4. Implementation declaring undeclared @throws error not in contract fails validation
      fs.writeFileSync(
        path.join(rootDir, 'src/contracts.ts'),
        `
        import { Singleton } from '@sateen/cdi';
        import type { Throws } from '@sateen/plugin-resilience';

        export class CardDeclinedError extends Error {}
        export class RawSocketError extends Error {}

        export interface BillingPort {
          charge(cents: number): Throws<Promise<string>, CardDeclinedError>;
        }

        @Singleton()
        export class LeakyBillingPort implements BillingPort {
          public async charge(cents: number): Throws<Promise<string>, CardDeclinedError | RawSocketError> {
            return String(cents);
          }
        }
        `,
        'utf8'
      );
      fs.writeFileSync(
        path.join(rootDir, 'src/checkout.ts'),
        `
        import { Singleton } from '@sateen/cdi';
        import type { BillingPort } from './contracts';

        @Singleton()
        export class CheckoutService {
          public constructor(private readonly billing: BillingPort) {}
          public async submit(cents: number): Promise<string> {
            try {
              return await this.billing.charge(cents);
            } catch {
              return 'safe';
            }
          }
        }
        `,
        'utf8'
      );
      expect(() => compiler.compile()).toThrow(/RawSocketError/);

      // 5. All valid handling/propagation forms pass cleanly!
      fs.writeFileSync(
        path.join(rootDir, 'src/contracts.ts'),
        `
        import { Singleton } from '@sateen/cdi';
        import type { Throws } from '@sateen/plugin-resilience';

        export class CardDeclinedError extends Error {}
        export class FraudSuspectedError extends Error {}

        export interface BillingPort {
          charge(cents: number): Throws<Promise<string>, CardDeclinedError | FraudSuspectedError>;
          /**
           * @throws {CardDeclinedError}
           */
          validateCard(pan: string): boolean;
        }

        @Singleton()
        export class DirectAuditBean {
          /**
           * @throws {FraudSuspectedError}
           */
          public checkRisk(pan: string): void {
            void pan;
          }
        }

        @Singleton()
        export class StripeBillingPort implements BillingPort {
          public async charge(cents: number): Promise<string> {
            return String(cents);
          }
          public validateCard(pan: string): boolean {
            return pan.length > 0;
          }
        }
        `,
        'utf8'
      );
      fs.writeFileSync(
        path.join(rootDir, 'src/checkout.ts'),
        `
        import { inject, Singleton } from '@sateen/cdi';
        import { Fallback, type Throws, tryAsync, trySync } from '@sateen/plugin-resilience';
        import { type BillingPort, type CardDeclinedError, DirectAuditBean, type FraudSuspectedError } from './contracts';

        @Singleton()
        export class CheckoutService {
          private readonly audit = inject(DirectAuditBean);

          public constructor(private readonly billing: BillingPort) {}

          public async viaTryCatch(cents: number): Promise<string> {
            try {
              this.billing.validateCard('4111');
              this.audit.checkRisk('4111');
              return await this.billing.charge(cents);
            } catch {
              return 'handled';
            }
          }

          public async viaTryHelpers(cents: number): Promise<string> {
            const valid = trySync(() => this.billing.validateCard('4111'));
            void valid;
            const res = await tryAsync(() => this.billing.charge(cents));
            return res.ok ? res.value : 'err';
          }

          public async viaPromiseCatch(cents: number): Promise<string> {
            const first = await this.billing.charge(cents).catch(() => 'caught');
            const second = await this.billing.charge(cents).then(v => v, () => 'rejected');
            return first + second;
          }

          @Fallback(() => 'fallback-ok')
          public async viaFallbackDecorator(cents: number): Promise<string> {
            return await this.billing.charge(cents);
          }

          public async viaExplicitPropagation(
            cents: number
          ): Promise<Throws<string, CardDeclinedError | FraudSuspectedError>> {
            return await this.billing.charge(cents);
          }

          /**
           * @throws {Error}
           */
          public viaWildcardJsDoc(pan: string): boolean {
            return this.billing.validateCard(pan);
          }
        }

        @Singleton()
        @Fallback(() => 'class-fallback')
        export class ClassFallbackConsumer {
          public constructor(private readonly billing: BillingPort) {}
          public async run(cents: number): Promise<string> {
            return await this.billing.charge(cents);
          }
        }
        `,
        'utf8'
      );

      const cleanResult = compiler.compile();
      expect(cleanResult.written).toBe(true);

      // Disabled extension & opt-in auto-discovery checks
      const disabledExt = new ThrowsValidationExtension({ enabled: false });
      const autoOff = createAutoDiscoveredCdiExtension({ rootDir });
      const autoOn = createAutoDiscoveredCdiExtension({
        rootDir,
        plugins: { resilience: { enforceThrows: true } }
      });
      expect(disabledExt.name).toBe('@sateen/plugin-resilience/codegen');
      expect(autoOff.name).toBe('@sateen/plugin-resilience/codegen');
      expect(autoOn.name).toBe('@sateen/plugin-resilience/codegen');

      // Exercise SPI manifest beans, stereotype @Fallback, parenthesized/qualified/union Throws, unknown wildcard, and config flags
      const spiManifestPath = path.resolve(import.meta.dirname, '../dist/cdi-spi.json');
      fs.writeFileSync(
        path.join(rootDir, 'src/contracts.ts'),
        `
        import { defineStereotype, Singleton } from '@sateen/cdi';
        import type * as Resilience from '@sateen/plugin-resilience';
        import { FallbackInterceptor, type Throws } from '@sateen/plugin-resilience';

        export class CardDeclinedError extends Error {}
        export class FraudSuspectedError extends Error {}

        export const ResilientEndpoint = defineStereotype({
          scope: 'singleton',
          interceptors: [FallbackInterceptor]
        });

        export interface WildcardPort {
          [Symbol.dispose](): void;
          /**
           * @throws {unknown}
           */
          untypedOp(): void;
          exactOp(): Throws<(Promise<string> | string), (CardDeclinedError)>;
          safeOp(): Resilience.Throws<number | string, never>;
        }

        export abstract class BaseWorker {
          public helper(): number {
            return 1;
          }
        }

        @Singleton()
        export class CustomBackoffBean implements Resilience.BackoffStrategy {
          bareMethod(): PromiseLike<string> {
            return Promise.resolve('bare');
          }
          public computeDelayMs() {
            return 0;
          }
        }

        @Singleton()
        export class CompliantWildcardBean extends BaseWorker implements WildcardPort {
          public [Symbol.dispose](): void {}
          /**
           * @throws {CardDeclinedError}
           */
          public untypedOp(): void {}
          public exactOp(): Throws<Promise<string>, CardDeclinedError> {
            return Promise.resolve('exact');
          }
          public safeOp(): number {
            return 7;
          }
          public extraImplOnly(): Throws<string, FraudSuspectedError> {
            return 'impl';
          }
        }
        `,
        'utf8'
      );
      fs.writeFileSync(
        path.join(rootDir, 'src/checkout.ts'),
        `
        import { type Provider, Singleton } from '@sateen/cdi';
        import {
          type BaseWorker,
          type CardDeclinedError,
          CompliantWildcardBean,
          ResilientEndpoint,
          type WildcardPort
        } from './contracts';

        @Singleton()
        export class EdgeCaseConsumer {
          private readonly lazyWorker!: Provider<BaseWorker>;
          public label = 'edge';

          public constructor(
            private readonly port: WildcardPort,
            private readonly direct: CompliantWildcardBean
          ) {
            void this.lazyWorker;
          }

          public overloadCheck(x: string): string;
          public overloadCheck(x: string): string {
            const plainNum = this.port.safeOp();
            void plainNum;
            const localObj = { exactOp: () => 'local' };
            void localObj.exactOp();
            function nestedHelper() {
              return 1;
            }
            const fnExpr = function () {
              return 2;
            };
            void nestedHelper();
            void fnExpr();
            return x;
          }

          public async chainedParenthesized(): Promise<string> {
            const step = await (this.direct.exactOp()).then(v => v).catch(() => 'recovered');
            return step;
          }

          /**
           * @throws {unknown}
           */
          public propagatesViaUnknown(): void {
            this.port.untypedOp();
          }
        }

        @ResilientEndpoint()
        export class StereotypeFallbackConsumer {
          public constructor(private readonly direct: CompliantWildcardBean) {}
          public invokeGuarded(): string {
            return this.direct.extraImplOnly();
          }
        }
        `,
        'utf8'
      );

      const spiCompiler = new IncrementalContainerCompiler({
        rootDir,
        spiPackages: [spiManifestPath],
        extensions: [disabledExt, new ThrowsValidationExtension()],
        plugins: { resilience: { enforceThrows: true } }
      });
      expect(spiCompiler.compile().written).toBe(true);

      const configDisabledCompiler = new IncrementalContainerCompiler({
        rootDir,
        spiPackages: [spiManifestPath],
        extensions: [new ThrowsValidationExtension()],
        plugins: { resilience: { enforceThrows: false } }
      });
      expect(configDisabledCompiler.compile().written).toBe(false);

      // Missing overlay/disk file path in ValidationContext is skipped gracefully
      new ThrowsValidationExtension().validation({
        graph: {
          beans: new Map(),
          topologicalOrder: [],
          externals: [],
          scopedExternals: new Map(),
          externalsSourceInterfaces: [],
          exposedInterfaces: [],
          customScopes: [],
          referencedTypeImports: [],
          hasEagerAsyncLifecycle: false,
          slices: []
        },
        fileOverlays: new Map([[path.join(rootDir, 'src/ghost-missing.ts'), undefined as unknown as string]]),
        addDeploymentError: () => {}
      });
    });

    it('surfaces live UNHANDLED_THROWS squiggles on unsaved in-memory buffers via @sateen/cdi/ts-plugin', () => {
      const rootDir = createTempProject();
      const nmPluginDir = path.join(rootDir, 'node_modules/@sateen/plugin-resilience');
      fs.mkdirSync(nmPluginDir, { recursive: true });
      fs.writeFileSync(
        path.join(nmPluginDir, 'package.json'),
        JSON.stringify({
          name: '@sateen/plugin-resilience',
          version: '0.1.0',
          cdiExtension: './codegen.cjs'
        }),
        'utf8'
      );
      const codegenCjsPath = path.resolve(import.meta.dirname, '../dist/codegen.cjs');
      fs.writeFileSync(
        path.join(nmPluginDir, 'codegen.cjs'),
        `module.exports = require(${JSON.stringify(codegenCjsPath)});\n`,
        'utf8'
      );
      fs.writeFileSync(
        path.join(rootDir, 'package.json'),
        JSON.stringify({
          name: '@acme/live-editor-app',
          type: 'module',
          dependencies: {
            '@sateen/plugin-resilience': '0.1.0'
          }
        }),
        'utf8'
      );

      const buffers = new Map<string, { content: string; version: number }>();
      const containerSrc = path.resolve(import.meta.dirname, '../../../packages/cdi/src/index.ts');
      const resilienceSrc = path.resolve(import.meta.dirname, '../src/index.ts');

      const compilerOptions: ts.CompilerOptions = {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        strict: true,
        skipLibCheck: true,
        baseUrl: rootDir,
        paths: {
          '@sateen/cdi': [containerSrc],
          '@sateen/plugin-resilience': [resilienceSrc]
        }
      };

      const host: ts.LanguageServiceHost = {
        getScriptFileNames: () => [...buffers.keys()],
        getScriptVersion: fileName => String(buffers.get(path.resolve(fileName))?.version ?? 0),
        getScriptSnapshot: fileName => {
          const resolved = path.resolve(fileName);
          const mem = buffers.get(resolved);
          if (mem !== undefined) {
            return ts.ScriptSnapshot.fromString(mem.content);
          }
          return fs.existsSync(resolved) ? ts.ScriptSnapshot.fromString(fs.readFileSync(resolved, 'utf8')) : undefined;
        },
        getCurrentDirectory: () => rootDir,
        getCompilationSettings: () => compilerOptions,
        getDefaultLibFileName: options => ts.getDefaultLibFilePath(options),
        fileExists: fileName => {
          const resolved = path.resolve(fileName);
          return buffers.has(resolved) || fs.existsSync(resolved);
        },
        readFile: fileName => {
          const resolved = path.resolve(fileName);
          return (
            buffers.get(resolved)?.content ?? (fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : undefined)
          );
        },
        readDirectory: ts.sys.readDirectory,
        directoryExists: ts.sys.directoryExists,
        getDirectories: ts.sys.getDirectories
      };

      const baseLs = ts.createLanguageService(host, ts.createDocumentRegistry());
      const plugin = initSateenPlugin({ typescript: ts });
      const ls = plugin.create({
        languageService: baseLs,
        languageServiceHost: host,
        project: { getCurrentDirectory: () => rootDir },
        config: {
          plugins: {
            resilience: { enabled: true }
          }
        }
      } as unknown as ts.server.PluginCreateInfo);

      const liveFile = path.join(rootDir, 'src/live-order.ts');
      buffers.set(liveFile, {
        version: 1,
        content: `import { Singleton } from '@sateen/cdi';
import type { Throws } from '@sateen/plugin-resilience';

export class OutOfStockError extends Error {}

export interface StockPort {
  allocate(sku: string): Throws<string, OutOfStockError>;
}

@Singleton()
export class WarehouseStockPort implements StockPort {
  public allocate(sku: string): string {
    return sku;
  }
}

@Singleton()
export class LiveOrderController {
  public constructor(private readonly stock: StockPort) {}

  public placeOrder(sku: string): string {
    return this.stock.allocate(sku);
  }
}
`
      });

      const diags = ls.getSemanticDiagnostics(liveFile).filter(d => d.source === '@sateen');
      expect(diags).toHaveLength(1);
      expect(diags[0].code).toBe(96519);
      const highlighted = (diags[0].file?.text ?? '').slice(
        diags[0].start ?? 0,
        (diags[0].start ?? 0) + (diags[0].length ?? 0)
      );
      expect(highlighted).toBe('this.stock.allocate(sku)');

      // Fix in unsaved buffer by wrapping in try/catch -> diagnostic clears immediately!
      buffers.set(liveFile, {
        version: 2,
        content: `import { Singleton } from '@sateen/cdi';
import type { Throws } from '@sateen/plugin-resilience';

export class OutOfStockError extends Error {}

export interface StockPort {
  allocate(sku: string): Throws<string, OutOfStockError>;
}

@Singleton()
export class WarehouseStockPort implements StockPort {
  public allocate(sku: string): string {
    return sku;
  }
}

@Singleton()
export class LiveOrderController {
  public constructor(private readonly stock: StockPort) {}

  public placeOrder(sku: string): string {
    try {
      return this.stock.allocate(sku);
    } catch {
      return 'backordered';
    }
  }
}
`
      });

      const cleared = ls.getSemanticDiagnostics(liveFile).filter(d => d.source === '@sateen');
      expect(cleared).toHaveLength(0);
    });
  });
});
