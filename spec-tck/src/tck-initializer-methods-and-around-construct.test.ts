/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as path from 'node:path';
import {
  type ConstructInvocationContext,
  getBeanMetadata,
  Inject,
  type MethodInterceptor,
  Singleton
} from '@sateen/cdi';
import { generateSpiManifest, loadProjectConfig } from '@sateen/cdi/codegen';
import initSateenPlugin, { CDI_DIAGNOSTIC_CODES } from '@sateen/cdi/ts-plugin';
import { TestDeployment } from '@sateen/test-harness';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('JSR-365 @Inject Initializer Methods and Jakarta Interceptors @AroundConstruct', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-init-around-ctor-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('@Inject() decorator runtime metadata across TC39 Stage 3 and legacy experimentalDecorators', () => {
    it('records injectedProperties and injectedMethods distinctly across Stage 3 and legacy decorator signatures', () => {
      @Singleton()
      class Stage3ConfiguredBean {
        @Inject()
        public fieldDep!: string;

        @Inject()
        public configurePrimary(_endpoint: string, _retries: number): void {}
      }

      const stage3Meta = getBeanMetadata(Stage3ConfiguredBean);
      expect(stage3Meta?.injectedProperties).toEqual(['fieldDep']);
      expect(stage3Meta?.injectedMethods).toEqual(['configurePrimary']);

      class LegacyConfiguredBean {
        public legacyField = '';
        public initLegacy(_port: number): void {}
      }

      const rawInject = Inject() as unknown as (
        target: object,
        propertyKey: string,
        descriptor?: PropertyDescriptor
      ) => void;
      rawInject(LegacyConfiguredBean.prototype, 'legacyField');
      rawInject(LegacyConfiguredBean.prototype, 'legacyField');
      rawInject(LegacyConfiguredBean.prototype, 'initLegacy', {
        value: LegacyConfiguredBean.prototype.initLegacy
      });
      rawInject(LegacyConfiguredBean.prototype, 'initLegacy', {
        value: LegacyConfiguredBean.prototype.initLegacy
      });

      const legacyMeta = getBeanMetadata(LegacyConfiguredBean);
      expect(legacyMeta?.injectedProperties).toEqual(['legacyField']);
      expect(legacyMeta?.injectedMethods).toEqual(['initLegacy']);

      // Stage 3 context without metadata safely no-ops
      const stage3Raw = Inject() as unknown as (
        value: unknown,
        context: { readonly kind: string; readonly name: string }
      ) => void;
      stage3Raw(() => undefined, { kind: 'method', name: 'orphanInit' });

      class TypedConstructOnlyInterceptor implements MethodInterceptor<{ label: string }> {
        public aroundConstruct(ctx: ConstructInvocationContext<{ label: string }>): unknown {
          return ctx.proceed();
        }
      }
      expect(typeof TypedConstructOnlyInterceptor.prototype.aroundConstruct).toBe('function');
    });
  });

  describe('initializer method parameter resolution across all CDI dependency shapes', () => {
    it('injects single beans, qualifiers, @Decorator chains, Providers, AsyncProviders, Instance, EventEmitter, InjectionPoint, collections, maps, optionals, and externals', async () => {
      const ws = createWorkspace();
      const modulePath = ws.writeFile(
        'src/initializer-shapes.ts',
        `
        import {
          type Assisted,
          AssistedFactory,
          type AsyncProvider,
          type CdiExternals,
          Decorator,
          type Delegate,
          Dependent,
          type EventEmitter,
          Inject,
          type InjectionPoint,
          type Instance,
          Lazy,
          MapKey,
          type Named,
          Named as NamedAttr,
          Observes,
          Priority,
          type Provider,
          Singleton,
          Vetoed
        } from '@sateen/cdi';

        export interface AppExternals extends CdiExternals {
          readonly clusterRegion: string;
        }

        export interface Formatter {
          format(raw: string): string;
        }

        @Singleton()
        export class PlainFormatter implements Formatter {
          public format(raw: string): string {
            return raw.trim();
          }
        }

        @Decorator()
        @Priority(10)
        export class BracketFormatterDecorator implements Formatter {
          public prefix = '[';
          public suffix = ']';

          public constructor(private readonly delegate: Delegate<Formatter>) {}

          @Inject()
          protected configureDelimiters(region: string): void {
            this.prefix = \`[\${region}:\`;
          }

          public format(raw: string): string {
            return \`\${this.prefix}\${this.delegate.format(raw)}\${this.suffix}\`;
          }
        }

        export interface Plugin {
          readonly id: string;
        }

        @Singleton()
        @MapKey('alpha')
        export class AlphaPlugin implements Plugin {
          public readonly id = 'alpha';
        }

        @Singleton()
        @MapKey('beta')
        export class BetaPlugin implements Plugin {
          public readonly id = 'beta';
        }

        @Singleton()
        @NamedAttr('special')
        export class SpecialTag {
          public readonly label = 'gold';
        }

        @Singleton()
        @Lazy()
        export class HeavyReportEngine {
          public render(title: string): string {
            return \`report:\${title}\`;
          }
        }

        @Dependent()
        export class ScopedProbe {
          public observedMemberKind = '';
          public observedMemberName = '';

          @Inject()
          public captureContext(ip: InjectionPoint): void {
            this.observedMemberKind = ip.memberKind;
            this.observedMemberName = ip.memberName;
          }
        }

        @Singleton()
        export class EventRecorder {
          public readonly received: string[] = [];

          @Observes()
          public onBoot(message: string): void {
            this.received.push(message);
          }
        }

        @Vetoed()
        export class UnregisteredOptionalService {
          public readonly flag = true;
        }

        export class AssistedTicket {
          public summary = '';

          public constructor(public readonly code: Assisted<string>) {}

          @Inject()
          public attachFormatter(formatter: Formatter): void {
            this.summary = formatter.format(this.code);
          }
        }

        @AssistedFactory()
        export abstract class TicketFactory {
          public abstract open(code: string): AssistedTicket;
        }

        @Singleton()
        export class OrchestratorHub {
          public formatted = '';
          public tagLabel = '';
          public lazyProviderTag = '';
          public asyncReport = '';
          public pluginIds: string[] = [];
          public mapKeys: string[] = [];
          public instanceCount = 0;
          public missingDep: UnregisteredOptionalService | undefined = { flag: true };
          public probeInfo = '';
          public jsdocRegion = '';

          @Inject()
          public wireCore(
            formatter: Formatter,
            tag: Named<SpecialTag, 'special'>,
            tagProvider: Provider<Named<SpecialTag, 'special'>>,
            reportAsync: AsyncProvider<HeavyReportEngine>,
            plugins: readonly Plugin[],
            pluginMap: ReadonlyMap<string, Plugin>,
            pluginInstance: Instance<Plugin>,
            events: EventEmitter<string>,
            probe: ScopedProbe,
            missing?: UnregisteredOptionalService
          ): void {
            this.formatted = formatter.format('  hello  ');
            this.tagLabel = tag.label;
            this.lazyProviderTag = tagProvider().label;
            this.pluginIds = plugins.map(p => p.id).sort();
            this.mapKeys = [...pluginMap.keys()].sort();
            this.instanceCount = pluginInstance.toArray().length;
            this.missingDep = missing;
            this.probeInfo = \`\${probe.observedMemberKind}:\${probe.observedMemberName}\`;
            events.fire(\`ready:\${this.tagLabel}\`);
            void reportAsync().then(engine => {
              this.asyncReport = engine.render('q4');
            });
          }

          /** @inject */
          protected wireRegionFromJsDoc(region: string): void {
            this.jsdocRegion = region;
          }
        }

        @Dependent()
        export class DirectInjectionPointReader {
          public directSite = '';

          @Inject()
          public recordOwnPoint(ip: InjectionPoint): void {
            this.directSite = \`\${ip.beanClassName}.\${ip.memberName}(\${ip.memberKind})\`;
          }
        }

        @Singleton()
        export class DirectReaderConsumer {
          public siteFromInitializer = '';

          @Inject()
          public bindReader(reader: DirectInjectionPointReader): void {
            this.siteFromInitializer = reader.directSite;
          }
        }

        @Singleton()
        @Lazy()
        export class AsyncLazyAggregator {
          public reportOut = '';

          @Inject()
          public connectHeavy(engine: HeavyReportEngine, formatter: Formatter): void {
            this.reportOut = formatter.format(engine.render('lazy-direct'));
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: (ext: { clusterRegion: string }) => {
          orchestratorHub: {
            formatted: string;
            tagLabel: string;
            lazyProviderTag: string;
            asyncReport: string;
            pluginIds: string[];
            mapKeys: string[];
            instanceCount: number;
            missingDep: unknown;
            probeInfo: string;
            jsdocRegion: string;
          };
          eventRecorder: { received: string[] };
          ticketFactory: { open(code: string): { summary: string } };
          directReaderConsumer: { siteFromInitializer: string };
        };
        resolveAsyncLazyAggregatorAsync: (scope: unknown) => Promise<{ reportOut: string }>;
        createAppScope: (ext: { clusterRegion: string }) => unknown;
      }>();

      const container = mod.createAppContainer({ clusterRegion: 'us-east' });
      const hub = container.orchestratorHub;
      expect(hub.formatted).toBe('[us-east:hello]');
      expect(hub.tagLabel).toBe('gold');
      expect(hub.lazyProviderTag).toBe('gold');
      expect(hub.pluginIds).toEqual(['alpha', 'beta']);
      expect(hub.mapKeys).toEqual(['alpha', 'beta']);
      expect(hub.instanceCount).toBe(2);
      expect(hub.missingDep).toBeUndefined();
      expect(hub.probeInfo).toBe('method:wireCore');
      expect(hub.jsdocRegion).toBe('us-east');
      expect(container.eventRecorder.received).toEqual(['ready:gold']);
      expect(container.ticketFactory.open('  T-42  ').summary).toBe('[us-east:T-42]');
      expect(container.directReaderConsumer.siteFromInitializer).toBe('DirectReaderConsumer.bindReader(method)');

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(hub.asyncReport).toBe('report:q4');

      const rawScope = mod.createAppScope({ clusterRegion: 'eu-west' });
      const lazyAgg = await mod.resolveAsyncLazyAggregatorAsync(rawScope);
      expect(lazyAgg.reportOut).toBe('[eu-west:report:lazy-direct]');

      const liveMod = (await import(modulePath)) as {
        PlainFormatter: new () => object;
        BracketFormatterDecorator: new (...args: never[]) => object;
        AlphaPlugin: new () => object;
        BetaPlugin: new () => object;
        SpecialTag: new () => object;
        HeavyReportEngine: new () => object;
        ScopedProbe: new () => object;
        EventRecorder: new () => { received: string[] };
        AssistedTicket: new (...args: never[]) => object;
        TicketFactory: abstract new () => { open(code: string): { summary: string } };
        OrchestratorHub: new () => typeof hub;
        DirectInjectionPointReader: new () => object;
        DirectReaderConsumer: new () => { siteFromInitializer: string };
        AsyncLazyAggregator: new () => { reportOut: string };
      };

      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: modulePath
      })
        .addClasses(
          liveMod.PlainFormatter,
          liveMod.BracketFormatterDecorator,
          liveMod.AlphaPlugin,
          liveMod.BetaPlugin,
          liveMod.SpecialTag,
          liveMod.HeavyReportEngine,
          liveMod.ScopedProbe,
          liveMod.EventRecorder,
          liveMod.AssistedTicket,
          liveMod.TicketFactory,
          liveMod.OrchestratorHub,
          liveMod.DirectInjectionPointReader,
          liveMod.DirectReaderConsumer,
          liveMod.AsyncLazyAggregator
        )
        .bindExternal('clusterRegion', 'ap-south')
        .boot();

      const swHub = deployment.get(liveMod.OrchestratorHub);
      expect(swHub.formatted).toBe('[ap-south:hello]');
      expect(swHub.jsdocRegion).toBe('ap-south');
      expect(swHub.probeInfo).toBe('method:wireCore');
      expect(deployment.get(liveMod.TicketFactory).open(' SW-9 ').summary).toBe('[ap-south:SW-9]');
      expect(deployment.get(liveMod.DirectReaderConsumer).siteFromInitializer).toBe(
        'DirectReaderConsumer.bindReader(method)'
      );
      const swLazy = await deployment.getAsync(liveMod.AsyncLazyAggregator);
      expect(swLazy.reportOut).toBe('[ap-south:report:lazy-direct]');
      ws.assertTypechecksCleanly();
    });

    it('resolves TypeChecker utility/alias types on initializer method parameters and round-trips initializer methods through SPI manifests', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'node_modules/@acme/init-spi/package.json',
        JSON.stringify(
          {
            name: '@acme/init-spi',
            version: '1.0.0',
            type: 'module',
            exports: { '.': './index.js' },
            cdiSpi: './cdi-spi.json'
          },
          null,
          2
        )
      );

      const spiSourceDir = path.join(ws.rootDir, 'spi-build');
      ws.writeFile(
        'spi-build/package.json',
        JSON.stringify({ name: '@acme/init-spi', version: '1.0.0', type: 'module', exports: { '.': './src/index.ts' } })
      );
      ws.writeFile(
        'spi-build/src/index.ts',
        `
        import {
          type ConstructInvocationContext,
          Inject,
          type MethodInterceptor,
          Singleton
        } from '@sateen/cdi';

        @Singleton()
        export class SpiTokenSeed {
          public readonly prefix = 'spi';
        }

        @Singleton()
        export class SpiConstructTagInterceptor implements MethodInterceptor<{ badge: string }> {
          public aroundConstruct(ctx: ConstructInvocationContext<{ badge: string }>): unknown {
            ctx.parameters[0] = \`\${ctx.options.badge}:\${String(ctx.parameters[0])}\`;
            return ctx.proceed();
          }
        }

        @Singleton()
        export class SpiConfiguredClient {
          public configuredPrefix = '';

          @Inject()
          public setupSeed(seed: SpiTokenSeed): void {
            this.configuredPrefix = seed.prefix;
          }
        }
      `
      );

      generateSpiManifest({
        rootDir: spiSourceDir
      });
      const compiledSpiJson = fs.readFileSync(path.join(spiSourceDir, 'cdi-spi.json'), 'utf8');
      ws.writeFile('node_modules/@acme/init-spi/cdi-spi.json', compiledSpiJson);
      ws.writeFile(
        'node_modules/@acme/init-spi/package.json',
        JSON.stringify(
          {
            name: '@acme/init-spi',
            version: '1.0.0',
            type: 'module',
            main: './index.js',
            types: './index.d.ts',
            cdi: './cdi-spi.json'
          },
          null,
          2
        )
      );
      ws.writeFile(
        'node_modules/@acme/init-spi/index.d.ts',
        `
        import type { ConstructInvocationContext, MethodInterceptor } from '@sateen/cdi';
        export declare class SpiTokenSeed {
          readonly prefix: string;
        }
        export declare class SpiConstructTagInterceptor implements MethodInterceptor<{ badge: string }> {
          aroundConstruct(ctx: ConstructInvocationContext<{ badge: string }>): unknown;
        }
        export declare class SpiConfiguredClient {
          configuredPrefix: string;
          setupSeed(seed: SpiTokenSeed): void;
        }
      `
      );
      ws.writeFile(
        'node_modules/@acme/init-spi/index.js',
        `
        export class SpiTokenSeed {
          constructor() {
            this.prefix = 'spi';
          }
        }
        export class SpiConstructTagInterceptor {
          aroundConstruct(ctx) {
            ctx.parameters[0] = \`\${ctx.options.badge}:\${String(ctx.parameters[0])}\`;
            return ctx.proceed();
          }
        }
        export class SpiConfiguredClient {
          constructor() {
            this.configuredPrefix = '';
          }
          setupSeed(seed) {
            this.configuredPrefix = seed.prefix;
          }
        }
      `
      );

      ws.writeFile(
        'src/app.ts',
        `
        import { SpiConfiguredClient, SpiConstructTagInterceptor } from '@acme/init-spi';
        import { defineQualifier, Inject, type Qualified, Singleton, UseInterceptor } from '@sateen/cdi';

        export type TierSpec = { readonly tier: 'pro' | 'free' };
        export type ProTierAlias = { readonly tier: 'pro' };
        export const Tier = defineQualifier<TierSpec>();

        @Singleton()
        @Tier({ tier: 'pro' })
        export class ProQuotaPolicy {
          public readonly maxItems = 500;
        }

        @Singleton()
        @UseInterceptor(SpiConstructTagInterceptor, { badge: 'spi-ctor' })
        export class AliasInjectedService {
          public combined = '';

          public constructor(public readonly initialLabel?: string) {}

          @Inject()
          public applyPolicy(
            policy: Qualified<ProQuotaPolicy, ProTierAlias>,
            spiClient: SpiConfiguredClient
          ): void {
            this.combined = \`\${this.initialLabel}|\${spiClient.configuredPrefix}|\${policy.maxItems}\`;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          aliasInjectedService: { combined: string };
        };
      }>({ scan: ['src'], spiPackages: ['@acme/init-spi'] });

      const container = mod.createAppContainer();
      expect(container.aliasInjectedService.combined).toBe('spi-ctor:undefined|spi|500');
    });
  });

  describe('JSR-365 §5.5.2 lifecycle execution ordering and §4.2 inheritance override semantics', () => {
    it('executes constructor + inject() initializers -> @Inject() properties -> @Inject() initializer methods -> @PostConstruct() from superclass to subclass and skips overridden superclass @Inject() methods', async () => {
      const ws = createWorkspace();
      const modulePath = ws.writeFile(
        'src/lifecycle-order.ts',
        `
        import {
          type ConstructInvocationContext,
          Dependent,
          Inject,
          inject,
          type MethodInterceptor,
          PostConstruct,
          Singleton,
          UseInterceptor
        } from '@sateen/cdi';

        export const timeline: string[] = [];

        @Singleton()
        export class StepClock {
          public record(step: string): string {
            timeline.push(step);
            return step;
          }
        }

        @Dependent()
        export class BaseFieldProbe {
          public constructor() {
            timeline.push('1a:fieldInitializer:base');
          }
        }

        @Dependent()
        export class SubFieldProbe {
          public constructor() {
            timeline.push('1b:fieldInitializer:sub');
          }
        }

        @Singleton()
        export class BaseCtorInterceptor implements MethodInterceptor<void> {
          public aroundConstruct(ctx: ConstructInvocationContext<void>): unknown {
            timeline.push('0a:aroundConstruct:base:before');
            ctx.contextData.origin = 'base';
            const instance = ctx.proceed();
            timeline.push('0d:aroundConstruct:base:after');
            return instance;
          }
        }

        @Singleton()
        export class SubCtorInterceptor implements MethodInterceptor<void> {
          public aroundConstruct(ctx: ConstructInvocationContext<void>): unknown {
            timeline.push(\`0b:aroundConstruct:sub:before:\${String(ctx.contextData.origin)}\`);
            ctx.proceed();
            timeline.push('0c:aroundConstruct:sub:after');
            return undefined;
          }
        }

        @UseInterceptor(BaseCtorInterceptor)
        export abstract class BasePipeline {
          public readonly baseFieldInit = inject(BaseFieldProbe);

          @Inject()
          public baseProp!: StepClock;

          @Inject()
          public initBaseOnly(clock: StepClock): void {
            clock.record(\`3a:initMethod:baseOnly:propReady=\${this.baseProp !== undefined}\`);
          }

          @Inject()
          public overriddenWithInject(clock: StepClock): void {
            clock.record('WRONG:base:overriddenWithInject');
          }

          @Inject()
          public overriddenWithoutInject(clock: StepClock): void {
            clock.record('WRONG:base:overriddenWithoutInject');
          }

          @PostConstruct()
          public postBase(): void {
            this.baseProp.record('4a:postConstruct:base');
          }
        }

        @Singleton()
        @UseInterceptor(SubCtorInterceptor)
        export class SubPipeline extends BasePipeline {
          public readonly subFieldInit = inject(SubFieldProbe);

          @Inject()
          public subProp!: StepClock;

          public constructor(clock: StepClock) {
            super();
            clock.record('1c:constructorBody:sub');
          }

          @Inject()
          public override overriddenWithInject(clock: StepClock): void {
            clock.record(
              \`3b:initMethod:subOverrideWithInject:propsReady=\${this.baseProp !== undefined && this.subProp !== undefined}\`
            );
          }

          public override overriddenWithoutInject(_clock: StepClock): void {
            timeline.push('WRONG:sub:overriddenWithoutInject');
          }

          @Inject()
          public initSubExtra(clock: StepClock): void {
            clock.record('3c:initMethod:subExtra');
          }

          @PostConstruct()
          public postSub(): void {
            this.subProp.record('4b:postConstruct:sub');
          }
        }
      `
      );

      const expectedTimeline = [
        '0a:aroundConstruct:base:before',
        '0b:aroundConstruct:sub:before:base',
        '1a:fieldInitializer:base',
        '1b:fieldInitializer:sub',
        '1c:constructorBody:sub',
        '0c:aroundConstruct:sub:after',
        '0d:aroundConstruct:base:after',
        '3a:initMethod:baseOnly:propReady=true',
        '3b:initMethod:subOverrideWithInject:propsReady=true',
        '3c:initMethod:subExtra',
        '4a:postConstruct:base',
        '4b:postConstruct:sub'
      ];

      const { mod } = await ws.generateAndImport<{
        bootstrapAppContainer: () => Promise<{
          subPipeline: object;
          [Symbol.asyncDispose](): Promise<void>;
        }>;
      }>();
      const liveMod = (await import(modulePath)) as {
        timeline: string[];
        StepClock: new () => object;
        BaseFieldProbe: new () => object;
        SubFieldProbe: new () => object;
        BaseCtorInterceptor: new () => object;
        SubCtorInterceptor: new () => object;
        SubPipeline: new (...args: never[]) => object;
      };

      liveMod.timeline.length = 0;
      {
        await using container = await mod.bootstrapAppContainer();
        expect(container.subPipeline).toBeDefined();
        expect(liveMod.timeline).toEqual(expectedTimeline);
      }

      liveMod.timeline.length = 0;
      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: modulePath
      })
        .addClasses(
          liveMod.StepClock,
          liveMod.BaseFieldProbe,
          liveMod.SubFieldProbe,
          liveMod.BaseCtorInterceptor,
          liveMod.SubCtorInterceptor,
          liveMod.SubPipeline
        )
        .boot();

      expect(deployment.get(liveMod.SubPipeline)).toBeDefined();
      expect(liveMod.timeline).toEqual(expectedTimeline);
    });
  });

  describe('@AroundConstruct constructor interception chains, argument mutation, and instance substitution', () => {
    it('supports stereotype, bound, and @UseInterceptor @AroundConstruct chains, constructor parameter mutation, instance wrapping, and beans.json interceptor ordering', async () => {
      const ws = createWorkspace();
      const modulePath = ws.writeFile(
        'src/around-construct.ts',
        `
        import {
          bindInterceptor,
          ContainerRoot,
          type ConstructInvocationContext,
          defineStereotype,
          Inject,
          type InvocationContext,
          type MethodInterceptor,
          Singleton,
          UseInterceptor
        } from '@sateen/cdi';

        @Singleton()
        export class SeedValue {
          public readonly text = 'raw-seed';
        }

        @Singleton()
        export class StereotypeConstructInterceptor implements MethodInterceptor<void> {
          public readonly seenTargets: unknown[] = [];

          public aroundConstruct(ctx: ConstructInvocationContext<void>): unknown {
            this.seenTargets.push(ctx.targetConstructor);
            const list = (ctx.contextData.steps as string[] | undefined) ?? [];
            list.push('stereotype');
            ctx.contextData.steps = list;
            ctx.parameters[0] = { text: \`\${(ctx.parameters[0] as { text: string }).text}+stereo\` };
            return ctx.proceed();
          }
        }

        @Singleton()
        export class DualConstructAndMethodInterceptor implements MethodInterceptor<{ tag: string }> {
          public aroundConstruct(ctx: ConstructInvocationContext<{ tag: string }>): unknown {
            const list = (ctx.contextData.steps as string[] | undefined) ?? [];
            list.push(\`dual:\${ctx.options.tag}\`);
            ctx.contextData.steps = list;
            ctx.parameters[0] = { text: \`\${(ctx.parameters[0] as { text: string }).text}+\${ctx.options.tag}\` };
            const created = ctx.proceed() as object;
            Reflect.set(created, 'wrappedByCtorInterceptor', list.join('->'));
            return new Proxy(created, {
              get(target, prop, receiver) {
                if (prop === 'interceptedBadge') {
                  return 'proxy-substituted';
                }
                return Reflect.get(target, prop, receiver);
              }
            });
          }

          public intercept(ctx: InvocationContext<{ tag: string }>): unknown {
            const inner = ctx.proceed() as string;
            return \`[\${ctx.options.tag}]\${inner}\`;
          }
        }

        export const TracedConstruct = bindInterceptor(DualConstructAndMethodInterceptor, { tag: 'bound-default' });

        export const MonitoredService = defineStereotype({
          scope: 'singleton',
          interceptors: [StereotypeConstructInterceptor]
        });

        @MonitoredService()
        @TracedConstruct({ tag: 'custom-opt' })
        @ContainerRoot('Billing')
        export class PaymentProcessor {
          public wrappedByCtorInterceptor = '';
          public interceptedBadge = 'original';
          public initStamp = '';

          public constructor(public readonly seed: SeedValue) {}

          @Inject()
          public finishSetup(seed: SeedValue): void {
            this.initStamp = \`setup:\${seed.text}\`;
          }

          public charge(amount: number): string {
            return \`\${this.seed.text}:\${amount}\`;
          }
        }

        @Singleton()
        @UseInterceptor(StereotypeConstructInterceptor)
        export class ZeroMethodValueHolder {
          public constructor(public readonly seed: SeedValue) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          paymentProcessor: {
            wrappedByCtorInterceptor: string;
            interceptedBadge: string;
            initStamp: string;
            charge(amount: number): string;
          };
          zeroMethodValueHolder: { seed: { text: string } };
          stereotypeConstructInterceptor: { seenTargets: unknown[] };
        };
        createBillingContainer: () => {
          paymentProcessor: { charge(amount: number): string };
        };
      }>();

      const liveMod = (await import(modulePath)) as {
        SeedValue: new () => object;
        StereotypeConstructInterceptor: new () => { seenTargets: unknown[] };
        DualConstructAndMethodInterceptor: new () => object;
        PaymentProcessor: new (
          ...args: never[]
        ) => {
          wrappedByCtorInterceptor: string;
          interceptedBadge: string;
          initStamp: string;
          charge(amount: number): string;
        };
        ZeroMethodValueHolder: new (...args: never[]) => { seed: { text: string } };
      };

      const container = mod.createAppContainer();
      expect(container.paymentProcessor.charge(42)).toBe('[custom-opt]raw-seed+stereo+custom-opt:42');
      expect(container.paymentProcessor.wrappedByCtorInterceptor).toBe('stereotype->dual:custom-opt');
      expect(container.paymentProcessor.interceptedBadge).toBe('proxy-substituted');
      expect(container.paymentProcessor.initStamp).toBe('setup:raw-seed');
      expect(container.zeroMethodValueHolder.seed.text).toBe('raw-seed+stereo');
      expect(container.stereotypeConstructInterceptor.seenTargets[0]).toBe(liveMod.PaymentProcessor);
      expect(container.stereotypeConstructInterceptor.seenTargets[1]).toBe(liveMod.ZeroMethodValueHolder);

      const billingSlice = mod.createBillingContainer();
      expect(billingSlice.paymentProcessor.charge(7)).toBe('[custom-opt]raw-seed+stereo+custom-opt:7');

      // Verify beans.json explicit interceptor ordering / filtering on @AroundConstruct
      ws.writeFile(
        'beans.json',
        JSON.stringify(
          {
            interceptors: ['DualConstructAndMethodInterceptor', 'StereotypeConstructInterceptor']
          },
          null,
          2
        )
      );
      const { mod: reorderedMod } = await ws.generateAndImport<{
        createAppContainer: () => {
          paymentProcessor: {
            wrappedByCtorInterceptor: string;
            charge(amount: number): string;
          };
        };
      }>(loadProjectConfig(ws.rootDir));
      const reordered = reorderedMod.createAppContainer();
      expect(reordered.paymentProcessor.wrappedByCtorInterceptor).toBe('dual:custom-opt->stereotype');
      expect(reordered.paymentProcessor.charge(5)).toBe('[custom-opt]raw-seed+custom-opt+stereo:5');
      ws.assertTypechecksCleanly();

      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: modulePath
      })
        .addClasses(
          liveMod.SeedValue,
          liveMod.StereotypeConstructInterceptor,
          liveMod.DualConstructAndMethodInterceptor,
          liveMod.PaymentProcessor,
          liveMod.ZeroMethodValueHolder
        )
        .boot();

      const swProc = deployment.get(liveMod.PaymentProcessor);
      expect(swProc.charge(99)).toBe('[custom-opt]raw-seed+stereo+custom-opt:99');
      expect(swProc.interceptedBadge).toBe('proxy-substituted');
      expect(swProc.initStamp).toBe('setup:raw-seed');
      expect(deployment.get(liveMod.ZeroMethodValueHolder).seed.text).toBe('raw-seed+stereo');
      expect(deployment.get(liveMod.StereotypeConstructInterceptor).seenTargets).toContain(liveMod.PaymentProcessor);
    });
  });

  describe('deployment validation and IDE diagnostics for conflicting @Inject() method decorators', () => {
    it('rejects @Inject() combined with @Produces(), @Disposes(), @Observes(), or @ObservesAsync() with INVALID_DECORATOR (96508) and exact AST span', async () => {
      const cases: ReadonlyArray<{
        readonly label: string;
        readonly source: string;
        readonly expectedSpanText: string;
      }> = [
        {
          label: '@Produces()',
          expectedSpanText: '@Inject()',
          source: `
            import { Inject, Produces, Singleton } from '@sateen/cdi';
            @Singleton()
            export class BadInjectProduces {
              @Inject()
              @Produces()
              public createToken(): string {
                return 'bad';
              }
            }
          `
        },
        {
          label: '@Disposes()',
          expectedSpanText: '@Inject()',
          source: `
            import { Disposes, Inject, Produces, Singleton } from '@sateen/cdi';
            @Singleton()
            export class BadInjectDisposes {
              @Produces()
              public createToken(): string {
                return 'ok';
              }

              @Inject()
              @Disposes()
              public closeToken(_token: string): void {}
            }
          `
        },
        {
          label: '@Observes()',
          expectedSpanText: '@Inject()',
          source: `
            import { Inject, Observes, Singleton } from '@sateen/cdi';
            @Singleton()
            export class BadInjectObserves {
              @Inject()
              @Observes()
              public onEvent(_payload: string): void {}
            }
          `
        },
        {
          label: '@ObservesAsync()',
          expectedSpanText: 'onAsyncEvent',
          source: `
            import { ObservesAsync, Singleton } from '@sateen/cdi';
            @Singleton()
            export class BadJsDocInjectObservesAsync {
              /** @inject */
              @ObservesAsync()
              public async onAsyncEvent(_payload: string): Promise<void> {}
            }
          `
        }
      ];

      for (const testCase of cases) {
        const ws = createWorkspace();
        const filePath = ws.writeFile('src/conflict.ts', testCase.source);

        expect(() => ws.generate()).toThrow(/\[INVALID_DECORATOR\]/);

        const containerTypesPath = path.resolve(import.meta.dirname, '../../packages/cdi/src/index.ts');
        const compilerOptions: ts.CompilerOptions = {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          strict: true,
          skipLibCheck: true,
          baseUrl: ws.rootDir,
          paths: { '@sateen/cdi': [containerTypesPath] }
        };
        const host: ts.LanguageServiceHost = {
          getScriptFileNames: () => [filePath],
          getScriptVersion: () => '1',
          getScriptSnapshot: fileName =>
            fs.existsSync(fileName) ? ts.ScriptSnapshot.fromString(fs.readFileSync(fileName, 'utf8')) : undefined,
          getCurrentDirectory: () => ws.rootDir,
          getCompilationSettings: () => compilerOptions,
          getDefaultLibFileName: options => ts.getDefaultLibFilePath(options),
          fileExists: ts.sys.fileExists,
          readFile: ts.sys.readFile,
          readDirectory: ts.sys.readDirectory,
          directoryExists: ts.sys.directoryExists,
          getDirectories: ts.sys.getDirectories
        };
        const baseService = ts.createLanguageService(host, ts.createDocumentRegistry());
        const decorated = initSateenPlugin({ typescript: ts }).create({
          languageService: baseService,
          languageServiceHost: host,
          project: { getCurrentDirectory: () => ws.rootDir },
          config: {}
        } as unknown as ts.server.PluginCreateInfo);
        const diagnostics = decorated.getSemanticDiagnostics(filePath).filter(d => d.source === '@sateen');
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0].code).toBe(CDI_DIAGNOSTIC_CODES.INVALID_DECORATOR);
        expect(diagnostics[0].code).toBe(96508);

        const start = diagnostics[0].start ?? -1;
        const length = diagnostics[0].length ?? 0;
        expect(testCase.source.slice(start, start + length)).toBe(testCase.expectedSpanText);
      }

      // Verify TestDeployment also rejects conflicting @Inject() + @Produces() with INVALID_DECORATOR
      const wsSw = createWorkspace();
      const swPath = wsSw.writeFile(
        'src/sw-conflict.ts',
        `
        import { Inject, Produces, Singleton } from '@sateen/cdi';
        @Singleton()
        export class SwConflictHost {
          @Inject()
          @Produces()
          public buildVal(): number {
            return 1;
          }
        }
      `
      );
      const swMod = (await import(swPath)) as { SwConflictHost: new () => object };
      await expect(
        TestDeployment.create({ rootDir: wsSw.rootDir, callerFile: swPath }).addClasses(swMod.SwConflictHost).boot()
      ).rejects.toThrow(/\[INVALID_DECORATOR\]/);
    });
  });
});
