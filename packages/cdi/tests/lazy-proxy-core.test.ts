/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as esbuild from 'esbuild';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { CdiBuilder, dep } from '../src/builder';
import {
  AsyncContractInspector,
  BeanGraphBuilder,
  formatNonAsyncMembersReason,
  generateContainer,
  TreeShakableCodeEmitter,
  TsAstSourceParser,
  TypeCheckerFallbackResolver,
  WorkspaceModuleResolver
} from '../src/codegen';
import {
  CdiDeploymentError,
  createLazyBeanProxy,
  Dependent,
  defineContract,
  getBeanMetadata,
  Lazy,
  PostConstruct,
  Singleton
} from '../src/index';

describe('3-Tier First-Class Lazy Client Proxy & AsyncProvider<T> Core', () => {
  const tempDirs: string[] = [];

  const createWorkspace = (prefix = 'sateen-lazy-core-'): string => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    tempDirs.push(dir);
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'lazy-core-fixture', type: 'module', sideEffects: false }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          verbatimModuleSyntax: true,
          noImplicitOverride: true
        }
      }),
      'utf8'
    );
    return dir;
  };

  const writeWsFile = (rootDir: string, relPath: string, content: string): string => {
    const abs = path.join(rootDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    return abs;
  };

  const assertStrictTypeCheck = (rootDir: string, entryFiles: readonly string[]): void => {
    const cdiSrcEntry = path.resolve(import.meta.dirname, '../src/index.ts');
    const program = ts.createProgram(entryFiles, {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      verbatimModuleSyntax: true,
      noImplicitOverride: true,
      baseUrl: rootDir,
      paths: {
        '@sateen/cdi': [cdiSrcEntry]
      }
    });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    const messages = diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
    expect(messages).toEqual([]);
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  describe('Lazy<T> brand, widened @Lazy() decorator, and createLazyBeanProxy', () => {
    it('supports @Lazy() on classes, fields, and legacy constructor parameters without corrupting class metadata', () => {
      @Lazy()
      @Singleton()
      class LazyService {
        public async run(): Promise<string> {
          return 'ok';
        }
      }

      @Singleton()
      class ConsumerService {
        public constructor(public readonly svc: Lazy<LazyService>) {}
      }

      // Invoke legacy parameter decorator call shape (target, undefined, parameterIndex)
      const paramDecorator = Lazy();
      paramDecorator(ConsumerService, undefined, 0);

      expect(getBeanMetadata(LazyService)?.lazy).toBe(true);
      expect(getBeanMetadata(ConsumerService)?.lazy).toBe(false);
    });

    it('creates non-thenable method-stub and dynamic lazy proxies with optional dependent memoization', async () => {
      interface AsyncCalculator {
        add(left: number, right: number): Promise<number>;
      }

      let loadCount = 0;
      const createTarget = async (): Promise<AsyncCalculator> => {
        const instanceId = ++loadCount;
        return {
          add: async (left: number, right: number): Promise<number> => left + right + instanceId * 100
        };
      };

      const stubProxy = createLazyBeanProxy<AsyncCalculator>(createTarget, ['add']);
      expect(loadCount).toBe(0);
      expect(Reflect.get(stubProxy, 'then')).toBeUndefined();
      // Promise assimilation must return the proxy itself without triggering loader
      expect(await Promise.resolve(stubProxy)).toBe(stubProxy);
      expect(loadCount).toBe(0);
      expect(await stubProxy.add(2, 3)).toBe(105);
      expect(await stubProxy.add(2, 3)).toBe(205);

      const memoizedStub = createLazyBeanProxy<AsyncCalculator>(createTarget, ['add'], { memoize: true });
      expect(await memoizedStub.add(1, 1)).toBe(302);
      expect(await memoizedStub.add(1, 2)).toBe(303);

      let dynLoads = 0;
      const dynamicProxy = createLazyBeanProxy<AsyncCalculator>(async () => {
        dynLoads += 1;
        return { add: async (a, b) => a + b };
      });
      expect(Reflect.get(dynamicProxy, 'then')).toBeUndefined();
      expect(Reflect.get(dynamicProxy, 'catch')).toBeUndefined();
      expect(Reflect.get(dynamicProxy, 'finally')).toBeUndefined();
      expect(Reflect.get(dynamicProxy, Symbol.toStringTag)).toBeUndefined();
      expect(await Promise.resolve(dynamicProxy)).toBe(dynamicProxy);
      expect(dynLoads).toBe(0);
      expect(await dynamicProxy.add(4, 5)).toBe(9);
      expect(dynLoads).toBe(1);
    });
  });

  describe('CdiBuilder dep.lazy(...) parity', () => {
    it('defers singleton/dependent instantiation, breaks cycles, and supports qualifiers and lazy bindings', async () => {
      interface DocumentExporter {
        exportDoc(id: string): Promise<string>;
      }
      const DocumentExporterToken = defineContract<DocumentExporter>('DocumentExporter');

      const events: string[] = [];

      @Singleton()
      class HeavyPdfExporter implements DocumentExporter {
        public constructor() {
          events.push('construct:pdf');
        }
        @PostConstruct()
        public init(): void {
          events.push('postConstruct:pdf');
        }
        public async exportDoc(id: string): Promise<string> {
          return `pdf:${id}`;
        }
      }

      @Dependent()
      class EphemeralAsyncWorker {
        private static seq = 0;
        private readonly id = ++EphemeralAsyncWorker.seq;
        public async describe(): Promise<string> {
          return `worker-${this.id}`;
        }
      }

      @Singleton()
      class ReportFacade {
        public constructor(
          private readonly exporter: DocumentExporter,
          private readonly worker: EphemeralAsyncWorker
        ) {
          events.push('construct:facade');
        }
        public async run(docId: string): Promise<string> {
          const doc = await this.exporter.exportDoc(docId);
          const w1 = await this.worker.describe();
          const w2 = await this.worker.describe();
          return `${doc}|${w1}=${w2}`;
        }
      }

      await using container = await CdiBuilder.create()
        .bind(DocumentExporterToken, HeavyPdfExporter, [], { qualifier: 'pdf', lazy: true })
        .bindClass(EphemeralAsyncWorker)
        .bindClass(ReportFacade, [
          dep.lazy(DocumentExporterToken, { qualifier: 'pdf', methods: ['exportDoc'] }),
          dep.lazy(EphemeralAsyncWorker)
        ])
        .boot();

      // Neither lazy singleton nor dependent worker is constructed during boot
      expect(events).toEqual([]);

      const facade = container.get(ReportFacade);
      expect(events).toEqual(['construct:facade']);

      const result = await facade.run('INV-7');
      expect(result).toBe('pdf:INV-7|worker-1=worker-1');
      expect(events).toEqual(['construct:facade', 'construct:pdf', 'postConstruct:pdf']);
    });

    it('breaks circular singleton dependencies via dep.lazy(...)', async () => {
      class AlphaService {
        public constructor(private readonly beta: BetaService) {}
        public async pingBeta(): Promise<string> {
          return `alpha->${await this.beta.pong()}`;
        }
        public async label(): Promise<string> {
          return 'alpha';
        }
      }
      class BetaService {
        public constructor(private readonly alpha: AlphaService) {}
        public async pong(): Promise<string> {
          return `beta->${await this.alpha.label()}`;
        }
      }

      await using container = await CdiBuilder.create()
        .bindClass(AlphaService, [dep.lazy(BetaService)])
        .bindClass(BetaService, [dep.lazy(AlphaService)])
        .boot();

      expect(await container.get(AlphaService).pingBeta()).toBe('alpha->beta->alpha');
    });
  });

  describe('AsyncContractInspector (AST fast path & TypeChecker fallback)', () => {
    it('classifies 100%-async interfaces, abstract/concrete classes, inheritance, and non-async violations', () => {
      const rootDir = createWorkspace('sateen-inspector-');
      const contractsPath = writeWsFile(
        rootDir,
        'src/contracts.ts',
        `
        export interface BaseAsyncPort {
          ping(): Promise<string>;
        }
        export interface FullAsyncPort extends BaseAsyncPort {
          fetch(id: string): PromiseLike<number>;
        }
        export interface EmptyMarker {}
        export interface BadPropertyPort {
          readonly version: string;
          run(): Promise<void>;
        }
        export interface BadVoidPort {
          fire(): void;
          run(): Promise<void>;
        }
        export interface BadGetterPort {
          get label(): string;
          run(): Promise<void>;
        }
        export interface BadThenPort {
          then(): Promise<void>;
        }
        export abstract class AsyncBaseClass {
          protected secret = 1;
          private readonly internalId = 'x';
          public static readonly VERSION = '1';
          public abstract execute(): Promise<string>;
        }
        export class CleanConcreteAsync extends AsyncBaseClass {
          #hidden = true;
          public constructor(private readonly tag: string) {
            super();
          }
          private helper(): string {
            return String(this.#hidden) + this.tag;
          }
          public async execute(): Promise<string> {
            return this.helper();
          }
        }
        export class BadCtorPropClass {
          public constructor(public readonly id: string) {}
          public async run(): Promise<string> {
            return this.id;
          }
        }
        export class InferredAsyncClass {
          public compute() {
            return Promise.resolve('inferred');
          }
        }
        export interface MixedService {
          readonly version: string;
          fetch(id: string): Promise<string>;
          reset(): void;
        }
        export type AsyncOnlySlice = Pick<MixedService, 'fetch'>;
        export type BadPickedSlice = Pick<MixedService, 'fetch' | 'version'>;
        export interface FuncPropAsyncPort {
          readonly run: () => Promise<string>;
          paren(): (Promise<string>);
          unionAsync(): Promise<string> | PromiseLike<number>;
        }
        export interface BadSignaturePort {
          (): Promise<void>;
          new (): BadSignaturePort;
          [key: string]: Promise<void>;
          unionMixed(): Promise<string> | string;
        }
        export abstract class AbstractUntypedBad {
          public abstract run();
          public get label(): string { return 'x'; }
          public [key: string]: unknown;
          public then(): Promise<void> { return Promise.resolve(); }
        }
        export interface CustomPromise<ValueType> extends Promise<ValueType> {}
        export interface CustomPromisePort {
          load(): CustomPromise<string>;
        }
        export namespace Billing {
          export type AsyncBillingSlice = Pick<MixedService, 'fetch'>;
        }
        export class InlinePickConsumer {
          public constructor(
            private readonly svc: Pick<MixedService, 'fetch'>
          ) {
            void this.svc;
          }
        }
      `
      );

      const parser = new TsAstSourceParser();
      const resolver = new WorkspaceModuleResolver(rootDir, parser, undefined, [path.join(rootDir, 'src')]);
      const parsed = resolver.getParsedFile(contractsPath);
      if (parsed === undefined) {
        throw new Error('Expected parsed contracts file');
      }
      const tcResolver = new TypeCheckerFallbackResolver();
      const inspector = new AsyncContractInspector(resolver, {
        getProgram: () =>
          tcResolver.getOrCreateProgram([parsed], {
            rootDir
          })
      });

      const inspect = (name: string) =>
        inspector.inspectContract({ kind: 'symbol', symbolId: `${contractsPath}#${name}`, typeArgs: [] });

      expect(inspect('FullAsyncPort')).toEqual({
        proxyable: true,
        asyncMethods: ['fetch', 'ping'],
        nonAsyncMembers: []
      });
      const emptyAnalysis = inspect('EmptyMarker');
      expect(emptyAnalysis).toEqual({
        proxyable: false,
        asyncMethods: [],
        nonAsyncMembers: []
      });
      expect(formatNonAsyncMembersReason(emptyAnalysis)).toContain('no public async');
      expect(inspect('BadPropertyPort')).toEqual({
        proxyable: false,
        asyncMethods: ['run'],
        nonAsyncMembers: ['version']
      });
      expect(inspect('BadVoidPort')).toEqual({
        proxyable: false,
        asyncMethods: ['run'],
        nonAsyncMembers: ['fire']
      });
      expect(inspect('BadGetterPort')).toEqual({
        proxyable: false,
        asyncMethods: ['run'],
        nonAsyncMembers: ['label']
      });
      expect(inspect('BadThenPort')).toEqual({
        proxyable: false,
        asyncMethods: [],
        nonAsyncMembers: ['then']
      });
      expect(inspect('CleanConcreteAsync')).toEqual({
        proxyable: true,
        asyncMethods: ['execute'],
        nonAsyncMembers: []
      });
      expect(inspect('BadCtorPropClass')).toEqual({
        proxyable: false,
        asyncMethods: ['run'],
        nonAsyncMembers: ['id']
      });
      // TypeChecker fallback cases: inferred return type, Pick<...>, CustomPromise, namespaced alias, inline call-site type
      expect(inspect('InferredAsyncClass')).toEqual({
        proxyable: true,
        asyncMethods: ['compute'],
        nonAsyncMembers: []
      });
      expect(inspect('AsyncOnlySlice')).toEqual({
        proxyable: true,
        asyncMethods: ['fetch'],
        nonAsyncMembers: []
      });
      expect(inspect('BadPickedSlice')).toEqual({
        proxyable: false,
        asyncMethods: ['fetch'],
        nonAsyncMembers: ['version']
      });
      expect(inspect('FuncPropAsyncPort')).toEqual({
        proxyable: true,
        asyncMethods: ['paren', 'run', 'unionAsync'],
        nonAsyncMembers: []
      });
      expect(inspect('BadSignaturePort').proxyable).toBe(false);
      expect(inspect('BadSignaturePort').nonAsyncMembers).toEqual(['[call]', '[construct]', '[index]', 'unionMixed']);
      expect(inspect('AbstractUntypedBad').proxyable).toBe(false);
      expect(inspect('AbstractUntypedBad').nonAsyncMembers).toEqual(['[index]', 'label', 'run', 'then']);
      expect(inspect('CustomPromisePort')).toEqual({
        proxyable: true,
        asyncMethods: ['load'],
        nonAsyncMembers: []
      });
      expect(inspect('Billing.AsyncBillingSlice')).toEqual({
        proxyable: true,
        asyncMethods: ['fetch'],
        nonAsyncMembers: []
      });
      const contractsText = fs.readFileSync(contractsPath, 'utf8');
      const inlineOffset = contractsText.indexOf('private readonly svc');
      expect(
        inspector.inspectContract(
          { kind: 'symbol', symbolId: `${contractsPath}#Pick`, typeArgs: [] },
          { referenceFilePath: contractsPath, referenceOffset: inlineOffset }
        )
      ).toEqual({
        proxyable: true,
        asyncMethods: ['fetch'],
        nonAsyncMembers: []
      });
    });
  });

  describe('Graph validation, single-file + chunked directory emit, and esbuild code-splitting across all 3 tiers', () => {
    it('supports Tier 1 transparent @Lazy() proxies, Tier 2 consumer Lazy<T> code-splitting, and Tier 3 AsyncProvider<T> with strict tsc & esbuild splitting', async () => {
      const rootDir = createWorkspace('sateen-3tier-split-');
      writeWsFile(
        rootDir,
        'src/contracts.ts',
        `
        export interface PdfExporter {
          exportPdf(title: string): Promise<string>;
        }
        export interface AnalyticsClient {
          track(eventName: string): Promise<string>;
        }
        export interface SyncChartEngine {
          readonly version: string;
          render(name: string): string;
        }
      `
      );
      writeWsFile(
        rootDir,
        'src/tier1-pdf.ts',
        `
        import { Decorator, type Delegate, Lazy, PostConstruct, Priority, Singleton } from '@sateen/cdi';
        import type { PdfExporter } from './contracts';

        @Lazy()
        @Singleton()
        export class HeavyPdfExporter implements PdfExporter {
          public readonly implOnlyProp = 'TIER1_PDF_CHUNK_MARKER_1001';
          public syncImplHelper(): string {
            return 'not-on-contract';
          }
          private initCount = 0;

          @PostConstruct()
          public async warm(): Promise<void> {
            this.initCount += 1;
          }

          public async exportPdf(title: string): Promise<string> {
            return \`\${this.implOnlyProp}:\${title}:init=\${this.initCount}\`;
          }
        }

        @Decorator()
        @Priority(10)
        export class WatermarkPdfDecorator implements PdfExporter {
          public constructor(private readonly inner: Delegate<PdfExporter>) {}
          public async exportPdf(title: string): Promise<string> {
            return \`WM(\${await this.inner.exportPdf(title)})\`;
          }
        }
      `
      );
      writeWsFile(
        rootDir,
        'src/tier2-analytics.ts',
        `
        import { Named, PostConstruct, Singleton } from '@sateen/cdi';
        import type { AnalyticsClient } from './contracts';

        @Singleton()
        @Named('v2')
        export class HeavyAnalyticsClient implements AnalyticsClient {
          public static constructed = 0;
          private readonly marker = 'TIER2_ANALYTICS_CHUNK_MARKER_2002';

          public constructor() {
            HeavyAnalyticsClient.constructed += 1;
          }

          @PostConstruct()
          public onReady(): void {
            HeavyAnalyticsClient.constructed += 10;
          }

          public async track(eventName: string): Promise<string> {
            return \`\${this.marker}:\${eventName}\`;
          }
        }
      `
      );
      writeWsFile(
        rootDir,
        'src/tier3-chart.ts',
        `
        import { Lazy, Singleton } from '@sateen/cdi';
        import type { SyncChartEngine } from './contracts';

        @Lazy()
        @Singleton()
        export class HeavySyncChartEngine implements SyncChartEngine {
          public readonly version = '3.0';
          public render(name: string): string {
            return \`TIER3_CHART_CHUNK_MARKER_3003:\${name}\`;
          }
        }
      `
      );
      writeWsFile(
        rootDir,
        'src/app-controller.ts',
        `
        import { type AsyncProvider, Inject, Lazy, type Named, Singleton } from '@sateen/cdi';
        import type { AnalyticsClient, PdfExporter, SyncChartEngine } from './contracts';

        @Singleton()
        export class AppController {
          public readonly entryMarker = 'MAIN_APP_ENTRY_MARKER_0000';

          @Inject()
          @Lazy()
          private readonly fieldAnalytics!: Named<AnalyticsClient, 'v2'>;

          public constructor(
            private readonly pdf: PdfExporter,
            private readonly analytics: Lazy<Named<AnalyticsClient, 'v2'>>,
            private readonly chartLoader: AsyncProvider<SyncChartEngine>
          ) {}

          public async runAll(): Promise<readonly string[]> {
            const pdfOut = await this.pdf.exportPdf('Q4');
            const analyticsOut = await this.analytics.track('checkout');
            const fieldOut = await this.fieldAnalytics.track('field');
            const chart = await this.chartLoader();
            return [pdfOut, analyticsOut, fieldOut, chart.render('revenue')];
          }
        }
      `
      );

      // 1. Test chunked directory output (default)
      const dirResult = generateContainer({ rootDir, scan: ['src'], output: 'src/.cdi' });
      assertStrictTypeCheck(rootDir, [dirResult.outputPath]);

      // 2. Test single-file output
      const singleOut = path.join(rootDir, 'src/single-container.gen.ts');
      const singleResult = generateContainer({ rootDir, scan: ['src'], output: singleOut });
      assertStrictTypeCheck(rootDir, [singleOut]);

      expect(singleResult.code).toContain("import type { HeavyPdfExporter } from './tier1-pdf';");
      expect(singleResult.code).toContain("import type { HeavyAnalyticsClient } from './tier2-analytics';");
      expect(singleResult.code).toContain("import type { HeavySyncChartEngine } from './tier3-chart';");
      expect(singleResult.code).toContain('createLazyBeanProxy(');
      expect(singleResult.code).toContain("await import('./tier1-pdf')");
      expect(singleResult.code).toContain("await import('./tier2-analytics')");

      // 3. Verify esbuild --splitting separates ALL 3 lazy targets into async chunks
      const entryPath = writeWsFile(
        rootDir,
        'src/entry.ts',
        `
        import { bootstrapAppContainer } from './.cdi/index.gen';
        export async function runEntry(): Promise<readonly string[]> {
          const container = await bootstrapAppContainer();
          return container.appController.runAll();
        }
      `
      );
      const outDir = path.join(rootDir, 'dist-chunks');
      await esbuild.build({
        entryPoints: [entryPath],
        outdir: outDir,
        bundle: true,
        splitting: true,
        format: 'esm',
        target: 'es2022',
        treeShaking: true,
        alias: {
          '@sateen/cdi': path.resolve(import.meta.dirname, '../src/index.ts')
        }
      });

      const jsFiles = fs.readdirSync(outDir).filter(f => f.endsWith('.js'));
      expect(jsFiles.length).toBeGreaterThanOrEqual(2);
      const entryBundle = fs.readFileSync(path.join(outDir, 'entry.js'), 'utf8');
      expect(entryBundle).toContain('MAIN_APP_ENTRY_MARKER_0000');
      expect(entryBundle).not.toContain('TIER1_PDF_CHUNK_MARKER_1001');
      expect(entryBundle).not.toContain('TIER2_ANALYTICS_CHUNK_MARKER_2002');
      expect(entryBundle).not.toContain('TIER3_CHART_CHUNK_MARKER_3003');

      const entryMod = (await import(path.join(outDir, 'entry.js'))) as {
        runEntry: () => Promise<readonly string[]>;
      };
      const outputs = await entryMod.runEntry();
      expect(outputs).toEqual([
        'WM(TIER1_PDF_CHUNK_MARKER_1001:Q4:init=1)',
        'TIER2_ANALYTICS_CHUNK_MARKER_2002:checkout',
        'TIER2_ANALYTICS_CHUNK_MARKER_2002:field',
        'TIER3_CHART_CHUNK_MARKER_3003:revenue'
      ]);
    });

    it('rejects non-async Tier 1 & Tier 2 lazy proxy injections with EAGER_DEPENDENCY_ON_LAZY_BEAN naming exact offending members', () => {
      const expectViolation = (files: Record<string, string>, expectedSnippets: readonly string[]): void => {
        const rootDir = createWorkspace('sateen-lazy-reject-');
        for (const [rel, content] of Object.entries(files)) {
          writeWsFile(rootDir, rel, content);
        }
        let caught: unknown;
        try {
          generateContainer({ rootDir, scan: ['src'], output: 'src/container.gen.ts' });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(CdiDeploymentError);
        const cdiErr = caught as CdiDeploymentError;
        expect(cdiErr.code).toBe('EAGER_DEPENDENCY_ON_LAZY_BEAN');
        for (const snippet of expectedSnippets) {
          expect(cdiErr.message).toContain(snippet);
        }
      };

      // Tier 1: @Lazy() bean with sync method + public property
      expectViolation(
        {
          'src/app.ts': `
            import { Lazy, Singleton } from '@sateen/cdi';
            export interface ChartContract {
              readonly version: string;
              drawSync(): string;
              exportAsync(): Promise<string>;
            }
            @Lazy()
            @Singleton()
            export class WebGlChart implements ChartContract {
              public readonly version = '1.0';
              public drawSync(): string { return 'ok'; }
              public async exportAsync(): Promise<string> { return 'ok'; }
            }
            @Singleton()
            export class Dashboard {
              public constructor(private readonly chart: ChartContract) {}
            }
          `
        },
        ['drawSync', 'version', 'AsyncProvider<ChartContract>']
      );

      // Tier 2: explicit Lazy<T> on non-@Lazy() bean with void method
      expectViolation(
        {
          'src/app.ts': `
            import { type Lazy, Singleton } from '@sateen/cdi';
            export interface LoggerPort {
              log(msg: string): void;
              flush(): Promise<void>;
            }
            @Singleton()
            export class ConsoleLogger implements LoggerPort {
              public log(_msg: string): void {}
              public async flush(): Promise<void> {}
            }
            @Singleton()
            export class OrderService {
              public constructor(private readonly logger: Lazy<LoggerPort>) {}
            }
          `
        },
        ['log', 'AsyncProvider<LoggerPort>']
      );

      // Tier 2: explicit Lazy<T> on empty marker interface (0 async methods)
      expectViolation(
        {
          'src/app.ts': `
            import { type Lazy, Singleton } from '@sateen/cdi';
            export interface EmptyTag {}
            @Singleton()
            export class TagImpl implements EmptyTag {}
            @Singleton()
            export class Consumer {
              public constructor(private readonly tag: Lazy<EmptyTag>) {}
            }
          `
        },
        ['no public async', 'AsyncProvider<EmptyTag>']
      );
    });

    it('supports @Dependent() lazy proxy memoization and @RequestScoped({ proxy: true }) @Lazy() ambient dispatch in generated containers', () => {
      const rootDir = createWorkspace('sateen-lazy-scopes-');
      writeWsFile(
        rootDir,
        'src/scoped-lazy.ts',
        `
        import { Dependent, Lazy, RequestScoped, Singleton } from '@sateen/cdi';

        export interface DepAsyncPort {
          run(): Promise<string>;
        }

        @Lazy()
        @Dependent()
        export class DepAsyncImpl implements DepAsyncPort {
          public async run(): Promise<string> {
            return 'dep';
          }
        }

        @Lazy()
        @RequestScoped({ proxy: true })
        export class RequestAsyncService {
          public async handle(): Promise<string> {
            return 'req';
          }
        }

        @Singleton()
        export class Coordinator {
          public constructor(
            public readonly dep: DepAsyncPort,
            public readonly req: RequestAsyncService
          ) {}
        }
      `
      );

      const parser = new TsAstSourceParser();
      const resolver = new WorkspaceModuleResolver(rootDir, parser, undefined, [path.join(rootDir, 'src')]);
      const parsed = resolver.getParsedFile(path.join(rootDir, 'src/scoped-lazy.ts'));
      if (parsed === undefined) {
        throw new Error('Expected parsed scoped-lazy file');
      }
      const graph = new BeanGraphBuilder(resolver).build([parsed]);
      const emitter = new TreeShakableCodeEmitter();
      const singlePath = path.join(rootDir, 'src/out.gen.ts');
      const code = emitter.emit(graph, { outputFilePath: singlePath });
      fs.writeFileSync(singlePath, code, 'utf8');

      expect(code).toContain('{ memoize: true }');
      expect(code).toContain('requireActiveScope(');
      expect(code).not.toContain('createNormalScopeProxy');
      assertStrictTypeCheck(rootDir, [singlePath]);
    });

    it('preserves qualifiers in both Lazy<Named<T, Q>> and Named<Lazy<T>, Q> and @Lazy() parameter decorators', () => {
      const rootDir = createWorkspace('sateen-lazy-qual-');
      const filePath = writeWsFile(
        rootDir,
        'src/qual-lazy.ts',
        `
        import { type Lazy, Lazy as LazyDec, Named, Singleton } from '@sateen/cdi';

        export interface InvoiceMailer {
          send(id: string): Promise<string>;
        }

        @Singleton()
        @Named('v1')
        export class LegacyMailer implements InvoiceMailer {
          public async send(id: string): Promise<string> {
            return 'v1:' + id;
          }
        }

        @Singleton()
        @Named('v2')
        export class ModernMailer implements InvoiceMailer {
          public async send(id: string): Promise<string> {
            return 'v2:' + id;
          }
        }

        @Singleton()
        export class BillingDispatcher {
          public constructor(
            public readonly inner: Lazy<Named<InvoiceMailer, 'v2'>>,
            public readonly outer: Named<Lazy<InvoiceMailer>, 'v2'>,
            @LazyDec() @Named('v1') public readonly decorated: InvoiceMailer
          ) {}
        }
      `
      );

      const parser = new TsAstSourceParser();
      const resolver = new WorkspaceModuleResolver(rootDir, parser, undefined, [path.join(rootDir, 'src')]);
      const parsed = resolver.getParsedFile(filePath);
      if (parsed === undefined) {
        throw new Error('Expected parsed qual-lazy file');
      }
      const graph = new BeanGraphBuilder(resolver).build([parsed]);
      const dispatcher = graph.beans.get(`${filePath}#BillingDispatcher`);
      expect(dispatcher).toBeDefined();
      expect(dispatcher?.dependencies).toHaveLength(3);
      for (const d of dispatcher?.dependencies ?? []) {
        expect(d.kind).toBe('bean');
        if (d.kind === 'bean') {
          expect(d.lazyProxy).toBe(true);
          expect(d.explicitLazyProxy).toBe(true);
          expect(d.lazyProxyMethods).toEqual(['send']);
        }
      }
      const firstDep = dispatcher?.dependencies[0];
      const secondDep = dispatcher?.dependencies[1];
      const thirdDep = dispatcher?.dependencies[2];
      expect(firstDep?.kind === 'bean' && firstDep.beanId).toBe(`${filePath}#ModernMailer`);
      expect(secondDep?.kind === 'bean' && secondDep.beanId).toBe(`${filePath}#ModernMailer`);
      expect(thirdDep?.kind === 'bean' && thirdDep.beanId).toBe(`${filePath}#LegacyMailer`);
      expect(graph.beans.get(`${filePath}#ModernMailer`)?.requiresDynamicImport).toBe(true);
      expect(graph.beans.get(`${filePath}#LegacyMailer`)?.requiresDynamicImport).toBe(true);
    });
  });
});
