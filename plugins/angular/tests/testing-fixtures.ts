/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { Component, InjectionToken, inject } from '@angular/core';
import { type CdiExternals, type Named, PreDestroy, Singleton } from '@sateen/cdi';
import { defineAngularContract, injectLazy, provideCdiChildScope } from '../src/index';
import {
  AbstractPaymentGateway,
  AbstractReportExporter,
  BillingLedger,
  CheckoutOrchestrator,
  LazyCsvReportExporter,
  type PlainLegacyPort,
  RequestScoped
} from './fixtures';

export interface TestBedFixtureExternals extends CdiExternals {
  readonly apiOrigin: Named<string, 'apiOrigin'>;
  readonly requestId: Named<string, 'requestId'>;
  readonly teardownRecorder: TeardownRecorder;
}

export interface TeardownRecorder {
  push(step: string): void;
}

export const LEGACY_PORT_CONTRACT = defineAngularContract<PlainLegacyPort>('PlainLegacyPort');
export const UNARCHIVED_ANGULAR_CONTRACT = defineAngularContract<{ ping(): string }>('UnarchivedDomainPort');
export const UNMAPPED_RAW_INJECTION_TOKEN = new InjectionToken<string>('UNMAPPED_RAW_INJECTION_TOKEN');
export const EXTRA_CUSTOM_TOKEN = new InjectionToken<BillingLedger>('EXTRA_CUSTOM_TOKEN');

@Singleton()
export class ProductionTestBedLedger implements BillingLedger {
  public constructor(
    private readonly apiOrigin: Named<string, 'apiOrigin'>,
    private readonly teardown: TeardownRecorder
  ) {}

  @PreDestroy()
  public close(): void {
    this.teardown.push('ledger:closed');
  }

  public record(entry: string): string {
    return `${this.apiOrigin}:${entry}`;
  }
}

@Singleton()
export class TestBedStripeGateway extends AbstractPaymentGateway {
  public constructor(
    private readonly ledger: BillingLedger,
    private readonly teardown: TeardownRecorder
  ) {
    super();
  }

  @PreDestroy()
  public shutdown(): void {
    this.teardown.push('gateway:shutdown');
  }

  public charge(cents: number): string {
    return this.ledger.record(`charge:${cents}`);
  }
}

@Singleton()
export class LivePlainLegacyAdapter implements PlainLegacyPort {
  public describe(): string {
    return 'live-legacy-adapter';
  }
}

@RequestScoped()
export class TestBedRequestTrace {
  public disposed = false;

  public constructor(public readonly requestId: Named<string, 'requestId'>) {}

  @PreDestroy()
  public cleanup(): void {
    this.disposed = true;
  }
}

export class FakeInMemoryBillingLedger implements BillingLedger {
  public readonly recorded: string[] = [];

  public constructor(private readonly teardown: TeardownRecorder) {}

  @PreDestroy()
  public closeFake(): void {
    this.teardown.push('fake-ledger:closed');
  }

  public record(entry: string): string {
    const receipt = `fake-ledger:${entry}`;
    this.recorded.push(receipt);
    return receipt;
  }
}

export class CheckoutSummaryComponent {
  public readonly ledger = inject(BillingLedger);
  public readonly gateway = inject(AbstractPaymentGateway);
  public readonly orchestrator = inject(CheckoutOrchestrator);
  public readonly legacyPort = inject(LEGACY_PORT_CONTRACT);
  public readonly loadCsvExporter = injectLazy(LazyCsvReportExporter);
  public readonly loadAbstractExporter = injectLazy(AbstractReportExporter);

  public receipt = 'idle';
  public exportedCsv = '';

  public pay(cents: number): void {
    this.receipt = this.orchestrator.checkout(cents);
  }

  public async exportSummary(rows: readonly string[]): Promise<void> {
    const exporter = await this.loadCsvExporter();
    const abstractExporter = await this.loadAbstractExporter();
    if (exporter === abstractExporter) {
      this.exportedCsv = exporter.exportCsv(rows);
    }
  }
}

Component({
  selector: 'td-test-checkout-summary',
  standalone: true,
  template: '<section class="summary">{{ receipt }}|{{ legacyPort.describe() }}|{{ exportedCsv }}</section>'
})(CheckoutSummaryComponent);

export class ScopedRequestBannerComponent {
  public readonly trace = inject(TestBedRequestTrace);
  public readonly ledger = inject(BillingLedger);
}

Component({
  selector: 'td-test-request-banner',
  standalone: true,
  providers: [
    provideCdiChildScope('request', {
      externals: () => ({ requestId: 'component-req-77' }),
      tokens: [TestBedRequestTrace]
    })
  ],
  template: '<span class="trace">{{ trace.requestId }}</span>'
})(ScopedRequestBannerComponent);
