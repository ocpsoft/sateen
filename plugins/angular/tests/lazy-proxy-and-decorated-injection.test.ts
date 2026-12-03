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
import * as ngCore from '@angular/core';
import { getTestBed, TestBed } from '@angular/core/testing';
import { BrowserDynamicTestingModule, platformBrowserDynamicTesting } from '@angular/platform-browser-dynamic/testing';
import * as cdiCore from '@sateen/cdi';
import { CdiDeploymentError } from '@sateen/cdi';
import { generateContainer } from '@sateen/cdi/codegen';
import { TestDeployment } from '@sateen/test-harness';
import * as esbuild from 'esbuild';
import ts from 'typescript';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cdiPreNgtscWebpackLoader, createAngularCdiEsbuildPlugin } from '../src/builders';
import {
  AngularConsumerTransformer,
  createAngularCdiExtension,
  createAngularPreErasureTransformer,
  createAngularTransformCatalog,
  transformAngularConsumerSource
} from '../src/codegen';
import * as cdiPluginAngular from '../src/index';
import {
  CDI_CONTAINER_BRIDGE,
  defineAngularContract,
  defineAsyncContract,
  defineLazyContract,
  provideCdiRouteScope
} from '../src/index';
import { factory as jestFactory } from '../src/jest';
import { provideTestDeployment } from '../src/testing';
import { sateenAngularVitePlugin } from '../src/vite';
import {
  AbstractAsyncMailer,
  ASYNC_OPTIONAL_MISSING_TOKEN,
  ASYNC_PDF_CONTRACT,
  ASYNC_SPREADSHEET_TOKEN,
  type AsyncPdfExporter,
  DependentAsyncReportCounter,
  EagerAsyncNotificationClient,
  FakeAsyncPdfExporter,
  FastAsyncPdfExporter,
  HeavyAsyncPdfExporter,
  LAZY_FAST_PDF_TOKEN,
  LAZY_OPTIONAL_MISSING_TOKEN,
  LAZY_PDF_INJECTION_TOKEN,
  LazySmtpAsyncMailer,
  lazyInstantiationTracker,
  SYNC_OPTIONAL_MISSING_TOKEN,
  SyncHeavySpreadsheetExporter,
  TestBedLazyHostComponent
} from './lazy-proxy-fixtures';

const ANGULAR_PKG_DIR = path.resolve(import.meta.dirname, '..');
const CONTAINER_PKG_DIR = path.resolve(import.meta.dirname, '../../../packages/cdi');

function ensureWorkspaceNodeModules(rootDir: string): void {
  const nm = path.join(rootDir, 'node_modules');
  fs.mkdirSync(path.join(nm, '@sateen'), { recursive: true });
  fs.mkdirSync(path.join(nm, '@angular'), { recursive: true });

  const linkDir = (target: string, dest: string): void => {
    if (!fs.existsSync(dest)) {
      fs.symlinkSync(target, dest, 'dir');
    }
  };

  linkDir(CONTAINER_PKG_DIR, path.join(nm, '@sateen/cdi'));
  linkDir(ANGULAR_PKG_DIR, path.join(nm, '@sateen/plugin-angular'));
  const angularCorePkgDir = path.dirname(
    createRequire(import.meta.url).resolve('@angular/core/package.json', { paths: [ANGULAR_PKG_DIR] })
  );
  linkDir(angularCorePkgDir, path.join(nm, '@angular/core'));
}

function runStrictTypecheck(rootDir: string, fileNames: readonly string[]): void {
  const tsconfigPath = path.join(rootDir, 'tsconfig.json');
  const parsed = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  const config = ts.parseJsonConfigFileContent(parsed.config, ts.sys, rootDir);
  const program = ts.createProgram({
    rootNames: [...fileNames],
    options: { ...config.options, noEmit: true }
  });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (diagnostics.length > 0) {
    const formatted = diagnostics
      .map(d => {
        const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n');
        const loc =
          d.file !== undefined && d.start !== undefined
            ? `${path.relative(rootDir, d.file.fileName)}:${d.file.getLineAndCharacterOfPosition(d.start).line + 1}`
            : '<global>';
        return `${loc} TS${d.code}: ${msg}`;
      })
      .join('\n');
    throw new Error(`Strict TypeScript check failed:\n${formatted}`);
  }
}

function transpileCommonJs(
  sourceText: string,
  filePath: string,
  beforeTransformers: readonly ts.TransformerFactory<ts.SourceFile>[] = []
): string {
  const out = ts.transpileModule(sourceText, {
    fileName: filePath,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
      esModuleInterop: true,
      useDefineForClassFields: false
    },
    transformers: beforeTransformers.length > 0 ? { before: [...beforeTransformers] } : undefined
  });
  return out.outputText;
}

