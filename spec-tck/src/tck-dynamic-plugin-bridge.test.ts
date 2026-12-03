/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  Alternative,
  CdiDeploymentError,
  type Instance,
  Named as NamedAttr,
  PostConstruct,
  PreDestroy,
  Primary,
  Priority
} from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import * as esbuild from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ConsoleTelemetryExporter,
  RequestTelemetryRouter,
  StaticProducedExporterFactory,
  type TelemetryExporter,
  TelemetryExporterContract,
  TelemetryHub,
  TelemetrySnapshotCollector
} from './fixtures/plugin-bridge-fixtures';
import { TempCdiWorkspace } from './tck-fixture-helper';

class OtlpDynamicExporter implements TelemetryExporter {
  public static readonly lifecycleLog: string[] = [];
  public readonly name = 'otlp';

  @PostConstruct()
  public async connect(): Promise<void> {
    await Promise.resolve();
    OtlpDynamicExporter.lifecycleLog.push('otlp:init');
  }

  @PreDestroy()
  public async disconnect(): Promise<void> {
    await Promise.resolve();
    OtlpDynamicExporter.lifecycleLog.push('otlp:destroy');
  }

  public flush(metric: string): string {
    return `otlp:${metric}`;
  }
}

@Alternative()
@Priority(500)
class RequestOverrideExporter implements TelemetryExporter {
  public static readonly lifecycleLog: string[] = [];
  public readonly name = 'request-override';

  @PostConstruct()
  public initSync(): void {
    RequestOverrideExporter.lifecycleLog.push('req:init');
  }

  @PreDestroy()
  public destroySync(): void {
    RequestOverrideExporter.lifecycleLog.push('req:destroy');
  }

  public flush(metric: string): string {
    return `req-override:${metric}`;
  }
}

@NamedAttr('custom')
@Primary()
@Priority(25)
class AnnotatedCustomExporter implements TelemetryExporter {
  public readonly name = 'annotated-custom';

  public flush(metric: string): string {
    return `custom:${metric}`;
  }
}

