/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Alternative,
  type CdiScopeExternals,
  defineContract,
  defineScope,
  Lazy,
  Named,
  PostConstruct,
  PreDestroy,
  Scoped,
  Singleton
} from '@sateen/cdi';

export const PanelScoped = defineScope('panel');

export interface PanelScopeExternals extends CdiScopeExternals<'panel'> {
  readonly panelId: string;
}

export interface PricingGateway {
  quote(sku: string): string;
}

export const PricingGateway = defineContract<PricingGateway>('PricingGateway');
export const VipPricingGateway = defineContract<PricingGateway>('PricingGateway', { qualifier: 'vip' });

@Singleton()
export class StandardPricingGateway implements PricingGateway {
  public quote(sku: string): string {
    return `std:${sku}:100`;
  }
}

@Singleton()
@Named('vip')
export class DiscountVipPricingGateway implements PricingGateway {
  public quote(sku: string): string {
    return `vip:${sku}:80`;
  }
}

@Alternative()
@Singleton()
export class TestPricingGateway implements PricingGateway {
  public quote(sku: string): string {
    return `fake:${sku}:42`;
  }
}

@Scoped('panel')
export class PanelSessionState {
  public static createdPanels: string[] = [];
  public static disposedPanels: string[] = [];

  public initialized = false;
  public disposed = false;
  public clicks = 0;
  public readonly instanceId: number;
  private static nextId = 1;

  public constructor() {
    this.instanceId = PanelSessionState.nextId;
    PanelSessionState.nextId += 1;
  }

  public static resetForTest(): void {
    PanelSessionState.createdPanels = [];
    PanelSessionState.disposedPanels = [];
    PanelSessionState.nextId = 1;
  }

  @PostConstruct()
  public onInit(): void {
    this.initialized = true;
    PanelSessionState.createdPanels.push(`panel#${this.instanceId}`);
  }

  @PreDestroy()
  public onDestroy(): void {
    this.disposed = true;
    PanelSessionState.disposedPanels.push(`panel#${this.instanceId}`);
  }

  public increment(): number {
    this.clicks += 1;
    return this.clicks;
  }
}

@Lazy()
@Singleton()
export class LazyInvoiceAnalytics {
  public static loadCount = 0;

  @PostConstruct()
  public onInit(): void {
    LazyInvoiceAnalytics.loadCount += 1;
  }

  public summary(): string {
    return `analytics-v${LazyInvoiceAnalytics.loadCount}`;
  }
}
