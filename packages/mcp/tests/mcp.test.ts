/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { CdiSecurityError, createContainerScope, definePluginContract } from '@sateen/cdi';
import { generateContainer } from '@sateen/cdi/codegen';
import { afterEach, describe, expect, it } from 'vitest';
import {
  attachMcpRuntimeProbe,
  attachMcpRuntimeProbeSync,
  BoundedRingBuffer,
  buildProjectGraphInMemory,
  CdiGraphQueryService,
  CdiMcpServer,
  createAutoDiscoveredCdiExtension,
  createCdiMcpServer,
  createMcpMetadataExtension,
  createMcpPluginConfig,
  DEFAULT_MCP_METADATA_RELATIVE_PATH,
  queryRuntimeProbeSocket,
  runMcpCli
} from '../src/index';
import {
  formatRootRelativePosixPath,
  parseOptionalStringArrayArgument,
  requireSafeStringArgument,
  resolveSafeSocketPath
} from '../src/security/path-guard';

type TempWorkspace = {
  readonly rootDir: string;
  write(relPath: string, content: string): string;
};

const activeTempDirs: string[] = [];

function createTempWorkspace(): TempWorkspace {
  const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sateen-mcp-test-'));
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
import { Alternative, Decorator, type Delegate, Dependent, Disposes, InjectionPoint, Lazy, type Named, PostConstruct, PreDestroy, Primary, Priority, Produces, Singleton } from '@sateen/cdi';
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

describe('BoundedRingBuffer', () => {
  describe('fixed-capacity circular retention', () => {
    it('clamps invalid capacities to at least 1 and evicts oldest entries in FIFO order', () => {
      const tiny = new BoundedRingBuffer<number>(0);
      expect(tiny.capacity).toBe(1);
      tiny.push(10);
      tiny.push(20);
      expect(tiny.size).toBe(1);
      expect(tiny.toArray()).toEqual([20]);

      const ring = new BoundedRingBuffer<string>(3);
      expect(ring.size).toBe(0);
      expect(ring.toArray()).toEqual([]);

      ring.push('a');
      ring.push('b');
      expect(ring.size).toBe(2);
      expect(ring.toArray()).toEqual(['a', 'b']);

      ring.push('c');
      ring.push('d');
      ring.push('e');
      expect(ring.size).toBe(3);
      expect(ring.toArray()).toEqual(['c', 'd', 'e']);

      ring.clear();
      expect(ring.size).toBe(0);
      expect(ring.toArray()).toEqual([]);
    });
  });
});

describe('McpMetadataBuildExtension and MetadataManifestBuilder', () => {
  describe('buildgen LLM metadata projection and disk caching', () => {
    it('emits progressive-disclosure slices, disambiguation reasons, async chunk isolation, leaked lazy beans, events, and SOLID signals', () => {
      const ws = createTempWorkspace();
      seedRichArchitectureWorkspace(ws);

      const extension = createMcpMetadataExtension({
        rootDir: ws.rootDir,
        srpDependencyThreshold: 5
      });

      ws.write(
        'src/external-metrics-sdk.ts',
        `
export class ExternalMetricsClient {
  public flush(): boolean {
    return true;
  }
}
`
      );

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

      const expectedMetaPath = path.join(ws.rootDir, DEFAULT_MCP_METADATA_RELATIVE_PATH);
      expect(extension.lastOutputPath).toBe(expectedMetaPath);
      expect(extension.lastWritten).toBe(true);
      expect(fs.existsSync(expectedMetaPath)).toBe(true);

      const manifest = extension.lastManifest;
      expect(manifest).toBeDefined();
      if (manifest === undefined) {
        return;
      }

      expect(manifest.schemaVersion).toBe(1);
      expect(manifest.containerPrefix).toBe('App');
      expect(manifest.summary.hasEagerAsyncLifecycle).toBe(true);
      expect(manifest.summary.sliceCount).toBe(2);
      expect(manifest.summary.asyncBoundaryCount).toBe(1);
      expect(manifest.summary.alerts.length).toBeGreaterThan(0);

      const edgeSlice = manifest.slices.find(s => s.name === 'EdgeCheckout');
      const adminSlice = manifest.slices.find(s => s.name === 'AdminWorker');
      expect(edgeSlice?.syncCreateAvailable).toBe(true);
      expect(edgeSlice?.asyncBlockerChain).toEqual([]);
      expect(edgeSlice?.exclusiveBeans).toContain('CheckoutFacade');

      expect(adminSlice?.syncCreateAvailable).toBe(false);
      expect(adminSlice?.asyncBlockerChain).toEqual(['AdminReportRunner', 'AsyncBootLedger']);

      const paymentBinding = manifest.bindings.find(b => b.interfaceName === 'PaymentGateway');
      expect(paymentBinding?.winner).toBe('StripeGateway');
      expect(paymentBinding?.reason).toBe('alternative-priority');
      expect(paymentBinding?.decorators).toEqual(['AuditPaymentDecorator']);
      expect(paymentBinding?.shadowedCandidates.map(c => c.bean)).toEqual(
        expect.arrayContaining(['BackupAltGateway', 'DefaultGateway', 'PrimaryGateway'])
      );

      const spiBean = manifest.beans.find(b => b.name === 'ExternalMetricsClient');
      expect(spiBean?.origin).toBe('spi');

      expect(manifest.cutPoints.activeAsyncBoundaries).toEqual([
        {
          consumer: 'CheckoutFacade',
          slot: 'fraud',
          targetBean: 'NeuralFraudEngine',
          isolatedAsyncBeans: ['HeavyMlWeights', 'NeuralFraudEngine'],
          sharedEagerBeans: [
            'AuditPaymentDecorator',
            'ConsoleAuditSink',
            'InfraProducerModule',
            'InfraProducerModule.createDbUrl',
            'LoyaltyDiscountRule',
            'StripeGateway',
            'TraceInterceptor',
            'VatRule'
          ]
        }
      ]);
      expect(manifest.cutPoints.leakedLazyBeans.map(l => l.bean)).toEqual(
        expect.arrayContaining(['LeakedLazyExporter', 'OrphanLazyJob'])
      );
      expect(manifest.cutPoints.recommendedCutPoints.length).toBeGreaterThan(0);

      const orderChannel = manifest.events.find(e => e.channelKey === 'OrderPlacedEvent');
      expect(orderChannel?.publishers).toContain('CheckoutFacade');
      expect(orderChannel?.observers).toHaveLength(3);
      expect(manifest.events.find(e => e.channelKey === 'SystemBootEvent')?.publishers).toEqual([]);
      expect(manifest.events.find(e => e.channelKey === 'MetricsFlushedEvent')?.observers).toEqual([]);

      const requestScopeSummary = manifest.scopes.find(s => s.scope === 'request');
      expect(requestScopeSummary?.usesAmbientClientProxy).toBe(true);

      expect(manifest.solidSignals.srpHighFanOutBeans.some(b => b.bean === 'CheckoutFacade')).toBe(true);
      expect(
        manifest.solidSignals.dipConcreteInjectionEdges.some(
          e =>
            e.consumer === 'CheckoutFacade' &&
            e.concreteTarget === 'ConsoleAuditSink' &&
            e.availableInterfaces.includes('AuditSink')
        )
      ).toBe(true);
      expect(
        manifest.solidSignals.dependentRetentionRisks.some(
          r => r.singletonConsumer === 'CheckoutFacade' && r.dependentBean === 'StatefulTempBuffer'
        )
      ).toBe(true);

      // Re-running with identical graph skips redundant disk writes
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

      // Updating threshold on an existing cdi-meta.json overwrites the changed file
      const updatedThresholdExt = createMcpMetadataExtension({
        rootDir: ws.rootDir,
        srpDependencyThreshold: 99
      });
      generateContainer({
        rootDir: ws.rootDir,
        extensions: [updatedThresholdExt]
      });
      expect(updatedThresholdExt.lastWritten).toBe(true);
    });

    it('supports disabled mode, read-only freshness checks, auto-discovery factory, and blocks path traversal', () => {
      const ws = createTempWorkspace();
      ws.write(
        'src/simple.ts',
        `
import { Primary, Singleton } from '@sateen/cdi';
export interface Greeter { greet(): string; }
export interface SecondaryPort { ping(): string; }
@Singleton()
export class SolePort implements SecondaryPort {
  public ping(): string { return 'pong'; }
}
@Singleton()
export class FallbackGreeter implements Greeter {
  public greet(): string { return 'fallback'; }
}
@Singleton()
@Primary()
export class PrimaryGreeter implements Greeter {
  public constructor(private readonly port: SecondaryPort) {}
  public greet(): string { return 'hi:' + this.port.ping(); }
}
`
      );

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

      const disabledExt = createMcpMetadataExtension({ rootDir: ws.rootDir, enabled: false });
      generateContainer({ rootDir: ws.rootDir, extensions: [disabledExt] });
      expect(disabledExt.lastManifest).toBeUndefined();
      expect(fs.existsSync(path.join(ws.rootDir, DEFAULT_MCP_METADATA_RELATIVE_PATH))).toBe(false);

      const autoExt = createAutoDiscoveredCdiExtension({
        rootDir: ws.rootDir,
        containerPrefix: 'Custom',
        mcpConfig: { metadataOutput: '.cache/custom-meta.json' }
      });
      generateContainer({ rootDir: ws.rootDir, containerPrefix: 'Custom', extensions: [autoExt] });
      expect(fs.existsSync(path.join(ws.rootDir, '.cache/custom-meta.json'))).toBe(true);

      const parsed = JSON.parse(fs.readFileSync(path.join(ws.rootDir, '.cache/custom-meta.json'), 'utf8'));
      expect(parsed.containerPrefix).toBe('Custom');

      const traversalExt = createMcpMetadataExtension({
        rootDir: ws.rootDir,
        metadataOutput: '../escaped-meta.json'
      });
      expect(() => generateContainer({ rootDir: ws.rootDir, extensions: [traversalExt] })).toThrow(CdiSecurityError);

      // Verify readOnlyCheck skips file creation while still computing lastManifest (including cwd & context prefix fallbacks)
      const defaultExt = createMcpMetadataExtension();
      let capturedGraph: Parameters<typeof defaultExt.validation>[0]['graph'] | undefined;
      generateContainer({
        rootDir: ws.rootDir,
        extensions: [
          {
            name: 'capture',
            validation(ctx): void {
              capturedGraph = ctx.graph;
            }
          }
        ]
      });
      expect(capturedGraph).toBeDefined();
      if (capturedGraph !== undefined) {
        defaultExt.validation({
          graph: capturedGraph,
          containerPrefix: 'CtxPrefix',
          readOnlyCheck: true,
          addDeploymentError: () => {}
        });
      }
      expect(defaultExt.lastManifest?.containerPrefix).toBe('CtxPrefix');
      expect(defaultExt.lastWritten).toBe(false);
    });
  });
});

describe('CdiGraphQueryService', () => {
  describe('static graph queries, path tracing, health audits, and non-mutating refactoring simulations', () => {
    it('explains bindings, traces shortest paths, audits broken graphs cleanly, and simulates @Lazy / veto / slice changes', () => {
      const ws = createTempWorkspace();
      seedRichArchitectureWorkspace(ws);

      expect(buildProjectGraphInMemory(ws.rootDir).graph.beans.size).toBeGreaterThan(0);

      const service = new CdiGraphQueryService(ws.rootDir, {}, { srpDependencyThreshold: 5 });
      const firstManifest = service.getManifest();
      const cachedManifest = service.getManifest();
      expect(cachedManifest).toBe(firstManifest);

      const overviewAll = service.getOverview();
      expect(overviewAll.slices.length).toBe(3);

      const overviewFiltered = service.getOverview('EdgeCheckout');
      expect(overviewFiltered.slices).toHaveLength(1);
      expect(overviewFiltered.slices[0]?.name).toBe('EdgeCheckout');

      const ifaceExplain = service.explainBinding('PaymentGateway');
      expect(ifaceExplain.found).toBe(true);
      expect(ifaceExplain.interfaceBinding?.winner).toBe('StripeGateway');

      const beanExplain = service.explainBinding('NeuralFraudEngine');
      expect(beanExplain.found).toBe(true);
      expect(beanExplain.matchingBeans[0]?.name).toBe('NeuralFraudEngine');

      const missingExplain = service.explainBinding('NonExistentType');
      expect(missingExplain.found).toBe(false);

      const traceConnected = service.traceDependencyPath('CheckoutFacade', 'HeavyMlWeights');
      expect(traceConnected.connected).toBe(true);
      expect(traceConnected.path.map(p => p.bean)).toEqual(['CheckoutFacade', 'NeuralFraudEngine', 'HeavyMlWeights']);

      const traceSelf = service.traceDependencyPath('CheckoutFacade', 'CheckoutFacade');
      expect(traceSelf.connected).toBe(true);
      expect(traceSelf.path).toEqual([{ bean: 'CheckoutFacade' }]);

      const traceDisconnected = service.traceDependencyPath('HeavyMlWeights', 'CheckoutFacade');
      expect(traceDisconnected.connected).toBe(false);

      const traceUnknownSource = service.traceDependencyPath('MissingSource', 'CheckoutFacade');
      expect(traceUnknownSource.connected).toBe(false);

      const traceUnknownTarget = service.traceDependencyPath('CheckoutFacade', 'MissingTarget');
      expect(traceUnknownTarget.connected).toBe(false);

      const cutPoints = service.analyzeCutPoints();
      expect(cutPoints.activeAsyncBoundaries).toHaveLength(1);

      const healthyAudit = service.auditSolidAndHealth();
      expect(healthyAudit.healthy).toBe(true);

      // Simulate marking StripeGateway @Lazy while CheckoutFacade injects PaymentGateway eagerly -> invalid!
      const invalidLazySim = service.simulateRefactoring({
        markLazy: ['StripeGateway']
      });
      expect(invalidLazySim.valid).toBe(false);
      expect(invalidLazySim.deploymentError?.code).toBe('EAGER_DEPENDENCY_ON_LAZY_BEAN');

      // Simulate unknown slice root -> CONFIGURATION_ERROR without AST location
      const missingSliceRootSim = service.simulateRefactoring({
        sliceRoots: ['UnknownSliceRootBean']
      });
      expect(missingSliceRootSim.valid).toBe(false);
      expect(missingSliceRootSim.deploymentError?.code).toBe('CONFIGURATION_ERROR');
      expect(missingSliceRootSim.deploymentError?.source).toBeUndefined();

      // Simulate vetoing StripeGateway & BackupAltGateway (falls back to PrimaryGateway) + hypothetical sliceRoots
      const serviceWithExplicitConfig = new CdiGraphQueryService(ws.rootDir, {
        scan: ['src'],
        output: 'src/custom.gen.ts',
        typeResolution: 'syntactic',
        extensions: [],
        autoDiscoverPackages: false,
        entrypoints: { ExistingSlice: ['AdminReportRunner'] }
      });
      const vetoAndSliceSim = serviceWithExplicitConfig.simulateRefactoring({
        vetoBeans: ['StripeGateway', 'BackupAltGateway'],
        sliceRoots: ['CheckoutFacade']
      });
      expect(vetoAndSliceSim.valid).toBe(true);
      expect(vetoAndSliceSim.comparison?.simulatedSliceBeans).toContain('PrimaryGateway');
      expect(vetoAndSliceSim.comparison?.simulatedSliceBeans).not.toContain('StripeGateway');

      // Non-deployment security errors propagate rather than being masked
      const invalidScanService = new CdiGraphQueryService(ws.rootDir, {
        scan: ['../outside-boundary']
      });
      expect(() => invalidScanService.auditSolidAndHealth()).toThrow(CdiSecurityError);
      expect(() => invalidScanService.simulateRefactoring({ markLazy: ['CheckoutFacade'] })).toThrow(CdiSecurityError);

      // Simulate valid markLazy on an AsyncProvider-consumed bean
      const lazySimWs = createTempWorkspace();
      lazySimWs.write(
        'src/lazy-sim.ts',
        `
import { type AsyncProvider, Singleton } from '@sateen/cdi';
export class SubLeaf {}
@Singleton()
export class HeavyWorker {
  public constructor(public readonly leaf: SubLeaf) {}
}
@Singleton()
export class EntryController {
  public constructor(public readonly worker: AsyncProvider<HeavyWorker>) {}
}
`
      );
      const lazySimService = new CdiGraphQueryService(lazySimWs.rootDir);
      const validLazySim = lazySimService.simulateRefactoring({
        markLazy: ['HeavyWorker']
      });
      expect(validLazySim.valid).toBe(true);
      expect(validLazySim.comparison?.newlyIsolatedAsyncBeans).toEqual(['HeavyWorker', 'SubLeaf']);
      expect(validLazySim.comparison?.simulatedEagerBeanCount).toBeLessThan(
        validLazySim.comparison?.baselineEagerBeanCount ?? 0
      );

      // Broken workspace audit reports structured deploymentError without throwing
      const brokenWs = createTempWorkspace();
      brokenWs.write(
        'src/broken.ts',
        `
import { Singleton } from '@sateen/cdi';
export interface UnboundPort { call(): void; }
@Singleton()
export class BrokenConsumer {
  public constructor(public readonly port: UnboundPort) {}
}
`
      );
      const brokenService = new CdiGraphQueryService(brokenWs.rootDir);
      const brokenAudit = brokenService.auditSolidAndHealth();
      expect(brokenAudit.healthy).toBe(false);
      expect(brokenAudit.deploymentError?.code).toBe('MISSING_BINDING');
    });
  });
});

describe('ContainerRuntimeProbe', () => {
  describe('dev, production, disabled, and local IPC telemetry modes', () => {
    it('returns a zero-overhead passthrough handle when mode is disabled or NODE_ENV is production by default', async () => {
      const rawScope = createContainerScope({ apiKey: 'secret-value' });
      const prevNodeEnv = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = 'production';
        const autoDisabled = attachMcpRuntimeProbeSync(rawScope);
        expect(autoDisabled.mode).toBe('disabled');
        expect(autoDisabled.snapshot().containerName).toBe('AppContainer');

        process.env.NODE_ENV = 'development';
        const autoDev = attachMcpRuntimeProbeSync(rawScope);
        expect(autoDev.mode).toBe('dev');
        autoDev.scope.getOrCreate('ClockTestBean', () => ({ ok: true }));
        expect(autoDev.snapshot().beanMetrics).toHaveLength(1);
      } finally {
        process.env.NODE_ENV = prevNodeEnv;
      }

      const disabledAsyncProbe = await attachMcpRuntimeProbe(rawScope, {
        mode: 'disabled',
        containerName: 'NoopApp',
        socketPath: 'ignored.sock'
      });
      expect(disabledAsyncProbe.mode).toBe('disabled');
      expect(disabledAsyncProbe.socketPath).toBeUndefined();
      expect(disabledAsyncProbe.scope).toBe(rawScope);
      const snap = disabledAsyncProbe.snapshot();
      expect(snap.mode).toBe('disabled');
      expect(snap.activeScopes).toEqual([]);
      await disabledAsyncProbe.close();
    });

    it('records cold/warm resolutions, child scopes, dependent lifecycles, plugins, events, and leak reports in dev mode', async () => {
      let fakeClock = 1_000;
      const rawScope = createContainerScope({ apiKey: 'super-secret', region: 'us-east-1' }, { overrideA: 1 });
      await using probe = await attachMcpRuntimeProbe(rawScope, {
        mode: 'dev',
        containerName: 'CommerceApp',
        maxBufferEntries: 5,
        longLivedChildScopeThresholdMs: 500,
        now: () => fakeClock
      });

      const scope = probe.scope;
      expect(scope.overrides).toEqual({ overrideA: 1 });
      let customDisposed = false;
      scope.registerDisposable(() => {
        customDisposed = true;
      });

      const syncToken = Symbol('CheckoutService');
      const asyncToken = 'LazyFraudEngine';

      const firstSync = scope.getOrCreate(syncToken, s => {
        s.registerInit(() => {
          fakeClock += 15;
        });
        fakeClock += 25;
        return { ready: true };
      });
      const secondSync = scope.getOrCreate(syncToken, () => ({ ready: false }));
      expect(firstSync).toBe(secondSync);
      expect(scope.hasScope('singleton')).toBe(true);
      expect(scope.hasInstance(syncToken)).toBe(true);

      let asyncInitSettled = false;
      scope.registerInit(async () => {
        await Promise.resolve();
        asyncInitSettled = true;
      });
      scope.flushSyncInits();
      expect(asyncInitSettled).toBe(false);
      await scope.init();
      expect(asyncInitSettled).toBe(true);

      const hostCalls: string[] = [];
      scope.setHostInstantiationWrapper(fn => {
        hostCalls.push('wrapped');
        return fn();
      });
      expect(scope.runInHostContext(() => 'host-ready')).toBe('host-ready');
      expect(hostCalls).toEqual(['wrapped']);
      scope.setHostInstantiationWrapper(undefined);

      const asyncBean = await scope.getOrCreateAsync(asyncToken, async () => {
        fakeClock += 40;
        return { model: 'v2' };
      });
      const asyncWarm = await scope.getOrCreateAsync(asyncToken, async () => ({ model: 'v3' }));
      expect(asyncBean).toBe(asyncWarm);

      const depOne = scope.trackDependentInstance(() => ({ id: 1 }));
      const depTwo = await scope.trackDependentInstanceAsync(async () => ({ id: 2 }));
      const depPrimitive = scope.trackDependentInstance(() => 'primitive-dependent');
      await scope.destroyInstance(depPrimitive);
      await scope.destroyInstance({ untracked: true });

      const contract = definePluginContract<{ run(): string }>('TaxPlugin');
      await scope.registerPlugin(contract, {
        qualifier: 'eu',
        instance: { run: () => 'ok' }
      });
      await scope.registerPlugin('PlainPlugin', {
        instance: { run: () => 'plain' }
      });
      expect(scope.getPlugins(contract, 'eu')).toHaveLength(1);
      expect(scope.getPluginCandidates('TaxPlugin')).toHaveLength(1);

      scope.registerObserver<string>('OrderPlaced', () => {
        fakeClock += 5;
      });
      const emitter = scope.getEventEmitter<string>('OrderPlaced');
      emitter.fire('ord-1');
      await emitter.fireAsync('ord-2');
      emitter.select('vip').fire('ord-3');
      const multiEmitter = scope.getEventEmitter<string>(['AuditA', 'AuditB']);
      multiEmitter.fire('multi-1');

      // Short-lived runScope child context (2-arg and 3-arg forms, plus singleton resolution from child)
      const scopedVal = await scope.runScope('request', child => {
        child.getOrCreate('ChildTriggeredSingleton', () => ({ shared: true }), 'singleton');
        return child.scopeName;
      });
      expect(scopedVal).toBe('request');
      const scopedValWithExt = await scope.runScope(
        'request',
        { requestId: 'r-9' },
        child => child.externals.requestId
      );
      expect(scopedValWithExt).toBe('r-9');

      // Probing an isolated child scope directly falls back to the child record when ancestor was not wrapped
      const unwrappedChild = rawScope.createChildScope('isolated-child');
      const childOnlyProbe = attachMcpRuntimeProbeSync(unwrappedChild, { mode: 'dev' });
      childOnlyProbe.scope.getOrCreate('RootFallbackToken', () => ({ ok: true }), 'singleton');
      await childOnlyProbe.scope[Symbol.asyncDispose]();

      // Bounded beanMetrics cap prevents unbounded map growth when maxBufferEntries is tiny
      const cappedProbe = attachMcpRuntimeProbeSync(createContainerScope({}), { mode: 'dev', maxBufferEntries: 1 });
      for (let i = 0; i < 6; i += 1) {
        cappedProbe.scope.getOrCreate(`Tok${i}`, () => ({ i }));
      }
      expect(cappedProbe.snapshot().beanMetrics).toHaveLength(4);

      // Long-lived child scope left open past threshold
      const stuckChild = scope.createChildScope('request', { requestId: 'stuck-1' });
      fakeClock += 1_000;

      await scope.destroyInstance(depOne);
      void depTwo;

      const snap = probe.snapshot();
      expect(snap.containerName).toBe('CommerceApp');
      expect(snap.mode).toBe('dev');
      expect(snap.externalsRedacted).toBe(false);
      expect(snap.activeScopes).toHaveLength(2);
      expect(snap.recentlyDisposedScopes).toHaveLength(2);

      const rootSnap = snap.activeScopes.find(s => s.scopeName === 'singleton');
      expect(rootSnap?.externalKeys).toEqual(['apiKey', 'region']);
      expect(rootSnap?.initDurationMs).toBe(15);
      expect(rootSnap?.liveDependentInstances).toBe(1);
      expect(rootSnap?.registeredPlugins).toEqual(['TaxPlugin@eu', 'PlainPlugin']);
      expect(rootSnap?.warmBeans).toEqual(
        expect.arrayContaining(['Symbol(CheckoutService)', 'LazyFraudEngine', 'ChildTriggeredSingleton'])
      );

      const syncMetric = snap.beanMetrics.find(m => m.tokenLabel === 'Symbol(CheckoutService)');
      expect(syncMetric?.coldCount).toBe(1);
      expect(syncMetric?.warmHitCount).toBe(1);
      expect(syncMetric?.lastColdDurationMs).toBe(25);

      const asyncMetric = snap.beanMetrics.find(m => m.tokenLabel === 'LazyFraudEngine');
      expect(asyncMetric?.async).toBe(true);
      expect(asyncMetric?.coldCount).toBe(1);
      expect(asyncMetric?.warmHitCount).toBe(1);

      expect(snap.recentEvents).toHaveLength(4);
      expect(snap.leakReport.longLivedChildScopes).toHaveLength(1);
      expect(snap.leakReport.longLivedChildScopes[0]?.scopeName).toBe('request');
      expect(snap.leakReport.totalLiveDependentInstances).toBe(1);

      await stuckChild.dispose();
      await scope.dispose();
      // Idempotent second dispose
      await scope.dispose();
      expect(customDisposed).toBe(true);
    });

    it('redacts externalKeys in production mode and serves snapshots over a local IPC channel', async () => {
      const ws = createTempWorkspace();
      const socketPath = path.join(ws.rootDir, 'cdi-probe.sock');
      const rawScope = createContainerScope({ dbPassword: 'ultra-secret-password' });

      const probe = await attachMcpRuntimeProbe(rawScope, {
        mode: 'production',
        containerName: 'ProdService',
        socketPath,
        rootDir: ws.rootDir
      });

      probe.scope.getOrCreate('HealthBean', () => ({ ok: true }));

      const overIpc = await queryRuntimeProbeSocket(socketPath, ws.rootDir);
      expect(overIpc.containerName).toBe('ProdService');
      expect(overIpc.mode).toBe('production');
      expect(overIpc.externalsRedacted).toBe(true);
      expect(overIpc.activeScopes[0]?.externalKeys).toBeUndefined();

      await expect(queryRuntimeProbeSocket(socketPath, ws.rootDir, 8)).rejects.toThrow(/exceeded maximum frame size/);
      await expect(queryRuntimeProbeSocket('../escape.sock', ws.rootDir)).rejects.toThrow(CdiSecurityError);
      await expect(
        attachMcpRuntimeProbe(rawScope, {
          mode: 'production',
          socketPath: '../escape.sock',
          rootDir: ws.rootDir
        })
      ).rejects.toThrow(CdiSecurityError);

      await probe.close();
      // Closing a second time and mutating after close are safe no-ops
      await probe.close();
      probe.scope.getOrCreate('AfterCloseBean', () => ({ ok: true }));
      await expect(queryRuntimeProbeSocket(socketPath, ws.rootDir)).rejects.toThrow(/does not exist or is closed/);

      // Also test close() when channel file was already removed externally
      const secondSocketPath = path.join(ws.rootDir, 'cdi-probe-2.sock');
      const secondProbe = await attachMcpRuntimeProbe(rawScope, {
        mode: 'production',
        socketPath: secondSocketPath,
        rootDir: ws.rootDir
      });
      fs.unlinkSync(secondSocketPath);
      await secondProbe.close();

      await rawScope[Symbol.asyncDispose]();
    });
  });
});

