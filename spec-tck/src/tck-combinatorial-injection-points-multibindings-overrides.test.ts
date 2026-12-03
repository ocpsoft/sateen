/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { pathToFileURL } from 'node:url';
import { withInjectedMembers } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('Combinatorial Composition: InjectionPoint Caller Matrix, Decorated Multi-Bindings, Overrides, Standalone Member Harness, and Cross-Scope Lifecycle Ownership', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-combo-ip-multi-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('InjectionPoint at top (<root>), middle relay with decorated Instance<T>, and bottom across all 9 caller kinds', () => {
    it('propagates exact InjectionPoint metadata across root lookups, middle relays, constructors, fields, producers, disposers, observers, decorators, interceptors, collections, and Instance<T>', async () => {
      const ws = createWorkspace();
      const modulePath = ws.writeFile(
        'src/ip-matrix.ts',
        `
        import {
          Decorator,
          type Delegate,
          Dependent,
          Disposes,
          type EventEmitter,
          Inject,
          inject,
          type InjectionPoint,
          type Instance,
          type InvocationContext,
          type MethodInterceptor,
          Named,
          Observes,
          Priority,
          Produces,
          Singleton,
          UseInterceptor
        } from '@sateen/cdi';

        @Singleton()
        export class CallerAuditLedger {
          public readonly records: string[] = [];
        }

        @Dependent()
        export class CallerMetadataProbe {
          public constructor(
            public readonly ip: InjectionPoint,
            private readonly ledger: CallerAuditLedger
          ) {}

          public summary(): string {
            const qual = this.ip.qualifier ?? '-';
            const line = \`\${this.ip.beanClassName}.\${this.ip.memberName}[\${this.ip.memberKind}|opt=\${String(this.ip.optional)}|qual=\${qual}]\`;
            this.ledger.records.push(line);
            return line;
          }
        }

        export interface DiagnosticPlugin {
          inspect(): string;
        }

        @Dependent()
        @Named('alpha')
        @Priority(20)
        export class AlphaDiagnosticPlugin implements DiagnosticPlugin {
          public constructor(private readonly ip: InjectionPoint) {}

          public inspect(): string {
            return \`alpha(from:\${this.ip.beanClassName}.\${this.ip.memberName}[\${this.ip.memberKind}])\`;
          }
        }

        @Dependent()
        @Named('beta')
        @Priority(10)
        export class BetaDiagnosticPlugin implements DiagnosticPlugin {
          public constructor(private readonly ip: InjectionPoint) {}

          public inspect(): string {
            return \`beta(from:\${this.ip.beanClassName}.\${this.ip.memberName}[\${this.ip.memberKind}])\`;
          }
        }

        @Decorator()
        @Priority(50)
        export class WrappingDiagnosticDecorator implements DiagnosticPlugin {
          public constructor(
            private readonly inner: Delegate<DiagnosticPlugin>,
            private readonly decoratorProbe: CallerMetadataProbe
          ) {}

          public inspect(): string {
            const decMeta = this.decoratorProbe.summary();
            return \`dec<\${decMeta}>(\${this.inner.inspect()})\`;
          }
        }

        @Singleton()
        export class ProbeTracingInterceptor implements MethodInterceptor {
          public constructor(private readonly interceptorProbe: CallerMetadataProbe) {}

          public intercept(ctx: InvocationContext): unknown {
            const tag = this.interceptorProbe.summary();
            return \`int<\${tag}>:\${String(ctx.proceed())}\`;
          }
        }

        export class AuditSessionToken {
          public closed = false;
          public constructor(public readonly producedBy: string) {}
        }

        @Singleton()
        export class AuditSessionProducer {
          @Produces()
          @Dependent()
          public createToken(ip: InjectionPoint, producerProbe: CallerMetadataProbe): AuditSessionToken {
            const prodSummary = producerProbe.summary();
            return new AuditSessionToken(\`\${ip.beanClassName}.\${ip.memberName}|\${prodSummary}\`);
          }

          @Disposes()
          public closeToken(token: AuditSessionToken, disposerProbe: CallerMetadataProbe): void {
            token.closed = true;
            disposerProbe.summary();
          }
        }

        export class PipelineCompletedEvent {
          public constructor(public readonly runId: string) {}
        }

        @Singleton()
        export class PipelineEventObserver {
          @Observes()
          public onCompleted(event: PipelineCompletedEvent, observerProbe: CallerMetadataProbe): void {
            void event;
            observerProbe.summary();
          }
        }

        @Dependent()
        export class MiddleDiagnosticRelay {
          private readonly initFieldProbe = inject<CallerMetadataProbe>({ optional: true });
          @Inject()
          private readonly decoratedFieldProbe!: CallerMetadataProbe;

          public constructor(
            public readonly ownIp: InjectionPoint,
            private readonly pluginLookup: Instance<DiagnosticPlugin>,
            private readonly allPlugins: readonly DiagnosticPlugin[],
            public readonly sessionToken: AuditSessionToken
          ) {}

          public collectMiddleReport(): string {
            const initText = this.initFieldProbe?.summary() ?? 'none';
            const propText = this.decoratedFieldProbe.summary();
            const selectedAlpha = this.pluginLookup.select('alpha').get().inspect();
            const multiJoined = this.allPlugins.map(p => p.inspect()).join(',');
            return [
              \`relayFrom:\${this.ownIp.beanClassName}.\${this.ownIp.memberName}[\${this.ownIp.memberKind}]\`,
              \`init:\${initText}\`,
              \`prop:\${propText}\`,
              \`token:\${this.sessionToken.producedBy}\`,
              \`inst:\${selectedAlpha}\`,
              \`multi:\${multiJoined}\`
            ].join(' || ');
          }
        }

        @Dependent()
        export class RootDiagnosticProbe {
          public constructor(public readonly ip: InjectionPoint) {}

          public describeRoot(): string {
            return \`\${this.ip.beanClassName}:\${this.ip.memberName}:\${this.ip.memberKind}\`;
          }
        }

        @Singleton()
        export class TopDiagnosticOrchestrator {
          public constructor(
            private readonly ctorProbe: CallerMetadataProbe,
            private readonly middleRelay: MiddleDiagnosticRelay,
            private readonly events: EventEmitter<PipelineCompletedEvent>
          ) {}

          @UseInterceptor(ProbeTracingInterceptor)
          public executeAudit(runId: string): string {
            const ctorText = this.ctorProbe.summary();
            const middleText = this.middleRelay.collectMiddleReport();
            this.events.fire(new PipelineCompletedEvent(runId));
            return \`ctor:\${ctorText} => \${middleText}\`;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          readonly callerAuditLedger: { readonly records: readonly string[] };
          readonly rootDiagnosticProbe: { describeRoot(): string };
          readonly topDiagnosticOrchestrator: { executeAudit(runId: string): string };
          dispose(): Promise<void>;
        };
      }>();

      ws.assertTypechecksCleanly();

      const container = mod.createAppContainer();
      const ledger = container.callerAuditLedger;

      expect(container.rootDiagnosticProbe.describeRoot()).toBe('<root>:<root>:constructor');

      const report = container.topDiagnosticOrchestrator.executeAudit('RUN-7');
      expect(report).toContain('int<ProbeTracingInterceptor.interceptorProbe[constructor|opt=false|qual=-]>:');
      expect(report).toContain('ctor:TopDiagnosticOrchestrator.ctorProbe[constructor|opt=false|qual=-]');
      expect(report).toContain('relayFrom:TopDiagnosticOrchestrator.middleRelay[constructor]');
      expect(report).toContain('init:MiddleDiagnosticRelay.initFieldProbe[field|opt=true|qual=-]');
      expect(report).toContain('prop:MiddleDiagnosticRelay.decoratedFieldProbe[field|opt=false|qual=-]');
      expect(report).toContain(
        'token:MiddleDiagnosticRelay.sessionToken|AuditSessionProducer.producerProbe[producer|opt=false|qual=-]'
      );
      expect(report).toContain(
        'inst:dec<WrappingDiagnosticDecorator.decoratorProbe[constructor|opt=false|qual=-]>(alpha(from:MiddleDiagnosticRelay.pluginLookup[constructor]))'
      );
      expect(report).toContain('alpha(from:MiddleDiagnosticRelay.allPlugins[constructor])');
      expect(report).toContain('beta(from:MiddleDiagnosticRelay.allPlugins[constructor])');
      expect(ledger.records).toContain('PipelineEventObserver.observerProbe[observer|opt=false|qual=-]');

      await container.dispose();
      expect(ledger.records).toContain('AuditSessionProducer.disposerProbe[disposer|opt=false|qual=-]');

      // Verify identical InjectionPoint matrix in TestDeployment
      const liveMod = (await import(pathToFileURL(modulePath).href)) as Record<
        string,
        new (
          ...args: never[]
        ) => object
      > & {
        CallerAuditLedger: new () => { readonly records: readonly string[] };
        RootDiagnosticProbe: new (...args: never[]) => { describeRoot(): string };
        TopDiagnosticOrchestrator: new (...args: never[]) => { executeAudit(runId: string): string };
      };

      const deployment = await TestDeployment.create({ rootDir: ws.rootDir, callerFile: modulePath })
        .addClasses(
          liveMod.CallerAuditLedger,
          liveMod.CallerMetadataProbe,
          liveMod.AlphaDiagnosticPlugin,
          liveMod.BetaDiagnosticPlugin,
          liveMod.WrappingDiagnosticDecorator,
          liveMod.ProbeTracingInterceptor,
          liveMod.AuditSessionProducer,
          liveMod.PipelineEventObserver,
          liveMod.MiddleDiagnosticRelay,
          liveMod.RootDiagnosticProbe,
          liveMod.TopDiagnosticOrchestrator
        )
        .boot();

      const shrinkLedger = deployment.get(liveMod.CallerAuditLedger);
      expect(deployment.get(liveMod.RootDiagnosticProbe).describeRoot()).toBe('<root>:<root>:constructor');
      const shrinkReport = deployment.get(liveMod.TopDiagnosticOrchestrator).executeAudit('RUN-8');
      expect(shrinkReport).toContain('relayFrom:TopDiagnosticOrchestrator.middleRelay[constructor]');
      expect(shrinkReport).toContain('alpha(from:MiddleDiagnosticRelay.pluginLookup[constructor])');
      await deployment.dispose();
      expect(shrinkLedger.records).toContain('AuditSessionProducer.disposerProbe[disposer|opt=false|qual=-]');
    });
  });

  describe('multi-bindings, Provider<T>, and AppOverrides at top over withInjectedMembers + overridden base lifecycle hooks in middle and leaf rules/overrides at bottom', () => {
    it('supports top-level multi-binding resolution, AppOverrides at top and bottom, overridden @PostConstruct/@PreDestroy inheritance, and standalone withInjectedMembers unit tests', async () => {
      const ws = createWorkspace();
      const pipelinePath = ws.writeFile(
        'src/fulfillment-pipeline.ts',
        `
        import {
          Decorator,
          type Delegate,
          Inject,
          inject,
          PostConstruct,
          PreDestroy,
          Priority,
          type Provider,
          Singleton
        } from '@sateen/cdi';

        @Singleton()
        export class LifecycleJournal {
          public readonly events: string[] = [];
        }

        export interface ShippingCarrier {
          quote(weightKg: number): string;
        }

        @Singleton()
        export class DefaultGroundCarrier implements ShippingCarrier {
          public quote(weightKg: number): string {
            return \`ground:\${weightKg}kg\`;
          }
        }

        export interface ValidationRule {
          check(weightKg: number): string;
        }

        @Singleton()
        @Priority(30)
        export class MaxWeightRule implements ValidationRule {
          public check(weightKg: number): string {
            return weightKg <= 50 ? 'weight-ok' : 'overweight';
          }
        }

        @Singleton()
        @Priority(10)
        export class CustomsManifestRule implements ValidationRule {
          public check(weightKg: number): string {
            return \`manifest:\${weightKg}\`;
          }
        }

        @Decorator()
        @Priority(20)
        export class PrefixRuleDecorator implements ValidationRule {
          public constructor(private readonly delegate: Delegate<ValidationRule>) {}

          public check(weightKg: number): string {
            return \`rule[\${this.delegate.check(weightKg)}]\`;
          }
        }

        export abstract class BaseFulfillmentStage {
          protected readonly journal: LifecycleJournal = inject();

          @PostConstruct()
          public inheritedBoot(): void {
            this.journal.events.push('base:inheritedBoot');
          }

          @PostConstruct()
          public replaceableBoot(): void {
            this.journal.events.push('base:replaceableBoot-SHOULD-NOT-RUN');
          }

          @PreDestroy()
          public inheritedShutdown(): void {
            this.journal.events.push('base:inheritedShutdown');
          }

          @PreDestroy()
          public replaceableShutdown(): void {
            this.journal.events.push('base:replaceableShutdown-SHOULD-NOT-RUN');
          }
        }

        @Singleton()
        export class EnrichedFulfillmentStage extends BaseFulfillmentStage {
          #carrier = inject<ShippingCarrier>();
          @Inject()
          private readonly rules: readonly ValidationRule[] = inject();

          @PostConstruct()
          public override replaceableBoot(): void {
            this.journal.events.push('derived:replaceableBoot');
          }

          @PreDestroy()
          public override replaceableShutdown(): void {
            this.journal.events.push('derived:replaceableShutdown');
          }

          public runStage(weightKg: number): string {
            const checks = this.rules.map(rule => rule.check(weightKg)).join('&');
            return \`\${this.#carrier.quote(weightKg)}|\${checks}\`;
          }
        }

        export interface TopDispatchGateway {
          dispatch(weightKg: number): string;
        }

        @Singleton()
        export class StandardTopDispatchGateway implements TopDispatchGateway {
          public constructor(private readonly stageProvider: Provider<EnrichedFulfillmentStage>) {}

          public dispatch(weightKg: number): string {
            return \`dispatch(\${this.stageProvider().runStage(weightKg)})\`;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        bootstrapAppContainer: (
          externals?: Record<string, unknown>,
          overrides?: {
            readonly defaultGroundCarrier?: { quote(weightKg: number): string };
            readonly topDispatchGateway?: { dispatch(weightKg: number): string };
            readonly maxWeightRule?: { check(weightKg: number): string };
          }
        ) => Promise<{
          readonly lifecycleJournal: { readonly events: readonly string[] };
          readonly topDispatchGateway: { dispatch(weightKg: number): string };
          dispose(): Promise<void>;
        }>;
      }>();

      ws.assertTypechecksCleanly();

      // 1. Default wiring + inherited vs overridden @PostConstruct / @PreDestroy verification
      const defaultApp = await mod.bootstrapAppContainer();
      const journal = defaultApp.lifecycleJournal;
      expect(journal.events).toEqual(['base:inheritedBoot', 'derived:replaceableBoot']);
      expect(defaultApp.topDispatchGateway.dispatch(12)).toBe(
        'dispatch(ground:12kg|rule[weight-ok]&rule[manifest:12])'
      );
      await defaultApp.dispose();
      expect(journal.events).toEqual([
        'base:inheritedBoot',
        'derived:replaceableBoot',
        'derived:replaceableShutdown',
        'base:inheritedShutdown'
      ]);

      // 2. AppOverrides at BOTTOM (leaf carrier bean + leaf multi-binding bean)
      const leafOverriddenApp = await mod.bootstrapAppContainer(undefined, {
        defaultGroundCarrier: { quote: kg => `air-override:${kg}kg` },
        maxWeightRule: { check: () => 'custom-weight-ok' }
      });
      expect(leafOverriddenApp.topDispatchGateway.dispatch(8)).toBe(
        'dispatch(air-override:8kg|rule[custom-weight-ok]&rule[manifest:8])'
      );
      await leafOverriddenApp.dispose();

      // 3. AppOverrides at TOP (exposed top-level gateway interface)
      const topOverriddenApp = await mod.bootstrapAppContainer(undefined, {
        topDispatchGateway: { dispatch: kg => `top-shortcircuit:${kg}` }
      });
      expect(topOverriddenApp.topDispatchGateway.dispatch(99)).toBe('top-shortcircuit:99');
      await topOverriddenApp.dispose();

      // 4. Standalone container-free unit testing of middle constructor-less bean via withInjectedMembers
      const liveMod = (await import(pathToFileURL(pipelinePath).href)) as {
        LifecycleJournal: new () => { readonly events: string[] };
        EnrichedFulfillmentStage: new () => { runStage(weightKg: number): string };
        MaxWeightRule: new () => object;
        CustomsManifestRule: new () => object;
        PrefixRuleDecorator: new (...args: never[]) => object;
        DefaultGroundCarrier: new () => object;
        StandardTopDispatchGateway: new (...args: never[]) => object;
      };

      const standaloneJournal = new liveMod.LifecycleJournal();
      const standaloneStage = withInjectedMembers(
        [
          standaloneJournal,
          { quote: (kg: number) => `unit-carrier:${kg}kg` },
          [{ check: (kg: number) => `unit-rule:${kg}` }]
        ],
        () => new liveMod.EnrichedFulfillmentStage()
      );
      expect(standaloneStage.runStage(5)).toBe('unit-carrier:5kg|unit-rule:5');

      // 5. Top-level multi-binding lookup via TestDeployment.getAllByName
      await using deployment = await TestDeployment.create({ rootDir: ws.rootDir, callerFile: pipelinePath })
        .addClasses(
          liveMod.LifecycleJournal,
          liveMod.DefaultGroundCarrier,
          liveMod.MaxWeightRule,
          liveMod.CustomsManifestRule,
          liveMod.PrefixRuleDecorator,
          liveMod.EnrichedFulfillmentStage,
          liveMod.StandardTopDispatchGateway
        )
        .boot();

      const topRules = deployment.getAllByName<{ check(weightKg: number): string }>('ValidationRule');
      expect(topRules.map(rule => rule.check(20))).toEqual(['rule[weight-ok]', 'rule[manifest:20]']);
    });
  });

  describe('cross-scope lifecycle ownership when a child scope triggers first-time instantiation of @Singleton sync and @Lazy async beans', () => {
    it('binds @Singleton @PostConstruct, @PreDestroy, @Disposes, and @Dependent teardown hooks to the owning root scope rather than the first-calling child scope', async () => {
      const ws = createWorkspace();
      const modulePath = ws.writeFile(
        'src/cross-scope-ownership.ts',
        `
        import {
          type AsyncProvider,
          defineScope,
          Dependent,
          Disposes,
          Lazy,
          PostConstruct,
          PreDestroy,
          Produces,
          Singleton
        } from '@sateen/cdi';

        export const RequestScoped = defineScope('request');

        @Singleton()
        export class OwnershipTimeline {
          public readonly events: string[] = [];
        }

        @Dependent()
        export class DependentPoolBuffer {
          public constructor(private readonly timeline: OwnershipTimeline) {}

          @PreDestroy()
          public releaseBuffer(): void {
            this.timeline.events.push('destroy:singletonDependentBuffer');
          }
        }

        export class SingletonSocketHandle {
          public closed = false;
        }

        @Singleton()
        export class SingletonSocketProducer {
          public constructor(private readonly timeline: OwnershipTimeline) {}

          @Produces()
          @Singleton()
          public openSocket(): SingletonSocketHandle {
            this.timeline.events.push('produce:singletonSocket');
            return new SingletonSocketHandle();
          }

          @Disposes()
          public closeSocket(socket: SingletonSocketHandle): void {
            socket.closed = true;
            this.timeline.events.push('dispose:singletonSocket');
          }
        }

        @Singleton()
        export class ColdSharedConnectionPool {
          public destroyed = false;

          public constructor(
            private readonly timeline: OwnershipTimeline,
            public readonly buffer: DependentPoolBuffer,
            public readonly socket: SingletonSocketHandle
          ) {}

          @PostConstruct()
          public onInit(): void {
            this.timeline.events.push('init:coldSharedPool');
          }

          @PreDestroy()
          public onDestroy(): void {
            this.destroyed = true;
            this.timeline.events.push('destroy:coldSharedPool');
          }

          public query(sql: string): string {
            return \`pool(alive=\${String(!this.destroyed && !this.socket.closed)}):\${sql}\`;
          }
        }

        export class LazyDependentKeyNonce {
          public constructor(private readonly timeline: OwnershipTimeline) {}

          @PreDestroy()
          public wipeNonce(): void {
            this.timeline.events.push('destroy:lazyDependentNonce');
          }
        }

        @Lazy()
        @Singleton()
        export class LazySingletonSigner {
          public destroyed = false;

          public constructor(
            private readonly timeline: OwnershipTimeline,
            public readonly nonce: LazyDependentKeyNonce
          ) {}

          @PostConstruct()
          public onInit(): void {
            this.timeline.events.push('init:lazySingletonSigner');
          }

          @PreDestroy()
          public onDestroy(): void {
            this.destroyed = true;
            this.timeline.events.push('destroy:lazySingletonSigner');
          }

          public sign(payload: string): string {
            return \`sig(alive=\${String(!this.destroyed)}):\${payload}\`;
          }
        }

        @RequestScoped()
        export class ScopedRequestController {
          public constructor(
            private readonly timeline: OwnershipTimeline,
            public readonly pool: ColdSharedConnectionPool,
            private readonly loadSigner: AsyncProvider<LazySingletonSigner>
          ) {}

          @PreDestroy()
          public onRequestEnd(): void {
            this.timeline.events.push('destroy:requestController');
          }

          public async handle(sql: string): Promise<string> {
            const signer = await this.loadSigner();
            return signer.sign(this.pool.query(sql));
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          readonly ownershipTimeline: { readonly events: readonly string[] };
          beginScope: (scopeName: string) => {
            init(): Promise<void>;
            dispose(): Promise<void>;
          };
          init(): Promise<void>;
          dispose(): Promise<void>;
        };
        resolveScopedRequestController: (scope: unknown) => {
          readonly pool: { readonly destroyed: boolean; readonly socket: { readonly closed: boolean } };
          handle(sql: string): Promise<string>;
        };
      }>();

      ws.assertTypechecksCleanly();

      // Notice: createAppContainer() (cold!) — neither ColdSharedConnectionPool nor LazySingletonSigner is instantiated yet!
      const app = mod.createAppContainer();
      const timeline = app.ownershipTimeline;
      expect(timeline.events).toEqual([]);

      // Request 1 triggers the VERY FIRST resolution of both ColdSharedConnectionPool and LazySingletonSigner
      const req1 = app.beginScope('request');
      const controller1 = mod.resolveScopedRequestController(req1);
      const res1 = await controller1.handle('SELECT 1');
      expect(res1).toBe('sig(alive=true):pool(alive=true):SELECT 1');

      // Disposing Request 1 MUST destroy ONLY Request 1's ScopedRequestController — NEVER the @Singleton pool, socket, buffer, or signer!
      await req1.dispose();
      expect(controller1.pool.destroyed).toBe(false);
      expect(controller1.pool.socket.closed).toBe(false);
      expect(timeline.events).not.toContain('destroy:coldSharedPool');
      expect(timeline.events).not.toContain('dispose:singletonSocket');
      expect(timeline.events).not.toContain('destroy:singletonDependentBuffer');
      expect(timeline.events).not.toContain('destroy:lazySingletonSigner');
      expect(timeline.events).not.toContain('destroy:lazyDependentNonce');
      expect(timeline.events).toContain('destroy:requestController');

      // Request 2 reuses the still-healthy @Singleton pool and @Lazy @Singleton signer
      const req2 = app.beginScope('request');
      const controller2 = mod.resolveScopedRequestController(req2);
      expect(controller2.pool).toBe(controller1.pool);
      const res2 = await controller2.handle('SELECT 2');
      expect(res2).toBe('sig(alive=true):pool(alive=true):SELECT 2');
      await req2.dispose();
      expect(controller2.pool.destroyed).toBe(false);

      // Disposing the root application container now tears down all @Singleton beans and their @Dependent/@Disposes resources
      await app.dispose();
      expect(controller1.pool.destroyed).toBe(true);
      expect(controller1.pool.socket.closed).toBe(true);
      expect(timeline.events).toContain('destroy:coldSharedPool');
      expect(timeline.events).toContain('dispose:singletonSocket');
      expect(timeline.events).toContain('destroy:singletonDependentBuffer');
      expect(timeline.events).toContain('destroy:lazySingletonSigner');
      expect(timeline.events).toContain('destroy:lazyDependentNonce');

      // Verify identical cross-scope ownership in TestDeployment
      const liveMod = (await import(pathToFileURL(modulePath).href)) as Record<
        string,
        new (
          ...args: never[]
        ) => object
      > & {
        OwnershipTimeline: new () => { readonly events: readonly string[] };
        ScopedRequestController: new (
          ...args: never[]
        ) => {
          readonly pool: { readonly destroyed: boolean; readonly socket: { readonly closed: boolean } };
          handle(sql: string): Promise<string>;
        };
      };

      const deployment = await TestDeployment.create({ rootDir: ws.rootDir, callerFile: modulePath })
        .addClasses(
          liveMod.OwnershipTimeline,
          liveMod.DependentPoolBuffer,
          liveMod.SingletonSocketProducer,
          liveMod.ColdSharedConnectionPool,
          liveMod.LazyDependentKeyNonce,
          liveMod.LazySingletonSigner,
          liveMod.ScopedRequestController
        )
        .boot();

      const shrinkReq1 = deployment.beginScope('request');
      const shrinkCtrl1 = shrinkReq1.get(liveMod.ScopedRequestController);
      expect(await shrinkCtrl1.handle('SELECT 3')).toBe('sig(alive=true):pool(alive=true):SELECT 3');
      await shrinkReq1.dispose();
      expect(shrinkCtrl1.pool.destroyed).toBe(false);
      expect(shrinkCtrl1.pool.socket.closed).toBe(false);

      await deployment.dispose();
      expect(shrinkCtrl1.pool.destroyed).toBe(true);
      expect(shrinkCtrl1.pool.socket.closed).toBe(true);
    });
  });
});
