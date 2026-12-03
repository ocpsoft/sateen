/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  CdiDeploymentError,
  canonicalizeQualifier,
  defineContract,
  defineQualifier,
  getBeanMetadata,
  MapKey,
  Produces,
  Profile,
  Qualifier,
  Singleton
} from '@sateen/cdi';
import {
  type CdiExtension,
  deserializeParsedSourceFile,
  generateSpiManifest,
  IncrementalContainerCompiler,
  loadProjectConfig,
  serializeParsedSourceFile,
  TsAstSourceParser,
  WorkspaceFileScanner
} from '@sateen/cdi/codegen';
import { CDI_DIAGNOSTIC_CODES, SateenLanguageServiceEngine } from '@sateen/cdi/ts-plugin';
import { TestDeployment } from '@sateen/test-harness';
import * as esbuild from 'esbuild';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TckAlphaInterceptor,
  TckAsyncMapOrchestrator,
  TckBetaInterceptor,
  TckCaptiveMapConsumer,
  TckChannelProducerModule,
  TckCollidingStripeChannel,
  TckDefaultEnv,
  TckDefaultGateway,
  TckDevClock,
  TckDuplicateEuAdapter,
  TckEagerLazyMapConsumer,
  TckEnvironmentClock,
  TckEuTierOneAdapter,
  TckEuTierOneChannel,
  TckInterceptedPaymentRunner,
  TckLazyCryptoChannel,
  TckLocalEnvAdapter,
  TckNonProdBanner,
  TckOrderTraceSink,
  TckPaymentChannel,
  TckPrefixChannelDecorator,
  TckProdClock,
  TckRegion,
  TckRequestMapChannel,
  TckStereotypeAltGateway,
  TckStripeChannel,
  TckStructuredQualifierCoordinator,
  TckUnlistedAltGateway,
  TckUsDefaultTierAdapter,
  TckUsTierTwoAdapter,
  TckWireDependentChannel
} from './map-profiles-fixtures';
import { TempCdiWorkspace } from './tck-fixture-helper';

declare module '@sateen/cdi/codegen' {
  interface CdiPluginConfigs {
    readonly auditGate?: {
      readonly enforcePrefix?: string;
    };
  }
}

const CONTAINER_ENTRY_PATH = path.resolve(import.meta.dirname, '../../packages/cdi/src/index.ts');
const BEANS_SCHEMA_PATH = path.resolve(import.meta.dirname, '../../packages/cdi/beans.schema.json');

function createEditorService(rootDir: string, entryFiles: readonly string[]): ts.LanguageService {
  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
    baseUrl: rootDir,
    paths: {
      '@sateen/cdi': [CONTAINER_ENTRY_PATH]
    }
  };
  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => entryFiles.map(rel => path.join(rootDir, rel)),
    getScriptVersion: () => '1',
    getScriptSnapshot: fileName => {
      if (!fs.existsSync(fileName)) {
        return undefined;
      }
      return ts.ScriptSnapshot.fromString(fs.readFileSync(fileName, 'utf8'));
    },
    getCurrentDirectory: () => rootDir,
    getCompilationSettings: () => compilerOptions,
    getDefaultLibFileName: options => ts.getDefaultLibFilePath(options),
    fileExists: filePath => fs.existsSync(filePath),
    readFile: filePath => (fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : undefined),
    readDirectory: ts.sys.readDirectory
  };
  const baseService = ts.createLanguageService(host, ts.createDocumentRegistry());
  const engine = new SateenLanguageServiceEngine(ts, rootDir, {});
  return engine.decorateLanguageService(baseService);
}

