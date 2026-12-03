/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  APP_INITIALIZER,
  createEnvironmentInjector,
  type EnvironmentInjector,
  InjectionToken,
  Injector,
  inject,
  type Provider,
  runInInjectionContext,
  ɵINJECTOR_SCOPE
} from '@angular/core';
import { CdiDeploymentError, defineContract } from '@sateen/cdi';
import {
  checkContainerFreshness,
  generateContainer,
  generateSpiManifest,
  type ResolvedBeanNode,
  type SymbolId,
  type ValidatedBeanGraph
} from '@sateen/cdi/codegen';
import * as esbuild from 'esbuild';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AngularBridgeEmitter,
  AngularContractScanner,
  createAngularCdiExtension,
  createAutoDiscoveredCdiExtension,
  deriveAngularOutputPath,
  generateAngularBridge
} from '../src/codegen';
import {
  CDI_CONTAINER_BRIDGE,
  ContainerScopeBridge,
  defineAngularContract,
  defineAsyncContract,
  injectLazy,
  provideCdiChildScope,
  provideCdiScope,
  readAngularContractMetadata
} from '../src/index';
import {
  AbstractPaymentGateway,
  AbstractReportExporter,
  BillingLedger,
  buildRuntimeFixtureWiring,
  CheckoutOrchestrator,
  type DefaultBillingLedger,
  EXTERNAL_API_ORIGIN,
  LazyCsvReportExporter,
  type PlainLegacyPort,
  PrimaryAuditSink,
  type QualifiedAuditSink,
  RequestTraceContext,
  type RuntimeFixtureExternals,
  type RuntimeFixtureOverrides,
  type RuntimeFixtureScope,
  StripePaymentGateway
} from './fixtures';

const ANGULAR_PKG_DIR = path.resolve(import.meta.dirname, '..');
const CONTAINER_PKG_DIR = path.resolve(import.meta.dirname, '../../../packages/cdi');

