/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import * as cdi from '@sateen/cdi';

/**
 * International export compliance domain organized with nested TypeScript namespaces and `import * as cdi`.
 */
export namespace InternationalCompliance {
  /**
   * Contract for screening cross-border orders prior to fulfillment.
   */
  export interface CustomsScreener {
    /**
     * Returns a compliance clearance token for `orderId` shipping to `destinationCountry`.
     */
    screen(orderId: string, destinationCountry: string): string;
  }

  /**
   * European Union VAT compliance sub-namespace.
   */
  export namespace Eu {
    /**
     * Validates EU cross-border VAT numbers and stamps clearance records.
     */
    @cdi.Singleton()
    export class VatComplianceAuditor {
      private readonly merchantCode: cdi.Named<string, 'merchantCode'> = cdi.inject();

      /**
       * Formats an EU VAT audit stamp for `orderId`.
       */
      public stampEuVat(orderId: string): string {
        return `EU-VAT(${this.merchantCode}):${orderId}`;
      }
    }
  }

  /**
   * High-level coordinator combining a declaratively bound {@link CustomsScreener} with {@link Eu.VatComplianceAuditor}.
   */
  @cdi.Singleton()
  export class ExportComplianceCoordinator {
    public constructor(
      private readonly screener: CustomsScreener,
      private readonly euAuditor: Eu.VatComplianceAuditor
    ) {}

    /**
     * Evaluates customs clearance and optional EU VAT stamping for an international order.
     */
    public verifyExport(orderId: string, destinationCountry: string): string {
      const clearance = this.screener.screen(orderId, destinationCountry);
      if (destinationCountry.toUpperCase() === 'DE' || destinationCountry.toUpperCase() === 'FR') {
        return `${clearance}|${this.euAuditor.stampEuVat(orderId)}`;
      }
      return clearance;
    }
  }
}
