/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { Decorator, type Delegate, type EventEmitter, inject, Observes, Priority, Singleton } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('CDI Parameterized Types, Transitive Generic Heritage, and Open Generic Beans', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-generics-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('closed parameterized types, cross-file import aliases, nested generics, tuples, unions, literals, and primitives', () => {
    it('disambiguates parameterized interfaces across aliased imports and complex type expressions', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/models.ts',
        `
        export interface User {
          readonly userId: string;
        }
        export interface Order {
          readonly orderId: string;
        }
        export interface Guest {
          readonly session: string;
        }
      `
      );
      ws.writeFile(
        'src/contracts.ts',
        `
        export interface Repository<EntityType> {
          kind(): string;
          sample(): EntityType;
        }

        export interface CrudRepo<EntityType> extends Repository<EntityType> {}

        export interface Mapper<InputType, OutputType> {
          describe(): string;
          mapSample(input: InputType): OutputType;
        }

        export interface TupleCodec<TupleType> {
          encode(tuple: TupleType): string;
        }

        export interface UnionStore<MemberType> {
          accepts(): string;
          touch?(member: MemberType): void;
        }

        export interface CurrencyFormatter<CodeType extends string> {
          format(amount: number): \`\${CodeType}:\${number}\`;
        }

        export interface ScalarParser<ValueType> {
          parse(raw: string): ValueType;
        }
      `
      );
      ws.writeFile(
        'src/repos.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import type { CrudRepo, CurrencyFormatter, Mapper, ScalarParser, TupleCodec, UnionStore } from './contracts';
        import type { Guest, Order, User } from './models';

        export abstract class BaseMongoRepo<DocType> implements CrudRepo<DocType> {
          public abstract kind(): string;
          public abstract sample(): DocType;
        }

        @Singleton()
        export class UserMongoRepo extends BaseMongoRepo<User> {
          public override kind(): string {
            return 'user-mongo';
          }
          public override sample(): User {
            return { userId: 'u-1' };
          }
        }

        @Singleton()
        export class OrderMongoRepo extends BaseMongoRepo<Order> {
          public override kind(): string {
            return 'order-mongo';
          }
          public override sample(): Order {
            return { orderId: 'o-1' };
          }
        }

        @Singleton()
        export class BatchUserToOrderMapMapper implements Mapper<readonly User[], Map<string, Order>> {
          public describe(): string {
            return 'users->orderMap';
          }
          public mapSample(_input: readonly User[]): Map<string, Order> {
            return new Map([['o-1', { orderId: 'o-1' }]]);
          }
        }

        @Singleton()
        export class OrderTupleCodec implements TupleCodec<[string, Order]> {
          public encode(tuple: [string, Order]): string {
            return \`\${tuple[0]}:\${tuple[1].orderId}\`;
          }
        }

        @Singleton()
        export class PrincipalUnionStore implements UnionStore<User | Guest> {
          public accepts(): string {
            return 'user-or-guest';
          }
        }

        @Singleton()
        export class UsdFormatter implements CurrencyFormatter<'usd'> {
          public format(amount: number): \`usd:\${number}\` {
            return \`usd:\${amount}\`;
          }
        }

        @Singleton()
        export class EurFormatter implements CurrencyFormatter<'eur'> {
          public format(amount: number): \`eur:\${number}\` {
            return \`eur:\${amount}\`;
          }
        }

        @Singleton()
        export class NumberScalarParser implements ScalarParser<number> {
          public parse(raw: string): number {
            return Number(raw);
          }
        }

        @Singleton()
        export class StringScalarParser implements ScalarParser<string> {
          public parse(raw: string): string {
            return raw.trim();
          }
        }
      `
      );
      ws.writeFile(
        'src/consumer.ts',
        `
        import { inject, Singleton } from '@sateen/cdi';
        import type { CurrencyFormatter, Mapper, Repository, ScalarParser, TupleCodec, UnionStore } from './contracts';
        import type { Guest, Order, User as Account } from './models';

        @Singleton()
        export class DomainCatalogFacade {
          // Aliased Account -> User + ReadonlyArray<Account> normalized to readonly User[]
          private readonly accountRepo = inject<Repository<Account>>();
          private readonly orderRepo = inject<Repository<Order>>();
          private readonly mapper = inject<Mapper<ReadonlyArray<Account>, Map<string, Order>>>();
          private readonly tupleCodec = inject<TupleCodec<[string, Order]>>();
          // Reversed union order Guest | Account must match User | Guest
          private readonly unionStore = inject<UnionStore<Guest | Account>>();
          private readonly usd = inject<CurrencyFormatter<'usd'>>();
          private readonly eur = inject<CurrencyFormatter<'eur'>>();
          private readonly numParser = inject<ScalarParser<number>>();
          private readonly strParser = inject<ScalarParser<string>>();

          public summary(): string {
            return [
              this.accountRepo.kind(),
              this.orderRepo.kind(),
              this.mapper.describe(),
              this.tupleCodec.encode(['k', { orderId: 'o9' }]),
              this.unionStore.accepts(),
              this.usd.format(10),
              this.eur.format(20),
              String(this.numParser.parse('7')),
              this.strParser.parse(' hi ')
            ].join('|');
          }
        }
      `
      );

      const { result, mod } = await ws.generateAndImport<{
        createAppContainer: () => { domainCatalogFacade: { summary(): string } };
      }>();

      expect(mod.createAppContainer().domainCatalogFacade.summary()).toBe(
        'user-mongo|order-mongo|users->orderMap|k:o9|user-or-guest|usd:10|eur:20|7|hi'
      );

      const containerSrcEntry = path.resolve(import.meta.dirname, '../../packages/cdi/dist/index.d.ts');
      const prog = ts.createProgram([result.outputPath], {
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        verbatimModuleSyntax: true,
        noImplicitOverride: true,
        paths: { '@sateen/cdi': [containerSrcEntry] }
      });
      expect(ts.getPreEmitDiagnostics(prog)).toHaveLength(0);
    });
  });

  describe('open generic beans, transitive generic dependencies, singleton isolation, and closed-over-open specificity', () => {
    it('specializes open generic beans per type argument, isolates @Singleton tokens, and honors closed-over-open unless overridden by @Primary or @Alternative', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/entities.ts',
        `
        export interface User { readonly id: string; }
        export interface Invoice { readonly name: string; }
        export interface Product { readonly skuCode: string; }
      `
      );
      ws.writeFile(
        'src/open-generics.ts',
        `
        import { Alternative, Dependent, inject, Primary, Priority, Singleton } from '@sateen/cdi';
        import type { Invoice, Product, User } from './entities';

        export interface Serializer<ItemType> {
          serialize(item: ItemType): string;
        }

        export interface Cache<ItemType> {
          readonly driver: string;
          put(key: string, value: ItemType): void;
          get(key: string): string | undefined;
        }

        export interface AuditSink<ItemType> {
          readonly sinkKind: string;
          record?(item: ItemType): void;
        }

        export interface MetricsBucket<ItemType> {
          readonly bucketKind: string;
          observe?(item: ItemType): void;
        }

        @Dependent()
        export class JsonSerializer<ItemType> implements Serializer<ItemType> {
          public serialize(item: ItemType): string {
            return JSON.stringify(item);
          }
        }

        @Singleton()
        export class MemoryCache<ItemType> implements Cache<ItemType> {
          public readonly driver = 'open-memory';
          private readonly store = new Map<string, string>();
          private readonly serializer = inject<Serializer<ItemType>>();

          public put(key: string, value: ItemType): void {
            this.store.set(key, this.serializer.serialize(value));
          }

          public get(key: string): string | undefined {
            return this.store.get(key);
          }
        }

        // Exact closed implementation for User wins over plain open MemoryCache<T>
        @Singleton()
        export class CustomUserRedisCache implements Cache<User> {
          public readonly driver = 'closed-user-redis';
          private readonly map = new Map<string, string>();
          public put(key: string, value: User): void {
            this.map.set(key, \`redis:\${value.id}\`);
          }
          public get(key: string): string | undefined {
            return this.map.get(key);
          }
        }

        // @Primary on open generic overrides plain closed bean
        @Singleton()
        export class PlainProductAuditSink implements AuditSink<Product> {
          public readonly sinkKind = 'plain-closed';
        }

        @Singleton()
        @Primary()
        export class PrimaryOpenAuditSink<ItemType> implements AuditSink<ItemType> {
          public readonly sinkKind = 'primary-open';
        }

        // @Alternative on open generic overrides @Primary closed bean
        @Singleton()
        @Primary()
        export class PrimaryClosedMetricsBucket implements MetricsBucket<Product> {
          public readonly bucketKind = 'primary-closed';
        }

        @Singleton()
        @Alternative()
        @Priority(50)
        export class AlternativeOpenMetricsBucket<ItemType> implements MetricsBucket<ItemType> {
          public readonly bucketKind = 'alt-open';
        }

        @Singleton()
        export class CacheConsumerAlpha {
          public readonly userCache = inject<Cache<User>>();
          public readonly invoiceCache = inject<Cache<Invoice>>();
          public readonly productCache = inject<Cache<Product>>();
          public readonly audit = inject<AuditSink<Product>>();
          public readonly metrics = inject<MetricsBucket<Product>>();
        }

        @Singleton()
        export class CacheConsumerBeta {
          public readonly invoiceCache = inject<Cache<Invoice>>();
          public readonly productCache = inject<Cache<Product>>();
        }
      `
      );

      const { result, mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          cacheConsumerAlpha: {
            userCache: { driver: string; put(k: string, v: { id: string }): void; get(k: string): string | undefined };
            invoiceCache: {
              driver: string;
              put(k: string, v: { name: string }): void;
              get(k: string): string | undefined;
            };
            productCache: {
              driver: string;
              put(k: string, v: { skuCode: string }): void;
              get(k: string): string | undefined;
            };
            audit: { sinkKind: string };
            metrics: { bucketKind: string };
          };
          cacheConsumerBeta: {
            invoiceCache: unknown;
            productCache: unknown;
          };
        };
      }>();

      const container = mod.createAppContainer();
      const { cacheConsumerAlpha: alpha, cacheConsumerBeta: beta } = container;

      // Closed CustomUserRedisCache wins over open MemoryCache<T> for Cache<User>
      expect(alpha.userCache.driver).toBe('closed-user-redis');
      // Open MemoryCache<T> satisfies Cache<Invoice> and Cache<Product> with distinct isolated @Singleton instances
      expect(alpha.invoiceCache.driver).toBe('open-memory');
      expect(alpha.productCache.driver).toBe('open-memory');
      expect(alpha.invoiceCache).toBe(beta.invoiceCache);
      expect(alpha.productCache).toBe(beta.productCache);
      expect(alpha.invoiceCache).not.toBe(alpha.productCache);

      alpha.invoiceCache.put('shared-key', { name: 'INV-2026' });
      expect(alpha.invoiceCache.get('shared-key')).toBe('{"name":"INV-2026"}');
      expect(alpha.productCache.get('shared-key')).toBeUndefined();

      expect(alpha.audit.sinkKind).toBe('primary-open');
      expect(alpha.metrics.bucketKind).toBe('alt-open');

      const containerSrcEntry = path.resolve(import.meta.dirname, '../../packages/cdi/dist/index.d.ts');
      const prog = ts.createProgram([result.outputPath], {
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        verbatimModuleSyntax: true,
        paths: { '@sateen/cdi': [containerSrcEntry] }
      });
      expect(ts.getPreEmitDiagnostics(prog)).toHaveLength(0);
    });
  });

  describe('parameterized @Decorator<T>, multi-bindings, CdiExternals, and @Observes events', () => {
    it('applies closed and open generic decorators, filters Validator<Order>[], wires generic externals, and routes parameterized events', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/models.ts',
        `
        export interface User { readonly id: string; }
        export interface Order { readonly total: number; }
      `
      );
      ws.writeFile(
        'src/features.ts',
        `
        import {
          type CdiExternals,
          Decorator,
          type Delegate,
          type EventEmitter,
          inject,
          Observes,
          Priority,
          Singleton
        } from '@sateen/cdi';
        import type { Order, User } from './models';

        export interface Repository<EntityType> {
          fetchLabel(): string;
          touch?(e: EntityType): void;
        }

        export interface Validator<EntityType> {
          validate(entity: EntityType): string;
        }

        export interface FeatureConfig<EntityType> {
          readonly prefix: string;
          readonly phantom?: EntityType;
        }

        export interface EntitySaved<EntityType> {
          readonly entity: EntityType;
        }

        export interface GenericExternals extends CdiExternals {
          readonly userFlags: FeatureConfig<User>;
          readonly orderFlags: FeatureConfig<Order>;
        }

        @Singleton()
        export class UserRepo implements Repository<User> {
          private readonly flags = inject<FeatureConfig<User>>();
          public fetchLabel(): string {
            return \`\${this.flags.prefix}:user\`;
          }
        }

        @Singleton()
        export class OrderRepo implements Repository<Order> {
          private readonly flags = inject<FeatureConfig<Order>>();
          public fetchLabel(): string {
            return \`\${this.flags.prefix}:order\`;
          }
        }

        // Open generic decorator wraps BOTH Repository<User> and Repository<Order>
        @Decorator()
        @Priority(10)
        export class OpenLoggingRepoDecorator<EntityType> implements Repository<EntityType> {
          public constructor(private readonly inner: Delegate<Repository<EntityType>>) {}
          public fetchLabel(): string {
            return \`log(\${this.inner.fetchLabel()})\`;
          }
        }

        // Closed decorator wraps ONLY Repository<User>
        @Decorator()
        @Priority(20)
        export class ClosedUserCacheDecorator implements Repository<User> {
          public constructor(private readonly inner: Delegate<Repository<User>>) {}
          public fetchLabel(): string {
            return \`userCache(\${this.inner.fetchLabel()})\`;
          }
        }

        @Singleton()
        @Priority(20)
        export class PositiveTotalValidator implements Validator<Order> {
          public validate(entity: Order): string {
            return \`pos:\${entity.total > 0}\`;
          }
        }

        @Singleton()
        @Priority(10)
        export class MaxTotalValidator implements Validator<Order> {
          public validate(entity: Order): string {
            return \`max:\${entity.total < 1000}\`;
          }
        }

        @Singleton()
        export class UserIdValidator implements Validator<User> {
          public validate(entity: User): string {
            return \`uid:\${entity.id}\`;
          }
        }

        @Singleton()
        export class GenericEventListeners {
          public readonly savedUsers: string[] = [];
          public readonly savedOrders: number[] = [];

          @Observes()
          public onUserSaved(ev: EntitySaved<User>): void {
            this.savedUsers.push(ev.entity.id);
          }

          @Observes()
          public onOrderSaved(ev: EntitySaved<Order>): void {
            this.savedOrders.push(ev.entity.total);
          }
        }

        @Singleton()
        export class CommerceCoordinator {
          public readonly userRepo = inject<Repository<User>>();
          public readonly orderRepo = inject<Repository<Order>>();
          public readonly orderValidators = inject<readonly Validator<Order>[]>();
          private readonly userEvents = inject<EventEmitter<EntitySaved<User>>>();
          private readonly orderEvents = inject<EventEmitter<EntitySaved<Order>>>();

          public publishUser(id: string): void {
            this.userEvents.fire({ entity: { id } });
          }

          public publishOrder(total: number): void {
            this.orderEvents.fire({ entity: { total } });
          }
        }
      `
      );

      const { result, mod } = await ws.generateAndImport<{
        createAppContainer: (ext: { userFlags: { prefix: string }; orderFlags: { prefix: string } }) => {
          commerceCoordinator: {
            userRepo: { fetchLabel(): string };
            orderRepo: { fetchLabel(): string };
            orderValidators: Array<{ validate(o: { total: number }): string }>;
            publishUser(id: string): void;
            publishOrder(total: number): void;
          };
          genericEventListeners: {
            savedUsers: string[];
            savedOrders: number[];
          };
        };
      }>();

      const container = mod.createAppContainer({
        userFlags: { prefix: 'U' },
        orderFlags: { prefix: 'O' }
      });

      expect(container.commerceCoordinator.userRepo.fetchLabel()).toBe('userCache(log(U:user))');
      expect(container.commerceCoordinator.orderRepo.fetchLabel()).toBe('log(O:order)');
      expect(container.commerceCoordinator.orderValidators.map(v => v.validate({ total: 50 }))).toEqual([
        'pos:true',
        'max:true'
      ]);

      container.commerceCoordinator.publishUser('u-42');
      container.commerceCoordinator.publishOrder(99);
      expect(container.genericEventListeners.savedUsers).toEqual(['u-42']);
      expect(container.genericEventListeners.savedOrders).toEqual([99]);

      const containerSrcEntry = path.resolve(import.meta.dirname, '../../packages/cdi/dist/index.d.ts');
      const prog = ts.createProgram([result.outputPath], {
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        verbatimModuleSyntax: true,
        paths: { '@sateen/cdi': [containerSrcEntry] }
      });
      expect(ts.getPreEmitDiagnostics(prog)).toHaveLength(0);
    });
  });

  describe('TestDeployment parameterized lookups, open generics, and generic events', () => {
    it('supports getByName, getAllByName, and fireEvent for parameterized types and open generic specializations', async () => {
      interface UserEntity {
        readonly name: string;
      }
      interface OrderEntity {
        readonly sku: string;
      }
      interface SliceRepo<ItemType> {
        tag(): string;
        accept?(item: ItemType): void;
      }
      interface SliceCache<ItemType> {
        put(v: ItemType): number;
      }
      interface SliceValidator<ItemType> {
        check(v: ItemType): string;
      }
      interface SavedEvent<ItemType> {
        readonly item: ItemType;
      }

      @Singleton()
      class SliceUserRepo implements SliceRepo<UserEntity> {
        public tag(): string {
          return 'slice-user';
        }
      }

      @Singleton()
      class SliceOrderRepo implements SliceRepo<OrderEntity> {
        public tag(): string {
          return 'slice-order';
        }
      }

      @Decorator()
      class SliceRepoDecorator<ItemType> implements SliceRepo<ItemType> {
        public constructor(private readonly inner: Delegate<SliceRepo<ItemType>>) {}
        public tag(): string {
          return `dec(${this.inner.tag()})`;
        }
      }

      @Singleton()
      class SliceOpenCache<ItemType> implements SliceCache<ItemType> {
        private count = 0;
        public put(_v: ItemType): number {
          this.count += 1;
          return this.count;
        }
      }

      @Singleton()
      @Priority(10)
      class OrderSkuValidator implements SliceValidator<OrderEntity> {
        public check(v: OrderEntity): string {
          return `sku:${v.sku}`;
        }
      }

      @Singleton()
      class UserNameValidator implements SliceValidator<UserEntity> {
        public check(v: UserEntity): string {
          return `user:${v.name}`;
        }
      }

      @Singleton()
      class SliceGenericHarness {
        public readonly userCache = inject<SliceCache<UserEntity>>();
        public readonly orderCache = inject<SliceCache<OrderEntity>>();
        public readonly userSavedLog: string[] = [];
        public readonly emitter = inject<EventEmitter<SavedEvent<UserEntity>>>();

        @Observes()
        public onUserSaved(ev: SavedEvent<UserEntity>): void {
          this.userSavedLog.push(ev.item.name);
        }
      }

      await using deployment = await TestDeployment.create({ scanDirs: ['src'] })
        .addClasses(
          SliceUserRepo,
          SliceOrderRepo,
          SliceRepoDecorator,
          SliceOpenCache,
          OrderSkuValidator,
          UserNameValidator,
          SliceGenericHarness
        )
        .boot();

      const userRepo = deployment.getByName<SliceRepo<UserEntity>>('SliceRepo<UserEntity>');
      const orderRepo = deployment.getByName<SliceRepo<OrderEntity>>('SliceRepo<OrderEntity>');
      expect(userRepo.tag()).toBe('dec(slice-user)');
      expect(orderRepo.tag()).toBe('dec(slice-order)');

      const orderValidators = deployment.getAllByName<SliceValidator<OrderEntity>>('SliceValidator<OrderEntity>');
      expect(orderValidators).toHaveLength(1);
      expect(orderValidators[0]?.check({ sku: 'S1' })).toBe('sku:S1');

      const harness = deployment.get(SliceGenericHarness);
      expect(harness.userCache.put({ name: 'Ada' })).toBe(1);
      expect(harness.orderCache.put({ sku: 'X' })).toBe(1);
      expect(harness.userCache).not.toBe(harness.orderCache);

      deployment.fireEvent('SavedEvent<UserEntity>', { item: { name: 'Grace' } });
      expect(harness.userSavedLog).toEqual(['Grace']);
    });

    it('covers structural unification, composite type substitution, open generic interceptors, multi-bindings, unexported type fallbacks, and heritage boundaries', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/advanced-generics.ts',
        `
        import {
          type CdiExternals,
          Decorator,
          type Delegate,
          type EventEmitter,
          type InvocationContext,
          type MethodInterceptor,
          type Named,
          Named as NamedBean,
          Observes,
          Priority,
          Singleton,
          UseInterceptor,
          inject
        } from '@sateen/cdi';

        export interface User {
          readonly id: string;
        }

        export type UserAlias = User;

        export interface Order {
          readonly total: number;
        }

        export type MarkerContract = {
          readonly markerKind: string;
        };

        interface InternalSecret {
          readonly code: number;
        }

        interface InternalServiceContract {
          describe(): string;
        }

        interface InternalEventPayload {
          readonly seq: number;
        }

        export interface LocalExternals extends CdiExternals {
          readonly internalSecret: InternalSecret;
        }

        export interface StatusCodec<StatusCode extends number> {
          code(): StatusCode;
        }

        @Singleton()
        export class OkStatusCodec implements StatusCodec<200> {
          public code(): 200 {
            return 200;
          }
        }

        export interface PairMatcher<LeftType, RightType> {
          describePair(): string;
          touch?(l: LeftType, r: RightType): void;
        }

        @Singleton()
        export class SymmetricPairMatcher<ItemType> implements PairMatcher<ItemType, ItemType> {
          public describePair(): string {
            return 'symmetric';
          }
        }

        @Singleton()
        export class HeterogeneousUserOrderMatcher implements PairMatcher<User, Order> {
          public describePair(): string {
            return 'user-order';
          }
        }

        export interface RouteResponder<PayloadType, StatusCode extends number> {
          status(): number;
          accept?(p: PayloadType, s: StatusCode): void;
        }

        @Singleton()
        export class OkJsonResponder<PayloadType> implements RouteResponder<PayloadType, 200> {
          public status(): number {
            return 200;
          }
        }

        @Singleton()
        export class NotFoundOrderResponder implements RouteResponder<Order, 404> {
          public status(): number {
            return 404;
          }
        }

        export interface BatchSink<ShapeType> {
          readonly label: string;
          accept?(v: ShapeType): void;
        }

        @Singleton()
        export class MutableOrderArraySink implements BatchSink<Order[]> {
          public readonly label = 'mutable-order-array';
        }

        @Singleton()
        export class ReadonlyOrderTupleSink implements BatchSink<readonly [string, Order]> {
          public readonly label = 'readonly-order-tuple';
        }

        @Singleton()
        export class UnionArraySink implements BatchSink<(User | Order)[]> {
          public readonly label = 'union-array';
        }

        @Singleton()
        export class DeduplicatedUserSink implements BatchSink<User> {
          public readonly label = 'dedup-user';
        }

        @Singleton()
        export class SharedAuditLog {
          public ping(): string {
            return 'audit';
          }
        }

        export abstract class TypedBatchPipeline<EntityType, UnboundTag = string> {
          protected readonly audit = inject<SharedAuditLog>();
          protected readonly status200 = inject<StatusCodec<200>>();
          protected readonly arraySink = inject<BatchSink<EntityType[]>>();
          protected readonly tupleSink = inject<BatchSink<readonly [string, EntityType]>>();
          protected readonly unionArraySink = inject<BatchSink<(User | EntityType)[]>>();
          protected readonly tagPhantom?: UnboundTag;
        }

        @Singleton()
        export class OrderBatchPipeline extends TypedBatchPipeline<Order> {
          public summary(): string {
            return [
              this.audit.ping(),
              String(this.status200.code()),
              this.arraySink.label,
              this.tupleSink.label,
              this.unionArraySink.label
            ].join('|');
          }
        }

        @Singleton()
        export class TraceCallInterceptor implements MethodInterceptor {
          public intercept(ctx: InvocationContext): unknown {
            return \`traced:\${String(ctx.proceed())}\`;
          }
        }

        // Unannotated open generic ignored in annotated discovery mode
        export class UnannotatedOpenStore<ItemType> {
          public hold(v: ItemType): ItemType {
            return v;
          }
        }

        export interface QualifiedBucket<ItemType> {
          bucketName(): string;
          put?(v: ItemType): void;
        }

        @Singleton()
        @NamedBean('primaryBucket')
        export class PrimaryOpenBucket<ItemType> implements QualifiedBucket<ItemType> {
          @UseInterceptor(TraceCallInterceptor)
          public bucketName(): string {
            return 'primary-open';
          }
        }

        @Singleton()
        @NamedBean('secondaryBucket')
        export class SecondaryOpenBucket<ItemType> implements QualifiedBucket<ItemType> {
          public bucketName(): string {
            return 'secondary-open';
          }
        }

        // Key collision check: Box_User concrete class alongside Box<User> specialization
        @Singleton()
        export class Box_User {
          public kind(): string {
            return 'concrete-box-user';
          }
        }

        @Singleton()
        export class Box<ItemType> {
          public kind(): string {
            return 'open-box';
          }
          public identity?(v: ItemType): ItemType {
            return v;
          }
        }

        // Open generic participating in multi-binding alongside closed bean + empty multi-binding
        export interface EntityHook<ItemType> {
          hookName(): string;
          touch?(v: ItemType): void;
        }

        export interface UnimplementedHook {
          noop(): void;
        }

        @Singleton()
        @Priority(20)
        export class ClosedOrderHook implements EntityHook<Order> {
          public hookName(): string {
            return 'closed-order-hook';
          }
        }

        @Singleton()
        @Priority(10)
        export class OpenAuditHook<ItemType> implements EntityHook<ItemType> {
          public hookName(): string {
            return 'open-audit-hook';
          }
        }

        // Unexported interface + decorator + event + open generic specializations over unexported composite types
        @Singleton()
        export class InternalServiceImpl implements InternalServiceContract {
          public describe(): string {
            return 'internal-impl';
          }
        }

        @Decorator()
        export class InternalServiceDecorator implements InternalServiceContract {
          public constructor(private readonly inner: Delegate<InternalServiceContract>) {}
          public describe(): string {
            return \`wrapped(\${this.inner.describe()})\`;
          }
        }

        // Ambient superclass (Error) and type-alias implements
        @Singleton()
        export class DomainErrorReporter extends Error implements MarkerContract {
          public readonly markerKind = 'err-marker';
        }

        const DynamicBaseCtor = class {};

        @Singleton()
        export class DynamicDerivedService extends DynamicBaseCtor {
          public check(): string {
            return 'dynamic-ok';
          }
        }

        @Singleton()
        export class AdvancedCoordinator {
          public readonly pipeline = inject<OrderBatchPipeline>();
          public readonly symUsers = inject<PairMatcher<User, User>>();
          public readonly hetPair = inject<PairMatcher<User, Order>>();
          public readonly okOrder = inject<RouteResponder<Order, 200>>();
          public readonly nfOrder = inject<RouteResponder<Order, 404>>();
          public readonly dedupUnion = inject<BatchSink<User | User>>();
          public readonly secBucket = inject<Named<QualifiedBucket<User>, 'secondaryBucket'>>();
          public readonly primBucket = inject<Named<QualifiedBucket<User>, 'primaryBucket'>>();
          public readonly concreteBox = inject<Box_User>();
          public readonly openUserBox = inject<Box<User>>();
          public readonly openUserArrayBox = inject<Box<User[]>>();
          public readonly secretBox = inject<Box<InternalSecret>>();
          public readonly secretTupleBox = inject<Box<[User, InternalSecret]>>();
          public readonly secretUnionBox = inject<Box<User | InternalSecret>>();
          public readonly orderHooks = inject<readonly EntityHook<Order>[]>();
          public readonly emptyHooks = inject<readonly UnimplementedHook[]>();
          public readonly unannotatedOpt = inject<UnannotatedOpenStore<User> | undefined>();
          private readonly internalSvc = inject<InternalServiceContract>();
          private readonly internalEvents = inject<EventEmitter<InternalEventPayload>>();
          public readonly domainErr = inject<DomainErrorReporter>();
          public readonly dynamicDerived = inject<DynamicDerivedService>();
          public receivedSeq = 0;

          @Observes()
          public onInternal(ev: InternalEventPayload): void {
            this.receivedSeq = ev.seq;
          }

          public fireInternal(seq: number): string {
            this.internalEvents.fire({ seq });
            return this.internalSvc.describe();
          }
        }
      `
      );

      const { result: genResult, mod: advMod } = await ws.generateAndImport<{
        createAppContainer: (ext: { internalSecret: { code: number } }) => {
          advancedCoordinator: {
            pipeline: { summary(): string };
            symUsers: { describePair(): string };
            hetPair: { describePair(): string };
            okOrder: { status(): number };
            nfOrder: { status(): number };
            dedupUnion: { label: string };
            primBucket: { bucketName(): string };
            secBucket: { bucketName(): string };
            concreteBox: { kind(): string };
            openUserBox: { kind(): string };
            orderHooks: Array<{ hookName(): string }>;
            emptyHooks: unknown[];
            unannotatedOpt: unknown;
            receivedSeq: number;
            fireInternal(seq: number): string;
          };
        };
      }>({ discoveryMode: 'annotated' });

      expect(genResult.code).toContain('resolveBox_User');
      expect(genResult.code).toContain('resolveBox_User2');
      expect(genResult.code).toContain('Box<unknown>');

      const advContainer = advMod.createAppContainer({ internalSecret: { code: 7 } });
      expect(advContainer.advancedCoordinator.pipeline.summary()).toBe(
        'audit|200|mutable-order-array|readonly-order-tuple|union-array'
      );
      expect(advContainer.advancedCoordinator.symUsers.describePair()).toBe('symmetric');
      expect(advContainer.advancedCoordinator.hetPair.describePair()).toBe('user-order');
      expect(advContainer.advancedCoordinator.okOrder.status()).toBe(200);
      expect(advContainer.advancedCoordinator.nfOrder.status()).toBe(404);
      expect(advContainer.advancedCoordinator.dedupUnion.label).toBe('dedup-user');
      expect(advContainer.advancedCoordinator.primBucket.bucketName()).toBe('traced:primary-open');
      expect(advContainer.advancedCoordinator.secBucket.bucketName()).toBe('secondary-open');
      expect(advContainer.advancedCoordinator.concreteBox.kind()).toBe('concrete-box-user');
      expect(advContainer.advancedCoordinator.openUserBox.kind()).toBe('open-box');
      expect(advContainer.advancedCoordinator.orderHooks.map(h => h.hookName())).toEqual([
        'closed-order-hook',
        'open-audit-hook'
      ]);
      expect(advContainer.advancedCoordinator.emptyHooks).toEqual([]);
      expect(advContainer.advancedCoordinator.unannotatedOpt).toBeUndefined();
      expect(advContainer.advancedCoordinator.fireInternal(55)).toBe('wrapped(internal-impl)');
      expect(advContainer.advancedCoordinator.receivedSeq).toBe(55);

      // Verify open generic @Decorator without Delegate<Interface> throws INVALID_DECORATOR
      const badOpenDecWs = createWorkspace();
      badOpenDecWs.writeFile(
        'src/bad-open-decorator.ts',
        `
        import { Decorator, Singleton } from '@sateen/cdi';
        export interface GenericContract<ItemType> { run(v: ItemType): ItemType; }
        @Singleton()
        export class ConcreteContractBean implements GenericContract<string> {
          public run(v: string): string { return v; }
        }
        @Decorator()
        export class MissingDelegateOpenDecorator<ItemType> implements GenericContract<ItemType> {
          public run(v: ItemType): ItemType { return v; }
        }
      `
      );
      expect(() => badOpenDecWs.generate()).toThrow(/INVALID_DECORATOR|Delegate/);

      // Verify unbound generic parameter error formatting when a base class omits a second type argument
      const unboundWs = createWorkspace();
      unboundWs.writeFile(
        'src/unbound-param.ts',
        `
        import { Singleton, inject } from '@sateen/cdi';
        export abstract class PartialGenericBase<BoundType, UnboundType = string> {
          protected readonly boundVal?: BoundType;
          protected readonly missingUnbound = inject<UnboundType>();
        }
        @Singleton()
        export class PartialChild extends PartialGenericBase<number> {}
      `
      );
      expect(() => unboundWs.generate()).toThrow(/UnboundType/);

      // Also verify AST cycle guard in buildHeritageChain terminates safely on malformed cyclic extends
      const cyclicWs = createWorkspace();
      cyclicWs.writeFile(
        'src/cyclic-heritage.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton()
        export class CycleAlpha extends CycleBeta {}
        @Singleton()
        export class CycleBeta extends CycleAlpha {}
      `
      );
      expect(cyclicWs.generate().beanCount).toBe(2);

      // Verify runtime behavior via TestDeployment closed-over-open preference + generic specializations
      interface PickUser {
        readonly id: string;
      }
      interface PickOrder {
        readonly sku: string;
      }
      interface PickTarget<ItemType> {
        label(): string;
        item?(v: ItemType): void;
      }

      @Singleton()
      class ClosedPickWinner implements PickTarget<PickUser> {
        public label(): string {
          return 'closed-winner';
        }
      }

      @Singleton()
      class OpenPickFallback<ItemType> implements PickTarget<ItemType> {
        public label(): string {
          return 'open-fallback';
        }
      }

      @Singleton()
      class PickConsumer {
        public readonly userPick = inject<PickTarget<PickUser>>();
        public readonly orderPick = inject<PickTarget<PickOrder>>();
      }

      await using slice = await TestDeployment.create({ scanDirs: ['src'] })
        .addClasses(ClosedPickWinner, OpenPickFallback, PickConsumer)
        .boot();
      expect(slice.getByName<PickTarget<PickUser>>('PickTarget<PickUser>').label()).toBe('closed-winner');
      expect(slice.getByName<PickTarget<PickOrder>>('PickTarget<PickOrder>').label()).toBe('open-fallback');
    });
  });
});
