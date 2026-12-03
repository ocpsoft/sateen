/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { TestDeployment } from '@sateen/test-harness';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('CDI Producer Methods, Producer Fields, and Disposer Methods (@Produces, @Disposes)', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-producers-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('producer methods, producer fields, and getters with scopes and qualifiers', () => {
    it('wires @Produces() methods, fields, and getters with DI parameters, qualifiers, custom scopes, and default @Dependent lifecycle', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/producers.ts',
        `
        import {
          type Named,
          Named as NamedAttr,
          Primary,
          Produces,
          Scoped,
          Singleton
        } from '@sateen/cdi';

        export interface CacheClient {
          readonly endpoint: string;
          readonly instanceSeq: number;
        }

        export class UnmanagedRedisClient implements CacheClient {
          public constructor(
            public readonly endpoint: string,
            public readonly instanceSeq: number
          ) {}
        }

        @Singleton()
        export class InfraConfigModule {
          private seq = 0;

          @Produces()
          @NamedAttr('redisUrl')
          public readonly redisEndpoint: string = 'redis://prod.internal:6379';

          @Produces()
          @NamedAttr('maxPoolSize')
          public get maxPoolSize(): number {
            return 16;
          }

          @Produces()
          @Singleton()
          @Primary()
          public createPrimaryCache(url: Named<string, 'redisUrl'>): CacheClient {
            this.seq += 1;
            return new UnmanagedRedisClient(url, this.seq);
          }

          @Produces()
          @NamedAttr('ephemeral')
          public createDependentCache(url: Named<string, 'redisUrl'>): CacheClient {
            this.seq += 1;
            return new UnmanagedRedisClient(\`\${url}/tmp\`, this.seq);
          }

          @Produces()
          @Scoped('request')
          @NamedAttr('requestTraceId')
          public createRequestTrace(): string {
            this.seq += 1;
            return \`req-\${this.seq}\`;
          }
        }

        @Singleton()
        export class CheckoutFacade {
          public constructor(
            public readonly primaryCache: CacheClient,
            public readonly depA: Named<CacheClient, 'ephemeral'>,
            public readonly depB: Named<CacheClient, 'ephemeral'>,
            public readonly maxPool: Named<number, 'maxPoolSize'>
          ) {}
        }

        @Scoped('request')
        export class RequestWorker {
          public constructor(
            public readonly traceA: Named<string, 'requestTraceId'>,
            public readonly traceB: Named<string, 'requestTraceId'>
          ) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          checkoutFacade: {
            primaryCache: { endpoint: string; instanceSeq: number };
            depA: { endpoint: string; instanceSeq: number };
            depB: { endpoint: string; instanceSeq: number };
            maxPool: number;
          };
          cacheClient: { endpoint: string; instanceSeq: number };
          beginScope(name: string): unknown;
        };
        resolveRequestWorker: (scope: unknown) => { traceA: string; traceB: string };
      }>();

      const container = mod.createAppContainer();
      expect(container.checkoutFacade.maxPool).toBe(16);
      expect(container.checkoutFacade.primaryCache.endpoint).toBe('redis://prod.internal:6379');
      expect(container.cacheClient).toBe(container.checkoutFacade.primaryCache);

      // Default un-scoped @Produces() is @Dependent (one fresh call per injection point)
      expect(container.checkoutFacade.depA.endpoint).toBe('redis://prod.internal:6379/tmp');
      expect(container.checkoutFacade.depB.endpoint).toBe('redis://prod.internal:6379/tmp');
      expect(container.checkoutFacade.depA).not.toBe(container.checkoutFacade.depB);

      // @Scoped('request') producer caches within the same request scope and isolates across requests
      const req1 = container.beginScope('request');
      const req2 = container.beginScope('request');
      const worker1 = mod.resolveRequestWorker(req1);
      const worker2 = mod.resolveRequestWorker(req2);
      expect(worker1.traceA).toBe(worker1.traceB);
      expect(worker1.traceA).not.toBe(worker2.traceA);
    });

    it('supports async @Produces() methods via AsyncProvider<T> and TestDeployment.getByNameAsync', async () => {
      const ws = createWorkspace();
      const modulePath = ws.writeFile(
        'src/async-producers.ts',
        `
        import { type AsyncProvider, Produces, Singleton } from '@sateen/cdi';

        export interface SecretVault {
          readonly token: string;
        }

        @Singleton()
        export class VaultProducerModule {
          public loadCount = 0;

          @Produces()
          @Singleton()
          public async connectVault(): Promise<SecretVault> {
            await Promise.resolve();
            this.loadCount += 1;
            return { token: \`vault-secret-\${this.loadCount}\` };
          }
        }

        @Singleton()
        export class PaymentClient {
          public constructor(private readonly vaultProvider: AsyncProvider<SecretVault>) {}

          public async readToken(): Promise<string> {
            const vault = await this.vaultProvider();
            return vault.token;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          paymentClient: { readToken(): Promise<string> };
          vaultProducerModule: { loadCount: number };
        };
      }>();

      const container = mod.createAppContainer();
      expect(container.vaultProducerModule.loadCount).toBe(0);
      const [first, second] = await Promise.all([
        container.paymentClient.readToken(),
        container.paymentClient.readToken()
      ]);
      expect(first).toBe('vault-secret-1');
      expect(second).toBe('vault-secret-1');
      expect(container.vaultProducerModule.loadCount).toBe(1);

      const liveMod = (await import(modulePath)) as {
        VaultProducerModule: new () => { loadCount: number };
        PaymentClient: new (...args: never) => { readToken(): Promise<string> };
      };
      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: modulePath
      })
        .addClasses(liveMod.VaultProducerModule, liveMod.PaymentClient)
        .boot();

      const vault = await deployment.getByNameAsync<{ token: string }>('SecretVault');
      expect(vault.token).toBe('vault-secret-1');
      expect(await deployment.get(liveMod.PaymentClient).readToken()).toBe('vault-secret-1');
    });
  });

  describe('@Disposes() teardown matching and JSDoc @produces / @disposes', () => {
    it('invokes matching @Disposes() methods with produced instances and extra DI dependencies in reverse instantiation order', async () => {
      const ws = createWorkspace();
      const modulePath = ws.writeFile(
        'src/disposers.ts',
        `
        import {
          Disposes,
          type Named,
          Named as NamedAttr,
          Produces,
          Singleton
        } from '@sateen/cdi';

        export const teardownLog: string[] = [];

        export interface DbConnection {
          readonly label: string;
          closed: boolean;
        }

        @Singleton()
        export class AuditRecorder {
          public record(entry: string): void {
            teardownLog.push(entry);
          }
        }

        @Singleton()
        export class ConnectionFactory {
          @Produces()
          @Singleton()
          @NamedAttr('primary')
          public openPrimary(): DbConnection {
            teardownLog.push('open:primary');
            return { label: 'primary', closed: false };
          }

          @Produces()
          @Singleton()
          @NamedAttr('replica')
          public openReplica(): DbConnection {
            teardownLog.push('open:replica');
            return { label: 'replica', closed: false };
          }

          @Disposes()
          public async closePrimary(
            conn: Named<DbConnection, 'primary'>,
            audit: AuditRecorder
          ): Promise<void> {
            await Promise.resolve();
            conn.closed = true;
            audit.record(\`dispose:\${conn.label}\`);
          }

          @Disposes()
          public closeReplica(conn: Named<DbConnection, 'replica'>, audit: AuditRecorder): void {
            conn.closed = true;
            audit.record(\`dispose:\${conn.label}\`);
          }
        }

        @Singleton()
        export class QueryService {
          public constructor(
            public readonly primary: Named<DbConnection, 'primary'>,
            public readonly replica: Named<DbConnection, 'replica'>
          ) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        bootstrapAppContainer: () => Promise<{
          queryService: {
            primary: { label: string; closed: boolean };
            replica: { label: string; closed: boolean };
          };
          [Symbol.asyncDispose](): Promise<void>;
        }>;
      }>();

      const liveMod = (await import(modulePath)) as {
        teardownLog: string[];
        AuditRecorder: new () => object;
        ConnectionFactory: new () => object;
        QueryService: new (
          ...args: never
        ) => {
          primary: { label: string; closed: boolean };
          replica: { label: string; closed: boolean };
        };
      };

      let primaryRef: { closed: boolean } | undefined;
      let replicaRef: { closed: boolean } | undefined;
      {
        await using container = await mod.bootstrapAppContainer();
        primaryRef = container.queryService.primary;
        replicaRef = container.queryService.replica;
        expect(primaryRef.closed).toBe(false);
        expect(replicaRef.closed).toBe(false);
      }

      expect(primaryRef?.closed).toBe(true);
      expect(replicaRef?.closed).toBe(true);
      expect(liveMod.teardownLog).toEqual(['open:primary', 'open:replica', 'dispose:replica', 'dispose:primary']);

      liveMod.teardownLog.length = 0;
      {
        await using deployment = await TestDeployment.create({
          rootDir: ws.rootDir,
          callerFile: modulePath
        })
          .addClasses(liveMod.AuditRecorder, liveMod.ConnectionFactory, liveMod.QueryService)
          .boot();
        expect(deployment.get(liveMod.QueryService).primary.label).toBe('primary');
      }
      expect(liveMod.teardownLog).toEqual(['open:primary', 'open:replica', 'dispose:replica', 'dispose:primary']);
    });

    it('supports JSDoc @produces and @disposes annotations without runtime decorators', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/jsdoc-producers.ts',
        `
        export const events: string[] = [];

        export interface MessageBus {
          readonly name: string;
        }

        /** @singleton */
        export class JsDocFactory {
          /**
           * @produces
           * @singleton
           */
          public createBus(): MessageBus {
            events.push('created');
            return { name: 'nats' };
          }

          /** @disposes */
          public destroyBus(bus: MessageBus): void {
            events.push(\`disposed:\${bus.name}\`);
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          messageBus: { name: string };
          dispose(): Promise<void>;
        };
      }>();

      const liveMod = (await import(`${ws.rootDir}/src/jsdoc-producers.ts`)) as { events: string[] };
      const container = mod.createAppContainer();
      expect(container.messageBus.name).toBe('nats');
      await container.dispose();
      expect(liveMod.events).toEqual(['created', 'disposed:nats']);
    });

    it('supports @Lazy() producer fields, @Lazy() host classes with @Disposes(), JSDoc producer options, generic/external/unexported produced types, and ordinary getters', async () => {
      const ws = createWorkspace();
      const modulePath = ws.writeFile(
        'src/advanced-producers.ts',
        `
        import { URL } from 'node:url';
        import {
          Alternative,
          type AsyncProvider,
          type CdiExternals,
          Dependent,
          Disposes,
          defineStereotype,
          Lazy,
          type Named,
          Named as NamedAttr,
          Produces,
          Singleton,
          Typed
        } from '@sateen/cdi';

        export const log: string[] = [];

        export type CloseTag = {
          readonly label: string;
        };

        export interface AdvExternals extends CdiExternals {
          readonly closeTag: CloseTag;
        }

        interface InternalSecret {
          readonly key: string;
        }

        export interface JsDocLabel {
          readonly text: string;
        }

        export class JsDocLabelImpl implements JsDocLabel {
          public readonly text = 'jsdoc-str';
        }

        export interface ParentBox<Item> {
          readonly value: Item;
        }

        export class GenericBox<Item> implements ParentBox<Item> {
          public constructor(public readonly value: Item) {}
        }

        export const ProducerPreset = defineStereotype({
          scope: 'singleton',
          alternative: true,
          priority: 25,
          named: true
        });

        @Lazy()
        @Singleton()
        export class LazyVaultHost {
          @Produces()
          @Lazy()
          @NamedAttr('lazyBanner')
          public readonly banner: string = 'lazy-field-ok';

          @Produces()
          @Singleton()
          public async openBox(): Promise<GenericBox<string>> {
            await Promise.resolve();
            log.push('open:box');
            return new GenericBox('payload');
          }

          @Disposes()
          public closeBox(box: GenericBox<string>, tag: CloseTag): void {
            log.push(\`close:\${box.value}:\${tag.label}\`);
          }
        }

        @Singleton()
        export class RichProducerHost {
          public get ordinaryLabel(): string {
            return 'plain-getter';
          }

          @Produces()
          @NamedAttr('syncField')
          public readonly syncField: string = 'sync-field-ok';

          @Produces()
          @Dependent()
          @Alternative()
          @Typed<ParentBox<number>>()
          public buildTypedBox(): GenericBox<number> {
            return new GenericBox(7);
          }

          @Produces()
          public buildInternal(): InternalSecret {
            return { key: 'internal-ok' };
          }

          @Produces()
          @ProducerPreset()
          public buildEndpointUrl(): URL {
            return new URL('https://example.com/api');
          }

          /**
           * @produces
           * @dependent
           * @named jsdocDep
           * @primary
           * @alternative
           * @priority 12
           * @typed JsDocLabel
           */
          public produceJsDocString(): JsDocLabelImpl {
            return new JsDocLabelImpl();
          }

          /**
           * @produces
           * @requestScoped
           * @named reqToken
           */
          public produceReqToken(): string {
            return 'req-tok';
          }

          /**
           * @produces
           * @scoped tenant
           * @named tenantToken
           * @lazy
           */
          public produceTenantLazy(): string {
            return 'tenant-lazy';
          }
        }

        @Singleton()
        export class AdvancedConsumer {
          public constructor(
            public readonly numBox: ParentBox<number>,
            public readonly url: Named<URL, 'buildEndpointUrl'>,
            public readonly jsdocVal: Named<JsDocLabel, 'jsdocDep'>,
            public readonly syncField: Named<string, 'syncField'>,
            public readonly lazyBanner: AsyncProvider<Named<string, 'lazyBanner'>>,
            public readonly lazyBox: AsyncProvider<ParentBox<string>>,
            public readonly tenantLazy: AsyncProvider<Named<string, 'tenantToken'>>,
            private readonly secret: InternalSecret
          ) {}

          public readSecret(): string {
            return this.secret.key;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: (ext: { closeTag: { readonly label: string } }) => {
          advancedConsumer: {
            numBox: { value: number };
            url: URL;
            jsdocVal: { text: string };
            syncField: string;
            lazyBanner: () => Promise<string>;
            lazyBox: () => Promise<{ value: string }>;
            tenantLazy: () => Promise<string>;
            readSecret(): string;
          };
          richProducerHost: { ordinaryLabel: string };
          beginScope(name: string): unknown;
          dispose(): Promise<void>;
        };
        resolveLazyVaultHost_OpenBoxAsync: (scope: unknown) => Promise<{ value: string }>;
      }>();

      const liveMod = (await import(modulePath)) as {
        log: string[];
        LazyVaultHost: new () => object;
        RichProducerHost: new () => { ordinaryLabel: string };
        AdvancedConsumer: new (
          ...args: never
        ) => {
          jsdocVal: { text: string };
          syncField: string;
          lazyBanner: () => Promise<string>;
          lazyBox: () => Promise<{ value: string }>;
        };
      };

      const container = mod.createAppContainer({ closeTag: { label: 'done' } });
      expect(container.richProducerHost.ordinaryLabel).toBe('plain-getter');
      expect(container.advancedConsumer.numBox.value).toBe(7);
      expect(container.advancedConsumer.url.href).toBe('https://example.com/api');
      expect(container.advancedConsumer.jsdocVal.text).toBe('jsdoc-str');
      expect(container.advancedConsumer.syncField).toBe('sync-field-ok');
      expect(container.advancedConsumer.readSecret()).toBe('internal-ok');
      expect(await container.advancedConsumer.lazyBanner()).toBe('lazy-field-ok');
      expect((await container.advancedConsumer.lazyBox()).value).toBe('payload');
      await container.dispose();
      expect(liveMod.log).toEqual(['open:box', 'close:payload:done']);

      liveMod.log.length = 0;
      {
        await using deployment = await TestDeployment.create({
          rootDir: ws.rootDir,
          callerFile: modulePath
        })
          .addClasses(liveMod.LazyVaultHost, liveMod.RichProducerHost, liveMod.AdvancedConsumer)
          .bindExternal('closeTag', { label: 'sw-done' })
          .boot();

        const consumer = deployment.get(liveMod.AdvancedConsumer);
        expect(consumer.jsdocVal.text).toBe('jsdoc-str');
        expect(consumer.syncField).toBe('sync-field-ok');
        expect(await consumer.lazyBanner()).toBe('lazy-field-ok');
        expect((await consumer.lazyBox()).value).toBe('payload');
      }
      expect(liveMod.log).toEqual(['open:box', 'close:payload:sw-done']);

      // Missing external used only by @Disposes is enforced by TestDeployment.boot()
      await expect(
        TestDeployment.create({ rootDir: ws.rootDir, callerFile: modulePath })
          .addClasses(liveMod.LazyVaultHost, liveMod.RichProducerHost, liveMod.AdvancedConsumer)
          .boot()
      ).rejects.toThrow(/\[MISSING_BINDING\]/);
    });
  });

  describe('deployment validation for invalid producers and disposers', () => {
    it('throws INVALID_PRODUCER when a @Produces() member lacks a valid type or conflicts with lifecycle annotations', () => {
      const wsVoid = createWorkspace();
      wsVoid.writeFile(
        'src/bad-producer.ts',
        `
        import { Produces, Singleton } from '@sateen/cdi';

        @Singleton()
        export class BrokenFactory {
          @Produces()
          public buildNothing(): void {}
        }
      `
      );
      expect(() => wsVoid.generate()).toThrow(/\[INVALID_PRODUCER\]/);

      const wsUntypedField = createWorkspace();
      wsUntypedField.writeFile(
        'src/untyped-field.ts',
        `
        import { Produces, Singleton } from '@sateen/cdi';

        @Singleton()
        export class UntypedFieldHost {
          @Produces()
          public untypedField = 'x';
        }
      `
      );
      expect(() => wsUntypedField.generate({ typeResolution: 'syntactic' })).toThrow(/\[INVALID_PRODUCER\]/);

      const wsUntypedGetter = createWorkspace();
      wsUntypedGetter.writeFile(
        'src/untyped-getter.ts',
        `
        import { Produces, Singleton } from '@sateen/cdi';

        @Singleton()
        export class UntypedGetterHost {
          @Produces()
          public get untypedGetter() {
            return 1;
          }
        }
      `
      );
      expect(() => wsUntypedGetter.generate({ typeResolution: 'syntactic' })).toThrow(/\[INVALID_PRODUCER\]/);

      const wsBadAsync = createWorkspace();
      wsBadAsync.writeFile(
        'src/bad-async.ts',
        `
        import { Produces, Singleton } from '@sateen/cdi';

        @Singleton()
        export class BadAsyncHost {
          @Produces()
          public async notPromise(): string {
            return 'nope';
          }
        }
      `
      );
      expect(() => wsBadAsync.generate()).toThrow(/\[INVALID_PRODUCER\]/);

      const wsAsyncVoid = createWorkspace();
      wsAsyncVoid.writeFile(
        'src/async-void.ts',
        `
        import { Produces, Singleton } from '@sateen/cdi';

        @Singleton()
        export class AsyncVoidHost {
          @Produces()
          public async voidPromise(): Promise<void> {}
        }
      `
      );
      expect(() => wsAsyncVoid.generate()).toThrow(/\[INVALID_PRODUCER\]/);

      const wsConflict = createWorkspace();
      wsConflict.writeFile(
        'src/conflict-producer.ts',
        `
        import { PostConstruct, Produces, Singleton } from '@sateen/cdi';

        @Singleton()
        export class ConflictingFactory {
          @Produces()
          @PostConstruct()
          public createLabel(): string {
            return 'bad';
          }
        }
      `
      );
      expect(() => wsConflict.generate()).toThrow(/\[INVALID_PRODUCER\]/);
    });

    it('throws INVALID_DISPOSER when a @Disposes() method is malformed, conflicts with lifecycle decorators, has no matching producer, or duplicates another disposer', () => {
      const wsZeroParam = createWorkspace();
      wsZeroParam.writeFile(
        'src/zero-param-disposer.ts',
        `
        import { Disposes, Singleton } from '@sateen/cdi';

        @Singleton()
        export class ZeroParamDisposerHost {
          @Disposes()
          public closeNothing(): void {}
        }
      `
      );
      expect(() => wsZeroParam.generate()).toThrow(/\[INVALID_DISPOSER\]/);

      const wsConflictDisp = createWorkspace();
      wsConflictDisp.writeFile(
        'src/conflict-disposer.ts',
        `
        import { Disposes, PostConstruct, Singleton } from '@sateen/cdi';

        @Singleton()
        export class ConflictDisposerHost {
          @Disposes()
          @PostConstruct()
          public closeBad(val: string): void {
            void val;
          }
        }
      `
      );
      expect(() => wsConflictDisp.generate()).toThrow(/\[INVALID_DISPOSER\]/);
      const wsOrphan = createWorkspace();
      wsOrphan.writeFile(
        'src/orphan-disposer.ts',
        `
        import { Disposes, Singleton } from '@sateen/cdi';

        @Singleton()
        export class OrphanDisposerHost {
          @Disposes()
          public closeUnmatched(value: string): void {
            void value;
          }
        }
      `
      );
      expect(() => wsOrphan.generate()).toThrow(/\[INVALID_DISPOSER\]/);

      const wsDuplicate = createWorkspace();
      wsDuplicate.writeFile(
        'src/duplicate-disposer.ts',
        `
        import { Disposes, Produces, Singleton } from '@sateen/cdi';

        @Singleton()
        export class DuplicateDisposerHost {
          @Produces()
          public produceToken(): string {
            return 'tok';
          }

          @Disposes()
          public firstClose(token: string): void {
            void token;
          }

          @Disposes()
          public secondClose(token: string): void {
            void token;
          }
        }
      `
      );
      expect(() => wsDuplicate.generate()).toThrow(/\[INVALID_DISPOSER\]/);
    });
  });
});
