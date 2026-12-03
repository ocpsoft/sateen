/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { CdiSecurityError, createContainerScope, definePluginContract } from '@sateen/cdi';
import { checkContainerFreshness, generateContainer } from '@sateen/cdi/codegen';
import {
  attachMcpRuntimeProbe,
  attachMcpRuntimeProbeSync,
  BoundedRingBuffer,
  buildProjectGraphInMemory,
  CdiGraphQueryService,
  type CdiLlmMetadataManifest,
  CdiMcpServer,
  createAutoDiscoveredCdiExtension,
  createCdiMcpServer,
  createMcpMetadataExtension,
  createMcpPluginConfig,
  DEFAULT_MCP_METADATA_RELATIVE_PATH,
  queryRuntimeProbeSocket,
  runMcpCli
} from '@sateen/mcp';
import { afterEach, describe, expect, it } from 'vitest';
import {
  formatRootRelativePosixPath,
  parseOptionalStringArrayArgument,
  requireSafeStringArgument,
  resolveSafeSocketPath
} from '../../packages/mcp/src/security/path-guard';

type TempWorkspace = {
  readonly rootDir: string;
  write(relPath: string, content: string): string;
};

const activeTempDirs: string[] = [];

function createTempWorkspace(): TempWorkspace {
  const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sateen-tck-mcp-'));
  const rootDir = fs.realpathSync(rawDir);
  activeTempDirs.push(rootDir);
  fs.writeFileSync(
    path.join(rootDir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true
        },
        include: ['src']
      },
      null,
      2
    ),
    'utf8'
  );
  return {
    rootDir,
    write(relPath: string, content: string): string {
      const fullPath = path.join(rootDir, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, 'utf8');
      return fullPath;
    }
  };
}

