/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CdiExternals, Named } from '@sateen/cdi';

/**
 * Purchased line item submitted during checkout.
 */
export type LineItem = {
  /**
   * Catalog SKU identifier.
   */
  readonly sku: string;

  /**
   * Unit price in minor currency units (cents).
   */
  readonly unitPriceCents: number;

  /**
   * Ordered quantity.
   */
  readonly quantity: number;
};

/**
 * Completed order receipt returned by {@link CheckoutService}.
 */
export type CheckoutReceipt = {
  /**
   * Unique order identifier.
   */
  readonly orderId: string;

  /**
   * Gross subtotal prior to discounts and tax, in cents.
   */
  readonly subtotalCents: number;

  /**
   * Total promotional discount applied across all active {@link PricingRule} beans, in cents.
   */
  readonly discountCents: number;

  /**
   * Calculated sales tax on the discounted subtotal, in cents.
   */
  readonly taxCents: number;

  /**
   * Final settled amount charged to {@link PaymentGateway}, in cents.
   */
  readonly totalCents: number;

  /**
   * Settlement reference returned by the active {@link PaymentGateway}.
   */
  readonly chargeReference: string;

  /**
   * Per-request correlation identifier resolved from {@link RequestContext}.
   */
  readonly correlationId: string;
};

/**
 * Domain event published whenever an order finishes settlement.
 */
export type OrderCompletedEvent = {
  /**
   * Settled order identifier.
   */
  readonly orderId: string;

  /**
   * Final settled total in cents.
   */
  readonly totalCents: number;
};

/**
 * Behavioral contract for external payment processors.
 */
export interface PaymentGateway {
  /**
   * Charges `amountCents` for `orderId` and returns a provider reference token.
   */
  charge(orderId: string, amountCents: number): string;
}

/**
 * Behavioral contract for composable promotional discount rules injected via multi-binding (`readonly PricingRule[]`).
 */
export interface PricingRule {
  /**
   * Human-readable rule identifier.
   */
  readonly name: string;

  /**
   * Computes discount cents to deduct from `subtotalCents`.
   */
  computeDiscountCents(subtotalCents: number): number;
}

/**
 * Behavioral contract for named key-value stores disambiguated via `Named<KeyValueCache, '...'>`.
 */
export interface KeyValueCache {
  /**
   * Reads a cached string value if present.
   */
  get(key: string): string | undefined;

  /**
   * Writes a string value under `key`.
   */
  set(key: string, value: string): void;
}

/**
 * Parameterized repository contract disambiguated by its `EntityType` type argument (`EntityRepository<CheckoutReceipt>`).
 *
 * @typeParam EntityType - Domain entity stored in this repository.
 */
export interface EntityRepository<EntityType> {
  /**
   * Persists `entity` under `id`.
   */
  save(id: string, entity: EntityType): void;

  /**
   * Looks up a persisted entity by `id`.
   */
  findById(id: string): EntityType | undefined;
}

/**
 * Open generic cache contract specialized per `EntityType` (`EntityCache<CheckoutReceipt>`).
 *
 * @typeParam EntityType - Cached entity value type.
 */
export interface EntityCache<EntityType> {
  /**
   * Reads a cached `EntityType` value if present.
   */
  get(key: string): EntityType | undefined;

  /**
   * Stores `value` under `key`.
   */
  put(key: string, value: EntityType): void;
}

/**
 * Behavioral contract for heavy on-demand PDF receipt generation injected via `AsyncProvider<ReceiptPdfExporter>`.
 */
export interface ReceiptPdfExporter {
  /**
   * Renders a printable PDF payload for `orderId`.
   */
  exportPdf(orderId: string): string;
}

/**
 * Zero-config external runtime configuration inputs required to boot the example container.
 */
export interface AppExternals extends CdiExternals {
  /**
   * Sales tax rate in basis points (for example `800` = `8.00%`).
   */
  readonly taxBasisPoints: Named<number, 'taxBasisPoints'>;

  /**
   * Merchant account identifier passed to {@link StripePaymentGateway}.
   */
  readonly merchantCode: Named<string, 'merchantCode'>;
}
