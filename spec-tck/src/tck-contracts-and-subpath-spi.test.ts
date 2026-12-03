/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CdiDeploymentError, defineContract, readContractMetadata } from '@sateen/cdi';
import { runCli } from '@sateen/cdi/cli';
import {
  BeanGraphBuilder,
  checkContainerFreshness,
  DEFAULT_CONTAINER_OUTPUT,
  deserializeParsedSourceFile,
  generateContainer,
  generateSpiManifest,
  loadProjectConfig,
  prepareSpiAndExtensions,
  serializeParsedSourceFile,
  TsAstSourceParser,
  WorkspaceModuleResolver
} from '@sateen/cdi/codegen';
import * as esbuild from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

const CONTAINER_PKG_DIR = path.resolve(import.meta.dirname, '../../packages/cdi');

function linkContainerPackageIntoNodeModules(projectRoot: string): void {
  const scopeDir = path.join(projectRoot, 'node_modules/@sateen');
  fs.mkdirSync(scopeDir, { recursive: true });
  const linkPath = path.join(scopeDir, 'cdi');
  if (!fs.existsSync(linkPath)) {
    fs.symlinkSync(CONTAINER_PKG_DIR, linkPath, 'dir');
  }
}

describe('Contract Tokens, Multi-Subpath SPI Packages, Default Output Naming, and Dual ESM/CJS Packaging', () => {
  const workspaces: TempCdiWorkspace[] = [];

  function createWorkspace(): TempCdiWorkspace {
    const ws = new TempCdiWorkspace('sateen-tck-contracts-');
    workspaces.push(ws);
    return ws;
  }

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('defineContract and readContractMetadata', () => {
    it('merges an exported interface with a CdiContract value token, preserves optional qualifier metadata, and rejects blank names or direct runtime invocation', () => {
      interface PurchaseGateway {
        charge(planId: string): string;
      }
      const PurchaseGateway = defineContract<PurchaseGateway>('PurchaseGateway');
      const ExpressPurchaseGateway = defineContract<PurchaseGateway>('PurchaseGateway', { qualifier: 'express' });

      expect(typeof PurchaseGateway).toBe('function');
      expect('prototype' in PurchaseGateway).toBe(true);
      expect(PurchaseGateway.name).toBe('PurchaseGateway');
      expect(readContractMetadata(PurchaseGateway)).toEqual({
        contractName: 'PurchaseGateway'
      });
      expect(readContractMetadata(ExpressPurchaseGateway)).toEqual({
        contractName: 'PurchaseGateway',
        qualifier: 'express'
      });

      expect(readContractMetadata(null)).toBeUndefined();
      expect(readContractMetadata(undefined)).toBeUndefined();
      expect(readContractMetadata(42)).toBeUndefined();
      expect(readContractMetadata({})).toBeUndefined();
      expect(readContractMetadata(() => undefined)).toBeUndefined();

      expect(() => defineContract('')).toThrowError(CdiDeploymentError);
      expect(() => defineContract('   ')).toThrowError(CdiDeploymentError);
      expect(() => (PurchaseGateway as unknown as () => void)()).toThrowError(CdiDeploymentError);
    });

    it('coexists with exported interface declarations in AST parsing and graph generation regardless of declaration order and tree-shakes unused contract tokens via esbuild', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/contracts.ts',
        `
        import { defineContract } from '@sateen/cdi';

        export interface BillingGateway {
          charge(cents: number): string;
        }
        export const BillingGateway = defineContract<BillingGateway>('BillingGateway');

        export const AuditGateway = defineContract<AuditGateway>('AuditGateway');
        export interface AuditGateway {
          record(entry: string): void;
        }

        export interface PureErasedPort {
          ping(): string;
        }

        export interface UnusedLedgerContract {
          archive(): void;
        }
        export const UnusedLedgerContract = defineContract<UnusedLedgerContract>('DEAD_LEDGER_CONTRACT_MARKER_771');
        export const PriorityBillingGateway = defineContract<BillingGateway>('BillingGateway', { qualifier: 'priority' });
        export const EmptyOptionsBillingGateway = defineContract<BillingGateway>('BillingGateway', {});
        const _InternalUnexportedContract = defineContract<PureErasedPort>('PureErasedPort');
      `
      );
      ws.writeFile(
        'src/services.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import type { AuditGateway, BillingGateway, PureErasedPort } from './contracts';

        @Singleton()
        export class ConsoleAuditGateway implements AuditGateway {
          public readonly entries: string[] = [];
          public record(entry: string): void {
            this.entries.push(entry);
          }
        }

        @Singleton()
        export class StripeBillingGateway implements BillingGateway {
          public constructor(private readonly audit: AuditGateway) {}
          public charge(cents: number): string {
            this.audit.record(\`charged:\${cents}\`);
            return \`stripe:\${cents}\`;
          }
        }

        @Singleton()
        export class DefaultPureErasedPort implements PureErasedPort {
          public ping(): string {
            return 'pong';
          }
        }
      `
      );

      const parser = new TsAstSourceParser();
      const resolver = new WorkspaceModuleResolver(ws.rootDir, parser, undefined, [path.join(ws.rootDir, 'src')]);
      const parsedContracts = resolver.getParsedFile(path.join(ws.rootDir, 'src/contracts.ts'));
      const parsedServices = resolver.getParsedFile(path.join(ws.rootDir, 'src/services.ts'));
      if (parsedContracts === undefined || parsedServices === undefined) {
        throw new Error('Expected parsed source files for contracts and services.');
      }
      expect(parsedContracts.contractTokens.get('BillingGateway')).toEqual({
        tokenName: 'BillingGateway',
        contractName: 'BillingGateway',
        exported: true
      });
      expect(parsedContracts.contractTokens.get('PriorityBillingGateway')).toEqual({
        tokenName: 'PriorityBillingGateway',
        contractName: 'BillingGateway',
        qualifier: 'priority',
        exported: true
      });
      expect(parsedContracts.interfaces.get('BillingGateway')?.hasContractToken).toBe(true);
      expect(parsedContracts.interfaces.get('AuditGateway')?.hasContractToken).toBe(true);
      expect(parsedContracts.interfaces.get('PureErasedPort')?.hasContractToken).toBe(false);

      // Legacy serialized payloads omitting contractTokens deserialize with an empty Map
      const rawLegacy = { ...serializeParsedSourceFile(parsedContracts), contractTokens: undefined };
      expect(deserializeParsedSourceFile(rawLegacy).contractTokens.size).toBe(0);

      const graph = new BeanGraphBuilder(resolver).build([parsedContracts, parsedServices]);
      const exposedByName = new Map(graph.exposedInterfaces.map(item => [item.interfaceName, item]));
      expect(exposedByName.get('BillingGateway')?.hasContractToken).toBe(true);
      expect(exposedByName.get('AuditGateway')?.hasContractToken).toBe(true);
      expect(exposedByName.get('PureErasedPort')?.hasContractToken).toBe(false);

      const { mod } = await ws.generateAndImport<{
        createAppContainer(): {
          readonly billingGateway: { charge(cents: number): string };
          readonly consoleAuditGateway: { readonly entries: readonly string[] };
          readonly pureErasedPort: { ping(): string };
        };
      }>();
      ws.assertTypechecksCleanly();

      const app = mod.createAppContainer();
      expect(app.billingGateway.charge(2500)).toBe('stripe:2500');
      expect(app.consoleAuditGateway.entries).toEqual(['charged:2500']);
      expect(app.pureErasedPort.ping()).toBe('pong');

      linkContainerPackageIntoNodeModules(ws.rootDir);
      ws.writeFile(
        'package.json',
        JSON.stringify({ name: 'contracts-treeshake-app', type: 'module', sideEffects: false })
      );
      ws.writeFile(
        'src/unused-contracts.ts',
        `
        import { defineContract } from '@sateen/cdi';
        export interface SeparateUnusedContract {
          purge(): void;
        }
        export const SeparateUnusedContract = defineContract<SeparateUnusedContract>('SEPARATE_DEAD_CONTRACT_882');
      `
      );

      // 1. Standard CDI container bundle uses type-only interface imports, eliminating all contract tokens completely
      const cdiBundle = await esbuild.build({
        entryPoints: [path.join(ws.rootDir, 'src/cdi-container.gen.ts')],
        bundle: true,
        format: 'esm',
        target: 'es2022',
        platform: 'neutral',
        treeShaking: true,
        write: false
      });
      const cdiBundleText = cdiBundle.outputFiles[0]?.text ?? '';
      expect(cdiBundleText).toContain('StripeBillingGateway');
      expect(cdiBundleText).not.toContain('DEAD_LEDGER_CONTRACT_MARKER_771');
      expect(cdiBundleText).not.toContain('defineContract');

      // 2. Direct token bundle retains referenced BillingGateway while eliminating unreferenced contract modules
      const entryFile = ws.writeFile(
        'src/bundle-entry.ts',
        `
        import { BillingGateway } from './contracts';
        export const activeName = BillingGateway.name;
      `
      );
      const bundled = await esbuild.build({
        entryPoints: [entryFile],
        bundle: true,
        format: 'esm',
        target: 'es2022',
        platform: 'neutral',
        treeShaking: true,
        write: false
      });
      const bundleText = bundled.outputFiles[0]?.text ?? '';
      expect(bundleText).toContain('BillingGateway');
      expect(bundleText).not.toContain('SEPARATE_DEAD_CONTRACT_882');

      // 3. Built dist/index.js preserves @__NO_SIDE_EFFECTS__ annotation for Rollup / Vite / Angular optimizers
      const distIndexJs = fs.readFileSync(path.join(CONTAINER_PKG_DIR, 'dist/index.js'), 'utf8');
      expect(distIndexJs).toContain('@__NO_SIDE_EFFECTS__\nfunction defineContract');
    });
  });

  describe('multi-subpath cdi-spi.json manifests and narrow subpath codegen', () => {
    it('maps package.json exports subpaths to narrow pkg:// specifiers, resolves cross-subpath dependencies inside a single ContainerScope, and emits narrow subpath imports', async () => {
      // Single-entrypoint exports map omits subpathSummaries
      const singleEntryPkg = createWorkspace();
      singleEntryPkg.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/single-entry',
          version: '1.0.0',
          exports: {
            '.': './dist/index.js',
            import: './dist/index.js'
          }
        })
      );
      singleEntryPkg.writeFile('src/index.ts', 'export interface HealthPort { ok(): boolean; }\n');
      expect(generateSpiManifest({ rootDir: singleEntryPkg.rootDir }).manifest.subpathSummaries).toBeUndefined();

      const commercePkg = createWorkspace();
      linkContainerPackageIntoNodeModules(commercePkg.rootDir);
      commercePkg.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/commerce',
          version: '1.0.0',
          type: 'module',
          cdi: './cdi-spi.json',
          exports: {
            '.': {
              types: './dist/index.d.ts',
              import: './dist/index.js'
            },
            './billing': {
              types: './dist/billing/index.d.ts',
              import: {
                default: './dist/billing/index.js'
              }
            },
            './payment': './src/payment/index.ts',
            './http': ['./dist/missing-umd.cjs', './src/http.ts'],
            './internal-blocked': null,
            './package.json': './package.json'
          }
        })
      );

      commercePkg.writeFile(
        'src/http.ts',
        `
        import { Singleton } from '@sateen/cdi';

        @Singleton()
        export class HttpClient {
          public static instanceCount = 0;
          public readonly id: number;

          public constructor() {
            HttpClient.instanceCount += 1;
            this.id = HttpClient.instanceCount;
          }

          public post(endpoint: string, payload: string): string {
            return \`http#\${this.id}:\${endpoint}:\${payload}\`;
          }
        }
      `
      );

      commercePkg.writeFile(
        'src/payment/processor.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import { HttpClient } from '../http';

        export abstract class PaymentProcessor {
          public abstract settle(cents: number): string;
        }

        @Singleton()
        export class StripePaymentProcessor extends PaymentProcessor {
          public constructor(private readonly http: HttpClient) {
            super();
          }

          public settle(cents: number): string {
            return this.http.post('/v1/charges', String(cents));
          }
        }
      `
      );
      commercePkg.writeFile(
        'src/payment/index.ts',
        `
        import { PaymentProcessor, StripePaymentProcessor } from './processor';
        import type { ExternalTraceContext } from 'untracked-external-trace-pkg';
        export { PaymentProcessor, StripePaymentProcessor };
        export type { ExternalTraceContext };
      `
      );

      commercePkg.writeFile(
        'src/billing/contracts.ts',
        `
        import { defineContract } from '@sateen/cdi';

        export interface PurchaseGateway {
          purchase(planId: string, cents: number): string;
        }
        export const PurchaseGateway = defineContract<PurchaseGateway>('PurchaseGateway');
      `
      );
      commercePkg.writeFile(
        'src/billing/gateway.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import { PaymentProcessor } from '../payment';
        import { PurchaseGateway } from './contracts';
        export { PurchaseGateway };

        @Singleton()
        export class DefaultPurchaseGateway implements PurchaseGateway {
          public constructor(private readonly processor: PaymentProcessor) {}

          public purchase(planId: string, cents: number): string {
            return \`\${planId}=>\${this.processor.settle(cents)}\`;
          }
        }
      `
      );
      commercePkg.writeFile('src/billing/index.ts', "export * from './contracts';\nexport * from './gateway';\n");

      commercePkg.writeFile(
        'src/index.ts',
        `
        import { Singleton } from '@sateen/cdi';
        export * from './billing';

        @Singleton()
        export class CommerceSuiteInfo {
          public version(): string {
            return 'commerce-v1';
          }
        }
      `
      );

      const spiResult = generateSpiManifest({ rootDir: commercePkg.rootDir });
      expect(spiResult.packageName).toBe('@acme/commerce');
      expect(spiResult.manifest.subpathSummaries).toBeDefined();
      expect(Object.keys(spiResult.manifest.subpathSummaries ?? {}).sort()).toEqual([
        '@acme/commerce',
        '@acme/commerce/billing',
        '@acme/commerce/http',
        '@acme/commerce/payment'
      ]);

      // Consumer application importing from both narrow subpaths and root barrel
      const appWs = createWorkspace();
      linkContainerPackageIntoNodeModules(appWs.rootDir);
      const installedCommerceDir = path.join(appWs.rootDir, 'node_modules/@acme/commerce');
      fs.mkdirSync(path.dirname(installedCommerceDir), { recursive: true });
      fs.symlinkSync(commercePkg.rootDir, installedCommerceDir, 'dir');

      appWs.writeFile(
        'package.json',
        JSON.stringify({
          name: 'checkout-host-app',
          version: '1.0.0',
          type: 'module',
          dependencies: {
            '@acme/commerce': '1.0.0'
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
            verbatimModuleSyntax: true,
            baseUrl: '.',
            paths: {
              '@sateen/cdi': [path.join(CONTAINER_PKG_DIR, 'dist/index.d.ts')],
              '@acme/commerce': [path.join(commercePkg.rootDir, 'src/index.ts')],
              '@acme/commerce/billing': [path.join(commercePkg.rootDir, 'src/billing/index.ts')],
              '@acme/commerce/payment': [path.join(commercePkg.rootDir, 'src/payment/index.ts')],
              '@acme/commerce/http': [path.join(commercePkg.rootDir, 'src/http.ts')]
            }
          },
          include: ['src']
        })
      );
      appWs.writeFile(
        'src/checkout-controller.ts',
        `
        import type { CommerceSuiteInfo, PurchaseGateway as RootBarrelGateway } from '@acme/commerce';
        import type { PurchaseGateway } from '@acme/commerce/billing';
        import { HttpClient } from '@acme/commerce/http';
        import { Singleton } from '@sateen/cdi';

        @Singleton()
        export class CheckoutController {
          public constructor(
            private readonly billing: PurchaseGateway,
            private readonly barrelBilling: RootBarrelGateway,
            private readonly http: HttpClient,
            private readonly info: CommerceSuiteInfo
          ) {}

          public checkout(planId: string, cents: number): string {
            const sameGateway = this.billing === this.barrelBilling;
            return \`[\${this.info.version()}|same:\${sameGateway}|\${this.http.post('/ping', 'ok')}] \${this.billing.purchase(planId, cents)}\`;
          }
        }
      `
      );

      appWs.writeFile(
        'src/abstract-contracts.ts',
        `
        import { Singleton } from '@sateen/cdi';

        export abstract class AlphaGateway {
          public abstract id(): string;
        }

        export abstract class UnboundAbstractPort {
          public abstract noop(): void;
        }

        export abstract class AmbiguousAbstractPort {
          public abstract which(): string;
        }

        @Singleton()
        export class ConcreteAlphaGateway extends AlphaGateway {
          public id(): string {
            return 'alpha';
          }
        }

        @Singleton()
        export class AmbiguousImplOne extends AmbiguousAbstractPort {
          public which(): string {
            return 'one';
          }
        }

        @Singleton()
        export class AmbiguousImplTwo extends AmbiguousAbstractPort {
          public which(): string {
            return 'two';
          }
        }
      `
      );
      appWs.writeFile(
        'src/duplicate-alpha.ts',
        `
        import { Singleton } from '@sateen/cdi';

        export abstract class AlphaGateway {
          public abstract alt(): string;
        }

        @Singleton()
        export class DuplicateConcreteAlpha extends AlphaGateway {
          public alt(): string {
            return 'dup';
          }
        }
      `
      );

      const genResult = generateContainer({ rootDir: appWs.rootDir });
      expect(genResult.outputDir).toBe(path.join(appWs.rootDir, 'src/.cdi'));
      expect(genResult.outputPath).toBe(path.join(appWs.rootDir, 'src/.cdi/index.gen.ts'));
      const combinedGenerated = (genResult.writtenFiles ?? [])
        .map(filePath => fs.readFileSync(filePath, 'utf8'))
        .join('\n');
      expect(combinedGenerated).toContain("from '@acme/commerce/billing';");
      expect(combinedGenerated).toContain("from '@acme/commerce/payment';");
      expect(combinedGenerated).toContain("from '@acme/commerce/http';");
      expect(combinedGenerated).toContain("from '@acme/commerce';");

      // Inspect exposedInterfaces and exposedAbstractClasses on the resolved graph
      const appParser = new TsAstSourceParser();
      const appResolver = new WorkspaceModuleResolver(appWs.rootDir, appParser, undefined, [
        path.join(appWs.rootDir, 'src')
      ]);
      const controllerParsed = appResolver.getParsedFile(path.join(appWs.rootDir, 'src/checkout-controller.ts'));
      const abstractParsed = appResolver.getParsedFile(path.join(appWs.rootDir, 'src/abstract-contracts.ts'));
      const dupAbstractParsed = appResolver.getParsedFile(path.join(appWs.rootDir, 'src/duplicate-alpha.ts'));
      if (controllerParsed === undefined || abstractParsed === undefined || dupAbstractParsed === undefined) {
        throw new Error('Expected parsed source files for abstract contract verification.');
      }
      const prepared = prepareSpiAndExtensions({
        rootDir: appWs.rootDir,
        resolver: appResolver,
        parser: appParser,
        initialParsedFiles: [controllerParsed, abstractParsed, dupAbstractParsed],
        autoDiscoverPackages: true,
        loadServicesJson: true
      });
      const resolvedGraph = new BeanGraphBuilder(appResolver).build(prepared.parsedFiles, {
        entrypoints: { Checkout: ['CheckoutController'] }
      });
      const purchaseExposed = resolvedGraph.exposedInterfaces.find(item => item.interfaceName === 'PurchaseGateway');
      expect(purchaseExposed?.filePath).toBe('pkg://@acme/commerce/billing');
      expect(purchaseExposed?.hasContractToken).toBe(true);
      expect(resolvedGraph.exposedAbstractClasses?.map(item => item.className)).toEqual([
        'AlphaGateway',
        'PaymentProcessor'
      ]);
      const abstractExposed = resolvedGraph.exposedAbstractClasses?.find(item => item.className === 'PaymentProcessor');
      expect(abstractExposed?.filePath).toBe('pkg://@acme/commerce/payment');
      expect(abstractExposed?.asyncOnly).toBe(false);
      expect(resolvedGraph.slices[0]?.exposedAbstractClasses?.map(item => item.className)).toEqual([
        'PaymentProcessor'
      ]);

      // Bundle with esbuild and execute to verify shared singleton state across all subpaths
      const bundleOut = path.join(appWs.rootDir, 'dist-run/app.mjs');
      await esbuild.build({
        entryPoints: [genResult.outputPath],
        outfile: bundleOut,
        bundle: true,
        format: 'esm',
        target: 'es2022',
        platform: 'node',
        alias: {
          '@sateen/cdi': path.join(CONTAINER_PKG_DIR, 'src/index.ts'),
          '@acme/commerce': path.join(commercePkg.rootDir, 'src/index.ts'),
          '@acme/commerce/billing': path.join(commercePkg.rootDir, 'src/billing/index.ts'),
          '@acme/commerce/payment': path.join(commercePkg.rootDir, 'src/payment/index.ts'),
          '@acme/commerce/http': path.join(commercePkg.rootDir, 'src/http.ts')
        }
      });

      const runtimeMod = (await import(pathToFileURL(bundleOut).href)) as {
        createAppContainer(): {
          readonly checkoutController: { checkout(planId: string, cents: number): string };
        };
      };
      const container = runtimeMod.createAppContainer();
      expect(container.checkoutController.checkout('pro-annual', 9900)).toBe(
        '[commerce-v1|same:true|http#1:/ping:ok] pro-annual=>http#1:/v1/charges:9900'
      );
    });
  });

  describe('default cdi-container.gen.ts output, configuration sources, CLI --output, and dual ESM + CommonJS exports', () => {
    it('emits src/cdi-container.gen.ts by default and honors package.json cdi config objects and CLI --output flags', async () => {
      expect(DEFAULT_CONTAINER_OUTPUT).toBe('src/cdi-container.gen.ts');

      const ws = createWorkspace();
      ws.writeFile(
        'src/service.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class InvoiceService {}
      `
      );

      // Zero-config default emits src/.cdi/index.gen.ts
      const defaultGen = generateContainer({ rootDir: ws.rootDir });
      expect(defaultGen.outputDir).toBe(path.join(ws.rootDir, 'src/.cdi'));
      expect(defaultGen.outputPath).toBe(path.join(ws.rootDir, 'src/.cdi/index.gen.ts'));
      expect(fs.existsSync(defaultGen.outputPath)).toBe(true);
      expect(checkContainerFreshness({ rootDir: ws.rootDir })).toBe(true);

      let capturedOutputPath: string | undefined;
      let capturedAngularOutput: string | undefined;
      let capturedImportExtension: string | undefined;
      let capturedPrefersJs: boolean | undefined;
      generateContainer({
        rootDir: ws.rootDir,
        output: 'src/custom-app.gen.ts',
        importExtension: 'none',
        angular: { output: 'src/custom-app.ng.gen.ts' },
        extensions: [
          {
            name: 'capture-angular-context',
            validation(ctx): void {
              capturedOutputPath = ctx.outputPath;
              capturedAngularOutput = ctx.angularConfig?.output;
              capturedImportExtension = ctx.importExtension;
              capturedPrefersJs = ctx.prefersJsExtension;
            }
          }
        ]
      });
      expect(capturedOutputPath).toBe(path.join(ws.rootDir, 'src/custom-app.gen.ts'));
      expect(capturedAngularOutput).toBe('src/custom-app.ng.gen.ts');
      expect(capturedImportExtension).toBe('none');
      expect(capturedPrefersJs).toBe(false);

      // package.json "cdi": "./cdi-spi.json" string is ignored by loadProjectConfig
      ws.writeFile(
        'package.json',
        JSON.stringify({
          name: 'spi-string-pkg',
          cdi: './cdi-spi.json'
        })
      );
      expect(loadProjectConfig(ws.rootDir).output).toBeUndefined();

      // package.json "cdi": { ... } object is loaded when no standalone config file exists
      ws.writeFile(
        'package.json',
        JSON.stringify({
          name: 'pkg-configured-app',
          cdi: {
            output: 'src/pkg-configured.gen.ts',
            containerPrefix: 'PkgApp'
          }
        })
      );
      const pkgLoaded = loadProjectConfig(ws.rootDir);
      expect(pkgLoaded.output).toBe('src/pkg-configured.gen.ts');
      expect(pkgLoaded.containerPrefix).toBe('PkgApp');

      const logs: string[] = [];
      const errors: string[] = [];
      const logger = {
        info: (msg: string): void => {
          logs.push(msg);
        },
        error: (msg: string): void => {
          errors.push(msg);
        }
      };

      expect(await runCli(['generate'], ws.rootDir, logger)).toBe(0);
      expect(fs.existsSync(path.join(ws.rootDir, 'src/pkg-configured.gen.ts'))).toBe(true);

      // CLI --output <path> and --output=<path> override package/config output
      expect(await runCli(['generate', '--output', 'src/cli-space.gen.ts'], ws.rootDir, logger)).toBe(0);
      expect(fs.existsSync(path.join(ws.rootDir, 'src/cli-space.gen.ts'))).toBe(true);
      expect(await runCli(['check', '--output=src/cli-space.gen.ts'], ws.rootDir, logger)).toBe(0);
      expect(await runCli(['generate', '--output'], ws.rootDir, logger)).toBe(1);
      expect(await runCli(['generate', '--output='], ws.rootDir, logger)).toBe(1);
      expect(errors.length).toBeGreaterThan(0);
    });

    it('resolves @sateen/cdi and all subpaths via CommonJS createRequire with cross-realm contract symbol parity', () => {
      const cjsRequire = createRequire(import.meta.url);
      const cjsContainer = cjsRequire(path.join(CONTAINER_PKG_DIR, 'dist/index.cjs')) as typeof import('@sateen/cdi');
      const cjsCodegen = cjsRequire(
        path.join(CONTAINER_PKG_DIR, 'dist/codegen.cjs')
      ) as typeof import('@sateen/cdi/codegen');
      const cjsBundler = cjsRequire(
        path.join(CONTAINER_PKG_DIR, 'dist/bundler.cjs')
      ) as typeof import('@sateen/cdi/bundler');
      const cjsCli = cjsRequire(path.join(CONTAINER_PKG_DIR, 'dist/cli.cjs')) as typeof import('@sateen/cdi/cli');

      expect(typeof cjsContainer.defineContract).toBe('function');
      expect(typeof cjsCodegen.generateContainer).toBe('function');
      expect(typeof cjsBundler.sateenPlugin).toBe('function');
      expect(typeof cjsCli.runCli).toBe('function');

      const cjsContract = cjsContainer.defineContract<{ ping(): string }>('CrossRealmPort', { qualifier: 'v2' });
      // ESM readContractMetadata reads metadata created by CJS defineContract via Symbol.for
      expect(readContractMetadata(cjsContract)).toEqual({
        contractName: 'CrossRealmPort',
        qualifier: 'v2'
      });
    });
  });
});
