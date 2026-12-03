/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  ANY_QUALIFIER,
  CdiDeploymentError,
  createCdiInstance,
  createContainerScope,
  type defineContract,
  definePluginContract,
  HierarchicalScopedEventBus,
  type Instance,
  Named,
  Observes,
  Singleton
} from '@sateen/cdi';
import { CdiBuilder } from '@sateen/cdi/builder';
import { TestDeployment } from '@sateen/test-harness';
import * as esbuild from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

const CONTAINER_SRC_ENTRY = path.resolve(import.meta.dirname, '../../packages/cdi/src/index.ts');

describe('JSR-365 Event Isolation, AggregateError, EventEmitter.select, EventMetadata, and Async Subtype Instance<T>', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-jsr365-events-instance-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('strict synchronous fire() vs asynchronous fireAsync() isolation and AggregateError collection', () => {
    it('invokes only @Observes on fire(), invokes only @ObservesAsync on fireAsync(), runs all async observers before throwing AggregateError, and supports opt-in combined dispatch', async () => {
      const ws = createWorkspace();
      const filePath = ws.writeFile(
        'src/strict-events.ts',
        `
        import {
          type EventEmitter,
          Observes,
          ObservesAsync,
          Priority,
          Singleton
        } from '@sateen/cdi';

        export class InvoiceIssuedEvent {
          public constructor(
            public readonly invoiceId: string,
            public readonly failAsync: boolean = false
          ) {}
        }

        @Singleton()
        export class EventExecutionLedger {
          public readonly log: string[] = [];
        }

        @Singleton()
        export class InvoiceEventListeners {
          public constructor(private readonly ledger: EventExecutionLedger) {}

          @Observes()
          @Priority(100)
          public onSyncHigh(ev: InvoiceIssuedEvent): void {
            this.ledger.log.push(\`sync-high:\${ev.invoiceId}\`);
          }

          @Observes()
          @Priority(10)
          public onSyncLow(ev: InvoiceIssuedEvent): void {
            this.ledger.log.push(\`sync-low:\${ev.invoiceId}\`);
          }

          @ObservesAsync()
          @Priority(300)
          public async onAsyncFirstFailure(ev: InvoiceIssuedEvent): Promise<void> {
            await Promise.resolve();
            this.ledger.log.push(\`async-first:\${ev.invoiceId}\`);
            if (ev.failAsync) {
              throw new Error(\`first-boom:\${ev.invoiceId}\`);
            }
          }

          @ObservesAsync()
          @Priority(200)
          public async onAsyncMiddleSuccess(ev: InvoiceIssuedEvent): Promise<void> {
            await Promise.resolve();
            this.ledger.log.push(\`async-middle:\${ev.invoiceId}\`);
          }

          @ObservesAsync()
          @Priority(100)
          public onAsyncThirdSyncThrow(ev: InvoiceIssuedEvent): Promise<void> {
            this.ledger.log.push(\`async-third:\${ev.invoiceId}\`);
            if (ev.failAsync) {
              throw new TypeError(\`third-boom:\${ev.invoiceId}\`);
            }
            return Promise.resolve();
          }
        }

        @Singleton()
        export class InvoiceEventPublisher {
          public constructor(public readonly emitter: EventEmitter<InvoiceIssuedEvent>) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          invoiceEventPublisher: {
            emitter: {
              fire(ev: unknown): void;
              fireAsync(ev: unknown): Promise<void>;
            };
          };
          eventExecutionLedger: { log: string[] };
          dispose(): Promise<void>;
        };
      }>();

      ws.assertTypechecksCleanly({ '@sateen/cdi': [CONTAINER_SRC_ENTRY] });

      const liveMod = (await import(filePath)) as {
        InvoiceIssuedEvent: new (id: string, failAsync?: boolean) => object;
        EventExecutionLedger: new () => { log: string[] };
        InvoiceEventListeners: new (...args: never[]) => object;
        InvoiceEventPublisher: new (
          ...args: never[]
        ) => {
          emitter: { fire(ev: unknown): void; fireAsync(ev: unknown): Promise<void> };
        };
      };

      const container = mod.createAppContainer();
      const ledger = container.eventExecutionLedger;

      // Synchronous fire() notifies only @Observes() methods
      container.invoiceEventPublisher.emitter.fire(new liveMod.InvoiceIssuedEvent('INV-1'));
      expect(ledger.log).toEqual(['sync-high:INV-1', 'sync-low:INV-1']);

      // Asynchronous fireAsync() notifies only @ObservesAsync() methods
      ledger.log.length = 0;
      await container.invoiceEventPublisher.emitter.fireAsync(new liveMod.InvoiceIssuedEvent('INV-2'));
      expect(ledger.log).toEqual(['async-first:INV-2', 'async-middle:INV-2', 'async-third:INV-2']);

      // Failing @ObservesAsync() observers do not abort subsequent observers and aggregate into AggregateError
      ledger.log.length = 0;
      let caughtError: unknown;
      try {
        await container.invoiceEventPublisher.emitter.fireAsync(new liveMod.InvoiceIssuedEvent('INV-3', true));
      } catch (err) {
        caughtError = err;
      }
      expect(ledger.log).toEqual(['async-first:INV-3', 'async-middle:INV-3', 'async-third:INV-3']);
      expect(caughtError).toBeInstanceOf(AggregateError);
      const aggregate = caughtError as AggregateError;
      expect(aggregate.errors).toHaveLength(2);
      expect((aggregate.errors[0] as Error).message).toBe('first-boom:INV-3');
      expect((aggregate.errors[1] as Error).message).toBe('third-boom:INV-3');

      await container.dispose();

      // TestDeployment parity for strict isolation and AggregateError
      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: filePath
      })
        .addClasses(liveMod.EventExecutionLedger, liveMod.InvoiceEventListeners, liveMod.InvoiceEventPublisher)
        .boot();

      const shrinkLedger = deployment.get(liveMod.EventExecutionLedger);
      const shrinkPublisher = deployment.get(liveMod.InvoiceEventPublisher);
      shrinkPublisher.emitter.fire(new liveMod.InvoiceIssuedEvent('SW-1'));
      expect(shrinkLedger.log).toEqual(['sync-high:SW-1', 'sync-low:SW-1']);

      shrinkLedger.log.length = 0;
      await expect(
        shrinkPublisher.emitter.fireAsync(new liveMod.InvoiceIssuedEvent('SW-2', true))
      ).rejects.toBeInstanceOf(AggregateError);
      expect(shrinkLedger.log).toEqual(['async-first:SW-2', 'async-middle:SW-2', 'async-third:SW-2']);

      // Explicit opt-in combinedAsyncDispatch on HierarchicalScopedEventBus (inherited by child bus unless overridden)
      const scope = createContainerScope();
      const combinedRootBus = new HierarchicalScopedEventBus(undefined, { combinedAsyncDispatch: true });
      const inheritedChildBus = new HierarchicalScopedEventBus(combinedRootBus);
      const strictGrandchildBus = new HierarchicalScopedEventBus(inheritedChildBus, { combinedAsyncDispatch: false });
      const busLog: string[] = [];

      combinedRootBus.register('Ping', (msg: string) => {
        busLog.push(`sync:${msg}`);
      });
      inheritedChildBus.register(
        'Ping',
        async (msg: string) => {
          await Promise.resolve();
          busLog.push(`async:${msg}`);
        },
        10,
        { asyncOnly: true }
      );

      await inheritedChildBus.createEmitter<string>('Ping', scope).fireAsync('combined');
      expect(busLog).toEqual(['async:combined', 'sync:combined']);

      busLog.length = 0;
      await strictGrandchildBus.createEmitter<string>('Ping', scope).fireAsync('isolated');
      expect(busLog).toEqual(['async:isolated']);
    });
  });

  describe('EventEmitter.select(...) dynamic qualifier and subtype narrowing and EventMetadata injection', () => {
    it('narrows EventEmitter dynamically by class, CdiContract, and qualifiers while injecting EventMetadata across codegen, TestDeployment, and CdiBuilder', async () => {
      const ws = createWorkspace();
      const filePath = ws.writeFile(
        'src/event-select-and-metadata.ts',
        `
        import {
          defineContract,
          defineQualifier,
          type EventEmitter,
          type EventMetadata,
          type Named,
          Observes,
          ObservesAsync,
          Priority,
          type Qualified,
          Singleton
        } from '@sateen/cdi';

        export type RouteTagSpec = {
          readonly route: string;
          /** @nonbinding */
          readonly traceHint?: string;
        };
        export const RouteTag = defineQualifier<RouteTagSpec>({ nonbinding: ['traceHint'] });

        export interface LifecycleDomainEvent {
          readonly correlationId: string;
        }

        export interface AuditablePaymentEvent extends LifecycleDomainEvent {
          readonly amountCents: number;
        }
        export const AuditablePaymentEvent = defineContract<AuditablePaymentEvent>('AuditablePaymentEvent');
        export const UrgentPaymentContract = defineContract<AuditablePaymentEvent>('AuditablePaymentEvent', {
          qualifier: 'urgent'
        });

        export class BasePaymentEvent implements LifecycleDomainEvent {
          public constructor(public readonly correlationId: string) {}
        }

        export class PaymentCapturedEvent extends BasePaymentEvent implements AuditablePaymentEvent {
          public constructor(
            correlationId: string,
            public readonly amountCents: number,
            public readonly authorizationCode: string
          ) {
            super(correlationId);
          }
        }

        export interface EventMetadataRecord<Payload> {
          readonly payload: Payload;
        }

        @Singleton()
        export class MetadataCaptureSink {
          public readonly records: Array<{
            readonly observer: string;
            readonly id: string;
            readonly channel: string;
            readonly qualifiers: readonly string[];
            readonly beanClassName?: string;
            readonly memberName?: string;
            readonly declaredType?: string;
            readonly ipQualifier?: string;
            readonly traceHint?: unknown;
            readonly extraTag?: string;
          }> = [];
        }

        @Singleton()
        export class ObserverExtraCollaborator {
          public readonly tag = 'collab-ok';
        }

        @Singleton()
        export class DomainEventObservers {
          public constructor(private readonly sink: MetadataCaptureSink) {}

          @Observes()
          @Priority(300)
          public onPaymentCapturedEuUrgent(
            ev: Qualified<Named<PaymentCapturedEvent, 'urgent'>, { readonly region: 'eu' }>,
            meta: EventMetadata,
            collab: ObserverExtraCollaborator
          ): void {
            this.sink.records.push({
              observer: 'payment-eu-urgent',
              id: ev.correlationId,
              channel: meta.channel,
              qualifiers: meta.qualifiers,
              beanClassName: meta.injectionPoint?.beanClassName,
              memberName: meta.injectionPoint?.memberName,
              declaredType: meta.injectionPoint?.declaredType,
              ipQualifier: meta.injectionPoint?.qualifier,
              traceHint: meta.injectionPoint?.qualifierAttributes?.traceHint,
              extraTag: collab.tag
            });
          }

          @Observes()
          @Priority(200)
          public onAuditableInterface(ev: AuditablePaymentEvent, meta: EventMetadata): void {
            this.sink.records.push({
              observer: 'auditable-iface',
              id: ev.correlationId,
              channel: meta.channel,
              qualifiers: meta.qualifiers,
              beanClassName: meta.injectionPoint?.beanClassName
            });
          }

          @Observes()
          @Priority(150)
          public onUrgentAuditable(ev: Named<AuditablePaymentEvent, 'urgent'>, meta: EventMetadata): void {
            this.sink.records.push({
              observer: 'urgent-auditable',
              id: ev.correlationId,
              channel: meta.channel,
              qualifiers: meta.qualifiers
            });
          }

          @Observes()
          @Priority(100)
          public onBaseClass(ev: BasePaymentEvent, meta: EventMetadata): void {
            this.sink.records.push({
              observer: 'base-class',
              id: ev.correlationId,
              channel: meta.channel,
              qualifiers: meta.qualifiers
            });
          }

          @Observes()
          @Priority(50)
          public onRootDomain(ev: LifecycleDomainEvent, meta: EventMetadata): void {
            this.sink.records.push({
              observer: 'root-domain',
              id: ev.correlationId,
              channel: meta.channel,
              qualifiers: meta.qualifiers,
              beanClassName: meta.injectionPoint?.beanClassName
            });
          }

          @Observes()
          @Priority(25)
          public onSpecialEscapedQualifier(
            ev: Qualified<LifecycleDomainEvent, { readonly label: 'a"b&c' }>,
            meta: EventMetadata
          ): void {
            this.sink.records.push({
              observer: 'escaped-qual',
              id: ev.correlationId,
              channel: meta.channel,
              qualifiers: meta.qualifiers
            });
          }

          @ObservesAsync()
          @Priority(80)
          public async onAsyncPaymentCaptured(
            ev: Named<PaymentCapturedEvent, 'urgent'>,
            meta: EventMetadata
          ): Promise<void> {
            await Promise.resolve();
            this.sink.records.push({
              observer: 'async-payment-urgent',
              id: ev.correlationId,
              channel: meta.channel,
              qualifiers: meta.qualifiers,
              beanClassName: meta.injectionPoint?.beanClassName,
              memberName: meta.injectionPoint?.memberName
            });
          }
        }

        @Singleton()
        export class PaymentEventDispatcher {
          public constructor(
            public readonly domainEvents: EventEmitter<LifecycleDomainEvent>,
            public readonly routedDomainEvents: EventEmitter<
              Qualified<LifecycleDomainEvent, { readonly route: 'checkout'; readonly traceHint: 'h1' }>
            >,
            public readonly escapedEvents: EventEmitter<
              Qualified<Named<LifecycleDomainEvent, 'edge'>, { readonly label: 'a"b&c' }>
            >
          ) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          paymentEventDispatcher: {
            domainEvents: {
              select: (...args: unknown[]) => {
                select: (...args: unknown[]) => {
                  fire(ev: unknown): void;
                  fireAsync(ev: unknown): Promise<void>;
                };
                fire(ev: unknown): void;
                fireAsync(ev: unknown): Promise<void>;
              };
              fire(ev: unknown): void;
            };
            routedDomainEvents: {
              select: (...args: unknown[]) => { fire(ev: unknown): void };
            };
            escapedEvents: {
              select: (...args: unknown[]) => { fire(ev: unknown): void };
            };
          };
          metadataCaptureSink: {
            records: Array<{
              readonly observer: string;
              readonly id: string;
              readonly channel: string;
              readonly qualifiers: readonly string[];
              readonly beanClassName?: string;
              readonly memberName?: string;
              readonly declaredType?: string;
              readonly ipQualifier?: string;
              readonly traceHint?: unknown;
              readonly extraTag?: string;
            }>;
          };
          scope: {
            getEventEmitter<T>(key: string): { fire(ev: T): void };
          };
          dispose(): Promise<void>;
        };
      }>();

      ws.assertTypechecksCleanly({ '@sateen/cdi': [CONTAINER_SRC_ENTRY] });

      const liveMod = (await import(filePath)) as {
        AuditablePaymentEvent: ReturnType<typeof defineContract>;
        UrgentPaymentContract: ReturnType<typeof defineContract>;
        PaymentCapturedEvent: new (
          id: string,
          cents: number,
          authorizationCode: string
        ) => {
          readonly correlationId: string;
          readonly amountCents: number;
          readonly authorizationCode: string;
        };
        MetadataCaptureSink: new () => {
          records: Array<{
            readonly observer: string;
            readonly channel: string;
            readonly qualifiers: readonly string[];
            readonly beanClassName?: string;
            readonly memberName?: string;
          }>;
        };
        ObserverExtraCollaborator: new () => object;
        DomainEventObservers: new (...args: never[]) => object;
        PaymentEventDispatcher: new (
          ...args: never[]
        ) => {
          domainEvents: {
            select: (...args: unknown[]) => {
              fire(ev: unknown): void;
              fireAsync(ev: unknown): Promise<void>;
            };
          };
        };
      };

      const container = mod.createAppContainer();
      const sink = container.metadataCaptureSink;

      // 1. Subtype class narrowing + chained multi-qualifier narrowing on EventEmitter<LifecycleDomainEvent>
      container.paymentEventDispatcher.domainEvents
        .select(liveMod.PaymentCapturedEvent, 'urgent', ANY_QUALIFIER)
        .select({ region: 'eu' })
        .fire(new liveMod.PaymentCapturedEvent('C-1', 4200, 'AUTH-4242'));

      expect(sink.records.map(r => r.observer)).toEqual([
        'payment-eu-urgent',
        'auditable-iface',
        'urgent-auditable',
        'base-class',
        'root-domain'
      ]);
      expect(sink.records[0]).toMatchObject({
        observer: 'payment-eu-urgent',
        id: 'C-1',
        channel: 'PaymentCapturedEvent@@{region="eu"}&urgent',
        qualifiers: ['@{region="eu"}', 'urgent'],
        beanClassName: 'PaymentEventDispatcher',
        memberName: 'domainEvents',
        declaredType: 'LifecycleDomainEvent',
        extraTag: 'collab-ok'
      });

      // 2. Async fireAsync() on subtype + qualifier narrowed EventEmitter delivers EventMetadata
      sink.records.length = 0;
      await container.paymentEventDispatcher.domainEvents
        .select(liveMod.PaymentCapturedEvent, 'urgent')
        .fireAsync(new liveMod.PaymentCapturedEvent('C-2', 5100, 'AUTH-1111'));
      expect(sink.records).toEqual([
        {
          observer: 'async-payment-urgent',
          id: 'C-2',
          channel: 'PaymentCapturedEvent@urgent',
          qualifiers: ['urgent'],
          beanClassName: 'PaymentEventDispatcher',
          memberName: 'domainEvents'
        }
      ]);

      // 3. CdiContract subtype narrowing (both unqualified and pre-qualified contract tokens)
      sink.records.length = 0;
      container.paymentEventDispatcher.domainEvents
        .select(liveMod.UrgentPaymentContract)
        .fire({ correlationId: 'C-3', amountCents: 900 });
      expect(sink.records.map(r => r.observer)).toEqual(['auditable-iface', 'urgent-auditable', 'root-domain']);
      expect(sink.records[0]?.qualifiers).toEqual(['urgent']);

      sink.records.length = 0;
      container.paymentEventDispatcher.domainEvents
        .select(liveMod.AuditablePaymentEvent)
        .fire({ correlationId: 'C-3B', amountCents: 300 });
      expect(sink.records.map(r => r.observer)).toEqual(['auditable-iface', 'root-domain']);

      // 4. Preserves initial structured qualifier & @Nonbinding qualifierAttributes on InjectionPoint across .select()
      sink.records.length = 0;
      container.paymentEventDispatcher.routedDomainEvents
        .select(liveMod.PaymentCapturedEvent, 'urgent', { region: 'eu' })
        .fire(new liveMod.PaymentCapturedEvent('C-4', 700, 'AUTH-9999'));
      expect(sink.records[0]?.traceHint).toBe('h1');
      expect(sink.records[0]?.qualifiers).toEqual(['@{region="eu"}', '@{route="checkout",traceHint="h1"}', 'urgent']);

      // 5. Quote-escaped '&' and '"' inside structured qualifier keys round-trip cleanly during .select(...)
      sink.records.length = 0;
      container.paymentEventDispatcher.escapedEvents.select('extra').fire({ correlationId: 'C-5' });
      expect(sink.records.find(r => r.observer === 'escaped-qual')?.qualifiers).toEqual([
        '@{label="a\\"b&c"}',
        'edge',
        'extra'
      ]);

      // 6. Programmatic scope.getEventEmitter(...) without DI InjectionPoint sets metadata.injectionPoint to undefined
      sink.records.length = 0;
      container.scope.getEventEmitter<{ correlationId: string }>('LifecycleDomainEvent').fire({ correlationId: 'C-6' });
      expect(sink.records).toEqual([
        {
          observer: 'root-domain',
          id: 'C-6',
          channel: 'LifecycleDomainEvent',
          qualifiers: [],
          beanClassName: undefined
        }
      ]);

      await container.dispose();

      // 7. TestDeployment parity for EventEmitter.select(...) and EventMetadata
      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: filePath
      })
        .addClasses(
          liveMod.MetadataCaptureSink,
          liveMod.ObserverExtraCollaborator,
          liveMod.DomainEventObservers,
          liveMod.PaymentEventDispatcher
        )
        .boot();

      const shrinkSink = deployment.get(liveMod.MetadataCaptureSink);
      const shrinkDispatcher = deployment.get(liveMod.PaymentEventDispatcher);
      shrinkDispatcher.domainEvents
        .select(liveMod.PaymentCapturedEvent, 'urgent', { region: 'eu' })
        .fire(new liveMod.PaymentCapturedEvent('SW-1', 800, 'AUTH-0000'));
      expect(shrinkSink.records.map(r => r.observer)).toEqual([
        'payment-eu-urgent',
        'auditable-iface',
        'urgent-auditable',
        'base-class',
        'root-domain'
      ]);
      expect(shrinkSink.records[0]).toMatchObject({
        observer: 'payment-eu-urgent',
        channel: 'PaymentCapturedEvent@@{region="eu"}&urgent',
        beanClassName: 'PaymentEventDispatcher',
        memberName: 'domainEvents'
      });

      // 8. CdiBuilder runtime EventEmitter.select(...) parity
      const seenBuilderEvents: string[] = [];
      class BuilderEventListener {
        @Observes({ event: 'PaymentCapturedEvent@urgent' })
        public onUrgentPayment(ev: { readonly correlationId: string }): void {
          seenBuilderEvents.push(ev.correlationId);
        }
      }
      await using built = CdiBuilder.create().bindClass(BuilderEventListener).buildSync();
      built.scope
        .getEventEmitter<{ readonly correlationId: string }>('LifecycleDomainEvent')
        .select(liveMod.PaymentCapturedEvent, 'urgent')
        .fire(new liveMod.PaymentCapturedEvent('BLD-1', 100, 'AUTH-1234'));
      expect(seenBuilderEvents).toEqual(['BLD-1']);
    });

    it('rejects EventMetadata injection outside @Observes and @ObservesAsync observer methods', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/illegal-event-metadata.ts',
        `
        import { Dependent, type EventMetadata } from '@sateen/cdi';

        @Dependent()
        export class IllegalConstructorMetadataConsumer {
          public constructor(public readonly meta: EventMetadata) {}
        }
      `
      );

      expect(() => ws.generate()).toThrow(/\[INVALID_INJECTION_POINT_METADATA\]/);
    });
  });

  describe('Instance<T> subtype narrowing and asynchronous @Lazy() / async @Produces() resolution', () => {
    it('supports select(subtype, ...qualifiers), getAsync(), toArrayAsync(), and Symbol.asyncIterator across @Lazy(), async @Produces(), async @PostConstruct(), decorators, TestDeployment, CdiBuilder, and runtime plugins', async () => {
      const ws = createWorkspace();
      const filePath = ws.writeFile(
        'src/async-subtype-instance.ts',
        `
        import {
          type Any,
          Decorator,
          type Delegate,
          Dependent,
          defineContract,
          type InjectionPoint,
          type Instance,
          Lazy,
          type Named,
          Named as NamedBean,
          PostConstruct,
          PreDestroy,
          Priority,
          Produces,
          Qualifier,
          Singleton
        } from '@sateen/cdi';

        export const lifecycleTrace: string[] = [];

        export interface DocumentExporter {
          readonly kind: string;
          render(input: string): string;
        }
        export const DocumentExporter = defineContract<DocumentExporter>('DocumentExporter');

        export interface VectorExporter extends DocumentExporter {
          readonly vectorFormat: 'svg' | 'pdf';
        }
        export const VectorExporter = defineContract<VectorExporter>('VectorExporter');
        export const HighResVectorContract = defineContract<VectorExporter>('VectorExporter', {
          qualifier: 'high-res'
        });

        export abstract class BaseTextExporter implements DocumentExporter {
          public abstract readonly kind: string;
          public abstract render(input: string): string;
        }

        @Singleton()
        @Priority(20)
        @NamedBean('markdown')
        export class MarkdownTextExporter extends BaseTextExporter {
          public readonly kind = 'markdown';
          private warmed = false;

          @PostConstruct()
          public async warmTemplates(): Promise<void> {
            await Promise.resolve();
            this.warmed = true;
            lifecycleTrace.push('markdown:init');
          }

          public render(input: string): string {
            return \`md(\${String(this.warmed)}):\${input}\`;
          }
        }

        @Dependent()
        @Priority(15)
        @Qualifier({ ephemeral: true })
        export class EphemeralNoteExporter extends BaseTextExporter {
          public readonly kind = 'ephemeral';

          @PreDestroy()
          public cleanup(): void {
            lifecycleTrace.push('ephemeral:destroy');
          }

          public render(input: string): string {
            return \`eph:\${input}\`;
          }
        }

        @Lazy()
        @Singleton()
        @Priority(60)
        @NamedBean('high-res')
        export class LazyPdfVectorExporter implements VectorExporter {
          public static loads = 0;
          public readonly kind = 'pdf';
          public readonly vectorFormat = 'pdf' as const;

          public constructor() {
            LazyPdfVectorExporter.loads += 1;
          }

          @PostConstruct()
          public async initPdf(): Promise<void> {
            await Promise.resolve();
            lifecycleTrace.push('pdf:init');
          }

          @PreDestroy()
          public async closePdf(): Promise<void> {
            await Promise.resolve();
            lifecycleTrace.push('pdf:destroy');
          }

          public render(input: string): string {
            return \`pdf:\${input}\`;
          }
        }

        @Lazy()
        @Dependent()
        @Priority(40)
        @Qualifier({ region: 'eu' })
        export class LazyEuSvgExporter implements VectorExporter {
          public readonly kind = 'svg-eu';
          public readonly vectorFormat = 'svg' as const;
          public readonly owner: string;

          public constructor(ip: InjectionPoint) {
            this.owner = \`\${ip.beanClassName}.\${ip.memberName}\`;
          }

          @PreDestroy()
          public release(): void {
            lifecycleTrace.push(\`svg-destroy:\${this.owner}\`);
          }

          public render(input: string): string {
            return \`svg(\${this.owner}):\${input}\`;
          }
        }

        @Singleton()
        export class AsyncExporterProducerModule {
          @Produces()
          @Singleton()
          @Priority(10)
          @NamedBean('html-async')
          public async createAsyncHtmlExporter(): Promise<DocumentExporter> {
            await Promise.resolve();
            return {
              kind: 'html-async',
              render: (input: string) => \`html:\${input}\`
            };
          }
        }

        @Decorator()
        @Priority(10)
        export class TracedExporterDecorator implements DocumentExporter {
          public get kind(): string {
            return this.inner.kind;
          }

          public constructor(private readonly inner: Delegate<DocumentExporter>) {}

          public render(input: string): string {
            return \`[\${this.inner.render(input)}]\`;
          }
        }

        @Singleton()
        export class ExportCoordinator {
          public constructor(
            public readonly defaultExporters: Instance<DocumentExporter>,
            public readonly allExporters: Instance<Any<DocumentExporter>>,
            public readonly pdfOnly: Instance<Named<VectorExporter, 'high-res'>>
          ) {}
        }
      `
      );

      const { mod, result } = await ws.generateAndImport<{
        bootstrapAppContainer: () => Promise<{
          exportCoordinator: {
            defaultExporters: Instance<{
              readonly kind: string;
              render(input: string): string;
            }>;
            allExporters: Instance<{
              readonly kind: string;
              render(input: string): string;
            }>;
            pdfOnly: Instance<{
              readonly kind: string;
              readonly vectorFormat: 'svg' | 'pdf';
              render(input: string): string;
            }>;
          };
          registerPlugin: (contract: unknown, reg: unknown) => Promise<unknown>;
          dispose(): Promise<void>;
        }>;
      }>({
        allowUnawaitedAsyncCreate: false
      });

      ws.assertTypechecksCleanly({ '@sateen/cdi': [CONTAINER_SRC_ENTRY] });

      // Lazy classes stay type-only at top-level of .gen.ts
      expect(result.code).toContain(
        "import type { DocumentExporter, LazyEuSvgExporter, LazyPdfVectorExporter, VectorExporter } from './async-subtype-instance';"
      );

      const liveMod = (await import(filePath)) as {
        lifecycleTrace: string[];
        DocumentExporter: ReturnType<typeof defineContract<{ readonly kind: string; render(input: string): string }>>;
        VectorExporter: ReturnType<
          typeof defineContract<{
            readonly kind: string;
            readonly vectorFormat: 'svg' | 'pdf';
            render(input: string): string;
          }>
        >;
        HighResVectorContract: ReturnType<
          typeof defineContract<{
            readonly kind: string;
            readonly vectorFormat: 'svg' | 'pdf';
            render(input: string): string;
          }>
        >;
        BaseTextExporter: abstract new () => { readonly kind: string; render(input: string): string };
        MarkdownTextExporter: new () => { readonly kind: string; render(input: string): string };
        EphemeralNoteExporter: new () => { readonly kind: string; render(input: string): string };
        LazyPdfVectorExporter: {
          new (): { readonly kind: string; readonly vectorFormat: 'pdf'; render(input: string): string };
          loads: number;
        };
        LazyEuSvgExporter: new (
          ...args: never[]
        ) => {
          readonly kind: string;
          readonly vectorFormat: 'svg';
          render(input: string): string;
        };
        AsyncExporterProducerModule: new () => object;
        TracedExporterDecorator: new (...args: never[]) => object;
        ExportCoordinator: new (
          ...args: never[]
        ) => {
          allExporters: Instance<{ readonly kind: string; render(input: string): string }>;
          pdfOnly: Instance<{ readonly kind: string; render(input: string): string }>;
        };
      };

      const container = await mod.bootstrapAppContainer();
      const coord = container.exportCoordinator;

      // LazyPdfVectorExporter was NOT eagerly instantiated during bootstrapAppContainer()
      expect(liveMod.LazyPdfVectorExporter.loads).toBe(0);

      // Synchronous get() / toArray() on @Lazy candidate throws EAGER_DEPENDENCY_ON_LAZY_BEAN
      expect(coord.pdfOnly.isResolvable()).toBe(true);
      expect(() => coord.pdfOnly.get()).toThrowError(CdiDeploymentError);
      expect(() => coord.pdfOnly.toArray()).toThrowError(CdiDeploymentError);

      // Synchronous select('markdown').get() still works on non-lazy sibling candidate
      expect(coord.defaultExporters.select('markdown').get().render('doc')).toBe('[md(true):doc]');
      expect(coord.defaultExporters.select(liveMod.BaseTextExporter).get().render('sub')).toBe('[md(true):sub]');

      const ephemeralSync = coord.allExporters.select({ ephemeral: true }).get();
      expect(ephemeralSync.render('note')).toBe('[eph:note]');
      await coord.allExporters.destroy(ephemeralSync);
      expect(liveMod.lifecycleTrace).toContain('ephemeral:destroy');

      // Subtype narrowing on Any<DocumentExporter> preserves @Any across qualified subtypes
      const vectorView = coord.allExporters.select(liveMod.VectorExporter);
      expect(vectorView.isAmbiguous()).toBe(true);
      await expect(vectorView.getAsync()).rejects.toThrow(/Ambiguous Instance<VectorExporter>/);

      // Qualified CdiContract subtype narrowing + getAsync() loads @Lazy bean once with @PostConstruct & @Decorator
      const pdfViaContract = await coord.allExporters.select(liveMod.HighResVectorContract).getAsync();
      expect(pdfViaContract.render('Q1')).toBe('[pdf:Q1]');
      expect(liveMod.LazyPdfVectorExporter.loads).toBe(1);

      // Concrete @Lazy @Dependent subtype narrowing with qualifier + InjectionPoint + Instance.destroy()
      const svgInstance = await vectorView.select(liveMod.LazyEuSvgExporter, { region: 'eu' }).getAsync();
      expect(svgInstance.render('chart')).toBe('[svg(ExportCoordinator.allExporters):chart]');
      await coord.allExporters.destroy(svgInstance);
      expect(liveMod.lifecycleTrace).toContain('svg-destroy:ExportCoordinator.allExporters');

      // Unsatisfied subtype + qualifier rejects getAsync() with MISSING_BINDING mentioning narrowed subtype
      await expect(vectorView.select('nonexistent').getAsync()).rejects.toThrow(
        /Unsatisfied Instance<VectorExporter> with qualifier 'nonexistent'/
      );

      // Selecting root contract itself keeps all candidates, and toArrayAsync() / Symbol.asyncIterator yield in @Priority order
      const allViaRootContract = await coord.allExporters.select(liveMod.DocumentExporter).toArrayAsync();
      expect(allViaRootContract.map(e => e.kind)).toEqual(['pdf', 'svg-eu', 'markdown', 'ephemeral', 'html-async']);

      const iteratedKinds: string[] = [];
      for await (const item of coord.defaultExporters) {
        iteratedKinds.push(item.kind);
      }
      expect(iteratedKinds).toEqual(['pdf', 'markdown', 'html-async']);

      // Dynamic runtime plugin subtype matching (by constructor instanceof, by plugin name, and by root contract)
      class CustomDynamicTextExporter extends liveMod.BaseTextExporter {
        public readonly kind = 'dyn-text';
        public render(input: string): string {
          return `dyn:${input}`;
        }
      }
      const pluginContract = definePluginContract<{ readonly kind: string; render(input: string): string }>(
        'DocumentExporter'
      );
      await container.registerPlugin(pluginContract, {
        priority: 5,
        useClass: CustomDynamicTextExporter
      });
      await container.registerPlugin(pluginContract, {
        name: 'PlainObjectPlugin',
        priority: 1,
        instance: { kind: 'plain-obj', render: (s: string) => s }
      });

      const textSubtypes = await coord.defaultExporters.select(liveMod.BaseTextExporter).toArrayAsync();
      expect(textSubtypes.map(e => e.kind)).toEqual(['markdown', 'dyn-text']);
      expect((await coord.defaultExporters.select(liveMod.VectorExporter).toArrayAsync()).map(e => e.kind)).toEqual([
        'pdf'
      ]);
      expect((await coord.defaultExporters.select(CustomDynamicTextExporter).getAsync()).kind).toBe('dyn-text');

      await container.dispose();
      expect(liveMod.lifecycleTrace).toContain('pdf:destroy');

      // TestDeployment parity for async Instance<T> and subtype narrowing
      liveMod.lifecycleTrace.length = 0;
      liveMod.LazyPdfVectorExporter.loads = 0;
      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: filePath
      })
        .addClasses(
          liveMod.MarkdownTextExporter,
          liveMod.EphemeralNoteExporter,
          liveMod.LazyPdfVectorExporter,
          liveMod.LazyEuSvgExporter,
          liveMod.AsyncExporterProducerModule,
          liveMod.TracedExporterDecorator,
          liveMod.ExportCoordinator
        )
        .boot();

      expect(liveMod.LazyPdfVectorExporter.loads).toBe(0);
      const shrinkCoord = deployment.get(liveMod.ExportCoordinator);
      expect(() => shrinkCoord.pdfOnly.get()).toThrowError(CdiDeploymentError);
      expect(shrinkCoord.allExporters.select('markdown').get().render('SW-MD')).toBe('[md(true):SW-MD]');
      const swEphemeral = shrinkCoord.allExporters.select({ ephemeral: true }).get();
      await shrinkCoord.allExporters.destroy(swEphemeral);
      expect(liveMod.lifecycleTrace).toContain('ephemeral:destroy');
      expect((await shrinkCoord.pdfOnly.getAsync()).render('SW')).toBe('pdf:SW');
      expect((await shrinkCoord.allExporters.select(liveMod.HighResVectorContract).getAsync()).render('SW')).toBe(
        '[pdf:SW]'
      );
      expect(
        (await shrinkCoord.allExporters.select(liveMod.VectorExporter).toArrayAsync()).map(item => item.kind)
      ).toEqual(['pdf', 'svg-eu']);

      // CdiBuilder + standalone createCdiInstance subtype fallback coverage
      @Singleton()
      @Named('special')
      class BuilderMarkdownExporter extends liveMod.BaseTextExporter {
        public readonly kind = 'builder-md';
        public render(input: string): string {
          return `bmd:${input}`;
        }
      }
      await using built = CdiBuilder.create().bind(liveMod.DocumentExporter, BuilderMarkdownExporter).buildSync();
      const builtSelected = await built
        .select(liveMod.DocumentExporter)
        .select(BuilderMarkdownExporter, 'special')
        .getAsync();
      expect(builtSelected.render('ok')).toBe('bmd:ok');

      // Direct createCdiInstance async-only descriptor without exposedTypes skips instanceof when resolve is absent
      const rawScope = createContainerScope();
      const manualAsyncOnly = createCdiInstance<{ readonly kind: string }>(
        [
          {
            name: 'AsyncOnlyManualBean',
            primary: false,
            alternative: false,
            priority: 0,
            isOpenSpecialization: false,
            resolveAsync: async () => ({ kind: 'manual-async' })
          }
        ],
        rawScope,
        'DocumentExporter'
      );
      expect(manualAsyncOnly.select(CustomDynamicTextExporter).isUnsatisfied()).toBe(true);
      expect((await manualAsyncOnly.getAsync()).kind).toBe('manual-async');
    });

    it('preserves esbuild multi-chunk ESM code-splitting when a @Lazy() bean is consumed through Instance<T>.getAsync()', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'package.json',
        JSON.stringify({
          name: 'instance-lazy-chunks-fixture',
          type: 'module',
          sideEffects: false
        })
      );
      ws.writeFile(
        'src/contracts.ts',
        `
        import { defineContract } from '@sateen/cdi';

        export interface ChartRenderer {
          draw(label: string): string;
        }
        export const ChartRenderer = defineContract<ChartRenderer>('ChartRenderer');
      `
      );
      ws.writeFile(
        'src/webgl-shader-core.ts',
        `
        export class WebGlShaderCore {
          public readonly marker = 'EXCLUSIVE_INSTANCE_WEBGL_SHADER_CHUNK_7741';
          public compile(label: string): string {
            return \`\${this.marker}:\${label}\`;
          }
        }
      `
      );
      ws.writeFile(
        'src/lazy-webgl-renderer.ts',
        `
        import { Lazy, Named, Singleton } from '@sateen/cdi';
        import type { ChartRenderer } from './contracts';
        import { WebGlShaderCore } from './webgl-shader-core';

        @Lazy()
        @Singleton()
        @Named('webgl')
        export class LazyWebGlRenderer implements ChartRenderer {
          public readonly rendererMarker = 'LAZY_INSTANCE_WEBGL_RENDERER_CHUNK_8832';
          public constructor(private readonly shader: WebGlShaderCore) {}

          public draw(label: string): string {
            return \`\${this.rendererMarker}->\${this.shader.compile(label)}\`;
          }
        }
      `
      );
      ws.writeFile(
        'src/svg-fast-renderer.ts',
        `
        import { Named, Singleton } from '@sateen/cdi';
        import type { ChartRenderer } from './contracts';

        @Singleton()
        @Named('svg')
        export class FastSvgRenderer implements ChartRenderer {
          public readonly fastMarker = 'EAGER_FAST_SVG_ENTRY_MARKER';
          public draw(label: string): string {
            return \`\${this.fastMarker}:\${label}\`;
          }
        }
      `
      );
      ws.writeFile(
        'src/chart-panel.ts',
        `
        import { type Instance, Singleton } from '@sateen/cdi';
        import type { ChartRenderer } from './contracts';

        @Singleton()
        export class ChartPanel {
          public constructor(private readonly renderers: Instance<ChartRenderer>) {}

          public drawFast(label: string): string {
            return this.renderers.select('svg').get().draw(label);
          }

          public async drawWebGl(label: string): Promise<string> {
            const webgl = await this.renderers.select('webgl').getAsync();
            return webgl.draw(label);
          }
        }
      `
      );

      ws.generate();
      ws.assertTypechecksCleanly({ '@sateen/cdi': [CONTAINER_SRC_ENTRY] });

      const entryPath = ws.writeFile(
        'src/entry.ts',
        `
        import { createAppScope, resolveChartPanel } from './.cdi/index.gen';

        export async function renderCharts(): Promise<readonly [string, string]> {
          const scope = createAppScope();
          const panel = resolveChartPanel(scope);
          return [panel.drawFast('spark'), await panel.drawWebGl('surface')];
        }
      `
      );

      const outDir = path.join(ws.rootDir, 'dist-instance-chunks');
      await esbuild.build({
        entryPoints: [entryPath],
        outdir: outDir,
        bundle: true,
        splitting: true,
        format: 'esm',
        target: 'es2022',
        treeShaking: true,
        alias: {
          '@sateen/cdi': CONTAINER_SRC_ENTRY
        }
      });

      const jsFiles = fs.readdirSync(outDir).filter(f => f.endsWith('.js'));
      expect(jsFiles.length).toBeGreaterThanOrEqual(2);

      const entryJs = fs.readFileSync(path.join(outDir, 'entry.js'), 'utf8');
      expect(entryJs).toContain('EAGER_FAST_SVG_ENTRY_MARKER');
      expect(entryJs).not.toContain('LAZY_INSTANCE_WEBGL_RENDERER_CHUNK_8832');
      expect(entryJs).not.toContain('EXCLUSIVE_INSTANCE_WEBGL_SHADER_CHUNK_7741');

      const splitChunks = jsFiles
        .filter(f => f !== 'entry.js')
        .map(f => fs.readFileSync(path.join(outDir, f), 'utf8'))
        .join('\n');
      expect(splitChunks).toContain('LAZY_INSTANCE_WEBGL_RENDERER_CHUNK_8832');
      expect(splitChunks).toContain('EXCLUSIVE_INSTANCE_WEBGL_SHADER_CHUNK_7741');

      const bundledEntry = (await import(path.join(outDir, 'entry.js'))) as {
        renderCharts: () => Promise<readonly [string, string]>;
      };
      expect(await bundledEntry.renderCharts()).toEqual([
        'EAGER_FAST_SVG_ENTRY_MARKER:spark',
        'LAZY_INSTANCE_WEBGL_RENDERER_CHUNK_8832->EXCLUSIVE_INSTANCE_WEBGL_SHADER_CHUNK_7741:surface'
      ]);
    });
  });
});
