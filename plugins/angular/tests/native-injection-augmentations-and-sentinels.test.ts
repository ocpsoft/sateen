/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createEnvironmentInjector,
  type EnvironmentInjector,
  Injector,
  inject,
  type Provider,
  runInInjectionContext,
  ɵINJECTOR_SCOPE
} from '@angular/core';
import { CdiDeploymentError, Singleton } from '@sateen/cdi';
import {
  checkContainerFreshness,
  generateContainer,
  generateSpiManifest,
  TsAstSourceParser,
  type ValidatedBeanGraph
} from '@sateen/cdi/codegen';
import { TestDeployment } from '@sateen/test-harness';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { AngularContractScanner, createAngularCdiExtension } from '../src/codegen';
import {
  assertNotErasedGenericToken,
  CDI_CONTAINER_BRIDGE,
  createGenericContractSentinel,
  formatGenericTokenErasedMessage,
  injectLazy,
  injectLazySignal,
  provideCdiScope,
  readGenericContractMetadata
} from '../src/index';
import { provideTestDeployment } from '../src/testing';
import {
  buildRuntimeFixtureWiring,
  type RuntimeFixtureExternals,
  type RuntimeFixtureOverrides,
  type RuntimeFixtureScope
} from './fixtures';

const ANGULAR_PKG_DIR = path.resolve(import.meta.dirname, '..');
const CONTAINER_PKG_DIR = path.resolve(import.meta.dirname, '../../../packages/cdi');

@Singleton()
class ErasedGenericFixtureRepo<EntityType> {
  public find(_id: string): EntityType | undefined {
    return undefined;
  }
}