describe('Dynamic Runtime Plugin Bridge (definePluginContract, registerPlugin, Multi-Bindings, Instance<T>)', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-dyn-plugin-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    OtlpDynamicExporter.lifecycleLog.length = 0;
    RequestOverrideExporter.lifecycleLog.length = 0;
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('post-compile dynamic plugin loading with zero static implementations at compile time', () => {
    it('loads unknown post-compile modules into Instance<T> and multi-binding arrays with @PostConstruct and @PreDestroy lifecycle hooks', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true
          },
          include: ['src']
        })
      );

      ws.writeFile(
        'src/contracts.ts',
        `
        import { definePluginContract } from '@sateen/cdi';

        export interface PaymentExtension {
          readonly id: string;
          charge(cents: number): string;
        }

        export const PaymentExtensionContract = definePluginContract<PaymentExtension>('PaymentExtension');
      `
      );

      ws.writeFile(
        'src/consumers.ts',
        `
        import { Dependent, type Instance, type Named, Singleton } from '@sateen/cdi';
        import type { PaymentExtension } from './contracts';

        @Singleton()
        export class PaymentGatewayRouter {
          public constructor(public readonly extensions: Instance<PaymentExtension>) {}
        }

        @Dependent()
        export class PaymentBatchJob {
          public constructor(
            public readonly allExtensions: readonly PaymentExtension[],
            public readonly vipExtensions: Named<readonly PaymentExtension[], 'vip'>
          ) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        bootstrapAppContainer(): Promise<{
          readonly scope: {
            registerPlugin: (contract: unknown, registration: unknown) => Promise<unknown>;
            getPlugins: (contract: unknown, qualifier?: string) => readonly { readonly id: string }[];
          };
          readonly paymentGatewayRouter: {
            readonly extensions: Instance<{ readonly id: string; charge(cents: number): string }>;
          };
          readonly paymentBatchJob: {
            readonly allExtensions: readonly { readonly id: string; charge(cents: number): string }[];
            readonly vipExtensions: readonly { readonly id: string; charge(cents: number): string }[];
          };
          registerPlugin(contract: unknown, registration: unknown): Promise<{ readonly id: string }>;
          getPlugins(
            contract: unknown,
            qualifier?: string
          ): readonly { readonly id: string; charge(cents: number): string }[];
          dispose(): Promise<void>;
        }>;
      }>();

      ws.assertTypechecksCleanly();

      const app = await mod.bootstrapAppContainer();

      expect(app.paymentGatewayRouter.extensions.isUnsatisfied()).toBe(true);
      expect(app.paymentGatewayRouter.extensions.isResolvable()).toBe(false);
      expect(app.paymentGatewayRouter.extensions.toArray()).toEqual([]);
      expect(app.paymentBatchJob.allExtensions).toEqual([]);
      expect(app.paymentBatchJob.vipExtensions).toEqual([]);

      // Write a brand-new plugin file OUTSIDE src/ AFTER compile time to simulate a runtime third-party plugin
      const externalPluginPath = ws.writeFile(
        'runtime-plugins/adyen-plugin.ts',
        `
        import { Named, PostConstruct, PreDestroy, Priority } from '@sateen/cdi';

        export const pluginEvents: string[] = [];

        @Named('vip')
        @Priority(80)
        export class AdyenRuntimePlugin {
          public readonly id = 'adyen-vip';
          public ready = false;

          @PostConstruct()
          public async initialize(): Promise<void> {
            await Promise.resolve();
            this.ready = true;
            pluginEvents.push('adyen:init');
          }

          @PreDestroy()
          public async shutdown(): Promise<void> {
            await Promise.resolve();
            this.ready = false;
            pluginEvents.push('adyen:destroy');
          }

          public charge(cents: number): string {
            return \`adyen:\${cents}:\${this.ready}\`;
          }
        }
      `
      );

      const loadedPluginModule = (await import(pathToFileURL(externalPluginPath).href)) as {
        readonly AdyenRuntimePlugin: new () => { readonly id: string; charge(cents: number): string };
        readonly pluginEvents: string[];
      };

      const contractsMod = (await import(pathToFileURL(path.join(ws.rootDir, 'src/contracts.ts')).href)) as {
        readonly PaymentExtensionContract: unknown;
      };

      const adyen = await app.registerPlugin(contractsMod.PaymentExtensionContract, {
        useClass: loadedPluginModule.AdyenRuntimePlugin
      });
      expect(adyen.id).toBe('adyen-vip');
      expect(loadedPluginModule.pluginEvents).toEqual(['adyen:init']);

      await app.registerPlugin('PaymentExtension', {
        name: 'StripeRuntimeFactoryPlugin',
        priority: 40,
        factory: async () => {
          await Promise.resolve();
          loadedPluginModule.pluginEvents.push('stripe:factory-init');
          return {
            id: 'stripe-std',
            charge: (cents: number) => `stripe:${cents}`
          };
        },
        onDestroy: () => {
          loadedPluginModule.pluginEvents.push('stripe:factory-destroy');
        }
      });

      await app.scope.registerPlugin(contractsMod.PaymentExtensionContract, {
        name: 'ManualVoucherPlugin',
        priority: 10,
        instance: {
          id: 'voucher',
          charge: (cents: number) => `voucher:${cents}`
        },
        onDestroy: async () => {
          await Promise.resolve();
          loadedPluginModule.pluginEvents.push('voucher:instance-destroy');
        }
      });

      await app.scope.registerPlugin(contractsMod.PaymentExtensionContract, {
        priority: 10,
        instance: {
          id: 'anon-fallback',
          charge: (cents: number) => `anon:${cents}`
        }
      });

      // Pre-injected Singleton Instance<PaymentExtension> dynamically reflects newly registered plugins
      expect(app.paymentGatewayRouter.extensions.isUnsatisfied()).toBe(false);
      expect(app.paymentGatewayRouter.extensions.isAmbiguous()).toBe(true);
      expect(app.paymentGatewayRouter.extensions.toArray().map(p => p.id)).toEqual([
        'adyen-vip',
        'stripe-std',
        'voucher',
        'anon-fallback'
      ]);
      expect(app.paymentGatewayRouter.extensions.select('vip').isResolvable()).toBe(true);
      expect(app.paymentGatewayRouter.extensions.select('vip').get().charge(500)).toBe('adyen:500:true');

      // Direct getPlugins lookup & multi-binding array resolution
      expect(app.getPlugins(contractsMod.PaymentExtensionContract).map(p => p.id)).toEqual([
        'adyen-vip',
        'stripe-std',
        'voucher',
        'anon-fallback'
      ]);
      expect(app.scope.getPlugins('PaymentExtension', 'vip').map(p => p.id)).toEqual(['adyen-vip']);

      const batch = app.paymentBatchJob;
      expect(batch.allExtensions.map(p => p.id)).toEqual(['adyen-vip', 'stripe-std', 'voucher', 'anon-fallback']);
      expect(batch.vipExtensions.map(p => p.id)).toEqual(['adyen-vip']);

      await app.dispose();
      expect(loadedPluginModule.pluginEvents).toEqual([
        'adyen:init',
        'stripe:factory-init',
        'voucher:instance-destroy',
        'stripe:factory-destroy',
        'adyen:destroy'
      ]);

      await expect(
        app.registerPlugin('PaymentExtension', {
          instance: { id: 'late', charge: () => 'late' }
        })
      ).rejects.toThrowError(CdiDeploymentError);
    });
  });

  describe('priority merging with static beans, contextual child-scope isolation, and static tree-shaking preservation', () => {
    it('merges static and dynamic plugins in @Priority order, isolates child-scope plugins, and preserves esbuild tree-shaking', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'package.json',
        JSON.stringify({ name: 'plugin-treeshake-fixture', type: 'module', sideEffects: false })
      );
      ws.writeFile(
        'src/plugins.ts',
        `
        import {
          ContainerRoot,
          Dependent,
          definePluginContract,
          defineScope,
          type Instance,
          Priority,
          Scoped,
          Singleton
        } from '@sateen/cdi';

        export const RequestScope = defineScope('request');

        export interface DocFormatter {
          readonly label: string;
        }

        export const DocFormatterContract = definePluginContract<DocFormatter>('DocFormatter');

        @Singleton()
        @Priority(10)
        export class PlainTextFormatter implements DocFormatter {
          public readonly label = 'plain-10';
        }

        @Singleton()
        @Priority(30)
        export class MarkdownFormatter implements DocFormatter {
          public readonly label = 'markdown-30';
        }

        @Singleton()
        @ContainerRoot('DocsSlice')
        export class DocsPipeline {
          public constructor(public readonly formatters: Instance<DocFormatter>) {}
        }

        @Scoped('request')
        @ContainerRoot('DocsSlice')
        export class RequestDocRenderer {
          public constructor(
            public readonly formatters: readonly DocFormatter[],
            public readonly dynamicLookup: Instance<DocFormatter>
          ) {}
        }

        @Dependent()
        export class UnexportedHelperConsumer {
          public constructor(public readonly items: readonly LocalPrivatePlugin[]) {}
        }

        interface LocalPrivatePlugin {
          readonly tag: string;
        }
      `
      );

      ws.writeFile(
        'src/backoffice.ts',
        `
        import { ContainerRoot, Singleton } from '@sateen/cdi';

        @Singleton()
        @ContainerRoot('UnusedBackofficeSlice')
        export class HeavyBackofficeIndexer {
          public readonly marker = 'UNUSED_BACKOFFICE_MARKER_8821';
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        bootstrapDocsSliceContainer(): Promise<{
          readonly docsPipeline: { readonly formatters: Instance<{ readonly label: string }> };
          registerPlugin(contract: unknown, registration: unknown): Promise<{ readonly label: string }>;
          runScope<T>(
            scopeName: string,
            cb: (scope: {
              registerPlugin(contract: unknown, registration: unknown): Promise<unknown>;
            }) => Promise<T> | T
          ): Promise<T>;
          dispose(): Promise<void>;
        }>;
        resolveRequestDocRenderer(scope: unknown): {
          readonly formatters: readonly { readonly label: string }[];
          readonly dynamicLookup: Instance<{ readonly label: string }>;
        };
      }>();

      const container = await mod.bootstrapDocsSliceContainer();

      await container.registerPlugin('DocFormatter', {
        name: 'HtmlDynamicFormatter',
        priority: 20,
        instance: { label: 'html-dyn-20' }
      });

      expect(container.docsPipeline.formatters.toArray().map(f => f.label)).toEqual([
        'markdown-30',
        'html-dyn-20',
        'plain-10'
      ]);

      const childLabels: string[] = [];
      const selectedInChild = await container.runScope('request', async reqScope => {
        await reqScope.registerPlugin('DocFormatter', {
          name: 'TenantOverrideFormatter',
          priority: 100,
          alternative: true,
          instance: { label: 'tenant-alt-100' },
          onDestroy: () => {
            childLabels.push('tenant-destroyed');
          }
        });

        const renderer = mod.resolveRequestDocRenderer(reqScope);
        expect(renderer.formatters.map(f => f.label)).toEqual([
          'tenant-alt-100',
          'markdown-30',
          'html-dyn-20',
          'plain-10'
        ]);
        return renderer.dynamicLookup.get().label;
      });

      expect(selectedInChild).toBe('tenant-alt-100');
      expect(childLabels).toEqual(['tenant-destroyed']);

      // Root scope never sees the disposed child-scope plugin
      expect(container.docsPipeline.formatters.toArray().map(f => f.label)).toEqual([
        'markdown-30',
        'html-dyn-20',
        'plain-10'
      ]);

      await container.dispose();

      // Prove static tree-shaking is completely preserved with esbuild
      const entryFile = ws.writeFile(
        'src/entry-docs.ts',
        `
        import { bootstrapDocsSliceContainer } from './cdi-container.gen';
        export const start = () => bootstrapDocsSliceContainer();
      `
      );
      const bundle = await esbuild.build({
        entryPoints: [entryFile],
        bundle: true,
        format: 'esm',
        platform: 'neutral',
        treeShaking: true,
        write: false,
        alias: {
          '@sateen/cdi': path.resolve(__dirname, '../../packages/cdi/dist/index.js')
        }
      });
      const code = bundle.outputFiles[0].text;
      expect(code).toContain('MarkdownFormatter');
      expect(code).not.toContain('UNUSED_BACKOFFICE_MARKER_8821');
    });
  });

  describe('TestDeployment in-memory deployment parity', () => {
    it('supports registerPlugin, getPlugins, getAllByName, and scoped plugin teardown in TestDeployment', async () => {
      await using deployment = await TestDeployment.create()
        .addClasses(
          ConsoleTelemetryExporter,
          StaticProducedExporterFactory,
          TelemetryHub,
          TelemetrySnapshotCollector,
          RequestTelemetryRouter
        )
        .boot();

      const hub = deployment.get(TelemetryHub);
      expect(hub.exporters.toArray().map(e => e.name)).toEqual(['console', 'produced-static']);

      const otlp = await deployment.registerPlugin(TelemetryExporterContract, {
        priority: 50,
        useClass: OtlpDynamicExporter
      });
      expect(otlp.flush('cpu')).toBe('otlp:cpu');
      expect(OtlpDynamicExporter.lifecycleLog).toEqual(['otlp:init']);

      await deployment.registerPlugin(TelemetryExporterContract, {
        factory: () => new AnnotatedCustomExporter()
      });

      await deployment.registerPlugin(TelemetryExporterContract, {
        instance: {
          name: 'plain-zero',
          flush: (metric: string): string => `plain:${metric}`
        }
      });

      expect(deployment.getPlugins(TelemetryExporterContract).map(e => e.name)).toEqual([
        'otlp',
        'annotated-custom',
        'plain-zero'
      ]);
      expect(deployment.getPlugins<TelemetryExporter>('TelemetryExporter', 'custom').map(e => e.name)).toEqual([
        'annotated-custom'
      ]);
      expect(deployment.getAllByName<TelemetryExporter>('TelemetryExporter').map(e => e.name)).toEqual([
        'otlp',
        'annotated-custom',
        'console',
        'produced-static',
        'plain-zero'
      ]);
      expect(deployment.get(TelemetrySnapshotCollector).list.map(e => e.name)).toEqual([
        'otlp',
        'annotated-custom',
        'console',
        'produced-static',
        'plain-zero'
      ]);
      // AnnotatedCustomExporter has @Primary(), so unqualified Instance.get() selects it!
      expect(hub.exporters.get().name).toBe('annotated-custom');

      const scopedSelected = await deployment.runScope('request', async req => {
        await req.registerPlugin(TelemetryExporterContract, {
          useClass: RequestOverrideExporter
        });
        expect(req.getPlugins(TelemetryExporterContract).map(e => e.name)).toEqual([
          'request-override',
          'otlp',
          'annotated-custom',
          'plain-zero'
        ]);
        const router = req.get(RequestTelemetryRouter);
        expect(router.list.map(e => e.name)).toEqual([
          'request-override',
          'otlp',
          'annotated-custom',
          'console',
          'produced-static',
          'plain-zero'
        ]);
        return router.exporters.get().name;
      });

      expect(scopedSelected).toBe('request-override');
      expect(RequestOverrideExporter.lifecycleLog).toEqual(['req:init', 'req:destroy']);

      await deployment.dispose();
      expect(OtlpDynamicExporter.lifecycleLog).toEqual(['otlp:init', 'otlp:destroy']);
    });
  });
});
