/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import {
  CdiDeploymentError,
  type ContainerScope,
  createContainerScope,
  createLiteContainerScope,
  createStartupCoordinator,
  Dependent,
  defineContract,
  defineStartup,
  getBeanMetadata,
  Lazy,
  MapKey,
  PostConstruct,
  Priority,
  Produces,
  runScopeStartupTasks,
  SessionScoped,
  Singleton,
  Startup,
  type StartupErrorHandler,
  type StartupPhaseContext,
  type StartupPhaseHandler,
  type StartupRegistrationDescriptor,
  type StartupTask
} from '@sateen/cdi';
import { CdiBuilder } from '@sateen/cdi/builder';
import esbuild from 'esbuild';
import { describe, expect, it } from 'vitest';

type DeferredGate = { readonly promise: Promise<void>; release(): void };
type TelemetryBatchSpec = { readonly batchSize: number; readonly compression?: string };
type SearchWarmupSpec = { readonly shardCount: number };

function createGate(): DeferredGate {
  let releaseFn: () => void = () => undefined;
  const promise = new Promise<void>(resolve => {
    releaseFn = resolve;
  });
  return { promise, release: () => releaseFn() };
}

function task(
  beanName: string,
  phase: string,
  activate: (scope: ContainerScope<object, object>) => Promise<unknown> | unknown,
  overrides?: Partial<StartupRegistrationDescriptor>
): StartupRegistrationDescriptor {
  return { beanName, scopeName: 'singleton', phase, priority: 0, lazy: true, activate, ...overrides };
}

const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const failWith = (message: string) => (): never => {
  throw new Error(message);
};
const EV = 'OrderIndexedEvent';

class OrderIndexedEvent {
  public constructor(public readonly orderId: string) {}
}

