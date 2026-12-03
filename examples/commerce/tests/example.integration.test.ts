/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CdiDeploymentError, PostConstruct, PreDestroy, withInjectedMembers } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import * as esbuild from 'esbuild';
import { describe, expect, it } from 'vitest';
import * as containerGenMod from '../src/cdi-container.gen';
import {
  ActiveTenantContext,
  AuditLogStore,
  AuditMethodInterceptor,
  BoundaryTraceInterceptor,
  BoundaryTraceStore,
  BulkOrderDiscountRule,
  bootstrapAppContainer,
  bootstrapWarmupSliceContainer,
  CheckoutRequestHandler,
  CheckoutService,
  createQuoteSliceContainer,
  createQuoteSliceScope,
  EphemeralShippingLabel,
  ExpressAirCarrier,
  FulfillmentCoordinator,
  HighValueSettlementObserver,
  IdempotentPaymentDecorator,
  InMemoryIdempotencyCache,
  InMemoryReceiptCache,
  InternationalCompliance,
  LazyReceiptPdfExporter,
  LegacyTradeSanctionsScreener,
  LoyaltyDiscountRule,
  MemoryEntityCache,
  OrderAnalyticsObserver,
  OrderHistoryFacade,
  type PaymentGateway,
  type PricingRule,
  PricingRulePluginContract,
  PriorityExpressAirCarrier,
  QuotePreviewEndpoint,
  QuoteSettingsModule,
  ReceiptRepository,
  RequestContext,
  resolveActiveTenantContext,
  resolveCheckoutRequestHandler,
  resolveQuotePreviewEndpoint,
  resolveRequestContext,
  StandardDomesticCarrier,
  type StripePaymentGateway,
  TaxCalculator,
  type TelemetryChannel,
  TelemetryChannelFactory,
  TenantAwareInvoiceService
} from '../src/index';

