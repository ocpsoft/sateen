/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type { CdiDeploymentError } from '@sateen/cdi';
import type { CdiExtension } from '@sateen/cdi/codegen';
import { CDI_DIAGNOSTIC_CODES, SateenLanguageServiceEngine } from '@sateen/cdi/ts-plugin';
import { TestDeployment } from '@sateen/test-harness';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TckHardeningTraceLog,
  TckInnerTraceInterceptor,
  TckInvalidArrowFieldBean,
  TckInvalidBoundFieldBean,
  TckInvalidPrimitiveProducerInterceptorModule,
  TckInvalidPrivateMethodBean,
  TckInvalidStaticMethodBean,
  TckJsDocProducedLedgerModule,
  TckOuterTraceInterceptor,
  TckProducedLedgerModule,
  TckProducedLedgerPort
} from './interceptor-hardening-fixtures';
import { TempCdiWorkspace } from './tck-fixture-helper';

const CONTAINER_ENTRY_PATH = path.resolve(import.meta.dirname, '../../packages/cdi/src/index.ts');

function createDecoratedLanguageService(
  rootDir: string,
  entryFiles: readonly string[],
  pluginConfig: Record<string, unknown> = {}
): ts.LanguageService {
  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
    baseUrl: rootDir,
    paths: {
      '@sateen/cdi': [CONTAINER_ENTRY_PATH]
    }
  };
  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => entryFiles.map(rel => path.join(rootDir, rel)),
    getScriptVersion: () => '1',
    getScriptSnapshot: fileName => {
      if (!fs.existsSync(fileName)) {
        return undefined;
      }
      return ts.ScriptSnapshot.fromString(fs.readFileSync(fileName, 'utf8'));
    },
    getCurrentDirectory: () => rootDir,
    getCompilationSettings: () => compilerOptions,
    getDefaultLibFileName: options => ts.getDefaultLibFilePath(options),
    fileExists: filePath => fs.existsSync(filePath),
    readFile: filePath => (fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : undefined),
    readDirectory: ts.sys.readDirectory
  };
  const baseService = ts.createLanguageService(host, ts.createDocumentRegistry());
  const engine = new SateenLanguageServiceEngine(ts, rootDir, pluginConfig);
  return engine.decorateLanguageService(baseService);
}

