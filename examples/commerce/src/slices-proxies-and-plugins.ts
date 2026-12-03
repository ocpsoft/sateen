/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { ContainerRoot, definePluginContract, defineScope, type Instance, Produces, Singleton } from '@sateen/cdi';
import type { PricingRule } from './contracts';
import type { TaxCalculator } from './pricing-and-tax';

/**
 * Runtime plugin contract token enabling post-compile {@link PricingRule} extensions via `scope.registerPlugin(...)`.
 */
export const PricingRulePluginContract = definePluginContract<PricingRule>('PricingRule');

/**
 * Normal-scoped ambient tenant context (`{ proxy: true }`) injectable directly into `@Singleton` services.
 */
export const TenantScoped = defineScope('tenant', { proxy: true });

/**
 * Per-tenant contextual state isolated across concurrent `container.runScope('tenant', ...)` executions.
 */
@TenantScoped()
export class ActiveTenantContext {
  /**
   * Active tenant slug for the ambient tenant scope.
   */
  public tenantId = 'unassigned';

  /**
   * Formats the active tenant tag for invoice headers.
   */
  public describeTenant(): string {
    return `tenant:${this.tenantId}`;
  }
}

/**
 * Singleton billing helper that injects normal-scoped {@link ActiveTenantContext} directly via its ambient client proxy.
 */
@Singleton()
export class TenantAwareInvoiceService {
  public constructor(public readonly tenant: ActiveTenantContext) {}

  /**
   * Formats an invoice header scoped to the ambient {@link ActiveTenantContext}.
   */
  public formatInvoiceHeader(orderId: string): string {
    return `[${this.tenant.describeTenant()}] invoice:${orderId}`;
  }
}

/**
 * Full currency and rounding configuration shape narrowed via TypeScript utility types.
 */
export type QuoteSettingsBundle = {
  /**
   * ISO-4217 currency code.
   */
  readonly currencyCode: string;

  /**
   * Minor-unit rounding policy label.
   */
  readonly roundingMode: string;

  /**
   * Minor-unit decimal precision.
   */
  readonly precisionDigits: number;
};

/**
 * Utility-narrowed configuration shape resolved through `@sateen`'s hybrid `ts.TypeChecker` fallback.
 */
export type QuoteDisplaySlice = Pick<QuoteSettingsBundle, 'currencyCode' | 'roundingMode'>;

/**
 * Formatted currency banner value object produced with an omitted return type annotation.
 */
export class QuoteCurrencyBanner {
  public constructor(public readonly label: string) {}
}

/**
 * Type alias over {@link QuoteCurrencyBanner} resolved semantically in hybrid mode.
 */
export type BannerAlias = QuoteCurrencyBanner;

/**
 * Producer module showcasing `Pick<...>` utility-type binding and omitted `@Produces()` return type inference.
 */
@Singleton()
export class QuoteSettingsModule {
  @Produces()
  @Singleton()
  public buildDisplaySlice(): QuoteDisplaySlice {
    return {
      currencyCode: 'USD',
      roundingMode: 'half-even'
    };
  }

  @Produces()
  @Singleton()
  public buildCurrencyBanner(display: QuoteDisplaySlice) {
    return new QuoteCurrencyBanner(`${display.currencyCode} (${display.roundingMode})`);
  }
}

/**
 * Calculated quote preview summary returned by {@link QuotePreviewEndpoint}.
 */
export type QuotePreviewSummary = {
  /**
   * Formatted currency and rounding banner.
   */
  readonly currencyBanner: string;

  /**
   * Gross subtotal in cents.
   */
  readonly subtotalCents: number;

  /**
   * Combined promotional discount in cents (including any dynamically registered {@link PricingRule} plugins).
   */
  readonly discountCents: number;

  /**
   * Calculated sales tax in cents.
   */
  readonly taxCents: number;

  /**
   * Final estimated total in cents.
   */
  readonly totalCents: number;
};

/**
 * Lightweight synchronous `@ContainerRoot('QuoteSlice')` entrypoint slice requiring only `taxBasisPoints`
 * and completely tree-shaking payment gateways, fulfillment carriers, and async catalog warmup beans.
 */
@Singleton()
@ContainerRoot('QuoteSlice')
export class QuotePreviewEndpoint {
  public constructor(
    private readonly banner: BannerAlias,
    private readonly taxCalculator: TaxCalculator,
    private readonly pricingRules: Instance<PricingRule>
  ) {}

  /**
   * Computes a lightweight quote breakdown without touching payment or fulfillment subsystems.
   */
  public previewTotalCents(subtotalCents: number): QuotePreviewSummary {
    let rawDiscountCents = 0;
    for (const rule of this.pricingRules) {
      rawDiscountCents += rule.computeDiscountCents(subtotalCents);
    }
    const discountCents = Math.min(subtotalCents, rawDiscountCents);
    const discountedSubtotalCents = subtotalCents - discountCents;
    const taxCents = this.taxCalculator.computeTaxCents(discountedSubtotalCents);

    return {
      currencyBanner: this.banner.label,
      subtotalCents,
      discountCents,
      taxCents,
      totalCents: discountedSubtotalCents + taxCents
    };
  }
}
