/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CdiDeploymentError } from '@sateen/cdi';
import { sateenPlugin } from '@sateen/cdi/bundler';
import { runCli } from '@sateen/cdi/cli';
import {
  BeanGraphBuilder,
  loadProjectConfig,
  TreeShakableCodeEmitter,
  TsAstSourceParser,
  type WatchDirectoryAdapter,
  WorkspaceModuleResolver,
  watchContainer
} from '@sateen/cdi/codegen';
import {
  DefaultTestDeploymentBuilder,
  detectCallerTestFile,
  detectNearestProjectRoot,
  TestDeployment,
  TestWorkspaceIndex
} from '@sateen/test-harness';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AlphaPortBean,
  AmbiguousPortOne,
  AmbiguousPortTwo,
  ArchiveEventAndProviderBean,
  ArchiveNoticeObserverBean,
  type ArchivePort,
  ArchivePortDecorator,
  BetaPortBean,
  HighPriorityPortBean,
  JsdocArchiveInterceptor,
  JsdocInterceptedArchiveBean,
  PrimaryRankedPortBean,
  PrimarySecondaryPort,
  ScopedArchiveBean,
  type SecondaryPort,
  SingleAltQualifiedPortBean,
  StandaloneLookupBean,
  TiedAltOne,
  TiedAltTwo
} from './tck-archive-fixtures';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('AST Syntax Breadth, Module Resolver Edge Cases, Watch Mode, and TestDeployment Archive Specification', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-edge-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('AST parser syntax tolerance and cross-file transitive supertypes', () => {
    it('handles side-effect imports, destructuring, bare/member decorators, computed methods, generic refs, and local defineScope', async () => {
      const ws = createWorkspace();
      ws.writeFile('src/side-effect.ts', 'export const LOADED = true;\n');
      ws.writeFile(
        'src/a-early-child.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import { ZLateParent } from './z-late-parent';

        @Singleton()
        export class AEarlyChild extends ZLateParent {}
      `
      );
      ws.writeFile(
        'src/z-late-parent.ts',
        `
        export interface ZTransitivePort {
          pingLate(): string;
        }
        export class ZLateParent implements ZTransitivePort {
          public pingLate(): string {
            return 'late-ok';
          }
        }
      `
      );
      ws.writeFile(
        'src/base-parent.ts',
        `
        export interface GenericRepository<EntityType> {
          find(): EntityType;
        }
        export interface SubRepository extends GenericRepository<string> {}
        export class CrossFileBaseClass implements SubRepository {
          public find(): string {
            return 'from-base';
          }
        }
      `
      );
      ws.writeFile(
        'src/reexport-plain.ts',
        "export { CrossFileBaseClass, type GenericRepository } from './base-parent';\n"
      );
      ws.writeFile(
        'src/dup-iface-a.ts',
        `
        import { Singleton } from '@sateen/cdi';
        export interface SharedContract { ok(): boolean; }
        @Singleton()
        export class SharedImplA implements SharedContract {
          public ok(): boolean { return true; }
        }
      `
      );
      ws.writeFile(
        'src/dup-iface-b.ts',
        `
        import { Singleton } from '@sateen/cdi';
        export interface SharedContract { ok(): boolean; }
        @Singleton()
        export class SharedImplB implements SharedContract {
          public ok(): boolean { return false; }
        }
      `
      );
      ws.writeFile(
        'src/rich-syntax.ts',
        `
        import './side-effect';
        import { type CdiExternals, Decorator, type Delegate, Dependent, defineScope, Observes, Singleton } from '@sateen/cdi';
        import { CrossFileBaseClass, type GenericRepository } from './reexport-plain';

        const { ignoredDestructured } = { ignoredDestructured: 1 };
        void ignoredDestructured;

        const ns = {
          ClassNoop: () => (_target: unknown, _ctx?: unknown): void => {},
          MethodNoop: () => (_target: unknown, _ctx?: unknown): void => {}
        };
        const BareClassDecorator = (_target: unknown, _ctx?: unknown): void => {};
        const BareMethodDecorator = (_target: unknown, _ctx?: unknown): void => {};

        const LocalCustomScope = defineScope('local-custom');

        export interface CustomScopedContract {
          check(): string;
        }

        interface InternalUnexportedPort {
          label(): string;
        }

        @Dependent()
        export class InternalPortImpl implements InternalUnexportedPort {
          public label(): string {
            return 'dep-port';
          }
        }

        @Decorator()
        export class InternalPortDecorator implements InternalUnexportedPort {
          public constructor(private readonly inner: Delegate<InternalUnexportedPort>) {}
          public label(): string {
            return \`wrapped:\${this.inner.label()}\`;
          }
        }

        @Dependent()
        export class DiamondLeaf {}

        @Dependent()
        export class DiamondMid {
          public constructor(public readonly leaf: DiamondLeaf) {}
        }

        @Dependent()
        export class DiamondBranch {
          public constructor(
            public readonly directLeaf: DiamondLeaf,
            public readonly mid: DiamondMid
          ) {}
        }

        @Singleton()
        export class DiamondSingletonConsumer {
          public constructor(
            public readonly branch: DiamondBranch,
            public readonly genericRepo: GenericRepository<string>
          ) {}
        }

        @Singleton()
        @ns.ClassNoop()
        @BareClassDecorator
        export class DerivedCrossFileService extends CrossFileBaseClass {
          public constructor({ fallback } = { fallback: 'ok' }, untyped = 42) {
            super();
            void fallback;
            void untyped;
          }

          public [Symbol.toStringTag](): string {
            return 'Derived';
          }

          @ns.MethodNoop()
          @BareMethodDecorator
          @Observes()
          public onEmptyObserver(): void {}

          /**
           * @observes
           * @useInterceptor
           */
          public onEmptyJsdocObserver(): void {}
        }

        @LocalCustomScope()
        export class LocalScopedWorker implements CustomScopedContract {
          public constructor(private readonly port: InternalUnexportedPort) {}
          public check(): string {
            return this.port.label();
          }
        }

        export interface SameFileClassExternals extends CdiExternals {
          readonly prebuiltImpl: InternalPortImpl;
        }
      `
      );

      const { result } = await ws.generateAndImport({
        externals: [
          {
            name: 'parsedUrl',
            typeName: 'URL',
            from: 'node:url'
          }
        ]
      });

      expect(result.code).toContain("import type { URL } from 'node:url';");
      expect(result.beanCount).toBeGreaterThanOrEqual(5);
    });
  });

  describe('WorkspaceModuleResolver in-memory priming, circular barrels, and boundary escapes', () => {
    it('supports primeFile, terminates on circular wildcard barrels, and blocks relative imports outside allowedRoots', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            paths: {
              '@missing-exact': ['src/missing.ts'],
              '@missing-wild/*': ['src/missing/*']
            }
          }
        })
      );
      ws.writeFile('src/circ-a.ts', "export * from './circ-b';\n");
      ws.writeFile('src/circ-b.ts', "export * from './circ-a';\n");
      ws.writeFile(
        'src/named-barrel.ts',
        `
        export { OtherItem } from './circ-a';
        export { ExternalNamed } from 'external-pkg';
      `
      );
      ws.writeFile(
        'src/escape.ts',
        `
        import { Outside } from '../../../outside-workspace';
        import { ExactMiss } from '@missing-exact';
        import { WildMiss } from '@missing-wild/item';
        import { Ghost } from './circ-a';
        import { ExternalNamed, UnmatchedFromBarrel } from './named-barrel';
        export { Outside, ExactMiss, WildMiss, Ghost, ExternalNamed, UnmatchedFromBarrel };
      `
      );

      const parser = new TsAstSourceParser();
      const resolver = new WorkspaceModuleResolver(ws.rootDir, parser, undefined, [path.join(ws.rootDir, 'src')]);

      const primed = resolver.primeFile(
        path.join(ws.rootDir, 'src/in-memory.ts'),
        `
        import { Singleton } from '@sateen/cdi';
        import { ExternalEntity, ExternalValidate } from 'external-annotations';

        @ExternalEntity()
        export class ThirdPartyClassDecorated {}

        @Singleton()
        export class PrimedBean {
          @ExternalValidate()
          public execute(): string {
            return 'ok';
          }
        }
      `
      );
      expect(primed.classes[0]?.name).toBe('ThirdPartyClassDecorated');

      // Unexistent source file fallback
      expect(resolver.resolveSymbol(path.join(ws.rootDir, 'src/absent.ts'), 'LocalSym')).toContain('#LocalSym');

      const escapePath = path.join(ws.rootDir, 'src/escape.ts');
      expect(resolver.resolveSymbol(escapePath, 'Outside')).toBe('../../../outside-workspace#Outside');
      expect(resolver.resolveSymbol(escapePath, 'ExactMiss')).toBe('@missing-exact#ExactMiss');
      expect(resolver.resolveSymbol(escapePath, 'WildMiss')).toBe('@missing-wild/item#WildMiss');
      expect(resolver.resolveSymbol(escapePath, 'Ghost')).toContain('#Ghost');
      expect(resolver.resolveSymbol(escapePath, 'ExternalNamed')).toContain('#ExternalNamed');
      expect(resolver.resolveSymbol(escapePath, 'UnmatchedFromBarrel')).toContain('#UnmatchedFromBarrel');

      // Null tsconfig.json and omitted allowedDirs fallback
      const brokenTsConfigWs = createWorkspace();
      brokenTsConfigWs.writeFile('tsconfig.json', 'null');
      const fallbackResolver = new WorkspaceModuleResolver(brokenTsConfigWs.rootDir);
      expect(fallbackResolver.prefersJsExtension).toBe(false);

      // Direct BeanGraphBuilder + TreeShakableCodeEmitter invocation with default options
      const builder = new BeanGraphBuilder(resolver);
      const graph = builder.build([primed]);
      const emitter = new TreeShakableCodeEmitter();
      const code = emitter.emit(graph, { outputFilePath: path.join(ws.rootDir, 'container.gen.ts') });
      expect(code).toContain("from './src/in-memory';");
    });
  });

  describe('watchContainer, runCli watch mode, loadProjectConfig defaults, and sateenPlugin defaults', () => {
    it('drives file watcher rebuilds and validation error callbacks deterministically via WatchDirectoryAdapter', async () => {
      const ws = createWorkspace();
      ws.writeFile(' hidden-or-dot/.ignored.ts', 'export const x = 1;\n');
      ws.writeFile('node_modules/pkg/index.ts', 'export const y = 2;\n');
      const directFile = ws.writeFile(
        'src/direct.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class DirectWatchBean {}
      `
      );

      // Scan a direct .ts file path as well as directory
      const withoutJsonCfg = loadProjectConfig(ws.rootDir, { scan: [directFile] });
      expect(withoutJsonCfg.scan).toEqual([directFile]);

      let capturedListener: ((eventType: string, filename: string | null) => void) | undefined;
      let closedCount = 0;
      const fakeWatchAdapter: WatchDirectoryAdapter = (_dir, listener) => {
        capturedListener = listener;
        return {
          close(): void {
            closedCount += 1;
          }
        };
      };

      const cliInfos: string[] = [];
      const cliErrors: string[] = [];
      let cliWatcherHandle: { close(): void } | undefined;

      const exitCode = await runCli(
        ['watch'],
        ws.rootDir,
        {
          info: m => cliInfos.push(m),
          error: m => cliErrors.push(m)
        },
        {
          watchAdapter: fakeWatchAdapter,
          onWatchReady: handle => {
            cliWatcherHandle = handle;
          }
        }
      );

      expect(exitCode).toBe(0);
      expect(cliInfos.some(m => m.includes('Updated'))).toBe(true);

      // Null filename, non-ts filename, and excluded .gen.ts filename are ignored
      capturedListener?.('change', null);
      capturedListener?.('change', 'notes.txt');
      capturedListener?.('change', 'container.gen.ts');

      // Unchanged .ts file triggers rebuild with written: false
      capturedListener?.('change', 'direct.ts');

      // Modified valid .ts file triggers rebuild with written: true
      ws.writeFile(
        'src/second.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class SecondWatchBean {}
      `
      );
      capturedListener?.('change', 'second.ts');

      // Invalid .ts file triggers catch -> logger.error
      ws.writeFile(
        'src/invalid.ts',
        `
        import { Singleton } from '@sateen/cdi';
        export interface MissingDep { go(): void; }
        @Singleton()
        export class InvalidWatchBean { public constructor(public readonly m: MissingDep) {} }
      `
      );
      capturedListener?.('change', 'invalid.ts');
      expect(cliErrors.length).toBeGreaterThan(0);

      cliWatcherHandle?.close();
      expect(closedCount).toBe(1);

      // Also exercise default real fs.watch adapter and default process.cwd() branches safely
      fs.unlinkSync(path.join(ws.rootDir, 'src/invalid.ts'));
      const originalCwd = process.cwd();
      process.chdir(ws.rootDir);
      try {
        const defaultPlugin = sateenPlugin();
        expect(defaultPlugin.name).toBe('sateen');
        const realWatcher = watchContainer();
        realWatcher.close();
      } finally {
        process.chdir(originalCwd);
      }
    });
  });

  describe('TestDeployment archive alternatives, scoped contexts, validation, and workspace index edge cases', () => {
    it('covers addAlternatives, validate, beginScope, getByName qualifiers, ambiguity errors, and explicit dispose', async () => {
      class InlineSecondaryAlt implements SecondaryPort {
        public ping(): string {
          return 'inline-alt';
        }
      }

      const validatedGraph = TestDeployment.create()
        .addClasses(
          AlphaPortBean,
          BetaPortBean,
          ArchivePortDecorator,
          AmbiguousPortOne,
          AmbiguousPortTwo,
          ScopedArchiveBean,
          StandaloneLookupBean
        )
        .addAlternatives(InlineSecondaryAlt)
        .validate();
      expect(validatedGraph.beans.size).toBe(8);

      const deployment = await TestDeployment.create()
        .addClasses(
          AlphaPortBean,
          BetaPortBean,
          ArchivePortDecorator,
          AmbiguousPortOne,
          AmbiguousPortTwo,
          ScopedArchiveBean,
          StandaloneLookupBean
        )
        .addAlternatives(InlineSecondaryAlt)
        .boot();

      // Qualified get and getByName with decorator wrapping
      expect(deployment.get(AlphaPortBean, 'alpha').runPort()).toBe('alpha');
      expect(deployment.getByName<ArchivePort>('ArchivePort', 'alpha').runPort()).toBe('dec:alpha');
      expect(deployment.getByName<ArchivePort>('ArchivePort', 'beta').runPort()).toBe('dec:beta');

      // Plain concrete class lookup via getByName and getAllByName (no matching supertype)
      expect(deployment.getByName<StandaloneLookupBean>('StandaloneLookupBean').value).toBe('standalone');
      expect(deployment.getAllByName<StandaloneLookupBean>('StandaloneLookupBean')).toHaveLength(1);

      // Lookup by base/interface constructor fallback to lookupByName
      abstract class SyntheticLookupToken {
        public readonly value = '';
      }
      Object.defineProperty(SyntheticLookupToken, 'name', { value: 'StandaloneLookupBean' });
      expect(deployment.get(SyntheticLookupToken).value).toBe('standalone');

      // Alternative winner via lookupByName
      expect(deployment.getByName<SecondaryPort>('SecondaryPort').ping()).toBe('inline-alt');

      // Child scope context get, getByName, and AsyncDisposable
      let capturedScoped: ScopedArchiveBean | undefined;
      {
        await using reqCtx = deployment.beginScope('archive-req');
        const scoped = reqCtx.get(ScopedArchiveBean);
        capturedScoped = scoped;
        expect(reqCtx.getByName<ScopedArchiveBean>('ScopedArchiveBean')).toBe(scoped);
      }
      expect(capturedScoped?.lifecycle).toEqual(['init', 'destroy']);

      const reqCtx2 = deployment.beginScope('archive-req');
      reqCtx2.get(ScopedArchiveBean);
      await reqCtx2.dispose();

      await deployment.dispose();

      // Primary selection in lookupByName when qualified/exposed fallback runs
      await using prioDeployment = await TestDeployment.create()
        .addClasses(AmbiguousPortOne, AmbiguousPortTwo, PrimarySecondaryPort)
        .boot();
      expect(prioDeployment.getByName<SecondaryPort>('SecondaryPort', undefined).ping()).toBe('primary');

      // Ambiguous non-alternative beans in lookupByName
      await using ambigBeansDeployment = await TestDeployment.create()
        .addClasses(AmbiguousPortOne, AmbiguousPortTwo)
        .boot();
      expect(() => ambigBeansDeployment.getByName('SecondaryPort')).toThrow(CdiDeploymentError);

      // Ambiguous tied alternatives in lookupByName
      await using ambigAltsDeployment = await TestDeployment.create().addClasses(TiedAltOne, TiedAltTwo).boot();
      expect(() => ambigAltsDeployment.getByName('SecondaryPort')).toThrow(CdiDeploymentError);

      // Qualified Primary, single Alternative, Priority sorting in getAllByName, JSDoc interceptor, EventEmitter & Provider
      await using richArchive = await TestDeployment.create()
        .addClasses(
          AlphaPortBean,
          BetaPortBean,
          HighPriorityPortBean,
          PrimaryRankedPortBean,
          SingleAltQualifiedPortBean,
          JsdocArchiveInterceptor,
          JsdocInterceptedArchiveBean,
          StandaloneLookupBean,
          ArchiveNoticeObserverBean,
          ArchiveEventAndProviderBean
        )
        .boot();

      expect(richArchive.getByName<ArchivePort>('ArchivePort', 'ranked').runPort()).toBe('primary-ranked');
      expect(richArchive.getByName<ArchivePort>('ArchivePort', 'alt-only').runPort()).toBe('single-alt');
      expect(richArchive.getAllByName<ArchivePort>('ArchivePort', 'ranked').map(p => p.runPort())).toEqual([
        'high',
        'primary-ranked'
      ]);
      expect(richArchive.getAllByName<ArchivePort>('ArchivePort').length).toBe(5);
      expect(richArchive.get(JsdocInterceptedArchiveBean).check()).toBe('jsdoc:raw');
      expect(richArchive.get(ArchiveEventAndProviderBean).trigger('EVT_OK')).toBe('standalone');
      expect(richArchive.get(ArchiveNoticeObserverBean).received).toEqual(['EVT_OK']);
    });

    it('handles unexported dynamic collaborators, unknown classes, file:// stack URLs, and workspace index edge cases', async () => {
      const ws = createWorkspace();
      ws.writeFile('package.json', JSON.stringify({ name: 'idx-edge', type: 'module' }));
      ws.writeFile('src/.hidden/skip.ts', 'export class Hidden {}\n');
      ws.writeFile(
        'src/sub/unexported-dep.ts',
        `
        class PrivateHelper {}
        export { PrivateHelper as RenamedOnly };
      `
      );
      const consumerFile = ws.writeFile(
        'src/sub/consumer.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import { RenamedOnly as PrivateHelper } from './unexported-dep';

        @Singleton()
        export class BadDynamicConsumer {
          public constructor(public readonly helper: PrivateHelper) {}
        }
      `
      );

      // Index scanning on single file, missing directory, and nested directory
      const idx = TestWorkspaceIndex.forWorkspace(ws.rootDir, ['src', 'missing-dir', consumerFile], {
        indexStrategy: 'eager'
      });
      expect(idx.getAllIndexedFiles().length).toBeGreaterThanOrEqual(2);
      expect(idx.locateClassSymbolId('BadDynamicConsumer')).toContain('consumer.ts#BadDynamicConsumer');
      expect(idx.locateClassSymbolId('PrivateHelper', consumerFile)).toContain('unexported-dep.ts#PrivateHelper');

      // Unknown class not in scanned workspace throws MISSING_BINDING
      class UnregisteredGhostClass {}
      expect(() =>
        TestDeployment.create({ rootDir: ws.rootDir, callerFile: consumerFile, scanDirs: ['src'] })
          .addClasses(UnregisteredGhostClass)
          .validate()
      ).toThrow(CdiDeploymentError);

      // Collaborator whose className is not exported under that name throws MISSING_BINDING on dynamic import
      const consumerMod = (await import(consumerFile)) as {
        BadDynamicConsumer: new (...args: never) => object;
      };
      await expect(
        TestDeployment.create({ rootDir: ws.rootDir, callerFile: consumerFile, scanDirs: ['src'] })
          .addClasses(consumerMod.BadDynamicConsumer)
          .boot()
      ).rejects.toThrow(CdiDeploymentError);

      // file:// URL and source-mapped sibling src/ skipping in detectCallerTestFile
      const fileUrl = pathToFileURL(consumerFile).href;
      const detected = detectCallerTestFile(
        `Error\n  at create (/harness/src/index.ts:1:1)\n  at suite (${fileUrl}:3:5)`,
        '/harness/dist'
      );
      expect(detected).toBe(consumerFile);

      // Directory argument and filesystem root fallback
      expect(detectNearestProjectRoot(path.join(ws.rootDir, 'src/sub'))).toBe(ws.rootDir);
      expect(detectNearestProjectRoot('/')).toBe('/');

      // DefaultTestDeploymentBuilder fallback when callerFile cannot be inferred from stack
      const prevCwd = process.cwd();
      process.chdir(ws.rootDir);
      try {
        const noCallerArchive = new DefaultTestDeploymentBuilder({}, path.resolve(import.meta.dirname, '../..'));
        expect(noCallerArchive.validate().beans.size).toBe(0);
      } finally {
        process.chdir(prevCwd);
      }
    });
  });
});
