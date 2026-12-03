/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Assisted,
  CdiDeploymentError,
  defineContract,
  defineScope,
  defineStartup,
  Lazy,
  MapKey,
  PostConstruct,
  PreDestroy,
  Priority,
  Produces,
  SessionScoped,
  Singleton,
  Startup,
  type StartupErrorHandler,
  type StartupPhaseContext,
  type StartupPhaseHandler,
  type StartupTask
} from '@sateen/cdi';
import type { CdiExtension, ResolvedStartupTask, SymbolId, ValidatedBeanGraph } from '@sateen/cdi/codegen';
import { TestDeployment } from '@sateen/test-harness';
import { describe, expect, it } from 'vitest';

const RouteTestScoped = defineScope('route', { parent: 'session' });

type TelemetryBatchSpec = {
  readonly batchSize: number;
  readonly endpoint?: string;
};

const TelemetryFlushStartup = defineStartup<TelemetryBatchSpec>('telemetry-flush', {
  defaults: { batchSize: 25, endpoint: 'https://telemetry.example.test' }
});

interface PaymentGateway {
  charge(orderId: string, cents: number): string;
}

const PaymentGatewayContract = defineContract<PaymentGateway>('PaymentGateway');

class OrderIndexedEvent {
  public constructor(public readonly orderId: string) {}
}

class PlainTaxRateTable {
  public rate(): number {
    return 0.08;
  }
}

class OrderReceipt {
  public constructor(
    public readonly orderId: Assisted<string>,
    public readonly tax: PlainTaxRateTable
  ) {}
}

/** @assistedFactory */
interface OrderReceiptFactory {
  create(orderId: Assisted<string>): OrderReceipt;
}

const OrderReceiptFactoryContract = defineContract<OrderReceiptFactory>('OrderReceiptFactory');

const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

@Singleton()
class LivePaymentGateway implements PaymentGateway {
  public readonly charges: string[] = [];
  public charge(orderId: string, cents: number): string {
    const receipt = `${orderId}:${cents}`;
    this.charges.push(receipt);
    return receipt;
  }
}

class UnannotatedOrderSeedJob {
  public static runLog: string[] = [];
  public initialized = false;
  public constructor(private readonly gateway: PaymentGateway) {
    UnannotatedOrderSeedJob.runLog.push('seed:constructed');
  }
  @PostConstruct()
  public async seedInitialOrders(): Promise<void> {
    await Promise.resolve();
    const receipt = this.gateway.charge('seed-order-1', 500);
    this.initialized = true;
    UnannotatedOrderSeedJob.runLog.push(`seed:postConstruct:${receipt}`);
  }
}

@Lazy()
class LazyCatalogWarmupRoot {
  public static runs = 0;
  @PostConstruct()
  public warmCatalog(): void {
    LazyCatalogWarmupRoot.runs += 1;
  }
}

@Singleton()
@Priority(100)
@Startup()
class HighPrioritySchemaMigrator {
  public static events: string[] = [];
  @PostConstruct()
  public async migrate(): Promise<void> {
    await Promise.resolve();
    HighPrioritySchemaMigrator.events.push('blocking:high:migrated');
  }
}

@Singleton()
@Priority(10)
@Lazy()
@Startup({ phase: 'blocking' })
class LowPriorityLazyConfigLoader {
  @PostConstruct()
  public async loadConfig(): Promise<void> {
    await Promise.resolve();
    HighPrioritySchemaMigrator.events.push('blocking:low:lazy-config');
  }
}

@Singleton()
@Lazy()
@Startup({ phase: 'background', delayMs: 5 })
class BackgroundTelemetryExporter {
  @PostConstruct()
  public exportBootMetrics(): void {
    HighPrioritySchemaMigrator.events.push('background:telemetry');
  }
}

@Singleton()
@Lazy()
@Startup({ phase: 'idle', timeoutMs: 120 })
class IdleSearchIndexWarmup {
  @PostConstruct()
  public warmSearchIndex(): void {
    HighPrioritySchemaMigrator.events.push('idle:search-index');
  }
}

@Singleton()
@Lazy()
@Startup({ onEvent: OrderIndexedEvent })
class EventDrivenAuditProjector {
  @PostConstruct()
  public activateProjector(): void {
    HighPrioritySchemaMigrator.events.push('event:audit-projector');
  }
}

