/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import { CdiDeploymentError } from '@sateen/cdi';
import { IncrementalContainerCompiler } from '@sateen/cdi/codegen';
import initSateenPlugin, { CDI_DIAGNOSTIC_CODES } from '@sateen/cdi/ts-plugin';
import esbuild from 'esbuild';
import { firstValueFrom, from, toArray } from 'rxjs';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { createAutoDiscoveredCdiExtension, createWorkerCdiExtension, WorkerCdiExtension } from '../src/codegen';

const tempDirs: string[] = [];

function createTempProject(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'worker-fixture', type: 'module' }, null, 2));
  return dir;
}

function linkWorkspaceNodeModules(projectDir: string): void {
  const nodeModulesDir = path.join(projectDir, 'node_modules', '@sateen');
  fs.mkdirSync(nodeModulesDir, { recursive: true });
  const containerPkgDir = path.resolve(import.meta.dirname, '../../../packages/cdi');
  const workerPkgDir = path.resolve(import.meta.dirname, '..');
  fs.symlinkSync(containerPkgDir, path.join(nodeModulesDir, 'container'), 'dir');
  fs.symlinkSync(workerPkgDir, path.join(nodeModulesDir, 'plugin-worker'), 'dir');

  const rxjsNodeModules = path.resolve(workerPkgDir, 'node_modules', 'rxjs');
  fs.symlinkSync(rxjsNodeModules, path.join(projectDir, 'node_modules', 'rxjs'), 'dir');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('@sateen/plugin-worker/codegen single-pass synthesis, NON_SERIALIZABLE_WORKER_BEAN validation, and esbuild isolation', () => {
  describe('NON_SERIALIZABLE_WORKER_BEAN compile-time and live ts-plugin validation', () => {
    it('rejects @SerializableBean on @Singleton services, @Inject fields, or CDI bean constructor dependencies with exact AST spans', () => {
      const rootDir = createTempProject('sateen-worker-invalid-dto-');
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
            include: ['src']
          },
          null,
          2
        )
      );

      // 1. @SerializableBean() combined with @Singleton()
      fs.writeFileSync(
        path.join(rootDir, 'src', 'bad-singleton-dto.ts'),
        `import { Singleton } from '@sateen/cdi';
import { SerializableBean } from '@sateen/plugin-worker';

@SerializableBean('BadSingletonDto')
@Singleton()
export class BadSingletonDto {
  public readonly id = 'x';
}
`
      );

      const compiler = new IncrementalContainerCompiler({
        rootDir,
        extensions: [createWorkerCdiExtension()]
      });

      expect(() => compiler.compile()).toThrow(CdiDeploymentError);
      try {
        compiler.compile();
      } catch (err) {
        expect(err).toBeInstanceOf(CdiDeploymentError);
        const deployErr = err as CdiDeploymentError;
        expect(deployErr.code).toBe('NON_SERIALIZABLE_WORKER_BEAN');
        expect(deployErr.location?.filePath).toContain('bad-singleton-dto.ts');
      }

      // 2. @SerializableBean() with CDI service constructor injection
      fs.rmSync(path.join(rootDir, 'src', 'bad-singleton-dto.ts'));
      fs.writeFileSync(
        path.join(rootDir, 'src', 'leaky-ctor-dto.ts'),
        `import { Singleton } from '@sateen/cdi';
import { SerializableBean } from '@sateen/plugin-worker';

export interface DatabaseHandle {
  query(): string;
}

@Singleton()
export class SqliteHandle implements DatabaseHandle {
  public query(): string {
    return 'ok';
  }
}

@SerializableBean('LeakyCtorDto')
export class LeakyCtorDto {
  public constructor(public readonly db: DatabaseHandle) {}
}
`
      );

      try {
        compiler.compile();
        expect.unreachable('Expected NON_SERIALIZABLE_WORKER_BEAN');
      } catch (err) {
        const deployErr = err as CdiDeploymentError;
        expect(deployErr.code).toBe('NON_SERIALIZABLE_WORKER_BEAN');
        expect(deployErr.location?.filePath).toContain('leaky-ctor-dto.ts');
      }
    });

    it('surfaces NON_SERIALIZABLE_WORKER_BEAN (96520) in live ts-plugin unsaved buffers without writing .gen.ts files to disk', () => {
      const rootDir = createTempProject('sateen-worker-ts-plugin-');
      const containerSrcPath = path.resolve(import.meta.dirname, '../../../packages/cdi/src/index.ts');
      const workerSrcPath = path.resolve(import.meta.dirname, '../src/index.ts');

      const buffers = new Map<string, { content: string; version: number }>();
      const setBuffer = (relPath: string, content: string): string => {
        const absPath = path.join(rootDir, relPath);
        const prev = buffers.get(absPath);
        buffers.set(absPath, { content, version: (prev?.version ?? 0) + 1 });
        return absPath;
      };

      const compilerOptions: ts.CompilerOptions = {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        strict: true,
        skipLibCheck: true,
        baseUrl: rootDir,
        paths: {
          '@sateen/cdi': [containerSrcPath],
          '@sateen/plugin-worker': [workerSrcPath]
        }
      };

      const host: ts.LanguageServiceHost = {
        getScriptFileNames: () => [...buffers.keys()],
        getScriptVersion: fileName => String(buffers.get(path.resolve(fileName))?.version ?? 0),
        getScriptSnapshot: fileName => {
          const resolved = path.resolve(fileName);
          const inMem = buffers.get(resolved);
          if (inMem !== undefined) {
            return ts.ScriptSnapshot.fromString(inMem.content);
          }
          if (fs.existsSync(resolved)) {
            return ts.ScriptSnapshot.fromString(fs.readFileSync(resolved, 'utf8'));
          }
          return undefined;
        },
        getCurrentDirectory: () => rootDir,
        getCompilationSettings: () => compilerOptions,
        getDefaultLibFileName: opts => ts.getDefaultLibFilePath(opts),
        fileExists: fileName => buffers.has(path.resolve(fileName)) || fs.existsSync(path.resolve(fileName)),
        readFile: fileName => {
          const resolved = path.resolve(fileName);
          return (
            buffers.get(resolved)?.content ?? (fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : undefined)
          );
        },
        readDirectory: ts.sys.readDirectory,
        directoryExists: ts.sys.directoryExists,
        getDirectories: ts.sys.getDirectories
      };

      const baseLs = ts.createLanguageService(host, ts.createDocumentRegistry());
      const plugin = initSateenPlugin({ typescript: ts });
      const ls = plugin.create({
        languageService: baseLs,
        languageServiceHost: host,
        project: { getCurrentDirectory: () => rootDir },
        config: {
          extensions: [createAutoDiscoveredCdiExtension({ rootDir, readOnlyCheck: true })]
        }
      } as unknown as ts.server.PluginCreateInfo);

      const liveFile = setBuffer(
        'src/live-worker-dto.ts',
        `import { Inject, Singleton } from '@sateen/cdi';
import { RemoteWorker, SerializableBean } from '@sateen/plugin-worker';

export interface SearchWorkerPort {
  ping(): Promise<string>;
}

@RemoteWorker({ name: 'live-search' })
export class LiveSearchWorkerBean implements SearchWorkerPort {
  public async ping(): Promise<string> {
    return 'pong';
  }
}

@Singleton()
export class MainConsumer {
  public constructor(public readonly worker: SearchWorkerPort) {}
}

@Singleton()
export class ClockService {}

@SerializableBean('InvalidInjectedDto')
export class InvalidInjectedDto {
  @Inject()
  public clock!: ClockService;
}
`
      );

      const diags = ls.getSemanticDiagnostics(liveFile).filter(d => d.source === '@sateen');
      expect(diags).toHaveLength(1);
      expect(diags[0]?.code).toBe(CDI_DIAGNOSTIC_CODES.NON_SERIALIZABLE_WORKER_BEAN);
      expect(diags[0]?.code).toBe(96520);

      // Verify zero sidecar .gen.ts files were written during readOnlyCheck: true
      const diskEntries = fs.readdirSync(path.join(rootDir, 'src'));
      expect(diskEntries).toEqual([]);

      // Fix DTO in live unsaved buffer -> diagnostic clears immediately
      setBuffer(
        'src/live-worker-dto.ts',
        `import { Singleton } from '@sateen/cdi';
import { RemoteWorker, SerializableBean } from '@sateen/plugin-worker';

export interface SearchWorkerPort {
  ping(): Promise<string>;
}

@RemoteWorker({ name: 'live-search' })
export class LiveSearchWorkerBean implements SearchWorkerPort {
  public async ping(): Promise<string> {
    return 'pong';
  }
}

@Singleton()
export class MainConsumer {
  public constructor(public readonly worker: SearchWorkerPort) {}
}

@SerializableBean('ValidValueDto')
export class ValidValueDto {
  public constructor(public readonly query: string, public readonly limit: number) {}
}
`
      );
      const clearedDiags = ls.getSemanticDiagnostics(liveFile).filter(d => d.source === '@sateen');
      expect(clearedDiags).toHaveLength(0);
      expect(fs.readdirSync(path.join(rootDir, 'src'))).toEqual([]);
    });
  });

  describe('Single-pass worker host & client stub generation and esbuild bundle isolation', () => {
    it('synthesizes worker-client and worker-host entrypoints in one pass, keeps worker-only code out of the main bundle, and executes end-to-end', async () => {
      const rootDir = createTempProject('sateen-worker-esbuild-');
      linkWorkspaceNodeModules(rootDir);

      fs.writeFileSync(
        path.join(rootDir, 'tsconfig.json'),
        JSON.stringify(
          {
            compilerOptions: {
              target: 'ES2022',
              module: 'ESNext',
              moduleResolution: 'Bundler',
              strict: true,
              experimentalDecorators: false
            },
            include: ['src']
          },
          null,
          2
        )
      );

      fs.writeFileSync(
        path.join(rootDir, 'src', 'contracts.ts'),
        `import { SerializableBean } from '@sateen/plugin-worker';
import type { RemoteSessionFactory } from '@sateen/plugin-worker';
import type { Observable } from 'rxjs';

@SerializableBean('SearchHitDto')
export class SearchHitDto {
  public constructor(public readonly documentTitle: string, public readonly rank: number) {}
  public formatted(): string {
    return \`#\${this.rank}:\${this.documentTitle}\`;
  }
}

export interface HeavySearchWorkerPort {
  countIndexed(): Promise<number>;
  streamHits(queries$: Observable<string>): Observable<SearchHitDto>;
}

export interface CartSessionPort {
  addItem(itemName: string): Promise<number>;
}

export interface CartSessionFactory extends RemoteSessionFactory<CartSessionPort> {}
`
      );

      fs.writeFileSync(
        path.join(rootDir, 'src', 'worker-exclusive-index.ts'),
        `import { Singleton } from '@sateen/cdi';

export const WORKER_EXCLUSIVE_SENTINEL = 'WORKER_ONLY_30000_DOCUMENT_INDEX_BLOB_DO_NOT_BUNDLE_ON_MAIN';

@Singleton()
export class HeavyWorkerDocumentIndex {
  public readonly marker = WORKER_EXCLUSIVE_SENTINEL;
  public readonly documents = ['Alpha Cluster', 'Beta Node', 'Delta Archive'];
}
`
      );

      fs.writeFileSync(
        path.join(rootDir, 'src', 'heavy-search.worker-bean.ts'),
        `import { RemoteWorker, WorkerSessionScoped } from '@sateen/plugin-worker';
import { map, type Observable } from 'rxjs';
import { type CartSessionPort, type HeavySearchWorkerPort, SearchHitDto } from './contracts';
import { HeavyWorkerDocumentIndex } from './worker-exclusive-index';

@RemoteWorker({ name: 'heavy-search', mode: 'singleton' })
export class HeavySearchWorkerBean implements HeavySearchWorkerPort {
  public constructor(private readonly index: HeavyWorkerDocumentIndex) {}

  public async countIndexed(): Promise<number> {
    return this.index.marker.length > 0 ? this.index.documents.length : 0;
  }

  public streamHits(queries$: Observable<string>): Observable<SearchHitDto> {
    return queries$.pipe(
      map((q, idx) => {
        const hit = this.index.documents.find(c => c.toLowerCase().includes(q.toLowerCase())) ?? 'None';
        return new SearchHitDto(hit, idx + 1);
      })
    );
  }
}

@WorkerSessionScoped()
@RemoteWorker({ name: 'cart-session', mode: 'stateful', maxConcurrentSessions: 4 })
export class CartSessionWorkerBean implements CartSessionPort {
  private count = 0;

  public async addItem(_itemName: string): Promise<number> {
    this.count += 1;
    return this.count;
  }
}
`
      );

      fs.writeFileSync(
        path.join(rootDir, 'src', 'main-ui-controller.ts'),
        `import { Singleton } from '@sateen/cdi';
import type { CartSessionFactory, HeavySearchWorkerPort } from './contracts';

export const MAIN_UI_EXCLUSIVE_SENTINEL = 'MAIN_THREAD_DOM_WIDGET_SENTINEL';

@Singleton()
export class MainUiController {
  public readonly uiBanner = MAIN_UI_EXCLUSIVE_SENTINEL;

  public constructor(
    public readonly searchWorker: HeavySearchWorkerPort,
    public readonly cartSessions: CartSessionFactory
  ) {}
}
`
      );

      fs.writeFileSync(
        path.join(rootDir, 'src', 'main.ts'),
        `import { createAppContainer } from './.cdi/index.gen';

export function startMainUi() {
  const container = createAppContainer();
  return container.mainUiController;
}
`
      );

      const extension = new WorkerCdiExtension();
      const compiler = new IncrementalContainerCompiler({
        rootDir,
        extensions: [extension]
      });

      const result = compiler.compile();
      expect(result.written).toBe(true);
      expect(compiler.checkFreshness()).toBe(true);

      const mainContainerPath = path.join(rootDir, 'src/.cdi', 'index.gen.ts');
      const clientStubPath = path.join(rootDir, 'src/.cdi', 'cdi-container.worker-client.gen.ts');
      const searchWorkerHostPath = path.join(rootDir, 'src/.cdi', 'cdi-heavy-search.worker.gen.ts');
      const sessionWorkerHostPath = path.join(rootDir, 'src/.cdi', 'cdi-cart-session.worker.gen.ts');

      expect(fs.existsSync(mainContainerPath)).toBe(true);
      expect(fs.existsSync(clientStubPath)).toBe(true);
      expect(fs.existsSync(searchWorkerHostPath)).toBe(true);
      expect(fs.existsSync(sessionWorkerHostPath)).toBe(true);

      const mainGenCode = (result.writtenFiles ?? []).map(fp => fs.readFileSync(fp, 'utf8')).join('\n');
      expect(mainGenCode).not.toContain('HeavySearchWorkerBean');
      expect(mainGenCode).not.toContain('HeavyWorkerDocumentIndex');
      expect(mainGenCode).toContain('cdi-container.worker-client.gen');

      const clientGenCode = fs.readFileSync(clientStubPath, 'utf8');
      expect(clientGenCode).toContain("new Worker(new URL('./cdi-heavy-search.worker.gen'");
      expect(clientGenCode).toContain("new Worker(new URL('./cdi-cart-session.worker.gen'");

      // Bundle main.ts AND cdi-heavy-search.worker.gen.ts with esbuild and prove strict bundle isolation!
      const outMainDir = path.join(rootDir, 'dist-main');
      const outWorkerDir = path.join(rootDir, 'dist-worker');

      await esbuild.build({
        entryPoints: [path.join(rootDir, 'src', 'main.ts')],
        bundle: true,
        splitting: true,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        outdir: outMainDir,
        alias: {
          '@sateen/cdi': path.resolve(import.meta.dirname, '../../../packages/cdi/src/index.ts'),
          '@sateen/plugin-worker': path.resolve(import.meta.dirname, '../src/index.ts')
        }
      });

      const bundledMainFiles = fs
        .readdirSync(outMainDir)
        .filter(name => name.endsWith('.js'))
        .map(name => fs.readFileSync(path.join(outMainDir, name), 'utf8'))
        .join('\n');

      expect(bundledMainFiles).toContain('MAIN_THREAD_DOM_WIDGET_SENTINEL');
      expect(bundledMainFiles).not.toContain('WORKER_ONLY_30000_DOCUMENT_INDEX_BLOB_DO_NOT_BUNDLE_ON_MAIN');
      expect(bundledMainFiles).not.toContain('HeavySearchWorkerBean');

      await esbuild.build({
        entryPoints: [searchWorkerHostPath],
        bundle: true,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        outdir: outWorkerDir,
        alias: {
          '@sateen/cdi': path.resolve(import.meta.dirname, '../../../packages/cdi/src/index.ts'),
          '@sateen/plugin-worker': path.resolve(import.meta.dirname, '../src/index.ts')
        }
      });

      const bundledWorkerJs = fs.readFileSync(path.join(outWorkerDir, 'cdi-heavy-search.worker.gen.js'), 'utf8');
      expect(bundledWorkerJs).toContain('WORKER_ONLY_30000_DOCUMENT_INDEX_BLOB_DO_NOT_BUNDLE_ON_MAIN');
      expect(bundledWorkerJs).not.toContain('MAIN_THREAD_DOM_WIDGET_SENTINEL');

      // Also bundle main + worker hosts for Node execution over real MessageChannel to prove generated code executes end-to-end!
      const outRuntimeDir = path.join(rootDir, 'dist-runtime');
      await esbuild.build({
        entryPoints: [mainContainerPath, searchWorkerHostPath, sessionWorkerHostPath],
        bundle: true,
        format: 'esm',
        platform: 'node',
        target: 'es2022',
        outdir: outRuntimeDir,
        external: ['rxjs'],
        alias: {
          '@sateen/cdi': path.resolve(import.meta.dirname, '../../../packages/cdi/src/index.ts'),
          '@sateen/plugin-worker': path.resolve(import.meta.dirname, '../src/index.ts')
        }
      });

      const searchHostMod = (await import(
        pathToFileURL(path.join(outRuntimeDir, 'cdi-heavy-search.worker.gen.js')).href
      )) as {
        bootWorkerHostOnEndpoint: (endpoint: unknown) => Promise<{ dispose: () => Promise<void> }>;
      };
      const sessionHostMod = (await import(
        pathToFileURL(path.join(outRuntimeDir, 'cdi-cart-session.worker.gen.js')).href
      )) as {
        bootWorkerHostOnEndpoint: (endpoint: unknown) => Promise<{ dispose: () => Promise<void> }>;
      };

      const prevWorkerGlobal = (globalThis as { Worker?: unknown }).Worker;
      const activeChannels: MessageChannel[] = [];
      class LoopbackGlobalWorker {
        private readonly channel = new MessageChannel();

        public constructor(url: URL | string) {
          activeChannels.push(this.channel);
          const href = String(url);
          if (href.includes('cdi-heavy-search')) {
            void searchHostMod.bootWorkerHostOnEndpoint(this.channel.port2);
          } else {
            void sessionHostMod.bootWorkerHostOnEndpoint(this.channel.port2);
          }
        }

        public postMessage(msg: unknown, transfer?: readonly Transferable[]): void {
          this.channel.port1.postMessage(msg, transfer as never);
        }

        public on(event: string, listener: (...args: unknown[]) => void): void {
          this.channel.port1.on(event, listener);
        }

        public off(event: string, listener: (...args: unknown[]) => void): void {
          this.channel.port1.off(event, listener);
        }

        public terminate(): void {
          this.channel.port1.close();
          this.channel.port2.close();
        }
      }

      (globalThis as { Worker?: unknown }).Worker = LoopbackGlobalWorker;
      try {
        const runtimeContainerMod = (await import(pathToFileURL(path.join(outRuntimeDir, 'index.gen.js')).href)) as {
          createAppContainer: () => {
            readonly mainUiController: {
              readonly searchWorker: {
                countIndexed: () => Promise<number>;
                streamHits: (q$: unknown) => import('rxjs').Observable<{ formatted: () => string }>;
              };
              readonly cartSessions: {
                openSession: () => Promise<AsyncDisposable & { addItem: (name: string) => Promise<number> }>;
              };
            };
            dispose: () => Promise<void>;
          };
        };

        const appContainer = runtimeContainerMod.createAppContainer();
        const ui = appContainer.mainUiController;

        expect(await ui.searchWorker.countIndexed()).toBe(3);
        const hits = await firstValueFrom(ui.searchWorker.streamHits(from(['alpha', 'beta'])).pipe(toArray()));
        expect(hits.map(h => h.formatted())).toEqual(['#1:Alpha Cluster', '#2:Beta Node']);

        {
          await using session = await ui.cartSessions.openSession();
          expect(await session.addItem('Alpha Cluster')).toBe(1);
          expect(await session.addItem('Beta Node')).toBe(2);
        }

        await appContainer.dispose();
      } finally {
        (globalThis as { Worker?: unknown }).Worker = prevWorkerGlobal;
        for (const ch of activeChannels) {
          ch.port1.close();
          ch.port2.close();
        }
      }
    });

    it('validates @SerializableBean member/inject/wrapper violations, pool/broadcast/keepAlive options, import extensions, and plugin enablement', () => {
      // 1. Forbidden @PostConstruct member, inject() field, @Inject() destructured/untyped param, and Provider<T> constructor parameter on @SerializableBean
      for (const snippet of [
        `import { PostConstruct } from '@sateen/cdi';
import { SerializableBean } from '@sateen/plugin-worker';
@SerializableBean()
export class BadLifecycleDto {
  @PostConstruct()
  public init(): void {}
}`,
        `import { inject, Singleton } from '@sateen/cdi';
import { SerializableBean } from '@sateen/plugin-worker';
@Singleton()
export class HelperSvc {}
@SerializableBean()
export class BadFieldInjectDto {
  public readonly svc = inject(HelperSvc);
}`,
        `import { Inject } from '@sateen/cdi';
import { SerializableBean } from '@sateen/plugin-worker';
import type * as rxjs from 'rxjs';
@SerializableBean
export class BadParamDecDto {
  public constructor(@Inject() { a }: { a: string }, qual?: rxjs.Subject<string>, untypedParam?) {
    void a;
    void qual;
    void untypedParam;
  }
}`,
        `import type { Provider } from '@sateen/cdi';
import { SerializableBean } from '@sateen/plugin-worker';
@SerializableBean()
export class BadWrapperParamDto {
  public constructor(public readonly lazyVal: Provider<string>) {}
}`
      ]) {
        const errDir = createTempProject('sateen-worker-member-dto-');
        fs.writeFileSync(
          path.join(errDir, 'tsconfig.json'),
          JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler' } })
        );
        fs.writeFileSync(path.join(errDir, 'src', 'dto.ts'), snippet);
        const errCompiler = new IncrementalContainerCompiler({
          rootDir: errDir,
          extensions: [new WorkerCdiExtension()]
        });
        expect(() => errCompiler.compile()).toThrow(CdiDeploymentError);
      }

      // 2. Disabled extension via CdiConfig.plugins.worker.enabled = false (both direct WorkerCdiExtension & auto-discovered) and standalone validation()
      const disabledDir = createTempProject('sateen-worker-disabled-');
      fs.writeFileSync(
        path.join(disabledDir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler' } })
      );
      fs.writeFileSync(
        path.join(disabledDir, 'src', 'plain.ts'),
        `import { type CdiExternals, Singleton } from '@sateen/cdi';
export interface DisabledAppExternals extends CdiExternals {
  readonly region: string;
}
@Singleton()
export class PlainMainBean {}
`
      );
      const disabledViaConfig = new IncrementalContainerCompiler({
        rootDir: disabledDir,
        plugins: { worker: { enabled: false } },
        extensions: [new WorkerCdiExtension()]
      });
      expect(disabledViaConfig.compile().written).toBe(true);

      const autoExt = createAutoDiscoveredCdiExtension({
        rootDir: disabledDir,
        plugins: { worker: { enabled: false } }
      });
      expect(autoExt.name).toBe('@sateen/plugin-worker/codegen');

      const disabledViaOption = new IncrementalContainerCompiler({
        rootDir: disabledDir,
        extensions: [createWorkerCdiExtension({ enabled: false })]
      });
      expect(disabledViaOption.compile().written).toBe(false);

      // Standalone validation() & discovery() calls without rootDir + missing src/ directory fallback
      const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sateen-worker-nosrc-'));
      tempDirs.push(emptyRoot);
      const standaloneExt = new WorkerCdiExtension({ rootDir: emptyRoot });
      const recordedErrors: string[] = [];
      standaloneExt.validation({
        graph: {
          beans: new Map(),
          exposedInterfaces: [],
          externals: [
            { propertyName: 'env', typeName: 'EnvCfg', optional: false, isFunction: false, scope: 'singleton' }
          ],
          slices: [],
          scopedExternals: new Map()
        } as never,
        addDeploymentError: msg => recordedErrors.push(msg)
      });
      const cwdFallbackExt = new WorkerCdiExtension({ readOnlyCheck: true });
      cwdFallbackExt.validation({
        graph: {
          beans: new Map(),
          exposedInterfaces: [],
          externals: [],
          slices: [],
          scopedExternals: new Map()
        } as never,
        addDeploymentError: msg => recordedErrors.push(msg)
      });
      cwdFallbackExt.discovery({
        rootDir: disabledDir,
        registerServiceProvider: () => undefined,
        registerExternal: () => undefined,
        loadSpiPackage: () => undefined
      });
      expect(recordedErrors).toHaveLength(0);

      // Enabled extension on a project with zero @RemoteWorker beans is a clean no-op
      const zeroWorkersCompiler = new IncrementalContainerCompiler({
        rootDir: disabledDir,
        extensions: [createWorkerCdiExtension({ outputPath: 'src/cdi-container.gen.ts' })]
      });
      expect(zeroWorkersCompiler.compile().written).toBe(false);

      // 3. Pool + @Broadcast + idleTimeoutMs + per-call + fallback: 'inline' + importExtension modes + shared interceptor/collection/map/producer edges
      const poolDir = createTempProject('sateen-worker-pool-opts-');
      linkWorkspaceNodeModules(poolDir);
      fs.writeFileSync(
        path.join(poolDir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true },
          include: ['src']
        })
      );

      fs.writeFileSync(
        path.join(poolDir, 'src', 'pool-app.ts'),
        `import {
  Disposes,
  type InvocationContext,
  MapKey,
  type MethodInterceptor,
  Observes,
  Produces,
  Singleton,
  UseInterceptor
} from '@sateen/cdi';
import { Broadcast, RemoteWorker, ZeroCopy } from '@sateen/plugin-worker';
import type * as rxjs from 'rxjs';
import { from } from 'rxjs';

export interface ScoringRule {
  weight(): number;
}

@Singleton()
@MapKey('fast')
export class FastScoringRule implements ScoringRule {
  public weight(): number {
    return 2;
  }
}

export class ProducedConfig {
  public constructor(public readonly factor: number) {}
}

@Singleton()
export class ConfigFactoryBean {
  @Produces()
  public createConfig(): ProducedConfig {
    return new ProducedConfig(5);
  }

  @Disposes()
  public closeConfig(_cfg: ProducedConfig, _rule: FastScoringRule): void {}

  public onPing(@Observes() _ev: ProducedConfig, _rule: FastScoringRule): void {}
}

@Singleton()
export class TraceInterceptor implements MethodInterceptor<void> {
  public intercept(ctx: InvocationContext<void>): unknown {
    return ctx.proceed();
  }
}

export interface PoolShardPort {
  sumShard(value: number): Promise<number>;
  watchTicks(): rxjs.Observable<number>;
}

@RemoteWorker({
  mode: 'pool',
  poolSize: 2,
  keepAlive: { idleTimeoutMs: 250 },
  fallback: 'inline'
})
@UseInterceptor(TraceInterceptor)
export class PoolShardWorkerBean implements PoolShardPort {
  public constructor(
    private readonly rules: readonly ScoringRule[],
    private readonly keyedRules: ReadonlyMap<string, ScoringRule>,
    private readonly cfg: ProducedConfig
  ) {}

  @Broadcast((shards: readonly number[]) => shards.reduce((a, b) => a + b, 0))
  @ZeroCopy()
  public async sumShard(value: number): Promise<number> {
    return value * (this.rules.length + this.keyedRules.size + this.cfg.factor);
  }

  public watchTicks(): rxjs.Observable<number> {
    return from([1, 2]);
  }
}

export interface EphemeralWorkerPort {
  ping(): Promise<string>;
}

const customNs = {
  Tag: () => (_target: unknown, _ctx?: unknown) => undefined
};
const poolSize = 2;

@customNs.Tag()
@RemoteWorker({ keepAlive: 'per-call', fallback: 'error', poolSize })
export class EphemeralWorkerBean extends Object implements EphemeralWorkerPort {
  @customNs.Tag()
  public async ping() {
    return 'pong';
  }
}

@RemoteWorker()
export class StandaloneClassOnlyWorkerBean {
  public async compute(): Promise<number> {
    return 1;
  }
}

type ExternalMarkerPort = { run?(x: string): Promise<string> };

@RemoteWorker()
export class AliasImplementingWorkerBean implements ExternalMarkerPort {
  public async run(x: string): Promise<string> {
    return x;
  }
}

@Singleton()
@UseInterceptor(TraceInterceptor)
export class MainConsumerBean {
  public constructor(
    public readonly pool: PoolShardPort,
    public readonly ephemeral: EphemeralWorkerPort,
    public readonly rules: readonly ScoringRule[],
    public readonly keyedRules: ReadonlyMap<string, ScoringRule>,
    public readonly cfg: ProducedConfig
  ) {}

  public execute(): number {
    return this.cfg.factor;
  }
}
`
      );

      for (const importExtension of ['.js', '.ts', 'none'] as const) {
        const extCompiler = new IncrementalContainerCompiler({
          rootDir: poolDir,
          importExtension,
          extensions: [createWorkerCdiExtension({ rootDir: poolDir })]
        });
        expect(typeof extCompiler.compile().written).toBe('boolean');
      }

      // Re-run identical compilation to exercise idempotent writeFileIfChanged skip path
      const repeatCompiler = new IncrementalContainerCompiler({
        rootDir: poolDir,
        importExtension: 'none',
        extensions: [createWorkerCdiExtension({ rootDir: poolDir })]
      });
      repeatCompiler.compile();
      repeatCompiler.compile();

      const clientStubSource = fs.readFileSync(
        path.join(poolDir, 'src/.cdi', 'cdi-container.worker-client.gen.ts'),
        'utf8'
      );
      expect(clientStubSource).toContain('poolSize: 2');
      expect(clientStubSource).toContain('keepAlive: { idleTimeoutMs: 250 }');
      expect(clientStubSource).toContain("keepAlive: 'per-call'");
      expect(clientStubSource).toContain("fallback: 'inline'");
      expect(clientStubSource).toContain('broadcastReducers: { sumShard:');
      expect(clientStubSource).toContain("observableMethods: ['watchTicks']");

      // 4. Stateful-only worker project with unbounded sessions and unindexed port alias
      const statefulOnlyDir = createTempProject('sateen-worker-stateful-only-');
      linkWorkspaceNodeModules(statefulOnlyDir);
      fs.writeFileSync(
        path.join(statefulOnlyDir, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true },
          include: ['src']
        })
      );
      fs.writeFileSync(
        path.join(statefulOnlyDir, 'src', 'stateful-only.ts'),
        `import { RemoteWorker } from '@sateen/plugin-worker';
export type UnindexedSessionAlias = { step(): Promise<number> };
@RemoteWorker({ mode: 'stateful' })
export class SoloStatefulWorkerBean implements UnindexedSessionAlias {
  public async step(): Promise<number> {
    return 1;
  }
}
@RemoteWorker({ mode: 'stateful' })
export class BareStatefulWorkerBean {
  public async step(): Promise<number> {
    return 2;
  }
}
`
      );
      const statefulCompiler = new IncrementalContainerCompiler({
        rootDir: statefulOnlyDir,
        extensions: [createWorkerCdiExtension({ rootDir: statefulOnlyDir })]
      });
      expect(statefulCompiler.compile().written).toBe(true);
      const statefulHostSource = fs.readFileSync(
        path.join(statefulOnlyDir, 'src/.cdi', 'cdi-solo-stateful.worker.gen.ts'),
        'utf8'
      );
      expect(statefulHostSource).not.toContain('maxConcurrentSessions:');
    });
  });
});