function seedRichArchitectureWorkspace(ws: TempWorkspace): void {
  ws.write(
    'src/contracts.ts',
    `
import { type CdiExternals, defineScope, bindInterceptor, type InvocationContext, type MethodInterceptor, Singleton, type Named } from '@sateen/cdi';

export const RequestScoped = defineScope('request', { proxy: true });

export interface AppExternals extends CdiExternals {
  readonly stripeSecret: Named<string, 'stripeSecret'>;
  readonly region: Named<string, 'region'>;
}

export interface PaymentGateway {
  charge(amount: number): string;
}

export interface FraudEngine {
  score(amount: number): Promise<number>;
}

export interface ReportExporter {
  exportCsv(): string;
}

export interface AuditSink {
  write(entry: string): void;
}

export interface PricingRule {
  apply(cents: number): number;
}

export class OrderPlacedEvent {
  public constructor(public readonly orderId: string) {}
}

export class SystemBootEvent {
  public constructor(public readonly ts: number) {}
}

export class MetricsFlushedEvent {
  public constructor(public readonly count: number) {}
}

@Singleton()
export class TraceInterceptor implements MethodInterceptor {
  public intercept(ctx: InvocationContext): unknown {
    return ctx.proceed();
  }
}

@Singleton()
export class MetricInterceptor implements MethodInterceptor {
  public intercept(ctx: InvocationContext): unknown {
    return ctx.proceed();
  }
}

export const Traced = bindInterceptor(TraceInterceptor);
export const Metered = bindInterceptor(MetricInterceptor);
`
  );

  ws.write(
    'src/gateways.ts',
    `
import { Alternative, Decorator, type Delegate, Dependent, Disposes, InjectionPoint, Lazy, type Named, PreDestroy, Primary, Priority, Produces, Singleton } from '@sateen/cdi';
import { type AuditSink, type FraudEngine, type PaymentGateway, type PricingRule, type ReportExporter, RequestScoped, Traced } from './contracts';

@Singleton()
export class DefaultGateway implements PaymentGateway {
  public charge(amount: number): string {
    return 'default:' + amount;
  }
}

@Singleton()
@Primary()
export class PrimaryGateway implements PaymentGateway {
  public charge(amount: number): string {
    return 'primary:' + amount;
  }
}

@Singleton()
@Alternative()
@Priority(50)
export class BackupAltGateway implements PaymentGateway {
  public charge(amount: number): string {
    return 'backup-alt:' + amount;
  }
}

@Singleton()
@Alternative()
@Priority(100)
export class StripeGateway implements PaymentGateway {
  public constructor(private readonly secret: Named<string, 'stripeSecret'>) {}
  public charge(amount: number): string {
    return 'stripe:' + this.secret + ':' + amount;
  }
}

@Decorator()
@Priority(10)
export class AuditPaymentDecorator implements PaymentGateway {
  public constructor(private readonly delegate: Delegate<PaymentGateway>) {}
  public charge(amount: number): string {
    return 'audit(' + this.delegate.charge(amount) + ')';
  }
}

@Decorator()
@Priority(5)
export class CappedPricingDecorator implements PricingRule {
  public constructor(private readonly delegate: Delegate<PricingRule>) {}
  public apply(cents: number): number {
    return Math.min(100_000, this.delegate.apply(cents));
  }
}

@RequestScoped()
export class RequestCorrelationContext {
  public readonly correlationId = 'req-1';
}

@Dependent()
export class StatefulTempBuffer {
  public constructor(public readonly ip: InjectionPoint) {}
  @PreDestroy()
  public cleanup(): void {}
}

@Singleton()
export class ConsoleAuditSink implements AuditSink {
  public write(_entry: string): void {}
}

export class HeavyMlWeights {
  public loadWeights(): number {
    return 42;
  }
}

@Singleton()
@Lazy()
export class NeuralFraudEngine implements FraudEngine {
  public constructor(
    private readonly weights: HeavyMlWeights,
    private readonly audit: ConsoleAuditSink,
    private readonly gateway: PaymentGateway,
    private readonly rules: readonly PricingRule[],
    private readonly dbUrl: Named<string, 'dbUrl'>
  ) {}

  @Traced()
  public async score(amount: number): Promise<number> {
    this.audit.write(this.gateway.charge(amount) + ':' + this.dbUrl + ':' + this.rules.length);
    return this.weights.loadWeights();
  }
}

@Singleton()
export class SyncCsvExporter implements ReportExporter {
  public exportCsv(): string {
    return 'sync-id,total';
  }
}

@Singleton()
@Lazy()
export class LeakedLazyExporter implements ReportExporter {
  public exportCsv(): string {
    return 'id,total';
  }
}

@Singleton()
@Lazy()
export class OrphanLazyJob {
  public execute(): string {
    return 'orphan';
  }
}

@Singleton()
@Primary()
export class VatRule implements PricingRule {
  public apply(cents: number): number {
    return cents + 100;
  }
}

@Singleton()
export class LoyaltyDiscountRule implements PricingRule {
  public apply(cents: number): number {
    return Math.max(0, cents - 50);
  }
}

@Singleton()
export class InfraProducerModule {
  @Produces()
  @Named('dbUrl')
  public createDbUrl(region: Named<string, 'region'>): string {
    return 'postgres://' + region;
  }

  @Disposes()
  public closeDbUrl(_url: Named<string, 'dbUrl'>, _audit: AuditSink): void {}
}
`
  );

  ws.write(
    'src/slices.ts',
    `
import { type AsyncProvider, ContainerRoot, Dependent, type EventEmitter, Inject, type Instance, type Named, Observes, ObservesAsync, PostConstruct, Priority, type Provider, Singleton } from '@sateen/cdi';
import { ConsoleAuditSink, RequestCorrelationContext, StatefulTempBuffer } from './gateways';
import { type AuditSink, type FraudEngine, Metered, MetricsFlushedEvent, OrderPlacedEvent, type PaymentGateway, type PricingRule, type ReportExporter, SystemBootEvent, Traced } from './contracts';

@Singleton()
@ContainerRoot('EdgeCheckout')
export class CheckoutFacade {
  @Inject()
  public correlation!: RequestCorrelationContext;

  public constructor(
    private readonly gateway: PaymentGateway,
    private readonly fraud: AsyncProvider<FraudEngine>,
    private readonly rules: readonly PricingRule[],
    private readonly tempBuffer: StatefulTempBuffer,
    private readonly auditConcrete: ConsoleAuditSink,
    private readonly events: EventEmitter<OrderPlacedEvent>,
    private readonly flushEvents: EventEmitter<MetricsFlushedEvent>,
    private readonly dbUrl: Named<string, 'dbUrl'>,
    private readonly optionalNote?: Named<string, 'missingNote'>
  ) {}

  @Traced()
  @Metered()
  public async submit(amount: number): Promise<string> {
    const risk = await this.fraud();
    const total = this.rules.reduce((acc, r) => r.apply(acc), amount) + (await risk.score(amount));
    this.events.fire(new OrderPlacedEvent('ord-1'));
    this.flushEvents.fire(new MetricsFlushedEvent(1));
    return this.gateway.charge(total) + ':' + this.dbUrl + ':' + (this.optionalNote ?? 'none') + ':' + Boolean(this.tempBuffer) + ':' + Boolean(this.auditConcrete);
  }
}

@Dependent()
export class AsyncBootLedger {
  @PostConstruct()
  public async warmLedger(): Promise<void> {}
}

@Singleton()
@ContainerRoot('AdminWorker')
export class AdminReportRunner {
  public constructor(
    private readonly ledger: AsyncBootLedger,
    private readonly exporterLookup: Instance<ReportExporter>,
    private readonly pricingProvider: Provider<PricingRule>
  ) {}

  public run(): string {
    void this.ledger;
    void this.pricingProvider();
    return this.exporterLookup.get().exportCsv();
  }
}

@Singleton()
export class SecondaryReportAuditor {
  public constructor(private readonly exporterLookup: Instance<ReportExporter>) {}

  public countExporters(): number {
    return [...this.exporterLookup].length;
  }
}

@Singleton()
export class OrderAnalyticsObserver {
  @Observes({ reception: 'IF_EXISTS' })
  @Priority(20)
  public onOrderSync(_event: OrderPlacedEvent, _audit: AuditSink): void {}

  @Observes()
  @Priority(20)
  public onOrderSyncTie(_event: OrderPlacedEvent): void {}

  @ObservesAsync()
  @Priority(5)
  public async onOrderAsync(_event: OrderPlacedEvent): Promise<void> {}

  @Observes()
  public onSystemBoot(_event: SystemBootEvent): void {}
}
`
  );
}

