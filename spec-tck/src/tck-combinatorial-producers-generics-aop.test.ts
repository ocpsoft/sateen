/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { pathToFileURL } from 'node:url';
import { TestDeployment } from '@sateen/test-harness';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('Combinatorial Composition: Producers, Open Generics, Decorators, Interceptors, Specialization, and Type Restrictions', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-combo-aop-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('producer-topped graphs with intercepted generic decorators, specialized repositories, and externalized leaf stores', () => {
    it('composes a top-level @Produces/@Disposes facade over stacked closed and open @Decorator wrappers with @UseInterceptor, @Specializes inheritance, and open generic leaf stores', async () => {
      const ws = createWorkspace();
      const modulePath = ws.writeFile(
        'src/order-stack.ts',
        `
        import {
          type CdiExternals,
          Decorator,
          type Delegate,
          Disposes,
          defineStereotype,
          type InvocationContext,
          inject,
          type MethodInterceptor,
          type Named,
          Named as NamedAttr,
          PostConstruct,
          PreDestroy,
          Priority,
          Produces,
          Singleton,
          Specializes,
          UseInterceptor
        } from '@sateen/cdi';

        export interface Order {
          readonly id: string;
          readonly cents: number;
        }

        export interface StorageExternals extends CdiExternals {
          readonly storageNamespace: Named<string, 'storageNamespace'>;
        }

        export interface KeyValueStore<T> {
          put(key: string, value: T): void;
          get(key: string): T | undefined;
          namespace(): string;
        }

        export interface Repository<T> {
          save(entity: T): string;
          find(id: string): T | undefined;
        }

        export interface OrderFacade {
          placeOrder(order: Order): string;
          lookupOrder(id: string): Order | undefined;
        }

        // Bottom: unannotated auto-wired helper + CdiExternals + open generic @Singleton store
        export class KeyNormalizer {
          public normalize(prefix: string, rawKey: string): string {
            return \`\${prefix}::\${rawKey.trim().toLowerCase()}\`;
          }
        }

        @Singleton()
        export class TraceLedger {
          public readonly events: string[] = [];
        }

        @Singleton()
        export class InMemoryKeyValueStore<T> implements KeyValueStore<T> {
          private readonly items = new Map<string, T>();
          private readonly normalizer: KeyNormalizer = inject();

          public constructor(
            private readonly ns: Named<string, 'storageNamespace'>,
            private readonly ledger: TraceLedger
          ) {}

          public put(key: string, value: T): void {
            const fullKey = this.normalizer.normalize(this.ns, key);
            this.items.set(fullKey, value);
            this.ledger.events.push(\`store:put:\${fullKey}\`);
          }

          public get(key: string): T | undefined {
            const fullKey = this.normalizer.normalize(this.ns, key);
            this.ledger.events.push(\`store:get:\${fullKey}\`);
            return this.items.get(fullKey);
          }

          public namespace(): string {
            return this.ns;
          }
        }

        @Singleton()
        export class MetricsInterceptor implements MethodInterceptor<{ layer: string }> {
          public constructor(private readonly ledger: TraceLedger) {}

          public intercept(ctx: InvocationContext<{ layer?: string } | undefined>): unknown {
            const tag = ctx.options?.layer ?? 'stereotype';
            this.ledger.events.push(\`intercept:before:\${tag}:\${ctx.className}.\${ctx.methodName}\`);
            const out = ctx.proceed();
            this.ledger.events.push(\`intercept:after:\${tag}:\${ctx.className}.\${ctx.methodName}\`);
            return out;
          }
        }

        export const MeteredComponent = defineStereotype({
          interceptors: [MetricsInterceptor]
        });

        // Middle: base repository specialized via @Specializes inheriting @PostConstruct, @PreDestroy, and @UseInterceptor
        @Singleton()
        export class DefaultOrderRepository implements Repository<Order> {
          protected readonly store: KeyValueStore<Order> = inject();
          protected readonly ledger: TraceLedger = inject();

          @PostConstruct()
          public initBaseRepo(): void {
            this.ledger.events.push('lifecycle:init:baseRepo');
          }

          @PreDestroy()
          public closeBaseRepo(): void {
            this.ledger.events.push('lifecycle:destroy:baseRepo');
          }

          @UseInterceptor(MetricsInterceptor, { layer: 'repo-save' })
          public save(entity: Order): string {
            this.store.put(entity.id, entity);
            return \`base:\${entity.id}\`;
          }

          @UseInterceptor(MetricsInterceptor, { layer: 'repo-find' })
          public find(id: string): Order | undefined {
            return this.store.get(id);
          }
        }

        @Specializes()
        export class AuditedOrderRepository extends DefaultOrderRepository {
          @PostConstruct()
          public initSpecializedRepo(): void {
            this.ledger.events.push('lifecycle:init:specializedRepo');
          }

          @PreDestroy()
          public closeSpecializedRepo(): void {
            this.ledger.events.push('lifecycle:destroy:specializedRepo');
          }

          @UseInterceptor(MetricsInterceptor, { layer: 'specialized-save' })
          public override save(entity: Order): string {
            this.store.put(entity.id, entity);
            return \`specialized:\${this.store.namespace()}:\${entity.id}\`;
          }
        }

        // Middle: inner open generic @Decorator<T> using stereotype interceptor + constructor-less inject()
        @Decorator()
        @Priority(10)
        @MeteredComponent()
        export class CachingRepoDecorator<T extends { readonly id: string }> implements Repository<T> {
          private readonly nearCache = new Map<string, T>();
          private readonly ledger: TraceLedger = inject();

          public constructor(private readonly delegate: Delegate<Repository<T>>) {}

          public save(entity: T): string {
            this.ledger.events.push(\`dec:cache:save:\${entity.id}\`);
            this.nearCache.set(entity.id, entity);
            return this.delegate.save(entity);
          }

          public find(id: string): T | undefined {
            const hit = this.nearCache.get(id);
            if (hit !== undefined) {
              this.ledger.events.push(\`dec:cache:hit:\${id}\`);
              return hit;
            }
            this.ledger.events.push(\`dec:cache:miss:\${id}\`);
            return this.delegate.find(id);
          }
        }

        // Middle: outer closed @Decorator<Repository<Order>> with method @UseInterceptor + inject()
        @Decorator()
        @Priority(20)
        export class OrderGuardDecorator implements Repository<Order> {
          private readonly ledger: TraceLedger = inject();

          public constructor(private readonly delegate: Delegate<Repository<Order>>) {}

          @UseInterceptor(MetricsInterceptor, { layer: 'guard-dec' })
          public save(entity: Order): string {
            this.ledger.events.push(\`dec:guard:save:\${entity.id}\`);
            return \`guarded[\${this.delegate.save(entity)}]\`;
          }

          public find(id: string): Order | undefined {
            this.ledger.events.push(\`dec:guard:find:\${id}\`);
            return this.delegate.find(id);
          }
        }

        // Top: @Produces() + @Disposes() module exposing the root OrderFacade entrypoint
        @Singleton()
        export class OrderFacadeModule {
          @Produces()
          @Singleton()
          @NamedAttr('primaryFacade')
          public createPrimaryFacade(repo: Repository<Order>, ledger: TraceLedger): OrderFacade {
            ledger.events.push('producer:createFacade');
            return {
              placeOrder: (order: Order) => repo.save(order),
              lookupOrder: (id: string) => repo.find(id)
            };
          }

          @Disposes()
          public disposePrimaryFacade(
            _facade: Named<OrderFacade, 'primaryFacade'>,
            ledger: TraceLedger,
            normalizer: KeyNormalizer
          ): void {
            ledger.events.push(\`disposer:facade:\${normalizer.normalize('clean', 'OK')}\`);
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        bootstrapAppContainer: (externals: { storageNamespace: string }) => Promise<{
          scope: unknown;
          traceLedger: { events: string[] };
          dispose(): Promise<void>;
        }>;
        resolveOrderFacadeModule_CreatePrimaryFacade: (scope: unknown) => {
          placeOrder(order: { id: string; cents: number }): string;
          lookupOrder(id: string): { id: string; cents: number } | undefined;
        };
      }>();

      ws.assertTypechecksCleanly();

      const container = await mod.bootstrapAppContainer({ storageNamespace: 'eu-west' });
      const ledger = container.traceLedger;
      const facade = mod.resolveOrderFacadeModule_CreatePrimaryFacade(container.scope);

      expect(facade.placeOrder({ id: 'ORD-1', cents: 4500 })).toBe('guarded[specialized:eu-west:ORD-1]');
      expect(facade.lookupOrder('ORD-1')).toEqual({ id: 'ORD-1', cents: 4500 });
      expect(facade.lookupOrder('ORD-MISSING')).toBeUndefined();

      const eventsBeforeDispose = [...ledger.events];
      expect(eventsBeforeDispose).toContain('lifecycle:init:baseRepo');
      expect(eventsBeforeDispose).toContain('lifecycle:init:specializedRepo');
      expect(eventsBeforeDispose.indexOf('lifecycle:init:baseRepo')).toBeLessThan(
        eventsBeforeDispose.indexOf('lifecycle:init:specializedRepo')
      );
      // Outer closed decorator interceptor -> outer decorator -> inner open decorator stereotype interceptor -> inner decorator -> specialized repo interceptor -> store
      expect(eventsBeforeDispose).toContain('intercept:before:guard-dec:OrderGuardDecorator.save');
      expect(eventsBeforeDispose).toContain('dec:guard:save:ORD-1');
      expect(eventsBeforeDispose).toContain('intercept:before:stereotype:CachingRepoDecorator.save');
      expect(eventsBeforeDispose).toContain('dec:cache:save:ORD-1');
      expect(eventsBeforeDispose).toContain('intercept:before:specialized-save:AuditedOrderRepository.save');
      expect(eventsBeforeDispose).toContain('store:put:eu-west::ord-1');
      // Cache hit skips repository find; cache miss invokes inherited DefaultOrderRepository.find interceptor!
      expect(eventsBeforeDispose).toContain('dec:cache:hit:ORD-1');
      expect(eventsBeforeDispose).toContain('dec:cache:miss:ORD-MISSING');
      expect(eventsBeforeDispose).toContain('intercept:before:repo-find:AuditedOrderRepository.find');

      await container.dispose();
      expect(ledger.events).toContain('disposer:facade:clean::ok');
      expect(ledger.events).toContain('lifecycle:destroy:specializedRepo');
      expect(ledger.events).toContain('lifecycle:destroy:baseRepo');

      // Verify identical behavior inside TestDeployment micro-deployment
      const liveModule = (await import(pathToFileURL(modulePath).href)) as Record<
        string,
        new (
          ...args: never[]
        ) => object
      > & {
        TraceLedger: new () => { events: string[] };
      };
      const deployment = await TestDeployment.create({ rootDir: ws.rootDir, callerFile: modulePath })
        .addClasses(
          liveModule.KeyNormalizer,
          liveModule.TraceLedger,
          liveModule.InMemoryKeyValueStore,
          liveModule.MetricsInterceptor,
          liveModule.DefaultOrderRepository,
          liveModule.AuditedOrderRepository,
          liveModule.CachingRepoDecorator,
          liveModule.OrderGuardDecorator,
          liveModule.OrderFacadeModule
        )
        .bindExternal('storageNamespace', 'us-east')
        .boot();

      const shrinkFacade = deployment.getByName<{
        placeOrder(order: { id: string; cents: number }): string;
        lookupOrder(id: string): { id: string; cents: number } | undefined;
      }>('OrderFacade', 'primaryFacade');
      expect(shrinkFacade.placeOrder({ id: 'ORD-2', cents: 900 })).toBe('guarded[specialized:us-east:ORD-2]');
      expect(shrinkFacade.lookupOrder('ORD-2')).toEqual({ id: 'ORD-2', cents: 900 });
      expect(shrinkFacade.lookupOrder('ORD-NONE')).toBeUndefined();

      const shrinkLedger = deployment.get(liveModule.TraceLedger);
      expect(shrinkLedger.events).toContain('intercept:before:guard-dec:OrderGuardDecorator.save');
      expect(shrinkLedger.events).toContain('intercept:before:repo-find:AuditedOrderRepository.find');
      await deployment.dispose();
      expect(shrinkLedger.events).toContain('disposer:facade:clean::ok');
      expect(shrinkLedger.events).toContain('lifecycle:destroy:baseRepo');
    });
  });

  describe('open generic and stereotype-specialized workflows at top over middle producers/multi-bindings and @Typed/@Decorator/@Vetoed leaves', () => {
    it('wires open generic controllers and specialized stereotype endpoints through parameterized multi-bindings and producers into @Typed and @Decorator leaf gateways', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/ingestion-workflow.ts',
        `
        import {
          bindInterceptor,
          Decorator,
          type Delegate,
          Disposes,
          defineStereotype,
          Inject,
          type InvocationContext,
          type MethodInterceptor,
          Priority,
          Produces,
          Singleton,
          Specializes,
          Typed,
          Vetoed
        } from '@sateen/cdi';

        export interface OrderPayload {
          readonly kind: 'order';
          readonly sku: string;
          readonly amount: number;
        }

        export interface InvoicePayload {
          readonly kind: 'invoice';
          readonly code: string;
          readonly total: number;
        }

        export interface PolicyRule<T> {
          evaluate(payload: T): string;
        }

        export interface ValidationSuite<T> {
          runAll(payload: T): readonly string[];
        }

        export interface ReadLedgerPort {
          entries(): readonly string[];
        }

        export interface WriteLedgerPort {
          append(line: string): void;
        }

        export interface SettlementGateway {
          transmit(summary: string): string;
        }

        // Bottom: @Vetoed base class providing @Inject property inheritance + @Typed restricted leaf stores
        @Singleton()
        export class LedgerClock {
          public stamp(): string {
            return 'T0';
          }
        }

        @Vetoed()
        export class VetoedLedgerFoundation {
          @Inject()
          protected readonly clock!: LedgerClock;

          @Produces()
          public neverProduced(): string {
            return 'vetoed';
          }
        }

        @Singleton()
        @Typed<[WriteLedgerPort, ReadLedgerPort]>()
        export class RestrictedLedgerStore extends VetoedLedgerFoundation implements WriteLedgerPort, ReadLedgerPort {
          private readonly rows: string[] = [];

          public append(line: string): void {
            this.rows.push(\`\${this.clock.stamp()}:\${line}\`);
          }

          public entries(): readonly string[] {
            return [...this.rows];
          }
        }

        // Bottom: leaf gateway wrapped by stacked @Decorator chain
        @Singleton()
        export class RawWireGateway implements SettlementGateway {
          public constructor(private readonly writer: WriteLedgerPort) {}

          public transmit(summary: string): string {
            this.writer.append(\`wire:\${summary}\`);
            return \`sent(\${summary})\`;
          }
        }

        @Decorator()
        @Priority(100)
        export class ChecksumGatewayDecorator implements SettlementGateway {
          public constructor(
            private readonly delegate: Delegate<SettlementGateway>,
            private readonly writer: WriteLedgerPort
          ) {}

          public transmit(summary: string): string {
            this.writer.append(\`checksum:\${summary.length}\`);
            return \`crc[\${this.delegate.transmit(summary)}]\`;
          }
        }

        // Middle: open generic + closed PolicyRule<T> multi-bindings wrapped by open generic @Decorator<T>
        @Singleton()
        @Priority(10)
        export class StructuralPresenceRule<T extends object> implements PolicyRule<T> {
          public evaluate(payload: T): string {
            return \`keys:\${Object.keys(payload).length}\`;
          }
        }

        @Singleton()
        @Priority(50)
        export class PositiveOrderAmountRule implements PolicyRule<OrderPayload> {
          public evaluate(payload: OrderPayload): string {
            return payload.amount > 0 ? \`amount-ok:\${payload.sku}\` : 'amount-invalid';
          }
        }

        @Singleton()
        @Priority(50)
        export class InvoiceCodePrefixRule implements PolicyRule<InvoicePayload> {
          public evaluate(payload: InvoicePayload): string {
            return payload.code.startsWith('INV-') ? \`inv-ok:\${payload.code}\` : 'inv-bad';
          }
        }

        @Decorator()
        export class StampingPolicyDecorator<T> implements PolicyRule<T> {
          public constructor(
            private readonly delegate: Delegate<PolicyRule<T>>,
            private readonly clock: LedgerClock
          ) {}

          public evaluate(payload: T): string {
            return \`@\${this.clock.stamp()}:\${this.delegate.evaluate(payload)}\`;
          }
        }

        // Middle: @Produces() + @Disposes() creating ValidationSuite<OrderPayload> and ValidationSuite<InvoicePayload>
        @Singleton()
        export class ValidationSuiteFactory {
          @Produces()
          @Singleton()
          public buildOrderSuite(rules: readonly PolicyRule<OrderPayload>[]): ValidationSuite<OrderPayload> {
            return {
              runAll: payload => rules.map(rule => rule.evaluate(payload))
            };
          }

          @Disposes()
          public disposeOrderSuite(_suite: ValidationSuite<OrderPayload>, writer: WriteLedgerPort): void {
            writer.append('disposed:order-suite');
          }

          @Produces()
          @Singleton()
          public buildInvoiceSuite(rules: readonly PolicyRule<InvoicePayload>[]): ValidationSuite<InvoicePayload> {
            return {
              runAll: payload => rules.map(rule => rule.evaluate(payload))
            };
          }
        }

        // Top: open generic workflow controller + @Stereotype + @Specializes root endpoint
        @Singleton()
        export class AuditBoundaryInterceptor implements MethodInterceptor<{ boundary: string }> {
          public constructor(private readonly writer: WriteLedgerPort) {}

          public intercept(ctx: InvocationContext<{ boundary?: string } | undefined>): unknown {
            const label = ctx.options?.boundary ?? 'stereotype';
            this.writer.append(\`enter:\${label}:\${ctx.methodName}\`);
            return ctx.proceed();
          }
        }

        export const BoundaryTraced = bindInterceptor(AuditBoundaryInterceptor, { boundary: 'default-edge' });

        export const IngestionEndpoint = defineStereotype({
          scope: 'singleton',
          interceptors: [AuditBoundaryInterceptor]
        });

        @Singleton()
        export class GenericIngestionWorkflow<T> {
          public constructor(
            private readonly suite: ValidationSuite<T>,
            private readonly gateway: SettlementGateway
          ) {}

          @BoundaryTraced({ boundary: 'generic-workflow' })
          public process(payload: T): string {
            const checks = this.suite.runAll(payload).join(',');
            return this.gateway.transmit(checks);
          }
        }

        @IngestionEndpoint()
        export class BaseIngestionPortal {
          public constructor(
            protected readonly orderWorkflow: GenericIngestionWorkflow<OrderPayload>,
            protected readonly invoiceWorkflow: GenericIngestionWorkflow<InvoicePayload>,
            protected readonly reader: ReadLedgerPort
          ) {}

          public submitOrder(order: OrderPayload): string {
            return \`base:\${this.orderWorkflow.process(order)}\`;
          }

          public submitInvoice(invoice: InvoicePayload): string {
            return this.invoiceWorkflow.process(invoice);
          }
        }

        @Specializes()
        export class ExpressIngestionPortal extends BaseIngestionPortal {
          @BoundaryTraced({ boundary: 'express-portal' })
          public override submitOrder(order: OrderPayload): string {
            return \`express:\${this.orderWorkflow.process(order)}\`;
          }

          public auditSnapshot(): readonly string[] {
            return this.reader.entries();
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          expressIngestionPortal: {
            submitOrder(order: { kind: 'order'; sku: string; amount: number }): string;
            submitInvoice(invoice: { kind: 'invoice'; code: string; total: number }): string;
            auditSnapshot(): readonly string[];
          };
          dispose(): Promise<void>;
        };
      }>();

      ws.assertTypechecksCleanly();

      const container = mod.createAppContainer();
      const portal = container.expressIngestionPortal;
      const orderResult = portal.submitOrder({
        kind: 'order',
        sku: 'ITEM-BOX',
        amount: 2500
      });
      const invoiceResult = portal.submitInvoice({
        kind: 'invoice',
        code: 'INV-900',
        total: 5000
      });

      // Higher @Priority(50) PositiveOrderAmountRule runs before @Priority(10) open generic StructuralPresenceRule<T>
      expect(orderResult).toBe('express:crc[sent(@T0:amount-ok:ITEM-BOX,@T0:keys:3)]');
      expect(invoiceResult).toBe('crc[sent(@T0:inv-ok:INV-900,@T0:keys:3)]');

      await container.dispose();
      const snapshot = portal.auditSnapshot();
      expect(snapshot).toContain('T0:enter:stereotype:submitOrder');
      expect(snapshot).toContain('T0:enter:express-portal:submitOrder');
      expect(snapshot).toContain('T0:enter:generic-workflow:process');
      expect(snapshot).toContain('T0:checksum:33');
      expect(snapshot).toContain('T0:disposed:order-suite');
    });
  });

  describe('decorated public interface at top over intercepted middle orchestrator and @Produces field/getter/@Dependent InjectionPoint leaf', () => {
    it('resolves a stacked @Decorator exposed interface at the top through an intercepted abstract-base orchestrator down to @Produces field, getter, and InjectionPoint-aware @Disposes leaves', async () => {
      const ws = createWorkspace();
      const quotePath = ws.writeFile(
        'src/shipping-quote.ts',
        `
        import {
          bindInterceptor,
          Decorator,
          type Delegate,
          Dependent,
          Disposes,
          type InjectionPoint,
          type InvocationContext,
          type MethodInterceptor,
          type Named,
          Named as NamedAttr,
          PostConstruct,
          PreDestroy,
          Priority,
          Produces,
          Singleton
        } from '@sateen/cdi';

        export interface ShippingQuoteApi {
          quoteCents(weightGrams: number): string;
        }

        export interface CarrierTariff {
          readonly baseCents: number;
          readonly perGramCents: number;
        }

        export interface CarrierSession {
          readonly callerLabel: string;
          readonly region: string;
        }

        export interface OptionalPromoEngine {
          discountCents(): number;
        }

        @Singleton()
        export class QuoteAuditLog {
          public readonly records: string[] = [];
        }

        // Bottom: @Produces field, getter, and @Dependent method inspecting InjectionPoint + @Disposes
        @Singleton()
        export class CarrierResourceProducer {
          @Produces()
          @Singleton()
          @NamedAttr('carrierRegion')
          public readonly regionCode: string = 'NA-CENTRAL';

          @Produces()
          @Singleton()
          public get defaultTariff(): CarrierTariff {
            return { baseCents: 400, perGramCents: 2 };
          }

          @Produces()
          @Dependent()
          public openSession(
            ip: InjectionPoint,
            region: Named<string, 'carrierRegion'>,
            audit: QuoteAuditLog
          ): CarrierSession {
            const label = \`\${ip.beanClassName}.\${ip.memberName}(\${ip.memberKind})\`;
            audit.records.push(\`open-session:\${label}@\${region}\`);
            return { callerLabel: label, region };
          }

          @Disposes()
          public closeSession(session: CarrierSession, audit: QuoteAuditLog): void {
            audit.records.push(\`close-session:\${session.callerLabel}\`);
          }
        }

        // Middle: abstract base class + concrete orchestrator with bound method interceptor and optional fallback
        @Singleton()
        export class RetryGuardInterceptor implements MethodInterceptor<{ maxRetries: number }> {
          public constructor(private readonly audit: QuoteAuditLog) {}

          public intercept(ctx: InvocationContext<{ maxRetries: number }>): unknown {
            this.audit.records.push(\`guard:max=\${ctx.options.maxRetries}:\${ctx.methodName}\`);
            return ctx.proceed();
          }
        }

        export const GuardedQuote = bindInterceptor(RetryGuardInterceptor, { maxRetries: 2 });

        export abstract class AbstractCarrierCalculator {
          public constructor(
            protected readonly tariff: CarrierTariff,
            protected readonly session: CarrierSession,
            protected readonly promo?: OptionalPromoEngine
          ) {}

          protected computeRawCents(weightGrams: number): number {
            const discount = this.promo?.discountCents() ?? 0;
            return this.tariff.baseCents + weightGrams * this.tariff.perGramCents - discount;
          }
        }

        @Singleton()
        export class StandardCarrierOrchestrator extends AbstractCarrierCalculator implements ShippingQuoteApi {
          @GuardedQuote({ maxRetries: 3 })
          public quoteCents(weightGrams: number): string {
            return \`\${this.session.region}:\${this.computeRawCents(weightGrams)}\`;
          }
        }

        // Top: stacked @Decorator chain wrapping the exposed ShippingQuoteApi entrypoint with @PostConstruct/@PreDestroy
        @Decorator()
        @Priority(10)
        export class SurchargeQuoteDecorator implements ShippingQuoteApi {
          public constructor(
            private readonly delegate: Delegate<ShippingQuoteApi>,
            private readonly audit: QuoteAuditLog
          ) {}

          @PostConstruct()
          public onReady(): void {
            this.audit.records.push('decorator:surcharge:init');
          }

          @PreDestroy()
          public onShutdown(): void {
            this.audit.records.push('decorator:surcharge:destroy');
          }

          public quoteCents(weightGrams: number): string {
            return \`surcharge(\${this.delegate.quoteCents(weightGrams)})\`;
          }
        }

        @Decorator()
        @Priority(20)
        export class EnvelopeQuoteDecorator implements ShippingQuoteApi {
          public constructor(private readonly delegate: Delegate<ShippingQuoteApi>) {}

          public quoteCents(weightGrams: number): string {
            return \`envelope[\${this.delegate.quoteCents(weightGrams)}]\`;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        bootstrapAppContainer: () => Promise<{
          shippingQuoteApi: { quoteCents(weightGrams: number): string };
          quoteAuditLog: { records: string[] };
          dispose(): Promise<void>;
        }>;
      }>();

      ws.assertTypechecksCleanly();

      const container = await mod.bootstrapAppContainer();
      const auditLog = container.quoteAuditLog;
      // Cached decorated interface singleton returns the same outer decorator instance across accesses
      expect(container.shippingQuoteApi).toBe(container.shippingQuoteApi);
      expect(container.shippingQuoteApi.quoteCents(150)).toBe('envelope[surcharge(NA-CENTRAL:700)]');
      expect(auditLog.records).toEqual([
        'open-session:StandardCarrierOrchestrator.session(constructor)@NA-CENTRAL',
        'decorator:surcharge:init',
        'guard:max=3:quoteCents'
      ]);

      await container.dispose();
      expect(auditLog.records).toContain('decorator:surcharge:destroy');
      expect(auditLog.records).toContain('close-session:StandardCarrierOrchestrator.session(constructor)');

      // Verify identical top-to-bottom resolution and disposal in TestDeployment
      const liveMod = (await import(pathToFileURL(quotePath).href)) as Record<
        string,
        new (
          ...args: never[]
        ) => object
      > & {
        QuoteAuditLog: new () => { records: string[] };
      };
      const deployment = await TestDeployment.create({ rootDir: ws.rootDir, callerFile: quotePath })
        .addClasses(
          liveMod.QuoteAuditLog,
          liveMod.CarrierResourceProducer,
          liveMod.RetryGuardInterceptor,
          liveMod.StandardCarrierOrchestrator,
          liveMod.SurchargeQuoteDecorator,
          liveMod.EnvelopeQuoteDecorator
        )
        .boot();

      const api = deployment.getByName<{ quoteCents(weightGrams: number): string }>('ShippingQuoteApi');
      expect(api.quoteCents(50)).toBe('envelope[surcharge(NA-CENTRAL:500)]');
      const shrinkAudit = deployment.get(liveMod.QuoteAuditLog);
      await deployment.dispose();
      expect(shrinkAudit.records).toContain('close-session:StandardCarrierOrchestrator.session(constructor)');
    });
  });
});
