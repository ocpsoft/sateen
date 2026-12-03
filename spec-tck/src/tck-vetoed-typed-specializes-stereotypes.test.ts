/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { TestDeployment } from '@sateen/test-harness';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('CDI Bean Type Restriction, Vetoing, Specialization, and Stereotypes (@Vetoed, @Typed, @Specializes, defineStereotype)', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-specialize-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('@Vetoed() and JSDoc @vetoed exclusion', () => {
    it('excludes @Vetoed() and @vetoed classes and their producers from discovery across all discovery modes while preserving base-class inheritance', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/vetoed.ts',
        `
        import { Inject, Produces, Singleton, Vetoed } from '@sateen/cdi';

        export interface PaymentProcessor {
          charge(): string;
        }

        @Singleton()
        export class SharedClock {
          public now(): string {
            return '2026-01-01';
          }
        }

        @Vetoed()
        @Singleton()
        export class VetoedBaseProcessor implements PaymentProcessor {
          @Inject()
          protected readonly clock!: SharedClock;

          @Produces()
          public shouldNeverBeProduced(): number {
            return 999;
          }

          public charge(): string {
            return \`vetoed:\${this.clock.now()}\`;
          }
        }

        /** @vetoed */
        export class JsDocVetoedProcessor implements PaymentProcessor {
          public charge(): string {
            return 'jsdoc-vetoed';
          }
        }

        @Singleton()
        export class LiveProcessor extends VetoedBaseProcessor implements PaymentProcessor {
          public override charge(): string {
            return \`live:\${this.clock.now()}\`;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          paymentProcessor: { charge(): string };
        };
      }>({ discoveryMode: 'all' });

      const container = mod.createAppContainer();
      expect(container.paymentProcessor.charge()).toBe('live:2026-01-01');

      // Injecting a standalone @vetoed class or a producer on a @Vetoed class fails with MISSING_BINDING
      ws.writeFile(
        'src/consumer-of-vetoed.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import { JsDocVetoedProcessor } from './vetoed';

        @Singleton()
        export class BadConsumer {
          public constructor(public readonly bad: JsDocVetoedProcessor) {}
        }
      `
      );
      expect(() => ws.generate({ discoveryMode: 'all' })).toThrow(/\[MISSING_BINDING\]/);

      ws.writeFile(
        'src/consumer-of-vetoed.ts',
        `
        import { Singleton } from '@sateen/cdi';

        @Singleton()
        export class BadProducerConsumer {
          public constructor(public readonly producedValue: number) {}
        }
      `
      );
      expect(() => ws.generate({ discoveryMode: 'all' })).toThrow(/\[MISSING_BINDING\]/);
    });
  });

  describe('@Typed(...) and JSDoc @typed bean type restriction', () => {
    it('restricts exposed bean types to only those listed in @Typed<...>(), @Typed(BaseClass), or @typed', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/typed.ts',
        `
        import { Singleton, Typed } from '@sateen/cdi';

        export interface ReadStore {
          read(): string;
        }

        export interface WriteStore {
          write(val: string): void;
        }

        export abstract class BaseStore {
          public kind(): string {
            return 'store';
          }
        }

        @Singleton()
        @Typed<ReadStore>()
        export class DualStoreImpl extends BaseStore implements ReadStore, WriteStore {
          public read(): string {
            return 'restricted-ok';
          }

          public write(_val: string): void {}
        }

        @Singleton()
        @Typed(BaseStore)
        export class BaseRestrictedStore extends BaseStore {
          public override kind(): string {
            return 'base-only';
          }
        }

        /**
         * @singleton
         * @typed WriteStore
         */
        export class JsDocRestrictedWriter implements ReadStore, WriteStore {
          public read(): string {
            return 'hidden-read';
          }

          public write(_val: string): void {}
        }

        @Singleton()
        export class StoreConsumer {
          public constructor(
            public readonly reader: ReadStore,
            public readonly writer: WriteStore,
            public readonly baseStore: BaseStore
          ) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          storeConsumer: {
            reader: { read(): string };
            writer: unknown;
            baseStore: { kind(): string };
          };
        };
      }>();

      const container = mod.createAppContainer();
      // Notice DualStoreImpl and JsDocRestrictedWriter both implement ReadStore & WriteStore,
      // yet @Typed eliminates ambiguity cleanly!
      expect(container.storeConsumer.reader.read()).toBe('restricted-ok');
      expect(container.storeConsumer.baseStore.kind()).toBe('base-only');

      // Direct injection of concrete DualStoreImpl is disallowed because DualStoreImpl is excluded by @Typed<ReadStore>()
      ws.writeFile(
        'src/direct-concrete-attempt.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import { DualStoreImpl } from './typed';

        @Singleton()
        export class ConcreteConsumer {
          public constructor(public readonly impl: DualStoreImpl) {}
        }
      `
      );
      expect(() => ws.generate()).toThrow(/\[MISSING_BINDING\]/);

      // Tuple and union forms of @Typed<...> plus empty @typed JSDoc (exposing 0 bean types)
      const wsTupleUnion = createWorkspace();
      wsTupleUnion.writeFile(
        'src/tuple-union-typed.ts',
        `
        import { Singleton, Typed } from '@sateen/cdi';

        export interface ReadPort { read(): string; }
        export interface WritePort { write(): string; }
        export interface AdminPort { purge(): void; }

        @Singleton()
        @Typed<[ReadPort, WritePort]>()
        export class TupleTypedStore implements ReadPort, WritePort, AdminPort {
          public read(): string { return 'r'; }
          public write(): string { return 'w'; }
          public purge(): void {}
        }

        @Singleton()
        @Typed<AdminPort | WritePort>()
        export class UnionAdminOnly implements AdminPort, WritePort {
          public purge(): void {}
          public write(): string { return 'w2'; }
        }

        /**
         * @singleton
         * @typed
         */
        export class CompletelyUninjectable implements ReadPort {
          public read(): string { return 'hidden'; }
        }

        @Singleton()
        export class ReadConsumer {
          public constructor(public readonly r: ReadPort) {}
        }
      `
      );
      const { mod: tupleMod } = await wsTupleUnion.generateAndImport<{
        createAppContainer: () => { readConsumer: { r: { read(): string } } };
      }>();
      expect(tupleMod.createAppContainer().readConsumer.r.read()).toBe('r');
    });

    it('throws INVALID_TYPED_RESTRICTION when @Typed references an unrelated interface or class', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/invalid-typed.ts',
        `
        import { Singleton, Typed } from '@sateen/cdi';

        export interface UnrelatedContract {
          ping(): void;
        }

        @Singleton()
        @Typed<UnrelatedContract>()
        export class PlainService {}
      `
      );
      expect(() => ws.generate()).toThrow(/\[INVALID_TYPED_RESTRICTION\]/);
    });
  });

  describe('@Specializes() and JSDoc @specializes inheritance and replacement', () => {
    it('replaces the specialized superclass, inherits @Named and scope, and prevents duplicate multi-binding and observer activation', async () => {
      const ws = createWorkspace();
      const filePath = ws.writeFile(
        'src/specializes.ts',
        `
        import {
          type EventEmitter,
          type Named,
          Named as NamedAttr,
          Observes,
          Singleton,
          Specializes
        } from '@sateen/cdi';

        export type SystemPing = { readonly seq: number };
        export const observerCalls: string[] = [];

        export interface TaxEngine {
          compute(cents: number): number;
        }

        @Singleton()
        @NamedAttr('euVat')
        export class DefaultEuTaxEngine implements TaxEngine {
          public compute(cents: number): number {
            return Math.round(cents * 0.2);
          }

          @Observes()
          public onPing(ev: SystemPing): void {
            observerCalls.push(\`base:\${ev.seq}\`);
          }
        }

        @Specializes()
        export class HolidayEuTaxEngine extends DefaultEuTaxEngine {
          public override compute(cents: number): number {
            return Math.round(cents * 0.1);
          }

          @Observes()
          public override onPing(ev: SystemPing): void {
            observerCalls.push(\`specialized:\${ev.seq}\`);
          }
        }

        @Singleton()
        export class BillingCoordinator {
          public constructor(
            public readonly byInterface: TaxEngine,
            public readonly bySuperClass: DefaultEuTaxEngine,
            public readonly byInheritedName: Named<TaxEngine, 'euVat'>,
            public readonly allEngines: readonly TaxEngine[],
            public readonly pingEmitter: EventEmitter<SystemPing>
          ) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          billingCoordinator: {
            byInterface: { compute(cents: number): number };
            bySuperClass: { compute(cents: number): number };
            byInheritedName: { compute(cents: number): number };
            allEngines: readonly { compute(cents: number): number }[];
            pingEmitter: { fire(ev: { seq: number }): void };
          };
        };
      }>();

      const liveMod = (await import(filePath)) as {
        observerCalls: string[];
        DefaultEuTaxEngine: new () => object;
        HolidayEuTaxEngine: new () => object;
        BillingCoordinator: new (
          ...args: never
        ) => {
          byInterface: { compute(cents: number): number };
          allEngines: readonly unknown[];
        };
      };

      const container = mod.createAppContainer();
      const coord = container.billingCoordinator;
      expect(coord.byInterface.compute(1000)).toBe(100);
      expect(coord.bySuperClass).toBe(coord.byInterface);
      expect(coord.byInheritedName).toBe(coord.byInterface);
      expect(coord.allEngines).toHaveLength(1);

      coord.pingEmitter.fire({ seq: 1 });
      expect(liveMod.observerCalls).toEqual(['specialized:1']);

      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: filePath
      })
        .addClasses(liveMod.DefaultEuTaxEngine, liveMod.HolidayEuTaxEngine, liveMod.BillingCoordinator)
        .boot();

      expect(deployment.get(liveMod.BillingCoordinator).byInterface.compute(1000)).toBe(100);
      expect(deployment.get(liveMod.BillingCoordinator).allEngines).toHaveLength(1);

      // When HolidayEuTaxEngine is NOT added to TestDeployment archive, DefaultEuTaxEngine stays active
      await using baseOnlyDeployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: filePath
      })
        .addClasses(liveMod.DefaultEuTaxEngine, liveMod.BillingCoordinator)
        .boot();
      expect(baseOnlyDeployment.get(liveMod.BillingCoordinator).byInterface.compute(1000)).toBe(200);

      // Multi-level @Specializes chain inherits scope & @Named from grandparent
      const wsChain = createWorkspace();
      wsChain.writeFile(
        'src/chain-specializes.ts',
        `
        import { type Named, Named as NamedAttr, Singleton, Specializes } from '@sateen/cdi';

        @Singleton()
        @NamedAttr('chainSvc')
        export class GrandBaseService {
          public level(): string { return 'grand'; }
        }

        @Specializes()
        export class MidService extends GrandBaseService {
          public override level(): string { return 'mid'; }
        }

        @Specializes()
        export class LeafService extends MidService {
          public override level(): string { return 'leaf'; }
        }

        @Singleton()
        export class ChainConsumer {
          public constructor(
            public readonly a: Named<GrandBaseService, 'chainSvc'>,
            public readonly b: GrandBaseService
          ) {}
        }
      `
      );
      const { mod: chainMod } = await wsChain.generateAndImport<{
        createAppContainer: () => {
          chainConsumer: { a: { level(): string }; b: { level(): string } };
        };
      }>();
      const chainContainer = chainMod.createAppContainer();
      expect(chainContainer.chainConsumer.a.level()).toBe('leaf');
      expect(chainContainer.chainConsumer.a).toBe(chainContainer.chainConsumer.b);
    });

    it('throws INVALID_SPECIALIZATION when @Specializes() lacks a valid managed superclass or two beans specialize the same superclass', () => {
      const wsNoBase = createWorkspace();
      wsNoBase.writeFile(
        'src/no-super.ts',
        `
        import { Specializes } from '@sateen/cdi';

        @Specializes()
        export class StandaloneInvalid {}
      `
      );
      expect(() => wsNoBase.generate()).toThrow(/\[INVALID_SPECIALIZATION\]/);

      const wsVetoedBase = createWorkspace();
      wsVetoedBase.writeFile(
        'src/vetoed-super.ts',
        `
        import { Specializes, Vetoed } from '@sateen/cdi';

        @Vetoed()
        export class VetoedParent {}

        @Specializes()
        export class SpecializingVetoed extends VetoedParent {}
      `
      );
      expect(() => wsVetoedBase.generate()).toThrow(/\[INVALID_SPECIALIZATION\]/);

      const wsDouble = createWorkspace();
      wsDouble.writeFile(
        'src/double-specialize.ts',
        `
        import { Singleton, Specializes } from '@sateen/cdi';

        @Singleton()
        export class CoreGateway {}

        @Specializes()
        export class FirstSpecialization extends CoreGateway {}

        /** @specializes */
        export class SecondSpecialization extends CoreGateway {}
      `
      );
      expect(() => wsDouble.generate()).toThrow(/\[INVALID_SPECIALIZATION\]/);
    });
  });

  describe('defineStereotype(...) meta-annotations and explicit override precedence', () => {
    it('applies stereotype scope, alternative, priority, default @Named, and class interceptors while allowing explicit bean overrides', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/stereotypes.ts',
        `
        import {
          Dependent,
          defineStereotype,
          type InvocationContext,
          type MethodInterceptor,
          type Named,
          Priority,
          Singleton
        } from '@sateen/cdi';

        export const trace: string[] = [];

        @Singleton()
        export class StereotypeAuditInterceptor implements MethodInterceptor<void> {
          public intercept(ctx: InvocationContext<void>): unknown {
            trace.push(\`audit:\${ctx.className}.\${ctx.methodName}\`);
            return ctx.proceed();
          }
        }

        export const TransactionalBoundary = defineStereotype({
          scope: 'singleton',
          alternative: true,
          priority: 50,
          named: true,
          interceptors: [StereotypeAuditInterceptor]
        });

        export interface OrderPort {
          submit(id: string): string;
        }

        @Singleton()
        export class StandardOrderAdapter implements OrderPort {
          public submit(id: string): string {
            return \`std:\${id}\`;
          }
        }

        @TransactionalBoundary()
        export class AuditedOrderAdapter implements OrderPort {
          public submit(id: string): string {
            return \`tx:\${id}\`;
          }
        }

        @TransactionalBoundary()
        @Dependent()
        @Priority(5)
        export class OverriddenPrototypeHelper {
          public ping(): string {
            return 'pong';
          }
        }

        @Singleton()
        export class OrderFacade {
          public constructor(
            public readonly port: OrderPort,
            public readonly byDefaultName: Named<OrderPort, 'auditedOrderAdapter'>,
            public readonly helperA: OverriddenPrototypeHelper,
            public readonly helperB: OverriddenPrototypeHelper
          ) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          orderFacade: {
            port: { submit(id: string): string };
            byDefaultName: { submit(id: string): string };
            helperA: { ping(): string };
            helperB: { ping(): string };
          };
        };
      }>();

      const liveMod = (await import(`${ws.rootDir}/src/stereotypes.ts`)) as { trace: string[] };
      const container = mod.createAppContainer();

      expect(container.orderFacade.port.submit('42')).toBe('tx:42');
      expect(container.orderFacade.byDefaultName).toBe(container.orderFacade.port);
      expect(container.orderFacade.helperA).not.toBe(container.orderFacade.helperB);
      expect(container.orderFacade.helperA.ping()).toBe('pong');
      expect(liveMod.trace).toEqual(['audit:AuditedOrderAdapter.submit', 'audit:OverriddenPrototypeHelper.ping']);

      // Lazy stereotype with spread syntax in object literal
      const wsLazyStereo = createWorkspace();
      wsLazyStereo.writeFile(
        'src/lazy-stereotype.ts',
        `
        import { type AsyncProvider, defineStereotype, Singleton } from '@sateen/cdi';

        const baseOpts = {};
        export const LazyFeature = defineStereotype({
          ...baseOpts,
          scope: 'singleton',
          lazy: true
        });

        @LazyFeature()
        export class HeavyReportWorker {
          public render(): string { return 'lazy-stereo-ok'; }
        }

        @Singleton()
        export class ReportStarter {
          public constructor(public readonly worker: AsyncProvider<HeavyReportWorker>) {}
        }
      `
      );
      const { mod: lazyStereoMod } = await wsLazyStereo.generateAndImport<{
        createAppContainer: () => { reportStarter: { worker: () => Promise<{ render(): string }> } };
      }>();
      const rep = await lazyStereoMod.createAppContainer().reportStarter.worker();
      expect(rep.render()).toBe('lazy-stereo-ok');
    });

    it('throws CONFIGURATION_ERROR when multiple stereotypes declare conflicting default scopes without an explicit bean scope override', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/conflicting-stereotypes.ts',
        `
        import { defineStereotype } from '@sateen/cdi';

        export const SingletonRole = defineStereotype({ scope: 'singleton' });
        export const RequestRole = defineStereotype({ scope: 'request' });

        @SingletonRole()
        @RequestRole()
        export class ConflictingBean {}
      `
      );
      expect(() => ws.generate()).toThrow(/\[CONFIGURATION_ERROR\]/);
    });
  });
});
