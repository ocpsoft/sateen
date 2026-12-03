/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type CdiExtension,
  generateContainer,
  type ResolvedStartupTask,
  type SymbolId,
  type ValidatedBeanGraph
} from '@sateen/cdi/codegen';
import * as esbuild from 'esbuild';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { createAngularCdiExtension, generateAngularBridge } from '../src/codegen';

const ANGULAR_PKG_DIR = path.resolve(import.meta.dirname, '..');
const CONTAINER_PKG_DIR = path.resolve(import.meta.dirname, '../../../packages/cdi');

describe('@sateen/plugin-angular .ng.gen.ts @Startup() codegen, strict tsc check, and esbuild code-splitting', () => {
  const tempDirs: string[] = [];

  function createTempDir(prefix = 'sateen-ng-startup-codegen-'): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('emits 0 startup imports when unused and emits code-split registerStartup coordinators when startupTasks exist', async () => {
    const appDir = createTempDir();
    fs.mkdirSync(path.join(appDir, 'node_modules/@sateen'), { recursive: true });
    fs.symlinkSync(CONTAINER_PKG_DIR, path.join(appDir, 'node_modules/@sateen/cdi'), 'dir');
    fs.symlinkSync(ANGULAR_PKG_DIR, path.join(appDir, 'node_modules/@sateen/plugin-angular'), 'dir');
    const angularNodeModules = path.join(ANGULAR_PKG_DIR, 'node_modules');
    fs.symlinkSync(path.join(angularNodeModules, '@angular'), path.join(appDir, 'node_modules/@angular'), 'dir');
    fs.symlinkSync(path.join(angularNodeModules, 'rxjs'), path.join(appDir, 'node_modules/rxjs'), 'dir');

    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({ name: 'ng-startup-codegen-app', version: '1.0.0', type: 'module', sideEffects: false }, null, 2)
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
            noImplicitOverride: true,
            skipLibCheck: true,
            noEmit: true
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
      export interface PaymentGateway {
        charge(cents: number): string;
      }
      export class AutoMetricsEndpoint {
        public readonly url = 'https://metrics.example.test';
      }
    `
    );
    fs.writeFileSync(
      path.join(appDir, 'src/externals.ts'),
      `
      import type { Injector } from '@angular/core';
      import type { CdiExternals } from '@sateen/cdi';

      export interface AppExternals extends CdiExternals {
        readonly apiOrigin: string;
        readonly ngInjector: Injector;
      }
    `
    );
    fs.writeFileSync(
      path.join(appDir, 'src/lazy-search-warmup.ts'),
      `
      import { Lazy, PostConstruct, Singleton } from '@sateen/cdi';

      @Singleton()
      @Lazy()
      export class LazySearchIndexWarmupBean {
        public warmed = false;

        @PostConstruct()
        public warm(): void {
          this.warmed = true;
        }
      }
    `
    );
    fs.writeFileSync(
      path.join(appDir, 'src/services.ts'),
      `
      import type { Injector } from '@angular/core';
      import { ContainerRoot, MapKey, PostConstruct, Singleton, type StartupErrorHandler, type StartupPhaseHandler, type StartupTask } from '@sateen/cdi';
      import type { PaymentGateway } from './tokens';

      @Singleton()
      export class LivePaymentGateway implements PaymentGateway {
        public charge(cents: number): string {
          return \`paid:\${cents}\`;
        }
      }

      @Singleton()
      @ContainerRoot('Admin')
      export class PlainAdminService {
        public status(): string {
          return 'ok';
        }
      }

      @Singleton()
      @ContainerRoot('Storefront')
      export class OrderSchemaInitializer {
        public constructor(
          private readonly apiOrigin: string,
          private readonly ngInjector: Injector
        ) {}

        @PostConstruct()
        public verify(): void {
          void this.apiOrigin;
          void this.ngInjector;
        }
      }

      @Singleton()
      export class AutoOnlyService {
        public constructor(private readonly ngInjector: Injector) {}
        public endpoint(): string {
          return typeof this.ngInjector.get;
        }
      }

      @Singleton()
      export class ZeroExternalStartupService {
        public ready(): boolean {
          return true;
        }
      }

      @Singleton()
      @MapKey('search-shard')
      export class SearchShardPhaseHandler implements StartupPhaseHandler<{ readonly shards: number }> {
        public async schedule(tasks: readonly StartupTask<{ readonly shards: number }>[]): Promise<void> {
          for (const task of tasks) {
            await task.activate();
          }
        }
      }

      @Singleton()
      export class AppStartupErrorRecorder implements StartupErrorHandler {
        public handleStartupError(_error: unknown, _task: StartupTask): void {}
      }
    `
    );

    let capturedGraph: ValidatedBeanGraph | undefined;
    const captureGraphExt: CdiExtension = {
      name: 'test:capture-graph',
      validation(ctx) {
        capturedGraph = ctx.graph;
      }
    };

    generateContainer({
      rootDir: appDir,
      scan: ['src'],
      output: 'src/cdi-container.gen.ts',
      entrypoints: {
        AutoSlice: ['AutoOnlyService'],
        ZeroExtSlice: ['ZeroExternalStartupService']
      },
      extensions: [
        captureGraphExt,
        createAngularCdiExtension({
          rootDir: appDir,
          output: 'src/no-startup.ng.gen.ts'
        })
      ]
    });

    const noStartupCode = fs.readFileSync(path.join(appDir, 'src/no-startup.ng.gen.ts'), 'utf8');
    expect(noStartupCode).not.toContain('createStartupCoordinator');
    expect(noStartupCode).not.toContain('StartupExecutionMode');
    expect(noStartupCode).not.toContain('registerStartup');
    fs.rmSync(path.join(appDir, 'src/no-startup.ng.gen.ts'));

    const baseGraph = capturedGraph as ValidatedBeanGraph;
    const idOf = (cls: string): SymbolId =>
      ([...baseGraph.beans.entries()].find(([, b]) => b.className === cls) as [SymbolId, unknown])[0];

    const syncTask: ResolvedStartupTask = {
      beanId: idOf('OrderSchemaInitializer'),
      beanName: 'OrderSchemaInitializer',
      scope: 'singleton',
      phase: 'blocking',
      priority: 100,
      lazy: false,
      asyncOnly: false
    };
    const lazyTask: ResolvedStartupTask = {
      beanId: idOf('LazySearchIndexWarmupBean'),
      beanName: 'LazySearchIndexWarmupBean',
      scope: 'singleton',
      phase: 'search-shard',
      priority: 20,
      lazy: true,
      asyncOnly: true,
      delayMs: 10,
      timeoutMs: 250,
      onEventChannelKey: 'OrderPlacedEvent',
      optionsLiteralJson: '{"shards":4}'
    };
    const autoTask: ResolvedStartupTask = {
      beanId: idOf('AutoOnlyService'),
      beanName: 'AutoOnlyService',
      scope: 'singleton',
      phase: 'blocking',
      priority: 50,
      lazy: false,
      asyncOnly: false
    };
    const zeroExtTask: ResolvedStartupTask = {
      beanId: idOf('ZeroExternalStartupService'),
      beanName: 'ZeroExternalStartupService',
      scope: 'singleton',
      phase: 'blocking',
      priority: 30,
      lazy: false,
      asyncOnly: false
    };

    const enrichedGraph: ValidatedBeanGraph = {
      ...baseGraph,
      startupTasks: [syncTask, lazyTask],
      startupPhaseHandlers: new Map([['search-shard', idOf('SearchShardPhaseHandler')]]),
      startupErrorHandlerBeanId: idOf('AppStartupErrorRecorder'),
      slices: baseGraph.slices.map(slice => {
        if (slice.name === 'Storefront') {
          return { ...slice, startupTasks: [syncTask] };
        }
        if (slice.name === 'AutoSlice') {
          return { ...slice, startupTasks: [autoTask] };
        }
        if (slice.name === 'ZeroExtSlice') {
          return { ...slice, startupTasks: [zeroExtTask] };
        }
        return slice;
      })
    };

    const generated = generateAngularBridge(enrichedGraph, {
      rootDir: appDir,
      containerOutputPath: 'src/cdi-container.gen.ts',
      output: 'src/cdi-container.ng.gen.ts',
      sliceOutputs: {
        Admin: 'src/admin.ng.gen.ts'
      }
    });

    const rootNgCode = generated[0].code;
    const adminNgCode = generated[1].code;

    expect(rootNgCode).toContain('createStartupCoordinator');
    expect(rootNgCode).toContain('type CdiContract');
    expect(rootNgCode).toContain('type StartupExecutionMode');
    expect(rootNgCode).toContain('resolveLazySearchIndexWarmupBeanAsync');
    expect(rootNgCode).toContain('resolveOrderSchemaInitializer');
    expect(rootNgCode).toContain('resolveSearchShardPhaseHandler');
    expect(rootNgCode).toContain('resolveAppStartupErrorRecorder');
    expect(adminNgCode).not.toContain('createStartupCoordinator');
    expect(adminNgCode).not.toContain('registerStartup');

    const parsedCfg = ts.parseJsonConfigFileContent(
      JSON.parse(fs.readFileSync(path.join(appDir, 'tsconfig.json'), 'utf8')),
      ts.sys,
      appDir
    );
    const program = ts.createProgram({ rootNames: parsedCfg.fileNames, options: parsedCfg.options });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    expect(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);

    fs.writeFileSync(
      path.join(appDir, 'src/entry.ts'),
      `
      import { provideAppCdi } from './cdi-container.ng.gen';
      console.log(provideAppCdi({ externals: () => ({ apiOrigin: 'https://app.example.test' }), startupMode: 'blocking' }));
    `
    );
    const bundleOutDir = path.join(appDir, 'dist-bundle');
    await esbuild.build({
      entryPoints: [path.join(appDir, 'src/entry.ts')],
      outdir: bundleOutDir,
      bundle: true,
      splitting: true,
      treeShaking: true,
      format: 'esm',
      external: ['@angular/*']
    });
    const outFiles = fs.readdirSync(bundleOutDir).filter(f => f.endsWith('.js'));
    const entryJs = fs.readFileSync(path.join(bundleOutDir, 'entry.js'), 'utf8');
    expect(entryJs).not.toContain('class LazySearchIndexWarmupBean');
    expect(outFiles.length).toBeGreaterThan(1);
  });
});
