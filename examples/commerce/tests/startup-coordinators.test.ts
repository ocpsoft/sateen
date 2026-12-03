/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type BeanScope,
  defineScope,
  defineStartup,
  type EventEmitter,
  Lazy,
  MapKey,
  PostConstruct,
  PreDestroy,
  Priority,
  Singleton,
  Startup,
  type StartupErrorHandler,
  type StartupPhaseContext,
  type StartupPhaseHandler,
  type StartupTask
} from '@sateen/cdi';
import { CdiBuilder } from '@sateen/cdi/builder';
import { TestDeployment } from '@sateen/test-harness';
import { describe, expect, it } from 'vitest';

/**
 * Custom startup options contract enforced at decorator call sites via {@link defineStartup}.
 */
type BudgetedWarmupSpec = {
  /**
   * Allowed execution budget in milliseconds before the custom coordinator records a timeout warning.
   */
  readonly budgetMs: number;

  /**
   * Optional flag marking whether failure should abort remaining tasks or delegate to {@link StartupErrorHandler}.
   */
  readonly critical?: boolean;
};

/**
 * Custom typed startup decorator routed to the `@MapKey('budgeted')` {@link StartupPhaseHandler}.
 */
const BudgetedWarmup = defineStartup<BudgetedWarmupSpec>('budgeted', {
  defaults: { critical: false }
});

/**
 * Custom contextual user session scope showcasing scope-bound `@Startup()` activation and disposal.
 */
const CustomerSessionScoped = defineScope('session');

/**
 * Event fired when a new catalog batch finishes indexing, waking event-driven `@Startup({ onEvent })` beans.
 */
class CatalogIndexedEvent {
  public constructor(public readonly batchId: string) {}
}