afterEach(() => {
  while (activeTempDirs.length > 0) {
    const dir = activeTempDirs.pop();
    if (dir !== undefined && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Self-Registering cdiExtension Auto-Discovery SPI', () => {
  describe('when @sateen/mcp is installed in node_modules', () => {
    it('auto-discovers cdiExtension packages during generateContainer and respects read-only checkContainerFreshness', () => {
      const ws = createTempWorkspace();
      seedRichArchitectureWorkspace(ws);

      const builtMcpDir = path.resolve(import.meta.dirname, '../../packages/mcp');
      const nmCdiScopeDir = path.join(ws.rootDir, 'node_modules/@sateen');
      fs.mkdirSync(nmCdiScopeDir, { recursive: true });
      fs.symlinkSync(builtMcpDir, path.join(nmCdiScopeDir, 'mcp'), 'dir');

      // Also populate edge-case dependency entries to exercise discovery resilience
      ws.write('node_modules/plain-lib/package.json', JSON.stringify({ name: 'plain-lib', version: '1.0.0' }, null, 2));
      ws.write(
        'node_modules/unbuilt-ext/package.json',
        JSON.stringify({ name: 'unbuilt-ext', cdiExtension: './dist/missing.cjs' }, null, 2)
      );
      ws.write(
        'node_modules/non-factory-ext/package.json',
        JSON.stringify({ name: 'non-factory-ext', cdiExtension: './index.cjs' }, null, 2)
      );
      ws.write('node_modules/non-factory-ext/index.cjs', 'module.exports = { noop: true };\n');

      ws.write(
        'package.json',
        JSON.stringify(
          {
            name: 'sample-commerce-app',
            private: true,
            dependencies: {
              'plain-lib': '1.0.0',
              'missing-pkg': '1.0.0'
            },
            devDependencies: {
              '@sateen/mcp': '0.1.0',
              'unbuilt-ext': '1.0.0'
            },
            peerDependencies: {
              'non-factory-ext': '1.0.0'
            }
          },
          null,
          2
        )
      );

      generateContainer({
        rootDir: ws.rootDir,
        containerPrefix: 'Shop',
        mcp: { srpDependencyThreshold: 5 }
      });

      const autoMetaPath = path.join(ws.rootDir, DEFAULT_MCP_METADATA_RELATIVE_PATH);
      expect(fs.existsSync(autoMetaPath)).toBe(true);
      const manifest = JSON.parse(fs.readFileSync(autoMetaPath, 'utf8')) as CdiLlmMetadataManifest;
      expect(manifest.containerPrefix).toBe('Shop');
      expect(manifest.slices.map(s => s.name)).toEqual(['Shop', 'AdminWorker', 'EdgeCheckout']);

      // Deleting cdi-meta.json and running checkContainerFreshness must NOT mutate disk
      fs.unlinkSync(autoMetaPath);
      expect(checkContainerFreshness({ rootDir: ws.rootDir, containerPrefix: 'Shop' })).toBe(true);
      expect(fs.existsSync(autoMetaPath)).toBe(false);

      // Explicit extension with the same name takes precedence without running twice, and package.json without deps works
      const manualExt = createMcpMetadataExtension({
        rootDir: ws.rootDir,
        metadataOutput: '.cache/manual-override.json'
      });
      generateContainer({
        rootDir: ws.rootDir,
        containerPrefix: 'Shop',
        extensions: [manualExt]
      });
      expect(fs.existsSync(path.join(ws.rootDir, '.cache/manual-override.json'))).toBe(true);
      expect(fs.existsSync(autoMetaPath)).toBe(false);

      const minimalWs = createTempWorkspace();
      minimalWs.write('package.json', JSON.stringify({ name: 'bare-pkg' }));
      minimalWs.write(
        'src/ping.ts',
        `import { Singleton } from '@sateen/cdi';\n@Singleton()\nexport class PingBean {}\n`
      );
      expect(generateContainer({ rootDir: minimalWs.rootDir }).beanCount).toBe(1);
    });
  });
});

describe('BoundedRingBuffer, McpMetadataBuildExtension, and CdiGraphQueryService', () => {
  describe('metadata projection, path guards, static queries, and non-mutating simulations', () => {
    it('projects full JSR-365 graphs, validates path boundaries, and simulates refactorings in memory', () => {
      const tiny = new BoundedRingBuffer<number>(0);
      expect(tiny.capacity).toBe(1);
      tiny.push(10);
      tiny.push(20);
      expect(tiny.size).toBe(1);
      expect(tiny.toArray()).toEqual([20]);

      const ring = new BoundedRingBuffer<string>(3);
      expect(ring.toArray()).toEqual([]);
      ring.push('a');
      ring.push('b');
      expect(ring.toArray()).toEqual(['a', 'b']);
      ring.push('c');
      ring.push('d');
      expect(ring.toArray()).toEqual(['b', 'c', 'd']);
      ring.clear();
      expect(ring.size).toBe(0);

      const ws = createTempWorkspace();
      seedRichArchitectureWorkspace(ws);

      const extension = createMcpMetadataExtension({
        rootDir: ws.rootDir,
        srpDependencyThreshold: 5
      });

      generateContainer({
        rootDir: ws.rootDir,
        services: [
          {
            implementation: 'ExternalMetricsClient',
            from: '@acme/metrics-sdk',
            scope: 'singleton'
          }
        ],
        extensions: [extension]
      });

      expect(extension.lastWritten).toBe(true);
      expect(extension.lastManifest?.beans.find(b => b.name === 'ExternalMetricsClient')?.origin).toBe('spi');

      // Second identical run skips disk write; threshold change writes updated file
      generateContainer({
        rootDir: ws.rootDir,
        services: [
          {
            implementation: 'ExternalMetricsClient',
            from: '@acme/metrics-sdk',
            scope: 'singleton'
          }
        ],
        extensions: [extension]
      });
      expect(extension.lastWritten).toBe(false);

      const updatedExt = createMcpMetadataExtension({ rootDir: ws.rootDir, srpDependencyThreshold: 99 });
      generateContainer({ rootDir: ws.rootDir, extensions: [updatedExt] });
      expect(updatedExt.lastWritten).toBe(true);

      // Path guards, disabled mode, and read-only fallback checks
      expect(formatRootRelativePosixPath(ws.rootDir, 'pkg://@acme/sdk')).toBe('pkg://@acme/sdk');
      expect(() => resolveSafeSocketPath('   ')).toThrow(CdiSecurityError);
      expect(() => resolveSafeSocketPath('bad\0sock')).toThrow(CdiSecurityError);
      expect(() => resolveSafeSocketPath('tcp://127.0.0.1:9000')).toThrow(CdiSecurityError);
      expect(resolveSafeSocketPath('\\\\.\\pipe\\sateen-probe')).toBe('\\\\.\\pipe\\sateen-probe');
      expect(resolveSafeSocketPath(path.join(ws.rootDir, 'local.sock'))).toBe(path.join(ws.rootDir, 'local.sock'));
      expect(() => requireSafeStringArgument('   ', 'field')).toThrow(/valid identifier/);
      expect(() => requireSafeStringArgument('x'.repeat(600), 'field')).toThrow(/valid identifier/);
      expect(() => requireSafeStringArgument('bad\nline', 'field')).toThrow(/valid identifier/);
      expect(() => parseOptionalStringArrayArgument('not-an-array', 'items')).toThrow(/array of non-empty strings/);

      const simpleWs = createTempWorkspace();
      simpleWs.write(
        'src/simple.ts',
        `
import { Primary, Singleton } from '@sateen/cdi';
export interface Greeter { greet(): string; }
export interface SecondaryPort { ping(): string; }
@Singleton()
export class SolePort implements SecondaryPort { public ping(): string { return 'pong'; } }
@Singleton()
export class FallbackGreeter implements Greeter { public greet(): string { return 'fallback'; } }
@Singleton()
@Primary()
export class PrimaryGreeter implements Greeter {
  public constructor(private readonly port: SecondaryPort) {}
  public greet(): string { return 'hi:' + this.port.ping(); }
}
`
      );

      const disabledExt = createMcpMetadataExtension({ rootDir: simpleWs.rootDir, enabled: false });
      generateContainer({ rootDir: simpleWs.rootDir, extensions: [disabledExt] });
      expect(disabledExt.lastManifest).toBeUndefined();

      const autoExt = createAutoDiscoveredCdiExtension({
        rootDir: simpleWs.rootDir,
        containerPrefix: 'Custom',
        mcpConfig: { metadataOutput: '.cache/custom-meta.json' }
      });
      generateContainer({ rootDir: simpleWs.rootDir, containerPrefix: 'Custom', extensions: [autoExt] });
      expect(fs.existsSync(path.join(simpleWs.rootDir, '.cache/custom-meta.json'))).toBe(true);

      const traversalExt = createMcpMetadataExtension({
        rootDir: simpleWs.rootDir,
        metadataOutput: '../escaped-meta.json'
      });
      expect(() => generateContainer({ rootDir: simpleWs.rootDir, extensions: [traversalExt] })).toThrow(
        CdiSecurityError
      );

      const defaultExt = createMcpMetadataExtension();
      const builtGraph = buildProjectGraphInMemory(simpleWs.rootDir).graph;
      defaultExt.validation({
        graph: builtGraph,
        containerPrefix: 'CtxPrefix',
        readOnlyCheck: true,
        addDeploymentError: () => {}
      });
      expect(defaultExt.lastManifest?.containerPrefix).toBe('CtxPrefix');
      expect(defaultExt.lastOutputPath).toBeDefined();
      expect(defaultExt.lastWritten).toBe(false);

      // Query service & simulator scenarios
      const service = new CdiGraphQueryService(ws.rootDir, {}, { srpDependencyThreshold: 5 });
      expect(service.getManifest()).toBe(service.getManifest());
      expect(service.getOverview().slices).toHaveLength(3);
      expect(service.getOverview('EdgeCheckout').slices).toHaveLength(1);
      expect(service.explainBinding('PaymentGateway').interfaceBinding?.winner).toBe('StripeGateway');
      expect(service.explainBinding('NeuralFraudEngine').matchingBeans[0]?.name).toBe('NeuralFraudEngine');
      expect(service.explainBinding('Missing').found).toBe(false);
      expect(service.traceDependencyPath('CheckoutFacade', 'HeavyMlWeights').connected).toBe(true);
      expect(service.traceDependencyPath('CheckoutFacade', 'CheckoutFacade').connected).toBe(true);
      expect(service.traceDependencyPath('HeavyMlWeights', 'CheckoutFacade').connected).toBe(false);
      expect(service.traceDependencyPath('MissingSource', 'CheckoutFacade').connected).toBe(false);
      expect(service.traceDependencyPath('CheckoutFacade', 'MissingTarget').connected).toBe(false);
      expect(service.analyzeCutPoints().activeAsyncBoundaries).toHaveLength(1);
      expect(service.auditSolidAndHealth().healthy).toBe(true);

      expect(service.simulateRefactoring({ markLazy: ['StripeGateway'] }).deploymentError?.code).toBe(
        'EAGER_DEPENDENCY_ON_LAZY_BEAN'
      );
      expect(service.simulateRefactoring({ sliceRoots: ['UnknownRoot'] }).deploymentError?.source).toBeUndefined();

      const explicitService = new CdiGraphQueryService(ws.rootDir, {
        scan: ['src'],
        output: 'src/custom.gen.ts',
        typeResolution: 'syntactic',
        extensions: [],
        autoDiscoverPackages: false,
        entrypoints: { ExistingSlice: ['AdminReportRunner'] }
      });
      expect(
        explicitService.simulateRefactoring({
          vetoBeans: ['StripeGateway', 'BackupAltGateway'],
          sliceRoots: ['CheckoutFacade']
        }).valid
      ).toBe(true);

      const invalidScanService = new CdiGraphQueryService(ws.rootDir, { scan: ['../outside-boundary'] });
      expect(() => invalidScanService.auditSolidAndHealth()).toThrow(CdiSecurityError);
      expect(() => invalidScanService.simulateRefactoring({ markLazy: ['CheckoutFacade'] })).toThrow(CdiSecurityError);

      const lazySimWs = createTempWorkspace();
      lazySimWs.write(
        'src/lazy-sim.ts',
        `
import { type AsyncProvider, Singleton } from '@sateen/cdi';
export class SubLeaf {}
@Singleton()
export class HeavyWorker { public constructor(public readonly leaf: SubLeaf) {} }
@Singleton()
export class EntryController { public constructor(public readonly worker: AsyncProvider<HeavyWorker>) {} }
`
      );
      expect(
        new CdiGraphQueryService(lazySimWs.rootDir).simulateRefactoring({ markLazy: ['HeavyWorker'] }).comparison
          ?.newlyIsolatedAsyncBeans
      ).toEqual(['HeavyWorker', 'SubLeaf']);

      const brokenWs = createTempWorkspace();
      brokenWs.write(
        'src/broken.ts',
        `import { Singleton } from '@sateen/cdi';\nexport interface UnboundPort { call(): void; }\n@Singleton()\nexport class BrokenConsumer { public constructor(public readonly port: UnboundPort) {} }\n`
      );
      expect(new CdiGraphQueryService(brokenWs.rootDir).auditSolidAndHealth().deploymentError?.code).toBe(
        'MISSING_BINDING'
      );
    });
  });
});

describe('ContainerRuntimeProbe, CdiMcpServer, and runMcpCli', () => {
  describe('runtime telemetry modes, JSON-RPC 2.0 protocol, and CLI transport', () => {
    it('instruments scopes in dev and production modes and serves all 7 MCP tools over JSON-RPC and CLI stdio', async () => {
      const rawScope = createContainerScope({ apiKey: 'secret-value' });
      const prevNodeEnv = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = 'production';
        expect(attachMcpRuntimeProbeSync(rawScope).mode).toBe('disabled');
        process.env.NODE_ENV = 'development';
        const autoDev = attachMcpRuntimeProbeSync(rawScope);
        expect(autoDev.mode).toBe('dev');
        autoDev.scope.getOrCreate('ClockTestBean', () => ({ ok: true }));
      } finally {
        process.env.NODE_ENV = prevNodeEnv;
      }

      const disabledAsync = await attachMcpRuntimeProbe(rawScope, { mode: 'disabled', socketPath: 'ignored.sock' });
      expect(disabledAsync.snapshot().mode).toBe('disabled');
      await disabledAsync.close();

      let fakeClock = 1_000;
      const commerceRaw = createContainerScope({ apiKey: 'super-secret', region: 'us-east-1' }, { overrideA: 1 });
      await using probe = await attachMcpRuntimeProbe(commerceRaw, {
        mode: 'dev',
        containerName: 'CommerceApp',
        maxBufferEntries: 5,
        longLivedChildScopeThresholdMs: 500,
        now: () => fakeClock
      });

      const scope = probe.scope;
      expect(scope.overrides).toEqual({ overrideA: 1 });
      scope.registerDisposable(() => {});

      const syncToken = Symbol('CheckoutService');
      scope.getOrCreate(syncToken, s => {
        s.registerInit(() => {
          fakeClock += 15;
        });
        fakeClock += 25;
        return { ready: true };
      });
      scope.getOrCreate(syncToken, () => ({ ready: false }));
      expect(scope.hasScope('singleton')).toBe(true);
      expect(scope.hasInstance(syncToken)).toBe(true);
      let asyncInitCompleted = false;
      scope.registerInit(async () => {
        await Promise.resolve();
        asyncInitCompleted = true;
      });
      scope.flushSyncInits();
      expect(asyncInitCompleted).toBe(false);
      await scope.init();
      expect(asyncInitCompleted).toBe(true);

      const wrapperEvents: string[] = [];
      scope.setHostInstantiationWrapper(fn => {
        wrapperEvents.push('wrapped');
        return fn();
      });
      expect(scope.runInHostContext(() => 'host-ok')).toBe('host-ok');
      expect(wrapperEvents).toEqual(['wrapped']);
      scope.setHostInstantiationWrapper(undefined);

      await scope.getOrCreateAsync('LazyFraudEngine', async () => {
        fakeClock += 40;
        return { model: 'v2' };
      });
      await scope.getOrCreateAsync('LazyFraudEngine', async () => ({ model: 'v3' }));

      const depOne = scope.trackDependentInstance(() => ({ id: 1 }));
      await scope.trackDependentInstanceAsync(async () => ({ id: 2 }));
      const depPrimitive = scope.trackDependentInstance(() => 'primitive');
      await scope.destroyInstance(depPrimitive);
      await scope.destroyInstance({ untracked: true });

      const contract = definePluginContract<{ run(): string }>('TaxPlugin');
      await scope.registerPlugin(contract, { qualifier: 'eu', instance: { run: () => 'ok' } });
      await scope.registerPlugin('PlainPlugin', { instance: { run: () => 'plain' } });
      expect(scope.getPlugins(contract, 'eu')).toHaveLength(1);
      expect(scope.getPluginCandidates('TaxPlugin')).toHaveLength(1);

      scope.registerObserver<string>('OrderPlaced', () => {
        fakeClock += 5;
      });
      scope.registerObserver<string>(
        'OrderPlaced',
        async () => {
          fakeClock += 5;
        },
        0,
        { asyncOnly: true }
      );
      const emitter = scope.getEventEmitter<string>('OrderPlaced');
      emitter.fire('ord-1');
      await emitter.fireAsync('ord-2');
      emitter.select('urgent').fire('ord-3');
      scope.getEventEmitter<string>(['AuditA', 'AuditB']).fire('multi-1');

      await scope.runScope('request', child => {
        child.getOrCreate('ChildSingleton', () => ({ ok: true }), 'singleton');
        return child.scopeName;
      });
      await scope.runScope('request', { requestId: 'r-9' }, child => child.externals.requestId);

      const childOnlyProbe = attachMcpRuntimeProbeSync(commerceRaw.createChildScope('isolated'), { mode: 'dev' });
      childOnlyProbe.scope.getOrCreate('RootFallback', () => ({ ok: true }), 'singleton');
      await childOnlyProbe.scope[Symbol.asyncDispose]();

      const cappedProbe = attachMcpRuntimeProbeSync(createContainerScope({}), { mode: 'dev', maxBufferEntries: 1 });
      for (let i = 0; i < 6; i += 1) {
        cappedProbe.scope.getOrCreate(`Tok${i}`, () => ({ i }));
      }
      expect(cappedProbe.snapshot().beanMetrics).toHaveLength(4);

      const stuckChild = scope.createChildScope('request', { requestId: 'stuck-1' });
      fakeClock += 1_000;
      await scope.destroyInstance(depOne);

      const devSnap = probe.snapshot();
      expect(devSnap.leakReport.longLivedChildScopes).toHaveLength(1);
      await stuckChild.dispose();
      await scope.dispose();
      await scope.dispose();

      // Production IPC channel + MCP Server + CLI
      const ws = createTempWorkspace();
      seedRichArchitectureWorkspace(ws);
      const socketPath = path.join(ws.rootDir, 'cdi-probe.sock');
      const prodRaw = createContainerScope({ dbPassword: 'secret' });
      const prodProbe = await attachMcpRuntimeProbe(prodRaw, {
        mode: 'production',
        containerName: 'ProdService',
        socketPath,
        rootDir: ws.rootDir
      });
      prodProbe.scope.getOrCreate('HealthBean', () => ({ ok: true }));

      const overIpc = await queryRuntimeProbeSocket(socketPath, ws.rootDir);
      expect(overIpc.externalsRedacted).toBe(true);
      await expect(queryRuntimeProbeSocket(socketPath, ws.rootDir, 8)).rejects.toThrow(/exceeded maximum frame size/);
      await expect(queryRuntimeProbeSocket('../escape.sock', ws.rootDir)).rejects.toThrow(CdiSecurityError);
      await expect(
        attachMcpRuntimeProbe(prodRaw, { mode: 'production', socketPath: '../escape.sock', rootDir: ws.rootDir })
      ).rejects.toThrow(CdiSecurityError);

      expect(new CdiMcpServer().listTools()).toHaveLength(7);
      const server = createCdiMcpServer({
        rootDir: ws.rootDir,
        mcpConfig: { srpDependencyThreshold: 5 },
        runtimeProbe: prodProbe
      });

      expect((await server.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' }))?.error).toBeUndefined();
      expect(await server.handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
      expect(
        await server.handleRawMessage(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))
      ).toBeUndefined();
      expect((await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'ping' }))?.result).toEqual({});
      expect((await server.handleRequest({ jsonrpc: '2.0', id: 3, method: 'tools/list' }))?.error).toBeUndefined();

      const callTool = async (name: string, args?: Record<string, string | readonly string[]>) =>
        server.handleRequest({
          jsonrpc: '2.0',
          id: name,
          method: 'tools/call',
          params: args !== undefined ? { name, arguments: args } : { name }
        });

      await callTool('cdi_get_overview');
      await callTool('cdi_get_overview', { slice: 'EdgeCheckout' });
      await callTool('cdi_explain_binding', { target: 'PaymentGateway' });
      await callTool('cdi_trace_path', { from: 'CheckoutFacade', to: 'HeavyMlWeights' });
      await callTool('cdi_analyze_cut_points');
      await callTool('cdi_audit_solid_and_health');
      await callTool('cdi_simulate_refactoring', { markLazy: ['StripeGateway'] });
      await callTool('cdi_runtime_inspect');
      await callTool('cdi_runtime_inspect', { socketPath: 'cdi-probe.sock' });
      await callTool('cdi_unknown_tool');
      await callTool('cdi_explain_binding', {});

      const defaultSockServer = createCdiMcpServer({ rootDir: ws.rootDir, defaultSocketPath: 'cdi-probe.sock' });
      await defaultSockServer.handleRequest({
        jsonrpc: '2.0',
        id: 'def-sock',
        method: 'tools/call',
        params: { name: 'cdi_runtime_inspect' }
      });

      const nonErrServer = createCdiMcpServer({
        rootDir: ws.rootDir,
        runtimeProbe: {
          snapshot() {
            throw 'non-error';
          }
        }
      });
      await nonErrServer.handleRequest({
        jsonrpc: '2.0',
        id: 'non-err',
        method: 'tools/call',
        params: { name: 'cdi_runtime_inspect' }
      });

      const bareServer = new CdiMcpServer({ rootDir: ws.rootDir });
      await bareServer.handleRequest({
        jsonrpc: '2.0',
        id: 'no-rt',
        method: 'tools/call',
        params: { name: 'cdi_runtime_inspect', arguments: {} }
      });
      await bareServer.handleRequest({ jsonrpc: '2.0', id: 'no-params', method: 'tools/call' });
      await bareServer.handleRequest({ jsonrpc: '2.0', id: 'bad-method', method: 'unknown/method' });

      await server.handleRawMessage('{broken');
      await server.handleRawMessage('[]');
      await server.handleRawMessage('42');
      await server.handleRawMessage(JSON.stringify({ jsonrpc: '2.0', id: 's' }));
      await server.handleRawMessage(JSON.stringify({ jsonrpc: '2.0', id: null }));
      await server.handleRawMessage(JSON.stringify({ jsonrpc: '2.0', id: true }));
      await server.handleRawMessage(JSON.stringify({ jsonrpc: '2.0', id: 'p', method: 'ping', params: { a: 1 } }));
      await server.handleRawMessage(JSON.stringify({ jsonrpc: '2.0', id: null, method: 'ping', params: [1] }));

      const tinyServer = createCdiMcpServer({ rootDir: ws.rootDir, maxFrameBytes: 32 });
      const inStream = new PassThrough();
      const outStream = new PassThrough();
      const conn = tinyServer.connectStreams(inStream, outStream);
      inStream.write(Buffer.from('x'.repeat(64), 'utf8'));
      conn.close();

      await prodProbe.close();
      await prodProbe.close();
      await expect(queryRuntimeProbeSocket(socketPath, ws.rootDir)).rejects.toThrow(/does not exist/);

      const secondSock = path.join(ws.rootDir, 'cdi-probe-2.sock');
      const secondProbe = await attachMcpRuntimeProbe(prodRaw, {
        mode: 'production',
        socketPath: secondSock,
        rootDir: ws.rootDir
      });
      fs.unlinkSync(secondSock);
      await secondProbe.close();
      await prodRaw[Symbol.asyncDispose]();

      // CLI flags and stream lifecycle
      const outPass = new PassThrough();
      const errPass = new PassThrough();
      expect(await runMcpCli(['-h'], { stdout: outPass })).toBe(0);
      expect(await runMcpCli(['--help'], { stdout: outPass })).toBe(0);
      expect(await runMcpCli(['-v'], { stdout: outPass })).toBe(0);
      expect(await runMcpCli(['--version'], { stdout: outPass })).toBe(0);
      expect(await runMcpCli(['--unknown'], { stderr: errPass })).toBe(1);
      expect(await runMcpCli(['--root'], { stderr: errPass })).toBe(1);
      expect(await runMcpCli(['--root', '--help'], { stderr: errPass })).toBe(1);
      expect(await runMcpCli(['--socket'], { stderr: errPass })).toBe(1);
      expect(await runMcpCli(['--socket', '-v'], { stderr: errPass })).toBe(1);

      const cliStdin = new PassThrough();
      const cliStdout = new PassThrough();
      const cliRun = runMcpCli(['--root', ws.rootDir, '--socket', 'probe.sock'], {
        stdin: cliStdin,
        stdout: cliStdout,
        stderr: errPass,
        cwd: ws.rootDir
      });
      cliStdin.write('\n');
      cliStdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
      cliStdin.end();
      expect(await cliRun).toBe(0);

      // Plugin mcp_config.json generation, monorepo projectDir routing, and --allow-workspace-roots
      expect(createMcpPluginConfig().mcpServers['sateen-mcp']?.args).toEqual(['sateen-mcp', '--allow-workspace-roots']);
      expect(
        createMcpPluginConfig({
          serverName: 'custom-sateen',
          command: 'sateen-mcp',
          allowWorkspaceRoots: false,
          rootDir: './packages/checkout',
          socketPath: '.cache/cdi.sock',
          env: { NODE_ENV: 'development' }
        }).mcpServers['custom-sateen']?.args
      ).toEqual(['--root', './packages/checkout', '--socket', '.cache/cdi.sock']);

      const monoWs = createTempWorkspace();
      monoWs.write(
        'packages/billing/tsconfig.json',
        JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true }, include: ['src'] })
      );
      monoWs.write(
        'packages/billing/src/billing.ts',
        `import { Singleton } from '@sateen/cdi';\n@Singleton()\nexport class BillingInvoiceBean {}\n`
      );
      monoWs.write(
        'packages/shipping/tsconfig.json',
        JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true }, include: ['src'] })
      );
      monoWs.write(
        'packages/shipping/src/shipping.ts',
        `import { Singleton } from '@sateen/cdi';\n@Singleton()\nexport class ShippingCarrierBean {}\n`
      );
      monoWs.write('packages/not-a-dir.txt', 'plain');

      const confinedServer = createCdiMcpServer({ rootDir: monoWs.rootDir, maxCachedWorkspaces: 1 });
      await confinedServer.handleRequest({
        jsonrpc: '2.0',
        id: 'm1',
        method: 'tools/call',
        params: { name: 'cdi_get_overview', arguments: { projectDir: 'packages/billing' } }
      });
      await confinedServer.handleRequest({
        jsonrpc: '2.0',
        id: 'm2',
        method: 'tools/call',
        params: {
          name: 'cdi_explain_binding',
          arguments: { projectDir: 'packages/billing', target: 'BillingInvoiceBean' }
        }
      });
      await confinedServer.handleRequest({
        jsonrpc: '2.0',
        id: 'm3',
        method: 'tools/call',
        params: { name: 'cdi_get_overview', arguments: { projectDir: 'packages/shipping' } }
      });
      await confinedServer.handleRequest({
        jsonrpc: '2.0',
        id: 'm4',
        method: 'tools/call',
        params: { name: 'cdi_get_overview', arguments: { projectDir: ws.rootDir } }
      });
      await confinedServer.handleRequest({
        jsonrpc: '2.0',
        id: 'm5',
        method: 'tools/call',
        params: { name: 'cdi_get_overview', arguments: { projectDir: 'packages/missing' } }
      });
      await confinedServer.handleRequest({
        jsonrpc: '2.0',
        id: 'm6',
        method: 'tools/call',
        params: { name: 'cdi_get_overview', arguments: { projectDir: 'packages/not-a-dir.txt' } }
      });

      const defaultCacheServer = createCdiMcpServer({ rootDir: monoWs.rootDir, allowWorkspaceRoots: true });
      const extRes = await defaultCacheServer.handleRequest({
        jsonrpc: '2.0',
        id: 'ext',
        method: 'tools/call',
        params: {
          name: 'cdi_explain_binding',
          arguments: { projectDir: ws.rootDir, target: 'PaymentGateway' }
        }
      });
      expect(JSON.stringify(extRes?.result)).toContain('StripeGateway');

      expect(await runMcpCli(['--print-mcp-config', '--allow-workspace-roots'], { stdout: outPass })).toBe(0);
      expect(
        await runMcpCli(['--print-mcp-config', '--root', './apps/api', '--socket', '.cache/probe.sock'], {
          stdout: outPass
        })
      ).toBe(0);
      const allowStdin = new PassThrough();
      const allowRun = runMcpCli(['--allow-workspace-roots'], {
        stdin: allowStdin,
        stdout: outPass,
        stderr: errPass,
        cwd: monoWs.rootDir
      });
      allowStdin.end();
      expect(await allowRun).toBe(0);
    });
  });
});
