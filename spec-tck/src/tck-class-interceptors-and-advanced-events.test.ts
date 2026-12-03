/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Alternative,
  ApplicationScoped,
  bindInterceptor,
  Decorator,
  Dependent,
  Disposes,
  defineScope,
  defineStereotype,
  getBeanMetadata,
  Lazy,
  Named,
  Observes,
  ObservesAsync,
  PostConstruct,
  PreDestroy,
  Primary,
  Priority,
  Produces,
  Scoped,
  Singleton,
  Specializes,
  Typed,
  UseInterceptor,
  Vetoed
} from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('CDI Class-Level Interceptors and Advanced JSR-365 Events (@ObservesAsync, IF_EXISTS, Polymorphic & Qualified Events)', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-events-int-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('class-level @UseInterceptor, bindInterceptor, and JSDoc @useInterceptor', () => {
    it('wraps all public business methods with class-level interceptors outermost around method-level interceptors while skipping lifecycle and observer methods', async () => {
      const ws = createWorkspace();
      const filePath = ws.writeFile(
        'src/class-interceptors.ts',
        `
        import {
          bindInterceptor,
          type InvocationContext,
          type MethodInterceptor,
          Observes,
          PostConstruct,
          PreDestroy,
          Singleton,
          UseInterceptor
        } from '@sateen/cdi';

        export const callLog: string[] = [];

        @Singleton()
        export class ClassTraceInterceptor implements MethodInterceptor<{ layer: string }> {
          public intercept(ctx: InvocationContext<{ layer: string }>): unknown {
            callLog.push(\`enter:\${ctx.options.layer}:\${ctx.methodName}\`);
            const out = ctx.proceed();
            callLog.push(\`exit:\${ctx.options.layer}:\${ctx.methodName}\`);
            return out;
          }
        }

        export const Traced = bindInterceptor(ClassTraceInterceptor, { layer: 'class-default' });

        @Singleton()
        @Traced()
        @UseInterceptor(ClassTraceInterceptor, { layer: 'class-inner' })
        export class InventoryService {
          @PostConstruct()
          public initHook(): void {
            callLog.push('lifecycle:init');
          }

          @PreDestroy()
          public destroyHook(): void {
            callLog.push('lifecycle:destroy');
          }

          @Observes()
          public onReset(_ev: { readonly reason: string }): void {
            callLog.push('observer:onReset');
          }

          @Traced({ layer: 'method-specific' })
          public reserve(sku: string): string {
            callLog.push(\`body:reserve:\${sku}\`);
            return this.computeKey(sku);
          }

          public checkStock(sku: string): number {
            callLog.push(\`body:checkStock:\${sku}\`);
            return 10;
          }

          private computeKey(sku: string): string {
            return \`reserved:\${sku}\`;
          }
        }

        /**
         * @singleton
         * @useInterceptor PlainAuditInterceptor
         */
        export class JsDocInterceptedBean {
          public greet(): string {
            return 'hi';
          }
        }

        @Singleton()
        export class PlainAuditInterceptor implements MethodInterceptor<void> {
          public intercept(ctx: InvocationContext<void>): unknown {
            callLog.push(\`jsdoc:\${ctx.methodName}\`);
            return ctx.proceed();
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        bootstrapAppContainer: () => Promise<{
          inventoryService: {
            reserve(sku: string): string;
            checkStock(sku: string): number;
          };
          jsDocInterceptedBean: { greet(): string };
          dispose(): Promise<void>;
        }>;
      }>();

      const liveMod = (await import(filePath)) as {
        callLog: string[];
        ClassTraceInterceptor: new () => object;
        PlainAuditInterceptor: new () => object;
        InventoryService: new () => { reserve(sku: string): string; checkStock(sku: string): number };
      };

      const container = await mod.bootstrapAppContainer();
      // @PostConstruct was NOT intercepted
      expect(liveMod.callLog).toEqual(['lifecycle:init']);
      liveMod.callLog.length = 0;

      expect(container.inventoryService.reserve('ABC')).toBe('reserved:ABC');
      expect(liveMod.callLog).toEqual([
        'enter:class-default:reserve',
        'enter:class-inner:reserve',
        'enter:method-specific:reserve',
        'body:reserve:ABC',
        'exit:method-specific:reserve',
        'exit:class-inner:reserve',
        'exit:class-default:reserve'
      ]);

      liveMod.callLog.length = 0;
      expect(container.inventoryService.checkStock('ABC')).toBe(10);
      expect(liveMod.callLog).toEqual([
        'enter:class-default:checkStock',
        'enter:class-inner:checkStock',
        'body:checkStock:ABC',
        'exit:class-inner:checkStock',
        'exit:class-default:checkStock'
      ]);

      liveMod.callLog.length = 0;
      expect(container.jsDocInterceptedBean.greet()).toBe('hi');
      expect(liveMod.callLog).toEqual(['jsdoc:greet']);

      liveMod.callLog.length = 0;
      await container.dispose();
      // @PreDestroy was NOT intercepted
      expect(liveMod.callLog).toEqual(['lifecycle:destroy']);

      liveMod.callLog.length = 0;
      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: filePath
      })
        .addClasses(liveMod.ClassTraceInterceptor, liveMod.InventoryService)
        .boot();

      liveMod.callLog.length = 0;
      expect(deployment.get(liveMod.InventoryService).checkStock('XYZ')).toBe(10);
      expect(liveMod.callLog).toEqual([
        'enter:class-default:checkStock',
        'enter:class-inner:checkStock',
        'body:checkStock:XYZ',
        'exit:class-inner:checkStock',
        'exit:class-default:checkStock'
      ]);
    });
  });

  describe('@ObservesAsync, conditional IF_EXISTS reception, method @Priority, extra DI observer params, and polymorphic/qualified events', () => {
    it('routes @ObservesAsync only on fireAsync, honors reception IF_EXISTS without instantiating cold beans, orders by method @Priority, injects extra observer params, and dispatches polymorphic + qualified events', async () => {
      const ws = createWorkspace();
      const filePath = ws.writeFile(
        'src/advanced-events.ts',
        `
        import {
          type EventEmitter,
          type Named,
          Observes,
          ObservesAsync,
          Priority,
          Scoped,
          Singleton
        } from '@sateen/cdi';

        export interface DomainEvent {
          readonly correlationId: string;
        }

        export class BaseCommerceEvent implements DomainEvent {
          public constructor(public readonly correlationId: string) {}
        }

        export class OrderSettledEvent extends BaseCommerceEvent {
          public constructor(
            correlationId: string,
            public readonly totalCents: number
          ) {
            super(correlationId);
          }
        }

        @Singleton()
        export class EventJournal {
          public readonly entries: string[] = [];
        }

        @Singleton()
        export class ColdProjection {
          public instantiated = true;

          public constructor() {
             ColdProjection.createCount += 1;
          }

          public static createCount = 0;

          @Observes({ reception: 'IF_EXISTS' })
          public onSettledIfWarm(ev: OrderSettledEvent, journal: EventJournal): void {
            journal.entries.push(\`warm-sync:\${ev.correlationId}\`);
          }

          @ObservesAsync({ reception: 'IF_EXISTS' })
          public async onSettledAsyncIfWarm(ev: OrderSettledEvent, journal: EventJournal): Promise<void> {
            await Promise.resolve();
            journal.entries.push(\`warm-async:\${ev.correlationId}\`);
          }
        }

        @Scoped('request')
        export class RequestCartTracker {
          @Observes({ reception: 'IF_EXISTS' })
          public onRequestOrder(ev: OrderSettledEvent, journal: EventJournal): void {
            journal.entries.push(\`req-warm:\${ev.correlationId}\`);
          }
        }

        @Singleton()
        @Priority(10)
        export class CommerceObservers {
          @Observes()
          @Priority(300)
          public onAnyDomainEvent(ev: DomainEvent, journal: EventJournal): void {
            journal.entries.push(\`domain:\${ev.correlationId}\`);
          }

          @Observes()
          @Priority(200)
          public onUrgentSettled(ev: Named<OrderSettledEvent, 'urgent'>, journal: EventJournal): void {
            journal.entries.push(\`urgent:\${ev.totalCents}\`);
          }

          @Observes()
          @Priority(150)
          public onAuditOnly(ev: Named<OrderSettledEvent, 'audit'>, journal: EventJournal): void {
            journal.entries.push(\`audit:\${ev.totalCents}\`);
          }

          @ObservesAsync()
          @Priority(50)
          public async onAsyncSettlement(ev: OrderSettledEvent, journal: EventJournal): Promise<void> {
            await Promise.resolve();
            journal.entries.push(\`async-only:\${ev.totalCents}\`);
          }
        }

        @Singleton()
        export class SettlementPublisher {
          public constructor(
            public readonly standardEmitter: EventEmitter<OrderSettledEvent>,
            public readonly urgentEmitter: EventEmitter<Named<OrderSettledEvent, 'urgent'>>
          ) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          settlementPublisher: {
            standardEmitter: {
              fire(ev: unknown): void;
              fireAsync(ev: unknown): Promise<void>;
            };
            urgentEmitter: {
              fire(ev: unknown): void;
              fireAsync(ev: unknown): Promise<void>;
            };
          };
          eventJournal: { entries: string[] };
          coldProjection: unknown;
          beginScope(name: string): {
            getEventEmitter<T>(key: string): { fire(ev: T): void };
          };
        };
        resolveRequestCartTracker: (scope: unknown) => unknown;
      }>();

      const liveMod = (await import(filePath)) as {
        OrderSettledEvent: new (id: string, cents: number) => unknown;
        ColdProjection: { new (): object; createCount: number };
        EventJournal: new () => { entries: string[] };
        RequestCartTracker: new () => object;
        CommerceObservers: new () => object;
        SettlementPublisher: new (
          ...args: never
        ) => {
          urgentEmitter: { fire(ev: unknown): void; fireAsync(ev: unknown): Promise<void> };
        };
      };

      // Note: createAppContainer() is lazy (unlike bootstrapAppContainer), so ColdProjection starts uninstantiated!
      const container = mod.createAppContainer();
      expect(liveMod.ColdProjection.createCount).toBe(0);

      // 1. Sync fire on standardEmitter:
      // - notifies polymorphic onAnyDomainEvent (unqualified DomainEvent)
      // - skips @ObservesAsync (onAsyncSettlement)
      // - skips qualified 'urgent' & 'audit' observers
      // - skips ColdProjection because it is still cold (IF_EXISTS)!
      container.settlementPublisher.standardEmitter.fire(new liveMod.OrderSettledEvent('c1', 500));
      expect(liveMod.ColdProjection.createCount).toBe(0);
      expect(container.eventJournal.entries).toEqual(['domain:c1']);

      // 2. Warm ColdProjection, then fire() notifies sync @Observes and fireAsync() notifies @ObservesAsync:
      container.eventJournal.entries.length = 0;
      void container.coldProjection;
      expect(liveMod.ColdProjection.createCount).toBe(1);

      container.settlementPublisher.urgentEmitter.fire(new liveMod.OrderSettledEvent('c2-sync', 800));
      expect(container.eventJournal.entries).toEqual(['domain:c2-sync', 'urgent:800', 'warm-sync:c2-sync']);

      container.eventJournal.entries.length = 0;
      await container.settlementPublisher.urgentEmitter.fireAsync(new liveMod.OrderSettledEvent('c2', 900));
      expect(container.eventJournal.entries).toEqual(['async-only:900', 'warm-async:c2']);

      // 3. Request-scoped IF_EXISTS observer only fires inside a request scope where RequestCartTracker was resolved
      container.eventJournal.entries.length = 0;
      const reqCold = container.beginScope('request');
      reqCold.getEventEmitter('OrderSettledEvent').fire(new liveMod.OrderSettledEvent('c3', 100));
      expect(container.eventJournal.entries).not.toContain('req-warm:c3');

      container.eventJournal.entries.length = 0;
      const reqWarm = container.beginScope('request');
      mod.resolveRequestCartTracker(reqWarm);
      reqWarm.getEventEmitter('OrderSettledEvent').fire(new liveMod.OrderSettledEvent('c4', 100));
      expect(container.eventJournal.entries).toContain('req-warm:c4');

      // 4. TestDeployment verification
      liveMod.ColdProjection.createCount = 0;
      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: filePath
      })
        .addClasses(
          liveMod.EventJournal,
          liveMod.ColdProjection,
          liveMod.CommerceObservers,
          liveMod.SettlementPublisher
        )
        .boot();

      const shrinkJournal = deployment.get(liveMod.EventJournal);
      deployment.get(liveMod.SettlementPublisher).urgentEmitter.fire(new liveMod.OrderSettledEvent('c5-sync', 700));
      await deployment
        .get(liveMod.SettlementPublisher)
        .urgentEmitter.fireAsync(new liveMod.OrderSettledEvent('c5', 750));
      expect(shrinkJournal.entries).toEqual([
        'domain:c5-sync',
        'urgent:700',
        'warm-sync:c5-sync',
        'async-only:750',
        'warm-async:c5'
      ]);
    });

    it('supports JSDoc @observes IF_EXISTS, @observesAsync, and method @priority tags and rejects IF_EXISTS on @Dependent beans', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/jsdoc-events.ts',
        `
        import type { EventEmitter } from '@sateen/cdi';

        export type AlertRaised = { readonly code: string };
        export const seen: string[] = [];

        /** @singleton */
        export class JsDocEventListeners {
          /**
           * @observes IF_EXISTS
           * @priority 80
           */
          public onSyncIfExists(ev: AlertRaised): void {
            seen.push(\`sync:\${ev.code}\`);
          }

          /**
           * @observesAsync
           * @priority 20
           */
          public async onAsync(ev: AlertRaised): Promise<void> {
            await Promise.resolve();
            seen.push(\`async:\${ev.code}\`);
          }
        }

        /** @singleton */
        export class AlertSender {
          public constructor(public readonly emitter: EventEmitter<AlertRaised>) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          alertSender: { emitter: { fire(e: { code: string }): void; fireAsync(e: { code: string }): Promise<void> } };
          jsDocEventListeners: unknown;
        };
      }>();

      const liveMod = (await import(`${ws.rootDir}/src/jsdoc-events.ts`)) as { seen: string[] };
      const container = mod.createAppContainer();
      // Cold: IF_EXISTS skips, fire() skips @observesAsync
      container.alertSender.emitter.fire({ code: 'A1' });
      expect(liveMod.seen).toEqual([]);

      // Warm + isolated sync fire vs async fireAsync
      void container.jsDocEventListeners;
      container.alertSender.emitter.fire({ code: 'A2-sync' });
      await container.alertSender.emitter.fireAsync({ code: 'A2' });
      expect(liveMod.seen).toEqual(['sync:A2-sync', 'async:A2']);

      // Invalid IF_EXISTS on @Dependent bean throws INVALID_OBSERVER
      const wsBad = createWorkspace();
      wsBad.writeFile(
        'src/bad-observer.ts',
        `
        import { Dependent, Observes } from '@sateen/cdi';

        @Dependent()
        export class InvalidDependentObserver {
          @Observes({ reception: 'IF_EXISTS' })
          public onMsg(_msg: string): void {}
        }
      `
      );
      expect(() => wsBad.generate()).toThrow(/\[INVALID_OBSERVER\]/);

      // TestDeployment cold custom-scoped IF_EXISTS observer + explicit reception: 'ALWAYS' + forced alternative observer priority
      const wsTestDepEvents = createWorkspace();
      const testDepEventFile = wsTestDepEvents.writeFile(
        'src/test-dep-events.ts',
        `
        import { Observes, ObservesAsync, Scoped, Singleton } from '@sateen/cdi';

        export const eventLog: string[] = [];

        @Scoped('request')
        export class RequestColdObserver {
          @Observes({ reception: 'IF_EXISTS' })
          public onEvent(msg: string): void {
            eventLog.push(\`req:\${msg}\`);
          }
        }

        @Singleton()
        export class AlwaysAndAsyncObserver {
          @Observes({ reception: 'ALWAYS' })
          public onSync(msg: string): void {
            eventLog.push(\`always:\${msg}\`);
          }

          @ObservesAsync()
          public async onAsync(msg: string): Promise<void> {
            await Promise.resolve();
            eventLog.push(\`async:\${msg}\`);
          }
        }
      `
      );

      const testDepEvMod = (await import(testDepEventFile)) as {
        eventLog: string[];
        RequestColdObserver: new () => object;
        AlwaysAndAsyncObserver: new () => object;
      };

      await using testDep = await TestDeployment.create({
        rootDir: wsTestDepEvents.rootDir,
        callerFile: testDepEventFile
      })
        .addClasses(testDepEvMod.RequestColdObserver)
        .addAlternatives(testDepEvMod.AlwaysAndAsyncObserver)
        .boot();

      testDep.fireEvent('string', 'hello');
      expect(testDepEvMod.eventLog).toEqual(['always:hello']);
      await testDep.fireEventAsync('string', 'world');
      expect(testDepEvMod.eventLog).toEqual(['always:hello', 'async:world']);
    });
  });

  describe('runtime metadata accumulation for Stage 3 and legacy decorators', () => {
    it('records runtime metadata for Produces, Disposes, Vetoed, Typed, Specializes, ObservesAsync, stereotypes, and class interceptors', () => {
      class SampleInterceptor {
        public intercept(ctx: { proceed(): unknown }): unknown {
          return ctx.proceed();
        }
      }
      const BoundSample = bindInterceptor(SampleInterceptor);
      const CustomScope = defineScope('batch');
      const ServiceStereotype = defineStereotype({
        scope: 'singleton',
        alternative: true,
        priority: 25,
        lazy: true,
        named: true,
        interceptors: [SampleInterceptor]
      });

      class BaseContract {}

      class LegacyAnnotated extends BaseContract {
        public producedField = 'v';
        public produceItem(): string {
          return 'x';
        }
        public disposeItem(_v: string): void {}
        public onEventAsync(_e: string): void {}
      }

      const applyClass = (dec: (target: typeof LegacyAnnotated) => void): void => dec(LegacyAnnotated);
      const applyMethod = (
        dec: (target: object, key: string, desc: PropertyDescriptor) => void,
        key: keyof LegacyAnnotated
      ): void => {
        const desc = Object.getOwnPropertyDescriptor(LegacyAnnotated.prototype, key) ?? {
          value: () => undefined,
          writable: true,
          configurable: true
        };
        dec(LegacyAnnotated.prototype, key, desc);
      };
      const applyField = (dec: (target: object, key: string) => void, key: string): void => {
        dec(LegacyAnnotated.prototype, key);
      };

      applyClass(ServiceStereotype());
      applyClass(Vetoed());
      applyClass(Specializes());
      applyClass(Typed(BaseContract));
      applyClass(UseInterceptor(SampleInterceptor));
      applyClass(BoundSample());
      applyClass(Singleton());
      applyClass(ApplicationScoped());
      applyClass(Dependent());
      applyClass(Scoped('worker'));
      applyClass(CustomScope());

      const EmptyStereotype = defineStereotype({});
      applyClass(EmptyStereotype());

      applyField(Produces(), 'producedField');
      applyField(Named('fieldQual'), 'producedField');
      applyField(ServiceStereotype(), 'producedField');
      applyMethod(Produces(), 'produceItem');
      applyMethod(Dependent(), 'produceItem');
      applyMethod(Singleton(), 'produceItem');
      applyMethod(Primary(), 'produceItem');
      applyMethod(Alternative(), 'produceItem');
      applyMethod(Lazy(), 'produceItem');
      applyMethod(Priority(15), 'produceItem');
      applyMethod(Typed(BaseContract), 'produceItem');
      applyMethod(ServiceStereotype(), 'produceItem');
      applyMethod(Disposes(), 'disposeItem');
      applyMethod(ObservesAsync({ reception: 'IF_EXISTS' }), 'onEventAsync');
      applyMethod(Observes({ reception: 'IF_EXISTS' }), 'onEventAsync');

      const meta = getBeanMetadata(LegacyAnnotated);
      expect(meta?.vetoed).toBe(true);
      expect(meta?.specializes).toBe(true);
      expect(meta?.scope).toBe('batch');
      expect(meta?.alternative).toBe(true);
      expect(meta?.lazy).toBe(true);
      expect(meta?.qualifier).toBe('legacyAnnotated');
      expect(meta?.typed).toEqual([BaseContract]);
      expect(meta?.classInterceptors.length).toBe(3);
      expect(meta?.disposerMethods).toEqual(['disposeItem']);
      expect(meta?.asyncObserverMethods).toEqual(['onEventAsync']);
      expect(meta?.producerMembers.map(p => p.memberName)).toEqual(['producedField', 'produceItem']);

      // Stage 3 class/member decorator paths via standard TC39 syntax
      @ServiceStereotype()
      @Vetoed()
      @Specializes()
      @Typed<BaseContract>()
      @UseInterceptor(SampleInterceptor)
      @BoundSample()
      @Decorator()
      class Stage3Annotated extends BaseContract {
        @Produces()
        @Named('s3Field')
        public readonly token: string = 'abc';

        @Produces()
        @Singleton()
        public get computed(): number {
          return 42;
        }

        @Disposes()
        public closeToken(_tok: string): void {}

        @PostConstruct()
        public start(): void {}

        @PreDestroy()
        public stop(): void {}

        @ObservesAsync({ reception: 'IF_EXISTS' })
        @Priority(99)
        public onAsync(_ev: string): void {}
      }

      const s3Meta = getBeanMetadata(Stage3Annotated);
      expect(s3Meta?.vetoed).toBe(true);
      expect(s3Meta?.specializes).toBe(true);
      expect(s3Meta?.decorator).toBe(true);
      expect(s3Meta?.producerMembers.map(p => p.memberName)).toEqual(['computed', 'token']);
      expect(s3Meta?.disposerMethods).toEqual(['closeToken']);
      expect(s3Meta?.asyncObserverMethods).toEqual(['onAsync']);
    });
  });
});
