/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { Singleton } from '@sateen/cdi';
import {
  CircuitBreaker,
  err,
  Fallback,
  ok,
  type ResilienceClock,
  type Result,
  Retry,
  type Throws,
  Timeout,
  VirtualResilienceClock
} from '../../src/index';

export class PaymentDeclinedError extends Error {
  public constructor(public readonly reason: string) {
    super(`Payment declined: ${reason}`);
    this.name = 'PaymentDeclinedError';
  }
}

export class TransientNetworkError extends Error {
  public constructor(message = 'socket reset') {
    super(message);
    this.name = 'TransientNetworkError';
  }
}

@Singleton()
export class InjectableVirtualClock extends VirtualResilienceClock implements ResilienceClock {
  public constructor() {
    super({ autoAdvance: true, initialTimeMs: 1_000 });
  }
}

@Singleton()
export class FlakyBillingClient {
  public attempts = 0;
  public resultAttempts = 0;
  public syncAttempts = 0;
  public defaultRetryAttempts = 0;

  @Retry({
    maxAttempts: 3,
    baseDelayMs: 25,
    multiplier: 2,
    retryIf: failure => failure instanceof TransientNetworkError
  })
  public async chargeWithThrow(mode: 'transient-twice' | 'declined' | 'always-transient'): Promise<string> {
    this.attempts += 1;
    if (mode === 'declined') {
      throw new PaymentDeclinedError('insufficient_funds');
    }
    if (mode === 'always-transient' || this.attempts < 3) {
      throw new TransientNetworkError(`attempt-${this.attempts}`);
    }
    return `paid-on-${this.attempts}`;
  }

  @Retry({
    maxAttempts: 3,
    baseDelayMs: 10,
    retryIf: failure => failure !== 'fatal'
  })
  public async chargeWithResult(mode: 'recover' | 'fatal' | 'exhaust'): Promise<Result<string, string>> {
    this.resultAttempts += 1;
    if (mode === 'fatal') {
      return err('fatal');
    }
    if (mode === 'exhaust' || this.resultAttempts < 2) {
      return err(`transient-${this.resultAttempts}`);
    }
    return ok(`settled-${this.resultAttempts}`);
  }

  @Retry({ maxAttempts: 3, baseDelayMs: 0, retryOnResultErr: false })
  public async passThroughErrResult(): Promise<Result<number, string>> {
    this.resultAttempts += 1;
    return err('not-retried');
  }

  @Retry({ maxAttempts: 3, baseDelayMs: 0 })
  public computeSync(failCount: number): Result<number, string> {
    this.syncAttempts += 1;
    if (this.syncAttempts <= failCount) {
      return err(`sync-err-${this.syncAttempts}`);
    }
    return ok(42);
  }

  @Retry({ maxAttempts: 2, baseDelayMs: 0, retryIf: failure => !(failure instanceof PaymentDeclinedError) })
  public computeSyncThrowing(mode: 'recover' | 'declined' | 'exhaust'): number {
    this.syncAttempts += 1;
    if (mode === 'declined') {
      throw new PaymentDeclinedError('card_blocked');
    }
    if (mode === 'exhaust' || this.syncAttempts < 2) {
      throw new TransientNetworkError('sync-glitch');
    }
    return 99;
  }

  @Retry()
  public async defaultRetrySuccess(): Promise<string> {
    this.defaultRetryAttempts += 1;
    if (this.defaultRetryAttempts < 2) {
      throw new TransientNetworkError('first-attempt');
    }
    return 'default-ok';
  }
}

@Singleton()
export class ResilientInventoryGateway {
  public invocations = 0;
  public shouldFail = false;
  public pendingGate: (() => void) | undefined;

  @Fallback({ fallbackMethod: 'fallbackStock' })
  @CircuitBreaker({
    name: 'inventory.reserve',
    failureThreshold: 2,
    resetTimeoutMs: 5_000,
    halfOpenMaxCalls: 1
  })
  @Retry({ maxAttempts: 2, baseDelayMs: 20 })
  @Timeout(100)
  public async reserveStock(sku: string): Promise<Throws<string, TransientNetworkError>> {
    this.invocations += 1;
    if (this.pendingGate !== undefined) {
      await new Promise<void>(resolve => {
        this.pendingGate = resolve;
      });
    }
    if (this.shouldFail) {
      throw new TransientNetworkError(`unavailable:${sku}`);
    }
    return `reserved:${sku}:${this.invocations}`;
  }

  public fallbackStock(sku: string, failure: unknown): string {
    const label = failure instanceof Error ? failure.name : String(failure);
    return `cached:${sku}:${label}`;
  }
}