function createRealLazyWorkspace(): {
  readonly rootDir: string;
  readonly componentInjectPath: string;
  readonly componentCtorPath: string;
  readonly componentFieldPath: string;
  readonly containerOutPath: string;
  readonly ngOutPath: string;
} {
  const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sateen-ng-lazy-3tier-')));
  ensureWorkspaceNodeModules(rootDir);
  fs.mkdirSync(path.join(rootDir, 'src/app'), { recursive: true });
  fs.mkdirSync(path.join(rootDir, 'src/domain'), { recursive: true });

  fs.writeFileSync(
    path.join(rootDir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true,
          verbatimModuleSyntax: true,
          experimentalDecorators: true,
          skipLibCheck: true
        },
        include: ['src/**/*.ts']
      },
      null,
      2
    )
  );

  fs.writeFileSync(
    path.join(rootDir, 'src/domain/heavy-pdf-engine.ts'),
    `
      export const HEAVY_PDF_ENGINE_BANNER = 'HEAVY_PDF_ENGINE_MARKER_999';
      export function renderHeavyPdfBuffer(docId: string, mode: string): string {
        return \`\${HEAVY_PDF_ENGINE_BANNER}:\${mode}:\${docId}\`;
      }
    `
  );

  fs.writeFileSync(
    path.join(rootDir, 'src/domain/contracts.ts'),
    `
      import { defineContract } from '@sateen/cdi';

      export interface AsyncPdfExporter {
        renderPdf(docId: string): Promise<string>;
      }

      export const PDF_CONTRACT_TOKEN = defineContract<AsyncPdfExporter>('AsyncPdfExporter');
      export const FAST_PDF_CONTRACT_TOKEN = defineContract<AsyncPdfExporter>('AsyncPdfExporter', { qualifier: 'fast' });
      export const GENERIC_PDF_MAP_TOKEN = defineContract<Map<string, string>>('GenericPdfMap');

      export abstract class AbstractAsyncMailer {
        public abstract sendReceipt(recipient: string): Promise<string>;
      }

      export interface UnboundAsyncFeature {
        run(): Promise<string>;
      }
    `
  );

  fs.writeFileSync(
    path.join(rootDir, 'src/domain/lazy-beans.ts'),
    `
      import { Dependent, Lazy, Named, Qualifier, Singleton } from '@sateen/cdi';
      import { AbstractAsyncMailer, type AsyncPdfExporter } from './contracts';
      import { renderHeavyPdfBuffer } from './heavy-pdf-engine';

      export const creationCounters = {
        heavyPdf: 0,
        fastPdf: 0,
        directLazy: 0,
        dependentLazy: 0,
        mailer: 0,
        syncHeavy: 0,
        eagerEmailer: 0
      };

      @Lazy()
      @Singleton()
      export class HeavyPdfExporter implements AsyncPdfExporter {
        public constructor() {
          creationCounters.heavyPdf += 1;
        }
        public async renderPdf(docId: string): Promise<string> {
          return renderHeavyPdfBuffer(docId, 'standard');
        }
      }

      @Lazy()
      @Singleton()
      @Named('fast')
      export class FastPdfExporter implements AsyncPdfExporter {
        public constructor() {
          creationCounters.fastPdf += 1;
        }
        public async renderPdf(docId: string): Promise<string> {
          return renderHeavyPdfBuffer(docId, 'fast');
        }
      }

      @Lazy()
      @Singleton()
      export class DirectLazyPdfService {
        public constructor() {
          creationCounters.directLazy += 1;
        }
        public async exportDoc(id: string): Promise<string> {
          return renderHeavyPdfBuffer(id, 'direct');
        }
      }

      @Lazy()
      @Dependent()
      export class DependentLazyRenderer {
        private readonly instanceId: number;
        public constructor() {
          creationCounters.dependentLazy += 1;
          this.instanceId = creationCounters.dependentLazy;
        }
        public async renderPage(page: number): Promise<string> {
          return \`dep-\${this.instanceId}:page-\${page}\`;
        }
      }

      @Lazy()
      @Singleton()
      export class LazySmtpMailer extends AbstractAsyncMailer {
        public constructor() {
          super();
          creationCounters.mailer += 1;
        }
        public async sendReceipt(recipient: string): Promise<string> {
          return \`mailed:\${recipient}\`;
        }
      }

      @Lazy()
      @Singleton()
      export class SyncOnlyHeavyExporter {
        public readonly engineName = 'sync-heavy';
        public constructor() {
          creationCounters.syncHeavy += 1;
        }
        public exportSync(name: string): string {
          return renderHeavyPdfBuffer(name, 'sync');
        }
      }

      @Singleton()
      export class EagerAsyncEmailer {
        public constructor() {
          creationCounters.eagerEmailer += 1;
        }
        public async deliver(target: string): Promise<string> {
          return \`delivered:\${target}\`;
        }
      }

      @Singleton()
      @Named('primary')
      export class PrimaryAuditService {
        public tag(): string {
          return 'primary-audit';
        }
      }

      @Singleton()
      @Qualifier({ region: 'eu', tier: 1, active: true, legacy: false })
      export class EuTier1BillingService {
        public label(): string {
          return 'eu-tier1-billing';
        }
      }
    `
  );

  const componentInjectPath = path.join(rootDir, 'src/app/inject-tiers.component.ts');
  fs.writeFileSync(
    componentInjectPath,
    `
      import { Component, inject } from '@angular/core';
      import type { AsyncProvider, Lazy, Named } from '@sateen/cdi';
      import { AbstractAsyncMailer, AsyncPdfExporter, FAST_PDF_CONTRACT_TOKEN, type UnboundAsyncFeature } from '../domain/contracts';
      import {
        DependentLazyRenderer,
        DirectLazyPdfService,
        EagerAsyncEmailer,
        SyncOnlyHeavyExporter
      } from '../domain/lazy-beans';

      @Component({ standalone: true, selector: 'sateen-inject-tiers', template: '<p>ok</p>' })
      export class InjectTiersComponent {
        // Tier 1: Transparent lazy proxies
        public readonly transparentIface = inject(AsyncPdfExporter);
        public readonly transparentDirect = inject(DirectLazyPdfService);
        public readonly transparentAbstract = inject(AbstractAsyncMailer);
        public readonly dependentA = inject(DependentLazyRenderer);
        public readonly dependentB = inject(DependentLazyRenderer);

        // Tier 2: Explicit consumer Lazy<T>
        public readonly explicitLazyIface = inject<Lazy<AsyncPdfExporter>>();
        public readonly explicitLazyEager = inject<Lazy<EagerAsyncEmailer>>();
        public readonly explicitLazyTokenArg = inject<Lazy<DirectLazyPdfService>>(DirectLazyPdfService);
        public readonly explicitLazyContractToken = inject<Lazy<AsyncPdfExporter>>(FAST_PDF_CONTRACT_TOKEN);
        public readonly explicitLazyTypedProp: Lazy<EagerAsyncEmailer> = inject(EagerAsyncEmailer);
        public readonly optionalMissingLazy = inject<Lazy<UnboundAsyncFeature>>({ optional: true });

        // Tier 3: Universal AsyncProvider<T>
        public readonly loadSyncHeavy = inject<AsyncProvider<SyncOnlyHeavyExporter>>();
        public readonly loadFastPdf = inject<AsyncProvider<AsyncPdfExporter>>({ qualifier: 'fast' });
        public readonly loadNamedFastPdf = inject<AsyncProvider<Named<AsyncPdfExporter, 'fast'>>>();
        public readonly loadOptionalMissing = inject<AsyncProvider<UnboundAsyncFeature>>({ optional: true });
        public readonly loadOptionalPresent = inject<AsyncProvider<SyncOnlyHeavyExporter>>({ optional: true });
      }
    `
  );

  const componentCtorPath = path.join(rootDir, 'src/app/ctor-inject.component.ts');
  fs.writeFileSync(
    componentCtorPath,
    `
      import { Component, Inject, InjectionToken, Optional } from '@angular/core';
      import { type AsyncProvider, Lazy, Named } from '@sateen/cdi';
      import {
        AsyncPdfExporter,
        FAST_PDF_CONTRACT_TOKEN,
        PDF_CONTRACT_TOKEN,
        type UnboundAsyncFeature
      } from '../domain/contracts';
      import { DirectLazyPdfService, EagerAsyncEmailer, SyncOnlyHeavyExporter } from '../domain/lazy-beans';

      export const APP_TITLE_TOKEN = new InjectionToken<string>('APP_TITLE_TOKEN', {
        providedIn: 'root',
        factory: () => 'sateen-angular-title'
      });

      @Component({ standalone: true, selector: 'sateen-ctor-inject', template: '<p>ctor</p>' })
      export class CtorInjectComponent {
        public constructor(
          @Inject(DirectLazyPdfService) @Lazy() public readonly pdfWithLazyDec: DirectLazyPdfService,
          @Inject(DirectLazyPdfService) public readonly pdfTransparent: DirectLazyPdfService,
          @Inject(EagerAsyncEmailer) public readonly emailerLazyType: Lazy<EagerAsyncEmailer>,
          @Inject(SyncOnlyHeavyExporter) public readonly loadSyncHeavy: AsyncProvider<SyncOnlyHeavyExporter>,
          @Inject(AsyncPdfExporter) @Lazy() @Named('fast') public readonly fastPdf: AsyncPdfExporter,
          @Inject(PDF_CONTRACT_TOKEN) @Lazy() public readonly tokenPdf: AsyncPdfExporter,
          @Inject(FAST_PDF_CONTRACT_TOKEN) @Lazy() public readonly tokenFastPdf: AsyncPdfExporter,
          @Optional() @Inject(AsyncPdfExporter) @Lazy() public readonly dupLazyPdf: AsyncPdfExporter,
          @Optional() @Inject(UnboundAsyncFeature) @Lazy() public readonly missingLazy?: UnboundAsyncFeature,
          @Inject(APP_TITLE_TOKEN) public readonly appTitle = 'fallback'
        ) {}
      }
    `
  );

  const componentFieldPath = path.join(rootDir, 'src/app/field-inject.component.ts');
  fs.writeFileSync(
    componentFieldPath,
    `
      import { Component } from '@angular/core';
      import { type AsyncProvider, Inject, Lazy, Named, Qualifier } from '@sateen/cdi';
      import {
        type AsyncPdfExporter,
        FAST_PDF_CONTRACT_TOKEN,
        PDF_CONTRACT_TOKEN,
        type UnboundAsyncFeature
      } from '../domain/contracts';
      import {
        DirectLazyPdfService,
        EagerAsyncEmailer,
        EuTier1BillingService,
        PrimaryAuditService,
        SyncOnlyHeavyExporter
      } from '../domain/lazy-beans';

      @Component({ standalone: true, selector: 'sateen-field-inject', template: '<p>field</p>' })
      export class FieldInjectComponent {
        @Inject() @Named('primary') public readonly audit!: PrimaryAuditService;
        @Inject() @Qualifier({ region: 'eu', tier: 1, active: true, legacy: false }) public readonly billing!: EuTier1BillingService;
        @Inject() @Lazy() public readonly pdfField!: DirectLazyPdfService;
        @Inject() public readonly emailerField!: Lazy<EagerAsyncEmailer>;
        @Inject() public readonly loadSyncField!: AsyncProvider<SyncOnlyHeavyExporter>;
        @Inject() public readonly namedFastField!: Named<Lazy<AsyncPdfExporter>, 'fast'>;
        @Inject(PDF_CONTRACT_TOKEN) @Lazy() public readonly tokenPdfField!: AsyncPdfExporter;
        @Inject(FAST_PDF_CONTRACT_TOKEN) @Lazy() public readonly tokenFastField!: AsyncPdfExporter;
        @Inject() public readonly missingUndef?: UnboundAsyncFeature;
        @Inject() public readonly missingNull!: UnboundAsyncFeature | null;
        @Inject() public readonly missingAsync?: AsyncProvider<UnboundAsyncFeature>;
      }
    `
  );

  const containerOutPath = path.join(rootDir, 'src/.cdi/index.gen.ts');
  const ngOutPath = path.join(rootDir, 'src/.cdi/angular.ng.gen.ts');

  return { rootDir, componentInjectPath, componentCtorPath, componentFieldPath, containerOutPath, ngOutPath };
}

