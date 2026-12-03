/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { pathToFileURL } from 'node:url';
import { TestDeployment } from '@sateen/test-harness';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('Combinatorial Composition: Cascading Sync/Async Events, Qualifiers, Alternatives, JSDoc Interop, and Overrides', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-combo-events-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('event publisher at top over cascading sync/async IF_EXISTS middle relays and polymorphic JSDoc leaf sinks', () => {
    it('routes qualified parameterized events through @Priority relays, conditional @ObservesAsync request listeners awaiting @Lazy sinks, and polymorphic base observers', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/cascading-events.ts',
        `
        import {
          type AsyncProvider,
          type CdiExternals,
          Decorator,
          type Delegate,
          defineScope,
          type EventEmitter,
          Lazy,
          type Named,
          Observes,
          ObservesAsync,
          Priority,
          Singleton
        } from '@sateen/cdi';

        export const RequestScoped = defineScope('request');

        export interface EventExternals extends CdiExternals {
          readonly clusterRegion: Named<string, 'clusterRegion'>;
        }

        export interface OrderItem {
          readonly orderId: string;
          readonly totalCents: number;
        }

        export interface BaseAuditEvent {
          readonly correlationId: string;
        }

        export interface OrderPlacedEvent<T> extends BaseAuditEvent {
          readonly payload: T;
        }

        export interface SettlementTriggeredEvent extends BaseAuditEvent {
          readonly summary: string;
        }

        export interface RiskScorer {
          score(cents: number): string;
        }

        // Bottom: JSDoc-only @singleton ledger + @Lazy compliance archive + polymorphic base observer
        /** @singleton */
        export class JsDocEventLedger {
          public readonly entries: string[] = [];
        }

        @Lazy()
        @Singleton()
        export class LazyComplianceArchive {
          public constructor(private readonly ledger: JsDocEventLedger) {}

          public archive(record: string): void {
            this.ledger.entries.push(\`lazy-archive:\${record}\`);
          }
        }

        @Singleton()
        export class PolymorphicAuditSink {
          public constructor(private readonly ledger: JsDocEventLedger) {}

          @Observes()
          @Priority(10)
          public onAnyAuditEvent(event: BaseAuditEvent): void {
            this.ledger.entries.push(\`poly-base:\${event.correlationId}\`);
          }

          @ObservesAsync()
          @Priority(10)
          public onAnyAuditEventAsync(event: BaseAuditEvent): void {
            this.onAnyAuditEvent(event);
          }
        }

        // Middle: decorated RiskScorer + @Priority(100) sync observer relay + @Scoped('request') @ObservesAsync({ reception: 'IF_EXISTS' })
        @Singleton()
        export class StandardRiskScorer implements RiskScorer {
          public score(cents: number): string {
            return cents >= 10000 ? 'high' : 'low';
          }
        }

        @Decorator()
        export class TaggedRiskDecorator implements RiskScorer {
          public constructor(private readonly delegate: Delegate<RiskScorer>) {}

          public score(cents: number): string {
            return \`risk=\${this.delegate.score(cents)}\`;
          }
        }

        @Singleton()
        export class UrgentOrderRelay {
          public constructor(
            private readonly settlementEmitter: EventEmitter<SettlementTriggeredEvent>,
            private readonly ledger: JsDocEventLedger
          ) {}

          @ObservesAsync()
          @Priority(100)
          public async onUrgentOrder(
            event: Named<OrderPlacedEvent<OrderItem>, 'urgent'>,
            scorer: RiskScorer,
            region: Named<string, 'clusterRegion'>
          ): Promise<void> {
            const verdict = scorer.score(event.payload.totalCents);
            const summary = \`\${region}:\${event.payload.orderId}:\${verdict}\`;
            this.ledger.entries.push(\`relay:\${summary}\`);
            await this.settlementEmitter.fireAsync({
              correlationId: \`settle-\${event.correlationId}\`,
              summary
            });
          }
        }

        @RequestScoped()
        export class RequestSettlementMonitor {
          public monitorTag = 'cold';

          public constructor(
            private readonly archiveLoader: AsyncProvider<LazyComplianceArchive>,
            private readonly ledger: JsDocEventLedger
          ) {}

          @ObservesAsync({ reception: 'IF_EXISTS' })
          @Priority(50)
          public async onSettlementAsync(event: SettlementTriggeredEvent): Promise<void> {
            const archive = await this.archiveLoader();
            this.ledger.entries.push(\`req-async(\${this.monitorTag}):\${event.summary}\`);
            archive.archive(event.summary);
          }
        }

        // Top: root publisher firing qualified parameterized OrderPlacedEvent<OrderItem>
        @Singleton()
        export class CheckoutEventPublisher {
          public constructor(
            private readonly urgentOrders: EventEmitter<Named<OrderPlacedEvent<OrderItem>, 'urgent'>>,
            private readonly directSettlement: EventEmitter<SettlementTriggeredEvent>
          ) {}

          public fireSyncSettlement(id: string, summary: string): void {
            this.directSettlement.fire({ correlationId: id, summary });
          }

          public async publishUrgentOrderAsync(orderId: string, totalCents: number): Promise<void> {
            await this.urgentOrders.fireAsync({
              correlationId: \`corr-\${orderId}\`,
              payload: { orderId, totalCents }
            });
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: (externals: { clusterRegion: string }) => {
          checkoutEventPublisher: {
            fireSyncSettlement(id: string, summary: string): void;
            publishUrgentOrderAsync(orderId: string, totalCents: number): Promise<void>;
          };
          jsDocEventLedger: { entries: string[] };
          beginScope(name: string): {
            getEventEmitter<T>(key: string | readonly string[]): { fireAsync(payload: T): Promise<void> };
            dispose(): Promise<void>;
          };
          dispose(): Promise<void>;
        };
        resolveRequestSettlementMonitor: (scope: unknown) => { monitorTag: string };
      }>();

      ws.assertTypechecksCleanly();

      const container = mod.createAppContainer({ clusterRegion: 'ap-northeast' });
      const ledger = container.jsDocEventLedger;

      // 1. Synchronous fire does NOT invoke @ObservesAsync, and cold request scope skips IF_EXISTS
      container.checkoutEventPublisher.fireSyncSettlement('sync-1', 'manual');
      expect(ledger.entries).toEqual(['poly-base:sync-1']);

      // 2. Root async cascade when RequestSettlementMonitor does not exist on root scope skips IF_EXISTS cleanly
      ledger.entries.length = 0;
      await container.checkoutEventPublisher.publishUrgentOrderAsync('O-50', 12000);
      expect(ledger.entries).toEqual([
        'relay:ap-northeast:O-50:risk=high',
        'poly-base:settle-corr-O-50',
        'poly-base:corr-O-50'
      ]);

      // 3. Warm 'request' child scope activates RequestSettlementMonitor (@ObservesAsync + IF_EXISTS + @Lazy archive)
      ledger.entries.length = 0;
      const reqScope = container.beginScope('request');
      const monitor = mod.resolveRequestSettlementMonitor(reqScope);
      monitor.monitorTag = 'warm-req-7';

      await reqScope
        .getEventEmitter<{ correlationId: string; summary: string }>(['SettlementTriggeredEvent', 'BaseAuditEvent'])
        .fireAsync({ correlationId: 'req-c7', summary: 'ap-northeast:O-77:risk=low' });

      expect(ledger.entries).toEqual([
        'req-async(warm-req-7):ap-northeast:O-77:risk=low',
        'lazy-archive:ap-northeast:O-77:risk=low',
        'poly-base:req-c7'
      ]);

      await reqScope.dispose();
      await container.dispose();
    });
  });

  describe('@Alternative @Priority disambiguation at top over qualified decorated/intercepted middle gateways and event-emitting leaf overrides', () => {
    it('selects highest-@Priority @Alternative over @Primary and open generics at the top while supporting TestDeployment.addAlternatives in the middle and AppOverrides at the bottom', async () => {
      const ws = createWorkspace();
      const pricingPath = ws.writeFile(
        'src/alternatives-qualifiers.ts',
        `
        import {
          Alternative,
          Decorator,
          type Delegate,
          type EventEmitter,
          type InvocationContext,
          type MethodInterceptor,
          type Named,
          Named as NamedAttr,
          Observes,
          Primary,
          Priority,
          Singleton,
          UseInterceptor
        } from '@sateen/cdi';

        export interface QuoteRequest {
          readonly sku: string;
          readonly baseCents: number;
        }

        export type LedgerMutated = {
          readonly line: string;
        };

        export interface PricingEngine<T> {
          calculate(input: T): number;
        }

        export interface TaxGateway {
          computeTax(cents: number): number;
        }

        // Bottom: @Observes listener + intercepted leaf notifier replaceable via AppOverrides
        @Singleton()
        export class BottomMutationObserver {
          public readonly observed: string[] = [];

          @Observes()
          public onMutated(ev: LedgerMutated): void {
            this.observed.push(ev.line);
          }
        }

        @Singleton()
        export class LeafRoundingInterceptor implements MethodInterceptor<void> {
          public intercept(ctx: InvocationContext<void>): unknown {
            const raw = ctx.proceed();
            return typeof raw === 'number' ? Math.max(0, raw) : raw;
          }
        }

        @Singleton()
        @UseInterceptor(LeafRoundingInterceptor)
        export class TaxAuditNotifier {
          public constructor(private readonly emitter: EventEmitter<LedgerMutated>) {}

          public notifyTax(label: string, cents: number): number {
            this.emitter.fire({ line: \`\${label}:\${cents}\` });
            return cents;
          }
        }

        // Middle: @Named('domestic') and @Named('export') TaxGateways + @Decorator + test mock candidate for TestDeployment.addAlternatives
        @Singleton()
        @NamedAttr('domestic')
        export class DomesticTaxGateway implements TaxGateway {
          public constructor(private readonly notifier: TaxAuditNotifier) {}

          public computeTax(cents: number): number {
            return this.notifier.notifyTax('domestic', Math.round(cents * 0.1));
          }
        }

        @Singleton()
        @NamedAttr('export')
        export class ExportTaxGateway implements TaxGateway {
          public constructor(private readonly notifier: TaxAuditNotifier) {}

          public computeTax(cents: number): number {
            return this.notifier.notifyTax('export', Math.round(cents * 0.05));
          }
        }

        @Decorator()
        export class FloorTaxDecorator implements TaxGateway {
          public constructor(private readonly delegate: Delegate<TaxGateway>) {}

          public computeTax(cents: number): number {
            return this.delegate.computeTax(cents) + 1;
          }
        }

        // Top: competing open generic, closed @Primary, and higher-@Priority @Alternative PricingEngine<QuoteRequest>
        @Singleton()
        export class FallbackOpenPricing<T extends { readonly baseCents: number }> implements PricingEngine<T> {
          public calculate(input: T): number {
            return input.baseCents;
          }
        }

        @Singleton()
        @Primary()
        export class StandardQuotePricing implements PricingEngine<QuoteRequest> {
          public constructor(private readonly tax: Named<TaxGateway, 'domestic'>) {}

          public calculate(input: QuoteRequest): number {
            return input.baseCents + this.tax.computeTax(input.baseCents);
          }
        }

        @Singleton()
        @Alternative()
        @Priority(100)
        export class SilverAlternativePricing implements PricingEngine<QuoteRequest> {
          public calculate(input: QuoteRequest): number {
            return input.baseCents - 50;
          }
        }

        @Singleton()
        @Alternative()
        @Priority(300)
        export class PlatinumAlternativePricing implements PricingEngine<QuoteRequest> {
          public constructor(
            private readonly domesticTax: Named<TaxGateway, 'domestic'>,
            private readonly exportTax: Named<TaxGateway, 'export'>
          ) {}

          public calculate(input: QuoteRequest): number {
            return input.baseCents - 100 + this.domesticTax.computeTax(input.baseCents) + this.exportTax.computeTax(input.baseCents);
          }
        }

        @Singleton()
        @NamedAttr('checkoutEntry')
        export class QualifiedCheckoutEntrypoint {
          public constructor(public readonly engine: PricingEngine<QuoteRequest>) {}
        }
      `
      );

      const doublePath = ws.writeFile(
        'test-doubles/test-double-tax.ts',
        `
        import { Named } from '@sateen/cdi';
        import type { TaxGateway } from '../src/alternatives-qualifiers';

        @Named('domestic')
        export class ZeroDomesticTaxDouble implements TaxGateway {
          public computeTax(_cents: number): number {
            return 0;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: (
          externals?: Record<string, unknown>,
          overrides?: { taxAuditNotifier?: { notifyTax(label: string, cents: number): number } }
        ) => {
          qualifiedCheckoutEntrypoint: {
            engine: { calculate(input: { sku: string; baseCents: number }): number };
          };
          bottomMutationObserver: { observed: string[] };
          dispose(): Promise<void>;
        };
      }>();

      ws.assertTypechecksCleanly();

      // 1. Default container selects @Alternative @Priority(300) PlatinumAlternativePricing
      const container = mod.createAppContainer();
      // 1000 - 100 + (100 + 1) + (50 + 1) = 1052
      expect(container.qualifiedCheckoutEntrypoint.engine.calculate({ sku: 'WIDGET', baseCents: 1000 })).toBe(1052);
      expect(container.bottomMutationObserver.observed).toEqual(['domestic:100', 'export:50']);
      await container.dispose();

      // 2. AppOverrides replaces bottom TaxAuditNotifier cleanly
      const overriddenCalls: string[] = [];
      const overriddenContainer = mod.createAppContainer(undefined, {
        taxAuditNotifier: {
          notifyTax(label: string, _cents: number): number {
            overriddenCalls.push(label);
            return 10;
          }
        }
      });
      // 1000 - 100 + (10 + 1) + (10 + 1) = 922
      expect(
        overriddenContainer.qualifiedCheckoutEntrypoint.engine.calculate({ sku: 'COLLECTOR', baseCents: 1000 })
      ).toBe(922);
      expect(overriddenCalls).toEqual(['domestic', 'export']);
      expect(overriddenContainer.bottomMutationObserver.observed).toEqual([]);
      await overriddenContainer.dispose();

      // 3. TestDeployment.addAlternatives promotes ZeroDomesticTaxDouble in the middle of the graph
      const liveMain = (await import(pathToFileURL(pricingPath).href)) as Record<
        string,
        new (
          ...args: never[]
        ) => object
      > & {
        QualifiedCheckoutEntrypoint: new (
          ...args: never[]
        ) => {
          engine: { calculate(input: { sku: string; baseCents: number }): number };
        };
      };
      const liveDoubles = (await import(pathToFileURL(doublePath).href)) as {
        ZeroDomesticTaxDouble: new () => object;
      };

      const deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        scanDirs: ['src', 'test-doubles'],
        callerFile: pricingPath
      })
        .addClasses(
          liveMain.BottomMutationObserver,
          liveMain.LeafRoundingInterceptor,
          liveMain.TaxAuditNotifier,
          liveMain.DomesticTaxGateway,
          liveMain.ExportTaxGateway,
          liveMain.FloorTaxDecorator,
          liveMain.StandardQuotePricing,
          liveMain.PlatinumAlternativePricing,
          liveMain.QualifiedCheckoutEntrypoint
        )
        .addAlternatives(liveDoubles.ZeroDomesticTaxDouble)
        .boot();

      // Domestic tax is replaced by ZeroDomesticTaxDouble (0 + 1 = 1); export tax stays (50 + 1 = 51) -> 1000 - 100 + 1 + 51 = 952
      expect(
        deployment.get(liveMain.QualifiedCheckoutEntrypoint, 'checkoutEntry').engine.calculate({
          sku: 'DRAFT',
          baseCents: 1000
        })
      ).toBe(952);
      await deployment.dispose();
    });
  });

  describe('JSDoc-only comment annotations at top, middle, and bottom interoperating with Stage 3 decorators and external disposer params', () => {
    it('wires @singleton, @inject, @decorator, @produces/@disposes, and @lazy JSDoc comment beans seamlessly with Stage 3 beans', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/jsdoc-full-stack.ts',
        `
        import {
          type AsyncProvider,
          type CdiExternals,
          type Delegate,
          type Named,
          Singleton
        } from '@sateen/cdi';

        export interface WarehouseExternals extends CdiExternals {
          readonly envLabel: Named<string, 'envLabel'>;
        }

        export interface InventoryPort {
          reserve(sku: string): string;
        }

        export interface ColdArchiveSink {
          flush(entry: string): string;
        }

        export interface WarehouseTicket {
          readonly code: string;
        }

        export const teardownLog: string[] = [];

        // Bottom: JSDoc @lazy @singleton leaf sink
        /**
         * @lazy
         * @singleton
         */
        export class JsDocLazyColdArchive implements ColdArchiveSink {
          public flush(entry: string): string {
            return \`cold(\${entry})\`;
          }
        }

        // Middle: Stage 3 @Singleton service wrapped by JSDoc @decorator + JSDoc @produces/@disposes host with external disposer param
        @Singleton()
        export class CoreInventoryService implements InventoryPort {
          public reserve(sku: string): string {
            return \`reserved:\${sku}\`;
          }
        }

        /**
         * @decorator
         * @priority 25
         */
        export class JsDocInventoryDecorator implements InventoryPort {
          public constructor(private readonly delegate: Delegate<InventoryPort>) {}

          public reserve(sku: string): string {
            return \`jsdoc-dec[\${this.delegate.reserve(sku)}]\`;
          }
        }

        /**
         * @singleton
         */
        export class JsDocTicketProducerHost {
          /**
           * @produces
           * @singleton
           * @named primaryTicket
           */
          public createTicket(env: Named<string, 'envLabel'>): WarehouseTicket {
            return { code: \`TKT-\${env}\` };
          }

          /**
           * @disposes
           */
          public closeTicket(
            ticket: Named<WarehouseTicket, 'primaryTicket'>,
            env: Named<string, 'envLabel'>
          ): void {
            teardownLog.push(\`disposed:\${ticket.code}@\${env}\`);
          }
        }

        // Top: JSDoc @singleton root dispatcher using @inject property + AsyncProvider<ColdArchiveSink>
        /**
         * @singleton
         */
        export class JsDocWarehouseDispatcher {
          /** @inject */
          public inventory!: InventoryPort;

          public constructor(
            private readonly ticket: Named<WarehouseTicket, 'primaryTicket'>,
            private readonly archiveProvider: AsyncProvider<ColdArchiveSink>
          ) {}

          public async dispatchSku(sku: string): Promise<string> {
            const archive = await this.archiveProvider();
            return archive.flush(\`\${this.ticket.code}:\${this.inventory.reserve(sku)}\`);
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: (externals: { envLabel: string }) => {
          jsDocWarehouseDispatcher: {
            dispatchSku(sku: string): Promise<string>;
          };
          dispose(): Promise<void>;
        };
      }>();

      ws.assertTypechecksCleanly();

      const liveMod = (await import(pathToFileURL(`${ws.rootDir}/src/jsdoc-full-stack.ts`).href)) as {
        teardownLog: string[];
      };

      const container = mod.createAppContainer({ envLabel: 'prod-eu' });
      expect(await container.jsDocWarehouseDispatcher.dispatchSku('SLEEVES-100')).toBe(
        'cold(TKT-prod-eu:jsdoc-dec[reserved:SLEEVES-100])'
      );

      await container.dispose();
      expect(liveMod.teardownLog).toEqual(['disposed:TKT-prod-eu@prod-eu']);
    });
  });
});