describe('CdiMcpServer and runMcpCli', () => {
  describe('JSON-RPC 2.0 Model Context Protocol tools and stdio CLI transport', () => {
    it('handles initialize, notifications, ping, tools/list, all 7 tools/call endpoints, socket IPC, and validation errors', async () => {
      const ws = createTempWorkspace();
      seedRichArchitectureWorkspace(ws);

      expect(new CdiMcpServer().listTools()).toHaveLength(7);

      const socketPath = path.join(ws.rootDir, 'live.sock');
      const rawScope = createContainerScope({ stripeSecret: 'sk_test', region: 'eu' });
      const liveProbe = await attachMcpRuntimeProbe(rawScope, {
        mode: 'dev',
        containerName: 'LiveTestApp',
        socketPath,
        rootDir: ws.rootDir
      });
      liveProbe.scope.getOrCreate('BootService', () => ({ up: true }));

      const server = createCdiMcpServer({
        rootDir: ws.rootDir,
        mcpConfig: { srpDependencyThreshold: 5 },
        runtimeProbe: liveProbe
      });

      const tools = server.listTools();
      expect(tools.map(t => t.name)).toEqual([
        'cdi_get_overview',
        'cdi_explain_binding',
        'cdi_trace_path',
        'cdi_analyze_cut_points',
        'cdi_audit_solid_and_health',
        'cdi_simulate_refactoring',
        'cdi_runtime_inspect'
      ]);

      const initRes = await server.handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05' }
      });
      expect(initRes?.error).toBeUndefined();

      const notifRes = await server.handleRequest({
        jsonrpc: '2.0',
        method: 'notifications/initialized'
      });
      expect(notifRes).toBeUndefined();
      expect(
        await server.handleRawMessage(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))
      ).toBeUndefined();

      const pingRes = await server.handleRequest({
        jsonrpc: '2.0',
        id: 2,
        method: 'ping'
      });
      expect(pingRes?.result).toEqual({});

      const listRes = await server.handleRequest({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/list'
      });
      expect(listRes?.error).toBeUndefined();

      const callTool = async (name: string, args?: Record<string, string | readonly string[]>) =>
        server.handleRequest({
          jsonrpc: '2.0',
          id: name,
          method: 'tools/call',
          params: args !== undefined ? { name, arguments: args } : { name }
        });

      expect((await callTool('cdi_get_overview'))?.error).toBeUndefined();
      expect((await callTool('cdi_get_overview', { slice: 'EdgeCheckout' }))?.error).toBeUndefined();
      expect((await callTool('cdi_explain_binding', { target: 'PaymentGateway' }))?.error).toBeUndefined();
      expect(
        (await callTool('cdi_trace_path', { from: 'CheckoutFacade', to: 'HeavyMlWeights' }))?.error
      ).toBeUndefined();
      expect((await callTool('cdi_analyze_cut_points'))?.error).toBeUndefined();
      expect((await callTool('cdi_audit_solid_and_health'))?.error).toBeUndefined();
      expect((await callTool('cdi_simulate_refactoring', { markLazy: ['StripeGateway'] }))?.error).toBeUndefined();
      expect((await callTool('cdi_runtime_inspect'))?.error).toBeUndefined();
      expect((await callTool('cdi_runtime_inspect', { socketPath: 'live.sock' }))?.error).toBeUndefined();

      // Default socketPath configured on server
      const defaultSocketServer = createCdiMcpServer({
        rootDir: ws.rootDir,
        defaultSocketPath: 'live.sock'
      });
      const defaultSockRes = await defaultSocketServer.handleRequest({
        jsonrpc: '2.0',
        id: 'def-sock',
        method: 'tools/call',
        params: { name: 'cdi_runtime_inspect' }
      });
      expect(JSON.stringify(defaultSockRes?.result)).toContain('LiveTestApp');

      // Non-Error throw inside runtimeProbe is handled gracefully
      const nonErrorProbeServer = createCdiMcpServer({
        rootDir: ws.rootDir,
        runtimeProbe: {
          snapshot() {
            throw 'non-error-throw';
          }
        }
      });
      const nonErrRes = await nonErrorProbeServer.handleRequest({
        jsonrpc: '2.0',
        id: 'non-err',
        method: 'tools/call',
        params: { name: 'cdi_runtime_inspect' }
      });
      expect(JSON.stringify(nonErrRes?.result)).toContain('Unexpected tool execution failure');

      // Runtime inspect without probe or socket returns a descriptive isError tool result
      const serverWithoutRuntime = new CdiMcpServer({ rootDir: ws.rootDir });
      const noRuntimeRes = await serverWithoutRuntime.handleRequest({
        jsonrpc: '2.0',
        id: 'no-rt',
        method: 'tools/call',
        params: { name: 'cdi_runtime_inspect', arguments: {} }
      });
      expect(JSON.stringify(noRuntimeRes?.result)).toContain('isError');

      // Missing params on tools/call, invalid tool name & missing required tool argument
      const missingParamsRes = await server.handleRequest({
        jsonrpc: '2.0',
        id: 'no-params',
        method: 'tools/call'
      });
      expect(JSON.stringify(missingParamsRes?.result)).toContain('isError');

      const unknownToolRes = await callTool('cdi_unknown_tool');
      expect(JSON.stringify(unknownToolRes?.result)).toContain('Unknown tool');

      const badArgRes = await callTool('cdi_explain_binding', {});
      expect(JSON.stringify(badArgRes?.result)).toContain('isError');

      // Malformed JSON, invalid envelopes (array, primitive, string/null/boolean id), and valid raw variants
      const parseErr = JSON.parse((await server.handleRawMessage('{not-valid-json')) ?? '{}');
      expect(parseErr.error.code).toBe(-32700);

      expect(JSON.parse((await server.handleRawMessage('[]')) ?? '{}').error.code).toBe(-32600);
      expect(JSON.parse((await server.handleRawMessage('42')) ?? '{}').error.code).toBe(-32600);
      expect(
        JSON.parse((await server.handleRawMessage(JSON.stringify({ jsonrpc: '2.0', id: 'str-id' }))) ?? '{}').id
      ).toBe('str-id');
      expect(
        JSON.parse((await server.handleRawMessage(JSON.stringify({ jsonrpc: '2.0', id: null }))) ?? '{}').id
      ).toBeNull();
      expect(
        JSON.parse((await server.handleRawMessage(JSON.stringify({ jsonrpc: '2.0', id: true }))) ?? '{}').id
      ).toBeNull();

      const rawPingStrId = JSON.parse(
        (await server.handleRawMessage(
          JSON.stringify({ jsonrpc: '2.0', id: 'p-1', method: 'ping', params: { ok: true } })
        )) ?? '{}'
      );
      expect(rawPingStrId.id).toBe('p-1');

      const rawPingNullId = JSON.parse(
        (await server.handleRawMessage(JSON.stringify({ jsonrpc: '2.0', id: null, method: 'ping', params: [1] }))) ??
          '{}'
      );
      expect(rawPingNullId.id).toBeNull();

      const unknownMethod = await server.handleRequest({
        jsonrpc: '2.0',
        id: 10,
        method: 'unknown/method'
      });
      expect(unknownMethod?.error?.code).toBe(-32601);

      // Frame size overflow protection on connectStreams
      const tinyServer = createCdiMcpServer({ rootDir: ws.rootDir, maxFrameBytes: 32 });
      const inStream = new PassThrough();
      const outStream = new PassThrough();
      let outRaw = '';
      outStream.on('data', chunk => {
        outRaw += String(chunk);
      });
      const conn = tinyServer.connectStreams(inStream, outStream);
      inStream.write(Buffer.from('x'.repeat(64), 'utf8'));
      expect(outRaw).toContain('Frame size limit exceeded');
      conn.close();

      await liveProbe.close();
    });

    it('streams newline-delimited JSON-RPC frames over CLI stdio and validates all CLI flags', async () => {
      const ws = createTempWorkspace();
      ws.write(
        'src/app.ts',
        `
import { Singleton } from '@sateen/cdi';
@Singleton()
export class PingService {}
`
      );

      const helpOut = new PassThrough();
      let helpText = '';
      helpOut.on('data', chunk => {
        helpText += String(chunk);
      });
      expect(
        await runMcpCli(['-h'], {
          stdin: new PassThrough(),
          stdout: helpOut,
          stderr: new PassThrough(),
          cwd: ws.rootDir
        })
      ).toBe(0);
      expect(
        await runMcpCli(['--help'], {
          stdout: helpOut
        })
      ).toBe(0);
      expect(helpText).toContain('sateen-mcp');

      const verOut = new PassThrough();
      let verText = '';
      verOut.on('data', chunk => {
        verText += String(chunk);
      });
      expect(await runMcpCli(['-v'], { stdout: verOut })).toBe(0);
      expect(await runMcpCli(['--version'], { stdout: verOut })).toBe(0);
      expect(verText).toContain('0.1.0');

      const errStream = new PassThrough();
      expect(await runMcpCli(['--unknown-flag'], { stderr: errStream })).toBe(1);
      expect(await runMcpCli(['--root'], { stderr: errStream })).toBe(1);
      expect(await runMcpCli(['--root', '--help'], { stderr: errStream })).toBe(1);
      expect(await runMcpCli(['--socket'], { stderr: errStream })).toBe(1);
      expect(await runMcpCli(['--socket', '-v'], { stderr: errStream })).toBe(1);

      // Interactive stdio stream session with --root and --socket
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const lines: string[] = [];
      stdout.on('data', chunk => {
        for (const line of String(chunk).split('\n')) {
          if (line.trim().length > 0) {
            lines.push(line);
          }
        }
      });

      const cliPromise = runMcpCli(['--root', ws.rootDir, '--socket', 'probe.sock'], {
        stdin,
        stdout,
        stderr: new PassThrough(),
        cwd: ws.rootDir
      });

      stdin.write('\n');
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
      stdin.end();

      const exitCode = await cliPromise;
      expect(exitCode).toBe(0);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] ?? '{}')).toEqual({
        jsonrpc: '2.0',
        id: 1,
        result: {}
      });
    });

    it('supports plugin mcp_config.json generation, monorepo subdirectory projectDir routing, and --allow-workspace-roots across active workspaces', async () => {
      // 1. Default and customized plugin mcp_config.json generation
      expect(createMcpPluginConfig()).toEqual({
        mcpServers: {
          'sateen-mcp': {
            command: 'npx',
            args: ['sateen-mcp', '--allow-workspace-roots']
          }
        }
      });

      expect(
        createMcpPluginConfig({
          serverName: 'custom-sateen',
          command: 'sateen-mcp',
          allowWorkspaceRoots: false,
          rootDir: './packages/checkout',
          socketPath: '.cache/cdi.sock',
          env: { NODE_ENV: 'development' }
        })
      ).toEqual({
        mcpServers: {
          'custom-sateen': {
            command: 'sateen-mcp',
            args: ['--root', './packages/checkout', '--socket', '.cache/cdi.sock'],
            env: { NODE_ENV: 'development' }
          }
        }
      });

      // 2. Monorepo root with nested packages/billing & packages/shipping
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
      monoWs.write('packages/not-a-dir.txt', 'plain file');

      const externalWs = createTempWorkspace();
      externalWs.write(
        'src/ext.ts',
        `import { Singleton } from '@sateen/cdi';\n@Singleton()\nexport class ExternalWorkspaceBean {}\n`
      );

      // Confined server allows monorepo subdirectories via projectDir, caches up to maxCachedWorkspaces, and blocks external roots
      const confinedServer = createCdiMcpServer({
        rootDir: monoWs.rootDir,
        maxCachedWorkspaces: 1
      });

      const callConfined = async (name: string, args: Record<string, string | readonly string[]>) =>
        confinedServer.handleRequest({
          jsonrpc: '2.0',
          id: name,
          method: 'tools/call',
          params: { name, arguments: args }
        });

      const billingOverview = await callConfined('cdi_get_overview', { projectDir: 'packages/billing' });
      expect(JSON.stringify(billingOverview?.result)).toContain('BillingInvoiceBean');
      // Repeat call hits cached query service; shipping call evicts oldest entry when maxCachedWorkspaces === 1
      const billingCached = await callConfined('cdi_explain_binding', {
        projectDir: 'packages/billing',
        target: 'BillingInvoiceBean'
      });
      expect(JSON.stringify(billingCached?.result)).toContain('BillingInvoiceBean');

      const shippingOverview = await callConfined('cdi_get_overview', { projectDir: 'packages/shipping' });
      expect(JSON.stringify(shippingOverview?.result)).toContain('ShippingCarrierBean');
      // Re-querying billing after cache clear exercises maxCachedWorkspaces eviction + default maxCachedWorkspaces branch
      const defaultCacheServer = createCdiMcpServer({ rootDir: monoWs.rootDir });
      const defaultCacheRes = await defaultCacheServer.handleRequest({
        jsonrpc: '2.0',
        id: 'def-cache',
        method: 'tools/call',
        params: { name: 'cdi_get_overview', arguments: { projectDir: 'packages/billing' } }
      });
      expect(JSON.stringify(defaultCacheRes?.result)).toContain('BillingInvoiceBean');

      // Escape outside rootDir is rejected when allowWorkspaceRoots is false
      const escapedRes = await callConfined('cdi_get_overview', { projectDir: externalWs.rootDir });
      expect(JSON.stringify(escapedRes?.result)).toContain('isError');

      // Missing directory or plain file passed as projectDir returns descriptive error
      const missingDirRes = await callConfined('cdi_get_overview', { projectDir: 'packages/does-not-exist' });
      expect(JSON.stringify(missingDirRes?.result)).toContain('Project directory does not exist');
      const fileAsDirRes = await callConfined('cdi_get_overview', { projectDir: 'packages/not-a-dir.txt' });
      expect(JSON.stringify(fileAsDirRes?.result)).toContain('Project directory does not exist');

      // 3. Plugin-launched server with allowWorkspaceRoots: true resolves external active workspaces cleanly
      const pluginServer = createCdiMcpServer({
        rootDir: monoWs.rootDir,
        allowWorkspaceRoots: true
      });
      const extExplain = await pluginServer.handleRequest({
        jsonrpc: '2.0',
        id: 'ext-1',
        method: 'tools/call',
        params: {
          name: 'cdi_explain_binding',
          arguments: {
            projectDir: externalWs.rootDir,
            target: 'ExternalWorkspaceBean'
          }
        }
      });
      expect(JSON.stringify(extExplain?.result)).toContain('ExternalWorkspaceBean');

      // 4. CLI --print-mcp-config and --allow-workspace-roots
      const printOut = new PassThrough();
      let printedJson = '';
      printOut.on('data', chunk => {
        printedJson += String(chunk);
      });
      expect(await runMcpCli(['--print-mcp-config', '--allow-workspace-roots'], { stdout: printOut })).toBe(0);
      expect(JSON.parse(printedJson)).toEqual({
        mcpServers: {
          'sateen-mcp': {
            command: 'npx',
            args: ['sateen-mcp', '--allow-workspace-roots']
          }
        }
      });

      const printScopedOut = new PassThrough();
      let printedScopedJson = '';
      printScopedOut.on('data', chunk => {
        printedScopedJson += String(chunk);
      });
      expect(
        await runMcpCli(['--print-mcp-config', '--root', './apps/api', '--socket', '.cache/probe.sock'], {
          stdout: printScopedOut
        })
      ).toBe(0);
      expect(JSON.parse(printedScopedJson)).toEqual({
        mcpServers: {
          'sateen-mcp': {
            command: 'npx',
            args: ['sateen-mcp', '--root', './apps/api', '--socket', '.cache/probe.sock']
          }
        }
      });

      const wsStdin = new PassThrough();
      const wsStdout = new PassThrough();
      const cliRun = runMcpCli(['--allow-workspace-roots'], {
        stdin: wsStdin,
        stdout: wsStdout,
        stderr: new PassThrough(),
        cwd: monoWs.rootDir
      });
      wsStdin.end();
      expect(await cliRun).toBe(0);
    });
  });
});
