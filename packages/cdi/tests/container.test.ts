/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as esbuild from 'esbuild';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { sateenEsbuildPlugin, sateenPlugin } from '../src/bundler';
import { runCli } from '../src/cli';
import {
  checkContainerFreshness,
  defineConfig,
  generateContainer,
  TsAstSourceParser,
  WorkspaceModuleResolver,
  watchContainer
} from '../src/codegen';
import {
  Alternative,
  ApplicationScoped,
  bindInterceptor,
  CdiDeploymentError,
  CdiSecurityError,
  createContainerScope,
  Decorator,
  Dependent,
  defineScope,
  getBeanMetadata,
  type InvocationContext,
  type MethodInterceptor,
  Named,
  Observes,
  PostConstruct,
  PreDestroy,
  Primary,
  Priority,
  Scoped,
  Singleton,
  UseInterceptor
} from '../src/index';

const tempDirs: string[] = [];

function createTempProject(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sateen-unit-'));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('CDI runtime decorators and metadata', () => {
  describe('Stage 3 and legacy experimentalDecorators compatibility', () => {
    it('captures class and method metadata when invoked as TC39 Stage 3 decorators', () => {
      class AuditInterceptor implements MethodInterceptor<{ action: string }> {
        public intercept(context: InvocationContext<{ action: string }>): unknown {
          return context.proceed();
        }
      }
      const Audited = bindInterceptor(AuditInterceptor, { action: 'default' });
      const RequestScoped = defineScope('request');

      @Singleton()
      @Named('primaryRepo')
      @Primary()
      @Alternative()
      @Priority(50)
      class SampleBean {
        @PostConstruct()
        public onStart(): void {}

        @PreDestroy()
        public onStop(): void {}

        @Observes()
        public onEvent(_payload: { id: string }): void {}

        @Audited({ action: 'read' })
        @UseInterceptor(AuditInterceptor, { action: 'direct' })
        public fetch(): string {
          return 'ok';
        }
      }

      @ApplicationScoped()
      class AppBean {}

      @Dependent()
      class DepBean {}

      @RequestScoped()
      @Decorator()
      class ReqDecoratorBean {}

      const meta = getBeanMetadata(SampleBean);
      expect(meta).toBeDefined();
      expect(meta?.scope).toBe('singleton');
      expect(meta?.qualifier).toBe('primaryRepo');
      expect(meta?.primary).toBe(true);
      expect(meta?.alternative).toBe(true);
      expect(meta?.priority).toBe(50);
      expect(meta?.postConstructMethods).toEqual(['onStart']);
      expect(meta?.preDestroyMethods).toEqual(['onStop']);
      expect(meta?.observerMethods).toEqual(['onEvent']);
      expect(meta?.interceptors).toHaveLength(2);
      expect(meta?.interceptors[0]?.options).toEqual({ action: 'read' });
      expect(meta?.interceptors[1]?.options).toEqual({ action: 'direct' });

      expect(getBeanMetadata(AppBean)?.scope).toBe('singleton');
      expect(getBeanMetadata(DepBean)?.scope).toBe('dependent');
      expect(getBeanMetadata(ReqDecoratorBean)?.scope).toBe('request');
      expect(getBeanMetadata(ReqDecoratorBean)?.decorator).toBe(true);
    });

    it('captures class and method metadata when invoked with legacy experimentalDecorators arguments', () => {
      class LegacyInterceptor implements MethodInterceptor {
        public intercept(context: InvocationContext): unknown {
          return context.proceed();
        }
      }
      const Traced = bindInterceptor(LegacyInterceptor);

      class LegacyBean {
        public init(): void {}
        public cleanup(): void {}
        public handle(): string {
          return 'legacy';
        }
      }

      const descriptor = Object.getOwnPropertyDescriptor(LegacyBean.prototype, 'handle') as TypedPropertyDescriptor<
        () => string
      >;
      const initDescriptor = Object.getOwnPropertyDescriptor(LegacyBean.prototype, 'init') as TypedPropertyDescriptor<
        () => void
      >;
      const cleanupDescriptor = Object.getOwnPropertyDescriptor(
        LegacyBean.prototype,
        'cleanup'
      ) as TypedPropertyDescriptor<() => void>;

      PostConstruct()(LegacyBean.prototype, 'init', initDescriptor);
      PreDestroy()(LegacyBean.prototype, 'cleanup', cleanupDescriptor);
      Traced()(LegacyBean.prototype, 'handle', descriptor);
      Scoped('tenant')(LegacyBean);

      const meta = getBeanMetadata(LegacyBean);
      expect(meta?.scope).toBe('tenant');
      expect(meta?.postConstructMethods).toEqual(['init']);
      expect(meta?.preDestroyMethods).toEqual(['cleanup']);
      expect(meta?.interceptors).toHaveLength(1);
    });
  });
});

