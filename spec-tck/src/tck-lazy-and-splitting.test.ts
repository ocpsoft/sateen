/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { type AsyncProvider, CdiDeploymentError, createContainerScope, Lazy, Singleton } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import * as esbuild from 'esbuild';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('CDI Asynchronous Lazy Beans, @Lazy Validation, and Bundler Code-Splitting', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-lazy-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('ContainerScope.getOrCreateAsync lifecycle and concurrency', () => {
    it('deduplicates concurrent in-flight loads, returns cached instances on fast path, and enforces disposed scope guards', async () => {
      const scope = createContainerScope();
      const token = Symbol('LazyEngine');
      const events: string[] = [];
      let factoryCalls = 0;

      const load = (): Promise<{ readonly ready: boolean }> =>
        scope.getOrCreateAsync(token, async currentScope => {
          factoryCalls += 1;
          await new Promise<void>(resolve => {
            setTimeout(resolve, 10);
          });
          const obj = { ready: false };
          currentScope.registerInit(async () => {
            events.push('init');
            obj.ready = true;
          });
          currentScope.registerDisposable(async () => {
            events.push('dispose');
          });
          return obj;
        });

      const [first, second] = await Promise.all([load(), load()]);
      expect(factoryCalls).toBe(1);
      expect(first).toBe(second);
      expect(first.ready).toBe(true);

      const third = await load();
      expect(third).toBe(first);
      expect(factoryCalls).toBe(1);

      await scope.dispose();
      expect(events).toEqual(['init', 'dispose']);

      await expect(load()).rejects.toThrow(CdiDeploymentError);
    });
  });

  describe('AsyncProvider<T> resolution across interfaces, qualifiers, optionals, decorators, and interceptors', () => {
    it('resolves lazy beans asynchronously with @PostConstruct, @PreDestroy, @Decorator wrappers, and @UseInterceptor subclasses', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/contracts.ts',
        `
        export interface PdfExporter {
          render(docTitle: string): string;
        }

        export interface OptionalCsvExporter {
          exportCsv(): string;
        }
      `
      );
      ws.writeFile(
        'src/heavy-font-atlas.ts',
        `
        export class HeavyFontAtlas {
          public static loads = 0;
          public constructor() {
            HeavyFontAtlas.loads += 1;
          }
          public fontTag(): string {
            return 'Helvetica-Embedded';
          }
        }
      `
      );
      ws.writeFile(
        'src/pdf-exporter.ts',
        `
        import {
          Decorator,
          type Delegate,
          type InvocationContext,
          Lazy,
          type MethodInterceptor,
          Named,
          PostConstruct,
          PreDestroy,
          Primary,
          Priority,
          Singleton,
          UseInterceptor
        } from '@sateen/cdi';
        import type { PdfExporter } from './contracts';
        import { HeavyFontAtlas } from './heavy-font-atlas';

        @Singleton()
        export class PdfTraceInterceptor implements MethodInterceptor<{ tag: string }> {
          public intercept(ctx: InvocationContext<{ tag: string }>): unknown {
            return \`[\${ctx.options.tag}]\${String(ctx.proceed())}\`;
          }
        }

        @Lazy()
        @Singleton()
        @Named('high-dpi')
        export class HighDpiPdfExporter implements PdfExporter {
          public static lifecycleLog: string[] = [];
          private initialized = false;

          public constructor(private readonly atlas: HeavyFontAtlas) {}

          @PostConstruct()
          public async warmFonts(): Promise<void> {
            await Promise.resolve();
            this.initialized = true;
            HighDpiPdfExporter.lifecycleLog.push('postConstruct');
          }

          @PreDestroy()
          public async releaseFonts(): Promise<void> {
            await Promise.resolve();
            HighDpiPdfExporter.lifecycleLog.push('preDestroy');
          }

          @UseInterceptor(PdfTraceInterceptor, { tag: 'PDF' })
          public render(docTitle: string): string {
            return \`\${docTitle}:\${this.atlas.fontTag()}:ready=\${String(this.initialized)}\`;
          }
        }

        /**
         * @lazy
         * @singleton
         * @primary
         */
        export class StandardPdfExporter implements PdfExporter {
          public constructor(private readonly atlas: HeavyFontAtlas) {}
          public render(docTitle: string): string {
            return \`std:\${docTitle}:\${this.atlas.fontTag()}\`;
          }
        }

        @Decorator()
        @Priority(10)
        export class WatermarkPdfDecorator implements PdfExporter {
          public constructor(private readonly inner: Delegate<PdfExporter>) {}
          public render(docTitle: string): string {
            return \`WM(\${this.inner.render(docTitle)})\`;
          }
        }
      `
      );
      ws.writeFile(
        'src/invoice-controller.ts',
        `
        import { type AsyncProvider, type Named, Singleton } from '@sateen/cdi';
        import type { OptionalCsvExporter, PdfExporter } from './contracts';
        import type { HighDpiPdfExporter } from './pdf-exporter';

        @Singleton()
        export class InvoiceController {
          public constructor(
            public readonly defaultPdf: AsyncProvider<PdfExporter>,
            public readonly hdPdf: AsyncProvider<Named<PdfExporter, 'high-dpi'>>,
            public readonly concreteHd: AsyncProvider<HighDpiPdfExporter>,
            public readonly innerOptionalCsv: AsyncProvider<OptionalCsvExporter | undefined>,
            public readonly outerOptionalCsv?: AsyncProvider<OptionalCsvExporter>
          ) {}
        }
      `
      );

      const { result, mod } = await ws.generateAndImport<{
        bootstrapAppContainer: () => Promise<{
          invoiceController: {
            defaultPdf: AsyncProvider<{ render(title: string): string }>;
            hdPdf: AsyncProvider<{ render(title: string): string }>;
            concreteHd: AsyncProvider<{ render(title: string): string }>;
            innerOptionalCsv: AsyncProvider<unknown>;
            outerOptionalCsv?: AsyncProvider<unknown>;
          };
          dispose(): Promise<void>;
        }>;
      }>();

      // Verify generated code uses import type at top-level and dynamic import() inside async resolvers
      expect(result.code).toContain("import type { HighDpiPdfExporter, StandardPdfExporter } from './pdf-exporter';");
      expect(result.code).toContain("await import('./pdf-exporter')");
      expect(result.code).toContain("await import('./heavy-font-atlas')");

      const container = await mod.bootstrapAppContainer();
      const ctrl = container.invoiceController;
      expect(ctrl.outerOptionalCsv).toBeUndefined();
      expect(await ctrl.innerOptionalCsv()).toBeUndefined();

      const [hd1, hd2, concreteHd] = await Promise.all([ctrl.hdPdf(), ctrl.hdPdf(), ctrl.concreteHd()]);
      expect(hd1.render('INV-1')).toBe('WM([PDF]INV-1:Helvetica-Embedded:ready=true)');
      expect(hd2.render('INV-2')).toBe('WM([PDF]INV-2:Helvetica-Embedded:ready=true)');
      expect(concreteHd.render('RAW')).toBe('[PDF]RAW:Helvetica-Embedded:ready=true');

      const std = await ctrl.defaultPdf();
      expect(std.render('STD')).toBe('WM(std:STD:Helvetica-Embedded)');

      await container.dispose();

      const pdfModule = (await import(`${ws.rootDir}/src/pdf-exporter.ts`)) as {
        HighDpiPdfExporter: { lifecycleLog: string[] };
      };
      expect(pdfModule.HighDpiPdfExporter.lifecycleLog).toEqual(['postConstruct', 'preDestroy']);
    });
  });

  describe('@Lazy compile-time eager injection guard (EAGER_DEPENDENCY_ON_LAZY_BEAN)', () => {
    it('rejects synchronous direct, Provider<T>, and multi-binding array injection of @Lazy and @lazy beans', () => {
      const expectLazyViolation = (consumerSource: string): void => {
        const ws = createWorkspace();
        ws.writeFile(
          'src/lazy-bean.ts',
          `
          import { Lazy, Singleton } from '@sateen/cdi';
          export interface HeavyChart { draw(): string; }
          @Lazy()
          @Singleton()
          export class WebGlChart implements HeavyChart {
            public draw(): string { return 'webgl'; }
          }
        `
        );
        ws.writeFile('src/consumer.ts', consumerSource);
        let caught: unknown;
        try {
          ws.generate();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(CdiDeploymentError);
        expect((caught as CdiDeploymentError).code).toBe('EAGER_DEPENDENCY_ON_LAZY_BEAN');
      };

      expectLazyViolation(`
        import { Singleton } from '@sateen/cdi';
        import type { HeavyChart } from './lazy-bean';
        @Singleton()
        export class SyncConsumer {
          public constructor(public readonly chart: HeavyChart) {}
        }
      `);

      expectLazyViolation(`
        import { type Provider, Singleton } from '@sateen/cdi';
        import type { HeavyChart } from './lazy-bean';
        @Singleton()
        export class SyncProviderConsumer {
          public constructor(public readonly chart: Provider<HeavyChart>) {}
        }
      `);

      expectLazyViolation(`
        import { Singleton } from '@sateen/cdi';
        import type { HeavyChart } from './lazy-bean';
        @Singleton()
        export class CollectionConsumer {
          public constructor(public readonly charts: readonly HeavyChart[]) {}
        }
      `);
    });

    it('supports @Lazy @Dependent beans with @PostConstruct, @Inject properties, open generics, AsyncProvider externals, and sync undefined Providers', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/lazy-dependent-and-edges.ts',
        `
        import {
          type AsyncProvider,
          type CdiExternals,
          Dependent,
          Inject,
          Lazy,
          PostConstruct,
          PreDestroy,
          type Provider,
          Singleton
        } from '@sateen/cdi';

        export const dependentEvents: string[] = [];

        export interface MissingOptionalPlugin {
          run(): string;
        }

        export interface RemoteEndpointConfig {
          readonly url: string;
        }

        export interface EdgeExternals extends CdiExternals {
          readonly remoteEndpoint: RemoteEndpointConfig;
        }

        @Lazy()
        @Singleton()
        export class ZeroDepLazyMarker {
          public ping(): string {
            return 'pong';
          }
        }

        @Lazy()
        @Singleton()
        export class LazyGenericVault<PayloadType> {
          public wrap(value: PayloadType): readonly [string, PayloadType] {
            return ['vault', value];
          }
        }

        @Singleton()
        export class SyncStampClock {
          public stamp(): string {
            return 't0';
          }
        }

        @Lazy()
        @Dependent()
        export class EphemeralLazyTask {
          private static seq = 0;
          public readonly id = ++EphemeralLazyTask.seq;

          @Inject()
          private readonly clock!: SyncStampClock;

          public constructor(private readonly lazyMarker: ZeroDepLazyMarker) {}

          @PostConstruct()
          public initTask(): void {
            dependentEvents.push(\`init:\${this.id}:\${this.clock.stamp()}:\${this.lazyMarker.ping()}\`);
          }

          @PreDestroy()
          public cleanupTask(): void {
            dependentEvents.push(\`destroy:\${this.id}\`);
          }
        }

        @Singleton()
        export class EdgeLazyCoordinator {
          public constructor(
            public readonly createTask: AsyncProvider<EphemeralLazyTask>,
            public readonly marker: AsyncProvider<ZeroDepLazyMarker>,
            public readonly stringVault: AsyncProvider<LazyGenericVault<string>>,
            public readonly endpointAsync: AsyncProvider<RemoteEndpointConfig>,
            public readonly missingSync: Provider<MissingOptionalPlugin | undefined>
          ) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppScope: (
          ext: { remoteEndpoint: { url: string } },
          overrides?: {
            ephemeralLazyTask?: { id: number };
            zeroDepLazyMarker?: { ping(): string };
          }
        ) => {
          init(): Promise<void>;
          dispose(): Promise<void>;
        };
        resolveEdgeLazyCoordinator: (scope: unknown) => {
          createTask: () => Promise<{ id: number }>;
          marker: () => Promise<{ ping(): string }>;
          stringVault: () => Promise<{ wrap(v: string): readonly [string, string] }>;
          endpointAsync: () => Promise<{ url: string }>;
          missingSync: () => undefined;
        };
      }>();
      const sourceBeansMod = (await import(path.join(ws.rootDir, 'src/lazy-dependent-and-edges.ts'))) as {
        dependentEvents: string[];
      };

      const scope = mod.createAppScope({ remoteEndpoint: { url: 'https://api.internal' } });
      await scope.init();

      const coord = mod.resolveEdgeLazyCoordinator(scope);
      const t1 = await coord.createTask();
      const t2 = await coord.createTask();
      expect(t1.id).toBe(1);
      expect(t2.id).toBe(2);
      expect(sourceBeansMod.dependentEvents).toEqual(['init:1:t0:pong', 'init:2:t0:pong']);

      expect((await coord.marker()).ping()).toBe('pong');
      expect((await coord.stringVault()).wrap('secret')).toEqual(['vault', 'secret']);
      expect((await coord.endpointAsync()).url).toBe('https://api.internal');
      expect(coord.missingSync()).toBeUndefined();

      await scope.dispose();
      expect(sourceBeansMod.dependentEvents).toEqual(['init:1:t0:pong', 'init:2:t0:pong', 'destroy:2', 'destroy:1']);

      // Verify scope overrides also short-circuit @Dependent and @Singleton async resolvers
      const overriddenScope = mod.createAppScope(
        { remoteEndpoint: { url: 'https://override.internal' } },
        {
          ephemeralLazyTask: { id: 999 },
          zeroDepLazyMarker: { ping: () => 'overridden-pong' }
        }
      );
      const overriddenCoord = mod.resolveEdgeLazyCoordinator(overriddenScope);
      expect((await overriddenCoord.createTask()).id).toBe(999);
      expect((await overriddenCoord.marker()).ping()).toBe('overridden-pong');
    });
  });

  describe('esbuild multi-chunk ESM code-splitting and strict tsc verification', () => {
    it('places @Lazy beans and their exclusive dependencies into separate async chunks absent from entry.js', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'package.json',
        JSON.stringify({
          name: 'lazy-splitting-fixture',
          type: 'module',
          sideEffects: false
        })
      );
      ws.writeFile(
        'src/contracts.ts',
        `
        export interface ReportRenderer {
          generate(name: string): string;
        }
      `
      );
      ws.writeFile(
        'src/exclusive-pdf-kernel.ts',
        `
        export class ExclusivePdfKernel {
          public readonly marker = 'EXCLUSIVE_PDF_KERNEL_CHUNK_MARKER_8842';
          public encode(text: string): string {
            return \`\${this.marker}:\${text}\`;
          }
        }
      `
      );
      ws.writeFile(
        'src/lazy-pdf-renderer.ts',
        `
        import { Lazy, Singleton } from '@sateen/cdi';
        import type { ReportRenderer } from './contracts';
        import { ExclusivePdfKernel } from './exclusive-pdf-kernel';

        @Lazy()
        @Singleton()
        export class LazyPdfRenderer implements ReportRenderer {
          public readonly rendererMarker = 'LAZY_PDF_RENDERER_CHUNK_MARKER_9911';
          public constructor(private readonly kernel: ExclusivePdfKernel) {}
          public generate(name: string): string {
            return \`\${this.rendererMarker}->\${this.kernel.encode(name)}\`;
          }
        }
      `
      );
      ws.writeFile(
        'src/dashboard-view.ts',
        `
        import { type AsyncProvider, Singleton } from '@sateen/cdi';
        import type { ReportRenderer } from './contracts';

        @Singleton()
        export class DashboardView {
          public readonly mainMarker = 'MAIN_DASHBOARD_ENTRY_MARKER';
          public constructor(private readonly rendererLoader: AsyncProvider<ReportRenderer>) {}

          public async exportPdf(title: string): Promise<string> {
            const renderer = await this.rendererLoader();
            return renderer.generate(title);
          }
        }
      `
      );

      const genResult = ws.generate();
      const entryPath = ws.writeFile(
        'src/entry.ts',
        `
        import { createAppScope, resolveDashboardView } from './.cdi/index.gen';
        export async function runExport(): Promise<string> {
          const scope = createAppScope();
          return resolveDashboardView(scope).exportPdf('Q4');
        }
      `
      );

      const containerDistEntry = path.resolve(import.meta.dirname, '../../packages/cdi/dist/index.js');
      const containerIndexDts = path.resolve(import.meta.dirname, '../../packages/cdi/dist/index.d.ts');
      const outDir = path.join(ws.rootDir, 'dist-chunks');

      await esbuild.build({
        entryPoints: [entryPath],
        outdir: outDir,
        bundle: true,
        splitting: true,
        format: 'esm',
        target: 'es2022',
        treeShaking: true,
        alias: {
          '@sateen/cdi': containerDistEntry
        }
      });

      const emittedFiles = fs.readdirSync(outDir).filter(f => f.endsWith('.js'));
      expect(emittedFiles.length).toBeGreaterThanOrEqual(2);

      const entryCode = fs.readFileSync(path.join(outDir, 'entry.js'), 'utf8');
      expect(entryCode).toContain('MAIN_DASHBOARD_ENTRY_MARKER');
      expect(entryCode).not.toContain('LAZY_PDF_RENDERER_CHUNK_MARKER_9911');
      expect(entryCode).not.toContain('EXCLUSIVE_PDF_KERNEL_CHUNK_MARKER_8842');

      const asyncChunksCombined = emittedFiles
        .filter(f => f !== 'entry.js')
        .map(f => fs.readFileSync(path.join(outDir, f), 'utf8'))
        .join('\n');
      expect(asyncChunksCombined).toContain('LAZY_PDF_RENDERER_CHUNK_MARKER_9911');
      expect(asyncChunksCombined).toContain('EXCLUSIVE_PDF_KERNEL_CHUNK_MARKER_8842');

      // Execute the bundled multi-chunk ESM entry dynamically to verify runtime chunk loading works end-to-end
      const bundledEntryMod = (await import(path.join(outDir, 'entry.js'))) as {
        runExport: () => Promise<string>;
      };
      expect(await bundledEntryMod.runExport()).toBe(
        'LAZY_PDF_RENDERER_CHUNK_MARKER_9911->EXCLUSIVE_PDF_KERNEL_CHUNK_MARKER_8842:Q4'
      );

      // Verify generated TypeScript compiles with zero diagnostics under strict + verbatimModuleSyntax
      const tsProgram = ts.createProgram([genResult.outputPath], {
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        verbatimModuleSyntax: true,
        noImplicitOverride: true,
        paths: {
          '@sateen/cdi': [containerIndexDts]
        }
      });
      expect(ts.getPreEmitDiagnostics(tsProgram)).toHaveLength(0);
    });
  });

  describe('TestDeployment in-container support for @Lazy and AsyncProvider<T>', () => {
    it('resolves AsyncProvider<T> dependencies and supports getAsync / getByNameAsync on TestDeployment deployments', async () => {
      interface SliceHeavyService {
        compute(): string;
      }

      @Lazy()
      @Singleton()
      class LocalLazyHeavyService implements SliceHeavyService {
        public static boots = 0;
        public constructor() {
          LocalLazyHeavyService.boots += 1;
        }
        public compute(): string {
          return 'slice-lazy-ok';
        }
      }

      @Singleton()
      class LocalSliceFacade {
        public constructor(public readonly heavy: AsyncProvider<SliceHeavyService>) {}
      }

      await using deployment = await TestDeployment.create({ scanDirs: ['src'] })
        .addClasses(LocalLazyHeavyService, LocalSliceFacade)
        .boot();

      // Lazy bean must not be instantiated eagerly during boot()
      expect(LocalLazyHeavyService.boots).toBe(0);
      expect(() => deployment.get(LocalLazyHeavyService)).toThrow(CdiDeploymentError);

      const facade = deployment.get(LocalSliceFacade);
      const resolvedViaProvider = await facade.heavy();
      expect(resolvedViaProvider.compute()).toBe('slice-lazy-ok');
      expect(LocalLazyHeavyService.boots).toBe(1);

      const resolvedViaGetAsync = await deployment.getAsync(LocalLazyHeavyService);
      const resolvedViaNameAsync = await deployment.getByNameAsync<SliceHeavyService>('SliceHeavyService');
      expect(resolvedViaGetAsync).toBe(resolvedViaProvider);
      expect(resolvedViaNameAsync).toBe(resolvedViaProvider);
      expect(LocalLazyHeavyService.boots).toBe(1);
    });

    it('supports child scopes, @Dependent @Lazy lifecycle, dynamic lazy collaborator imports, and optional/external providers in TestDeployment', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/disk-lazy-beans.ts',
        `
        import {
          type AsyncProvider,
          type CdiExternals,
          Decorator,
          type Delegate,
          Dependent,
          Inject,
          type InvocationContext,
          Lazy,
          type MethodInterceptor,
          Named,
          PostConstruct,
          PreDestroy,
          type Provider,
          Scoped,
          Singleton,
          UseInterceptor,
          inject
        } from '@sateen/cdi';

        export interface UnboundPlugin {
          exec(): string;
        }

        export interface TenantGreeting {
          greet(): string;
        }

        export interface DirectLazyPort {
          runPort(): string;
        }

        export interface LazySliceExternals extends CdiExternals {
          readonly regionCode: string;
        }

        @Singleton()
        export class LazyCallTagInterceptor implements MethodInterceptor {
          public intercept(ctx: InvocationContext): unknown {
            return \`intercepted:\${String(ctx.proceed())}\`;
          }
        }

        @Lazy()
        @Singleton()
        export class DiskDirectLazyService implements DirectLazyPort {
          @UseInterceptor(LazyCallTagInterceptor)
          public runPort(): string {
            return 'port-ok';
          }
        }

        @Lazy()
        @Singleton()
        export class DiskTransitiveKernel {
          public version(): string {
            return 'kernel-v3';
          }
        }

        @Singleton()
        export class SyncPrefix {
          public value(): string {
            return 'P';
          }
        }

        @Lazy()
        @Scoped('request')
        @Named('contextual')
        export class RequestLazyGreeting implements TenantGreeting {
          private readonly prefix: SyncPrefix = inject();

          @Inject()
          private readonly kernel!: DiskTransitiveKernel;

          public constructor(private readonly directKernel: DiskTransitiveKernel) {}

          public greet(): string {
            return \`\${this.prefix.value()}:\${this.directKernel.version()}:\${this.kernel.version()}\`;
          }
        }

        @Decorator()
        export class GreetingBracketDecorator implements TenantGreeting {
          public constructor(private readonly inner: Delegate<TenantGreeting>) {}
          public greet(): string {
            return \`[\${this.inner.greet()}]\`;
          }
        }

        @Lazy()
        @Dependent()
        export class LazyEphemeralJob {
          public static log: string[] = [];

          @PostConstruct()
          public onInit(): void {
            LazyEphemeralJob.log.push('init');
          }

          @PreDestroy()
          public onDestroy(): void {
            LazyEphemeralJob.log.push('destroy');
          }
        }

        @Lazy()
        @Dependent()
        export class PlainDependentLazy {
          public ok(): string {
            return 'plain-dependent';
          }
        }

        @Singleton()
        export class DiskLazyEntry {
          public constructor(
            public readonly missingAsync: AsyncProvider<UnboundPlugin | undefined>,
            public readonly missingSync: Provider<UnboundPlugin | undefined>,
            public readonly regionAsync: AsyncProvider<string>
          ) {}
        }
      `
      );

      const diskMod = (await import(path.join(ws.rootDir, 'src/disk-lazy-beans.ts'))) as {
        LazyCallTagInterceptor: new () => object;
        DiskDirectLazyService: new () => { runPort(): string };
        SyncPrefix: new () => { value(): string };
        RequestLazyGreeting: new (...args: never[]) => { greet(): string };
        GreetingBracketDecorator: new (...args: never[]) => { greet(): string };
        LazyEphemeralJob: (new () => object) & { log: string[] };
        PlainDependentLazy: new () => { ok(): string };
        DiskLazyEntry: new (
          ...args: never[]
        ) => {
          missingAsync: () => Promise<undefined>;
          missingSync: () => undefined;
          regionAsync: () => Promise<string>;
        };
      };

      const diskFilePath = path.join(ws.rootDir, 'src/disk-lazy-beans.ts');
      // Intentionally omit DiskTransitiveKernel from addClasses so ensureBaseConstructor dynamically imports it
      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: diskFilePath,
        scanDirs: ['src']
      })
        .addClasses(
          diskMod.LazyCallTagInterceptor,
          diskMod.DiskDirectLazyService,
          diskMod.SyncPrefix,
          diskMod.RequestLazyGreeting,
          diskMod.GreetingBracketDecorator,
          diskMod.LazyEphemeralJob,
          diskMod.PlainDependentLazy,
          diskMod.DiskLazyEntry
        )
        .bindExternals({ regionCode: 'eu-central-1' })
        .boot();

      const directPort = await deployment.getByNameAsync<{ runPort(): string }>('DirectLazyPort');
      expect(directPort.runPort()).toBe('intercepted:port-ok');

      const entry = deployment.get(diskMod.DiskLazyEntry);
      expect(await entry.missingAsync()).toBeUndefined();
      expect(entry.missingSync()).toBeUndefined();
      expect(await entry.regionAsync()).toBe('eu-central-1');

      await deployment.getAsync(diskMod.LazyEphemeralJob);
      expect(diskMod.LazyEphemeralJob.log).toEqual(['init']);

      const plainDep = await deployment.getByNameAsync<{ ok(): string }>('PlainDependentLazy');
      expect(plainDep.ok()).toBe('plain-dependent');

      // Qualifier mismatch on constructor lookup falls through to lookupByNameAsync or throws MISSING_BINDING
      await expect(deployment.getAsync(diskMod.PlainDependentLazy, 'wrongQualifier')).rejects.toThrow(
        CdiDeploymentError
      );
      await expect(deployment.getAsync(diskMod.DiskDirectLazyService, undefined)).resolves.toBeDefined();

      // Fallback lookup by constructor name when passed an unindexed class sharing the target's name
      const NamedSynthetic = {
        PlainDependentLazy: class PlainDependentLazy {
          public ok(): string {
            return '';
          }
        }
      };
      const viaFallback = await deployment.getAsync(NamedSynthetic.PlainDependentLazy);
      expect(viaFallback.ok()).toBe('plain-dependent');

      await using reqScope = deployment.beginScope('request');
      const byCtor = await reqScope.getAsync(diskMod.RequestLazyGreeting);
      expect(byCtor.greet()).toBe('P:kernel-v3:kernel-v3');

      const byQualifiedInterface = await reqScope.getByNameAsync<{ greet(): string }>('TenantGreeting', 'contextual');
      expect(byQualifiedInterface.greet()).toBe('[P:kernel-v3:kernel-v3]');

      await deployment.dispose();
      expect(diskMod.LazyEphemeralJob.log).toEqual(['init', 'destroy']);
    });
  });
});
