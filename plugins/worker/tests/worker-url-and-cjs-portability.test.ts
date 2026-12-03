/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { IncrementalContainerCompiler } from '@sateen/cdi/codegen';
import { TestDeployment } from '@sateen/test-harness';
import esbuild from 'esbuild';
import { firstValueFrom, from, type Observable, toArray } from 'rxjs';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { createAutoDiscoveredCdiExtension, createWorkerCdiExtension } from '../src/codegen';
import {
  createRemoteSessionFactory,
  createRemoteWorkerClient,
  getWorkerFactoryOverride,
  isDirectWorkerBaseUrl,
  RemoteWorker,
  resolveWorkerScriptUrl,
  useWorkerFactoryOverride,
  WorkerSessionScoped,
  WorkerUnavailableError,
  ZeroCopy
} from '../src/index';
import { createWorkerLoopbackBridge } from '../src/testing';

interface OrderSearchPort {
  scaleAmounts(values: Float32Array): Promise<Float32Array>;
  streamOrderIds(prefix: string): Observable<string>;
}

@RemoteWorker({ name: 'order-search', mode: 'singleton' })
class OrderSearchWorkerBean implements OrderSearchPort {
  @ZeroCopy()
  public async scaleAmounts(values: Float32Array): Promise<Float32Array> {
    const out = new Float32Array(values.length);
    for (let index = 0; index < values.length; index++) {
      out[index] = values[index] * 2;
    }
    return out;
  }

  public streamOrderIds(prefix: string): Observable<string> {
    return from([`${prefix}-101`, `${prefix}-102`]);
  }
}

interface CheckoutSessionPort {
  appendItem(sku: string): Promise<readonly string[]>;
}

@WorkerSessionScoped()
@RemoteWorker({ name: 'checkout-session', mode: 'stateful' })
class CheckoutSessionWorkerBean implements CheckoutSessionPort {
  private readonly items: string[] = [];

  public async appendItem(sku: string): Promise<readonly string[]> {
    this.items.push(sku);
    return [...this.items];
  }
}

class UnannotatedReportWorker {
  public async summarize(): Promise<string> {
    return 'report-ok';
  }
}

const tempDirs: string[] = [];

