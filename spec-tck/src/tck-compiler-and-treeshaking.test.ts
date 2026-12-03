/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { CdiDeploymentError } from '@sateen/cdi';
import { sateenEsbuildPlugin, sateenPlugin } from '@sateen/cdi/bundler';
import { runCli } from '@sateen/cdi/cli';
import { checkContainerFreshness, defineConfig, loadProjectConfig, watchContainer } from '@sateen/cdi/codegen';
import { detectCallerTestFile, detectNearestProjectRoot, TestDeployment } from '@sateen/test-harness';
import * as esbuild from 'esbuild';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DefaultLowPlugin,
  HighPlugin,
  JsonOptInterceptor,
  TckPingConsumer,
  type TckPingEvent,
  type TckPluginPort,
  WrappingPluginDecorator
} from './tck-archive-fixtures';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('Compiler Compatibility Matrix, Tree-Shaking, CLI, Bundler Plugins, and TestDeployment Edge Cases', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-compiler-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('importExtension modes, class name collision aliasing, empty container emit, and strict tsc verification', () => {
    it('supports auto/node16/.js/.ts/none import extensions, disambiguates duplicate class names across files, and compiles cleanly under strict tsc', () => {
      const wsEmpty = createWorkspace();
      wsEmpty.writeFile('src/empty.ts', 'export const VERSION = 1;\n');
      const emptyGen = wsEmpty.generate({ output: 'src/cdi-container.gen.ts', containerPrefix: 'Empty' });
      expect(emptyGen.beanCount).toBe(0);
      expect(emptyGen.code).toContain('export type EmptyOverrides = Record<string, never>;');
      // Idempotent second generate returns written: false
      const secondGen = wsEmpty.generate({ output: 'src/cdi-container.gen.ts', containerPrefix: 'Empty' });
      expect(secondGen.written).toBe(false);

      const wsCollision = createWorkspace();
      wsCollision.writeFile(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'Node16',
            moduleResolution: 'Node16',
            strict: true,
            verbatimModuleSyntax: true,
            noImplicitOverride: true
          }
        })
      );
      wsCollision.writeFile(
        'src/a/worker.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class SharedNameBean {
          public readonly origin = 'a';
        }
      `
      );
      wsCollision.writeFile(
        'src/b/worker.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class SharedNameBean {
          public readonly origin = 'b';
        }
      `
      );

      // Node16 tsconfig should auto-select .js import extensions when importExtension is 'auto'
      const autoJs = wsCollision.generate({ output: 'src/cdi-container.gen.ts', importExtension: 'auto' });
      expect(autoJs.code).toContain("from './a/worker.js';");
      expect(autoJs.code).toContain('SharedNameBean as SharedNameBean2');

      const explicitJs = wsCollision.generate({ output: 'src/cdi-container.gen.ts', importExtension: '.js' });
      expect(explicitJs.code).toContain("from './a/worker.js';");

      const explicitTs = wsCollision.generate({ output: 'src/cdi-container.gen.ts', importExtension: '.ts' });
      expect(explicitTs.code).toContain("from './a/worker.ts';");

      const explicitNone = wsCollision.generate({ output: 'src/cdi-container.gen.ts', importExtension: 'none' });
      expect(explicitNone.code).toContain("from './a/worker';");

      // Programmatically typecheck generated file under strict verbatimModuleSyntax + noImplicitOverride
      const containerIndexDts = path.resolve(import.meta.dirname, '../../packages/cdi/dist/index.d.ts');
      wsCollision.writeFile(
        'tsconfig.strict.json',
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            verbatimModuleSyntax: true,
            noImplicitOverride: true,
            noUnusedLocals: true,
            noUnusedParameters: true,
            skipLibCheck: true,
            baseUrl: '.',
            paths: {
              '@sateen/cdi': [containerIndexDts]
            }
          },
          include: ['src']
        })
      );

      const cfgFile = ts.readConfigFile(path.join(wsCollision.rootDir, 'tsconfig.strict.json'), p =>
        fs.readFileSync(p, 'utf8')
      );
      const parsedCfg = ts.parseJsonConfigFileContent(cfgFile.config, ts.sys, wsCollision.rootDir);
      const program = ts.createProgram(parsedCfg.fileNames, parsedCfg.options);
      const diagnostics = ts.getPreEmitDiagnostics(program);
      expect(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);
    });

    it('eliminates unused @Singleton beans completely during esbuild tree-shaking when importing per-bean resolvers', async () => {
      const ws = createWorkspace();
      const containerDistIndex = path.resolve(import.meta.dirname, '../../packages/cdi/dist/index.js');
      ws.writeFile('package.json', JSON.stringify({ name: 'treeshake-fixture', type: 'module', sideEffects: false }));
      ws.writeFile(
        'src/lightweight.ts',
        `
        import { Singleton } from '@sateen/cdi';

        @Singleton()
        export class LightweightService {
          public ping(): string {
            return 'USED_LIGHTWEIGHT_MARKER';
          }
        }

        /** @singleton */
        export class SameFileJsdocUnusedService {
          public unused(): string {
            return 'DEAD_JSDOC_SAME_FILE_PAYLOAD';
          }
        }
      `
      );
      ws.writeFile(
        'src/bloated.ts',
        `
        import { Singleton } from '@sateen/cdi';

        @Singleton()
        export class BloatedDeadService {
          public heavy(): string {
            return 'DEAD_BLOATED_PAYLOAD_DO_NOT_BUNDLE';
          }
        }
      `
      );
      ws.generate();
      const entry = ws.writeFile(
        'src/entry.ts',
        `
        import { createAppScope, resolveLightweightService } from './.cdi/index.gen';
        const scope = createAppScope();
        console.log(resolveLightweightService(scope).ping());
      `
      );

      const bundle = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        format: 'esm',
        treeShaking: true,
        write: false,
        alias: {
          '@sateen/cdi': containerDistIndex
        }
      });

      const js = bundle.outputFiles[0]?.text ?? '';
      expect(js).toContain('USED_LIGHTWEIGHT_MARKER');
      expect(js).not.toContain('DEAD_BLOATED_PAYLOAD_DO_NOT_BUNDLE');
      expect(js).not.toContain('DEAD_JSDOC_SAME_FILE_PAYLOAD');
    });
  });

  describe('CLI commands, config loader, file watcher, and Vite/esbuild bundler plugins', () => {
    it('covers defineConfig, loadProjectConfig, checkContainerFreshness, watchContainer, runCli, sateenPlugin, and sateenEsbuildPlugin', async () => {
      const ws = createWorkspace();
      const cfg = defineConfig({ containerPrefix: 'Custom' });
      expect(cfg.containerPrefix).toBe('Custom');

      // Missing scan directory is gracefully skipped
      expect(checkContainerFreshness({ rootDir: ws.rootDir, scan: ['nonexistent-src'] })).toBe(false);

      ws.writeFile(
        'sateen.config.json',
        JSON.stringify({
          scan: ['src'],
          output: 'src/container.gen.ts',
          containerPrefix: 'Cli'
        })
      );
      ws.writeFile(
        'src/bean.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class CliBean {}
      `
      );

      const loaded = loadProjectConfig(ws.rootDir);
      expect(loaded.containerPrefix).toBe('Cli');

      const infoMessages: string[] = [];
      const errorMessages: string[] = [];
      const logger = {
        info: (msg: string): void => {
          infoMessages.push(msg);
        },
        error: (msg: string): void => {
          errorMessages.push(msg);
        }
      };

      // Stale check returns 1
      expect(await runCli(['check'], ws.rootDir, logger)).toBe(1);
      // Default command ('generate') returns 0
      expect(await runCli([], ws.rootDir, logger)).toBe(0);
      // Up-to-date check returns 0
      expect(await runCli(['check'], ws.rootDir, logger)).toBe(0);
      // Unknown command returns 1
      expect(await runCli(['invalid-cmd'], ws.rootDir, logger)).toBe(1);

      // Watch command via CLI and direct watchContainer error/rebuild callbacks
      const watchEvents: Array<{ err?: Error; count?: number }> = [];
      const handle = watchContainer({ rootDir: ws.rootDir, scan: ['src', 'missing-dir'] }, (err, res) => {
        watchEvents.push({ err, count: res?.beanCount });
      });
      expect(watchEvents.length).toBe(1);
      handle.close();

      // Invalid source graph triggers catch block in runCli -> returns 1
      ws.writeFile(
        'src/broken.ts',
        `
        import { Singleton } from '@sateen/cdi';
        export interface UnboundPort { go(): void; }
        @Singleton()
        export class BrokenBean { public constructor(public readonly p: UnboundPort) {} }
      `
      );
      expect(await runCli(['generate'], ws.rootDir, logger)).toBe(1);
      fs.unlinkSync(path.join(ws.rootDir, 'src/broken.ts'));

      // Bundler plugins
      const vitePlugin = sateenPlugin({ rootDir: ws.rootDir });
      expect(vitePlugin.name).toBe('sateen');
      vitePlugin.buildStart();
      vitePlugin.handleHotUpdate({ file: path.join(ws.rootDir, 'src/bean.ts') });
      vitePlugin.handleHotUpdate({ file: path.join(ws.rootDir, 'src/container.gen.ts') });
      vitePlugin.handleHotUpdate({ file: path.join(ws.rootDir, 'README.md') });

      let esbuildStartHook: (() => void) | undefined;
      const esbuildPlugin = sateenEsbuildPlugin({ rootDir: ws.rootDir });
      expect(esbuildPlugin.name).toBe('sateen-esbuild');
      esbuildPlugin.setup({
        onStart(cb): void {
          esbuildStartHook = cb;
        }
      });
      esbuildStartHook?.();
      expect(infoMessages.length).toBeGreaterThan(0);
      expect(errorMessages.length).toBeGreaterThan(0);
    });
  });

  describe('TestDeployment test harness lookup methods, dynamic imports, externals, and stack helpers', () => {
    it('supports getByName, getAllByName, bindExternals, fireEvent, fireEventAsync, discovery overrides, and dynamic class loading', async () => {
      await using deployment = await TestDeployment.create()
        .addClasses(HighPlugin, DefaultLowPlugin, WrappingPluginDecorator, JsonOptInterceptor, TckPingConsumer)
        .bindExternals({ endpoint: 'https://api.example.test' })
        .withDiscoveryMode('smart')
        .withDefaultUnannotatedScope('dependent')
        .boot();

      expect(deployment.graph.beans.size).toBe(5);

      const consumer = deployment.get(TckPingConsumer);
      expect(consumer.check()).toBe('https://api.example.test|wrap(high),wrap(low)|undefined');
      expect(deployment.get(JsonOptInterceptor).seenRetries).toBe(4);

      const primaryPlugin = deployment.getByName<TckPluginPort>('TckPluginPort');
      expect(primaryPlugin.runPlugin()).toBe('wrap(low)');

      const allPlugins = deployment.getAllByName<TckPluginPort>('TckPluginPort');
      expect(allPlugins.map(p => p.runPlugin())).toEqual(['wrap(high)', 'wrap(low)']);

      deployment.fireEvent<TckPingEvent>('TckPingEvent', { seq: 1 });
      await Promise.resolve();
      await deployment.fireEventAsync<TckPingEvent>('TckPingEvent', { seq: 2 });
      expect(consumer.pings).toEqual([1, 2]);

      expect(() => deployment.getByName('NonExistentBeanName')).toThrow(CdiDeploymentError);
    });

    it('dynamically imports auto-discovered collaborators not explicitly passed to addClasses and validates missing externals', async () => {
      const ws = createWorkspace();
      ws.writeFile('package.json', JSON.stringify({ name: 'dyn-archive', type: 'module' }));
      ws.writeFile(
        'src/collab.ts',
        `
        export class AutoLoadedCollaborator {
          public greet(): string {
            return 'auto-loaded';
          }
        }
      `
      );
      const mainPath = ws.writeFile(
        'src/service.ts',
        `
        import { type CdiExternals, type Named, Singleton } from '@sateen/cdi';
        import { AutoLoadedCollaborator } from './collab';

        export interface DynExternals extends CdiExternals {
          readonly token: Named<string, 'token'>;
        }

        @Singleton()
        export class MainArchiveService {
          public constructor(
            private readonly collab: AutoLoadedCollaborator,
            private readonly token: Named<string, 'token'>
          ) {}

          public run(): string {
            return \`\${this.collab.greet()}:\${this.token}\`;
          }
        }
      `
      );

      const mod = (await import(mainPath)) as {
        MainArchiveService: new (...args: never) => { run(): string };
      };

      // Missing required external throws MISSING_BINDING on boot()
      const missingExtArchive = TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: mainPath,
        scanDirs: ['src']
      }).addClasses(mod.MainArchiveService);
      await expect(missingExtArchive.boot()).rejects.toThrow(CdiDeploymentError);

      // Explicit programmatic external binding + dynamic import of AutoLoadedCollaborator
      await using booted = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: mainPath,
        scanDirs: ['src']
      })
        .addClasses(mod.MainArchiveService)
        .bindExternal('token', 'tok-99', { typeName: 'string', qualifier: 'token' })
        .boot();

      expect(booted.get(mod.MainArchiveService).run()).toBe('auto-loaded:tok-99');
    });

    it('handles stack trace detection and project root discovery edge cases', () => {
      expect(detectCallerTestFile(undefined, '/harness')).toBeUndefined();
      expect(
        detectCallerTestFile('Error\n  at Object.<anonymous> (/node_modules/vitest/index.ts:1:1)', '/harness')
      ).toBeUndefined();
      expect(
        detectCallerTestFile(
          'Error\n  at create (/harness/archive.ts:10:5)\n  at suite (/app/src/my.test.ts:4:2)',
          '/harness'
        )
      ).toBe('/app/src/my.test.ts');

      const foundRoot = detectNearestProjectRoot(import.meta.filename);
      expect(fs.existsSync(path.join(foundRoot, 'package.json'))).toBe(true);
    });
  });
});
