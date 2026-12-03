/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { TsAstSourceParser, WorkspaceModuleResolver } from '@sateen/cdi/codegen';
import { TestDeployment } from '@sateen/test-harness';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

const CONTAINER_SRC_ENTRY = path.resolve(import.meta.dirname, '../../packages/cdi/src/index.ts');

describe('Real-World Legacy TypeScript AST Hardening', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-legacy-ast-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('constructor default parameter values across eager, middle-slot, external-bound, and @Lazy() beans', () => {
    it('treats untyped and typed constructor default parameters as optional dependencies and activates JavaScript default values when unbound across codegen and TestDeployment', async () => {
      const ws = createWorkspace();
      const filePath = ws.writeFile(
        'src/default-ctor-params.ts',
        `
        import {
          type AsyncProvider,
          type CdiExternals,
          Lazy,
          type Named,
          Singleton
        } from '@sateen/cdi';

        export interface AppExternals extends CdiExternals {
          readonly configuredChunkSize?: Named<number, 'configuredChunkSize'>;
        }

        export class UnmanagedClockFallback {
          public nowIso(): string {
            return '2026-01-01T00:00:00Z';
          }
        }

        @Singleton()
        export class InvoiceRepository {
          public count(): number {
            return 42;
          }
        }

        @Singleton()
        export class AuditLogger {
          public readonly entries: string[] = [];
          public record(entry: string): void {
            this.entries.push(entry);
          }
        }

        @Singleton()
        export class TrailingDefaultsProcessor {
          public readonly seenArgCount: number;
          public readonly retries: number;

          public constructor(
            public readonly repo: InvoiceRepository,
            public readonly batchSize = 100,
            public readonly minDelta = -5,
            public readonly maxBytes = 4096n,
            public readonly prefix = 'INV',
            public readonly versionTag = \`v1\`,
            public readonly autoCommit = true,
            public readonly dryRun = false,
            public readonly clock = new UnmanagedClockFallback(),
            { retries } = { retries: 2 }
          ) {
            this.seenArgCount = arguments.length;
            this.retries = retries;
          }
        }

        @Singleton()
        export class MiddleDefaultProcessor {
          public constructor(
            public readonly repo: InvoiceRepository,
            public readonly batchSize = 75,
            public readonly audit: AuditLogger,
            public readonly configuredChunk: Named<number, 'configuredChunkSize'> = 250
          ) {}
        }

        @Lazy()
        @Singleton()
        export class LazyReportArchiver {
          public constructor(
            public readonly repo: InvoiceRepository,
            public readonly retentionDays = 90,
            public readonly format = 'parquet'
          ) {}
        }

        @Singleton()
        export class ArchiveTrigger {
          public constructor(public readonly loadArchiver: AsyncProvider<LazyReportArchiver>) {}
        }
      `
      );

      const { mod, result } = await ws.generateAndImport<{
        createAppContainer: (externals?: { configuredChunkSize?: number }) => {
          trailingDefaultsProcessor: {
            seenArgCount: number;
            repo: { count(): number };
            batchSize: number;
            minDelta: number;
            maxBytes: bigint;
            prefix: string;
            versionTag: string;
            autoCommit: boolean;
            dryRun: boolean;
            clock: { nowIso(): string };
            retries: number;
          };
          middleDefaultProcessor: {
            repo: { count(): number };
            batchSize: number;
            audit: { record(entry: string): void; entries: string[] };
            configuredChunk: number;
          };
          archiveTrigger: {
            loadArchiver: () => Promise<{ retentionDays: number; format: string; repo: { count(): number } }>;
          };
          dispose(): Promise<void>;
        };
      }>({ discoveryMode: 'annotated' });

      ws.assertTypechecksCleanly({ '@sateen/cdi': [CONTAINER_SRC_ENTRY] });

      // Trailing unbound default parameters are omitted rather than passing trailing undefined literals
      expect(result.code).toContain('new TrailingDefaultsProcessor(resolveInvoiceRepository(currentScope))');

      // 1. Unbound externals: all trailing and middle JS default values activate cleanly
      const unboundContainer = mod.createAppContainer({});
      const trailing = unboundContainer.trailingDefaultsProcessor;
      expect(trailing.seenArgCount).toBe(1);
      expect(trailing.repo.count()).toBe(42);
      expect(trailing.batchSize).toBe(100);
      expect(trailing.minDelta).toBe(-5);
      expect(trailing.maxBytes).toBe(4096n);
      expect(trailing.prefix).toBe('INV');
      expect(trailing.versionTag).toBe('v1');
      expect(trailing.autoCommit).toBe(true);
      expect(trailing.dryRun).toBe(false);
      expect(trailing.clock.nowIso()).toBe('2026-01-01T00:00:00Z');
      expect(trailing.retries).toBe(2);

      const middle = unboundContainer.middleDefaultProcessor;
      expect(middle.repo.count()).toBe(42);
      expect(middle.batchSize).toBe(75);
      expect(middle.configuredChunk).toBe(250);
      middle.audit.record('checked');
      expect(middle.audit.entries).toEqual(['checked']);

      const lazyArchiver = await unboundContainer.archiveTrigger.loadArchiver();
      expect(lazyArchiver.repo.count()).toBe(42);
      expect(lazyArchiver.retentionDays).toBe(90);
      expect(lazyArchiver.format).toBe('parquet');
      await unboundContainer.dispose();

      // 2. Bound external overrides the default value while unbound middle default still activates
      const boundContainer = mod.createAppContainer({ configuredChunkSize: 512 });
      expect(boundContainer.middleDefaultProcessor.batchSize).toBe(75);
      expect(boundContainer.middleDefaultProcessor.configuredChunk).toBe(512);
      await boundContainer.dispose();

      // 3. TestDeployment parity (both trailing omission and middle undefined preservation)
      const liveMod = (await import(pathToFileURL(filePath).href)) as {
        InvoiceRepository: new () => { count(): number };
        AuditLogger: new () => { entries: string[] };
        TrailingDefaultsProcessor: new (
          ...args: never[]
        ) => {
          seenArgCount: number;
          batchSize: number;
          prefix: string;
          clock: { nowIso(): string };
        };
        MiddleDefaultProcessor: new (
          ...args: never[]
        ) => {
          batchSize: number;
          configuredChunk: number;
          audit: { entries: string[] };
        };
        LazyReportArchiver: new (...args: never[]) => { retentionDays: number; format: string };
      };

      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: filePath
      })
        .addClasses(
          liveMod.InvoiceRepository,
          liveMod.AuditLogger,
          liveMod.TrailingDefaultsProcessor,
          liveMod.MiddleDefaultProcessor,
          liveMod.LazyReportArchiver
        )
        .bindExternals({})
        .withDiscoveryMode('annotated')
        .boot();

      const swTrailing = deployment.get(liveMod.TrailingDefaultsProcessor);
      expect(swTrailing.seenArgCount).toBe(1);
      expect(swTrailing.batchSize).toBe(100);
      expect(swTrailing.prefix).toBe('INV');
      expect(swTrailing.clock.nowIso()).toBe('2026-01-01T00:00:00Z');

      const swMiddle = deployment.get(liveMod.MiddleDefaultProcessor);
      expect(swMiddle.batchSize).toBe(75);
      expect(swMiddle.configuredChunk).toBe(250);

      const swLazy = await deployment.getAsync(liveMod.LazyReportArchiver);
      expect(swLazy.retentionDays).toBe(90);
      expect(swLazy.format).toBe('parquet');
    });
  });

  describe('overloaded TypeScript constructors on concrete beans and abstract base classes', () => {
    it('ignores bodyless constructor overload declarations and resolves the implementation constructor cleanly', async () => {
      const ws = createWorkspace();
      const filePath = ws.writeFile(
        'src/overloaded-ctors.ts',
        `
        import { Singleton } from '@sateen/cdi';

        @Singleton()
        export class OrderLedger {
          public readonly tag = 'ledger-v1';
        }

        export abstract class AmbientConstructableBase {
          public constructor();
          public constructor(label: string);
          public constructor(public readonly baseLabel = 'base-default') {}
        }

        export declare abstract class DeclaredOverloadOnlyBase {
          protected constructor(ignoredUnbound: { readonly impossible: symbol });
        }

        @Singleton()
        export class OverloadedReportService extends AmbientConstructableBase {
          public constructor(ledger: OrderLedger);
          public constructor(ledger: OrderLedger, pageSize: number);
          public constructor(
            public readonly ledger: OrderLedger,
            public readonly pageSize = 50
          ) {
            super('from-overloaded-sub');
          }
        }

        @Singleton()
        export class InheritedOverloadService extends AmbientConstructableBase {}
      `
      );

      // Verify parser ignores bodyless constructor on DeclaredOverloadOnlyBase
      const parser = new TsAstSourceParser();
      const parsed = parser.parseFile(filePath, ts.sys.readFile(filePath) ?? '');
      const declaredOnly = parsed.classes.find(c => c.name === 'DeclaredOverloadOnlyBase');
      expect(declaredOnly?.hasExplicitConstructor).toBe(false);
      expect(declaredOnly?.constructorParams).toEqual([]);

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          overloadedReportService: { baseLabel: string; pageSize: number; ledger: { tag: string } };
          inheritedOverloadService: { baseLabel: string };
          dispose(): Promise<void>;
        };
      }>({ discoveryMode: 'annotated' });

      ws.assertTypechecksCleanly({ '@sateen/cdi': [CONTAINER_SRC_ENTRY] });

      const container = mod.createAppContainer();
      expect(container.overloadedReportService.ledger.tag).toBe('ledger-v1');
      expect(container.overloadedReportService.pageSize).toBe(50);
      expect(container.overloadedReportService.baseLabel).toBe('from-overloaded-sub');
      expect(container.inheritedOverloadService.baseLabel).toBe('base-default');
      await container.dispose();

      const liveMod = (await import(pathToFileURL(filePath).href)) as {
        OrderLedger: new () => { tag: string };
        OverloadedReportService: new (...args: never[]) => { pageSize: number; ledger: { tag: string } };
        InheritedOverloadService: new () => { baseLabel: string };
      };
      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: filePath
      })
        .addClasses(liveMod.OrderLedger, liveMod.OverloadedReportService, liveMod.InheritedOverloadService)
        .boot();

      expect(deployment.get(liveMod.OverloadedReportService).pageSize).toBe(50);
      expect(deployment.get(liveMod.InheritedOverloadService).baseLabel).toBe('base-default');
    });
  });

  describe('mixed foreign decorators alongside CDI decorators under Stage 3 and experimentalDecorators', () => {
    it('coexists with @Injectable({ providedIn: "root" }), custom class/method/field decorators, and legacy parameter decorators', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            experimentalDecorators: true,
            strict: true,
            noImplicitAny: false
          }
        })
      );
      ws.writeFile(
        'src/foreign-decorators.ts',
        `
        export const foreignRegistry: string[] = [];

        export function Injectable(options?: { readonly providedIn?: string }): (...args: unknown[]) => void {
          return (target: unknown) => {
            const name = typeof target === 'function' ? target.name : 'stage3';
            foreignRegistry.push(\`Injectable(\${options?.providedIn ?? 'none'}):\${name}\`);
          };
        }

        export function CustomFrameworkTag(tag: string): (...args: unknown[]) => void {
          return () => {
            foreignRegistry.push(\`Tag:\${tag}\`);
          };
        }

        export function ForeignFieldAttr(): (...args: unknown[]) => void {
          return () => {};
        }

        export function ForeignMethodTrace(): (...args: unknown[]) => void {
          return () => {};
        }

        export function Optional(): (...args: unknown[]) => void {
          return () => {};
        }

        export function LegacyToken(_token: string): (...args: unknown[]) => void {
          return () => {};
        }

        export function BareParamFlag(_target: unknown, _key: unknown, _index: number): void {}

        export function createDynamicParamDec(): (...args: unknown[]) => void {
          return () => () => {};
        }
      `
      );
      const servicePath = ws.writeFile(
        'src/mixed-decorated-beans.ts',
        `
        import {
          defineContract,
          type InvocationContext,
          type MethodInterceptor,
          Named,
          PostConstruct,
          Qualifier,
          Singleton,
          UseInterceptor
        } from '@sateen/cdi';
        import {
          BareParamFlag,
          CustomFrameworkTag,
          createDynamicParamDec,
          ForeignFieldAttr,
          ForeignMethodTrace,
          Injectable,
          LegacyToken,
          Optional
        } from './foreign-decorators';

        export interface PaymentGateway {
          charge(cents: number): string;
        }
        export const PaymentGateway = defineContract<PaymentGateway>('PaymentGateway');

        export interface UnboundTelemetrySink {
          send(metric: string): void;
        }

        export class LegacyUntypedHelper {
          public constructor(_untypedContext?) {}
        }

        @Injectable({ providedIn: 'root' })
        @Singleton()
        @Named('stripe')
        export class StripePaymentGateway implements PaymentGateway {
          public charge(cents: number): string {
            return \`stripe:\${cents}\`;
          }
        }

        @Injectable({ providedIn: 'root' })
        @Singleton()
        @Qualifier({ region: 'eu' })
        export class SepaPaymentGateway implements PaymentGateway {
          public charge(cents: number): string {
            return \`sepa-eu:\${cents}\`;
          }
        }

        @Singleton()
        export class AuditCallInterceptor implements MethodInterceptor<void> {
          public intercept(ctx: InvocationContext<void>): unknown {
            return \`audited(\${String(ctx.proceed())})\`;
          }
        }

        @Injectable({ providedIn: 'root' })
        @CustomFrameworkTag('checkout-v2')
        @Singleton()
        export class CheckoutOrchestrator {
          @ForeignFieldAttr()
          public status = 'cold';

          public constructor(
            @Named('stripe') @LegacyToken('NG_STRIPE') @BareParamFlag public readonly primaryGateway: PaymentGateway,
            @Qualifier({ region: 'eu' }) @(createDynamicParamDec()()) public readonly euGateway: PaymentGateway,
            @Optional() public readonly optionalTelemetry: UnboundTelemetrySink,
            @Named('legacyBatch') public readonly legacyBatch = 32
          ) {}

          @ForeignMethodTrace()
          @PostConstruct()
          public warmUp(): void {
            this.status = 'warm';
          }

          @ForeignMethodTrace()
          @UseInterceptor(AuditCallInterceptor)
          public checkout(cents: number): string {
            return \`\${this.status}:\${this.primaryGateway.charge(cents)}|\${this.euGateway.charge(cents)}|\${String(this.optionalTelemetry)}|\${this.legacyBatch}\`;
          }
        }
      `
      );

      const genResult = ws.generate({ output: 'src/cdi-container.gen.ts', discoveryMode: 'annotated' });
      expect(genResult.written).toBe(true);

      // Transpile all workspace .ts files with TypeScript experimentalDecorators: true and execute the generated container
      const runtimeDir = path.join(ws.rootDir, 'dist-legacy-dec');
      for (const rel of ['foreign-decorators.ts', 'mixed-decorated-beans.ts', 'cdi-container.gen.ts']) {
        const srcText = ts.sys.readFile(path.join(ws.rootDir, 'src', rel)) ?? '';
        const transpiled = ts.transpileModule(srcText, {
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
            experimentalDecorators: true,
            emitDecoratorMetadata: true
          },
          fileName: rel
        });
        const rewrittenJs = transpiled.outputText
          .replace(/from ['"]@sateen\/cdi['"]/g, `from '${CONTAINER_SRC_ENTRY}'`)
          .replace(/from ['"]\.\/([^'"]+)['"]/g, "from './$1.mjs'");
        ws.writeFile(path.join('dist-legacy-dec', rel.replace(/\.ts$/, '.mjs')), rewrittenJs);
      }

      const compiledGen = (await import(pathToFileURL(path.join(runtimeDir, 'cdi-container.gen.mjs')).href)) as {
        bootstrapAppContainer: () => Promise<{
          checkoutOrchestrator: { checkout(cents: number): string };
          dispose(): Promise<void>;
        }>;
      };
      const compiledForeign = (await import(pathToFileURL(path.join(runtimeDir, 'foreign-decorators.mjs')).href)) as {
        foreignRegistry: string[];
      };

      const container = await compiledGen.bootstrapAppContainer();
      expect(container.checkoutOrchestrator.checkout(2500)).toBe('audited(warm:stripe:2500|sepa-eu:2500|undefined|32)');
      expect(compiledForeign.foreignRegistry).toContain('Injectable(root):CheckoutOrchestrator');
      expect(compiledForeign.foreignRegistry).toContain('Tag:checkout-v2');
      await container.dispose();

      // Also verify Stage 3 class/method/field foreign decorators via direct TS import + TestDeployment
      const stage3Path = ws.writeFile(
        'src/stage3-foreign.ts',
        `
        import { PostConstruct, Singleton } from '@sateen/cdi';
        import { CustomFrameworkTag, ForeignFieldAttr, ForeignMethodTrace, Injectable } from './foreign-decorators';

        @Injectable({ providedIn: 'root' })
        @CustomFrameworkTag('stage3-bean')
        @Singleton()
        export class Stage3ForeignDecoratedBean {
          @ForeignFieldAttr()
          public ready = false;

          @ForeignMethodTrace()
          @PostConstruct()
          public init(): void {
            this.ready = true;
          }
        }
      `
      );
      const stage3Mod = (await import(pathToFileURL(stage3Path).href)) as {
        Stage3ForeignDecoratedBean: new () => { ready: boolean };
      };
      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: stage3Path
      })
        .addClasses(stage3Mod.Stage3ForeignDecoratedBean)
        .boot();
      expect(deployment.get(stage3Mod.Stage3ForeignDecoratedBean).ready).toBe(true);
      expect(servicePath.endsWith('mixed-decorated-beans.ts')).toBe(true);
    });
  });

  describe('export * as ns namespace re-exports and circular import type module graphs', () => {
    it('resolves export * as ns barrels, wildcard-over-namespace barrels, import * as ns re-exports, and mutual circular import type graphs without infinite recursion', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/billing/invoice-gateway.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import type { CustomerAccountService } from '../accounts/customer-service';

        export interface InvoiceGateway {
          issue(customerId: string, cents: number): string;
          readonly ownerPreview?: CustomerAccountService;
        }

        @Singleton()
        export class StandardInvoiceGateway implements InvoiceGateway {
          public issue(customerId: string, cents: number): string {
            return \`inv:\${customerId}:\${cents}\`;
          }
        }
      `
      );
      ws.writeFile(
        'src/accounts/customer-service.ts',
        `
        import { type Provider, Singleton } from '@sateen/cdi';
        import type { OrderLedgerService } from '../orders/order-ledger-service';

        @Singleton()
        export class CustomerAccountService {
          public constructor(private readonly ordersProvider: Provider<OrderLedgerService>) {}

          public summary(customerId: string): string {
            return \`acct:\${customerId}->\${this.ordersProvider().ledgerName}\`;
          }
        }
      `
      );
      ws.writeFile(
        'src/orders/order-ledger-service.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import type { CustomerAccountService } from '../accounts/customer-service';

        @Singleton()
        export class OrderLedgerService {
          public readonly ledgerName = 'primary-ledger';
          public constructor(public readonly accounts: CustomerAccountService) {}
        }
      `
      );
      ws.writeFile(
        'src/barrels/cycle-a.ts',
        `
        import type { CycleContractB } from './cycle-b';
        export * from './cycle-b';
        export * as peerB from './cycle-b';

        export interface CycleContractA {
          readonly nameA: string;
          readonly linkB?: CycleContractB;
        }
      `
      );
      ws.writeFile(
        'src/barrels/cycle-b.ts',
        `
        import type { CycleContractA } from './cycle-a';
        export * from './cycle-a';
        export * as peerA from './cycle-a';

        export interface CycleContractB {
          readonly nameB: string;
          readonly linkA?: CycleContractA;
        }
      `
      );
      ws.writeFile(
        'src/barrels/domain-namespaces.ts',
        `
        import * as accountsNs from '../accounts/customer-service';
        export { accountsNs };
        export * as billing from '../billing/invoice-gateway';
        export type * as cycleTypes from './cycle-a';
      `
      );
      const rootBarrelPath = ws.writeFile(
        'src/barrels/index.ts',
        `
        export * from './domain-namespaces';
        export * from './cycle-a';
        export { billing as aliasedBilling } from './domain-namespaces';
      `
      );
      const facadePath = ws.writeFile(
        'src/checkout-facade.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import { accountsNs, aliasedBilling, billing } from './barrels';
        import * as barrelsRoot from './barrels';
        import type { cycleTypes } from './barrels';
        import type { OrderLedgerService } from './orders/order-ledger-service';

        @Singleton()
        export class CycleImplA implements cycleTypes.peerB.peerA.CycleContractA {
          public readonly nameA = 'node-a';
        }

        @Singleton()
        export class CheckoutFacade {
          public constructor(
            public readonly gateway: billing.InvoiceGateway,
            public readonly concreteGateway: aliasedBilling.StandardInvoiceGateway,
            public readonly starGateway: barrelsRoot.billing.InvoiceGateway,
            public readonly accounts: accountsNs.CustomerAccountService,
            public readonly ledger: OrderLedgerService,
            public readonly cycleNode: cycleTypes.CycleContractA
          ) {}
        }
      `
      );

      // Direct WorkspaceModuleResolver checks on namespace symbols and cyclic barrels
      const resolver = new WorkspaceModuleResolver(ws.rootDir, new TsAstSourceParser());
      expect(resolver.resolveSymbol(facadePath, 'billing')).toBe(
        `${path.join(ws.rootDir, 'src/barrels/domain-namespaces.ts')}#billing`
      );
      expect(resolver.resolveSymbol(facadePath, 'accountsNs')).toBe(
        `${path.join(ws.rootDir, 'src/barrels/domain-namespaces.ts')}#accountsNs`
      );
      expect(resolver.resolveSymbol(rootBarrelPath, 'NonExistentCyclicSymbol')).toBe('global#NonExistentCyclicSymbol');

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          checkoutFacade: {
            gateway: { issue(customerId: string, cents: number): string };
            concreteGateway: { issue(customerId: string, cents: number): string };
            starGateway: { issue(customerId: string, cents: number): string };
            accounts: { summary(customerId: string): string };
            ledger: { ledgerName: string; accounts: { summary(customerId: string): string } };
            cycleNode: { nameA: string };
          };
          dispose(): Promise<void>;
        };
      }>({ discoveryMode: 'annotated' });

      ws.assertTypechecksCleanly({ '@sateen/cdi': [CONTAINER_SRC_ENTRY] });

      const container = mod.createAppContainer();
      expect(container.checkoutFacade.gateway.issue('cust-1', 1999)).toBe('inv:cust-1:1999');
      expect(container.checkoutFacade.gateway).toBe(container.checkoutFacade.concreteGateway);
      expect(container.checkoutFacade.gateway).toBe(container.checkoutFacade.starGateway);
      expect(container.checkoutFacade.accounts.summary('cust-1')).toBe('acct:cust-1->primary-ledger');
      expect(container.checkoutFacade.ledger.accounts).toBe(container.checkoutFacade.accounts);
      expect(container.checkoutFacade.cycleNode.nameA).toBe('node-a');
      await container.dispose();

      // TestDeployment parity across export * as ns and circular import type modules
      const facadeMod = (await import(pathToFileURL(facadePath).href)) as {
        CheckoutFacade: new (
          ...args: never[]
        ) => {
          gateway: { issue(id: string, cents: number): string };
          accounts: { summary(id: string): string };
          cycleNode: { nameA: string };
        };
        CycleImplA: new () => { nameA: string };
      };
      const billingMod = (await import(
        pathToFileURL(path.join(ws.rootDir, 'src/billing/invoice-gateway.ts')).href
      )) as {
        StandardInvoiceGateway: new () => object;
      };
      const acctMod = (await import(pathToFileURL(path.join(ws.rootDir, 'src/accounts/customer-service.ts')).href)) as {
        CustomerAccountService: new (...args: never[]) => object;
      };
      const orderMod = (await import(
        pathToFileURL(path.join(ws.rootDir, 'src/orders/order-ledger-service.ts')).href
      )) as {
        OrderLedgerService: new (...args: never[]) => object;
      };

      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: facadePath
      })
        .addClasses(
          billingMod.StandardInvoiceGateway,
          acctMod.CustomerAccountService,
          orderMod.OrderLedgerService,
          facadeMod.CycleImplA,
          facadeMod.CheckoutFacade
        )
        .boot();

      const swFacade = deployment.get(facadeMod.CheckoutFacade);
      expect(swFacade.gateway.issue('cust-2', 500)).toBe('inv:cust-2:500');
      expect(swFacade.accounts.summary('cust-2')).toBe('acct:cust-2->primary-ledger');
      expect(swFacade.cycleNode.nameA).toBe('node-a');
    });
  });
});
