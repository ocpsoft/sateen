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
import * as cdiContainer from '@sateen/cdi';
import { Singleton } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import * as esbuild from 'esbuild';
import ts from 'typescript';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type AngularArchitectHostPackages,
  ARCHITECT_BUILDER_SYMBOL,
  applyCdiToWebpackConfig,
  CdiAngularWebpackPlugin,
  CustomBuilderExtensionResolver,
  cdiPreNgtscWebpackLoader,
  createAngularCdiEsbuildPlugin,
  createCatalogFromCdiConfig,
  ensureAngularExtensionConfig,
  executeCdiApplicationBuilder,
  executeCdiBrowserBuilder,
  executeCdiDevServerBuilder,
  resolveLoaderPathFromModuleFile,
  runCdiApplicationBuilder,
  runCdiBrowserBuilder,
  runCdiDevServerBuilder,
  type WebpackCompilerLike,
  type WebpackConfigurationLike,
  type WebpackLoaderContextLike,
  WorkspaceAngularHostLoader,
  wrapArchitectBuilder
} from '../src/builders';
import { createAngularCdiExtension, createAngularTransformCatalog } from '../src/codegen';
import * as cdiPluginAngular from '../src/index';
import {
  createAngularJestTransformer,
  factory as jestAstTransformerFactory,
  name as jestTransformerName,
  version as jestTransformerVersion,
  withCdiJestConfig
} from '../src/jest';
import { provideTestDeployment } from '../src/testing';
import { sateenAngularVitePlugin } from '../src/vite';

const ANGULAR_PKG_DIR = path.resolve(import.meta.dirname, '..');

interface Order {
  readonly id: string;
  readonly amount: number;
}

interface PaymentGateway {
  authorize(order: Order): string;
}

interface Repository<EntityType> {
  load(id: string): EntityType;
}

@Singleton()
class LivePaymentGateway implements PaymentGateway {
  public authorize(order: Order): string {
    return `authorized:${order.id}:${order.amount}`;
  }
}

@Singleton()
class LiveOrderRepository implements Repository<Order> {
  public load(id: string): Order {
    return { id, amount: 250 };
  }
}