describe('ContainerScope', () => {
  describe('lifecycle, child scopes, and typed events', () => {
    it('executes init in forward order, disposes in reverse order via AsyncDisposable, and isolates child scopes', async () => {
      const log: string[] = [];

      {
        await using rootScope = createContainerScope({ env: 'test' });
        const singletonToken = Symbol('singleton');
        const requestToken = Symbol('request');

        const rootVal = rootScope.getOrCreate(singletonToken, scope => {
          scope.registerInit(async () => {
            log.push(`init:root:${scope.externals.env}`);
          });
          scope.registerDisposable(async () => {
            log.push('dispose:first');
          });
          scope.registerDisposable(() => {
            log.push('dispose:second');
          });
          return { name: 'shared' };
        });

        await rootScope.init();
        await rootScope.init();
        expect(log).toEqual(['init:root:test']);

        const childA = rootScope.createChildScope('request', { env: 'req-a' });
        const childB = rootScope.createChildScope('request', { env: 'req-b' });

        expect(childA.getOrCreate(singletonToken, () => ({ name: 'wrong' }), 'singleton')).toBe(rootVal);

        const valA = childA.getOrCreate(
          requestToken,
          scope => {
            scope.registerDisposable(() => {
              log.push(`dispose:${scope.externals.env}`);
            });
            return { req: scope.externals.env };
          },
          'request'
        );
        const valB = childB.getOrCreate(requestToken, scope => ({ req: scope.externals.env }), 'request');
        expect(valA.req).toBe('req-a');
        expect(valB.req).toBe('req-b');

        await childA.dispose();
        expect(log).toEqual(['init:root:test', 'dispose:req-a']);
      }

      expect(log).toEqual(['init:root:test', 'dispose:req-a', 'dispose:second', 'dispose:first']);
    });

    it('dispatches synchronous and asynchronous events ordered by priority', async () => {
      const scope = createContainerScope();
      const order: string[] = [];

      scope.registerObserver<string>(
        'OrderPlaced',
        payload => {
          order.push(`low:${payload}`);
        },
        10
      );
      scope.registerObserver<string>(
        'OrderPlaced',
        payload => {
          order.push(`high:${payload}`);
        },
        100
      );
      scope.registerObserver<string>(
        'OrderPlaced',
        async payload => {
          await Promise.resolve();
          order.push(`async-low:${payload}`);
        },
        10,
        { asyncOnly: true }
      );
      scope.registerObserver<string>(
        'OrderPlaced',
        async payload => {
          await Promise.resolve();
          order.push(`async-high:${payload}`);
        },
        100,
        { asyncOnly: true }
      );

      const emitter = scope.getEventEmitter<string>('OrderPlaced');
      emitter.fire('sync-1');
      expect(order).toEqual(['high:sync-1', 'low:sync-1']);

      order.length = 0;
      await emitter.fireAsync('async-1');
      expect(order).toEqual(['async-high:async-1', 'async-low:async-1']);
    });
  });
});

describe('TsAstSourceParser and WorkspaceModuleResolver', () => {
  describe('AST extraction, barrel resolution, and path boundary security', () => {
    it('parses decorators, JSDoc tags, qualifiers, providers, collections, delegates, and barrel re-exports', () => {
      const dir = createTempProject({
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            baseUrl: '.',
            paths: {
              '@domain/*': ['src/domain/*']
            }
          }
        }),
        'src/domain/ports.ts': `
          export interface StorePort {
            read(key: string): string | undefined;
          }
        `,
        'src/domain/index.ts': `
          export * from './ports';
        `,
        'src/services/consumer.ts': `
          import type { Named, Provider } from '@sateen/cdi';
          import type { StorePort } from '@domain/index';

          /** @singleton */
          export class JSDocConsumer {
            public constructor(
              private readonly primaryStore: Named<StorePort, 'fast'>,
              private readonly lazyStore: Provider<StorePort>,
              private readonly allStores: readonly StorePort[]
            ) {}
          }
        `
      });

      const parser = new TsAstSourceParser();
      const resolver = new WorkspaceModuleResolver(dir, parser, path.join(dir, 'tsconfig.json'));
      const consumerPath = path.join(dir, 'src/services/consumer.ts');
      const parsed = resolver.getParsedFile(consumerPath);

      expect(parsed?.classes).toHaveLength(1);
      const cls = parsed?.classes[0];
      expect(cls?.explicitScope).toBe('singleton');
      expect(cls?.constructorParams[0]?.qualifier).toBe('fast');
      expect(cls?.constructorParams[1]?.kind).toBe('provider');
      expect(cls?.constructorParams[2]?.kind).toBe('collection');

      const resolvedPort = resolver.resolveSymbol(consumerPath, 'StorePort');
      expect(resolvedPort).toBe(`${fs.realpathSync(path.join(dir, 'src/domain/ports.ts'))}#StorePort`);
    });

    it('rejects paths escaping the project root boundary', () => {
      const dir = createTempProject({
        'src/app.ts': 'export class App {}'
      });

      expect(() =>
        generateContainer({
          rootDir: dir,
          output: '../escaped.gen.ts'
        })
      ).toThrow(CdiSecurityError);
    });
  });
});