describe('Keyed Map Multi-Bindings, Structured Qualifiers, beans.json Descriptors, and Profiles', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-map-profiles-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('keyed multi-bindings (@MapKey and ReadonlyMap)', () => {
    it('wires eager, Provider<V>, and @Lazy() AsyncProvider<V> ReadonlyMap bindings across classes, @Produces, JSDoc, services, extensions, and TestDeployment', async () => {
      expect(() => MapKey(Number.NaN)).toThrow(CdiDeploymentError);

      await using deployment = await TestDeployment.create()
        .addClasses(
          TckPaymentChannel,
          TckStripeChannel,
          TckWireDependentChannel,
          TckLazyCryptoChannel,
          TckChannelProducerModule,
          TckPrefixChannelDecorator,
          TckAsyncMapOrchestrator
        )
        .boot();

      const orchestrator = deployment.get(TckAsyncMapOrchestrator);
      expect([...orchestrator.syncChannels.keys()].sort()).toEqual(['ach', 'stripe', 'wire']);
      expect(orchestrator.syncChannels.get('stripe')?.().charge(50)).toBe('[dec]stripe:50');
      expect(orchestrator.syncChannels.get('ach')?.().charge(25)).toBe('[dec]ach:25');
      expect(orchestrator.syncChannels.get('wire')?.().charge(10)).toBe(
        '[dec]wire@TckAsyncMapOrchestrator.syncChannels:10'
      );

      expect([...orchestrator.lazyChannels.keys()].sort()).toEqual(['ach', 'crypto', 'stripe', 'wire']);
      const crypto = await orchestrator.lazyChannels.get('crypto')?.();
      expect(crypto?.charge(99)).toBe('[dec]crypto:99');

      expect(orchestrator.responders.get(200)?.format('ready')).toBe('200:ready');
      expect(orchestrator.responders.get(-1)?.format('fallback')).toBe('-1:fallback');
      expect(orchestrator.toggles.get(true)?.().evaluate()).toBe('on');
      expect(orchestrator.toggles.get(false)?.().evaluate()).toBe('off');

      await deployment.dispose();
      const producerHost = deployment.graph.beans.size;
      expect(producerHost).toBeGreaterThan(0);

      const ws = createWorkspace();
      ws.writeFile(
        'src/channels.ts',
        `
        import {
          type AsyncProvider,
          ContainerRoot,
          Decorator,
          type Delegate,
          Dependent,
          Disposes,
          Inject,
          type InjectionPoint,
          Lazy,
          MapKey,
          Priority,
          Produces,
          type Provider,
          Singleton,
          inject
        } from '@sateen/cdi';

        export interface PaymentChannel {
          readonly code: string;
          charge(cents: number): string;
        }

        export interface StatusResponder {
          format(msg: string): string;
        }

        export interface FeatureToggle {
          evaluate(): string;
        }

        export type AsyncChannelRegistry = ReadonlyMap<string, AsyncProvider<PaymentChannel>>;

        @Singleton()
        @MapKey('stripe')
        export class StripeChannel implements PaymentChannel {
          public readonly code = 'stripe';
          public charge(cents: number): string {
            return \`stripe:\${cents}\`;
          }
        }

        /**
         * @singleton
         * @mapKey "paypal"
         */
        export class PaypalJsDocChannel implements PaymentChannel {
          public readonly code = 'paypal';
          public charge(cents: number): string {
            return \`paypal:\${cents}\`;
          }
        }

        @Dependent()
        @MapKey('wire')
        export class WireChannel implements PaymentChannel {
          public readonly code: string;
          public constructor(ip: InjectionPoint) {
            this.code = \`wire@\${ip.beanClassName}.\${ip.memberName}\`;
          }
          public charge(cents: number): string {
            return \`\${this.code}:\${cents}\`;
          }
        }

        export class UnkeyedVendorChannel implements PaymentChannel {
          public readonly code = 'vendor';
          public charge(cents: number): string {
            return \`vendor:\${cents}\`;
          }
        }

        export class ExtensionKeyedChannel implements PaymentChannel {
          public readonly code = 'ext';
          public charge(cents: number): string {
            return \`ext:\${cents}\`;
          }
        }

        @Singleton()
        export class ChannelFactoryModule {
          public readonly closed: string[] = [];

          @Produces()
          @Singleton()
          @MapKey('ach')
          public createAch(responders: ReadonlyMap<number, StatusResponder>): PaymentChannel {
            const tag = responders.get(200)?.format('init') ?? 'none';
            return {
              code: \`ach(\${tag})\`,
              charge(cents: number): string {
                return \`ach:\${cents}\`;
              }
            };
          }

          @Disposes()
          public disposeAch(channel: PaymentChannel, toggles: ReadonlyMap<boolean, FeatureToggle>): void {
            this.closed.push(\`\${channel.code}:\${toggles.get(true)?.evaluate() ?? 'off'}\`);
          }

          /**
           * @produces
           * @mapKey 200
           */
          public readonly okStatus: StatusResponder = {
            format(msg: string): string {
              return \`200:\${msg}\`;
            }
          };

          /**
           * @produces
           * @mapKey -1
           */
          public readonly errStatus: StatusResponder = {
            format(msg: string): string {
              return \`-1:\${msg}\`;
            }
          };

          /**
           * @produces
           * @mapKey true
           */
          public readonly activeFlag: FeatureToggle = {
            evaluate(): string {
              return 'enabled';
            }
          };

          /**
           * @produces
           * @mapKey false
           */
          public readonly inactiveFlag: FeatureToggle = {
            evaluate(): string {
              return 'disabled';
            }
          };
        }

        @Decorator()
        @Priority(5)
        export class AuditChannelDecorator implements PaymentChannel {
          public constructor(private readonly inner: Delegate<PaymentChannel>) {}
          public get code(): string {
            return this.inner.code;
          }
          public charge(cents: number): string {
            return \`[audit]\${this.inner.charge(cents)}\`;
          }
        }

        @ContainerRoot('BillingSlice')
        @Singleton()
        export class CheckoutRouter {
          @Inject()
          public readonly statusMap!: Map<number, StatusResponder>;

          public readonly toggleProviders = inject<ReadonlyMap<boolean, Provider<FeatureToggle>>>();

          public constructor(
            public readonly syncProviders: ReadonlyMap<string, Provider<PaymentChannel>>,
            public readonly asyncChannels: AsyncChannelRegistry
          ) {}
        }
      `
      );

      ws.writeFile(
        'src/lazy-crypto.ts',
        `
        import { Lazy, MapKey, Singleton } from '@sateen/cdi';
        import type { PaymentChannel } from './channels';

        @Lazy()
        @Singleton()
        @MapKey('crypto')
        export class LazyCryptoChannel implements PaymentChannel {
          public static readonly CHUNK_SENTINEL = 'LAZY_CRYPTO_ISOLATED_CHUNK_MARKER';
          public readonly code = 'crypto';
          public charge(cents: number): string {
            return \`\${LazyCryptoChannel.CHUNK_SENTINEL}:\${cents}\`;
          }
        }
      `
      );

      const assignKeyExtension: CdiExtension = {
        name: 'assign-map-key-ext',
        enhancement(ctx) {
          for (const bean of ctx.findBeans(b => b.className === 'ExtensionKeyedChannel')) {
            bean.setScope('singleton');
            bean.setMapKey('ext');
            expect(bean.mapKey).toBe('ext');
          }
        }
      };

      const { result, mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          readonly scope: unknown;
          dispose(): Promise<void>;
        };
        createBillingSliceContainer: () => {
          readonly scope: unknown;
          dispose(): Promise<void>;
        };
        resolveCheckoutRouter: (scope: unknown) => {
          readonly statusMap: Map<number, { format(msg: string): string }>;
          readonly toggleProviders: ReadonlyMap<boolean, () => { evaluate(): string }>;
          readonly syncProviders: ReadonlyMap<string, () => { readonly code: string; charge(cents: number): string }>;
          readonly asyncChannels: ReadonlyMap<
            string,
            () => Promise<{ readonly code: string; charge(cents: number): string }>
          >;
        };
        resolveChannelFactoryModule: (scope: unknown) => { readonly closed: readonly string[] };
      }>({
        services: [
          {
            implementation: 'UnkeyedVendorChannel',
            from: './src/channels',
            provides: ['PaymentChannel'],
            mapKey: 'vendor'
          }
        ],
        extensions: [assignKeyExtension]
      });

      expect(result.code).not.toContain("import { LazyCryptoChannel } from './lazy-crypto'");
      expect(result.code).toContain("await import('./lazy-crypto')");

      ws.assertTypechecksCleanly();

      const container = mod.createAppContainer();
      const router = mod.resolveCheckoutRouter(container.scope);
      expect([...router.syncProviders.keys()].sort()).toEqual(['ach', 'ext', 'paypal', 'stripe', 'vendor', 'wire']);
      expect(router.syncProviders.get('stripe')?.().charge(10)).toBe('[audit]stripe:10');
      expect(router.syncProviders.get('paypal')?.().charge(20)).toBe('[audit]paypal:20');
      expect(router.syncProviders.get('vendor')?.().charge(30)).toBe('[audit]vendor:30');
      expect(router.syncProviders.get('ext')?.().charge(40)).toBe('[audit]ext:40');
      expect(router.syncProviders.get('ach')?.().code).toBe('ach(200:init)');
      expect(router.syncProviders.get('wire')?.().code).toBe('wire@CheckoutRouter.syncProviders');

      const lazyCrypto = await router.asyncChannels.get('crypto')?.();
      expect(lazyCrypto?.charge(77)).toBe('[audit]LAZY_CRYPTO_ISOLATED_CHUNK_MARKER:77');
      expect(router.statusMap.get(-1)?.format('err')).toBe('-1:err');
      expect(router.toggleProviders.get(false)?.().evaluate()).toBe('disabled');

      const factoryMod = mod.resolveChannelFactoryModule(container.scope);
      await container.dispose();
      expect(factoryMod.closed).toEqual(['ach(200:init):enabled']);

      const sliceContainer = mod.createBillingSliceContainer();
      await sliceContainer.dispose();

      // Verify bundler per-key code-splitting with esbuild
      ws.writeFile(
        'src/entry.ts',
        `
        import { createAppContainer, resolveCheckoutRouter } from './cdi-container.gen';
        export async function run() {
          const c = createAppContainer();
          return resolveCheckoutRouter(c.scope);
        }
      `
      );
      const bundleOutDir = path.join(ws.rootDir, 'dist-bundle');
      const buildResult = await esbuild.build({
        entryPoints: [path.join(ws.rootDir, 'src/entry.ts')],
        bundle: true,
        splitting: true,
        format: 'esm',
        platform: 'neutral',
        write: false,
        outdir: bundleOutDir,
        alias: {
          '@sateen/cdi': CONTAINER_ENTRY_PATH
        }
      });

      const entryChunk = buildResult.outputFiles.find(f => f.path.endsWith('entry.js'));
      const dynamicChunks = buildResult.outputFiles.filter(f => !f.path.endsWith('entry.js'));
      expect(entryChunk).toBeDefined();
      expect(entryChunk?.text).not.toContain('LAZY_CRYPTO_ISOLATED_CHUNK_MARKER');
      expect(dynamicChunks.some(chunk => chunk.text.includes('LAZY_CRYPTO_ISOLATED_CHUNK_MARKER'))).toBe(true);

      // Advanced map variants: @Specializes mapKey inheritance, open generic @MapKey, literal-union key,
      // mixed key type filtering, qualified ReadonlyMap, undecorated private interface AsyncProvider map,
      // concrete class map, empty ReadonlyMap, eager decorated @ContainerRoot slice, and @Dependent teardown propagation
      const advMapWs = createWorkspace();
      advMapWs.writeFile(
        'src/advanced-maps.ts',
        `
        import {
          type AsyncProvider,
          ContainerRoot,
          Decorator,
          type Delegate,
          Dependent,
          Lazy,
          MapKey,
          Named,
          PreDestroy,
          Produces,
          Singleton,
          Specializes
        } from '@sateen/cdi';

        export interface DecoratedRoute {
          readonly path: string;
          invoke(): string;
        }

        export interface GenericCodec<ValueType> {
          encode(value: ValueType): string;
        }

        export interface EmptyRegistryPort {
          noop(): void;
        }

        interface PrivateAsyncPlugin {
          runAsync(): Promise<string>;
        }

        @Singleton()
        @MapKey('base-route')
        export class BaseDecoratedRoute implements DecoratedRoute {
          public readonly path = '/base';
          public invoke(): string {
            return 'base';
          }
        }

        @Specializes()
        export class SpecializedDecoratedRoute extends BaseDecoratedRoute {
          public override invoke(): string {
            return 'specialized';
          }
        }

        @Singleton()
        @MapKey(404)
        export class NumericKeyRoute implements DecoratedRoute {
          public readonly path = '/404';
          public invoke(): string {
            return '404';
          }
        }

        @Singleton()
        @Named('eu')
        @MapKey('eu-route')
        export class EuQualifiedRoute implements DecoratedRoute {
          public readonly path = '/eu';
          public invoke(): string {
            return 'eu-only';
          }
        }

        @Decorator()
        export class RouteWrapperDecorator implements DecoratedRoute {
          public constructor(private readonly inner: Delegate<DecoratedRoute>) {}
          public get path(): string {
            return this.inner.path;
          }
          public invoke(): string {
            return \`wrap(\${this.inner.invoke()})\`;
          }
        }

        @Singleton()
        @MapKey('json')
        export class OpenJsonCodec<ValueType> implements GenericCodec<ValueType> {
          public encode(value: ValueType): string {
            return JSON.stringify(value);
          }
        }

        @Lazy()
        @Singleton()
        @MapKey('priv-1')
        export class PrivateAsyncPluginImpl implements PrivateAsyncPlugin {
          public async runAsync(): Promise<string> {
            return 'private-ok';
          }
        }

        @Singleton()
        @MapKey('concrete-a')
        export class ConcreteKeyedWorker {
          public readonly id = 'worker-a';
        }

        @Singleton()
        export class TeardownTracker {
          public readonly destroyed: string[] = [];
        }

        @Dependent()
        @MapKey('tracked-leaf')
        export class TrackedLeafEntry {
          public constructor(private readonly tracker: TeardownTracker) {}
          @PreDestroy()
          public cleanup(): void {
            this.tracker.destroyed.push('leaf-cleaned');
          }
        }

        @Dependent()
        export class OuterDependentMapHolder {
          public constructor(public readonly leaves: ReadonlyMap<string, TrackedLeafEntry>) {}
        }

        @Singleton()
        export class ProducerGetterFieldMapModule {
          @Produces()
          @MapKey('getter-route')
          public get getterRoute(): DecoratedRoute {
            return { path: '/getter', invoke: () => 'from-getter' };
          }

          @Produces()
          @MapKey('field-route')
          public readonly fieldRoute: DecoratedRoute = {
            path: '/field',
            invoke: () => 'from-field'
          };
        }

        @ContainerRoot('RouteSlice')
        @Singleton()
        export class AdvancedMapCoordinator {
          public constructor(
            public readonly eagerDecoratedRoutes: ReadonlyMap<string, DecoratedRoute>,
            public readonly unionKeyRoutes: ReadonlyMap<'base-route' | 'getter-route', () => DecoratedRoute>,
            public readonly numericExactRoutes: ReadonlyMap<404, DecoratedRoute>,
            public readonly euOnlyRoutes: ReadonlyMap<string, Named<DecoratedRoute, 'eu'>>,
            public readonly numberCodecs: ReadonlyMap<string, GenericCodec<number>>,
            public readonly privatePlugins: ReadonlyMap<string, AsyncProvider<PrivateAsyncPlugin>>,
            public readonly concreteWorkers: ReadonlyMap<string, ConcreteKeyedWorker>,
            public readonly emptyMap: ReadonlyMap<string, EmptyRegistryPort>,
            public readonly depHolder: OuterDependentMapHolder
          ) {}
        }
      `
      );

      const { mod: advMod } = await advMapWs.generateAndImport<{
        createRouteSliceContainer: () => { readonly scope: unknown; dispose(): Promise<void> };
        resolveAdvancedMapCoordinator: (scope: unknown) => {
          readonly eagerDecoratedRoutes: ReadonlyMap<string, { invoke(): string }>;
          readonly unionKeyRoutes: ReadonlyMap<string, () => { invoke(): string }>;
          readonly euOnlyRoutes: ReadonlyMap<string, { invoke(): string }>;
          readonly numberCodecs: ReadonlyMap<string, { encode(v: number): string }>;
          readonly privatePlugins: ReadonlyMap<string, () => Promise<{ runAsync(): Promise<string> }>>;
          readonly concreteWorkers: ReadonlyMap<string, { readonly id: string }>;
          readonly emptyMap: ReadonlyMap<string, unknown>;
        };
        resolveTeardownTracker: (scope: unknown) => { readonly destroyed: readonly string[] };
      }>();

      advMapWs.assertTypechecksCleanly();

      const routeSlice = advMod.createRouteSliceContainer();
      const advCoord = advMod.resolveAdvancedMapCoordinator(routeSlice.scope);
      expect(advCoord.eagerDecoratedRoutes.has('404')).toBe(false);
      expect(advCoord.eagerDecoratedRoutes.get('base-route')?.invoke()).toBe('wrap(specialized)');
      expect(advCoord.eagerDecoratedRoutes.get('getter-route')?.invoke()).toBe('wrap(from-getter)');
      expect(advCoord.eagerDecoratedRoutes.get('field-route')?.invoke()).toBe('wrap(from-field)');
      expect(advCoord.unionKeyRoutes.get('base-route')?.().invoke()).toBe('wrap(specialized)');
      expect(advCoord.unionKeyRoutes.has('field-route')).toBe(false);
      expect([...advCoord.euOnlyRoutes.keys()]).toEqual(['eu-route']);
      expect(advCoord.numberCodecs.get('json')?.encode(42)).toBe('42');
      const privPlugin = await advCoord.privatePlugins.get('priv-1')?.();
      expect(await privPlugin?.runAsync()).toBe('private-ok');
      expect(advCoord.concreteWorkers.get('concrete-a')?.id).toBe('worker-a');
      expect(advCoord.emptyMap.size).toBe(0);

      const teardownTracker = advMod.resolveTeardownTracker(routeSlice.scope);
      await routeSlice.dispose();
      expect(teardownTracker.destroyed).toEqual(['leaf-cleaned']);

      // Unexported key alias under syntactic mode emits 'as never' safely
      const syntacticKeyWs = createWorkspace();
      syntacticKeyWs.writeFile(
        'src/syntactic-key.ts',
        `
        import { MapKey, Singleton } from '@sateen/cdi';
        type InternalKey = string;
        export interface SimpleItem { readonly name: string; }
        @Singleton()
        @MapKey('k1')
        export class SimpleItemOne implements SimpleItem { public readonly name = 'one'; }
        @Singleton()
        export class SimpleItemReader {
          public constructor(public readonly map: ReadonlyMap<InternalKey, SimpleItem>) {}
        }
      `
      );
      expect(() => syntacticKeyWs.generate({ typeResolution: 'syntactic' })).not.toThrow();
    });

    it('rejects DUPLICATE_MAP_KEY, EAGER_DEPENDENCY_ON_LAZY_BEAN, CAPTIVE_DEPENDENCY, and synchronous map cycles at compile time', () => {
      // Duplicate @MapKey in TestDeployment
      let duplicateErr: CdiDeploymentError | undefined;
      try {
        TestDeployment.create()
          .addClasses(
            TckPaymentChannel,
            TckStripeChannel,
            TckCollidingStripeChannel,
            TckChannelProducerModule,
            TckAsyncMapOrchestrator
          )
          .validate();
      } catch (err) {
        duplicateErr = err as CdiDeploymentError;
      }
      expect(duplicateErr?.code).toBe('DUPLICATE_MAP_KEY');

      // Eager ReadonlyMap<K, V> targeting a @Lazy() bean
      let eagerLazyErr: CdiDeploymentError | undefined;
      try {
        TestDeployment.create()
          .addClasses(TckPaymentChannel, TckStripeChannel, TckLazyCryptoChannel, TckEagerLazyMapConsumer)
          .validate();
      } catch (err) {
        eagerLazyErr = err as CdiDeploymentError;
      }
      expect(eagerLazyErr?.code).toBe('EAGER_DEPENDENCY_ON_LAZY_BEAN');

      // Captive @RequestScoped bean inside eager ReadonlyMap on @Singleton (direct and transitive via @Dependent)
      let captiveErr: CdiDeploymentError | undefined;
      try {
        TestDeployment.create().addClasses(TckPaymentChannel, TckRequestMapChannel, TckCaptiveMapConsumer).validate();
      } catch (err) {
        captiveErr = err as CdiDeploymentError;
      }
      expect(captiveErr?.code).toBe('CAPTIVE_DEPENDENCY');

      const transitiveCaptiveWs = createWorkspace();
      transitiveCaptiveWs.writeFile(
        'src/transitive-captive.ts',
        `
        import { Dependent, MapKey, RequestScoped, Singleton } from '@sateen/cdi';
        export interface ReqPort { readonly id: string; }
        @RequestScoped()
        @MapKey('r1')
        export class ReqScopedEntry implements ReqPort { public readonly id = 'r1'; }
        @Dependent()
        export class DependentMapRelay {
          public constructor(public readonly entries: ReadonlyMap<string, ReqPort>) {}
        }
        @Singleton()
        export class RootSingletonConsumer {
          public constructor(public readonly relay: DependentMapRelay) {}
        }
      `
      );
      expect(() => transitiveCaptiveWs.generate()).toThrow(/CAPTIVE_DEPENDENCY/);

      // Editor diagnostic code 96518 for DUPLICATE_MAP_KEY + synchronous map cycle check
      const ws = createWorkspace();
      ws.writeFile(
        'src/dup-map.ts',
        `
        import { MapKey, Singleton } from '@sateen/cdi';

        export interface RouteHandler {
          handle(): string;
        }

        @Singleton()
        @MapKey('/orders')
        export class OrdersPrimaryHandler implements RouteHandler {
          public handle(): string {
            return 'v1';
          }
        }

        @Singleton()
        @MapKey('/orders')
        export class OrdersDuplicateHandler implements RouteHandler {
          public handle(): string {
            return 'v2';
          }
        }

        @Singleton()
        export class ApiDispatcher {
          public constructor(public readonly routes: ReadonlyMap<string, RouteHandler>) {}
        }
      `
      );

      const service = createEditorService(ws.rootDir, ['src/dup-map.ts']);
      const diagnostics = service.getSemanticDiagnostics(path.join(ws.rootDir, 'src/dup-map.ts'));
      expect(diagnostics.some(d => d.code === CDI_DIAGNOSTIC_CODES.DUPLICATE_MAP_KEY)).toBe(true);

      const cycleWs = createWorkspace();
      cycleWs.writeFile(
        'src/map-cycle.ts',
        `
        import { MapKey, Singleton } from '@sateen/cdi';

        export interface StepPlugin {
          run(): string;
        }

        @Singleton()
        @MapKey('self')
        export class SelfReferencingPlugin implements StepPlugin {
          public constructor(private readonly registry: MapRegistry) {}
          public run(): string {
            return String(this.registry.steps.size);
          }
        }

        @Singleton()
        export class MapRegistry {
          public constructor(public readonly steps: ReadonlyMap<string, StepPlugin>) {}
        }
      `
      );
      expect(() => cycleWs.generate()).toThrow(/CIRCULAR_DEPENDENCY/);
    });
  });

  describe('structured multi-attribute qualifiers (Qualified, @Qualifier, and defineQualifier)', () => {
    it('canonicalizes attribute records regardless of key order across injection, Instance.select, defineContract, events, SPI manifests, and TestDeployment', async () => {
      expect(canonicalizeQualifier({ tier: 1, region: 'eu', active: true })).toBe(
        canonicalizeQualifier({ active: true, region: 'eu', tier: 1 })
      );
      expect(canonicalizeQualifier('plainName')).toBe('plainName');
      expect(() => Qualifier({})).toThrow(CdiDeploymentError);
      const customEmpty = defineQualifier<Record<string, string>>();
      expect(() => customEmpty({})).toThrow(CdiDeploymentError);

      const meta = getBeanMetadata(TckEuTierOneAdapter);
      expect(meta?.qualifier).toBe(canonicalizeQualifier({ region: 'eu', tier: 1 }));
      expect(getBeanMetadata(TckUsDefaultTierAdapter)?.qualifier).toBe(
        canonicalizeQualifier({ region: 'us', tier: 1 })
      );
      expect(getBeanMetadata(TckLocalEnvAdapter)?.qualifier).toBe(canonicalizeQualifier({ env: 'local' }));
      expect(TckRegion({ region: 'eu' })).toBeTypeOf('function');
      expect(TckDefaultEnv({ env: 'staging' })).toBeTypeOf('function');

      await using deployment = await TestDeployment.create()
        .addClasses(
          TckPaymentChannel,
          TckEuTierOneChannel,
          TckEuTierOneAdapter,
          TckUsTierTwoAdapter,
          TckUsDefaultTierAdapter,
          TckLocalEnvAdapter,
          TckChannelProducerModule,
          TckStructuredQualifierCoordinator
        )
        .boot();

      const coordinator = deployment.get(TckStructuredQualifierCoordinator);
      expect(coordinator.euChannel.code).toBe('eu-1');
      expect(coordinator.usDefaultChannel.code).toBe('us-default-1');
      expect(coordinator.usTierTwo.code).toBe('us-2');
      expect(coordinator.localChannel.code).toBe('env-local');

      expect(coordinator.channelLookup.select({ tier: 2, region: 'us' }).get().code).toBe('us-2');
      expect(deployment.get(TckEuTierOneChannel).code).toBe('eu-1');
      expect(deployment.get(TckPaymentChannel, { tier: 2, region: 'us' }).code).toBe('us-2');
      expect(deployment.getByName<TckPaymentChannel>('TckPaymentChannel', { env: 'local' }).code).toBe('env-local');
      expect(deployment.getAllByName<TckPaymentChannel>('TckPaymentChannel', { region: 'eu', tier: 1 })).toHaveLength(
        1
      );

      coordinator.euEventEmitter.fire({ orderId: 'ORD-77' });
      expect(coordinator.observedEuOrders).toEqual(['ORD-77:200:settled']);

      // Duplicate structured qualifier with reordered keys fails with DUPLICATE_QUALIFIER
      let dupQualErr: CdiDeploymentError | undefined;
      try {
        TestDeployment.create().addClasses(TckPaymentChannel, TckEuTierOneAdapter, TckDuplicateEuAdapter).validate();
      } catch (err) {
        dupQualErr = err as CdiDeploymentError;
      }
      expect(dupQualErr?.code).toBe('DUPLICATE_QUALIFIER');

      // Codegen + TypeChecker alias fallback + SPI serialization for defineQualifier & @MapKey
      @Singleton()
      @MapKey('meta-key')
      @Profile('dev')
      class RuntimeMetadataProbe {
        @Produces()
        @MapKey('prod-key')
        @Profile('staging')
        public createValue(): string {
          return 'v';
        }
      }
      const probeMeta = getBeanMetadata(RuntimeMetadataProbe);
      expect(probeMeta?.mapKey).toBe('meta-key');
      expect(probeMeta?.profiles).toEqual(['dev']);
      expect(probeMeta?.producerMembers[0]?.mapKey).toBe('prod-key');
      expect(probeMeta?.producerMembers[0]?.profiles).toEqual(['staging']);

      const parser = new TsAstSourceParser();
      expect(() =>
        parser.parseFile(
          '/virtual/bad-qual.ts',
          `import { Qualifier } from '@sateen/cdi'; @Qualifier() export class BadEmptyQualifierBean {}`
        )
      ).toThrow(CdiDeploymentError);

      const parsedQualifierSource = parser.parseFile(
        '/virtual/qual.ts',
        `
        import { MapKey, Produces, Profile, Qualifier, type Qualified, Singleton, defineQualifier } from '@sateen/cdi';
        type DynamicRegion = 'eu';
        export const TierQual = defineQualifier<{ region: string; tier?: number }>({ tier: 1 });
        export const BareQual = defineQualifier<{ region: string }>();
        /**
         * @singleton
         * @qualifier {"region":"eu","tier":1}
         * @profile dev, !prod
         */
        @Profile('dev', '')
        @MapKey('eu')
        export class SampleQualBean {
          @((() => (t: unknown) => t)())
          public readonly computedDecoratedField = 1;

          @Produces()
          @Qualifier({ region: 'us', skipped: () => 'x' })
          @Profile('dev')
          public get usValue(): string {
            return 'us';
          }

          @Produces()
          @Profile('staging')
          public readonly stagingValue: string = 'stg';

          public constructor(
            public readonly nonLiteralProp: Qualified<string, { region: DynamicRegion }>,
            public readonly methodSigSpec: Qualified<string, { compute(): void }>,
            public readonly nonPrimLit: Qualified<string, { big: 10n }>,
            public readonly emptySpec: Qualified<string, {}>
          ) {}
        }
        @Profile
        @MapKey()
        export class EmptyMapKeyFallbackBean {}
      `
      );
      const rawSerialized = JSON.parse(JSON.stringify(serializeParsedSourceFile(parsedQualifierSource)));
      const roundTripped = deserializeParsedSourceFile(rawSerialized);
      expect(roundTripped.boundQualifierFactories.has('TierQual')).toBe(true);
      expect(roundTripped.boundQualifierFactories.has('BareQual')).toBe(true);
      expect(roundTripped.classes[0]?.mapKey).toBe('eu');
      expect(roundTripped.classes[0]?.profiles).toContain('dev');

      const legacyDeserialized = deserializeParsedSourceFile({
        ...rawSerialized,
        boundQualifierFactories: undefined
      });
      expect(legacyDeserialized.boundQualifierFactories.size).toBe(0);

      const spiWs = createWorkspace();
      spiWs.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/qualified-spi',
          version: '1.0.0',
          exports: { '.': './src/index.ts' }
        })
      );
      spiWs.writeFile(
        'src/index.ts',
        `
        import { MapKey, Singleton, defineQualifier } from '@sateen/cdi';

        export interface MailTransport {
          send(to: string): string;
        }

        export const MailRegion = defineQualifier<{ region: 'eu' | 'us'; priorityTier?: number; active?: boolean }>({
          priorityTier: -1,
          active: true
        });

        @Singleton()
        @MapKey('eu-ses')
        @MailRegion({ region: 'eu' })
        export class EuSesMailTransport implements MailTransport {
          public send(to: string): string {
            return \`eu-ses->\${to}\`;
          }
        }
      `
      );
      const spiResult = generateSpiManifest({ rootDir: spiWs.rootDir });
      expect(spiResult.manifest.qualifierFactories.some(q => q.exportName === 'MailRegion')).toBe(true);

      const appWs = createWorkspace();
      const depDir = path.join(appWs.rootDir, 'node_modules/@acme/qualified-spi');
      fs.mkdirSync(path.join(depDir, 'src'), { recursive: true });
      fs.copyFileSync(path.join(spiWs.rootDir, 'package.json'), path.join(depDir, 'package.json'));
      fs.copyFileSync(path.join(spiWs.rootDir, 'src/index.ts'), path.join(depDir, 'src/index.ts'));
      fs.copyFileSync(spiResult.outputPath, path.join(depDir, 'cdi-spi.json'));

      appWs.writeFile(
        'package.json',
        JSON.stringify({
          name: 'qual-consumer-app',
          dependencies: {
            '@acme/qualified-spi': '1.0.0'
          }
        })
      );
      appWs.writeFile(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            baseUrl: '.',
            paths: {
              '@sateen/cdi': [CONTAINER_ENTRY_PATH],
              '@acme/qualified-spi': ['./node_modules/@acme/qualified-spi/src/index.ts']
            }
          },
          include: ['src']
        })
      );
      appWs.writeFile(
        'src/app.ts',
        `
        import {
          type CdiExternals,
          Disposes,
          Inject,
          Produces,
          type Provider,
          type Qualified,
          Singleton,
          inject
        } from '@sateen/cdi';
        import { MailRegion, type MailTransport } from '@acme/qualified-spi';

        type EuRegionLiteral = 'eu';

        export type EuPrioritySpec = {
          readonly active: true;
          readonly priorityTier: -1;
          readonly region: EuRegionLiteral;
        };

        const deriveKeyType = (): string => 'k';
        export type ComputedKeyType = ReturnType<typeof deriveKeyType>;
        export type SyncFnTransportMap = ReadonlyMap<ComputedKeyType, () => MailTransport>;
        export type AsyncFnTransportMap = ReadonlyMap<string, () => Promise<MailTransport>>;
        export type ProviderTransportMap = ReadonlyMap<string, Provider<MailTransport>>;
        export type EuTransportArray = readonly Qualified<MailTransport, EuPrioritySpec>[];

        export interface AppExternals extends CdiExternals {
          readonly senderDomain: Qualified<string, { readonly slot: 'sender' }>;
        }

        @Singleton()
        export class LocalMailProducers {
          public closed = false;

          /**
           * @produces
           * @singleton
           * @qualifier {"region":"us","priorityTier":2}
           */
          public createUsTransport(
            domain: Qualified<string, { readonly slot: 'sender' }>
          ): MailTransport {
            return {
              send(to: string): string {
                return \`us(\${domain})->\${to}\`;
              }
            };
          }

          @Disposes()
          public closeUs(transport: Qualified<MailTransport, { readonly priorityTier: 2; readonly region: 'us' }>): void {
            void transport;
            this.closed = true;
          }

          @Produces()
          @Singleton()
          @MailRegion({ region: 'us' })
          public createUsDefault(): MailTransport {
            return {
              send(to: string): string {
                return \`us-def->\${to}\`;
              }
            };
          }
        }

        @Singleton()
        export class MailNotificationService {
          @Inject()
          public readonly injectedEuProp!: Qualified<MailTransport, { readonly region: EuRegionLiteral; readonly priorityTier: -1; readonly active: true }>;

          @Inject()
          public readonly syncFnMap!: SyncFnTransportMap;

          @Inject()
          public readonly asyncFnMap!: AsyncFnTransportMap;

          public readonly providerMap = inject<ProviderTransportMap>();

          public readonly injectedEuInit = inject<Qualified<MailTransport, EuPrioritySpec>>();

          public constructor(
            public readonly euMail: Qualified<MailTransport, EuPrioritySpec>,
            public readonly euList: EuTransportArray,
            public readonly usMail: Qualified<MailTransport, { readonly region: 'us'; readonly priorityTier: 2 }>,
            public readonly usDefMail: Qualified<MailTransport, { readonly active: true; readonly priorityTier: -1; readonly region: 'us' }>,
            public readonly keyedTransports: ReadonlyMap<string, MailTransport>
          ) {}
        }

        @Singleton()
        export class DirectMapKeyAliasMemberConsumer {
          @Inject()
          public readonly directKeyAliasMap!: ReadonlyMap<ComputedKeyType, () => MailTransport>;
        }
      `
      );

      const { mod: appMod } = await appWs.generateAndImport<{
        createAppContainer: (ext: { senderDomain: string }) => { readonly scope: unknown; dispose(): Promise<void> };
        resolveMailNotificationService: (scope: unknown) => {
          readonly euMail: { send(to: string): string };
          readonly usMail: { send(to: string): string };
          readonly usDefMail: { send(to: string): string };
          readonly keyedTransports: ReadonlyMap<string, { send(to: string): string }>;
        };
        resolveLocalMailProducers: (scope: unknown) => { readonly closed: boolean };
      }>();

      const appContainer = appMod.createAppContainer({ senderDomain: 'example.org' });
      const svc = appMod.resolveMailNotificationService(appContainer.scope);
      expect(svc.euMail.send('alice')).toBe('eu-ses->alice');
      expect(svc.usMail.send('bob')).toBe('us(example.org)->bob');
      expect(svc.usDefMail.send('carol')).toBe('us-def->carol');
      expect(svc.keyedTransports.get('eu-ses')?.send('dave')).toBe('eu-ses->dave');

      const localProducers = appMod.resolveLocalMailProducers(appContainer.scope);
      await appContainer.dispose();
      expect(localProducers.closed).toBe(true);

      const definedContract = defineContract<{ send(to: string): string }>('MailTransport', {
        qualifier: { region: 'eu', priorityTier: -1, active: true }
      });
      expect(definedContract.name).toBe('MailTransport');

      // Standalone workspace where ONLY a member injection's mapKeyType requires TypeChecker fallback
      const mapKeyCheckerWs = createWorkspace();
      mapKeyCheckerWs.writeFile(
        'src/member-map-key.ts',
        `
        import { Inject, MapKey, Singleton } from '@sateen/cdi';
        const keyFactory = (): string => 'alpha';
        export type DerivedMapKey = ReturnType<typeof keyFactory>;
        export interface PlainPort { run(): string; }
        @Singleton()
        @MapKey('alpha')
        export class PlainAlphaPort implements PlainPort {
          public run(): string { return 'alpha-ok'; }
        }
        @Singleton()
        export class MemberMapKeyOnlyConsumer {
          @Inject()
          public readonly ports!: ReadonlyMap<DerivedMapKey, PlainPort>;
        }
      `
      );
      expect(() => mapKeyCheckerWs.generate()).not.toThrow();

      // ServiceProviderDescriptor with structured qualifier + mapKey across local and external modules
      const svcQualWs = createWorkspace();
      svcQualWs.writeFile(
        'node_modules/ext-sdk-mailer/package.json',
        JSON.stringify({ name: 'ext-sdk-mailer', version: '1.0.0', type: 'module', main: './index.js' })
      );
      svcQualWs.writeFile(
        'node_modules/ext-sdk-mailer/index.d.ts',
        'export declare class SdkMailer { send(to: string): string; }\n'
      );
      svcQualWs.writeFile(
        'node_modules/ext-sdk-mailer/index.js',
        'export class SdkMailer { send(to) { return "sdk->" + to; } }\n'
      );
      svcQualWs.writeFile(
        'src/svc-qual.ts',
        `
        import { type Qualified, Singleton } from '@sateen/cdi';
        export interface MailPort { send(to: string): string; }
        export class LocalRawMailer implements MailPort {
          public send(to: string): string { return \`raw->\${to}\`; }
        }
        @Singleton()
        export class MailConsumer {
          public constructor(
            public readonly localQual: Qualified<MailPort, { readonly provider: 'local' }>,
            public readonly extQual: Qualified<MailPort, { readonly provider: 'sdk' }>,
            public readonly map: ReadonlyMap<string, MailPort>
          ) {}
        }
      `
      );
      const { mod: svcQualMod } = await svcQualWs.generateAndImport<{
        createAppContainer: () => { readonly scope: unknown };
        resolveMailConsumer: (scope: unknown) => {
          readonly localQual: { send(to: string): string };
          readonly extQual: { send(to: string): string };
          readonly map: ReadonlyMap<string, { send(to: string): string }>;
        };
      }>({
        services: [
          {
            implementation: 'LocalRawMailer',
            from: './src/svc-qual',
            provides: ['MailPort'],
            qualifier: { provider: 'local' },
            mapKey: 'local'
          },
          {
            implementation: 'SdkMailer',
            from: 'ext-sdk-mailer',
            provides: ['MailPort'],
            qualifier: { provider: 'sdk' },
            mapKey: 'sdk'
          }
        ]
      });
      const svcConsumer = svcQualMod.resolveMailConsumer(svcQualMod.createAppContainer().scope);
      expect(svcConsumer.localQual.send('x')).toBe('raw->x');
      expect(svcConsumer.extQual.send('y')).toBe('sdk->y');
      expect([...svcConsumer.map.keys()].sort()).toEqual(['local', 'sdk']);
    });
  });

  describe('beans.json descriptors, cross-package bean archives, @Profile, sateen.config.ts, and open CdiPluginConfigs', () => {
    it('validates beans.schema.json, prunes inactive @Profile beans, honors beans.json + sateen.config.ts, and orders alternatives/interceptors/decorators', async () => {
      expect(fs.existsSync(BEANS_SCHEMA_PATH)).toBe(true);
      const schemaJson = JSON.parse(fs.readFileSync(BEANS_SCHEMA_PATH, 'utf8')) as {
        readonly properties: Record<string, unknown>;
      };
      expect(schemaJson.properties.discoveryMode).toBeDefined();
      expect(schemaJson.properties.profiles).toBeDefined();
      expect(schemaJson.properties.alternatives).toBeDefined();
      expect(schemaJson.properties.interceptors).toBeDefined();
      expect(schemaJson.properties.decorators).toBeDefined();
      expect(schemaJson.properties.exclude).toBeDefined();

      expect(() => Profile('')).toThrow(CdiDeploymentError);
      expect(() => Profile()).toThrow(CdiDeploymentError);
      expect(
        new WorkspaceFileScanner().isExcludedSourceFile('/virtual/legacy/old.ts', {
          excludeGlobs: ['**/legacy/**']
        })
      ).toBe(true);

      // TestDeployment .withProfiles(...) prunes inactive profile beans cleanly
      await using devDeployment = await TestDeployment.create()
        .addClasses(TckEnvironmentClock, TckDevClock, TckProdClock, TckNonProdBanner)
        .withProfiles('dev')
        .boot();
      expect(devDeployment.get(TckEnvironmentClock).nowIso()).toBe('2026-01-01T00:00:00.000Z');
      expect(devDeployment.get(TckNonProdBanner).label).toBe('non-production');

      await using prodDeployment = await TestDeployment.create()
        .addClasses(TckEnvironmentClock, TckDevClock, TckProdClock, TckNonProdBanner)
        .withProfiles('prod')
        .boot();
      expect(prodDeployment.get(TckEnvironmentClock).nowIso()).toBe('2026-12-31T23:59:59.000Z');
      expect(() => prodDeployment.get(TckNonProdBanner)).toThrow(CdiDeploymentError);

      // Alternatives stereotype enablement + explicit interceptor ordering in TestDeployment / codegen
      const ws = createWorkspace();
      ws.writeFile(
        'beans.json',
        JSON.stringify({
          $schema: '@sateen/cdi/beans.schema.json',
          discoveryMode: 'smart',
          profiles: ['dev'],
          alternatives: {
            classes: [],
            stereotypes: ['StagingMockStereotype']
          },
          interceptors: ['SecondOrderedInterceptor', 'FirstOrderedInterceptor'],
          decorators: ['OuterReceiptDecorator', 'InnerReceiptDecorator'],
          exclude: ['**/legacy/**', 'src/ignored-*.ts']
        })
      );
      ws.writeFile(
        'sateen.config.ts',
        `
        import { defineConfig } from '@sateen/cdi/codegen';
        export default defineConfig({
          containerPrefix: 'ConfiguredApp',
          plugins: {
            auditGate: {
              enforcePrefix: 'Receipt'
            }
          }
        });
      `
      );
      ws.writeFile(
        'src/legacy/broken-legacy.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class BrokenLegacyBean {
          public constructor(public readonly missing: NonExistentType) {}
        }
      `
      );
      ws.writeFile(
        'src/ignored-helper.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class IgnoredHelperBean {
          public constructor(public readonly missing: AnotherMissingType) {}
        }
      `
      );
      ws.writeFile(
        'src/app.ts',
        `
        import {
          Alternative,
          Decorator,
          type Delegate,
          type InvocationContext,
          type MethodInterceptor,
          Primary,
          Priority,
          Produces,
          Profile,
          Singleton,
          UseInterceptor,
          defineStereotype
        } from '@sateen/cdi';

        export interface ReceiptService {
          issue(orderId: string): string;
        }

        export interface RegionEndpoint {
          readonly url: string;
        }

        export interface GenericEnvelope<ItemType> {
          wrap(item: ItemType): string;
        }

        export const StagingMockStereotype = defineStereotype({
          scope: 'singleton',
          alternative: true
        });

        @Singleton()
        export class ExecutionTimeline {
          public readonly entries: string[] = [];
        }

        @Singleton()
        export class FirstOrderedInterceptor implements MethodInterceptor<void> {
          public constructor(private readonly timeline: ExecutionTimeline) {}
          public intercept(ctx: InvocationContext<void>): unknown {
            this.timeline.entries.push('int:first');
            return ctx.proceed();
          }
        }

        @Singleton()
        export class SecondOrderedInterceptor implements MethodInterceptor<void> {
          public constructor(private readonly timeline: ExecutionTimeline) {}
          public intercept(ctx: InvocationContext<void>): unknown {
            this.timeline.entries.push('int:second');
            return ctx.proceed();
          }
        }

        @Singleton()
        export class UnlistedSkippedInterceptor implements MethodInterceptor<void> {
          public constructor(private readonly timeline: ExecutionTimeline) {}
          public intercept(ctx: InvocationContext<void>): unknown {
            this.timeline.entries.push('int:unlisted');
            return ctx.proceed();
          }
        }

        @Primary()
        @Singleton()
        export class DefaultReceiptService implements ReceiptService {
          public issue(orderId: string): string {
            return \`default:\${orderId}\`;
          }
        }

        @Alternative()
        @Singleton()
        export class DisabledUnlistedAlternativeReceiptService implements ReceiptService {
          public issue(orderId: string): string {
            return \`disabled-alt:\${orderId}\`;
          }
        }

        @StagingMockStereotype()
        @UseInterceptor(FirstOrderedInterceptor)
        @UseInterceptor(SecondOrderedInterceptor)
        @UseInterceptor(UnlistedSkippedInterceptor)
        export class EnabledStereotypeReceiptService implements ReceiptService {
          public constructor(private readonly timeline: ExecutionTimeline) {}
          public issue(orderId: string): string {
            this.timeline.entries.push(\`impl:\${orderId}\`);
            return \`stereotype:\${orderId}\`;
          }
        }

        @Decorator()
        @Priority(100)
        export class InnerReceiptDecorator implements ReceiptService {
          public constructor(
            private readonly delegate: Delegate<ReceiptService>,
            private readonly timeline: ExecutionTimeline
          ) {}
          public issue(orderId: string): string {
            this.timeline.entries.push('dec:inner');
            return this.delegate.issue(orderId);
          }
        }

        @Decorator()
        @Priority(1)
        export class OuterReceiptDecorator implements ReceiptService {
          public constructor(
            private readonly delegate: Delegate<ReceiptService>,
            private readonly timeline: ExecutionTimeline
          ) {}
          public issue(orderId: string): string {
            this.timeline.entries.push('dec:outer');
            return this.delegate.issue(orderId);
          }
        }

        @Decorator()
        @Priority(50)
        export class UnlistedSkippedDecorator implements ReceiptService {
          public constructor(
            private readonly delegate: Delegate<ReceiptService>,
            private readonly timeline: ExecutionTimeline
          ) {}
          public issue(orderId: string): string {
            this.timeline.entries.push('dec:unlisted');
            return this.delegate.issue(orderId);
          }
        }

        @Singleton()
        export class DefaultEnvelopeImpl implements GenericEnvelope<string> {
          public wrap(item: string): string {
            return item;
          }
        }

        @Decorator()
        export class UnlistedOpenGenericDecorator<ItemType> implements GenericEnvelope<ItemType> {
          public constructor(private readonly inner: Delegate<GenericEnvelope<ItemType>>) {}
          public wrap(item: ItemType): string {
            return \`open-dec:\${this.inner.wrap(item)}\`;
          }
        }

        @Singleton()
        export class EnvironmentEndpointModule {
          @Produces()
          @Profile('dev')
          public createDevEndpoint(): RegionEndpoint {
            return { url: 'http://localhost:4000' };
          }

          @Produces()
          @Alternative()
          public createDisabledAltEndpoint(): RegionEndpoint {
            return { url: 'http://disabled-alt:9999' };
          }

          /**
           * @produces
           * @profile prod
           */
          public createProdEndpoint(): RegionEndpoint {
            return { url: 'https://prod.example.com' };
          }
        }

        @Singleton()
        export class EnvelopeConsumer {
          public constructor(public readonly env: GenericEnvelope<string>) {}
        }
      `
      );

      const loadedCfg = loadProjectConfig(ws.rootDir);
      expect(loadedCfg.containerPrefix).toBe('ConfiguredApp');
      expect(loadedCfg.profiles).toEqual(['dev']);
      expect(loadedCfg.plugins?.auditGate?.enforcePrefix).toBe('Receipt');

      let observedPluginPrefix: string | undefined;
      const pluginReaderExt: CdiExtension = {
        name: 'plugin-config-reader',
        validation(ctx) {
          observedPluginPrefix = ctx.plugins?.auditGate?.enforcePrefix;
        }
      };

      const { mod } = await ws.generateAndImport<{
        createConfiguredAppContainer: () => { readonly scope: unknown; dispose(): Promise<void> };
        resolveReceiptService: (scope: unknown) => { issue(orderId: string): string };
        resolveRegionEndpoint: (scope: unknown) => { readonly url: string };
        resolveExecutionTimeline: (scope: unknown) => { readonly entries: readonly string[] };
      }>({
        ...loadedCfg,
        extensions: [pluginReaderExt]
      });

      expect(observedPluginPrefix).toBe('Receipt');
      const container = mod.createConfiguredAppContainer();
      const receipt = mod.resolveReceiptService(container.scope);
      expect(receipt.issue('A1')).toBe('stereotype:A1');
      expect(mod.resolveRegionEndpoint(container.scope).url).toBe('http://localhost:4000');
      expect(mod.resolveExecutionTimeline(container.scope).entries).toEqual([
        'dec:outer',
        'dec:inner',
        'int:second',
        'int:first',
        'impl:A1'
      ]);
      await container.dispose();

      // Verify IncrementalContainerCompiler cache invalidation when profiles / plugins / beans.json mutate
      const compiler = new IncrementalContainerCompiler();
      const firstCompile = compiler.compile({ rootDir: ws.rootDir, ...loadedCfg });
      expect(firstCompile.diagnostics.graphRebuilt).toBe(true);
      const cachedCompile = compiler.compile({ rootDir: ws.rootDir, ...loadedCfg });
      expect(cachedCompile.diagnostics.graphRebuilt).toBe(false);

      const prodCompile = compiler.compile({ rootDir: ws.rootDir, ...loadedCfg, profiles: ['prod'] });
      expect(prodCompile.diagnostics.graphRebuilt).toBe(true);

      // Verify beans.json without discoveryMode + CommonJS export= sateen.config.ts importing node:path + array/partial alternatives + @Alternative @Priority global activation
      const cjsConfigWs = createWorkspace();
      cjsConfigWs.writeFile(
        'beans.json',
        JSON.stringify({
          profiles: ['staging'],
          alternatives: ['ExplicitArrayAlt']
        })
      );
      cjsConfigWs.writeFile(
        'sateen.config.ts',
        `
        import path = require('node:path');
        const prefix = path.basename('/tmp/CjsApp');
        export = {
          containerPrefix: prefix
        };
      `
      );
      cjsConfigWs.writeFile(
        'src/alts.ts',
        `
        import { Alternative, Primary, Priority, Singleton } from '@sateen/cdi';
        export interface ModePort { read(): string; }
        @Primary()
        @Singleton()
        export class BaseMode implements ModePort { public read(): string { return 'base'; } }
        @Alternative()
        @Singleton()
        export class ExplicitArrayAlt implements ModePort { public read(): string { return 'array-alt'; } }
        @Alternative()
        @Singleton()
        export class UnlistedFallbackAlt implements ModePort { public read(): string { return 'unlisted-alt'; } }
        @Alternative()
        @Priority(500)
        @Singleton()
        export class GlobalPriorityAlt implements ModePort { public read(): string { return 'priority-alt'; } }
      `
      );
      const cjsCfg = loadProjectConfig(cjsConfigWs.rootDir);
      expect(cjsCfg.containerPrefix).toBe('CjsApp');
      expect(cjsCfg.discoveryMode).toBeUndefined();
      const { mod: cjsMod } = await cjsConfigWs.generateAndImport<{
        createCjsAppContainer: () => { readonly scope: unknown };
        resolveModePort: (scope: unknown) => { read(): string };
      }>(cjsCfg);
      expect(cjsMod.resolveModePort(cjsMod.createCjsAppContainer().scope).read()).toBe('priority-alt');

      // Also verify partial { classes } (omitting stereotypes) and partial { stereotypes } (omitting classes)
      expect(() =>
        cjsConfigWs.generate({
          alternatives: { classes: ['ExplicitArrayAlt'] }
        })
      ).not.toThrow();
      expect(() =>
        cjsConfigWs.generate({
          alternatives: { stereotypes: [] }
        })
      ).not.toThrow();

      // Verify TestDeployment baseline compatibility when alternatives/interceptors are NOT restricted
      await using unrestricted = await TestDeployment.create()
        .addClasses(
          TckPaymentChannel,
          TckDefaultGateway,
          TckUnlistedAltGateway,
          TckStereotypeAltGateway,
          TckOrderTraceSink,
          TckAlphaInterceptor,
          TckBetaInterceptor,
          TckInterceptedPaymentRunner
        )
        .boot();
      const runner = unrestricted.get(TckInterceptedPaymentRunner);
      expect(runner.charge(15)).toBe('ok:15');
      expect(unrestricted.get(TckOrderTraceSink).steps).toEqual([
        'int:alpha:before',
        'int:beta:before',
        'impl:15',
        'int:beta:after',
        'int:alpha:after'
      ]);
    });

    it('discovers cross-package beans.json archives (both src/ TypeScript and dist .d.ts-only packages) and honors discoveryMode: none', async () => {
      const ws = createWorkspace();

      // Dependency 1: src-based beans.json archive (no cdi-spi.json)
      ws.writeFile(
        'node_modules/@acme/src-archive/package.json',
        JSON.stringify({
          name: '@acme/src-archive',
          version: '1.0.0',
          exports: { '.': './src/index.ts' }
        })
      );
      ws.writeFile(
        'node_modules/@acme/src-archive/beans.json',
        JSON.stringify({
          discoveryMode: 'annotated',
          exclude: ['**/internal-ignored.ts']
        })
      );
      ws.writeFile(
        'node_modules/@acme/src-archive/src/internal-ignored.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class BrokenIgnoredArchiveBean {
          public constructor(public readonly missing: UnknownType) {}
        }
      `
      );
      ws.writeFile(
        'node_modules/@acme/src-archive/src/index.ts',
        `
        import { Decorator, type Delegate, Produces, Singleton, defineQualifier } from '@sateen/cdi';

        export interface ArchiveGreetingPort {
          greet(name: string): string;
        }

        export const ArchiveQual = defineQualifier<{ readonly channel: string }>({ channel: 'src' });

        @Singleton()
        export class SrcArchiveGreetingService implements ArchiveGreetingPort {
          public greet(name: string): string {
            return \`hello-src:\${name}\`;
          }
        }

        @Decorator()
        export class SrcArchiveGreetingDecorator implements ArchiveGreetingPort {
          public constructor(private readonly inner: Delegate<ArchiveGreetingPort>) {}
          public greet(name: string): string {
            return this.inner.greet(name);
          }
        }

        export class UnannotatedProducerHost {
          @Produces()
          public produceTag(): string {
            return 'tag';
          }
        }

        @ArchiveQual({ channel: 'custom' })
        export class CustomQualArchiveBean {}
      `
      );

      // Dependency 4: beans.json with omitted discoveryMode (defaults to 'smart')
      ws.writeFile(
        'node_modules/@acme/default-mode-archive/package.json',
        JSON.stringify({
          name: '@acme/default-mode-archive',
          version: '1.0.0',
          exports: { '.': './src/index.ts' }
        })
      );
      ws.writeFile('node_modules/@acme/default-mode-archive/beans.json', JSON.stringify({}));
      ws.writeFile(
        'node_modules/@acme/default-mode-archive/src/index.ts',
        `
        export class DefaultModeHelper {
          public ping(): string { return 'pong'; }
        }
      `
      );

      // Dependency 2: dist-only .d.ts + .js beans.json archive (discoveryMode: 'all', no src/ and no cdi-spi.json)
      ws.writeFile(
        'node_modules/@acme/dts-archive/package.json',
        JSON.stringify({
          name: '@acme/dts-archive',
          version: '1.0.0',
          type: 'module',
          types: './dist/index.d.ts',
          exports: {
            '.': {
              types: './dist/index.d.ts',
              default: './dist/index.js'
            }
          }
        })
      );
      ws.writeFile(
        'node_modules/@acme/dts-archive/beans.json',
        JSON.stringify({
          discoveryMode: 'all'
        })
      );
      ws.writeFile(
        'node_modules/@acme/dts-archive/dist/index.d.ts',
        `
        export interface TaxRateCalculator {
          computeTax(cents: number): number;
        }
        export declare class FlatTaxRateCalculator implements TaxRateCalculator {
          computeTax(cents: number): number;
        }
      `
      );
      ws.writeFile(
        'node_modules/@acme/dts-archive/dist/index.js',
        `
        export class FlatTaxRateCalculator {
          computeTax(cents) {
            return Math.round(cents * 0.1);
          }
        }
      `
      );

      // Dependency 3: beans.json with discoveryMode: 'none' (contributes zero beans)
      ws.writeFile(
        'node_modules/@acme/disabled-archive/package.json',
        JSON.stringify({
          name: '@acme/disabled-archive',
          version: '1.0.0',
          exports: { '.': './src/index.ts' }
        })
      );
      ws.writeFile('node_modules/@acme/disabled-archive/beans.json', JSON.stringify({ discoveryMode: 'none' }));
      ws.writeFile(
        'node_modules/@acme/disabled-archive/src/index.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class DisabledArchiveBean {}
      `
      );

      ws.writeFile(
        'package.json',
        JSON.stringify({
          name: 'archive-consumer-app',
          dependencies: {
            '@acme/src-archive': '1.0.0',
            '@acme/dts-archive': '1.0.0',
            '@acme/disabled-archive': '1.0.0',
            '@acme/default-mode-archive': '1.0.0'
          }
        })
      );

      // Root project with discoveryMode: 'none' in beans.json so local UnwiredLocalService, producers, @AssistedFactory, and open generics are ignored,
      // while explicit ServiceProviderDescriptor + cross-package beans.json archives wire cleanly!
      ws.writeFile(
        'beans.json',
        JSON.stringify({
          discoveryMode: 'none'
        })
      );
      ws.writeFile(
        'src/app.ts',
        `
        import { type Assisted, AssistedFactory, Produces, Singleton } from '@sateen/cdi';
        import type { ArchiveGreetingPort } from '@acme/src-archive';
        import type { TaxRateCalculator } from '@acme/dts-archive';
        import type { DefaultModeHelper } from '@acme/default-mode-archive';

        @Singleton()
        export class UnwiredLocalService {
          public constructor(public readonly missing: NonExistentDependency) {}
        }

        @Singleton()
        export class UnwiredLocalProducerHost {
          @Produces()
          public produceIgnored(): number {
            return 123;
          }
        }

        export class UnwiredAssistedTarget {
          public constructor(public readonly id: Assisted<string>) {}
        }

        @AssistedFactory()
        export abstract class UnwiredLocalAssistedFactory {
          public abstract create(id: string): UnwiredAssistedTarget;
        }

        export interface LocalOpenBox<ItemType> {
          readonly item?: ItemType;
        }

        @Singleton()
        export class UnwiredOpenBoxImpl<ItemType> implements LocalOpenBox<ItemType> {}

        export class UnwiredConcreteHelper {}

        export class ExplicitInvoiceFacade {
          public constructor(
            public readonly greeter: ArchiveGreetingPort,
            public readonly tax: TaxRateCalculator,
            public readonly helper: DefaultModeHelper,
            public readonly optionalConcrete?: UnwiredConcreteHelper,
            public readonly optionalOpenBox?: LocalOpenBox<string>
          ) {}
        }
      `
      );

      const baseCfg = loadProjectConfig(ws.rootDir);
      expect(baseCfg.discoveryMode).toBe('none');

      const { result, mod } = await ws.generateAndImport<{
        createAppContainer: () => { readonly scope: unknown; dispose(): Promise<void> };
        resolveExplicitInvoiceFacade: (scope: unknown) => {
          readonly greeter: { greet(name: string): string };
          readonly tax: { computeTax(cents: number): number };
          readonly optionalConcrete?: unknown;
          readonly optionalOpenBox?: unknown;
        };
      }>({
        ...baseCfg,
        services: [
          {
            implementation: 'ExplicitInvoiceFacade',
            from: './src/app',
            scope: 'singleton'
          }
        ]
      });

      expect(result.code).not.toContain('UnwiredLocalService');
      expect(result.code).not.toContain('DisabledArchiveBean');

      const container = mod.createAppContainer();
      const facade = mod.resolveExplicitInvoiceFacade(container.scope);
      expect(facade.greeter.greet('Lincoln')).toBe('hello-src:Lincoln');
      expect(facade.tax.computeTax(250)).toBe(25);
      expect(facade.optionalConcrete).toBeUndefined();
      expect(facade.optionalOpenBox).toBeUndefined();
      await container.dispose();
    });
  });
});
