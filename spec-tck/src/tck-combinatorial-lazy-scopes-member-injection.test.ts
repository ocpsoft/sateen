/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { TestDeployment } from '@sateen/test-harness';
import * as esbuild from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('Combinatorial Composition: Lazy Code-Splitting, Custom Nested Scopes, Re-Entrant Member Injection, and Programmatic Instance Lifecycle', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-combo-lazy-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('@Lazy bean at top consuming Provider, Instance, multi-bindings, unannotated interceptor, InjectionPoint, and async @Produces/@Disposes leaf', () => {
    it('loads a @Lazy top-level job with code-split exclusive dependencies while resolving unannotated synchronous helpers and disposing async @Produces resources', async () => {
      const ws = createWorkspace();
      ws.writeFile('package.json', JSON.stringify({ name: 'lazy-combo-fixture', type: 'module', sideEffects: false }));

      ws.writeFile(
        'src/shared-contracts.ts',
        `
        import { defineScope, Singleton } from '@sateen/cdi';

        export const TenantScoped = defineScope('tenant');

        export interface RemoteCursor {
          readonly endpoint: string;
          readonly opened: boolean;
        }

        @Singleton()
        export class JobTimeline {
          public readonly entries: string[] = [];
        }
      `
      );

      ws.writeFile(
        'src/unannotated-helpers.ts',
        `
        import type { InvocationContext, MethodInterceptor } from '@sateen/cdi';
        import { JobTimeline } from './shared-contracts';

        export class PlainCleanupRecorder {
          public constructor(private readonly timeline: JobTimeline) {}

          public recordClose(endpoint: string): void {
            this.timeline.entries.push(\`cleanup:\${endpoint}\`);
          }
        }

        export class PlainLazyTraceInterceptor implements MethodInterceptor<{ job: string }> {
          public constructor(private readonly timeline: JobTimeline) {}

          public intercept(ctx: InvocationContext<{ job: string }>): unknown {
            this.timeline.entries.push(\`lazy-intercept:\${ctx.options.job}:\${ctx.methodName}\`);
            return ctx.proceed();
          }
        }

        export class PlainCsvFormatter {
          public format(rows: readonly string[]): string {
            return rows.join('|');
          }
        }

        export interface MetricRule {
          check(rows: readonly string[]): string;
        }

        export class PlainRowCountRule implements MetricRule {
          public check(rows: readonly string[]): string {
            return \`count=\${rows.length}\`;
          }
        }
      `
      );

      ws.writeFile(
        'src/parquet-exclusive.ts',
        `
        export const EXCLUSIVE_PARQUET_MARKER = 'PARQUET_CODEC_CHUNK_ONLY_9941';

        export class HeavyParquetCodec {
          public encode(text: string): string {
            return \`\${EXCLUSIVE_PARQUET_MARKER}:\${text}\`;
          }
        }
      `
      );

      const jobPath = ws.writeFile(
        'src/lazy-report-job.ts',
        `
        import {
          type AsyncProvider,
          Dependent,
          Disposes,
          type InjectionPoint,
          type Instance,
          inject,
          Lazy,
          Produces,
          type Provider,
          Singleton,
          UseInterceptor
        } from '@sateen/cdi';
        import { HeavyParquetCodec } from './parquet-exclusive';
        import { JobTimeline, type RemoteCursor, TenantScoped } from './shared-contracts';
        import {
          PlainCleanupRecorder,
          PlainCsvFormatter,
          PlainLazyTraceInterceptor
        } from './unannotated-helpers';

        @TenantScoped()
        export class TenantReportContext {
          public activeTenant = 'default-tenant';
        }

        @Dependent()
        export class CallerStamp {
          public constructor(public readonly ip: InjectionPoint) {}
        }

        // Bottom: async @Produces() + @Disposes() with unannotated helper dependency
        @Singleton()
        export class RemoteCursorFactory {
          @Produces()
          @Singleton()
          public async openCursor(timeline: JobTimeline): Promise<RemoteCursor> {
            await Promise.resolve();
            timeline.entries.push('cursor:opened');
            return { endpoint: 'warehouse://analytics', opened: true };
          }

          @Disposes()
          public closeCursor(cursor: RemoteCursor, recorder: PlainCleanupRecorder): void {
            recorder.recordClose(cursor.endpoint);
          }
        }

        // Top (Lazy): @Lazy() bean consuming Provider, Instance, collection, InjectionPoint, async @Produces, and exclusive codec
        @Lazy()
        @TenantScoped()
        export class LazyAnalyticsReportJob {
          private readonly codec: HeavyParquetCodec = inject();
          private readonly fieldStamp: CallerStamp = inject();

          public constructor(
            private readonly tenantBridge: Provider<TenantReportContext>,
            private readonly formatterProvider: Provider<PlainCsvFormatter>,
            private readonly contextInstance: Instance<TenantReportContext>,
            private readonly cursor: RemoteCursor,
            private readonly ctorStamp: CallerStamp
          ) {}

          @UseInterceptor(PlainLazyTraceInterceptor, { job: 'analytics-export' })
          public renderReport(rows: readonly string[]): string {
            const tenant = this.tenantBridge().activeTenant;
            const instanceTenant = this.contextInstance.get().activeTenant;
            const formatted = this.formatterProvider().format(rows);
            const stamps = \`\${this.ctorStamp.ip.memberKind}+\${this.fieldStamp.ip.memberKind}\`;
            return this.codec.encode(\`\${tenant}=\${instanceTenant}:\${this.cursor.endpoint}:\${formatted}:\${stamps}\`);
          }
        }

        @Singleton()
        export class EagerReportLauncher {
          public constructor(public readonly loadJob: AsyncProvider<LazyAnalyticsReportJob>) {}
        }
      `
      );

      const { result, mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          scope: { createChildScope(name: string): { dispose(): Promise<void> } };
          eagerReportLauncher: {
            loadJob: () => Promise<{ renderReport(rows: readonly string[]): string }>;
          };
          jobTimeline: { entries: string[] };
          dispose(): Promise<void>;
        };
        resolveTenantReportContext: (scope: unknown) => { activeTenant: string };
        resolveLazyAnalyticsReportJobAsync: (scope: unknown) => Promise<{
          renderReport(rows: readonly string[]): string;
        }>;
      }>();

      ws.assertTypechecksCleanly();

      const container = mod.createAppContainer();
      const timeline = container.jobTimeline;
      expect(timeline.entries).toEqual([]);

      const tenantScope = container.scope.createChildScope('tenant');
      const scopedCtx = mod.resolveTenantReportContext(tenantScope);
      scopedCtx.activeTenant = 'acme-corp';

      const [jobA, jobB] = await Promise.all([
        mod.resolveLazyAnalyticsReportJobAsync(tenantScope),
        mod.resolveLazyAnalyticsReportJobAsync(tenantScope)
      ]);
      expect(jobA).toBe(jobB);
      expect(jobA.renderReport(['r1', 'r2'])).toBe(
        'PARQUET_CODEC_CHUNK_ONLY_9941:acme-corp=acme-corp:warehouse://analytics:r1|r2:constructor+field'
      );
      expect(timeline.entries).toContain('cursor:opened');
      expect(timeline.entries).toContain('lazy-intercept:analytics-export:renderReport');

      await tenantScope.dispose();
      await container.dispose();
      expect(timeline.entries).toContain('cleanup:warehouse://analytics');

      // Verify real esbuild code-splitting keeps HeavyParquetCodec out of entry bundle
      const containerDistIndex = path.resolve(import.meta.dirname, '../../packages/cdi/dist/index.js');
      ws.writeFile(
        'src/entry.ts',
        `
        import { createAppContainer } from './cdi-container.gen';
        export const boot = () => createAppContainer().eagerReportLauncher;
      `
      );
      const outDir = path.join(ws.rootDir, 'dist-split');
      await esbuild.build({
        entryPoints: [path.join(ws.rootDir, 'src/entry.ts')],
        outdir: outDir,
        bundle: true,
        splitting: true,
        format: 'esm',
        platform: 'node',
        alias: {
          '@sateen/cdi': containerDistIndex
        }
      });

      const entryChunk = fs.readFileSync(path.join(outDir, 'entry.js'), 'utf8');
      expect(entryChunk).not.toContain('PARQUET_CODEC_CHUNK_ONLY_9941');
      const allJsFiles = fs.readdirSync(outDir).filter(f => f.endsWith('.js') && f !== 'entry.js');
      const lazyChunksText = allJsFiles.map(f => fs.readFileSync(path.join(outDir, f), 'utf8')).join('\n');
      expect(lazyChunksText).toContain('PARQUET_CODEC_CHUNK_ONLY_9941');
      expect(result.code).toContain("await import('./parquet-exclusive')");

      // Verify TestDeployment async resolution of the @Lazy top-level bean inside a tenant scope
      const liveJobMod = (await import(pathToFileURL(jobPath).href)) as Record<
        string,
        new (
          ...args: never[]
        ) => object
      > & {
        TenantReportContext: new () => { activeTenant: string };
        LazyAnalyticsReportJob: new (...args: never[]) => { renderReport(rows: readonly string[]): string };
      };
      const liveSharedMod = (await import(
        pathToFileURL(path.join(ws.rootDir, 'src/shared-contracts.ts')).href
      )) as Record<string, new (...args: never[]) => object> & {
        JobTimeline: new () => { entries: string[] };
      };
      const liveHelpersMod = (await import(
        pathToFileURL(path.join(ws.rootDir, 'src/unannotated-helpers.ts')).href
      )) as Record<string, new (...args: never[]) => object>;
      const liveParquetMod = (await import(
        pathToFileURL(path.join(ws.rootDir, 'src/parquet-exclusive.ts')).href
      )) as Record<string, new (...args: never[]) => object>;

      const deployment = await TestDeployment.create({ rootDir: ws.rootDir, callerFile: jobPath })
        .addClasses(
          liveSharedMod.JobTimeline,
          liveHelpersMod.PlainCleanupRecorder,
          liveHelpersMod.PlainLazyTraceInterceptor,
          liveHelpersMod.PlainCsvFormatter,
          liveParquetMod.HeavyParquetCodec,
          liveJobMod.TenantReportContext,
          liveJobMod.CallerStamp,
          liveJobMod.RemoteCursorFactory,
          liveJobMod.LazyAnalyticsReportJob,
          liveJobMod.EagerReportLauncher
        )
        .boot();

      const shrinkTimeline = deployment.get(liveSharedMod.JobTimeline);
      const shrinkTenant = deployment.beginScope('tenant');
      shrinkTenant.get(liveJobMod.TenantReportContext).activeTenant = 'beta-org';
      const shrinkJob = await shrinkTenant.getAsync(liveJobMod.LazyAnalyticsReportJob);
      expect(shrinkJob.renderReport(['x', 'y'])).toBe(
        'PARQUET_CODEC_CHUNK_ONLY_9941:beta-org=beta-org:warehouse://analytics:x|y:constructor+field'
      );
      await shrinkTenant.dispose();
      await deployment.dispose();
      expect(shrinkTimeline.entries).toContain('cleanup:warehouse://analytics');
    });
  });

  describe('nested custom scopes (tenant -> request) with 4-level re-entrant member injection and AsyncProvider<DecoratedLazyBean>', () => {
    it('maintains LIFO injection-context alignment across base-to-derived classes, decorators, and lazy contextual beans in nested scopes', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/nested-scopes.ts',
        `
        import {
          type AsyncProvider,
          type CdiExternals,
          Decorator,
          type Delegate,
          defineScope,
          Inject,
          inject,
          Lazy,
          type Named,
          Singleton
        } from '@sateen/cdi';

        export const TenantScoped = defineScope('tenant');
        export const RequestScoped = defineScope('request');

        export interface ScopedExternals extends CdiExternals {
          readonly tenantKey: Named<string, 'tenantKey'>;
          readonly requestId: Named<string, 'requestId'>;
        }

        export interface CaptureGateway {
          capture(cents: number): string;
        }

        // Bottom: constructor-less #private = inject() leaf + @TenantScoped session
        @Singleton()
        export class HmacSignatureLeaf {
          readonly #secret = 'HMAC-V1';

          public sign(payload: string): string {
            return \`\${this.#secret}(\${payload})\`;
          }
        }

        @TenantScoped()
        export class TenantLedgerContext {
          readonly #signer = inject<HmacSignatureLeaf>();
          private readonly tenantKey: Named<string, 'tenantKey'> = inject();
          public sequence = 0;

          public nextStamp(): string {
            this.sequence += 1;
            return this.#signer.sign(\`\${this.tenantKey}#\${this.sequence}\`);
          }
        }

        // Middle: @Lazy @TenantScoped gateway wrapped by @Decorator using constructor-less inject()
        @Lazy()
        @TenantScoped()
        export class LazyTenantCaptureGateway implements CaptureGateway {
          private readonly tenantCtx: TenantLedgerContext = inject();

          public capture(cents: number): string {
            return \`captured:\${cents}@\${this.tenantCtx.nextStamp()}\`;
          }
        }

        @Decorator()
        export class IdempotentCaptureDecorator implements CaptureGateway {
          private readonly signer: HmacSignatureLeaf = inject();

          public constructor(private readonly delegate: Delegate<CaptureGateway>) {}

          public capture(cents: number): string {
            return \`idem[\${this.signer.sign(String(cents))}->\${this.delegate.capture(cents)}]\`;
          }
        }

        // Top: @RequestScoped handler extending base class with mixed inject(), #private = inject<T>(), @Inject(), and /** @inject */
        export abstract class BaseRequestController {
          protected readonly tenantCtx = inject<TenantLedgerContext>();

          @Inject()
          protected readonly baseSigner: HmacSignatureLeaf = inject();
        }

        @RequestScoped()
        export class CheckoutRequestHandler extends BaseRequestController {
          private readonly gatewayLoader: AsyncProvider<CaptureGateway> = inject();

          /** @inject */
          public requestId!: Named<string, 'requestId'>;

          public async handleCheckout(cents: number): Promise<string> {
            const gateway = await this.gatewayLoader();
            return \`req=\${this.requestId}|\${this.baseSigner.sign('ok')}|\${gateway.capture(cents)}\`;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: (externals: { tenantKey: string; requestId: string }) => {
          beginScope<E extends object>(
            name: string,
            externals?: E
          ): {
            createChildScope<CE extends object>(name: string, externals?: CE): unknown;
            dispose(): Promise<void>;
          };
          dispose(): Promise<void>;
        };
        resolveCheckoutRequestHandler: (scope: unknown) => {
          handleCheckout(cents: number): Promise<string>;
        };
      }>();

      ws.assertTypechecksCleanly();

      const container = mod.createAppContainer({ tenantKey: 'root-unused', requestId: 'req-0' });

      const tenantAlpha = container.beginScope('tenant', { tenantKey: 'alpha', requestId: 'none' });
      const req1 = tenantAlpha.createChildScope('request', { tenantKey: 'alpha', requestId: 'R-101' });
      const req2 = tenantAlpha.createChildScope('request', { tenantKey: 'alpha', requestId: 'R-102' });

      const handler1 = mod.resolveCheckoutRequestHandler(req1);
      const handler2 = mod.resolveCheckoutRequestHandler(req2);
      expect(handler1).not.toBe(handler2);

      // Both requests under tenantAlpha share the same TenantLedgerContext & LazyTenantCaptureGateway sequence (1 -> 2)!
      expect(await handler1.handleCheckout(500)).toBe(
        'req=R-101|HMAC-V1(ok)|idem[HMAC-V1(500)->captured:500@HMAC-V1(alpha#1)]'
      );
      expect(await handler2.handleCheckout(700)).toBe(
        'req=R-102|HMAC-V1(ok)|idem[HMAC-V1(700)->captured:700@HMAC-V1(alpha#2)]'
      );

      // Separate tenantBeta starts its own isolated sequence at #1
      const tenantBeta = container.beginScope('tenant', { tenantKey: 'beta', requestId: 'none' });
      const reqBeta1 = tenantBeta.createChildScope('request', { tenantKey: 'beta', requestId: 'R-201' });
      const handlerBeta = mod.resolveCheckoutRequestHandler(reqBeta1);
      expect(await handlerBeta.handleCheckout(900)).toBe(
        'req=R-201|HMAC-V1(ok)|idem[HMAC-V1(900)->captured:900@HMAC-V1(beta#1)]'
      );

      await tenantAlpha.dispose();
      await tenantBeta.dispose();
      await container.dispose();
    });
  });

  describe('unannotated class and Instance<T> router at top over early-destroyed @Dependent middle session and optional provider probes at bottom', () => {
    it('destroys transitive @Dependent @PreDestroy and @Disposes resources early via Instance.destroy() without duplicate teardown on container shutdown', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/dependent-pipeline.ts',
        `
        import {
          type AsyncProvider,
          Dependent,
          Disposes,
          type Instance,
          inject,
          PostConstruct,
          PreDestroy,
          Produces,
          type Provider,
          Singleton
        } from '@sateen/cdi';

        export interface ScratchBuffer {
          readonly id: number;
        }

        export interface UnboundSyncHook {
          ping(): string;
        }

        export interface UnboundAsyncHook {
          pingAsync(): Promise<string>;
        }

        export interface UnboundPlugin {
          run(): void;
        }

        @Singleton()
        export class LifecycleJournal {
          public readonly log: string[] = [];
          public nextId = 0;
        }

        // Bottom: @Dependent leaf handle with @PreDestroy + @Dependent @Produces/@Disposes buffer + optional missing providers
        @Dependent()
        export class TempFileHandle {
          public readonly handleId: number;

          public constructor(private readonly journal: LifecycleJournal) {
            this.journal.nextId += 1;
            this.handleId = this.journal.nextId;
            this.journal.log.push(\`open:file#\${this.handleId}\`);
          }

          @PreDestroy()
          public closeFile(): void {
            this.journal.log.push(\`close:file#\${this.handleId}\`);
          }
        }

        @Singleton()
        export class ScratchBufferProducer {
          @Produces()
          @Dependent()
          public allocateBuffer(journal: LifecycleJournal): ScratchBuffer {
            journal.nextId += 1;
            const id = journal.nextId;
            journal.log.push(\`alloc:buf#\${id}\`);
            return { id };
          }

          @Disposes()
          public releaseBuffer(buf: ScratchBuffer, journal: LifecycleJournal): void {
            journal.log.push(\`free:buf#\${buf.id}\`);
          }
        }

        // Middle: unannotated transformer + @Dependent stage session with @PostConstruct/@PreDestroy
        export class PlainTextSanitizer {
          public clean(input: string): string {
            return input.trim().toUpperCase();
          }
        }

        @Dependent()
        export class ImportStageSession {
          private readonly sanitizer: PlainTextSanitizer = inject();
          private readonly fileHandle: TempFileHandle = inject();
          private readonly buffer: ScratchBuffer = inject();
          private readonly journal: LifecycleJournal = inject();

          @PostConstruct()
          public onStageStart(): void {
            this.journal.log.push(\`start:stage(file#\${this.fileHandle.handleId},buf#\${this.buffer.id})\`);
          }

          @PreDestroy()
          public onStageEnd(): void {
            this.journal.log.push(\`end:stage(file#\${this.fileHandle.handleId},buf#\${this.buffer.id})\`);
          }

          public execute(raw: string): string {
            return \`\${this.sanitizer.clean(raw)}[f\${this.fileHandle.handleId}:b\${this.buffer.id}]\`;
          }
        }

        // Top: unannotated concrete coordinator auto-wired with Instance<ImportStageSession> and optional probes
        export class BatchImportCoordinator {
          public constructor(
            public readonly sessions: Instance<ImportStageSession>,
            public readonly missingPlugins: Instance<UnboundPlugin>,
            public readonly optionalSyncHook: Provider<UnboundSyncHook | undefined>,
            public readonly optionalAsyncHook: AsyncProvider<UnboundAsyncHook | undefined>
          ) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          batchImportCoordinator: {
            sessions: {
              get(): { execute(raw: string): string };
              destroy(instance: unknown): Promise<void>;
            };
            missingPlugins: {
              isUnsatisfied(): boolean;
              isResolvable(): boolean;
            };
            optionalSyncHook: () => undefined;
            optionalAsyncHook: () => Promise<undefined>;
          };
          lifecycleJournal: { log: string[] };
          init(): Promise<void>;
          dispose(): Promise<void>;
        };
      }>({ discoveryMode: 'all' });

      ws.assertTypechecksCleanly();

      const container = mod.createAppContainer();
      const coordinator = container.batchImportCoordinator;
      const journal = container.lifecycleJournal;

      expect(coordinator.missingPlugins.isUnsatisfied()).toBe(true);
      expect(coordinator.missingPlugins.isResolvable()).toBe(false);
      expect(coordinator.optionalSyncHook()).toBeUndefined();
      expect(await coordinator.optionalAsyncHook()).toBeUndefined();

      const sessionOne = coordinator.sessions.get();
      const sessionTwo = coordinator.sessions.get();
      await container.init();

      expect(sessionOne.execute('  alpha ')).toBe('ALPHA[f1:b2]');
      expect(sessionTwo.execute(' beta  ')).toBe('BETA[f3:b4]');

      // Early destroy of sessionOne tears down sessionOne AND its transitive @Dependent fileHandle (#1) and buffer (#2) ONLY
      await coordinator.sessions.destroy(sessionOne);
      expect(journal.log).toContain('end:stage(file#1,buf#2)');
      expect(journal.log).toContain('close:file#1');
      expect(journal.log).toContain('free:buf#2');
      expect(journal.log).not.toContain('close:file#3');

      const closeFile1CountBeforeDispose = journal.log.filter(e => e === 'close:file#1').length;
      expect(closeFile1CountBeforeDispose).toBe(1);

      // Disposing the container tears down remaining sessionTwo (#3, #4) without re-disposing sessionOne (#1, #2)
      await container.dispose();
      expect(journal.log.filter(e => e === 'close:file#1')).toHaveLength(1);
      expect(journal.log.filter(e => e === 'free:buf#2')).toHaveLength(1);
      expect(journal.log).toContain('end:stage(file#3,buf#4)');
      expect(journal.log).toContain('close:file#3');
      expect(journal.log).toContain('free:buf#4');
    });
  });
});
