/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { CdiDeploymentError, CdiSecurityError, ContainerRoot, getBeanMetadata, Singleton } from '@sateen/cdi';
import { generateContainer, loadProjectConfig } from '@sateen/cdi/codegen';
import esbuild from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

@ContainerRoot('Checkout')
@ContainerRoot('Checkout')
@ContainerRoot('MobileCheckout')
@Singleton()
class AnnotatedCheckoutRoot {}

@ContainerRoot()
@Singleton()
class ImplicitSliceRoot {}

describe('Scoped Entrypoint Slices (@ContainerRoot / entrypoints) and Compile-Time Async Lifecycle Guard', () => {
  const workspaces: TempCdiWorkspace[] = [];

  function createWorkspace(): TempCdiWorkspace {
    const ws = new TempCdiWorkspace('sateen-tck-slices-');
    workspaces.push(ws);
    return ws;
  }

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('@ContainerRoot runtime decorator metadata and validation', () => {
    it('records explicit and implicit slice names on class metadata and rejects blank names', () => {
      const explicitMeta = getBeanMetadata(AnnotatedCheckoutRoot);
      expect(explicitMeta?.containerRoots).toEqual(['Checkout', 'MobileCheckout']);

      const implicitMeta = getBeanMetadata(ImplicitSliceRoot);
      expect(implicitMeta?.containerRoots).toEqual(['ImplicitSliceRoot']);

      expect(() => ContainerRoot('   ')).toThrowError(CdiDeploymentError);
    });
  });

  describe('scoped entrypoint slice emission, observer isolation, and esbuild tree-shaking', () => {
    it('emits isolated slice containers from @ContainerRoot, JSDoc @containerRoot, and cdi.config.json entrypoints and tree-shakes other slices', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'package.json',
        JSON.stringify({ name: 'slice-treeshake-fixture', type: 'module', sideEffects: false })
      );

      ws.writeFile(
        'cdi.config.json',
        JSON.stringify(
          {
            entrypoints: {
              OpsReport: ['OpsMetricsExporter'],
              BillingAlias: ['BillingPort']
            }
          },
          null,
          2
        )
      );

      ws.writeFile(
        'src/checkout-slice.ts',
        `
        import {
          type CdiExternals,
          ContainerRoot,
          type EventEmitter,
          type Named,
          Observes,
          Singleton
        } from '@sateen/cdi';

        export interface CheckoutExternals extends CdiExternals {
          readonly stripeKey: Named<string, 'stripeKey'>;
        }

        export class OrderCapturedEvent {
          public constructor(public readonly orderId: string) {}
        }

        @Singleton()
        export class CheckoutReceiptObserver {
          public readonly receipts: string[] = [];

          @Observes()
          public onCaptured(event: OrderCapturedEvent): void {
            this.receipts.push(\`receipt:\${event.orderId}\`);
          }
        }

        /** @containerRoot Billing */
        export interface BillingPort {
          charge(orderId: string): string;
        }

        @ContainerRoot('Checkout')
        @Singleton()
        export class StripeCheckoutService implements BillingPort {
          public static readonly SLICE_MARKER = 'CHECKOUT_SLICE_MARKER_ACTIVE';

          public constructor(
            private readonly apiKey: Named<string, 'stripeKey'>,
            private readonly events: EventEmitter<OrderCapturedEvent>,
            public readonly observer: CheckoutReceiptObserver
          ) {}

          public charge(orderId: string): string {
            this.events.fire(new OrderCapturedEvent(orderId));
            return \`charged:\${orderId}:\${this.apiKey}\`;
          }
        }
      `
      );

      ws.writeFile(
        'src/admin-slice.ts',
        `
        import {
          type CdiExternals,
          ContainerRoot,
          type EventEmitter,
          type Named,
          Observes,
          Singleton
        } from '@sateen/cdi';

        export interface AdminExternals extends CdiExternals {
          readonly adminMasterSecret: Named<string, 'adminMasterSecret'>;
        }

        export class AdminPurgeEvent {
          public constructor(public readonly reason: string) {}
        }

        @Singleton()
        export class AdminSecurityObserver {
          public static readonly ADMIN_OBSERVER_MARKER = 'ADMIN_OBSERVER_SHOULD_TREE_SHAKE';
          public readonly audits: string[] = [];

          @Observes()
          public onPurge(event: AdminPurgeEvent): void {
            this.audits.push(event.reason);
          }
        }

        @ContainerRoot()
        @Singleton()
        export class AdminVaultController {
          public static readonly ADMIN_VAULT_MARKER = 'ADMIN_VAULT_SHOULD_TREE_SHAKE';

          public constructor(
            private readonly secret: Named<string, 'adminMasterSecret'>,
            private readonly purgeEvents: EventEmitter<AdminPurgeEvent>
          ) {}

          public purge(reason: string): string {
            this.purgeEvents.fire(new AdminPurgeEvent(reason));
            return \`purged:\${reason}:\${this.secret.length}\`;
          }
        }
      `
      );

      ws.writeFile(
        'src/ops-slice.ts',
        `
        import { Singleton } from '@sateen/cdi';

        @Singleton()
        export class OpsMetricsExporter {
          public static readonly OPS_MARKER = 'OPS_SLICE_SHOULD_TREE_SHAKE';

          public snapshot(): string {
            return 'ops:ok';
          }
        }
      `
      );

      const loadedConfig = loadProjectConfig(ws.rootDir);
      const { mod } = await ws.generateAndImport<{
        createCheckoutContainer(externals: { readonly stripeKey: string }): {
          readonly billingPort: { charge(orderId: string): string };
          readonly stripeCheckoutService: {
            readonly observer: { readonly receipts: readonly string[] };
            charge(orderId: string): string;
          };
          dispose(): Promise<void>;
        };
        bootstrapBillingContainer(externals: { readonly stripeKey: string }): Promise<{
          readonly billingPort: { charge(orderId: string): string };
          dispose(): Promise<void>;
        }>;
        bootstrapAdminVaultControllerContainer(externals: { readonly adminMasterSecret: string }): Promise<{
          readonly adminVaultController: { purge(reason: string): string };
          dispose(): Promise<void>;
        }>;
        createOpsReportContainer(): {
          readonly opsMetricsExporter: { snapshot(): string };
          dispose(): Promise<void>;
        };
      }>(loadedConfig);

      ws.assertTypechecksCleanly();

      // Checkout slice requires ONLY stripeKey (not adminMasterSecret) and wires CheckoutReceiptObserver
      const checkout = mod.createCheckoutContainer({ stripeKey: 'sk_live_123' });
      expect(checkout.billingPort.charge('ORD-42')).toBe('charged:ORD-42:sk_live_123');
      expect(checkout.stripeCheckoutService.observer.receipts).toEqual(['receipt:ORD-42']);
      await checkout.dispose();

      // Billing slice (from JSDoc @containerRoot Billing on interface BillingPort)
      const billing = await mod.bootstrapBillingContainer({ stripeKey: 'sk_billing' });
      expect(billing.billingPort.charge('ORD-77')).toBe('charged:ORD-77:sk_billing');
      await billing.dispose();

      // Implicit class-named @ContainerRoot() slice on AdminVaultController
      const admin = await mod.bootstrapAdminVaultControllerContainer({ adminMasterSecret: 'top-secret' });
      expect(admin.adminVaultController.purge('rotate')).toBe('purged:rotate:10');
      await admin.dispose();

      // Declarative cdi.config.json entrypoint slice requiring zero externals
      const ops = mod.createOpsReportContainer();
      expect(ops.opsMetricsExporter.snapshot()).toBe('ops:ok');
      await ops.dispose();

      // Prove via esbuild that bundling bootstrapCheckoutContainer completely eliminates Admin and Ops slices
      const checkoutEntryPath = ws.writeFile(
        'src/checkout-bundle-entry.ts',
        `
        import {
          bootstrapCheckoutContainer,
          resolveBillingPort,
          resolveStripeCheckoutService
        } from './cdi-container.gen';

        export async function runCheckout(): Promise<string> {
          const container = await bootstrapCheckoutContainer({ stripeKey: 'bundle_key' });
          void resolveStripeCheckoutService(container.scope);
          return resolveBillingPort(container.scope).charge('BUNDLE-1');
        }
      `
      );
      ws.assertTypechecksCleanly();

      const bundle = await esbuild.build({
        entryPoints: [checkoutEntryPath],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'neutral',
        treeShaking: true,
        alias: {
          '@sateen/cdi': path.resolve(import.meta.dirname, '../../packages/cdi/src/index.ts')
        }
      });

      expect(bundle.errors).toHaveLength(0);
      const bundledCode = bundle.outputFiles[0].text;
      expect(bundledCode).toContain('CHECKOUT_SLICE_MARKER_ACTIVE');
      expect(bundledCode).not.toContain('ADMIN_VAULT_SHOULD_TREE_SHAKE');
      expect(bundledCode).not.toContain('ADMIN_OBSERVER_SHOULD_TREE_SHAKE');
      expect(bundledCode).not.toContain('OPS_SLICE_SHOULD_TREE_SHAKE');
      expect(bundledCode).not.toContain('AdminVaultController');
      expect(bundledCode).not.toContain('OpsMetricsExporter');
    });
  });

  describe('compile-time async lifecycle guard on root and slice container facades', () => {
    it('omits synchronous create<Prefix>Container when any eager bean has async @PostConstruct while keeping sync slices synchronous', async () => {
      const ws = createWorkspace();

      ws.writeFile(
        'src/async-lifecycle.ts',
        `
        import { ContainerRoot, Lazy, PostConstruct, Singleton } from '@sateen/cdi';

        @Singleton()
        export class MigrationPool {
          public migrated = false;

          @PostConstruct()
          public async runMigrations(): Promise<void> {
            await Promise.resolve();
            this.migrated = true;
          }
        }

        @ContainerRoot('AsyncWorker')
        @Singleton()
        export class WorkerCoordinator {
          public constructor(public readonly pool: MigrationPool) {}
        }

        export type SyncCompletion = void;

        @ContainerRoot('SyncHealth')
        @Singleton()
        export class SyncHealthEndpoint {
          public ready = false;

          @PostConstruct()
          public markReady(): SyncCompletion {
            this.ready = true;
          }
        }

        @Lazy()
        @Singleton()
        export class LazyAnalyticsEngine {
          @PostConstruct()
          public async loadModel(): Promise<void> {
            await Promise.resolve();
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<Record<string, unknown>>();
      ws.assertTypechecksCleanly();

      // Root container and AsyncWorker slice have eager async @PostConstruct -> synchronous create*Container is omitted!
      expect('createAppContainer' in mod).toBe(false);
      expect('bootstrapAppContainer' in mod).toBe(true);
      expect('createAsyncWorkerContainer' in mod).toBe(false);
      expect('bootstrapAsyncWorkerContainer' in mod).toBe(true);

      // Purely synchronous SyncHealth slice still exposes BOTH createSyncHealthContainer and bootstrapSyncHealthContainer!
      expect('createSyncHealthContainer' in mod).toBe(true);
      expect('bootstrapSyncHealthContainer' in mod).toBe(true);

      const app = await (
        mod.bootstrapAppContainer as () => Promise<{
          readonly workerCoordinator: { readonly pool: { readonly migrated: boolean } };
          dispose(): Promise<void>;
        }>
      )();
      expect(app.workerCoordinator.pool.migrated).toBe(true);
      await app.dispose();

      // Escape hatch allowUnawaitedAsyncCreate: true restores createAppContainer when explicitly configured
      const unlocked = await ws.generateAndImport<Record<string, unknown>>({
        allowUnawaitedAsyncCreate: true
      });
      expect('createAppContainer' in unlocked.mod).toBe(true);
    });

    it('detects Promise-returning @PostConstruct on @Dependent beans injected into eager singletons without penalizing @Lazy-only async hooks', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/dependent-promise-init.ts',
        `
        import { Dependent, PostConstruct, Singleton } from '@sateen/cdi';

        @Dependent()
        export class WarmCacheSeeder {
          public seeded = false;

          /** @postConstruct */
          public seed(): Promise<void> {
            this.seeded = true;
            return Promise.resolve();
          }
        }

        @Singleton()
        export class CatalogService {
          public constructor(public readonly seeder: WarmCacheSeeder) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<Record<string, unknown>>();
      ws.assertTypechecksCleanly();
      expect('createAppContainer' in mod).toBe(false);
      expect('bootstrapAppContainer' in mod).toBe(true);

      // Workspace where ONLY a @Lazy bean has async @PostConstruct keeps synchronous createAppContainer
      const lazyOnlyWs = createWorkspace();
      lazyOnlyWs.writeFile(
        'src/lazy-only.ts',
        `
        import { type AsyncProvider, Lazy, PostConstruct, Singleton } from '@sateen/cdi';

        @Lazy()
        @Singleton()
        export class DeferredPlugin {
          @PostConstruct()
          public async initPlugin(): Promise<void> {
            await Promise.resolve();
          }
        }

        @Singleton()
        export class FastApi {
          public constructor(public readonly deferred: AsyncProvider<DeferredPlugin>) {}
        }
      `
      );

      const lazyMod = await lazyOnlyWs.generateAndImport<Record<string, unknown>>();
      lazyOnlyWs.assertTypechecksCleanly();
      expect('createAppContainer' in lazyMod.mod).toBe(true);
    });
  });

  describe('entrypoint configuration error handling', () => {
    it('throws CONFIGURATION_ERROR for unknown entrypoint roots, empty root lists, or prefix collisions', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/simple.ts',
        `
        import { Singleton } from '@sateen/cdi';

        @Singleton()
        export class SimpleService {}
      `
      );

      expect(() =>
        generateContainer({
          rootDir: ws.rootDir,
          entrypoints: { EmptySlice: [] }
        })
      ).toThrowError(CdiDeploymentError);

      expect(() =>
        generateContainer({
          rootDir: ws.rootDir,
          entrypoints: { MissingSlice: ['NonExistentBean'] }
        })
      ).toThrowError(CdiDeploymentError);

      expect(() =>
        generateContainer({
          rootDir: ws.rootDir,
          containerPrefix: 'App',
          entrypoints: { App: ['SimpleService'] }
        })
      ).toThrowError(CdiDeploymentError);

      expect(() =>
        generateContainer({
          rootDir: ws.rootDir,
          entrypoints: { '   ': ['SimpleService'] }
        })
      ).toThrowError(CdiSecurityError);

      ws.writeFile(
        'src/unbound-root.ts',
        `
        /** @containerRoot */
        export interface UnboundSlicePort {
          ping(): string;
        }
      `
      );
      expect(() => generateContainer({ rootDir: ws.rootDir })).toThrowError(CdiDeploymentError);
    });

    it('wires producers, decorators, interceptors, multi-bindings, Instance<T>, and JSDoc @containerRoot inside a slice', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/pipeline-slice.ts',
        `
        import {
          ContainerRoot,
          Decorator,
          type Delegate,
          type Instance,
          type InvocationContext,
          type MethodInterceptor,
          Primary,
          Produces,
          Singleton,
          UseInterceptor
        } from '@sateen/cdi';

        /** @containerRoot */
        export interface PipelinePort {
          execute(input: string): string;
        }

        export interface PipelineStep {
          apply(val: string): string;
        }

        @Singleton()
        @Primary()
        export class UpperStep implements PipelineStep {
          public apply(val: string): string {
            return val.toUpperCase();
          }
        }

        @Decorator()
        export class BracketStepDecorator implements PipelineStep {
          public constructor(private readonly delegate: Delegate<PipelineStep>) {}

          public apply(val: string): string {
            return \`[\${this.delegate.apply(val)}]\`;
          }
        }

        @Decorator()
        export class PrefixPortDecorator implements PipelinePort {
          public constructor(private readonly delegate: Delegate<PipelinePort>) {}

          public execute(input: string): string {
            return \`port:\${this.delegate.execute(input)}\`;
          }
        }

        @Singleton()
        export class TraceInterceptor implements MethodInterceptor {
          public intercept(ctx: InvocationContext): unknown {
            return \`traced(\${String(ctx.proceed())})\`;
          }
        }

        @Singleton()
        export class PipelineConfigModule {
          @Produces()
          @Singleton()
          public createSuffix(): string {
            return '!done';
          }
        }

        /**
         * @containerRoot Pipeline
         * @containerRoot
         */
        @ContainerRoot('Pipeline')
        @UseInterceptor(TraceInterceptor)
        @Singleton()
        export class DefaultPipelineRunner implements PipelinePort {
          public constructor(
            private readonly primaryStep: PipelineStep,
            private readonly steps: readonly PipelineStep[],
            private readonly stepInstance: Instance<PipelineStep>,
            private readonly suffix: string
          ) {}

          public execute(input: string): string {
            let current = input;
            for (const step of this.steps) {
              current = step.apply(current);
            }
            const extra = this.stepInstance.toArray().length;
            void this.primaryStep;
            return \`\${current}:\${extra}\${this.suffix}\`;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        bootstrapPipelineContainer(): Promise<{
          readonly pipelinePort: { execute(input: string): string };
          dispose(): Promise<void>;
        }>;
        createDefaultPipelineRunnerContainer(): {
          readonly pipelinePort: { execute(input: string): string };
          dispose(): Promise<void>;
        };
      }>();
      ws.assertTypechecksCleanly();

      const pipeline = await mod.bootstrapPipelineContainer();
      expect(pipeline.pipelinePort.execute('abc')).toBe('port:traced([ABC]:1!done)');
      await pipeline.dispose();

      const runnerSlice = mod.createDefaultPipelineRunnerContainer();
      expect(runnerSlice.pipelinePort.execute('hi')).toBe('port:traced([HI]:1!done)');
      await runnerSlice.dispose();
    });
  });
});
