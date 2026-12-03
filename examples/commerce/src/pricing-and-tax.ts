/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { type Named, Priority, Singleton } from '@sateen/cdi';
import type { PricingRule } from './contracts';

/**
 * Unannotated concrete helper class (`@Dependent` by default — no `@Singleton` or `@Scoped` annotation required).
 */
export class TaxCalculator {
  public constructor(private readonly taxBasisPoints: Named<number, 'taxBasisPoints'>) {}

  /**
   * Computes rounded sales tax in cents for a taxable amount in cents.
   */
  public computeTaxCents(taxableAmountCents: number): number {
    return Math.round((taxableAmountCents * this.taxBasisPoints) / 10_000);
  }
}

/**
 * High-priority bulk order discount (`$10.00` off orders of `$100.00` or more).
 */
@Singleton()
@Priority(20)
export class BulkOrderDiscountRule implements PricingRule {
  public readonly name = 'bulk-100';

  public computeDiscountCents(subtotalCents: number): number {
    return subtotalCents >= 10_000 ? 1_000 : 0;
  }
}

/**
 * Standard loyalty discount (`$2.50` off orders of `$20.00` or more).
 */
@Singleton()
@Priority(10)
export class LoyaltyDiscountRule implements PricingRule {
  public readonly name = 'loyalty-base';

  public computeDiscountCents(subtotalCents: number): number {
    return subtotalCents >= 2_000 ? 250 : 0;
  }
}