@Singleton()
@Lazy()
@TelemetryFlushStartup({ batchSize: 50 })
class CustomPhaseBatchWorker {
  @PostConstruct()
  public flushBatch(): void {
    HighPrioritySchemaMigrator.events.push('custom:telemetry-flush');
  }
}

@Singleton()
@MapKey('telemetry-flush')
class TelemetryFlushPhaseHandler implements StartupPhaseHandler<TelemetryBatchSpec> {
  public static scheduledBatches: string[] = [];

  public async schedule(
    tasks: readonly StartupTask<TelemetryBatchSpec>[],
    context: StartupPhaseContext
  ): Promise<void> {
    for (const task of tasks) {
      if (context.signal.aborted) {
        return;
      }
      TelemetryFlushPhaseHandler.scheduledBatches.push(
        `${task.beanName}:${task.options.batchSize}:${task.options.endpoint}`
      );
      try {
        await task.activate();
      } catch (error) {
        context.reportError(task, error);
      }
    }
  }
}

@Singleton()
class RecordingStartupErrorCollector implements StartupErrorHandler {
  public readonly errors: string[] = [];
  public handleStartupError(error: unknown, task: StartupTask): void {
    this.errors.push(`${task.beanName}:${(error as Error).message}`);
  }
}

@Singleton()
@Lazy()
@Startup({ phase: 'background' })
class FailingBackgroundIndexer {
  @PostConstruct()
  public failWarmup(): never {
    throw new Error('Search cluster unavailable');
  }
}

@Singleton()
class StartupProducerModule {
  public static producedLog: string[] = [];
  /** @produces */
  public readonly defaultRegion = 'us-east';
  @Produces()
  @Singleton()
  @Startup({ phase: 'idle', eagerBundle: true })
  public buildWarmCacheSnapshot(): { readonly status: string } {
    StartupProducerModule.producedLog.push('producer:idle-cache');
    return { status: 'warm' };
  }
}

@SessionScoped()
@Startup()
class SessionCartWarmup {
  public static events: string[] = [];
  @PostConstruct()
  public initCart(): void {
    SessionCartWarmup.events.push('session:blocking:init');
  }
  @PreDestroy()
  public closeCart(): void {
    SessionCartWarmup.events.push('session:blocking:destroy');
  }
}

@RouteTestScoped()
@Lazy()
@Startup({ phase: 'idle', delayMs: 40 })
class RouteRecommendationWarmup {
  @PostConstruct()
  public warmRouteRecommendations(): void {
    SessionCartWarmup.events.push('route:idle:init');
  }
  @PreDestroy()
  public releaseRouteRecommendations(): void {
    SessionCartWarmup.events.push('route:idle:destroy');
  }
}

@Singleton()
class ImperativeRuntimeWarmup {
  public static activated = 0;
  @PostConstruct()
  public warm(): void {
    ImperativeRuntimeWarmup.activated += 1;
  }
}
const applyImperativeStartup = Startup({ phase: 'custom-duck-phase', eagerBundle: true });
applyImperativeStartup(ImperativeRuntimeWarmup);

@Singleton()
@MapKey('custom-duck-phase')
class DuckTypedPhaseScheduler {
  public async schedule(tasks: readonly StartupTask[]): Promise<void> {
    for (const task of tasks) {
      await task.activate();
    }
  }
}

@Singleton()
class DuckTypedStartupErrorRecorder {
  public readonly recorded: string[] = [];
  public handleStartupError(error: unknown, task: StartupTask): void {
    this.recorded.push(`duck:${task.beanName}:${(error as Error).message}`);
  }
}

class UnannotatedInvalidStartupTarget {}
const applyInvalidDependentStartup = Startup({ eagerBundle: true });
applyInvalidDependentStartup(UnannotatedInvalidStartupTarget);

@Singleton()
class GraphSynthesizedSyncTarget {
  public static runs = 0;
  @PostConstruct()
  public onBoot(): void {
    GraphSynthesizedSyncTarget.runs += 1;
  }
}

@Singleton()
@Lazy()
class GraphSynthesizedLazyTarget {
  public static runs = 0;
  @PostConstruct()
  public onIdle(): void {
    GraphSynthesizedLazyTarget.runs += 1;
  }
}

