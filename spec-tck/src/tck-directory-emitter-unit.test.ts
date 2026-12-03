/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  BeanGraphBuilder,
  type BuildGraphOptions,
  type EmitDirectoryCodeOptions,
  type EmittedDirectoryBundle,
  generateSpiManifest,
  prepareSpiAndExtensions,
  runValidationExtensions,
  TreeShakableCodeEmitter,
  TsAstSourceParser,
  type ValidatedBeanGraph,
  WorkspaceFileScanner,
  WorkspaceModuleResolver
} from '@sateen/cdi/codegen';
import * as esbuild from 'esbuild';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

const CONTAINER_PKG_DIR = path.resolve(import.meta.dirname, '../../packages/cdi');
const CONTAINER_SRC_ENTRY = path.resolve(CONTAINER_PKG_DIR, 'src/index.ts');
const ANGULAR_PKG_DIR = path.resolve(import.meta.dirname, '../../plugins/angular');

type CompiledWorkspaceGraph = {
  readonly graph: ValidatedBeanGraph;
  readonly scanDirs: readonly string[];
};

function buildGraphFromWorkspace(
  rootDir: string,
  scanEntries: readonly string[] = ['src'],
  graphOptions: BuildGraphOptions = {}
): CompiledWorkspaceGraph {
  const parser = new TsAstSourceParser();
  const scanner = new WorkspaceFileScanner();
  const scanDirs = scanEntries.map(entry => path.resolve(rootDir, entry));
  const resolver = new WorkspaceModuleResolver(rootDir, parser, undefined, scanDirs);
  const scanned = scanner.scanFilesWithStats(scanDirs, { rootDir });
  const parsedMap = new Map<string, ReturnType<TsAstSourceParser['parseFile']>>();
  const initialParsed = scanned.map(item => {
    const parsed = parser.parseFile(item.filePath, fs.readFileSync(item.filePath, 'utf8'));
    parsedMap.set(item.filePath, parsed);
    return parsed;
  });
  resolver.resetSnapshot(parsedMap);

  const prepared = prepareSpiAndExtensions({
    rootDir,
    outputPath: path.join(rootDir, 'src/.cdi/index.gen.ts'),
    resolver,
    parser,
    initialParsedFiles: initialParsed,
    autoDiscoverPackages: true,
    loadServicesJson: true
  });
  const builder = new BeanGraphBuilder(resolver);
  const graph = builder.build(prepared.parsedFiles, {
    programmaticExternals: prepared.externals,
    injectedSymbolIds: prepared.injectedSymbolIds,
    ...graphOptions
  });
  return { graph, scanDirs };
}

function writeEmittedBundleToDisk(bundle: EmittedDirectoryBundle): void {
  for (const file of bundle.files) {
    fs.mkdirSync(path.dirname(file.absolutePath), { recursive: true });
    fs.writeFileSync(file.absolutePath, file.content, 'utf8');
  }
}

function assertStrictTypeScriptCompilation(
  rootDir: string,
  includeEntries: readonly string[] = ['src'],
  extraPaths: Readonly<Record<string, readonly string[]>> = {}
): void {
  const tsconfigPath = path.join(rootDir, 'tsconfig.strict-cdi-dir.json');
  fs.writeFileSync(
    tsconfigPath,
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'ESNext.Disposable'],
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        verbatimModuleSyntax: true,
        noImplicitOverride: true,
        noUnusedLocals: true,
        noUnusedParameters: true,
        skipLibCheck: true,
        baseUrl: '.',
        paths: {
          '@sateen/cdi': [CONTAINER_SRC_ENTRY],
          ...extraPaths
        }
      },
      include: includeEntries
    }),
    'utf8'
  );
  const cfgFile = ts.readConfigFile(tsconfigPath, p => fs.readFileSync(p, 'utf8'));
  const parsedCfg = ts.parseJsonConfigFileContent(cfgFile.config, ts.sys, rootDir);
  const program = ts.createProgram(parsedCfg.fileNames, parsedCfg.options);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  const formatted = diagnostics.map(diag => {
    const loc = diag.file !== undefined ? `${path.relative(rootDir, diag.file.fileName)}: ` : '';
    return `${loc}${ts.flattenDiagnosticMessageText(diag.messageText, '\n')}`;
  });
  expect(formatted).toEqual([]);
}