function createTempWorkspace(prefix: string, packageType: 'module' | 'commonjs' = 'module'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  fs.symlinkSync(
    path.resolve(import.meta.dirname, '..', 'node_modules', 'rxjs'),
    path.join(dir, 'node_modules', 'rxjs'),
    'dir'
  );
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'worker-portability-fixture', type: packageType }, null, 2)
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('@sateen/plugin-worker URL portability, Capacitor origins, and CommonJS/Jest client execution', () => {
  describe('resolveWorkerScriptUrl and isDirectWorkerBaseUrl across ESM, CommonJS, and Capacitor WebViews', () => {
    it('resolves relative worker URLs cleanly across Capacitor, Ionic, HTTP(S), blob, ESM file://, and CJS __filename bases without ERR_INVALID_URL', () => {
      // Capacitor iOS & OTA snapshot schemes
      expect(resolveWorkerScriptUrl('./cdi-order-search.worker.gen.js', 'capacitor://localhost/main.js').href).toBe(
        'capacitor://localhost/cdi-order-search.worker.gen.js'
      );
      expect(resolveWorkerScriptUrl('./cdi-order-search.worker.gen.js', 'capacitor://localhost').href).toBe(
        'capacitor://localhost/cdi-order-search.worker.gen.js'
      );
      expect(
        resolveWorkerScriptUrl(
          '../workers/cdi-order-search.worker.gen.js',
          'capacitor://localhost/_capacitor_file_/var/mobile/app/assets/main.js'
        ).href
      ).toBe('capacitor://localhost/_capacitor_file_/var/mobile/app/workers/cdi-order-search.worker.gen.js');

      // Ionic & root-relative custom WebView paths
      expect(resolveWorkerScriptUrl('./cdi-order-search.worker.gen.js', 'ionic://localhost/index.html').href).toBe(
        'ionic://localhost/cdi-order-search.worker.gen.js'
      );
      expect(
        resolveWorkerScriptUrl('/assets/cdi-order-search.worker.gen.js', 'capacitor://localhost/sub/page.html').href
      ).toBe('capacitor://localhost/assets/cdi-order-search.worker.gen.js');

      // Capacitor Android http://localhost and https://localhost origins
      expect(resolveWorkerScriptUrl('./cdi-order-search.worker.gen.js', 'http://localhost/assets/main.js').href).toBe(
        'http://localhost/assets/cdi-order-search.worker.gen.js'
      );
      expect(resolveWorkerScriptUrl('./cdi-order-search.worker.gen.js', 'https://localhost/assets/main.js').href).toBe(
        'https://localhost/assets/cdi-order-search.worker.gen.js'
      );
      expect(
        resolveWorkerScriptUrl('./cdi-order-search.worker.gen.js', new URL('https://localhost/chunks/app.js')).href
      ).toBe('https://localhost/chunks/cdi-order-search.worker.gen.js');

      // Nested blob: origins unwrap cleanly to their underlying hierarchical base URL
      expect(
        resolveWorkerScriptUrl(
          './cdi-order-search.worker.gen.js',
          'blob:capacitor://localhost/550e8400-e29b-41d4-a716-446655440000'
        ).href
      ).toBe('capacitor://localhost/cdi-order-search.worker.gen.js');
      expect(
        resolveWorkerScriptUrl('./cdi-order-search.worker.gen.js', 'blob:http://localhost:8100/chunks/bootstrap-id')
          .href
      ).toBe('http://localhost:8100/chunks/cdi-order-search.worker.gen.js');

      // CommonJS __filename paths (POSIX with special characters & Windows drive paths, plus backslash specifier)
      const posixResolved = resolveWorkerScriptUrl(
        './cdi-order-search.worker.gen.js',
        '/Users/dev/my app#1?v=2%/src/cdi-container.worker-client.gen.cjs'
      );
      expect(posixResolved.protocol).toBe('file:');
      expect(posixResolved.pathname).toContain('/Users/dev/my%20app%231%3Fv=2%25/src/cdi-order-search.worker.gen.js');

      const winResolved = resolveWorkerScriptUrl('.\\cdi-order-search.worker.gen.js', undefined, {
        cjsFilename: 'C:\\Users\\dev\\project\\src\\cdi-container.worker-client.gen.cjs'
      });
      expect(winResolved.href).toBe('file:///C:/Users/dev/project/src/cdi-order-search.worker.gen.js');

      // Options-object overload as second argument
      const optionsOverload = resolveWorkerScriptUrl('./cdi-order-search.worker.gen.js', {
        cjsFilename: 'file:///workspace/dist/client.cjs'
      });
      expect(optionsOverload.href).toBe('file:///workspace/dist/cdi-order-search.worker.gen.js');

      // Already-absolute URL string and URL object passthrough
      expect(resolveWorkerScriptUrl('capacitor://localhost/static/precompiled.worker.js').href).toBe(
        'capacitor://localhost/static/precompiled.worker.js'
      );
      const existingUrl = new URL('ionic://localhost/worker-bundle.js');
      expect(resolveWorkerScriptUrl(existingUrl).href).toBe('ionic://localhost/worker-bundle.js');
    });

    it('falls back to ambient location.href on Capacitor WebViews and skips opaque about:blank, schemeless, or malformed bases in JSDOM/CJS', () => {
      const globalWithLocation = globalThis as { location?: { href?: unknown } };
      const previousLocation = globalWithLocation.location;

      try {
        // Ambient Capacitor WebView location when metaUrl and cjsFilename are absent
        globalWithLocation.location = { href: 'capacitor://localhost/orders/list/index.html' };
        expect(resolveWorkerScriptUrl('./cdi-order-search.worker.gen.js').href).toBe(
          'capacitor://localhost/orders/list/cdi-order-search.worker.gen.js'
        );

        // Ambient JSDOM about:blank + schemeless/malformed bases fall back cleanly without throwing
        globalWithLocation.location = { href: 'about:blank' };
        expect(
          resolveWorkerScriptUrl('./cdi-order-search.worker.gen.js', 'about:blank', {
            locationHref: 'data:text/html,<h1>sandbox</h1>'
          }).href
        ).toBe('http://localhost/cdi-order-search.worker.gen.js');

        expect(
          resolveWorkerScriptUrl('./cdi-order-search.worker.gen.js', 'relative/non-url-base', {
            locationHref: 'javascript:void(0)'
          }).href
        ).toBe('http://localhost/cdi-order-search.worker.gen.js');

        expect(
          resolveWorkerScriptUrl('./cdi-order-search.worker.gen.js', 'http://[invalid-host', {
            locationHref: 'http://[also-invalid'
          }).href
        ).toBe('http://localhost/cdi-order-search.worker.gen.js');

        globalWithLocation.location = { href: 12345 };
        expect(resolveWorkerScriptUrl('./cdi-order-search.worker.gen.js', '').href).toBe(
          'http://localhost/cdi-order-search.worker.gen.js'
        );
      } finally {
        if (previousLocation === undefined) {
          Reflect.deleteProperty(globalWithLocation, 'location');
        } else {
          globalWithLocation.location = previousLocation;
        }
      }

      // Direct base URL suitability checks
      expect(isDirectWorkerBaseUrl('https://app.example.com/main.js')).toBe(true);
      expect(isDirectWorkerBaseUrl('capacitor://localhost/main.js')).toBe(true);
      expect(isDirectWorkerBaseUrl('ionic://localhost/main.js')).toBe(true);
      expect(isDirectWorkerBaseUrl('file:///workspace/src/main.js')).toBe(true);
      expect(isDirectWorkerBaseUrl(undefined)).toBe(false);
      expect(isDirectWorkerBaseUrl('')).toBe(false);
      expect(isDirectWorkerBaseUrl('/Users/dev/src/main.ts')).toBe(false);
      expect(isDirectWorkerBaseUrl('C:\\Users\\dev\\src\\main.ts')).toBe(false);
      expect(isDirectWorkerBaseUrl('about:blank')).toBe(false);
      expect(isDirectWorkerBaseUrl('blob:capacitor://localhost/id')).toBe(false);
      expect(isDirectWorkerBaseUrl('data:text/javascript,export{}')).toBe(false);
      expect(isDirectWorkerBaseUrl('http://[invalid')).toBe(false);
    });
  });

  describe('CommonJS / Jest client compilation, lazy Worker availability, and WorkerFactory loopback overrides', () => {
    it('loads CJS-compiled worker client stubs via require() without crashing and executes over WorkerLoopbackBridge overrides', async () => {
      const rootDir = createTempWorkspace('sateen-worker-cjs-jest-');

      // Exercise workspace without tsconfig.json first (defaults cleanly to 'esm' module format)
      fs.writeFileSync(
        path.join(rootDir, 'src', 'app-workers.ts'),
        `import { Singleton } from '@sateen/cdi';
import { RemoteWorker, type RemoteSessionFactory, WorkerSessionScoped } from '@sateen/plugin-worker';
import { from, type Observable } from 'rxjs';

export interface CjsOrderSearchPort {
  scaleAmounts(values: Float32Array): Promise<Float32Array>;
  streamOrderIds(prefix: string): Observable<string>;
}

export interface CjsCheckoutPort {
  appendItem(sku: string): Promise<readonly string[]>;
}

export interface CjsCheckoutSessionFactory extends RemoteSessionFactory<CjsCheckoutPort> {}

@RemoteWorker({ name: 'order-search', mode: 'singleton', fallback: 'error' })
export class CjsOrderSearchWorkerBean implements CjsOrderSearchPort {
  public async scaleAmounts(values: Float32Array): Promise<Float32Array> {
    return values;
  }

  public streamOrderIds(prefix: string): Observable<string> {
    return from([prefix]);
  }
}

@WorkerSessionScoped()
@RemoteWorker({ name: 'checkout-session', mode: 'stateful' })
export class CjsCheckoutWorkerBean implements CjsCheckoutPort {
  private readonly items: string[] = [];
  public async appendItem(sku: string): Promise<readonly string[]> {
    this.items.push(sku);
    return [...this.items];
  }
}

@Singleton()
export class OrderFacade {
  public constructor(
    public readonly search: CjsOrderSearchPort,
    public readonly checkouts: CjsCheckoutSessionFactory
  ) {}
}
`
      );

      const noTsconfigCompiler = new IncrementalContainerCompiler({
        rootDir,
        extensions: [createWorkerCdiExtension({ rootDir })]
      });
      expect(noTsconfigCompiler.compile().written).toBe(true);

      // Explicit moduleFormat: 'esm' override also emits ESM + CJS fallback
      fs.writeFileSync(
        path.join(rootDir, 'tsconfig.json'),
        JSON.stringify(
          {
            compilerOptions: {
              target: 'ES2022',
              module: 'ESNext',
              moduleResolution: 'Bundler',
              strict: true
            },
            include: ['src', 'src/.cdi']
          },
          null,
          2
        )
      );
      const esmCompiler = new IncrementalContainerCompiler({
        rootDir,
        extensions: [createWorkerCdiExtension({ rootDir, moduleFormat: 'esm' })]
      });
      esmCompiler.compile();

      // Compile generated container + worker-client to CommonJS (esbuild strips import.meta to {})
      const outCjsDir = path.join(rootDir, 'dist-cjs');
      await esbuild.build({
        entryPoints: [path.join(rootDir, 'src/.cdi', 'index.gen.ts')],
        bundle: true,
        format: 'cjs',
        platform: 'node',
        target: 'es2022',
        outdir: outCjsDir,
        outExtension: { '.js': '.cjs' },
        logLevel: 'silent',
        external: ['rxjs'],
        alias: {
          '@sateen/cdi': path.resolve(import.meta.dirname, '../../../packages/cdi/src/index.ts'),
          '@sateen/plugin-worker': path.resolve(import.meta.dirname, '../src/index.ts')
        }
      });

      const globalWorkerHolder = globalThis as { Worker?: unknown };
      const previousWorker = globalWorkerHolder.Worker;
      Reflect.deleteProperty(globalWorkerHolder, 'Worker');

      try {
        const cjsRequire = createRequire(import.meta.url);
        const cjsContainerMod = cjsRequire(path.join(outCjsDir, 'index.gen.cjs')) as {
          createAppContainer: () => {
            readonly orderFacade: {
              readonly search: OrderSearchPort;
              readonly checkouts: { openSession: () => Promise<AsyncDisposable & CheckoutSessionPort> };
            };
            dispose: () => Promise<void>;
          };
        };

        // Direct in-memory requiresGlobalWorker checks when globalThis.Worker is undefined
        const directClient = createRemoteWorkerClient<OrderSearchPort>({
          targetName: 'order-search',
          requiresGlobalWorker: true,
          workerFactory: () => {
            throw new Error('must not invoke workerFactory when globalThis.Worker is absent');
          }
        });
        await expect(directClient.proxy.scaleAmounts(new Float32Array([1]))).rejects.toThrow(WorkerUnavailableError);

        const directSessionFactory = createRemoteSessionFactory<CheckoutSessionPort>({
          targetName: 'checkout-session',
          requiresGlobalWorker: true,
          workerFactory: () => {
            throw new Error('must not invoke workerFactory when globalThis.Worker is absent');
          }
        });
        await expect(directSessionFactory.openSession()).rejects.toThrow(WorkerUnavailableError);

        // Merely requiring and constructing the container in CJS without globalThis.Worker never crashes;
        // calling either unary or stateful session methods rejects cleanly with WorkerUnavailableError!
        const unconfiguredApp = cjsContainerMod.createAppContainer();
        await expect(unconfiguredApp.orderFacade.search.scaleAmounts(new Float32Array([1, 2]))).rejects.toThrow(
          /\[WorkerUnavailableError:order-search\]/
        );
        await expect(unconfiguredApp.orderFacade.checkouts.openSession()).rejects.toThrow(
          /\[WorkerUnavailableError:checkout-session\]/
        );
        await unconfiguredApp.dispose();

        // Install a real MessageChannel loopback override via WorkerLoopbackBridge — routes generated client stubs without globalThis.Worker!
        await using workerDeployment = await TestDeployment.create()
          .addClasses(OrderSearchWorkerBean, CheckoutSessionWorkerBean, UnannotatedReportWorker)
          .boot();

        await using bridge = createWorkerLoopbackBridge(workerDeployment);

        const outSharedDir = path.join(rootDir, 'dist-shared');
        await esbuild.build({
          entryPoints: [path.join(rootDir, 'src/.cdi', 'index.gen.ts')],
          bundle: true,
          format: 'esm',
          platform: 'node',
          target: 'es2022',
          outdir: outSharedDir,
          external: ['rxjs', '@sateen/cdi', '@sateen/plugin-worker']
        });

        // Rewrite bare @sateen/* imports to absolute source URLs so Node ESM shares our in-memory module instance
        const sharedBundlePath = path.join(outSharedDir, 'index.gen.js');
        const containerSrcUrl = pathToFileURL(
          path.resolve(import.meta.dirname, '../../../packages/cdi/src/index.ts')
        ).href;
        const workerSrcUrl = pathToFileURL(path.resolve(import.meta.dirname, '../src/index.ts')).href;
        const rewrittenShared = fs
          .readFileSync(sharedBundlePath, 'utf8')
          .replaceAll("'@sateen/cdi'", `'${containerSrcUrl}'`)
          .replaceAll('"@sateen/cdi"', `"${containerSrcUrl}"`)
          .replaceAll("'@sateen/plugin-worker'", `'${workerSrcUrl}'`)
          .replaceAll('"@sateen/plugin-worker"', `"${workerSrcUrl}"`);
        fs.writeFileSync(sharedBundlePath, rewrittenShared);

        const resolvedContextUrls: string[] = [];
        {
          const baseLoopFactory = bridge.createWorkerFactory(
            OrderSearchWorkerBean,
            CheckoutSessionWorkerBean,
            UnannotatedReportWorker
          );
          using overrideHandle = useWorkerFactoryOverride(ctx => {
            if (ctx?.resolveScriptUrl !== undefined) {
              resolvedContextUrls.push(ctx.resolveScriptUrl().href);
            }
            return baseLoopFactory(ctx);
          });
          expect(typeof getWorkerFactoryOverride()).toBe('function');

          // Nested bridge.installWorkerFactoryOverride + idempotent restore()
          const nestedHandle = bridge.installWorkerFactoryOverride(OrderSearchWorkerBean, CheckoutSessionWorkerBean);
          nestedHandle.restore();
          nestedHandle.restore();

          // Unknown target requested from bridge.createWorkerFactory throws clear diagnostic
          expect(() => baseLoopFactory({ targetName: 'unknown-slice' })).toThrow(/unknown-slice/);
          expect(() => baseLoopFactory()).toThrow(/unknown/);

          const sharedMod = (await import(pathToFileURL(sharedBundlePath).href)) as {
            createAppContainer: () => {
              readonly orderFacade: {
                readonly search: OrderSearchPort;
                readonly checkouts: { openSession: () => Promise<AsyncDisposable & CheckoutSessionPort> };
              };
              dispose: () => Promise<void>;
            };
          };
          const overriddenContainer = sharedMod.createAppContainer();
          const scaled = await overriddenContainer.orderFacade.search.scaleAmounts(new Float32Array([4, 7]));
          expect([...scaled]).toEqual([8, 14]);

          const ids = await firstValueFrom(
            overriddenContainer.orderFacade.search.streamOrderIds('ORD').pipe(toArray())
          );
          expect(ids).toEqual(['ORD-101', 'ORD-102']);

          {
            await using checkout = await overriddenContainer.orderFacade.checkouts.openSession();
            expect(await checkout.appendItem('SKU-1')).toEqual(['SKU-1']);
          }
          expect(resolvedContextUrls).toHaveLength(2);
          await overriddenContainer.dispose();
          void overrideHandle;
        }
        expect(getWorkerFactoryOverride()).toBeUndefined();

        // Disposing a bridge while factory-spawned peers (both booted and pre-boot) are still open cleans them up cleanly
        const standaloneBridge = createWorkerLoopbackBridge(workerDeployment);
        const standaloneFactory = standaloneBridge.createWorkerFactory(OrderSearchWorkerBean);
        standaloneFactory({ targetName: 'order-search' });
        await new Promise<void>(resolve => {
          setTimeout(resolve, 10);
        });
        standaloneFactory({ targetName: 'order-search' }); // still pre-boot when dispose() runs immediately
        await standaloneBridge.dispose();

        // Also verify CJS __filename URL fallback when globalThis.Worker is provided in CJS Jest!
        const capturedCjsUrls: string[] = [];
        const loopFactory = bridge.createWorkerFactory(OrderSearchWorkerBean, CheckoutSessionWorkerBean);

        class CjsVerifyingGlobalWorker {
          private readonly delegate;

          public constructor(url: URL | string) {
            const href = String(url);
            capturedCjsUrls.push(href);
            const targetName = href.includes('checkout-session') ? 'checkout-session' : 'order-search';
            this.delegate = loopFactory({ targetName });
          }

          public postMessage(msg: unknown, transferList?: readonly Transferable[]): void {
            this.delegate.postMessage(msg, transferList);
          }

          public on(event: string, listener: (...args: unknown[]) => void): unknown {
            return this.delegate.on?.(event, listener);
          }

          public off(event: string, listener: (...args: unknown[]) => void): unknown {
            return this.delegate.off?.(event, listener);
          }

          public terminate(): void {
            this.delegate.terminate?.();
          }
        }

        globalWorkerHolder.Worker = CjsVerifyingGlobalWorker;
        const cjsActiveApp = cjsContainerMod.createAppContainer();
        const cjsStream = await firstValueFrom(cjsActiveApp.orderFacade.search.streamOrderIds('INV').pipe(toArray()));
        expect(cjsStream).toEqual(['INV-101', 'INV-102']);
        {
          await using cjsSession = await cjsActiveApp.orderFacade.checkouts.openSession();
          expect(await cjsSession.appendItem('SKU-9')).toEqual(['SKU-9']);
        }
        expect(capturedCjsUrls).toHaveLength(2);
        expect(capturedCjsUrls.every(u => u.startsWith('file://'))).toBe(true);
        await cjsActiveApp.dispose();
      } finally {
        if (previousWorker === undefined) {
          Reflect.deleteProperty(globalWorkerHolder, 'Worker');
        } else {
          globalWorkerHolder.Worker = previousWorker;
        }
      }
    });

    it('auto-detects tsconfig CommonJS module format and typechecks generated stubs cleanly under tsc --module commonjs without TS1343', async () => {
      const cjsRoot = createTempWorkspace('sateen-worker-strict-cjs-tsc-', 'commonjs');

      fs.writeFileSync(
        path.join(cjsRoot, 'tsconfig.json'),
        JSON.stringify(
          {
            compilerOptions: {
              target: 'ESNext',
              lib: ['ESNext', 'DOM'],
              module: 'CommonJS',
              moduleResolution: 'Node',
              strict: true,
              isolatedModules: true,
              esModuleInterop: true,
              skipLibCheck: true,
              types: [],
              paths: {
                '@sateen/cdi': [path.resolve(import.meta.dirname, '../../../packages/cdi/src/index.ts')],
                '@sateen/plugin-worker': [path.resolve(import.meta.dirname, '../src/index.ts')]
              }
            },
            include: ['src', 'src/.cdi']
          },
          null,
          2
        )
      );

      fs.writeFileSync(
        path.join(cjsRoot, 'src', 'cjs-worker-app.ts'),
        `import { Singleton } from '@sateen/cdi';
import { RemoteWorker, type RemoteSessionFactory, WorkerSessionScoped } from '@sateen/plugin-worker';

export interface CheckoutSessionPort {
  appendItem(sku: string): Promise<readonly string[]>;
}

export interface CheckoutSessionFactory extends RemoteSessionFactory<CheckoutSessionPort> {}

@WorkerSessionScoped()
@RemoteWorker({ name: 'checkout-session', mode: 'stateful' })
export class CheckoutWorkerBean implements CheckoutSessionPort {
  public async appendItem(sku: string): Promise<readonly string[]> {
    return [sku];
  }
}

export interface InvoiceWorkerPort {
  scaleAmounts(values: Float32Array): Promise<Float32Array>;
}

@RemoteWorker({ name: 'order-search', mode: 'singleton' })
export class InvoiceWorkerBean implements InvoiceWorkerPort {
  public async scaleAmounts(values: Float32Array): Promise<Float32Array> {
    return values;
  }
}

@Singleton()
export class CjsOrderController {
  public constructor(
    public readonly invoices: InvoiceWorkerPort,
    public readonly sessions: CheckoutSessionFactory
  ) {}
}
`
      );

      const autoCjsExt = createAutoDiscoveredCdiExtension({
        rootDir: cjsRoot,
        plugins: { worker: { enabled: true, moduleFormat: 'auto' } }
      });
      const compiler = new IncrementalContainerCompiler({
        rootDir: cjsRoot,
        extensions: [autoCjsExt]
      });
      expect(compiler.compile().written).toBe(true);

      const clientStubPath = path.join(cjsRoot, 'src/.cdi', 'cdi-container.worker-client.gen.ts');
      const clientSource = fs.readFileSync(clientStubPath, 'utf8');
      expect(clientSource).not.toContain('import.meta');
      expect(clientSource).toContain('resolveWorkerScriptUrl');

      // Typecheck generated files with real tsc under module: CommonJS and types: [] -> ZERO TS1343 or TS2304 diagnostics!
      const parsedCfg = ts.parseJsonConfigFileContent(
        JSON.parse(fs.readFileSync(path.join(cjsRoot, 'tsconfig.json'), 'utf8')),
        ts.sys,
        cjsRoot
      );
      const program = ts.createProgram({
        rootNames: parsedCfg.fileNames,
        options: { ...parsedCfg.options, noEmit: true }
      });
      const diagnostics = ts.getPreEmitDiagnostics(program);
      expect(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);

      // Verify plugins.worker.moduleFormat via IncrementalContainerCompiler config as well as explicit extension option
      const pluginCfgCjsCompiler = new IncrementalContainerCompiler({
        rootDir: cjsRoot,
        plugins: { worker: { moduleFormat: 'cjs' } },
        extensions: [createWorkerCdiExtension({ rootDir: cjsRoot })]
      });
      pluginCfgCjsCompiler.compile();

      const explicitCjsCompiler = new IncrementalContainerCompiler({
        rootDir: cjsRoot,
        extensions: [createWorkerCdiExtension({ rootDir: cjsRoot, moduleFormat: 'cjs' })]
      });
      explicitCjsCompiler.compile();

      const outCjsDir = path.join(cjsRoot, 'dist-cjs');
      await esbuild.build({
        entryPoints: [path.join(cjsRoot, 'src/.cdi', 'index.gen.ts')],
        bundle: true,
        format: 'cjs',
        platform: 'node',
        target: 'es2022',
        outdir: outCjsDir,
        outExtension: { '.js': '.cjs' },
        external: ['rxjs'],
        alias: {
          '@sateen/cdi': path.resolve(import.meta.dirname, '../../../packages/cdi/src/index.ts'),
          '@sateen/plugin-worker': path.resolve(import.meta.dirname, '../src/index.ts')
        }
      });

      await using workerDeployment = await TestDeployment.create()
        .addClasses(OrderSearchWorkerBean, CheckoutSessionWorkerBean)
        .boot();
      await using bridge = createWorkerLoopbackBridge(workerDeployment);
      const loopFactory = bridge.createWorkerFactory(OrderSearchWorkerBean, CheckoutSessionWorkerBean);

      const resolvedUrls: string[] = [];
      class CjsUrlCheckingWorker {
        private readonly endpoint;

        public constructor(url: URL | string) {
          const href = String(url);
          resolvedUrls.push(href);
          const targetName = href.includes('checkout-session') ? 'checkout-session' : 'order-search';
          this.endpoint = loopFactory({ targetName });
        }

        public postMessage(msg: unknown, transferList?: readonly Transferable[]): void {
          this.endpoint.postMessage(msg, transferList);
        }

        public on(ev: string, cb: (...args: unknown[]) => void): unknown {
          return this.endpoint.on?.(ev, cb);
        }

        public off(ev: string, cb: (...args: unknown[]) => void): unknown {
          return this.endpoint.off?.(ev, cb);
        }

        public terminate(): void {
          this.endpoint.terminate?.();
        }
      }

      const globalWorkerHolder = globalThis as { Worker?: unknown };
      const previousWorker = globalWorkerHolder.Worker;
      globalWorkerHolder.Worker = CjsUrlCheckingWorker;

      try {
        const cjsRequire = createRequire(import.meta.url);
        const cjsMod = cjsRequire(path.join(outCjsDir, 'index.gen.cjs')) as {
          createAppContainer: () => {
            readonly cjsOrderController: {
              readonly invoices: { scaleAmounts(w: Float32Array): Promise<Float32Array> };
              readonly sessions: {
                openSession(): Promise<AsyncDisposable & { appendItem(s: string): Promise<readonly string[]> }>;
              };
            };
            dispose(): Promise<void>;
          };
        };

        const container = cjsMod.createAppContainer();
        const slabOut = await container.cjsOrderController.invoices.scaleAmounts(new Float32Array([3, 6]));
        expect([...slabOut]).toEqual([6, 12]);

        {
          await using session = await container.cjsOrderController.sessions.openSession();
          expect(await session.appendItem('SKU-77')).toEqual(['SKU-77']);
        }

        expect(resolvedUrls).toHaveLength(2);
        expect(resolvedUrls.every(u => u.startsWith('file://'))).toBe(true);
        await container.dispose();
      } finally {
        if (previousWorker === undefined) {
          Reflect.deleteProperty(globalWorkerHolder, 'Worker');
        } else {
          globalWorkerHolder.Worker = previousWorker;
        }
      }
    });
  });
});
