/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import 'zone.js';
import 'zone.js/testing';
import '@angular/compiler';

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import * as ngCommonHttp from '@angular/common/http';
import * as ngCore from '@angular/core';
import { getTestBed, TestBed } from '@angular/core/testing';
import { BrowserDynamicTestingModule, platformBrowserDynamicTesting } from '@angular/platform-browser-dynamic/testing';
import * as cdiContainer from '@sateen/cdi';
import { CdiDeploymentError, type InvocationContext, type MethodInterceptor, Named, Singleton } from '@sateen/cdi';
import {
  generateContainer,
  generateSpiManifest,
  TsAstSourceParser,
  WorkspaceModuleResolver
} from '@sateen/cdi/codegen';
import { TestDeployment } from '@sateen/test-harness';
import * as esbuild from 'esbuild';
import ts from 'typescript';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  AngularComponentPointcutWeaver,
  AngularConsumerTransformer,
  type CdiAngularComponentPointcut,
  ConsumerOverlayModuleResolver,
  createAngularCdiExtension,
  createAngularPreErasureTransformer,
  createAngularTransformCatalog,
  SourceFileImportSession,
  transformAngularConsumerSource
} from '../src/codegen';
import * as cdiPluginAngular from '../src/index';
import { provideTestDeployment } from '../src/testing';

const ANGULAR_PKG_DIR = path.resolve(import.meta.dirname, '..');
const CONTAINER_PKG_DIR = path.resolve(import.meta.dirname, '../../../packages/cdi');

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' && value !== null && typeof (value as { readonly then?: unknown }).then === 'function'
  );
}

@Singleton()
class InterceptorAuditLog {
  public readonly entries: string[] = [];

  public record(entry: string): void {
    this.entries.push(entry);
  }
}

@Singleton()
class OuterComponentAuditInterceptor
  implements MethodInterceptor<{ readonly tag?: string; readonly 'x-flag'?: number } | null>
{
  public constructor(private readonly log: InterceptorAuditLog) {}

  public intercept(context: InvocationContext<{ readonly tag?: string; readonly 'x-flag'?: number } | null>): unknown {
    const tagLabel = context.options?.tag ?? 'untagged';
    this.log.record(
      `outer:before:${context.className}.${context.methodName}:${tagLabel}:${JSON.stringify(context.args)}`
    );
    if (context.methodName === 'submitOrder' && typeof context.args[0] === 'number') {
      context.args[0] = (context.args[0] as number) + 10;
    }
    const result = context.proceed();
    if (isPromiseLike(result)) {
      return result.then(resolved => {
        this.log.record(`outer:after:${context.methodName}:${String(resolved)}`);
        return resolved;
      });
    }
    this.log.record(`outer:after:${context.methodName}:${String(result)}`);
    return result;
  }
}

@Singleton()
@Named('inner-metric')
class InnerQualifiedComponentInterceptor implements MethodInterceptor<readonly (string | number | boolean)[]> {
  public constructor(private readonly log: InterceptorAuditLog) {}

  public intercept(context: InvocationContext<readonly (string | number | boolean)[]>): unknown {
    this.log.record(`inner:${context.methodName}:${JSON.stringify(context.options)}`);
    const value = context.proceed();
    return typeof value === 'string' ? `[wrapped:${value}]` : value;
  }
}

@Singleton()
class ConstructOnlyNoopInterceptor implements MethodInterceptor<void> {
  public aroundConstruct(): unknown {
    return undefined;
  }
}