describe('Startup Coordinator Runtime, @Startup Decorators, and ContainerScope Async Concurrency', () => {
  describe('ContainerScope per-activation @PostConstruct isolation and post-dispose rollback', () => {
    it('isolates concurrent getOrCreateAsync @PostConstruct chains and rolls back mid-flight disposables on dispose()', async () => {
      for (const makeScope of [() => createContainerScope(), () => createLiteContainerScope()]) {
        const scope = makeScope();
        const timeline: string[] = [];
        const gateA = createGate();
        const gateB = createGate();
        const loadSearchWarmup = scope.getOrCreateAsync('SearchIndexWarmup', async current => {
          expect(current.scopeName).toBe('singleton');
          const cfg = current.getOrCreate('SharedSearchConfig', inner => {
            inner.registerInit(() => void timeline.push('config:init'));
            inner.registerDisposable(() => void timeline.push('config:destroy'));
            return { indexName: 'orders' };
          });
          await gateA.promise;
          current.registerInit(async () => {
            await Promise.resolve();
            timeline.push(`search:init:${cfg.indexName}`);
          });
          current.registerDisposable(() => void timeline.push('search:destroy'));
          return { ready: true };
        });
        const deduplicated = scope.getOrCreateAsync('SearchIndexWarmup', async () => ({ ready: false }));
        const loadBrokenExporter = scope.getOrCreateAsync('TelemetryExporter', async current => {
          current.registerInit(async () => {
            timeline.push('telemetry:init:throwing');
            throw new Error('Telemetry endpoint unreachable');
          });
          await gateB.promise;
          return { connected: true };
        });
        gateA.release();
        const [first, second] = await Promise.all([loadSearchWarmup, deduplicated]);
        expect(first).toEqual({ ready: true });
        expect(second).toBe(first);
        expect(timeline).toEqual(['config:init', 'search:init:orders']);
        gateB.release();
        await expect(loadBrokenExporter).rejects.toThrow('Telemetry endpoint unreachable');
        expect(scope.hasInstance('TelemetryExporter')).toBe(false);
        await scope.dispose();
        expect(timeline.slice(-2)).toEqual(['search:destroy', 'config:destroy']);

        const buildRaceScope = makeScope();
        const buildCleanup: string[] = [];
        const buildGate = createGate();
        const inFlightBuild = buildRaceScope.getOrCreateAsync('PaymentGateway', async current => {
          current.registerDisposable(async () => void buildCleanup.push('gateway:first'));
          await buildGate.promise;
          current.registerDisposable(() => void buildCleanup.push('gateway:second'));
          current.registerInit(() => void buildCleanup.push('gateway:init-skipped'));
          return { active: true };
        });
        await buildRaceScope.dispose();
        await buildRaceScope.dispose();
        buildGate.release();
        await expect(inFlightBuild).rejects.toMatchObject({ code: 'UNKNOWN_SCOPE' });
        expect(buildRaceScope.hasInstance('PaymentGateway')).toBe(false);
        expect(buildCleanup).toEqual(['gateway:second', 'gateway:first']);
        const lateLoad = buildRaceScope.getOrCreateAsync('LateBean', async () => ({ ok: true }));
        await expect(lateLoad).rejects.toMatchObject({ code: 'UNKNOWN_SCOPE' });

        const initRaceScope = makeScope();
        const initCleanup: string[] = [];
        const initEntered = createGate();
        const initGate = createGate();
        const inFlightInit = initRaceScope.getOrCreateAsync('OrderProcessor', async current => {
          current.registerDisposable(() => void initCleanup.push('processor:destroy'));
          current.registerInit(async () => {
            initEntered.release();
            await initGate.promise;
          });
          current.registerInit(() => void initCleanup.push('processor:second-skipped'));
          return { id: 'proc-1' };
        });
        await initEntered.promise;
        const disposePromise = initRaceScope.dispose();
        initGate.release();
        await expect(inFlightInit).rejects.toMatchObject({ code: 'UNKNOWN_SCOPE' });
        await disposePromise;
        expect(initCleanup).toEqual(['processor:destroy']);

        const throwRaceScope = makeScope();
        const cleaned: string[] = [];
        const throwGate = createGate();
        const failingLoad = throwRaceScope.getOrCreateAsync('InvoiceArchive', async current => {
          await throwGate.promise;
          current.registerDisposable(() => void cleaned.push('archive:rollback'));
          throw new Error('Socket closed mid-load');
        });
        await throwRaceScope.dispose();
        throwGate.release();
        await expect(failingLoad).rejects.toThrow('Socket closed mid-load');
        expect(cleaned).toEqual(['archive:rollback']);
      }
    });

    it('exposes lazy abortSignal and hierarchical onChildScopeCreated hooks across scopes', async () => {
      const rootScope = createContainerScope();
      const observedChildren: string[] = [];
      const unsubscribeRoot = rootScope.onChildScopeCreated(child => void observedChildren.push(child.scopeName));
      expect(rootScope.abortSignal.aborted).toBe(false);
      expect(rootScope.abortSignal).toBe(rootScope.abortSignal);
      const sessionScope = rootScope.createChildScope('session');
      let delegatedSignal: AbortSignal | undefined;
      sessionScope.getOrCreate(
        'RootAuditLogger',
        current => {
          delegatedSignal = current.abortSignal;
          current.onChildScopeCreated(grandChild => void observedChildren.push(grandChild.scopeName))();
          return { ready: true };
        },
        'singleton'
      );
      expect(delegatedSignal).toBe(rootScope.abortSignal);
      const routeScope = sessionScope.createChildScope('route');
      expect(observedChildren).toEqual(['session', 'route']);
      unsubscribeRoot();
      sessionScope.createChildScope('component');
      expect(observedChildren).toEqual(['session', 'route']);
      await routeScope.dispose();
      expect(routeScope.abortSignal.aborted).toBe(true);

      for (const make of [createContainerScope, createLiteContainerScope]) {
        const preDisposed = make();
        await preDisposed.dispose();
        expect(preDisposed.abortSignal.aborted).toBe(true);
      }
      const liteScope = createLiteContainerScope();
      liteScope.onChildScopeCreated(() => undefined)();
      expect(liteScope.abortSignal.aborted).toBe(false);
      expect(liteScope.abortSignal).toBe(liteScope.abortSignal);
      await liteScope.dispose();
      expect(liteScope.abortSignal.aborted).toBe(true);
    });
  });

  describe('ScopedStartupCoordinator phases, concurrency caps, idle scheduling, events, and child scopes', () => {
    it('orders tasks by priority then registration order and enforces background concurrency, idle scheduling, and abortable delays', async () => {
      const scope = createContainerScope();
      const events: string[] = [];
      let activeBg = 0;
      let peakBg = 0;
      const bgGates = [createGate(), createGate(), createGate()];
      const buildLow = (s: ContainerScope<object, object>) =>
        s.getOrCreate('LowBlocking', inner => {
          inner.registerInit(async () => void events.push('b:low:init'));
          events.push('b:low:ctor');
          return {};
        });

      await createStartupCoordinator({
        maxBackgroundConcurrency: 2,
        tasks: [
          task('LowBlocking', 'blocking', buildLow, { priority: 10, lazy: false }),
          task('HighBlocking', 'blocking', () => void events.push('b:high'), { priority: 50, lazy: false }),
          task('TieBlocking', 'blocking', () => void events.push('b:tie'), { priority: 50, lazy: false }),
          ...[0, 1, 2].map(idx =>
            task(
              `BgWorker${idx}`,
              'background',
              async () => {
                activeBg += 1;
                peakBg = Math.max(peakBg, activeBg);
                events.push(`bg:${idx}`);
                await bgGates[idx].promise;
                activeBg -= 1;
              },
              { priority: 100 - idx, ...(idx === 2 ? { delayMs: 5 } : {}) }
            )
          ),
          task('CancelledDelay', 'background', () => void events.push('bg:cancel'), { delayMs: 60_000 })
        ]
      }).attachToScope(scope);

      expect(events).toEqual(['b:high', 'b:tie', 'b:low:ctor', 'b:low:init', 'bg:0', 'bg:1']);
      expect(peakBg).toBe(2);
      bgGates[0].release();
      await pause(15);
      expect(events).toContain('bg:2');
      expect(peakBg).toBe(2);
      bgGates[1].release();
      bgGates[2].release();
      await pause(5);
      await scope.dispose();
      expect(events).not.toContain('bg:cancel');

      const globalHost = globalThis as {
        requestIdleCallback?: (cb: () => void, opts?: { readonly timeout?: number }) => number;
        cancelIdleCallback?: (id: number) => void;
      };
      const origRequest = globalHost.requestIdleCallback;
      const origCancel = globalHost.cancelIdleCallback;
      try {
        const queued = new Map<number, { readonly cb: () => void; readonly timeout?: number }>();
        const cancelledIds: number[] = [];
        let nextId = 0;
        globalHost.requestIdleCallback = (cb, opts) => {
          nextId += 1;
          queued.set(nextId, { cb, timeout: opts?.timeout });
          return nextId;
        };
        globalHost.cancelIdleCallback = id => void cancelledIds.push(id);
        const executed: string[] = [];
        const makeIdle = () =>
          createStartupCoordinator({
            tasks: [
              task('Timed', 'idle', () => void executed.push('timed'), { priority: 20, timeoutMs: 250 }),
              task('Untimed', 'idle', () => void executed.push('untimed'), { priority: 10 })
            ]
          });

        const activeScope = createContainerScope();
        await makeIdle().attachToScope(activeScope);
        expect(queued.get(1)?.timeout).toBe(250);
        expect(queued.get(2)?.timeout).toBeUndefined();
        for (const item of [...queued.values()]) {
          item.cb();
        }
        await Promise.resolve();
        expect(executed).toEqual(['timed', 'untimed']);
        await activeScope.dispose();

        const abortedScope = createContainerScope();
        await makeIdle().attachToScope(abortedScope);
        await abortedScope.dispose();
        expect(cancelledIds).toEqual([3, 4]);

        Reflect.deleteProperty(globalHost, 'cancelIdleCallback');
        const noCancelScope = createContainerScope();
        await makeIdle().attachToScope(noCancelScope);
        await noCancelScope.dispose();

        Reflect.deleteProperty(globalHost, 'requestIdleCallback');
        const fallbackLog: string[] = [];
        const makeFallback = (delayMs?: number) =>
          createStartupCoordinator({
            tasks: [task('Fallback', 'idle', () => void fallbackLog.push('ran'), delayMs ? { delayMs } : {})]
          });
        const fallbackScope = createContainerScope();
        await makeFallback().attachToScope(fallbackScope);
        await pause(15);
        expect(fallbackLog).toEqual(['ran']);
        await fallbackScope.dispose();
        const abortedFallback = createContainerScope();
        await makeFallback(60_000).attachToScope(abortedFallback);
        await abortedFallback.dispose();
        expect(fallbackLog).toEqual(['ran']);
      } finally {
        for (const [key, prev] of [
          ['requestIdleCallback', origRequest],
          ['cancelIdleCallback', origCancel]
        ] as const) {
          if (prev !== undefined) {
            Reflect.set(globalHost, key, prev);
          } else {
            Reflect.deleteProperty(globalHost, key);
          }
        }
      }
    });

    it('supports onEvent triggers, custom StartupPhaseHandler, StartupErrorHandler, child scopes, and execution modes', async () => {
      const capturedErrors: string[] = [];
      const unhandledErrors: string[] = [];
      const activated: string[] = [];
      const log = (tag: string) => () => void activated.push(tag);
      const slog = (tag: string) => (s: ContainerScope<object, object>) => void activated.push(`${tag}:${s.scopeName}`);
      const rootScope = createContainerScope();

      const coordinator = createStartupCoordinator({
        onUnhandledError: (err, t) => void unhandledErrors.push(`${t.beanName}:${(err as Error).message}`),
        resolveErrorHandler: scope =>
          scope.hasInstance('CustomErrorHandler')
            ? { handleStartupError: (err, t) => void capturedErrors.push(`${t.beanName}:${(err as Error).message}`) }
            : undefined,
        phaseHandlers: {
          'search-shard': () =>
            ({
              schedule: async (tasks: readonly StartupTask<SearchWarmupSpec>[], context: StartupPhaseContext) => {
                expect(context.scope.scopeName).toBe('singleton');
                for (const entry of tasks) {
                  try {
                    await entry.activate();
                  } catch (err) {
                    context.reportError(entry, err);
                  }
                }
              }
            }) satisfies StartupPhaseHandler<SearchWarmupSpec>,
          'throwing-scheduler': () => ({ schedule: failWith('Scheduler crashed') })
        },
        tasks: [
          task('OrderEventWarmup', 'blocking', log('event-warmup'), { priority: 10, onEventChannelKey: EV }),
          task('SessionEvWarmup', 'blocking', slog('session-event'), { scopeName: 'session', onEventChannelKey: EV }),
          task('ShardFailure', 'search-shard', failWith('Shard offline'), { options: { shardCount: 4 } }),
          task('ThrowingSchedulerTask', 'throwing-scheduler', () => ({})),
          task('MissingPhaseTask', 'unregistered-phase', () => ({})),
          task('SessionBlocking', 'blocking', slog('session-blocking'), { scopeName: 'session', lazy: false }),
          task('SessionIdleWarmup', 'idle', log('session-idle'), { scopeName: 'session', delayMs: 60_000 })
        ]
      });

      await coordinator.attachToScope(rootScope, { mode: 'all' });
      await pause(10);
      expect(unhandledErrors).toContain('ShardFailure:Shard offline');
      expect(unhandledErrors).toContain('ThrowingSchedulerTask:Scheduler crashed');
      expect(unhandledErrors.some(entry => entry.startsWith('MissingPhaseTask:'))).toBe(true);

      rootScope.getOrCreate('CustomErrorHandler', () => ({ ready: true }));
      await expect(coordinator.runStartupTasks(rootScope, { phase: 'search-shard' })).rejects.toThrow('Shard offline');
      const missingPhaseRun = coordinator.runStartupTasks(rootScope, { phase: 'unregistered-phase' });
      await expect(missingPhaseRun).rejects.toMatchObject({ code: 'MISSING_BINDING' });

      const rootEmitter = rootScope.getEventEmitter<OrderIndexedEvent>(EV);
      rootEmitter.fire(new OrderIndexedEvent('ord-1'));
      await rootEmitter.fireAsync(new OrderIndexedEvent('ord-2'));
      expect(activated).toEqual(['event-warmup']);

      const sessionScope = rootScope.createChildScope('session');
      expect(activated).toEqual(['event-warmup', 'session-blocking:session']);
      await sessionScope.getEventEmitter<OrderIndexedEvent>(EV).fireAsync(new OrderIndexedEvent('ord-3'));
      expect(activated).toEqual(['event-warmup', 'session-blocking:session', 'session-event:session']);
      await runScopeStartupTasks(sessionScope, { beanName: 'SessionIdleWarmup' });
      expect(activated).toContain('session-idle');
      await sessionScope.dispose();
      await rootScope.dispose();

      const passiveScope = createContainerScope();
      const passiveLog: string[] = [];
      await createStartupCoordinator({
        tasks: [
          task('BlockingCache', 'blocking', () => void passiveLog.push('blocking-cache'), { lazy: false }),
          task('IdleSearchIndex', 'idle', () => void passiveLog.push('idle-index')),
          task('PassiveEv', 'blocking', () => void passiveLog.push('passive-ev'), { onEventChannelKey: EV })
        ]
      }).attachToScope(passiveScope, { mode: 'none' });
      const passiveChild = passiveScope.createChildScope('session');
      await runScopeStartupTasks(passiveChild);
      await passiveChild.dispose();
      await runScopeStartupTasks(passiveScope, { phase: 'idle' });
      await runScopeStartupTasks(passiveScope);
      await runScopeStartupTasks(passiveScope, { beanName: 'PassiveEv' });
      expect(passiveLog).toEqual(['idle-index', 'blocking-cache', 'passive-ev']);
      await passiveScope.dispose();

      const blockingOnlyScope = createContainerScope();
      const childLog: string[] = [];
      await createStartupCoordinator({
        tasks: [task('SessionOnly', 'blocking', () => void childLog.push('ran'), { scopeName: 'session' })]
      }).attachToScope(blockingOnlyScope, { mode: 'blocking' });
      const blockingChild = blockingOnlyScope.createChildScope('session');
      expect(childLog).toEqual(['ran']);
      await blockingChild.dispose();
      await blockingOnlyScope.dispose();

      const unattachedScope = createContainerScope();
      const unattachedLog: string[] = [];
      unattachedScope.registerInit(() => void unattachedLog.push('plain-init'));
      await runScopeStartupTasks(unattachedScope);
      expect(unattachedLog).toEqual(['plain-init']);
      await unattachedScope.dispose();

      const silentScope = createContainerScope();
      await createStartupCoordinator({
        tasks: [task('SilentFailureWorker', 'background', failWith('Swallowed'))]
      }).attachToScope(silentScope);
      await pause(5);
      await silentScope.dispose();

      const handled: string[] = [];
      const errScope = createContainerScope();
      const raceGate = createGate();
      await createStartupCoordinator({
        resolveErrorHandler: () => ({
          handleStartupError: (err, t) => void handled.push(`${t.beanName}:${(err as Error).message}`)
        }),
        tasks: [
          task('FailingBackgroundExporter', 'background', async () => failWith('Exporter crash')()),
          task('DisposedMidFlightWorker', 'background', s =>
            s.getOrCreateAsync('DisposedMidFlightWorker', async () => void (await raceGate.promise))
          )
        ]
      }).attachToScope(errScope);
      await pause(10);
      expect(handled).toEqual(['FailingBackgroundExporter:Exporter crash']);
      await errScope.dispose();
      raceGate.release();
      await pause(10);
      expect(handled).toEqual(['FailingBackgroundExporter:Exporter crash']);
    });
  });

  describe('@Startup and defineStartup decorators (Stage 3 + legacy) and zero-codegen CdiBuilder', () => {
    it('records class/@Produces startup metadata, wires CdiBuilder startup phases, and preserves 0-byte tree-shaking', async () => {
      const UrgentOrderChannel = defineContract<OrderIndexedEvent>(EV, { qualifier: 'urgent' });
      const StrictShardStartup = defineStartup<SearchWarmupSpec>('search-shard');
      const ZeroArgCustomStartup = defineStartup('post-paint');
      const TelemetryPhase = defineStartup<TelemetryBatchSpec>('telemetry-batch', {
        defaults: { batchSize: 10, compression: 'gzip' },
        eagerBundle: true
      });
      class LegacySearchWarmup {
        public produceIndex(): string {
          return 'warm';
        }
      }
      Singleton()(LegacySearchWarmup);
      StrictShardStartup({ shardCount: 8 })(LegacySearchWarmup);
      const propDesc = Object.getOwnPropertyDescriptor(LegacySearchWarmup.prototype, 'produceIndex');
      Produces()(LegacySearchWarmup.prototype, 'produceIndex', propDesc);
      Startup({ onEvent: OrderIndexedEvent })(LegacySearchWarmup.prototype, 'produceIndex', propDesc);

      const bootOrder: string[] = [];
      const caughtErrors: string[] = [];
      const PhaseHandlerContract = defineContract<StartupPhaseHandler<TelemetryBatchSpec>>('StartupPhaseHandler');
      const ErrorHandlerContract = defineContract<StartupErrorHandler>('StartupErrorHandler');
      @Singleton()
      @Priority(100)
      @Startup()
      class OrderSchemaVerifier {
        @PostConstruct()
        public verify(): void {
          bootOrder.push('blocking:schema');
        }
      }
      @Singleton()
      @Lazy()
      @TelemetryPhase({ compression: 'zstd' })
      class TelemetryExporterBean {
        @Produces()
        @Startup({ phase: 'idle', delayMs: 25, timeoutMs: 200, onEvent: UrgentOrderChannel })
        public readonly channelListener = 'ready';
        @PostConstruct()
        public flushInitial(): void {
          bootOrder.push('custom:telemetry');
        }
      }
      @Singleton()
      @ZeroArgCustomStartup()
      class PostPaintBanner {
        @Produces()
        @Startup({ onEvent: 'custom-channel', eagerBundle: true })
        public readonly banner = 'banner';
      }
      @Singleton()
      @Lazy()
      @Startup({ phase: 'idle', delayMs: 1, timeoutMs: 50, onEvent: OrderIndexedEvent })
      class EventTriggeredOrderAudit {}
      @Singleton()
      @Lazy()
      @Startup({ phase: 'idle' })
      class FailingSearchIndexWarmup {
        public readonly failed = failWith('Index corrupt')();
      }
      @SessionScoped()
      @Startup()
      class SessionAuditContext {
        public readonly opened = bootOrder.push('session:audit');
      }
      @Singleton()
      @MapKey('telemetry-batch')
      class TelemetryBatchPhaseHandler implements StartupPhaseHandler<TelemetryBatchSpec> {
        public async schedule(tasks: readonly StartupTask<TelemetryBatchSpec>[]): Promise<void> {
          for (const entry of tasks) {
            bootOrder.push(`handler:${entry.options.batchSize}:${entry.options.compression}`);
            await entry.activate();
          }
        }
      }
      @Singleton()
      class RecordingStartupErrorHandler implements StartupErrorHandler {
        public handleStartupError(error: unknown, failed: StartupTask): void {
          caughtErrors.push(`${failed.beanName}:${(error as Error).message}`);
        }
      }

      const exporterMeta = getBeanMetadata(TelemetryExporterBean);
      const legacyMeta = getBeanMetadata(LegacySearchWarmup);
      const bannerMeta = getBeanMetadata(PostPaintBanner);
      expect(exporterMeta?.startup).toEqual({
        phase: 'telemetry-batch',
        eagerBundle: true,
        options: { batchSize: 10, compression: 'zstd' }
      });
      expect(exporterMeta?.producerMembers[0]?.startup?.onEventChannelKey).toBe('OrderIndexedEvent@urgent');
      expect(legacyMeta?.startup).toEqual({ phase: 'search-shard', options: { shardCount: 8 } });
      expect(legacyMeta?.producerMembers[0]?.startup?.onEventChannelKey).toBe(EV);
      expect(bannerMeta?.startup).toEqual({ phase: 'post-paint', options: {} });
      expect(bannerMeta?.producerMembers[0]?.startup?.onEventChannelKey).toBe('custom-channel');
      expect(() => Startup({ phase: '   ' })).toThrowError(CdiDeploymentError);
      expect(() => Startup({ delayMs: -1 })).toThrowError(CdiDeploymentError);
      expect(() => Startup({ timeoutMs: Number.NaN })).toThrowError(CdiDeploymentError);
      expect(() => defineStartup('')).toThrowError(CdiDeploymentError);

      await using container = await CdiBuilder.create({ startupMode: 'blocking' })
        .bindClass(OrderSchemaVerifier)
        .bindClass(TelemetryExporterBean)
        .bindClass(EventTriggeredOrderAudit)
        .bindClass(FailingSearchIndexWarmup)
        .bindClass(SessionAuditContext)
        .bind(PhaseHandlerContract, TelemetryBatchPhaseHandler)
        .bind(ErrorHandlerContract, RecordingStartupErrorHandler)
        .boot();
      expect(bootOrder).toEqual(['blocking:schema']);
      await container.runStartupTasks({ phase: 'telemetry-batch' });
      await container.runScope('session', async session => void (await session.runStartupTasks()));
      expect(bootOrder).toEqual(['blocking:schema', 'handler:10:zstd', 'custom:telemetry', 'session:audit']);

      const full = await CdiBuilder.create()
        .bindClass(FailingSearchIndexWarmup)
        .bindClass(TelemetryExporterBean)
        .bindClass(TelemetryBatchPhaseHandler)
        .bindClass(RecordingStartupErrorHandler)
        .boot({ startupMode: 'all' });
      await pause(15);
      expect(caughtErrors).toEqual(['FailingSearchIndexWarmup:Index corrupt']);
      await full.dispose();
      const syncBuilt = CdiBuilder.create().bindClass(OrderSchemaVerifier).buildSync();
      await syncBuilt.runStartupTasks();
      await syncBuilt.dispose();
      @Dependent()
      @Startup()
      class InvalidDependentStartup {}
      expect(() => CdiBuilder.create().bindClass(InvalidDependentStartup).buildSync()).toThrowError(CdiDeploymentError);
      @Singleton()
      @Startup({ phase: 'unknown-custom-phase', eagerBundle: true })
      class UnhandledPhaseBean {}
      expect(() => CdiBuilder.create().bindClass(UnhandledPhaseBean).buildSync()).toThrowError(CdiDeploymentError);
      const resolveDir = path.resolve(import.meta.dirname, '../../packages/cdi/src');
      const contents = `import { createLiteContainerScope, Singleton } from './index.ts'; @Singleton() class PlainOrderService {} console.log(PlainOrderService.name, createLiteContainerScope().scopeName);`;
      const stdin = { contents, resolveDir, loader: 'ts' as const };
      const bundleResult = await esbuild.build({ stdin, bundle: true, format: 'esm', write: false });
      expect(bundleResult.outputFiles[0].text).not.toContain('ScopedStartupCoordinator');
    });
  });
});
