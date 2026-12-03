/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Alternative,
  ApplicationScoped,
  bindInterceptor,
  CdiDeploymentError,
  Decorator,
  Dependent,
  defineScope,
  ensureMetadataSymbol,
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
} from '@sateen/cdi';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('CDI Method Interceptors (@AroundInvoke), Interface @Decorators, and Dual Decorator Metadata', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-aop-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('@UseInterceptor, bindInterceptor, DI inside interceptors, stacking order, and self-invocation', () => {
    it('intercepts methods in outer-to-inner declaration order, supports DI inside interceptors, intercepts self-calls, and stays bypassed on plain new', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/interceptors.ts',
        `
        import { bindInterceptor, type InvocationContext, type MethodInterceptor, Singleton } from '@sateen/cdi';

        @Singleton()
        export class AuditLogSink {
          public readonly events: string[] = [];
        }

        @Singleton()
        export class OuterAuditInterceptor implements MethodInterceptor<{ action: string }> {
          public constructor(private readonly sink: AuditLogSink) {}

          public intercept(ctx: InvocationContext<{ action: string }>): unknown {
            this.sink.events.push(\`outer:before:\${ctx.options.action}:\${ctx.className}.\${ctx.methodName}\`);
            const result = ctx.proceed();
            this.sink.events.push(\`outer:after:\${ctx.options.action}\`);
            return result;
          }
        }

        @Singleton()
        export class InnerDoublingInterceptor implements MethodInterceptor<void> {
          public constructor(private readonly sink: AuditLogSink) {}

          public intercept(ctx: InvocationContext<void>): unknown {
            this.sink.events.push(\`inner:before:\${ctx.methodName}\`);
            const raw = ctx.proceed() as number;
            this.sink.events.push(\`inner:after:\${ctx.methodName}\`);
            return raw * 2;
          }
        }

        export const Audited = bindInterceptor(OuterAuditInterceptor, { action: 'default-action' });
      `
      );
      ws.writeFile(
        'src/calculator.ts',
        `
        import { Singleton, UseInterceptor } from '@sateen/cdi';
        import { Audited, InnerDoublingInterceptor } from './interceptors';

        @Singleton()
        export class PriceCalculator {
          @Audited({ action: 'compute' })
          @UseInterceptor(InnerDoublingInterceptor)
          public computeBase(n: number): number {
            return n + 5;
          }

          @Audited()
          public computeViaSelfCall(n: number): number {
            return this.computeBase(n) + 1;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          priceCalculator: { computeBase(n: number): number; computeViaSelfCall(n: number): number };
          auditLogSink: { events: string[] };
        };
      }>();

      const container = mod.createAppContainer();
      const value = container.priceCalculator.computeViaSelfCall(10);
      // (10 + 5) * 2 + 1 = 31
      expect(value).toBe(31);
      expect(container.auditLogSink.events).toEqual([
        'outer:before:default-action:PriceCalculator.computeViaSelfCall',
        'outer:before:compute:PriceCalculator.computeBase',
        'inner:before:computeBase',
        'inner:after:computeBase',
        'outer:after:compute',
        'outer:after:default-action'
      ]);

      // Direct unit-test instantiation bypasses interceptors completely
      const calculatorModule = (await import(`${ws.rootDir}/src/calculator.ts`)) as {
        PriceCalculator: new () => { computeBase(n: number): number };
      };
      const directCalc = new calculatorModule.PriceCalculator();
      expect(directCalc.computeBase(10)).toBe(15);
    });
  });

  describe('@Decorator + Delegate<T> multi-decorator chaining and lifecycle', () => {
    it('wraps interfaces in ascending @Priority order with alphabetical tie-breaking and executes decorator lifecycle hooks', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/decorators-demo.ts',
        `
        import { Decorator, type Delegate, PostConstruct, PreDestroy, Priority, Singleton } from '@sateen/cdi';

        export interface DocumentStore {
          read(key: string): string;
        }

        @Singleton()
        export class RawDocumentStore implements DocumentStore {
          public read(key: string): string {
            return \`raw(\${key})\`;
          }
        }

        @Singleton()
        export class DecoratorHookLog {
          public readonly hooks: string[] = [];
        }

        @Decorator()
        @Priority(10)
        export class BInnerDecorator implements DocumentStore {
          public constructor(
            private readonly inner: Delegate<DocumentStore>,
            private readonly log: DecoratorHookLog
          ) {}

          @PostConstruct()
          public onInit(): void {
            this.log.hooks.push('B:init');
          }

          @PreDestroy()
          public onDestroy(): void {
            this.log.hooks.push('B:destroy');
          }

          public read(key: string): string {
            return \`B[\${this.inner.read(key)}]\`;
          }
        }

        @Decorator()
        @Priority(10)
        export class AInnerTieDecorator implements DocumentStore {
          public constructor(private readonly inner: Delegate<DocumentStore>) {}

          public read(key: string): string {
            return \`A[\${this.inner.read(key)}]\`;
          }
        }

        @Decorator()
        @Priority(50)
        export class OuterDecorator implements DocumentStore {
          public constructor(private readonly inner: Delegate<DocumentStore>) {}

          public read(key: string): string {
            return \`Outer[\${this.inner.read(key)}]\`;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        bootstrapAppContainer: () => Promise<{
          documentStore: { read(k: string): string };
          decoratorHookLog: { hooks: string[] };
          dispose(): Promise<void>;
        }>;
      }>();

      const container = await mod.bootstrapAppContainer();
      const hookLog = container.decoratorHookLog;
      expect(container.documentStore.read('doc1')).toBe('Outer[B[A[raw(doc1)]]]');
      expect(hookLog.hooks).toEqual(['B:init']);
      await container.dispose();
      expect(hookLog.hooks).toEqual(['B:init', 'B:destroy']);
      expect(() => container.decoratorHookLog).toThrow(CdiDeploymentError);
    });
  });

  describe('TC39 Stage 3, legacy experimentalDecorators, and Symbol.metadata polyfill behavior', () => {
    it('initializes Symbol.metadata when absent and captures metadata across Stage 3 and legacy invocation signatures', () => {
      const fakeSymbolHost: { metadata?: symbol } = {};
      const firstSym = ensureMetadataSymbol(fakeSymbolHost);
      const secondSym = ensureMetadataSymbol(fakeSymbolHost);
      expect(firstSym).toBe(secondSym);
      expect(fakeSymbolHost.metadata).toBe(firstSym);

      class NoopInterceptor implements MethodInterceptor<{ label: string }> {
        public intercept(ctx: InvocationContext<{ label: string }>): unknown {
          return ctx.proceed();
        }
      }

      const BoundNoop = bindInterceptor(NoopInterceptor, { label: 'def' });
      const CustomScope = defineScope('custom-req');

      // Legacy experimentalDecorators simulation
      class LegacyTarget {
        public start(): void {}
        public stop(): void {}
        public handle(): void {}
      }

      const legacyClassCall = (dec: ReturnType<typeof Decorator>): void => {
        (dec as unknown as (ctor: typeof LegacyTarget) => void)(LegacyTarget);
      };
      const legacyMethodCall = (dec: ReturnType<typeof PostConstruct>, name: string): void => {
        (dec as unknown as (proto: object, key: string, desc: PropertyDescriptor) => void)(
          LegacyTarget.prototype,
          name,
          { value: () => undefined }
        );
      };

      legacyClassCall(Singleton());
      legacyClassCall(ApplicationScoped());
      legacyClassCall(Dependent());
      legacyClassCall(Scoped('tenant'));
      legacyClassCall(CustomScope());
      legacyClassCall(Named('legacyQual'));
      legacyClassCall(Primary());
      legacyClassCall(Alternative());
      legacyClassCall(Priority(77));
      legacyClassCall(Decorator());

      // Duplicate method registrations should be deduplicated
      legacyMethodCall(PostConstruct(), 'start');
      legacyMethodCall(PostConstruct(), 'start');
      legacyMethodCall(PreDestroy(), 'stop');
      legacyMethodCall(PreDestroy(), 'stop');
      legacyMethodCall(Observes(), 'handle');
      legacyMethodCall(Observes(), 'handle');
      legacyMethodCall(UseInterceptor(NoopInterceptor, { label: 'explicit' }), 'handle');
      legacyMethodCall(BoundNoop(), 'handle');

      const meta = getBeanMetadata(LegacyTarget);
      expect(meta).toEqual({
        scope: 'custom-req',
        scopeProxy: false,
        qualifier: 'legacyQual',
        primary: true,
        alternative: true,
        priority: 77,
        decorator: true,
        lazy: false,
        vetoed: false,
        specializes: false,
        injectedProperties: [],
        postConstructMethods: ['start'],
        preDestroyMethods: ['stop'],
        observerMethods: ['handle'],
        asyncObserverMethods: [],
        producerMembers: [],
        disposerMethods: [],
        classInterceptors: [],
        interceptors: [
          { methodName: 'handle', interceptor: NoopInterceptor, options: { label: 'def' } },
          { methodName: 'handle', interceptor: NoopInterceptor, options: { label: 'explicit' } }
        ]
      });

      class UnregisteredPlainClass {}
      expect(getBeanMetadata(UnregisteredPlainClass)).toBeUndefined();

      // Stage 3 method context without metadata property should safely no-op
      const methodDec = PostConstruct() as unknown as (fn: () => void, ctx: { kind: string; name: string }) => void;
      methodDec(() => undefined, { kind: 'method', name: 'orphan' });
    });
  });
});