describe('@sateen/plugin-angular runtime DI bridge and build-compatible codegen extension', () => {
  const activeInjectors: EnvironmentInjector[] = [];
  const tempDirs: string[] = [];

  function trackInjector(injector: EnvironmentInjector): EnvironmentInjector {
    activeInjectors.push(injector);
    return injector;
  }

  function createRootParentInjector(providers: Provider[] = []): EnvironmentInjector {
    return Injector.create({ providers }) as EnvironmentInjector;
  }

  function createTempWorkspace(prefix = 'sateen-ng-test-'): string {
    const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const real = fs.realpathSync(raw);
    tempDirs.push(real);
    return real;
  }

  afterEach(() => {
    while (activeInjectors.length > 0) {
      const injector = activeInjectors.pop();
      injector?.destroy();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  describe('defineAngularContract and CDI_CONTAINER_BRIDGE lookup', () => {
    it('validates contract names, attaches metadata, and fails fast when CDI_CONTAINER_BRIDGE is missing', () => {
      expect(() => defineAngularContract('   ')).toThrowError(CdiDeploymentError);
      expect(() => defineAsyncContract('')).toThrowError(CdiDeploymentError);

      const legacyToken = defineAngularContract<PlainLegacyPort>('PlainLegacyPort');
      const qualifiedToken = defineAngularContract<QualifiedAuditSink>('QualifiedAuditSink', {
        qualifier: 'primary'
      });
      expect(readAngularContractMetadata(legacyToken)).toEqual({
        contractName: 'PlainLegacyPort',
        qualifier: undefined
      });
      expect(readAngularContractMetadata(qualifiedToken)).toEqual({
        contractName: 'QualifiedAuditSink',
        qualifier: 'primary'
      });
      expect(readAngularContractMetadata(null)).toBeUndefined();
      expect(readAngularContractMetadata({})).toBeUndefined();

      const emptyRoot = trackInjector(
        createEnvironmentInjector([{ provide: ɵINJECTOR_SCOPE, useValue: 'root' }], createRootParentInjector())
      );
      expect(() => emptyRoot.get(legacyToken)).toThrowError(CdiDeploymentError);
    });

    it('adapts ContainerScope into Angular EnvironmentInjector with externals injection, overrides, APP_INITIALIZER warm-up, and reverse PreDestroy teardown', async () => {
      const teardownLog: string[] = [];
      const auditLines: string[] = [];
      const wiring = buildRuntimeFixtureWiring(teardownLog);
      const legacyToken = defineAngularContract<PlainLegacyPort>('PlainLegacyPort');
      const qualifiedAngularToken = defineAngularContract<QualifiedAuditSink>('QualifiedAuditSink', {
        qualifier: 'primary'
      });
      const unqualifiedSinkAngularToken = defineAngularContract<QualifiedAuditSink>('QualifiedAuditSink');
      const unqualifiedSinkContract = defineContract<QualifiedAuditSink>('QualifiedAuditSink');
      const asyncExporterToken = defineAsyncContract<AbstractReportExporter>('AbstractReportExporter');
      const qualifiedAsyncSinkToken = defineAsyncContract<QualifiedAuditSink>('QualifiedAuditSink', {
        qualifier: 'primary'
      });

      let observersRegistered = false;
      const parentInjector = createRootParentInjector([
        { provide: EXTERNAL_API_ORIGIN, useValue: 'https://api.example.test' }
      ]);

      const envInjector = trackInjector(
        createEnvironmentInjector(
          [
            { provide: ɵINJECTOR_SCOPE, useValue: 'root' },
            provideCdiScope<RuntimeFixtureExternals, RuntimeFixtureOverrides, RuntimeFixtureScope>({
              createScope: wiring.createScope,
              registerObservers: () => {
                observersRegistered = true;
              },
              externals: () => ({
                apiOrigin: inject(EXTERNAL_API_ORIGIN)
              }),
              bindings: [
                {
                  token: BillingLedger,
                  name: 'BillingLedger',
                  scope: 'singleton',
                  eagerSingleton: true,
                  resolve: wiring.resolveLedger
                },
                {
                  // Duplicate entry verifies first-registration wins without duplicate provider collisions
                  token: BillingLedger,
                  name: 'BillingLedger',
                  scope: 'singleton',
                  resolve: wiring.resolveLedger
                },
                {
                  token: AbstractPaymentGateway,
                  name: 'AbstractPaymentGateway',
                  scope: 'singleton',
                  eagerSingleton: true,
                  resolve: wiring.resolveGateway
                },
                {
                  token: StripePaymentGateway,
                  name: 'StripePaymentGateway',
                  scope: 'singleton',
                  resolve: wiring.resolveGateway
                },
                {
                  token: CheckoutOrchestrator,
                  name: 'CheckoutOrchestrator',
                  scope: 'singleton',
                  resolve: wiring.resolveOrchestrator
                },
                {
                  name: 'PlainLegacyPort',
                  scope: 'singleton',
                  resolve: wiring.resolveLegacyPort
                },
                {
                  token: PrimaryAuditSink,
                  name: 'QualifiedAuditSink',
                  qualifier: 'primary',
                  scope: 'singleton',
                  resolve: scope => wiring.resolveQualifiedSink(scope, auditLines)
                },
                {
                  token: RequestTraceContext,
                  name: 'RequestTraceContext',
                  scope: 'request',
                  resolve: wiring.resolveRequestTrace
                },
                {
                  token: AbstractReportExporter,
                  name: 'AbstractReportExporter',
                  scope: 'singleton',
                  eagerSingleton: true,
                  resolveAsync: wiring.resolveExporterAsync
                },
                {
                  name: 'LazyCsvReportExporter',
                  scope: 'singleton',
                  resolveAsync: wiring.resolveExporterAsync
                }
              ]
            })
          ],
          parentInjector
        )
      );

      // Trigger Angular APP_INITIALIZER lifecycle and verify async @PostConstruct ran
      const initializers = envInjector.get(APP_INITIALIZER);
      const bridge = envInjector.get(CDI_CONTAINER_BRIDGE);
      expect(observersRegistered).toBe(true);
      expect(initializers.length).toBe(1);
      for (const initFn of initializers) {
        await initFn();
      }
      // Idempotent second init() reuses settled promise
      await bridge.init();

      const ledger = envInjector.get(BillingLedger) as DefaultBillingLedger;
      expect(ledger.initialized).toBe(true);

      const orchestrator = runInInjectionContext(envInjector, () => inject(CheckoutOrchestrator));
      const gatewayByAbstract = runInInjectionContext(envInjector, () => inject(AbstractPaymentGateway));
      const gatewayByConcrete = runInInjectionContext(envInjector, () => inject(StripePaymentGateway));
      expect(gatewayByAbstract).toBe(gatewayByConcrete);
      expect(orchestrator.checkout(2500)).toBe('https://api.example.test:charge:2500');

      const legacyPort = runInInjectionContext(envInjector, () => inject(legacyToken));
      expect(legacyPort.describe()).toBe('plain-legacy-port');
      expect(await bridge.getByNameAsync<PlainLegacyPort>('PlainLegacyPort')).toBe(legacyPort);

      const sinkFromContract = runInInjectionContext(envInjector, () => inject(PrimaryAuditSink));
      const sinkFromNgInjector = runInInjectionContext(envInjector, () => inject(qualifiedAngularToken));
      const sinkFromNgToken = bridge.get(qualifiedAngularToken);
      const sinkFromExplicitCdiQualifier = bridge.get(unqualifiedSinkContract, 'primary');
      const sinkFromExplicitNgQualifier = bridge.get(unqualifiedSinkAngularToken, 'primary');
      expect(sinkFromContract).toBe(sinkFromNgInjector);
      expect(sinkFromContract).toBe(sinkFromNgToken);
      expect(sinkFromContract).toBe(sinkFromExplicitCdiQualifier);
      expect(sinkFromContract).toBe(sinkFromExplicitNgQualifier);
      sinkFromContract.write('paid');
      expect(auditLines).toEqual(['paid']);

      // String lookup and injectLazy across CdiContract, abstract class, concrete @Lazy class, Angular token, string name, and sync fallback
      expect(bridge.get('PlainLegacyPort')).toEqual(legacyPort);
      const lazyByAbstract = runInInjectionContext(envInjector, () => injectLazy(AbstractReportExporter));
      const lazyByConcrete = runInInjectionContext(envInjector, () => injectLazy(LazyCsvReportExporter));
      const lazyByToken = runInInjectionContext(envInjector, () => inject(asyncExporterToken));
      const lazyByQualifiedAsyncToken = runInInjectionContext(envInjector, () => inject(qualifiedAsyncSinkToken));
      const lazyBySyncContract = runInInjectionContext(envInjector, () => injectLazy(BillingLedger));
      const lazyByAngularToken = runInInjectionContext(envInjector, () => injectLazy(qualifiedAngularToken));

      LazyCsvReportExporter.loadCount = 0;
      const exporterA = await lazyByAbstract();
      const exporterB = await lazyByConcrete();
      const exporterC = await lazyByToken();
      expect(exporterA).toBe(exporterB);
      expect(exporterB).toBe(exporterC);
      expect(LazyCsvReportExporter.loadCount).toBe(1);
      expect(exporterA.exportCsv(['a', 'b'])).toBe('a,b');
      expect(await lazyByQualifiedAsyncToken()).toBe(sinkFromContract);
      expect(await lazyBySyncContract()).toBe(ledger);
      expect(await lazyByAngularToken()).toBe(sinkFromContract);
      expect(await bridge.getAsync('LazyCsvReportExporter')).toBe(exporterA);

      // Error diagnostics for sync access to async-only bean and missing bindings across all token shapes
      class UnboundConcreteClass {}
      const UnboundContract = defineContract<{ missing(): void }>('UnboundContract');
      const unboundAngularToken = defineAngularContract<{ missing(): void }>('UnboundAngularContract');
      expect(() => bridge.get('LazyCsvReportExporter')).toThrowError(/\[CDI:LAZY_SYNC_INJECTION\]/);
      expect(() => bridge.get(AbstractReportExporter)).toThrowError(/\[CDI:LAZY_SYNC_INJECTION\]/);
      expect(() => runInInjectionContext(envInjector, () => inject(AbstractReportExporter))).toThrowError(
        /\[CDI:LAZY_SYNC_INJECTION\] 'AbstractReportExporter' is @Lazy\(\)/
      );
      expect(() => bridge.get(UnboundContract)).toThrowError(CdiDeploymentError);
      expect(() => bridge.get(UnboundContract, 'alt')).toThrowError(CdiDeploymentError);
      expect(() => bridge.get(unboundAngularToken)).toThrowError(CdiDeploymentError);
      expect(() => bridge.get(unboundAngularToken, 'alt')).toThrowError(CdiDeploymentError);
      expect(() => bridge.get('UnboundStringContract')).toThrowError(CdiDeploymentError);
      expect(() => bridge.get(UnboundConcreteClass)).toThrowError(CdiDeploymentError);
      const unboundRawInjectionToken = new InjectionToken<string>('UNBOUND_RAW_INJECTION_TOKEN');
      expect(() => bridge.get(unboundRawInjectionToken)).toThrowError(CdiDeploymentError);
      expect(() => bridge.getByName('UnknownContractName')).toThrowError(CdiDeploymentError);
      await expect(bridge.getAsync(UnboundContract)).rejects.toThrowError(CdiDeploymentError);
      await expect(bridge.getByNameAsync('UnknownService')).rejects.toThrowError(CdiDeploymentError);

      // Headless ContainerScopeBridge constructed without ngInjector executes resolveAndFlush directly
      const headlessWiring = buildRuntimeFixtureWiring([]);
      const headlessScope = headlessWiring.createScope({ apiOrigin: 'https://headless.example.test' });
      const headlessBridge = new ContainerScopeBridge(headlessScope, [
        {
          token: CheckoutOrchestrator,
          name: 'CheckoutOrchestrator',
          scope: 'singleton',
          resolve: headlessWiring.resolveOrchestrator
        }
      ]);
      expect(headlessBridge.get(CheckoutOrchestrator).checkout(100)).toBe('https://headless.example.test:charge:100');
      await headlessBridge.dispose();

      // Destroy injector and verify reverse-order singleton teardown (gateway created after ledger -> gateway torn down before ledger)
      activeInjectors.pop();
      envInjector.destroy();
      await bridge.dispose();
      expect(teardownLog).toEqual(['gateway:shutdown', 'ledger:closed']);

      // Also verify provideCdiScope without optional externals/registerObservers and with explicit overrides
      const customLedger: BillingLedger = { record: val => `override:${val}` };
      const overrideInjector = trackInjector(
        createEnvironmentInjector(
          [
            provideCdiScope<RuntimeFixtureExternals, RuntimeFixtureOverrides, RuntimeFixtureScope>({
              createScope: (ext, ovr) => wiring.createScope({ apiOrigin: ext.apiOrigin ?? 'default' }, ovr),
              overrides: { billingLedger: customLedger },
              bindings: [
                {
                  token: BillingLedger,
                  name: 'BillingLedger',
                  scope: 'singleton',
                  resolve: wiring.resolveLedger
                }
              ]
            })
          ],
          createRootParentInjector()
        )
      );
      expect(overrideInjector.get(BillingLedger).record('item')).toBe('override:item');
    });

    it('isolates child scopes per route or component injector and disposes contextual beans on child destroy', async () => {
      const teardownLog: string[] = [];
      const wiring = buildRuntimeFixtureWiring(teardownLog);

      const rootInjector = trackInjector(
        createEnvironmentInjector(
          [
            provideCdiScope<RuntimeFixtureExternals, RuntimeFixtureOverrides, RuntimeFixtureScope>({
              createScope: wiring.createScope,
              externals: () => ({ apiOrigin: 'https://root.example.test' }),
              bindings: [
                {
                  token: BillingLedger,
                  name: 'BillingLedger',
                  scope: 'singleton',
                  resolve: wiring.resolveLedger
                },
                {
                  token: RequestTraceContext,
                  name: 'RequestTraceContext',
                  scope: 'request',
                  resolve: wiring.resolveRequestTrace
                }
              ]
            })
          ],
          createRootParentInjector()
        )
      );

      // Child injector A using options object with scoped tokens
      const childInjectorA = createEnvironmentInjector(
        [
          ...provideCdiChildScope('request', {
            externals: () => ({ requestId: 'req-A' }),
            tokens: [RequestTraceContext]
          })
        ],
        rootInjector
      );

      // Child injector B using bare externals factory overload
      const childInjectorB = createEnvironmentInjector(
        [...provideCdiChildScope('request', () => ({ requestId: 'req-B' }))],
        rootInjector
      );

      // Child injector C with no externals argument
      const childInjectorC = createEnvironmentInjector([...provideCdiChildScope('request')], rootInjector);

      const traceA1 = childInjectorA.get(RequestTraceContext);
      const traceA2 = childInjectorA.get(RequestTraceContext);
      const traceB = childInjectorB.get(CDI_CONTAINER_BRIDGE).get(RequestTraceContext);
      const traceC = childInjectorC.get(CDI_CONTAINER_BRIDGE).get(RequestTraceContext);

      expect(traceA1).toBe(traceA2);
      expect(traceA1.requestId).toBe('req-A');
      expect(traceB.requestId).toBe('req-B');
      expect(traceC.requestId).toBe('anonymous');
      // Shared root singleton remains identical across root and child bridges
      expect(childInjectorA.get(BillingLedger)).toBe(rootInjector.get(BillingLedger));

      childInjectorA.destroy();
      childInjectorB.destroy();
      childInjectorC.destroy();
      await Promise.resolve();
      expect(traceA1.disposed).toBe(true);
      expect(traceB.disposed).toBe(true);
      expect(teardownLog).toEqual([]);

      // Child scope without a parent CDI_CONTAINER_BRIDGE fails fast
      const orphanChild = trackInjector(
        createEnvironmentInjector([...provideCdiChildScope('request')], createRootParentInjector())
      );
      expect(() => orphanChild.get(CDI_CONTAINER_BRIDGE)).toThrowError(CdiDeploymentError);
    });
  });

  describe('AngularContractScanner, AngularBridgeEmitter, and AngularCdiExtension codegen', () => {
    it('derives default, chunked .cdi directory, and custom .ng.gen.ts paths accurately', () => {
      expect(deriveAngularOutputPath('src/cdi-container.gen.ts')).toBe('src/cdi-container.ng.gen.ts');
      expect(deriveAngularOutputPath('src/app/custom.gen.ts')).toBe('src/app/custom.ng.gen.ts');
      expect(deriveAngularOutputPath('src/app/plain-container.ts')).toBe('src/app/plain-container.ng.gen.ts');
      expect(deriveAngularOutputPath('src/.cdi/index.gen.ts')).toBe('src/.cdi/angular.ng.gen.ts');
      expect(deriveAngularOutputPath('index.gen.ts')).toBe('angular.ng.gen.ts');
      expect(deriveAngularOutputPath('src/.cdi')).toBe('src/.cdi/angular.ng.gen.ts');
      expect(deriveAngularOutputPath('src/.cdi/')).toBe('src/.cdi/angular.ng.gen.ts');
      expect(deriveAngularOutputPath('src/.cdi/index.gen.ts', { output: 'src/di/ng-bridge.gen.ts' })).toBe(
        'src/di/ng-bridge.gen.ts'
      );
      expect(deriveAngularOutputPath('src/cdi-container.gen.ts', { output: 'src/di/ng-bridge.gen.ts' })).toBe(
        'src/di/ng-bridge.gen.ts'
      );
    });

    it('emits multi-subpath Angular providers, slices, child-scope helpers, and lazy chunks that typecheck and tree-shake under esbuild', async () => {
      // 1. Create a multi-subpath domain library (@acme/commerce/billing, ./payment, ./http)
      const commerceDir = createTempWorkspace('sateen-ng-commerce-');
      fs.mkdirSync(path.join(commerceDir, 'node_modules/@sateen'), { recursive: true });
      fs.symlinkSync(CONTAINER_PKG_DIR, path.join(commerceDir, 'node_modules/@sateen/cdi'), 'dir');

      fs.writeFileSync(
        path.join(commerceDir, 'package.json'),
        JSON.stringify(
          {
            name: '@acme/commerce',
            version: '1.0.0',
            type: 'module',
            sideEffects: false,
            cdi: './cdi-spi.json',
            exports: {
              '.': './src/index.ts',
              './billing': './src/billing.ts',
              './payment': './src/payment.ts',
              './http': './src/http.ts'
            }
          },
          null,
          2
        )
      );
      fs.mkdirSync(path.join(commerceDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(commerceDir, 'src/http.ts'),
        `
        import { Singleton } from '@sateen/cdi';

        @Singleton()
        export class CommerceHttpClient {
          public send(endpoint: string): string {
            return \`sent:\${endpoint}\`;
          }
        }
      `
      );
      fs.writeFileSync(
        path.join(commerceDir, 'src/payment.ts'),
        `
        import { Singleton } from '@sateen/cdi';
        import { CommerceHttpClient } from './http';

        export abstract class PaymentGateway {
          public abstract pay(amount: number): string;
        }

        @Singleton()
        export class LivePaymentGateway extends PaymentGateway {
          public constructor(private readonly http: CommerceHttpClient) {
            super();
          }

          public pay(amount: number): string {
            return \`\${this.http.send('/pay')}:\${amount}\`;
          }
        }
      `
      );
      fs.writeFileSync(
        path.join(commerceDir, 'src/billing.ts'),
        `
        import { defineContract, Singleton } from '@sateen/cdi';
        import { PaymentGateway } from './payment';

        export interface BillingGateway {
          purchase(sku: string, amount: number): string;
        }
        export const BillingGateway = defineContract<BillingGateway>('BillingGateway');

        @Singleton()
        export class DefaultBillingGateway implements BillingGateway {
          public constructor(private readonly payment: PaymentGateway) {}

          public purchase(sku: string, amount: number): string {
            return \`\${sku}->\${this.payment.pay(amount)}\`;
          }
        }
      `
      );
      fs.writeFileSync(
        path.join(commerceDir, 'src/index.ts'),
        `
        export * from './billing';
        export * from './payment';
        export * from './http';
      `
      );
      generateSpiManifest({ rootDir: commerceDir });

      // 2. Create Angular consumer workspace with slices, custom scope, externals, plain interface, and @Lazy() chunk
      const appDir = createTempWorkspace('sateen-ng-app-');
      fs.mkdirSync(path.join(appDir, 'node_modules/@sateen'), { recursive: true });
      fs.mkdirSync(path.join(appDir, 'node_modules/@acme'), { recursive: true });
      fs.symlinkSync(CONTAINER_PKG_DIR, path.join(appDir, 'node_modules/@sateen/cdi'), 'dir');
      fs.symlinkSync(ANGULAR_PKG_DIR, path.join(appDir, 'node_modules/@sateen/plugin-angular'), 'dir');
      fs.symlinkSync(commerceDir, path.join(appDir, 'node_modules/@acme/commerce'), 'dir');

      const angularNodeModules = path.join(ANGULAR_PKG_DIR, 'node_modules');
      fs.symlinkSync(path.join(angularNodeModules, '@angular'), path.join(appDir, 'node_modules/@angular'), 'dir');
      fs.symlinkSync(path.join(angularNodeModules, 'rxjs'), path.join(appDir, 'node_modules/rxjs'), 'dir');

      fs.writeFileSync(
        path.join(appDir, 'package.json'),
        JSON.stringify(
          {
            name: 'ng-commerce-app',
            version: '1.0.0',
            type: 'module',
            sideEffects: false,
            dependencies: {
              '@acme/commerce': '1.0.0',
              '@angular/core': '20.0.6',
              '@sateen/cdi': '0.1.0'
            }
          },
          null,
          2
        )
      );
      fs.writeFileSync(
        path.join(appDir, 'tsconfig.json'),
        JSON.stringify(
          {
            compilerOptions: {
              target: 'ES2022',
              module: 'ESNext',
              moduleResolution: 'Bundler',
              strict: true,
              verbatimModuleSyntax: true,
              skipLibCheck: true,
              baseUrl: '.',
              paths: {
                '@sateen/cdi': [path.join(CONTAINER_PKG_DIR, 'src/index.ts')],
                '@sateen/plugin-angular': [path.join(ANGULAR_PKG_DIR, 'src/index.ts')],
                '@acme/commerce': [path.join(commerceDir, 'src/index.ts')],
                '@acme/commerce/billing': [path.join(commerceDir, 'src/billing.ts')],
                '@acme/commerce/payment': [path.join(commerceDir, 'src/payment.ts')],
                '@acme/commerce/http': [path.join(commerceDir, 'src/http.ts')]
              }
            },
            include: ['src']
          },
          null,
          2
        )
      );

      fs.mkdirSync(path.join(appDir, 'src/admin'), { recursive: true });
      fs.writeFileSync(
        path.join(appDir, 'src/app-services.ts'),
        `
        import type { BillingGateway } from '@acme/commerce/billing';
        import {
          type CdiExternals,
          ContainerRoot,
          defineContract,
          defineScope,
          Lazy,
          type Named,
          Singleton
        } from '@sateen/cdi';

        export const RouteSessionScoped = defineScope('routeSession');

        export interface AppExternals extends CdiExternals {
          readonly tenantCode: Named<string, 'tenantCode'>;
        }

        export interface LegacyStatusPort {
          status(): string;
        }

        export interface InvoicePdfPort {
          renderPdf(orderId: string): string;
        }
        export const InvoicePdfPort = defineContract<InvoicePdfPort>('InvoicePdfPort');

        @Singleton()
        export class LiveStatusAdapter implements LegacyStatusPort {
          public status(): string {
            return 'healthy';
          }
        }

        @RouteSessionScoped()
        export class RouteSessionState {
          public readonly createdAt = 'session-active';
        }

        @Lazy()
        @Singleton()
        export class HeavyPdfRenderer implements InvoicePdfPort {
          public static readonly HEAVY_CHUNK_SIGNATURE = 'HEAVY_PDF_CHUNK_MARKER_991';

          public renderPdf(orderId: string): string {
            return \`pdf:\${orderId}:\${HeavyPdfRenderer.HEAVY_CHUNK_SIGNATURE}\`;
          }
        }

        @ContainerRoot('Storefront')
        @Singleton()
        export class StorefrontFacade {
          public constructor(
            private readonly billing: BillingGateway,
            private readonly tenantCode: Named<string, 'tenantCode'>
          ) {}

          public buy(sku: string): string {
            return \`[\${this.tenantCode}] \${this.billing.purchase(sku, 999)}\`;
          }
        }
      `
      );
      fs.writeFileSync(
        path.join(appDir, 'src/admin/admin-console.ts'),
        `
        import { ContainerRoot, Singleton } from '@sateen/cdi';

        @ContainerRoot('Admin')
        @Singleton()
        export class AdminAuditService {
          public static readonly ADMIN_SLICE_SIGNATURE = 'ADMIN_ONLY_SLICE_MARKER_442';

          public audit(): string {
            return AdminAuditService.ADMIN_SLICE_SIGNATURE;
          }
        }
      `
      );

      // Generate with explicit AngularCdiExtension and separate sliceOutputs for Admin
      const extension = createAngularCdiExtension({
        sliceOutputs: {
          Admin: 'src/admin/cdi-admin.ng.gen.ts'
        }
      });
      const result = generateContainer({
        rootDir: appDir,
        output: 'src/cdi-container.gen.ts',
        extensions: [extension]
      });
      expect(result.outputPath).toBe(path.join(appDir, 'src/cdi-container.gen.ts'));

      const primaryNgPath = path.join(appDir, 'src/cdi-container.ng.gen.ts');
      const adminSliceNgPath = path.join(appDir, 'src/admin/cdi-admin.ng.gen.ts');
      expect(fs.existsSync(primaryNgPath)).toBe(true);
      expect(fs.existsSync(adminSliceNgPath)).toBe(true);

      const primaryNgCode = fs.readFileSync(primaryNgPath, 'utf8');
      const adminSliceNgCode = fs.readFileSync(adminSliceNgPath, 'utf8');

      // Verify narrow subpath imports & lazy exclusion in generated code
      expect(primaryNgCode).toContain("from '@acme/commerce/billing';");
      expect(primaryNgCode).toContain("from '@acme/commerce/payment';");
      expect(primaryNgCode).toContain("from '@acme/commerce/http';");
      expect(primaryNgCode).not.toContain('import { HeavyPdfRenderer }');
      expect(primaryNgCode).toContain("from '@sateen/plugin-angular';");
      expect(primaryNgCode).toContain('export /* @__PURE__ */ function provideAppCdi');
      expect(primaryNgCode).not.toContain('registerAppObservers');
      expect(primaryNgCode).toContain('export /* @__PURE__ */ function provideRouteSessionScope');
      expect(primaryNgCode).toContain('export /* @__PURE__ */ function provideAppChildScope');
      expect(primaryNgCode).toContain('export /* @__PURE__ */ function provideStorefrontCdi');
      expect(primaryNgCode).not.toContain('provideAdminCdi');
      expect(adminSliceNgCode).toContain('export /* @__PURE__ */ function provideAdminCdi');

      // Second compile without changes leaves identical files untouched and checkContainerFreshness does not mutate disk
      generateContainer({
        rootDir: appDir,
        output: 'src/cdi-container.gen.ts',
        extensions: [extension]
      });
      expect(
        checkContainerFreshness({
          rootDir: appDir,
          output: 'src/cdi-container.gen.ts',
          extensions: [extension]
        })
      ).toBe(true);

      // Programmatic TypeScript compilation under strict verbatimModuleSyntax
      const parsedTsConfig = ts.readConfigFile(path.join(appDir, 'tsconfig.json'), ts.sys.readFile);
      const cfg = ts.parseJsonConfigFileContent(parsedTsConfig.config, ts.sys, appDir);
      const program = ts.createProgram(cfg.fileNames, cfg.options);
      const diagnostics = ts.getPreEmitDiagnostics(program);
      expect(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);

      // Bundle a Storefront-only Angular entry with esbuild code-splitting:
      // neither HeavyPdfRenderer nor AdminAuditService may appear in the eager entry chunk!
      const bundleEntry = path.join(appDir, 'src/main-storefront.ts');
      fs.writeFileSync(
        bundleEntry,
        `
        import { provideStorefrontCdi } from './cdi-container.ng.gen';
        export const providers = provideStorefrontCdi({
          externals: () => ({ tenantCode: 'acme-us' })
        });
      `
      );
      const outBundleDir = path.join(appDir, 'dist-bundle');
      await esbuild.build({
        entryPoints: [bundleEntry],
        outdir: outBundleDir,
        bundle: true,
        splitting: true,
        format: 'esm',
        target: 'es2022',
        treeShaking: true,
        external: ['@angular/core'],
        alias: {
          '@sateen/cdi': path.join(CONTAINER_PKG_DIR, 'src/index.ts'),
          '@sateen/plugin-angular': path.join(ANGULAR_PKG_DIR, 'src/index.ts')
        }
      });

      const mainBundleText = fs.readFileSync(path.join(outBundleDir, 'main-storefront.js'), 'utf8');
      expect(mainBundleText).toContain('StorefrontFacade');
      expect(mainBundleText).not.toContain('HEAVY_PDF_CHUNK_SIGNATURE');
      expect(mainBundleText).not.toContain('HEAVY_PDF_CHUNK_MARKER_991');
      expect(mainBundleText).not.toContain('ADMIN_ONLY_SLICE_MARKER_442');

      // Disabled plugin opt-out and createAutoDiscoveredCdiExtension factory coverage
      const disabledExt = createAutoDiscoveredCdiExtension({
        rootDir: appDir,
        angularConfig: { enabled: false }
      });
      const customDisabledNg = path.join(appDir, 'src/disabled.ng.gen.ts');
      generateContainer({
        rootDir: appDir,
        output: 'src/disabled.gen.ts',
        angular: { enabled: false, output: 'src/disabled.ng.gen.ts' },
        extensions: [disabledExt]
      });
      expect(fs.existsSync(customDisabledNg)).toBe(false);

      // Direct scanner + emitter + standalone generateAngularBridge API verification (including .js / .ts importExtension modes)
      const autoExt = createAutoDiscoveredCdiExtension({
        rootDir: appDir,
        outputPath: path.join(appDir, 'src/auto.gen.ts'),
        containerPrefix: 'AutoApp',
        importExtension: '.js',
        prefersJsExtension: true,
        plugins: {
          angular: {
            output: 'src/auto.ng.gen.ts'
          }
        }
      });
      generateContainer({
        rootDir: appDir,
        output: 'src/auto.gen.ts',
        containerPrefix: 'AutoApp',
        importExtension: '.js',
        extensions: [autoExt]
      });
      const autoNgCode = fs.readFileSync(path.join(appDir, 'src/auto.ng.gen.ts'), 'utf8');
      expect(autoNgCode).toContain("from './auto.gen.js';");

      // Overwrite existing .cdi/angular.ng.gen.ts with stale content and re-run default 0-arg createAngularCdiExtension()
      const defaultColocatedNgPath = path.join(appDir, 'src/.cdi/angular.ng.gen.ts');
      fs.mkdirSync(path.dirname(defaultColocatedNgPath), { recursive: true });
      fs.writeFileSync(defaultColocatedNgPath, '// stale bridge content\n', 'utf8');
      generateContainer({
        rootDir: appDir,
        extensions: [createAngularCdiExtension()]
      });
      expect(fs.readFileSync(defaultColocatedNgPath, 'utf8')).toContain('provideAppCdi');
    });

    it('handles decorators, namespaces, specialized/producer beans, colliding aliases, quote escaping, and importExtension modes', () => {
      const makeBean = (partial: Partial<ResolvedBeanNode> & { id: SymbolId; className: string }): ResolvedBeanNode =>
        ({
          id: partial.id,
          baseId: partial.id,
          className: partial.className,
          readableName: partial.readableName ?? partial.className,
          filePath: partial.filePath ?? '/repo/src/services.ts',
          exported: partial.exported ?? true,
          scope: partial.scope ?? 'singleton',
          scopeProxied: false,
          qualifier: partial.qualifier,
          primary: false,
          alternative: false,
          priority: 0,
          lazy: partial.lazy ?? false,
          asyncOnly: partial.asyncOnly ?? false,
          needsAsyncResolver: partial.needsAsyncResolver ?? false,
          decorator: partial.decorator ?? false,
          dependencies: partial.dependencies ?? [],
          memberDependencies: partial.memberDependencies ?? [],
          constructorDeps: [],
          fieldInjections: [],
          methodInjections: [],
          postConstructMethods: [],
          preDestroyMethods: [],
          interceptors: [],
          methodInterceptors: [],
          observers: partial.observers ?? [],
          supertypeIds: [],
          exposedTypeIds: partial.exposedTypeIds ?? [partial.id],
          specializationSuffix: partial.specializationSuffix,
          producer: partial.producer
        }) as unknown as ResolvedBeanNode;

      const idSingletonDecorated = 'sym:SingletonDecorated' as SymbolId;
      const idDependentDecorated = 'sym:DependentDecorated' as SymbolId;
      const idDecoratorBean = 'sym:AuditDecorator' as SymbolId;
      const idNsFirst = 'sym:NsFirst' as SymbolId;
      const idNsSecond = 'sym:NsSecond' as SymbolId;
      const idDupFirst = 'sym:DupA' as SymbolId;
      const idDupSecond = 'sym:DupB' as SymbolId;
      const idDupCollidingKey = 'sym:DupKeyCollision' as SymbolId;
      const idSpecialized = 'sym:SpecializedRepo' as SymbolId;
      const idLazyAbstractImpl = 'sym:LazyAbstractImpl' as SymbolId;

      const beans = new Map<SymbolId, ResolvedBeanNode>([
        [
          idSingletonDecorated,
          makeBean({
            id: idSingletonDecorated,
            className: 'SingletonDecoratedBean',
            scope: 'singleton',
            needsAsyncResolver: true,
            qualifier: "o'reilly",
            observers: [{ methodName: 'onOrderSettled' }] as unknown as ResolvedBeanNode['observers']
          })
        ],
        [
          idDependentDecorated,
          makeBean({
            id: idDependentDecorated,
            className: 'DependentDecoratedBean',
            scope: 'dependent',
            dependencies: [
              { kind: 'bean', paramName: 'first', beanId: idDupFirst },
              { kind: 'bean', paramName: 'second', beanId: idDupFirst },
              { kind: 'bean', paramName: 'missing', beanId: 'sym:MissingDanglingBean' as SymbolId }
            ] as unknown as ResolvedBeanNode['dependencies']
          })
        ],
        [
          'sym:DependentRequestExtBean' as SymbolId,
          makeBean({
            id: 'sym:DependentRequestExtBean' as SymbolId,
            className: 'DependentRequestExtBean',
            scope: 'dependent',
            memberDependencies: [
              {
                memberName: 'reqId',
                bindingMode: 'initializer',
                dependency: {
                  kind: 'external',
                  paramName: 'reqId',
                  propertyName: 'reqId',
                  externalScope: 'request'
                }
              }
            ] as unknown as ResolvedBeanNode['memberDependencies']
          })
        ],
        [
          idDecoratorBean,
          makeBean({
            id: idDecoratorBean,
            className: 'AuditDecoratorBean',
            decorator: true
          })
        ],
        [
          idNsFirst,
          makeBean({
            id: idNsFirst,
            className: 'BillingNs.TaxCalculator',
            filePath: '/repo/src/ns.ts',
            scope: 'request'
          })
        ],
        [
          idNsSecond,
          makeBean({
            id: idNsSecond,
            className: 'BillingNs.FeeCalculator',
            filePath: '/repo/src/ns.ts',
            scope: 'request'
          })
        ],
        [
          idDupFirst,
          makeBean({
            id: idDupFirst,
            className: 'Provider',
            filePath: '/repo/src/dup-a.ts'
          })
        ],
        [
          idDupSecond,
          makeBean({
            id: idDupSecond,
            className: 'Provider',
            filePath: '/repo/src/dup-b.ts'
          })
        ],
        [
          idDupCollidingKey,
          makeBean({
            id: idDupCollidingKey,
            className: 'BillingNs.TaxCalculator',
            filePath: '/repo/src/ns.ts',
            scope: 'request'
          })
        ],
        [
          idSpecialized,
          makeBean({
            id: idSpecialized,
            className: 'GenericRepo',
            specializationSuffix: 'Order',
            readableName: 'GenericRepo<Order>'
          })
        ],
        [
          idLazyAbstractImpl,
          makeBean({
            id: idLazyAbstractImpl,
            className: 'LazyReportImpl',
            lazy: true,
            asyncOnly: true,
            needsAsyncResolver: true
          })
        ]
      ]);

      const syntheticGraph: ValidatedBeanGraph = {
        beans,
        topologicalOrder: [...beans.keys()],
        externals: [
          {
            propertyName: 'uninstalledSdk',
            targetSymbolId: 'pkg://@uninstalled/sdk#UninstalledSdkClient' as SymbolId,
            typeName: 'UninstalledSdkClient',
            rawTypeText: 'UninstalledSdkClient',
            qualifiers: [],
            optional: true,
            valueTokenName: 'UninstalledSdkClient',
            valueTokenModuleSpecifier: '@uninstalled/sdk'
          }
        ],
        scopedExternals: new Map(),
        externalsSourceInterfaces: [],
        exposedInterfaces: [
          {
            interfaceSymbolId: 'sym:IDecoratedSingleton' as SymbolId,
            interfaceName: 'DecoratedSingletonPort',
            filePath: '/repo/src/services.ts',
            targetBeanId: idSingletonDecorated,
            decoratorChainIds: [idDecoratorBean],
            asyncOnly: false,
            hasContractToken: true
          },
          {
            interfaceSymbolId: 'sym:IDecoratedDependent' as SymbolId,
            interfaceName: 'DecoratedDependentPort',
            filePath: '/repo/src/services.ts',
            targetBeanId: idDependentDecorated,
            decoratorChainIds: [idDecoratorBean],
            asyncOnly: false,
            hasContractToken: false
          },
          {
            // Duplicate child-scoped token reference verifies childScopeTokenImports deduplication
            interfaceSymbolId: 'sym:IDupChild' as SymbolId,
            interfaceName: 'BillingNs',
            filePath: '/repo/src/ns.ts',
            targetBeanId: idNsFirst,
            decoratorChainIds: [],
            asyncOnly: false,
            hasContractToken: true
          }
        ],
        // Omit exposedAbstractClasses on root to verify undefined fallback, while setting it on slice
        customScopes: ['request'],
        referencedTypeImports: [],
        hasEagerAsyncLifecycle: false,
        slices: [
          {
            name: 'Worker',
            beanIds: [idLazyAbstractImpl, idSingletonDecorated],
            externals: [
              { propertyName: 'env', typeText: 'string', optional: false }
            ] as unknown as ValidatedBeanGraph['externals'],
            scopedExternals: new Map(),
            exposedInterfaces: [],
            exposedAbstractClasses: [
              {
                classSymbolId: 'sym:AbstractLazyReport' as SymbolId,
                className: 'AbstractLazyReport',
                filePath: '/repo/src/services.ts',
                targetBeanId: idLazyAbstractImpl,
                asyncOnly: true
              }
            ],
            hasEagerAsyncLifecycle: false
          },
          {
            name: 'BareSlice',
            beanIds: [idDependentDecorated],
            externals: [],
            scopedExternals: new Map(),
            exposedInterfaces: [],
            hasEagerAsyncLifecycle: false
          }
        ]
      };

      const scanner = new AngularContractScanner();
      const scannedDefault = scanner.scanGraph(syntheticGraph);
      expect(scannedDefault.root.prefix).toBe('App');
      expect(scannedDefault.root.hasObservers).toBe(true);
      expect(scannedDefault.slices.length).toBe(2);
      expect(scannedDefault.slices[0].hasObservers).toBe(true);
      expect(scannedDefault.slices[1].hasObservers).toBe(false);

      const emitter = new AngularBridgeEmitter();
      const tsExtCode = emitter.emitModule([scannedDefault.slices[0]], {
        angularOutputFilePath: '/repo/src/worker/cdi-worker.ng.gen.ts',
        containerOutputFilePath: '/repo/src/cdi-container.gen.ts',
        importExtension: '.ts'
      });
      expect(tsExtCode).toContain("from '../cdi-container.gen.ts';");
      expect(tsExtCode).toContain('registerObservers: registerWorkerObservers,');
      expect(tsExtCode).not.toContain('ProvideCdiOptions');
      expect(tsExtCode).toContain('resolveAsync: scope => resolveLazyReportImplAsync(scope as unknown as AppScope)');
      expect(tsExtCode).toContain('"o\'reilly"');

      const bareSliceCode = emitter.emitModule([scannedDefault.slices[1]], {
        angularOutputFilePath: '/repo/src/bare/cdi-bare.ng.gen.ts',
        containerOutputFilePath: '/repo/src/cdi-container.gen.ts'
      });
      expect(bareSliceCode).not.toContain('registerBareSliceObservers');

      const noneExtCode = emitter.emitModule([scannedDefault.root], {
        angularOutputFilePath: '/repo/src/cdi-container.ng.gen.ts',
        containerOutputFilePath: '/repo/src/cdi-container.gen.ts',
        importExtension: 'none'
      });
      expect(noneExtCode).toContain('import { Provider as Provider2 }');
      expect(noneExtCode).toContain('import { Provider as Provider3 }');
      expect(noneExtCode).toContain('BillingNs.TaxCalculator');
      expect(noneExtCode).toContain('BillingNs.FeeCalculator');

      const autoJsCode = emitter.emitModule([scannedDefault.root], {
        angularOutputFilePath: '/repo/src/cdi-container.ng.gen.ts',
        containerOutputFilePath: '/repo/src/cdi-container.gen.ts'
      });
      expect(autoJsCode).toContain("from './cdi-container.gen';");

      const autoPrefersJsCode = emitter.emitModule([scannedDefault.root], {
        angularOutputFilePath: '/repo/src/cdi-container.ng.gen.ts',
        containerOutputFilePath: '/repo/src/cdi-container.gen.ts',
        importExtension: 'auto',
        prefersJsExtension: true
      });
      expect(autoPrefersJsCode).toContain("from './cdi-container.gen.js';");

      // Direct generateAngularBridge calls: disabled opt-out, readOnlyCheck with default options, and write mode
      expect(generateAngularBridge(syntheticGraph, { enabled: false })).toEqual([]);
      const dryRunFiles = generateAngularBridge(syntheticGraph, undefined, true);
      expect(dryRunFiles.length).toBe(1);
      expect(dryRunFiles[0].written).toBe(false);

      const bridgeWorkspace = createTempWorkspace('sateen-ng-direct-');
      const writtenFiles = generateAngularBridge(syntheticGraph, { rootDir: bridgeWorkspace });
      expect(writtenFiles.length).toBe(1);
      expect(writtenFiles[0].written).toBe(true);

      // Chunked .cdi directory mode colocates angular.ng.gen.ts and per-slice slices/<slice>.ng.gen.ts
      const dirModeGraph: ValidatedBeanGraph = {
        ...syntheticGraph,
        slices: [
          ...syntheticGraph.slices,
          {
            name: 'Bare_Slice',
            beanIds: [idDependentDecorated],
            externals: [],
            scopedExternals: new Map(),
            exposedInterfaces: [],
            hasEagerAsyncLifecycle: false
          },
          {
            name: '___',
            beanIds: [idDependentDecorated],
            externals: [],
            scopedExternals: new Map(),
            exposedInterfaces: [],
            hasEagerAsyncLifecycle: false
          }
        ]
      };
      const colocatedFromDir = generateAngularBridge(dirModeGraph, {
        rootDir: bridgeWorkspace,
        containerOutputPath: 'src/.cdi',
        sliceOutputs: {
          Worker: 'src/worker/custom-worker.ng.gen.ts'
        }
      });
      expect(colocatedFromDir.map(file => path.relative(bridgeWorkspace, file.outputPath))).toEqual([
        path.join('src', '.cdi', 'angular.ng.gen.ts'),
        path.join('src', 'worker', 'custom-worker.ng.gen.ts'),
        path.join('src', '.cdi', 'slices', 'bare-slice.ng.gen.ts'),
        path.join('src', '.cdi', 'slices', 'bare-slice-2.ng.gen.ts'),
        path.join('src', '.cdi', 'slices', 'slice.ng.gen.ts')
      ]);
      expect(colocatedFromDir[0].code).toContain("from './index.gen';");
      expect(colocatedFromDir[0].code).not.toContain('provideBareSliceCdi');
      expect(colocatedFromDir[2].code).toContain("from '../index.gen';");
      expect(colocatedFromDir[2].code).toContain('export /* @__PURE__ */ function provideBareSliceCdi');

      const colocatedFromIndex = generateAngularBridge(
        syntheticGraph,
        {
          rootDir: bridgeWorkspace,
          containerOutputPath: 'src/.cdi/index.gen.ts'
        },
        true
      );
      expect(colocatedFromIndex.map(file => path.relative(bridgeWorkspace, file.outputPath))).toEqual([
        path.join('src', '.cdi', 'angular.ng.gen.ts'),
        path.join('src', '.cdi', 'slices', 'worker.ng.gen.ts'),
        path.join('src', '.cdi', 'slices', 'bare-slice.ng.gen.ts')
      ]);

      const directEmitterDirSpec = emitter.emitModule([scannedDefault.root], {
        angularOutputFilePath: '/repo/src/.cdi/angular.ng.gen.ts',
        containerOutputFilePath: '/repo/src/.cdi'
      });
      expect(directEmitterDirSpec).toContain("from './index.gen';");

      const explicitOutOnDirContainer = generateAngularBridge(
        syntheticGraph,
        {
          rootDir: bridgeWorkspace,
          containerOutputPath: 'src/.cdi',
          output: 'src/explicit-custom.ng.gen.ts'
        },
        true
      );
      expect(explicitOutOnDirContainer.map(file => path.relative(bridgeWorkspace, file.outputPath))).toEqual([
        path.join('src', 'explicit-custom.ng.gen.ts')
      ]);
    });

    it('auto-discovers @sateen/plugin-angular, emits provideRouteScope and provideComponentScope, auto-wires Angular DI tokens on CdiExternals and CdiScopeExternals, and enforces captive scope rules', () => {
      const appDir = createTempWorkspace('sateen-ng-autowire-');
      const angularNodeModules = path.join(ANGULAR_PKG_DIR, 'node_modules');

      // Ensure dist/cdi-spi.json exists on @sateen/plugin-angular for SPI auto-discovery
      generateSpiManifest({
        rootDir: ANGULAR_PKG_DIR,
        output: 'dist/cdi-spi.json'
      });

      fs.mkdirSync(path.join(appDir, 'node_modules/@sateen'), { recursive: true });
      fs.mkdirSync(path.join(appDir, 'node_modules/@angular'), { recursive: true });
      fs.symlinkSync(CONTAINER_PKG_DIR, path.join(appDir, 'node_modules/@sateen/cdi'), 'dir');
      fs.symlinkSync(ANGULAR_PKG_DIR, path.join(appDir, 'node_modules/@sateen/plugin-angular'), 'dir');
      for (const ngSubpkg of fs.readdirSync(path.join(angularNodeModules, '@angular'))) {
        fs.symlinkSync(
          path.join(angularNodeModules, '@angular', ngSubpkg),
          path.join(appDir, 'node_modules/@angular', ngSubpkg),
          'dir'
        );
      }
      fs.symlinkSync(path.join(angularNodeModules, 'rxjs'), path.join(appDir, 'node_modules/rxjs'), 'dir');

      // Provide a minimal @angular/router package stub exporting both a runtime Router class and a type-only ParamMap interface
      const fakeRouterPkgDir = path.join(appDir, 'node_modules/@angular/router');
      fs.mkdirSync(fakeRouterPkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(fakeRouterPkgDir, 'package.json'),
        JSON.stringify(
          {
            name: '@angular/router',
            version: '20.0.6',
            type: 'module',
            types: './index.d.ts',
            exports: {
              '.': {
                types: './index.d.ts',
                default: './index.js'
              }
            }
          },
          null,
          2
        )
      );
      fs.writeFileSync(
        path.join(fakeRouterPkgDir, 'index.d.ts'),
        `
        import type { InjectionToken } from '@angular/core';
        export interface ParamMap {
          get(name: string): string | null;
        }
        export interface RouterConfigToken {
          readonly enableTracing?: boolean;
        }
        export declare const UNUSED_ROUTER_CONST: string, RouterConfigToken: InjectionToken<RouterConfigToken>;
        export declare class ActivatedRoute {
          readonly snapshot: { readonly paramMap: ParamMap };
        }
        export declare class Router {
          readonly events: { subscribe(next: (event: unknown) => void): { unsubscribe(): void } };
          readonly routerState: {
            readonly snapshot: {
              readonly root: {
                readonly routeConfig?: { readonly _injector?: unknown; readonly _loadedInjector?: unknown } | null;
                readonly children: readonly never[];
              };
            };
          };
        }
      `
      );
      fs.writeFileSync(
        path.join(fakeRouterPkgDir, 'index.js'),
        "import { InjectionToken } from '@angular/core'; export const UNUSED_ROUTER_CONST = 'u', RouterConfigToken = new InjectionToken('RouterConfigToken'); export class ActivatedRoute {} export class Router {}\n"
      );

      fs.writeFileSync(
        path.join(appDir, 'package.json'),
        JSON.stringify(
          {
            name: 'ng-autowire-app',
            version: '1.0.0',
            type: 'module',
            dependencies: {
              '@angular/common': '20.0.6',
              '@angular/core': '20.0.6',
              '@angular/router': '20.0.6',
              '@sateen/cdi': '0.1.0',
              '@sateen/plugin-angular': '0.1.0'
            }
          },
          null,
          2
        )
      );
      fs.writeFileSync(
        path.join(appDir, 'tsconfig.json'),
        JSON.stringify(
          {
            compilerOptions: {
              target: 'ES2022',
              module: 'ESNext',
              moduleResolution: 'Bundler',
              strict: true,
              verbatimModuleSyntax: true,
              skipLibCheck: true,
              baseUrl: '.',
              paths: {
                '@sateen/cdi': [path.join(CONTAINER_PKG_DIR, 'src/index.ts')],
                '@sateen/plugin-angular': [path.join(ANGULAR_PKG_DIR, 'src/index.ts')]
              }
            },
            include: ['src']
          },
          null,
          2
        )
      );

      fs.mkdirSync(path.join(appDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(appDir, 'src/tokens.ts'),
        `
        import { InjectionToken } from '@angular/core';

        export class LegacyTelemetryService {
          public track(event: string): string {
            return \`tracked:\${event}\`;
          }
        }

        export const OPTIONAL_FEATURE_FLAG = new InjectionToken<string>('OPTIONAL_FEATURE_FLAG');

        export interface ManualAppBootConfig {
          readonly region: string;
        }

        export interface ManualRouteMetadata {
          readonly routeSlug: string;
        }
      `
      );
      fs.writeFileSync(
        path.join(appDir, 'src/domain-beans.ts'),
        `
        import { HttpClient } from '@angular/common/http';
        import { ChangeDetectorRef, ElementRef } from '@angular/core';
        import { ActivatedRoute, type ParamMap, RouterConfigToken } from '@angular/router';
        import {
          type CdiExternals,
          type CdiScopeExternals,
          ContainerRoot,
          Dependent,
          Singleton
        } from '@sateen/cdi';
        import { ComponentScoped, RouteScoped } from '@sateen/plugin-angular';
        import {
          LegacyTelemetryService,
          type ManualAppBootConfig,
          type ManualRouteMetadata,
          OPTIONAL_FEATURE_FLAG
        } from './tokens';

        export interface RootAngularExternals extends CdiExternals {
          readonly http: HttpClient;
          readonly telemetry: LegacyTelemetryService;
          readonly routerConfig: RouterConfigToken;
          readonly bootConfig: ManualAppBootConfig;
          readonly featureFlag?: typeof OPTIONAL_FEATURE_FLAG extends import('@angular/core').InjectionToken<infer V> ? V : never;
        }

        export interface CheckoutRouteExternals extends CdiScopeExternals<'route'> {
          readonly activatedRoute: ActivatedRoute;
          readonly paramMap: ParamMap;
          readonly metadata: ManualRouteMetadata;
          readonly optionalHint?: string;
        }

        export interface WidgetComponentExternals extends CdiScopeExternals<'component'> {
          readonly cdr: ChangeDetectorRef;
          readonly hostEl: ElementRef<HTMLElement>;
        }

        @Singleton()
        export class OrderApiFacade {
          public constructor(
            public readonly http: HttpClient,
            public readonly telemetry: LegacyTelemetryService,
            public readonly bootConfig: ManualAppBootConfig
          ) {}
        }

        @RouteScoped()
        export class CheckoutWizardState {
          public constructor(
            public readonly api: OrderApiFacade,
            public readonly activatedRoute: ActivatedRoute,
            public readonly paramMap: ParamMap,
            public readonly metadata: ManualRouteMetadata
          ) {}
        }

        @ComponentScoped()
        export class CheckoutStepPresenter {
          public constructor(
            public readonly wizard: CheckoutWizardState,
            public readonly cdr: ChangeDetectorRef,
            public readonly hostEl: ElementRef<HTMLElement>
          ) {}
        }

        @Dependent()
        export class StepTooltipFormatter {
          public constructor(public readonly presenter: CheckoutStepPresenter) {}
        }

        @ContainerRoot('WidgetSlice')
        @ComponentScoped()
        export class StandaloneWidgetPresenter {
          public constructor(public readonly cdr: ChangeDetectorRef) {}
        }
      `
      );

      // First verify zero-config auto-discovery of installed @sateen/plugin-angular ("cdiExtension" + dist/cdi-spi.json) without manual extensions array
      generateContainer({
        rootDir: appDir,
        plugins: {
          angular: {
            output: 'src/auto-bridge.ng.gen.ts'
          }
        }
      });
      const autoBridgePath = path.join(appDir, 'src/auto-bridge.ng.gen.ts');
      expect(fs.existsSync(autoBridgePath)).toBe(true);
      fs.rmSync(autoBridgePath);

      // Generate via unified plugins.angular config + SPI auto-discovery of @RouteScoped & @ComponentScoped
      generateContainer({
        rootDir: appDir,
        plugins: {
          angular: {
            output: 'src/cdi-bridge.ng.gen.ts'
          }
        },
        extensions: [createAngularCdiExtension()]
      });

      const bridgePath = path.join(appDir, 'src/cdi-bridge.ng.gen.ts');
      expect(fs.existsSync(bridgePath)).toBe(true);
      const bridgeCode = fs.readFileSync(bridgePath, 'utf8');

      // Root externals (HttpClient + LegacyTelemetryService + optional featureFlag) are all auto-injectable or optional -> 0-arg provideAppCdi()!
      expect(bridgeCode).toContain("import { HttpClient } from '@angular/common/http';");
      expect(bridgeCode).toContain("import { ActivatedRoute, Router, RouterConfigToken } from '@angular/router';");
      expect(bridgeCode).not.toContain('ParamMap');
      expect(bridgeCode).toContain('inject(HttpClient)');
      expect(bridgeCode).toContain('inject(RouterConfigToken)');
      expect(bridgeCode).toContain('inject(LegacyTelemetryService)');
      expect(bridgeCode).toContain('export /* @__PURE__ */ function provideRouteScope(');
      expect(bridgeCode).toContain('provideCdiRouteScope(');
      expect(bridgeCode).toContain('routerToken: Router');
      expect(bridgeCode).toContain('inject(ActivatedRoute)');
      expect(bridgeCode).toContain('export /* @__PURE__ */ function provideComponentScope(');
      expect(bridgeCode).toContain('inject(ChangeDetectorRef)');
      expect(bridgeCode).toContain('inject(ElementRef)');
      expect(bridgeCode).toContain('export /* @__PURE__ */ function provideWidgetSliceComponentScope(');

      // Verify zero-boilerplate consumer usage typechecks cleanly under strict verbatimModuleSyntax
      fs.writeFileSync(
        path.join(appDir, 'src/app-usage.ts'),
        `
        import type { ParamMap } from '@angular/router';
        import {
          provideAppCdi,
          provideComponentScope,
          provideRouteScope,
          provideWidgetSliceCdi,
          provideWidgetSliceComponentScope
        } from './cdi-bridge.ng.gen';

        const fakeParamMap: ParamMap = { get: () => '42' };

        export const appProviders = [
          provideAppCdi({ externals: () => ({ bootConfig: { region: 'us-east-1' } }) }),
          provideWidgetSliceCdi()
        ];
        export const routeProviders = provideRouteScope(() => ({
          paramMap: fakeParamMap,
          metadata: { routeSlug: 'checkout' }
        }));
        export const componentProviders = [provideComponentScope(), provideWidgetSliceComponentScope()];
      `
      );

      const parsedTsConfig = ts.readConfigFile(path.join(appDir, 'tsconfig.json'), ts.sys.readFile);
      const cfg = ts.parseJsonConfigFileContent(parsedTsConfig.config, ts.sys, appDir);
      const program = ts.createProgram(cfg.fileNames, cfg.options);
      const diagnostics = ts.getPreEmitDiagnostics(program);
      expect(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);

      // Also verify captive scope protection rejects a @RouteScoped bean directly injecting 'component'-scoped ChangeDetectorRef
      fs.writeFileSync(
        path.join(appDir, 'src/captive-violation.ts'),
        `
        import { ChangeDetectorRef } from '@angular/core';
        import { RouteScoped } from '@sateen/plugin-angular';

        @RouteScoped()
        export class IllegalRouteCaptiveBean {
          public constructor(public readonly cdr: ChangeDetectorRef) {}
        }
      `
      );
      expect(() =>
        generateContainer({
          rootDir: appDir,
          extensions: [createAngularCdiExtension()]
        })
      ).toThrowError(CdiDeploymentError);
      fs.rmSync(path.join(appDir, 'src/captive-violation.ts'));

      // Also verify that when @angular/router is absent, provideRouteScope omits Router import cleanly
      fs.rmSync(fakeRouterPkgDir, { recursive: true, force: true });
      fs.writeFileSync(
        path.join(appDir, 'src/domain-beans.ts'),
        `
        import { HttpClient } from '@angular/common/http';
        import { ChangeDetectorRef } from '@angular/core';
        import { type CdiExternals, type CdiScopeExternals, Singleton } from '@sateen/cdi';
        import { ComponentScoped, RouteScoped } from '@sateen/plugin-angular';

        export interface SimpleRootExternals extends CdiExternals {
          readonly http: HttpClient;
        }

        export interface WidgetComponentExternals extends CdiScopeExternals<'component'> {
          readonly cdr?: ChangeDetectorRef;
        }

        @Singleton()
        export class CoreRootBean {
          public constructor(public readonly http: HttpClient) {}
        }

        @RouteScoped()
        export class SimpleRouteState {}

        @ComponentScoped()
        export class SimpleComponentState {
          public constructor(public readonly cdr?: ChangeDetectorRef) {}
        }
      `
      );
      fs.rmSync(path.join(appDir, 'src/app-usage.ts'));
      generateContainer({
        rootDir: appDir,
        output: 'src/no-router.gen.ts',
        plugins: {
          angular: {
            output: 'src/no-router.ng.gen.ts'
          }
        },
        extensions: [createAngularCdiExtension()]
      });
      const noRouterCode = fs.readFileSync(path.join(appDir, 'src/no-router.ng.gen.ts'), 'utf8');
      expect(noRouterCode).toContain('export /* @__PURE__ */ function provideRouteScope');
      expect(noRouterCode).not.toContain('@angular/router');
      expect(noRouterCode).toContain('{ optional: true }');
    }, 20_000);
  });
});