describe('Interceptor Target Safety, @Produces Interface Interceptors, and Span-Aware Extension Diagnostics', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-interceptor-hardening-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('subclass interceptor target safety (INVALID_INTERCEPTOR_TARGET with AST spans)', () => {
    it('rejects @UseInterceptor and bindInterceptor on arrow-function fields, static methods, private/#private methods, and non-interface @Produces targets with exact AST locations', () => {
      const invalidCases = [
        TckInvalidArrowFieldBean,
        TckInvalidBoundFieldBean,
        TckInvalidStaticMethodBean,
        TckInvalidPrivateMethodBean,
        TckInvalidPrimitiveProducerInterceptorModule
      ];

      for (const invalidTarget of invalidCases) {
        let caught: CdiDeploymentError | undefined;
        try {
          TestDeployment.create()
            .addClasses(TckHardeningTraceLog, TckOuterTraceInterceptor, TckInnerTraceInterceptor, invalidTarget)
            .validate();
        } catch (err) {
          caught = err as CdiDeploymentError;
        }
        expect(caught?.code).toBe('INVALID_INTERCEPTOR_TARGET');
        expect(caught?.location).toBeDefined();
        expect(caught?.location?.start).toBeGreaterThan(0);
        expect(caught?.location?.length).toBeGreaterThan(0);
      }

      // Verify #private method, JSDoc @useInterceptor on field/static/getter, and harmless non-CDI decorators on fields/private methods
      const ws = createWorkspace();
      ws.writeFile(
        'src/ benign-and-invalid.ts'.replace(' ', ''),
        `
        import {
           type InvocationContext,
          type MethodInterceptor,
          Produces,
          Singleton,
          UseInterceptor,
          bindInterceptor
        } from '@sateen/cdi';

        function BenignMetadataTag(): (target: unknown, ctx?: unknown) => void {
          return () => {};
        }

        @Singleton()
        export class SimpleInterceptor implements MethodInterceptor<void> {
          public intercept(ctx: InvocationContext<void>): unknown {
            return ctx.proceed();
          }
        }

        export const BoundSimple = bindInterceptor(SimpleInterceptor);

        export class BaseInterceptedService {
          @BoundSimple()
          public overriddenStep(): string {
            return 'base';
          }
        }

        @Singleton()
        export class BenignDecoratedService extends BaseInterceptedService {
          @BenignMetadataTag()
          public readonly handler = () => 'ok';

          @BenignMetadataTag()
          private helper(): string {
            return 'private-ok';
          }

          @BenignMetadataTag()
          public static boot(): string {
            return 'static-ok';
          }

          public override overriddenStep(): string {
            return 'child';
          }

          public run(): string {
            return \`\${this.helper()}:\${this.overriddenStep()}\`;
          }
        }
      `
      );
      expect(() => ws.generate()).not.toThrow();

      // Verify editor diagnostic squiggles for #private method interceptor
      ws.writeFile(
        'src/ecma-private-invalid.ts',
        `
        import { type InvocationContext, type MethodInterceptor, Singleton, UseInterceptor } from '@sateen/cdi';

        @Singleton()
        export class AuditInt implements MethodInterceptor<void> {
          public intercept(ctx: InvocationContext<void>): unknown {
            return ctx.proceed();
          }
        }

        @Singleton()
        export class EcmaPrivateTarget {
          @UseInterceptor(AuditInt)
          #computeSecret(): number {
            return 7;
          }

          public read(): number {
            return this.#computeSecret();
          }
        }
      `
      );
      const ls = createDecoratedLanguageService(ws.rootDir, ['src/ecma-private-invalid.ts']);
      const fileDiags = ls.getSemanticDiagnostics(path.join(ws.rootDir, 'src/ecma-private-invalid.ts'));
      const interceptorDiag = fileDiags.find(d => d.code === CDI_DIAGNOSTIC_CODES.INVALID_INTERCEPTOR_TARGET);
      expect(interceptorDiag).toBeDefined();
      expect(interceptorDiag?.start).toBeGreaterThan(0);
      expect(interceptorDiag?.length).toBeGreaterThan(0);

      // JSDoc @useInterceptor on a class field also fails with INVALID_INTERCEPTOR_TARGET
      const jsDocFieldWs = createWorkspace();
      jsDocFieldWs.writeFile(
        'src/jsdoc-field.ts',
        `
        import type { InvocationContext, MethodInterceptor } from '@sateen/cdi';

        /** @singleton */
        export class FieldInterceptor implements MethodInterceptor<void> {
          public intercept(ctx: InvocationContext<void>): unknown {
            return ctx.proceed();
          }
        }

        /** @singleton */
        export class JsDocFieldTarget {
          /** @useInterceptor FieldInterceptor */
          public action = (): string => 'bad';
        }
      `
      );
      expect(() => jsDocFieldWs.generate()).toThrow(/INVALID_INTERCEPTOR_TARGET/);

      // JSDoc @useInterceptor on static method, @Produces getter, @Produces field, and @Produces returning external non-interface type
      const invalidVariants = [
        `
        import type { InvocationContext, MethodInterceptor } from '@sateen/cdi';
        /** @singleton */
        export class StaticInt implements MethodInterceptor<void> {
          public intercept(ctx: InvocationContext<void>): unknown { return ctx.proceed(); }
        }
        /** @singleton */
        export class JsDocStaticTarget {
          public readonly marker = 1;
          /** @useInterceptor StaticInt */
          public static badStatic(): string { return 'bad'; }
        }
        `,
        `
        import { type InvocationContext, type MethodInterceptor, Produces, Singleton, UseInterceptor } from '@sateen/cdi';
        export interface PortA { run(): string; }
        @Singleton()
        export class GetterInt implements MethodInterceptor<void> {
          public intercept(ctx: InvocationContext<void>): unknown { return ctx.proceed(); }
        }
        @Singleton()
        export class BadGetterProducerModule {
          @Produces()
          @UseInterceptor(GetterInt)
          public get producedPort(): PortA {
            return { run: () => 'x' };
          }
        }
        `,
        `
        import { type InvocationContext, type MethodInterceptor, Produces, Singleton, UseInterceptor } from '@sateen/cdi';
        export interface PortB { run(): string; }
        @Singleton()
        export class PropInt implements MethodInterceptor<void> {
          public intercept(ctx: InvocationContext<void>): unknown { return ctx.proceed(); }
        }
        @Singleton()
        export class BadFieldProducerModule {
          @Produces()
          @UseInterceptor(PropInt)
          public readonly producedPort: PortB = { run: () => 'y' };
        }
        `,
        `
        import { type InvocationContext, type MethodInterceptor, Produces, Singleton, UseInterceptor } from '@sateen/cdi';
        import type { ExternalNonInterface } from 'unindexed-external-pkg';
        @Singleton()
        export class ExtInt implements MethodInterceptor<void> {
          public intercept(ctx: InvocationContext<void>): unknown { return ctx.proceed(); }
        }
        @Singleton()
        export class ExternalReturnProducerModule {
          @Produces()
          @UseInterceptor(ExtInt)
          public createExternal(): ExternalNonInterface {
            return {} as ExternalNonInterface;
          }
        }
        `
      ];

      for (const source of invalidVariants) {
        const variantWs = createWorkspace();
        variantWs.writeFile('src/invalid.ts', source);
        expect(() => variantWs.generate()).toThrow(/INVALID_INTERCEPTOR_TARGET/);
      }
    });
  });

  describe('interface-typed @Produces() method interceptors', () => {
    it('wraps sync and async interface-typed @Produces() methods with ordered interceptor chains while preserving properties and @Disposes() teardown in TestDeployment and codegen', async () => {
      await using deployment = await TestDeployment.create()
        .addClasses(
          TckHardeningTraceLog,
          TckOuterTraceInterceptor,
          TckInnerTraceInterceptor,
          TckProducedLedgerPort,
          TckProducedLedgerModule
        )
        .boot();

      const ledger = deployment.get(TckProducedLedgerPort);
      expect(ledger.ledgerId).toBe('main-ledger');
      expect(ledger.recordEntry('SKU-1', 5)).toBe('main-ledger:SKU-1:105');

      const log = deployment.get(TckHardeningTraceLog);
      expect(log.events).toEqual([
        'outer:ledger:TckProducedLedgerModule.createLedger.recordEntry:enter',
        'inner:TckProducedLedgerModule.createLedger.recordEntry(SKU-1,5)',
        'body:main-ledger:SKU-1:105',
        'outer:ledger:TckProducedLedgerModule.createLedger.recordEntry:exit'
      ]);

      log.events.length = 0;
      const balance = await ledger.fetchBalanceAsync('ACCT-9');
      expect(balance).toBe(105);
      expect(log.events).toEqual([
        'outer:ledger:TckProducedLedgerModule.createLedger.fetchBalanceAsync:enter',
        'inner:TckProducedLedgerModule.createLedger.fetchBalanceAsync(ACCT-9)',
        'async-body:ACCT-9',
        'outer:ledger:TckProducedLedgerModule.createLedger.fetchBalanceAsync:exit'
      ]);

      // JSDoc @produces @useInterceptor module in TestDeployment (no runtime decorator metadata on host class)
      await using jsDocDeployment = await TestDeployment.create()
        .addClasses(TckHardeningTraceLog, TckInnerTraceInterceptor, TckProducedLedgerPort, TckJsDocProducedLedgerModule)
        .boot();
      const jsDocLedger = jsDocDeployment.get(TckProducedLedgerPort);
      expect(jsDocLedger.recordEntry('SKU-2', 3)).toBe('jsdoc:SKU-2:3');
      expect(jsDocDeployment.get(TckHardeningTraceLog).events).toEqual([
        'inner:TckJsDocProducedLedgerModule.createJsDocLedger.recordEntry(SKU-2,3)',
        'jsdoc-body:SKU-2:3'
      ]);

      // Verify generated .gen.ts container with both sync and async @Produces() + @Disposes() + generic interface + default bound options + external benign decorator
      const ws = createWorkspace();
      ws.writeFile(
        'node_modules/external-meta-lib/package.json',
        JSON.stringify({ name: 'external-meta-lib', version: '1.0.0', type: 'module', main: './index.js' })
      );
      ws.writeFile(
        'node_modules/external-meta-lib/index.d.ts',
        'export declare function ExternalNoopTag(): (target: unknown, ctx?: unknown) => void;\n'
      );
      ws.writeFile(
        'node_modules/external-meta-lib/index.js',
        'export function ExternalNoopTag() { return () => {}; }\n'
      );
      ws.writeFile(
        'src/produced-interceptors.ts',
        `
        import {
          Disposes,
          type InvocationContext,
          type MethodInterceptor,
          Produces,
          Singleton,
          UseInterceptor,
          bindInterceptor
        } from '@sateen/cdi';
        import { ExternalNoopTag } from 'external-meta-lib';

        export interface GenericStore<ItemType> {
          readonly storeName: string;
          save(item: ItemType): string;
        }

        export interface AsyncRemoteGateway {
          readonly endpoint: string;
          ping(payload: string): Promise<string>;
        }

        @Singleton()
        export class CallRecorder {
          public readonly trace: string[] = [];
        }

        @Singleton()
        export class OuterTagInterceptor implements MethodInterceptor<{ readonly label: string }> {
          public constructor(private readonly recorder: CallRecorder) {}
          public intercept(ctx: InvocationContext<{ readonly label: string }>): unknown {
            this.recorder.trace.push(\`outer(\${ctx.options.label}):\${ctx.methodName}\`);
            return ctx.proceed();
          }
        }

        @Singleton()
        export class InnerStepInterceptor implements MethodInterceptor<void> {
          public constructor(private readonly recorder: CallRecorder) {}
          public intercept(ctx: InvocationContext<void>): unknown {
            this.recorder.trace.push(\`inner:\${ctx.methodName}\`);
            return ctx.proceed();
          }
        }

        export const Tagged = bindInterceptor(OuterTagInterceptor, { label: 'default' });

        @Singleton()
        export class StoreProducerModule {
          public constructor(private readonly recorder: CallRecorder) {}

          @Produces()
          @Singleton()
          @Tagged({ label: 'orders' })
          @UseInterceptor(InnerStepInterceptor)
          public createOrderStore(): GenericStore<string> {
            const rec = this.recorder;
            return {
              storeName: 'orders-v1',
              save(item: string): string {
                rec.trace.push(\`save:\${this.storeName}:\${item}\`);
                return \`saved:\${item}\`;
              }
            };
          }

          @Disposes()
          public closeOrderStore(store: GenericStore<string>): void {
            this.recorder.trace.push(\`disposed:\${store.storeName}\`);
          }

          /**
           * @produces
           * @singleton
           * @useInterceptor InnerStepInterceptor
           */
          @Tagged()
          @ExternalNoopTag()
          public async createAsyncGateway(): Promise<AsyncRemoteGateway> {
            const rec = this.recorder;
            return {
              endpoint: 'wss://gateway.test',
              async ping(payload: string): Promise<string> {
                rec.trace.push(\`ping:\${payload}\`);
                return \`pong:\${payload}\`;
              }
            };
          }

          @Disposes()
          public closeAsyncGateway(gw: AsyncRemoteGateway): void {
            this.recorder.trace.push(\`closed-gw:\${gw.endpoint}\`);
          }
        }

        @Singleton()
        export class OrderStoreConsumer {
          public constructor(public readonly store: GenericStore<string>) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => { readonly scope: unknown; dispose(): Promise<void> };
        resolveOrderStoreConsumer: (scope: unknown) => {
          readonly store: { readonly storeName: string; save(item: string): string };
        };
        resolveAsyncRemoteGatewayAsync: (scope: unknown) => Promise<{
          readonly endpoint: string;
          ping(payload: string): Promise<string>;
        }>;
        resolveCallRecorder: (scope: unknown) => { readonly trace: string[] };
      }>();

      ws.assertTypechecksCleanly();

      const container = mod.createAppContainer();
      const recorder = mod.resolveCallRecorder(container.scope);
      const consumer = mod.resolveOrderStoreConsumer(container.scope);
      expect(consumer.store.storeName).toBe('orders-v1');
      expect(consumer.store.save('item-1')).toBe('saved:item-1');
      expect(recorder.trace).toEqual(['outer(orders):save', 'inner:save', 'save:orders-v1:item-1']);

      recorder.trace.length = 0;
      const gw = await mod.resolveAsyncRemoteGatewayAsync(container.scope);
      expect(gw.endpoint).toBe('wss://gateway.test');
      expect(await gw.ping('hello')).toBe('pong:hello');
      expect(recorder.trace).toEqual(['outer(default):ping', 'inner:ping', 'ping:hello']);

      recorder.trace.length = 0;
      await container.dispose();
      expect(recorder.trace).toEqual(['closed-gw:wss://gateway.test', 'disposed:orders-v1']);
    });
  });

  describe('span-aware ValidationContext.addDeploymentError and read-only ts-plugin extension execution', () => {
    it('preserves custom error codes, AST locations, and relatedLocations from ValidationContext and runs auto-discovered @sateen/plugin-* extensions in read-only editor mode', () => {
      const ws = createWorkspace();

      // Install an auto-discovered @sateen/plugin-architecture-guard extension in node_modules
      ws.writeFile(
        'node_modules/@sateen/plugin-architecture-guard/package.json',
        JSON.stringify({
          name: '@sateen/plugin-architecture-guard',
          version: '1.0.0',
          type: 'module',
          cdiExtension: './index.mjs'
        })
      );
      ws.writeFile(
        'node_modules/@sateen/plugin-architecture-guard/index.mjs',
        `
        import fs from 'node:fs';
        import path from 'node:path';

        export function createAutoDiscoveredCdiExtension(ctx) {
          return {
            name: '@sateen/plugin-architecture-guard',
            validation(vCtx) {
              if (!vCtx.readOnlyCheck && vCtx.rootDir) {
                fs.writeFileSync(path.join(vCtx.rootDir, 'sidecar-written.txt'), 'written', 'utf8');
              }
              const forbiddenPrefix = vCtx.plugins?.archGuard?.forbiddenPrefix;
              if (!forbiddenPrefix) {
                return;
              }
              const badBeans = [...vCtx.graph.beans.values()].filter(b => b.className.startsWith(forbiddenPrefix));
              for (const bean of badBeans) {
                vCtx.addDeploymentError(\`Bean '\${bean.className}' violates forbidden prefix '\${forbiddenPrefix}'.\`, {
                  code: 'CONFIGURATION_ERROR',
                  location: bean.nameLocation
                });
              }
            }
          };
        }
      `
      );

      ws.writeFile(
        'package.json',
        JSON.stringify({
          name: 'ts-plugin-ext-app',
          dependencies: {
            '@sateen/plugin-architecture-guard': '1.0.0'
          }
        })
      );
      ws.writeFile(
        'src/domain.ts',
        `
        import { Singleton } from '@sateen/cdi';

        @Singleton()
        export class ForbiddenLegacyController {}

        @Singleton()
        export class ForbiddenSecondController {}
      `
      );

      const ls = createDecoratedLanguageService(ws.rootDir, ['src/domain.ts'], {
        plugins: {
          archGuard: {
            forbiddenPrefix: 'Forbidden'
          }
        }
      });

      const domainPath = path.join(ws.rootDir, 'src/domain.ts');
      const diags = ls.getSemanticDiagnostics(domainPath);
      const customDiag = diags.find(d => d.code === CDI_DIAGNOSTIC_CODES.CONFIGURATION_ERROR);
      expect(customDiag).toBeDefined();
      expect(customDiag?.start).toBeGreaterThan(0);
      expect(customDiag?.length).toBe('ForbiddenLegacyController'.length);
      expect(customDiag?.relatedInformation?.length).toBeGreaterThanOrEqual(1);
      // Confirm readOnlyCheck prevented sidecar writes during getSemanticDiagnostics
      expect(fs.existsSync(path.join(ws.rootDir, 'sidecar-written.txt'))).toBe(false);
      expect(fs.existsSync(path.join(ws.rootDir, 'src/cdi-container.gen.ts'))).toBe(false);

      // Direct CdiExtension with explicit relatedLocations
      const spanExt: CdiExtension = {
        name: 'explicit-span-ext',
        validation(ctx) {
          const beans = [...ctx.graph.beans.values()];
          ctx.addDeploymentError('Custom boundary violation', {
            code: 'INVALID_TYPED_RESTRICTION',
            location: beans[0]?.nameLocation,
            relatedLocations: beans.slice(1).map(b => b.nameLocation)
          });
        }
      };

      let buildErr: CdiDeploymentError | undefined;
      try {
        ws.generate({
          autoDiscoverPackages: false,
          extensions: [spanExt]
        });
      } catch (err) {
        buildErr = err as CdiDeploymentError;
      }
      expect(buildErr?.code).toBe('INVALID_TYPED_RESTRICTION');
      expect(buildErr?.location?.filePath).toContain('domain.ts');
      expect(buildErr?.relatedLocations).toHaveLength(1);
    });
  });
});