describe('Pre-erasure Angular consumer AST transform and @Component pointcuts', () => {
  const tempDirs: string[] = [];

  beforeAll(() => {
    if (typeof globalThis.document === 'undefined') {
      type JsdomModule = {
        readonly JSDOM: new (
          html: string,
          options: { readonly url: string }
        ) => { readonly window: Record<string, unknown> };
      };
      const { JSDOM } = createRequire(import.meta.url)('jsdom') as JsdomModule;
      const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
      Object.assign(globalThis, {
        window: dom.window,
        document: dom.window.document,
        Node: dom.window.Node,
        Element: dom.window.Element,
        HTMLElement: dom.window.HTMLElement,
        Comment: dom.window.Comment,
        Text: dom.window.Text,
        Event: dom.window.Event,
        CustomEvent: dom.window.CustomEvent,
        KeyboardEvent: dom.window.KeyboardEvent,
        MouseEvent: dom.window.MouseEvent,
        MutationObserver: dom.window.MutationObserver
      });
    }
    const testBed = getTestBed();
    if (!testBed.platform) {
      testBed.initTestEnvironment(BrowserDynamicTestingModule, platformBrowserDynamicTesting());
    }
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function createTempWorkspace(prefix = 'sateen-ng-transform-'): string {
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

  function evaluateCommonJsModule(
    jsCode: string,
    filePath: string,
    moduleTable: Readonly<Record<string, Record<string, unknown>>>
  ): Record<string, unknown> {
    const exportsObj: Record<string, unknown> = {};
    const moduleObj: { exports: Record<string, unknown> } = { exports: exportsObj };
    const customRequire = (specifier: string): unknown => {
      if (specifier in moduleTable) {
        return moduleTable[specifier];
      }
      throw new Error(`Unexpected runtime require('${specifier}') from '${filePath}'.`);
    };
    const runner = new Function('exports', 'require', 'module', '__filename', '__dirname', jsCode) as (
      exp: Record<string, unknown>,
      req: (id: string) => unknown,
      mod: { exports: Record<string, unknown> },
      fname: string,
      dname: string
    ) => void;
    runner(exportsObj, customRequire, moduleObj, filePath, path.dirname(filePath));
    return moduleObj.exports;
  }

  function transpileForAngularJit(
    tsCode: string,
    filePath: string,
    beforeTransformers: readonly ts.TransformerFactory<ts.SourceFile>[] = []
  ): string {
    const transpiled = ts.transpileModule(tsCode, {
      fileName: filePath,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        experimentalDecorators: true,
        emitDecoratorMetadata: false,
        verbatimModuleSyntax: false
      },
      transformers: beforeTransformers.length > 0 ? { before: [...beforeTransformers] } : undefined
    });
    return transpiled.outputText;
  }

  describe('call-site rewriting and synthetic value-import stripping', () => {
    it('rewrites pure-interface and multi-specialization generic inject, injectLazy, and injectLazySignal calls and executes compiled components in TestBed against zero-runtime domain modules', async () => {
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

        export interface UnboundOptionalGateway {
          ping(): string;
        }

        export function formatReceipt(code: string): string {
          return \`receipt:\${code}\`;
        }
      `
      );
      fs.writeFileSync(
        path.join(domainApiDir, 'src/data.ts'),
        `
        export interface Repository<EntityType> {
          kind(): string;
          findById(id: string): EntityType | undefined;
        }

        export interface DocumentExporter<EntityType> {
          exportSummary(items: readonly EntityType[]): string;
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

      const appDir = createTempWorkspace('sateen-ng-app-');
      setupWorkspaceNodeModules(appDir, { '@acme/domain-api': domainApiDir });
      fs.writeFileSync(
        path.join(appDir, 'package.json'),
        JSON.stringify(
          {
            name: 'ng-transform-consumer-app',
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
              noUnusedLocals: true,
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

      fs.mkdirSync(path.join(appDir, 'src/app'), { recursive: true });
      fs.writeFileSync(
        path.join(appDir, 'src/app/tokens.ts'),
        `
        import { InjectionToken } from '@angular/core';

        export const APP_TITLE_TOKEN = new InjectionToken<string>('APP_TITLE_TOKEN', {
          providedIn: 'root',
          factory: () => 'CommercePortal'
        });
      `
      );
      fs.writeFileSync(
        path.join(appDir, 'src/app/domain-beans.ts'),
        `
        import type { PaymentGateway } from '@acme/domain-api/billing';
        import type { DocumentExporter, Repository } from '@acme/domain-api/data';
        import type { Invoice, Order } from '@acme/domain-api/models';
        import { Dependent, Lazy, Named, Primary, Qualifier, Singleton } from '@sateen/cdi';

        @Singleton()
        export class ConcreteAuditService {
          public tag(): string {
            return 'concrete-audit';
          }
        }

        @Singleton()
        @Primary()
        export class StripePaymentGateway implements PaymentGateway {
          public charge(planId: string): string {
            return \`stripe:\${planId}\`;
          }
        }

        @Singleton()
        @Named('sandbox')
        export class SandboxPaymentGateway implements PaymentGateway {
          public charge(planId: string): string {
            return \`sandbox:\${planId}\`;
          }
        }

        @Singleton()
        @Qualifier({ region: 'eu', tier: 1 })
        export class EuTierOneGateway implements PaymentGateway {
          public charge(planId: string): string {
            return \`eu-t1:\${planId}\`;
          }
        }

        @Singleton()
        export class OrderRepository implements Repository<Order> {
          public kind(): string {
            return 'order-repo';
          }

          public findById(id: string): Order | undefined {
            return { id, sku: 'SKU-ALPHA' };
          }
        }

        @Singleton()
        export class InvoiceRepository implements Repository<Invoice> {
          public kind(): string {
            return 'invoice-repo';
          }

          public findById(id: string): Invoice | undefined {
            return { id, currency: 'EUR' };
          }
        }

        @Singleton()
        @Named('replica')
        export class ReplicaOrderRepository implements Repository<Order> {
          public kind(): string {
            return 'replica-order-repo';
          }

          public findById(id: string): Order | undefined {
            return { id, sku: 'SKU-REPLICA' };
          }
        }

        @Singleton()
        export class GenericMemoryBuffer<ItemType> {
          public describe(item: ItemType): string {
            return JSON.stringify(item);
          }
        }

        @Lazy()
        @Dependent()
        export class LazyOrderDocumentExporter implements DocumentExporter<Order> {
          public exportSummary(items: readonly Order[]): string {
            return \`orders:\${items.map(o => o.sku).join(',')}\`;
          }
        }

        @Lazy()
        @Dependent()
        @Named('fast')
        export class FastOrderDocumentExporter implements DocumentExporter<Order> {
          public exportSummary(items: readonly Order[]): string {
            return \`fast-orders:\${items.length}\`;
          }
        }

        @Lazy()
        @Dependent()
        export class LazyInvoiceDocumentExporter implements DocumentExporter<Invoice> {
          public exportSummary(items: readonly Invoice[]): string {
            return \`invoices:\${items.map(i => i.currency).join(',')}\`;
          }
        }
      `
      );

      const componentPath = path.join(appDir, 'src/app/checkout.component.ts');
      const rawComponentSource = `
        import { HttpClient } from '@angular/common/http';
        import { Component, ElementRef, inject } from '@angular/core';
        import { formatReceipt, PaymentGateway, UnboundOptionalGateway } from '@acme/domain-api/billing';
        import { DocumentExporter, Repository } from '@acme/domain-api/data';
        import type { Invoice, Order } from '@acme/domain-api/models';
        import type { Named, Qualified } from '@sateen/cdi';
        import { injectLazy, injectLazySignal } from '@sateen/plugin-angular';
        import { ConcreteAuditService, GenericMemoryBuffer } from './domain-beans';
        import { APP_TITLE_TOKEN } from './tokens';

        @Component({
          standalone: true,
          selector: 'app-checkout-view',
          template: '<div class="summary">{{ summaryText() }}|{{ signalInvoiceExporter()?.exportSummary(sampleInvoices) ?? "pending" }}</div>'
        })
        export class CheckoutViewComponent {
          public readonly sampleInvoices: readonly Invoice[] = [{ id: 'inv-1', currency: 'USD' }];
          public readonly http = inject(HttpClient, { optional: true });
          public readonly hostEl = inject(ElementRef<HTMLElement>);
          public readonly concreteAudit = inject(ConcreteAuditService);
          public readonly title = inject(APP_TITLE_TOKEN);
          public readonly primaryGateway = inject(PaymentGateway);
          public readonly sandboxGateway = inject(PaymentGateway, { qualifier: 'sandbox' });
          public readonly euGateway = inject<Qualified<PaymentGateway, { readonly region: 'eu'; readonly tier: 1 }>>();
          public readonly namedSandbox = inject<Named<PaymentGateway, 'sandbox'>>();
          public readonly missingOptional = inject(UnboundOptionalGateway, { optional: true });
          public readonly selfOptionalOrders = inject<Repository<Order>>({ optional: true, self: true });
          public readonly orderRepo = inject(Repository<Order>);
          public readonly replicaOrderRepo = inject(Repository<Order>, { qualifier: 'replica' });
          public readonly invoiceRepo = inject(Repository<Invoice>);
          public readonly typeArgInvoiceRepo = inject<Repository<Invoice>>();
          public readonly orderBuffer = inject(GenericMemoryBuffer<Order>);
          public readonly lazyOrderExporter = injectLazy(DocumentExporter<Order>);
          public readonly lazyFastOrderExporter = injectLazy<DocumentExporter<Order>>('fast');
          public readonly signalInvoiceExporter = injectLazySignal(DocumentExporter<Invoice>, { immediate: true });

          public summaryText(): string {
            return [
              this.title,
              this.concreteAudit.tag(),
              formatReceipt(this.primaryGateway.charge('pro')),
              this.sandboxGateway.charge('pro'),
              this.euGateway.charge('pro'),
              this.namedSandbox.charge('basic'),
              String(this.missingOptional),
              String(this.selfOptionalOrders),
              this.orderRepo.kind(),
              this.replicaOrderRepo.kind(),
              this.invoiceRepo.kind(),
              this.typeArgInvoiceRepo.kind(),
              this.orderBuffer.describe({ id: 'o1', sku: 'SKU-BETA' })
            ].join('|');
          }
        }
      `;
      fs.writeFileSync(componentPath, rawComponentSource);

      generateContainer({
        rootDir: appDir,
        output: 'src/cdi-container.gen.ts',
        extensions: [createAngularCdiExtension()]
      });

      const catalog = createAngularTransformCatalog({ rootDir: appDir });
      const transformed = transformAngularConsumerSource(rawComponentSource, {
        filePath: componentPath,
        catalog
      });

      expect(transformed.changed).toBe(true);
      // Standard Angular and concrete non-generic tokens stay untouched
      expect(transformed.code).toContain('inject(HttpClient, { optional: true })');
      expect(transformed.code).toContain('inject(ElementRef<HTMLElement>)');
      expect(transformed.code).toContain('inject(ConcreteAuditService)');
      expect(transformed.code).toContain('inject(APP_TITLE_TOKEN)');

      // Pure-interface and generic calls are rewritten to CDI_CONTAINER_BRIDGE lookups
      expect(transformed.code).toContain('CDI_CONTAINER_BRIDGE');
      expect(transformed.code).toContain('.getByName<PaymentGateway>("PaymentGateway")');
      expect(transformed.code).toContain('.getByName<Repository<Order>>("Repository<Order>")');
      expect(transformed.code).toContain('.getByName<Repository<Invoice>>("Repository<Invoice>")');
      expect(transformed.code).toContain('.getByName<GenericMemoryBuffer<Order>>("GenericMemoryBuffer<Order>")');

      // Synthetic value imports are converted to type-only while preserving real runtime imports (formatReceipt, ConcreteAuditService)
      expect(transformed.code).toMatch(
        /import\s*\{\s*formatReceipt,\s*type\s+PaymentGateway,\s*type\s+UnboundOptionalGateway\s*\}\s*from\s*["']@acme\/domain-api\/billing["']/
      );
      expect(transformed.code).toMatch(
        /import\s+type\s*\{\s*DocumentExporter,\s*Repository\s*\}\s*from\s*["']@acme\/domain-api\/data["']/
      );
      expect(transformed.code).not.toMatch(/\binjectLazy\b/);
      expect(transformed.code).not.toContain('@sateen/cdi');

      // Write transformed component to disk and verify strict tsc with verbatimModuleSyntax + noUnusedLocals passes with 0 diagnostics on the transformed component!
      fs.writeFileSync(componentPath, transformed.code);
      const parsedTsConfig = ts.readConfigFile(path.join(appDir, 'tsconfig.json'), ts.sys.readFile);
      const cfg = ts.parseJsonConfigFileContent(parsedTsConfig.config, ts.sys, appDir);
      const program = ts.createProgram(cfg.fileNames, cfg.options);
      const compDiagnostics = ts.getPreEmitDiagnostics(program).filter(d => d.file?.fileName === componentPath);
      expect(compDiagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);

      // Verify esbuild bundles transformed component cleanly when @acme/domain-api/data.js has ZERO runtime exports!
      const bundleResult = await esbuild.build({
        stdin: {
          contents: transformed.code,
          resolveDir: path.dirname(componentPath),
          sourcefile: componentPath,
          loader: 'ts'
        },
        bundle: true,
        write: false,
        format: 'esm',
        external: ['@angular/*', '@sateen/*', './domain-beans', './tokens'],
        plugins: [
          {
            name: 'pure-domain-js-stub',
            setup(build) {
              build.onResolve({ filter: /^@acme\/domain-api\// }, args => ({
                path: args.path,
                namespace: 'pure-domain'
              }));
              build.onLoad({ filter: /.*/, namespace: 'pure-domain' }, args => {
                if (args.path === '@acme/domain-api/billing') {
                  return {
                    contents: 'export function formatReceipt(code) { return "receipt:" + code; }',
                    loader: 'js'
                  };
                }
                return { contents: 'export {};', loader: 'js' };
              });
            }
          }
        ]
      });
      expect(bundleResult.outputFiles.length).toBe(1);

      // Compile generated container, generated Angular bridge, beans, tokens, and transformed component and execute inside real Angular TestBed!
      const tokensJs = transpileForAngularJit(
        fs.readFileSync(path.join(appDir, 'src/app/tokens.ts'), 'utf8'),
        path.join(appDir, 'src/app/tokens.ts')
      );
      const beansJs = transpileForAngularJit(
        fs.readFileSync(path.join(appDir, 'src/app/domain-beans.ts'), 'utf8'),
        path.join(appDir, 'src/app/domain-beans.ts')
      );
      const genJs = transpileForAngularJit(
        fs.readFileSync(path.join(appDir, 'src/cdi-container.gen.ts'), 'utf8'),
        path.join(appDir, 'src/cdi-container.gen.ts')
      );
      const ngGenJs = transpileForAngularJit(
        fs.readFileSync(path.join(appDir, 'src/cdi-container.ng.gen.ts'), 'utf8'),
        path.join(appDir, 'src/cdi-container.ng.gen.ts')
      );

      // Also verify createAngularPreErasureTransformer directly in ts.transpileModule on the original unrewritten source!
      const compJsFromAstTransformer = transpileForAngularJit(rawComponentSource, componentPath, [
        createAngularPreErasureTransformer({ catalog })
      ]);

      const baseModuleTable: Record<string, Record<string, unknown>> = {
        '@angular/core': ngCore as unknown as Record<string, unknown>,
        '@angular/common/http': ngCommonHttp as unknown as Record<string, unknown>,
        '@sateen/cdi': cdiContainer as unknown as Record<string, unknown>,
        '@sateen/plugin-angular': cdiPluginAngular as unknown as Record<string, unknown>,
        // Pure-interface modules have ZERO PaymentGateway / Repository / DocumentExporter JS exports!
        '@acme/domain-api/billing': {
          formatReceipt: (code: string) => `receipt:${code}`
        },
        '@acme/domain-api/data': {}
      };

      const tokensExports = evaluateCommonJsModule(tokensJs, path.join(appDir, 'src/app/tokens.ts'), baseModuleTable);
      const beansExports = evaluateCommonJsModule(
        beansJs,
        path.join(appDir, 'src/app/domain-beans.ts'),
        baseModuleTable
      );
      const genExports = evaluateCommonJsModule(genJs, path.join(appDir, 'src/cdi-container.gen.ts'), {
        ...baseModuleTable,
        './app/domain-beans': beansExports
      });
      const ngGenExports = evaluateCommonJsModule(ngGenJs, path.join(appDir, 'src/cdi-container.ng.gen.ts'), {
        ...baseModuleTable,
        './cdi-container.gen': genExports,
        './app/domain-beans': beansExports
      });
      const compExports = evaluateCommonJsModule(compJsFromAstTransformer, componentPath, {
        ...baseModuleTable,
        './domain-beans': beansExports,
        './tokens': tokensExports
      });

      const provideAppCdi = ngGenExports.provideAppCdi as () => ngCore.EnvironmentProviders;
      const CheckoutViewComponent = compExports.CheckoutViewComponent as ngCore.Type<{
        readonly hostEl: ngCore.ElementRef<HTMLElement>;
        readonly orderRepo: { findById(id: string): { readonly sku: string } | undefined };
        readonly invoiceRepo: { findById(id: string): { readonly currency: string } | undefined };
        readonly lazyOrderExporter: () => Promise<{
          exportSummary(items: readonly { readonly id: string; readonly sku: string }[]): string;
        }>;
        readonly lazyFastOrderExporter: () => Promise<{
          exportSummary(items: readonly { readonly id: string; readonly sku: string }[]): string;
        }>;
      }>;

      TestBed.configureTestingModule({
        imports: [CheckoutViewComponent],
        providers: [provideAppCdi()]
      });

      const fixture = TestBed.createComponent(CheckoutViewComponent);
      fixture.detectChanges();
      await new Promise<void>(resolve => setTimeout(resolve, 20));
      fixture.detectChanges();

      const rendered = fixture.nativeElement.querySelector('.summary')?.textContent;
      expect(rendered).toBe(
        'CommercePortal|concrete-audit|receipt:stripe:pro|sandbox:pro|eu-t1:pro|sandbox:basic|null|null|order-repo|replica-order-repo|invoice-repo|invoice-repo|{"id":"o1","sku":"SKU-BETA"}|invoices:USD'
      );
      expect(fixture.componentInstance.hostEl.nativeElement.tagName.toLowerCase()).toBe('div');
      expect(fixture.componentInstance.orderRepo.findById('o1')?.sku).toBe('SKU-ALPHA');
      expect(fixture.componentInstance.invoiceRepo.findById('i1')?.currency).toBe('EUR');

      // Invoke injectLazy thunks OUTSIDE Angular's injection context to prove bridge capture occurred eagerly!
      const exportedOrders = await fixture.componentInstance.lazyOrderExporter();
      expect(exportedOrders.exportSummary([{ id: '1', sku: 'SKU-GAMMA' }])).toBe('orders:SKU-GAMMA');
      const fastOrders = await fixture.componentInstance.lazyFastOrderExporter();
      expect(fastOrders.exportSummary([{ id: '1', sku: 'SKU-DELTA' }])).toBe('fast-orders:1');

      // Verify optional: true rethrows non-MISSING_BINDING errors (such as synchronous injection of a @Lazy()-only contract)
      const brokenLazySyncSource = `
        import { inject } from '@angular/core';
        import { DocumentExporter } from '@acme/domain-api/data';
        import type { Order } from '@acme/domain-api/models';

        export function resolveBrokenOptionalLazy(): unknown {
          return inject(DocumentExporter<Order>, { optional: true });
        }
      `;
      const brokenJs = transpileForAngularJit(brokenLazySyncSource, path.join(appDir, 'src/app/broken-lazy.ts'), [
        createAngularPreErasureTransformer({ catalog })
      ]);
      const brokenExports = evaluateCommonJsModule(
        brokenJs,
        path.join(appDir, 'src/app/broken-lazy.ts'),
        baseModuleTable
      );
      const resolveBrokenOptionalLazy = brokenExports.resolveBrokenOptionalLazy as () => unknown;
      expect(() => TestBed.runInInjectionContext(() => resolveBrokenOptionalLazy())).toThrowError(CdiDeploymentError);

      // Verify optional: true ALSO returns null when CDI_CONTAINER_BRIDGE is completely absent from the Injector!
      TestBed.resetTestingModule();
      TestBed.configureTestingModule({});
      expect(TestBed.runInInjectionContext(() => resolveBrokenOptionalLazy())).toBeNull();
    }, 20_000);

    it('supports aliased and namespace imports, TypeChecker-backed ts.Program classification, identifier collision safety, and catalog refresh', () => {
      const appDir = createTempWorkspace('sateen-ng-alias-ns-');
      setupWorkspaceNodeModules(appDir);
      fs.mkdirSync(path.join(appDir, 'src'), { recursive: true });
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
      fs.writeFileSync(
        path.join(appDir, 'src/contracts.ts'),
        `
        import { defineContract } from '@sateen/cdi';

        export interface PureQuotePort {
          quote(symbol: string): number;
        }

        export interface GenericStore<ItemType> {
          all(): readonly ItemType[];
        }

        export interface CompanionPort {
          ping(): string;
        }
        export const CompanionPort = defineContract<CompanionPort>('CompanionPort');
      `
      );
      fs.writeFileSync(
        path.join(appDir, 'src/augmentations.d.ts'),
        `
        import type { CdiContract } from '@sateen/cdi';
        import type { GenericStore as GenericStoreContract, PureQuotePort as PureQuotePortContract } from './contracts';

        declare module './contracts' {
          export const PureQuotePort: CdiContract<PureQuotePortContract>;
          export const GenericStore: abstract new <ItemType>(...args: never) => GenericStoreContract<ItemType>;
        }
      `
      );
      const nsConsumerPath = path.join(appDir, 'src/ns-consumer.ts');
      const nsConsumerSource = `
        import * as ngCore from '@angular/core';
        import * as cdiNg from '@sateen/plugin-angular';
        import * as contractsNs from './contracts';
        import { CompanionPort } from './contracts';

        export function readNamespaceServices(dynamicQualifier: string) {
          const CDI_CONTAINER_BRIDGE = 'local-shadow';
          void CDI_CONTAINER_BRIDGE;
          const plainCompanion = ngCore.inject(CompanionPort);
          const qualifiedCompanion = ngCore.inject(CompanionPort, { qualifier: dynamicQualifier });
          const quote = ngCore.inject(contractsNs.PureQuotePort);
          const store = cdiNg.injectLazy(contractsNs.GenericStore<string>, dynamicQualifier);
          const sig = cdiNg.injectLazySignal(contractsNs.GenericStore<number>, { qualifier: 'metrics' });
          return { plainCompanion, qualifiedCompanion, quote, store, sig };
        }
      `;
      fs.writeFileSync(nsConsumerPath, nsConsumerSource);

      const parsedCfg = ts.parseJsonConfigFileContent(
        ts.readConfigFile(path.join(appDir, 'tsconfig.json'), ts.sys.readFile).config,
        ts.sys,
        appDir
      );
      const program = ts.createProgram(parsedCfg.fileNames, parsedCfg.options);

      // Classify purely via TypeChecker program (without rootDir or explicit contracts!)
      const rewrittenViaProgram = transformAngularConsumerSource(nsConsumerSource, {
        filePath: nsConsumerPath,
        program
      });
      expect(rewrittenViaProgram.changed).toBe(true);
      expect(rewrittenViaProgram.code).toContain('ngCore.inject(CompanionPort)');
      expect(rewrittenViaProgram.code).toContain('cdiNg.CDI_CONTAINER_BRIDGE');
      expect(rewrittenViaProgram.code).toContain('"PureQuotePort"');
      expect(rewrittenViaProgram.code).toContain('"GenericStore<string>"');
      expect(rewrittenViaProgram.code).toContain('"GenericStore<number>"');
      expect(rewrittenViaProgram.code).toMatch(/import\s+type\s+\*\s+as\s+contractsNs\s+from\s+["']\.\/contracts["']/);

      // Test local collision safety when neither namespace nor existing CDI_CONTAINER_BRIDGE / inject import is present
      const collisionSource = `
        import { injectLazy as lazyLoad } from '@sateen/plugin-angular';

        export interface InlineContract {
          run(): string;
        }

        const inject = 'occupied-inject';
        const CDI_CONTAINER_BRIDGE = 'occupied-bridge';

        export function useInline() {
          void inject;
          void CDI_CONTAINER_BRIDGE;
          return lazyLoad<InlineContract>();
        }
      `;
      const collisionResult = transformAngularConsumerSource(collisionSource, {
        filePath: path.join(appDir, 'src/collision.ts')
      });
      expect(collisionResult.changed).toBe(true);
      expect(collisionResult.code).toMatch(/inject\s+as\s+inject_\d+/);
      expect(collisionResult.code).toMatch(/CDI_CONTAINER_BRIDGE\s+as\s+CDI_CONTAINER_BRIDGE_\d+/);

      // Test untouched file returns exact original source string and SourceFile reference
      const untouchedSource =
        "import { Injectable } from '@angular/core';\n@Injectable()\nexport class PlainNgService {}\n";
      const transformer = new AngularConsumerTransformer({ rootDir: appDir });
      const untouchedResult = transformer.transformSource(untouchedSource, {
        filePath: path.join(appDir, 'src/plain.service.ts')
      });
      expect(untouchedResult.changed).toBe(false);
      expect(untouchedResult.code).toBe(untouchedSource);

      const rawSf = ts.createSourceFile('plain.ts', untouchedSource, ts.ScriptTarget.ES2022, true);
      const sfTransformResult = ts.transform(rawSf, [transformer.createTransformerFactory()]);
      expect(sfTransformResult.transformed[0]).toBe(rawSf);
      sfTransformResult.dispose();

      // Test catalog refreshFile (in-memory overlay + on-disk write + deletion eviction) and invalidate()
      const newContractPath = path.join(appDir, 'src/live-added.ts');
      transformer.catalog.refreshFile(newContractPath, {
        sourceText: 'export interface LiveAddedPort { check(): boolean; }'
      });
      const liveConsumer = `
        import { inject as ngInject } from '@angular/core';
        import { LiveAddedPort } from './live-added';
        export const port = ngInject(LiveAddedPort);
      `;
      const liveRewritten = transformer.transformSource(liveConsumer, {
        filePath: path.join(appDir, 'src/live-consumer.ts')
      });
      expect(liveRewritten.changed).toBe(true);
      expect(liveRewritten.code).toContain('"LiveAddedPort"');

      fs.writeFileSync(newContractPath, 'export interface LiveAddedPort { check(): boolean; }');
      transformer.catalog.refreshFile(newContractPath);
      fs.unlinkSync(newContractPath);
      transformer.catalog.refreshFile(newContractPath);
      transformer.catalog.invalidate();
    });

    it('handles explicit contracts and genericBeans, in-memory catalog overlays, type aliases, union optionality, lexical generic type parameters, and import specifier hygiene', () => {
      const parser = new TsAstSourceParser();

      // Declaration files pass through untouched
      const dtsSf = ts.createSourceFile('ambient.d.ts', 'export interface OrderPort {}', ts.ScriptTarget.ES2022, true);
      const dtsRes = ts.transform(dtsSf, [createAngularPreErasureTransformer()]);
      expect(dtsRes.transformed[0]).toBe(dtsSf);
      dtsRes.dispose();

      // Default virtual filePath when filePath is omitted + explicit contracts and genericBeans
      const memoryCatalog = createAngularTransformCatalog({
        contracts: ['ExternalPaymentGateway'],
        genericBeans: ['ExternalEntityStore']
      });
      const defaultPathResult = transformAngularConsumerSource(
        `
        import './bootstrap-side-effect';
        import DefaultConfig from './default-config';
        import { inject } from '@angular/core';
        import { defineContract } from '@sateen/cdi';
        import type * as cdiNs from '@sateen/cdi';
        import type { Named, Order } from './models-and-brands';
        import { CDI_CONTAINER_BRIDGE, injectLazySignal } from '@sateen/plugin-angular';
        import { ExternalPaymentGateway, ExternalEntityStore, UnrelatedAngularService } from '@acme/external';
        import * as modelsNs from './models-ns';

        declare const AMBIENT_BUILD_ID: string;
        declare class AmbientDiagnostics {}

        export interface LocalPurePort {
          ping(): string;
        }

        export interface LocalCompanionPort {
          check(): boolean;
        }
        export const LocalCompanionPort = defineContract<LocalCompanionPort>('LocalCompanionPort');

        export class LocalGenericBox<ItemType> {
          public constructor(public readonly value?: ItemType) {}
        }

        export class ConsumerEdgeCasesService {
          plainField = DefaultConfig;
          public readonly existingBridge = CDI_CONTAINER_BRIDGE;
          public readonly extGateway = inject(ExternalPaymentGateway, { self: true });
          public readonly explicitTypedVal = inject<ExternalPaymentGateway>(ExternalPaymentGateway, { qualifier: 'eu' });
          public readonly extStore = inject(ExternalEntityStore<readonly string[]>);
          public readonly localPure = inject(LocalPurePort);
          public readonly localCompanionPlain = inject(LocalCompanionPort);
          public readonly localCompanionQual = inject(LocalCompanionPort, { qualifier: 'backup' });
          public readonly localGeneric = inject(LocalGenericBox<Order>);
          public readonly untouchedNg = inject(UnrelatedAngularService);
          public readonly qualifiedUnknown = inject(UnrelatedAngularService, { qualifier: 'custom' });
          public readonly nullableType = inject<ExternalPaymentGateway | null>();
          public readonly undefUnionType = inject<ExternalPaymentGateway | undefined>();
          public readonly nonNullishUnion = inject<string | number>();
          public readonly nsBrandLookup = inject<cdiNs.Named<ExternalPaymentGateway, 'sandbox'>>();
          public readonly nsModelRef = inject<modelsNs.Invoice>({ qualifier: 'v2' });
          public readonly signalTypeQual = injectLazySignal<Named<ExternalPaymentGateway, 'fast'>>();
          public readonly signalEmptyOpts = injectLazySignal(ExternalPaymentGateway, {});
        }

        export function skippedGenericParam<EntityType>() {
          return inject<ExternalEntityStore<EntityType>>();
        }

        export const concreteInsideGenericScope = <UnusedType>() => {
          return inject(LocalGenericBox<readonly [string, number]>);
        };
      `,
        { catalog: memoryCatalog }
      );
      expect(defaultPathResult.changed).toBe(true);
      expect(defaultPathResult.code).toContain('inject(LocalCompanionPort)');
      expect(defaultPathResult.code).toContain('inject(UnrelatedAngularService)');
      expect(defaultPathResult.code).toContain('inject<ExternalEntityStore<EntityType>>()');
      expect(defaultPathResult.code).toContain(
        'inject(CDI_CONTAINER_BRIDGE, { self: true }).getByName<ExternalPaymentGateway>("ExternalPaymentGateway")'
      );
      expect(defaultPathResult.code).toContain('"LocalGenericBox<Order>"');
      expect(defaultPathResult.code).toContain('"LocalGenericBox<readonly [string, number]>"');
      expect(defaultPathResult.code).toContain(
        'injectLazySignal<ExternalPaymentGateway>("ExternalPaymentGateway", { qualifier: "fast" })'
      );
      expect(defaultPathResult.code).toContain('injectLazySignal<ExternalPaymentGateway>("ExternalPaymentGateway")');
      expect(defaultPathResult.code).toMatch(/import\s+type\s*\{\s*Order\s*\}\s*from\s*["']\.\/models-and-brands["']/);

      // Verify isSyntheticPureInterfaceSymbol on local pure, local companion, and explicit contracts
      const localCheckParsed = parser.parseFile(
        '/virtual/local-check.ts',
        `
        import { defineContract } from '@sateen/cdi';
        import { ExternalPaymentGateway } from '@acme/external';
        export interface PureLocal {}
        export interface CompanionLocal {}
        export const CompanionLocal = defineContract<CompanionLocal>('CompanionLocal');
      `
      );
      expect(
        memoryCatalog.isSyntheticPureInterfaceSymbol('PureLocal', {
          fromFilePath: '/virtual/local-check.ts',
          parsedFile: localCheckParsed
        })
      ).toBe(true);
      expect(
        memoryCatalog.isSyntheticPureInterfaceSymbol('CompanionLocal', {
          fromFilePath: '/virtual/local-check.ts',
          parsedFile: localCheckParsed
        })
      ).toBe(false);
      expect(
        memoryCatalog.isSyntheticPureInterfaceSymbol('ExternalPaymentGateway', {
          fromFilePath: '/virtual/local-check.ts',
          parsedFile: localCheckParsed
        })
      ).toBe(true);

      // In-memory refreshFile overlay (without rootDir) + ConsumerOverlayModuleResolver direct coverage
      memoryCatalog.refreshFile('/virtual/src/overlay-ports.ts', {
        sourceText: 'export interface OverlayInvoicePort { issue(): string; }'
      });
      const overlayConsumerParsed = parser.parseFile(
        '/virtual/src/overlay-consumer.ts',
        `
        import { inject } from '@angular/core';
        import { OverlayInvoicePort, SubNamespace } from './overlay-ports';
        export const a = inject(OverlayInvoicePort);
        export const b = inject(SubNamespace.NestedPort, { qualifier: 'nested' });
      `
      );
      const overlayMap = new Map([
        [
          '/virtual/src/overlay-ports.ts',
          parser.parseFile('/virtual/src/overlay-ports.ts', 'export interface OverlayInvoicePort {}')
        ]
      ]);
      const overlayResolver = new ConsumerOverlayModuleResolver(overlayConsumerParsed, { memoryOverlays: overlayMap });
      expect(overlayResolver.getParsedFile('/virtual/src/overlay-consumer.ts')).toBe(overlayConsumerParsed);
      expect(overlayResolver.getParsedFile('/virtual/src/overlay-ports.ts')).toBeDefined();
      expect(overlayResolver.getParsedFile('/virtual/src/missing.ts')).toBeUndefined();
      expect(
        new ConsumerOverlayModuleResolver(overlayConsumerParsed).getParsedFile('/virtual/src/missing.ts')
      ).toBeUndefined();
      expect(overlayResolver.resolveSymbol('/virtual/src/overlay-consumer.ts', 'SubNamespace.NestedPort')).toBe(
        './overlay-ports#SubNamespace.NestedPort'
      );

      const overlayRewritten = transformAngularConsumerSource(
        `
        import { inject } from '@angular/core';
        import { OverlayInvoicePort } from './overlay-ports';
        export const port = inject(OverlayInvoicePort);
      `,
        { filePath: '/virtual/src/overlay-consumer.ts', catalog: memoryCatalog }
      );
      expect(overlayRewritten.changed).toBe(true);
      expect(overlayRewritten.code).toContain('"OverlayInvoicePort"');

      memoryCatalog.refreshFile('/virtual/src/overlay-ports.ts');

      // CommonJS collision binding destructuring (`const { CDI_CONTAINER_BRIDGE: CDI_CONTAINER_BRIDGE_1 } = __cdiMod`)
      const cjsCollisionJs = transpileForAngularJit(
        `
        import { inject } from '@angular/core';
        import { ExternalPaymentGateway } from '@acme/external';
        const CDI_CONTAINER_BRIDGE = 'shadowed';
        void CDI_CONTAINER_BRIDGE;
        export const gw = inject(ExternalPaymentGateway);
      `,
        '/virtual/src/cjs-collision.ts',
        [createAngularPreErasureTransformer({ catalog: memoryCatalog })]
      );
      expect(cjsCollisionJs).toContain('CDI_CONTAINER_BRIDGE: CDI_CONTAINER_BRIDGE_1');

      // Workspace-backed type alias resolution + namespace resolution + concrete bean qualifier
      const wsDir = createTempWorkspace('sateen-ng-typealias-');
      fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(wsDir, 'src/ports.ts'),
        `
        import { defineContract, Singleton } from '@sateen/cdi';
        export interface Order { readonly id: string; }
        export interface Repository<ItemType> { find(id: string): ItemType; }
        export interface TokenizedPort { run(): void; }
        export const TokenizedPort = defineContract<TokenizedPort>('TokenizedPort');
        @Singleton()
        export class ConcreteWorkerBean {}
      `
      );
      const wsCatalog = createAngularTransformCatalog({ rootDir: wsDir });
      const wsResolver = new WorkspaceModuleResolver(wsDir, parser, undefined, [path.join(wsDir, 'src')]);
      const portsParsed = parser.parseFile(
        path.join(wsDir, 'src/ports.ts'),
        fs.readFileSync(path.join(wsDir, 'src/ports.ts'), 'utf8')
      );
      wsResolver.registerParsedFile(portsParsed);
      const backedOverlayResolver = new ConsumerOverlayModuleResolver(overlayConsumerParsed, {
        backingResolver: wsResolver
      });
      expect(backedOverlayResolver.getParsedFile(path.join(wsDir, 'src/ports.ts'))).toBe(portsParsed);
      const wsConsumerPath = path.join(wsDir, 'src/alias-consumer.ts');
      const wsRewritten = transformAngularConsumerSource(
        `
        import { inject } from '@angular/core';
        import * as portsNs from './ports';
        import { ConcreteWorkerBean, type Order as AliasedOrder, type Repository, TokenizedPort } from './ports';

        export const viaAlias = inject<Repository<AliasedOrder>>();
        export const viaNs = inject(portsNs.Repository<AliasedOrder>);
        export const viaCompanionQual = inject(TokenizedPort, { qualifier: 'fast' });
        export const viaConcreteQual = inject(ConcreteWorkerBean, { qualifier: 'worker-a' });
      `,
        { filePath: wsConsumerPath, catalog: wsCatalog }
      );
      expect(wsRewritten.changed).toBe(true);
      expect(wsRewritten.code).toContain('.getByName<Repository<AliasedOrder>>("Repository<Order>")');
      expect(wsRewritten.code).toContain('"TokenizedPort", "fast"');
      expect(wsRewritten.code).toContain('"ConcreteWorkerBean", "worker-a"');
    });

    it('classifies symbols directly on program SourceFiles and handles mismatched spans or non-declaration symbols gracefully', () => {
      const appDir = createTempWorkspace('sateen-ng-program-direct-');
      setupWorkspaceNodeModules(appDir);
      fs.mkdirSync(path.join(appDir, 'src'), { recursive: true });
      const portsPath = path.join(appDir, 'src/ports.ts');
      const augPath = path.join(appDir, 'src/ports.aug.d.ts');
      const entryPath = path.join(appDir, 'src/entry.ts');
      fs.writeFileSync(portsPath, 'export interface DirectProgramPort { execute(): string; }\n');
      fs.writeFileSync(
        augPath,
        `
        import type { DirectProgramPort as DirectProgramPortContract } from './ports';
        declare module './ports' {
          export const DirectProgramPort: DirectProgramPortContract;
        }
      `
      );
      fs.writeFileSync(
        entryPath,
        `
        import { inject } from '@angular/core';
        import { DirectProgramPort, UnexportedDraftPort } from './ports';
        export const port = inject(DirectProgramPort);
        export const draft = inject(UnexportedDraftPort);
        export const undefToken = inject(undefined);
      `
      );
      const program = ts.createProgram([portsPath, augPath, entryPath], {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        skipLibCheck: true
      });
      const programSf = program.getSourceFile(entryPath) as ts.SourceFile;
      const directRes = ts.transform(programSf, [createAngularPreErasureTransformer({ program })]);
      const printed = ts.createPrinter().printFile(directRes.transformed[0]);
      directRes.dispose();
      expect(printed).toContain('"DirectProgramPort"');
      expect(printed).toContain('inject(undefined)');

      // Mismatched buffer span on an existing program file path + unknown file path not in program
      const shiftedResult = transformAngularConsumerSource(
        `/* padding comment shifting AST offsets */ import { inject } from '@angular/core'; export const x = inject(UnknownSym);`,
        { filePath: entryPath, program }
      );
      expect(shiftedResult.changed).toBe(false);

      const outsideProgramResult = transformAngularConsumerSource(
        `import { inject } from '@angular/core'; export const y = inject(UnknownSym);`,
        { filePath: path.join(appDir, 'src/not-in-program.ts'), program }
      );
      expect(outsideProgramResult.changed).toBe(false);
    });
  });

  describe('declarative @Component pointcuts (hostDirectives and method interceptors)', () => {
    it('injects standalone hostDirectives into matching @Component metadata, merges with existing hostDirectives without duplicates, and executes NodeInjector directive lifecycles in TestBed', () => {
      const appDir = createTempWorkspace('sateen-ng-host-directives-');
      fs.mkdirSync(path.join(appDir, 'src/telemetry'), { recursive: true });
      fs.mkdirSync(path.join(appDir, 'src/pages/orders'), { recursive: true });
      fs.mkdirSync(path.join(appDir, 'src/pages/ignored'), { recursive: true });

      const directivesSource = `
        import { DestroyRef, Directive, ElementRef, EventEmitter, Input, OnInit, Output, inject } from '@angular/core';

        export const directiveLifecycleEvents: string[] = [];

        @Directive({
          standalone: true
        })
        export class ScreenTrackingDirective implements OnInit {
          private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

          public constructor() {
            inject(DestroyRef).onDestroy(() => {
              directiveLifecycleEvents.push(\`destroy:\${this.host.nativeElement.tagName.toLowerCase()}\`);
            });
          }

          public ngOnInit(): void {
            this.host.nativeElement.setAttribute('data-cdi-tracked', 'true');
            directiveLifecycleEvents.push(\`init:\${this.host.nativeElement.tagName.toLowerCase()}\`);
          }
        }

        @Directive({
          standalone: true
        })
        export class FeatureBadgeDirective implements OnInit {
          private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

          @Input()
          public badgeLabel = 'default-badge';

          @Output()
          public readonly badgeReady = new EventEmitter<string>();

          public ngOnInit(): void {
            this.host.nativeElement.setAttribute('data-cdi-badge', this.badgeLabel);
            this.badgeReady.emit(this.badgeLabel);
          }
        }

        @Directive({
          standalone: true
        })
        export class PreExistingDirective {}
      `;
      const directivesPath = path.join(appDir, 'src/telemetry/tracking.directive.ts');
      fs.writeFileSync(directivesPath, directivesSource);

      const pointcuts: readonly CdiAngularComponentPointcut[] = [
        {
          name: 'tracked-pages',
          files: 'src/pages/**/*.component.ts',
          excludeFiles: 'src/pages/ignored/**',
          decorators: ['@TrackView'],
          supertypes: ['AuditableScreen'],
          hostDirectives: [
            {
              directive: 'ScreenTrackingDirective',
              from: './src/telemetry/tracking.directive'
            },
            {
              directive: 'FeatureBadgeDirective',
              from: './src/telemetry/tracking.directive',
              inputs: ['badgeLabel: screenBadge'],
              outputs: ['badgeReady: screenReady']
            }
          ]
        }
      ];

      fs.writeFileSync(
        path.join(appDir, 'sateen.config.json'),
        JSON.stringify(
          {
            angular: {
              componentPointcuts: pointcuts
            }
          },
          null,
          2
        )
      );

      const pageComponentPath = path.join(appDir, 'src/pages/orders/order-list.component.ts');
      const pageComponentSource = `
        import { Component } from '@angular/core';
        import { PreExistingDirective, ScreenTrackingDirective } from '../../telemetry/tracking.directive';

        export interface AuditableScreen {
          readonly screenId: string;
        }

        function TrackView(): ClassDecorator {
          return target => target;
        }

        @TrackView()
        @Component({
          standalone: true,
          selector: 'app-order-list-page',
          hostDirectives: [PreExistingDirective, { directive: ScreenTrackingDirective }],
          template: '<section class="orders">orders</section>'
        })
        export class OrderListPageComponent implements AuditableScreen {
          public readonly screenId = 'orders';
        }
      `;

      const freshPagePath = path.join(appDir, 'src/pages/orders/fresh-order.component.ts');
      const freshPageSource = `
        import { Component } from '@angular/core';

        export interface AuditableScreen {
          readonly screenId: string;
        }

        function TrackView(): ClassDecorator {
          return target => target;
        }

        @TrackView()
        @Component({
          standalone: true,
          selector: 'app-fresh-order-page',
          template: '<app-order-list-page [screenBadge]="\\'gold\\'" (screenReady)="onReady($event)"></app-order-list-page>'
        })
        export class FreshOrderHostPageComponent implements AuditableScreen {
          public readonly screenId = 'fresh';
          public emittedBadges: string[] = [];

          public onReady(label: string): void {
            this.emittedBadges.push(label);
          }
        }
      `;

      const spreadPagePath = path.join(appDir, 'src/pages/orders/spread-host.component.ts');
      const spreadPageSource = `
        import { Component } from '@angular/core';
        import { PreExistingDirective } from '../../telemetry/tracking.directive';

        export interface AuditableScreen {}
        function TrackView(): ClassDecorator { return t => t; }
        const BASE_DIRS = [PreExistingDirective];

        @TrackView()
        @Component({
          standalone: true,
          selector: 'app-spread-page',
          hostDirectives: BASE_DIRS,
          template: ''
        })
        export class SpreadHostPageComponent implements AuditableScreen {}
      `;

      const ignoredPagePath = path.join(appDir, 'src/pages/ignored/skipped.component.ts');
      const ignoredPageSource = `
        import { Component } from '@angular/core';
        export interface AuditableScreen {}
        function TrackView(): ClassDecorator { return t => t; }

        @TrackView()
        @Component({ standalone: true, selector: 'app-skipped', template: '' })
        export class SkippedPageComponent implements AuditableScreen {}
      `;

      const catalog = createAngularTransformCatalog({ rootDir: appDir });

      const rewrittenOrderList = transformAngularConsumerSource(pageComponentSource, {
        filePath: pageComponentPath,
        catalog
      });
      expect(rewrittenOrderList.changed).toBe(true);
      const screenTrackingMatches = rewrittenOrderList.code.match(/ScreenTrackingDirective/g) ?? [];
      expect(screenTrackingMatches.length).toBe(2);
      expect(rewrittenOrderList.code).toContain('FeatureBadgeDirective');
      expect(rewrittenOrderList.code).toContain('badgeLabel: screenBadge');
      expect(rewrittenOrderList.code).toContain('badgeReady: screenReady');

      const rewrittenFreshHost = transformAngularConsumerSource(freshPageSource, {
        filePath: freshPagePath,
        catalog
      });
      expect(rewrittenFreshHost.changed).toBe(true);
      expect(rewrittenFreshHost.code).toContain('../../telemetry/tracking.directive');

      const rewrittenSpread = transformAngularConsumerSource(spreadPageSource, {
        filePath: spreadPagePath,
        catalog
      });
      expect(rewrittenSpread.changed).toBe(true);
      expect(rewrittenSpread.code).toContain('...BASE_DIRS');

      const rewrittenIgnored = transformAngularConsumerSource(ignoredPageSource, {
        filePath: ignoredPagePath,
        catalog
      });
      expect(rewrittenIgnored.changed).toBe(false);

      const directivesExports = evaluateCommonJsModule(
        transpileForAngularJit(directivesSource, directivesPath),
        directivesPath,
        { '@angular/core': ngCore as unknown as Record<string, unknown> }
      );
      const orderListExports = evaluateCommonJsModule(
        transpileForAngularJit(rewrittenOrderList.code, pageComponentPath),
        pageComponentPath,
        {
          '@angular/core': ngCore as unknown as Record<string, unknown>,
          '../../telemetry/tracking.directive': directivesExports
        }
      );

      const hostWithImportsCode = rewrittenFreshHost.code.replace(
        'standalone: true,',
        'standalone: true, imports: [OrderListPageComponent],'
      );
      const freshHostExports = evaluateCommonJsModule(
        `const { OrderListPageComponent } = require('./order-list.component');\n${transpileForAngularJit(hostWithImportsCode, freshPagePath)}`,
        freshPagePath,
        {
          '@angular/core': ngCore as unknown as Record<string, unknown>,
          '../../telemetry/tracking.directive': directivesExports,
          './order-list.component': orderListExports
        }
      );

      const FreshOrderHostPageComponent = freshHostExports.FreshOrderHostPageComponent as ngCore.Type<{
        readonly emittedBadges: readonly string[];
      }>;
      const lifecycleEvents = directivesExports.directiveLifecycleEvents as string[];
      lifecycleEvents.length = 0;

      TestBed.configureTestingModule({
        imports: [FreshOrderHostPageComponent]
      });
      const fixture = TestBed.createComponent(FreshOrderHostPageComponent);
      fixture.detectChanges();

      const hostElem = fixture.nativeElement as HTMLElement;
      expect(hostElem.getAttribute('data-cdi-tracked')).toBe('true');
      expect(hostElem.getAttribute('data-cdi-badge')).toBe('default-badge');

      const childElem = hostElem.querySelector('app-order-list-page') as HTMLElement;
      expect(childElem.getAttribute('data-cdi-tracked')).toBe('true');
      expect(childElem.getAttribute('data-cdi-badge')).toBe('gold');
      expect(fixture.componentInstance.emittedBadges).toEqual(['gold']);

      fixture.destroy();
      expect(lifecycleEvents).toEqual([
        'init:div',
        'init:app-order-list-page',
        'destroy:app-order-list-page',
        'destroy:div'
      ]);
    });

    it('wraps matched @Component sync, async, super-calling, and destructured methods in CDI MethodInterceptor chains resolved from CDI_CONTAINER_BRIDGE', async () => {
      const pointcuts: readonly CdiAngularComponentPointcut[] = [
        {
          name: 'audit-component-actions',
          supertypes: 'BaseInteractivePage',
          interceptors: [
            {
              interceptor: 'OuterComponentAuditInterceptor',
              methods: ['submit*', 'load*', 'activate*', 'applyPayload', 'echoValue'],
              options: { tag: 'checkout-ui', 'x-flag': -1 }
            },
            {
              interceptor: 'InnerQualifiedComponentInterceptor',
              qualifier: 'inner-metric',
              methods: 'submit*',
              options: ['metric', 1, true, false]
            },
            {
              interceptor: 'ConstructOnlyNoopInterceptor',
              methods: 'activateView',
              options: null
            },
            {
              interceptor: 'OuterComponentAuditInterceptor',
              methods: 'customExprAction',
              optionsExpression: "{ tag: 'expr-mode' }"
            }
          ]
        }
      ];

      const componentSource = `
        import { Component } from '@angular/core';

        export class BaseInteractivePage {
          public baseVisits = 0;

          public activateView(): string {
            this.baseVisits += 1;
            return \`visit:\${this.baseVisits}\`;
          }
        }

        @Component({
          standalone: true,
          selector: 'app-interactive-checkout',
          template: '<span>interactive</span>'
        })
        export class InteractiveCheckoutComponent extends BaseInteractivePage {
          public declare overloadedOnly: () => void;

          public override activateView(): string {
            return \`child>\${super.activateView()}\`;
          }

          public submitOrder(amount: number, currency = 'USD', ...notes: string[]) {
            return \`\${currency}:\${amount}:\${notes.join(',')}\`;
          }

          public async loadAsyncSummary(prefix: string): Promise<string> {
            await Promise.resolve();
            return \`\${prefix}:ready\`;
          }

          public applyPayload({ code, qty }: { readonly code: string; readonly qty: number }): string {
            return \`\${code}x\${qty}\`;
          }

          public echoValue<ValueType>(item: ValueType): ValueType {
            return item;
          }

          public customExprAction(): string {
            return 'done';
          }

          private internalHelper(): string {
            return 'untouched-private';
          }

          public callPrivate(): string {
            return this.internalHelper();
          }
        }
      `;

      const rewritten = transformAngularConsumerSource(componentSource, {
        filePath: '/virtual/app/interactive-checkout.component.ts',
        componentPointcuts: pointcuts
      });
      expect(rewritten.changed).toBe(true);
      expect(rewritten.code).toContain('CDI_CONTAINER_BRIDGE');

      const compiledJs = transpileForAngularJit(rewritten.code, '/virtual/app/interactive-checkout.component.ts');
      const compExports = evaluateCommonJsModule(compiledJs, '/virtual/app/interactive-checkout.component.ts', {
        '@angular/core': ngCore as unknown as Record<string, unknown>,
        '@sateen/plugin-angular': cdiPluginAngular as unknown as Record<string, unknown>
      });

      const InteractiveCheckoutComponent = compExports.InteractiveCheckoutComponent as ngCore.Type<{
        baseVisits: number;
        activateView(): string;
        submitOrder(amount: number, currency?: string, ...notes: string[]): string;
        loadAsyncSummary(prefix: string): Promise<string>;
        applyPayload(payload: { readonly code: string; readonly qty: number }): string;
        echoValue<ValueType>(item: ValueType): ValueType;
        customExprAction(): string;
        callPrivate(): string;
      }>;

      await using deployment = await TestDeployment.create()
        .addClasses(
          InterceptorAuditLog,
          OuterComponentAuditInterceptor,
          InnerQualifiedComponentInterceptor,
          ConstructOnlyNoopInterceptor
        )
        .boot();

      TestBed.configureTestingModule({
        imports: [InteractiveCheckoutComponent],
        providers: [provideTestDeployment(deployment)]
      });

      const fixture = TestBed.createComponent(InteractiveCheckoutComponent);
      fixture.detectChanges();

      const comp = fixture.componentInstance;
      expect(comp.activateView()).toBe('child>visit:1');
      expect(comp.baseVisits).toBe(1);

      expect(comp.submitOrder(40, 'EUR', 'rush', 'gift')).toBe('[wrapped:EUR:50:rush,gift]');

      expect(await comp.loadAsyncSummary('catalog')).toBe('catalog:ready');

      expect(comp.applyPayload({ code: 'SKU-PRO', qty: 2 })).toBe('SKU-PROx2');
      expect(comp.echoValue({ ok: true })).toEqual({ ok: true });
      expect(comp.customExprAction()).toBe('done');
      expect(comp.callPrivate()).toBe('untouched-private');

      const auditLog = deployment.get(InterceptorAuditLog);
      expect(auditLog.entries).toEqual([
        'outer:before:InteractiveCheckoutComponent.activateView:checkout-ui:[]',
        'outer:after:activateView:child>visit:1',
        'outer:before:InteractiveCheckoutComponent.submitOrder:checkout-ui:[40,"EUR","rush","gift"]',
        'inner:submitOrder:["metric",1,true,false]',
        'outer:after:submitOrder:[wrapped:EUR:50:rush,gift]',
        'outer:before:InteractiveCheckoutComponent.loadAsyncSummary:checkout-ui:["catalog"]',
        'outer:after:loadAsyncSummary:catalog:ready',
        'outer:before:InteractiveCheckoutComponent.applyPayload:checkout-ui:[{"code":"SKU-PRO","qty":2}]',
        'outer:after:applyPayload:SKU-PROx2',
        'outer:before:InteractiveCheckoutComponent.echoValue:checkout-ui:[{"ok":true}]',
        'outer:after:echoValue:[object Object]',
        'outer:before:InteractiveCheckoutComponent.customExprAction:expr-mode:[]',
        'outer:after:customExprAction:done'
      ]);
    });

    it('resolves import extensions, plugins.angular.componentPointcuts, self-directive guards, type-import promotion, and multi-component deduplication across pointcut predicates', () => {
      const appDir = createTempWorkspace('sateen-ng-pointcut-matrix-');
      fs.mkdirSync(path.join(appDir, 'src/pages/billing'), { recursive: true });
      fs.writeFileSync(
        path.join(appDir, 'tsconfig.json'),
        JSON.stringify(
          {
            compilerOptions: {
              target: 'ES2022',
              module: 'NodeNext',
              moduleResolution: 'NodeNext'
            },
            include: ['src']
          },
          null,
          2
        )
      );
      fs.writeFileSync(
        path.join(appDir, 'src/pages/billing/local-badge.directive.ts'),
        'export class LocalBadgeDirective {}\nexport type ExtraDirectiveMeta = { readonly id: string };\n'
      );
      fs.writeFileSync(
        path.join(appDir, 'sateen.config.json'),
        JSON.stringify(
          {
            plugins: {
              angular: {
                componentPointcuts: [
                  {
                    name: 'billing-rule',
                    files: '**/pages/**/item-?.component.ts',
                    decorators: 'TrackScreen',
                    supertypes: 'BaseScreen',
                    hostDirectives: [
                      {
                        directive: 'LocalBadgeDirective',
                        from: './src/pages/billing/local-badge.directive',
                        inputs: ['badge']
                      },
                      {
                        directive: 'PackageTelemetryDirective',
                        from: '@acme/telemetry',
                        outputs: ['tracked']
                      },
                      {
                        directive: 'SelfSkippedDirective',
                        from: './src/pages/billing/item-1.component'
                      }
                    ]
                  }
                ]
              }
            }
          },
          null,
          2
        )
      );

      const catalog = createAngularTransformCatalog({ rootDir: appDir });
      const targetCompPath = path.join(appDir, 'src/pages/billing/item-1.component.ts');

      // Verify resolvePointcutModuleSpecifier across all ImportExtensionMode options + bare + no-rootDir
      expect(catalog.resolvePointcutModuleSpecifier('@acme/telemetry', { consumerFilePath: targetCompPath })).toBe(
        '@acme/telemetry'
      );
      expect(
        catalog.resolvePointcutModuleSpecifier('./src/pages/billing/local-badge.directive', {
          consumerFilePath: targetCompPath
        })
      ).toBe('./local-badge.directive.js');
      expect(
        catalog.resolvePointcutModuleSpecifier('./src/pages/billing/local-badge.directive', {
          consumerFilePath: targetCompPath,
          importExtension: '.js'
        })
      ).toBe('./local-badge.directive.js');
      expect(
        catalog.resolvePointcutModuleSpecifier('./src/pages/billing/local-badge.directive', {
          consumerFilePath: targetCompPath,
          importExtension: '.ts'
        })
      ).toBe('./local-badge.directive.ts');
      expect(
        catalog.resolvePointcutModuleSpecifier('./src/pages/billing/local-badge.directive', {
          consumerFilePath: targetCompPath,
          importExtension: 'none'
        })
      ).toBe('./local-badge.directive');
      expect(catalog.isSamePointcutTargetFile('@acme/telemetry', { consumerFilePath: targetCompPath })).toBe(false);
      expect(
        catalog.isSamePointcutTargetFile('./src/pages/billing/item-1.component', {
          consumerFilePath: targetCompPath
        })
      ).toBe(true);

      const rootlessCatalog = createAngularTransformCatalog({ importExtension: 'none' });
      expect(
        rootlessCatalog.resolvePointcutModuleSpecifier('./local-badge.directive.ts', {
          consumerFilePath: '/virtual/item.component.ts'
        })
      ).toBe('./local-badge.directive');
      expect(
        createAngularTransformCatalog().resolvePointcutModuleSpecifier('./local-badge.directive.ts', {
          consumerFilePath: '/virtual/item.component.ts'
        })
      ).toBe('./local-badge.directive');

      // Multi-component file with namespace @ngCore.Component, namespace @decNs.TrackScreen, uncalled @AuditMarker,
      // computed decorator, aliased supertype import, type-import promotion, and skipped non-component / external-meta classes
      const multiCompSource = `
        import * as ngCore from '@angular/core';
        import type { ExtraDirectiveMeta, LocalBadgeDirective } from './local-badge.directive.js';
        import { BaseScreen as AliasedScreen } from './screen-base.js';
        import * as decNs from './decorators.js';

        function AuditMarker(_target: object): void {}
        function NonAngularDec() { return (t: object) => t; }
        function makeComputedDec() { return (t: object) => t; }
        const SHARED_META = { standalone: true, selector: 'app-shared', template: '' };

        class PlainHelperClass {}

        @AuditMarker
        @NonAngularDec()
        @(makeComputedDec())()
        @decNs.TrackScreen()
        @ngCore.Component({
          standalone: true,
          selector: 'app-billing-first',
          template: ''
        })
        export class FirstBillingComponent extends AliasedScreen {
          public meta?: ExtraDirectiveMeta;
        }

        @decNs.TrackScreen()
        @ngCore.Component({
          standalone: true,
          selector: 'app-billing-second',
          template: ''
        })
        export class SecondBillingComponent extends AliasedScreen {}

        @ngCore.Component(SHARED_META)
        export class NonLiteralMetaComponent extends AliasedScreen {}

        export default class {}
      `;

      const multiCompRewritten = transformAngularConsumerSource(multiCompSource, {
        filePath: targetCompPath,
        catalog
      });
      expect(multiCompRewritten.changed).toBe(true);
      expect(multiCompRewritten.code).not.toContain('SelfSkippedDirective');
      expect(multiCompRewritten.code).toMatch(
        /import\s*\{\s*type\s+ExtraDirectiveMeta,\s*LocalBadgeDirective\s*\}\s*from\s*["']\.\/local-badge\.directive\.js["']/
      );
      expect(multiCompRewritten.code).toContain('inputs: ["badge"]');
      expect(multiCompRewritten.code).toContain('outputs: ["tracked"]');
      // Both components share the single LocalBadgeDirective identifier without LocalBadgeDirective_1 duplication
      expect(multiCompRewritten.code).not.toContain('LocalBadgeDirective_1');

      // Predicate mismatch cases (files mismatch, decorators mismatch, supertypes mismatch, all hostDirectives already present, empty pointcuts)
      const nonMatchingFile = transformAngularConsumerSource(
        `
        import { Component } from '@angular/core';
        @Component({ standalone: true, selector: 'app-other', template: '' })
        export class OtherPageComponent {}
      `,
        { filePath: path.join(appDir, 'src/pages/billing/unmatched-name.component.ts'), catalog }
      );
      expect(nonMatchingFile.changed).toBe(false);

      const nonMatchingDecorator = transformAngularConsumerSource(
        `
        import { Component } from '@angular/core';
        @Component({ standalone: true, selector: 'app-item-2', template: '' })
        export class MissingDecoratorComponent {}
      `,
        { filePath: path.join(appDir, 'src/pages/billing/item-2.component.ts'), catalog }
      );
      expect(nonMatchingDecorator.changed).toBe(false);

      const nonMatchingSupertype = transformAngularConsumerSource(
        `
        import { Component } from '@angular/core';
        function TrackScreen() { return (t: object) => t; }
        class UnrelatedBase {}
        @TrackScreen()
        @Component({ standalone: true, selector: 'app-item-3', template: '' })
        export class WrongSupertypeComponent extends UnrelatedBase {}

        @TrackScreen()
        @Component({ standalone: true, selector: 'app-item-3-bare', template: '' })
        export class NoHeritageComponent {}
      `,
        { filePath: path.join(appDir, 'src/pages/billing/item-3.component.ts'), catalog }
      );
      expect(nonMatchingSupertype.changed).toBe(false);

      const alreadyPresentResult = transformAngularConsumerSource(
        `
        import { Component } from '@angular/core';
        import { LocalBadgeDirective } from './local-badge.directive.js';
        import { PackageTelemetryDirective } from '@acme/telemetry';
        function TrackScreen() { return (t: object) => t; }
        class BaseScreen {}
        @TrackScreen()
        @Component({
          standalone: true,
          selector: 'app-item-1',
          hostDirectives: [LocalBadgeDirective, PackageTelemetryDirective],
          template: ''
        })
        export class AlreadyConfiguredComponent extends BaseScreen {}
      `,
        { filePath: targetCompPath, catalog }
      );
      expect(alreadyPresentResult.changed).toBe(false);

      // Direct AngularComponentPointcutWeaver empty-pointcuts guard
      const weaver = new AngularComponentPointcutWeaver(rootlessCatalog);
      const sampleSf = ts.createSourceFile('sample.ts', 'export class SampleComp {}', ts.ScriptTarget.ES2022, true);
      const sampleCls = sampleSf.statements[0] as ts.ClassDeclaration;
      const sampleParsed = new TsAstSourceParser().parseFile('sample.ts', sampleSf.text);
      const sampleSession = new SourceFileImportSession(sampleSf);
      const emptyWeave = weaver.weaveComponentClass(sampleCls, {
        sourceFile: sampleSf,
        filePath: 'sample.ts',
        parsedFile: sampleParsed,
        pointcuts: [],
        bindings: sampleSession,
        allocateValueImport: req => ({
          localName: req.exportedName,
          identifier: ts.factory.createIdentifier(req.exportedName)
        })
      });
      expect(emptyWeave.changed).toBe(false);
    });

    it('wraps all eligible public methods when methods pattern is omitted, avoids __cdiBridge member collisions, and preserves method decorators', () => {
      const wildcardPointcut: readonly CdiAngularComponentPointcut[] = [
        {
          name: 'all-methods-rule',
          interceptors: [
            {
              interceptor: 'OuterComponentAuditInterceptor'
            },
            {
              interceptor: 'InnerQualifiedComponentInterceptor',
              qualifier: 'inner-metric',
              methods: 'stage?'
            }
          ]
        }
      ];

      const collisionCompSource = `
        import { Component, HostListener } from '@angular/core';

        @Component({
          standalone: true,
          selector: 'app-collision-methods',
          template: '<button>action</button>'
        })
        export class CollisionMethodsComponent {
          public readonly __cdiBridge = 'user-defined-field';

          public static staticHelper(): string {
            return 'static-untouched';
          }

          stage1(): string {
            return this.__cdiBridge;
          }

          @HostListener('click')
          public onHostClick(): string {
            return 'clicked';
          }
        }
      `;

      const rewritten = transformAngularConsumerSource(collisionCompSource, {
        filePath: '/virtual/collision-methods.component.ts',
        componentPointcuts: wildcardPointcut
      });
      expect(rewritten.changed).toBe(true);
      expect(rewritten.code).toContain('__cdiBridge_1');
      expect(rewritten.code).toContain('@HostListener');

      // Pointcut where no methods match returns changed: false
      const unmatchedMethods = transformAngularConsumerSource(collisionCompSource, {
        filePath: '/virtual/collision-methods.component.ts',
        componentPointcuts: [
          {
            interceptors: [{ interceptor: 'OuterComponentAuditInterceptor', methods: 'doesNotExist*' }]
          }
        ]
      });
      expect(unmatchedMethods.changed).toBe(false);
    });
  });
});
