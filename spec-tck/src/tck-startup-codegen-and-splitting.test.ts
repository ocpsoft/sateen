/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CdiDeploymentError, type StartupExecutionMode, type StartupRunFilter } from '@sateen/cdi';
import {
  BeanGraphBuilder,
  deserializeParsedSourceFile,
  generateSpiManifest,
  TsAstSourceParser,
  WorkspaceModuleResolver
} from '@sateen/cdi/codegen';
import * as esbuild from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

const CONTAINER_DIST_ENTRY = path.resolve(import.meta.dirname, '../../packages/cdi/dist/index.js');

describe('CDI @Startup AST Parsing, Graph Validation, Root Pruning, Codegen, and Multi-Chunk Splitting', () => {
  const workspaces: TempCdiWorkspace[] = [];
  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-startup-codegen-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('AST extraction of @Startup, JSDoc @startup, and defineStartup factories', () => {
    it('extracts class and @Produces startup options, JSDoc @startup forms, AST spans, and boundStartupFactories', () => {
      const parser = new TsAstSourceParser();
      const sourceText = `
        import { defineContract, defineStartup, Lazy, Produces, Singleton, Startup } from '@sateen/cdi';
        import { ExternalTelemetryEvent } from './external-events';
        const dynamicTag = 'skip';
        const spreadDefaults = {};
        const resolveChannel = () => 'dynamic';
        export class OrderIndexedEvent { public constructor(public readonly orderId: string) {} }
        export const UrgentOrderContract = defineContract<OrderIndexedEvent>('OrderIndexedEvent', { qualifier: 'urgent' });
        export type TelemetryBatchSpec = {
          readonly batchSize: number; readonly tags?: readonly string[]; readonly meta?: { readonly gzip: boolean };
          readonly empty?: Record<string, never>; readonly fallback?: null; readonly offset?: number; readonly 'retry-policy'?: string;
        };
        export const TelemetryStartup = defineStartup<TelemetryBatchSpec>('telemetry-batch', {
          defaults: {
            batchSize: 25, tags: ['orders', dynamicTag], meta: { gzip: true }, empty: {},
            fallback: null, offset: -5, skipped: dynamicTag, 'retry-policy': 'linear', ...spreadDefaults
          },
          eagerBundle: false, ...spreadDefaults
        });
        export const EmptyDefaultsStartup = defineStartup('empty-phase', { defaults: {} });
        export const EagerBannerStartup = defineStartup('banner-phase', { eagerBundle: true });

        @Singleton() @Startup export class LegacyBareStartupBean {}
        @Singleton() @Startup(spreadDefaults as never) export class NonLiteralArgStartupBean {}

        @Singleton() @Startup()
        export class BlockingOrderSchemaVerifier {
          @Produces() @Lazy()
          @Startup({ ...spreadDefaults, phase: 'idle', delayMs: 40, timeoutMs: 250, onEvent: UrgentOrderContract, eagerBundle: false })
          public createWarmupHandle(): string { return 'handle'; }

          @Produces() @Singleton() @Startup({ onEvent: 'audit-ready', eagerBundle: true })
          public get auditChannelState(): string { return 'ready'; }

          @Produces() @Singleton() @Startup({ onEvent: resolveChannel() as never, eagerBundle: true })
          public get computedEventFallback(): number { return 1; }

          /** @produces @singleton @lazy @startup {"phase":"background","delayMs":15,"timeoutMs":100,"onEvent":"OrderIndexedEvent","eagerBundle":false,"shard":3} */
          public readonly backgroundShardToken: string = 'shard-3';
        }
        /** @singleton @startup */ export class JsDocBlockingWarmup {}
        /** @singleton @lazy @startup idle */ export class JsDocShorthandIdleWarmup {}
        /** @singleton @startup {"onEvent":"ExternalTelemetryEvent","eagerBundle":true} */ export class JsDocImportedEventWarmup {}
        /** @singleton @startup {"onEvent":"raw-audit-channel","eagerBundle":true} */ export class JsDocRawChannelWarmup {}
      `;

      const parsed = parser.parseFile('/workspace/src/startup-sample.ts', sourceText);
      expect(parsed.boundStartupFactories?.get('TelemetryStartup')).toEqual({
        factoryName: 'TelemetryStartup',
        phase: 'telemetry-batch',
        defaultsJson: JSON.stringify({
          batchSize: 25,
          tags: ['orders'],
          meta: { gzip: true },
          empty: {},
          fallback: null,
          offset: -5,
          'retry-policy': 'linear'
        }),
        eagerBundle: false
      });
      expect(parsed.boundStartupFactories?.get('EmptyDefaultsStartup')).toEqual({
        factoryName: 'EmptyDefaultsStartup',
        phase: 'empty-phase'
      });
      expect(parsed.boundStartupFactories?.get('EagerBannerStartup')).toEqual({
        factoryName: 'EagerBannerStartup',
        phase: 'banner-phase',
        eagerBundle: true
      });
      expect(parsed.classes.find(c => c.name === 'LegacyBareStartupBean')?.startup?.phase).toBe('blocking');
      expect(parsed.classes.find(c => c.name === 'NonLiteralArgStartupBean')?.startup?.phase).toBe('blocking');

      const verifier = parsed.classes.find(cls => cls.name === 'BlockingOrderSchemaVerifier');
      expect(verifier?.startup?.phase).toBe('blocking');
      expect(verifier?.startup?.span?.length).toBeGreaterThan(0);
      expect(verifier?.producers.find(p => p.memberName === 'createWarmupHandle')?.startup).toMatchObject({
        phase: 'idle',
        delayMs: 40,
        timeoutMs: 250,
        onEventIdent: 'UrgentOrderContract',
        eagerBundle: false
      });
      expect(verifier?.producers.find(p => p.memberName === 'auditChannelState')?.startup).toMatchObject({
        phase: 'blocking',
        onEventChannel: 'audit-ready',
        eagerBundle: true
      });
      expect(verifier?.producers.find(p => p.memberName === 'computedEventFallback')?.startup).toMatchObject({
        phase: 'blocking',
        eagerBundle: true
      });
      expect(verifier?.producers.find(p => p.memberName === 'backgroundShardToken')?.startup).toMatchObject({
        phase: 'background',
        delayMs: 15,
        timeoutMs: 100,
        onEventIdent: 'OrderIndexedEvent',
        eagerBundle: false,
        optionsLiteralJson: JSON.stringify({ shard: 3 })
      });
      expect(parsed.classes.find(c => c.name === 'JsDocBlockingWarmup')?.startup?.phase).toBe('blocking');
      expect(parsed.classes.find(c => c.name === 'JsDocShorthandIdleWarmup')?.startup?.phase).toBe('idle');
      expect(parsed.classes.find(c => c.name === 'JsDocImportedEventWarmup')?.startup).toMatchObject({
        phase: 'blocking',
        onEventIdent: 'ExternalTelemetryEvent',
        eagerBundle: true
      });
      expect(parsed.classes.find(c => c.name === 'JsDocRawChannelWarmup')?.startup).toMatchObject({
        phase: 'blocking',
        onEventChannel: 'raw-audit-channel',
        eagerBundle: true
      });

      const spiWs = createWorkspace();
      spiWs.writeFile('package.json', JSON.stringify({ name: '@acme/order-startup-spi', version: '1.0.0' }));
      spiWs.writeFile(
        'src/index.ts',
        `import { defineStartup } from '@sateen/cdi';
        const InternalOnlyStartup = defineStartup('internal-only');
        export const ExportedSpiStartup = defineStartup('spi-warmup', { defaults: { batch: 4 } });
        void InternalOnlyStartup;`
      );
      const deserializedSpi = deserializeParsedSourceFile(
        generateSpiManifest({ rootDir: spiWs.rootDir }).manifest.moduleSummary
      );
      expect(deserializedSpi.boundStartupFactories?.get('ExportedSpiStartup')?.phase).toBe('spi-warmup');
      expect(deserializedSpi.boundStartupFactories?.has('InternalOnlyStartup')).toBe(false);
    });
  });

  describe('StartupValidationPass compile-time invariants and span-anchored diagnostics', () => {
    const buildSingleFileGraph = (ws: TempCdiWorkspace, relativePath: string, code: string) => {
      const fullPath = ws.writeFile(relativePath, code);
      const resolver = new WorkspaceModuleResolver(ws.rootDir, new TsAstSourceParser());
      return new BeanGraphBuilder(resolver).build([resolver.primeFile(fullPath, code)]);
    };

    it('rejects @Startup on @Dependent, @Decorator, @AssistedFactory, and invalid numeric/phase options', () => {
      const ws = createWorkspace();
      const invalidCases: ReadonlyArray<readonly [string, string]> = [
        [
          'src/dependent-invalid.ts',
          `import { Dependent, Startup } from '@sateen/cdi';
          @Dependent() @Startup() export class EphemeralOrderTask {}`
        ],
        [
          'src/decorator-invalid.ts',
          `import { Decorator, type Delegate, Startup } from '@sateen/cdi';
          export interface PaymentGateway { charge(): string; }
          @Decorator() @Startup() export class LoggingPaymentDecorator implements PaymentGateway {
            public constructor(private readonly inner: Delegate<PaymentGateway>) {}
            public charge(): string { return this.inner.charge(); }
          }`
        ],
        [
          'src/assisted-invalid.ts',
          `import { type Assisted, AssistedFactory, Startup } from '@sateen/cdi';
          export class OrderReceipt { public constructor(public readonly id: Assisted<string>) {} }
          @AssistedFactory() @Startup() export abstract class OrderReceiptFactory { public abstract create(id: string): OrderReceipt; }`
        ],
        [
          'src/negative-delay.ts',
          `import { Lazy, Singleton, Startup } from '@sateen/cdi';
          @Singleton() @Lazy() @Startup({ phase: 'idle', delayMs: -10 }) export class NegativeDelayWarmup {}`
        ],
        [
          'src/empty-phase.ts',
          `import { Lazy, Singleton, Startup } from '@sateen/cdi';
          @Singleton() @Lazy() @Startup({ phase: '   ' }) export class BlankPhaseWarmup {}`
        ]
      ];
      for (const [relPath, code] of invalidCases) {
        expect(() => buildSingleFileGraph(ws, relPath, code)).toThrowError(
          expect.objectContaining({ code: 'INVALID_STARTUP_CONFIGURATION' })
        );
      }
    });

    it('rejects deferred @Startup without @Lazy with DEFERRED_STARTUP_REQUIRES_LAZY anchored to decorator span', () => {
      const ws = createWorkspace();
      const source = `import { Singleton, Startup } from '@sateen/cdi';\n@Singleton()\n@Startup({ phase: 'idle' })\nexport class EagerIdleSearchIndexWarmup {}\n`;
      const fullPath = ws.writeFile('src/eager-idle.ts', source);
      let caught: CdiDeploymentError | undefined;
      try {
        ws.generate();
      } catch (err) {
        caught = err as CdiDeploymentError;
      }
      expect(caught).toBeInstanceOf(CdiDeploymentError);
      expect(caught?.code).toBe('DEFERRED_STARTUP_REQUIRES_LAZY');
      expect(caught?.location).toEqual({
        filePath: fullPath,
        start: source.indexOf("@Startup({ phase: 'idle' })"),
        length: "@Startup({ phase: 'idle' })".length
      });

      for (const [relPath, code] of [
        [
          'src/delayed-blocking-eager.ts',
          `import { Singleton, Startup } from '@sateen/cdi';
          @Singleton() @Startup({ delayMs: 25 }) export class DelayedBlockingWarmup {}`
        ],
        [
          'src/event-eager.ts',
          `import { Singleton, Startup } from '@sateen/cdi';
          export class OrderCreated {}
          @Singleton() @Startup({ onEvent: OrderCreated }) export class EventTriggeredWarmup {}`
        ]
      ] as const) {
        expect(() => buildSingleFileGraph(ws, relPath, code)).toThrowError(
          expect.objectContaining({ code: 'DEFERRED_STARTUP_REQUIRES_LAZY' })
        );
      }
    });

    it('enforces @MapKey StartupPhaseHandler bindings and disambiguates @Primary/@Alternative phase and error handlers', () => {
      const ws = createWorkspace();
      const missingSrc = `import { defineStartup, Lazy, Singleton } from '@sateen/cdi';
        export const ShardWarmup = defineStartup('search-shard');
        @Singleton() @Lazy() @ShardWarmup() export class OrderShardIndex {}`;
      expect(() => buildSingleFileGraph(ws, 'src/missing-phase-handler.ts', missingSrc)).toThrowError(
        expect.objectContaining({
          code: 'MISSING_BINDING',
          message: expect.stringContaining("@MapKey('search-shard')")
        })
      );

      const dupPhaseSrc = `import { Lazy, MapKey, Singleton, Startup, type StartupPhaseHandler } from '@sateen/cdi';
        @Singleton() @MapKey('batch') export class FirstBatchHandler implements StartupPhaseHandler { public schedule(): void {} }
        @Singleton() @MapKey('batch') export class SecondBatchHandler implements StartupPhaseHandler { public schedule(): void {} }
        @Singleton() @Lazy() @Startup({ phase: 'batch' }) export class BatchExporter {}`;
      expect(() => buildSingleFileGraph(ws, 'src/duplicate-phase-handler.ts', dupPhaseSrc)).toThrowError(
        expect.objectContaining({ code: 'DUPLICATE_MAP_KEY' })
      );

      const ambErrSrc = `import { Singleton, Startup, type StartupErrorHandler } from '@sateen/cdi';
        @Singleton() export class FirstStartupErrorHandler implements StartupErrorHandler { public handleStartupError(): void {} }
        @Singleton() export class SecondStartupErrorHandler implements StartupErrorHandler { public handleStartupError(): void {} }
        @Singleton() @Startup() export class SchemaCheck {}`;
      expect(() => buildSingleFileGraph(ws, 'src/ambiguous-error-handler.ts', ambErrSrc)).toThrowError(
        expect.objectContaining({ code: 'AMBIGUOUS_BINDING' })
      );

      const disambiguated = buildSingleFileGraph(
        ws,
        'src/disambiguated-handlers.ts',
        `import { Alternative, Lazy, MapKey, Primary, Priority, Singleton, Startup, type StartupErrorHandler, type StartupPhaseHandler } from '@sateen/cdi';
        @Singleton() @MapKey('batch') export class DefaultBatchHandler implements StartupPhaseHandler { public schedule(): void {} }
        @Singleton() @Alternative() @Priority(50) @MapKey('batch') export class PriorityBatchHandler implements StartupPhaseHandler { public schedule(): void {} }
        @Singleton() export class FallbackErrorHandler implements StartupErrorHandler { public handleStartupError(): void {} }
        @Singleton() @Primary() export class PrimaryErrorHandler implements StartupErrorHandler { public handleStartupError(): void {} }
        @Singleton() @Startup({ onEvent: CustomEvent, eagerBundle: true }) export class GlobalEventStartupProbe {}
        /** @singleton @lazy @startup {"phase":"batch","shard":7} */ export class JsDocBatchWorker {}
        @Singleton() @Lazy() @Startup({ phase: 'batch' }) export class TelemetryBatchWorker {}`
      );
      expect(disambiguated.startupPhaseHandlers?.get('batch')).toContain('#PriorityBatchHandler');
      expect(disambiguated.startupErrorHandlerBeanId).toContain('#PrimaryErrorHandler');
      expect(disambiguated.startupTasks?.find(t => t.beanName === 'GlobalEventStartupProbe')?.onEventChannelKey).toBe(
        'CustomEvent'
      );
    });
  });

  describe('RootReachabilityPruner, @ContainerRoot slices, single-file and .cdi directory codegen execution', () => {
    it('retains @Startup roots under pruneUnreachable, emits zero startup bytes when unused, and runs all startup phases', async () => {
      const readEmittedSingle = (targetWs: TempCdiWorkspace, out: string): string =>
        fs.readFileSync(targetWs.generate({ output: out, emitPluginRegistry: false }).outputPath, 'utf8');

      const plainWs = createWorkspace();
      plainWs.writeFile(
        'src/order-service.ts',
        `import { Singleton } from '@sateen/cdi'; @Singleton() export class PlainOrderService { public status(): string { return 'ok'; } }`
      );
      const plainIndexCode = fs.readFileSync(plainWs.generate({ emitPluginRegistry: false }).outputPath, 'utf8');
      expect(plainIndexCode).not.toContain('createStartupCoordinator');
      expect(plainIndexCode).not.toContain('runScopeStartupTasks');
      expect(readEmittedSingle(plainWs, 'src/plain.gen.ts')).not.toContain('registerAppStartup');
      plainWs.assertTypechecksCleanly();

      const syncErrWs = createWorkspace();
      syncErrWs.writeFile(
        'src/sync-handlers.ts',
        `import { defineStartup, Lazy, MapKey, Singleton, type StartupPhaseHandler } from '@sateen/cdi';
        export const FlushPhase = defineStartup('auditFlush');
        @Singleton() @MapKey('auditFlush') export class SyncFlushHandler implements StartupPhaseHandler { public schedule(): void {} }
        @Singleton() @Lazy() @FlushPhase() export class FlushWorker {}`
      );
      const phaseOnlyCode = readEmittedSingle(syncErrWs, 'src/phase-only.gen.ts');
      expect(phaseOnlyCode).toContain('auditFlush: currentScope => resolveSyncFlushHandler(');
      expect(phaseOnlyCode).not.toContain('resolveErrorHandler');

      const eventOnlyWs = createWorkspace();
      eventOnlyWs.writeFile(
        'src/event-error-only.ts',
        `import { Singleton, Startup, type StartupErrorHandler } from '@sateen/cdi';
        @Singleton() export class SyncErrorSink implements StartupErrorHandler { public handleStartupError(): void {} }
        @Singleton() @Startup({ onEvent: 'order-ping', eagerBundle: true }) export class EventPingStartup {}`
      );
      const eventOnlyCode = readEmittedSingle(eventOnlyWs, 'src/event-only.gen.ts');
      expect(eventOnlyCode).toContain('createContainerScope');
      expect(eventOnlyCode).toContain('resolveErrorHandler: currentScope => resolveSyncErrorSink(');

      const ws = createWorkspace();
      ws.writeFile(
        'src/events-and-contracts.ts',
        `import { defineContract, defineStartup } from '@sateen/cdi';
        export class OrderPlacedEvent { public constructor(public readonly orderId: string) {} }
        export const PriorityOrderEvent = defineContract<OrderPlacedEvent>('OrderPlacedEvent', { qualifier: 'priority' });
        export type IndexWarmupSpec = {
          readonly shardCount: number; readonly label?: string; readonly preload?: boolean; readonly cursor?: null;
          readonly tiers?: readonly string[]; readonly filters?: Record<string, never>; readonly 'retry-policy'?: string;
        };
        export const ShardStartup = defineStartup<IndexWarmupSpec>('index-shard', {
          defaults: { shardCount: 2, label: 'default-shard', preload: true, cursor: null, tiers: ['hot', 'warm'], filters: {}, 'retry-policy': 'linear' }
        });
        export const AuditFlushStartup = defineStartup('auditFlush');`
      );
      ws.writeFile(
        'src/startup-beans.ts',
        `import {
          ContainerRoot, type EventEmitter, Lazy, MapKey, type Named, PostConstruct, Priority,
          Produces, SessionScoped, Singleton, Startup, type StartupErrorHandler, type StartupPhaseContext,
          type StartupPhaseHandler, type StartupTask
        } from '@sateen/cdi';
        import { AuditFlushStartup, type IndexWarmupSpec, OrderPlacedEvent, PriorityOrderEvent, ShardStartup } from './events-and-contracts';
        export const executionTimeline: string[] = [];
        export const handledErrors: string[] = [];
        const fallbackPreset = undefined;

        @Singleton() export class UnusedDeadInvoiceBean { public constructor() { executionTimeline.push('dead-bean'); } }
        @Singleton() @Priority(10) @Startup() export class LowPriorityPaymentConfig {
          @PostConstruct() public init(): void { executionTimeline.push('blocking:low'); }
        }
        @Singleton() @Priority(100) @ContainerRoot('Checkout') @Startup()
        export class HighPriorityOrderGateway {
          public constructor(
            public readonly orderEvents: EventEmitter<OrderPlacedEvent>,
            public readonly priorityEvents: EventEmitter<Named<OrderPlacedEvent, 'priority'>>
          ) {}
          @PostConstruct() public init(): void { executionTimeline.push('blocking:high'); }
          @Produces() @Singleton() @Lazy() @AuditFlushStartup(fallbackPreset as never)
          public createAuditFlushToken(): string { executionTimeline.push('audit-flush:token'); return 'flushed'; }
        }
        @Singleton() @Lazy() @ShardStartup({ label: 'orders-primary' }) @ContainerRoot('Checkout')
        export class OrderSearchShardWarmup {
          @PostConstruct() public warm(): void { executionTimeline.push('shard:orders-primary'); }
        }
        @Singleton() @Lazy() @Startup({ phase: 'background', delayMs: 5 })
        export class TelemetryExporterWarmup {
          @PostConstruct() public warm(): void { executionTimeline.push('background:telemetry'); }
        }
        @Singleton() @Lazy() @Startup({ onEvent: PriorityOrderEvent })
        export class PriorityOrderAuditListener {
          @PostConstruct() public onTriggered(): void { executionTimeline.push('event:priority-order'); }
        }
        @Singleton() @Lazy() @Startup({ onEvent: OrderPlacedEvent })
        export class CheckoutEventProjectionWarmup {
          @PostConstruct() public onTriggered(): void { executionTimeline.push('event:order-placed'); }
        }
        @Singleton() @Lazy() @Startup({ phase: 'idle' })
        export class FailingBackgroundSync {
          @PostConstruct() public fail(): void { throw new Error('Remote sync unavailable'); }
        }
        @SessionScoped() @Startup() @ContainerRoot('Checkout')
        export class SessionCartWarmup {
          @PostConstruct() public open(): void { executionTimeline.push('session:cart'); }
        }
        @Singleton() @Lazy() @MapKey('index-shard')
        export class LazyIndexShardPhaseHandler implements StartupPhaseHandler<IndexWarmupSpec> {
          public async schedule(tasks: readonly StartupTask<IndexWarmupSpec>[], _ctx: StartupPhaseContext): Promise<void> {
            for (const task of tasks) {
              executionTimeline.push(\`phase:\${task.options.shardCount}:\${String(task.options.label)}:\${task.options.tiers?.join('-')}\`);
              await task.activate();
            }
          }
        }
        @Singleton() @MapKey('auditFlush')
        export class SyncAuditFlushPhaseHandler implements StartupPhaseHandler {
          public async schedule(tasks: readonly StartupTask[]): Promise<void> {
            for (const task of tasks) { await task.activate(); }
          }
        }
        @Singleton() @Lazy()
        export class LazyStartupErrorRecorder implements StartupErrorHandler {
          public handleStartupError(error: unknown, task: StartupTask): void {
            handledErrors.push(\`\${task.beanName}:\${(error as Error).message}\`);
          }
        }`
      );
      ws.writeFile(
        'src/async-producer-startup.ts',
        `import { Produces, Singleton, Startup } from '@sateen/cdi';
        import { executionTimeline } from './startup-beans';
        @Singleton() export class AsyncProducerHost {
          @Produces() @Singleton() @Startup({ phase: 'idle' })
          public async warmAsyncReportCache(): Promise<string> {
            await Promise.resolve(); executionTimeline.push('idle:async-producer'); return 'warm';
          }
        }`
      );

      const dirRes = ws.generate({ pruneUnreachable: true });
      const singleRes = ws.generate({ output: 'src/app-single.gen.ts', pruneUnreachable: true });
      ws.assertTypechecksCleanly();

      const singleSource = fs.readFileSync(singleRes.outputPath, 'utf8');
      expect(singleSource).not.toContain('UnusedDeadInvoiceBean');
      expect(singleSource).toContain('createContainerScope');

      const beansMod = (await import(pathToFileURL(path.join(ws.rootDir, 'src/startup-beans.ts')).href)) as {
        executionTimeline: string[];
        handledErrors: string[];
      };
      const eventsMod = (await import(pathToFileURL(path.join(ws.rootDir, 'src/events-and-contracts.ts')).href)) as {
        OrderPlacedEvent: new (orderId: string) => object;
      };

      type GeneratedFacade = {
        highPriorityOrderGateway: {
          orderEvents: { fire(ev: unknown): void };
          priorityEvents: { fire(ev: unknown): void };
        };
        beginScope(name: string): { dispose(): Promise<void> };
        runStartupTasks(filter?: StartupRunFilter): Promise<void>;
        dispose(): Promise<void>;
      };
      type BootstrapFn = (
        ext?: Record<string, unknown>,
        overrides?: Record<string, unknown>,
        opts?: { readonly startupMode?: StartupExecutionMode }
      ) => Promise<GeneratedFacade>;

      const dirMod = (await import(pathToFileURL(dirRes.outputPath).href)) as {
        bootstrapAppContainer: BootstrapFn;
        createCheckoutContainer: () => GeneratedFacade;
        bootstrapCheckoutContainer: BootstrapFn;
      };

      const app = await dirMod.bootstrapAppContainer(undefined, undefined, { startupMode: 'blocking' });
      expect(beansMod.executionTimeline).toEqual(['blocking:high', 'blocking:low']);
      await app.runStartupTasks({ phase: 'index-shard' });
      expect(beansMod.executionTimeline).toContain('phase:2:orders-primary:hot-warm');
      expect(beansMod.executionTimeline).toContain('shard:orders-primary');

      app.highPriorityOrderGateway.priorityEvents.fire(new eventsMod.OrderPlacedEvent('ord-100'));
      await new Promise(resolve => setTimeout(resolve, 15));
      expect(beansMod.executionTimeline).toContain('event:priority-order');

      const session = app.beginScope('session');
      expect(beansMod.executionTimeline).toContain('session:cart');
      await session.dispose();
      await app.dispose();

      beansMod.executionTimeline.length = 0;
      const checkout = await dirMod.bootstrapCheckoutContainer(undefined, undefined, { startupMode: 'blocking' });
      expect(beansMod.executionTimeline).toEqual(['blocking:high']);
      checkout.highPriorityOrderGateway.orderEvents.fire(new eventsMod.OrderPlacedEvent('ord-200'));
      await new Promise(resolve => setTimeout(resolve, 15));
      expect(beansMod.executionTimeline).toContain('event:order-placed');
      await checkout.runStartupTasks({ phase: 'index-shard' });
      expect(beansMod.executionTimeline).toContain('shard:orders-primary');
      await checkout.dispose();

      beansMod.executionTimeline.length = 0;
      const syncCheckout = dirMod.createCheckoutContainer();
      const syncSession = syncCheckout.beginScope('session');
      expect(beansMod.executionTimeline).toContain('session:cart');
      await syncSession.dispose();
      await syncCheckout.dispose();

      const singleMod = (await import(pathToFileURL(singleRes.outputPath).href)) as {
        bootstrapAppContainer: BootstrapFn;
      };
      beansMod.executionTimeline.length = 0;
      beansMod.handledErrors.length = 0;
      const fullApp = await singleMod.bootstrapAppContainer(undefined, undefined, { startupMode: 'all' });
      await new Promise(resolve => setTimeout(resolve, 35));
      expect(beansMod.handledErrors).toEqual(['FailingBackgroundSync:Remote sync unavailable']);
      expect(beansMod.executionTimeline).toContain('background:telemetry');
      expect(beansMod.executionTimeline).toContain('idle:async-producer');
      expect(beansMod.executionTimeline).toContain('shard:orders-primary');
      expect(beansMod.executionTimeline).toContain('audit-flush:token');
      await fullApp.dispose();
    });
  });

  describe('Bundler code-splitting (esbuild splitting: true, treeShaking: true) for @Lazy @Startup beans', () => {
    it('isolates @Lazy() @Startup({ phase: "idle" }) beans and exclusive dependencies into a separate chunk with zero static entry import', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/search/search-shard-dictionary.ts',
        `export class SearchShardDictionary {
          public readonly marker = 'EXCLUSIVE_SEARCH_SHARD_DICTIONARY_CHUNK_7741';
          public vocabularySize(): number { return 4096; }
        }`
      );
      ws.writeFile(
        'src/search/search-index-warmup.ts',
        `import { Lazy, PostConstruct, Singleton, Startup } from '@sateen/cdi';
        import { SearchShardDictionary } from './search-shard-dictionary';
        @Lazy() @Singleton() @Startup({ phase: 'idle', timeoutMs: 300 })
        export class SearchIndexWarmup {
          public static warmedVocab = 0;
          public readonly warmupMarker = 'LAZY_SEARCH_INDEX_WARMUP_CHUNK_9923';
          public constructor(private readonly dictionary: SearchShardDictionary) {}
          @PostConstruct() public buildInvertedIndex(): void { SearchIndexWarmup.warmedVocab = this.dictionary.vocabularySize(); }
        }`
      );
      ws.writeFile(
        'src/orders/order-checkout-service.ts',
        `import { Singleton, Startup } from '@sateen/cdi';
        @Singleton() @Startup() export class OrderCheckoutService {
          public readonly entryMarker = 'MAIN_ORDER_CHECKOUT_ENTRY_MARKER_1105';
          public ready(): string { return this.entryMarker; }
        }`
      );

      ws.generate({ emitPluginRegistry: false, emitOverrides: false });
      ws.assertTypechecksCleanly();

      const entryPath = ws.writeFile(
        'src/entry.ts',
        `import { bootstrapAppContainer } from './.cdi/index.gen';
        export async function bootAndWarmIdle(): Promise<string> {
          const app = await bootstrapAppContainer(undefined, { startupMode: 'blocking' });
          const initialReady = app.orderCheckoutService.ready();
          await app.runStartupTasks({ phase: 'idle' });
          await app.dispose();
          return initialReady;
        }`
      );

      const outDir = path.join(ws.rootDir, 'dist-split');
      await esbuild.build({
        entryPoints: [entryPath],
        outdir: outDir,
        bundle: true,
        splitting: true,
        format: 'esm',
        target: 'es2022',
        treeShaking: true,
        alias: { '@sateen/cdi': CONTAINER_DIST_ENTRY }
      });

      const jsFiles = fs.readdirSync(outDir).filter(file => file.endsWith('.js'));
      expect(jsFiles.length).toBeGreaterThanOrEqual(2);
      const entryJs = fs.readFileSync(path.join(outDir, 'entry.js'), 'utf8');
      expect(entryJs).toContain('MAIN_ORDER_CHECKOUT_ENTRY_MARKER_1105');
      expect(entryJs).not.toContain('LAZY_SEARCH_INDEX_WARMUP_CHUNK_9923');
      expect(entryJs).not.toContain('EXCLUSIVE_SEARCH_SHARD_DICTIONARY_CHUNK_7741');

      const lazyChunksCombined = jsFiles
        .filter(file => file !== 'entry.js')
        .map(file => fs.readFileSync(path.join(outDir, file), 'utf8'))
        .join('\n');
      expect(lazyChunksCombined).toContain('LAZY_SEARCH_INDEX_WARMUP_CHUNK_9923');
      expect(lazyChunksCombined).toContain('EXCLUSIVE_SEARCH_SHARD_DICTIONARY_CHUNK_7741');

      const bundledMod = (await import(pathToFileURL(path.join(outDir, 'entry.js')).href)) as {
        bootAndWarmIdle: () => Promise<string>;
      };
      expect(await bundledMod.bootAndWarmIdle()).toBe('MAIN_ORDER_CHECKOUT_ENTRY_MARKER_1105');
    });
  });
});