describe('Code generation, compile-time validation, and tree-shaking', () => {
  describe('valid graphs, unannotated classes, and tree-shakable emit', () => {
    it('generates strict TypeScript that wires interfaces, unannotated classes, interceptors, and tree-shakes unused beans', async () => {
      const dir = createTempProject({
        'package.json': JSON.stringify({
          name: 'tree-shake-fixture',
          type: 'module',
          sideEffects: false
        }),
        'src/contracts.ts': `
          import type { CdiExternals, Named } from '@sateen/cdi';

          export interface AppExternals extends CdiExternals {
            readonly prefix: Named<string, 'prefix'>;
          }

          export interface Greeter {
            greet(user: string): string;
          }
        `,
        'src/unannotated-formatter.ts': `
          export class PlainFormatter {
            public format(prefix: string, user: string): string {
              return \`[\${prefix}] Hello, \${user}!\`;
            }
          }
        `,
        'src/greeter-impl.ts': `
          import { bindInterceptor, type InvocationContext, type MethodInterceptor, type Named, Singleton } from '@sateen/cdi';
          import type { Greeter } from './contracts';
          import { PlainFormatter } from './unannotated-formatter';

          @Singleton()
          export class UpperInterceptor implements MethodInterceptor {
            public intercept(ctx: InvocationContext): unknown {
              const value = ctx.proceed() as string;
              return value.toUpperCase();
            }
          }

          export const Shout = bindInterceptor(UpperInterceptor);

          @Singleton()
          export class FormalGreeter implements Greeter {
            public constructor(
              private readonly formatter: PlainFormatter,
              private readonly prefix: Named<string, 'prefix'>
            ) {}

            @Shout()
            public greet(user: string): string {
              return this.formatter.format(this.prefix, user);
            }
          }
        `,
        'src/heavy-unused.ts': `
          import { Singleton } from '@sateen/cdi';

          @Singleton()
          export class HeavyUnusedAnalyticsBean {
            public readonly marker = 'HEAVY_UNUSED_MARKER_PAYLOAD_999';
          }
        `
      });

      const result = generateContainer(
        defineConfig({
          rootDir: dir,
          scan: ['src'],
          output: 'src/container.gen.ts'
        })
      );

      expect(result.written).toBe(true);
      expect(checkContainerFreshness({ rootDir: dir, scan: ['src'], output: 'src/container.gen.ts' })).toBe(true);

      const entryPath = path.join(dir, 'src/client-entry.ts');
      fs.writeFileSync(
        entryPath,
        `
          import { createAppScope, resolveGreeter } from './container.gen';
          const scope = createAppScope({ prefix: 'VIP' });
          console.log(resolveGreeter(scope).greet('Ada'));
        `,
        'utf8'
      );

      const containerPkgRoot = path.resolve(__dirname, '..');
      const bundled = await esbuild.build({
        entryPoints: [entryPath],
        bundle: true,
        format: 'esm',
        platform: 'neutral',
        treeShaking: true,
        write: false,
        alias: {
          '@sateen/cdi': path.join(containerPkgRoot, 'src/index.ts')
        }
      });

      const bundleCode = bundled.outputFiles[0]?.text ?? '';
      expect(bundleCode).toContain('FormalGreeter');
      expect(bundleCode).not.toContain('HEAVY_UNUSED_MARKER_PAYLOAD_999');

      const tsProgram = ts.createProgram([path.join(dir, 'src/container.gen.ts')], {
        strict: true,
        noEmit: true,
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        verbatimModuleSyntax: true,
        noImplicitOverride: true,
        paths: {
          '@sateen/cdi': [path.join(containerPkgRoot, 'src/index.ts')]
        }
      });
      const diagnostics = ts.getPreEmitDiagnostics(tsProgram);
      expect(diagnostics).toHaveLength(0);
    });
  });

  describe('CLI, watcher, and bundler plugins', () => {
    it('supports CLI generate/check commands, file watching, and Vite/esbuild plugin hooks', async () => {
      const dir = createTempProject({
        'src/svc.ts': `
          import { Singleton } from '@sateen/cdi';
          @Singleton()
          export class PingService {
            public ping(): string { return 'pong'; }
          }
        `
      });

      expect(await runCli(['check'], dir)).toBe(1);
      expect(await runCli(['generate'], dir)).toBe(0);
      expect(await runCli(['check'], dir)).toBe(0);

      const vitePlugin = sateenPlugin({ rootDir: dir });
      vitePlugin.buildStart();
      vitePlugin.handleHotUpdate?.({ file: path.join(dir, 'src/svc.ts') });

      let onStartRan = false;
      const esbuildPlugin = sateenEsbuildPlugin({ rootDir: dir });
      esbuildPlugin.setup({
        onStart(cb) {
          cb();
          onStartRan = true;
        }
      });
      expect(onStartRan).toBe(true);

      const handle = watchContainer({ rootDir: dir });
      handle.close();
    });

    it('throws CdiDeploymentError on missing bindings', () => {
      const dir = createTempProject({
        'src/broken.ts': `
          import { Singleton } from '@sateen/cdi';
          export interface MissingPort { run(): void; }
          @Singleton()
          export class BrokenConsumer {
            public constructor(private readonly port: MissingPort) {}
          }
        `
      });

      expect(() => generateContainer({ rootDir: dir })).toThrow(CdiDeploymentError);
    });
  });
});