describe('3-Tier First-Class Lazy Proxy, AsyncProvider<T>, and Pre-ngtsc @Inject() + @Lazy() in @sateen/plugin-angular', () => {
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
    lazyInstantiationTracker.reset();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop() as string;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('compiles all 3 lazy tiers, ctor @Inject()+@Lazy(), and field @Inject()+@Lazy() under strict tsc, splits chunks cleanly under esbuild, and executes in TestBed', async () => {
    const ws = createRealLazyWorkspace();
    tempDirs.push(ws.rootDir);

    const genResult = generateContainer({
      rootDir: ws.rootDir,
      scan: ['src'],
      output: 'src/.cdi',
      extensions: [createAngularCdiExtension({ rootDir: ws.rootDir })]
    });
    expect(genResult.outputPath).toBe(ws.containerOutPath);
    expect(fs.existsSync(ws.ngOutPath)).toBe(true);

    const ngCode = fs.readFileSync(ws.ngOutPath, 'utf8');
    // .cdi/angular.ng.gen.ts must emit lazyProxyMethods and ZERO static value import of lazy-beans.ts!
    expect(ngCode).toContain("lazyProxyMethods: ['renderPdf']");
    expect(ngCode).toContain("lazyProxyMethods: ['exportDoc']");
    expect(ngCode).toContain("lazyProxyMethods: ['renderPage']");
    expect(ngCode).toContain("lazyProxyMethods: ['sendReceipt']");
    expect(ngCode).not.toMatch(/import\s+\{[^}]*\b(?:HeavyPdfExporter|DirectLazyPdfService|SyncOnlyHeavyExporter)\b/);

    const catalog = createAngularTransformCatalog({ rootDir: ws.rootDir });
    const transformer = new AngularConsumerTransformer({ catalog });

    const transformedInject = transformer.transformSource(fs.readFileSync(ws.componentInjectPath, 'utf8'), {
      filePath: ws.componentInjectPath
    });
    const transformedCtor = transformer.transformSource(fs.readFileSync(ws.componentCtorPath, 'utf8'), {
      filePath: ws.componentCtorPath
    });
    const transformedField = transformer.transformSource(fs.readFileSync(ws.componentFieldPath, 'utf8'), {
      filePath: ws.componentFieldPath
    });

    expect(transformedInject.changed).toBe(true);
    expect(transformedCtor.changed).toBe(true);
    expect(transformedField.changed).toBe(true);

    // Static value imports of lazy-beans.ts must be demoted to `import type` in ALL 3 components!
    for (const code of [transformedInject.code, transformedCtor.code, transformedField.code]) {
      expect(code).not.toMatch(/import\s+\{[^}]*DirectLazyPdfService[^}]*\}\s+from\s+['"]\.\.\/domain\/lazy-beans['"]/);
      expect(code).not.toMatch(
        /import\s+\{[^}]*SyncOnlyHeavyExporter[^}]*\}\s+from\s+['"]\.\.\/domain\/lazy-beans['"]/
      );
      expect(code).not.toContain('@Lazy(');
    }

    // Constructor @Inject()+@Lazy() strips @Lazy()/@Named() and rewrites to bridge-backed tokens while keeping APP_TITLE_TOKEN untouched
    expect(transformedCtor.code).toContain('defineLazyContract<DirectLazyPdfService>("DirectLazyPdfService")');
    expect(transformedCtor.code).toContain('defineAngularContract<DirectLazyPdfService>("DirectLazyPdfService")');
    expect(transformedCtor.code).toContain('defineLazyContract<EagerAsyncEmailer>("EagerAsyncEmailer")');
    expect(transformedCtor.code).toContain('defineAsyncContract<SyncOnlyHeavyExporter>("SyncOnlyHeavyExporter")');
    expect(transformedCtor.code).toContain('@Inject(APP_TITLE_TOKEN)');

    // Field @Inject() strips @Inject()/@Lazy()/@Named()/@Qualifier() and lowers to CDI_CONTAINER_BRIDGE initializers
    expect(transformedField.code).not.toContain('@Inject(');
    expect(transformedField.code).not.toContain('@Named(');
    expect(transformedField.code).not.toContain('@Qualifier(');
    expect(transformedField.code).toContain('getByName<PrimaryAuditService>("PrimaryAuditService", "primary")');
    expect(transformedField.code).toContain(
      'getByName<EuTier1BillingService>("EuTier1BillingService", "@{active=true,legacy=false,region=\\"eu\\",tier=1}")'
    );
    expect(transformedField.code).toContain('getLazyProxyByName<DirectLazyPdfService>("DirectLazyPdfService")');
    expect(transformedField.code).toContain('getLazyProxyByName<EagerAsyncEmailer>("EagerAsyncEmailer")');
    expect(transformedField.code).toContain('getByNameAsync<SyncOnlyHeavyExporter>("SyncOnlyHeavyExporter")');

    // Write transformed components to disk and verify strict `tsc --noEmit` (`strict: true`, `verbatimModuleSyntax: true`)
    const transformedDir = path.join(ws.rootDir, 'src/app-transformed');
    fs.mkdirSync(transformedDir, { recursive: true });
    const txInjectPath = path.join(transformedDir, 'inject-tiers.component.ts');
    const txCtorPath = path.join(transformedDir, 'ctor-inject.component.ts');
    const txFieldPath = path.join(transformedDir, 'field-inject.component.ts');
    fs.writeFileSync(txInjectPath, transformedInject.code);
    fs.writeFileSync(txCtorPath, transformedCtor.code);
    fs.writeFileSync(txFieldPath, transformedField.code);

    const allGeneratedFiles = fs
      .readdirSync(path.join(ws.rootDir, 'src/.cdi'), { recursive: true })
      .map(f => path.join(ws.rootDir, 'src/.cdi', String(f)))
      .filter(f => f.endsWith('.ts'));

    runStrictTypecheck(ws.rootDir, [...allGeneratedFiles, txInjectPath, txCtorPath, txFieldPath]);

    // Real esbuild bundling with `splitting: true, treeShaking: true` proving ZERO static import of lazy bean or heavy engine in entry chunks!
    const esbuildEntryPaths: Array<{ readonly label: string; readonly entryFile: string }> = [
      {
        label: 'inject',
        entryFile: path.join(ws.rootDir, 'src/entry-inject.ts')
      },
      {
        label: 'ctor',
        entryFile: path.join(ws.rootDir, 'src/entry-ctor.ts')
      },
      {
        label: 'field',
        entryFile: path.join(ws.rootDir, 'src/entry-field.ts')
      }
    ];
    fs.writeFileSync(
      esbuildEntryPaths[0].entryFile,
      `
        import { provideAppCdi } from './.cdi/angular.ng.gen';
        import { InjectTiersComponent } from './app-transformed/inject-tiers.component';
        export { InjectTiersComponent, provideAppCdi };
      `
    );
    fs.writeFileSync(
      esbuildEntryPaths[1].entryFile,
      `
        import { provideAppCdi } from './.cdi/angular.ng.gen';
        import { CtorInjectComponent } from './app-transformed/ctor-inject.component';
        export { CtorInjectComponent, provideAppCdi };
      `
    );
    fs.writeFileSync(
      esbuildEntryPaths[2].entryFile,
      `
        import { provideAppCdi } from './.cdi/angular.ng.gen';
        import { FieldInjectComponent } from './app-transformed/field-inject.component';
        export { FieldInjectComponent, provideAppCdi };
      `
    );

    for (const scenario of esbuildEntryPaths) {
      const outDir = path.join(ws.rootDir, `dist-${scenario.label}`);
      const buildOut = await esbuild.build({
        entryPoints: [scenario.entryFile],
        outdir: outDir,
        bundle: true,
        splitting: true,
        treeShaking: true,
        format: 'esm',
        platform: 'browser',
        external: ['@angular/core', '@sateen/cdi', '@sateen/plugin-angular'],
        write: false
      });

      const entryChunk = buildOut.outputFiles.find(f => path.basename(f.path).startsWith(`entry-${scenario.label}`));
      expect(entryChunk).toBeDefined();
      const entryText = (entryChunk as esbuild.OutputFile).text;
      // ZERO static import of the lazy bean or its exclusive heavy engine in the entry chunk!
      expect(entryText).not.toContain('HEAVY_PDF_ENGINE_MARKER_999');
      expect(entryText).not.toContain('renderHeavyPdfBuffer');

      // Exclusive heavy engine MUST be split into a separate async chunk!
      const lazyChunks = buildOut.outputFiles.filter(f => f !== entryChunk);
      expect(lazyChunks.length).toBeGreaterThan(0);
      expect(lazyChunks.some(chunk => chunk.text.includes('HEAVY_PDF_ENGINE_MARKER_999'))).toBe(true);
    }

    // Live TestBed execution against the generated `provideAppCdi()` + transformed components!
    const runtimeTable: Record<string, unknown> = {
      '@angular/core': ngCore,
      '@sateen/cdi': cdiCore,
      '@sateen/plugin-angular': cdiPluginAngular
    };
    const loadModule = (absTsPath: string): Record<string, unknown> => {
      if (Object.hasOwn(runtimeTable, absTsPath)) {
        return runtimeTable[absTsPath] as Record<string, unknown>;
      }
      const raw = fs
        .readFileSync(absTsPath, 'utf8')
        .replace(/\bawait import\(/g, 'await Promise.resolve(require(')
        .replace(/\)\)\.([A-Za-z0-9_]+)/g, '))).$1');
      const js = transpileCommonJs(raw, absTsPath);
      const mod: { exports: Record<string, unknown> } = { exports: {} };
      runtimeTable[absTsPath] = mod.exports;
      runtimeTable[absTsPath.replace(/\.ts$/, '')] = mod.exports;
      const dir = path.dirname(absTsPath);
      const dynamicRequire = (spec: string): unknown => {
        if (Object.hasOwn(runtimeTable, spec)) {
          return runtimeTable[spec];
        }
        if (spec.startsWith('.')) {
          const resolved = path.resolve(dir, spec);
          for (const candidate of [resolved, `${resolved}.ts`, path.join(resolved, 'index.gen.ts')]) {
            if (Object.hasOwn(runtimeTable, candidate)) {
              return runtimeTable[candidate];
            }
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
              return loadModule(candidate);
            }
          }
        }
        throw new Error(`Unexpected runtime require('${spec}') from '${absTsPath}'`);
      };
      const fn = new Function('require', 'module', 'exports', js) as (
        req: (spec: string) => unknown,
        m: { exports: Record<string, unknown> },
        exp: Record<string, unknown>
      ) => void;
      fn(dynamicRequire, mod, mod.exports);
      runtimeTable[absTsPath] = mod.exports;
      runtimeTable[absTsPath.replace(/\.ts$/, '')] = mod.exports;
      return mod.exports;
    };

    const lazyBeansMod = loadModule(path.join(ws.rootDir, 'src/domain/lazy-beans.ts'));
    const counters = lazyBeansMod.creationCounters as Record<string, number>;

    const ngMod = loadModule(ws.ngOutPath);
    const provideAppCdi = ngMod.provideAppCdi as () => ngCore.EnvironmentProviders;

    const injectCompMod = loadModule(txInjectPath);
    const ctorCompMod = loadModule(txCtorPath);
    const fieldCompMod = loadModule(txFieldPath);

    const InjectTiersComponent = injectCompMod.InjectTiersComponent as ngCore.Type<Record<string, unknown>>;
    const CtorInjectComponent = ctorCompMod.CtorInjectComponent as ngCore.Type<Record<string, unknown>>;
    const FieldInjectComponent = fieldCompMod.FieldInjectComponent as ngCore.Type<Record<string, unknown>>;

    TestBed.configureTestingModule({
      imports: [InjectTiersComponent, CtorInjectComponent, FieldInjectComponent],
      providers: [provideAppCdi()]
    });

    const bridge = TestBed.inject(CDI_CONTAINER_BRIDGE);
    await bridge.init();

    // Create all 3 components BEFORE invoking any async method on lazy proxies
    const injectFixture = TestBed.createComponent(InjectTiersComponent);
    const ctorFixture = TestBed.createComponent(CtorInjectComponent);
    const fieldFixture = TestBed.createComponent(FieldInjectComponent);

    // Zero lazy beans instantiated eagerly on bootstrap or component construction!
    expect(counters.heavyPdf).toBe(0);
    expect(counters.fastPdf).toBe(0);
    expect(counters.directLazy).toBe(0);
    expect(counters.dependentLazy).toBe(0);
    expect(counters.mailer).toBe(0);
    expect(counters.syncHeavy).toBe(0);

    // Verify proxies are non-thenable (Promise.resolve never unwraps them!)
    const transparentIface = injectFixture.componentInstance.transparentIface as {
      renderPdf(id: string): Promise<string>;
    };
    expect('then' in transparentIface).toBe(false);
    expect(await Promise.resolve(transparentIface)).toBe(transparentIface);

    // Exercise Tier 1, Tier 2, Tier 3 on InjectTiersComponent
    expect(await transparentIface.renderPdf('inv-1')).toBe('HEAVY_PDF_ENGINE_MARKER_999:standard:inv-1');
    expect(counters.heavyPdf).toBe(1);

    const transparentDirect = injectFixture.componentInstance.transparentDirect as {
      exportDoc(id: string): Promise<string>;
    };
    expect(await transparentDirect.exportDoc('doc-2')).toBe('HEAVY_PDF_ENGINE_MARKER_999:direct:doc-2');
    expect(counters.directLazy).toBe(1);

    const transparentAbstract = injectFixture.componentInstance.transparentAbstract as {
      sendReceipt(r: string): Promise<string>;
    };
    expect(await transparentAbstract.sendReceipt('ops@acme.test')).toBe('mailed:ops@acme.test');
    expect(counters.mailer).toBe(1);

    // @Dependent() lazy proxy memoizes per injection point!
    const depA = injectFixture.componentInstance.dependentA as { renderPage(p: number): Promise<string> };
    const depB = injectFixture.componentInstance.dependentB as { renderPage(p: number): Promise<string> };
    expect(await depA.renderPage(1)).toBe('dep-1:page-1');
    expect(await depA.renderPage(2)).toBe('dep-1:page-2');
    expect(await depB.renderPage(1)).toBe('dep-2:page-1');
    expect(counters.dependentLazy).toBe(2);

    // Tier 2 explicit Lazy<T> on both @Lazy() and eager 100%-async beans
    const explicitLazyEager = injectFixture.componentInstance.explicitLazyEager as {
      deliver(t: string): Promise<string>;
    };
    const explicitLazyTypedProp = injectFixture.componentInstance.explicitLazyTypedProp as {
      deliver(t: string): Promise<string>;
    };
    const explicitLazyTokenArg = injectFixture.componentInstance.explicitLazyTokenArg as {
      exportDoc(id: string): Promise<string>;
    };
    expect(await explicitLazyEager.deliver('alerts')).toBe('delivered:alerts');
    expect(await explicitLazyTypedProp.deliver('billing')).toBe('delivered:billing');
    expect(await explicitLazyTokenArg.exportDoc('doc-3')).toBe('HEAVY_PDF_ENGINE_MARKER_999:direct:doc-3');
    expect(injectFixture.componentInstance.optionalMissingLazy).toBeNull();

    // Tier 3 AsyncProvider<T> invoked OUTSIDE Angular injection context
    const loadSyncHeavy = injectFixture.componentInstance.loadSyncHeavy as () => Promise<{
      exportSync(n: string): string;
    }>;
    const loadFastPdf = injectFixture.componentInstance.loadFastPdf as () => Promise<{
      renderPdf(d: string): Promise<string>;
    }>;
    const loadNamedFastPdf = injectFixture.componentInstance.loadNamedFastPdf as () => Promise<{
      renderPdf(d: string): Promise<string>;
    }>;
    const loadOptionalPresent = injectFixture.componentInstance.loadOptionalPresent as () => Promise<{
      exportSync(n: string): string;
    }>;
    expect(injectFixture.componentInstance.loadOptionalMissing).toBeNull();
    expect((await loadSyncHeavy()).exportSync('sheet-1')).toBe('HEAVY_PDF_ENGINE_MARKER_999:sync:sheet-1');
    expect((await loadOptionalPresent()).exportSync('sheet-2')).toBe('HEAVY_PDF_ENGINE_MARKER_999:sync:sheet-2');
    expect(await (await loadFastPdf()).renderPdf('inv-9')).toBe('HEAVY_PDF_ENGINE_MARKER_999:fast:inv-9');
    expect(await (await loadNamedFastPdf()).renderPdf('inv-10')).toBe('HEAVY_PDF_ENGINE_MARKER_999:fast:inv-10');
    expect(counters.syncHeavy).toBe(1);
    expect(counters.fastPdf).toBe(1);

    // Exercise ALL 4 constructor @Inject() + @Lazy() forms on CtorInjectComponent
    const ctorInst = ctorFixture.componentInstance;
    expect(await (ctorInst.pdfWithLazyDec as { exportDoc(id: string): Promise<string> }).exportDoc('c1')).toBe(
      'HEAVY_PDF_ENGINE_MARKER_999:direct:c1'
    );
    expect(await (ctorInst.pdfTransparent as { exportDoc(id: string): Promise<string> }).exportDoc('c2')).toBe(
      'HEAVY_PDF_ENGINE_MARKER_999:direct:c2'
    );
    expect(await (ctorInst.emailerLazyType as { deliver(t: string): Promise<string> }).deliver('c3')).toBe(
      'delivered:c3'
    );
    expect(
      (await (ctorInst.loadSyncHeavy as () => Promise<{ exportSync(n: string): string }>)()).exportSync('c4')
    ).toBe('HEAVY_PDF_ENGINE_MARKER_999:sync:c4');
    expect(await (ctorInst.fastPdf as { renderPdf(d: string): Promise<string> }).renderPdf('c5')).toBe(
      'HEAVY_PDF_ENGINE_MARKER_999:fast:c5'
    );
    expect(await (ctorInst.tokenPdf as { renderPdf(d: string): Promise<string> }).renderPdf('c6')).toBe(
      'HEAVY_PDF_ENGINE_MARKER_999:standard:c6'
    );
    expect(await (ctorInst.tokenFastPdf as { renderPdf(d: string): Promise<string> }).renderPdf('c7')).toBe(
      'HEAVY_PDF_ENGINE_MARKER_999:fast:c7'
    );
    expect(ctorInst.missingLazy).toBeNull();
    expect(ctorInst.appTitle).toBe('sateen-angular-title');

    // Exercise ALL 4 Sateen field @Inject() forms on FieldInjectComponent
    const fieldInst = fieldFixture.componentInstance;
    expect((fieldInst.audit as { tag(): string }).tag()).toBe('primary-audit');
    expect((fieldInst.billing as { label(): string }).label()).toBe('eu-tier1-billing');
    expect(await (fieldInst.pdfField as { exportDoc(id: string): Promise<string> }).exportDoc('f1')).toBe(
      'HEAVY_PDF_ENGINE_MARKER_999:direct:f1'
    );
    expect(await (fieldInst.emailerField as { deliver(t: string): Promise<string> }).deliver('f2')).toBe(
      'delivered:f2'
    );
    expect(
      (await (fieldInst.loadSyncField as () => Promise<{ exportSync(n: string): string }>)()).exportSync('f3')
    ).toBe('HEAVY_PDF_ENGINE_MARKER_999:sync:f3');
    expect(await (fieldInst.namedFastField as { renderPdf(d: string): Promise<string> }).renderPdf('f4')).toBe(
      'HEAVY_PDF_ENGINE_MARKER_999:fast:f4'
    );
    expect(await (fieldInst.tokenPdfField as { renderPdf(d: string): Promise<string> }).renderPdf('f5')).toBe(
      'HEAVY_PDF_ENGINE_MARKER_999:standard:f5'
    );
    expect(await (fieldInst.tokenFastField as { renderPdf(d: string): Promise<string> }).renderPdf('f6')).toBe(
      'HEAVY_PDF_ENGINE_MARKER_999:fast:f6'
    );
    expect(fieldInst.missingUndef).toBeUndefined();
    expect(fieldInst.missingNull).toBeNull();
    expect(fieldInst.missingAsync).toBeUndefined();

    // Verify bridge.hasByName / bridge.getLazyProxyByName errors & RouteScopeBridgeController delegation
    expect(bridge.hasByName('AsyncPdfExporter')).toBe(true);
    expect(bridge.hasByName('UnboundAsyncFeature')).toBe(false);
    expect(() => bridge.getLazyProxyByName('UnboundAsyncFeature')).toThrowError(CdiDeploymentError);

    const routeEnv = ngCore.createEnvironmentInjector(
      [provideCdiRouteScope()],
      TestBed.inject(ngCore.EnvironmentInjector)
    );
    const routeBridge = routeEnv.get(CDI_CONTAINER_BRIDGE);
    expect(routeBridge.hasByName('AsyncPdfExporter')).toBe(true);
    const routeProxy = routeBridge.getLazyProxyByName<{ renderPdf(d: string): Promise<string> }>('AsyncPdfExporter');
    expect(await routeProxy.renderPdf('route-1')).toBe('HEAVY_PDF_ENGINE_MARKER_999:standard:route-1');
    routeEnv.destroy();
  }, 20_000);

  it('supports Tier 1 transparent @Lazy(), Tier 2 Lazy<T>, Tier 3 AsyncProvider<T>, @Alternative() overrides, and optional contract tokens in TestDeployment + TestBed', async () => {
    await using deployment = await TestDeployment.create()
      .addClasses(
        HeavyAsyncPdfExporter,
        FastAsyncPdfExporter,
        LazySmtpAsyncMailer,
        DependentAsyncReportCounter,
        EagerAsyncNotificationClient,
        SyncHeavySpreadsheetExporter
      )
      .addAlternatives(FakeAsyncPdfExporter)
      .boot();

    TestBed.configureTestingModule({
      imports: [TestBedLazyHostComponent],
      providers: [provideTestDeployment(deployment, { tokens: [ASYNC_PDF_CONTRACT, AbstractAsyncMailer] })]
    });

    const fixture = TestBed.createComponent(TestBedLazyHostComponent);
    const comp = fixture.componentInstance;

    // Zero lazy instantiations before invoking async methods!
    expect(lazyInstantiationTracker.pdfCreated).toBe(0);
    expect(lazyInstantiationTracker.altPdfCreated).toBe(0);
    expect(lazyInstantiationTracker.fastPdfCreated).toBe(0);
    expect(lazyInstantiationTracker.mailerCreated).toBe(0);
    expect(lazyInstantiationTracker.dependentCreated).toBe(0);
    expect(lazyInstantiationTracker.syncHeavyCreated).toBe(0);

    // Tier 1 transparent @Lazy() via defineContract (@Alternative override active!) and abstract class
    expect(await comp.transparentPdf.renderPdf('t1')).toBe('fake-pdf:t1');
    expect(lazyInstantiationTracker.altPdfCreated).toBe(1);
    expect(lazyInstantiationTracker.pdfCreated).toBe(0);

    expect(await comp.transparentMailer.sendReceipt('dev@acme.test')).toBe('sent:dev@acme.test');
    expect(lazyInstantiationTracker.mailerCreated).toBe(1);

    // Constructor @Inject(defineLazyContract) & @Inject(defineAsyncContract)
    expect(await comp.ctorLazyPdf.renderPdf('t2')).toBe('fake-pdf:t2');
    expect(await comp.ctorFastPdf.renderPdf('t3')).toBe('fast-pdf:t3');
    expect(lazyInstantiationTracker.fastPdfCreated).toBe(1);

    const sheet = await comp.loadSpreadsheet();
    expect(sheet.exportSync(42)).toBe('xlsx:42');
    expect(lazyInstantiationTracker.syncHeavyCreated).toBe(1);

    // Optional missing contract tokens return null cleanly
    expect(comp.missingOptionalSync).toBeNull();
    expect(comp.missingOptionalLazy).toBeNull();
    expect(comp.missingOptionalAsync).toBeNull();

    // Bridge-level checks: getByName transparent proxy on concrete @Lazy() class + qualified specialization + @Dependent() memoization + eager Lazy<T>
    const bridge = TestBed.inject(CDI_CONTAINER_BRIDGE);
    expect(bridge.hasByName('AsyncPdfExporter')).toBe(true);
    expect(bridge.hasByName('AsyncPdfExporter', 'fast')).toBe(true);
    expect(bridge.hasByName('NonExistentContract')).toBe(false);

    const fastByName = bridge.getByName<AsyncPdfExporter>('AsyncPdfExporter', 'fast');
    expect(await fastByName.renderPdf('t4')).toBe('fast-pdf:t4');

    const depProxy1 = bridge.getByName<{ nextId(): Promise<number> }>('DependentAsyncReportCounter');
    const depProxy2 = bridge.getLazyProxyByName<{ nextId(): Promise<number> }>('DependentAsyncReportCounter');
    expect(await depProxy1.nextId()).toBe(1);
    expect(await depProxy1.nextId()).toBe(1);
    expect(await depProxy2.nextId()).toBe(2);

    const eagerLazyProxy = bridge.getLazyProxyByName<{ notify(c: string): Promise<string> }>(
      'EagerAsyncNotificationClient'
    );
    expect(await eagerLazyProxy.notify('sms')).toBe('notified:sms');

    // Non-100%-async @Lazy() bean still rejects synchronous resolution with LAZY_SYNC_INJECTION
    expect(() => bridge.get(SyncHeavySpreadsheetExporter)).toThrowError(/\[CDI:LAZY_SYNC_INJECTION\]/);
    expect(() => bridge.getByName('SyncHeavySpreadsheetExporter')).toThrowError(/\[CDI:LAZY_SYNC_INJECTION\]/);
    expect(() => bridge.getLazyProxyByName('MissingBean')).toThrowError(CdiDeploymentError);
    expect(() => bridge.getLazyProxyByName('MissingBean', 'qual')).toThrowError(CdiDeploymentError);

    // Present optional tokens resolve properly when binding exists
    const optPresentSync = defineAngularContract<AsyncPdfExporter>('AsyncPdfExporter', { optional: true });
    const optPresentLazy = defineLazyContract<AsyncPdfExporter>('AsyncPdfExporter', { optional: true });
    const optPresentAsync = defineAsyncContract<SyncHeavySpreadsheetExporter>('SyncHeavySpreadsheetExporter', {
      optional: true
    });
    expect(await TestBed.inject(optPresentSync).renderPdf('opt-s')).toBe('fake-pdf:opt-s');
    expect(await TestBed.inject(optPresentLazy).renderPdf('opt-l')).toBe('fake-pdf:opt-l');
    expect((await TestBed.inject(optPresentAsync)()).exportSync(7)).toBe('xlsx:7');

    // Missing CDI_CONTAINER_BRIDGE behavior for required vs optional contract tokens
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({});
    expect(TestBed.inject(SYNC_OPTIONAL_MISSING_TOKEN)).toBeNull();
    expect(TestBed.inject(LAZY_OPTIONAL_MISSING_TOKEN)).toBeNull();
    expect(TestBed.inject(ASYNC_OPTIONAL_MISSING_TOKEN)).toBeNull();
    expect(() => TestBed.inject(LAZY_PDF_INJECTION_TOKEN)).toThrowError(CdiDeploymentError);
    expect(() => TestBed.inject(LAZY_FAST_PDF_TOKEN)).toThrowError(CdiDeploymentError);
    expect(() => TestBed.inject(ASYNC_SPREADSHEET_TOKEN)).toThrowError();
  });

  it('preserves identical pre-ngtsc rewriting and static-import pruning across Vite/Vitest, Jest (CommonJS), esbuild, and Webpack loaders', async () => {
    const ws = createRealLazyWorkspace();
    tempDirs.push(ws.rootDir);

    const ctorSource = fs.readFileSync(ws.componentCtorPath, 'utf8');
    const fieldSource = fs.readFileSync(ws.componentFieldPath, 'utf8');

    // 1. Vite / Vitest plugin
    const vitePlugin = sateenAngularVitePlugin({ rootDir: ws.rootDir, runCodegen: false });
    const viteCtor = vitePlugin.transform(ctorSource, ws.componentCtorPath);
    const viteField = vitePlugin.transform(fieldSource, ws.componentFieldPath);
    expect(viteCtor).not.toBeNull();
    expect(viteField).not.toBeNull();
    expect(viteCtor?.code).not.toContain('@Lazy(');
    expect(viteField?.code).not.toContain('@Inject(');

    // 2. Jest ts-jest CommonJS transformer
    const jestTx = jestFactory({ configSet: { rootDir: ws.rootDir } });
    const jestCtorJs = transpileCommonJs(ctorSource, ws.componentCtorPath, [jestTx]);
    const jestFieldJs = transpileCommonJs(fieldSource, ws.componentFieldPath, [jestTx]);
    expect(jestCtorJs).not.toContain('lazy-beans');
    expect(jestCtorJs).toContain('defineLazyContract');
    expect(jestFieldJs).not.toContain('lazy-beans');
    expect(jestFieldJs).toContain('getLazyProxyByName');

    // 3. Webpack pre-ngtsc loader
    const webpackCode = cdiPreNgtscWebpackLoader.call(
      {
        resourcePath: ws.componentFieldPath,
        getOptions: () => ({ rootDir: ws.rootDir })
      },
      fieldSource
    );
    expect(webpackCode).not.toContain('@Inject(');
    expect(webpackCode).toContain('getLazyProxyByName');

    // 4. esbuild plugin
    const esbuildPlugin = createAngularCdiEsbuildPlugin({ rootDir: ws.rootDir });
    let loadedContents = '';
    esbuildPlugin.setup({
      onStart: cb => {
        cb();
      },
      onLoad: (_opts, cb) => {
        const res = cb({ path: ws.componentCtorPath }) as { readonly contents?: string } | undefined;
        loadedContents = res?.contents ?? '';
      }
    });
    expect(loadedContents).toContain('defineLazyContract');
    expect(loadedContents).not.toContain('@Lazy(');
  });

  it('covers edge cases in AngularDecoratedMemberRewriter, AngularInjectCallRewriter, and AngularTransformCatalog', () => {
    const catalog = createAngularTransformCatalog({
      contracts: ['RemoteContract'],
      lazyBeans: ['ExplicitLazyBean']
    });
    const overlayPath = path.resolve('/virtual/overlay-lazy.ts');
    catalog.refreshFile(overlayPath, {
      sourceText: `
        import { Lazy, Singleton } from '@sateen/cdi';
        @Lazy() @Singleton() export class OverlayLazyBean { async run(): Promise<void> {} }
      `
    });

    // Edge cases: namespace imports, @Qualifier('str'), @Injectable() @Singleton() skip, non-Angular class skip,
    // untyped @Inject(TOKEN), Any<T>/Default<T>/parenthesized types, explicit lazyBeans, overlay lazy bean, local @Lazy() class
    const edgeSource = `
      import * as ngCore from '@angular/core';
      import * as cdi from '@sateen/cdi';
      import { defineContract, Inject, Lazy, Named, Qualifier, Singleton, type Any, type Default, type AsyncProvider } from '@sateen/cdi';
      import * as remoteNs from './remote';
      import { RemoteContract } from './remote';
      import { ExplicitLazyBean } from './explicit-lazy';
      import { OverlayLazyBean } from './overlay-lazy';
      import { RegularService, PlainAngularToken } from './regular';

      const LOCAL_CONTRACT = defineContract<RemoteContract>('RemoteContract', { qualifier: 'local-q' });
      const LOCAL_GENERIC_CONTRACT = defineContract<Map<string, number>>('TypedMap');

      @Lazy()
      @Singleton()
      export class LocalLazyBean {
        public async ping(): Promise<string> {
          return 'pong';
        }
      }

      // Non-Angular class: must stay untouched
      export class PlainClass {
        public constructor(@ngCore.Inject(RemoteContract) public readonly ignored: RemoteContract) {}
      }

      // CDI-managed @Injectable() @Singleton() bean: must stay untouched
      @ngCore.Injectable()
      @Singleton()
      export class ManagedCdiBean {
        @Inject() public readonly keptField!: RemoteContract;
      }

      // Angular class with no CDI rewrites: must stay untouched
      @ngCore.Directive({ standalone: true })
      export class PlainAngularDirective {
        public readonly plainProp = 123;
        public uninitializedProp!: string;
        bareProp!: string;
        public constructor(
          bareArg: string,
          public readonly plainParam: RegularService,
          @ngCore.Inject(PlainAngularToken) public readonly ngToken: RegularService,
          @ngCore.Inject(getDynamicToken().nested) public readonly dynToken: unknown
        ) {
          void bareArg;
        }
        public method(): void {}
      }

      function getDynamicToken(): { readonly nested: unknown } {
        return { nested: PlainAngularToken };
      }

      @ngCore.Pipe({ standalone: true, name: 'edge' })
      export class EdgeCasesPipe {
        public readonly localLazyCall = ngCore.inject(LocalLazyBean);
        public readonly explicitLazyCall = ngCore.inject(ExplicitLazyBean);
        public readonly overlayLazyCall = ngCore.inject(OverlayLazyBean);
        public readonly parenAsyncCall = ngCore.inject<(AsyncProvider<Any<Default<RemoteContract>>>)>();
        public readonly flagAsyncCall = ngCore.inject<AsyncProvider<RemoteContract>>({ self: true });
        public readonly optLazyWithFlag = ngCore.inject<Lazy<RemoteContract>>({ optional: true, self: true });
        public readonly tokenAsyncCall = ngCore.inject<AsyncProvider<RegularService>>(RegularService);

        @cdi.Inject() @cdi.Named('ns-field') public readonly nsField!: RegularService;
        @Inject() @Qualifier({ region: 'us', count: 2, enabled: true, archived: false }) public readonly objQualField!: RegularService;
        @Inject() @Qualifier({ quoted: 'ok' }) public readonly quotedQualField!: RegularService;
        @Inject() @Named() public readonly emptyNamedField!: RegularService;
        @Inject(LOCAL_CONTRACT) public readonly localTokenField: unknown;
        @Inject(LOCAL_GENERIC_CONTRACT) public readonly localGenericTokenField: unknown;
        @Inject(RegularService) public readonly untypedTokenField;
        @Inject() public readonly untypedNoToken;
        @ngCore.Input() public readonly nonCdiDecField!: string;
        @Inject() public readonly unknownNamedField!: cdi.Named<RegularService, string>;
        @Inject() public readonly nsTypedField!: cdi.Lazy<remoteNs.RemoteContract>;
        @Inject() public readonly undefUnionField!: RemoteContract | undefined;
        @Inject() public readonly nullUndefUnionField!: RemoteContract | null | undefined;
        @Inject() @cdi.Lazy() public readonly bareMethodlessField!: { run(): Promise<void> };

        public constructor(
          @ngCore.Inject(RemoteContract) @cdi.Lazy() @cdi.Named('ns-q') public readonly p1: RemoteContract,
          @ngCore.Inject(LOCAL_CONTRACT) public readonly p2: unknown,
          @ngCore.Inject(ExplicitLazyBean) public readonly p3,
          @ngCore.Inject(ExplicitLazyBean) @cdi.Optional() public readonly p4: ExplicitLazyBean = undefined as never,
          @ngCore.Inject(RemoteContract) @cdi.Named('dup') public readonly p5: cdi.Named<RemoteContract, 'dup'>,
          @ngCore.Inject(RemoteContract) @cdi.Qualifier({ tier: 2 }) public readonly p6: RemoteContract,
          @ngCore.Inject(RemoteContract) public readonly p7: RemoteContract,
          public readonly p8: string
        ) {}
      }

      const someVar = 'x';
      const computedKey = 'k';
    `;

    const res = transformAngularConsumerSource(edgeSource, {
      filePath: path.resolve('/virtual/edge.pipe.ts'),
      catalog
    });
    expect(res.changed).toBe(true);
    // PlainClass and ManagedCdiBean untouched
    expect(res.code).toMatch(/@Inject\(\)\s+public readonly keptField!: RemoteContract;/);
    // Local, explicit, and overlay lazy beans rewritten
    expect(res.code).toContain('getByName<LocalLazyBean>("LocalLazyBean")');
    expect(res.code).toContain('getByName<ExplicitLazyBean>("ExplicitLazyBean")');
    expect(res.code).toContain('getByName<OverlayLazyBean>("OverlayLazyBean")');
    // Local defineContract resolved cleanly
    expect(res.code).toContain('getByName<unknown>("RemoteContract", "local-q")');
    expect(res.code).toContain('getByName<unknown>("Map<string, number>")');
    // Namespace @cdi.Inject() + @cdi.Named('ns-field') lowered
    expect(res.code).toContain('getByName<RegularService>("RegularService", "ns-field")');
    expect(res.code).toContain('"@{archived=false,count=2,enabled=true,region=\\"us\\"}"');
    expect(res.code).toContain('"@{quoted=\\"ok\\"}"');
    // Symbol-only lookupName sanitization fallback for special-char names
    expect(res.code).toContain('defineLazyContract<RemoteContract>("RemoteContract", { qualifier: "ns-q" })');
    expect(res.code).toContain('defineAngularContract<unknown>("ExplicitLazyBean")');

    // Verify direct factory creation + early-exit for file with no Angular symbols at all
    const plainNoOp = transformAngularConsumerSource('export const x = 42;\n', {
      filePath: path.resolve('/virtual/plain.ts'),
      catalog
    });
    expect(plainNoOp.changed).toBe(false);

    // Verify non-symbol decorator expression (e.g. @(makeDec()) class) is ignored gracefully
    const weirdDec = transformAngularConsumerSource(
      `
        import { Component } from '@angular/core';
        @(getDec())
        @Component({ standalone: true, template: '' })
        export class WeirdDecComp {
          @(getDec()) public readonly a!: string;
          public constructor(@(getDec()) public readonly b: string) {}
        }
        function getDec(): ClassDecorator & PropertyDecorator & ParameterDecorator { return (() => {}) as never; }
      `,
      { filePath: path.resolve('/virtual/weird.ts'), catalog }
    );
    expect(weirdDec.changed).toBe(false);

    // Also verify createAngularPreErasureTransformer directly works with catalog
    const sf = ts.createSourceFile(
      path.resolve('/virtual/direct.ts'),
      `import { Component, Inject } from '@angular/core';
       import { Lazy } from '@sateen/cdi';
       import { ExplicitLazyBean } from './explicit-lazy';
       @Component({ standalone: true, template: '' })
       export class DirectComp {
         public constructor(@Inject(ExplicitLazyBean) @Lazy() public readonly bean: ExplicitLazyBean) {}
       }`,
      ts.ScriptTarget.ES2022,
      true
    );
    const txOut = ts.transform(sf, [createAngularPreErasureTransformer({ catalog })]);
    const printed = ts.createPrinter().printFile(txOut.transformed[0]);
    txOut.dispose();
    expect(printed).toContain('defineLazyContract<ExplicitLazyBean>("ExplicitLazyBean")');
    expect(printed).not.toContain('@Lazy()');
  });
});
