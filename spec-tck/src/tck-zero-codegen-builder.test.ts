/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  CdiDeploymentError,
  Dependent,
  defineContract,
  definePluginContract,
  type InvocationContext,
  inject,
  type MethodInterceptor,
  Observes,
  PostConstruct,
  Priority,
  RequestScoped,
  SessionScoped,
  Singleton,
  UseInterceptor,
  withInjectedMembers,
  withInjectionContext,
  withTokenInjectionContext
} from '@sateen/cdi';
import { CdiBuilder, dep } from '@sateen/cdi/builder';
import { TestDeployment } from '@sateen/test-harness';
import esbuild from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';
import {
  TckAmbientTenantContext,
  TckAppEnvironment,
  TckAsyncWarmupService,
  TckAuditingRepoDecorator,
  TckBackupUserRepo,
  TckBuilderAuditSink,
  TckBuilderUserRepo,
  TckEphemeralReceiptHandle,
  TckEuUserRepo,
  TckFallbackUserRepo,
  TckInMemoryAuditSink,
  TckLowercaseEmailDecorator,
  TckOrderEventRecorder,
  type TckOrderPlacedEvent,
  TckOrderPublisher,
  TckPanelPresenter,
  TckPortableCheckoutService,
  TckPricingRule,
  TckRegionUserRepo,
  TckRequestTraceContext,
  TckSessionBasket,
  TckSqlUserRepo,
  TckTraceInterceptor
} from './zero-codegen-builder-fixtures';

const BUILDER_SRC_PATH = path.resolve(import.meta.dirname, '../../packages/cdi/src/builder.ts');
const CONTAINER_BUILDER_DTS_PATH = path.resolve(import.meta.dirname, '../../packages/cdi/dist/builder.d.ts');

