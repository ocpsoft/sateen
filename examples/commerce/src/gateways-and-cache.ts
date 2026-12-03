/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { Decorator, type Delegate, Named, PostConstruct, PreDestroy, Primary, Priority, Singleton } from '@sateen/cdi';
import type { KeyValueCache, PaymentGateway } from './contracts';

/**
 * Named cache storing idempotency charge references by `orderId`.
 */
@Singleton()
@Named('idempotency')
export class InMemoryIdempotencyCache implements KeyValueCache {
  private readonly store = new Map<string, string>();

  public get(key: string): string | undefined {
    return this.store.get(key);
  }

  public set(key: string, value: string): void {
    this.store.set(key, value);
  }
}

/**
 * Named cache storing serialized checkout receipts by `orderId`.
 */
@Singleton()
@Named('receipts')
export class InMemoryReceiptCache implements KeyValueCache {
  private readonly store = new Map<string, string>();

  public get(key: string): string | undefined {
    return this.store.get(key);
  }

  public set(key: string, value: string): void {
    this.store.set(key, value);
  }
}

/**
 * Default production payment processor disambiguated with `@Primary()` and managed via `@PostConstruct` / `@PreDestroy`.
 */
@Singleton()
@Primary()
export class StripePaymentGateway implements PaymentGateway {
  public connected = false;
  private sequence = 0;

  public constructor(private readonly merchantCode: Named<string, 'merchantCode'>) {}

  @PostConstruct()
  public connect(): void {
    this.connected = true;
  }

  @PreDestroy()
  public disconnect(): void {
    this.connected = false;
  }

  public charge(orderId: string, amountCents: number): string {
    this.sequence += 1;
    return `stripe:${this.merchantCode}:${orderId}:${amountCents}#${this.sequence}`;
  }
}

/**
 * Secondary qualified gateway selectable via `Named<PaymentGateway, 'sandbox'>`.
 */
@Singleton()
@Named('sandbox')
export class SandboxPaymentGateway implements PaymentGateway {
  public charge(orderId: string, amountCents: number): string {
    return `sandbox:${orderId}:${amountCents}`;
  }
}

/**
 * CDI `@Decorator` wrapping any injected {@link PaymentGateway} to enforce order idempotency.
 */
@Decorator()
@Priority(10)
export class IdempotentPaymentDecorator implements PaymentGateway {
  public constructor(
    private readonly delegate: Delegate<PaymentGateway>,
    private readonly idempotencyCache: Named<KeyValueCache, 'idempotency'>
  ) {}

  public charge(orderId: string, amountCents: number): string {
    const existing = this.idempotencyCache.get(orderId);
    if (existing !== undefined) {
      return `cached(${existing})`;
    }
    const created = this.delegate.charge(orderId, amountCents);
    this.idempotencyCache.set(orderId, created);
    return created;
  }
}
