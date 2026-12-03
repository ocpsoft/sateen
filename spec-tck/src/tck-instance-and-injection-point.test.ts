/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { TestDeployment } from '@sateen/test-harness';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('CDI Programmatic Lookup (Instance<T>) and InjectionPoint Metadata Introspection', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-instance-ip-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('Instance<T> dynamic resolution, iteration, qualifier selection, and @Dependent destruction', () => {
    it('supports get(), select(), iteration, unsatisfied/ambiguous checks, and early destroy() of @Dependent graphs', async () => {
      const ws = createWorkspace();
      const filePath = ws.writeFile(
        'src/instance-lookup.ts',
        `
        import {
          Dependent,
          inject,
          type Instance,
          type Named,
          Named as NamedAttr,
          PreDestroy,
          Priority,
          Singleton
        } from '@sateen/cdi';

        export const destroyedItems: string[] = [];

        export interface ExportFormatter {
          readonly format: string;
        }

        export interface UnboundPlugin {
          run(): void;
        }

        @Singleton()
        @Priority(10)
        @NamedAttr('csv')
        export class CsvFormatter implements ExportFormatter {
          public readonly format = 'csv';
        }

        @Singleton()
        @Priority(50)
        @NamedAttr('json')
        export class JsonFormatter implements ExportFormatter {
          public readonly format = 'json';
        }

        @Dependent()
        export class TempScratchBuffer {
          private static seq = 0;
          public readonly id = ++TempScratchBuffer.seq;

          @PreDestroy()
          public release(): void {
            destroyedItems.push(\`buffer:\${this.id}\`);
          }
        }

        @Dependent()
        export class ExportWorkerTask {
          private static seq = 0;
          public readonly id = ++ExportWorkerTask.seq;
          public readonly buffer: TempScratchBuffer = inject();

          @PreDestroy()
          public cleanup(): void {
            destroyedItems.push(\`worker:\${this.id}\`);
          }
        }

        @Singleton()
        export class ExportRegistry {
          public constructor(
            public readonly formatters: Instance<ExportFormatter>,
            public readonly csvOnly: Instance<Named<ExportFormatter, 'csv'>>,
            public readonly unbound: Instance<UnboundPlugin>,
            public readonly workerFactory: Instance<ExportWorkerTask>
          ) {}
        }
      `
      );

      ws.writeFile(
        'src/custom-generic-point.ts',
        `
        import { Singleton } from '@sateen/cdi';

        export interface InjectionPoint<Payload> {
          readonly payload: Payload;
        }

        @Singleton()
        export class NumericCustomPoint implements InjectionPoint<number> {
          public readonly payload = 42;
        }

        @Singleton()
        export class BasePipelineStep {
          public readonly stepName: string = 'base';
        }

        @Singleton()
        export class DerivedPipelineStep extends BasePipelineStep {
          public override readonly stepName: string = 'derived';
        }

        @Singleton()
        export class CustomPointConsumer {
          public constructor(
            public readonly point: InjectionPoint<number>,
            public readonly steps: readonly BasePipelineStep[]
          ) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          customPointConsumer: {
            point: { payload: number };
            steps: readonly { stepName: string }[];
          };
          exportRegistry: {
            formatters: {
              get(): { format: string };
              isUnsatisfied(): boolean;
              isAmbiguous(): boolean;
              isResolvable(): boolean;
              select(qualifier: string): {
                get(): { format: string };
                isUnsatisfied(): boolean;
                isAmbiguous(): boolean;
                isResolvable(): boolean;
              };
              toArray(): readonly { format: string }[];
              [Symbol.iterator](): Iterator<{ format: string }>;
            };
            csvOnly: { get(): { format: string }; isResolvable(): boolean };
            unbound: {
              get(): unknown;
              isUnsatisfied(): boolean;
              isAmbiguous(): boolean;
              isResolvable(): boolean;
            };
            workerFactory: {
              get(): { id: number; buffer: { id: number } };
              destroy(instance: unknown): Promise<void>;
            };
          };
          dispose(): Promise<void>;
        };
      }>();

      const liveMod = (await import(filePath)) as {
        destroyedItems: string[];
        CsvFormatter: new () => object;
        JsonFormatter: new () => object;
        TempScratchBuffer: new () => object;
        ExportWorkerTask: new () => object;
        ExportRegistry: new (
          ...args: never
        ) => {
          formatters: {
            select(q: string): { get(): { format: string } };
            toArray(): readonly { format: string }[];
          };
        };
      };

      const container = mod.createAppContainer();
      expect(container.customPointConsumer.point.payload).toBe(42);
      expect(container.customPointConsumer.steps.map(s => s.stepName)).toEqual(['base', 'derived']);
      const reg = container.exportRegistry;

      // Ambiguous unqualified Instance<ExportFormatter>
      expect(reg.formatters.isUnsatisfied()).toBe(false);
      expect(reg.formatters.isAmbiguous()).toBe(true);
      expect(reg.formatters.isResolvable()).toBe(false);
      expect(() => reg.formatters.get()).toThrow(/\[AMBIGUOUS_BINDING\]/);

      // Priority-ordered iteration & toArray()
      expect(reg.formatters.toArray().map(f => f.format)).toEqual(['json', 'csv']);
      expect([...reg.formatters].map(f => f.format)).toEqual(['json', 'csv']);

      // Dynamic select(qualifier) and statically qualified Instance<Named<...>>
      expect(reg.formatters.select('json').isResolvable()).toBe(true);
      expect(reg.formatters.select('json').get().format).toBe('json');
      expect(reg.formatters.select('missing').isUnsatisfied()).toBe(true);
      expect(() => reg.formatters.select('missing').get()).toThrow(/with qualifier 'missing'/);
      expect(reg.csvOnly.isResolvable()).toBe(true);
      expect(reg.csvOnly.get().format).toBe('csv');

      // Unbound Instance<UnboundPlugin>
      expect(reg.unbound.isUnsatisfied()).toBe(true);
      expect(reg.unbound.isAmbiguous()).toBe(false);
      expect(reg.unbound.isResolvable()).toBe(false);
      expect(() => reg.unbound.get()).toThrow(/\[MISSING_BINDING\]/);

      // Instance.destroy() tears down @Dependent bean + transitive @Dependent children once without re-running on scope.dispose()
      const task1 = reg.workerFactory.get();
      const task2 = reg.workerFactory.get();
      await reg.workerFactory.destroy(task1);
      // Calling destroy() again on an already-destroyed or non-@Dependent instance safely no-ops
      await reg.workerFactory.destroy(task1);
      expect(liveMod.destroyedItems).toEqual([`worker:${task1.id}`, `buffer:${task1.buffer.id}`]);

      await container.dispose();
      expect(liveMod.destroyedItems).toEqual([
        `worker:${task1.id}`,
        `buffer:${task1.buffer.id}`,
        `worker:${task2.id}`,
        `buffer:${task2.buffer.id}`
      ]);

      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: filePath
      })
        .addClasses(
          liveMod.CsvFormatter,
          liveMod.JsonFormatter,
          liveMod.TempScratchBuffer,
          liveMod.ExportWorkerTask,
          liveMod.ExportRegistry
        )
        .boot();

      const shrinkReg = deployment.get(liveMod.ExportRegistry);
      expect(shrinkReg.formatters.toArray().map(f => f.format)).toEqual(['json', 'csv']);
      expect(shrinkReg.formatters.select('csv').get().format).toBe('csv');
    });

    it('supports Instance<T> over open generics, @Alternative, @Primary, @Produces, @Decorator, unexported interfaces, child-scope destroy(), and InjectionPoint in collections and @Lazy() chains', async () => {
      const ws = createWorkspace();
      const filePath = ws.writeFile(
        'src/instance-advanced.ts',
        `
        import {
          Alternative,
          type AsyncProvider,
          Decorator,
          type Delegate,
          Dependent,
          type InjectionPoint,
          type Instance,
          Lazy,
          PreDestroy,
          Primary,
          Priority,
          Produces,
          Scoped,
          Singleton
        } from '@sateen/cdi';

        export const teardown: string[] = [];

        interface InternalRule {
          readonly code: string;
        }

        export interface Codec<Payload> {
          encode(val: Payload): string;
        }

        @Singleton()
        export class OpenJsonCodec<Payload> implements Codec<Payload> {
          public encode(val: Payload): string {
            return \`open:\${String(val)}\`;
          }
        }

        export interface PaymentChannel {
          readonly id: string;
          readonly caller?: string;
        }

        @Decorator()
        export class ChannelDecorator implements PaymentChannel {
          public readonly id: string;
          public readonly caller?: string;
          public constructor(inner: Delegate<PaymentChannel>) {
            this.id = \`dec:\${inner.id}\`;
            this.caller = inner.caller;
          }
        }

        @Singleton()
        export class AlphaChannel implements PaymentChannel {
          public readonly id = 'alpha';
        }

        @Singleton()
        @Primary()
        export class BetaPrimaryChannel implements PaymentChannel {
          public readonly id = 'beta-primary';
        }

        export interface Notifier {
          send(): string;
        }

        @Singleton()
        export class EmailNotifier implements Notifier {
          public send(): string { return 'email'; }
        }

        @Singleton()
        @Alternative()
        @Priority(20)
        export class SmsAltNotifier implements Notifier {
          public send(): string { return 'sms-alt'; }
        }

        @Singleton()
        export class InternalRuleProducer {
          @Produces()
          public produceRule(ip: InjectionPoint): InternalRule {
            return { code: \`rule:\${ip.beanClassName}\` };
          }
        }

        @Dependent()
        export class CallerAwarePlugin implements PaymentChannel {
          public readonly id = 'plugin';
          public readonly caller: string;
          public constructor(ip: InjectionPoint) {
            this.caller = \`\${ip.beanClassName}.\${ip.memberName}\`;
          }

          @PreDestroy()
          public close(): void {
            teardown.push(\`plugin:\${this.caller}\`);
          }
        }

        @Lazy()
        @Dependent()
        export class LazyLeafResource {
          public readonly owner: string;
          public constructor(ip: InjectionPoint) {
            this.owner = \`\${ip.beanClassName}.\${ip.memberName}\`;
          }

          @PreDestroy()
          public close(): void {
            teardown.push(\`lazy-leaf:\${this.owner}\`);
          }
        }

        @Lazy()
        @Dependent()
        export class LazyParentResource {
          public constructor(public readonly leaf: LazyLeafResource) {}

          @PreDestroy()
          public close(): void {
            teardown.push('lazy-parent');
          }
        }

        @Scoped('request')
        export class RequestDestroyer {
          public constructor(public readonly channels: Instance<PaymentChannel>) {}
        }

        @Singleton()
        export class AdvancedHub {
          public constructor(
            public readonly codecInstance: Instance<Codec<number>>,
            public readonly channels: Instance<PaymentChannel>,
            public readonly allChannels: readonly PaymentChannel[],
            public readonly notifiers: Instance<Notifier>,
            private readonly rules: Instance<InternalRule>,
            public readonly lazyParent: AsyncProvider<LazyParentResource>
          ) {}

          public firstRuleCode(): string {
            return this.rules.get().code;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          advancedHub: {
            codecInstance: { get(): { encode(n: number): string } };
            channels: {
              get(): { id: string; caller?: string };
              toArray(): readonly { id: string; caller?: string }[];
            };
            allChannels: readonly { id: string; caller?: string }[];
            notifiers: { get(): { send(): string } };
            firstRuleCode(): string;
            lazyParent: () => Promise<{ leaf: { owner: string } }>;
          };
          scope: { destroyInstance(inst: unknown): Promise<void> };
          beginScope(name: string): { destroyInstance(inst: unknown): Promise<void> };
          dispose(): Promise<void>;
        };
        resolveRequestDestroyer: (scope: unknown) => {
          channels: { toArray(): readonly { id: string }[]; destroy(inst: unknown): Promise<void> };
        };
      }>();

      const liveMod = (await import(filePath)) as {
        teardown: string[];
        OpenJsonCodec: new () => object;
        ChannelDecorator: new (...args: never) => object;
        AlphaChannel: new () => object;
        BetaPrimaryChannel: new () => object;
        EmailNotifier: new () => object;
        SmsAltNotifier: new () => object;
        InternalRuleProducer: new () => object;
        CallerAwarePlugin: new (...args: never) => object;
        LazyLeafResource: new (...args: never) => object;
        LazyParentResource: new (...args: never) => object;
        AdvancedHub: new (
          ...args: never
        ) => {
          notifiers: { get(): { send(): string } };
          channels: { get(): { id: string } };
        };
      };

      const container = mod.createAppContainer();
      const hub = container.advancedHub;

      // Open generic specialization via Instance<Codec<number>>
      expect(hub.codecInstance.get().encode(9)).toBe('open:9');
      // @Primary disambiguation + @Decorator wrapping + equal-priority alphabetical sorting
      expect(hub.channels.get().id).toBe('dec:beta-primary');
      expect(hub.channels.toArray().map(c => c.id)).toEqual(['dec:alpha', 'dec:beta-primary', 'dec:plugin']);
      // InjectionPoint inside collection & Instance<T>
      expect(hub.allChannels.find(c => c.id === 'dec:plugin')?.caller).toBe('AdvancedHub.allChannels');
      // @Alternative disambiguation in Instance<Notifier>
      expect(hub.notifiers.get().send()).toBe('sms-alt');
      // @Produces + unexported interface in Instance<InternalRule>
      expect(hub.firstRuleCode()).toBe('rule:AdvancedHub');

      // Async @Lazy @Dependent parent -> child chain tracks both disposables and passes InjectionPoint
      const lp = await hub.lazyParent();
      expect(lp.leaf.owner).toBe('LazyParentResource.leaf');
      // Child scope destroyInstance delegates up to parent scope
      const reqScope = container.beginScope('request');
      await reqScope.destroyInstance(lp);
      expect(liveMod.teardown).toContain('lazy-parent');
      expect(liveMod.teardown).toContain('lazy-leaf:LazyParentResource.leaf');

      await container.dispose();

      // TestDeployment forced alternative in Instance<Notifier>
      class ForcedPushNotifier {
        public send(): string {
          return 'forced-push';
        }
      }
      ws.writeFile(
        'src/forced-alt.ts',
        `
        import type { Notifier } from './instance-advanced';
        export class ForcedPushNotifier implements Notifier {
          public send(): string { return 'forced-push'; }
        }
      `
      );
      const forcedMod = (await import(`${ws.rootDir}/src/forced-alt.ts`)) as {
        ForcedPushNotifier: new () => object;
      };
      void ForcedPushNotifier;

      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: filePath
      })
        .addClasses(
          liveMod.OpenJsonCodec,
          liveMod.ChannelDecorator,
          liveMod.AlphaChannel,
          liveMod.BetaPrimaryChannel,
          liveMod.EmailNotifier,
          liveMod.SmsAltNotifier,
          liveMod.InternalRuleProducer,
          liveMod.CallerAwarePlugin,
          liveMod.LazyLeafResource,
          liveMod.LazyParentResource,
          liveMod.AdvancedHub
        )
        .addAlternatives(forcedMod.ForcedPushNotifier)
        .boot();

      expect(deployment.get(liveMod.AdvancedHub).notifiers.get().send()).toBe('forced-push');
    });
  });

  describe('InjectionPoint metadata introspection in @Dependent classes and @Produces() methods', () => {
    it('passes static caller metadata into @Dependent classes and @Dependent @Produces() factories across constructor and field injection', async () => {
      const ws = createWorkspace();
      const filePath = ws.writeFile(
        'src/injection-point.ts',
        `
        import {
          Dependent,
          Inject,
          inject,
          type InjectionPoint,
          type Named,
          Named as NamedAttr,
          Produces,
          Singleton
        } from '@sateen/cdi';

        export interface ScopedLogger {
          readonly prefix: string;
          readonly point: InjectionPoint;
        }

        @Singleton()
        export class LoggerProducer {
          @Produces()
          @NamedAttr('audit')
          public createAuditLogger(ip: InjectionPoint): ScopedLogger {
            return {
              prefix: \`[audit:\${ip.beanClassName}.\${ip.memberName}]\`,
              point: ip
            };
          }
        }

        @Dependent()
        export class ContextualTracer {
          public constructor(public readonly point: InjectionPoint) {}
        }

        @Singleton()
        export class OrderService {
          public readonly fieldTracer: ContextualTracer = inject();

          @Inject()
          public readonly propLogger?: Named<ScopedLogger, 'audit'>;

          public constructor(public readonly ctorTracer: ContextualTracer) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          orderService: {
            ctorTracer: { point: Record<string, unknown> };
            fieldTracer: { point: Record<string, unknown> };
            propLogger?: { prefix: string; point: Record<string, unknown> };
          };
          contextualTracer: { point: Record<string, unknown> };
        };
      }>();

      const container = mod.createAppContainer();
      expect(container.orderService.ctorTracer.point).toEqual({
        beanClassName: 'OrderService',
        memberName: 'ctorTracer',
        memberKind: 'constructor',
        declaredType: 'ContextualTracer',
        optional: false
      });
      expect(container.orderService.fieldTracer.point).toEqual({
        beanClassName: 'OrderService',
        memberName: 'fieldTracer',
        memberKind: 'field',
        declaredType: 'ContextualTracer',
        optional: false
      });
      expect(container.orderService.propLogger?.prefix).toBe('[audit:OrderService.propLogger]');
      expect(container.orderService.propLogger?.point).toEqual({
        beanClassName: 'OrderService',
        memberName: 'propLogger',
        memberKind: 'field',
        declaredType: 'ScopedLogger',
        qualifier: 'audit',
        optional: true
      });

      // Root resolution uses '<root>' metadata
      expect(container.contextualTracer.point.beanClassName).toBe('<root>');

      const liveMod = (await import(filePath)) as {
        LoggerProducer: new () => object;
        ContextualTracer: new (...args: never) => { point: Record<string, unknown> };
        OrderService: new (
          ...args: never
        ) => {
          ctorTracer: { point: Record<string, unknown> };
          propLogger?: { prefix: string };
        };
      };

      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: filePath
      })
        .addClasses(liveMod.LoggerProducer, liveMod.ContextualTracer, liveMod.OrderService)
        .boot();

      const shrinkOrder = deployment.get(liveMod.OrderService);
      expect(shrinkOrder.ctorTracer.point.beanClassName).toBe('OrderService');
      expect(shrinkOrder.propLogger?.prefix).toBe('[audit:OrderService.propLogger]');
      expect(deployment.get(liveMod.ContextualTracer).point.beanClassName).toBe('<root>');
    });

    it('throws INVALID_INJECTION_POINT_METADATA when a non-@Dependent bean injects InjectionPoint', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/bad-ip.ts',
        `
        import { type InjectionPoint, Singleton } from '@sateen/cdi';

        @Singleton()
        export class IllegalSingletonConsumer {
          public constructor(public readonly ip: InjectionPoint) {}
        }
      `
      );
      expect(() => ws.generate()).toThrow(/\[INVALID_INJECTION_POINT_METADATA\]/);
    });
  });
});
