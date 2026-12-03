/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('CDI Lifecycle (@PostConstruct, @PreDestroy, AsyncDisposable) and Typed Events (@Observes, EventEmitter)', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-lifecycle-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('topological async @PostConstruct and reverse @PreDestroy with await using', () => {
    it('executes async @PostConstruct in dependency order and @PreDestroy in strict reverse order when disposed via await using', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/lifecycle.ts',
        `
        import { PostConstruct, PreDestroy, Singleton } from '@sateen/cdi';

        export const sharedTimeline: string[] = [];

        @Singleton()
        export class LowLevelPool {
          @PostConstruct()
          public async connect(): Promise<void> {
            await Promise.resolve();
            sharedTimeline.push('pool:init');
          }

          @PreDestroy()
          public async disconnect(): Promise<void> {
            await Promise.resolve();
            sharedTimeline.push('pool:destroy');
          }
        }

        @Singleton()
        export class RepositoryLayer {
          public constructor(public readonly pool: LowLevelPool) {}

          @PostConstruct()
          public async migrate(): Promise<void> {
            await Promise.resolve();
            sharedTimeline.push('repo:init');
          }

          @PreDestroy()
          public async flush(): Promise<void> {
            await Promise.resolve();
            sharedTimeline.push('repo:destroy');
          }
        }

        @Singleton()
        export class ApiServer {
          public constructor(public readonly repo: RepositoryLayer) {}

          @PostConstruct()
          public async listen(): Promise<void> {
            await Promise.resolve();
            sharedTimeline.push('api:init');
          }

          @PreDestroy()
          public async close(): Promise<void> {
            await Promise.resolve();
            sharedTimeline.push('api:destroy');
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        bootstrapAppContainer: () => Promise<{
          apiServer: unknown;
          [Symbol.asyncDispose](): Promise<void>;
        }>;
      }>();

      const beanMod = (await import(`${ws.rootDir}/src/lifecycle.ts`)) as { sharedTimeline: string[] };

      {
        await using container = await mod.bootstrapAppContainer();
        expect(container.apiServer).toBeDefined();
        expect(beanMod.sharedTimeline).toEqual(['pool:init', 'repo:init', 'api:init']);
      }

      expect(beanMod.sharedTimeline).toEqual([
        'pool:init',
        'repo:init',
        'api:init',
        'api:destroy',
        'repo:destroy',
        'pool:destroy'
      ]);
    });
  });

  describe('@Observes synchronous and asynchronous typed event delivery', () => {
    it('delivers synchronous fire() and awaited fireAsync() events in @Priority order across root and child scopes', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/events.ts',
        `
        import { type EventEmitter, Observes, ObservesAsync, Priority, Singleton } from '@sateen/cdi';

        export type OrderPlaced = { readonly id: string };

        @Singleton()
        export class EventLedger {
          public readonly entries: string[] = [];
        }

        @Singleton()
        @Priority(10)
        export class LowPriorityListener {
          public constructor(private readonly ledger: EventLedger) {}

          @Observes()
          public onOrder(ev: OrderPlaced): void {
            this.ledger.entries.push(\`low:\${ev.id}\`);
          }

          @ObservesAsync()
          public async onOrderAsync(ev: OrderPlaced): Promise<void> {
            await Promise.resolve();
            this.ledger.entries.push(\`async-low:\${ev.id}\`);
          }
        }

        @Singleton()
        @Priority(100)
        export class HighPriorityListener {
          public constructor(private readonly ledger: EventLedger) {}

          @Observes()
          public onOrder(ev: OrderPlaced): void {
            this.ledger.entries.push(\`high:\${ev.id}\`);
          }

          @ObservesAsync()
          public async onOrderAsync(ev: OrderPlaced): Promise<void> {
            await Promise.resolve();
            this.ledger.entries.push(\`async-high:\${ev.id}\`);
          }
        }

        @Singleton()
        export class OrderPublisher {
          public constructor(
            private readonly emitter: EventEmitter<OrderPlaced>,
            public readonly rawStringEmitter: EventEmitter<string>
          ) {}

          public publishSync(id: string): void {
            this.emitter.fire({ id });
          }

          public async publishAsync(id: string): Promise<void> {
            await this.emitter.fireAsync({ id });
          }
        }
      `
      );

      const { mod, result } = await ws.generateAndImport<{
        createAppContainer: () => {
          orderPublisher: { publishSync(id: string): void; publishAsync(id: string): Promise<void> };
          eventLedger: { entries: string[] };
          beginScope(name: string): {
            registerObserver<T>(key: string, fn: (e: T) => void, prio?: number): void;
            getEventEmitter<T>(key: string): { fire(e: T): void };
          };
        };
      }>({ emitChildScopes: true });

      expect(result.code).toContain("import type { OrderPlaced } from './events';");

      const container = mod.createAppContainer();
      container.orderPublisher.publishSync('sync-1');
      expect(container.eventLedger.entries).toEqual(['high:sync-1', 'low:sync-1']);

      container.eventLedger.entries.length = 0;
      await container.orderPublisher.publishAsync('async-2');
      expect(container.eventLedger.entries).toEqual(['async-high:async-2', 'async-low:async-2']);

      // Child scope observer combines with parent observers sorted by priority
      container.eventLedger.entries.length = 0;
      const child = container.beginScope('request');
      child.registerObserver<{ id: string }>(
        'OrderPlaced',
        ev => {
          container.eventLedger.entries.push(`child-mid:${ev.id}`);
        },
        50
      );
      child.getEventEmitter<{ id: string }>('OrderPlaced').fire({ id: 'scoped-3' });
      await Promise.resolve();
      expect(container.eventLedger.entries).toEqual(['high:scoped-3', 'child-mid:scoped-3', 'low:scoped-3']);
    });
  });
});
