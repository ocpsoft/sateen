/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { createRequire } from 'node:module';
import { CdiDeploymentError, defineContract } from '@sateen/cdi';
import { generateSpiManifest, TypeCheckerFallbackResolver, WorkspaceModuleResolver } from '@sateen/cdi/codegen';
import {
  CjsRequireImportStrategy,
  EsmDynamicImportStrategy,
  type ModuleImportStrategy,
  NodeRuntimeBeanLoader,
  TestDeployment,
  type TestDeploymentSlice,
  TestWorkspaceIndex
} from '@sateen/test-harness';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AsyncExportEngine,
  AuditedInvoiceDecorator,
  BaseLazyReport,
  BaseOrderValidator,
  CheckoutCoordinator,
  DefaultOrderValidator,
  InvoiceGateway,
  LazyCsvExportEngine,
  LazyReportBean,
  LazySessionCartExporter,
  ProductionInvoiceGateway,
  SandboxGatewayBean,
  SandboxInvoiceGateway,
  SessionCartTracker
} from './tck-archive-fixtures';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('TestDeployment Runner-Agnostic Module Loading, Demand Indexing, Contract Lookups, and Slice Composition', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-td-agnostic-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('demand-driven import graph crawling and tsconfig paths resolution', () => {
    it('indexes only the reachable import subgraph by default while ignoring hundreds of unrelated workspace files', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'package.json',
        JSON.stringify({
          name: 'large-monorepo-app',
          type: 'module'
        })
      );
      ws.writeFile(
        'tsconfig.spec.json',
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            baseUrl: '.',
            paths: {
              '@domain/*': ['src/domains/*']
            }
          }
        })
      );

      // Populate 150 unrelated modules in src/unrelated/ — including conflicting CdiExternals that would pollute an eager scan
      for (let i = 0; i < 150; i++) {
        ws.writeFile(
          `src/unrelated/heavy-module-${i}.ts`,
          `
          import type { CdiExternals, Named } from '@sateen/cdi';
          export interface ConflictingUnrelatedExternals${i} extends CdiExternals {
            readonly requiredUnrelatedSecret${i}: Named<string, 'unrelatedSecret${i}'>;
          }
          export class UnrelatedHeavyService${i} {
            public constructor(private readonly secret: Named<string, 'unrelatedSecret${i}'>) {}
            public value(): string { return this.secret; }
          }
        `
        );
      }

      ws.writeFile(
        'src/domains/billing/contracts.ts',
        `
        import { defineContract } from '@sateen/cdi';

        export interface LedgerPort {
          append(code: string): string;
        }
        export const LedgerPort = defineContract<LedgerPort>('LedgerPort');
      `
      );
      ws.writeFile('src/domains/billing/index.ts', "export * from './contracts';\n");
      const implFile = ws.writeFile(
        'src/features/checkout/ledger-impl.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import type { LedgerPort } from '@domain/billing';

        @Singleton()
        export class RealLedgerPort implements LedgerPort {
          public append(code: string): string {
            return \`real:\${code}\`;
          }
        }
      `
      );
      const specFile = ws.writeFile(
        'src/features/checkout/checkout.spec.ts',
        `
        import type { LedgerPort } from '@domain/billing';
        import { RealLedgerPort } from './ledger-impl';

        export class SpecFakeLedger implements LedgerPort {
          public append(code: string): string {
            return \`spec-fake:\${code}\`;
          }
        }

        export { RealLedgerPort };
      `
      );

      const specMod = (await import(specFile)) as {
        RealLedgerPort: new () => { append(code: string): string };
        SpecFakeLedger: new () => { append(code: string): string };
      };
      void implFile;

      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: specFile,
        tsconfig: 'tsconfig.spec.json',
        scanDirs: ['src']
      })
        .addClasses(specMod.RealLedgerPort)
        .addAlternatives(specMod.SpecFakeLedger)
        .boot();

      const index = TestWorkspaceIndex.forWorkspace(ws.rootDir, ['src'], {
        tsconfig: 'tsconfig.spec.json',
        indexStrategy: 'demand'
      });

      // Only the 4 reachable files (checkout.spec.ts, ledger-impl.ts, billing/index.ts, billing/contracts.ts) are indexed!
      expect(index.getAllIndexedFiles().length).toBe(4);
      expect(deployment.get(specMod.RealLedgerPort).append('TX1')).toBe('real:TX1');
      expect(deployment.getByName<{ append(code: string): string }>('LedgerPort').append('TX1')).toBe('spec-fake:TX1');

      // Explicit indexStrategy: 'eager' scans all 154 files when requested
      const eagerIndex = TestWorkspaceIndex.forWorkspace(ws.rootDir, ['src'], {
        tsconfig: 'tsconfig.spec.json',
        indexStrategy: 'eager'
      });
      expect(eagerIndex.getAllIndexedFiles().length).toBe(154);

      const tcResolver = new WorkspaceModuleResolver(ws.rootDir);
      const phantomPrimed = tcResolver.primeFile(
        `${ws.rootDir}/src/phantom-unwritten.ts`,
        "import type { CdiExternals } from '@sateen/cdi';\nexport interface PhantomExt extends CdiExternals { readonly flag: boolean; }\n"
      );
      const tcResult = new TypeCheckerFallbackResolver().resolveIfNeeded([phantomPrimed], tcResolver, {
        rootDir: ws.rootDir,
        mode: 'typechecker'
      });
      expect(tcResult.typeCheckerUsed).toBe(true);
    });
  });

  describe('strategy-based RuntimeBeanLoader for ESM, CommonJS require, and multi-subpath SPI packages', () => {
    it('loads .cjs modules via CjsRequireImportStrategy, falls back cleanly when primary strategy throws, and resolves multi-subpath SPI packages', async () => {
      const spiWs = createWorkspace();
      spiWs.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/multi-runtime-spi',
          version: '1.0.0',
          type: 'module',
          cdi: './cdi-spi.json',
          exports: {
            '.': './dist/index.js',
            './shipping': {
              types: './dist/shipping.d.ts',
              import: './dist/shipping.js'
            },
            './tax': './src/tax/index.ts'
          }
        })
      );
      spiWs.writeFile('src/index.ts', 'export const ROOT_VERSION = 1;\n');
      spiWs.writeFile(
        'src/shipping.ts',
        `
        import { defineContract, Lazy, Singleton } from '@sateen/cdi';

        export interface ShippingEstimator {
          estimateCents(weightKg: number): number;
        }
        export const ShippingEstimator = defineContract<ShippingEstimator>('ShippingEstimator');

        @Lazy()
        @Singleton()
        export class ExpressShippingEstimator implements ShippingEstimator {
          public estimateCents(weightKg: number): number {
            return weightKg * 350;
          }
        }
      `
      );
      spiWs.writeFile(
        'src/tax/index.ts',
        `
        import { Singleton } from '@sateen/cdi';

        export interface DutyCalculator {
          duty(cents: number): number;
        }

        @Singleton()
        export class StandardDutyCalculator implements DutyCalculator {
          public duty(cents: number): number {
            return Math.round(cents * 0.1);
          }
        }
      `
      );
      spiWs.writeFile(
        'dist/shipping.js',
        `
        export class ExpressShippingEstimator {
          estimateCents(weightKg) {
            return weightKg * 350;
          }
        }
      `
      );
      generateSpiManifest({ rootDir: spiWs.rootDir });

      const hostWs = createWorkspace();
      hostWs.writeFile('package.json', JSON.stringify({ name: 'cjs-and-spi-host', type: 'module' }));
      hostWs.writeFile(
        'node_modules/@legacy/cjs-audit/package.json',
        JSON.stringify({
          name: '@legacy/cjs-audit',
          version: '1.0.0',
          main: './audit.cjs'
        })
      );
      hostWs.writeFile(
        'node_modules/@legacy/cjs-audit/audit.cjs',
        `
        'use strict';
        class CjsAuditSink {
          write(msg) {
            return 'cjs:' + msg;
          }
        }
        module.exports = { CjsAuditSink };
      `
      );

      const orderFile = hostWs.writeFile(
        'src/order-service.ts',
        `
        import type { ShippingEstimator } from '@acme/multi-runtime-spi/shipping';
        import type { DutyCalculator } from '@acme/multi-runtime-spi/tax';
        import { type AsyncProvider, Singleton } from '@sateen/cdi';

        export interface AuditSink {
          write(msg: string): string;
        }

        @Singleton()
        export class InternationalOrderService {
          public constructor(
            private readonly loadShipping: AsyncProvider<ShippingEstimator>,
            private readonly dutyCalc: DutyCalculator,
            private readonly audit: AuditSink
          ) {}

          public async quote(weightKg: number): Promise<string> {
            const shipping = await this.loadShipping();
            const base = shipping.estimateCents(weightKg);
            const total = base + this.dutyCalc.duty(base);
            return this.audit.write(String(total));
          }
        }
      `
      );

      const { InternationalOrderService } = (await import(orderFile)) as {
        InternationalOrderService: new (...args: never[]) => { quote(weightKg: number): Promise<string> };
      };

      // Simulate a CommonJS Jest VM where dynamic ESM import() fails and CjsRequireImportStrategy recovers
      const throwingEsmStrategy = new EsmDynamicImportStrategy(async target => {
        if (target.includes('audit') || target.endsWith('.cjs')) {
          throw new Error('ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING');
        }
        return (await import(target)) as Record<string, unknown>;
      });
      const cjsStrategy = new CjsRequireImportStrategy();
      const hybridLoader = new NodeRuntimeBeanLoader([throwingEsmStrategy, cjsStrategy]);

      await using deployment = await TestDeployment.create({
        rootDir: hostWs.rootDir,
        callerFile: orderFile,
        scanDirs: ['src'],
        loader: hybridLoader
      })
        .addClasses(InternationalOrderService)
        .addSpiPackages(spiWs.rootDir)
        .addServiceProviders({
          implementation: 'CjsAuditSink',
          from: '@legacy/cjs-audit',
          provides: ['AuditSink'],
          scope: 'singleton'
        })
        .boot();

      const orderSvc = deployment.get(InternationalOrderService);
      expect(await orderSvc.quote(2)).toBe('cjs:770');

      // Verify fallback error propagation when every strategy declines or throws
      const alwaysFailingStrategy: ModuleImportStrategy = {
        name: 'always-throws',
        canLoad: () => true,
        importModule: async () => {
          throw new Error('simulated loader failure');
        }
      };
      const failingLoader = new NodeRuntimeBeanLoader([alwaysFailingStrategy]);
      await expect(
        TestDeployment.create({
          rootDir: hostWs.rootDir,
          callerFile: orderFile,
          loader: failingLoader
        })
          .addServiceProviders({
            implementation: 'CjsAuditSink',
            from: '@legacy/cjs-audit'
          })
          .boot()
      ).rejects.toThrowError(/simulated loader failure/);
    });

    it('exports a CommonJS bundle loadable via createRequire for Jest CommonJS test runners', () => {
      const requireFromHere = createRequire(import.meta.url);
      const cjsHarness = requireFromHere('@sateen/test-harness') as {
        TestDeployment: typeof TestDeployment;
        NodeRuntimeBeanLoader: typeof NodeRuntimeBeanLoader;
        CjsRequireImportStrategy: typeof CjsRequireImportStrategy;
        EsmDynamicImportStrategy: typeof EsmDynamicImportStrategy;
      };

      expect(typeof cjsHarness.TestDeployment.create).toBe('function');
      expect(typeof cjsHarness.NodeRuntimeBeanLoader).toBe('function');
      expect(typeof cjsHarness.CjsRequireImportStrategy).toBe('function');
      expect(typeof cjsHarness.EsmDynamicImportStrategy).toBe('function');
    });

    it('handles bare specifiers, non-object CJS exports, string package exports, strategy rejection, and workspace boundary checks', async () => {
      const esmStrategy = new EsmDynamicImportStrategy();
      expect(esmStrategy.canLoad('/tmp/mod.ts')).toBe(true);
      expect(esmStrategy.canLoad('/tmp/mod.cjs')).toBe(false);
      expect(esmStrategy.canLoad('/tmp/mod.cts')).toBe(false);
      const containerMod = await esmStrategy.importModule('@sateen/cdi', process.cwd());
      expect(typeof containerMod.Singleton).toBe('function');

      const fnExportStrategy = new CjsRequireImportStrategy(() => () => 42);
      expect(fnExportStrategy.canLoad('/tmp/mod.mjs')).toBe(false);
      expect(fnExportStrategy.canLoad('/tmp/mod.mts')).toBe(false);
      expect(await fnExportStrategy.importModule('virtual-primitive', process.cwd())).toEqual({ default: 42 });

      // String-valued package.json "exports" on an unlinked SPI package + non-Error strategy rejection
      const strExportsWs = createWorkspace();
      strExportsWs.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/string-exports-spi',
          version: '1.0.0',
          type: 'module',
          exports: './entry.js'
        })
      );
      strExportsWs.writeFile(
        'src/entry.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class StringExportSpiBean {
          public ok(): string { return 'str-export-ok'; }
        }
      `
      );
      generateSpiManifest({ rootDir: strExportsWs.rootDir });
      strExportsWs.writeFile('entry.js', 'export class StringExportSpiBean { ok() { return "str-export-ok"; } }\n');

      const hostWs = createWorkspace();
      hostWs.writeFile('package.json', JSON.stringify({ name: 'str-host', type: 'module' }));
      hostWs.writeFile('src/cycle-a.ts', "import { B } from './cycle-b';\nexport const A = B;\n");
      hostWs.writeFile('src/cycle-b.ts', "import { A } from './cycle-a';\nexport const B = A;\n");

      const hostIndex = TestWorkspaceIndex.forWorkspace(hostWs.rootDir);
      expect(hostIndex.isWithinWorkspace('/outside-nonexistent-root/file.ts')).toBe(false);
      expect(hostIndex.crawlFromSeeds(['src/cycle-a.ts', 'src/missing-seed.ts']).length).toBe(2);
      hostIndex.ensureEagerlyScanned();
      hostIndex.ensureEagerlyScanned();

      // Object "exports" missing "." entry falls back cleanly to src/index.ts
      const partialExportsWs = createWorkspace();
      partialExportsWs.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/partial-exports-spi',
          version: '1.0.0',
          type: 'module',
          exports: {
            './package.json': './package.json'
          }
        })
      );
      partialExportsWs.writeFile(
        'src/index.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class PartialExportFallbackBean {
          public ping(): string { return 'fallback-ok'; }
        }
      `
      );
      generateSpiManifest({ rootDir: partialExportsWs.rootDir });

      // callerFile outside rootDir does not crash and loads both string-exports and fallback SPI beans cleanly
      await using deployment = await TestDeployment.create({
        rootDir: hostWs.rootDir,
        callerFile: '/outside-nonexistent-root/caller.spec.ts'
      })
        .addSpiPackages(strExportsWs.rootDir, partialExportsWs.rootDir)
        .boot();
      expect(deployment.getByName<{ ok(): string }>('StringExportSpiBean').ok()).toBe('str-export-ok');
      expect(deployment.getByName<{ ping(): string }>('PartialExportFallbackBean').ping()).toBe('fallback-ok');

      // Strategy declining or throwing a non-Error value reports clean MISSING_BINDING message
      const nonErrorStrategy: ModuleImportStrategy = {
        name: 'non-error-decline',
        canLoad: () => false,
        importModule: async () => ({})
      };
      await expect(
        TestDeployment.create({
          rootDir: hostWs.rootDir,
          callerFile: '/outside-nonexistent-root/caller.spec.ts',
          loader: new NodeRuntimeBeanLoader([nonErrorStrategy])
        })
          .addSpiPackages(strExportsWs.rootDir)
          .boot()
      ).rejects.toThrowError(/Could not load runtime module 'pkg:\/\/@acme\/string-exports-spi'$/);
    });
  });

  describe('CdiContract<T> direct lookup and TestDeploymentSlice composition', () => {
    it('resolves synchronous, @Lazy, qualified, and child-scoped CdiContract<T> tokens directly via get and getAsync and composes TestDeploymentSlice presets', async () => {
      const coreInvoiceSlice: TestDeploymentSlice = builder => {
        builder.addClasses(
          ProductionInvoiceGateway,
          SandboxGatewayBean,
          AuditedInvoiceDecorator,
          LazyCsvExportEngine,
          CheckoutCoordinator,
          DefaultOrderValidator,
          LazyReportBean
        );
      };

      const sessionSlice: TestDeploymentSlice = builder =>
        builder.addClasses(SessionCartTracker, LazySessionCartExporter);

      class TestFakeInvoiceGateway implements InvoiceGateway {
        public issue(orderId: string, cents: number): string {
          return `fake:${orderId}:${cents}`;
        }
      }

      await using deployment = await TestDeployment.create()
        .apply(coreInvoiceSlice, sessionSlice)
        .addAlternatives(TestFakeInvoiceGateway)
        .boot();

      // Root CdiContract<T> lookup (wrapped by @Decorator and overridden by @Alternative)
      const gateway = deployment.get(InvoiceGateway);
      expect(gateway.issue('ORD-9', 2500)).toBe('audit(fake:ORD-9:2500)');

      // Qualified CdiContract<T> lookup and explicit qualifier override
      expect(deployment.get(SandboxInvoiceGateway).issue('ORD-9', 2500)).toBe('audit(sandbox:ORD-9:2500)');
      expect(deployment.get(InvoiceGateway, 'sandbox').issue('ORD-9', 2500)).toBe('audit(sandbox:ORD-9:2500)');

      // @Lazy CdiContract<T> lookup via getAsync
      const exporter = await deployment.getAsync(AsyncExportEngine);
      expect(await exporter.renderCsv(['sku1', 'sku2'])).toBe('sku1,sku2');
      expect(() => deployment.get(AsyncExportEngine)).toThrow(CdiDeploymentError);

      // Child scope CdiContract<T> lookup via get and getAsync with qualifiers
      const childSessionContract = defineContract<SessionCartTracker>('SessionCartTracker');
      await using sessionCtx = deployment.beginScope('checkout-session');
      const tracker = sessionCtx.get(childSessionContract);
      expect(tracker.issue('ORD-10', 900)).toBe('session:ORD-10:900');
      expect(sessionCtx.get(childSessionContract)).toBe(tracker);

      const sessionExporter = await sessionCtx.getAsync(AsyncExportEngine, 'lazy-session');
      expect(await sessionExporter.renderCsv(['a', 'b'])).toBe('session-csv:a|b');

      // Exposes synchronous CdiContract, abstract class, and concrete bean runtime tokens for DI framework bridges
      expect(Array.isArray(deployment.runtimeTokens)).toBe(true);
      expect(deployment.runtimeTokens).toContain(InvoiceGateway);
      expect(deployment.runtimeTokens).toContain(BaseOrderValidator);
      expect(deployment.runtimeTokens).toContain(CheckoutCoordinator);
      expect(deployment.runtimeTokens).not.toContain(AsyncExportEngine);
      expect(deployment.runtimeTokens).not.toContain(BaseLazyReport);
      expect(deployment.runtimeTokens).not.toContain(LazyCsvExportEngine);
    });
  });
});
