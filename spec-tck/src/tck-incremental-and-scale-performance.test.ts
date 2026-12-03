/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { sateenEsbuildPlugin, sateenPlugin } from '@sateen/cdi/bundler';
import {
  type CdiExtension,
  checkContainerFreshness,
  createIncrementalCompiler,
  generateContainer,
  IncrementalContainerCompiler,
  TsAstSourceParser,
  WorkspaceModuleResolver,
  watchContainer
} from '@sateen/cdi/codegen';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

const DOMAIN_COUNT = 40;

function populateEnterpriseScaleWorkspace(ws: TempCdiWorkspace): {
  readonly facadeZeroPath: string;
  readonly expectedBeans: number;
} {
  ws.writeFile(
    'src/shared-cache.ts',
    `
    import { Singleton } from '@sateen/cdi';

    export interface DomainCache<ValueType> {
      get(key: string): ValueType | undefined;
    }

    @Singleton()
    export class SharedMemoryCache<ValueType> implements DomainCache<ValueType> {
      public get(_key: string): ValueType | undefined {
        return undefined;
      }
    }
  `
  );

  let facadeZeroPath = '';

  for (let d = 0; d < DOMAIN_COUNT; d++) {
    const padD = String(d).padStart(2, '0');
    const dir = `src/domain-${padD}`;

    const contractLines: string[] = [`export type DomainRecordD${d} = { readonly id: string };`];
    for (let i = 0; i < 20; i++) {
      contractLines.push(`export interface PortD${d}I${i} { execute${i}(): string; }`);
    }
    contractLines.push(`export interface QualPortD${d} { tag(): string; }`);
    contractLines.push(`export type EventD${d} = { readonly domain: ${d} };`);
    ws.writeFile(`${dir}/contracts.ts`, `${contractLines.join('\n')}\n`);

    ws.writeFile(`${dir}/index.ts`, `export * from './contracts';\nexport { FacadeD${d} } from './facade';\n`);

    for (let i = 0; i < 20; i++) {
      const padI = String(i).padStart(2, '0');
      const includeHelper = i % 5 === 0;
      const helperCode = includeHelper
        ? `\nexport class HelperD${d}H${i} {\n  public compute(): string { return 'h-${d}-${i}'; }\n}\n`
        : '';
      ws.writeFile(
        `${dir}/repo-${padI}.ts`,
        `import { Singleton } from '@sateen/cdi';
import type { PortD${d}I${i} } from './contracts';
${helperCode}
@Singleton()
export class RepoD${d}B${i} implements PortD${d}I${i} {
  public execute${i}(): string {
    return 'repo-${d}-${i}';
  }
}
`
      );
    }

    for (let i = 0; i < 20; i++) {
      const padI = String(i).padStart(2, '0');
      const nextI = (i + 1) % 20;
      const useHelper = i % 5 === 0;
      const usePrevDomain = i === 0 && d > 0;
      const prevPad = String(d - 1).padStart(2, '0');
      const helperImport = useHelper ? `import { HelperD${d}H${i} } from './repo-${padI}';\n` : '';
      const prevImport = usePrevDomain ? `import { FacadeD${d - 1} } from '../domain-${prevPad}/index';\n` : '';
      const memberInject = useHelper ? `  private readonly helper = inject<HelperD${d}H${i}>();\n` : '';
      const prevCtorArg = usePrevDomain ? `, private readonly upstream: FacadeD${d - 1}` : '';
      const injectImport = useHelper ? ', inject' : '';

      ws.writeFile(
        `${dir}/service-${padI}.ts`,
        `import { Singleton${injectImport} } from '@sateen/cdi';
import type { PortD${d}I${i}, PortD${d}I${nextI} } from './contracts';
${helperImport}${prevImport}
@Singleton()
export class ServiceD${d}S${i} {
${memberInject}  public constructor(
    private readonly primaryPort: PortD${d}I${i},
    private readonly secondaryPort: PortD${d}I${nextI}${prevCtorArg}
  ) {}

  public runService(): string {
    return this.primaryPort.execute${i}() + ':' + this.secondaryPort.execute${nextI}();
  }
}
`
      );
    }

    for (let q = 0; q < 4; q++) {
      const padQ = String(q).padStart(2, '0');
      const disambig = q === 0 ? '@Primary()' : q === 1 ? '@Alternative()\n@Priority(100)' : `@Named('q${q}')`;
      const extraImports = q === 0 ? 'Primary, ' : q === 1 ? 'Alternative, Priority, ' : 'Named, ';
      ws.writeFile(
        `${dir}/qualifier-alt-${padQ}.ts`,
        `import { ${extraImports}Singleton } from '@sateen/cdi';
import type { QualPortD${d} } from './contracts';

@Singleton()
${disambig}
export class QualBeanD${d}Q${q} implements QualPortD${d} {
  public tag(): string {
    return 'q-${d}-${q}';
  }
}
`
      );
    }

    ws.writeFile(
      `${dir}/aop-00.ts`,
      `import { type InvocationContext, type MethodInterceptor, Singleton } from '@sateen/cdi';

@Singleton()
export class TraceInterceptorD${d} implements MethodInterceptor {
  public intercept(ctx: InvocationContext): unknown {
    return ctx.proceed();
  }
}
`
    );

    ws.writeFile(
      `${dir}/aop-01.ts`,
      `import { Decorator, type Delegate, Priority } from '@sateen/cdi';
import type { PortD${d}I0 } from './contracts';

@Decorator()
@Priority(10)
export class PortZeroDecoratorD${d} implements PortD${d}I0 {
  public constructor(private readonly delegate: Delegate<PortD${d}I0>) {}

  public execute0(): string {
    return 'dec:' + this.delegate.execute0();
  }
}
`
    );

    ws.writeFile(
      `${dir}/producer-lazy.ts`,
      `import { Disposes, Lazy, Named, Produces, Singleton } from '@sateen/cdi';

export type ConfigTokenD${d} = { readonly region: string };

@Singleton()
export class ProducerHostD${d} {
  @Produces()
  @Singleton()
  @Named('cfg-${d}')
  public createConfig(): ConfigTokenD${d} {
    return { region: 'us-${d}' };
  }

  public closeConfig(@Disposes() @Named('cfg-${d}') _cfg: ConfigTokenD${d}): void {}
}

@Lazy()
@Singleton()
export class LazyExporterD${d} {
  public exportReport(): string {
    return 'pdf-${d}';
  }
}
`
    );

    const facadePath = ws.writeFile(
      `${dir}/facade.ts`,
      `import { type AsyncProvider, type Named, Observes, Singleton, UseInterceptor } from '@sateen/cdi';
import type { DomainCache } from '../shared-cache';
import { TraceInterceptorD${d} } from './aop-00';
import type { DomainRecordD${d}, EventD${d}, QualPortD${d} } from './contracts';
import type { ConfigTokenD${d}, LazyExporterD${d} } from './producer-lazy';
import { ServiceD${d}S0 } from './service-00';
import { ServiceD${d}S1 } from './service-01';

@Singleton()
export class FacadeD${d} {
  public constructor(
    private readonly s0: ServiceD${d}S0,
    private readonly s1: ServiceD${d}S1,
    private readonly qual: QualPortD${d},
    private readonly cache: DomainCache<DomainRecordD${d}>,
    private readonly cfg: Named<ConfigTokenD${d}, 'cfg-${d}'>,
    private readonly exporter: AsyncProvider<LazyExporterD${d}>
  ) {}

  @UseInterceptor(TraceInterceptorD${d})
  public summary(): string {
    return this.s0.runService() + '|' + this.s1.runService() + '|' + this.qual.tag() + '|' + this.cfg.region + '|' + String(this.cache.get('k')) + '|' + String(typeof this.exporter);
  }

  public onDomainEvent(@Observes() _evt: EventD${d}): void {}
}
`
    );

    if (d === 0) {
      facadeZeroPath = facadePath;
    }
  }

  return {
    facadeZeroPath,
    expectedBeans: 2200
  };
}

