/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { CdiDeploymentError } from '@sateen/cdi';
import { runCli } from '@sateen/cdi/cli';
import { type CdiExtension, generateSpiManifest, type ServiceProviderDescriptor } from '@sateen/cdi/codegen';
import { TestDeployment } from '@sateen/test-harness';
import ts from 'typescript';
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

function assertTypechecksCleanly(projectRoot: string): void {
  const tsconfigPath = path.join(projectRoot, 'tsconfig.json');
  const readCfg = ts.readConfigFile(tsconfigPath, file => fs.readFileSync(file, 'utf8'));
  const parsedCfg = ts.parseJsonConfigFileContent(readCfg.config, ts.sys, projectRoot);
  const program = ts.createProgram({
    rootNames: parsedCfg.fileNames,
    options: {
      ...parsedCfg.options,
      noEmit: true
    }
  });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (diagnostics.length > 0) {
    const formatted = ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCanonicalFileName: f => f,
      getCurrentDirectory: () => projectRoot,
      getNewLine: () => '\n'
    });
    throw new Error(`Generated container failed tsc typecheck:\n${formatted}`);
  }
}

describe('ServiceLoader SPI Manifests, Declarative Service Providers, and Build-Compatible Extensions', () => {
  const workspaces: TempCdiWorkspace[] = [];

  function createWorkspace(): TempCdiWorkspace {
    const ws = new TempCdiWorkspace('sateen-tck-spi-');
    workspaces.push(ws);
    return ws;
  }

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('cross-package SPI manifests (cdi-spi.json) and node_modules auto-discovery', () => {
    it('compiles plugin SPI manifests via generateSpiManifest and runCli build-spi and auto-wires cross-package beans, decorators, interceptors, producers, and lazy beans', async () => {
      const contractsPkg = createWorkspace();
      contractsPkg.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/payment-contracts',
          version: '1.0.0',
          type: 'module',
          main: './index.js',
          types: './index.d.ts',
          cdi: './cdi-spi.json'
        })
      );
      contractsPkg.writeFile(
        'src/contracts.ts',
        `
        import type { CdiExternals } from '@sateen/cdi';

        export interface PaymentGateway {
          charge(cents: number): string;
        }

        export interface SettlementReport {
          summary(): string;
        }

        export interface PluginExternals extends CdiExternals {
          readonly stripeMerchantId: string;
        }
      `
      );
      contractsPkg.writeFile('src/index.ts', "export * from './contracts';\n");

      const contractsManifestRes = generateSpiManifest({ rootDir: contractsPkg.rootDir });
      expect(contractsManifestRes.packageName).toBe('@acme/payment-contracts');
      expect(contractsManifestRes.written).toBe(true);
      expect(contractsManifestRes.interfaceCount).toBeGreaterThanOrEqual(2);
      // Idempotent second call returns written: false
      expect(generateSpiManifest({ rootDir: contractsPkg.rootDir }).written).toBe(false);

      const stripePlugin = createWorkspace();
      linkContainerPackageIntoNodeModules(stripePlugin.rootDir);
      stripePlugin.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/stripe-plugin',
          version: '1.0.0',
          type: 'module',
          main: './index.js',
          types: './index.d.ts',
          cdi: './cdi-spi.json'
        })
      );
      stripePlugin.writeFile(
        'src/interceptor.ts',
        `
        import { bindInterceptor, defineScope, type InvocationContext, type MethodInterceptor, Singleton } from '@sateen/cdi';

        export const SpiProxyScope = defineScope('spi-proxy-req', { proxy: true });

        @Singleton()
        export class StripeTraceInterceptor implements MethodInterceptor {
          public intercept(ctx: InvocationContext): unknown {
            const out = ctx.proceed();
            return typeof out === 'string' ? \`[spi-trace]\${out}\` : out;
          }
        }

        export const TracedByPlugin = bindInterceptor(StripeTraceInterceptor);
      `
      );
      stripePlugin.writeFile(
        'src/gateway.ts',
        `
        import type { PaymentGateway, SettlementReport } from '@acme/payment-contracts';
        import {
          Decorator,
          type Delegate,
          Disposes,
          Lazy,
          Priority,
          Produces,
          Singleton
        } from '@sateen/cdi';
        import { TracedByPlugin } from './interceptor';

        export class StripeConnectionHandle {
          public closed = false;
          public constructor(public readonly merchantId: string) {}
        }

        @Singleton()
        export class StripeConnectionProducer {
          public static lastClosedMerchant: string | undefined;

          @Produces()
          @Singleton()
          public createHandle(stripeMerchantId: string): StripeConnectionHandle {
            return new StripeConnectionHandle(stripeMerchantId);
          }

          @Disposes()
          public closeHandle(handle: StripeConnectionHandle): void {
            handle.closed = true;
            StripeConnectionProducer.lastClosedMerchant = handle.merchantId;
          }
        }

        @Singleton()
        @TracedByPlugin()
        export class StripePluginGateway implements PaymentGateway {
          public constructor(private readonly conn: StripeConnectionHandle) {}

          public charge(cents: number): string {
            return \`stripe(\${this.conn.merchantId}):\${cents}\`;
          }
        }

        @Decorator()
        @Priority(10)
        export class StripeFeeDecorator implements PaymentGateway {
          public constructor(private readonly delegate: Delegate<PaymentGateway>) {}

          public charge(cents: number): string {
            return \`fee+\${this.delegate.charge(cents)}\`;
          }
        }

        @Lazy()
        @Singleton()
        export class LazyStripeSettlementReport implements SettlementReport {
          public constructor(private readonly conn: StripeConnectionHandle) {}

          public summary(): string {
            return \`settlement:\${this.conn.merchantId}\`;
          }
        }
      `
      );
      stripePlugin.writeFile(
        'src/index.ts',
        `
        export * from './interceptor';
        export * from './gateway';
      `
      );

      const cliInfos: string[] = [];
      const cliErrors: string[] = [];
      const cliCode = await runCli(['build-spi'], stripePlugin.rootDir, {
        info: msg => cliInfos.push(msg),
        error: msg => cliErrors.push(msg)
      });
      expect(cliCode).toBe(0);
      expect(cliErrors).toEqual([]);
      expect(cliInfos.some(line => line.includes('@acme/stripe-plugin'))).toBe(true);

      // Build consumer app with @acme/payment-contracts and @acme/stripe-plugin installed in node_modules
      const appWs = createWorkspace();
      linkContainerPackageIntoNodeModules(appWs.rootDir);

      // Materialize @acme/payment-contracts in app node_modules
      const nmContractsDir = path.join(appWs.rootDir, 'node_modules/@acme/payment-contracts');
      fs.mkdirSync(nmContractsDir, { recursive: true });
      fs.copyFileSync(path.join(contractsPkg.rootDir, 'package.json'), path.join(nmContractsDir, 'package.json'));
      fs.copyFileSync(path.join(contractsPkg.rootDir, 'cdi-spi.json'), path.join(nmContractsDir, 'cdi-spi.json'));
      fs.writeFileSync(path.join(nmContractsDir, 'index.js'), 'export {};\n', 'utf8');
      fs.writeFileSync(
        path.join(nmContractsDir, 'index.d.ts'),
        `
        import type { CdiExternals } from '@sateen/cdi';
        export interface PaymentGateway { charge(cents: number): string; }
        export interface SettlementReport { summary(): string; }
        export interface PluginExternals extends CdiExternals { readonly stripeMerchantId: string; }
      `,
        'utf8'
      );

      // Materialize @acme/stripe-plugin in app node_modules with executable ESM JS + .d.ts
      const nmStripeDir = path.join(appWs.rootDir, 'node_modules/@acme/stripe-plugin');
      fs.mkdirSync(nmStripeDir, { recursive: true });
      fs.copyFileSync(path.join(stripePlugin.rootDir, 'package.json'), path.join(nmStripeDir, 'package.json'));
      fs.copyFileSync(path.join(stripePlugin.rootDir, 'cdi-spi.json'), path.join(nmStripeDir, 'cdi-spi.json'));
      fs.writeFileSync(
        path.join(nmStripeDir, 'index.js'),
        `
        export class StripeTraceInterceptor {
          intercept(ctx) {
            const out = ctx.proceed();
            return typeof out === 'string' ? \`[spi-trace]\${out}\` : out;
          }
        }
        export const TracedByPlugin = () => () => {};
        export class StripeConnectionHandle {
          constructor(merchantId) {
            this.merchantId = merchantId;
            this.closed = false;
          }
        }
        export class StripeConnectionProducer {
          static lastClosedMerchant = undefined;
          createHandle(stripeMerchantId) {
            return new StripeConnectionHandle(stripeMerchantId);
          }
          closeHandle(handle) {
            handle.closed = true;
            StripeConnectionProducer.lastClosedMerchant = handle.merchantId;
          }
        }
        export class StripePluginGateway {
          constructor(conn) {
            this.conn = conn;
          }
          charge(cents) {
            return \`stripe(\${this.conn.merchantId}):\${cents}\`;
          }
        }
        export class StripeFeeDecorator {
          constructor(delegate) {
            this.delegate = delegate;
          }
          charge(cents) {
            return \`fee+\${this.delegate.charge(cents)}\`;
          }
        }
        export class LazyStripeSettlementReport {
          constructor(conn) {
            this.conn = conn;
          }
          summary() {
            return \`settlement:\${this.conn.merchantId}\`;
          }
        }
      `,
        'utf8'
      );
      fs.writeFileSync(
        path.join(nmStripeDir, 'index.d.ts'),
        `
        import type { PaymentGateway, SettlementReport } from '@acme/payment-contracts';
        import type { Delegate, InvocationContext, MethodInterceptor } from '@sateen/cdi';
        export declare class StripeTraceInterceptor implements MethodInterceptor {
          intercept(ctx: InvocationContext): unknown;
        }
        export declare const TracedByPlugin: () => ClassDecorator & MethodDecorator;
        export declare class StripeConnectionHandle {
          closed: boolean;
          readonly merchantId: string;
          constructor(merchantId: string);
        }
        export declare class StripeConnectionProducer {
          static lastClosedMerchant: string | undefined;
          createHandle(stripeMerchantId: string): StripeConnectionHandle;
          closeHandle(handle: StripeConnectionHandle): void;
        }
        export declare class StripePluginGateway implements PaymentGateway {
          constructor(conn: StripeConnectionHandle);
          charge(cents: number): string;
        }
        export declare class StripeFeeDecorator implements PaymentGateway {
          constructor(delegate: Delegate<PaymentGateway>);
          charge(cents: number): string;
        }
        export declare class LazyStripeSettlementReport implements SettlementReport {
          constructor(conn: StripeConnectionHandle);
          summary(): string;
        }
      `,
        'utf8'
      );

      appWs.writeFile(
        'package.json',
        JSON.stringify({
          name: 'consumer-checkout-app',
          version: '1.0.0',
          type: 'module',
          dependencies: {
            '@acme/payment-contracts': '1.0.0',
            '@acme/stripe-plugin': '1.0.0'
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
            skipLibCheck: false
          },
          include: ['src']
        })
      );
      appWs.writeFile(
        'src/checkout.ts',
        `
        import type { PaymentGateway, SettlementReport } from '@acme/payment-contracts';
        import { type AsyncProvider, Singleton } from '@sateen/cdi';

        @Singleton()
        export class CheckoutCoordinator {
          public constructor(
            private readonly gateway: PaymentGateway,
            private readonly loadReport: AsyncProvider<SettlementReport>
          ) {}

          public pay(cents: number): string {
            return this.gateway.charge(cents);
          }

          public async fetchReport(): Promise<string> {
            const report = await this.loadReport();
            return report.summary();
          }
        }
      `
      );

      const { result, mod } = await appWs.generateAndImport<{
        bootstrapAppContainer(externals: { readonly stripeMerchantId: string }): Promise<{
          readonly checkoutCoordinator: {
            pay(cents: number): string;
            fetchReport(): Promise<string>;
          };
          readonly stripeConnectionHandle: {
            readonly closed: boolean;
            readonly merchantId: string;
          };
          dispose(): Promise<void>;
        }>;
        resolveStripeConnectionProducer_CreateHandle(scope: unknown): {
          readonly closed: boolean;
          readonly merchantId: string;
        };
      }>();

      expect(result.code).toContain("from '@acme/stripe-plugin';");
      expect(result.code).toContain("await import('@acme/stripe-plugin');");
      assertTypechecksCleanly(appWs.rootDir);

      const container = await mod.bootstrapAppContainer({ stripeMerchantId: 'merch_live_99' });
      const handle = mod.resolveStripeConnectionProducer_CreateHandle(
        (container as unknown as { readonly scope: unknown }).scope
      );
      expect(handle.closed).toBe(false);
      expect(container.checkoutCoordinator.pay(2500)).toBe('fee+[spi-trace]stripe(merch_live_99):2500');
      expect(await container.checkoutCoordinator.fetchReport()).toBe('settlement:merch_live_99');
      await container.dispose();
      expect(handle.closed).toBe(true);

      // Disabling autoDiscoverPackages without explicit spiPackages fails with MISSING_BINDING
      expect(() =>
        appWs.generate({
          output: 'src/disabled.gen.ts',
          autoDiscoverPackages: false
        })
      ).toThrowError(CdiDeploymentError);

      // Explicit spiPackages works even when autoDiscoverPackages is false
      const explicitRes = appWs.generate({
        output: 'src/explicit-spi.gen.ts',
        autoDiscoverPackages: false,
        spiPackages: ['@acme/payment-contracts', path.join(nmStripeDir, 'cdi-spi.json')]
      });
      expect(explicitRes.code).toContain("from '@acme/stripe-plugin';");
    });

    it('auto-discovers cdi-spi.json from @sateen/plugin-* and community sateen-plugin-* packages in devDependencies while ignoring non-plugin devDependencies', () => {
      const appWs = createWorkspace();
      const pluginDir = path.join(appWs.rootDir, 'node_modules/sateen-plugin-widget');
      fs.mkdirSync(path.join(pluginDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({
          name: 'sateen-plugin-widget',
          version: '1.0.0',
          type: 'module',
          cdi: './cdi-spi.json',
          exports: { '.': './src/index.ts' }
        }),
        'utf8'
      );
      fs.writeFileSync(
        path.join(pluginDir, 'src/index.ts'),
        `
        import { defineScope } from '@sateen/cdi';
        export const WidgetScoped = defineScope('widget', { parent: 'session' });
      `,
        'utf8'
      );
      generateSpiManifest({ rootDir: pluginDir, output: 'cdi-spi.json' });

      // Non-plugin devDependency with a cdi-spi.json must NOT be auto-discovered into production codegen
      const testOnlyDir = path.join(appWs.rootDir, 'node_modules/@acme/dev-only-fakes');
      fs.mkdirSync(path.join(testOnlyDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(testOnlyDir, 'package.json'),
        JSON.stringify({
          name: '@acme/dev-only-fakes',
          version: '1.0.0',
          type: 'module',
          cdi: './cdi-spi.json',
          exports: { '.': './src/index.ts' }
        }),
        'utf8'
      );
      fs.writeFileSync(
        path.join(testOnlyDir, 'src/index.ts'),
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class UnwantedDevSingleton {}
      `,
        'utf8'
      );
      generateSpiManifest({ rootDir: testOnlyDir, output: 'cdi-spi.json' });

      appWs.writeFile(
        'package.json',
        JSON.stringify({
          name: 'widget-consumer',
          type: 'module',
          devDependencies: {
            '@acme/dev-only-fakes': '1.0.0',
            'sateen-plugin-widget': '1.0.0'
          }
        })
      );
      appWs.writeFile(
        'src/panel.ts',
        `
        import { WidgetScoped } from 'sateen-plugin-widget';

        @WidgetScoped()
        export class WidgetState {
          public open = true;
        }
      `
      );

      const res = appWs.generate();
      const combinedWidgetCode = (res.writtenFiles ?? []).map(filePath => fs.readFileSync(filePath, 'utf8')).join('\n');
      expect(combinedWidgetCode).toContain("'widget'");
      expect(combinedWidgetCode).not.toContain('UnwantedDevSingleton');
    });
  });

  describe('declarative ServiceLoader (cdi.services.json and ServiceProviderDescriptor)', () => {
    it('wires unannotated third-party SDK classes and local classes declared via cdi.services.json and programmatic services', async () => {
      const ws = createWorkspace();
      linkContainerPackageIntoNodeModules(ws.rootDir);

      // Install a completely unannotated third-party SDK package (no @sateen dependency, no cdi-spi.json)
      const sdkDir = path.join(ws.rootDir, 'node_modules/@vendor/legacy-mailer');
      fs.mkdirSync(sdkDir, { recursive: true });
      fs.writeFileSync(
        path.join(sdkDir, 'package.json'),
        JSON.stringify({
          name: '@vendor/legacy-mailer',
          version: '2.1.0',
          type: 'module',
          main: './index.js',
          types: './index.d.ts'
        }),
        'utf8'
      );
      fs.writeFileSync(
        path.join(sdkDir, 'index.js'),
        `
        export class LegacySmtpTransport {
          constructor(smtpHost, getBackupTag) {
            this.smtpHost = smtpHost;
            this.getBackupTag = getBackupTag;
          }
          send(recipient) {
            return \`smtp(\${this.smtpHost}|\${this.getBackupTag()}):\${recipient}\`;
          }
        }
        export class LazyBulkArchiver {
          archive(batchId) {
            return \`archived:\${batchId}\`;
          }
        }
      `,
        'utf8'
      );
      fs.writeFileSync(
        path.join(sdkDir, 'index.d.ts'),
        `
        export declare class LegacySmtpTransport {
          constructor(smtpHost: string, getBackupTag: () => string);
          send(recipient: string): string;
        }
        export declare class LazyBulkArchiver {
          archive(batchId: string): string;
        }
      `,
        'utf8'
      );

      ws.writeFile(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            skipLibCheck: false
          },
          include: ['src']
        })
      );

      ws.writeFile(
        'src/contracts.ts',
        `
        import type { CdiExternals, Named } from '@sateen/cdi';

        export interface MailTransport {
          send(recipient: string): string;
        }

        export interface BulkArchiver {
          archive(batchId: string): string;
        }

        export interface AuditJournal {
          record(entry: string): string;
        }

        export interface MailExternals extends CdiExternals {
          readonly smtpHost: Named<string, 'smtpHost'>;
        }
      `
      );

      ws.writeFile(
        'src/local-unannotated.ts',
        `
        export class BackupTagSource {
          public tag(): string {
            return 'v2';
          }
        }

        export class DefaultConsoleTransport {
          public send(recipient: string): string {
            return \`console:\${recipient}\`;
          }
        }

        export class LocalAuditJournal {
          public record(entry: string): string {
            return \`journal:\${entry}\`;
          }
        }
      `
      );

      ws.writeFile(
        'src/notification-service.ts',
        `
        import { type AsyncProvider, Singleton } from '@sateen/cdi';
        import type { AuditJournal, BulkArchiver, MailTransport } from './contracts';

        @Singleton()
        export class NotificationService {
          public constructor(
            private readonly transport: MailTransport,
            private readonly loadArchiver: AsyncProvider<BulkArchiver>,
            private readonly journal: AuditJournal
          ) {}

          public notify(user: string): string {
            return \`\${this.transport.send(user)}|\${this.journal.record(user)}\`;
          }

          public async archiveBatch(id: string): Promise<string> {
            const archiver = await this.loadArchiver();
            return archiver.archive(id);
          }
        }
      `
      );

      ws.writeFile(
        'cdi.services.json',
        JSON.stringify({
          services: [
            {
              implementation: 'DefaultConsoleTransport',
              from: './src/local-unannotated',
              provides: ['MailTransport'],
              scope: 'singleton'
            },
            {
              implementation: 'LocalAuditJournal',
              from: './src/local-unannotated',
              provides: ['AuditJournal'],
              scope: 'singleton'
            },
            {
              implementation: 'LegacySmtpTransport',
              from: '@vendor/legacy-mailer',
              provides: [{ typeName: 'MailTransport', from: './src/contracts' }],
              scope: 'singleton',
              alternative: true,
              priority: 200,
              dependencies: [
                { paramName: 'smtpHost', typeName: 'string', qualifier: 'smtpHost' },
                { paramName: 'getBackupTag', typeName: 'string', qualifier: 'backupTag', kind: 'provider' }
              ]
            }
          ] satisfies readonly ServiceProviderDescriptor[]
        })
      );

      const { mod } = await ws.generateAndImport<{
        bootstrapAppContainer(externals: { readonly smtpHost: string; readonly backupTag: string }): Promise<{
          readonly notificationService: {
            notify(user: string): string;
            archiveBatch(id: string): Promise<string>;
          };
          dispose(): Promise<void>;
        }>;
      }>({
        externals: [{ name: 'backupTag', typeName: 'string', qualifier: 'backupTag' }],
        services: [
          {
            implementation: 'LazyBulkArchiver',
            from: '@vendor/legacy-mailer',
            provides: ['BulkArchiver'],
            scope: 'singleton',
            lazy: true
          }
        ]
      });

      assertTypechecksCleanly(ws.rootDir);

      const container = await mod.bootstrapAppContainer({
        smtpHost: 'mail.acme.internal',
        backupTag: 'tag9'
      });
      expect(container.notificationService.notify('alice@example.com')).toBe(
        'smtp(mail.acme.internal|tag9):alice@example.com|journal:alice@example.com'
      );
      expect(await container.notificationService.archiveBatch('B-42')).toBe('archived:B-42');
      await container.dispose();
    });

    it('resolves provides and dependencies specifiers relative to path.dirname(resolvedTargetFile) for subdirectory local files while anchoring virtual pkg:// descriptors to rootDir', async () => {
      const ws = createWorkspace();
      linkContainerPackageIntoNodeModules(ws.rootDir);

      const sdkDir = path.join(ws.rootDir, 'node_modules/@vendor/external-audit-sink');
      fs.mkdirSync(sdkDir, { recursive: true });
      fs.writeFileSync(
        path.join(sdkDir, 'package.json'),
        JSON.stringify({
          name: '@vendor/external-audit-sink',
          version: '1.0.0',
          type: 'module',
          main: './index.js',
          types: './index.d.ts'
        }),
        'utf8'
      );
      fs.writeFileSync(
        path.join(sdkDir, 'index.js'),
        `
        export class ExternalAuditSink {
          constructor(formatter) {
            this.formatter = formatter;
          }
          emit(code) {
            return \`sink(\${this.formatter.format(code)})\`;
          }
        }
      `,
        'utf8'
      );
      fs.writeFileSync(
        path.join(sdkDir, 'index.d.ts'),
        `
        export declare class ExternalAuditSink {
          constructor(formatter: { format(code: string): string });
          emit(code: string): string;
        }
      `,
        'utf8'
      );

      ws.writeFile(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            skipLibCheck: false
          },
          include: ['src']
        })
      );

      ws.writeFile(
        'src/contracts/compliance-contracts.ts',
        `
        import type { CdiExternals, Named } from '@sateen/cdi';

        export interface ComplianceScreener {
          screen(orderId: string): string;
        }

        export interface StampFormatter {
          format(code: string): string;
        }

        export interface AuditSink {
          emit(code: string): string;
        }

        export interface ComplianceExternals extends CdiExternals {
          readonly regionPrefix: Named<string, 'regionPrefix'>;
        }
      `
      );

      ws.writeFile(
        'src/support/iso-stamp-formatter.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import type { StampFormatter } from '../contracts/compliance-contracts';

        @Singleton()
        export class IsoStampFormatter implements StampFormatter {
          public format(code: string): string {
            return \`ISO-\${code}\`;
          }
        }
      `
      );

      // Subdirectory local SDK class without CDI imports, interface implements, or typed DI constructor annotations
      ws.writeFile(
        'src/vendor/subdir/legacy-compliance-sdk.ts',
        `
        export class SubdirLegacyComplianceScreener {
          private readonly prefix: string;
          private readonly formatter: { format(code: string): string };
          private readonly sink: { emit(code: string): string };

          public constructor(
            prefix: string,
            formatter: { format(code: string): string },
            sink: { emit(code: string): string }
          ) {
            this.prefix = prefix;
            this.formatter = formatter;
            this.sink = sink;
          }

          public screen(orderId: string): string {
            return \`\${this.prefix}:\${this.formatter.format(orderId)}:\${this.sink.emit(orderId)}\`;
          }
        }
      `
      );

      ws.writeFile(
        'src/compliance-Facade.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import type { ComplianceScreener } from './contracts/compliance-contracts';

        @Singleton()
        export class ComplianceFacade {
          public constructor(private readonly screener: ComplianceScreener) {}

          public verify(orderId: string): string {
            return this.screener.screen(orderId);
          }
        }
      `
      );

      ws.writeFile(
        'cdi.services.json',
        JSON.stringify({
          services: [
            {
              implementation: 'SubdirLegacyComplianceScreener',
              from: './src/vendor/subdir/legacy-compliance-sdk',
              provides: [{ typeName: 'ComplianceScreener', from: './src/contracts/compliance-contracts' }],
              scope: 'singleton',
              dependencies: [
                { paramName: 'prefix', typeName: 'string', qualifier: 'regionPrefix' },
                { paramName: 'formatter', typeName: 'StampFormatter', from: './src/contracts/compliance-contracts' },
                { paramName: 'sink', typeName: 'AuditSink' }
              ]
            },
            {
              implementation: 'ExternalAuditSink',
              from: '@vendor/external-audit-sink',
              provides: ['AuditSink'],
              scope: 'singleton',
              dependencies: [
                { paramName: 'formatter', typeName: 'StampFormatter', from: './src/contracts/compliance-contracts' }
              ]
            }
          ] satisfies readonly ServiceProviderDescriptor[]
        })
      );

      const { mod } = await ws.generateAndImport<{
        bootstrapAppContainer(externals: { readonly regionPrefix: string }): Promise<{
          readonly complianceFacade: { verify(orderId: string): string };
          dispose(): Promise<void>;
        }>;
      }>();

      assertTypechecksCleanly(ws.rootDir);

      const container = await mod.bootstrapAppContainer({ regionPrefix: 'EU' });
      expect(container.complianceFacade.verify('ORD-7')).toBe('EU:ISO-ORD-7:sink(ISO-ORD-7)');
      await container.dispose();
    });
  });

  describe('build-compatible CdiExtension lifecycle (discovery, enhancement, validation)', () => {
    it('executes discovery, enhancement bean mutations, and custom validation rules at compile time', async () => {
      const ws = createWorkspace();
      linkContainerPackageIntoNodeModules(ws.rootDir);
      ws.writeFile(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            skipLibCheck: false
          },
          include: ['src']
        })
      );
      ws.writeFile(
        'src/services.ts',
        `
        import { type AsyncProvider, type Named, Singleton } from '@sateen/cdi';

        export interface FeatureStore {
          mode(): string;
        }

        @Singleton()
        export class DeprecatedFeatureStore implements FeatureStore {
          public mode(): string {
            return 'deprecated';
          }
        }

        export class StandardFeatureStore implements FeatureStore {
          public mode(): string {
            return 'standard';
          }
        }

        export class CanaryFeatureStore implements FeatureStore {
          public constructor(private readonly envName: Named<string, 'envName'>) {}
          public mode(): string {
            return \`canary:\${this.envName}\`;
          }
        }

        export class HeavyAnalyticsEngine {
          public compute(): string {
            return 'analytics-ready';
          }
        }

        @Singleton()
        export class AppController {
          public constructor(
            private readonly primaryStore: FeatureStore,
            private readonly stdStore: Named<FeatureStore, 'std'>,
            private readonly loadAnalytics: AsyncProvider<HeavyAnalyticsEngine>
          ) {}

          public status(): string {
            return \`\${this.primaryStore.mode()}|\${this.stdStore.mode()}\`;
          }

          public async runAnalytics(): Promise<string> {
            const engine = await this.loadAnalytics();
            return engine.compute();
          }
        }
      `
      );

      let observedBeanCountInValidation = 0;
      const platformExtension: CdiExtension = {
        name: 'acme-platform-extension',
        discovery(ctx) {
          ctx.registerExternal({ name: 'envName', typeName: 'string', qualifier: 'envName' });
          ctx.registerServiceProvider({
            implementation: 'HeavyAnalyticsEngine',
            from: './src/services'
          });
        },
        enhancement(ctx) {
          for (const bean of ctx.getBeans()) {
            if (bean.className === 'DeprecatedFeatureStore') {
              bean.veto();
            }
          }
          for (const bean of ctx.findBeans(b => b.className === 'StandardFeatureStore')) {
            bean.setScope('singleton');
            bean.setQualifier('std');
            bean.markPrimary(false);
            bean.setPriority(5);
          }
          for (const bean of ctx.findBeans(b => b.className === 'CanaryFeatureStore')) {
            bean.setScope('singleton');
            bean.markAlternative(500);
          }
          for (const bean of ctx.findBeans(b => b.className === 'HeavyAnalyticsEngine')) {
            bean.setScope('singleton');
            bean.markLazy(true);
          }
        },
        validation(ctx) {
          observedBeanCountInValidation = ctx.graph.beans.size;
        }
      };

      const { mod } = await ws.generateAndImport<{
        bootstrapAppContainer(externals: { readonly envName: string }): Promise<{
          readonly appController: {
            status(): string;
            runAnalytics(): Promise<string>;
          };
          dispose(): Promise<void>;
        }>;
      }>({
        extensions: [platformExtension]
      });

      assertTypechecksCleanly(ws.rootDir);
      expect(observedBeanCountInValidation).toBe(4);

      const container = await mod.bootstrapAppContainer({ envName: 'eu-central' });
      expect(container.appController.status()).toBe('canary:eu-central|standard');
      expect(await container.appController.runAnalytics()).toBe('analytics-ready');
      await container.dispose();

      // Custom validation errors surface as CdiDeploymentError('CONFIGURATION_ERROR')
      const rejectingExtension: CdiExtension = {
        name: 'architecture-policy',
        validation(ctx) {
          if (ctx.graph.beans.size > 0) {
            ctx.addDeploymentError('Forbidden deployment topology detected by policy.');
          }
        }
      };

      try {
        ws.generate({
          output: 'src/rejected.gen.ts',
          extensions: [platformExtension, rejectingExtension]
        });
        expect.unreachable('Expected validation extension to fail deployment');
      } catch (err) {
        expect(err).toBeInstanceOf(CdiDeploymentError);
        expect((err as CdiDeploymentError).code).toBe('CONFIGURATION_ERROR');
        expect((err as CdiDeploymentError).message).toContain('Forbidden deployment topology detected by policy.');
      }
    });
  });

  describe('TestDeployment integration with addSpiPackages, addServiceProviders, and addExtensions', () => {
    it('boots in-memory test deployments combining local classes, SPI packages, third-party service providers, and CdiExtensions', async () => {
      const pluginWs = createWorkspace();
      pluginWs.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/tax-spi',
          version: '1.0.0',
          type: 'module',
          main: './index.js',
          cdi: './cdi-spi.json'
        })
      );
      pluginWs.writeFile(
        'src/index.ts',
        `
        import { Singleton } from '@sateen/cdi';

        export interface TaxEngine {
          rateFor(country: string): number;
        }

        @Singleton()
        export class DefaultSpiTaxEngine implements TaxEngine {
          public rateFor(country: string): number {
            return country === 'DE' ? 0.19 : 0.07;
          }
        }
      `
      );
      generateSpiManifest({ rootDir: pluginWs.rootDir });

      const testWs = createWorkspace();
      const nmTaxDir = path.join(testWs.rootDir, 'node_modules/@acme/tax-spi');
      fs.mkdirSync(nmTaxDir, { recursive: true });
      fs.copyFileSync(path.join(pluginWs.rootDir, 'package.json'), path.join(nmTaxDir, 'package.json'));
      fs.copyFileSync(path.join(pluginWs.rootDir, 'cdi-spi.json'), path.join(nmTaxDir, 'cdi-spi.json'));
      fs.writeFileSync(
        path.join(nmTaxDir, 'index.js'),
        `
        export class DefaultSpiTaxEngine {
          rateFor(country) {
            return country === 'DE' ? 0.19 : 0.07;
          }
        }
      `,
        'utf8'
      );

      const nmFormatterDir = path.join(testWs.rootDir, 'node_modules/@vendor/currency-fmt');
      fs.mkdirSync(nmFormatterDir, { recursive: true });
      fs.writeFileSync(
        path.join(nmFormatterDir, 'package.json'),
        JSON.stringify({
          name: '@vendor/currency-fmt',
          version: '1.0.0',
          type: 'module',
          main: './index.js'
        }),
        'utf8'
      );
      fs.writeFileSync(
        path.join(nmFormatterDir, 'index.js'),
        `
        export class EuroFormatter {
          format(amount) {
            return \`EUR \${amount.toFixed(2)}\`;
          }
        }
      `,
        'utf8'
      );

      testWs.writeFile('package.json', JSON.stringify({ name: 'test-deployment-spi-app', type: 'module' }));
      const invoiceFile = testWs.writeFile(
        'src/invoice-calculator.ts',
        `
        import type { TaxEngine } from '@acme/tax-spi';
        import { Singleton } from '@sateen/cdi';

        export interface CurrencyFormatter {
          format(amount: number): string;
        }

        @Singleton()
        export class InvoiceCalculator {
          public constructor(
            private readonly tax: TaxEngine,
            private readonly formatter: CurrencyFormatter
          ) {}

          public total(net: number, country: string): string {
            const gross = net * (1 + this.tax.rateFor(country));
            return this.formatter.format(gross);
          }
        }
      `
      );

      const { InvoiceCalculator } = (await import(invoiceFile)) as {
        InvoiceCalculator: new (...args: never[]) => { total(net: number, country: string): string };
      };

      let extensionRan = false;
      const traceExtension: CdiExtension = {
        name: 'test-extension',
        validation(ctx) {
          extensionRan = ctx.graph.beans.size >= 3;
        }
      };

      await using deployment = await TestDeployment.create({
        rootDir: testWs.rootDir,
        callerFile: invoiceFile,
        scanDirs: ['src']
      })
        .addClasses(InvoiceCalculator)
        .addSpiPackages('@acme/tax-spi')
        .addServiceProviders({
          implementation: 'EuroFormatter',
          from: '@vendor/currency-fmt',
          provides: ['CurrencyFormatter'],
          scope: 'singleton'
        })
        .addExtensions(traceExtension)
        .boot();

      expect(extensionRan).toBe(true);
      const calc = deployment.get(InvoiceCalculator);
      expect(calc.total(100, 'DE')).toBe('EUR 119.00');
    });

    it('resolves unlinked local SPI package directories via src/index.ts and index.js and surfaces clear errors on unresolvable runtime modules', async () => {
      const tsSpiPlugin = createWorkspace();
      tsSpiPlugin.writeFile(
        'package.json',
        JSON.stringify({
          name: '@unlinked/ts-plugin',
          version: '1.0.0',
          type: 'module'
        })
      );
      tsSpiPlugin.writeFile(
        'src/index.ts',
        `
        import { Singleton } from '@sateen/cdi';

        export interface TsPluginService {
          ping(): string;
        }

        @Singleton()
        export class TsPluginServiceImpl implements TsPluginService {
          public ping(): string {
            return 'ts-unlinked-ok';
          }
        }
      `
      );
      generateSpiManifest({ rootDir: tsSpiPlugin.rootDir });

      const jsSpiPlugin = createWorkspace();
      jsSpiPlugin.writeFile(
        'package.json',
        JSON.stringify({
          name: '@unlinked/js-plugin',
          version: '1.0.0',
          type: 'module'
        })
      );
      jsSpiPlugin.writeFile(
        'lib/source.ts',
        `
        import { Singleton } from '@sateen/cdi';

        export interface JsPluginService {
          pong(): string;
        }

        @Singleton()
        export class JsPluginServiceImpl implements JsPluginService {
          public pong(): string {
            return 'js-unlinked-ok';
          }
        }
      `
      );
      generateSpiManifest({ rootDir: jsSpiPlugin.rootDir, scan: ['lib'] });
      jsSpiPlugin.writeFile(
        'index.js',
        `
        export class JsPluginServiceImpl {
          pong() {
            return 'js-unlinked-ok';
          }
        }
      `
      );

      const brokenSpiPlugin = createWorkspace();
      brokenSpiPlugin.writeFile(
        'package.json',
        JSON.stringify({
          name: '@unlinked/no-entry-plugin',
          version: '1.0.0',
          type: 'module'
        })
      );
      brokenSpiPlugin.writeFile(
        'lib/source.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class MissingRuntimeEntryBean {}
      `
      );
      generateSpiManifest({ rootDir: brokenSpiPlugin.rootDir, scan: ['lib'] });

      const hostWs = createWorkspace();
      hostWs.writeFile('package.json', JSON.stringify({ name: 'unlinked-host', type: 'module' }));
      const nmStubDir = path.join(hostWs.rootDir, 'node_modules/@vendor/empty-mod');
      fs.mkdirSync(nmStubDir, { recursive: true });
      fs.writeFileSync(
        path.join(nmStubDir, 'package.json'),
        JSON.stringify({ name: '@vendor/empty-mod', version: '1.0.0', type: 'module', main: './index.js' }),
        'utf8'
      );
      fs.writeFileSync(path.join(nmStubDir, 'index.js'), 'export const placeholder = 1;\n', 'utf8');

      const consumerFile = hostWs.writeFile(
        'src/consumer.ts',
        `
        import type { JsPluginService } from '@unlinked/js-plugin';
        import type { TsPluginService } from '@unlinked/ts-plugin';
        import { Singleton } from '@sateen/cdi';

        @Singleton()
        export class UnlinkedPluginConsumer {
          public constructor(
            private readonly tsSvc: TsPluginService,
            private readonly jsSvc: JsPluginService
          ) {}

          public check(): string {
            return \`\${this.tsSvc.ping()}|\${this.jsSvc.pong()}\`;
          }
        }
      `
      );

      const { UnlinkedPluginConsumer } = (await import(consumerFile)) as {
        UnlinkedPluginConsumer: new (...args: never[]) => { check(): string };
      };

      await using deployment = await TestDeployment.create({
        rootDir: hostWs.rootDir,
        callerFile: consumerFile,
        scanDirs: ['src']
      })
        .addClasses(UnlinkedPluginConsumer)
        .addSpiPackages(tsSpiPlugin.rootDir, jsSpiPlugin.rootDir)
        .boot();

      expect(deployment.get(UnlinkedPluginConsumer).check()).toBe('ts-unlinked-ok|js-unlinked-ok');

      // Unlinked SPI directory without src/index.ts or index.js fails cleanly at boot
      await expect(
        TestDeployment.create({
          rootDir: hostWs.rootDir,
          callerFile: consumerFile,
          scanDirs: ['src']
        })
          .addSpiPackages(brokenSpiPlugin.rootDir)
          .boot()
      ).rejects.toThrowError(/Could not resolve runtime module entry for package '@unlinked\/no-entry-plugin'/);

      // Service provider targeting an uninstalled package without explicitDir also fails cleanly
      await expect(
        TestDeployment.create({
          rootDir: hostWs.rootDir,
          callerFile: consumerFile,
          scanDirs: ['src']
        })
          .addServiceProviders({
            implementation: 'AbsentBean',
            from: '@absent/uninstalled-pkg'
          })
          .boot()
      ).rejects.toThrowError(/Could not resolve runtime module entry for package '@absent\/uninstalled-pkg'/);

      // Service provider with dotted namespace path missing from module exports fails cleanly
      await expect(
        TestDeployment.create({
          rootDir: hostWs.rootDir,
          callerFile: consumerFile,
          scanDirs: ['src']
        })
          .addServiceProviders({
            implementation: 'MissingNs.Deep.GhostBean',
            from: '@vendor/empty-mod'
          })
          .boot()
      ).rejects.toThrowError(/Could not dynamically load class 'MissingNs\.Deep\.GhostBean'/);
    });
  });

  describe('SPI manifest AST surface, discovery edge cases, and MutableBeanMetadata inspection', () => {
    it('normalizes generic, array, tuple, union, namespace, stereotype, scope, member-injection, observer, and inheritance constructs in SPI manifests and validates configuration errors', async () => {
      // Missing package.json and default generateSpiManifest() options
      const noPkgWs = createWorkspace();
      const prevCwd = process.cwd();
      try {
        process.chdir(noPkgWs.rootDir);
        expect(() => generateSpiManifest()).toThrowError(CdiDeploymentError);
      } finally {
        process.chdir(prevCwd);
      }

      // package.json present without "name" field
      const namelessPkgWs = createWorkspace();
      namelessPkgWs.writeFile('package.json', JSON.stringify({ version: '0.1.0' }));
      expect(() => generateSpiManifest({ rootDir: namelessPkgWs.rootDir })).toThrowError(
        /specify packageName or set "name" in package\.json/
      );

      // Rich SPI plugin covering nested scan dirs, single-file scan, ignored files/dirs, generics, tuples, unions, arrays, scopes, stereotypes, member injection, observers, namespaces, and @Vetoed untyped members
      const richSpiWs = createWorkspace();
      richSpiWs.writeFile('src/.ignored-cache/skip.ts', 'export class IgnoredHidden {}\n');
      richSpiWs.writeFile('src/main/ambient.d.ts', 'export interface AmbientIgnored {}\n');
      richSpiWs.writeFile('src/ignored-unit.test.ts', 'export class IgnoredTestFile {}\n');
      richSpiWs.writeFile(
        'src/single-entry.ts',
        `
        import type * as extVendor from '@external/spi-types';
        import type { VendorNamespace } from '@external/spi-types';
        import { type CdiExternals, bindInterceptor, defineScope, defineStereotype, type InvocationContext, type MethodInterceptor, Singleton } from '@sateen/cdi';

        interface UnexportedInternalContract {
          noop(): void;
        }

        class UnexportedInternalHelper implements UnexportedInternalContract {
          public noop(): void {}
        }
        void UnexportedInternalHelper;

        export type SpiDataPacket = readonly [string, number] | readonly string[] | 'idle';

        export interface BaseSpiPort {
          baseTag(): string;
        }

        export interface ExtendedSpiPort extends BaseSpiPort {
          detail(): string;
        }

        export interface SharedPluginExternals extends CdiExternals {
          readonly externalCfg: extVendor.VendorConfig;
          readonly nestedVendorCfg: VendorNamespace.SubConfig;
        }

        @Singleton()
        export class SpiGuardInterceptor implements MethodInterceptor {
          public intercept(ctx: InvocationContext): unknown {
            return ctx.proceed();
          }
        }

        const internalBound = bindInterceptor(SpiGuardInterceptor);
        const internalScope = defineScope('internal-scope');
        const internalStereo = defineStereotype({ scope: 'dependent' });
        void internalBound;
        void internalScope;
        void internalStereo;

        export const SpiGuarded = bindInterceptor(SpiGuardInterceptor);
        export const SpiTenantScoped = defineScope('spi-tenant');
        export const SpiComponent = defineStereotype({
          scope: 'singleton',
          interceptors: [SpiGuardInterceptor]
        });
      `
      );
      richSpiWs.writeFile(
        'src/main/nested/rich-beans.ts',
        `
        import {
          type CdiExternals,
          Disposes,
          inject,
          Observes,
          Produces,
          Singleton,
          Typed,
          UseInterceptor,
          Vetoed
        } from '@sateen/cdi';
        import {
          type BaseSpiPort,
          type ExtendedSpiPort,
          SpiComponent,
          SpiGuarded,
          SpiGuardInterceptor
        } from '../../single-entry';

        export interface SharedPluginExternals extends CdiExternals {
          readonly pluginRegion: string;
        }

        export class SpiSignalEvent {
          public constructor(public readonly code: string) {}
        }

        export class BaseGenericHolder<ItemType> {
          public describeBase(item: ItemType): ItemType {
            return item;
          }
        }

        @Singleton()
        @Typed<BaseGenericHolder<ItemType>>()
        @UseInterceptor(SpiGuardInterceptor)
        export class SpiGenericHolder<ItemType> extends BaseGenericHolder<ItemType> {
          private readonly region = inject<string>();

          public constructor(
            private readonly seedItems: readonly ItemType[],
            private readonly seedPair: readonly [readonly ItemType[], number],
            private readonly seedFallback: ItemType | 'none'
          ) {
            super();
          }

          @SpiGuarded()
          public summarize(): string {
            void this.seedPair;
            void this.seedFallback;
            return \`\${this.region}:\${this.seedItems.length}\`;
          }

          @Observes()
          public onSignal(evt: SpiSignalEvent): void {
            void evt;
          }
        }

        @SpiComponent()
        export class SpiPortProvider implements ExtendedSpiPort {
          public baseTag(): string {
            return 'base';
          }
          public detail(): string {
            return 'ext';
          }

          @Produces()
          @Typed<BaseSpiPort>()
          public produceRestrictedPort(): ExtendedSpiPort {
            return new SpiPortProvider();
          }
        }

        @Vetoed()
        export class VetoedUntypedTemplates {
          @Produces()
          public untypedProd() {
            return 1;
          }

          @Disposes()
          public untypedDisp(): void {}
        }

        export namespace SpiNamespace {
          @Singleton()
          export class NamespacedSpiBean {
            public label(): string {
              return 'ns-spi';
            }
          }
        }
      `
      );

      const richManifest = generateSpiManifest({
        rootDir: richSpiWs.rootDir,
        packageName: '@acme/rich-spi',
        scan: ['src/single-entry.ts', 'src/main', 'src/missing-scan-dir', 'src/ignored-unit.test.ts']
      });
      expect(richManifest.packageName).toBe('@acme/rich-spi');
      expect(richManifest.manifest.moduleSummary.boundScopeFactories.length).toBe(1);
      expect(richManifest.manifest.moduleSummary.stereotypes.length).toBe(1);
      expect(richManifest.manifest.moduleSummary.typeOnlyDeclarations).toContain('SpiDataPacket');

      // Verify prepareSpiAndExtensions & generateContainerCode across peerDependencies, non-SPI deps, directory spiPackages, DiscoveryContext.loadSpiPackage deduplication, unscanned local service provider, and MutableBeanMetadata getters/defaults
      const peerSpiWs = createWorkspace();
      peerSpiWs.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/peer-spi',
          version: '1.0.0',
          type: 'module'
        })
      );
      peerSpiWs.writeFile(
        'src/index.ts',
        `
        import { Singleton } from '@sateen/cdi';

        export interface PeerCodec {
          encode(input: string): string;
        }

        export interface PeerMetrics {
          count(): number;
        }

        @Singleton()
        export class DefaultPeerCodec implements PeerCodec {
          public encode(input: string): string {
            return \`peer:\${input}\`;
          }
        }
      `
      );
      generateSpiManifest({ rootDir: peerSpiWs.rootDir });

      // Workspace without package.json exercises autoDiscoverInstalledSpiManifests early return + missing SPI error
      const bareWs = createWorkspace();
      bareWs.writeFile(
        'src/only.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class BareBean {}
      `
      );
      expect(bareWs.generate().beanCount).toBe(1);
      const emptyDir = path.join(bareWs.rootDir, 'empty-spi-dir');
      fs.mkdirSync(emptyDir, { recursive: true });
      expect(() => bareWs.generate({ spiPackages: [emptyDir] })).toThrowError(
        /Could not locate cdi-spi\.json manifest/
      );
      expect(() => bareWs.generate({ spiPackages: ['@missing/non-existent-spi'] })).toThrowError(
        /Could not locate cdi-spi\.json manifest/
      );

      // Missing implementation in local ServiceProviderDescriptor throws CONFIGURATION_ERROR
      expect(() =>
        bareWs.generate({
          services: [
            {
              implementation: 'DoesNotExistInFile',
              from: './src/only'
            }
          ]
        })
      ).toThrowError(/ServiceProviderDescriptor implementation 'DoesNotExistInFile' was not found/);

      const hostApp = createWorkspace();
      linkContainerPackageIntoNodeModules(hostApp.rootDir);

      // Install @acme/peer-spi (without "cdi" field in package.json so default cdi-spi.json is discovered via peerDependencies)
      const nmPeerDir = path.join(hostApp.rootDir, 'node_modules/@acme/peer-spi');
      fs.mkdirSync(nmPeerDir, { recursive: true });
      fs.copyFileSync(path.join(peerSpiWs.rootDir, 'package.json'), path.join(nmPeerDir, 'package.json'));
      fs.copyFileSync(path.join(peerSpiWs.rootDir, 'cdi-spi.json'), path.join(nmPeerDir, 'cdi-spi.json'));

      // Install a plain non-SPI npm dependency (no cdi-spi.json) to exercise false branch in auto-discovery
      const nmPlainDir = path.join(hostApp.rootDir, 'node_modules/plain-non-spi');
      fs.mkdirSync(nmPlainDir, { recursive: true });
      fs.writeFileSync(
        path.join(nmPlainDir, 'package.json'),
        JSON.stringify({ name: 'plain-non-spi', version: '1.0.0' }),
        'utf8'
      );

      hostApp.writeFile(
        'package.json',
        JSON.stringify({
          name: 'host-spi-edge-app',
          version: '1.0.0',
          type: 'module',
          dependencies: {
            '@sateen/cdi': '0.1.0',
            'plain-non-spi': '1.0.0'
          },
          peerDependencies: {
            '@acme/peer-spi': '1.0.0'
          }
        })
      );
      hostApp.writeFile('cdi.services.json', JSON.stringify({}));

      // Unscanned helper outside src/ to exercise resolver.getParsedFile fallback in applyServiceProviderDescriptor
      hostApp.writeFile(
        'extra/unscanned-local.ts',
        `
        export class UnscannedLocalHelper {
          public value(): string {
            return 'unscanned';
          }
        }
      `
      );

      hostApp.writeFile(
        'src/app.ts',
        `
        import type { PeerCodec } from '@acme/peer-spi';
        import { type AsyncProvider, Singleton } from '@sateen/cdi';
        import type { UnscannedLocalHelper } from '../extra/unscanned-local';

        export namespace AppContracts {
          export interface PayloadFormatter<ContextType = string> {
            format(text: ContextType): string;
          }
        }

        export class EnhancementTargetBean {
          public run(): string {
            return 'enhanced';
          }
        }

        @Singleton()
        export class EdgeCaseCoordinator {
          public constructor(
            private readonly codec: PeerCodec,
            private readonly helper: UnscannedLocalHelper,
            private readonly loadEnhanced: AsyncProvider<EnhancementTargetBean>
          ) {}

          public execute(): string {
            void this.loadEnhanced;
            return \`\${this.codec.encode('hi')}|\${this.helper.value()}\`;
          }
        }
      `
      );

      const inspectedSnapshots: Array<{
        readonly filePath: string;
        readonly scope: string | undefined;
        readonly qualifier: string | undefined;
        readonly primary: boolean;
        readonly alternative: boolean;
        readonly priority: number;
        readonly lazy: boolean;
        readonly vetoed: boolean;
      }> = [];

      const inspectorExtension: CdiExtension = {
        name: 'inspector-extension',
        discovery(ctx) {
          // Load peerSpiWs directory directly (exercises directory path resolution + duplicate SPI package deduplication)
          ctx.loadSpiPackage(peerSpiWs.rootDir);
          ctx.registerServiceProvider({
            implementation: 'DefaultPeerCodec',
            from: '@acme/peer-spi',
            primary: true
          });
          ctx.registerServiceProvider({
            implementation: 'UnscannedLocalHelper',
            from: './extra/unscanned-local',
            provides: ['AppContracts.PayloadFormatter<string>']
          });
          ctx.registerServiceProvider({
            implementation: 'VendorNs.ExternalPeerCodec',
            from: '@vendor/external-ns-codec',
            provides: [{ typeName: 'PeerCodec', from: '@acme/peer-spi' }, 'NonExistentUnknownInterface'],
            alternative: true,
            priority: 10,
            dependencies: [
              {
                typeName:
                  'PeerMetrics | readonly AppContracts.PayloadFormatter<UnscannedLocalHelper>[] | readonly [UnscannedLocalHelper, string]'
              }
            ]
          });
        },
        enhancement(ctx) {
          for (const bean of ctx.getBeans()) {
            if (bean.className === 'VendorNs.ExternalPeerCodec') {
              bean.veto();
            }
            if (bean.className === 'EnhancementTargetBean') {
              bean.setScope('singleton');
              bean.markPrimary();
              bean.markAlternative();
              bean.markLazy();
              inspectedSnapshots.push({
                filePath: bean.filePath,
                scope: bean.scope,
                qualifier: bean.qualifier,
                primary: bean.primary,
                alternative: bean.alternative,
                priority: bean.priority,
                lazy: bean.lazy,
                vetoed: bean.vetoed
              });
            }
          }
        }
      };

      const genRes = hostApp.generate({
        spiPackages: [peerSpiWs.rootDir],
        extensions: [inspectorExtension]
      });
      expect(genRes.code).toContain("from '@acme/peer-spi';");
      expect(inspectedSnapshots).toHaveLength(1);
      expect(inspectedSnapshots[0]).toMatchObject({
        scope: 'singleton',
        qualifier: undefined,
        primary: true,
        alternative: true,
        priority: 0,
        lazy: true,
        vetoed: false
      });
      expect(inspectedSnapshots[0]?.filePath).toContain('src/app.ts');
    });

    it('auto-discovers @sateen/plugin-* packages publishing dist/cdi-spi.json and honors call-site defineScope { proxy, parent } overrides', async () => {
      const pluginWs = createWorkspace();
      linkContainerPackageIntoNodeModules(pluginWs.rootDir);
      pluginWs.writeFile(
        'package.json',
        JSON.stringify({
          name: '@sateen/plugin-ui-scopes',
          version: '0.1.0',
          type: 'module',
          cdi: './dist/cdi-spi.json',
          exports: {
            '.': './src/index.ts',
            './package.json': './package.json'
          }
        })
      );
      pluginWs.writeFile(
        'src/index.ts',
        `
        import { defineScope } from '@sateen/cdi';

        export const PanelScoped = defineScope('panel', { parent: 'route' });
      `
      );

      const spiExitCode = await runCli(['build-spi', '--output', 'dist/cdi-spi.json'], pluginWs.rootDir);
      expect(spiExitCode).toBe(0);
      expect(fs.existsSync(path.join(pluginWs.rootDir, 'dist/cdi-spi.json'))).toBe(true);

      const hostApp = createWorkspace();
      linkContainerPackageIntoNodeModules(hostApp.rootDir);
      fs.symlinkSync(pluginWs.rootDir, path.join(hostApp.rootDir, 'node_modules/@sateen/plugin-ui-scopes'), 'dir');
      hostApp.writeFile(
        'package.json',
        JSON.stringify({
          name: 'ui-scope-consumer-app',
          version: '1.0.0',
          type: 'module',
          dependencies: {
            '@sateen/cdi': '0.1.0',
            '@sateen/plugin-ui-scopes': '0.1.0'
          }
        })
      );
      hostApp.writeFile(
        'src/app.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import { PanelScoped } from '@sateen/plugin-ui-scopes';

        const dynamicScopeOptions = { proxy: false };

        @PanelScoped({ proxy: true })
        export class ProxiedPanelStore {
          public label(): string {
            return 'proxied-panel';
          }
        }

        @PanelScoped({ parent: 'session' })
        export class SessionBoundPanelStore {}

        @PanelScoped({ proxy: false, parent: '' })
        export class EmptyParentPanelStore {}

        @PanelScoped(dynamicScopeOptions)
        export class DynamicOptionsPanelStore {}

        @Singleton()
        export class RootShellController {
          public constructor(public readonly panel: ProxiedPanelStore) {}
        }
      `
      );

      const generated = hostApp.generate({ output: 'src/cdi-container.gen.ts' });
      expect(generated.code).toContain('createNormalScopeProxy');
      expect(generated.code).toContain('ProxiedPanelStore');
      expect(generated.code).toContain('SessionBoundPanelStore');
      expect(generated.code).toContain('EmptyParentPanelStore');
      expect(generated.code).toContain('DynamicOptionsPanelStore');
    });
  });
});