describe('Angular Architect builders, Jest AST transformer, and Vite/Vitest pre-erasure plugin', () => {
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

  function createTempWorkspace(prefix = 'sateen-ng-builders-'): string {
    const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const real = fs.realpathSync(raw);
    tempDirs.push(real);
    return real;
  }

  function writeStandardCdiAngularApp(appDir: string): {
    readonly portsPath: string;
    readonly beansPath: string;
    readonly componentPath: string;
  } {
    fs.mkdirSync(path.join(appDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'sample-ng-app', version: '1.0.0', type: 'module', sideEffects: false }, null, 2)
    );
    const portsPath = path.join(appDir, 'src/ports.ts');
    const beansPath = path.join(appDir, 'src/beans.ts');
    const componentPath = path.join(appDir, 'src/order-summary.component.ts');

    fs.writeFileSync(
      portsPath,
      `
      export interface Order {
        readonly id: string;
        readonly amount: number;
      }

      export interface PaymentGateway {
        authorize(order: Order): string;
      }

      export interface Repository<EntityType> {
        load(id: string): EntityType;
      }
    `
    );
    fs.writeFileSync(
      beansPath,
      `
      import { Singleton } from '@sateen/cdi';
      import type { Order, PaymentGateway, Repository } from './ports';

      @Singleton()
      export class StripeOrderGateway implements PaymentGateway {
        public authorize(order: Order): string {
          return \`stripe:\${order.id}:\${order.amount}\`;
        }
      }

      @Singleton()
      export class SqlOrderRepository implements Repository<Order> {
        public load(id: string): Order {
          return { id, amount: 99 };
        }
      }
    `
    );
    fs.writeFileSync(
      componentPath,
      `
      import { Component, inject } from '@angular/core';
      import { PaymentGateway, Repository, type Order } from './ports';

      @Component({
        standalone: true,
        selector: 'app-order-summary',
        template: '<p class="order-out">{{ renderOrder() }}</p>'
      })
      export class OrderSummaryComponent {
        private readonly gateway = inject(PaymentGateway);
        private readonly orders = inject(Repository<Order>);

        public renderOrder(): string {
          const item = this.orders.load('ord-7');
          return this.gateway.authorize(item);
        }
      }
    `
    );
    return { portsPath, beansPath, componentPath };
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

  describe('builders.json manifest, JSON schemas, and runtime entrypoint isolation', () => {
    it('declares valid Architect builder entries, Draft-07 JSON schemas, package exports, and zero Node/compiler imports in browser runtime entrypoints', () => {
      const pkgJson = JSON.parse(fs.readFileSync(path.join(ANGULAR_PKG_DIR, 'package.json'), 'utf8')) as {
        readonly sideEffects: boolean;
        readonly builders: string;
        readonly files: readonly string[];
        readonly exports: Readonly<Record<string, unknown>>;
      };
      expect(pkgJson.sideEffects).toBe(false);
      expect(pkgJson.builders).toBe('./builders.json');
      expect(pkgJson.files).toContain('builders.json');
      expect(pkgJson.files).toContain('schemas');
      expect(pkgJson.exports['./builders']).toBeDefined();
      expect(pkgJson.exports['./jest']).toBeDefined();
      expect(pkgJson.exports['./vite']).toBeDefined();
      expect(pkgJson.exports['./builders.json']).toBe('./builders.json');

      const buildersManifest = JSON.parse(fs.readFileSync(path.join(ANGULAR_PKG_DIR, 'builders.json'), 'utf8')) as {
        readonly $schema: string;
        readonly builders: Readonly<
          Record<string, { readonly implementation: string; readonly schema: string; readonly description: string }>
        >;
      };
      expect(fs.existsSync(path.resolve(ANGULAR_PKG_DIR, buildersManifest.$schema))).toBe(true);

      for (const targetName of ['application', 'browser', 'dev-server']) {
        const entry = buildersManifest.builders[targetName];
        expect(entry).toBeDefined();
        expect(entry.description.length).toBeGreaterThan(10);
        const schemaPath = path.resolve(ANGULAR_PKG_DIR, entry.schema);
        expect(fs.existsSync(schemaPath)).toBe(true);
        const schemaJson = JSON.parse(fs.readFileSync(schemaPath, 'utf8')) as {
          readonly type: string;
          readonly additionalProperties: boolean;
          readonly properties: Readonly<Record<string, unknown>>;
        };
        expect(schemaJson.type).toBe('object');
        expect(schemaJson.additionalProperties).toBe(true);
        expect(schemaJson.properties.cdi).toBeDefined();
      }

      for (const runtimeRel of ['src/index.ts', 'src/testing.ts', 'src/zone.ts']) {
        const content = fs.readFileSync(path.join(ANGULAR_PKG_DIR, runtimeRel), 'utf8');
        expect(content).not.toMatch(/from\s+['"]node:/);
        expect(content).not.toMatch(/from\s+['"]typescript['"]/);
        expect(content).not.toMatch(/\.\/(?:builders|codegen|jest|vite|transform)/);
      }

      expect(executeCdiApplicationBuilder[ARCHITECT_BUILDER_SYMBOL]).toBe(true);
      expect(executeCdiBrowserBuilder[ARCHITECT_BUILDER_SYMBOL]).toBe(true);
      expect(executeCdiDevServerBuilder[ARCHITECT_BUILDER_SYMBOL]).toBe(true);
    });
  });

  describe('@sateen/plugin-angular:application builder and esbuild codePlugin', () => {
    it('generates .gen.ts and .ng.gen.ts on start, rewrites consumer TS/TSX files via esbuild onLoad, and delegates cleanly through Angular application builder', async () => {
      const appDir = createTempWorkspace('sateen-ng-esbuild-app-');
      const { componentPath } = writeStandardCdiAngularApp(appDir);
      const plainPath = path.join(appDir, 'src/plain-util.ts');
      const tsxPath = path.join(appDir, 'src/order-widget.tsx');
      fs.writeFileSync(plainPath, 'export const VERSION_LABEL = "1.0";\n');
      fs.writeFileSync(
        tsxPath,
        `
        import { inject } from '@angular/core';
        import { PaymentGateway } from './ports';
        export const loadWidgetGateway = () => inject(PaymentGateway);
      `
      );

      let forwardedOptions: Record<string, unknown> | undefined;
      let receivedPluginCount = 0;

      const hostPackages: AngularArchitectHostPackages = {
        loadApplicationBuilder: () => async (options, _ctx, extensions) => {
          forwardedOptions = options;
          const plugins = extensions?.codePlugins ?? [];
          receivedPluginCount = plugins.length;

          const bundle = await esbuild.build({
            entryPoints: [componentPath, plainPath, tsxPath],
            outdir: path.join(appDir, 'dist'),
            bundle: true,
            write: false,
            format: 'esm',
            external: ['@angular/*', '@sateen/*'],
            plugins: [
              ...(plugins as unknown as esbuild.Plugin[]),
              {
                name: 'empty-ports-runtime',
                setup(build) {
                  build.onLoad({ filter: /ports\.ts$/ }, () => ({ contents: 'export {};', loader: 'js' }));
                }
              }
            ]
          });
          return { success: bundle.outputFiles.length === 3 };
        },
        loadBrowserBuilder: () => () => ({ success: true }),
        loadDevServerBuilder: () => () => ({ success: true })
      };

      const customUserPlugin = { name: 'custom-user-plugin', setup() {} };
      const outputs: Record<string, unknown>[] = [];
      for await (const out of runCdiApplicationBuilder(
        {
          browser: 'src/main.ts',
          aot: true,
          cdi: { containerPrefix: 'Commerce' }
        },
        { workspaceRoot: appDir },
        { hostPackages, codePlugins: [customUserPlugin] }
      )) {
        outputs.push(out);
      }

      expect(outputs).toEqual([{ success: true }]);
      expect(forwardedOptions).toEqual({ browser: 'src/main.ts', aot: true });
      expect(receivedPluginCount).toBe(2);
      expect(fs.existsSync(path.join(appDir, 'src/.cdi/index.gen.ts'))).toBe(true);
      expect(fs.existsSync(path.join(appDir, 'src/.cdi/angular.ng.gen.ts'))).toBe(true);
      expect(fs.readFileSync(path.join(appDir, 'src/.cdi/angular.ng.gen.ts'), 'utf8')).toContain('provideCommerceCdi');

      // Direct onLoad guard checks for .d.ts, .gen.ts, and node_modules paths
      const directPlugin = createAngularCdiEsbuildPlugin({ rootDir: appDir });
      let registeredOnLoad:
        | ((args: { readonly path: string }) => { readonly contents: string; readonly loader: string } | undefined)
        | undefined;
      directPlugin.setup({
        onStart() {},
        onLoad(_opts, cb) {
          registeredOnLoad = cb;
        }
      });
      expect(registeredOnLoad?.({ path: path.join(appDir, 'src/types.d.ts') })).toBeUndefined();
      expect(registeredOnLoad?.({ path: path.join(appDir, 'src/cdi-container.gen.ts') })).toBeUndefined();
      expect(registeredOnLoad?.({ path: path.join(appDir, 'node_modules/pkg/index.ts') })).toBeUndefined();
      expect(registeredOnLoad?.({ path: plainPath })).toBeUndefined();
      expect(registeredOnLoad?.({ path: tsxPath })?.loader).toBe('tsx');
    });

    it('resolves host packages from workspace node_modules via WorkspaceAngularHostLoader and surfaces actionable errors when missing', async () => {
      const emptyDir = createTempWorkspace('sateen-ng-missing-host-');
      fs.writeFileSync(path.join(emptyDir, 'package.json'), JSON.stringify({ name: 'empty-ws', version: '1.0.0' }));
      const missingLoader = new WorkspaceAngularHostLoader(emptyDir);
      expect(() => missingLoader.loadApplicationBuilder()).toThrow(/\[CDI:ANGULAR_BUILDER_HOST_MISSING\]/);
      expect(() => missingLoader.loadBrowserBuilder()).toThrow(/\[CDI:ANGULAR_BUILDER_HOST_MISSING\]/);
      expect(() => missingLoader.loadDevServerBuilder()).toThrow(/\[CDI:ANGULAR_BUILDER_HOST_MISSING\]/);

      // Populate real resolvable CommonJS packages inside workspace node_modules and execute default Architect handlers directly
      const wsDir = createTempWorkspace('sateen-ng-present-host-');
      writeStandardCdiAngularApp(wsDir);
      const ngBuildDir = path.join(wsDir, 'node_modules/@angular/build');
      const buildNgDir = path.join(wsDir, 'node_modules/@angular-devkit/build-angular');
      const archDir = path.join(wsDir, 'node_modules/@angular-devkit/architect');
      fs.mkdirSync(ngBuildDir, { recursive: true });
      fs.mkdirSync(buildNgDir, { recursive: true });
      fs.mkdirSync(archDir, { recursive: true });

      fs.writeFileSync(
        path.join(ngBuildDir, 'package.json'),
        JSON.stringify({ name: '@angular/build', main: 'index.js' })
      );
      fs.writeFileSync(
        path.join(ngBuildDir, 'index.js'),
        'module.exports = { buildApplication: async function*() { yield { success: true, engine: "ng-build" }; } };'
      );

      fs.writeFileSync(
        path.join(buildNgDir, 'package.json'),
        JSON.stringify({ name: '@angular-devkit/build-angular', main: 'index.js' })
      );
      fs.writeFileSync(
        path.join(buildNgDir, 'index.js'),
        'module.exports = { executeBrowserBuilder: (_o, _c, t) => ({ success: true, cfg: t.webpackConfiguration({}) }), executeDevServerBuilder: (_o, _c, t, e) => ({ success: true, cfg: t.webpackConfiguration({}), plugins: e.buildPlugins.length }) };'
      );

      fs.writeFileSync(
        path.join(archDir, 'package.json'),
        JSON.stringify({ name: '@angular-devkit/architect', main: 'index.js' })
      );
      fs.writeFileSync(
        path.join(archDir, 'index.js'),
        'module.exports = { createBuilder: (fn) => ({ handler: fn, createdByArchitect: true }) };'
      );

      const appHandler = executeCdiApplicationBuilder.handler as (
        input: Record<string, unknown>,
        ctx: { readonly workspaceRoot: string }
      ) => AsyncIterable<{ readonly success: boolean }>;
      const appItems: { readonly success: boolean }[] = [];
      for await (const item of appHandler({ browser: 'src/main.ts' }, { workspaceRoot: wsDir })) {
        appItems.push(item);
      }
      expect(appItems).toEqual([{ success: true, engine: 'ng-build' }]);

      const browserHandler = executeCdiBrowserBuilder.handler as (
        input: Record<string, unknown>,
        ctx: { readonly workspaceRoot: string }
      ) => { readonly success: boolean };
      expect(browserHandler({ main: 'src/main.ts' }, { workspaceRoot: wsDir }).success).toBe(true);

      const devServerHandler = executeCdiDevServerBuilder.handler as (
        input: Record<string, unknown>,
        ctx: { readonly workspaceRoot: string }
      ) => { readonly success: boolean; readonly plugins: number };
      expect(devServerHandler({ buildTarget: 'app:build' }, { workspaceRoot: wsDir }).plugins).toBe(1);

      const wrappedWithRealArchitect = wrapArchitectBuilder(
        (opts: Record<string, unknown>) => ({ success: Boolean(opts) }),
        {
          resolveFrom: path.join(wsDir, 'package.json')
        }
      );
      expect((wrappedWithRealArchitect as { readonly createdByArchitect?: boolean }).createdByArchitect).toBe(true);

      // Separate workspace verifying fallback to @angular-devkit/build-angular (buildApplication + buildWebpackBrowser)
      const fallbackDir = createTempWorkspace('sateen-ng-fallback-devkit-');
      fs.writeFileSync(
        path.join(fallbackDir, 'package.json'),
        JSON.stringify({ name: 'fallback-ws', version: '1.0.0' })
      );
      const fbDevkitDir = path.join(fallbackDir, 'node_modules/@angular-devkit/build-angular');
      fs.mkdirSync(fbDevkitDir, { recursive: true });
      fs.writeFileSync(
        path.join(fbDevkitDir, 'package.json'),
        JSON.stringify({ name: '@angular-devkit/build-angular', main: 'index.js' })
      );
      fs.writeFileSync(
        path.join(fbDevkitDir, 'index.js'),
        'module.exports = { buildWebpackBrowser: () => ({ success: true }), buildApplication: async function*() { yield { success: true }; } };'
      );
      const fallbackLoader = new WorkspaceAngularHostLoader(fallbackDir);
      expect(typeof fallbackLoader.loadApplicationBuilder()).toBe('function');
      expect(typeof fallbackLoader.loadBrowserBuilder()).toBe('function');

      // Separate workspace verifying @angular/build fallback for executeDevServerBuilder
      const ngDevServerDir = createTempWorkspace('sateen-ng-devserver-only-');
      fs.writeFileSync(
        path.join(ngDevServerDir, 'package.json'),
        JSON.stringify({ name: 'ngdev-ws', version: '1.0.0' })
      );
      const onlyNgBuildDir = path.join(ngDevServerDir, 'node_modules/@angular/build');
      fs.mkdirSync(onlyNgBuildDir, { recursive: true });
      fs.writeFileSync(
        path.join(onlyNgBuildDir, 'package.json'),
        JSON.stringify({ name: '@angular/build', main: 'index.js' })
      );
      fs.writeFileSync(
        path.join(onlyNgBuildDir, 'index.js'),
        'module.exports = { executeDevServerBuilder: () => ({ success: true }) };'
      );
      expect(typeof new WorkspaceAngularHostLoader(ngDevServerDir).loadDevServerBuilder()).toBe('function');

      // Verify ensureAngularExtensionConfig idempotency and createCatalogFromCdiConfig pointcut/catalog resolution
      const preConfiguredExt = createAngularCdiExtension();
      const dedupedCfg = ensureAngularExtensionConfig({ extensions: [preConfiguredExt] }, { rootDir: emptyDir });
      expect(dedupedCfg.extensions?.length).toBe(1);

      const explicitCat = createAngularTransformCatalog();
      expect(createCatalogFromCdiConfig(undefined, { catalog: explicitCat })).toBe(explicitCat);
      expect(
        createCatalogFromCdiConfig({ angular: { componentPointcuts: [{ name: 'a' }] } }).componentPointcuts.length
      ).toBe(1);
      expect(
        createCatalogFromCdiConfig({ plugins: { angular: { componentPointcuts: [{ name: 'b' }] } } }).componentPointcuts
          .length
      ).toBe(1);
    });
  });

  describe('@sateen/plugin-angular:browser and dev-server builders, CdiAngularWebpackPlugin, and pre-ngtsc loader', () => {
    it('wires pre-ngtsc Webpack loader and beforeCompile/watchRun incremental hooks across browser and dev-server builders', async () => {
      const appDir = createTempWorkspace('sateen-ng-webpack-app-');
      const { componentPath } = writeStandardCdiAngularApp(appDir);

      let beforeCompileCb: (() => void) | undefined;
      let watchRunCb: ((comp: WebpackCompilerLike) => void) | undefined;

      const fakeWebpackCompiler: WebpackCompilerLike = {
        hooks: {
          beforeCompile: {
            tap(_name, cb) {
              beforeCompileCb = cb;
            }
          },
          watchRun: {
            tap(_name, cb) {
              watchRunCb = cb;
            }
          }
        }
      };

      let capturedBrowserWebpackConfig: WebpackConfigurationLike | undefined;
      const hostPackages: AngularArchitectHostPackages = {
        loadApplicationBuilder: () =>
          async function* () {
            yield { success: true };
          },
        loadBrowserBuilder: () => (_options, _ctx, transforms) => {
          const initialConfig: WebpackConfigurationLike = {
            module: {
              rules: [{ loader: '@ngtools/webpack' }]
            },
            plugins: []
          };
          const next = transforms?.webpackConfiguration?.(initialConfig);
          capturedBrowserWebpackConfig = next as WebpackConfigurationLike;
          return { success: true };
        },
        loadDevServerBuilder: () => (_options, _ctx, transforms, extensions) => {
          const webpackCfg = transforms?.webpackConfiguration?.({}) as WebpackConfigurationLike;
          return {
            success: true,
            ruleCount: webpackCfg.module?.rules?.length ?? 0,
            buildPluginCount: extensions?.buildPlugins?.length ?? 0
          };
        }
      };

      const browserOut = await runCdiBrowserBuilder(
        { main: 'src/main.ts', cdi: { containerPrefix: 'BrowserApp' } },
        { workspaceRoot: appDir },
        {
          hostPackages,
          webpackConfiguration: cfg => ({
            ...cfg,
            plugins: [...(cfg.plugins ?? []), { apply() {} }]
          })
        }
      );
      expect(browserOut).toEqual({ success: true });
      expect(capturedBrowserWebpackConfig).toBeDefined();

      // Pre-enforced CDI loader rule sits BEFORE @ngtools/webpack!
      const rules = capturedBrowserWebpackConfig?.module?.rules ?? [];
      expect(rules.length).toBe(2);
      expect((rules[0] as { readonly enforce?: string }).enforce).toBe('pre');
      expect((rules[1] as { readonly loader?: string }).loader).toBe('@ngtools/webpack');

      // Attach CdiAngularWebpackPlugin to compiler and run cold beforeCompile + incremental watchRun
      const cdiWebpackPlugin = (capturedBrowserWebpackConfig?.plugins ?? []).find(
        p => p instanceof CdiAngularWebpackPlugin
      ) as CdiAngularWebpackPlugin;
      expect(cdiWebpackPlugin).toBeDefined();
      cdiWebpackPlugin.apply(fakeWebpackCompiler);

      // Cold compile generates .cdi/index.gen.ts + .cdi/angular.ng.gen.ts
      beforeCompileCb?.();
      expect(fs.existsSync(path.join(appDir, 'src/.cdi/index.gen.ts'))).toBe(true);
      expect(fs.existsSync(path.join(appDir, 'src/.cdi/angular.ng.gen.ts'))).toBe(true);

      // Watch cycle with modified + removed .ts files updates incrementally and skips redundant full beforeCompile
      const extraPortPath = path.join(appDir, 'src/live-invoice.ts');
      fs.writeFileSync(extraPortPath, 'export interface InvoiceGateway { send(): string; }\n');
      watchRunCb?.({
        ...fakeWebpackCompiler,
        modifiedFiles: new Set([
          extraPortPath,
          path.join(appDir, 'src/cdi-container.gen.ts'),
          path.join(appDir, 'styles.css')
        ]),
        removedFiles: new Set([path.join(appDir, 'src/deleted-bean.ts')])
      });
      beforeCompileCb?.();

      // Empty watch cycle falls through to beforeCompile cleanly
      watchRunCb?.(fakeWebpackCompiler);
      beforeCompileCb?.();

      // Execute cdiPreNgtscWebpackLoader on component, untouched, .d.ts, .gen.ts, and node_modules files
      const preRuleUse = (rules[0] as { readonly use: readonly { readonly options: Record<string, unknown> }[] })
        .use[0];
      const runLoader = (resourcePath: string, content: string): string => {
        const loaderCtx: WebpackLoaderContextLike = {
          resourcePath,
          getOptions: () => preRuleUse.options
        };
        return cdiPreNgtscWebpackLoader.call(loaderCtx, content);
      };

      const rawComponentCode = fs.readFileSync(componentPath, 'utf8');
      const transformedComponentCode = runLoader(componentPath, rawComponentCode);
      expect(transformedComponentCode).toContain('CDI_CONTAINER_BRIDGE');
      expect(transformedComponentCode).toContain('"PaymentGateway"');
      expect(transformedComponentCode).toContain('"Repository<Order>"');

      expect(runLoader(path.join(appDir, 'src/types.d.ts'), 'export interface X {}')).toBe('export interface X {}');
      expect(runLoader(path.join(appDir, 'src/cdi-container.gen.ts'), 'export const a = 1;')).toBe(
        'export const a = 1;'
      );
      expect(runLoader(path.join(appDir, 'node_modules/lib/index.ts'), 'export const b = 2;')).toBe(
        'export const b = 2;'
      );

      // Also verify loader works standalone with { rootDir } (plus cache hit), { catalog }, and empty options + resolveLoaderPathFromModuleFile
      const standaloneLoaderCtx: WebpackLoaderContextLike = {
        resourcePath: componentPath,
        getOptions: () => ({ rootDir: appDir })
      };
      expect(cdiPreNgtscWebpackLoader.call(standaloneLoaderCtx, rawComponentCode)).toContain('"PaymentGateway"');
      expect(cdiPreNgtscWebpackLoader.call(standaloneLoaderCtx, rawComponentCode)).toContain('"PaymentGateway"');

      const catalogLoaderCtx: WebpackLoaderContextLike = {
        resourcePath: componentPath,
        getOptions: () => ({ catalog: createAngularTransformCatalog({ rootDir: appDir }) })
      };
      expect(cdiPreNgtscWebpackLoader.call(catalogLoaderCtx, rawComponentCode)).toContain('"Repository<Order>"');

      const emptyOptsLoaderCtx: WebpackLoaderContextLike = {
        resourcePath: componentPath,
        getOptions: () => ({})
      };
      expect(typeof cdiPreNgtscWebpackLoader.call(emptyOptsLoaderCtx, 'export const v = 1;')).toBe('string');

      expect(resolveLoaderPathFromModuleFile('/pkg/dist/builders/browser.cjs')).toBe(
        path.join('/pkg/dist/builders', 'webpack-loader.cjs')
      );
      expect(resolveLoaderPathFromModuleFile('/pkg/dist/builders.js')).toBe(
        path.join('/pkg/dist', 'builders', 'webpack-loader.cjs')
      );

      // Verify dev-server builder wires both Webpack configuration transform AND esbuild buildPlugins
      const extraDevPlugin = createAngularCdiEsbuildPlugin({ rootDir: appDir });
      const devServerOut = await runCdiDevServerBuilder(
        { buildTarget: 'app:build', cdi: { containerPrefix: 'DevApp' } },
        { workspaceRoot: appDir },
        {
          hostPackages,
          buildPlugins: [extraDevPlugin],
          webpackConfiguration: cfg => cfg
        }
      );
      expect(devServerOut).toEqual({
        success: true,
        ruleCount: 1,
        buildPluginCount: 2
      });

      // Verify applyCdiToWebpackConfig directly on an empty config object
      const minimalWebpackCfg = applyCdiToWebpackConfig({}, { rootDir: appDir });
      expect(minimalWebpackCfg.module?.rules?.length).toBe(1);
      expect(minimalWebpackCfg.plugins?.length).toBe(1);
    });
  });

  describe('declarative builder delegation, webpackConfig chaining, and esbuildPlugins loading', () => {
    it('resolves Architect package:builder strings, module references, sync/async webpackConfig modules, and esbuildPlugins across application, browser, and dev-server builders', async () => {
      for (const [schemaFile, expectedProps] of [
        ['schemas/application.schema.json', ['delegate', 'esbuildPlugins']],
        ['schemas/browser.schema.json', ['delegate', 'webpackConfig']],
        ['schemas/dev-server.schema.json', ['delegate', 'webpackConfig', 'esbuildPlugins']]
      ] as const) {
        const schemaJson = JSON.parse(fs.readFileSync(path.join(ANGULAR_PKG_DIR, schemaFile), 'utf8')) as {
          readonly properties: {
            readonly cdi: { readonly properties: Readonly<Record<string, unknown>> };
          };
        };
        for (const prop of expectedProps) {
          expect(schemaJson.properties.cdi.properties[prop]).toBeDefined();
        }
      }

      const wsDir = createTempWorkspace('sateen-ng-declarative-delegate-');
      writeStandardCdiAngularApp(wsDir);
      fs.mkdirSync(path.join(wsDir, 'tools'), { recursive: true });

      // 1. Custom Architect builder package (@acme/custom-builders) + npm esbuild plugin package (@acme/esbuild-addon)
      const customPkgDir = path.join(wsDir, 'node_modules/@acme/custom-builders');
      const addonPkgDir = path.join(wsDir, 'node_modules/@acme/esbuild-addon');
      const noBuildersPkgDir = path.join(wsDir, 'node_modules/@acme/no-builders-field');
      fs.mkdirSync(customPkgDir, { recursive: true });
      fs.mkdirSync(addonPkgDir, { recursive: true });
      fs.mkdirSync(noBuildersPkgDir, { recursive: true });

      fs.writeFileSync(
        path.join(customPkgDir, 'package.json'),
        JSON.stringify({ name: '@acme/custom-builders', version: '1.0.0', builders: './builders.json' }, null, 2)
      );
      fs.writeFileSync(
        path.join(customPkgDir, 'builders.json'),
        JSON.stringify(
          {
            builders: {
              application: {
                implementation: './app-builder.cjs',
                schema: './schema.json',
                description: 'Custom application delegate'
              },
              browser: {
                implementation: './webpack-builders.cjs#customBrowser',
                schema: './schema.json',
                description: 'Custom webpack browser delegate'
              }
            }
          },
          null,
          2
        )
      );
      fs.writeFileSync(
        path.join(customPkgDir, 'app-builder.cjs'),
        `module.exports = {
          handler: async function*(opts, _ctx, ext) {
            yield {
              success: true,
              delegate: 'acme-application',
              forwardedKeys: Object.keys(opts),
              pluginNames: (ext && ext.codePlugins ? ext.codePlugins : []).map(p => p.name)
            };
          }
        };\n`
      );
      fs.writeFileSync(
        path.join(customPkgDir, 'webpack-builders.cjs'),
        `exports.customBrowser = (opts, _ctx, transforms) => {
          const cfg = transforms.webpackConfiguration({ plugins: [] });
          return { success: true, delegate: 'acme-browser', cfg, forwardedKeys: Object.keys(opts) };
        };\n`
      );

      fs.writeFileSync(
        path.join(addonPkgDir, 'package.json'),
        JSON.stringify({ name: '@acme/esbuild-addon', main: 'index.cjs' })
      );
      fs.writeFileSync(
        path.join(addonPkgDir, 'index.cjs'),
        `module.exports = { name: 'acme-npm-addon', setup() {} };\n`
      );

      fs.writeFileSync(
        path.join(noBuildersPkgDir, 'package.json'),
        JSON.stringify({ name: '@acme/no-builders-field', version: '1.0.0' })
      );

      // 2. Workspace-relative esbuild plugins (default object export + options-receiving factory) & sync/async webpackConfig files & local delegates
      fs.writeFileSync(
        path.join(wsDir, 'tools/default-esbuild-plugin.cjs'),
        `exports.default = { name: 'local-default-plugin', setup() {} };\n`
      );
      fs.writeFileSync(
        path.join(wsDir, 'tools/factory-esbuild-plugin.cjs'),
        `module.exports = (opts) => ({ name: 'factory-for-' + opts.browser, setup() {} });\n`
      );
      fs.writeFileSync(
        path.join(wsDir, 'webpack.extra.cjs'),
        `module.exports = (config, options) => ({
          ...config,
          extraTag: 'sync-for-' + options.main,
          cdiRulePreseeded: Array.isArray(config.module && config.module.rules) && config.module.rules.length === 1
        });\n`
      );
      fs.writeFileSync(
        path.join(wsDir, 'webpack.async.cjs'),
        `exports.default = async (config, options) => ({
          ...config,
          asyncTarget: options.buildTarget,
          cdiPluginCount: (config.plugins || []).length
        });\n`
      );
      fs.writeFileSync(
        path.join(wsDir, 'tools/custom-dev-server.cjs'),
        `exports.serveCustom = async (opts, _ctx, transforms, extensions) => {
          const resolvedCfg = await transforms.webpackConfiguration({});
          return {
            success: true,
            delegate: 'local-dev-server',
            forwardedKeys: Object.keys(opts),
            resolvedCfg,
            pluginNames: extensions.buildPlugins.map(p => p.name)
          };
        };\n`
      );
      fs.writeFileSync(
        path.join(wsDir, 'tools/default-fn-delegate.cjs'),
        `module.exports = () => ({ success: true, kind: 'raw-default-fn' });\n`
      );
      fs.writeFileSync(
        path.join(wsDir, 'tools/esm-default-wrapped-delegate.cjs'),
        `exports.default = { handler: () => ({ success: true, kind: 'wrapped-default' }) };\n`
      );

      // A. Application builder with '@acme/custom-builders:application' + declarative esbuildPlugins + programmatic codePlugins
      const appResults: Record<string, unknown>[] = [];
      for await (const item of runCdiApplicationBuilder(
        {
          browser: 'src/main.ts',
          cdi: {
            containerPrefix: 'CustomApp',
            delegate: '@acme/custom-builders:application',
            esbuildPlugins: ['./tools/default-esbuild-plugin.cjs', path.join(wsDir, 'tools/factory-esbuild-plugin.cjs')]
          }
        },
        { workspaceRoot: wsDir },
        { codePlugins: [{ name: 'programmatic-tail-plugin', setup() {} }] }
      )) {
        appResults.push(item);
      }
      expect(appResults).toEqual([
        {
          success: true,
          delegate: 'acme-application',
          forwardedKeys: ['browser'],
          pluginNames: [
            'sateen-angular-esbuild',
            'local-default-plugin',
            'factory-for-src/main.ts',
            'programmatic-tail-plugin'
          ]
        }
      ]);

      // B. Browser builder with '@acme/custom-builders:browser' (#customBrowser) + sync webpackConfig + programmatic webpackConfiguration
      const browserOut = runCdiBrowserBuilder(
        {
          main: 'src/main.ts',
          cdi: {
            delegate: '@acme/custom-builders:browser',
            webpackConfig: './webpack.extra.cjs'
          }
        },
        { workspaceRoot: wsDir },
        {
          webpackConfiguration: cfg => ({ ...cfg, programmaticHookRan: true })
        }
      ) as {
        readonly success: boolean;
        readonly delegate: string;
        readonly forwardedKeys: readonly string[];
        readonly cfg: Record<string, unknown>;
      };
      expect(browserOut.success).toBe(true);
      expect(browserOut.delegate).toBe('acme-browser');
      expect(browserOut.forwardedKeys).toEqual(['main']);
      expect(browserOut.cfg.cdiRulePreseeded).toBe(true);
      expect(browserOut.cfg.extraTag).toBe('sync-for-src/main.ts');
      expect(browserOut.cfg.programmaticHookRan).toBe(true);

      // C. Dev-server builder with { module, export } delegate + async webpackConfig + npm esbuildPlugins + async programmatic webpackConfiguration
      const devOut = (await runCdiDevServerBuilder(
        {
          buildTarget: 'shop:build',
          cdi: {
            delegate: { module: './tools/custom-dev-server.cjs', export: 'serveCustom' },
            webpackConfig: './webpack.async.cjs',
            esbuildPlugins: ['@acme/esbuild-addon']
          }
        },
        { workspaceRoot: wsDir },
        {
          webpackConfiguration: async cfg => ({ ...cfg, asyncProgrammatic: true })
        }
      )) as {
        readonly success: boolean;
        readonly delegate: string;
        readonly forwardedKeys: readonly string[];
        readonly resolvedCfg: Record<string, unknown>;
        readonly pluginNames: readonly string[];
      };
      expect(devOut.success).toBe(true);
      expect(devOut.delegate).toBe('local-dev-server');
      expect(devOut.forwardedKeys).toEqual(['buildTarget']);
      expect(devOut.resolvedCfg.asyncTarget).toBe('shop:build');
      expect(devOut.resolvedCfg.cdiPluginCount).toBe(1);
      expect(devOut.resolvedCfg.asyncProgrammatic).toBe(true);
      expect(devOut.pluginNames).toEqual(['sateen-angular-esbuild', 'acme-npm-addon']);

      // D. Direct CustomBuilderExtensionResolver coverage for default exports & actionable error guards
      const resolver = new CustomBuilderExtensionResolver(wsDir);
      const rawDefaultFn = resolver.resolveDelegate<() => { readonly kind: string }>({
        module: './tools/default-fn-delegate.cjs'
      });
      expect(rawDefaultFn().kind).toBe('raw-default-fn');

      const wrappedDefaultFn = resolver.resolveDelegate<() => { readonly kind: string }>({
        module: './tools/esm-default-wrapped-delegate.cjs'
      });
      expect(wrappedDefaultFn().kind).toBe('wrapped-default');

      expect(() => resolver.resolveDelegate('invalid-without-colon')).toThrow(/\[CDI:INVALID_BUILDER_DELEGATE\]/);
      expect(() => resolver.resolveDelegate(':missing-pkg')).toThrow(/\[CDI:INVALID_BUILDER_DELEGATE\]/);
      expect(() => resolver.resolveDelegate('pkg-only:')).toThrow(/\[CDI:INVALID_BUILDER_DELEGATE\]/);
      expect(() => resolver.resolveDelegate('@missing/pkg:build')).toThrow(/\[CDI:BUILDER_DELEGATE_NOT_FOUND\]/);
      expect(() => resolver.resolveDelegate('@acme/no-builders-field:build')).toThrow(
        /\[CDI:INVALID_BUILDER_DELEGATE\]/
      );
      expect(() => resolver.resolveDelegate('@acme/custom-builders:nonexistent')).toThrow(
        /\[CDI:BUILDER_DELEGATE_NOT_FOUND\]/
      );

      const badExportFile = path.join(wsDir, 'tools/not-callable.cjs');
      fs.writeFileSync(badExportFile, 'module.exports = { invalidValue: 42 };\n');
      expect(() => resolver.resolveDelegate({ module: './tools/not-callable.cjs' })).toThrow(
        /\[CDI:INVALID_BUILDER_DELEGATE\]/
      );
      expect(() => resolver.resolveDelegate({ module: './tools/not-callable.cjs', export: 'invalidValue' })).toThrow(
        /\[CDI:INVALID_BUILDER_DELEGATE\]/
      );
      expect(() => resolver.loadWebpackConfigTransform('./tools/not-callable.cjs')).toThrow(
        /\[CDI:INVALID_WEBPACK_CONFIG_TRANSFORM\]/
      );
      expect(() => resolver.loadEsbuildPlugins(['./tools/not-callable.cjs'], { angularOptions: {} })).toThrow(
        /\[CDI:INVALID_ESBUILD_PLUGIN\]/
      );

      const badPluginFactoryFile = path.join(wsDir, 'tools/bad-plugin-factory.cjs');
      fs.writeFileSync(
        badPluginFactoryFile,
        'let count = 0; module.exports = () => (++count === 1 ? null : { name: "missing-setup" });\n'
      );
      expect(() => resolver.loadEsbuildPlugins(['./tools/bad-plugin-factory.cjs'], { angularOptions: {} })).toThrow(
        /\[CDI:INVALID_ESBUILD_PLUGIN\]/
      );
      expect(() => resolver.loadEsbuildPlugins(['./tools/bad-plugin-factory.cjs'], { angularOptions: {} })).toThrow(
        /\[CDI:INVALID_ESBUILD_PLUGIN\]/
      );
    });
  });

  describe('@sateen/plugin-angular/jest ts-jest AST transformer and withCdiJestConfig', () => {
    it('transforms pure-interface and generic injections in both Program-backed and isolatedModules transpile-only ts-jest modes and runs in TestBed', async () => {
      expect(jestTransformerName).toBe('sateen-angular-jest');
      expect(typeof jestTransformerVersion).toBe('number');

      const appDir = createTempWorkspace('sateen-ng-jest-app-');
      const { portsPath, componentPath } = writeStandardCdiAngularApp(appDir);
      const rawComponent = fs.readFileSync(componentPath, 'utf8');

      const program = ts.createProgram([portsPath, componentPath], {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        experimentalDecorators: true,
        skipLibCheck: true
      });

      // 1. Program-backed ts-jest compilerInstance (and cached second call for same rootDir + explicit catalog + contracts-only mode)
      const programTransformer = jestAstTransformerFactory({
        program,
        configSet: { rootDir: appDir }
      });
      expect(typeof jestAstTransformerFactory({ configSet: { rootDir: appDir } })).toBe('function');
      expect(
        typeof jestAstTransformerFactory(undefined, { catalog: createAngularTransformCatalog({ rootDir: appDir }) })
      ).toBe('function');
      expect(typeof jestAstTransformerFactory(undefined, { contracts: ['PaymentGateway'] })).toBe('function');
      const compiledWithProgram = ts.transpileModule(rawComponent, {
        fileName: componentPath,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.CommonJS,
          experimentalDecorators: true
        },
        transformers: { before: [programTransformer] }
      }).outputText;

      // 2. isolatedModules: true transpile-only compilerInstance (no program, only cwd)
      const customDescriptor = createAngularJestTransformer();
      const isolatedTransformer = customDescriptor.factory({
        configSet: { cwd: appDir }
      });
      const compiledIsolated = ts.transpileModule(rawComponent, {
        fileName: componentPath,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.CommonJS,
          experimentalDecorators: true
        },
        transformers: { before: [isolatedTransformer] }
      }).outputText;
      expect(compiledIsolated).toContain('"Repository<Order>"');

      // Execute compiled component inside real Angular TestBed wired via provideTestDeployment!
      const compExports = evaluateCommonJsModule(compiledWithProgram, componentPath, {
        '@angular/core': ngCore as unknown as Record<string, unknown>,
        '@sateen/cdi': cdiContainer as unknown as Record<string, unknown>,
        '@sateen/plugin-angular': cdiPluginAngular as unknown as Record<string, unknown>,
        './ports': {}
      });
      const OrderSummaryComponent = compExports.OrderSummaryComponent as ngCore.Type<{
        renderOrder(): string;
      }>;

      await using deployment = await TestDeployment.create().addClasses(LivePaymentGateway, LiveOrderRepository).boot();

      TestBed.configureTestingModule({
        imports: [OrderSummaryComponent],
        providers: [provideTestDeployment(deployment)]
      });
      const fixture = TestBed.createComponent(OrderSummaryComponent);
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('.order-out')?.textContent).toBe('authorized:ord-7:250');

      // Verify withCdiJestConfig across string presets, tuple presets, idempotency, options, and empty configs
      const stringPresetCfg = withCdiJestConfig({
        transform: {
          '^.+\\.(ts|mjs|js|html)$': 'jest-preset-angular',
          '^.+\\.svg$': 'jest-transform-stub'
        }
      });
      expect(stringPresetCfg.transform?.['^.+\\.svg$']).toBe('jest-transform-stub');
      expect(stringPresetCfg.transform?.['^.+\\.(ts|mjs|js|html)$']).toEqual([
        'jest-preset-angular',
        {
          astTransformers: {
            before: ['@sateen/plugin-angular/jest']
          }
        }
      ]);

      // Calling withCdiJestConfig a second time is idempotent (no duplicate transformer entry)
      const idempotentCfg = withCdiJestConfig(stringPresetCfg);
      expect(idempotentCfg.transform?.['^.+\\.(ts|mjs|js|html)$']).toEqual(
        stringPresetCfg.transform?.['^.+\\.(ts|mjs|js|html)$']
      );

      // Tuple preset with existing astTransformers.before + custom transformerOptions
      const tupleWithOpts = withCdiJestConfig(
        {
          transform: {
            '^.+\\.tsx?$': [
              'ts-jest',
              {
                tsconfig: 'tsconfig.spec.json',
                astTransformers: { before: ['custom-first-transformer'] }
              }
            ]
          }
        },
        {
          transformerOptions: { contracts: ['PaymentGateway'] }
        }
      );
      expect(tupleWithOpts.transform?.['^.+\\.tsx?$']).toEqual([
        'ts-jest',
        {
          tsconfig: 'tsconfig.spec.json',
          astTransformers: {
            before: [
              'custom-first-transformer',
              {
                path: '@sateen/plugin-angular/jest',
                options: { contracts: ['PaymentGateway'] }
              }
            ]
          }
        }
      ]);
      // Idempotent on object descriptor form as well
      expect(withCdiJestConfig(tupleWithOpts, { transformerOptions: { contracts: ['PaymentGateway'] } })).toEqual(
        tupleWithOpts
      );

      // Empty Jest config receives default TypeScript transform entry (and respects defaultPreset override)
      const emptyJestCfg = withCdiJestConfig({});
      expect(emptyJestCfg.transform?.['^.+\\.(ts|mjs|js|html)$']).toEqual([
        'jest-preset-angular',
        {
          astTransformers: {
            before: ['@sateen/plugin-angular/jest']
          }
        }
      ]);
      const customDefaultPresetCfg = withCdiJestConfig({}, { defaultPreset: 'ts-jest' });
      expect(customDefaultPresetCfg.transform?.['^.+\\.(ts|mjs|js|html)$']?.[0]).toBe('ts-jest');
    });
  });

  describe('@sateen/plugin-angular/vite pre-erasure Vite and Vitest plugin', () => {
    it('enforces pre ordering, runs incremental codegen on buildStart and handleHotUpdate, and rewrites query-suffixed consumer modules', () => {
      const appDir = createTempWorkspace('sateen-ng-vite-app-');
      const { componentPath } = writeStandardCdiAngularApp(appDir);
      const rawComponent = fs.readFileSync(componentPath, 'utf8');

      const plugin = sateenAngularVitePlugin({
        cdiConfig: { containerPrefix: 'ViteApp' }
      });
      expect(plugin.name).toBe('sateen-angular');
      expect(plugin.enforce).toBe('pre');

      plugin.configResolved({ root: appDir });
      plugin.buildStart();

      expect(fs.existsSync(path.join(appDir, 'src/.cdi/index.gen.ts'))).toBe(true);
      expect(fs.existsSync(path.join(appDir, 'src/.cdi/angular.ng.gen.ts'))).toBe(true);
      expect(fs.readFileSync(path.join(appDir, 'src/.cdi/angular.ng.gen.ts'), 'utf8')).toContain('provideViteAppCdi');

      // HMR update on a new pure-interface file refreshes both container codegen and transform catalog
      const newPortPath = path.join(appDir, 'src/shipping-port.ts');
      fs.writeFileSync(newPortPath, 'export interface ShippingCalculator { estimate(zip: string): number; }\n');
      plugin.handleHotUpdate({ file: newPortPath });
      plugin.handleHotUpdate({ file: path.join(appDir, 'src/cdi-container.gen.ts') });
      plugin.handleHotUpdate({ file: path.join(appDir, 'src/styles.scss') });

      // Transform rewrites query-suffixed Vite module IDs (`?import`) and skips virtual, .d.ts, .gen.ts, node_modules, CSS, and untouched TS
      const rewritten = plugin.transform(rawComponent, `${componentPath}?import`);
      expect(rewritten).not.toBeNull();
      expect(rewritten?.code).toContain('CDI_CONTAINER_BRIDGE');
      expect(rewritten?.code).toContain('"Repository<Order>"');
      expect(rewritten?.map).toBeNull();

      expect(plugin.transform('export const x = 1;', '\0virtual:module.ts')).toBeNull();
      expect(plugin.transform('export interface T {}', path.join(appDir, 'src/types.d.ts'))).toBeNull();
      expect(plugin.transform('export const g = 1;', path.join(appDir, 'src/cdi-container.gen.ts'))).toBeNull();
      expect(plugin.transform('export const n = 1;', path.join(appDir, 'node_modules/pkg/index.ts'))).toBeNull();
      expect(plugin.transform('.btn { color: red; }', path.join(appDir, 'src/app.css'))).toBeNull();
      expect(plugin.transform('export const untouched = 42;', path.join(appDir, 'src/plain.ts'))).toBeNull();

      // Transform-only mode (`runCodegen: false` with explicit `rootDir` / `contracts`) skips container file emission
      const transformOnlyDir = createTempWorkspace('sateen-ng-vite-nocodegen-');
      const transformOnlyPlugin = sateenAngularVitePlugin({
        rootDir: transformOnlyDir,
        runCodegen: false,
        contracts: ['PaymentGateway']
      });
      transformOnlyPlugin.configResolved({ root: '/ignored-because-explicit-rootDir' });
      transformOnlyPlugin.buildStart();
      transformOnlyPlugin.handleHotUpdate({ file: path.join(transformOnlyDir, 'src/port.ts') });
      expect(fs.existsSync(path.join(transformOnlyDir, 'src/cdi-container.gen.ts'))).toBe(false);
      const inlineTransformed = transformOnlyPlugin.transform(
        `import { inject } from '@angular/core'; import { PaymentGateway } from './ports'; export const g = inject(PaymentGateway);`,
        path.join(transformOnlyDir, 'src/consumer.ts')
      );
      expect(inlineTransformed?.code).toContain('"PaymentGateway"');

      // Verify cdiConfig.rootDir fallback when top-level rootDir and configResolved.root are omitted
      const cdiRootPlugin = sateenAngularVitePlugin({
        runCodegen: false,
        cdiConfig: { rootDir: appDir }
      });
      cdiRootPlugin.configResolved({});
      expect(cdiRootPlugin.transform(rawComponent, componentPath)?.code).toContain('"PaymentGateway"');
    });
  });
});