describe('TreeShakableCodeEmitter.emitDirectory, ChunkPartitionPlanner, and Multi-Chunk .cdi/ Bundles', () => {
  const tempDirs: string[] = [];

  const createWorkspace = (prefix = 'tck-dir-emitter-'): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace(prefix);
    tempDirs.push(ws.rootDir);
    return ws;
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  describe('deterministic feature-directory chunk partitioning and slug disambiguation', () => {
    it('partitions workspace folders, nested scan roots, sibling monorepo folders, SPI packages, fallback slugs, and collisions deterministically', () => {
      const monorepoDir = fs.realpathSync(fs.mkdtempSync(path.join(createWorkspace().rootDir, 'monorepo-')));
      const appRoot = path.join(monorepoDir, 'apps/commerce');
      const siblingPkgDir = path.join(monorepoDir, 'packages/shared-clock/src');
      const spiPkgDir = path.join(appRoot, 'node_modules/@acme/telemetry');
      fs.mkdirSync(path.join(appRoot, 'node_modules/@sateen'), { recursive: true });
      fs.symlinkSync(CONTAINER_PKG_DIR, path.join(appRoot, 'node_modules/@sateen/cdi'), 'dir');

      // Build an SPI library so pkg://@acme/telemetry beans participate in the graph
      fs.mkdirSync(path.join(spiPkgDir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(spiPkgDir, 'node_modules/@sateen'), { recursive: true });
      fs.symlinkSync(CONTAINER_PKG_DIR, path.join(spiPkgDir, 'node_modules/@sateen/cdi'), 'dir');
      fs.writeFileSync(
        path.join(spiPkgDir, 'package.json'),
        JSON.stringify({
          name: '@acme/telemetry',
          version: '1.0.0',
          type: 'module',
          cdi: './cdi-spi.json',
          exports: { '.': './src/index.ts' }
        })
      );
      fs.writeFileSync(
        path.join(spiPkgDir, 'src/index.ts'),
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class TelemetrySpanExporter {
          public exportSpan(name: string): string {
            return \`span:\${name}\`;
          }
        }
      `
      );
      generateSpiManifest({ rootDir: spiPkgDir });

      fs.writeFileSync(
        path.join(appRoot, 'package.json'),
        JSON.stringify({
          name: 'commerce-app',
          type: 'module',
          dependencies: { '@acme/telemetry': '1.0.0' }
        })
      );

      // Sibling monorepo files both directly in parent (..) and nested (../../packages/shared-clock/src)
      fs.mkdirSync(siblingPkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(monorepoDir, 'apps/parent-anchor.ts'),
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class ParentAnchorBean {
          public ping(): string { return 'parent'; }
        }
      `
      );
      fs.writeFileSync(
        path.join(siblingPkgDir, 'monotonic-clock.ts'),
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class MonotonicClock {
          public now(): number { return 100; }
        }
      `
      );

      // Workspace root bean, direct src bean, nested feature folders, camelCase/acronym folder, symbol-only folder, and 3-way colliding folders
      const writeAppFile = (rel: string, content: string): string => {
        const full = path.join(appRoot, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
        return full;
      };

      writeAppFile(
        'root-health.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class RootHealthProbe {
          public ok(): boolean { return true; }
        }
      `
      );
      writeAppFile(
        'src/app-entry.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class AppEntryCoordinator {
          public ready(): string { return 'ready'; }
        }
      `
      );
      writeAppFile(
        'src/billing/invoice-ledger.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class InvoiceLedger {
          public record(id: string): string { return id; }
        }
      `
      );
      writeAppFile(
        'src/billing/payment-processor.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import { InvoiceLedger } from './invoice-ledger';
        @Singleton()
        export class PaymentProcessor {
          public constructor(public readonly ledger: InvoiceLedger) {}
        }
      `
      );
      writeAppFile(
        'src/nested-domain/catalog/product-index.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class ProductIndex {
          public count(): number { return 5; }
        }
      `
      );
      writeAppFile(
        'src/XMLParser/xml-document-reader.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class XmlDocumentReader {
          public read(): string { return '<doc/>'; }
        }
      `
      );
      writeAppFile(
        'src/___/fallback-slug-bean.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class FallbackSlugBean {
          public tag(): string { return 'fallback'; }
        }
      `
      );
      writeAppFile(
        'src/order-sync/first-sync.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class FirstOrderSync {
          public step(): number { return 1; }
        }
      `
      );
      writeAppFile(
        'src/order_sync/second-sync.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class SecondOrderSync {
          public step(): number { return 2; }
        }
      `
      );
      writeAppFile(
        'src/order.sync/third-sync.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class ThirdOrderSync {
          public step(): number { return 3; }
        }
      `
      );

      const parser = new TsAstSourceParser();
      const scanner = new WorkspaceFileScanner();
      const scanPaths = [
        path.join(appRoot, 'src'),
        path.join(appRoot, 'src/nested-domain'),
        path.join(appRoot, 'root-health.ts'),
        path.join(monorepoDir, 'apps/parent-anchor.ts'),
        siblingPkgDir
      ];
      const resolver = new WorkspaceModuleResolver(appRoot, parser, undefined, scanPaths);
      const scanned = scanner.scanFilesWithStats(scanPaths, { rootDir: appRoot });
      const parsedMap = new Map<string, ReturnType<TsAstSourceParser['parseFile']>>();
      const initialParsed = scanned.map(item => {
        const parsed = parser.parseFile(item.filePath, fs.readFileSync(item.filePath, 'utf8'));
        parsedMap.set(item.filePath, parsed);
        return parsed;
      });
      resolver.resetSnapshot(parsedMap);
      const prepared = prepareSpiAndExtensions({
        rootDir: appRoot,
        outputPath: path.join(appRoot, 'src/.cdi/index.gen.ts'),
        resolver,
        parser,
        initialParsedFiles: initialParsed,
        autoDiscoverPackages: true,
        loadServicesJson: true
      });
      const graph = new BeanGraphBuilder(resolver).build(prepared.parsedFiles, {
        programmaticExternals: prepared.externals,
        injectedSymbolIds: prepared.injectedSymbolIds
      });

      const emitter = new TreeShakableCodeEmitter();
      const outputDir = path.join(appRoot, 'src/.cdi');
      const bundleWithScanDirs = emitter.emitDirectory(graph, {
        outputDir,
        projectRoot: appRoot,
        scanDirs: [
          path.join(appRoot, 'src'),
          path.join(appRoot, 'src/nested-domain'),
          path.join(appRoot, 'root-health.ts')
        ]
      });

      expect(bundleWithScanDirs.outputDir).toBe(outputDir);
      expect(bundleWithScanDirs.entryFilePath).toBe(path.join(outputDir, 'index.gen.ts'));
      expect(bundleWithScanDirs.files.map(f => f.relativePath)).toEqual([
        'chunks/billing.gen.ts',
        'chunks/catalog.gen.ts',
        'chunks/chunk.gen.ts',
        'chunks/ext.gen.ts',
        'chunks/ext-packages-shared-clock-src.gen.ts',
        'chunks/order-sync.gen.ts',
        'chunks/order-sync-2.gen.ts',
        'chunks/order-sync-3.gen.ts',
        'chunks/root.gen.ts',
        'chunks/spi-acme-telemetry.gen.ts',
        'chunks/src.gen.ts',
        'chunks/xml-parser.gen.ts',
        'contracts.gen.ts',
        'index.gen.ts'
      ]);

      // Both InvoiceLedger and PaymentProcessor share chunks/billing.gen.ts in topological order
      const billingChunk =
        bundleWithScanDirs.files.find(f => f.relativePath === 'chunks/billing.gen.ts')?.content ?? '';
      expect(billingChunk.indexOf('resolveInvoiceLedger')).toBeLessThan(
        billingChunk.indexOf('resolvePaymentProcessor')
      );

      // Default projectRoot (omitted projectRoot & omitted scanDirs) derives slugs relative to path.dirname(outputDir)
      const bundleDefaultRoot = emitter.emitDirectory(graph, {
        outputDir: path.join(appRoot, '.cdi')
      });
      expect(bundleDefaultRoot.files.some(f => f.relativePath === 'chunks/src-billing.gen.ts')).toBe(true);
    });

    it('emits valid minimal contracts.gen.ts and index.gen.ts for an empty zero-bean graph', () => {
      const ws = createWorkspace('tck-dir-empty-');
      ws.writeFile('src/placeholder.ts', 'export type EmptyMarker = string;\n');
      const { graph, scanDirs } = buildGraphFromWorkspace(ws.rootDir);
      const outputDir = path.join(ws.rootDir, 'src/.cdi');
      const bundle = new TreeShakableCodeEmitter().emitDirectory(graph, {
        outputDir,
        projectRoot: ws.rootDir,
        scanDirs
      });
      expect(bundle.files.map(f => f.relativePath)).toEqual(['contracts.gen.ts', 'index.gen.ts']);
      writeEmittedBundleToDisk(bundle);
      assertStrictTypeScriptCompilation(ws.rootDir);
    });
  });

  describe('comprehensive JSR-365 feature parity across chunks, contracts, slices, and index facade', () => {
    it('compiles under strict verbatimModuleSyntax + noUnusedLocals and executes decorators, AOP, producers, assisted factories, proxies, events, and slices', async () => {
      const ws = createWorkspace('tck-dir-full-');

      // External third-party package stubs for multi-package externalPkgTypeImports sorting coverage on CdiExternals
      const extLoggerPkg = path.join(ws.rootDir, 'node_modules/@acme/ext-logger');
      fs.mkdirSync(extLoggerPkg, { recursive: true });
      fs.writeFileSync(
        path.join(extLoggerPkg, 'package.json'),
        JSON.stringify({ name: '@acme/ext-logger', version: '1.0.0', types: './index.d.ts' })
      );
      fs.writeFileSync(
        path.join(extLoggerPkg, 'index.d.ts'),
        'export interface ExternalAuditTransport { send(entry: string): string; }\n'
      );
      const extMetricsPkg = path.join(ws.rootDir, 'node_modules/@acme/ext-metrics');
      fs.mkdirSync(extMetricsPkg, { recursive: true });
      fs.writeFileSync(
        path.join(extMetricsPkg, 'package.json'),
        JSON.stringify({ name: '@acme/ext-metrics', version: '1.0.0', types: './index.d.ts' })
      );
      fs.writeFileSync(
        path.join(extMetricsPkg, 'index.d.ts'),
        'export interface ExternalMetricsSink { count(metric: string): void; }\n'
      );

      ws.writeFile(
        'src/contracts/domain-contracts.ts',
        `
        import type { ExternalAuditTransport } from '@acme/ext-logger';
        import type { ExternalMetricsSink } from '@acme/ext-metrics';
        import { type CdiExternals, type CdiScopeExternals, defineScope, type Named } from '@sateen/cdi';

        export const RequestContextScoped = defineScope('request', { proxy: true });

        export interface WorkspaceEnvConfig {
          readonly region: string;
        }

        export interface AppExternals extends CdiExternals {
          readonly envConfig: WorkspaceEnvConfig;
          readonly auditTransport: ExternalAuditTransport;
          readonly metricsSink?: ExternalMetricsSink;
          readonly optionalHint?: Named<string, 'optionalHint'>;
        }

        export interface RequestExternals extends CdiScopeExternals<'request'> {
          readonly correlationId: Named<string, 'correlationId'>;
        }

        export interface Order {
          readonly id: string;
          readonly total: number;
        }

        export interface ReceiptDto {
          format(): string;
        }

        export interface PaymentGateway {
          charge(order: Order): string;
        }

        export interface AsyncArchivePort {
          archive(orderId: string): Promise<string>;
        }

        export interface Repository<EntityType> {
          save(entity: EntityType): string;
        }

        export interface AsyncVault<EntityType> {
          seal(entity: EntityType): Promise<string>;
        }

        export interface TaxRule {
          rate(): number;
        }

        export class OrderSettledEvent {
          public constructor(public readonly orderId: string) {}
        }
      `
      );

      // Bidirectional cross-chunk folder dependencies: alpha/a1 -> beta/b1 and beta/b2 -> alpha/a1
      ws.writeFile(
        'src/alpha/alpha-service.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import { BetaFoundation } from '../beta/beta-service';

        @Singleton()
        export class AlphaCoordinator {
          public constructor(private readonly beta: BetaFoundation) {}
          public label(): string {
            return \`alpha(\${this.beta.base()})\`;
          }
        }
      `
      );
      ws.writeFile(
        'src/beta/beta-service.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import { AlphaCoordinator } from '../alpha/alpha-service';

        @Singleton()
        export class BetaFoundation {
          public base(): string {
            return 'b0';
          }
        }

        @Singleton()
        export class BetaConsumer {
          public constructor(private readonly alpha: AlphaCoordinator) {}
          public describe(): string {
            return \`beta->\${this.alpha.label()}\`;
          }
        }
      `
      );

      // Colliding class names across chunks + namespaced sync & @Lazy classes
      ws.writeFile(
        'src/dup-one/provider-bean.ts',
        `
        import { Named, Singleton } from '@sateen/cdi';
        @Singleton()
        @Named('first-provider')
        export class Provider {
          public tag(): string { return 'p1'; }
        }
      `
      );
      ws.writeFile(
        'src/dup-two/provider-bean.ts',
        `
        import { Named, Singleton } from '@sateen/cdi';
        @Singleton()
        @Named('second-provider')
        export class Provider {
          public tag(): string { return 'p2'; }
        }
      `
      );
      ws.writeFile(
        'src/namespaces/billing-namespace.ts',
        `
        import { Lazy, Singleton } from '@sateen/cdi';
        export namespace BillingNs {
          @Singleton()
          export class TaxCalculator {
            public baseTax(): number { return 7; }
          }

          @Lazy()
          @Singleton()
          export class LazyLedger {
            public book(id: string): string { return \`ns-ledger:\${id}\`; }
          }
        }
      `
      );

      // Normal-scope @RequestScoped bean in its own chunk
      ws.writeFile(
        'src/request/request-trace.ts',
        `
        import { type Named } from '@sateen/cdi';
        import { RequestContextScoped } from '../contracts/domain-contracts';

        @RequestContextScoped()
        export class RequestTrace {
          public constructor(private readonly cid: Named<string, 'correlationId'>) {}
          public currentId(): string {
            return this.cid;
          }
        }
      `
      );

      // Interceptors (@AroundConstruct + @UseInterceptor) in src/aop/
      ws.writeFile(
        'src/aop/interceptors.ts',
        `
        import {
          bindInterceptor,
          type ConstructInvocationContext,
          type InvocationContext,
          type MethodInterceptor,
          Singleton
        } from '@sateen/cdi';

        @Singleton()
        export class AuditMethodInterceptor implements MethodInterceptor<{ prefix: string }> {
          public intercept(ctx: InvocationContext<{ prefix: string }>): unknown {
            const p = ctx.options?.prefix ?? 'M';
            return \`\${p}:\${String(ctx.proceed())}\`;
          }
        }
        export const Audited = bindInterceptor(AuditMethodInterceptor);

        @Singleton()
        export class ConstructGuardInterceptor implements MethodInterceptor<void> {
          public aroundConstruct(ctx: ConstructInvocationContext<void>): object {
            return ctx.proceed() as object;
          }
        }
      `
      );

      // @Decorator beans in src/decorators/ (separate chunk from target implementations!)
      ws.writeFile(
        'src/decorators/contract-decorators.ts',
        `
        import { Decorator, type Delegate } from '@sateen/cdi';
        import type { AsyncArchivePort, AsyncVault, Order, PaymentGateway, Repository } from '../contracts/domain-contracts';

        @Decorator()
        export class TracedPaymentDecorator implements PaymentGateway {
          public constructor(private readonly delegate: Delegate<PaymentGateway>) {}
          public charge(order: Order): string {
            return \`dec(\${this.delegate.charge(order)})\`;
          }
        }

        @Decorator()
        export class VerifiedAsyncArchiveDecorator implements AsyncArchivePort {
          public constructor(private readonly delegate: Delegate<AsyncArchivePort>) {}
          public async archive(orderId: string): Promise<string> {
            return \`verified(\${await this.delegate.archive(orderId)})\`;
          }
        }

        @Decorator()
        export class CachedRepoDecorator<EntityType> implements Repository<EntityType> {
          public constructor(private readonly delegate: Delegate<Repository<EntityType>>) {}
          public save(entity: EntityType): string {
            return \`cached(\${this.delegate.save(entity)})\`;
          }
        }

        @Decorator()
        export class EncryptedAsyncVaultDecorator<EntityType> implements AsyncVault<EntityType> {
          public constructor(private readonly delegate: Delegate<AsyncVault<EntityType>>) {}
          public async seal(entity: EntityType): Promise<string> {
            return \`enc(\${await this.delegate.seal(entity)})\`;
          }
        }
      `
      );

      // Implementations, open generics, @Lazy beans, @Dependent beans, and @Produces/@Disposes in separate chunks
      ws.writeFile(
        'src/billing/payment-impl.ts',
        `
        import type { ExternalAuditTransport } from '@acme/ext-logger';
        import {
          Dependent,
          Inject,
          inject,
          type InjectionPoint,
          Lazy,
          MapKey,
          Named,
          PostConstruct,
          PreDestroy,
          Produces,
          Disposes,
          Singleton,
          UseInterceptor
        } from '@sateen/cdi';
        import { Audited, ConstructGuardInterceptor } from '../aop/interceptors';
        import type {
          AsyncArchivePort,
          AsyncVault,
          Order,
          PaymentGateway,
          ReceiptDto,
          Repository,
          TaxRule,
          WorkspaceEnvConfig
        } from '../contracts/domain-contracts';
        import { RequestTrace } from '../request/request-trace';

        export const lifecycleEvents: string[] = [];

        @Dependent()
        export class InjectionContextStamp {
          public constructor(public readonly ip: InjectionPoint) {}
        }

        @Dependent()
        export class TrackedEphemeralTicket {
          @PreDestroy()
          public cleanup(): void {
            lifecycleEvents.push('ticket:destroy');
          }
        }

        @Lazy()
        @Dependent()
        export class LazyTrackedJob {
          @PostConstruct()
          public initJob(): void {
            lifecycleEvents.push('lazyJob:init');
          }
          @PreDestroy()
          public closeJob(): void {
            lifecycleEvents.push('lazyJob:destroy');
          }
        }

        @Lazy()
        @Dependent()
        export class LazyPlainJob {
          public run(): string { return 'plain-lazy-job'; }
        }

        @Singleton()
        @UseInterceptor(ConstructGuardInterceptor)
        export class LivePaymentGateway implements PaymentGateway {
          private readonly trace: RequestTrace = inject();

          @Inject()
          private readonly transport!: ExternalAuditTransport;

          private initializedViaMethod = '';

          public constructor(
            private readonly env: WorkspaceEnvConfig,
            private readonly stamp: InjectionContextStamp,
            private readonly ticket: TrackedEphemeralTicket
          ) {
            void this.ticket;
          }

          @Inject()
          public configureGateway(env: WorkspaceEnvConfig): void {
            this.initializedViaMethod = env.region;
          }

          @Audited({ prefix: 'PAY' })
          public charge(order: Order): string {
            return this.transport.send(
              \`\${this.initializedViaMethod}:\${this.env.region}:\${this.trace.currentId()}:\${this.stamp.ip.beanClassName}:\${order.id}:\${order.total}\`
            );
          }
        }

        @Lazy()
        @Singleton()
        export class CloudAsyncArchive implements AsyncArchivePort {
          public async archive(orderId: string): Promise<string> {
            return \`cloud:\${orderId}\`;
          }
        }

        @Singleton()
        export class MemoryRepository<EntityType extends { readonly id: string }> implements Repository<EntityType> {
          public save(entity: EntityType): string {
            return \`saved:\${entity.id}\`;
          }
        }

        @Lazy()
        @Singleton()
        export class S3AsyncVault<EntityType extends { readonly id: string }> implements AsyncVault<EntityType> {
          public async seal(entity: EntityType): Promise<string> {
            return \`vault:\${entity.id}\`;
          }
        }

        @Singleton()
        @MapKey('eu')
        @Named("region'\\\\eu")
        export class EuVatRule implements TaxRule {
          public rate(): number { return 20; }
        }

        @Singleton()
        export class ReceiptProducerModule {
          @Produces()
          @Singleton()
          @Audited({ prefix: 'DTO' })
          public createReceipt(): ReceiptDto {
            return { format: () => 'RCPT-100' };
          }

          @Disposes()
          public disposeReceipt(_dto: ReceiptDto): void {
            lifecycleEvents.push('receipt:disposed');
          }

          @Produces()
          @Named('async-code')
          public async produceAsyncBanner(): Promise<string> {
            return 'ASYNC-BANNER';
          }
        }
      `
      );

      // Assisted targets in src/assisted-targets/ and AssistedFactories (both abstractClass and interface) in src/factories/
      ws.writeFile(
        'src/assisted-targets/invoice-document.ts',
        `
        import { type Assisted, PreDestroy } from '@sateen/cdi';
        import type { PaymentGateway } from '../contracts/domain-contracts';
        import { lifecycleEvents } from '../billing/payment-impl';

        export class InvoiceDocument {
          public constructor(
            public readonly gateway: PaymentGateway,
            public readonly invoiceId: Assisted<string>
          ) {}

          @PreDestroy()
          public release(): void {
            lifecycleEvents.push(\`doc:release:\${this.invoiceId}\`);
          }
        }

        export class LightweightTag {
          public constructor(public readonly label: Assisted<string>) {}
        }
      `
      );
      ws.writeFile(
        'src/factories/invoice-factories.ts',
        `
        import { AssistedFactory } from '@sateen/cdi';
        import type { InvoiceDocument, LightweightTag } from '../assisted-targets/invoice-document';

        @AssistedFactory()
        export abstract class InvoiceDocumentFactory {
          public abstract create(invoiceId: string): InvoiceDocument;
        }

        /** @assistedFactory */
        export interface LightweightTagFactory {
          make(label: string): LightweightTag;
        }
      `
      );

      // Observers (including IF_EXISTS + EventMetadata + normal-scope proxy extra dependency) and slice roots in src/entrypoints/
      ws.writeFile(
        'src/entrypoints/storefront-facade.ts',
        `
        import {
          type AsyncProvider,
          ContainerRoot,
          type EventEmitter,
          type EventMetadata,
          type Instance,
          type Named,
          Observes,
          ObservesAsync,
          Singleton
        } from '@sateen/cdi';
        import { BetaConsumer } from '../beta/beta-service';
        import type {
          AsyncArchivePort,
          AsyncVault,
          Order,
          OrderSettledEvent,
          PaymentGateway,
          ReceiptDto,
          Repository,
          TaxRule
        } from '../contracts/domain-contracts';
        import type { Provider as FirstProvider } from '../dup-one/provider-bean';
        import type { Provider as SecondProvider } from '../dup-two/provider-bean';
        import { InvoiceDocumentFactory, type LightweightTagFactory } from '../factories/invoice-factories';
        import { BillingNs } from '../namespaces/billing-namespace';
        import type { LazyPlainJob, LazyTrackedJob } from '../billing/payment-impl';
        import { RequestTrace } from '../request/request-trace';

        @Singleton()
        export class SettlementAuditObserver {
          public readonly logs: string[] = [];

          @Observes({ reception: 'IF_EXISTS' })
          public onSettledIfCreated(
            event: OrderSettledEvent,
            meta: EventMetadata,
            trace: RequestTrace
          ): void {
            this.logs.push(\`sync:\${event.orderId}:\${meta.injectionPoint?.beanClassName ?? 'none'}:\${trace.currentId()}\`);
          }

          @ObservesAsync()
          public async onSettledAsync(event: OrderSettledEvent): Promise<void> {
            this.logs.push(\`async:\${event.orderId}\`);
          }
        }

        @ContainerRoot('Storefront')
        @Singleton()
        export class StorefrontFacade {
          public constructor(
            public readonly gateway: PaymentGateway,
            public readonly orderRepo: Repository<Order>,
            public readonly archiveAsync: AsyncProvider<AsyncArchivePort>,
            public readonly vaultAsync: AsyncProvider<AsyncVault<Order>>,
            public readonly receipt: ReceiptDto,
            public readonly bannerAsync: AsyncProvider<Named<string, 'async-code'>>,
            public readonly docFactory: InvoiceDocumentFactory,
            public readonly tagFactory: LightweightTagFactory,
            public readonly rules: readonly TaxRule[],
            public readonly ruleMap: ReadonlyMap<string, TaxRule>,
            public readonly ruleInstance: Instance<TaxRule>,
            public readonly nsTax: BillingNs.TaxCalculator,
            public readonly nsLedger: AsyncProvider<BillingNs.LazyLedger>,
            public readonly lazyTracked: AsyncProvider<LazyTrackedJob>,
            public readonly lazyPlain: AsyncProvider<LazyPlainJob>,
            public readonly p1: Named<FirstProvider, 'first-provider'>,
            public readonly p2: Named<SecondProvider, 'second-provider'>,
            public readonly betaConsumer: BetaConsumer,
            private readonly settledEmitter: EventEmitter<OrderSettledEvent>
          ) {}

          public async checkout(order: Order): Promise<string> {
            const chargeOut = this.gateway.charge(order);
            const savedOut = this.orderRepo.save(order);
            const archivedOut = await (await this.archiveAsync()).archive(order.id);
            const vaultOut = await (await this.vaultAsync()).seal(order);
            const nsOut = (await this.nsLedger()).book(order.id);
            const doc = this.docFactory.create(\`DOC-\${order.id}\`);
            const tag = this.tagFactory.make('VIP');
            await this.lazyTracked();
            const plainOut = (await this.lazyPlain()).run();
            const banner = await this.bannerAsync();
            this.settledEmitter.fire(new (await import('../contracts/domain-contracts')).OrderSettledEvent(order.id));
            await this.settledEmitter.fireAsync(
              new (await import('../contracts/domain-contracts')).OrderSettledEvent(order.id)
            );
            return [
              chargeOut,
              savedOut,
              archivedOut,
              vaultOut,
              nsOut,
              doc.invoiceId,
              tag.label,
              plainOut,
              banner,
              this.receipt.format(),
              String(this.rules.length),
              String(this.ruleMap.get('eu')?.rate() ?? 0),
              String(this.ruleInstance.select("region'\\\\eu").get().rate()),
              this.p1.tag(),
              this.p2.tag(),
              this.betaConsumer.describe(),
              String(this.nsTax.baseTax())
            ].join('|');
          }
        }
      `
      );

      ws.writeFile(
        'src/admin/admin-console.ts',
        `
        import { ContainerRoot, PostConstruct, type Provider, Scoped, Singleton } from '@sateen/cdi';

        @Scoped('tenant')
        export class TenantAdminSession {
          public readonly active = true;
        }

        @ContainerRoot('AdminConsole')
        @Singleton()
        export class AdminConsoleService {
          public constructor(private readonly tenantSession: Provider<TenantAdminSession>) {
            void this.tenantSession;
          }

          @PostConstruct()
          public async warmAdminCache(): Promise<void> {
            await Promise.resolve();
          }

          public status(): string {
            return 'admin-ready';
          }
        }
      `
      );

      const { graph, scanDirs } = buildGraphFromWorkspace(ws.rootDir, ['src'], {
        entrypoints: {
          Order_Sync: ['BetaFoundation'],
          OrderSync: ['AlphaCoordinator']
        }
      });
      const emitter = new TreeShakableCodeEmitter();
      const outputDir = path.join(ws.rootDir, 'src/.cdi');
      const bundle = emitter.emitDirectory(graph, {
        outputDir,
        projectRoot: ws.rootDir,
        scanDirs,
        allowUnawaitedAsyncCreate: true
      });

      writeEmittedBundleToDisk(bundle);

      // Verify slice files exist with collision-disambiguated kebab-case names and import only required chunks
      const slicePaths = bundle.files.filter(f => f.relativePath.startsWith('slices/')).map(f => f.relativePath);
      expect(slicePaths).toEqual([
        'slices/admin-console.slice.gen.ts',
        'slices/order-sync.slice.gen.ts',
        'slices/order-sync-2.slice.gen.ts',
        'slices/storefront.slice.gen.ts'
      ]);
      const adminSliceCode =
        bundle.files.find(f => f.relativePath === 'slices/admin-console.slice.gen.ts')?.content ?? '';
      expect(adminSliceCode).toContain("from '../chunks/admin.gen';");
      expect(adminSliceCode).not.toContain('billing.gen');
      expect(adminSliceCode).not.toContain('registerAdminConsoleObservers');

      // Every chunk resolver carries /* @__NO_SIDE_EFFECTS__ */
      const billingChunkCode = bundle.files.find(f => f.relativePath === 'chunks/billing.gen.ts')?.content ?? '';
      expect(billingChunkCode).toContain('export /* @__NO_SIDE_EFFECTS__ */ function resolveLivePaymentGateway');
      expect(billingChunkCode).toContain(
        'export /* @__NO_SIDE_EFFECTS__ */ async function resolveCloudAsyncArchiveAsync'
      );

      // Strict tsc verification across all source + generated .cdi files
      assertStrictTypeScriptCompilation(ws.rootDir);

      // Runtime execution of index.gen.ts and isolated slice module
      const indexMod = (await import(pathToFileURL(bundle.entryFilePath).href)) as {
        bootstrapAppContainer: (externals: {
          envConfig: { region: string };
          auditTransport: { send(entry: string): string };
        }) => Promise<{
          storefrontFacade: { checkout(order: { id: string; total: number }): Promise<string> };
          settlementAuditObserver: { logs: readonly string[] };
          runScope<ResultType>(
            scopeName: 'request',
            externals: { correlationId: string },
            cb: () => Promise<ResultType>
          ): Promise<ResultType>;
          dispose(): Promise<void>;
        }>;
      };

      const container = await indexMod.bootstrapAppContainer({
        envConfig: { region: 'eu-west' },
        auditTransport: { send: entry => `sent[${entry}]` }
      });

      const summary = await container.runScope('request', { correlationId: 'req-77' }, () =>
        container.storefrontFacade.checkout({ id: 'ORD-1', total: 42 })
      );
      expect(summary).toContain('dec(PAY:sent[eu-west:eu-west:req-77:LivePaymentGateway:ORD-1:42])');
      expect(summary).toContain('cached(saved:ORD-1)');
      expect(summary).toContain('verified(cloud:ORD-1)');
      expect(summary).toContain('enc(vault:ORD-1)');
      expect(summary).toContain('ns-ledger:ORD-1|DOC-ORD-1|VIP|plain-lazy-job|ASYNC-BANNER|DTO:RCPT-100');
      expect(summary).toContain('1|20|20|p1|p2|beta->alpha(b0)|7');
      expect(container.settlementAuditObserver.logs).toEqual(['sync:ORD-1:StorefrontFacade:req-77', 'async:ORD-1']);

      await container.dispose();

      const implMod = (await import(pathToFileURL(path.join(ws.rootDir, 'src/billing/payment-impl.ts')).href)) as {
        lifecycleEvents: readonly string[];
      };
      expect(implMod.lifecycleEvents).toContain('lazyJob:init');
      expect(implMod.lifecycleEvents).toContain('lazyJob:destroy');
      expect(implMod.lifecycleEvents).toContain('ticket:destroy');
      expect(implMod.lifecycleEvents).toContain('receipt:disposed');
      expect(implMod.lifecycleEvents).toContain('doc:release:DOC-ORD-1');

      // Execute standalone slice module directly without loading index.gen.ts
      const adminSliceAbs = path.join(outputDir, 'slices/admin-console.slice.gen.ts');
      const adminSliceMod = (await import(pathToFileURL(adminSliceAbs).href)) as {
        bootstrapAdminConsoleContainer: () => Promise<{
          adminConsoleService: { status(): string };
          dispose(): Promise<void>;
        }>;
      };
      const adminContainer = await adminSliceMod.bootstrapAdminConsoleContainer();
      expect(adminContainer.adminConsoleService.status()).toBe('admin-ready');
      await adminContainer.dispose();
    });

    it('supports lean LiteContainerScope emission, emitOverrides: false, emitChildScopes: true, custom prefixes, and all importExtension modes', () => {
      const ws = createWorkspace('tck-dir-modes-');
      ws.writeFile(
        'src/orders/order-processor.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class OrderProcessor {
          public process(id: string): string { return \`ok:\${id}\`; }
        }
      `
      );
      const { graph, scanDirs } = buildGraphFromWorkspace(ws.rootDir);
      const emitter = new TreeShakableCodeEmitter();

      const leanDir = path.join(ws.rootDir, 'src/.cdi-lean');
      const leanBundle = emitter.emitDirectory(graph, {
        outputDir: leanDir,
        projectRoot: ws.rootDir,
        scanDirs,
        containerPrefix: 'Lean',
        emitOverrides: false,
        emitPluginRegistry: false
      });
      writeEmittedBundleToDisk(leanBundle);

      const contractsCode = leanBundle.files.find(f => f.relativePath === 'contracts.gen.ts')?.content ?? '';
      const indexCode = leanBundle.files.find(f => f.relativePath === 'index.gen.ts')?.content ?? '';
      expect(contractsCode).toContain('createLiteContainerScope');
      expect(contractsCode).not.toContain('LeanOverrides');
      expect(indexCode).not.toContain('registerPlugin');
      expect(indexCode).not.toContain('beginScope');

      // Opt-in emitChildScopes: true + importExtension modes (.js, .ts, none, auto+prefersJsExtension)
      const renderMode = (opts: Partial<EmitDirectoryCodeOptions>): EmittedDirectoryBundle =>
        emitter.emitDirectory(graph, {
          outputDir: path.join(ws.rootDir, 'src/.cdi-mode'),
          projectRoot: ws.rootDir,
          scanDirs,
          emitChildScopes: true,
          ...opts
        });

      const jsBundle = renderMode({ importExtension: '.js' });
      expect(jsBundle.files.find(f => f.relativePath === 'index.gen.ts')?.content).toContain(
        "from './contracts.gen.js';"
      );
      expect(jsBundle.files.find(f => f.relativePath === 'index.gen.ts')?.content).toContain('beginScope');

      const tsBundle = renderMode({ importExtension: '.ts' });
      expect(tsBundle.files.find(f => f.relativePath === 'index.gen.ts')?.content).toContain(
        "from './contracts.gen.ts';"
      );

      const noneBundle = renderMode({ importExtension: 'none', prefersJsExtension: true });
      expect(noneBundle.files.find(f => f.relativePath === 'index.gen.ts')?.content).toContain(
        "from './contracts.gen';"
      );

      const autoJsBundle = renderMode({ importExtension: 'auto', prefersJsExtension: true });
      expect(autoJsBundle.files.find(f => f.relativePath === 'index.gen.ts')?.content).toContain(
        "from './contracts.gen.js';"
      );

      assertStrictTypeScriptCompilation(ws.rootDir, ['src/orders', 'src/.cdi-lean']);
    });
  });

  describe('incremental HMR chunk isolation', () => {
    it('modifies only chunks/billing.gen.ts when billing internals change or depend on an existing shared bean', () => {
      const ws = createWorkspace('tck-dir-hmr-');
      ws.writeFile(
        'src/shared/clock.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class UtcClock {
          public iso(): string { return '2026-01-01T00:00:00Z'; }
        }
      `
      );
      ws.writeFile(
        'src/shipping/carrier-service.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class CarrierService {
          public ship(orderId: string): string { return \`ship:\${orderId}\`; }
        }
      `
      );
      ws.writeFile(
        'src/billing/billing-service.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class BillingService {
          public invoice(orderId: string): string { return \`inv:\${orderId}\`; }
        }
      `
      );

      const emitter = new TreeShakableCodeEmitter();
      const outputDir = path.join(ws.rootDir, 'src/.cdi');

      const first = buildGraphFromWorkspace(ws.rootDir);
      const bundleBefore = emitter.emitDirectory(first.graph, {
        outputDir,
        projectRoot: ws.rootDir,
        scanDirs: first.scanDirs
      });

      // Update src/billing/billing-service.ts to inject UtcClock from src/shared/clock.ts
      ws.writeFile(
        'src/billing/billing-service.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import { UtcClock } from '../shared/clock';
        @Singleton()
        export class BillingService {
          public constructor(private readonly clock: UtcClock) {}
          public invoice(orderId: string): string { return \`inv:\${orderId}@\${this.clock.iso()}\`; }
        }
      `
      );

      const second = buildGraphFromWorkspace(ws.rootDir);
      const bundleAfter = emitter.emitDirectory(second.graph, {
        outputDir,
        projectRoot: ws.rootDir,
        scanDirs: second.scanDirs
      });

      const byRelBefore = new Map(bundleBefore.files.map(f => [f.relativePath, f.content]));
      const byRelAfter = new Map(bundleAfter.files.map(f => [f.relativePath, f.content]));

      expect(byRelAfter.get('contracts.gen.ts')).toBe(byRelBefore.get('contracts.gen.ts'));
      expect(byRelAfter.get('chunks/shared.gen.ts')).toBe(byRelBefore.get('chunks/shared.gen.ts'));
      expect(byRelAfter.get('chunks/shipping.gen.ts')).toBe(byRelBefore.get('chunks/shipping.gen.ts'));
      expect(byRelAfter.get('index.gen.ts')).toBe(byRelBefore.get('index.gen.ts'));
      expect(byRelAfter.get('chunks/billing.gen.ts')).not.toBe(byRelBefore.get('chunks/billing.gen.ts'));
      expect(byRelAfter.get('chunks/billing.gen.ts')).toContain("import { resolveUtcClock } from './shared.gen';");
    });
  });

  describe('esbuild dead-chunk tree-shaking and @Lazy() multi-chunk ESM code-splitting', () => {
    it('eliminates unused eager chunks to 0 bytes and isolates @Lazy() beans into async chunks', async () => {
      const ws = createWorkspace('tck-dir-esbuild-');
      ws.writeFile(
        'package.json',
        JSON.stringify({
          name: 'chunked-esbuild-app',
          type: 'module',
          sideEffects: false
        })
      );
      ws.writeFile(
        'src/contracts/exporter.ts',
        `
        export interface PdfExporter {
          exportPdf(title: string): string;
        }
      `
      );
      ws.writeFile(
        'src/legacy-unused/legacy-report.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class UnreferencedLegacyReport {
          public readonly marker = 'DEAD_EAGER_CHUNK_MARKER_7741';
          public generate(): string { return this.marker; }
        }
      `
      );
      ws.writeFile(
        'src/pdf/font-table.ts',
        `
        export class ExclusiveFontTable {
          public readonly fontMarker = 'EXCLUSIVE_FONT_TABLE_MARKER_8822';
        }
      `
      );
      ws.writeFile(
        'src/pdf/lazy-pdf-exporter.ts',
        `
        import { Lazy, Singleton } from '@sateen/cdi';
        import type { PdfExporter } from '../contracts/exporter';
        import { ExclusiveFontTable } from './font-table';

        @Lazy()
        @Singleton()
        export class LazyPdfExporter implements PdfExporter {
          public readonly lazyMarker = 'LAZY_PDF_EXPORTER_CHUNK_MARKER_8821';
          private readonly fonts = new ExclusiveFontTable();
          public exportPdf(title: string): string {
            return \`\${this.lazyMarker}:\${this.fonts.fontMarker}:\${title}\`;
          }
        }
      `
      );
      ws.writeFile(
        'src/dashboard/dashboard-controller.ts',
        `
        import { type AsyncProvider, ContainerRoot, Singleton } from '@sateen/cdi';
        import type { PdfExporter } from '../contracts/exporter';

        @ContainerRoot('Dashboard')
        @Singleton()
        export class DashboardController {
          public readonly entryMarker = 'EAGER_DASHBOARD_ENTRY_MARKER_1100';
          public constructor(private readonly pdfLoader: AsyncProvider<PdfExporter>) {}
          public async render(title: string): Promise<string> {
            const exporter = await this.pdfLoader();
            return \`\${this.entryMarker}->\${exporter.exportPdf(title)}\`;
          }
        }
      `
      );

      const { graph, scanDirs } = buildGraphFromWorkspace(ws.rootDir);
      const outputDir = path.join(ws.rootDir, 'src/.cdi');
      const bundle = new TreeShakableCodeEmitter().emitDirectory(graph, {
        outputDir,
        projectRoot: ws.rootDir,
        scanDirs,
        emitPluginRegistry: false,
        emitOverrides: false
      });
      writeEmittedBundleToDisk(bundle);
      assertStrictTypeScriptCompilation(ws.rootDir);

      const entryPath = ws.writeFile(
        'src/entry.ts',
        `
        import { createAppScope, resolveDashboardController } from './.cdi/index.gen';
        export async function runDashboard(): Promise<string> {
          const scope = createAppScope();
          return resolveDashboardController(scope).render('Q4');
        }
      `
      );

      const distOut = path.join(ws.rootDir, 'dist-esm');
      await esbuild.build({
        entryPoints: [entryPath],
        outdir: distOut,
        bundle: true,
        splitting: true,
        format: 'esm',
        target: 'es2022',
        treeShaking: true,
        alias: {
          '@sateen/cdi': CONTAINER_SRC_ENTRY
        }
      });

      const jsFiles = fs.readdirSync(distOut).filter(f => f.endsWith('.js'));
      expect(jsFiles.length).toBeGreaterThanOrEqual(2);

      const entryJs = fs.readFileSync(path.join(distOut, 'entry.js'), 'utf8');
      const allJsCombined = jsFiles.map(f => fs.readFileSync(path.join(distOut, f), 'utf8')).join('\n');
      const asyncChunksJs = jsFiles
        .filter(f => f !== 'entry.js')
        .map(f => fs.readFileSync(path.join(distOut, f), 'utf8'))
        .join('\n');

      // 1. Unused eager chunk is 0 bytes across the entire output!
      expect(allJsCombined).not.toContain('DEAD_EAGER_CHUNK_MARKER_7741');
      expect(allJsCombined).not.toContain('UnreferencedLegacyReport');

      // 2. @Lazy() exporter & exclusive dependency are absent from entry.js and isolated in async chunk!
      expect(entryJs).toContain('EAGER_DASHBOARD_ENTRY_MARKER_1100');
      expect(entryJs).not.toContain('LAZY_PDF_EXPORTER_CHUNK_MARKER_8821');
      expect(entryJs).not.toContain('EXCLUSIVE_FONT_TABLE_MARKER_8822');
      expect(asyncChunksJs).toContain('LAZY_PDF_EXPORTER_CHUNK_MARKER_8821');
      expect(asyncChunksJs).toContain('EXCLUSIVE_FONT_TABLE_MARKER_8822');

      const builtEntry = (await import(pathToFileURL(path.join(distOut, 'entry.js')).href)) as {
        runDashboard(): Promise<string>;
      };
      expect(await builtEntry.runDashboard()).toBe(
        'EAGER_DASHBOARD_ENTRY_MARKER_1100->LAZY_PDF_EXPORTER_CHUNK_MARKER_8821:EXCLUSIVE_FONT_TABLE_MARKER_8822:Q4'
      );
    });
  });

  describe('@sateen/plugin-angular colocation inside .cdi/ directory bundles', () => {
    it('auto-colocates angular.ng.gen.ts and slices/<slice>.ng.gen.ts inside .cdi/ and typechecks cleanly with emitDirectory', () => {
      const ws = createWorkspace('tck-dir-ng-coloc-');
      const angularNodeModules = path.join(ANGULAR_PKG_DIR, 'node_modules');

      fs.mkdirSync(path.join(ws.rootDir, 'node_modules/@sateen'), { recursive: true });
      fs.symlinkSync(CONTAINER_PKG_DIR, path.join(ws.rootDir, 'node_modules/@sateen/cdi'), 'dir');
      fs.symlinkSync(ANGULAR_PKG_DIR, path.join(ws.rootDir, 'node_modules/@sateen/plugin-angular'), 'dir');
      fs.symlinkSync(path.join(angularNodeModules, '@angular'), path.join(ws.rootDir, 'node_modules/@angular'), 'dir');
      fs.symlinkSync(path.join(angularNodeModules, 'rxjs'), path.join(ws.rootDir, 'node_modules/rxjs'), 'dir');

      ws.writeFile(
        'package.json',
        JSON.stringify({
          name: 'ng-cdi-coloc-app',
          type: 'module',
          dependencies: {
            '@angular/core': '20.0.6',
            '@sateen/cdi': '0.1.0',
            '@sateen/plugin-angular': '0.1.0'
          }
        })
      );
      ws.writeFile(
        'src/billing/order-service.ts',
        `
        import { ContainerRoot, Singleton } from '@sateen/cdi';

        export interface OrderPort {
          place(sku: string): string;
        }

        @ContainerRoot('Checkout')
        @Singleton()
        export class LiveOrderService implements OrderPort {
          public place(sku: string): string {
            return \`placed:\${sku}\`;
          }
        }
      `
      );

      const outputDir = path.join(ws.rootDir, 'src/.cdi');
      const entryFilePath = path.join(outputDir, 'index.gen.ts');
      const parser = new TsAstSourceParser();
      const scanDirs = [path.join(ws.rootDir, 'src')];
      const resolver = new WorkspaceModuleResolver(ws.rootDir, parser, undefined, scanDirs);
      const scanned = new WorkspaceFileScanner().scanFilesWithStats(scanDirs, { rootDir: ws.rootDir });
      const parsedMap = new Map<string, ReturnType<TsAstSourceParser['parseFile']>>();
      const initialParsed = scanned.map(item => {
        const parsed = parser.parseFile(item.filePath, fs.readFileSync(item.filePath, 'utf8'));
        parsedMap.set(item.filePath, parsed);
        return parsed;
      });
      resolver.resetSnapshot(parsedMap);

      const prepared = prepareSpiAndExtensions({
        rootDir: ws.rootDir,
        outputPath: entryFilePath,
        resolver,
        parser,
        initialParsedFiles: initialParsed,
        autoDiscoverPackages: true,
        loadServicesJson: true
      });
      const graph = new BeanGraphBuilder(resolver).build(prepared.parsedFiles, {
        programmaticExternals: prepared.externals,
        injectedSymbolIds: prepared.injectedSymbolIds
      });

      const bundle = new TreeShakableCodeEmitter().emitDirectory(graph, {
        outputDir,
        projectRoot: ws.rootDir,
        scanDirs
      });
      writeEmittedBundleToDisk(bundle);

      runValidationExtensions(graph, prepared.effectiveExtensions, {
        rootDir: ws.rootDir,
        outputPath: entryFilePath,
        parsedFiles: prepared.parsedFiles,
        resolver
      });

      const colocatedNgRoot = path.join(outputDir, 'angular.ng.gen.ts');
      const colocatedNgSlice = path.join(outputDir, 'slices/checkout.ng.gen.ts');
      expect(fs.existsSync(colocatedNgRoot)).toBe(true);
      expect(fs.existsSync(colocatedNgSlice)).toBe(true);
      expect(fs.existsSync(path.join(outputDir, 'index.ng.gen.ts'))).toBe(false);

      expect(fs.readFileSync(colocatedNgRoot, 'utf8')).toContain("from './index.gen';");
      expect(fs.readFileSync(colocatedNgSlice, 'utf8')).toContain("from '../index.gen';");

      assertStrictTypeScriptCompilation(ws.rootDir, ['src'], {
        '@sateen/plugin-angular': [path.join(ANGULAR_PKG_DIR, 'src/index.ts')]
      });
    });
  });
});
