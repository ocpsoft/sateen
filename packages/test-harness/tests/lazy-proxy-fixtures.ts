/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CdiScopeExternals,
  Decorator,
  type Delegate,
  Dependent,
  defineContract,
  defineScope,
  type EventEmitter,
  Inject,
  Lazy,
  type Named,
  PostConstruct,
  PreDestroy,
  Priority,
  Singleton
} from '@sateen/cdi';

export const ProxiedRequestScoped = defineScope('proxied-request', { proxy: true });

export interface ProxiedRequestExternals extends CdiScopeExternals<'proxied-request'> {
  readonly tenantId: Named<string, 'tenantId'>;
}

export class DocumentExportedEvent {
  public constructor(
    public readonly orderId: string,
    public readonly output: string
  ) {}
}

@Singleton()
export class LazyProxyLifecycleLog {
  public readonly entries: string[] = [];

  public record(entry: string): void {
    this.entries.push(entry);
  }
}

export interface AsyncDocumentExporter {
  exportPdf(orderId: string): Promise<string>;
}
export const AsyncDocumentExporter = defineContract<AsyncDocumentExporter>('AsyncDocumentExporter');

@Lazy()
@Singleton()
export class ProductionPdfExporter implements AsyncDocumentExporter {
  public constructor(
    private readonly log: LazyProxyLifecycleLog,
    private readonly events: EventEmitter<DocumentExportedEvent>
  ) {
    this.log.record('pdf:ctor');
  }

  @PostConstruct()
  public onInit(): void {
    this.log.record('pdf:init');
  }

  @PreDestroy()
  public onDestroy(): void {
    this.log.record('pdf:destroy');
  }

  public async exportPdf(orderId: string): Promise<string> {
    const output = `pdf:${orderId}`;
    this.events.fire(new DocumentExportedEvent(orderId, output));
    return output;
  }
}

@Decorator()
@Priority(10)
export class WatermarkPdfDecorator implements AsyncDocumentExporter {
  public constructor(private readonly delegate: Delegate<AsyncDocumentExporter>) {}

  public async exportPdf(orderId: string): Promise<string> {
    return `watermark(${await this.delegate.exportPdf(orderId)})`;
  }
}

@Singleton()
export class TransparentReportConsumer {
  public constructor(private readonly exporter: AsyncDocumentExporter) {}

  public generate(orderId: string): Promise<string> {
    return this.exporter.exportPdf(orderId);
  }
}

export interface AsyncInvoiceArchiver {
  archive(invoiceId: string): Promise<string>;
}

@Singleton()
export class ProductionInvoiceArchiver implements AsyncInvoiceArchiver {
  public constructor(private readonly log: LazyProxyLifecycleLog) {
    this.log.record('archiver:ctor');
  }

  @PostConstruct()
  public onInit(): void {
    this.log.record('archiver:init');
  }

  @PreDestroy()
  public onDestroy(): void {
    this.log.record('archiver:destroy');
  }

  public async archive(invoiceId: string): Promise<string> {
    return `archived:${invoiceId}`;
  }
}

@Singleton()
export class ConsumerLazyInvoiceCoordinator {
  @Inject()
  @Lazy()
  private readonly fieldArchiver!: AsyncInvoiceArchiver;

  public constructor(private readonly ctorArchiver: Lazy<AsyncInvoiceArchiver>) {}

  public archiveViaCtor(invoiceId: string): Promise<string> {
    return this.ctorArchiver.archive(invoiceId);
  }

  public archiveViaField(invoiceId: string): Promise<string> {
    return this.fieldArchiver.archive(invoiceId);
  }
}

export interface AsyncTaxCalculator {
  calculate(cents: number): Promise<number>;
}

@Lazy()
@Dependent()
export class DependentTaxCalculator implements AsyncTaxCalculator {
  private calls = 0;

  public constructor(private readonly log: LazyProxyLifecycleLog) {
    this.log.record('tax:ctor');
  }

  @PostConstruct()
  public onInit(): void {
    this.log.record('tax:init');
  }

  @PreDestroy()
  public onDestroy(): void {
    this.log.record('tax:destroy');
  }

  public async calculate(cents: number): Promise<number> {
    this.calls += 1;
    return cents + this.calls * 10;
  }
}

@Decorator()
@Priority(10)
export class RoundingTaxDecorator implements AsyncTaxCalculator {
  public constructor(private readonly delegate: Delegate<AsyncTaxCalculator>) {}

  public async calculate(cents: number): Promise<number> {
    return (await this.delegate.calculate(cents)) + 1;
  }
}

@Singleton()
export class TaxQuoteService {
  public constructor(private readonly calculator: AsyncTaxCalculator) {}

  public quote(cents: number): Promise<number> {
    return this.calculator.calculate(cents);
  }
}

export interface AsyncTenantReport {
  render(): Promise<string>;
}

@Lazy()
@ProxiedRequestScoped()
export class RequestTenantReport implements AsyncTenantReport {
  public constructor(
    private readonly tenantId: Named<string, 'tenantId'>,
    private readonly log: LazyProxyLifecycleLog
  ) {
    this.log.record(`tenant-report:ctor:${this.tenantId}`);
  }

  @PostConstruct()
  public onInit(): void {
    this.log.record(`tenant-report:init:${this.tenantId}`);
  }

  @PreDestroy()
  public onDestroy(): void {
    this.log.record(`tenant-report:destroy:${this.tenantId}`);
  }

  public async render(): Promise<string> {
    return `report:${this.tenantId}`;
  }
}

@Singleton()
export class TenantReportController {
  public constructor(private readonly report: AsyncTenantReport) {}

  public renderCurrent(): Promise<string> {
    return this.report.render();
  }
}

@Lazy()
@Singleton()
export class OuterLazyOrchestrator {
  public constructor(
    private readonly archiver: Lazy<AsyncInvoiceArchiver>,
    private readonly log: LazyProxyLifecycleLog
  ) {
    this.log.record('outer:ctor');
  }

  public async run(invoiceId: string): Promise<string> {
    this.log.record('outer:run');
    return this.archiver.archive(invoiceId);
  }
}

@Lazy()
@Singleton()
export class InferredAsyncBillingService {
  public constructor(private readonly log: LazyProxyLifecycleLog) {
    this.log.record('inferred-billing:ctor');
  }

  public charge(orderId: string) {
    return Promise.resolve(`charged:${orderId}`);
  }
}

@Singleton()
export class InferredAsyncBillingConsumer {
  public constructor(private readonly billing: InferredAsyncBillingService) {}

  public execute(orderId: string): Promise<string> {
    return this.billing.charge(orderId);
  }
}

export interface MixedDocumentPort {
  exportPdf(orderId: string): Promise<string>;
  formatLabel(orderId: string): string;
  readonly version: number;
}

@Lazy()
@Singleton()
export class MixedLazyDocumentBean implements MixedDocumentPort {
  public readonly version = 2;

  public async exportPdf(orderId: string): Promise<string> {
    return `pdf:${orderId}`;
  }

  public formatLabel(orderId: string): string {
    return `label:${orderId}`;
  }
}

@Singleton()
export class InvalidMixedLazyConsumer {
  public constructor(public readonly docs: MixedDocumentPort) {}
}

@Singleton()
export class InvalidExplicitLazyConsumer {
  public constructor(public readonly docs: Lazy<MixedDocumentPort>) {}
}
