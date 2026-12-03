/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Decorator-free third-party style compliance SDK class registered declaratively via `cdi.services.json`
 * without importing `@sateen/cdi` or implementing workspace interfaces in source.
 */
export class LegacyTradeSanctionsScreener {
  /**
   * Screens an outbound order against regional trade rules.
   */
  public screen(orderId: string, destinationCountry: string): string {
    return `CLEARED:${destinationCountry.toUpperCase()}:${orderId}`;
  }
}