describe('Native Angular interface and generic augmentations and runtime generic erasure guards', () => {
  const activeInjectors: EnvironmentInjector[] = [];
  const tempDirs: string[] = [];

  function trackInjector(injector: EnvironmentInjector): EnvironmentInjector {
    activeInjectors.push(injector);
    return injector;
  }

  function createRootParentInjector(providers: Provider[] = []): EnvironmentInjector {
    return Injector.create({ providers }) as EnvironmentInjector;
  }

  function createTempWorkspace(prefix = 'sateen-ng-native-'): string {
    const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const real = fs.realpathSync(raw);
    tempDirs.push(real);
    return real;
  }

  function setupWorkspaceNodeModules(appDir: string, extraDirs: Readonly<Record<string, string>> = {}): void {
    const angularNodeModules = path.join(ANGULAR_PKG_DIR, 'node_modules');
    fs.mkdirSync(path.join(appDir, 'node_modules/@sateen'), { recursive: true });
    fs.symlinkSync(CONTAINER_PKG_DIR, path.join(appDir, 'node_modules/@sateen/cdi'), 'dir');
    fs.symlinkSync(ANGULAR_PKG_DIR, path.join(appDir, 'node_modules/@sateen/plugin-angular'), 'dir');
    fs.symlinkSync(path.join(angularNodeModules, '@angular'), path.join(appDir, 'node_modules/@angular'), 'dir');
    fs.symlinkSync(path.join(angularNodeModules, 'rxjs'), path.join(appDir, 'node_modules/rxjs'), 'dir');

    for (const [pkgName, targetDir] of Object.entries(extraDirs)) {
      const fullLink = path.join(appDir, 'node_modules', pkgName);
      fs.mkdirSync(path.dirname(fullLink), { recursive: true });
      fs.symlinkSync(targetDir, fullLink, 'dir');
    }
  }

  afterEach(() => {
    while (activeInjectors.length > 0) {
      activeInjectors.pop()?.destroy();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  describe('declare module plain and generic interface augmentations in .ng.gen.ts', () => {
    it('emits package-subpath and relative declare module augmentations and specialized bridge entries that typecheck with exact non-any types under verbatimModuleSyntax', () => {
      // 1. Build a pure TypeScript domain-api SPI package (zero defineContract calls, zero @angular/core imports!)
      const domainApiDir = createTempWorkspace('sateen-domain-api-');
      fs.mkdirSync(path.join(domainApiDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(domainApiDir, 'package.json'),
        JSON.stringify(
          {
            name: '@acme/domain-api',
            version: '1.0.0',
            type: 'module',
            sideEffects: false,
            cdi: './cdi-spi.json',
            exports: {
              '.': './src/index.ts',
              './billing': './src/billing.ts',
              './data': './src/data.ts',
              './models': './src/models.ts'
            }
          },
          null,
          2
        )
      );
      fs.writeFileSync(
        path.join(domainApiDir, 'src/models.ts'),
        `
        export interface Order {
          readonly id: string;
          readonly sku: string;
        }

        export interface Invoice {
          readonly id: string;
          readonly currency: string;
        }
      `
      );
      fs.writeFileSync(
        path.join(domainApiDir, 'src/billing.ts'),
        `
        export interface PaymentGateway {
          charge(planId: string): string;
        }
      `
      );
      fs.writeFileSync(
        path.join(domainApiDir, 'src/data.ts'),
        `
        export interface Repository<EntityType> {
          findById(id: string): EntityType | undefined;
        }

        export interface ReportExporter<EntityType> {
          exportAll(items: readonly EntityType[]): string;
        }
      `
      );
      fs.writeFileSync(
        path.join(domainApiDir, 'src/index.ts'),
        `
        export * from './billing';
        export * from './data';
        export * from './models';
      `
      );
      generateSpiManifest({ rootDir: domainApiDir });

      // 2. Build the Angular consumer workspace implementing and injecting those pure contracts
      const appDir = createTempWorkspace('sateen-ng-consumer-');
      setupWorkspaceNodeModules(appDir, { '@acme/domain-api': domainApiDir });

      fs.writeFileSync(
        path.join(appDir, 'package.json'),
        JSON.stringify(
          {
            name: 'ng-pure-domain-app',
            version: '1.0.0',
            type: 'module',
            sideEffects: false,
            dependencies: {
              '@acme/domain-api': '1.0.0',
              '@angular/common': '20.0.6',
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
                '@acme/domain-api': [path.join(domainApiDir, 'src/index.ts')],
                '@acme/domain-api/billing': [path.join(domainApiDir, 'src/billing.ts')],
                '@acme/domain-api/data': [path.join(domainApiDir, 'src/data.ts')],
                '@acme/domain-api/models': [path.join(domainApiDir, 'src/models.ts')]
              }
            },
            include: ['src']
          },
          null,
          2
        )
      );

      fs.mkdirSync(path.join(appDir, 'src/app/local'), { recursive: true });
      fs.mkdirSync(path.join(appDir, 'src/app/shipping'), { recursive: true });
      fs.writeFileSync(
        path.join(appDir, 'src/app/local/audit-sink.ts'),
        `
        export interface LocalAuditSink {
          record(entry: string): void;
        }
      `
      );
      fs.writeFileSync(
        path.join(appDir, 'src/app/shipping/audit-sink.ts'),
        `
        export interface LocalAuditSink {
          ship(entry: string): void;
        }
      `
      );
      fs.writeFileSync(
        path.join(appDir, 'src/app/local/barrel.ts'),
        `
        export { LocalAuditSink } from './audit-sink';
      `
      );
      fs.writeFileSync(
        path.join(appDir, 'src/app/domain-impl.ts'),
        `
        import type { PaymentGateway } from '@acme/domain-api/billing';
        import type { ReportExporter, Repository } from '@acme/domain-api/data';
        import { ContainerRoot, Decorator, type Delegate, Dependent, Lazy, Named, Primary, Priority, Singleton } from '@sateen/cdi';
        import type { LocalAuditSink } from './local/audit-sink';
        import type { LocalAuditSink as ShippingAuditSinkPort } from './shipping/audit-sink';

        @Singleton()
        class PrivateGenericBuffer<EntityType> {
          public count(_item: EntityType): number {
            return 1;
          }
        }

        export namespace ScopedDataNs {
          @Singleton()
          export class Bucket<EntityType> {
            public label(_item: EntityType): string {
              return 'bucket';
            }
          }
        }

        @Singleton()
        @Primary()
        export class StripePaymentGateway implements PaymentGateway {
          public charge(planId: string): string {
            return \`charged:\${planId}\`;
          }
        }

        @ContainerRoot('CheckoutSlice')
        @Singleton()
        export class CheckoutSliceRoot {
          public constructor(public readonly gateway: PaymentGateway) {}
        }

        @Singleton()
        @Named('sandbox')
        export class SandboxPaymentGateway implements PaymentGateway {
          public charge(planId: string): string {
            return \`sandbox:\${planId}\`;
          }
        }

        @Singleton()
        export class MongoRepository<EntityType> implements Repository<EntityType> {
          public constructor(private readonly _bucket: ScopedDataNs.Bucket<EntityType>) {}

          public findById(_id: string): EntityType | undefined {
            void PrivateGenericBuffer;
            void this._bucket;
            return undefined;
          }
        }

        @Decorator()
        @Priority(10)
        export class AuditedRepoDecorator<EntityType> implements Repository<EntityType> {
          public constructor(private readonly delegate: Delegate<Repository<EntityType>>) {}

          public findById(id: string): EntityType | undefined {
            return this.delegate.findById(id);
          }
        }

        @Singleton()
        @Named('replica')
        export class ReplicaRepository<EntityType> implements Repository<EntityType> {
          public findById(_id: string): EntityType | undefined {
            return undefined;
          }
        }

        @Lazy()
        @Dependent()
        export class PdfReportExporter<EntityType> implements ReportExporter<EntityType> {
          public exportAll(items: readonly EntityType[]): string {
            return \`pdf:\${items.length}\`;
          }
        }

        @Decorator()
        @Priority(10)
        export class AuditedReportDecorator<EntityType> implements ReportExporter<EntityType> {
          public constructor(private readonly delegate: Delegate<ReportExporter<EntityType>>) {}

          public exportAll(items: readonly EntityType[]): string {
            return \`audited:\${this.delegate.exportAll(items)}\`;
          }
        }

        @Singleton()
        export class ConsoleAuditSink implements LocalAuditSink {
          public record(_entry: string): void {}
        }

        @Singleton()
        export class LiveShippingAuditSink implements ShippingAuditSinkPort {
          public ship(_entry: string): void {}
        }
      `
      );

      // Component is the ONLY consumer of Repository<Order>, Repository<Invoice>, and ReportExporter<Order>/<Invoice>
      fs.writeFileSync(
        path.join(appDir, 'src/app/checkout.component.ts'),
        `
        import { HttpClient } from '@angular/common/http';
        import { Component, ElementRef, inject } from '@angular/core';
        import { PaymentGateway } from '@acme/domain-api/billing';
        import { ReportExporter, Repository } from '@acme/domain-api/data';
        import type { Invoice, Order } from '@acme/domain-api/models';
        import { injectLazy, injectLazySignal } from '@sateen/plugin-angular';
        import { LocalAuditSink } from './local/barrel';

        @Component({
          standalone: true,
          selector: 'app-checkout',
          template: ''
        })
        export class CheckoutComponent {
          public readonly http = inject(HttpClient);
          public readonly hostEl = inject(ElementRef<HTMLElement>);
          public readonly gateway = inject(PaymentGateway);
          public readonly sandboxGateway = inject(PaymentGateway, { qualifier: 'sandbox' });
          public readonly optionalGateway = inject(PaymentGateway, { optional: true });
          public readonly audit = inject(LocalAuditSink);
          public readonly orders = inject(Repository<Order>);
          public readonly replicaOrders = inject(Repository<Order>, { qualifier: 'replica' });
          public readonly lazyReplicaOrders = injectLazy(Repository<Order>, { qualifier: 'replica' });
          public readonly invoices = inject(Repository<Invoice>);
          public readonly typeArgInvoices = inject<Repository<Invoice>>();
          public readonly optionalInvoices = inject<Repository<Invoice>>({ optional: true });
          public readonly lazyOrderExporter = injectLazy(ReportExporter<Order>);
          public readonly signalInvoiceExporter = injectLazySignal(ReportExporter<Invoice>, { immediate: true });
        }
      `
      );

      const extension = createAngularCdiExtension();
      generateContainer({
        rootDir: appDir,
        output: 'src/cdi-container.gen.ts',
        extensions: [extension]
      });

      const genCode = fs.readFileSync(path.join(appDir, 'src/cdi-container.gen.ts'), 'utf8');
      const ngGenCode = fs.readFileSync(path.join(appDir, 'src/cdi-container.ng.gen.ts'), 'utf8');

      // 1. Specialized resolvers emitted in cdi-container.gen.ts from component-only demand
      expect(genCode).toContain('export function resolveMongoRepository_Order(');
      expect(genCode).toContain('export function resolveMongoRepository_Invoice(');
      expect(genCode).toContain('export function resolveReplicaRepository_Order(');
      expect(genCode).toContain('export async function resolvePdfReportExporter_OrderAsync(');
      expect(genCode).toContain('export async function resolvePdfReportExporter_InvoiceAsync(');

      // 2. Module augmentations and specialized binding entries emitted in cdi-container.ng.gen.ts
      expect(ngGenCode).toContain("declare module '@acme/domain-api/billing'");
      expect(ngGenCode).toContain('export const PaymentGateway: CdiContract<');
      expect(ngGenCode).toContain("declare module '@acme/domain-api/data'");
      expect(ngGenCode).toContain('export const Repository: abstract new <EntityType>(...args: never) =>');
      expect(ngGenCode).toContain('export const ReportExporter: abstract new <EntityType>(...args: never) =>');
      expect(ngGenCode).toContain("declare module './app/local/audit-sink'");
      expect(ngGenCode).toContain("declare module './app/shipping/audit-sink'");
      expect(ngGenCode).toContain('LocalAuditSinkContract2');
      expect(ngGenCode).toContain('export const LocalAuditSink: CdiContract<');
      expect(ngGenCode).toContain("name: 'ScopedDataNs.Bucket'");
      expect(ngGenCode).toContain('resolveRepository_Order');
      expect(ngGenCode).toContain('resolveReportExporter_OrderAsync');
      expect(ngGenCode).toContain("name: 'Repository<Order>'");
      expect(ngGenCode).toContain("name: 'Repository<Invoice>'");
      expect(ngGenCode).toContain("name: 'ReportExporter<Order>'");
      expect(ngGenCode).toContain("name: 'ReportExporter<Invoice>'");
      expect(ngGenCode).toContain("qualifier: 'sandbox'");
      expect(ngGenCode).toContain("qualifier: 'replica'");

      expect(
        checkContainerFreshness({ rootDir: appDir, output: 'src/cdi-container.gen.ts', extensions: [extension] })
      ).toBe(true);

      // 3. Verify strict tsc compilation with verbatimModuleSyntax: true AND exact non-any property types!
      const parsedTsConfig = ts.readConfigFile(path.join(appDir, 'tsconfig.json'), ts.sys.readFile);
      const cfg = ts.parseJsonConfigFileContent(parsedTsConfig.config, ts.sys, appDir);
      const program = ts.createProgram(cfg.fileNames, cfg.options);
      const diagnostics = ts.getPreEmitDiagnostics(program);
      expect(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);

      const checker = program.getTypeChecker();
      const compSf = program.getSourceFile(path.join(appDir, 'src/app/checkout.component.ts')) as ts.SourceFile;
      const inferredTypes = new Map<string, string>();
      for (const stmt of compSf.statements) {
        if (ts.isClassDeclaration(stmt) && stmt.name?.text === 'CheckoutComponent') {
          for (const member of stmt.members) {
            if (ts.isPropertyDeclaration(member) && ts.isIdentifier(member.name)) {
              inferredTypes.set(member.name.text, checker.typeToString(checker.getTypeAtLocation(member)));
            }
          }
        }
      }

      expect(inferredTypes.get('http')).toBe('HttpClient');
      expect(inferredTypes.get('hostEl')).toBe('ElementRef<HTMLElement>');
      expect(inferredTypes.get('gateway')).toBe('PaymentGateway');
      expect(inferredTypes.get('sandboxGateway')).toBe('PaymentGateway');
      expect(inferredTypes.get('optionalGateway')).toBe('PaymentGateway | null');
      expect(inferredTypes.get('audit')).toBe('LocalAuditSink');
      expect(inferredTypes.get('orders')).toBe('Repository<Order>');
      expect(inferredTypes.get('replicaOrders')).toBe('Repository<Order>');
      expect(inferredTypes.get('lazyReplicaOrders')).toBe('AsyncProvider<Repository<Order>>');
      expect(inferredTypes.get('invoices')).toBe('Repository<Invoice>');
      expect(inferredTypes.get('typeArgInvoices')).toBe('Repository<Invoice>');
      expect(inferredTypes.get('optionalInvoices')).toBe('Repository<Invoice> | null');
      expect(inferredTypes.get('lazyOrderExporter')).toBe('AsyncProvider<ReportExporter<Order>>');
      expect(inferredTypes.get('signalInvoiceExporter')).toBe('LazyBeanSignal<ReportExporter<Invoice>>');

      // 4. Verify bare untyped inject() is rejected at compile time by the T = never overload guard
      const badCallPath = path.join(appDir, 'src/app/invalid-bare-inject.ts');
      fs.writeFileSync(
        badCallPath,
        `
        import { inject } from '@angular/core';
        export const broken = inject();
      `
      );
      const badCfg = ts.parseJsonConfigFileContent(parsedTsConfig.config, ts.sys, appDir);
      const badProgram = ts.createProgram(badCfg.fileNames, badCfg.options);
      const badDiags = ts.getPreEmitDiagnostics(badProgram).filter(d => d.file?.fileName === badCallPath);
      expect(badDiags.length).toBeGreaterThan(0);
    }, 20_000);

    it('reports an actionable CONFIGURATION_ERROR when a consumer value-imports an interface through an export-type barrel', () => {
      const appDir = createTempWorkspace('sateen-ng-barrel-type-');
      setupWorkspaceNodeModules(appDir);

      fs.writeFileSync(
        path.join(appDir, 'package.json'),
        JSON.stringify({
          name: 'ng-barrel-type-app',
          version: '1.0.0',
          type: 'module'
        })
      );
      fs.mkdirSync(path.join(appDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(appDir, 'src/billing.ts'),
        `
        import { Singleton } from '@sateen/cdi';

        export interface BillingPort {
          bill(): string;
        }

        @Singleton()
        export class LiveBillingPort implements BillingPort {
          public bill(): string {
            return 'billed';
          }
        }
      `
      );
      fs.writeFileSync(
        path.join(appDir, 'src/barrel.ts'),
        `
        export type { BillingPort } from './billing';
      `
      );
      fs.writeFileSync(
        path.join(appDir, 'src/wildcard-type-barrel.ts'),
        `
        export type * from './billing';
      `
      );
      fs.writeFileSync(
        path.join(appDir, 'src/passthrough-wildcard-barrel.ts'),
        `
        export * from './wildcard-type-barrel';
      `
      );
      fs.writeFileSync(
        path.join(appDir, 'src/cycle-a.ts'),
        `
        export { LiveBillingPort } from './billing';
        export * from './cycle-b';
        export * from './billing';
      `
      );
      fs.writeFileSync(
        path.join(appDir, 'src/cycle-b.ts'),
        `
        export * from './cycle-a';
      `
      );
      fs.writeFileSync(
        path.join(appDir, 'src/consumer.ts'),
        `
        import { HttpClient } from '@angular/common/http';
        import { inject } from '@angular/core';
        import { BillingPort } from './barrel';
        import type { BillingPort as TypeOnlyBilling } from './barrel';
        import { BillingPort as CyclicPort } from './cycle-a';
        import { BillingPort as WildcardPort } from './passthrough-wildcard-barrel';

        export interface UnboundLocalPort {
          noop(): void;
        }
        declare const UnboundLocalPort: abstract new (...args: never) => UnboundLocalPort;

        export class BillingView {
          public readonly http = inject(HttpClient);
          public readonly local = inject(UnboundLocalPort);
          public readonly typeArg = inject<TypeOnlyBilling>();
          public readonly cyclic = inject(CyclicPort);
          public readonly port = inject(BillingPort);
          public readonly wildcardPort = inject(WildcardPort);
        }
      `
      );

      expect(() =>
        generateContainer({
          rootDir: appDir,
          extensions: [createAngularCdiExtension()]
        })
      ).toThrowError(/BillingPort[\s\S]*export type[\s\S]*WildcardPort/);

      // Also verify minimal ValidatedBeanGraph fallback and missing resolveModuleFile safety
      const scanner = new AngularContractScanner();
      const minimalGraph: ValidatedBeanGraph = {
        beans: new Map(),
        topologicalOrder: [],
        externals: [],
        scopedExternals: new Map(),
        externalsSourceInterfaces: [],
        exposedInterfaces: [
          {
            interfaceSymbolId: 'pkg://@ext/contracts#ExtPort',
            interfaceName: 'ExtPort',
            filePath: 'pkg://@ext/contracts',
            targetBeanId: 'sym:ExtImpl',
            decoratorChainIds: [],
            asyncOnly: false
          }
        ],
        customScopes: [],
        referencedTypeImports: [],
        hasEagerAsyncLifecycle: false,
        slices: []
      };
      const parsedView = new TsAstSourceParser().parseFile(
        '/app/src/view.ts',
        "import { inject } from '@angular/core'; import { ExtPort } from '@ext/contracts'; export const p = inject(ExtPort);"
      );
      expect(
        scanner.findBarrelExportTypeViolations(minimalGraph, [parsedView], {
          resolveSymbol: () => 'pkg://@ext/contracts#ExtPort',
          getParsedFile: () => undefined
        })
      ).toEqual([]);
    });
  });

  describe('runtime GENERIC_TOKEN_ERASED sentinel guard', () => {
    it('throws actionable GENERIC_TOKEN_ERASED diagnostics across Angular inject, ContainerScopeBridge, provideTestDeployment, injectLazy, and injectLazySignal when generic type arguments were erased', async () => {
      interface Repository<EntityType> {
        find(id: string): EntityType | undefined;
      }

      const RepoSentinel = createGenericContractSentinel<Repository<unknown>>('Repository', ['T']);
      const DefaultParamSentinel = createGenericContractSentinel('KeyValueStore');
      expect(readGenericContractMetadata(RepoSentinel)).toEqual({
        contractName: 'Repository',
        typeParameters: ['T'],
        signature: 'Repository<T>'
      });
      expect(readGenericContractMetadata(DefaultParamSentinel)).toEqual({
        contractName: 'KeyValueStore',
        typeParameters: ['T'],
        signature: 'KeyValueStore<T>'
      });
      expect(readGenericContractMetadata(null)).toBeUndefined();
      expect(readGenericContractMetadata({})).toBeUndefined();
      expect(() => assertNotErasedGenericToken('plain-string-token')).not.toThrow();

      const expectedMessage = formatGenericTokenErasedMessage('Repository', ['T']);
      expect(expectedMessage).toBe(
        "[CDI:GENERIC_TOKEN_ERASED] Generic contract 'Repository<T>' reached runtime with erased type arguments ('<T>' was stripped during compilation). Register '@sateen/plugin-angular/jest' in jest.config.ts (or '@sateen/plugin-angular' builder in angular.json) so 'inject(Repository<Type>)' preserves '<Type>'."
      );

      // Direct invocation of sentinel function also throws GENERIC_TOKEN_ERASED
      expect(() => (RepoSentinel as unknown as () => unknown)()).toThrowError(expectedMessage);

      // 1. Unrewritten Angular inject(RepoSentinel) throws via providedIn: 'root' sentinel factory even without registered providers
      const bareRoot = trackInjector(
        createEnvironmentInjector([{ provide: ɵINJECTOR_SCOPE, useValue: 'root' }], createRootParentInjector())
      );
      expect(() => runInInjectionContext(bareRoot, () => inject(RepoSentinel))).toThrowError(expectedMessage);

      // 2. provideCdiScope + ContainerScopeBridge throws GENERIC_TOKEN_ERASED for both sentinel tokens and erased generic class constructors
      const wiring = buildRuntimeFixtureWiring([]);
      const cdiInjector = trackInjector(
        createEnvironmentInjector(
          [
            { provide: ɵINJECTOR_SCOPE, useValue: 'root' },
            provideCdiScope<RuntimeFixtureExternals, RuntimeFixtureOverrides, RuntimeFixtureScope>({
              createScope: extra => wiring.createScope({ apiOrigin: extra.apiOrigin ?? 'https://api.test' }),
              bindings: [
                {
                  token: ErasedGenericFixtureRepo,
                  name: 'ErasedGenericFixtureRepo',
                  scope: 'singleton',
                  erasedGenericParams: ['EntityType']
                }
              ]
            })
          ],
          createRootParentInjector()
        )
      );

      const bridge = cdiInjector.get(CDI_CONTAINER_BRIDGE);
      const lazyStringQual = runInInjectionContext(cdiInjector, () => injectLazy('UnknownQualified', 'q1'));
      const lazyObjectQual = runInInjectionContext(cdiInjector, () =>
        injectLazy('UnknownQualified', { qualifier: 'q1' })
      );
      await expect(lazyStringQual()).rejects.toThrowError(CdiDeploymentError);
      await expect(lazyObjectQual()).rejects.toThrowError(CdiDeploymentError);
      expect(() => bridge.get(RepoSentinel)).toThrowError(expectedMessage);
      await expect(bridge.getAsync(RepoSentinel)).rejects.toThrowError(expectedMessage);
      expect(() => runInInjectionContext(cdiInjector, () => injectLazy(RepoSentinel))).toThrowError(expectedMessage);
      expect(() => runInInjectionContext(cdiInjector, () => injectLazySignal(RepoSentinel))).toThrowError(
        expectedMessage
      );

      // Unrewritten inject(ErasedGenericFixtureRepo<Order>) -> inject(ErasedGenericFixtureRepo) at runtime
      const expectedClassMsg = formatGenericTokenErasedMessage('ErasedGenericFixtureRepo', ['EntityType']);
      expect(() => runInInjectionContext(cdiInjector, () => inject(ErasedGenericFixtureRepo))).toThrowError(
        expectedClassMsg
      );
      expect(() => bridge.get(ErasedGenericFixtureRepo)).toThrowError(expectedClassMsg);
      await expect(bridge.getAsync(ErasedGenericFixtureRepo)).rejects.toThrowError(expectedClassMsg);

      try {
        bridge.get(RepoSentinel);
      } catch (err) {
        expect(err).toBeInstanceOf(CdiDeploymentError);
        expect((err as CdiDeploymentError).code).toBe('GENERIC_TOKEN_ERASED');
      }

      // 3. provideTestDeployment + TestDeploymentBridgeAdapter throws GENERIC_TOKEN_ERASED when generic token reaches runtime
      await using deployment = await TestDeployment.create().addClasses(ErasedGenericFixtureRepo).boot();
      const deploymentInjector = trackInjector(
        createEnvironmentInjector(
          [{ provide: ɵINJECTOR_SCOPE, useValue: 'root' }, provideTestDeployment(deployment)],
          createRootParentInjector()
        )
      );
      const deploymentBridge = deploymentInjector.get(CDI_CONTAINER_BRIDGE);
      expect(() => deploymentBridge.get(RepoSentinel)).toThrowError(expectedMessage);
      await expect(deploymentBridge.getAsync(RepoSentinel)).rejects.toThrowError(expectedMessage);
      expect(() => runInInjectionContext(deploymentInjector, () => inject(ErasedGenericFixtureRepo))).toThrowError(
        '[CDI:GENERIC_TOKEN_ERASED]'
      );

      // Verify minimal TestDeployment double omitting optional erasedGenericTokens works cleanly
      const minimalDeployment: TestDeployment = {
        graph: deployment.graph,
        get: deployment.get,
        resolve: deployment.resolve,
        getAsync: deployment.getAsync,
        getByName: deployment.getByName,
        getByNameAsync: deployment.getByNameAsync,
        getAllByName: deployment.getAllByName,
        registerPlugin: deployment.registerPlugin,
        getPlugins: deployment.getPlugins,
        beginScope: deployment.beginScope,
        runScope: deployment.runScope,
        fireEvent: deployment.fireEvent,
        fireEventAsync: deployment.fireEventAsync,
        recordEvents: deployment.recordEvents,
        runStartupTasks: deployment.runStartupTasks,
        dispose: deployment.dispose,
        [Symbol.asyncDispose]: deployment[Symbol.asyncDispose]
      };
      const minimalDeploymentInjector = trackInjector(
        createEnvironmentInjector(
          [{ provide: ɵINJECTOR_SCOPE, useValue: 'root' }, provideTestDeployment(minimalDeployment)],
          createRootParentInjector()
        )
      );
      expect(() => minimalDeploymentInjector.get(CDI_CONTAINER_BRIDGE).get(RepoSentinel)).toThrowError(expectedMessage);
    });
  });
});