describe('Zero-Codegen CdiBuilder and Token-Aware Runtime inject(Token, options?)', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-builder-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('dual-mode InjectionFrame and token-aware inject(Token, options?)', () => {
    it('evaluates positional slots first in withInjectedMembers and withInjectionContext and falls back to token resolution', () => {
      class DualModeConsumer {
        private readonly repo = inject(TckBuilderUserRepo);
        private readonly backup = inject(TckBackupUserRepo, { optional: true });
        private readonly missingOptional = inject(TckRegionUserRepo, { optional: true });

        public summarize(userId: string): string {
          return `${this.repo.findEmail(userId)}|${this.backup?.findEmail(userId) ?? 'none'}|${this.missingOptional?.findEmail(userId) ?? 'none'}`;
        }
      }

      expect(() => new DualModeConsumer()).toThrowError(CdiDeploymentError);
      expect(inject(TckBuilderUserRepo, { optional: true })).toBeUndefined();
      expect(inject<TckBuilderUserRepo | undefined>({ optional: true })).toBeUndefined();

      const fromMembers = withInjectedMembers(
        [{ findEmail: (id: string) => `${id}@unit` }, { findEmail: (id: string) => `${id}@unit-backup` }, undefined],
        () => new DualModeConsumer()
      );
      expect(fromMembers.summarize('alice')).toBe('alice@unit|alice@unit-backup|none');

      const fromSlots = withInjectionContext(
        [() => ({ findEmail: (id: string) => `${id}@slot` }), () => undefined, () => undefined],
        () => new DualModeConsumer()
      );
      expect(fromSlots.summarize('bob')).toBe('bob@slot|none|none');

      const fromTokenResolver = withTokenInjectionContext(
        (token, options) => {
          if (token === TckBuilderUserRepo) {
            return { findEmail: (id: string) => `${id}@token` } as never;
          }
          if (token === TckBackupUserRepo) {
            return { findEmail: (id: string) => `${id}@token-backup` } as never;
          }
          if (options?.optional === true) {
            return undefined as never;
          }
          throw new CdiDeploymentError('MISSING_BINDING', 'unexpected missing token');
        },
        () => new DualModeConsumer()
      );
      expect(fromTokenResolver.summarize('carol')).toBe('carol@token|carol@token-backup|none');

      class NestedHybridConsumer {
        private readonly repo = inject(TckBuilderUserRepo);
        private readonly inner = withInjectedMembers(
          [{ findEmail: (id: string) => `${id}@nested-slot` }, undefined, undefined],
          () => new DualModeConsumer()
        );

        public check(id: string): string {
          return `${this.repo.findEmail(id)}#${this.inner.summarize(id)}`;
        }
      }

      const nested = withTokenInjectionContext(
        () => ({ findEmail: (id: string) => `${id}@outer-token` }) as never,
        () => new NestedHybridConsumer()
      );
      expect(nested.check('dave')).toBe('dave@outer-token#dave@nested-slot|none|none');
    });

    it('rejects erased zero-arg inject<T>() calls inside a token-only zero-codegen frame', () => {
      class ErasedGenericConsumer {
        public readonly audit = inject<TckBuilderAuditSink>();
      }

      awaitExpectSyncError(
        () =>
          CdiBuilder.create()
            .bind(TckBuilderAuditSink, TckInMemoryAuditSink)
            .bindClass(ErasedGenericConsumer)
            .buildSync()
            .get(ErasedGenericConsumer),
        'CONFIGURATION_ERROR'
      );
    });

    it('parses inject(Contract), inject(QualifiedContract), and inject(Class, { optional, qualifier }) statically in codegen and TestDeployment', async () => {
      await using deployment = await TestDeployment.create()
        .addClasses(
          TckInMemoryAuditSink,
          TckSqlUserRepo,
          TckFallbackUserRepo,
          TckEuUserRepo,
          TckTraceInterceptor,
          TckPortableCheckoutService
        )
        .bindExternal('appEnv', 'test-deployment-stage', { typeName: 'string', qualifier: 'appEnv' })
        .boot();

      const svc = deployment.get(TckPortableCheckoutService);
      expect(svc.checkout('erin', 2500)).toBe('test-deployment-stage|erin@sql.example|erin@backup.example|2500');

      const ws = createWorkspace();
      ws.writeFile(
        'src/contracts.ts',
        `
        import { defineContract } from '@sateen/cdi';

        export interface RepoPort {
          load(id: string): string;
        }
        export const RepoPort = defineContract<RepoPort>('RepoPort');
        export const BackupRepoPort = defineContract<RepoPort>('RepoPort', { qualifier: 'backup' });
        export const EuRepoPort = defineContract<RepoPort>('RepoPort', { qualifier: { region: 'eu', tier: 1 } });
        export const ApiKeyToken = defineContract<string>('apiKey', { qualifier: 'apiKey' });
        export const UntypedNoteContract = defineContract('UntypedNoteContract');
      `
      );
      ws.writeFile(
        'src/beans.ts',
        `
        import { type CdiExternals, inject, Named, Primary, Qualifier, Singleton } from '@sateen/cdi';
        import { ApiKeyToken, BackupRepoPort, EuRepoPort, RepoPort } from './contracts';

        const optional = true;

        export interface AppExternals extends CdiExternals {
          readonly apiKey: Named<string, 'apiKey'>;
        }

        @Singleton()
        export class HelperClock {
          public now(): string {
            return 't0';
          }
        }

        @Singleton()
        @Primary()
        export class PrimaryRepo implements RepoPort {
          public load(id: string): string {
            return \`primary:\${id}\`;
          }
        }

        @Singleton()
        @Named('backup')
        export class BackupRepo implements RepoPort {
          public load(id: string): string {
            return \`backup:\${id}\`;
          }
        }

        @Singleton()
        @Qualifier({ tier: 1, region: 'eu' })
        export class EuRepo implements RepoPort {
          public load(id: string): string {
            return \`eu:\${id}\`;
          }
        }

        @Singleton()
        export class TokenInjectedFacade {
          private readonly primary = inject(RepoPort);
          private readonly backup = inject(BackupRepoPort);
          private readonly eu = inject(EuRepoPort);
          private readonly explicitQual = inject(RepoPort, { qualifier: { region: 'eu', tier: 1 } });
          private readonly explicitNamed = inject(RepoPort, { qualifier: 'backup', optional: true });
          private readonly missingNamed = inject(RepoPort, { qualifier: 'missing', optional: true });
          private readonly shorthandMissing: RepoPort | undefined = inject(RepoPort, { optional, qualifier: 'absent' });
          private readonly typedWithContract: RepoPort = inject(BackupRepoPort);
          private readonly clock = inject(HelperClock);
          private readonly apiKey = inject(ApiKeyToken);

          public run(id: string): string {
            return [
              this.primary.load(id),
              this.backup.load(id),
              this.eu.load(id),
              this.explicitQual.load(id),
              this.explicitNamed?.load(id) ?? 'none',
              this.missingNamed?.load(id) ?? 'none',
              this.shorthandMissing?.load(id) ?? 'none',
              this.typedWithContract.load(id),
              this.clock.now(),
              this.apiKey
            ].join('|');
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: (ext: { readonly apiKey: string }) => {
          tokenInjectedFacade: { run(id: string): string };
          dispose(): Promise<void>;
        };
      }>();
      ws.assertTypechecksCleanly();

      const container = mod.createAppContainer({ apiKey: 'secret-99' });
      expect(container.tokenInjectedFacade.run('u1')).toBe(
        'primary:u1|backup:u1|eu:u1|eu:u1|backup:u1|none|none|backup:u1|t0|secret-99'
      );
      await container.dispose();
    });
  });

  describe('fluent zero-codegen CdiBuilder bindings, decorators, interceptors, scopes, and lifecycle', () => {
    it('wires contracts, classes, factories with dispose, values, decorators, and interceptors with full lifecycle order', async () => {
      const disposedResources: string[] = [];

      @Priority(10)
      class DiscountTen implements TckPricingRule {
        public apply(cents: number): number {
          return cents - 10;
        }
      }

      @Priority(30)
      class DiscountHalf implements TckPricingRule {
        public apply(cents: number): number {
          return Math.floor(cents / 2);
        }
      }

      interface GatewayClient {
        readonly region: string;
        ping(target: string): string;
      }
      const GatewayClient = defineContract<GatewayClient>('GatewayClient');

      class PricingCalculator {
        public constructor(
          private readonly rules: readonly TckPricingRule[],
          private readonly lazyWarmup: () => TckAsyncWarmupService,
          private readonly euRepo: TckBuilderUserRepo,
          private readonly optionalNote?: string
        ) {}

        public compute(cents: number, userId: string): string {
          let current = cents;
          for (const rule of this.rules) {
            current = rule.apply(current);
          }
          return `${this.lazyWarmup().ready}:${this.euRepo.findEmail(userId)}:${current}:${this.optionalNote ?? 'no-note'}`;
        }
      }

      const MissingNoteToken = defineContract<string>('missingNote');

      const container = await CdiBuilder.create({
        scopes: {
          panel: { parent: 'session' },
          'ambient-tenant': { proxy: true }
        }
      })
        .bind(TckBuilderAuditSink, TckInMemoryAuditSink)
        .bind(TckBuilderUserRepo, TckSqlUserRepo, [TckBuilderAuditSink])
        .bind(TckBuilderUserRepo, TckFallbackUserRepo, [], { qualifier: 'backup' })
        .bind(TckBuilderUserRepo, TckEuUserRepo, [], { qualifier: { tier: 1, region: 'eu' } })
        .bindValue(TckAppEnvironment, 'zero-codegen-prod')
        .bind(TckPricingRule, DiscountTen)
        .bind(TckPricingRule, DiscountHalf)
        .bindClass(TckAsyncWarmupService)
        .bindClass(TckEphemeralReceiptHandle)
        .bindClass(PricingCalculator, [
          dep.all(TckPricingRule),
          dep.provider(TckAsyncWarmupService),
          dep.qualified(TckBuilderUserRepo, { region: 'eu', tier: 1 }),
          dep.optional(MissingNoteToken)
        ])
        .bindFactory(
          GatewayClient,
          [TckAppEnvironment, TckBuilderAuditSink],
          (env, audit) => {
            audit.record(`factory:init:${env}`);
            return {
              region: env,
              ping(target: string): string {
                return `pong:${env}:${target}`;
              }
            };
          },
          {
            dispose: client => {
              disposedResources.push(`factory:dispose:${client.region}`);
            }
          }
        )
        .decorate(TckBuilderUserRepo, TckLowercaseEmailDecorator)
        .decorate(TckBuilderUserRepo, TckAuditingRepoDecorator, [TckBuilderAuditSink])
        .intercept(TckTraceInterceptor, {
          deps: [TckBuilderAuditSink],
          targets: [GatewayClient],
          options: { label: 'gateway-rpc' }
        })
        .bindClass(TckPortableCheckoutService)
        .boot();

      const warmup = container.get(TckAsyncWarmupService);
      expect(warmup.ready).toBe(true);

      const checkout = container.get(TckPortableCheckoutService);
      const checkoutResult = checkout.checkout('  ALICE  ', 4000);
      expect(checkoutResult).toBe('zero-codegen-prod|[verified]alice@sql.example|[verified]alice@backup.example|4000');

      const gateway = container.get(GatewayClient);
      expect(gateway.region).toBe('zero-codegen-prod');
      expect(gateway.ping('edge-1')).toBe('pong:zero-codegen-prod:edge-1');

      const calc = container.get(PricingCalculator);
      expect(calc.compute(100, 'zoe')).toBe('true:[verified]zoe@eu.example:40:no-note');

      expect(container.getAll(TckPricingRule).map(r => r.apply(100))).toEqual([50, 90]);

      const repoLookup = container.select(TckBuilderUserRepo);
      expect(repoLookup.isResolvable()).toBe(true);
      expect(repoLookup.select('backup').get().findEmail('bob')).toBe('[verified]bob@backup.example');
      expect(repoLookup.select({ region: 'eu', tier: 1 }).get().findEmail('bob')).toBe('[verified]bob@eu.example');

      const receiptSelect = container.select(TckEphemeralReceiptHandle);
      const receipt = receiptSelect.get();
      expect(receipt.closed).toBe(false);
      await receiptSelect.destroy(receipt);
      expect(receipt.closed).toBe(true);

      const pricingPlugin = definePluginContract<TckPricingRule>('TckPricingRule');
      await container.scope.registerPlugin(pricingPlugin, {
        priority: 100,
        instance: {
          apply(cents: number): number {
            return cents - 20;
          }
        }
      });
      expect(container.getAll(TckPricingRule).map(r => r.apply(100))).toEqual([80, 50, 90]);

      const audit = container.get(TckBuilderAuditSink) as TckInMemoryAuditSink;
      expect(audit.initialized).toBe(true);
      expect(audit.entries).toContain('intercept:before:TckPortableCheckoutService.checkout:class-level');
      expect(audit.entries).toContain('intercept:before:TckPortableCheckoutService.checkout:checkout-method');
      expect(audit.entries).toContain('intercept:before:GatewayClient.ping:gateway-rpc');

      await container.dispose();
      expect(audit.destroyed).toBe(true);
      expect(disposedResources).toEqual(['factory:dispose:zero-codegen-prod']);
    });

    it('supports contextual child scopes, ambient normal-scope client proxies, and hierarchical events', async () => {
      @Singleton()
      class TenantBannerService {
        public constructor(private readonly tenant: TckAmbientTenantContext) {}

        public banner(): string {
          return `tenant=${this.tenant.tenantId}`;
        }
      }

      await using container = CdiBuilder.create({
        scopes: {
          panel: { parent: 'session' },
          'ambient-tenant': { proxy: true }
        }
      })
        .bindClass(TckRequestTraceContext)
        .bindClass(TckAmbientTenantContext)
        .bindClass(TenantBannerService, [TckAmbientTenantContext])
        .bindClass(TckSessionBasket)
        .bindClass(TckPanelPresenter, [TckSessionBasket])
        .bindClass(TckOrderEventRecorder)
        .bindFactory(
          TckOrderPublisher,
          [],
          scope => new TckOrderPublisher(scope.getEventEmitter('TckOrderPlacedEvent'))
        )
        .buildSync();

      const bannerService = container.get(TenantBannerService);
      expect(() => bannerService.banner()).toThrowError(CdiDeploymentError);

      const tenantSummary = await container.runScope('ambient-tenant', tenantScope => {
        const ctx = tenantScope.get(TckAmbientTenantContext);
        ctx.tenantId = 'acme';
        return bannerService.banner();
      });
      expect(tenantSummary).toBe('tenant=acme');

      const reqSummary = await container.runScope('request', { reqId: 'r-1' }, reqScope => {
        const trace = reqScope.get(TckRequestTraceContext);
        trace.correlationId = String(reqScope.scope.externals.reqId);
        return trace.correlationId;
      });
      expect(reqSummary).toBe('r-1');

      await using sessionScope = container.beginScope('session');
      sessionScope.get(TckSessionBasket).items.push(' starter-kit ');
      await using panelScope = sessionScope.beginScope('panel');
      expect(panelScope.get(TckPanelPresenter).basket.items).toEqual([' starter-kit ']);

      const recorder = container.get(TckOrderEventRecorder);
      const emitter = container.scope.getEventEmitter<TckOrderPlacedEvent>('TckOrderPlacedEvent');
      emitter.fire({ orderId: 'ord-1', amountCents: 999 });
      expect(recorder.syncSeen).toEqual(['ord-1:999']);
      expect(recorder.asyncSeen).toEqual([]);

      await emitter.fireAsync({ orderId: 'ord-2', amountCents: 1500 });
      expect(recorder.syncSeen).toEqual(['ord-1:999']);
      expect(recorder.asyncSeen).toEqual(['async:ord-2:1500']);
    });

    it('enforces runtime MISSING_BINDING, AMBIGUOUS_BINDING, CAPTIVE_DEPENDENCY, CIRCULAR_DEPENDENCY, and INVALID_INTERCEPTOR_TARGET checks', () => {
      interface Repo {
        id(): string;
      }
      const Repo = defineContract<Repo>('Repo');
      class RepoA implements Repo {
        public id(): string {
          return 'a';
        }
      }
      class RepoB implements Repo {
        public id(): string {
          return 'b';
        }
      }
      class Consumer {
        public constructor(public readonly repo: Repo) {}
      }

      const missingBuilder = CdiBuilder.create().bindClass(Consumer, [Repo]) as unknown as {
        buildSync(): unknown;
      };
      awaitExpectSyncError(() => missingBuilder.buildSync(), 'MISSING_BINDING');

      awaitExpectSyncError(
        () => CdiBuilder.create().bind(Repo, RepoA).bind(Repo, RepoB).bindClass(Consumer, [Repo]).buildSync(),
        'AMBIGUOUS_BINDING'
      );

      @Singleton()
      class CaptiveSingleton {
        public constructor(public readonly req: TckRequestTraceContext) {}
      }
      awaitExpectSyncError(
        () =>
          CdiBuilder.create()
            .bindClass(TckRequestTraceContext)
            .bindClass(CaptiveSingleton, [TckRequestTraceContext])
            .buildSync(),
        'CAPTIVE_DEPENDENCY'
      );

      @Singleton()
      class FieldCaptiveSingleton {
        public readonly req = inject(TckRequestTraceContext);
      }
      awaitExpectSyncError(
        () =>
          CdiBuilder.create()
            .bindClass(TckRequestTraceContext)
            .bindClass(FieldCaptiveSingleton)
            .buildSync()
            .get(FieldCaptiveSingleton),
        'CAPTIVE_DEPENDENCY'
      );

      const CycleAToken = defineContract<{ readonly name: string }>('CycleA');
      const CycleBToken = defineContract<{ readonly name: string }>('CycleB');
      class CycleA {
        public readonly name = 'a';
        public constructor(public readonly b: { readonly name: string }) {}
      }
      class CycleB {
        public readonly name = 'b';
        public constructor(public readonly a: { readonly name: string }) {}
      }

      awaitExpectSyncError(
        () =>
          CdiBuilder.create()
            .bind(CycleAToken, CycleA, [CycleBToken])
            .bind(CycleBToken, CycleB, [CycleAToken])
            .buildSync(),
        'CIRCULAR_DEPENDENCY'
      );

      class LazyCycleA {
        public readonly name = 'lazy-a';
        public constructor(public readonly b: () => { readonly name: string }) {}
      }
      class LazyCycleB {
        public readonly name = 'lazy-b';
        public constructor(public readonly a: { readonly name: string }) {}
      }
      const brokenCycleContainer = CdiBuilder.create()
        .bind(CycleAToken, LazyCycleA, [dep.provider(CycleBToken)])
        .bind(CycleBToken, LazyCycleB, [CycleAToken])
        .buildSync();
      expect(brokenCycleContainer.get(CycleAToken).name).toBe('lazy-a');

      const FieldCycleAlphaToken = defineContract<{ readonly two: object }>('FieldCycleAlpha');
      const FieldCycleBetaToken = defineContract<{ readonly one: object }>('FieldCycleBeta');
      class FieldCycleOne {
        public readonly two = inject(FieldCycleBetaToken);
      }
      class FieldCycleTwo {
        public readonly one = inject(FieldCycleAlphaToken);
      }
      awaitExpectSyncError(
        () =>
          CdiBuilder.create({ defaultScope: 'dependent' })
            .bind(FieldCycleAlphaToken, FieldCycleOne)
            .bind(FieldCycleBetaToken, FieldCycleTwo)
            .buildSync()
            .get(FieldCycleAlphaToken),
        'CIRCULAR_DEPENDENCY'
      );

      class ArrowMethodBean {
        @UseInterceptor(TckTraceInterceptor, { label: 'bad' })
        public run = (): string => 'bad';
      }
      awaitExpectSyncError(
        () =>
          CdiBuilder.create()
            .bind(TckBuilderAuditSink, TckInMemoryAuditSink)
            .intercept(TckTraceInterceptor, { deps: [TckBuilderAuditSink] })
            .bindClass(ArrowMethodBean)
            .buildSync(),
        'INVALID_INTERCEPTOR_TARGET'
      );

      class PlainBean {
        public valid(): string {
          return 'ok';
        }
      }
      awaitExpectSyncError(
        () =>
          CdiBuilder.create()
            .bind(TckBuilderAuditSink, TckInMemoryAuditSink)
            .bindClass(PlainBean)
            .intercept(TckTraceInterceptor, {
              deps: [TckBuilderAuditSink],
              targets: [PlainBean],
              methods: ['nonExistentMethod'],
              options: { label: 'bad-method' }
            })
            .buildSync(),
        'INVALID_INTERCEPTOR_TARGET'
      );
    });

    it('disambiguates primary and alternative bindings, filters qualified decorators and multi-bindings, honors IF_EXISTS string-channel observers, and intercepts targeted prototype methods', async () => {
      interface ChannelPort {
        send(): string;
      }
      const ChannelPort = defineContract<ChannelPort>('ChannelPort');
      const MissingOptionalPort = defineContract<ChannelPort>('MissingOptionalPort');

      class AlphaChannel implements ChannelPort {
        public send(): string {
          return 'alpha';
        }
      }
      class BetaChannel implements ChannelPort {
        public send(): string {
          return 'beta';
        }
      }

      class BackupOnlySuffixDecorator implements TckBuilderUserRepo {
        public constructor(private readonly inner: TckBuilderUserRepo) {}

        public findEmail(userId: string): string {
          return `${this.inner.findEmail(userId)}#backup-dec`;
        }
      }

      const traceLog: string[] = [];
      class ZeroArgPlainInterceptor implements MethodInterceptor<void> {
        public intercept(ctx: InvocationContext<void>): unknown {
          traceLog.push(`plain:${ctx.methodName}`);
          return ctx.proceed();
        }
      }
      class BoundViaClassInterceptor implements MethodInterceptor<void> {
        public intercept(ctx: InvocationContext<void>): unknown {
          traceLog.push(`bound-class:${ctx.methodName}`);
          return ctx.proceed();
        }
      }

      class MultiMethodTarget {
        public readonly tag = 'v1';
        private readonly backupViaQual = inject(TckBuilderUserRepo, { qualifier: 'backup' });
        private readonly missingViaOpt = inject(MissingOptionalPort, { optional: true });

        @PostConstruct()
        public init(): void {
          traceLog.push('lifecycle:init');
        }

        @UseInterceptor(BoundViaClassInterceptor)
        public auditedOp(userId: string): string {
          return `${this.backupViaQual.findEmail(userId)}|${this.missingViaOpt?.send() ?? 'absent'}`;
        }

        public plainOp(): string {
          return 'untouched';
        }
      }

      @RequestScoped()
      class ConditionalStringObserver {
        public readonly seen: string[] = [];

        @Observes({ event: 'audit.string.channel', reception: 'IF_EXISTS' })
        @Observes({ event: 'audit.string.channel', reception: 'IF_EXISTS' })
        public onPrimary(payload: string): void {
          this.seen.push(`p:${payload}`);
        }

        @Observes({ event: 'audit.secondary.channel', reception: 'IF_EXISTS' })
        public onSecondary(payload: string): void {
          this.seen.push(`s:${payload}`);
        }
      }

      @Dependent()
      class DependentReadingRequest {
        public constructor(public readonly req: TckRequestTraceContext) {}
      }

      @RequestScoped()
      class RequestReadingSession {
        public constructor(public readonly basket: TckSessionBasket) {}
      }

      @SessionScoped()
      class SessionCaptivePanelConsumer {
        public constructor(public readonly panel: TckPanelPresenter) {}
      }

      // Primary wins over default
      const primaryContainer = CdiBuilder.create()
        .bindValue(ChannelPort, { send: () => 'default' })
        .bindValue(ChannelPort, { send: () => 'primary-win' }, { primary: true })
        .buildSync();
      expect(primaryContainer.get(ChannelPort).send()).toBe('primary-win');

      // Alternative wins over Primary, and highest priority Alternative wins
      await using container = await CdiBuilder.create()
        .bind(TckBuilderAuditSink, TckInMemoryAuditSink)
        .bind(TckBuilderUserRepo, TckSqlUserRepo, [TckBuilderAuditSink], { primary: true })
        .bind(TckBuilderUserRepo, TckFallbackUserRepo, [], { qualifier: 'backup' })
        .bind(ChannelPort, AlphaChannel, [], { qualifier: 'multi', priority: 5 })
        .bind(ChannelPort, BetaChannel, [], { qualifier: 'multi', priority: 5 })
        .bindValue(ChannelPort, { send: () => 'primary-channel' }, { primary: true })
        .bindFactory(ChannelPort, [], () => ({ send: () => 'factory-qualified' }), { qualifier: 'fq' })
        .bindFactory(ChannelPort, [], () => ({ send: () => 'low-alt' }), {
          alternative: true,
          priority: 10,
          scope: 'dependent'
        })
        .bindValue(ChannelPort, { send: () => 'high-alt' }, { alternative: true, priority: 50 })
        .decorate(TckBackupUserRepo, BackupOnlySuffixDecorator)
        .decorate(TckBackupUserRepo, BackupOnlySuffixDecorator, [], { priority: 25 })
        .decorate(TckBackupUserRepo, TckLowercaseEmailDecorator)
        .bindClass(BoundViaClassInterceptor)
        .intercept(ZeroArgPlainInterceptor)
        .intercept(ZeroArgPlainInterceptor, {
          targets: [MultiMethodTarget],
          methods: ['auditedOp']
        })
        .bindClass(MultiMethodTarget)
        .bindClass(ConditionalStringObserver)
        .bindClass(TckRequestTraceContext)
        .bindClass(TckSessionBasket)
        .bindClass(DependentReadingRequest, [TckRequestTraceContext])
        .bindClass(RequestReadingSession, [TckSessionBasket])
        .boot();

      expect(container.get(ChannelPort).send()).toBe('high-alt');
      expect(container.get(ChannelPort, { qualifier: 'fq' }).send()).toBe('factory-qualified');
      expect(container.get(ChannelPort, { optional: true, qualifier: 'nonexistent' })).toBeUndefined();
      awaitExpectSyncError(() => container.get(ChannelPort, { qualifier: 'nonexistent' }), 'MISSING_BINDING');

      // Equal-priority getAll tie-breaks deterministically by beanName, and qualifier filter narrows results
      expect(container.getAll(ChannelPort, 'multi').map(ch => ch.send())).toEqual(['alpha', 'beta']);
      expect(container.select(ChannelPort, 'multi').isAmbiguous()).toBe(true);

      // Backup-qualified decorator applies only to 'backup', leaving primary unwrapped
      expect(container.get(TckBuilderUserRepo).findEmail('ALICE')).toBe('ALICE@sql.example');
      const multiTarget = container.get(MultiMethodTarget);
      expect(multiTarget.tag).toBe('v1');
      expect(multiTarget.plainOp()).toBe('untouched');
      expect(multiTarget.auditedOp('  BOB  ')).toBe('bob@backup.example#backup-dec#backup-dec|absent');
      expect(traceLog).toEqual(['lifecycle:init', 'plain:auditedOp', 'bound-class:auditedOp']);

      // IF_EXISTS observer ignores events before contextual instance exists, then receives once instantiated
      await container.runScope('request', reqScope => {
        const reqEmitter = reqScope.scope.getEventEmitter<string>('audit.string.channel');
        reqEmitter.fire('before-create');
        const obs = reqScope.get(ConditionalStringObserver);
        expect(obs.seen).toEqual([]);
        reqEmitter.fire('after-create');
        expect(obs.seen).toEqual(['p:after-create']);
      });

      // Non-captive dependent -> request and request -> session succeed; session -> child panel fails via absorbed parent metadata
      await using sessionScope = container.beginScope('session');
      await using reqScope = sessionScope.beginScope('request');
      expect(reqScope.get(DependentReadingRequest).req).toBeInstanceOf(TckRequestTraceContext);
      expect(reqScope.get(RequestReadingSession).basket).toBeInstanceOf(TckSessionBasket);

      class LeafWidgetBean {
        public readonly label = 'leaf';
      }
      @SessionScoped()
      class SessionCaptiveGrandchildConsumer {
        public constructor(public readonly widget: LeafWidgetBean) {}
      }

      awaitExpectSyncError(
        () =>
          CdiBuilder.create({
            scopes: {
              panel: { parent: 'session' },
              widget: { parent: 'panel' }
            }
          })
            .bindClass(LeafWidgetBean, [], { scope: 'widget' })
            .bindClass(SessionCaptiveGrandchildConsumer, [LeafWidgetBean])
            .buildSync(),
        'CAPTIVE_DEPENDENCY'
      );

      awaitExpectSyncError(
        () =>
          CdiBuilder.create()
            .bindClass(TckSessionBasket)
            .bindClass(TckPanelPresenter, [TckSessionBasket])
            .bindClass(SessionCaptivePanelConsumer, [TckPanelPresenter])
            .buildSync(),
        'CAPTIVE_DEPENDENCY'
      );
    });

    it('proves compile-time phantom Missing/Provided enforcement and ConstructorParameters checking via TypeScript diagnostics', () => {
      if (!fs.existsSync(CONTAINER_BUILDER_DTS_PATH)) {
        throw new Error(
          `Expected built declaration file at ${CONTAINER_BUILDER_DTS_PATH}; ensure @sateen/cdi is built.`
        );
      }
      const extraPaths = {
        '@sateen/cdi/builder': [CONTAINER_BUILDER_DTS_PATH]
      };

      const validWs = createWorkspace();
      validWs.writeFile(
        'src/valid-builder.ts',
        `
        import { defineContract } from '@sateen/cdi';
        import { CdiBuilder } from '@sateen/cdi/builder';

        export interface Repo {
          load(): string;
        }
        export const Repo = defineContract<Repo>('Repo');

        export class SqlRepo implements Repo {
          public load(): string {
            return 'ok';
          }
        }

        export class OrderService {
          public constructor(public readonly repo: Repo) {}
        }

        // Valid even when consumer is registered BEFORE provider!
        export async function buildReverseOrder(): Promise<string> {
          await using container = await CdiBuilder.create()
            .bindClass(OrderService, [Repo])
            .bind(Repo, SqlRepo)
            .boot();
          return container.get(OrderService).repo.load();
        }
      `
      );
      validWs.assertTypechecksCleanly(extraPaths);

      const missingDepWs = createWorkspace();
      missingDepWs.writeFile(
        'src/missing-dep.ts',
        `
        import { defineContract } from '@sateen/cdi';
        import { CdiBuilder } from '@sateen/cdi/builder';

        export interface Repo {
          load(): string;
        }
        export const Repo = defineContract<Repo>('Repo');

        export class OrderService {
          public constructor(public readonly repo: Repo) {}
        }

        export function brokenBuildSync(): void {
          CdiBuilder.create()
            .bindClass(OrderService, [Repo])
            .buildSync();
        }
      `
      );
      expect(() => missingDepWs.assertTypechecksCleanly(extraPaths)).toThrowError(/UnsatisfiedDependenciesError/);

      const wrongCtorWs = createWorkspace();
      wrongCtorWs.writeFile(
        'src/wrong-ctor.ts',
        `
        import { defineContract } from '@sateen/cdi';
        import { CdiBuilder } from '@sateen/cdi/builder';

        export interface Repo {
          load(): string;
        }
        export const Repo = defineContract<Repo>('Repo');

        export class Logger {
          public log(msg: string): void {
            void msg;
          }
        }

        export class OrderService {
          public constructor(public readonly repo: Repo, public readonly logger: Logger) {}
        }

        export function mismatchedOrder(): void {
          CdiBuilder.create()
            .bindClass(Logger)
            .bindClass(OrderService, [Logger, Repo]);
        }
      `
      );
      expect(() => wrongCtorWs.assertTypechecksCleanly(extraPaths)).toThrowError(/TypeScript diagnostics failed/);

      const unregisteredGetWs = createWorkspace();
      unregisteredGetWs.writeFile(
        'src/unregistered-get.ts',
        `
        import { CdiBuilder } from '@sateen/cdi/builder';

        export class RegisteredBean {
          public readonly id = 1;
        }
        export class UnregisteredBean {
          public readonly extra = 'nope';
        }

        export function badLookup(): void {
          const container = CdiBuilder.create().bindClass(RegisteredBean).buildSync();
          container.get(UnregisteredBean);
        }
      `
      );
      expect(() => unregisteredGetWs.assertTypechecksCleanly(extraPaths)).toThrowError(/TypeScript diagnostics failed/);
    });

    it('produces a browser-safe zero-Node/TS bundle and keeps the builder module under 2 KB minified', () => {
      const builderOnly = esbuild.buildSync({
        entryPoints: [BUILDER_SRC_PATH],
        bundle: true,
        write: false,
        minify: true,
        format: 'esm',
        platform: 'browser',
        external: ['./errors', './scope', './runtime/*']
      });
      const builderMinifiedCode = builderOnly.outputFiles[0]?.text ?? '';
      expect(Buffer.byteLength(builderMinifiedCode, 'utf8')).toBeLessThan(2048);

      const fullBrowserApp = esbuild.buildSync({
        stdin: {
          contents: `
            import { defineContract } from '${path.resolve(import.meta.dirname, '../../packages/cdi/src/index.ts')}';
            import { CdiBuilder } from '${BUILDER_SRC_PATH}';
            const Port = defineContract<{ run(): string }>('Port');
            class Adapter { run() { return 'ok'; } }
            export const c = CdiBuilder.create().bind(Port, Adapter).buildSync();
          `,
          resolveDir: path.dirname(BUILDER_SRC_PATH),
          loader: 'ts'
        },
        bundle: true,
        write: false,
        minify: true,
        treeShaking: true,
        format: 'esm',
        platform: 'browser'
      });
      const browserBundleText = fullBrowserApp.outputFiles[0]?.text ?? '';
      expect(browserBundleText).not.toContain('typescript');
      expect(browserBundleText).not.toContain('node:fs');
      expect(browserBundleText).not.toContain('node:path');
      expect(browserBundleText).not.toContain('node:url');
    });
  });
});

function awaitExpectSyncError(fn: () => unknown, expectedCode: CdiDeploymentError['code']): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(CdiDeploymentError);
  expect((caught as CdiDeploymentError).code).toBe(expectedCode);
}
