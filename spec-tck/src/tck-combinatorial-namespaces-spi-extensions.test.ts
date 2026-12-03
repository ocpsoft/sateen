/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { type CdiExtension, generateSpiManifest, type ServiceProviderDescriptor } from '@sateen/cdi/codegen';
import { TestDeployment } from '@sateen/test-harness';
import * as esbuild from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

const CONTAINER_PKG_DIR = path.resolve(import.meta.dirname, '../../packages/cdi');

function linkContainerPackage(projectRoot: string): void {
  const scopeDir = path.join(projectRoot, 'node_modules/@sateen');
  fs.mkdirSync(scopeDir, { recursive: true });
  const linkPath = path.join(scopeDir, 'cdi');
  if (!fs.existsSync(linkPath)) {
    fs.symlinkSync(CONTAINER_PKG_DIR, linkPath, 'dir');
  }
}

function buildAndInstallSpiPackage(
  pluginWs: TempCdiWorkspace,
  hostWs: TempCdiWorkspace,
  packageName: string,
  externalPackages: readonly string[] = []
): string {
  linkContainerPackage(pluginWs.rootDir);
  generateSpiManifest({ rootDir: pluginWs.rootDir });

  esbuild.buildSync({
    entryPoints: [path.join(pluginWs.rootDir, 'src/index.ts')],
    outfile: path.join(pluginWs.rootDir, 'index.js'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    external: ['@sateen/cdi', ...externalPackages]
  });

  const targetDir = path.join(hostWs.rootDir, 'node_modules', packageName);
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  fs.symlinkSync(pluginWs.rootDir, targetDir, 'dir');
  return targetDir;
}

describe('Combinatorial Composition: Cross-Package SPI Manifests, Declarative ServiceLoaders, Build Extensions, and Namespaces', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-combo-spi-ns-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('SPI and TypeScript namespace beans at top over host @Decorator + CdiExtension middle and cdi.services.json SDK leaf', () => {
    it('wires top-level SPI namespace orchestrators through extension-promoted alternatives, host decorators, and third-party ServiceProviderDescriptor leaves in codegen and TestDeployment', async () => {
      const invoicingSpi = createWorkspace();
      invoicingSpi.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/invoicing-spi',
          version: '1.0.0',
          type: 'module',
          main: './index.js',
          types: './src/index.ts',
          cdi: './cdi-spi.json'
        })
      );
      invoicingSpi.writeFile(
        'src/index.ts',
        `
        import { type AsyncProvider, Singleton } from '@sateen/cdi';

        export interface PdfExporter {
          render(payload: string): string;
        }

        export namespace Billing {
          export interface LedgerDriver {
            append(entry: string): string;
          }

          export interface TaxPolicyPlugin {
            tag(): string;
          }

          @Singleton()
          export class InvoiceOrchestrator {
            public constructor(
              private readonly ledger: LedgerDriver,
              private readonly policies: readonly TaxPolicyPlugin[],
              private readonly loadExporter: AsyncProvider<PdfExporter>
            ) {}

            public async issue(invoiceId: string, cents: number): Promise<string> {
              const policyTags = this.policies.map(policy => policy.tag()).join('+');
              const ledgerReceipt = this.ledger.append(\`\${invoiceId}:\${cents}[\${policyTags}]\`);
              const exporter = await this.loadExporter();
              return exporter.render(ledgerReceipt);
            }
          }
        }

        @Singleton()
        export class SpiInvoiceFacade {
          public constructor(private readonly orchestrator: Billing.InvoiceOrchestrator) {}

          public submit(invoiceId: string, cents: number): Promise<string> {
            return this.orchestrator.issue(invoiceId, cents);
          }
        }
      `
      );

      const hostWs = createWorkspace();
      linkContainerPackage(hostWs.rootDir);
      hostWs.writeFile(
        'package.json',
        JSON.stringify({
          name: 'host-invoicing-app',
          type: 'module',
          dependencies: { '@acme/invoicing-spi': '1.0.0', '@vendor/wal-sdk': '3.0.0' }
        })
      );
      const spiPkgDir = buildAndInstallSpiPackage(invoicingSpi, hostWs, '@acme/invoicing-spi');

      const vendorSdkDir = path.join(hostWs.rootDir, 'node_modules/@vendor/wal-sdk');
      fs.mkdirSync(vendorSdkDir, { recursive: true });
      fs.writeFileSync(
        path.join(vendorSdkDir, 'package.json'),
        JSON.stringify({
          name: '@vendor/wal-sdk',
          version: '3.0.0',
          type: 'module',
          main: './index.js',
          types: './index.d.ts'
        }),
        'utf8'
      );
      fs.writeFileSync(
        path.join(vendorSdkDir, 'index.js'),
        `
        export class RawWalClient {
          constructor(clusterRegion, getEpochSeed) {
            this.clusterRegion = clusterRegion;
            this.getEpochSeed = getEpochSeed;
          }
          writeRecord(line) {
            return \`wal(\${this.clusterRegion}#\${this.getEpochSeed()}):\${line}\`;
          }
        }
        export class SdkLazyPdfExporter {
          render(payload) {
            return \`pdf<\${payload}>\`;
          }
        }
      `,
        'utf8'
      );
      fs.writeFileSync(
        path.join(vendorSdkDir, 'index.d.ts'),
        `
        export declare class RawWalClient {
          constructor(clusterRegion: string, getEpochSeed: () => number);
          writeRecord(line: string): string;
        }
        export declare class SdkLazyPdfExporter {
          render(payload: string): string;
        }
      `,
        'utf8'
      );

      const adaptersPath = hostWs.writeFile(
        'src/adapters.ts',
        `
        import type { Billing } from '@acme/invoicing-spi';
        import { Decorator, type Delegate, Priority, Singleton } from '@sateen/cdi';
        import type { RawWalClient } from '@vendor/wal-sdk';

        @Singleton()
        export class LegacyInMemoryLedger implements Billing.LedgerDriver {
          public append(entry: string): string {
            return \`mem:\${entry}\`;
          }
        }

        @Singleton()
        export class DefaultFallbackLedger implements Billing.LedgerDriver {
          public append(entry: string): string {
            return \`fallback:\${entry}\`;
          }
        }

        export class WalLedgerBridge implements Billing.LedgerDriver {
          public constructor(private readonly walClient: RawWalClient) {}

          public append(entry: string): string {
            return this.walClient.writeRecord(entry);
          }
        }

        @Decorator()
        @Priority(50)
        export class ComplianceLedgerDecorator implements Billing.LedgerDriver {
          public constructor(private readonly delegate: Delegate<Billing.LedgerDriver>) {}

          public append(entry: string): string {
            return \`compliant(\${this.delegate.append(entry)})\`;
          }
        }

        export class VatTaxPolicy implements Billing.TaxPolicyPlugin {
          public tag(): string {
            return 'VAT';
          }
        }

        export class EcoDutyPolicy implements Billing.TaxPolicyPlugin {
          public tag(): string {
            return 'ECO';
          }
        }
      `
      );

      const sdkServiceDescriptors: readonly ServiceProviderDescriptor[] = [
        {
          implementation: 'RawWalClient',
          from: '@vendor/wal-sdk',
          scope: 'singleton',
          dependencies: [
            { paramName: 'clusterRegion', typeName: 'string', qualifier: 'clusterRegion' },
            { paramName: 'getEpochSeed', typeName: 'number', qualifier: 'epochSeed', kind: 'provider' }
          ]
        },
        {
          implementation: 'SdkLazyPdfExporter',
          from: '@vendor/wal-sdk',
          provides: [{ typeName: 'PdfExporter', from: '@acme/invoicing-spi' }],
          scope: 'singleton',
          lazy: true
        }
      ];

      hostWs.writeFile('cdi.services.json', JSON.stringify({ services: sdkServiceDescriptors }, null, 2));

      let validatedOrchestratorPresent = false;
      const governanceExtension: CdiExtension = {
        name: 'invoicing-governance-extension',
        discovery(ctx) {
          ctx.registerExternal({ name: 'clusterRegion', typeName: 'string', qualifier: 'clusterRegion' });
          ctx.registerExternal({ name: 'epochSeed', typeName: 'number', qualifier: 'epochSeed' });
        },
        enhancement(ctx) {
          for (const bean of ctx.findBeans(candidate => candidate.className === 'LegacyInMemoryLedger')) {
            bean.veto();
          }
          for (const bean of ctx.findBeans(candidate => candidate.className === 'WalLedgerBridge')) {
            bean.setScope('singleton');
            bean.markAlternative(400);
          }
          for (const bean of ctx.findBeans(candidate => candidate.className === 'EcoDutyPolicy')) {
            bean.setScope('singleton');
            bean.setPriority(10);
          }
          for (const bean of ctx.findBeans(candidate => candidate.className === 'VatTaxPolicy')) {
            bean.setScope('singleton');
            bean.setPriority(20);
          }
        },
        validation(ctx) {
          for (const bean of ctx.graph.beans.values()) {
            if (bean.className === 'Billing.InvoiceOrchestrator') {
              validatedOrchestratorPresent = true;
            }
          }
        }
      };

      const { mod } = await hostWs.generateAndImport<{
        createAppContainer: (ext: { readonly clusterRegion: string; readonly epochSeed: number }) => {
          readonly spiInvoiceFacade: { submit(invoiceId: string, cents: number): Promise<string> };
          readonly billing_InvoiceOrchestrator: { issue(invoiceId: string, cents: number): Promise<string> };
          dispose(): Promise<void>;
        };
      }>({
        extensions: [governanceExtension]
      });

      hostWs.assertTypechecksCleanly({
        '@acme/invoicing-spi': [path.join(spiPkgDir, 'src/index.ts')],
        '@vendor/wal-sdk': [path.join(vendorSdkDir, 'index.d.ts')]
      });
      expect(validatedOrchestratorPresent).toBe(true);

      const container = mod.createAppContainer({ clusterRegion: 'eu-west-1', epochSeed: 77 });
      const rendered = await container.spiInvoiceFacade.submit('INV-900', 12500);
      expect(rendered).toBe('pdf<compliant(wal(eu-west-1#77):INV-900:12500[VAT+ECO])>');
      await container.dispose();

      // Verify identical combinatorial graph in TestDeployment
      const adaptersModule = (await import(adaptersPath)) as Record<string, new (...args: never[]) => object>;
      const spiRuntimeModule = (await import(path.join(spiPkgDir, 'index.js'))) as {
        SpiInvoiceFacade: new (...args: never[]) => { submit(invoiceId: string, cents: number): Promise<string> };
      };

      await using deployment = await TestDeployment.create({
        rootDir: hostWs.rootDir,
        callerFile: adaptersPath,
        scanDirs: ['src']
      })
        .addClasses(
          adaptersModule.LegacyInMemoryLedger,
          adaptersModule.DefaultFallbackLedger,
          adaptersModule.WalLedgerBridge,
          adaptersModule.ComplianceLedgerDecorator,
          adaptersModule.VatTaxPolicy,
          adaptersModule.EcoDutyPolicy
        )
        .addSpiPackages('@acme/invoicing-spi')
        .addServiceProviders(...sdkServiceDescriptors)
        .addExtensions(governanceExtension)
        .bindExternal('clusterRegion', 'us-east-2', { typeName: 'string', qualifier: 'clusterRegion' })
        .bindExternal('epochSeed', 91, { typeName: 'number', qualifier: 'epochSeed' })
        .boot();

      const facade = deployment.get(spiRuntimeModule.SpiInvoiceFacade);
      expect(await facade.submit('INV-901', 4200)).toBe('pdf<compliant(wal(us-east-2#91):INV-901:4200[VAT+ECO])>');
    });
  });

  describe('ES module namespace imports (import * as / export * as) at top over SPI-contributed scope, stereotype, interceptor, open @Decorator<T>, and @Produces/@Disposes in middle with @Lazy nested namespace SPI leaf', () => {
    it('executes per-job scoped repositories backed by SPI stereotypes, open generic SPI decorators, SPI key-ring producers/disposers, and @Lazy nested namespace SPI leaves', async () => {
      const vaultSpi = createWorkspace();
      vaultSpi.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/vault-spi',
          version: '1.0.0',
          type: 'module',
          main: './index.js',
          types: './src/index.ts',
          cdi: './cdi-spi.json'
        })
      );
      vaultSpi.writeFile(
        'src/index.ts',
        `
        import {
          bindInterceptor,
          type CdiExternals,
          Decorator,
          defineScope,
          defineStereotype,
          type Delegate,
          Disposes,
          type InvocationContext,
          Lazy,
          type MethodInterceptor,
          type Named,
          Priority,
          Produces,
          Singleton
        } from '@sateen/cdi';

        export interface IdentifiableRecord {
          readonly id: string;
        }

        export interface VaultRepository<RecordType extends IdentifiableRecord> {
          seal(record: RecordType): Promise<string>;
        }

        export const JobScoped = defineScope('job');

        @Singleton()
        export class VaultCipherInterceptor implements MethodInterceptor<{ readonly cipher: string }> {
          public readonly log: string[] = [];

          public async intercept(ctx: InvocationContext<{ readonly cipher: string }>): Promise<unknown> {
            const label = ctx.options?.cipher ?? 'STEREO-AES';
            this.log.push(\`enter:\${label}:\${ctx.methodName}\`);
            const resolved = await ctx.proceed();
            return \`[\${label}]\${String(resolved)}\`;
          }
        }

        export const Ciphered = bindInterceptor(VaultCipherInterceptor, { cipher: 'AES-GCM' });

        export const VaultGatewayStereotype = defineStereotype({
          scope: 'job',
          interceptors: [VaultCipherInterceptor]
        });

        export class EphemeralKeyRing {
          public wiped = false;
          public constructor(
            public readonly keyId: number,
            public readonly masterSecret: string
          ) {}
        }

        @Singleton()
        export class VaultKeyRingProducer {
          private seq = 0;
          public readonly wipedKeys: string[] = [];

          @Produces()
          @JobScoped()
          public openKeyRing(vaultMasterSecret: Named<string, 'vaultMasterSecret'>): EphemeralKeyRing {
            this.seq += 1;
            return new EphemeralKeyRing(this.seq, vaultMasterSecret);
          }

          @Disposes()
          public wipeKeyRing(ring: EphemeralKeyRing): void {
            ring.wiped = true;
            this.wipedKeys.push(\`wiped#\${ring.keyId}:\${ring.masterSecret}\`);
          }
        }

        @Decorator()
        @Priority(25)
        export class ChecksumVaultDecorator<RecordType extends IdentifiableRecord>
          implements VaultRepository<RecordType>
        {
          public constructor(private readonly inner: Delegate<VaultRepository<RecordType>>) {}

          public async seal(record: RecordType): Promise<string> {
            const payload = await this.inner.seal(record);
            return \`crc(\${record.id})->\${payload}\`;
          }
        }

        export namespace Storage {
          export namespace Eu {
            @Lazy()
            @Singleton()
            export class FrankfurtBlobArchive {
              public loadCount = 0;

              public constructor() {
                this.loadCount += 1;
              }

              public persistBlob(keyLabel: string, docId: string): string {
                return \`fra-blob(\${keyLabel}/\${docId})\`;
              }
            }
          }
        }

        export namespace Config {
          export interface VaultExternals extends CdiExternals {
            readonly vaultMasterSecret: Named<string, 'vaultMasterSecret'>;
          }
        }
      `
      );

      const hostWs = createWorkspace();
      linkContainerPackage(hostWs.rootDir);
      hostWs.writeFile(
        'package.json',
        JSON.stringify({
          name: 'host-vault-app',
          type: 'module',
          dependencies: { '@acme/vault-spi': '1.0.0' }
        })
      );
      const vaultPkgDir = buildAndInstallSpiPackage(vaultSpi, hostWs, '@acme/vault-spi');

      hostWs.writeFile(
        'src/domain/records.ts',
        `
        import type * as spi from '@acme/vault-spi';

        export interface SecretDocument extends spi.IdentifiableRecord {
          readonly id: string;
          readonly classification: string;
        }
      `
      );

      hostWs.writeFile(
        'src/domain/barrel.ts',
        `
        export * as Records from './records';
      `
      );

      hostWs.writeFile(
        'src/repositories.ts',
        `
        import * as spi from '@acme/vault-spi';
        import * as cdi from '@sateen/cdi';
        import type * as Domain from './domain/barrel';

        @spi.VaultGatewayStereotype()
        export class SecretDocumentVaultRepository
          implements spi.VaultRepository<Domain.Records.SecretDocument>
        {
          private readonly keyRing = cdi.inject<spi.EphemeralKeyRing>();
          private readonly loadArchive = cdi.inject<cdi.AsyncProvider<spi.Storage.Eu.FrankfurtBlobArchive>>();

          @spi.Ciphered({ cipher: 'KMS-HSM' })
          public async seal(record: Domain.Records.SecretDocument): Promise<string> {
            const archive = await this.loadArchive();
            return archive.persistBlob(
              \`key#\${this.keyRing.keyId}:\${this.keyRing.masterSecret}\`,
              \`\${record.id}@\${record.classification}\`
            );
          }
        }
      `
      );

      hostWs.writeFile(
        'src/batch-controller.ts',
        `
        import * as spi from '@acme/vault-spi';
        import type * as cdi from '@sateen/cdi';
        import type * as Domain from './domain/barrel';

        @spi.JobScoped()
        export class ArchiveBatchController {
          public constructor(
            private readonly repoProvider: cdi.Provider<spi.VaultRepository<Domain.Records.SecretDocument>>,
            public readonly keyProducer: spi.VaultKeyRingProducer,
            public readonly cipherInterceptor: spi.VaultCipherInterceptor
          ) {}

          public sealInCurrentJob(doc: Domain.Records.SecretDocument): Promise<string> {
            return this.repoProvider().seal(doc);
          }
        }
      `
      );

      const { mod } = await hostWs.generateAndImport<{
        createAppContainer: (ext: { readonly vaultMasterSecret: string }) => {
          beginScope: (scopeName: string) => { dispose(): Promise<void> };
          readonly vaultKeyRingProducer: { readonly wipedKeys: readonly string[] };
          readonly vaultCipherInterceptor: { readonly log: readonly string[] };
          dispose(): Promise<void>;
        };
        resolveArchiveBatchController: (scope: unknown) => {
          sealInCurrentJob(doc: { readonly id: string; readonly classification: string }): Promise<string>;
        };
      }>();

      hostWs.assertTypechecksCleanly({
        '@acme/vault-spi': [path.join(vaultPkgDir, 'src/index.ts')]
      });

      const app = mod.createAppContainer({ vaultMasterSecret: 'root-secret-v1' });

      const job1 = app.beginScope('job');
      const job1Controller = mod.resolveArchiveBatchController(job1);
      const firstSeal = await job1Controller.sealInCurrentJob({ id: 'DOC-1', classification: 'TOP' });
      const secondSealSameJob = await job1Controller.sealInCurrentJob({ id: 'DOC-2', classification: 'RESTRICTED' });
      expect(firstSeal).toBe('crc(DOC-1)->[STEREO-AES][KMS-HSM]fra-blob(key#1:root-secret-v1/DOC-1@TOP)');
      expect(secondSealSameJob).toBe(
        'crc(DOC-2)->[STEREO-AES][KMS-HSM]fra-blob(key#1:root-secret-v1/DOC-2@RESTRICTED)'
      );
      expect(app.vaultKeyRingProducer.wipedKeys).toEqual([]);

      await job1.dispose();
      expect(app.vaultKeyRingProducer.wipedKeys).toEqual(['wiped#1:root-secret-v1']);

      const job2 = app.beginScope('job');
      const job2Controller = mod.resolveArchiveBatchController(job2);
      const thirdSealNewJob = await job2Controller.sealInCurrentJob({ id: 'DOC-3', classification: 'CONFIDENTIAL' });
      expect(thirdSealNewJob).toBe(
        'crc(DOC-3)->[STEREO-AES][KMS-HSM]fra-blob(key#2:root-secret-v1/DOC-3@CONFIDENTIAL)'
      );
      await job2.dispose();

      expect(app.vaultKeyRingProducer.wipedKeys).toEqual(['wiped#1:root-secret-v1', 'wiped#2:root-secret-v1']);
      expect(app.vaultCipherInterceptor.log).toEqual([
        'enter:STEREO-AES:seal',
        'enter:KMS-HSM:seal',
        'enter:STEREO-AES:seal',
        'enter:KMS-HSM:seal',
        'enter:STEREO-AES:seal',
        'enter:KMS-HSM:seal'
      ]);

      await app.dispose();
    });
  });
});
