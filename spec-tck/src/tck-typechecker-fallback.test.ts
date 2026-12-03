/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { CdiDeploymentError, Produces, Singleton } from '@sateen/cdi';
import { createIncrementalCompiler, generateContainer } from '@sateen/cdi/codegen';
import { TestDeployment } from '@sateen/test-harness';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

class InferredToken {
  public constructor(public readonly value: string) {}
}

@Singleton()
class HarnessInferredProducerModule {
  @Produces()
  @Singleton()
  public createToken() {
    return new InferredToken('from-test-deployment-hybrid');
  }
}

@Singleton()
class HarnessTokenConsumer {
  public constructor(public readonly token: InferredToken) {}
}

describe('Hybrid ts.TypeChecker Fallback and Type Resolution Modes', () => {
  const workspaces: TempCdiWorkspace[] = [];

  function createWorkspace(): TempCdiWorkspace {
    const ws = new TempCdiWorkspace('sateen-tck-tc-');
    workspaces.push(ws);
    return ws;
  }

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('default hybrid mode fast-path preservation', () => {
    it('keeps single-file syntactic resolution without initializing ts.Program when no complex types or omitted @Produces annotations exist', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/standard.ts',
        `
        import { Singleton } from '@sateen/cdi';

        export interface GreetingPort {
          greet(name: string): string;
        }

        @Singleton()
        export class SimpleGreetingService implements GreetingPort {
          public greet(name: string): string {
            return \`hello:\${name}\`;
          }
        }
      `
      );

      const compiler = createIncrementalCompiler({ rootDir: ws.rootDir });
      const compiled = compiler.compile();
      expect(compiled.diagnostics.typeCheckerUsed).toBe(false);
    });
  });

  describe('hybrid fallback on type aliases, utility/indexed-access types, and omitted @Produces return types', () => {
    it('lazily resolves type aliases, ReturnType, Awaited, NonNullable, Pick, indexed access, and inferred @Produces members', async () => {
      const ws = createWorkspace();

      ws.writeFile(
        'src/sdk-types.ts',
        `
        export class ExternalPaymentSdk {
          public constructor(public readonly endpoint: string) {}
        }

        export class AsyncLedgerConnection {
          public constructor(public readonly dsn: string) {}
        }
      `
      );

      ws.writeFile(
        'src/sdk-factories.ts',
        `
        import { AsyncLedgerConnection, ExternalPaymentSdk } from './sdk-types';

        export function buildPaymentSdk(): ExternalPaymentSdk {
          return new ExternalPaymentSdk('https://pay.internal');
        }

        export async function openLedgerConnection(): Promise<AsyncLedgerConnection> {
          return new AsyncLedgerConnection('postgres://ledger');
        }
      `
      );

      ws.writeFile(
        'src/aliases-and-contracts.ts',
        `
        import type { Named, Provider } from '@sateen/cdi';

        export interface MailerPort {
          send(to: string): string;
        }

        export interface EntityStore<EntityType> {
          find(id: string): EntityType;
        }

        export interface OrderRecord {
          readonly id: string;
        }

        export interface SystemSettings {
          readonly region: string;
          readonly timeoutMs: number;
          readonly mailer: MailerPort;
          readonly db: {
            readonly host: string;
            readonly port: number;
          };
        }

        export type PrimaryMailer = Named<MailerPort, 'ses'>;
        export type ParameterizedStore<Item> = EntityStore<Item>;
        export type OrderStoreAlias = ParameterizedStore<OrderRecord>;
        export type LazyOrderStore = Provider<OrderStoreAlias>;
        export type NetworkSlice = Pick<SystemSettings, 'region' | 'timeoutMs'>;
      `
      );

      ws.writeFile(
        'src/producers-and-beans.ts',
        `
        import { Named, Primary, Produces, Singleton } from '@sateen/cdi';
        import type {
          EntityStore,
          LazyOrderStore,
          MailerPort,
          NetworkSlice,
          OrderRecord,
          OrderStoreAlias,
          PrimaryMailer,
          SystemSettings
        } from './aliases-and-contracts';
        import { buildPaymentSdk, openLedgerConnection } from './sdk-factories';

        @Singleton()
        @Named('ses')
        export class SesMailer implements MailerPort {
          public send(to: string): string {
            return \`ses:\${to}\`;
          }
        }

        @Singleton()
        @Primary()
        export class DefaultMailer implements MailerPort {
          public send(to: string): string {
            return \`default:\${to}\`;
          }
        }

        @Singleton()
        export class MemoryOrderStore implements EntityStore<OrderRecord> {
          public find(id: string): OrderRecord {
            return { id };
          }
        }

        @Singleton()
        export class InferredInfraModule {
          // Omitted return type on @Produces method returning cross-file class not imported in this file!
          @Produces()
          @Singleton()
          public produceSdk() {
            return buildPaymentSdk();
          }

          // Omitted return type on async @Produces method!
          @Produces()
          @Singleton()
          public async produceLedger() {
            return openLedgerConnection();
          }

          // Omitted type on @Produces getter returning structural Pick-compatible object!
          @Produces()
          @Singleton()
          public get networkSlice(): NetworkSlice {
            return { region: 'us-east-1', timeoutMs: 2500 };
          }

          // Omitted type on @Produces field returning indexed-access db config!
          @Produces()
          @Singleton()
          public readonly dbConfig = { host: 'db.internal', port: 5432 };

          // Omitted type on @Produces primitive getter!
          @Produces()
          @Named('maxRetries')
          public get maxRetries() {
            return 3;
          }
        }

        @Singleton()
        export class CheckoutOrchestrator {
          public constructor(
            public readonly primaryMailer: PrimaryMailer,
            public readonly defaultMailer: NonNullable<SystemSettings['mailer'] | undefined>,
            public readonly store: OrderStoreAlias,
            public readonly lazyStore: LazyOrderStore,
            public readonly sdk: ReturnType<typeof buildPaymentSdk>,
            public readonly network: Pick<SystemSettings, 'region' | 'timeoutMs'>,
            public readonly db: SystemSettings['db'],
            public readonly retries: Named<number, 'maxRetries'>
          ) {}
        }

        @Singleton()
        export class AsyncLedgerConsumer {
          public constructor(
            public readonly ledgerProvider: () => Promise<Awaited<ReturnType<typeof openLedgerConnection>>>
          ) {}
        }
      `
      );

      const compiler = createIncrementalCompiler({ rootDir: ws.rootDir });
      const compiled = compiler.compile();
      expect(compiled.diagnostics.typeCheckerUsed).toBe(true);

      ws.assertTypechecksCleanly();

      const { mod } = await ws.generateAndImport<{
        bootstrapAppContainer(): Promise<{
          readonly checkoutOrchestrator: {
            readonly primaryMailer: { send(to: string): string };
            readonly defaultMailer: { send(to: string): string };
            readonly store: { find(id: string): { readonly id: string } };
            readonly lazyStore: () => { find(id: string): { readonly id: string } };
            readonly sdk: { readonly endpoint: string };
            readonly network: { readonly region: string; readonly timeoutMs: number };
            readonly db: { readonly host: string; readonly port: number };
            readonly retries: number;
          };
          readonly asyncLedgerConsumer: {
            readonly ledgerProvider: () => Promise<{ readonly dsn: string }>;
          };
          dispose(): Promise<void>;
        }>;
      }>();

      const app = await mod.bootstrapAppContainer();
      expect(app.checkoutOrchestrator.primaryMailer.send('a@b.com')).toBe('ses:a@b.com');
      expect(app.checkoutOrchestrator.defaultMailer.send('c@d.com')).toBe('default:c@d.com');
      expect(app.checkoutOrchestrator.store.find('ORD-9')).toEqual({ id: 'ORD-9' });
      expect(app.checkoutOrchestrator.lazyStore().find('ORD-10')).toEqual({ id: 'ORD-10' });
      expect(app.checkoutOrchestrator.sdk.endpoint).toBe('https://pay.internal');
      expect(app.checkoutOrchestrator.network).toEqual({ region: 'us-east-1', timeoutMs: 2500 });
      expect(app.checkoutOrchestrator.db).toEqual({ host: 'db.internal', port: 5432 });
      expect(app.checkoutOrchestrator.retries).toBe(3);

      const ledger = await app.asyncLedgerConsumer.ledgerProvider();
      expect(ledger.dsn).toBe('postgres://ledger');

      await app.dispose();
    });
  });

  describe('explicit syntactic and typechecker mode overrides and TestDeployment parity', () => {
    it('enforces strict AST-only rules under syntactic mode and eager semantic resolution under typechecker mode', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/omitted-producer.ts',
        `
        import { Produces, Singleton } from '@sateen/cdi';

        export class ComputedValue {
          public constructor(public readonly n: number) {}
        }

        @Singleton()
        export class ValueProducerHost {
          @Produces()
          public buildValue() {
            return new ComputedValue(42);
          }
        }
      `
      );

      expect(() =>
        generateContainer({
          rootDir: ws.rootDir,
          typeResolution: 'syntactic'
        })
      ).toThrowError(CdiDeploymentError);

      const standardWs = createWorkspace();
      standardWs.writeFile(
        'src/plain.ts',
        `
        import { Singleton } from '@sateen/cdi';

        @Singleton()
        export class PlainBean {}
      `
      );

      const syntacticCompiler = createIncrementalCompiler({
        rootDir: standardWs.rootDir,
        typeResolution: 'syntactic'
      });
      expect(syntacticCompiler.compile().diagnostics.typeCheckerUsed).toBe(false);

      const eagerCompiler = createIncrementalCompiler({
        rootDir: standardWs.rootDir,
        typeResolution: 'typechecker'
      });
      expect(eagerCompiler.compile().diagnostics.typeCheckerUsed).toBe(true);

      await using deployment = await TestDeployment.create()
        .addClasses(HarnessInferredProducerModule, HarnessTokenConsumer)
        .boot();
      expect(deployment.get(HarnessTokenConsumer).token.value).toBe('from-test-deployment-hybrid');

      expect(() =>
        TestDeployment.create({ typeResolution: 'syntactic' })
          .withTypeResolution('syntactic')
          .addClasses(HarnessInferredProducerModule, HarnessTokenConsumer)
          .validate()
      ).toThrowError(CdiDeploymentError);
    });
  });

  describe('complex wrappers across member injection, disposers, observers, externals, namespaces, and overlays', () => {
    it('resolves aliased arrays, tuples, unions, literals, InjectionPoint, EventEmitter, Instance, Delegate, Disposes, Observes, and CdiExternals', async () => {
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
        'src/rich-contracts.ts',
        `
        import type {
          AsyncProvider,
          CdiExternals,
          Delegate,
          EventEmitter,
          InjectionPoint,
          Instance,
          Named
        } from '@sateen/cdi';

        export namespace BillingNs {
          export interface InvoiceSink {
            record(entry: string): string;
          }
        }

        export type SinkAlias = BillingNs.InvoiceSink;
        export type SinkDelegateAlias = Delegate<SinkAlias>;
        export type SinkCollectionAlias = readonly Named<SinkAlias, 'audit'>[];
        export type SinkArrayAlias = Array<SinkAlias>;
        export type SinkInstanceAlias = Instance<Named<SinkAlias, 'audit'>>;
        export type OptionalSinkAlias = SinkAlias | undefined;
        export type OptionalAsyncSinkAlias = AsyncProvider<SinkAlias | undefined>;
        export type MetaPointAlias = (InjectionPoint);
        export type AuditPacket = readonly [string, number] | 'idle' | true | 42n | symbol;
        export type AuditEmitterAlias = EventEmitter<Named<AuditPacket, 'auditEvt'>>;
        export type DefaultedGenericAlias<Target = SinkAlias> = Target;

        export interface ExternalRuntimeConfig {
          readonly apiTag: Named<string, 'extTag'>;
        }

        export interface RichExternals extends CdiExternals {
          readonly apiTag: ExternalRuntimeConfig['apiTag'];
        }
      `
      );

      ws.writeFile(
        'src/rich-beans.ts',
        `
        import {
          Decorator,
          Disposes,
          Named,
          Observes,
          Primary,
          Produces,
          Singleton,
          inject
        } from '@sateen/cdi';
        import type {
          AuditEmitterAlias,
          AuditPacket,
          BillingNs,
          DefaultedGenericAlias,
          MetaPointAlias,
          OptionalAsyncSinkAlias,
          OptionalSinkAlias,
          SinkAlias,
          SinkArrayAlias,
          SinkCollectionAlias,
          SinkDelegateAlias,
          SinkInstanceAlias
        } from './rich-contracts';

        @Singleton()
        @Primary()
        @Named('audit')
        export class PrimaryAuditSink implements BillingNs.InvoiceSink {
          public readonly events: AuditPacket[] = [];

          public record(entry: string): string {
            return \`sink:\${entry}\`;
          }

          @Observes()
          public onAudit(
            packet: Named<AuditPacket, 'auditEvt'>,
            extraTag: Named<string, 'extTag'>
          ): void {
            void extraTag;
            this.events.push(packet);
          }
        }

        @Decorator()
        export class PrefixSinkDecorator implements BillingNs.InvoiceSink {
          public constructor(private readonly delegate: SinkDelegateAlias) {}

          public record(entry: string): string {
            return \`dec:\${this.delegate.record(entry)}\`;
          }
        }

        export class ManagedHandle {
          public closed = false;
        }

        @Singleton()
        export class RichProducerHost {
          @Produces()
          public createHandle(ip?: MetaPointAlias) {
            void ip;
            return new ManagedHandle();
          }

          @Disposes()
          public closeHandle(
            handle: ReturnType<RichProducerHost['createHandle']>,
            tag: Named<string, 'extTag'>
          ): void {
            void tag;
            handle.closed = true;
          }

          @Produces()
          @Named('boolFlag')
          public produceBool() {
            return true;
          }

          @Produces()
          @Named('bigCounter')
          public produceBigInt() {
            return 10n;
          }

          @Produces()
          @Named('symToken')
          public produceSymbol(): symbol {
            return Symbol.for('sateen-rich');
          }

          @Produces()
          @Named('strList')
          public produceStrings() {
            return { tags: ['a', 'b'] };
          }

          @Produces()
          @Named('callbackFn')
          public produceCallback(): (input: number) => string {
            return n => String(n);
          }
        }

        @Singleton()
        export class RichConsumer {
          public readonly sinkViaMember = inject<DefaultedGenericAlias>();
          public readonly syncFnProvider: () => SinkAlias;
          public readonly collection: SinkCollectionAlias;
          public readonly arrayView: SinkArrayAlias;
          public readonly dynInstance: SinkInstanceAlias;
          public readonly optSink: OptionalSinkAlias;
          public readonly optAsyncSink: OptionalAsyncSinkAlias;
          public readonly emitter: AuditEmitterAlias;
          public readonly handle: ManagedHandle;
          public readonly extTag: Named<string, 'extTag'>;
          public readonly flag: Named<boolean, 'boolFlag'>;
          public readonly big: Named<bigint, 'bigCounter'>;
          public readonly sym: Named<symbol, 'symToken'>;
          public readonly list: Named<{ readonly tags: string[] }, 'strList'>;
          public readonly cb: Named<(input: number) => string, 'callbackFn'>;

          public constructor(
            syncFnProvider: () => SinkAlias,
            collection: SinkCollectionAlias,
            arrayView: SinkArrayAlias,
            dynInstance: SinkInstanceAlias,
            optSink: OptionalSinkAlias,
            optAsyncSink: OptionalAsyncSinkAlias,
            emitter: AuditEmitterAlias,
            handle: ManagedHandle,
            extTag: Named<string, 'extTag'>,
            flag: Named<boolean, 'boolFlag'>,
            big: Named<bigint, 'bigCounter'>,
            sym: Named<symbol, 'symToken'>,
            list: Named<{ readonly tags: string[] }, 'strList'>,
            cb: Named<(input: number) => string, 'callbackFn'>
          ) {
            this.syncFnProvider = syncFnProvider;
            this.collection = collection;
            this.arrayView = arrayView;
            this.dynInstance = dynInstance;
            this.optSink = optSink;
            this.optAsyncSink = optAsyncSink;
            this.emitter = emitter;
            this.handle = handle;
            this.extTag = extTag;
            this.flag = flag;
            this.big = big;
            this.sym = sym;
            this.list = list;
            this.cb = cb;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer(externals: { readonly apiTag: string }): {
          readonly richConsumer: {
            readonly sinkViaMember: { record(entry: string): string };
            readonly syncFnProvider: () => { record(entry: string): string };
            readonly collection: readonly { record(entry: string): string }[];
            readonly arrayView: readonly { record(entry: string): string }[];
            readonly dynInstance: { get(): { record(entry: string): string } };
            readonly emitter: { fire(event: readonly [string, number]): void };
            readonly handle: { closed: boolean };
            readonly extTag: string;
            readonly flag: boolean;
            readonly big: bigint;
            readonly list: { readonly tags: string[] };
            readonly cb: (n: number) => string;
          };
          readonly primaryAuditSink: { readonly events: unknown[] };
          dispose(): Promise<void>;
        };
      }>();

      ws.assertTypechecksCleanly();

      const app = mod.createAppContainer({ apiTag: 'prod-tag' });
      expect(app.richConsumer.sinkViaMember.record('m')).toBe('dec:sink:m');
      expect(app.richConsumer.syncFnProvider().record('fn')).toBe('dec:sink:fn');
      expect(app.richConsumer.collection).toHaveLength(1);
      expect(app.richConsumer.arrayView).toHaveLength(1);
      expect(app.richConsumer.dynInstance.get().record('i')).toBe('dec:sink:i');
      expect(app.richConsumer.extTag).toBe('prod-tag');
      expect(app.richConsumer.flag).toBe(true);
      expect(app.richConsumer.big).toBe(10n);
      expect(app.richConsumer.list).toEqual({ tags: ['a', 'b'] });
      expect(app.richConsumer.cb(7)).toBe('7');

      app.richConsumer.emitter.fire(['evt', 1]);
      expect(app.primaryAuditSink.events).toEqual([['evt', 1]]);

      const handleRef = app.richConsumer.handle;
      expect(handleRef.closed).toBe(false);
      await app.dispose();
      expect(handleRef.closed).toBe(true);
    });

    it('resolves externals-only, member/disposer-only triggers, nested namespaces, custom/missing tsconfig, barrel aliases, and symbol collisions', async () => {
      // 1. Externals-only hybrid trigger (notsconfig on disk + rich CdiExternals structural shapes)
      const extOnlyWs = createWorkspace();
      extOnlyWs.writeFile(
        'src/externals-only.ts',
        `
        import { type CdiExternals, Singleton } from '@sateen/cdi';

        export interface PlainTag {
          readonly id: string;
        }

        export interface GenericBox<ItemType> {
          readonly value: ItemType;
        }

        export type ComplexEnvBundle = {
          readonly plainRef: PlainTag;
          readonly genericRef: GenericBox<string>;
          readonly roArr: readonly string[];
          readonly mutArr: number[];
          readonly roTuple: readonly [string, number];
          readonly mutTuple: [boolean, string];
          readonly modeUnion: 'dev' | 'prod';
          readonly strictLit: 'strict';
        };

        export interface RichExternals extends CdiExternals {
          readonly plainRef: ComplexEnvBundle['plainRef'];
          readonly genericRef: ComplexEnvBundle['genericRef'];
          readonly roArr: ComplexEnvBundle['roArr'];
          readonly mutArr: ComplexEnvBundle['mutArr'];
          readonly roTuple: ComplexEnvBundle['roTuple'];
          readonly mutTuple: ComplexEnvBundle['mutTuple'];
          readonly modeUnion: ComplexEnvBundle['modeUnion'];
          readonly strictLit: ComplexEnvBundle['strictLit'];
        }

        @Singleton()
        export class ExternalsReader {
          public constructor(public readonly plainRef: PlainTag) {}
        }
      `
      );
      const extOnlyRes = extOnlyWs.generate();
      expect(extOnlyRes.code).toContain('resolveExternalsReader');

      // 2. Member-injection-only hybrid trigger
      const memberOnlyWs = createWorkspace();
      memberOnlyWs.writeFile(
        'src/member-only.ts',
        `
        import { Inject, Produces, Singleton } from '@sateen/cdi';

        export type MemberSettings = { readonly host: string; readonly retries: number };
        export type HostOnly = Pick<MemberSettings, 'host'>;

        @Singleton()
        export class MemberOnlyConsumer {
          @Inject()
          public hostCfg!: HostOnly;
        }

        @Singleton()
        export class HostSettingsFactory {
          @Produces()
          @Singleton()
          public buildHost(): { readonly host: string } {
            return { host: 'db.local' };
          }
        }
      `
      );
      expect(memberOnlyWs.generate().code).toContain('resolveMemberOnlyConsumer');

      // 3. Disposer-only hybrid trigger
      const disposerOnlyWs = createWorkspace();
      disposerOnlyWs.writeFile(
        'src/disposer-only.ts',
        `
        import { Disposes, Produces, Singleton } from '@sateen/cdi';

        export interface RawSocket {
          closed: boolean;
        }
        export type SocketBundle = { readonly sock: RawSocket };

        @Singleton()
        export class SocketLifecycleModule {
          @Produces()
          @Singleton()
          public openSocket(): RawSocket {
            return { closed: false };
          }

          @Disposes()
          public closeSocket(sock: SocketBundle['sock']): void {
            sock.closed = true;
          }
        }
      `
      );
      const disposerGen = disposerOnlyWs.generate();
      const disposerCombined = (disposerGen.writtenFiles ?? [])
        .map(filePath => fs.readFileSync(filePath, 'utf8'))
        .join('\n');
      expect(disposerCombined).toContain('closeSocket');

      // 4. Custom tsconfigPath, nested namespaces, class indexed access, optional aliases, barrel re-exports, open generic in typechecker mode, and symbol collision avoidance
      const deepWs = createWorkspace();
      deepWs.writeFile(
        'tsconfig.custom.json',
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            baseUrl: '.',
            paths: {
              '@sateen/cdi': ['./nonexistent-cdi.d.ts']
            }
          },
          include: ['src']
        })
      );

      deepWs.writeFile(
        'src/hidden-impl.ts',
        `
        export class CollidingToken {
          public readonly tag = 'from-hidden';
        }
        export function makeCollidingToken(): CollidingToken {
          return new CollidingToken();
        }
      `
      );

      deepWs.writeFile(
        'src/barrel-inner.ts',
        `
        export class BarrelResolvedToken {
          public readonly ok = true;
        }
      `
      );
      deepWs.writeFile('src/barrel.ts', "export { BarrelResolvedToken } from './barrel-inner';\n");

      deepWs.writeFile(
        'src/deep-edge-cases.ts',
        `
        import {
          type AsyncProvider,
          type CdiExternals,
          Disposes,
          Inject,
          Named,
          Observes,
          Produces,
          type Provider,
          Singleton
        } from '@sateen/cdi';
        import { BarrelResolvedToken } from './barrel';
        import { makeCollidingToken } from './hidden-impl';

        const CollidingToken = 'local-shadow-value';
        void CollidingToken;

        export interface UnboundOptionalPort {
          ping(): string;
        }

        export type MaybeUnboundAlias = UnboundOptionalPort | undefined;
        export type OptionalPortBundle = { readonly opt?: UnboundOptionalPort };

        export class ClassConfigHolder {
          public db!: BarrelResolvedToken;
        }

        export namespace Billing.V2 {
          export type TaxCode = {
            readonly region: string;
            readonly tags: readonly string[];
            readonly list: number[];
          };
          export type RegionOnly = Pick<TaxCode, 'region' | 'tags' | 'list'>;

          export interface NsExternals extends CdiExternals {
            readonly nsRegion: Named<string, 'nsRegion'>;
          }

          @Singleton()
          export class ScopedTaxCalculator {
            public readonly region = 'US';
          }
        }

        export type QualifiedNsCalc = Billing.V2.ScopedTaxCalculator;
        export type TriFormatAlias = ('json' | 'xml' | undefined);
        export type FixedPortAlias = (8080 | 9090);

        @Singleton()
        export class OpenBox<ValueType> {
          public readonly items: ValueType[] = [];
          public constructor(public readonly fallback?: { readonly v: ValueType }['v']) {}
        }

        @Singleton()
        export class MixedSemanticModule {
          @Inject()
          public plainCalc!: Billing.V2.ScopedTaxCalculator;

          @Inject()
          public aliasedCalc!: QualifiedNsCalc;

          public constructor(
            public readonly directMissing: MaybeUnboundAlias,
            public readonly providerMissing: Provider<MaybeUnboundAlias>,
            public readonly indexedMissing: OptionalPortBundle['opt'],
            public readonly indexedProviderMissing: Provider<OptionalPortBundle['opt']>,
            public readonly openStringBox: OpenBox<UnboundOptionalPort>
          ) {}

          @Produces()
          @Singleton()
          public buildBarrel(): BarrelResolvedToken {
            return new BarrelResolvedToken();
          }

          @Produces()
          @Singleton()
          public async buildAsyncAlias(): Promise<Billing.V2.RegionOnly> {
            return { region: 'EU', tags: ['vat'], list: [1] };
          }

          @Produces()
          @Singleton()
          public buildColliding() {
            return makeCollidingToken();
          }

          @Produces()
          @Singleton()
          @Named('triUnion')
          public buildTriUnion(): TriFormatAlias {
            return 'json';
          }

          @Produces()
          @Singleton()
          @Named('fixedPort')
          public buildFixedPort(): FixedPortAlias {
            return 8080;
          }

          @Produces()
          @Singleton()
          public buildEpochDate() {
            return new Date(0);
          }

          @Produces()
          @Singleton()
          @Named('intersected')
          public buildIntersected(): { readonly a: string } & { readonly b: number } {
            return { a: 'ok', b: 42 };
          }

          @Disposes()
          public disposePlain(tok: BarrelResolvedToken): void {
            void tok;
          }

          @Observes()
          public onPlainDate(evt: Date): void {
            void evt;
          }
        }

        @Singleton()
        export class EdgeCaseVerifier {
          public constructor(
            public readonly fromClassProp: ClassConfigHolder['db'],
            public readonly regionObj: AsyncProvider<{
              readonly list: number[];
              readonly region: string;
              readonly tags: readonly string[];
            }>,
            public readonly epoch: Date,
            public readonly port: Named<8080 | 9090, 'fixedPort'>,
            public readonly format: Named<'json' | 'xml' | undefined, 'triUnion'>,
            public readonly merged: Named<{ readonly a: string; readonly b: number }, 'intersected'>
          ) {}
        }
      `
      );

      const { mod: deepMod } = await deepWs.generateAndImport<{
        bootstrapAppContainer(externals: { readonly nsRegion: string }): Promise<{
          readonly mixedSemanticModule: {
            readonly directMissing: { ping(): string } | undefined;
            readonly providerMissing: () => { ping(): string } | undefined;
            readonly indexedMissing: { ping(): string } | undefined;
            readonly indexedProviderMissing: () => { ping(): string } | undefined;
            readonly aliasedCalc: { readonly region: string };
          };
          readonly edgeCaseVerifier: {
            readonly regionObj: () => Promise<{
              readonly list: number[];
              readonly region: string;
              readonly tags: readonly string[];
            }>;
            readonly epoch: Date;
            readonly port: 8080 | 9090;
            readonly format: 'json' | 'xml' | undefined;
            readonly merged: { readonly a: string; readonly b: number };
          };
          dispose(): Promise<void>;
        }>;
      }>({
        tsconfig: 'tsconfig.custom.json',
        typeResolution: 'hybrid'
      });

      const deepApp = await deepMod.bootstrapAppContainer({ nsRegion: 'NA' });
      expect(deepApp.mixedSemanticModule.directMissing).toBeUndefined();
      expect(deepApp.mixedSemanticModule.providerMissing()).toBeUndefined();
      expect(deepApp.mixedSemanticModule.indexedMissing).toBeUndefined();
      expect(deepApp.mixedSemanticModule.indexedProviderMissing()).toBeUndefined();
      expect(deepApp.mixedSemanticModule.aliasedCalc.region).toBe('US');
      expect(await deepApp.edgeCaseVerifier.regionObj()).toEqual({ region: 'EU', tags: ['vat'], list: [1] });
      expect(deepApp.edgeCaseVerifier.epoch.getTime()).toBe(0);
      expect(deepApp.edgeCaseVerifier.port).toBe(8080);
      expect(deepApp.edgeCaseVerifier.format).toBe('json');
      expect(deepApp.edgeCaseVerifier.merged).toEqual({ a: 'ok', b: 42 });
      await deepApp.dispose();
    });
  });
});