@Singleton()
@Lazy()
class GraphSynthesizedLazyPhaseHandler implements StartupPhaseHandler<{ readonly retries: number }> {
  public static seenRetries: number[] = [];
  public async schedule(tasks: readonly StartupTask<{ readonly retries: number }>[]): Promise<void> {
    for (const task of tasks) {
      GraphSynthesizedLazyPhaseHandler.seenRetries.push(task.options.retries);
      await task.activate();
    }
  }
}

@Singleton()
@Lazy()
class GraphSynthesizedLazyErrorHandler implements StartupErrorHandler {
  public static handled: string[] = [];
  public handleStartupError(error: unknown, task: StartupTask): void {
    GraphSynthesizedLazyErrorHandler.handled.push(`${task.beanName}:${(error as Error).message}`);
  }
}

@Singleton()
@Lazy()
class GraphSynthesizedFailingLazyTarget {
  @PostConstruct()
  public fail(): never {
    throw new Error('Synthesized lazy failure');
  }
}

describe('TestDeployment .addRoots(), startupMode policies, and deterministic runStartupTasks() orchestration', () => {
  describe('.addRoots(...) eager root instantiation across dependent classes, contracts, and @Lazy beans', () => {
    it('instantiates unannotated dependent roots, CdiContract roots, and @Lazy roots during .boot() after blocking @Startup tasks', async () => {
      UnannotatedOrderSeedJob.runLog = [];
      LazyCatalogWarmupRoot.runs = 0;
      HighPrioritySchemaMigrator.events = [];

      await using deployment = await TestDeployment.create({ warnUnusedBindings: false })
        .addRoots(
          UnannotatedOrderSeedJob,
          UnannotatedOrderSeedJob,
          PaymentGatewayContract,
          OrderReceiptFactoryContract,
          LazyCatalogWarmupRoot
        )
        .addClasses(LivePaymentGateway, PlainTaxRateTable, OrderReceipt, HighPrioritySchemaMigrator)
        .allowUnusedBindings()
        .boot();

      expect(HighPrioritySchemaMigrator.events).toEqual(['blocking:high:migrated']);
      expect(UnannotatedOrderSeedJob.runLog).toEqual(['seed:constructed', 'seed:postConstruct:seed-order-1:500']);
      expect(LazyCatalogWarmupRoot.runs).toBe(1);
      expect(deployment.get(OrderReceiptFactoryContract).create('ord-10').tax.rate()).toBe(0.08);
      expect(deployment.get(LivePaymentGateway).charges).toEqual(['seed-order-1:500']);
      await deployment.runStartupTasks();
    });

    it('runs .addRoots() cleanly on deployments with zero @Startup beans and flushes runStartupTasks() no-ops', async () => {
      UnannotatedOrderSeedJob.runLog = [];
      await using deployment = await TestDeployment.create()
        .addRoots(UnannotatedOrderSeedJob)
        .addClasses(LivePaymentGateway)
        .boot();
      expect(UnannotatedOrderSeedJob.runLog).toEqual(['seed:constructed', 'seed:postConstruct:seed-order-1:500']);
      await deployment.runStartupTasks();
    });
  });

  describe('startupMode ("blocking" default, "all", "none") and runStartupTasks(filter)', () => {
    it('defaults to startupMode: "blocking" so blocking sync/@Lazy tasks finish on boot while deferred phases wait for runStartupTasks()', async () => {
      HighPrioritySchemaMigrator.events = [];
      TelemetryFlushPhaseHandler.scheduledBatches = [];
      StartupProducerModule.producedLog = [];

      await using deployment = await TestDeployment.create()
        .addClasses(
          LowPriorityLazyConfigLoader,
          HighPrioritySchemaMigrator,
          BackgroundTelemetryExporter,
          IdleSearchIndexWarmup,
          EventDrivenAuditProjector,
          CustomPhaseBatchWorker,
          TelemetryFlushPhaseHandler,
          StartupProducerModule
        )
        .boot();

      expect(HighPrioritySchemaMigrator.events).toEqual(['blocking:high:migrated', 'blocking:low:lazy-config']);
      expect(StartupProducerModule.producedLog).toEqual([]);

      deployment.fireEvent('OrderIndexedEvent', new OrderIndexedEvent('ord-77'));
      await pause(5);
      expect(HighPrioritySchemaMigrator.events).toEqual([
        'blocking:high:migrated',
        'blocking:low:lazy-config',
        'event:audit-projector'
      ]);

      await deployment.runStartupTasks({ phase: 'idle' });
      expect(HighPrioritySchemaMigrator.events).toContain('idle:search-index');
      expect(StartupProducerModule.producedLog).toEqual(['producer:idle-cache']);

      await deployment.runStartupTasks({ phase: 'telemetry-flush' });
      expect(TelemetryFlushPhaseHandler.scheduledBatches).toEqual([
        'CustomPhaseBatchWorker:50:https://telemetry.example.test'
      ]);
      expect(HighPrioritySchemaMigrator.events).toContain('custom:telemetry-flush');

      await deployment.runStartupTasks({ beanName: 'BackgroundTelemetryExporter' });
      expect(HighPrioritySchemaMigrator.events).toContain('background:telemetry');
    });

    it('supports startupMode: "none" for cold boot and startupMode: "all" with StartupErrorHandler routing', async () => {
      HighPrioritySchemaMigrator.events = [];

      await using coldDeployment = await TestDeployment.create({ startupMode: 'blocking' })
        .withStartupMode('none')
        .addClasses(HighPrioritySchemaMigrator, IdleSearchIndexWarmup, EventDrivenAuditProjector)
        .boot();

      expect(HighPrioritySchemaMigrator.events).toEqual([]);
      await coldDeployment.runStartupTasks({ phase: 'blocking' });
      expect(HighPrioritySchemaMigrator.events).toEqual(['blocking:high:migrated']);
      await coldDeployment.runStartupTasks({ beanName: 'EventDrivenAuditProjector' });
      expect(HighPrioritySchemaMigrator.events).toEqual(['blocking:high:migrated', 'event:audit-projector']);

      HighPrioritySchemaMigrator.events = [];
      await using fullDeployment = await TestDeployment.create({ startupMode: 'all' })
        .addClasses(
          HighPrioritySchemaMigrator,
          BackgroundTelemetryExporter,
          IdleSearchIndexWarmup,
          FailingBackgroundIndexer,
          RecordingStartupErrorCollector
        )
        .boot();

      await pause(25);
      expect(HighPrioritySchemaMigrator.events).toContain('blocking:high:migrated');
      expect(HighPrioritySchemaMigrator.events).toContain('background:telemetry');
      expect(HighPrioritySchemaMigrator.events).toContain('idle:search-index');
      expect(fullDeployment.get(RecordingStartupErrorCollector).errors).toEqual([
        'FailingBackgroundIndexer:Search cluster unavailable'
      ]);
    });
  });

  describe('child contextual scope @Startup() orchestration and imperative/graph startup descriptors', () => {
    it('activates session and route @Startup tasks across beginScope() and runScope() and cancels pending tasks on child dispose()', async () => {
      SessionCartWarmup.events = [];

      await using deployment = await TestDeployment.create()
        .addClasses(SessionCartWarmup, RouteRecommendationWarmup)
        .boot();

      expect(SessionCartWarmup.events).toEqual([]);

      await deployment.runScope('session', async session => {
        expect(SessionCartWarmup.events).toEqual(['session:blocking:init']);
        const route = session.beginScope('route');
        await route.runStartupTasks({ phase: 'idle' });
        expect(SessionCartWarmup.events).toEqual(['session:blocking:init', 'route:idle:init']);
        await route.dispose();
        expect(SessionCartWarmup.events).toEqual(['session:blocking:init', 'route:idle:init', 'route:idle:destroy']);
      });

      expect(SessionCartWarmup.events).toEqual([
        'session:blocking:init',
        'route:idle:init',
        'route:idle:destroy',
        'session:blocking:destroy'
      ]);

      SessionCartWarmup.events = [];
      await using autoDeployment = await TestDeployment.create({ startupMode: 'all' })
        .addClasses(SessionCartWarmup, RouteRecommendationWarmup)
        .boot();

      const session = autoDeployment.beginScope('session');
      const shortLivedRoute = session.beginScope('route');
      await shortLivedRoute.dispose();
      await pause(55);
      expect(SessionCartWarmup.events).toEqual(['session:blocking:init']);
      await session.dispose();
    });

    it('supports imperative runtime Startup metadata, duck-typed handlers, @Dependent rejection, and ValidatedBeanGraph startup descriptors', async () => {
      ImperativeRuntimeWarmup.activated = 0;

      const stripGraphStartupExt: CdiExtension = {
        name: 'test:strip-graph-startup',
        validation(ctx) {
          const mutableGraph = ctx.graph as { startupTasks?: unknown; startupPhaseHandlers?: unknown };
          mutableGraph.startupTasks = undefined;
          mutableGraph.startupPhaseHandlers = undefined;
        }
      };

      await using imperativeDeployment = await TestDeployment.create({ startupMode: 'all' })
        .addClasses(
          ImperativeRuntimeWarmup,
          StartupProducerModule,
          DuckTypedPhaseScheduler,
          FailingBackgroundIndexer,
          DuckTypedStartupErrorRecorder
        )
        .addExtensions(stripGraphStartupExt)
        .boot();

      await pause(15);
      expect(ImperativeRuntimeWarmup.activated).toBe(1);
      expect(imperativeDeployment.get(DuckTypedStartupErrorRecorder).recorded).toEqual([
        'duck:FailingBackgroundIndexer:Search cluster unavailable'
      ]);

      await expect(TestDeployment.create().addClasses(UnannotatedInvalidStartupTarget).boot()).rejects.toThrowError(
        CdiDeploymentError
      );
      const unlocatedCtor = { SyntheticUnlocatedBean: class {} }.SyntheticUnlocatedBean;
      expect(() => TestDeployment.create().addClasses(unlocatedCtor).validate()).toThrowError(CdiDeploymentError);
      GraphSynthesizedSyncTarget.runs = 0;
      GraphSynthesizedLazyTarget.runs = 0;
      GraphSynthesizedLazyPhaseHandler.seenRetries = [];
      GraphSynthesizedLazyErrorHandler.handled = [];
      const findId = (g: ValidatedBeanGraph, cls: string): SymbolId =>
        ([...g.beans.entries()].find(([, b]) => b.className === cls) as [SymbolId, unknown])[0];
      const attachGraphStartupExtension: CdiExtension = {
        name: 'test:attach-graph-startup',
        validation(ctx) {
          const graph = ctx.graph as ValidatedBeanGraph & {
            startupTasks?: readonly ResolvedStartupTask[];
            startupPhaseHandlers?: ReadonlyMap<string, SymbolId>;
            startupErrorHandlerBeanId?: SymbolId;
          };
          graph.startupTasks = [
            {
              beanId: findId(graph, 'GraphSynthesizedSyncTarget'),
              beanName: 'GraphSynthesizedSyncTarget',
              scope: 'singleton',
              phase: 'blocking',
              priority: 50,
              lazy: false,
              asyncOnly: false
            },
            {
              beanId: findId(graph, 'GraphSynthesizedLazyTarget'),
              beanName: 'GraphSynthesizedLazyTarget',
              scope: 'singleton',
              phase: 'synth-phase',
              priority: 20,
              lazy: true,
              asyncOnly: true,
              delayMs: 2,
              timeoutMs: 80,
              optionsLiteralJson: '{"retries":3}'
            },
            {
              beanId: findId(graph, 'GraphSynthesizedFailingLazyTarget'),
              beanName: 'GraphSynthesizedFailingLazyTarget',
              scope: 'singleton',
              phase: 'background',
              priority: 10,
              lazy: true,
              asyncOnly: true,
              onEventChannelKey: 'OrderIndexedEvent'
            }
          ];
          graph.startupPhaseHandlers = new Map([['synth-phase', findId(graph, 'GraphSynthesizedLazyPhaseHandler')]]);
          graph.startupErrorHandlerBeanId = findId(graph, 'GraphSynthesizedLazyErrorHandler');
        }
      };

      await using graphDeployment = await TestDeployment.create({ startupMode: 'all' })
        .addClasses(
          GraphSynthesizedSyncTarget,
          GraphSynthesizedLazyTarget,
          GraphSynthesizedLazyPhaseHandler,
          GraphSynthesizedLazyErrorHandler,
          GraphSynthesizedFailingLazyTarget
        )
        .addExtensions(attachGraphStartupExtension)
        .boot();

      await pause(20);
      expect(GraphSynthesizedSyncTarget.runs).toBe(1);
      expect(GraphSynthesizedLazyPhaseHandler.seenRetries).toEqual([3]);
      expect(GraphSynthesizedLazyTarget.runs).toBe(1);

      await graphDeployment.fireEventAsync('OrderIndexedEvent', new OrderIndexedEvent('ord-99'));
      await pause(10);
      expect(GraphSynthesizedLazyErrorHandler.handled).toEqual([
        'GraphSynthesizedFailingLazyTarget:Synthesized lazy failure'
      ]);
    });
  });
});
