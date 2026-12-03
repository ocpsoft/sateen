/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { type EventEmitter, Singleton } from '@sateen/cdi';
import {
  InMemoryOtelMeter,
  InMemoryOtelTracer,
  Metered,
  type OtelAttributes,
  type OtelClock,
  type OtelMeter,
  type OtelTracedEvent,
  type OtelTracer,
  Traced
} from '../../src/index';

@Singleton()
export class TestOtelTracer extends InMemoryOtelTracer implements OtelTracer {}

@Singleton()
export class TestOtelMeter extends InMemoryOtelMeter implements OtelMeter {}

@Singleton()
export class DeterministicOtelClock implements OtelClock {
  private tickMs = 1_000;

  public advance(deltaMs: number): void {
    this.tickMs += deltaMs;
  }

  public now(): number {
    return this.tickMs;
  }
}

export class OrderConfirmedEvent implements OtelTracedEvent {
  public readonly spanName: string;
  public readonly spanAttributes?: OtelAttributes;
  public readonly spanError?: unknown;

  public constructor(
    public readonly orderId: string,
    options?: { readonly attributes?: OtelAttributes; readonly error?: unknown }
  ) {
    this.spanName = 'event.order.confirmed';
    this.spanAttributes = options?.attributes ?? { 'order.region': 'us-east' };
    this.spanError = options?.error;
  }
}

@Singleton()
export class PaymentCatalogService {
  public constructor(private readonly clock: DeterministicOtelClock) {}

  @Traced({ attributes: { 'service.tier': 'gold' } })
  @Metered({ trackInFlight: true, unit: 'ms', description: 'Lookup latency' })
  public lookupPrice(sku: string): number {
    this.clock.advance(12);
    if (sku === 'INVALID') {
      throw new Error('Unknown SKU');
    }
    return 4999;
  }
}

@Singleton()
export class InstrumentedCheckoutService {
  public constructor(
    private readonly catalog: PaymentCatalogService,
    private readonly clock: DeterministicOtelClock,
    private readonly events: EventEmitter<OrderConfirmedEvent>
  ) {}

  @Traced('checkout.placeOrder')
  @Metered('checkout.placeOrder')
  public async placeOrder(orderId: string, sku: string, secretCardToken: string): Promise<string> {
    void secretCardToken;
    this.clock.advance(5);
    const cents = this.catalog.lookupPrice(sku);
    this.clock.advance(8);
    await this.events.fireAsync(new OrderConfirmedEvent(orderId));
    return `${orderId}:${cents}`;
  }
}
