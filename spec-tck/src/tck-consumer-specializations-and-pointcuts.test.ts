/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { CdiDeploymentError } from '@sateen/cdi';
import {
  type CdiExtension,
  checkContainerFreshness,
  createIncrementalCompiler,
  generateContainer,
  generateSpiManifest
} from '@sateen/cdi/codegen';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

const CONTAINER_PKG_DIR = path.resolve(import.meta.dirname, '../../packages/cdi');

function linkContainerIntoWorkspace(projectRoot: string): void {
  const scopeDir = path.join(projectRoot, 'node_modules/@sateen');
  fs.mkdirSync(scopeDir, { recursive: true });
  const linkPath = path.join(scopeDir, 'cdi');
  if (!fs.existsSync(linkPath)) {
    fs.symlinkSync(CONTAINER_PKG_DIR, linkPath, 'dir');
  }
}

describe('BeanGraphBuilder and ExtensionPipelineRunner', () => {
  const workspaces: TempCdiWorkspace[] = [];

  function createWorkspace(): TempCdiWorkspace {
    const ws = new TempCdiWorkspace('sateen-tck-consumer-pointcut-');
    workspaces.push(ws);
    return ws;
  }

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('external consumer call-site specialization demand', () => {
    it('materializes open generic interfaces, decorators, lazy exporters, and concrete beans requested only by external Angular inject, injectLazy, and injectLazySignal call sites', async () => {
      const ws = createWorkspace();

      ws.writeFile(
        'src/domain/models.ts',
        `
        export interface Product {
          readonly id: string;
          readonly unitPrice: number;
        }

        export interface Invoice {
          readonly id: string;
          readonly title: string;
        }

        export interface Order {
          readonly id: string;
          readonly totalCents: number;
        }

        export interface ExternalOrder {
          readonly id: string;
        }

        export default interface DefaultModelMarker {
          readonly version: number;
        }
      `
      );

      ws.writeFile(
        'src/domain/contracts.ts',
        `
        import type { CdiExternals } from '@sateen/cdi';
        import type { ExternalOrder } from './models';

        export interface Repository<EntityType> {
          describeKind(): string;
          findById(id: string): EntityType | undefined;
        }

        export interface ReportExporter<PayloadType> {
          exportPayload(items: readonly PayloadType[]): string;
        }

        export interface Store<EntityType> {
          name(): string;
        }

        export abstract class AbstractEntityCache<EntityType> {
          public abstract capacity(): number;
        }

        export interface ConsumerExternals extends CdiExternals {
          readonly externalRepo?: Repository<ExternalOrder>;
        }
      `
      );

      ws.writeFile(
        'src/domain/secondary-contracts.ts',
        `
        export interface Store<EntityType> {
          name(): string;
        }
      `
      );

      ws.writeFile(
        'src/domain/repositories.ts',
        `
        import { Alternative, Decorator, type Delegate, Lazy, Named, Priority, Singleton } from '@sateen/cdi';
        import { AbstractEntityCache, type ReportExporter, type Repository, type Store } from './contracts';
        import type { ExternalOrder } from './models';
        import type { Store as SecondaryStore } from './secondary-contracts';

        abstract class InternalBaseAdapter<EntityType> {
          protected abstract tag(): string;
        }

        class ConcreteBaseBuffer<EntityType> {
          protected readonly entries: EntityType[] = [];
        }

        @Singleton()
        export class MongoRepository<EntityType> extends ConcreteBaseBuffer<EntityType> implements Repository<EntityType> {
          private readonly store = new Map<string, EntityType>();

          public describeKind(): string {
            return 'mongo';
          }

          public findById(id: string): EntityType | undefined {
            return this.store.get(id);
          }
        }

        @Singleton()
        @Alternative()
        @Priority(50)
        export class FallbackExternalOrderRepo implements Repository<ExternalOrder> {
          public describeKind(): string {
            return 'fallback-external';
          }

          public findById(_id: string): undefined {
            return undefined;
          }
        }

        @Singleton()
        @Named('readOnly')
        export class ReplicaRepository<EntityType> implements Repository<EntityType> {
          public describeKind(): string {
            return 'replica';
          }

          public findById(_id: string): EntityType | undefined {
            return undefined;
          }
        }

        @Singleton()
        @Named('analytics')
        export class AnalyticsRepository<EntityType> implements Repository<EntityType> {
          public describeKind(): string {
            return 'analytics';
          }

          public findById(_id: string): EntityType | undefined {
            return undefined;
          }
        }

        @Singleton()
        export class MemoryEntityCache<EntityType> extends AbstractEntityCache<EntityType> {
          public override capacity(): number {
            return 128;
          }
        }

        @Singleton()
        export class InternalAdapterBean<EntityType> extends InternalBaseAdapter<EntityType> {
          public override tag(): string {
            return 'internal';
          }
        }

        @Singleton()
        export class PrimaryStore<EntityType> implements Store<EntityType> {
          public name(): string {
            return 'primary';
          }
        }

        @Decorator()
        @Priority(10)
        export class PrimaryStoreDecorator<EntityType> implements Store<EntityType> {
          public constructor(private readonly delegate: Delegate<Store<EntityType>>) {}

          public name(): string {
            return \`dec1:\${this.delegate.name()}\`;
          }
        }

        @Singleton()
        export class SecondaryStoreImpl<EntityType> implements SecondaryStore<EntityType> {
          public name(): string {
            return 'secondary';
          }
        }

        @Decorator()
        @Priority(10)
        export class SecondaryStoreDecorator<EntityType> implements SecondaryStore<EntityType> {
          public constructor(private readonly delegate: Delegate<SecondaryStore<EntityType>>) {}

          public name(): string {
            return \`dec2:\${this.delegate.name()}\`;
          }
        }

        @Decorator()
        @Priority(10)
        export class AuditedRepositoryDecorator<EntityType> implements Repository<EntityType> {
          public constructor(private readonly delegate: Delegate<Repository<EntityType>>) {}

          public describeKind(): string {
            return \`audited:\${this.delegate.describeKind()}\`;
          }

          public findById(id: string): EntityType | undefined {
            return this.delegate.findById(id);
          }
        }

        @Lazy()
        @Singleton()
        export class AsyncBatchExporter<PayloadType> implements ReportExporter<PayloadType> {
          public exportPayload(items: readonly PayloadType[]): string {
            return \`exported:\${items.length}\`;
          }
        }

        @Decorator()
        @Priority(10)
        export class AuditedExporterDecorator<PayloadType> implements ReportExporter<PayloadType> {
          public constructor(private readonly delegate: Delegate<ReportExporter<PayloadType>>) {}

          public exportPayload(items: readonly PayloadType[]): string {
            return \`audited-export:\${this.delegate.exportPayload(items)}\`;
          }
        }

        export class UnannotatedSelectionBuffer<ItemType> {
          private readonly items: ItemType[] = [];

          public push(item: ItemType): number {
            return this.items.push(item);
          }
        }
      `
      );

      // Simulate external Angular consumer files (with zero CDI bean consumers of these specializations!)
      ws.writeFile(
        'src/ui/angular-stubs.ts',
        `
        export function inject<T>(_token?: unknown, _options?: unknown): T {
          throw new Error('stub');
        }
      `
      );
      ws.writeFile(
        'src/ui/checkout-view.ts',
        `
        import { inject, inject as ngInject, type inject as typeOnlyInject } from '@angular/core';
        import * as ngCore from '@angular/core';
        import { injectLazy, injectLazySignal } from '@sateen/plugin-angular';
        import * as cdiNg from '@sateen/plugin-angular';
        import type { Qualified } from '@sateen/cdi';
        import { AbstractEntityCache, ReportExporter, Repository, Store } from '../domain/contracts';
        import type DefaultModelMarker from '../domain/models';
        import type { Invoice, Order, Product } from '../domain/models';
        import { InternalAdapterBean, UnannotatedSelectionBuffer } from '../domain/repositories';
        import { Store as SecondaryStore } from '../domain/secondary-contracts';

        export class ExternalAngularStub {}
        export type MarkerAlias = DefaultModelMarker | typeof typeOnlyInject;

        const dynamicOptions = { optional: true };
        const dynamicQualifier = 'dynamic';

        export function genericLookupHelper<ItemType>(): Repository<Invoice> {
          void ((): ItemType | undefined => undefined);
          return inject<Repository<Invoice>>();
        }

        export class CheckoutComponent {
          // Non-CDI calls and dynamic runtime arguments are ignored safely
          public readonly noop = (() => null)();
          public readonly nonInjectDotted = Math.max(1, 2);
          public readonly ext = inject(ExternalAngularStub);
          public readonly extWithDynamicOpts = inject(ExternalAngularStub, dynamicOptions);
          public readonly extWithQualAndOpt = inject(ExternalAngularStub, { optional: true, qualifier: 'custom' });
          public readonly extWithDynamicQual = inject(ExternalAngularStub, { qualifier: dynamicQualifier });
          public readonly primitiveTypeArg = inject<string>({ optional: true });
          // Instantiation expressions across generic interfaces, abstract classes, and duplicate-named interfaces
          public readonly products = inject(Repository<Product>);
          public readonly replicaProducts = ngInject(Repository<Product>, { qualifier: 'readOnly', optional: true });
          public readonly analyticsProducts = ngCore.inject(Repository<Product>, { qualifier: 'analytics' });
          public readonly cacheProducts = inject(AbstractEntityCache<Product>);
          public readonly internalAdapter = inject(InternalAdapterBean<Product>);
          public readonly primaryStore = inject(Store<Product>);
          public readonly secondaryStore = inject(SecondaryStore<Product>);
          // Explicit type argument overloads (qualified + optional)
          public readonly invoices = inject<Repository<Invoice>>({ optional: false });
          public readonly qualifiedInvoices = inject<Qualified<Repository<Invoice>, 'readOnly'>>({ optional: true });
          public readonly orders = ngCore.inject<Repository<Order> | undefined>();
          // Unannotated generic concrete class discovered on demand in smart mode
          public readonly productBuffer = inject(UnannotatedSelectionBuffer<Product>);
          // Lazy generic specializations via injectLazy and injectLazySignal (including string qualifier overload)
          public readonly productExporter = injectLazy(ReportExporter<Product>);
          public readonly stringQualExporter = cdiNg.injectLazy(ReportExporter<Product>, 'batch');
          public readonly invoiceExporter = injectLazySignal(ReportExporter<Invoice>, { immediate: true });
          public readonly nsInvoiceSignalExporter = cdiNg.injectLazySignal(ReportExporter<Invoice>);
          public readonly orderExporter = cdiNg.injectLazy<ReportExporter<Order>>();
        }

        export const routePreload = (): unknown => inject(Repository<Order>);
      `
      );

      const compiler = createIncrementalCompiler({ rootDir: ws.rootDir, output: 'src/cdi-container.gen.ts' });
      const firstCompile = compiler.compile();
      expect(firstCompile.code).toContain('export function resolveMongoRepository_Product(');
      expect(firstCompile.code).toContain('export function resolveMongoRepository_Invoice(');
      expect(firstCompile.code).toContain('export function resolveMongoRepository_Order(');
      expect(firstCompile.code).toContain('export function resolveReplicaRepository_Product(');
      expect(firstCompile.code).toContain('export function resolveAnalyticsRepository_Product(');
      expect(firstCompile.code).toContain('export function resolveMemoryEntityCache_Product(');
      expect(firstCompile.code).toContain('export function resolveStore_Product(');
      expect(firstCompile.code).toContain('export function resolveStore_Product2(');
      expect(firstCompile.code).toContain('export function resolveUnannotatedSelectionBuffer_Product(');
      expect(firstCompile.code).toContain('export async function resolveAsyncBatchExporter_ProductAsync(');
      expect(firstCompile.code).toContain('export async function resolveReportExporter_ProductAsync(');
      expect(firstCompile.code).toContain('export async function resolveAsyncBatchExporter_InvoiceAsync(');
      expect(firstCompile.code).toContain('export async function resolveAsyncBatchExporter_OrderAsync(');
      expect(firstCompile.code).toContain('wrapWithAuditedRepositoryDecorator_Product');

      // Verify persistent AST cache round-trip preserves consumerInjections across fresh compiler instances
      expect(checkContainerFreshness({ rootDir: ws.rootDir, output: 'src/cdi-container.gen.ts' })).toBe(true);

      const { mod } = await ws.generateAndImport<{
        createAppScope: () => unknown;
        resolveMongoRepository_Product: (scope: unknown) => { describeKind(): string };
        resolveRepository_Product: (scope: unknown) => { describeKind(): string };
        resolveReplicaRepository_Product: (scope: unknown) => { describeKind(): string };
        resolveStore_Product: (scope: unknown) => { name(): string };
        resolveStore_Product2: (scope: unknown) => { name(): string };
        resolveUnannotatedSelectionBuffer_Product: (scope: unknown) => {
          push(item: { id: string; unitPrice: number }): number;
        };
        resolveAsyncBatchExporter_ProductAsync: (
          scope: unknown
        ) => Promise<{ exportPayload(items: readonly unknown[]): string }>;
        resolveReportExporter_ProductAsync: (
          scope: unknown
        ) => Promise<{ exportPayload(items: readonly unknown[]): string }>;
      }>();
      const scope = mod.createAppScope();
      expect(mod.resolveMongoRepository_Product(scope).describeKind()).toBe('mongo');
      expect(mod.resolveRepository_Product(scope).describeKind()).toBe('audited:mongo');
      expect(mod.resolveReplicaRepository_Product(scope).describeKind()).toBe('replica');
      expect(mod.resolveStore_Product(scope).name()).toBe('dec1:primary');
      expect(mod.resolveStore_Product2(scope).name()).toBe('dec2:secondary');
      expect(mod.resolveUnannotatedSelectionBuffer_Product(scope).push({ id: 'p1', unitPrice: 2 })).toBe(1);
      const rawExporter = await mod.resolveAsyncBatchExporter_ProductAsync(scope);
      expect(rawExporter.exportPayload([{ id: 'p1', unitPrice: 2 }])).toBe('exported:1');
      const decoratedExporter = await mod.resolveReportExporter_ProductAsync(scope);
      expect(decoratedExporter.exportPayload([{ id: 'p1', unitPrice: 2 }])).toBe('audited-export:exported:1');
    });

    it('preserves value-declaration and type-only barrel metadata across SPI manifests', () => {
      const spiPkg = createWorkspace();
      linkContainerIntoWorkspace(spiPkg.rootDir);
      spiPkg.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/data-contracts',
          version: '1.0.0',
          type: 'module',
          cdi: './cdi-spi.json'
        })
      );
      spiPkg.writeFile(
        'src/contracts.ts',
        `
        export interface PureRepository<EntityType> {
          get(id: string): EntityType | undefined;
        }

        export interface DualTokenPort {
          ping(): string;
        }
        export const DualTokenPort = Symbol('DualTokenPort');
      `
      );
      spiPkg.writeFile(
        'src/extra-types.ts',
        `
        export interface ExtraQueryFilter {
          readonly limit: number;
        }
      `
      );
      spiPkg.writeFile(
        'src/index.ts',
        `
        export * from './contracts';
        export type * from './extra-types';
        export type * as ExtraNs from './extra-types';
        export type { PureRepository as AliasedPureRepository } from './contracts';
      `
      );

      const manifestResult = generateSpiManifest({ rootDir: spiPkg.rootDir });
      const interfacesMap = new Map(manifestResult.manifest.moduleSummary.interfaces);
      expect(interfacesMap.get('PureRepository')?.hasValueDeclaration).toBe(false);
      expect(interfacesMap.get('DualTokenPort')?.hasValueDeclaration).toBe(true);
    });
  });

  describe('compile-time CdiExtension.enhancement pointcut inspection and interceptor registration', () => {
    it('exposes supertypes, decorators, and methods on MutableBeanMetadata and applies class and method interceptors without point-site annotations', async () => {
      const ws = createWorkspace();
      linkContainerIntoWorkspace(ws.rootDir);

      ws.writeFile(
        'src/contracts/guard-contracts.ts',
        `
        export interface AppRouteGuard {
          canActivate(routePath: string): boolean;
        }

        export interface SecondaryGuardMarker extends AppRouteGuard {}

        export interface ChildRouteGuard extends AppRouteGuard {
          canActivateChild(childPath: string): boolean;
        }

        export abstract class AbstractFeatureGuard implements ChildRouteGuard, SecondaryGuardMarker {
          public canActivate(routePath: string): boolean {
            return routePath.startsWith('/app');
          }

          public abstract canActivateChild(childPath: string): boolean;
        }
      `
      );

      ws.writeFile(
        'src/telemetry/guard-telemetry.interceptor.ts',
        `
        import { type InvocationContext, type MethodInterceptor, Singleton } from '@sateen/cdi';

        export type TelemetryTagOptions = {
          readonly tag: string;
        };

        @Singleton()
        export class GuardTelemetryInterceptor implements MethodInterceptor<TelemetryTagOptions> {
          public readonly events: string[] = [];

          public intercept(ctx: InvocationContext<TelemetryTagOptions>): unknown {
            const tag = ctx.options?.tag ?? 'default';
            const result = ctx.proceed();
            this.events.push(\`\${tag}:\${ctx.methodName}->\${String(result)}\`);
            return result;
          }
        }

        @Singleton()
        export class AuditMethodInterceptor implements MethodInterceptor<{ readonly level: string }> {
          public readonly methodCalls: string[] = [];

          public intercept(ctx: InvocationContext<{ readonly level: string }>): unknown {
            const level = ctx.options?.level ?? 'info';
            this.methodCalls.push(\`\${level}:\${ctx.methodName}\`);
            return ctx.proceed();
          }
        }
      `
      );

      ws.writeFile(
        'src/guards/custom-marker.ts',
        `
        export function RouteMarker(): ClassDecorator {
          return () => undefined;
        }
      `
      );

      // Declare a local colliding identifier named GuardTelemetryInterceptor inside checkout.guard.ts
      // to prove BeanMetadataEditor synthesizes a collision-free import alias!
      ws.writeFile(
        'src/guards/checkout.guard.ts',
        `
        import { Inject, Singleton } from '@sateen/cdi';
        import { AbstractFeatureGuard } from '../contracts/guard-contracts';
        import { RouteMarker } from './custom-marker';

        const GuardTelemetryInterceptor = 'local-shadow-constant';
        void GuardTelemetryInterceptor;

        @Singleton()
        export class GuardInitConfig {
          public readonly prefix = '/app';
        }

        @Singleton()
        @RouteMarker()
        export class CheckoutRouteGuard extends AbstractFeatureGuard {
          public configuredPrefix = '';

          @Inject()
          public configurePrefix(cfg: GuardInitConfig): void {
            this.configuredPrefix = cfg.prefix;
          }

          public override canActivateChild(childPath: string): boolean {
            return childPath !== \`\${this.configuredPrefix}/blocked\`;
          }

          public helperStatus(): string {
            return 'ok';
          }
        }
      `
      );

      ws.writeFile(
        'src/services/order-processor.ts',
        `
        import { type InvocationContext, type MethodInterceptor, Singleton } from '@sateen/cdi';

        @Singleton()
        export class InlineProcessorInterceptor implements MethodInterceptor {
          public count = 0;

          public intercept(ctx: InvocationContext): unknown {
            this.count += 1;
            return ctx.proceed();
          }
        }

        @Singleton()
        export class OrderProcessor {
          public submitOrder(sku: string): string {
            return \`submitted:\${sku}\`;
          }

          public cancelOrder(sku: string): string {
            return \`cancelled:\${sku}\`;
          }

          public readHealth(): string {
            return 'green';
          }
        }
      `
      );

      ws.writeFile(
        'src/root-health.ts',
        `
        import { Singleton } from '@sateen/cdi';

        @Singleton()
        export class RootHealthProbe {
          public ping(): string {
            return 'pong';
          }
        }
      `
      );

      const inspectedSnapshots: Array<{
        readonly className: string;
        readonly supertypes: readonly string[];
        readonly decorators: readonly string[];
        readonly methods: readonly string[];
      }> = [];

      // Use a stateful g-flagged RegExp intentionally to verify lastIndex reset across multiple methods!
      const orderMutationPattern = /(?:submit|cancel)Order/g;

      const pointcutExtension: CdiExtension = {
        name: 'route-and-order-pointcuts',
        enhancement(ctx) {
          for (const bean of ctx.findBeans(
            b => b.filePath.endsWith('.guard.ts') || b.supertypes.includes('AppRouteGuard')
          )) {
            if (bean.className === 'CheckoutRouteGuard') {
              inspectedSnapshots.push({
                className: bean.className,
                supertypes: bean.supertypes,
                decorators: bean.decorators,
                methods: bean.methods
              });
              bean.addInterceptor('GuardTelemetryInterceptor', {
                from: './telemetry/guard-telemetry.interceptor',
                optionsExpression: "{ tag: 'guard-pointcut' }"
              });
            }
          }

          for (const bean of ctx.findBeans(
            b => b.decorators.includes('Singleton') && b.className === 'OrderProcessor'
          )) {
            bean.addMethodInterceptor(/^nonMatchingMethod$/, 'AuditMethodInterceptor');
            bean.addInterceptor('InlineProcessorInterceptor');
            // Omit `from` so BeanMetadataEditor auto-discovers AuditMethodInterceptor from scanned workspace exports
            bean.addMethodInterceptor(orderMutationPattern, 'AuditMethodInterceptor', {
              optionsExpression: "{ level: 'mutation' }"
            });
            bean.addMethodInterceptor('readHealth', 'AuditMethodInterceptor', {
              from: './src/telemetry/guard-telemetry.interceptor',
              optionsExpression: "{ level: 'health' }"
            });
          }
          for (const bean of ctx.findBeans(b => b.className === 'RootHealthProbe')) {
            bean.addInterceptor('GuardTelemetryInterceptor');
          }
        }
      };

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          checkoutRouteGuard: {
            canActivate(path: string): boolean;
            canActivateChild(path: string): boolean;
            helperStatus(): string;
          };
          orderProcessor: {
            submitOrder(sku: string): string;
            cancelOrder(sku: string): string;
            readHealth(): string;
          };
          guardTelemetryInterceptor: { events: readonly string[] };
          auditMethodInterceptor: { methodCalls: readonly string[] };
        };
      }>({
        extensions: [pointcutExtension]
      });

      ws.assertTypechecksCleanly();

      expect(inspectedSnapshots).toEqual([
        {
          className: 'CheckoutRouteGuard',
          supertypes: ['AbstractFeatureGuard', 'ChildRouteGuard', 'AppRouteGuard', 'SecondaryGuardMarker'],
          decorators: ['Singleton', 'RouteMarker'],
          methods: ['canActivate', 'canActivateChild', 'helperStatus']
        }
      ]);

      const container = mod.createAppContainer();
      expect(container.checkoutRouteGuard.canActivate('/app/invoices')).toBe(true);
      expect(container.checkoutRouteGuard.canActivateChild('/app/blocked')).toBe(false);
      expect(container.checkoutRouteGuard.helperStatus()).toBe('ok');
      expect(container.guardTelemetryInterceptor.events).toEqual([
        'guard-pointcut:canActivate->true',
        'guard-pointcut:canActivateChild->false',
        'guard-pointcut:helperStatus->ok'
      ]);

      expect(container.orderProcessor.submitOrder('SKU-1')).toBe('submitted:SKU-1');
      expect(container.orderProcessor.cancelOrder('SKU-1')).toBe('cancelled:SKU-1');
      expect(container.orderProcessor.readHealth()).toBe('green');
      expect(container.auditMethodInterceptor.methodCalls).toEqual([
        'mutation:submitOrder',
        'mutation:cancelOrder',
        'health:readHealth'
      ]);
    });

    it('supports pointcut interceptors imported from external SPI packages via package specifier', async () => {
      const spiPkg = createWorkspace();
      linkContainerIntoWorkspace(spiPkg.rootDir);
      spiPkg.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/pointcut-aop',
          version: '1.0.0',
          type: 'module',
          main: './src/index.ts',
          cdi: './cdi-spi.json'
        })
      );
      spiPkg.writeFile(
        'src/index.ts',
        `
        import { type InvocationContext, type MethodInterceptor, Singleton } from '@sateen/cdi';

        @Singleton()
        export class ExternalMetricsInterceptor implements MethodInterceptor {
          public count = 0;

          public intercept(ctx: InvocationContext): unknown {
            this.count += 1;
            return ctx.proceed();
          }
        }
      `
      );
      generateSpiManifest({ rootDir: spiPkg.rootDir });

      const appWs = createWorkspace();
      linkContainerIntoWorkspace(appWs.rootDir);
      const acmeDir = path.join(appWs.rootDir, 'node_modules/@acme');
      fs.mkdirSync(acmeDir, { recursive: true });
      fs.symlinkSync(spiPkg.rootDir, path.join(acmeDir, 'pointcut-aop'), 'dir');
      appWs.writeFile(
        'package.json',
        JSON.stringify({
          name: 'pointcut-consumer-app',
          version: '1.0.0',
          type: 'module',
          dependencies: {
            '@acme/pointcut-aop': '1.0.0'
          }
        })
      );
      appWs.writeFile(
        'src/catalog-service.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import { ExternalBaseAdapter } from '@uninstalled/base-pkg';

        export interface CatalogQuery<ItemType> {
          list(): readonly ItemType[];
        }

        export class CyclicDraft extends CyclicDraft {}

        @Singleton()
        export class DefaultCatalogService extends ExternalBaseAdapter implements CatalogQuery<string> {
          public list(): readonly string[] {
            return ['alpha', 'beta'];
          }
        }
      `
      );

      let recordedSupertypes: readonly string[] = [];
      let recordedMethods: readonly string[] = [];
      const ext: CdiExtension = {
        name: 'spi-pointcut',
        enhancement(ctx) {
          for (const draft of ctx.findBeans(b => b.className === 'CyclicDraft')) {
            void draft.methods;
            draft.veto();
          }
          for (const bean of ctx.findBeans(b => b.supertypes.includes('CatalogQuery'))) {
            recordedSupertypes = bean.supertypes;
            recordedMethods = bean.methods;
            // Omit `from` so BeanMetadataEditor resolves `pkg://@acme/pointcut-aop` directly from SPI exports
            bean.addInterceptor('ExternalMetricsInterceptor');
          }
        }
      };

      const generated = generateContainer({
        rootDir: appWs.rootDir,
        extensions: [ext]
      });
      expect(recordedSupertypes).toContain('CatalogQuery');
      expect(recordedSupertypes).toContain('CatalogQuery<string>');
      expect(recordedSupertypes).toContain('ExternalBaseAdapter');
      expect(recordedMethods).toEqual(['list']);
      expect(generated.code).toContain("from '@acme/pointcut-aop'");

      // Also verify explicit package specifier, unresolved relative fallback, and MISSING_BINDING error when interceptor is absent
      const unresolvedRelExt: CdiExtension = {
        name: 'unresolved-rel-pointcut',
        enhancement(ctx) {
          for (const bean of ctx.findBeans(b => b.className === 'DefaultCatalogService')) {
            bean.addInterceptor('GhostRelativeInterceptor', { from: './missing-local-interceptor' });
          }
        }
      };
      expect(() =>
        generateContainer({
          rootDir: appWs.rootDir,
          extensions: [unresolvedRelExt]
        })
      ).toThrowError(CdiDeploymentError);

      const missingExt: CdiExtension = {
        name: 'missing-pointcut-interceptor',
        enhancement(ctx) {
          for (const bean of ctx.findBeans(b => b.className === 'DefaultCatalogService')) {
            bean.addInterceptor('NonExistentGlobalInterceptor');
          }
        }
      };
      expect(() =>
        generateContainer({
          rootDir: appWs.rootDir,
          extensions: [missingExt]
        })
      ).toThrowError(/NonExistentGlobalInterceptor/);

      // Remove ExternalBaseAdapter + CyclicDraft and execute runtime SPI pointcut verification
      appWs.writeFile(
        'src/catalog-service.ts',
        `
        import { Singleton } from '@sateen/cdi';

        export interface CatalogQuery<ItemType> {
          list(): readonly ItemType[];
        }

        @Singleton()
        export class DefaultCatalogService implements CatalogQuery<string> {
          public list(): readonly string[] {
            return ['alpha', 'beta'];
          }
        }
      `
      );
      const explicitPkgExt: CdiExtension = {
        name: 'explicit-pkg-pointcut',
        enhancement(ctx) {
          for (const bean of ctx.findBeans(b => b.supertypes.includes('CatalogQuery'))) {
            bean.addInterceptor('ExternalMetricsInterceptor', { from: '@acme/pointcut-aop' });
          }
        }
      };
      const { mod } = await appWs.generateAndImport<{
        createAppContainer: () => {
          defaultCatalogService: { list(): readonly string[] };
          externalMetricsInterceptor: { count: number };
        };
      }>({ extensions: [explicitPkgExt] });

      const container = mod.createAppContainer();
      expect(container.defaultCatalogService.list()).toEqual(['alpha', 'beta']);
      expect(container.externalMetricsInterceptor.count).toBe(1);
    });
  });
});
