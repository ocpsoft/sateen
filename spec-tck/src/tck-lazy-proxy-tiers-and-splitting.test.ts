/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CdiDeploymentError,
  type ContainerScope,
  createLazyBeanProxy,
  Dependent,
  defineContract,
  PostConstruct,
  runInScope,
  Singleton
} from '@sateen/cdi';
import { CdiBuilder, dep } from '@sateen/cdi/builder';
import { AsyncContractInspector, formatNonAsyncMembersReason, generateContainer } from '@sateen/cdi/codegen';
import * as esbuild from 'esbuild';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('CDI 3-Tier Lazy Proxies, AsyncProvider<T>, CdiBuilder dep.lazy, and Code-Splitting', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-lazy-tiers-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('createLazyBeanProxy runtime semantics', () => {
    it('defers loader invocation, forwards method calls with this binding, resists Promise assimilation, and supports memoize for @Dependent', async () => {
      let loadCount = 0;
      const createService = () => {
        loadCount += 1;
        const id = loadCount;
        return {
          prefix: `svc-${id}`,
          async format(label: string): Promise<string> {
            return `${this.prefix}:${label}`;
          },
          async count(): Promise<number> {
            return id;
          }
        };
      };

      // Method-stub mode (non-memoized): loader runs on each call
      const stubProxy = createLazyBeanProxy(async () => createService(), ['format', 'count']);
      expect(loadCount).toBe(0);
      expect(await Promise.resolve(stubProxy)).toBe(stubProxy);
      expect((stubProxy as Record<string, unknown>).then).toBeUndefined();
      expect(await stubProxy.format('inv-1')).toBe('svc-1:inv-1');
      expect(await stubProxy.count()).toBe(2);
      expect(loadCount).toBe(2);

      // Method-stub mode (memoized): loader runs once and shares instance across calls
      const memoizedStub = createLazyBeanProxy(async () => createService(), ['format', 'count'], { memoize: true });
      expect(await memoizedStub.format('a')).toBe('svc-3:a');
      expect(await memoizedStub.count()).toBe(3);
      expect(loadCount).toBe(3);

      // Fallback Proxy mode (no methodNames): omits then/catch/finally and symbol keys
      const fallbackProxy = createLazyBeanProxy(async () => createService(), undefined, { memoize: true });
      expect(await Promise.resolve(fallbackProxy)).toBe(fallbackProxy);
      expect((fallbackProxy as Record<string, unknown>).then).toBeUndefined();
      expect((fallbackProxy as Record<string, unknown>).catch).toBeUndefined();
      expect((fallbackProxy as Record<string, unknown>).finally).toBeUndefined();
      expect((fallbackProxy as Record<symbol, unknown>)[Symbol.toStringTag]).toBeUndefined();
      expect(await fallbackProxy.format('proxy-ok')).toBe('svc-4:proxy-ok');
      expect(await fallbackProxy.count()).toBe(4);
      expect(loadCount).toBe(4);
    });
  });

  describe('Tier 1: Transparent @Lazy() proxies across single-file and chunked directory emitters', () => {
    it('transparently proxies 100%-async @Lazy() interfaces, concrete classes, abstract classes, @Produces, @Dependent, @Scoped, @Decorator, and @UseInterceptor', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/contracts.ts',
        `
        export interface AsyncPdfExporter {
          renderPdf(title: string): Promise<string>;
        }

        export interface AsyncAuditSink {
          record(entry: string): Promise<string>;
        }

        export interface AsyncTenantFormatter {
          formatTenant(name: string): Promise<string>;
        }

        export abstract class AsyncArchiveEngine {
          public abstract archive(docId: string): Promise<string>;
        }
      `
      );
      ws.writeFile(
        'src/lazy-services.ts',
        `
        import {
          Decorator,
          type Delegate,
          defineScope,
          Dependent,
          type InvocationContext,
          Lazy,
          type MethodInterceptor,
          PostConstruct,
          PreDestroy,
          Produces,
          Singleton,
          UseInterceptor
        } from '@sateen/cdi';
        import {
          AsyncArchiveEngine,
          type AsyncAuditSink,
          type AsyncPdfExporter,
          type AsyncTenantFormatter
        } from './contracts';

        export const RequestContextScoped = defineScope('request', { proxy: true });
        export const lazyEvents: string[] = [];

        @Singleton()
        export class TraceAsyncInterceptor implements MethodInterceptor {
          public async intercept(ctx: InvocationContext): Promise<unknown> {
            const inner = await ctx.proceed();
            return \`[traced]\${String(inner)}\`;
          }
        }

        @Lazy()
        @Singleton()
        export class PdfExporterImpl implements AsyncPdfExporter {
          private readonly engineTag = 'pdf-v2';

          @PostConstruct()
          public async init(): Promise<void> {
            lazyEvents.push('pdf:init');
          }

          @PreDestroy()
          public async shutdown(): Promise<void> {
            lazyEvents.push('pdf:destroy');
          }

          @UseInterceptor(TraceAsyncInterceptor)
          public async renderPdf(title: string): Promise<string> {
            return \`\${this.engineTag}:\${title}\`;
          }
        }

        @Decorator()
        export class WatermarkAsyncPdfDecorator implements AsyncPdfExporter {
          public constructor(private readonly inner: Delegate<AsyncPdfExporter>) {}

          public async renderPdf(title: string): Promise<string> {
            return \`WM(\${await this.inner.renderPdf(title)})\`;
          }
        }

        @Lazy()
        @Dependent()
        export class DependentAsyncInvoiceSigner {
          private static seq = 0;
          private readonly id = ++DependentAsyncInvoiceSigner.seq;

          @PostConstruct()
          public async onInit(): Promise<void> {
            lazyEvents.push(\`signer:\${this.id}:init\`);
          }

          @PreDestroy()
          public async onDestroy(): Promise<void> {
            lazyEvents.push(\`signer:\${this.id}:destroy\`);
          }

          public async sign(payload: string): Promise<string> {
            return \`sig#\${this.id}:\${payload}\`;
          }
        }

        @Lazy()
        @RequestContextScoped()
        export class RequestAsyncTenantFormatter implements AsyncTenantFormatter {
          private static seq = 0;
          private readonly reqId = ++RequestAsyncTenantFormatter.seq;

          public async formatTenant(name: string): Promise<string> {
            return \`req#\${this.reqId}:\${name}\`;
          }
        }

        @Lazy()
        @Singleton()
        export class S3AsyncArchiveEngine extends AsyncArchiveEngine {
          public override async archive(docId: string): Promise<string> {
            return \`s3://\${docId}\`;
          }
        }

        @Singleton()
        export class AsyncAuditSinkProducer {
          @Produces()
          @Lazy()
          @Singleton()
          public createSink(): AsyncAuditSink {
            lazyEvents.push('sink:produced');
            return {
              async record(entry: string): Promise<string> {
                return \`audit:\${entry}\`;
              }
            };
          }
        }
      `
      );
      ws.writeFile(
        'src/consumer.ts',
        `
        import { Inject, Singleton } from '@sateen/cdi';
        import type {
          AsyncArchiveEngine,
          AsyncAuditSink,
          AsyncPdfExporter,
          AsyncTenantFormatter
        } from './contracts';
        import type { DependentAsyncInvoiceSigner } from './lazy-services';

        @Singleton()
        export class BillingFacade {
          @Inject()
          public readonly archive!: AsyncArchiveEngine;

          @Inject()
          public readonly sink!: AsyncAuditSink;

          public constructor(
            public readonly pdf: AsyncPdfExporter,
            public readonly signer: DependentAsyncInvoiceSigner,
            public readonly tenantFormatter: AsyncTenantFormatter
          ) {}
        }
      `
      );

      // 1. Single-file emitter verification
      const { result, mod } = await ws.generateAndImport<{
        createAppScope: () => ContainerScope;
        resolveBillingFacade: (scope: ContainerScope) => {
          pdf: { renderPdf(title: string): Promise<string> };
          signer: { sign(payload: string): Promise<string> };
          tenantFormatter: { formatTenant(name: string): Promise<string> };
          archive: { archive(docId: string): Promise<string> };
          sink: { record(entry: string): Promise<string> };
        };
      }>();

      expect(result.code).toContain('createLazyBeanProxy');
      expect(result.code).toContain('import type {');
      expect(result.code).toContain("await import('./lazy-services')");
      ws.assertTypechecksCleanly();

      const scope = mod.createAppScope();
      await scope.init();
      const facade = mod.resolveBillingFacade(scope);

      const sourceMod = (await import(pathToFileURL(path.join(ws.rootDir, 'src/lazy-services.ts')).href)) as {
        lazyEvents: string[];
      };
      // Nothing initialized eagerly during scope.init() or facade resolution!
      expect(sourceMod.lazyEvents).toEqual([]);

      expect(await facade.pdf.renderPdf('INV-100')).toBe('WM([traced]pdf-v2:INV-100)');
      expect(await facade.archive.archive('DOC-9')).toBe('s3://DOC-9');
      expect(await facade.sink.record('paid')).toBe('audit:paid');

      // @Dependent proxy memoizes the first loaded instance for this consumer
      expect(await facade.signer.sign('A')).toBe('sig#1:A');
      expect(await facade.signer.sign('B')).toBe('sig#1:B');

      // @RequestContextScoped() normal-scoped lazy proxy enforces active request scope
      expect(() => facade.tenantFormatter.formatTenant('acme')).toThrow(CdiDeploymentError);
      const req1 = scope.createChildScope('request');
      const req2 = scope.createChildScope('request');
      expect(await runInScope(req1, () => facade.tenantFormatter.formatTenant('acme'))).toBe('req#1:acme');
      expect(await runInScope(req1, () => facade.tenantFormatter.formatTenant('beta'))).toBe('req#1:beta');
      expect(await runInScope(req2, () => facade.tenantFormatter.formatTenant('gamma'))).toBe('req#2:gamma');
      await req1.dispose();
      await req2.dispose();

      await scope.dispose();
      expect(sourceMod.lazyEvents).toEqual([
        'pdf:init',
        'sink:produced',
        'signer:1:init',
        'signer:1:destroy',
        'pdf:destroy'
      ]);

      // 2. Chunked directory emitter verification
      const chunkedResult = generateContainer({
        rootDir: ws.rootDir,
        output: 'src/.cdi'
      });
      const chunkedDir = chunkedResult.outputDir ?? path.dirname(chunkedResult.outputPath);
      const chunkFiles = fs
        .readdirSync(chunkedDir, { recursive: true })
        .map(entry => String(entry))
        .filter(entry => entry.endsWith('.gen.ts'));
      expect(chunkFiles.length).toBeGreaterThanOrEqual(2);
      const allChunkedCode = chunkFiles.map(f => fs.readFileSync(path.join(chunkedDir, f), 'utf8')).join('\n');
      expect(allChunkedCode).toContain('createLazyBeanProxy');
      expect(allChunkedCode).toContain("await import('../../lazy-services')");
      ws.assertTypechecksCleanly();

      const chunkedMod = (await import(pathToFileURL(chunkedResult.outputPath).href)) as {
        createAppScope: () => ContainerScope;
        resolveBillingFacade: (scope: ContainerScope) => {
          pdf: { renderPdf(title: string): Promise<string> };
          archive: { archive(docId: string): Promise<string> };
        };
      };
      const chunkedScope = chunkedMod.createAppScope();
      await chunkedScope.init();
      const chunkedFacade = chunkedMod.resolveBillingFacade(chunkedScope);
      expect(await chunkedFacade.pdf.renderPdf('CHUNK-1')).toBe('WM([traced]pdf-v2:CHUNK-1)');
      expect(await chunkedFacade.archive.archive('CHUNK-2')).toBe('s3://CHUNK-2');
      await chunkedScope.dispose();
    });
  });

  describe('Tier 2: Consumer-side Lazy<T> & @Lazy() on eager and @Lazy() 100%-async beans', () => {
    it('defers @PostConstruct until first method call, breaks circular dependencies, and splits chunks when no eager consumer exists', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/services.ts',
        `
        import { Inject, Lazy, Named, PostConstruct, Singleton } from '@sateen/cdi';

        export const lifecycleLog: string[] = [];

        export interface AsyncReportGenerator {
          generate(reportId: string): Promise<string>;
        }

        export interface AsyncOptionalExporter {
          exportData(): Promise<string>;
        }

        // NOT decorated with @Lazy(): consumer-side Lazy<T> / @Lazy() makes it dynamically imported & deferred!
        @Singleton()
        @Named('eu')
        export class EuReportGenerator implements AsyncReportGenerator {
          @PostConstruct()
          public init(): void {
            lifecycleLog.push('eu-report:init');
          }

          public async generate(reportId: string): Promise<string> {
            return \`eu-report:\${reportId}\`;
          }
        }

        // Cyclic pair broken via consumer-side Lazy<BillingCycleService>
        @Singleton()
        export class OrderCycleService {
          public constructor(private readonly billing: Lazy<BillingCycleService>) {}

          public tag(): string {
            return 'order-v1';
          }

          public async settle(orderId: string): Promise<string> {
            return this.billing.charge(orderId);
          }
        }

        @Singleton()
        export class BillingCycleService {
          public constructor(private readonly orders: OrderCycleService) {}

          @PostConstruct()
          public async onReady(): Promise<void> {
            lifecycleLog.push('billing-cycle:init');
          }

          public async charge(orderId: string): Promise<string> {
            return \`charged:\${orderId}:\${this.orders.tag()}\`;
          }
        }

        @Singleton()
        export class DashboardGateway {
          @Inject()
          @Lazy()
          @Named('eu')
          public readonly fieldReport!: AsyncReportGenerator;

          /** @inject @lazy */
          @Named('eu')
          public readonly jsdocReport!: AsyncReportGenerator;

          public constructor(
            public readonly typedReport: Lazy<Named<AsyncReportGenerator, 'eu'>>,
            public readonly namedOuterReport: Named<Lazy<AsyncReportGenerator>, 'eu'>,
            public readonly optionalMissing: Lazy<AsyncOptionalExporter | undefined>,
            public readonly orderCycle: OrderCycleService
          ) {}
        }
      `
      );

      const { result, mod } = await ws.generateAndImport<{
        bootstrapAppContainer: () => Promise<{
          dashboardGateway: {
            fieldReport: { generate(id: string): Promise<string> };
            typedReport: { generate(id: string): Promise<string> };
            namedOuterReport: { generate(id: string): Promise<string> };
            optionalMissing: { exportData(): Promise<string> } | undefined;
            jsdocReport: { generate(id: string): Promise<string> };
            orderCycle: { settle(id: string): Promise<string> };
          };
          dispose(): Promise<void>;
        }>;
      }>();

      expect(result.code).toContain('createLazyBeanProxy');
      expect(result.code).toContain("await import('./services')");
      ws.assertTypechecksCleanly();

      const sourceMod = (await import(pathToFileURL(path.join(ws.rootDir, 'src/services.ts')).href)) as {
        lifecycleLog: string[];
      };

      const container = await mod.bootstrapAppContainer();
      // Neither EuReportGenerator nor BillingCycleService initialized eagerly!
      expect(sourceMod.lifecycleLog).toEqual([]);
      expect(container.dashboardGateway.optionalMissing).toBeUndefined();

      expect(await container.dashboardGateway.typedReport.generate('R1')).toBe('eu-report:R1');
      expect(sourceMod.lifecycleLog).toEqual(['eu-report:init']);

      expect(await container.dashboardGateway.namedOuterReport.generate('R2')).toBe('eu-report:R2');
      expect(await container.dashboardGateway.fieldReport.generate('R3')).toBe('eu-report:R3');
      expect(await container.dashboardGateway.jsdocReport.generate('R4')).toBe('eu-report:R4');

      // Invoking cycle triggers BillingCycleService @PostConstruct on first call
      expect(await container.dashboardGateway.orderCycle.settle('ORD-7')).toBe('charged:ORD-7:order-v1');
      expect(sourceMod.lifecycleLog).toEqual(['eu-report:init', 'billing-cycle:init']);

      await container.dispose();
    });
  });

  describe('Tier 3: Universal AsyncProvider<T> & CdiBuilder dep.lazy(...) parity', () => {
    it('supports CdiBuilder dep.lazy(...) with deferred singleton warming, cycle breaking, qualifiers, and dependent memoization', async () => {
      interface AsyncNotifier {
        notify(msg: string): Promise<string>;
      }

      const NotifierContract = defineContract<AsyncNotifier>('AsyncNotifier');
      const bootEvents: string[] = [];

      @Singleton()
      class EmailNotifier implements AsyncNotifier {
        public constructor() {
          bootEvents.push('email:ctor');
        }

        @PostConstruct()
        public init(): void {
          bootEvents.push('email:postConstruct');
        }

        public async notify(msg: string): Promise<string> {
          return `email:${msg}`;
        }
      }

      @Dependent()
      class DependentCounter {
        private static seq = 0;
        private readonly id = ++DependentCounter.seq;

        public async read(label: string): Promise<string> {
          return `dep#${this.id}:${label}`;
        }
      }

      @Singleton()
      class CycleAlpha {
        public constructor(private readonly beta: CycleBeta) {}
        public label(): string {
          return 'alpha';
        }
        public async callBeta(v: string): Promise<string> {
          return this.beta.echo(v);
        }
      }

      @Singleton()
      class CycleBeta {
        public constructor(private readonly alpha: CycleAlpha) {}
        @PostConstruct()
        public onInit(): void {
          bootEvents.push('beta:postConstruct');
        }
        public async echo(v: string): Promise<string> {
          return `${this.alpha.label()}->beta:${v}`;
        }
      }

      @Singleton()
      class NotificationFacade {
        public constructor(
          public readonly notifier: AsyncNotifier,
          public readonly depCounter: DependentCounter,
          public readonly alpha: CycleAlpha
        ) {}
      }

      const scope = await CdiBuilder.create()
        .bind(NotifierContract, EmailNotifier, [], { qualifier: 'primary', lazy: true })
        .bindClass(DependentCounter, [], { scope: 'dependent' })
        .bindClass(CycleAlpha, [dep.lazy(CycleBeta, { methods: ['echo'] })])
        .bindClass(CycleBeta, [CycleAlpha], { lazy: true })
        .bindClass(NotificationFacade, [
          dep.lazy(NotifierContract, { qualifier: 'primary', methods: ['notify'] }),
          dep.lazy(DependentCounter),
          CycleAlpha
        ])
        .boot();

      // Neither lazy EmailNotifier nor lazy CycleBeta warmed during boot()!
      expect(bootEvents).toEqual([]);

      const facade = scope.get(NotificationFacade);
      expect(await facade.notifier.notify('welcome')).toBe('email:welcome');
      expect(bootEvents).toEqual(['email:ctor', 'email:postConstruct']);

      // Dependent proxy memoizes its single instance across repeated calls
      expect(await facade.depCounter.read('first')).toBe('dep#1:first');
      expect(await facade.depCounter.read('second')).toBe('dep#1:second');

      // Cycle broken cleanly via dep.lazy(CycleBeta)
      expect(await facade.alpha.callBeta('ok')).toBe('alpha->beta:ok');
      expect(bootEvents).toEqual(['email:ctor', 'email:postConstruct', 'beta:postConstruct']);

      await scope.dispose();
    });
  });

  describe('Compile-time rejection diagnostics (96505) & TypeChecker contract inspection', () => {
    it('rejects sync methods, void methods, public properties, getters, empty contracts, and thenables naming exact offending members', () => {
      const expectRejected = (contractCode: string, expectedMemberFragment: string): void => {
        const ws = createWorkspace();
        ws.writeFile(
          'src/invalid.ts',
          `
          import { Lazy, Singleton } from '@sateen/cdi';
          ${contractCode}
          @Singleton()
          export class Consumer {
            public constructor(public readonly svc: BadContract) {}
          }
        `
        );
        let caught: unknown;
        try {
          ws.generate();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(CdiDeploymentError);
        const cdiErr = caught as CdiDeploymentError;
        expect(cdiErr.code).toBe('EAGER_DEPENDENCY_ON_LAZY_BEAN');
        expect(cdiErr.message).toContain(expectedMemberFragment);
        expect(cdiErr.message).toContain('AsyncProvider<');
      };

      expectRejected(
        `
        export interface BadContract {
          exportPdf(): Promise<string>;
          getVersion(): string;
        }
        @Lazy() @Singleton()
        export class BadImpl implements BadContract {
          public async exportPdf(): Promise<string> { return 'pdf'; }
          public getVersion(): string { return '1.0'; }
        }
      `,
        'getVersion'
      );

      expectRejected(
        `
        export interface BadContract {
          readonly engineName: string;
          run(): Promise<void>;
        }
        @Lazy() @Singleton()
        export class BadImpl implements BadContract {
          public readonly engineName = 'x';
          public async run(): Promise<void> {}
        }
      `,
        'engineName'
      );

      expectRejected(
        `
        @Lazy() @Singleton()
        export class BadContract {
          public get status(): string { return 'ok'; }
          public async run(): Promise<void> {}
        }
      `,
        'status'
      );

      expectRejected(
        `
        export interface BadContract {
          flush(): void;
          run(): Promise<void>;
        }
        @Lazy() @Singleton()
        export class BadImpl implements BadContract {
          public flush(): void {}
          public async run(): Promise<void> {}
        }
      `,
        'flush'
      );

      expectRejected(
        `
        export interface BadContract {}
        @Lazy() @Singleton()
        export class BadImpl implements BadContract {}
      `,
        'no public async'
      );

      expectRejected(
        `
        export interface BadContract {
          then(): Promise<string>;
        }
        @Lazy() @Singleton()
        export class BadImpl implements BadContract {
          public async then(): Promise<string> { return 'nope'; }
        }
      `,
        'then'
      );
    });

    it('inspects Pick/Omit aliases, inferred async methods, CustomPromise, and call/construct/index signatures via TypeChecker', () => {
      const ws = createWorkspace();
      const contractPath = ws.writeFile(
        'src/semantic-contracts.ts',
        `
        export class CustomPromise<ValueType> extends Promise<ValueType> {}

        export interface MixedService {
          syncOp(): string;
          asyncOp(): Promise<string>;
          customAsync(): CustomPromise<number>;
        }

        export type AsyncOnlyPick = Pick<MixedService, 'asyncOp' | 'customAsync'>;
        export type SyncPick = Pick<MixedService, 'syncOp'>;
        export type AsyncOmit = Omit<MixedService, 'syncOp'>;

        export interface CallableContract {
          (): Promise<string>;
          new (): object;
          [key: string]: unknown;
          run(): Promise<string>;
        }

        export class InferredAsyncClass {
          private readonly secret = 'hidden';
          protected syncHelper(): string { return this.secret; }
          public async compute() {
            return 42;
          }
        }
      `
      );

      const program = ts.createProgram([contractPath], {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        strict: true
      });
      const checker = program.getTypeChecker();
      const sf = program.getSourceFile(contractPath);
      expect(sf).toBeDefined();

      const findTypeByName = (name: string): ts.Type => {
        let found: ts.Type | undefined;
        sf?.forEachChild(node => {
          if (
            (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node)) &&
            node.name?.text === name
          ) {
            found = checker.getTypeAtLocation(node);
          }
        });
        if (found === undefined) {
          throw new Error(`Type ${name} not found`);
        }
        return found;
      };

      const dummyResolver = {
        resolveSymbol: (_from: string, name: string) => name,
        getParsedFile: () => undefined
      };
      const inspector = new AsyncContractInspector(dummyResolver, { program, tsModule: ts });

      const pickOk = inspector.inspectTsType(findTypeByName('AsyncOnlyPick'), checker);
      expect(pickOk).toEqual({ proxyable: true, asyncMethods: ['asyncOp', 'customAsync'], nonAsyncMembers: [] });

      const omitOk = inspector.inspectTsType(findTypeByName('AsyncOmit'), checker);
      expect(omitOk).toEqual({ proxyable: true, asyncMethods: ['asyncOp', 'customAsync'], nonAsyncMembers: [] });

      const pickBad = inspector.inspectTsType(findTypeByName('SyncPick'), checker);
      expect(pickBad.proxyable).toBe(false);
      expect(pickBad.nonAsyncMembers).toEqual(['syncOp']);
      expect(formatNonAsyncMembersReason(pickBad)).toContain('syncOp');

      const callable = inspector.inspectTsType(findTypeByName('CallableContract'), checker);
      expect(callable.proxyable).toBe(false);
      expect(callable.nonAsyncMembers).toEqual(['[call]', '[construct]', '[index]']);

      const inferredOk = inspector.inspectTsType(findTypeByName('InferredAsyncClass'), checker);
      expect(inferredOk).toEqual({ proxyable: true, asyncMethods: ['compute'], nonAsyncMembers: [] });
    });
  });

  describe('Real-bundler esbuild (splitting: true, treeShaking: true) code-splitting proofs', () => {
    it('splits Tier 1 transparent @Lazy() proxy and Tier 2 consumer-side Lazy<T> on non-@Lazy() async beans into separate async chunks absent from entry.js', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'package.json',
        JSON.stringify({ name: 'lazy-proxy-split-proof', type: 'module', sideEffects: false })
      );
      ws.writeFile(
        'src/contracts.ts',
        `
        export interface AsyncPdfRenderer {
          render(doc: string): Promise<string>;
        }

        export interface AsyncChartEngine {
          buildChart(metric: string): Promise<string>;
        }
      `
      );
      ws.writeFile(
        'src/exclusive-pdf-kernel.ts',
        `
        export class ExclusivePdfKernel {
          public readonly tag = 'EXCLUSIVE_PDF_KERNEL_MARKER_T1';
          public encode(doc: string): string {
            return \`\${this.tag}:\${doc}\`;
          }
        }
      `
      );
      ws.writeFile(
        'src/lazy-pdf-renderer.ts',
        `
        import { Lazy, Singleton } from '@sateen/cdi';
        import type { AsyncPdfRenderer } from './contracts';
        import { ExclusivePdfKernel } from './exclusive-pdf-kernel';

        @Lazy()
        @Singleton()
        export class LazyPdfRenderer implements AsyncPdfRenderer {
          public readonly marker = 'LAZY_PDF_RENDERER_MARKER_T1';
          public constructor(private readonly kernel: ExclusivePdfKernel) {}
          public async render(doc: string): Promise<string> {
            return \`\${this.marker}->\${this.kernel.encode(doc)}\`;
          }
        }
      `
      );
      ws.writeFile(
        'src/exclusive-chart-kernel.ts',
        `
        export class ExclusiveChartKernel {
          public readonly tag = 'EXCLUSIVE_CHART_KERNEL_MARKER_T2';
          public plot(metric: string): string {
            return \`\${this.tag}:\${metric}\`;
          }
        }
      `
      );
      // Notice: NO @Lazy() decorator on ChartEngineImpl! Only consumed via Lazy<AsyncChartEngine>
      ws.writeFile(
        'src/chart-engine.ts',
        `
        import { PostConstruct, Singleton } from '@sateen/cdi';
        import type { AsyncChartEngine } from './contracts';
        import { ExclusiveChartKernel } from './exclusive-chart-kernel';

        export const chartBootLog: string[] = [];

        @Singleton()
        export class ChartEngineImpl implements AsyncChartEngine {
          public readonly marker = 'CONSUMER_LAZY_CHART_ENGINE_MARKER_T2';
          public constructor(private readonly kernel: ExclusiveChartKernel) {}

          @PostConstruct()
          public initChart(): void {
            chartBootLog.push('chart:postConstruct');
          }

          public async buildChart(metric: string): Promise<string> {
            return \`\${this.marker}->\${this.kernel.plot(metric)}\`;
          }
        }
      `
      );
      ws.writeFile(
        'src/report-controller.ts',
        `
        import { Inject, type Lazy, Singleton } from '@sateen/cdi';
        import type { AsyncChartEngine, AsyncPdfRenderer } from './contracts';

        @Singleton()
        export class ReportController {
          public readonly entryMarker = 'MAIN_REPORT_CONTROLLER_ENTRY_MARKER';

          @Inject()
          private readonly chart!: Lazy<AsyncChartEngine>;

          public constructor(private readonly pdf: AsyncPdfRenderer) {}

          public async exportBundle(doc: string, metric: string): Promise<readonly [string, string]> {
            const pdfOut = await this.pdf.render(doc);
            const chartOut = await this.chart.buildChart(metric);
            return [pdfOut, chartOut];
          }
        }
      `
      );

      ws.generate();
      ws.assertTypechecksCleanly();

      const entryPath = ws.writeFile(
        'src/entry.ts',
        `
        import { createAppScope, resolveReportController } from './.cdi/index.gen';

        export async function runAll(): Promise<{
          readonly entryMarker: string;
          readonly outputs: readonly [string, string];
        }> {
          const scope = createAppScope();
          await scope.init();
          const ctrl = resolveReportController(scope);
          const outputs = await ctrl.exportBundle('Q4', 'MRR');
          return { entryMarker: ctrl.entryMarker, outputs };
        }
      `
      );

      const containerDistEntry = path.resolve(import.meta.dirname, '../../packages/cdi/dist/index.js');
      const outDir = path.join(ws.rootDir, 'dist-split-proof');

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
      expect(emittedFiles.length).toBeGreaterThanOrEqual(3);

      const entryCode = fs.readFileSync(path.join(outDir, 'entry.js'), 'utf8');
      expect(entryCode).toContain('MAIN_REPORT_CONTROLLER_ENTRY_MARKER');
      // ZERO static import of Tier 1 @Lazy() bean or its exclusive kernel
      expect(entryCode).not.toContain('LAZY_PDF_RENDERER_MARKER_T1');
      expect(entryCode).not.toContain('EXCLUSIVE_PDF_KERNEL_MARKER_T1');
      // ZERO static import of Tier 2 consumer-side Lazy<T> non-@Lazy() bean or its exclusive kernel
      expect(entryCode).not.toContain('CONSUMER_LAZY_CHART_ENGINE_MARKER_T2');
      expect(entryCode).not.toContain('EXCLUSIVE_CHART_KERNEL_MARKER_T2');

      const asyncChunksCombined = emittedFiles
        .filter(f => f !== 'entry.js')
        .map(f => fs.readFileSync(path.join(outDir, f), 'utf8'))
        .join('\n');
      expect(asyncChunksCombined).toContain('LAZY_PDF_RENDERER_MARKER_T1');
      expect(asyncChunksCombined).toContain('EXCLUSIVE_PDF_KERNEL_MARKER_T1');
      expect(asyncChunksCombined).toContain('CONSUMER_LAZY_CHART_ENGINE_MARKER_T2');
      expect(asyncChunksCombined).toContain('EXCLUSIVE_CHART_KERNEL_MARKER_T2');

      const bundledEntry = (await import(pathToFileURL(path.join(outDir, 'entry.js')).href)) as {
        runAll: () => Promise<{ readonly entryMarker: string; readonly outputs: readonly [string, string] }>;
      };
      const outcome = await bundledEntry.runAll();
      expect(outcome.entryMarker).toBe('MAIN_REPORT_CONTROLLER_ENTRY_MARKER');
      expect(outcome.outputs).toEqual([
        'LAZY_PDF_RENDERER_MARKER_T1->EXCLUSIVE_PDF_KERNEL_MARKER_T1:Q4',
        'CONSUMER_LAZY_CHART_ENGINE_MARKER_T2->EXCLUSIVE_CHART_KERNEL_MARKER_T2:MRR'
      ]);
    });
  });
});