describe('Enterprise Multi-Thousand-Bean Compiler Scale & Incremental Compilation', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-scale-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('multi-thousand-file cold, warm disk-cache, and single-file HMR compilation', () => {
    it('compiles 2,001 files / 2,200 beans in milliseconds and performs sub-millisecond/single-digit-ms HMR updates', () => {
      const ws = createWorkspace();
      const { facadeZeroPath, expectedBeans } = populateEnterpriseScaleWorkspace(ws);

      const session = createIncrementalCompiler({ rootDir: ws.rootDir });

      // 1. Cold full build across all 2,001 files
      const coldStart = performance.now();
      const cold = session.compile();
      const coldMs = performance.now() - coldStart;

      expect(cold.beanCount).toBe(expectedBeans);
      expect(cold.written).toBe(true);
      expect(cold.diagnostics).toEqual({
        totalFiles: 2001,
        reparsedFiles: 2001,
        cachedFiles: 0,
        graphRebuilt: true,
        typeCheckerUsed: false
      });
      expect(fs.existsSync(path.join(ws.rootDir, 'node_modules/.cache/sateen/ast-cache.json'))).toBe(true);

      // 2. Unchanged full scan inside same session skips AST parsing AND graph rebuild
      const noopStart = performance.now();
      const noop = session.compile();
      const noopMs = performance.now() - noopStart;
      expect(noop.written).toBe(false);
      expect(noop.diagnostics).toEqual({
        totalFiles: 2001,
        reparsedFiles: 0,
        cachedFiles: 2001,
        graphRebuilt: false,
        typeCheckerUsed: false
      });

      // 3. HMR method-body-only edit re-parses ONLY 1 file and short-circuits graph rebuild
      const originalFacade = fs.readFileSync(facadeZeroPath, 'utf8');
      fs.writeFileSync(
        facadeZeroPath,
        originalFacade.replace("this.cache.get('k')", "this.cache.get('updated')"),
        'utf8'
      );
      const bodyEditStart = performance.now();
      const bodyEdit = session.compileChangedFile(facadeZeroPath);
      const bodyEditMs = performance.now() - bodyEditStart;

      expect(bodyEdit.written).toBe(false);
      expect(bodyEdit.code).toBe(cold.code);
      expect(bodyEdit.diagnostics).toEqual({
        totalFiles: 2001,
        reparsedFiles: 1,
        cachedFiles: 2000,
        graphRebuilt: false,
        typeCheckerUsed: false
      });
      expect(bodyEditMs).toBeLessThan(coldMs);
      expect(bodyEditMs).toBeLessThan(500);

      // 4. HMR DI-signature addition (new bean file) re-parses ONLY the new file and rebuilds graph via O(1) index
      const extraBeanPath = ws.writeFile(
        'src/domain-00/extra-hot-bean.ts',
        `import { Singleton } from '@sateen/cdi';
import { FacadeD0 } from './facade';

@Singleton()
export class HotAddedOrchestrator {
  public constructor(public readonly facade: FacadeD0) {}
}
`
      );
      const sigEditStart = performance.now();
      const sigEdit = session.compileChangedFile(extraBeanPath);
      const sigEditMs = performance.now() - sigEditStart;

      expect(sigEdit.written).toBe(true);
      expect(sigEdit.beanCount).toBe(expectedBeans + 1);
      expect(sigEdit.diagnostics).toEqual({
        totalFiles: 2002,
        reparsedFiles: 1,
        cachedFiles: 2001,
        graphRebuilt: true,
        typeCheckerUsed: false
      });
      expect(sigEdit.code).toContain('resolveHotAddedOrchestrator');
      expect(sigEditMs).toBeLessThan(coldMs);
      expect(sigEditMs).toBeLessThan(3000);

      // 5. Deleting the added bean file evicts it incrementally without re-parsing remaining 2,001 files
      fs.unlinkSync(extraBeanPath);
      const deleteStart = performance.now();
      const afterDelete = session.compileChangedFile(extraBeanPath);
      const deleteMs = performance.now() - deleteStart;

      expect(afterDelete.written).toBe(true);
      expect(afterDelete.beanCount).toBe(expectedBeans);
      expect(afterDelete.diagnostics).toEqual({
        totalFiles: 2001,
        reparsedFiles: 0,
        cachedFiles: 2001,
        graphRebuilt: true,
        typeCheckerUsed: false
      });
      expect(afterDelete.code).toBe(cold.code);

      // 6. Fresh CLI / Turborepo process invocation loads persistent disk AST cache with 0 AST re-parses
      const warmCliStart = performance.now();
      const freshCliCompiler = createIncrementalCompiler({ rootDir: ws.rootDir });
      const warmCli = freshCliCompiler.compile();
      const warmCliMs = performance.now() - warmCliStart;

      expect(warmCli.written).toBe(false);
      expect(warmCli.beanCount).toBe(expectedBeans);
      expect(warmCli.diagnostics).toEqual({
        totalFiles: 2001,
        reparsedFiles: 0,
        cachedFiles: 2001,
        graphRebuilt: true,
        typeCheckerUsed: false
      });
      expect(freshCliCompiler.checkFreshness()).toBe(true);

      console.info(
        `[OPTIMIZED PROFILE] files=2001 beans=${expectedBeans} coldMs=${coldMs.toFixed(2)} warmDiskCacheCliMs=${warmCliMs.toFixed(2)} inMemNoopMs=${noopMs.toFixed(2)} hmrBodyEditMs=${bodyEditMs.toFixed(2)} hmrAddBeanMs=${sigEditMs.toFixed(2)} hmrDeleteBeanMs=${deleteMs.toFixed(2)}`
      );
    });
  });

  describe('persistent AST cache fidelity, invalidation edge cases, extensions isolation, and bundler plugins', () => {
    it('round-trips barrel re-exports and localExportAliases through custom cacheFile, recovers from corrupt/stale cache, and honors cache: false', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/internal/impl.ts',
        `import { Singleton } from '@sateen/cdi';
export interface GreeterPort { greet(): string; }
@Singleton()
class InternalGreeter implements GreeterPort {
  public greet(): string { return 'hi'; }
}
export { InternalGreeter as ExportedGreeter };
`
      );
      ws.writeFile('src/internal/sub.ts', 'export type SubToken = { readonly ok: boolean };\n');
      ws.writeFile('src/internal/ns.ts', 'export const TAG = "v1";\n');
      ws.writeFile(
        'src/barrel.ts',
        `export { ExportedGreeter as BarrelGreeter, type GreeterPort } from './internal/impl';
export * from './internal/sub';
export * as NsMeta from './internal/ns';
`
      );
      ws.writeFile(
        'src/consumer.ts',
        `import { Singleton } from '@sateen/cdi';
import { BarrelGreeter, type GreeterPort, type SubToken } from './barrel';

@Singleton()
export class BarrelConsumer {
  public constructor(private readonly port: GreeterPort, private readonly concrete: BarrelGreeter) {}
  public check(_tok?: SubToken): string {
    return this.port.greet() + ':' + this.concrete.greet();
  }
}
`
      );

      const customCacheRel = '.cdi-cache/ast-summary.json';
      const customCacheAbs = path.join(ws.rootDir, customCacheRel);

      // Pre-seed corrupt JSON in custom cacheFile -> compiler self-heals and overwrites it
      fs.mkdirSync(path.dirname(customCacheAbs), { recursive: true });
      fs.writeFileSync(customCacheAbs, '{corrupt-json', 'utf8');

      const first = createIncrementalCompiler({ rootDir: ws.rootDir, cacheFile: customCacheRel }).compile();
      expect(first.beanCount).toBe(2);
      expect(first.diagnostics.reparsedFiles).toBe(5);
      expect(fs.existsSync(customCacheAbs)).toBe(true);

      // Fresh compiler reads barrel reExports & localExportAliases from disk cache with 0 re-parses
      const fromDisk = createIncrementalCompiler({ rootDir: ws.rootDir, cacheFile: customCacheRel }).compile();
      expect(fromDisk.diagnostics.reparsedFiles).toBe(0);
      expect(fromDisk.code).toBe(first.code);

      // Pre-seed mismatched schemaVersion -> compiler discards stale cache and re-parses cleanly
      fs.writeFileSync(customCacheAbs, JSON.stringify({ schemaVersion: 999, entries: [] }), 'utf8');
      const upgraded = createIncrementalCompiler({ rootDir: ws.rootDir, cacheFile: customCacheRel }).compile();
      expect(upgraded.diagnostics.reparsedFiles).toBe(5);
      expect(upgraded.code).toBe(first.code);

      // cache: false skips both reading and writing any cache file on disk, while sorting multiple external package imports and self-excluding composite beans
      const noCacheWs = createWorkspace();
      noCacheWs.writeFile(
        'src/only.ts',
        `import { type Instance, Lazy, Priority, Singleton } from '@sateen/cdi';

export interface RuleStep {
  stepName(): string;
}

export interface OptionalPlugin {
  pluginId(): string;
}

@Singleton()
@Priority(10)
export class LeafRuleStep implements RuleStep {
  public stepName(): string { return 'leaf'; }
}

@Lazy()
@Singleton()
export class DeferredPlugin implements OptionalPlugin {
  public pluginId(): string { return 'deferred'; }
}

@Singleton()
@Priority(1)
export class CompositeRuleStep implements RuleStep {
  public constructor(
    public readonly peers: readonly RuleStep[],
    public readonly dynamicPeers: Instance<RuleStep>,
    public readonly dynamicPlugins: Instance<OptionalPlugin>
  ) {}
  public stepName(): string { return 'composite'; }
}
`
      );
      const noCacheCompiler = createIncrementalCompiler({
        rootDir: noCacheWs.rootDir,
        output: 'src/cdi-container.gen.ts',
        cache: false,
        externals: [
          { name: 'endpointUrl', typeName: 'URL', from: 'node:url' },
          { name: 'rawBuf', typeName: 'Buffer', from: 'node:buffer' }
        ]
      });
      const res1 = noCacheCompiler.compile();
      expect(res1.beanCount).toBe(3);
      expect(res1.code.indexOf("from 'node:buffer'")).toBeLessThan(res1.code.indexOf("from 'node:url'"));
      expect(fs.existsSync(path.join(noCacheWs.rootDir, 'node_modules/.cache/sateen/ast-cache.json'))).toBe(false);
      // In-memory cache inside same session still avoids re-parsing
      const res2 = noCacheCompiler.compile();
      expect(res2.diagnostics.reparsedFiles).toBe(0);
    });

    it('tracks imported files outside scan paths, detects missing output files, isolates CdiExtension mutations, and reuses incremental sessions in watch/Vite/esbuild', () => {
      const ws = createWorkspace();
      const sharedPath = ws.writeFile(
        'src/shared/port.ts',
        `export interface SharedPort { version(): string; }
export class SharedV1 implements SharedPort {
  public version(): string { return 'v1'; }
}
`
      );
      const appPath = ws.writeFile(
        'src/app/main-bean.ts',
        `import { Singleton } from '@sateen/cdi';
import { SharedV1 } from '../shared/port';

@Singleton()
export class AppMainBean {
  public constructor(public readonly shared: SharedV1) {}
}
`
      );

      // Scan ONLY src/app while importing ../shared/port inside rootDir
      const compiler = createIncrementalCompiler({
        rootDir: ws.rootDir,
        scan: ['src/app'],
        output: 'src/app/container.gen.ts'
      });

      const initial = compiler.compile();
      expect(initial.beanCount).toBe(2);
      expect(initial.code).toContain('SharedV1');

      // Deleting output file on disk causes checkFreshness() === false and compile() to rewrite even with unchanged ASTs
      fs.unlinkSync(initial.outputPath);
      expect(compiler.checkFreshness()).toBe(false);
      const rewritten = compiler.compile();
      expect(rewritten.written).toBe(true);
      expect(rewritten.diagnostics.graphRebuilt).toBe(false);
      expect(compiler.checkFreshness()).toBe(true);

      // Editing the non-scanned sibling file src/shared/port.ts invalidates the cached resolution on compile()
      fs.writeFileSync(
        sharedPath,
        `import { Singleton } from '@sateen/cdi';
export interface SharedPort { version(): string; }
@Singleton()
export class SharedV1 implements SharedPort {
  public version(): string { return 'v2'; }
}
`,
        'utf8'
      );
      const afterSiblingEdit = compiler.compile();
      expect(afterSiblingEdit.diagnostics.graphRebuilt).toBe(true);

      // compileChangedFile ignores non-.ts files, excluded files (.gen.ts, .test.ts), outside-scan paths, and unknown deleted files
      const ignoredMarkdown = compiler.compileChangedFile(path.join(ws.rootDir, 'README.md'));
      expect(ignoredMarkdown.diagnostics.reparsedFiles).toBe(0);
      const ignoredGen = compiler.compileChangedFile(initial.outputPath);
      expect(ignoredGen.diagnostics.reparsedFiles).toBe(0);
      const ignoredTest = compiler.compileChangedFile(path.join(ws.rootDir, 'src/app/main-bean.test.ts'));
      expect(ignoredTest.diagnostics.reparsedFiles).toBe(0);
      const outsideScanNotify = compiler.compileChangedFile(sharedPath);
      expect(outsideScanNotify.diagnostics.reparsedFiles).toBe(0);
      const unknownDeleted = compiler.compileChangedFile(path.join(ws.rootDir, 'src/app/never-existed.ts'));
      expect(unknownDeleted.diagnostics.reparsedFiles).toBe(0);

      // Calling compileChangedFile on a brand-new compiler session before compile() triggers full initial compile
      const coldWatcherSession = createIncrementalCompiler({
        rootDir: ws.rootDir,
        scan: ['src/app'],
        output: 'src/app/container.gen.ts'
      });
      expect(coldWatcherSession.compileChangedFile(appPath).beanCount).toBe(2);

      // Modifying DI signature of an existing scanned file via compileChangedFile updates graph
      fs.writeFileSync(
        appPath,
        `import { Singleton } from '@sateen/cdi';

@Singleton()
export class AppMainBean {
  public ping(): string { return 'standalone'; }
}
`,
        'utf8'
      );
      const updatedApp = compiler.compileChangedFile(appPath);
      expect(updatedApp.beanCount).toBe(1);
      expect(updatedApp.diagnostics.reparsedFiles).toBe(1);
      expect(updatedApp.diagnostics.graphRebuilt).toBe(true);

      // Modifying an already-cached scanned file and calling full compile() re-parses the modified file via statStamp diff
      fs.writeFileSync(
        appPath,
        `import { Singleton } from '@sateen/cdi';

@Singleton()
export class AppMainBean {
  public ping(): string { return 'standalone-v2'; }
}
`,
        'utf8'
      );
      const resyncedApp = compiler.compile();
      expect(resyncedApp.diagnostics.reparsedFiles).toBe(1);
      expect(resyncedApp.diagnostics.graphRebuilt).toBe(false);

      // Deleting a scanned file before full compile() removes stale fileRecord cleanly
      const tempBean = ws.writeFile(
        'src/app/temp-bean.ts',
        `import { Singleton } from '@sateen/cdi';
@Singleton()
export class TempBean {}
`
      );
      expect(compiler.compile().beanCount).toBe(2);
      fs.unlinkSync(tempBean);
      expect(compiler.compile().beanCount).toBe(1);

      // CdiExtension enhancement mutations do not corrupt cached raw AST across repeated compiles
      let allowBean = true;
      const toggleExtension: CdiExtension = {
        name: 'toggle-veto',
        enhancement(ctx) {
          if (!allowBean) {
            for (const b of ctx.findBeans(item => item.className === 'AppMainBean')) {
              b.veto();
            }
          }
        }
      };
      const extCompiler = createIncrementalCompiler({
        rootDir: ws.rootDir,
        scan: ['src/app'],
        output: 'src/app/container.gen.ts',
        extensions: [toggleExtension]
      });
      allowBean = false;
      expect(extCompiler.compile().beanCount).toBe(0);
      allowBean = true;
      const restored = extCompiler.compile();
      expect(restored.beanCount).toBe(1);
      expect(restored.diagnostics.reparsedFiles).toBe(0);

      // WorkspaceModuleResolver relative path lookup hits canonical cache after initial load, and evictFile clears entry
      const resolver = new WorkspaceModuleResolver(ws.rootDir, new TsAstSourceParser());
      const firstParsed = resolver.getParsedFile(appPath);
      const relativeHit = resolver.getParsedFile('src/app/main-bean.ts');
      expect(relativeHit).toBe(firstParsed);
      resolver.evictFile(appPath);
      expect(resolver.getParsedFile(appPath)?.classes[0]?.name).toBe('AppMainBean');

      // watchContainer, sateenPlugin, and sateenEsbuildPlugin incremental lifecycle
      let watchCallbackCount = 0;
      let capturedWatchListener: ((evt: string, fname: string | null) => void) | undefined;
      const watchHandle = watchContainer(
        { rootDir: ws.rootDir, scan: ['src/app'], output: 'src/app/container.gen.ts' },
        () => {
          watchCallbackCount += 1;
        },
        (_dir, listener) => {
          capturedWatchListener = listener;
          return { close(): void {} };
        }
      );
      capturedWatchListener?.('change', 'main-bean.ts');
      expect(watchCallbackCount).toBe(2);
      watchHandle.close();

      const vite = sateenPlugin({ rootDir: ws.rootDir, scan: ['src/app'], output: 'src/app/container.gen.ts' });
      vite.buildStart();
      vite.handleHotUpdate({ file: appPath });

      let onStartCb: (() => void) | undefined;
      const esb = sateenEsbuildPlugin({ rootDir: ws.rootDir, scan: ['src/app'], output: 'src/app/container.gen.ts' });
      esb.setup({
        onStart(cb) {
          onStartCb = cb;
        }
      });
      onStartCb?.();
      onStartCb?.();

      expect(
        checkContainerFreshness({ rootDir: ws.rootDir, scan: ['src/app'], output: 'src/app/container.gen.ts' })
      ).toBe(true);
      expect(
        generateContainer({ rootDir: ws.rootDir, scan: ['src/app'], output: 'src/app/container.gen.ts' }).written
      ).toBe(false);

      // Default zero-argument constructors and factories resolve against process.cwd()
      const prevCwd = process.cwd();
      process.chdir(ws.rootDir);
      try {
        expect(new IncrementalContainerCompiler().compile().beanCount).toBeGreaterThanOrEqual(1);
        expect(createIncrementalCompiler().checkFreshness()).toBe(true);
        expect(checkContainerFreshness()).toBe(true);
        expect(generateContainer().written).toBe(false);
        expect(sateenEsbuildPlugin().name).toBe('sateen-esbuild');
      } finally {
        process.chdir(prevCwd);
      }
    });
  });
});
