/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '@sateen/cdi';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('CDI Managed Beans, Unannotated Discovery, JSDoc Tags, and Module Resolution', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-beans-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('constructor injection order independence and optional parameters', () => {
    it('wires concrete classes and interfaces regardless of constructor parameter order and resolves optional missing dependencies as undefined', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/contracts.ts',
        `
        export interface Clock {
          now(): number;
        }
        export interface MissingTelemetry {
          send(metric: string): void;
        }
        export type AuditTag = string;
        export function helperFormatter(v: string): string {
          return v.trim();
        }
      `
      );
      ws.writeFile(
        'src/beans.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import type { Clock, MissingTelemetry } from './contracts';

        @Singleton()
        export class FixedClock implements Clock {
          public now(): number {
            return 1700000000;
          }
        }

        export class UnannotatedIdGenerator {
          public readonly instanceId = Math.random();
          public nextId(prefix: string): string {
            return \`\${prefix}-101\`;
          }
        }

        @Singleton()
        export class ServiceAlpha {
          public constructor(
            public readonly idGen: UnannotatedIdGenerator,
            public readonly clock: Clock,
            public readonly telemetry?: MissingTelemetry
          ) {}
        }

        @Singleton()
        export class ServiceBeta {
          public constructor(
            public readonly clock: Clock,
            public readonly alpha: ServiceAlpha,
            public readonly idGen: UnannotatedIdGenerator
          ) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        bootstrapAppContainer: () => Promise<{
          serviceAlpha: {
            idGen: { instanceId: number; nextId(p: string): string };
            clock: { now(): number };
            telemetry: unknown;
          };
          serviceBeta: {
            clock: { now(): number };
            alpha: unknown;
            idGen: { instanceId: number };
          };
          clock: { now(): number };
          dispose(): Promise<void>;
        }>;
      }>();

      const container = await mod.bootstrapAppContainer();
      expect(container.serviceAlpha.clock.now()).toBe(1700000000);
      expect(container.serviceAlpha.idGen.nextId('ord')).toBe('ord-101');
      expect(container.serviceAlpha.telemetry).toBeUndefined();
      expect(container.serviceBeta.alpha).toBe(container.serviceAlpha);
      expect(container.serviceBeta.clock).toBe(container.clock);
      // Unannotated class defaults to @Dependent (distinct instance per injection point)
      expect(container.serviceAlpha.idGen.instanceId).not.toBe(container.serviceBeta.idGen.instanceId);
      await container.dispose();
    });

    it('supports overloaded TypeScript constructors and ignores abstract base classes as bean candidates', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/overloaded.ts',
        `
        import { Singleton } from '@sateen/cdi';

        export abstract class BaseProcessor {
          public abstract process(): string;
        }

        @Singleton()
        export class DependencyToken {
          public readonly label = 'ok';
        }

        @Singleton()
        export class ConcreteProcessor extends BaseProcessor {
          public constructor(dep: DependencyToken);
          public constructor(private readonly dep: DependencyToken, private readonly fallback = 'default') {
            super();
          }

          public process(): string {
            return \`\${this.dep.label}:\${this.fallback}\`;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => { concreteProcessor: { process(): string } };
      }>();
      const container = mod.createAppContainer();
      expect(container.concreteProcessor.process()).toBe('ok:default');
    });
  });

  describe('unannotated discovery modes (smart, all, annotated) and defaultUnannotatedScope', () => {
    it('auto-discovers unannotated concrete classes on demand in smart mode without letting unannotated classes satisfy interfaces', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/smart.ts',
        `
        import { Singleton } from '@sateen/cdi';

        export interface Mailer {
          send(): string;
        }

        export class UnannotatedMailer implements Mailer {
          public send(): string {
            return 'unannotated';
          }
        }

        @Singleton()
        export class NotificationFacade {
          public constructor(private readonly mailer: Mailer) {}
          public notify(): string {
            return this.mailer.send();
          }
        }
      `
      );

      expect(() => ws.generate({ discoveryMode: 'smart' })).toThrow(CdiDeploymentError);

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => { notificationFacade: { notify(): string }; unannotatedMailer: object };
      }>({
        discoveryMode: 'all',
        defaultUnannotatedScope: 'singleton'
      });

      const container = mod.createAppContainer();
      expect(container.notificationFacade.notify()).toBe('unannotated');
      expect(container.unannotatedMailer).toBe(container.unannotatedMailer);
    });

    it('rejects unannotated concrete class dependencies when discoveryMode is strict annotated', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/strict.ts',
        `
        import { Singleton } from '@sateen/cdi';

        export class PlainHelper {}

        @Singleton()
        export class StrictConsumer {
          public constructor(public readonly helper: PlainHelper) {}
        }
      `
      );

      expect(() => ws.generate({ discoveryMode: 'annotated' })).toThrow(CdiDeploymentError);
    });

    it('discovers unannotated concrete classes lazily from imported modules outside initial active candidates', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/extra/helper.ts',
        `
        export class LazyUnannotatedMath {
          public double(n: number): number {
            return n * 2;
          }
        }
      `
      );
      ws.writeFile(
        'src/app/consumer.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import { LazyUnannotatedMath } from '../extra/helper';

        @Singleton()
        export class MathConsumer {
          public constructor(private readonly math: LazyUnannotatedMath) {}
          public run(): number {
            return this.math.double(21);
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => { mathConsumer: { run(): number } };
      }>({
        scan: ['src/app', 'src/extra/helper.ts']
      });
      expect(mod.createAppContainer().mathConsumer.run()).toBe(42);
    });
  });

  describe('JSDoc erasableSyntaxOnly tag compatibility', () => {
    it('parses @singleton, @applicationScoped, @dependent, @requestScoped, @scoped, @named, @primary, @alternative, @priority, @decorator, @postConstruct, @preDestroy, and @observes JSDoc tags', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/jsdoc-beans.ts',
        `
        import type { Delegate, EventEmitter, Named } from '@sateen/cdi';

        export interface Greeter {
          greet(name: string): string;
        }

        export type GreetingEvent = { readonly message: string };

        /**
         * @singleton
         * @primary
         */
        export class DefaultGreeter implements Greeter {
          public greet(name: string): string {
            return \`Hi \${name}\`;
          }
        }

        /**
         * @applicationScoped
         * @alternative
         * @priority 50
         */
        export class FormalGreeter implements Greeter {
          public greet(name: string): string {
            return \`Welcome, \${name}\`;
          }
        }

        /**
         * @decorator
         * @priority 10
         */
        export class ExclaimingGreeterDecorator implements Greeter {
          public constructor(private readonly inner: Delegate<Greeter>) {}
          public greet(name: string): string {
            return \`\${this.inner.greet(name)}!\`;
          }
        }

        /**
         * @dependent
         * @named upper
         */
        export class UpperFormatter {
          public format(v: string): string {
            return v.toUpperCase();
          }
        }

        /**
         * @requestScoped
         */
        export class RequestNote {
          public text = 'req';
        }

        /**
         * @scoped tenant
         */
        export class TenantNote {
          public tenant = 'acme';
        }

        /**
         * @singleton
         */
        export class GreetingApp {
          public readonly lifecycle: string[] = [];
          public readonly observed: string[] = [];

          public constructor(
            private readonly greeter: Greeter,
            private readonly formatter: Named<UpperFormatter, 'upper'>,
            private readonly emitter: EventEmitter<GreetingEvent>
          ) {}

          /** @postConstruct */
          public setup(): void {
            this.lifecycle.push('up');
          }

          /** @preDestroy */
          public teardown(): void {
            this.lifecycle.push('down');
          }

          /** @observes */
          public onGreet(ev: GreetingEvent): void {
            this.observed.push(ev.message);
          }

          public execute(user: string): string {
            const msg = this.formatter.format(this.greeter.greet(user));
            this.emitter.fire({ message: msg });
            return msg;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        bootstrapAppContainer: () => Promise<{
          greetingApp: {
            lifecycle: string[];
            observed: string[];
            execute(u: string): string;
          };
          beginScope(name: string): { dispose(): Promise<void> };
          dispose(): Promise<void>;
        }>;
        resolveRequestNote: (scope: unknown) => { text: string };
        resolveTenantNote: (scope: unknown) => { tenant: string };
      }>();

      const container = await mod.bootstrapAppContainer();
      const greetingApp = container.greetingApp;
      expect(greetingApp.lifecycle).toEqual(['up']);
      expect(greetingApp.execute('Ada')).toBe('WELCOME, ADA!');
      expect(greetingApp.observed).toEqual(['WELCOME, ADA!']);

      const reqScope = container.beginScope('request');
      expect(mod.resolveRequestNote(reqScope).text).toBe('req');
      await reqScope.dispose();

      const tenantScope = container.beginScope('tenant');
      expect(mod.resolveTenantNote(tenantScope).tenant).toBe('acme');
      await tenantScope.dispose();

      await container.dispose();
      expect(greetingApp.lifecycle).toEqual(['up', 'down']);
    });
  });

  describe('barrel re-exports, tsconfig path aliases, and import forms', () => {
    it('traces wildcard barrel re-exports, aliased named re-exports, re-exported imports, default imports, and tsconfig paths', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            baseUrl: '.',
            paths: {
              '@domain': ['src/domain/index.ts'],
              '@infra/*': ['src/infra/*']
            }
          }
        })
      );
      ws.writeFile(
        'src/domain/ports.ts',
        `
        export interface PriceFeed {
          quote(symbol: string): number;
        }
      `
      );
      ws.writeFile(
        'src/domain/reexport-bridge.ts',
        `
        import type { PriceFeed } from './ports';
        export { PriceFeed };
      `
      );
      ws.writeFile(
        'src/domain/index.ts',
        `
        export * from './reexport-bridge';
      `
      );
      ws.writeFile(
        'src/infra/live-feed.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import type { PriceFeed } from '@domain';

        class InternalFeed implements PriceFeed {
          public quote(symbol: string): number {
            return symbol === 'SOL' ? 150 : 100;
          }
        }

        @Singleton()
        export class LivePriceFeed extends InternalFeed {}

        export { LivePriceFeed as AliasedLiveFeed };
      `
      );
      ws.writeFile(
        'src/infra/barrel.ts',
        `
        export { AliasedLiveFeed as ExportedFeed } from './live-feed';
      `
      );
      ws.writeFile(
        'src/app.ts',
        `
        import path from 'node:path';
        import { Singleton as AppSingleton } from '@sateen/cdi';
        import type { PriceFeed } from '@domain';
        import { ExportedFeed } from '@infra/barrel';

        @AppSingleton()
        export class PortfolioService {
          public constructor(
            private readonly feed: PriceFeed,
            private readonly direct: ExportedFeed
          ) {
            void path;
          }

          public summary(): string {
            return \`\${this.feed.quote('SOL')}:\${this.direct.quote('ETH')}\`;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => { portfolioService: { summary(): string } };
      }>({
        tsconfig: 'tsconfig.json'
      });

      expect(mod.createAppContainer().portfolioService.summary()).toBe('150:100');
    });
  });
});