describe('Extensible @Startup() Lifecycle and Custom Startup Coordinators', () => {
  describe('built-in phases (blocking, background, idle, onEvent) and @Priority ordering', () => {
    it('executes blocking tasks in @Priority order on boot while deferring @Lazy background, idle, and event tasks', async () => {
      const timeline: string[] = [];

      @Singleton()
      class OrderEventPublisher {
        public constructor(public readonly catalogIndexed: EventEmitter<CatalogIndexedEvent>) {}
      }

      @Singleton()
      @Priority(100)
      @Startup()
      class SchemaHealthCheckStartup {
        @PostConstruct()
        public async verifySchema(): Promise<void> {
          await Promise.resolve();
          timeline.push('blocking:high:schema');
        }
      }

      @Singleton()
      @Priority(10)
      @Lazy()
      @Startup({ phase: 'blocking' })
      class FeatureFlagsLoaderStartup {
        @PostConstruct()
        public async loadFlags(): Promise<void> {
          await Promise.resolve();
          timeline.push('blocking:low:flags');
        }
      }

      @Singleton()
      @Lazy()
      @Startup({ phase: 'background', delayMs: 5 })
      class TelemetryExporterWarmup {
        @PostConstruct()
        public connect(): void {
          timeline.push('background:telemetry');
        }
      }

      @Singleton()
      @Lazy()
      @Startup({ phase: 'idle', timeoutMs: 100 })
      class CatalogSearchIndexWarmup {
        @PostConstruct()
        public warmIndex(): void {
          timeline.push('idle:search-index');
        }
      }

      @Singleton()
      @Lazy()
      @Startup({ onEvent: CatalogIndexedEvent })
      class SearchCacheRebuilder {
        @PostConstruct()
        public rebuildCache(): void {
          timeline.push('event:cache-rebuilder');
        }
      }

      // TestDeployment defaults to startupMode: 'blocking' so background/idle timers remain deterministic in tests
      await using deployment = await TestDeployment.create()
        .addClasses(
          OrderEventPublisher,
          SchemaHealthCheckStartup,
          FeatureFlagsLoaderStartup,
          TelemetryExporterWarmup,
          CatalogSearchIndexWarmup,
          SearchCacheRebuilder
        )
        .boot();

      expect(timeline).toEqual(['blocking:high:schema', 'blocking:low:flags']);

      // Firing CatalogIndexedEvent wakes the @Lazy() @Startup({ onEvent }) bean on demand
      await deployment.get(OrderEventPublisher).catalogIndexed.fireAsync(new CatalogIndexedEvent('batch-42'));
      expect(timeline).toContain('event:cache-rebuilder');
      expect(timeline).not.toContain('background:telemetry');
      expect(timeline).not.toContain('idle:search-index');

      // Deterministically flush deferred phases on demand without fake timers
      await deployment.runStartupTasks({ phase: 'background' });
      expect(timeline).toContain('background:telemetry');
      expect(timeline).not.toContain('idle:search-index');

      await deployment.runStartupTasks({ phase: 'idle' });
      expect(timeline).toContain('idle:search-index');
    });

    it('dispatches all built-in startup phases automatically when booted with startupMode: "all"', async () => {
      const executed: string[] = [];

      @Singleton()
      @Startup()
      class CoreConfigWarmup {
        @PostConstruct()
        public init(): void {
          executed.push('blocking:config');
        }
      }

      @Singleton()
      @Lazy()
      @Startup({ phase: 'background', delayMs: 2 })
      class MetricsFlushWarmup {
        @PostConstruct()
        public init(): void {
          executed.push('background:metrics');
        }
      }

      await using deployment = await TestDeployment.create({ startupMode: 'all' })
        .addClasses(CoreConfigWarmup, MetricsFlushWarmup)
        .boot();

      expect(executed[0]).toBe('blocking:config');
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(executed).toEqual(['blocking:config', 'background:metrics']);
      expect(deployment.graph.startupTasks?.map(task => task.beanName)).toEqual([
        'CoreConfigWarmup',
        'MetricsFlushWarmup'
      ]);
    });
  });

  describe('custom startup coordinators (defineStartup, StartupPhaseHandler, and StartupErrorHandler)', () => {
    it('routes @BudgetedWarmup tasks through a @MapKey StartupPhaseHandler and isolates non-critical failures', async () => {
      const log: string[] = [];
      const capturedErrors: string[] = [];

      @Singleton()
      class WarmupMetricsCollector {
        public record(entry: string): void {
          log.push(entry);
        }
      }

      @Singleton()
      @MapKey('budgeted')
      class BudgetedWarmupCoordinator implements StartupPhaseHandler<BudgetedWarmupSpec> {
        public constructor(private readonly metrics: WarmupMetricsCollector) {}

        public async schedule(
          tasks: readonly StartupTask<BudgetedWarmupSpec>[],
          context: StartupPhaseContext
        ): Promise<void> {
          for (const task of tasks) {
            if (context.signal.aborted) {
              return;
            }
            this.metrics.record(
              `schedule:${task.beanName}:budget=${task.options.budgetMs}:critical=${String(task.options.critical)}`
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
      class AuditStartupErrorHandler implements StartupErrorHandler {
        public handleStartupError(error: unknown, task: StartupTask): void {
          capturedErrors.push(`${task.beanName}:${error instanceof Error ? error.message : String(error)}`);
        }
      }

      @Singleton()
      @Lazy()
      @Priority(50)
      @BudgetedWarmup({ budgetMs: 120, critical: true })
      class InvoiceTemplatePrecompiler {
        @PostConstruct()
        public compile(): void {
          log.push('activated:InvoiceTemplatePrecompiler');
        }
      }

      @Singleton()
      @Lazy()
      @Priority(10)
      @BudgetedWarmup({ budgetMs: 30 })
      class OptionalPromoBannerPrefetch {
        @PostConstruct()
        public prefetch(): void {
          throw new Error('Promo CDN unreachable');
        }
      }

      await using deployment = await TestDeployment.create({ startupMode: 'all' })
        .addClasses(
          WarmupMetricsCollector,
          BudgetedWarmupCoordinator,
          AuditStartupErrorHandler,
          InvoiceTemplatePrecompiler,
          OptionalPromoBannerPrefetch
        )
        .boot();

      expect(deployment.graph.startupPhaseHandlers?.has('budgeted')).toBe(true);
      // In startupMode: 'all', custom phase tasks run non-blockingly and context.reportError delegates to StartupErrorHandler
      await new Promise(resolve => setTimeout(resolve, 25));

      expect(log).toEqual([
        'schedule:InvoiceTemplatePrecompiler:budget=120:critical=true',
        'activated:InvoiceTemplatePrecompiler',
        'schedule:OptionalPromoBannerPrefetch:budget=30:critical=false'
      ]);
      expect(capturedErrors).toEqual(['OptionalPromoBannerPrefetch:Promo CDN unreachable']);
    });

    it('surfaces reported errors when custom startup phases are triggered explicitly via runStartupTasks()', async () => {
      const steps: string[] = [];

      @Singleton()
      @MapKey('budgeted')
      class ExplicitBudgetedCoordinator implements StartupPhaseHandler<BudgetedWarmupSpec> {
        public async schedule(
          tasks: readonly StartupTask<BudgetedWarmupSpec>[],
          context: StartupPhaseContext
        ): Promise<void> {
          for (const task of tasks) {
            steps.push(`run:${task.beanName}:${task.options.budgetMs}`);
            try {
              await task.activate();
            } catch (error) {
              context.reportError(task, error);
            }
          }
        }
      }

      @Singleton()
      @Lazy()
      @BudgetedWarmup({ budgetMs: 60, critical: true })
      class CriticalSearchWarmup {
        @PostConstruct()
        public warm(): void {
          throw new Error('Search cluster offline');
        }
      }

      await using deployment = await TestDeployment.create()
        .addClasses(ExplicitBudgetedCoordinator, CriticalSearchWarmup)
        .boot();

      expect(steps).toEqual([]);
      await expect(deployment.runStartupTasks({ phase: 'budgeted' })).rejects.toThrow('Search cluster offline');
      expect(steps).toEqual(['run:CriticalSearchWarmup:60']);
    });

    it('runs custom StartupPhaseHandler inside zero-codegen CdiBuilder', async () => {
      const builderLog: string[] = [];
      const CustomStage = defineStartup<{ readonly queue: string }>('custom-stage');

      @Singleton()
      @MapKey('custom-stage')
      class CustomStageCoordinator implements StartupPhaseHandler<{ readonly queue: string }> {
        public async schedule(tasks: readonly StartupTask<{ readonly queue: string }>[]): Promise<void> {
          for (const task of tasks) {
            builderLog.push(`coordinator:${task.options.queue}:${task.beanName}`);
            await task.activate();
          }
        }
      }

      @Singleton()
      @Lazy()
      @CustomStage({ queue: 'orders' })
      class OrderProjectionWarmup {
        @PostConstruct()
        public init(): void {
          builderLog.push('bean:OrderProjectionWarmup');
        }
      }

      await using scope = await CdiBuilder.create()
        .bindClass(CustomStageCoordinator)
        .bindClass(OrderProjectionWarmup)
        .boot({ startupMode: 'all' });

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(builderLog).toEqual(['coordinator:orders:OrderProjectionWarmup', 'bean:OrderProjectionWarmup']);
      expect(scope.scope.hasScope('singleton')).toBe(true);
    });
  });

  describe('scope-bound @Startup() and imperative .addRoots() test fixtures', () => {
    it('activates @SessionScoped @Startup() beans per child session and disposes them cleanly on scope exit', async () => {
      const sessionEvents: string[] = [];
      let nextSessionNumber = 0;

      @CustomerSessionScoped()
      @Startup()
      class SessionCartInitializer {
        private readonly sessionTag: string;

        public constructor() {
          nextSessionNumber += 1;
          this.sessionTag = `session-${nextSessionNumber}`;
        }

        @PostConstruct()
        public hydrateCart(): void {
          sessionEvents.push(`open:${this.sessionTag}`);
        }

        @PreDestroy()
        public flushCart(): void {
          sessionEvents.push(`close:${this.sessionTag}`);
        }
      }

      @Singleton()
      @Lazy()
      @Startup({ phase: 'idle', delayMs: 5 })
      class RootTelemetryWarmup {
        @PostConstruct()
        public init(): void {
          sessionEvents.push('root:telemetry');
        }
      }

      class ImperativeStartupRegistrar {
        public static registeredCount = 0;

        public constructor() {
          ImperativeStartupRegistrar.registeredCount += 1;
        }
      }

      await using deployment = await TestDeployment.create()
        .addClasses(SessionCartInitializer, RootTelemetryWarmup)
        .addRoots(ImperativeStartupRegistrar)
        .boot();

      // Imperative .addRoots() instantiates immediately even without decorators or consumers
      expect(ImperativeStartupRegistrar.registeredCount).toBe(1);
      expect(sessionEvents).toEqual([]);

      await using firstSession = deployment.beginScope('session');
      expect(firstSession.get(SessionCartInitializer)).toBeInstanceOf(SessionCartInitializer);
      expect(sessionEvents).toEqual(['open:session-1']);

      await firstSession.dispose();
      expect(sessionEvents).toEqual(['open:session-1', 'close:session-1']);

      await deployment.runScope('session' satisfies BeanScope, secondSession => {
        expect(secondSession.get(SessionCartInitializer)).toBeInstanceOf(SessionCartInitializer);
      });
      expect(sessionEvents).toEqual(['open:session-1', 'close:session-1', 'open:session-2', 'close:session-2']);

      await deployment.runStartupTasks({ phase: 'idle' });
      expect(sessionEvents).toEqual([
        'open:session-1',
        'close:session-1',
        'open:session-2',
        'close:session-2',
        'root:telemetry'
      ]);
    });
  });
});
