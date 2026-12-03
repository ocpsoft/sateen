/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '@sateen/cdi';
import { CDI_DIAGNOSTIC_CODES } from '@sateen/cdi/ts-plugin';
import { describe, expect, it } from 'vitest';
import { TestDeployment } from '../src/index';
import { createCdiTest } from '../src/vitest';
import {
  type AsyncDocumentExporter,
  ConsumerLazyInvoiceCoordinator,
  DependentTaxCalculator,
  DocumentExportedEvent,
  InferredAsyncBillingConsumer,
  InferredAsyncBillingService,
  InvalidExplicitLazyConsumer,
  InvalidMixedLazyConsumer,
  LazyProxyLifecycleLog,
  MixedLazyDocumentBean,
  OuterLazyOrchestrator,
  ProductionInvoiceArchiver,
  ProductionPdfExporter,
  RequestTenantReport,
  RoundingTaxDecorator,
  TaxQuoteService,
  TenantReportController,
  TransparentReportConsumer,
  WatermarkPdfDecorator
} from './lazy-proxy-fixtures';

describe('TestDeployment 3-tier lazy proxy execution', () => {
  it('supports Tier 1 transparent @Lazy() proxies, decorators, event recording, deployment.resolve, and teardown', async () => {
    const log = await (async (): Promise<LazyProxyLifecycleLog> => {
      await using deployment = await TestDeployment.create({ scanDirs: ['src', 'tests'] })
        .addClasses(TransparentReportConsumer, ProductionPdfExporter, WatermarkPdfDecorator, LazyProxyLifecycleLog)
        .boot();

      const { consumer, lifecycle } = deployment.resolve({
        consumer: TransparentReportConsumer,
        lifecycle: LazyProxyLifecycleLog
      });
      const recorder = deployment.recordEvents(DocumentExportedEvent);

      expect(lifecycle.entries).toEqual([]);
      expect(recorder.count).toBe(0);

      const first = await consumer.generate('ORD-101');
      expect(first).toBe('watermark(pdf:ORD-101)');
      expect(lifecycle.entries).toEqual(['pdf:ctor', 'pdf:init']);
      expect(recorder.events).toEqual([new DocumentExportedEvent('ORD-101', 'pdf:ORD-101')]);

      const second = await consumer.generate('ORD-102');
      expect(second).toBe('watermark(pdf:ORD-102)');
      expect(lifecycle.entries).toEqual(['pdf:ctor', 'pdf:init']);
      expect(recorder.count).toBe(2);

      return lifecycle;
    })();

    expect(log.entries).toEqual(['pdf:ctor', 'pdf:init', 'pdf:destroy']);
  });

  it('supports Tier 2 consumer-side Lazy<T> and @Lazy() field injection without eagerly warming singletons on boot', async () => {
    let capturedLog: LazyProxyLifecycleLog | undefined;

    {
      await using deployment = await TestDeployment.create({ scanDirs: ['src', 'tests'] })
        .addClasses(ConsumerLazyInvoiceCoordinator, ProductionInvoiceArchiver, LazyProxyLifecycleLog)
        .boot();

      const { coordinator, log } = deployment.resolve({
        coordinator: ConsumerLazyInvoiceCoordinator,
        log: LazyProxyLifecycleLog
      });
      capturedLog = log;

      expect(log.entries).toEqual([]);
      expect(() => deployment.get(ProductionInvoiceArchiver)).toThrow(CdiDeploymentError);

      expect(await coordinator.archiveViaCtor('INV-1')).toBe('archived:INV-1');
      expect(log.entries).toEqual(['archiver:ctor', 'archiver:init']);

      expect(await coordinator.archiveViaField('INV-2')).toBe('archived:INV-2');
      expect(log.entries).toEqual(['archiver:ctor', 'archiver:init']);
    }

    expect(capturedLog?.entries).toEqual(['archiver:ctor', 'archiver:init', 'archiver:destroy']);
  });

  it('memoizes @Dependent() lazy proxies per injection site and preserves tracked @Decorator teardown', async () => {
    let capturedLog: LazyProxyLifecycleLog | undefined;

    {
      await using deployment = await TestDeployment.create({ scanDirs: ['src', 'tests'] })
        .addClasses(TaxQuoteService, DependentTaxCalculator, RoundingTaxDecorator, LazyProxyLifecycleLog)
        .boot();

      const { quotes, log } = deployment.resolve({
        quotes: TaxQuoteService,
        log: LazyProxyLifecycleLog
      });
      capturedLog = log;

      expect(log.entries).toEqual([]);
      expect(await quotes.quote(100)).toBe(111);
      expect(await quotes.quote(100)).toBe(121);
      expect(log.entries).toEqual(['tax:ctor', 'tax:init']);
    }

    expect(capturedLog?.entries).toEqual(['tax:ctor', 'tax:init', 'tax:destroy']);
  });

  it('resolves normal-scoped @Lazy() proxies against the active ambient scope via requireActiveScope', async () => {
    await using deployment = await TestDeployment.create({ scanDirs: ['src', 'tests'] })
      .addClasses(TenantReportController, RequestTenantReport, LazyProxyLifecycleLog)
      .boot();

    const { controller, log } = deployment.resolve({
      controller: TenantReportController,
      log: LazyProxyLifecycleLog
    });

    expect(log.entries).toEqual([]);
    await expect(controller.renderCurrent()).rejects.toThrow(CdiDeploymentError);

    const alphaOutput = await deployment.runScope('proxied-request', { tenantId: 'acme' }, async () => {
      const first = await controller.renderCurrent();
      const second = await controller.renderCurrent();
      return [first, second] as const;
    });
    expect(alphaOutput).toEqual(['report:acme', 'report:acme']);

    const betaOutput = await deployment.runScope('proxied-request', { tenantId: 'globex' }, () =>
      controller.renderCurrent()
    );
    expect(betaOutput).toBe('report:globex');

    expect(log.entries).toEqual([
      'tenant-report:ctor:acme',
      'tenant-report:init:acme',
      'tenant-report:destroy:acme',
      'tenant-report:ctor:globex',
      'tenant-report:init:globex',
      'tenant-report:destroy:globex'
    ]);
  });

  it('keeps nested Lazy<T> proxies deferred when instantiated inside an async @Lazy() bean', async () => {
    await using deployment = await TestDeployment.create({ scanDirs: ['src', 'tests'] })
      .addClasses(OuterLazyOrchestrator, ProductionInvoiceArchiver, LazyProxyLifecycleLog)
      .boot();

    const log = deployment.get(LazyProxyLifecycleLog);
    expect(log.entries).toEqual([]);

    const orchestrator = await deployment.getAsync(OuterLazyOrchestrator);
    expect(log.entries).toEqual(['outer:ctor']);

    expect(await orchestrator.run('INV-77')).toBe('archived:INV-77');
    expect(log.entries).toEqual(['outer:ctor', 'outer:run', 'archiver:ctor', 'archiver:init']);
  });

  it('supports @Alternative() overrides of lazy-proxied beans and TypeChecker-backed inferred async contracts', async () => {
    class FakePdfExporter implements AsyncDocumentExporter {
      public readonly calls: string[] = [];

      public async exportPdf(orderId: string): Promise<string> {
        this.calls.push(orderId);
        return `fake-pdf:${orderId}`;
      }
    }

    await using altDeployment = await TestDeployment.create({ scanDirs: ['src', 'tests'] })
      .addClasses(TransparentReportConsumer, ProductionPdfExporter, LazyProxyLifecycleLog)
      .addAlternatives(FakePdfExporter)
      .boot();

    const { consumer } = altDeployment.resolve({ consumer: TransparentReportConsumer });
    expect(await consumer.generate('ORD-500')).toBe('fake-pdf:ORD-500');
    expect(altDeployment.get(LazyProxyLifecycleLog).entries).toEqual([]);

    await using tcDeployment = await TestDeployment.create({ scanDirs: ['src', 'tests'] })
      .addClasses(InferredAsyncBillingConsumer, InferredAsyncBillingService, LazyProxyLifecycleLog)
      .boot();

    const { billingConsumer, log } = tcDeployment.resolve({
      billingConsumer: InferredAsyncBillingConsumer,
      log: LazyProxyLifecycleLog
    });
    expect(log.entries).toEqual([]);
    expect(await billingConsumer.execute('ORD-900')).toBe('charged:ORD-900');
    expect(log.entries).toEqual(['inferred-billing:ctor']);
  });

  it('integrates invalid non-async lazy proxy contracts with expectFailure(96505) and symbolic codes', async () => {
    const tier1Err = await TestDeployment.create({ scanDirs: ['src', 'tests'] })
      .addClasses(InvalidMixedLazyConsumer, MixedLazyDocumentBean)
      .expectFailure(CDI_DIAGNOSTIC_CODES.EAGER_DEPENDENCY_ON_LAZY_BEAN);
    expect(tier1Err.code).toBe('EAGER_DEPENDENCY_ON_LAZY_BEAN');
    expect(tier1Err.message).toContain('formatLabel');
    expect(tier1Err.message).toContain('version');
    expect(tier1Err.message).toContain('AsyncProvider<MixedDocumentPort>');

    const tier2Err = await TestDeployment.create({ scanDirs: ['src', 'tests'] })
      .addClasses(InvalidExplicitLazyConsumer, MixedLazyDocumentBean)
      .expectFailure('EAGER_DEPENDENCY_ON_LAZY_BEAN');
    expect(tier2Err.code).toBe('EAGER_DEPENDENCY_ON_LAZY_BEAN');
    expect(tier2Err.message).toContain('formatLabel');
    expect(tier2Err.message).toContain('version');
  });

  const lazyCdiTest = createCdiTest(
    () =>
      TestDeployment.create({ scanDirs: ['src', 'tests'] })
        .addClasses(TransparentReportConsumer, ProductionPdfExporter, LazyProxyLifecycleLog)
        .boot(),
    {
      consumer: TransparentReportConsumer,
      log: LazyProxyLifecycleLog
    }
  );

  lazyCdiTest(
    'works seamlessly with @sateen/test-harness/vitest createCdiTest fixtures and recordEvents',
    async ({ deployment, consumer, log }) => {
      const recorder = deployment.recordEvents(DocumentExportedEvent);
      expect(log.entries).toEqual([]);
      expect(await consumer.generate('ORD-777')).toBe('pdf:ORD-777');
      expect(log.entries).toEqual(['pdf:ctor', 'pdf:init']);
      expect(recorder.last).toEqual(new DocumentExportedEvent('ORD-777', 'pdf:ORD-777'));
    }
  );
});
