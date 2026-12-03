/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('CDI Typesafe Resolution: Qualifiers, Alternatives, Multi-Bindings, Providers, Externals, and Overrides', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-resolution-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('@Named qualifiers, @Primary, @Alternative, and @Priority disambiguation', () => {
    it('resolves Named<T, K>, @Primary defaults, and positive/negative @Alternative priorities', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/qualifiers.ts',
        `
        import { Alternative, Named, NamedBean, Primary, Priority, Singleton } from '@sateen/cdi';

        export interface CacheStore {
          readonly driver: string;
        }

        export interface SearchEngine {
          readonly engine: string;
        }

        export interface RankStrategy {
          readonly rankName: string;
        }

        @Singleton()
        @Named('redis')
        export class RedisCache implements CacheStore {
          public readonly driver = 'redis';
        }

        @Singleton()
        @NamedBean('memory')
        export class MemoryCache implements CacheStore {
          public readonly driver = 'memory';
        }

        @Singleton()
        export class BasicSearch implements SearchEngine {
          public readonly engine = 'basic';
        }

        @Singleton()
        @Primary()
        export class PrimaryElasticSearch implements SearchEngine {
          public readonly engine = 'elastic';
        }

        @Singleton()
        @Alternative()
        @Priority(-10)
        export class FallbackRank implements RankStrategy {
          public readonly rankName = 'fallback';
        }

        @Singleton()
        @Alternative()
        @Priority(25)
        export class BoostedRank implements RankStrategy {
          public readonly rankName = 'boosted';
        }

        @Singleton()
        export class QueryFacade {
          public constructor(
            public readonly fastCache: Named<CacheStore, 'memory'>,
            public readonly sharedCache: Named<CacheStore, 'redis'>,
            public readonly search: SearchEngine,
            public readonly rank: RankStrategy
          ) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          queryFacade: {
            fastCache: { driver: string };
            sharedCache: { driver: string };
            search: { engine: string };
            rank: { rankName: string };
          };
        };
      }>();

      const { queryFacade } = mod.createAppContainer();
      expect(queryFacade.fastCache.driver).toBe('memory');
      expect(queryFacade.sharedCache.driver).toBe('redis');
      expect(queryFacade.search.engine).toBe('elastic');
      expect(queryFacade.rank.rankName).toBe('boosted');
    });
  });

  describe('collection multi-bindings (T[], readonly T[], Array<T>, ReadonlyArray<T>)', () => {
    it('injects all matching implementations ordered by descending @Priority with alphabetical tie-breaking', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/plugins.ts',
        `
        import { Named, Priority, Singleton } from '@sateen/cdi';

        export interface ValidationRule {
          readonly code: string;
        }

        @Singleton()
        @Priority(10)
        export class BetaRule implements ValidationRule {
          public readonly code = 'beta-10';
        }

        @Singleton()
        @Priority(10)
        export class AlphaRule implements ValidationRule {
          public readonly code = 'alpha-10';
        }

        @Singleton()
        @Priority(50)
        export class HighRule implements ValidationRule {
          public readonly code = 'high-50';
        }

        @Singleton()
        @Named('strict')
        @Priority(5)
        export class StrictRule implements ValidationRule {
          public readonly code = 'strict-5';
        }

        @Singleton()
        export class RuleRunner {
          public constructor(
            public readonly readonlySlice: readonly ValidationRule[],
            public readonly mutableSlice: ValidationRule[],
            public readonly genericArray: Array<ValidationRule>,
            public readonly genericReadonly: ReadonlyArray<Named<ValidationRule, 'strict'>>
          ) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          ruleRunner: {
            readonlySlice: Array<{ code: string }>;
            mutableSlice: Array<{ code: string }>;
            genericArray: Array<{ code: string }>;
            genericReadonly: Array<{ code: string }>;
          };
        };
      }>();

      const runner = mod.createAppContainer().ruleRunner;
      expect(runner.readonlySlice.map(r => r.code)).toEqual(['high-50', 'alpha-10', 'beta-10', 'strict-5']);
      expect(runner.mutableSlice.map(r => r.code)).toEqual(['high-50', 'alpha-10', 'beta-10', 'strict-5']);
      expect(runner.genericArray.map(r => r.code)).toEqual(['high-50', 'alpha-10', 'beta-10', 'strict-5']);
      expect(runner.genericReadonly.map(r => r.code)).toEqual(['strict-5']);
    });
  });

  describe('Provider<T> lazy resolution, cycle breaking, externals, and overrides', () => {
    it('breaks circular dependencies with Provider<T>, injects CdiExternals and programmatic externals, and honors scope overrides', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/config-types.ts',
        `
        export interface RegionConfig {
          readonly region: string;
        }
      `
      );
      ws.writeFile(
        'src/graph.ts',
        `
        import type { ParsedPath } from 'node:path';
        import { type CdiExternals, Dependent, type Named, type Provider, Singleton } from '@sateen/cdi';
        import type { RegionConfig } from './config-types';

        export interface AppExternals extends CdiExternals {
          readonly apiKey: Named<string, 'apiKey'>;
          readonly regionConfig: RegionConfig;
          readonly rootParsed: ParsedPath;
        }

        export interface GreetingPort {
          hello(): string;
        }

        @Singleton()
        export class DefaultGreetingPort implements GreetingPort {
          public hello(): string {
            return 'real-port';
          }
        }

        @Dependent()
        export class NonceBean {
          public static created = 0;
          public readonly id: number;
          public constructor() {
            NonceBean.created += 1;
            this.id = NonceBean.created;
          }
        }

        @Singleton()
        export class NodeA {
          public constructor(
            private readonly nodeB: Provider<NodeB>,
            private readonly lazyApiKey: Provider<Named<string, 'apiKey'>>,
            private readonly region: RegionConfig,
            private readonly maxRetries: Named<number, 'maxRetries'>,
            private readonly nonce: Provider<NonceBean>,
            private readonly greeting: GreetingPort
          ) {}

          public describe(): string {
            return \`\${this.nodeB().name}:\${this.lazyApiKey()}:\${this.region.region}:\${this.maxRetries}:\${this.greeting.hello()}\`;
          }

          public nextNonce(): number {
            return this.nonce().id;
          }
        }

        @Singleton()
        export class NodeB {
          public readonly name = 'B';
          public constructor(public readonly nodeA: NodeA) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: (
          externals: {
            apiKey: string;
            regionConfig: { region: string };
            rootParsed: unknown;
            maxRetries: number;
          },
          overrides?: {
            greetingPort?: { hello(): string };
            nonceBean?: { id: number };
            nodeB?: { name: string };
          }
        ) => {
          nodeA: { describe(): string; nextNonce(): number };
          greetingPort: { hello(): string };
        };
      }>({
        externals: [
          {
            name: 'maxRetries',
            typeName: 'number',
            qualifier: 'maxRetries'
          }
        ]
      });

      const container = mod.createAppContainer({
        apiKey: 'secret-1',
        regionConfig: { region: 'us-east' },
        rootParsed: { root: '/', dir: '/', base: '', ext: '', name: '' },
        maxRetries: 3
      });

      expect(container.nodeA.describe()).toBe('B:secret-1:us-east:3:real-port');
      expect(container.nodeA.nextNonce()).toBe(1);
      expect(container.nodeA.nextNonce()).toBe(2);

      // Verify runtime overrides for singleton bean, dependent bean, and exposed interface
      const overridden = mod.createAppContainer(
        {
          apiKey: 'secret-2',
          regionConfig: { region: 'eu-west' },
          rootParsed: { root: '/', dir: '/', base: '', ext: '', name: '' },
          maxRetries: 5
        },
        {
          greetingPort: { hello: () => 'overridden-port' },
          nonceBean: { id: 999 },
          nodeB: { name: 'OverriddenB' }
        }
      );

      expect(overridden.greetingPort.hello()).toBe('overridden-port');
      expect(overridden.nodeA.nextNonce()).toBe(999);
      expect(overridden.nodeA.describe()).toBe('OverriddenB:secret-2:eu-west:5:real-port');
    });
  });
});
