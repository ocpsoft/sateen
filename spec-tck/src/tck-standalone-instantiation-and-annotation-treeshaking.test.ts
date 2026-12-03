/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import {
  Alternative,
  ApplicationScoped,
  type AsyncProvider,
  bindInterceptor,
  CdiDeploymentError,
  ContainerRoot,
  Decorator,
  type Delegate,
  Dependent,
  Disposes,
  defineScope,
  defineStereotype,
  type EventEmitter,
  Inject,
  type InjectionPoint,
  type Instance,
  type InvocationContext,
  inject,
  Lazy,
  type MethodInterceptor,
  Named,
  Observes,
  ObservesAsync,
  PostConstruct,
  PreDestroy,
  Primary,
  Priority,
  Produces,
  type Provider,
  Scoped,
  Singleton,
  Specializes,
  Typed,
  UseInterceptor,
  Vetoed,
  withInjectedMembers
} from '@sateen/cdi';
import * as esbuild from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('Standalone Bean Instantiation and Zero-Bloat Annotation Tree-Shaking', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-standalone-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('direct manual instantiation of annotated beans outside the container', () => {
    it('instantiates classes carrying every CDI decorator, erased wrapper type, and member injection form via plain new without a container', async () => {
      interface PaymentPort {
        charge(cents: number): string;
      }

      interface TelemetrySink {
        record(entry: string): void;
      }

      type ChargeCompleted = {
        readonly receipt: string;
      };

      const TenantScoped = defineScope('tenant', { proxy: true });

      @Singleton()
      class PlainAuditInterceptor implements MethodInterceptor<{ tag: string }> {
        public intercept(context: InvocationContext<{ tag: string }>): unknown {
          return `[${context.options.tag}]${String(context.proceed())}`;
        }
      }

      const Audited = bindInterceptor(PlainAuditInterceptor, { tag: 'default' });
      const DomainService = defineStereotype({
        scope: 'singleton',
        priority: 25,
        named: true,
        interceptors: [PlainAuditInterceptor]
      });

      @Singleton()
      @Named('base')
      class BasePaymentGateway implements PaymentPort {
        public charge(cents: number): string {
          return `base:${cents}`;
        }
      }

      @Specializes()
      @Primary()
      @Alternative()
      @Priority(100)
      @Typed<PaymentPort>()
      @ContainerRoot('BillingSlice')
      class DirectStripeGateway extends BasePaymentGateway {
        public constructor(
          private readonly apiKey: Named<string, 'stripeKey'>,
          private readonly feeCents: Provider<number>,
          private readonly formatter: AsyncProvider<(raw: string) => string>
        ) {
          super();
        }

        public override charge(cents: number): string {
          return `${this.apiKey}:${cents + this.feeCents()}`;
        }

        public async chargeFormatted(cents: number): Promise<string> {
          const fmt = await this.formatter();
          return fmt(this.charge(cents));
        }
      }

      @Decorator()
      @Priority(50)
      class ReceiptPrefixDecorator implements PaymentPort {
        public constructor(private readonly delegate: Delegate<PaymentPort>) {}

        public charge(cents: number): string {
          return `decorated(${this.delegate.charge(cents)})`;
        }
      }

      @TenantScoped()
      class TenantLedgerContext {
        public constructor(public readonly tenantId: string) {}
      }

      @ApplicationScoped()
      @DomainService()
      @UseInterceptor(PlainAuditInterceptor, { tag: 'cls' })
      class DirectCheckoutProcessor {
        @Inject()
        public manualSink?: TelemetrySink;

        private readonly optionalSink = inject<TelemetrySink | undefined>({ optional: true });
        public readonly lifecycleLog: string[] = [];

        public constructor(
          private readonly gateway: PaymentPort,
          private readonly tenant: TenantLedgerContext,
          private readonly events: EventEmitter<ChargeCompleted>,
          private readonly gateways: Instance<PaymentPort>,
          private readonly point: InjectionPoint
        ) {}

        @PostConstruct()
        public onInit(): void {
          this.lifecycleLog.push('init');
        }

        @PreDestroy()
        public onDestroy(): void {
          this.lifecycleLog.push('destroy');
        }

        @Observes()
        public onSyncCharge(event: ChargeCompleted): void {
          this.lifecycleLog.push(`sync:${event.receipt}`);
        }

        @ObservesAsync({ reception: 'IF_EXISTS' })
        public async onAsyncCharge(event: ChargeCompleted): Promise<void> {
          this.lifecycleLog.push(`async:${event.receipt}`);
        }

        @Audited({ tag: 'method' })
        public executeCheckout(cents: number): string {
          const receipt = `${this.tenant.tenantId}|${this.point.beanClassName}|${this.gateways.isResolvable()}|${this.gateway.charge(cents)}`;
          this.optionalSink?.record(receipt);
          this.manualSink?.record(receipt);
          this.events.fire({ receipt });
          return receipt;
        }
      }

      @Dependent()
      @Scoped('worker')
      @Lazy()
      @Vetoed()
      class StandaloneFactoryModule {
        @Produces()
        public readonly staticRegion = 'us-east';

        @Produces()
        public get defaultTimeoutMs(): number {
          return 2500;
        }

        @Produces()
        public createBuffer(size: number): Uint8Array {
          return new Uint8Array(size);
        }

        @Disposes()
        public releaseBuffer(buffer: Uint8Array): number {
          return buffer.byteLength;
        }
      }

      class RequiredInjectBean {
        private readonly gateway: PaymentPort = inject();
        public pay(cents: number): string {
          return this.gateway.charge(cents);
        }
      }

      // 1. Even @Singleton() and @TenantScoped({ proxy: true }) classes instantiate as distinct plain objects via `new`
      const gwA = new DirectStripeGateway(
        'sk_live',
        () => 5,
        async () => raw => `<${raw}>`
      );
      const gwB = new DirectStripeGateway(
        'sk_test',
        () => 0,
        async () => raw => raw
      );
      expect(gwA).not.toBe(gwB);
      expect(gwA).toBeInstanceOf(DirectStripeGateway);
      expect(gwA).toBeInstanceOf(BasePaymentGateway);
      expect(gwA.charge(100)).toBe('sk_live:105');
      expect(await gwA.chargeFormatted(100)).toBe('<sk_live:105>');

      // 2. @Decorator() wraps a plain target without breaking instanceof
      const decoratedGw = new ReceiptPrefixDecorator(gwA);
      expect(decoratedGw).toBeInstanceOf(ReceiptPrefixDecorator);
      expect(decoratedGw.charge(100)).toBe('decorated(sk_live:105)');

      // 3. Normal-scoped ({ proxy: true }) class works directly via `new` without SCOPE_NOT_ACTIVE errors
      const tenant = new TenantLedgerContext('tenant-42');
      expect(tenant).toBeInstanceOf(TenantLedgerContext);
      expect(tenant.tenantId).toBe('tenant-42');

      // 4. Interceptors, @Inject(), optional inject({ optional: true }), lifecycle, and observer methods work directly
      const firedEvents: string[] = [];
      const manualTelemetry: string[] = [];
      const plainInstanceStub: Instance<PaymentPort> = {
        get: () => decoratedGw,
        getAsync: async () => decoratedGw,
        isUnsatisfied: () => false,
        isAmbiguous: () => false,
        isResolvable: () => true,
        select: (() => plainInstanceStub) as Instance<PaymentPort>['select'],
        toArray: () => [decoratedGw],
        toArrayAsync: async () => [decoratedGw],
        destroy: async () => {},
        [Symbol.iterator]: () => [decoratedGw][Symbol.iterator](),
        [Symbol.asyncIterator]: () =>
          (async function* () {
            yield decoratedGw;
          })()
      };
      const plainEventStub: EventEmitter<ChargeCompleted> = {
        fire: ev => {
          firedEvents.push(ev.receipt);
        },
        fireAsync: async ev => {
          firedEvents.push(ev.receipt);
        },
        select: (() => plainEventStub) as EventEmitter<ChargeCompleted>['select']
      };
      const processor = new DirectCheckoutProcessor(decoratedGw, tenant, plainEventStub, plainInstanceStub, {
        beanClassName: 'ManualCaller',
        memberName: 'processor',
        memberKind: 'constructor',
        declaredType: 'DirectCheckoutProcessor',
        optional: false
      });
      processor.manualSink = {
        record: entry => {
          manualTelemetry.push(entry);
        }
      };

      // @UseInterceptor / @Audited do NOT mutate prototype methods outside the container
      const receipt = processor.executeCheckout(200);
      expect(receipt).toBe('tenant-42|ManualCaller|true|decorated(sk_live:205)');
      expect(firedEvents).toEqual([receipt]);
      expect(manualTelemetry).toEqual([receipt]);

      processor.onInit();
      processor.onSyncCharge({ receipt: 'r1' });
      await processor.onAsyncCharge({ receipt: 'r2' });
      processor.onDestroy();
      expect(processor.lifecycleLog).toEqual(['init', 'sync:r1', 'async:r2', 'destroy']);

      // 5. @Produces / @Disposes / @Lazy / @Vetoed classes work as plain objects
      const mod = new StandaloneFactoryModule();
      expect(mod.staticRegion).toBe('us-east');
      expect(mod.defaultTimeoutMs).toBe(2500);
      const buf = mod.createBuffer(8);
      expect(mod.releaseBuffer(buf)).toBe(8);

      // 6. Plain interceptor bean is directly callable in unit tests
      const interceptor = new PlainAuditInterceptor();
      expect(
        interceptor.intercept({
          className: 'Demo',
          methodName: 'run',
          target: {},
          args: [],
          options: { tag: 'unit' },
          proceed: () => 'ok'
        })
      ).toBe('[unit]ok');

      class ExplicitRequiredInjectBean {
        private readonly gateway = inject<PaymentPort>({ optional: false });
        public pay(cents: number): string {
          return this.gateway.charge(cents);
        }
      }

      // 7. Required inject() fails fast when bare `new` omits dependencies, and succeeds via withInjectedMembers
      expect(() => new RequiredInjectBean()).toThrow(CdiDeploymentError);
      expect(() => new ExplicitRequiredInjectBean()).toThrow(CdiDeploymentError);
      const wiredRequired = withInjectedMembers([decoratedGw], () => new RequiredInjectBean());
      expect(wiredRequired.pay(50)).toBe('decorated(sk_live:55)');
    });
  });

  describe('bundle tree-shaking and zero container runtime leakage for standalone consumers', () => {
    it('emits zero @sateen/cdi runtime bytes when bundling beans annotated with erased types and JSDoc tags', async () => {
      const ws = createWorkspace();
      const containerDistIndex = path.resolve(import.meta.dirname, '../../packages/cdi/dist/index.js');
      ws.writeFile(
        'package.json',
        JSON.stringify({ name: 'pure-types-standalone', type: 'module', sideEffects: false })
      );

      ws.writeFile(
        'src/domain.ts',
        `
        import type {
          AsyncProvider,
          CdiExternals,
          Delegate,
          EventEmitter,
          InjectionPoint,
          Instance,
          InvocationContext,
          MethodInterceptor,
          Named,
          Provider
        } from '@sateen/cdi';

        export interface DomainExternals extends CdiExternals {
          readonly prefix: Named<string, 'prefix'>;
        }

        export interface FormatterPort {
          format(text: string): string;
        }

        /** @singleton */
        /** @primary */
        /** @named upper */
        /** @containerRoot TextSlice */
        export class UpperFormatter implements FormatterPort {
          public constructor(
            private readonly prefix: Named<string, 'prefix'> = 'STD',
            private readonly suffix: Provider<string> = () => '!'
          ) {}

          /** @postConstruct */
          public warmup(): void {}

          public format(text: string): string {
            return \`[\${this.prefix}] \${text.toUpperCase()}\${this.suffix()}\`;
          }
        }

        /** @decorator */
        /** @priority 10 */
        export class TrimmingFormatterDecorator implements FormatterPort {
          public constructor(private readonly inner: Delegate<FormatterPort>) {}

          public format(text: string): string {
            return this.inner.format(text.trim());
          }
        }

        export type UnusedProtocolCheck = {
          readonly asyncPort: AsyncProvider<FormatterPort>;
          readonly events: EventEmitter<string>;
          readonly lookup: Instance<FormatterPort>;
          readonly ip: InjectionPoint;
          readonly interceptor: MethodInterceptor;
          readonly ctx: InvocationContext;
        };
      `
      );

      const entryPath = ws.writeFile(
        'src/standalone-entry.ts',
        `
        import { TrimmingFormatterDecorator, UpperFormatter } from './domain';

        export function runStandalone(): string {
          const formatter = new TrimmingFormatterDecorator(new UpperFormatter('DIRECT', () => '?'));
          return formatter.format('  hello world  ');
        }
      `
      );

      const bundle = await esbuild.build({
        entryPoints: [entryPath],
        bundle: true,
        format: 'esm',
        target: 'es2022',
        treeShaking: true,
        write: false,
        alias: {
          '@sateen/cdi': containerDistIndex
        }
      });

      const js = bundle.outputFiles[0]?.text ?? '';
      expect(js).not.toContain('WeakMap');
      expect(js).not.toContain('Symbol.metadata');
      expect(js).not.toContain('CdiDeploymentError');
      expect(js).not.toContain('DefaultContainerScope');
      expect(js).not.toContain('LexicalScopeStorage');
      expect(js).not.toContain('DefaultInjectionContextCoordinator');

      const outBundlePath = ws.writeFile('dist/standalone.mjs', js);
      const loaded = (await import(outBundlePath)) as { runStandalone: () => string };
      expect(loaded.runStandalone()).toBe('[DIRECT] HELLO WORLD?');
    });

    it('eliminates @sateen/cdi completely when importing plain exports alongside unused runtime-decorated sibling modules', async () => {
      const ws = createWorkspace();
      const containerDistIndex = path.resolve(import.meta.dirname, '../../packages/cdi/dist/index.js');
      ws.writeFile('package.json', JSON.stringify({ name: 'barrel-treeshake', type: 'module', sideEffects: false }));

      ws.writeFile(
        'src/heavy-cdi-bean.ts',
        `
        import { ContainerRoot, Named, PostConstruct, Singleton } from '@sateen/cdi';

        @Singleton()
        @Named('heavy')
        @ContainerRoot('HeavySlice')
        export class UnusedCdiBean {
          @PostConstruct()
          public init(): void {}

          public compute(): string {
            return 'UNUSED_HEAVY_CDI_BEAN_MARKER';
          }
        }
      `
      );

      ws.writeFile(
        'src/plain-model.ts',
        `
        import { definePluginContract, Singleton, type Named } from '@sateen/cdi';

        // Unused decorator import in module with sideEffects: false
        void (false && Singleton);

        export interface StandaloneExtension {
          readonly id: string;
        }

        export const StandaloneExtensionContract = definePluginContract<StandaloneExtension>('StandaloneExtension');

        export class PlainInvoiceModel {
          public constructor(public readonly currency: Named<string, 'currency'>) {}
        }
      `
      );

      ws.writeFile(
        'src/index.ts',
        `
        export { UnusedCdiBean } from './heavy-cdi-bean';
        export { PlainInvoiceModel, StandaloneExtensionContract } from './plain-model';
      `
      );

      const entryPath = ws.writeFile(
        'src/consumer.ts',
        `
        import { PlainInvoiceModel, StandaloneExtensionContract } from './index';

        export const sampleCurrency = \`\${StandaloneExtensionContract.typeName}:\${new PlainInvoiceModel('USD').currency}\`;
      `
      );

      const bundle = await esbuild.build({
        entryPoints: [entryPath],
        bundle: true,
        format: 'esm',
        target: 'es2022',
        treeShaking: true,
        write: false,
        alias: {
          '@sateen/cdi': containerDistIndex
        }
      });

      const js = bundle.outputFiles[0]?.text ?? '';
      expect(js).not.toContain('UNUSED_HEAVY_CDI_BEAN_MARKER');
      expect(js).not.toContain('WeakMap');
      expect(js).not.toContain('ensureMetadataSymbol');
      expect(js).not.toContain('CdiDeploymentError');
      expect(js).not.toContain('DefaultContainerScope');
      expect(js).not.toContain('LexicalScopeStorage');
      expect(js).not.toContain('DefaultInjectionContextCoordinator');
    });

    it('tree-shakes all container runtime internals and metadata-reader code when runtime-decorated beans are manually instantiated outside the container', async () => {
      const ws = createWorkspace();
      const containerDistIndex = path.resolve(import.meta.dirname, '../../packages/cdi/dist/index.js');
      ws.writeFile(
        'package.json',
        JSON.stringify({ name: 'decorated-standalone', type: 'module', sideEffects: false })
      );

      ws.writeFile(
        'src/annotated-beans.ts',
        `
        import {
          Alternative,
          Decorator,
          type Delegate,
          Disposes,
          Inject,
          Lazy,
          Observes,
          PostConstruct,
          PreDestroy,
          Primary,
          Priority,
          Produces,
          type Provider,
          Singleton
        } from '@sateen/cdi';

        export interface PriceCalculator {
          calculate(cents: number): number;
        }

        @Singleton()
        @Primary()
        @Alternative()
        @Priority(20)
        @Lazy()
        export class StandardPriceCalculator implements PriceCalculator {
          @Inject()
          public bonusDiscount = 0;

          public constructor(private readonly taxCents: Provider<number> = () => 15) {}

          @PostConstruct()
          public init(): void {}

          @PreDestroy()
          public close(): void {}

          @Observes()
          public onPriceReset(_reset: boolean): void {}

          @Produces()
          public defaultCurrency(): string {
            return 'USD';
          }

          @Disposes()
          public disposeCurrency(_currency: string): void {}

          public calculate(cents: number): number {
            return cents + this.taxCents() - this.bonusDiscount;
          }
        }

        @Decorator()
        @Priority(10)
        export class FloorZeroPriceDecorator implements PriceCalculator {
          public constructor(private readonly inner: Delegate<PriceCalculator>) {}

          public calculate(cents: number): number {
            return Math.max(0, this.inner.calculate(cents));
          }
        }
      `
      );

      const entryPath = ws.writeFile(
        'src/direct-consumer.ts',
        `
        import { FloorZeroPriceDecorator, StandardPriceCalculator } from './annotated-beans';

        export function computeStandalonePrice(cents: number): number {
          const base = new StandardPriceCalculator(() => 25);
          base.bonusDiscount = 10;
          const wrapped = new FloorZeroPriceDecorator(base);
          return wrapped.calculate(cents);
        }
      `
      );

      const bundle = await esbuild.build({
        entryPoints: [entryPath],
        bundle: true,
        format: 'esm',
        target: 'es2022',
        treeShaking: true,
        write: false,
        alias: {
          '@sateen/cdi': containerDistIndex
        }
      });

      const js = bundle.outputFiles[0]?.text ?? '';

      // Zero container scope, event bus, lifecycle tracker, plugin registry, Instance<T>, proxy, injection coordinator, or metadata reader internals
      expect(js).not.toContain('DefaultContainerScope');
      expect(js).not.toContain('createContainerScope');
      expect(js).not.toContain('HierarchicalScopedEventBus');
      expect(js).not.toContain('ScopedDependentLifecycleTracker');
      expect(js).not.toContain('ScopedPluginRegistry');
      expect(js).not.toContain('resolveMultiBinding');
      expect(js).not.toContain('RuntimeCdiInstance');
      expect(js).not.toContain('createCdiInstance');
      expect(js).not.toContain('LexicalScopeStorage');
      expect(js).not.toContain('createDefaultAmbientScopeStorage');
      expect(js).not.toContain('createNormalScopeProxy');
      expect(js).not.toContain('DefaultInjectionContextCoordinator');
      expect(js).not.toContain('withInjectionContext');
      expect(js).not.toContain('toPublicMetadata');
      expect(js).not.toContain('ensureMetadataSymbol');
      expect(js).not.toContain('CdiDeploymentError');
      expect(js).not.toContain('CdiSecurityError');

      // Verify single-@Singleton() standalone bean (< 1.5 KB minified under native Stage 3 ESNext) and 12-decorator ES2022 bundle (< 4.5 KB including esbuild's Stage 3 lowering helper)
      const singleBeanEntry = ws.writeFile(
        'src/single-singleton-entry.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class MinimalAnnotatedBean {
          public ping(): string { return 'pong'; }
        }
        export const runMinimal = (): string => new MinimalAnnotatedBean().ping();
      `
      );
      const singleBeanBundle = await esbuild.build({
        entryPoints: [singleBeanEntry],
        bundle: true,
        format: 'esm',
        target: 'esnext',
        treeShaking: true,
        write: false,
        alias: {
          '@sateen/cdi': containerDistIndex
        }
      });
      const minifiedSingleBean = await esbuild.transform(singleBeanBundle.outputFiles[0]?.text ?? '', {
        minify: true,
        loader: 'js'
      });
      expect(Buffer.byteLength(minifiedSingleBean.code, 'utf8')).toBeLessThan(1500);

      const esnextKitchenSinkBundle = await esbuild.build({
        entryPoints: [entryPath],
        bundle: true,
        format: 'esm',
        target: 'esnext',
        treeShaking: true,
        write: false,
        alias: {
          '@sateen/cdi': containerDistIndex
        }
      });
      const minifiedKitchenSink = await esbuild.transform(esnextKitchenSinkBundle.outputFiles[0]?.text ?? '', {
        minify: true,
        loader: 'js'
      });
      expect(Buffer.byteLength(minifiedKitchenSink.code, 'utf8')).toBeLessThan(3000);

      const outBundlePath = ws.writeFile('dist/direct-consumer.mjs', js);
      const loaded = (await import(outBundlePath)) as { computeStandalonePrice: (cents: number) => number };
      expect(loaded.computeStandalonePrice(100)).toBe(115);
      expect(loaded.computeStandalonePrice(-50)).toBe(0);
    });
  });
});
