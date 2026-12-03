/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { type EventEmitter, inject, type Named, Observes, Singleton } from '@sateen/cdi';
import type {
  CheckoutReceipt,
  EntityRepository,
  KeyValueCache,
  LineItem,
  OrderCompletedEvent,
  PaymentGateway,
  PricingRule
} from './contracts';
import { Audited } from './interceptors';
import type { TaxCalculator } from './pricing-and-tax';
import { type RequestContext, RequestScoped } from './scopes';

/**
 * Analytics observer reacting to typed {@link OrderCompletedEvent} publications.
 */
@Singleton()
export class OrderAnalyticsObserver {
  public readonly completedOrders: OrderCompletedEvent[] = [];

  @Observes()
  public onOrderCompleted(event: OrderCompletedEvent): void {
    this.completedOrders.push(event);
  }
}

/**
 * Core singleton checkout service demonstrating unordered constructor injection of interfaces,
 * multi-bindings, unannotated classes, erased qualifiers, and typed event emitters.
 */
@Singleton()
export class CheckoutService {
  private readonly receiptRepository: EntityRepository<CheckoutReceipt> = inject();

  public constructor(
    private readonly paymentGateway: PaymentGateway,
    private readonly pricingRules: readonly PricingRule[],
    private readonly taxCalculator: TaxCalculator,
    private readonly receiptCache: Named<KeyValueCache, 'receipts'>,
    private readonly orderCompletedEvents: EventEmitter<OrderCompletedEvent>
  ) {}

  /**
   * Executes pricing, tax calculation, idempotent payment capture, receipt caching, and event publication.
   */
  @Audited({ action: 'checkout.submit' })
  public submitOrder(orderId: string, items: readonly LineItem[], correlationId = 'system'): CheckoutReceipt {
    let subtotalCents = 0;
    for (const item of items) {
      subtotalCents += item.unitPriceCents * item.quantity;
    }

    let discountCents = 0;
    for (const rule of this.pricingRules) {
      discountCents += rule.computeDiscountCents(subtotalCents);
    }

    const discountedSubtotal = Math.max(0, subtotalCents - discountCents);
    const taxCents = this.taxCalculator.computeTaxCents(discountedSubtotal);
    const totalCents = discountedSubtotal + taxCents;
    const chargeReference = this.paymentGateway.charge(orderId, totalCents);

    const receipt: CheckoutReceipt = {
      orderId,
      subtotalCents,
      discountCents,
      taxCents,
      totalCents,
      chargeReference,
      correlationId
    };

    this.receiptRepository.save(orderId, receipt);
    this.receiptCache.set(orderId, JSON.stringify(receipt));
    this.orderCompletedEvents.fire({ orderId, totalCents });
    return receipt;
  }
}

/**
 * Request-scoped boundary handler combining per-request {@link RequestContext} state with the singleton {@link CheckoutService}.
 */
@RequestScoped()
export class CheckoutRequestHandler {
  public constructor(
    private readonly requestContext: RequestContext,
    private readonly checkoutService: CheckoutService
  ) {}

  /**
   * Submits an order tagged with the active request's `correlationId`.
   */
  public handleRequest(orderId: string, items: readonly LineItem[]): CheckoutReceipt {
    return this.checkoutService.submitOrder(orderId, items, this.requestContext.correlationId);
  }
}

/**
 * Heavy backoffice bean never referenced by lightweight slices — used to verify bundler dead-code elimination.
 */
@Singleton()
export class UnusedBackofficeReportBean {
  public generateCsv(): string {
    return 'BACKOFFICE_HEAVY_MARKER';
  }
}
