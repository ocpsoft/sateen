/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as containerPkg from '@sateen/cdi';
import { CdiDeploymentError } from '@sateen/cdi';
import { createIncrementalCompiler, loadProjectConfig } from '@sateen/cdi/codegen';
import * as esbuild from 'esbuild';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

const CONTAINER_SRC_ENTRY = path.resolve(import.meta.dirname, '../../packages/cdi/src/index.ts');

describe('Self-Shaking Code Generation, Composable LiteContainerScope Kernel, and Root-Reachability Pruning', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-self-shaking-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('feature-adaptive .gen.ts surface emission (observers, child scopes, plugin registry, and overrides)', () => {
    it('omits unused observer wiring, child-scope methods, plugin registry methods, and override branches while compiling under strict tsc', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/services.ts',
        `
        import {
          AssistedFactory,
          type Assisted,
          type CdiExternals,
          ContainerRoot,
          Decorator,
          type Delegate,
          Dependent,
          Lazy,
          type Named,
          Singleton
        } from '@sateen/cdi';

        export interface MinimalExternals extends CdiExternals {
          readonly regionCode: Named<string, 'regionCode'>;
        }

        export interface InvoiceFormatter {
          format(invoiceId: string): string;
        }

        @Singleton()
        export class PlainInvoiceFormatter implements InvoiceFormatter {
          public constructor(private readonly region: Named<string, 'regionCode'>) {}

          public format(invoiceId: string): string {
            return \`\${this.region}:\${invoiceId}\`;
          }
        }

        @Decorator()
        export class BracketInvoiceDecorator implements InvoiceFormatter {
          public constructor(private readonly delegate: Delegate<InvoiceFormatter>) {}

          public format(invoiceId: string): string {
            return \`[\${this.delegate.format(invoiceId)}]\`;
          }
        }

        export interface AsyncArchivePort {
          archive(invoiceId: string): Promise<string>;
        }

        @Singleton()
        @Lazy()
        export class S3AsyncArchiveAdapter implements AsyncArchivePort {
          public async archive(invoiceId: string): Promise<string> {
            return \`s3:\${invoiceId}\`;
          }
        }

        @Decorator()
        export class AuditedAsyncArchiveDecorator implements AsyncArchivePort {
          public constructor(private readonly delegate: Delegate<AsyncArchivePort>) {}

          public async archive(invoiceId: string): Promise<string> {
            return \`audit(\${await this.delegate.archive(invoiceId)})\`;
          }
        }

        @Dependent()
        export class EphemeralStampGenerator {
          public nextStamp(): string {
            return 'STAMP-1';
          }
        }

        @Dependent()
        @Lazy()
        export class LazyDependentReportBuilder {
          public buildTitle(): string {
            return 'LAZY-DEP-REPORT';
          }
        }

        export class InvoiceLineItem {
          public constructor(
            public readonly formatter: InvoiceFormatter,
            public readonly sku: Assisted<string>
          ) {}
        }

        @AssistedFactory()
        export abstract class InvoiceLineItemFactory {
          public abstract create(sku: string): InvoiceLineItem;
        }

        @ContainerRoot('LeanBilling')
        @Singleton()
        export class InvoiceBillingController {
          public constructor(
            public readonly formatter: InvoiceFormatter,
            public readonly stamps: EphemeralStampGenerator,
            public readonly lineFactory: InvoiceLineItemFactory
          ) {}
        }
      `
      );

      const leanGen = ws.generate({
        output: 'src/cdi-container.gen.ts',
        emitPluginRegistry: false,
        emitOverrides: false
      });

      // 1. No observers exist -> registerAppObservers & registerLeanBillingObservers omitted
      expect(leanGen.code).not.toContain('registerAppObservers');
      expect(leanGen.code).not.toContain('registerLeanBillingObservers');

      // 2. Zero custom scopes -> beginScope / runScope omitted on both root and slice containers
      expect(leanGen.code).not.toContain('beginScope');
      expect(leanGen.code).not.toContain('runScope');

      // 3. emitPluginRegistry: false -> registerPlugin / getPlugins and plugin contract type imports omitted
      expect(leanGen.code).not.toContain('registerPlugin');
      expect(leanGen.code).not.toContain('getPlugins');
      expect(leanGen.code).not.toContain('PluginContract');
      expect(leanGen.code).not.toContain('RuntimePluginRegistration');
      expect(leanGen.code).not.toContain('QualifierFilter');

      // 4. emitOverrides: false -> AppOverrides / LeanBillingOverrides and .overrides?. checks omitted
      expect(leanGen.code).not.toContain('AppOverrides');
      expect(leanGen.code).not.toContain('LeanBillingOverrides');
      expect(leanGen.code).not.toContain('.overrides');

      // 5. Minimal container imports createLiteContainerScope instead of createContainerScope
      expect(leanGen.code).toContain('createLiteContainerScope');
      expect(leanGen.code).not.toContain('createContainerScope');

      // 6. Strict TypeScript check with noUnusedLocals + noUnusedParameters + verbatimModuleSyntax
      ws.writeFile(
        'tsconfig.strict-lean.json',
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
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
              '@sateen/cdi': [CONTAINER_SRC_ENTRY]
            }
          },
          include: ['src']
        })
      );
      const cfgFile = ts.readConfigFile(path.join(ws.rootDir, 'tsconfig.strict-lean.json'), p =>
        fs.readFileSync(p, 'utf8')
      );
      const parsedCfg = ts.parseJsonConfigFileContent(cfgFile.config, ts.sys, ws.rootDir);
      const program = ts.createProgram(parsedCfg.fileNames, parsedCfg.options);
      const diagnostics = ts.getPreEmitDiagnostics(program);
      expect(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);

      // 7. Execute generated container, decorated sync/async interfaces, @Dependent resolvers, and @AssistedFactory
      const { mod } = await ws.generateAndImport<{
        createAppContainer: (externals: { regionCode: string }) => {
          invoiceBillingController: {
            formatter: { format(id: string): string };
            stamps: { nextStamp(): string };
            lineFactory: { create(sku: string): { sku: string; formatter: { format(id: string): string } } };
          };
          scope: unknown;
          dispose(): Promise<void>;
        };
        bootstrapLeanBillingContainer: (externals: { regionCode: string }) => Promise<{
          invoiceBillingController: { formatter: { format(id: string): string } };
          dispose(): Promise<void>;
        }>;
        resolveAsyncArchivePortAsync: (scope: unknown) => Promise<{ archive(id: string): Promise<string> }>;
        resolveLazyDependentReportBuilderAsync: (scope: unknown) => Promise<{ buildTitle(): string }>;
      }>({
        emitPluginRegistry: false,
        emitOverrides: false
      });

      const app = mod.createAppContainer({ regionCode: 'EU' });
      expect(app.invoiceBillingController.formatter.format('INV-9')).toBe('[EU:INV-9]');
      expect(app.invoiceBillingController.stamps.nextStamp()).toBe('STAMP-1');
      expect(app.invoiceBillingController.lineFactory.create('SKU-42').sku).toBe('SKU-42');
      const archivePort = await mod.resolveAsyncArchivePortAsync(app.scope);
      expect(await archivePort.archive('INV-9')).toBe('audit(s3:INV-9)');
      const lazyDep = await mod.resolveLazyDependentReportBuilderAsync(app.scope);
      expect(lazyDep.buildTitle()).toBe('LAZY-DEP-REPORT');
      expect('beginScope' in app).toBe(false);
      expect('registerPlugin' in app).toBe(false);
      await app.dispose();

      const sliceApp = await mod.bootstrapLeanBillingContainer({ regionCode: 'US' });
      expect(sliceApp.invoiceBillingController.formatter.format('INV-1')).toBe('[US:INV-1]');
      await sliceApp.dispose();

      // 8. Opting in to emitChildScopes: true on a 0-custom-scope graph restores beginScope/runScope + full scope kernel
      const childOptIn = ws.generate({
        output: 'src/cdi-container.gen.ts',
        emitChildScopes: true,
        emitPluginRegistry: false,
        emitOverrides: false
      });
      expect(childOptIn.code).toContain('beginScope');
      expect(childOptIn.code).toContain('runScope');
      expect(childOptIn.code).toContain('createContainerScope');
    });
  });

  describe('composable LiteContainerScope runtime kernel and esbuild 0-byte subsystem elimination', () => {
    it('eliminates HierarchicalScopedEventBus, ScopedPluginRegistry, ScopedDependentLifecycleTracker, and LexicalScopeStorage from esbuild bundles', async () => {
      const ws = createWorkspace();
      ws.writeFile('package.json', JSON.stringify({ name: 'lite-kernel-bundle', type: 'module', sideEffects: false }));
      ws.writeFile(
        'src/order-service.ts',
        `
        import { PostConstruct, PreDestroy, Singleton } from '@sateen/cdi';

        export const lifecycleTrace: string[] = [];

        @Singleton()
        export class OrderLedgerRepository {
          public record(orderId: string): string {
            return \`ledger:\${orderId}\`;
          }
        }

        @Singleton()
        export class OrderFulfillmentService {
          public constructor(private readonly ledger: OrderLedgerRepository) {}

          @PostConstruct()
          public onInit(): void {
            lifecycleTrace.push('init:fulfillment');
          }

          @PreDestroy()
          public onDestroy(): void {
            lifecycleTrace.push('destroy:fulfillment');
          }

          public fulfill(orderId: string): string {
            return \`fulfilled(\${this.ledger.record(orderId)})\`;
          }
        }
      `
      );

      ws.generate({
        emitPluginRegistry: false,
        emitOverrides: false
      });

      const entryPath = ws.writeFile(
        'src/bundle-entry.ts',
        `
        import { bootstrapAppContainer } from './.cdi/index.gen';
        import { lifecycleTrace } from './order-service';

        export async function executeMinimalWorkflow(): Promise<{ output: string; trace: readonly string[] }> {
          const container = await bootstrapAppContainer();
          const output = container.orderFulfillmentService.fulfill('ORD-500');
          await container.dispose();
          return { output, trace: [...lifecycleTrace] };
        }
      `
      );

      const bundle = await esbuild.build({
        entryPoints: [entryPath],
        bundle: true,
        format: 'esm',
        platform: 'neutral',
        target: 'es2022',
        treeShaking: true,
        write: false,
        alias: {
          '@sateen/cdi': CONTAINER_SRC_ENTRY
        }
      });

      const bundledJs = bundle.outputFiles[0]?.text ?? '';
      expect(bundledJs).toContain('LiteContainerScope');
      expect(bundledJs).not.toContain('DefaultContainerScope');
      expect(bundledJs).not.toContain('HierarchicalScopedEventBus');
      expect(bundledJs).not.toContain('ScopedPluginRegistry');
      expect(bundledJs).not.toContain('ScopedDependentLifecycleTracker');
      expect(bundledJs).not.toContain('LexicalScopeStorage');
      expect(bundledJs).not.toContain('node:async_hooks');

      const outBundlePath = ws.writeFile('dist/minimal-bundle.mjs', bundledJs);
      const bundledMod = (await import(pathToFileURL(outBundlePath).href)) as {
        executeMinimalWorkflow(): Promise<{ output: string; trace: readonly string[] }>;
      };
      const result = await bundledMod.executeMinimalWorkflow();
      expect(result.output).toBe('fulfilled(ledger:ORD-500)');
      expect(result.trace).toEqual(['init:fulfillment', 'destroy:fulfillment']);
    });

    it('enforces caching, async deduplication, lifecycle ordering, host context wrapping, and capability guards on createLiteContainerScope', async () => {
      const createLite = (
        containerPkg as unknown as {
          createLiteContainerScope?: <Ext extends object = Record<string, never>>(
            externals?: Ext
          ) => containerPkg.ContainerScope<Ext>;
        }
      ).createLiteContainerScope;
      expect(typeof createLite).toBe('function');
      if (createLite === undefined) {
        return;
      }

      const log: string[] = [];
      const scope = createLite({ endpoint: 'https://payments.internal' });
      expect(scope.scopeName).toBe('singleton');
      expect(scope.externals.endpoint).toBe('https://payments.internal');
      expect(scope.hasScope('singleton')).toBe(true);
      expect(scope.hasScope('request')).toBe(false);

      const tokenSync = Symbol('syncBean');
      expect(scope.hasInstance(tokenSync)).toBe(false);

      // Host instantiation wrapper + flushSyncInits (sync + async queued hooks)
      const wrapperEvents: string[] = [];
      scope.setHostInstantiationWrapper(fn => {
        wrapperEvents.push('wrapped');
        return fn();
      });

      const val1 = scope.getOrCreate(tokenSync, s => {
        s.registerInit(() => {
          log.push('sync-init');
        });
        s.registerInit(async () => {
          await Promise.resolve();
          log.push('async-init');
        });
        s.registerDisposable(() => {
          log.push('dispose-first');
        });
        s.registerDisposable(async () => {
          await Promise.resolve();
          log.push('dispose-second');
        });
        return { url: s.externals.endpoint };
      });
      expect(scope.hasInstance(tokenSync)).toBe(true);
      expect(scope.hasInstance(tokenSync, 'request')).toBe(false);
      expect(scope.getOrCreate(tokenSync, () => ({ url: 'other' }))).toBe(val1);

      scope.flushSyncInits();
      expect(log).toEqual(['sync-init']);
      await scope.init();
      expect(log).toEqual(['sync-init', 'async-init']);

      // Clear host wrapper and verify direct execution + dependent helpers
      scope.setHostInstantiationWrapper(undefined);
      expect(scope.trackDependentInstance(() => 'dep-sync')).toBe('dep-sync');
      expect(await scope.trackDependentInstanceAsync(async () => 'dep-async')).toBe('dep-async');
      await scope.destroyInstance({});
      expect(scope.getPlugins('AnyContract')).toEqual([]);
      expect(scope.getPluginCandidates('AnyContract')).toEqual([]);

      // Circular dependency & unknown targetScope guards
      const tokenCycle = Symbol('cycleBean');
      expect(() => scope.getOrCreate(tokenCycle, s => s.getOrCreate(tokenCycle, () => 'unreachable'))).toThrowError(
        CdiDeploymentError
      );
      expect(() => scope.getOrCreate(Symbol('reqBean'), () => 1, 'request')).toThrowError(CdiDeploymentError);
      await expect(scope.getOrCreateAsync(Symbol('reqAsync'), async () => 1, 'request')).rejects.toThrowError(
        CdiDeploymentError
      );

      // Concurrent getOrCreateAsync deduplication + warm cache hit
      const tokenAsync = Symbol('asyncBean');
      let asyncCalls = 0;
      const [a1, a2] = await Promise.all([
        scope.getOrCreateAsync(tokenAsync, async () => {
          asyncCalls += 1;
          await Promise.resolve();
          return { seq: asyncCalls };
        }),
        scope.getOrCreateAsync(tokenAsync, async () => {
          asyncCalls += 1;
          return { seq: asyncCalls };
        })
      ]);
      expect(a1).toBe(a2);
      expect(asyncCalls).toBe(1);
      expect(await scope.getOrCreateAsync(tokenAsync, async () => ({ seq: 99 }))).toBe(a1);

      // Disabled subsystem methods throw CONFIGURATION_ERROR on LiteContainerScope
      expect(() => scope.registerObserver('Ch', () => {})).toThrowError(CdiDeploymentError);
      expect(() => scope.getEventEmitter('Ch')).toThrowError(CdiDeploymentError);
      await expect(scope.registerPlugin('Contract', { instance: {} })).rejects.toThrowError(CdiDeploymentError);
      expect(() => scope.createChildScope('request')).toThrowError(CdiDeploymentError);
      await expect(scope.runScope('request', () => 1)).rejects.toThrowError(CdiDeploymentError);

      // AsyncDisposable / idempotent reverse disposal + post-dispose guards
      await scope[Symbol.asyncDispose]();
      await scope.dispose();
      expect(log).toEqual(['sync-init', 'async-init', 'dispose-second', 'dispose-first']);
      expect(wrapperEvents.length).toBeGreaterThan(0);

      expect(() => scope.getOrCreate(Symbol('afterDispose'), () => 1)).toThrowError(CdiDeploymentError);
      await expect(scope.getOrCreateAsync(Symbol('afterDisposeAsync'), async () => 1)).rejects.toThrowError(
        CdiDeploymentError
      );

      const zeroArgScope = createLite();
      expect(zeroArgScope.externals).toEqual({});
      await zeroArgScope.dispose();
    });
  });

  describe('opt-in root-reachability bean pruning via roots and pruneUnreachable', () => {
    it('prunes unreachable beans, unused externals, unfired observers, dead type imports, and unreachable scopes while preserving full transitive closures', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'package.json',
        JSON.stringify({ name: 'root-pruning-fixture', type: 'module', sideEffects: false })
      );
      ws.writeFile(
        'src/reachable-checkout.ts',
        `
        import {
          AssistedFactory,
          type Assisted,
          bindInterceptor,
          type CdiExternals,
          type ConstructInvocationContext,
          Decorator,
          type Delegate,
          Disposes,
          type EventEmitter,
          type Instance,
          type InvocationContext,
          MapKey,
          type MethodInterceptor,
          type Named,
          Observes,
          Produces,
          Singleton,
          UseInterceptor
        } from '@sateen/cdi';

        export interface ActiveExternals extends CdiExternals {
          readonly gatewayUrl: Named<string, 'gatewayUrl'>;
        }

        export interface ReceiptDto {
          readonly id: string;
        }

        export class OrderSettledEvent {
          public constructor(public readonly orderId: string) {}
        }

        @Singleton()
        export class ActiveTraceInterceptor implements MethodInterceptor<void> {
          public intercept(ctx: InvocationContext<void>): unknown {
            return \`traced(\${String(ctx.proceed())})\`;
          }
        }
        export const Traced = bindInterceptor(ActiveTraceInterceptor);

        @Singleton()
        export class ActiveConstructInterceptor implements MethodInterceptor<void> {
          public aroundConstruct(ctx: ConstructInvocationContext<void>): object {
            return ctx.proceed() as object;
          }
        }

        export interface TaxRule {
          rate(): number;
        }

        @Singleton()
        @MapKey('standard')
        export class StandardTaxRule implements TaxRule {
          public rate(): number {
            return 5;
          }
        }

        @Decorator()
        export class ScaledTaxRuleDecorator implements TaxRule {
          public constructor(private readonly delegate: Delegate<TaxRule>) {}

          public rate(): number {
            return this.delegate.rate() + 1;
          }
        }

        export interface PaymentPort {
          settle(orderId: string): string;
        }

        @Singleton()
        @UseInterceptor(ActiveConstructInterceptor)
        export class GatewayPaymentAdapter implements PaymentPort {
          public constructor(private readonly url: Named<string, 'gatewayUrl'>) {}

          @Traced()
          public settle(orderId: string): string {
            return \`settled:\${orderId}@\${this.url}\`;
          }
        }

        @Decorator()
        export class PrefixPaymentDecorator implements PaymentPort {
          public constructor(private readonly delegate: Delegate<PaymentPort>) {}

          public settle(orderId: string): string {
            return \`dec[\${this.delegate.settle(orderId)}]\`;
          }
        }

        @Singleton()
        export class ReceiptProducerHost {
          public static disposedCount = 0;

          @Produces()
          @Singleton()
          public createTemplate(): ReceiptDto {
            return { id: 'TPL-1' };
          }

          @Disposes()
          public closeTemplate(_dto: ReceiptDto): void {
            ReceiptProducerHost.disposedCount += 1;
          }
        }

        export class SettlementTicket {
          public constructor(
            public readonly template: ReceiptDto,
            public readonly refCode: Assisted<string>
          ) {}
        }

        @AssistedFactory()
        export abstract class SettlementTicketFactory {
          public abstract issue(refCode: string): SettlementTicket;
        }

        @Singleton()
        export class ReachableSettlementObserver {
          public readonly seen: string[] = [];

          @Observes()
          public onSettled(event: OrderSettledEvent): void {
            this.seen.push(event.orderId);
          }
        }

        @Singleton()
        export class CheckoutRootController {
          public constructor(
            public readonly payment: PaymentPort,
            public readonly rules: readonly TaxRule[],
            public readonly ruleMap: ReadonlyMap<string, TaxRule>,
            public readonly ruleInstance: Instance<TaxRule>,
            public readonly tickets: SettlementTicketFactory,
            private readonly settledEvents: EventEmitter<OrderSettledEvent>
          ) {}

          public completeOrder(orderId: string): string {
            const out = this.payment.settle(orderId);
            this.settledEvents.fire(new OrderSettledEvent(orderId));
            return \`\${out}|tax=\${this.rules[0]?.rate() ?? 0}|\${this.tickets.issue('REF-1').template.id}\`;
          }
        }
      `
      );

      ws.writeFile(
        'src/unreachable-subsystem.ts',
        `
        import {
          type CdiExternals,
          type Named,
          Observes,
          PostConstruct,
          Produces,
          RequestScoped,
          Singleton
        } from '@sateen/cdi';

        export interface DeadExternals extends CdiExternals {
          readonly unusedWarehouseToken: Named<string, 'unusedWarehouseToken'>;
        }

        export interface DeadWarehousePayload {
          readonly bin: string;
        }

        export class UnfiredInventoryEvent {
          public constructor(public readonly sku: string) {}
        }

        @Singleton()
        export class UnreachableWarehouseProducer {
          @Produces()
          @Singleton()
          public produceDeadPayload(): DeadWarehousePayload {
            return { bin: 'DEAD-BIN' };
          }
        }

        @RequestScoped()
        export class UnreachableRequestContextBean {
          public readonly label = 'DEAD_REQUEST_BEAN';
        }

        @Singleton()
        export class UnreachableAsyncBootSingleton {
          public static readonly DEAD_MARKER = 'UNREACHABLE_WAREHOUSE_PAYLOAD_999';

          public constructor(private readonly _secret: Named<string, 'unusedWarehouseToken'>) {}

          @PostConstruct()
          public async warmDeadCache(): Promise<void> {
            await Promise.resolve();
          }
        }

        @Singleton()
        export class UnfiredInventoryObserver {
          @Observes()
          public onInventory(_event: UnfiredInventoryEvent): void {}
        }
      `
      );

      const prunedGen = ws.generate({
        output: 'src/cdi-container.gen.ts',
        roots: ['CheckoutRootController', 'PaymentPort'],
        emitPluginRegistry: false,
        emitOverrides: false
      });

      // Unreachable module, beans, unused external, unused type import, and unreachable request/async-init traits are completely pruned!
      expect(prunedGen.code).not.toContain('unreachable-subsystem');
      expect(prunedGen.code).not.toContain('UnreachableAsyncBootSingleton');
      expect(prunedGen.code).not.toContain('UnreachableRequestContextBean');
      expect(prunedGen.code).not.toContain('UnreachableWarehouseProducer');
      expect(prunedGen.code).not.toContain('DeadWarehousePayload');
      expect(prunedGen.code).not.toContain('UnfiredInventoryObserver');
      expect(prunedGen.code).not.toContain('unusedWarehouseToken');
      expect(prunedGen.code).not.toContain('beginScope');
      // Because UnreachableAsyncBootSingleton was pruned, synchronous createAppContainer is restored!
      expect(prunedGen.code).toContain('export /* @__PURE__ */ function createAppContainer');

      // Reachable closure (producer host, decorator, interceptor, assisted factory + target, fired-event observer) is intact
      expect(prunedGen.code).toContain('ReceiptProducerHost');
      expect(prunedGen.code).toContain('PrefixPaymentDecorator');
      expect(prunedGen.code).toContain('ActiveTraceInterceptor');
      expect(prunedGen.code).toContain('ReachableSettlementObserver');

      // Strict tsc check (`noUnusedLocals: true` proves DeadWarehousePayload was NOT emitted as an unused import type!)
      ws.writeFile(
        'tsconfig.strict-pruned.json',
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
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
              '@sateen/cdi': [CONTAINER_SRC_ENTRY]
            }
          },
          include: ['src/cdi-container.gen.ts', 'src/reachable-checkout.ts']
        })
      );
      const cfgFile = ts.readConfigFile(path.join(ws.rootDir, 'tsconfig.strict-pruned.json'), p =>
        fs.readFileSync(p, 'utf8')
      );
      const parsedCfg = ts.parseJsonConfigFileContent(cfgFile.config, ts.sys, ws.rootDir);
      const program = ts.createProgram(parsedCfg.fileNames, parsedCfg.options);
      expect(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual(
        []
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: (externals: { gatewayUrl: string }) => {
          checkoutRootController: { completeOrder(orderId: string): string };
          reachableSettlementObserver: { seen: readonly string[] };
          dispose(): Promise<void>;
        };
      }>({
        roots: ['CheckoutRootController', 'PaymentPort'],
        emitPluginRegistry: false,
        emitOverrides: false
      });

      //Notice gatewayUrl is the ONLY required external (unusedWarehouseToken was pruned!)
      const container = mod.createAppContainer({ gatewayUrl: 'https://pay.example' });
      expect(container.checkoutRootController.completeOrder('ORD-77')).toBe(
        'dec[traced(settled:ORD-77@https://pay.example)]|tax=6|TPL-1'
      );
      expect(container.reachableSettlementObserver.seen).toEqual(['ORD-77']);
      await container.dispose();

      // Explicit pruneUnreachable: false disables pruning even when roots is present
      const unprunedGen = ws.generate({
        output: 'src/cdi-container.gen.ts',
        roots: ['CheckoutRootController'],
        pruneUnreachable: false
      });
      expect(unprunedGen.code).toContain('UnreachableAsyncBootSingleton');
    });

    it('supports slice-seeded pruneUnreachable: true, beans.json roots, incremental cache invalidation, and clear CONFIGURATION_ERROR diagnostics', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/slices-and-dead.ts',
        `
        import {
          type CdiScopeExternals,
          ContainerRoot,
          Decorator,
          type Delegate,
          type Named,
          Primary,
          Scoped,
          Singleton
        } from '@sateen/cdi';

        export interface OrderEntity {
          readonly id: string;
        }

        export interface DeadArchiveEntity {
          readonly code: string;
        }

        export interface AuditScopeExternals extends CdiScopeExternals<'audit'> {
          readonly actorId: Named<string, 'actorId'>;
        }

        export interface DeadScopeExternals extends CdiScopeExternals<'deadScope'> {
          readonly deadKey?: Named<string, 'deadKey'>;
        }

        export interface Repository<ItemType> {
          count(sample?: ItemType): number;
        }

        @Singleton()
        export class MemoryRepository<ItemType> implements Repository<ItemType> {
          public count(): number {
            return 1;
          }
        }

        @Decorator()
        export class AuditedRepoDecorator<ItemType> implements Repository<ItemType> {
          public constructor(private readonly delegate: Delegate<Repository<ItemType>>) {}

          public count(sample?: ItemType): number {
            return this.delegate.count(sample) + 10;
          }
        }

        export interface AmbiguousPort {
          run(): string;
        }

        @Singleton()
        export class AmbiguousAlpha implements AmbiguousPort {
          public run(): string { return 'a'; }
        }

        @Singleton()
        export class AmbiguousBeta implements AmbiguousPort {
          public run(): string { return 'b'; }
        }

        export abstract class AbstractProcessorBase {
          public abstract process(): string;
        }

        @Scoped('audit')
        export class ReachableAuditScopedTracker {
          public constructor(public readonly actor: Named<string, 'actorId'>) {}
        }

        @ContainerRoot('PublicApi')
        @Singleton()
        @Primary()
        export class ConcretePublicApiProcessor extends AbstractProcessorBase {
          public constructor(public readonly orderRepo: Repository<OrderEntity>) {
            super();
          }

          public process(): string {
            return \`public-ok:\${this.orderRepo.count()}\`;
          }
        }

        @Singleton()
        export class UnreferencedBackofficeJob {
          public constructor(public readonly deadRepo: Repository<DeadArchiveEntity>) {}

          public execute(): string {
            return 'dead-job';
          }
        }
      `
      );

      // 1. pruneUnreachable: true with @ContainerRoot slice prunes UnreferencedBackofficeJob & DeadArchiveEntity specialization
      const compiler = createIncrementalCompiler({
        rootDir: ws.rootDir,
        output: 'src/cdi-container.gen.ts',
        pruneUnreachable: true
      });
      const first = compiler.compile();
      expect(first.beanCount).toBe(3);
      expect(first.code).toContain('ConcretePublicApiProcessor');
      expect(first.code).toContain('AuditedRepoDecorator_OrderEntity');
      expect(first.code).not.toContain('UnreferencedBackofficeJob');
      expect(first.code).not.toContain('DeadArchiveEntity');

      // 2. Incremental cache invalidates when toggling pruneUnreachable or roots
      const second = compiler.compile({ pruneUnreachable: false });
      expect(second.diagnostics.graphRebuilt).toBe(true);
      expect(second.beanCount).toBe(9);
      expect(second.code).toContain('UnreferencedBackofficeJob');

      // 3. Specialized generic contract, abstract class, and custom-scoped roots via beans.json + loadProjectConfig
      ws.writeFile(
        'beans.json',
        JSON.stringify({
          roots: ['Repository<OrderEntity>', 'AbstractProcessorBase', 'ReachableAuditScopedTracker'],
          pruneUnreachable: true
        })
      );
      const loadedCfg = loadProjectConfig(ws.rootDir);
      expect(loadedCfg.roots).toEqual([
        'Repository<OrderEntity>',
        'AbstractProcessorBase',
        'ReachableAuditScopedTracker'
      ]);
      expect(loadedCfg.pruneUnreachable).toBe(true);
      const fromBeansJson = compiler.compile({ ...loadedCfg, output: 'src/cdi-container.gen.ts' });
      expect(fromBeansJson.beanCount).toBe(4);
      expect(fromBeansJson.code).toContain('AppAuditScopeExternals');
      expect(fromBeansJson.code).not.toContain('AppDeadScopeScopeExternals');

      // 4. Configuration error diagnostics for invalid root pruning configs
      expect(() => ws.generate({ roots: [] })).toThrowError(CdiDeploymentError);
      expect(() => ws.generate({ roots: ['NonExistentRootBean'] })).toThrowError(CdiDeploymentError);
      expect(() => ws.generate({ roots: ['AmbiguousPort'] })).toThrowError(CdiDeploymentError);

      const wsNoSlices = createWorkspace();
      wsNoSlices.writeFile(
        'src/no-slices.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class StandaloneBean {}
      `
      );
      expect(() => wsNoSlices.generate({ pruneUnreachable: true })).toThrowError(CdiDeploymentError);
    });
  });
});