describe('Commerce Checkout Sample Application (@sateen/example)', () => {
  describe('generated compile-time container (src/cdi-container.gen.ts)', () => {
    it('wires unordered interfaces, unannotated classes, qualifiers, multi-bindings, interceptors, decorators, events, custom request scopes, and lifecycle hooks', async () => {
      let stripeGatewayRef: StripePaymentGateway | undefined;

      {
        await using container = await bootstrapAppContainer({
          taxBasisPoints: 800,
          merchantCode: 'MERCH_LIVE'
        });

        stripeGatewayRef = container.stripePaymentGateway;
        expect(stripeGatewayRef.connected).toBe(true);

        const executeInRequest = async (correlationId: string, orderId: string) => {
          await using requestScope = container.beginScope('request');
          resolveRequestContext(requestScope).correlationId = correlationId;
          return resolveCheckoutRequestHandler(requestScope).handleRequest(orderId, [
            { sku: 'DECK-BOX', unitPriceCents: 6000, quantity: 2 }
          ]);
        };

        const firstReceipt = await executeInRequest('corr-101', 'ord-1001');
        expect(firstReceipt.subtotalCents).toBe(12_000);
        // BulkOrderDiscountRule (1000) + LoyaltyDiscountRule (250) = 1250 -> discounted = 10750
        expect(firstReceipt.discountCents).toBe(1_250);
        // 8% tax on 10750 = 860 -> total = 11610
        expect(firstReceipt.taxCents).toBe(860);
        expect(firstReceipt.totalCents).toBe(11_610);
        expect(firstReceipt.correlationId).toBe('corr-101');
        expect(firstReceipt.chargeReference).toBe('stripe:MERCH_LIVE:ord-1001:11610#1');

        // Submitting the same orderId again hits IdempotentPaymentDecorator without charging Stripe twice
        const duplicateReceipt = await executeInRequest('corr-102', 'ord-1001');
        expect(duplicateReceipt.correlationId).toBe('corr-102');
        expect(duplicateReceipt.chargeReference).toBe('cached(stripe:MERCH_LIVE:ord-1001:11610#1)');

        expect(container.auditLogStore.entries).toEqual([
          'checkout.submit:CheckoutService.submitOrder(ord-1001)',
          'checkout.submit:CheckoutService.submitOrder(ord-1001)'
        ]);

        expect(container.orderAnalyticsObserver.completedOrders).toEqual([
          { orderId: 'ord-1001', totalCents: 11_610 },
          { orderId: 'ord-1001', totalCents: 11_610 }
        ]);

        // Verify parameterized EntityRepository<CheckoutReceipt>, open generic MemoryEntityCache<CheckoutReceipt>,
        // constructor-less OrderHistoryFacade, and on-demand @Lazy() LazyReceiptPdfExporter via AsyncProvider<T>
        expect(LazyReceiptPdfExporter.loadedInstances).toBe(0);
        const savedReceipt = container.orderHistoryFacade.findReceipt('ord-1001');
        expect(savedReceipt?.totalCents).toBe(11_610);

        const exportedPdf = await container.orderHistoryFacade.exportReceiptPdf('ord-1001');
        expect(LazyReceiptPdfExporter.loadedInstances).toBe(1);
        expect(exportedPdf).toContain('PDF[ord-1001]:total=11610');
      }

      // AsyncDisposable ('await using') automatically ran @PreDestroy on StripePaymentGateway
      expect(stripeGatewayRef?.connected).toBe(false);
    });

    it('supports container-free unit testing of constructor-less beans via withInjectedMembers', async () => {
      const facade = withInjectedMembers(
        [
          {
            save: () => undefined,
            findById: (id: string) =>
              id === 'ord-unit'
                ? {
                    orderId: 'ord-unit',
                    subtotalCents: 500,
                    discountCents: 0,
                    taxCents: 0,
                    totalCents: 500,
                    chargeReference: 'unit-ref',
                    correlationId: 'corr-unit'
                  }
                : undefined
          },
          async () => ({
            exportPdf: (id: string) => `unit-pdf:${id}`
          })
        ],
        () => new OrderHistoryFacade()
      );

      expect(facade.findReceipt('ord-unit')?.chargeReference).toBe('unit-ref');
      expect(await facade.exportReceiptPdf('ord-unit')).toBe('unit-pdf:ord-unit');
    });

    it('wires @Produces/@Disposes, stereotypes, @Specializes, @Vetoed, Instance<T>, InjectionPoint, class interceptors, and @ObservesAsync/IF_EXISTS events', async () => {
      let channelRef: TelemetryChannel | undefined;
      EphemeralShippingLabel.releasedIds.length = 0;

      {
        await using container = await bootstrapAppContainer({
          taxBasisPoints: 800,
          merchantCode: 'MERCH_JSR365'
        });

        const coordinator = container.fulfillmentCoordinator;
        channelRef = coordinator.telemetryChannel;
        expect(channelRef.endpoint).toBe('wss://telemetry.internal/MERCH_JSR365');
        expect(channelRef.closed).toBe(false);

        // InjectionPoint metadata populated by @Produces() ComponentLogger factory
        expect(coordinator.loggerPrefix).toBe('[FulfillmentCoordinator.logger]');

        // @Specializes replaces ExpressAirCarrier with PriorityExpressAirCarrier inside Instance<FulfillmentChannel>
        expect(coordinator.availableCarriers()).toEqual(['EXPRESS-PRIORITY', 'DOMESTIC-GROUND']);
        expect(coordinator.dispatchOrder('ord-900', 'express')).toBe('EXPRESS-PRIORITY:ord-900');

        // Stereotype class-level interceptor wrapped public business methods on FulfillmentCoordinator
        expect(container.boundaryTraceStore.traces).toContain('boundary:FulfillmentCoordinator.dispatchOrder');

        // Instance<EphemeralShippingLabel>.destroy() releases @Dependent instance immediately
        const tempLabelId = await coordinator.printAndRecyclePreviewLabel('ord-900');
        expect(EphemeralShippingLabel.releasedIds).toEqual([tempLabelId]);

        // Qualified fire() triggers warm IF_EXISTS @Observes listener and fireAsync() triggers @ObservesAsync listener
        await coordinator.notifyUrgentSettlement('ord-900', 25_000);
        expect(container.highValueSettlementObserver.urgentLog).toEqual(['sync-warm:ord-900', 'async:ord-900:25000']);
        expect(channelRef.messages).toContain('urgent-settled:ord-900');
      }

      // @Disposes method closed the produced TelemetryChannel when the container scope disposed
      expect(channelRef?.closed).toBe(true);
      expect(channelRef?.messages).toContain('channel.closed');
    });

    it('wires TypeScript namespaces, declarative cdi.services.json service providers, and emits @see {@link} IDE navigation links', async () => {
      await using container = await bootstrapAppContainer({
        taxBasisPoints: 800,
        merchantCode: 'MERCH_GLOBAL'
      });

      const compliance = container.internationalCompliance_ExportComplianceCoordinator;
      expect(compliance.verifyExport('ord-de-1', 'de')).toBe('CLEARED:DE:ord-de-1|EU-VAT(MERCH_GLOBAL):ord-de-1');
      expect(compliance.verifyExport('ord-us-1', 'us')).toBe('CLEARED:US:ord-us-1');

      const generatedSource = fs.readFileSync(path.resolve(import.meta.dirname, '../src/cdi-container.gen.ts'), 'utf8');
      expect(generatedSource).toContain('@see {@link InternationalCompliance.ExportComplianceCoordinator}');
      expect(generatedSource).toContain('@see {@link LegacyTradeSanctionsScreener}');
    });
  });

  describe('TestDeployment in-container slice testing (@sateen/test-harness)', () => {
    it('replaces StripePaymentGateway with an inline unannotated test double while preserving real decorators, interceptors, and unannotated TaxCalculator', async () => {
      class FakePaymentGateway implements PaymentGateway {
        public readonly recordedCharges: string[] = [];

        public charge(orderId: string, amountCents: number): string {
          const ref = `fake-gw:${orderId}:${amountCents}`;
          this.recordedCharges.push(ref);
          return ref;
        }
      }

      await using deployment = await TestDeployment.create()
        .addClasses(
          CheckoutRequestHandler,
          CheckoutService,
          BulkOrderDiscountRule,
          LoyaltyDiscountRule,
          IdempotentPaymentDecorator,
          InMemoryIdempotencyCache,
          InMemoryReceiptCache,
          ReceiptRepository,
          MemoryEntityCache,
          LazyReceiptPdfExporter,
          OrderHistoryFacade,
          AuditLogStore,
          AuditMethodInterceptor,
          OrderAnalyticsObserver,
          RequestContext
        )
        .addAlternatives(FakePaymentGateway)
        .bindExternals({
          taxBasisPoints: 500,
          merchantCode: 'TEST_UNUSED'
        })
        .boot();

      await using req = deployment.beginScope('request');
      req.get(RequestContext).correlationId = 'test-req-77';

      const handler = req.get(CheckoutRequestHandler);
      const receipt = handler.handleRequest('ord-slice-1', [
        { sku: 'PACKING-TAPE', unitPriceCents: 1500, quantity: 2 }
      ]);

      // Subtotal 3000 -> only LoyaltyDiscountRule (250) applies (< 10000 threshold) -> 2750 + 5% tax (138) = 2888
      expect(receipt.subtotalCents).toBe(3_000);
      expect(receipt.discountCents).toBe(250);
      expect(receipt.taxCents).toBe(138);
      expect(receipt.totalCents).toBe(2_888);
      expect(receipt.correlationId).toBe('test-req-77');
      expect(receipt.chargeReference).toBe('fake-gw:ord-slice-1:2888');

      expect(deployment.get(FakePaymentGateway).recordedCharges).toEqual(['fake-gw:ord-slice-1:2888']);
      expect(deployment.get(AuditLogStore).entries).toEqual([
        'checkout.submit:CheckoutService.submitOrder(ord-slice-1)'
      ]);
    });

    it('tests fulfillment stereotypes, @Produces/@Disposes, Instance<T>, InjectionPoint, and @Specializes inside TestDeployment', async () => {
      let testChannel: TelemetryChannel | undefined;
      {
        await using deployment = await TestDeployment.create()
          .addClasses(
            BoundaryTraceStore,
            BoundaryTraceInterceptor,
            TelemetryChannelFactory,
            StandardDomesticCarrier,
            ExpressAirCarrier,
            PriorityExpressAirCarrier,
            EphemeralShippingLabel,
            HighValueSettlementObserver,
            FulfillmentCoordinator
          )
          .bindExternals({
            taxBasisPoints: 500,
            merchantCode: 'TEST_MERCH'
          })
          .boot();

        const coordinator = deployment.get(FulfillmentCoordinator);
        testChannel = coordinator.telemetryChannel;
        expect(coordinator.loggerPrefix).toBe('[FulfillmentCoordinator.logger]');
        expect(coordinator.dispatchOrder('ord-td-1', 'express')).toBe('EXPRESS-PRIORITY:ord-td-1');
        expect(deployment.get(BoundaryTraceStore).traces).toContain('boundary:FulfillmentCoordinator.dispatchOrder');
      }
      expect(testChannel?.closed).toBe(true);
    });

    it('tests TypeScript namespace beans with TestDeployment.addServiceProviders and CdiExtension hooks', async () => {
      let validatedBeans = 0;
      await using deployment = await TestDeployment.create()
        .addClasses(
          InternationalCompliance.Eu.VatComplianceAuditor,
          InternationalCompliance.ExportComplianceCoordinator,
          LegacyTradeSanctionsScreener
        )
        .addServiceProviders({
          implementation: 'LegacyTradeSanctionsScreener',
          from: './src/legacy-compliance-sdk',
          provides: ['InternationalCompliance.CustomsScreener'],
          scope: 'singleton'
        })
        .addExtensions({
          name: 'compliance-audit-extension',
          validation(ctx) {
            validatedBeans = ctx.graph.beans.size;
          }
        })
        .bindExternals({
          taxBasisPoints: 500,
          merchantCode: 'TEST_EU'
        })
        .boot();

      expect(validatedBeans).toBe(3);
      const coordinator = deployment.get(InternationalCompliance.ExportComplianceCoordinator);
      expect(coordinator.verifyExport('ord-fr-9', 'FR')).toBe('CLEARED:FR:ord-fr-9|EU-VAT(TEST_EU):ord-fr-9');
    });
  });

  describe('default bundler tree-shaking verification', () => {
    it('eliminates UnusedBackofficeReportBean and StripePaymentGateway when bundling only resolveTaxCalculator', async () => {
      const containerGenPath = path.resolve(import.meta.dirname, '../src/cdi-container.gen.ts');
      const bundle = await esbuild.build({
        stdin: {
          contents: `
            import { createAppScope, resolveTaxCalculator } from ${JSON.stringify(containerGenPath)};
            const scope = createAppScope({ taxBasisPoints: 700, merchantCode: 'M' });
            console.log(resolveTaxCalculator(scope).computeTaxCents(1000));
          `,
          resolveDir: path.resolve(import.meta.dirname, '..'),
          loader: 'ts'
        },
        bundle: true,
        write: false,
        format: 'esm',
        treeShaking: true
      });

      const outputJs = bundle.outputFiles[0]?.text ?? '';
      expect(outputJs).toContain('TaxCalculator');
      expect(outputJs).not.toContain('BACKOFFICE_HEAVY_MARKER');
      expect(outputJs).not.toContain('StripePaymentGateway');
    });

    it('splits @Lazy() LazyReceiptPdfExporter out of the primary entry chunk when bundling OrderHistoryFacade with esbuild splitting', async () => {
      const containerGenPath = path.resolve(import.meta.dirname, '../src/cdi-container.gen.ts');
      const containerDistEntry = path.resolve(import.meta.dirname, '../../../packages/cdi/dist/index.js');
      const tempOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'example-split-'));
      try {
        const entryFile = path.join(tempOutDir, 'entry.ts');
        fs.writeFileSync(
          entryFile,
          `
            import { createAppScope, resolveOrderHistoryFacade } from ${JSON.stringify(containerGenPath)};
            export function bootHistory() {
              const scope = createAppScope({ taxBasisPoints: 700, merchantCode: 'M' });
              return resolveOrderHistoryFacade(scope);
            }
          `,
          'utf8'
        );

        await esbuild.build({
          entryPoints: [entryFile],
          outdir: path.join(tempOutDir, 'chunks'),
          bundle: true,
          splitting: true,
          format: 'esm',
          target: 'es2022',
          treeShaking: true,
          alias: {
            '@sateen/cdi': containerDistEntry
          }
        });

        const chunkDir = path.join(tempOutDir, 'chunks');
        const jsFiles = fs.readdirSync(chunkDir).filter(name => name.endsWith('.js'));
        expect(jsFiles.length).toBeGreaterThanOrEqual(2);

        const mainChunk = fs.readFileSync(path.join(chunkDir, 'entry.js'), 'utf8');
        expect(mainChunk).not.toContain('LAZY_PDF_RECEIPT_EXPORTER_CHUNK');

        const lazyChunks = jsFiles
          .filter(name => name !== 'entry.js')
          .map(name => fs.readFileSync(path.join(chunkDir, name), 'utf8'))
          .join('\n');
        expect(lazyChunks).toContain('LAZY_PDF_RECEIPT_EXPORTER_CHUNK');
      } finally {
        fs.rmSync(tempOutDir, { recursive: true, force: true });
      }
    });

    it('tree-shakes unrelated slices and enforces compile-time async lifecycle guards across @ContainerRoot slices', async () => {
      expect('createQuoteSliceContainer' in containerGenMod).toBe(true);
      expect('createWarmupSliceContainer' in containerGenMod).toBe(false);

      const quoteSlice = createQuoteSliceContainer({ taxBasisPoints: 500 });
      expect(quoteSlice.quotePreviewEndpoint.previewTotalCents(3_000)).toEqual({
        currencyBanner: 'USD (half-even)',
        subtotalCents: 3_000,
        discountCents: 250,
        taxCents: 138,
        totalCents: 2_888
      });
      await quoteSlice.dispose();

      await using warmupSlice = await bootstrapWarmupSliceContainer();
      expect(warmupSlice.asyncCatalogWarmupEndpoint.warmedUp).toBe(true);

      const containerGenPath = path.resolve(import.meta.dirname, '../src/cdi-container.gen.ts');
      const bundle = await esbuild.build({
        stdin: {
          contents: `
            import { createQuoteSliceContainer } from ${JSON.stringify(containerGenPath)};
            const slice = createQuoteSliceContainer({ taxBasisPoints: 700 });
            console.log(slice.quotePreviewEndpoint.previewTotalCents(4000));
          `,
          resolveDir: path.resolve(import.meta.dirname, '..'),
          loader: 'ts'
        },
        bundle: true,
        write: false,
        format: 'esm',
        treeShaking: true
      });

      const outputJs = bundle.outputFiles[0]?.text ?? '';
      expect(outputJs).toContain('QuotePreviewEndpoint');
      expect(outputJs).not.toContain('StripePaymentGateway');
      expect(outputJs).not.toContain('FulfillmentCoordinator');
      expect(outputJs).not.toContain('WARMUP_SLICE_MARKER');
    });
  });

  describe('ambient normal-scope client proxies and dynamic runtime plugin bridge', () => {
    it('isolates concurrent @TenantScoped ambient proxies across async tasks and enforces SCOPE_NOT_ACTIVE outside runScope', async () => {
      await using container = await bootstrapAppContainer({
        taxBasisPoints: 800,
        merchantCode: 'MERCH_TENANT'
      });

      const invoiceService = container.tenantAwareInvoiceService;
      expect(invoiceService).toBeInstanceOf(TenantAwareInvoiceService);
      expect(invoiceService.tenant instanceof ActiveTenantContext).toBe(true);
      expect(() => invoiceService.formatInvoiceHeader('ord-outside')).toThrowError(CdiDeploymentError);

      const [alphaHeader, betaHeader] = await Promise.all([
        container.runScope('tenant', async tenantScope => {
          resolveActiveTenantContext(tenantScope).tenantId = 'acme-eu';
          await Promise.resolve();
          return invoiceService.formatInvoiceHeader('ord-alpha');
        }),
        container.runScope('tenant', async tenantScope => {
          resolveActiveTenantContext(tenantScope).tenantId = 'globex-us';
          await Promise.resolve();
          return invoiceService.formatInvoiceHeader('ord-beta');
        })
      ]);

      expect(alphaHeader).toBe('[tenant:acme-eu] invoice:ord-alpha');
      expect(betaHeader).toBe('[tenant:globex-us] invoice:ord-beta');
    });

    it('dynamically registers post-compile PricingRule plugins into multi-bindings with @PostConstruct and @PreDestroy lifecycle', async () => {
      const lifecycleEvents: string[] = [];

      class SeasonalFlashSalePlugin implements PricingRule {
        public readonly name = 'flash-sale-500';
        private active = false;

        @PostConstruct()
        public async initialize(): Promise<void> {
          await Promise.resolve();
          this.active = true;
          lifecycleEvents.push('plugin:init');
        }

        @PreDestroy()
        public teardown(): void {
          this.active = false;
          lifecycleEvents.push('plugin:destroy');
        }

        public computeDiscountCents(subtotalCents: number): number {
          return this.active && subtotalCents >= 2_000 ? 500 : 0;
        }
      }

      {
        await using quoteScope = createQuoteSliceScope({ taxBasisPoints: 500 });
        await quoteScope.registerPlugin(PricingRulePluginContract, {
          useClass: SeasonalFlashSalePlugin,
          priority: 30
        });

        const preview = resolveQuotePreviewEndpoint(quoteScope).previewTotalCents(3_000);
        // LoyaltyDiscountRule (250) + SeasonalFlashSalePlugin (500) = 750 -> 2250 + 5% tax (113) = 2363
        expect(preview.discountCents).toBe(750);
        expect(preview.totalCents).toBe(2_363);
        expect(lifecycleEvents).toEqual(['plugin:init']);
      }

      expect(lifecycleEvents).toEqual(['plugin:init', 'plugin:destroy']);

      await using deployment = await TestDeployment.create()
        .addClasses(
          QuotePreviewEndpoint,
          QuoteSettingsModule,
          TaxCalculator,
          LoyaltyDiscountRule,
          BulkOrderDiscountRule
        )
        .bindExternals({ taxBasisPoints: 500 })
        .boot();

      await deployment.registerPlugin(PricingRulePluginContract, {
        useClass: SeasonalFlashSalePlugin,
        priority: 30
      });

      expect(deployment.get(QuotePreviewEndpoint).previewTotalCents(3_000).discountCents).toBe(750);
    });
  });
});
