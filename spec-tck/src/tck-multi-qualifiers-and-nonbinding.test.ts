/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  ANY_QUALIFIER,
  Any,
  CDI_CONTRACT_METADATA,
  DEFAULT_QUALIFIER,
  Default,
  Dependent,
  defineContract,
  definePluginContract,
  defineQualifier,
  formatQualifierRecord,
  getBeanMetadata,
  type Instance,
  Named,
  normalizeQualifierSet,
  Produces,
  parseCanonicalQualifierRecord,
  Qualifier,
  qualifierSetMatches,
  Singleton
} from '@sateen/cdi';
import { CdiBuilder, dep } from '@sateen/cdi/builder';
import {
  deserializeParsedSourceFile,
  generateSpiManifest,
  serializeParsedSourceFile,
  TsAstSourceParser
} from '@sateen/cdi/codegen';
import { CDI_DIAGNOSTIC_CODES, SateenLanguageServiceEngine } from '@sateen/cdi/ts-plugin';
import { TestDeployment } from '@sateen/test-harness';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

const CONTAINER_ENTRY_PATH = path.resolve(import.meta.dirname, '../../packages/cdi/src/index.ts');
const HARNESS_ENTRY_PATH = path.resolve(import.meta.dirname, '../../packages/test-harness/src/index.ts');

function createEditorService(rootDir: string, entryFiles: readonly string[]): ts.LanguageService {
  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
    baseUrl: rootDir,
    paths: {
      '@sateen/cdi': [CONTAINER_ENTRY_PATH],
      '@sateen/test-harness': [HARNESS_ENTRY_PATH]
    }
  };
  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => entryFiles.map(rel => path.join(rootDir, rel)),
    getScriptVersion: () => '1',
    getScriptSnapshot: fileName => {
      if (!fs.existsSync(fileName)) {
        return undefined;
      }
      return ts.ScriptSnapshot.fromString(fs.readFileSync(fileName, 'utf8'));
    },
    getCurrentDirectory: () => rootDir,
    getCompilationSettings: () => compilerOptions,
    getDefaultLibFileName: options => ts.getDefaultLibFilePath(options),
    fileExists: filePath => fs.existsSync(filePath),
    readFile: filePath => (fs.existsSync(filePath) ? fs.readFileSync(fileNameToPath(filePath), 'utf8') : undefined),
    readDirectory: ts.sys.readDirectory
  };
  const baseService = ts.createLanguageService(host, ts.createDocumentRegistry());
  const engine = new SateenLanguageServiceEngine(ts, rootDir, {});
  return engine.decorateLanguageService(baseService);
}

function fileNameToPath(filePath: string): string {
  return filePath;
}

describe('JSR-365 Composable Multi-Qualifiers, @Default / @Any Built-ins, and @Nonbinding Attributes', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-multi-qual-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('runtime qualifier set normalization, superset matching, and decorator stacking metadata', () => {
    it('normalizes stacked qualifiers deterministically regardless of decorator order and evaluates superset, @Default, and @Any rules', () => {
      const normalized = normalizeQualifierSet([
        'checkout',
        { speed: 'fast', region: 'eu' },
        'checkout',
        { region: 'eu', speed: 'fast' }
      ]);
      expect(normalized).toEqual(['@{region="eu",speed="fast"}', 'checkout']);

      // Unqualified bean carries @Default implicitly
      expect(qualifierSetMatches([], [])).toBe(true);
      expect(qualifierSetMatches([], [DEFAULT_QUALIFIER])).toBe(true);
      expect(qualifierSetMatches([], [ANY_QUALIFIER])).toBe(true);
      expect(qualifierSetMatches([], ['checkout'])).toBe(false);

      // @Named-only bean retains @Default per JSR-365 §2.3.1
      expect(qualifierSetMatches(['checkout'], [])).toBe(true);
      expect(qualifierSetMatches(['checkout'], [DEFAULT_QUALIFIER])).toBe(true);
      expect(qualifierSetMatches(['checkout'], ['checkout'])).toBe(true);

      // Custom structured @Qualifier bean loses @Default unless explicitDefault is true
      expect(qualifierSetMatches(['@{region="eu"}'], [])).toBe(false);
      expect(qualifierSetMatches(['@{region="eu"}'], [DEFAULT_QUALIFIER])).toBe(false);
      expect(qualifierSetMatches(['@{region="eu"}'], [], true)).toBe(true);
      expect(qualifierSetMatches(['@{region="eu"}'], [DEFAULT_QUALIFIER], true)).toBe(true);
      expect(qualifierSetMatches(['@{region="eu"}'], [ANY_QUALIFIER])).toBe(true);

      // Superset matching for stacked qualifiers
      const threeQualifiers = normalizeQualifierSet(['checkout', { region: 'eu' }, { speed: 'fast' }]);
      const twoQualifiers = normalizeQualifierSet(['checkout', { region: 'eu' }]);
      expect(qualifierSetMatches(threeQualifiers, twoQualifiers)).toBe(true);
      expect(qualifierSetMatches(twoQualifiers, threeQualifiers)).toBe(false);

      // Canonical structured qualifier record parsing (plain strings, empty all-nonbinding, escaped quotes)
      expect(parseCanonicalQualifierRecord('checkout')).toBeUndefined();
      expect(parseCanonicalQualifierRecord('@{}')).toEqual({});
      const escapedCanonical = formatQualifierRecord({ label: 'a"b\\c', count: 2, ok: true });
      expect(parseCanonicalQualifierRecord(escapedCanonical)).toEqual({ label: 'a"b\\c', count: 2, ok: true });
      expect(qualifierSetMatches(['@{}'], ['@{}'], false, ['maxRetries'])).toBe(true);
      expect(qualifierSetMatches(['@{}'], ['@{maxRetries=10}'], false, ['maxRetries'])).toBe(true);
      expect(qualifierSetMatches(['@{}'], ['other'], false, ['maxRetries'])).toBe(false);

      const RegionQual = defineQualifier<{ readonly region: 'eu' | 'us' }>();
      const SpeedQual = defineQualifier<{ readonly speed: 'fast' | 'batch' }>({
        defaults: { speed: 'fast' }
      });
      const NonbindingTag = defineQualifier<{ readonly lane: string; readonly traceTag: string }>({
        nonbinding: ['traceTag']
      });

      @Singleton()
      @Named('checkout')
      @RegionQual({ region: 'eu' })
      @SpeedQual()
      @Default()
      @Any()
      class StackedEuFastGateway {
        @Produces()
        @Named('receipt')
        @Qualifier({ channel: 'email' })
        @NonbindingTag({ lane: 'prio', traceTag: 'v1' })
        @Default()
        public createFormatter(): string {
          return 'fmt';
        }
      }

      const meta = getBeanMetadata(StackedEuFastGateway);
      expect(meta?.qualifiers).toEqual(['@{region="eu"}', '@{speed="fast"}', 'checkout']);
      expect(meta?.explicitDefault).toBe(true);
      expect(meta?.producerMembers[0]?.qualifiers).toEqual(['@{channel="email"}', '@{lane="prio"}', 'receipt']);
      expect(meta?.producerMembers[0]?.explicitDefault).toBe(true);
      expect(meta?.producerMembers[0]?.nonbindingKeys).toEqual(['traceTag']);

      const MultiContract = defineContract<{ readonly id: string }>('PaymentGateway', {
        qualifier: ['checkout', { region: 'eu' }]
      });
      expect(MultiContract[CDI_CONTRACT_METADATA]).toEqual({
        contractName: 'PaymentGateway',
        qualifier: '@{region="eu"}&checkout',
        qualifiers: ['@{region="eu"}', 'checkout']
      });
    });
  });

  describe('composable multi-qualifiers across classes, @Produces, @Disposes, @Specializes, collections, maps, Instance<T>, events, CdiBuilder, and TestDeployment', () => {
    it('resolves superset multi-qualifier candidates across nested, tuple, and intersection consumer brands while enforcing ambiguity and duplicate checks', async () => {
      const ws = createWorkspace();
      const modulePath = ws.writeFile(
        'src/multi-qualifiers.ts',
        `
        import {
          Alternative,
          Any,
          type Any as AnyBrand,
          Default,
          type Default as DefaultBrand,
          Dependent,
          Disposes,
          type EventEmitter,
          Inject,
          type InjectionPoint,
          type Instance,
          MapKey,
          Named,
          type Named as NamedBrand,
          Observes,
          Primary,
          Priority,
          Produces,
          type Qualified,
          Qualifier,
          Singleton,
          Specializes,
          defineContract,
          defineQualifier,
          inject
        } from '@sateen/cdi';

        export type RegionSpec = { readonly region: 'eu' | 'us' };
        export type LaneSpec = { readonly speed: 'fast' | 'batch' };
        export type EuSpec = { readonly region: 'eu' };
        export type FastSpec = { readonly speed: 'fast' };
        export type EuFastIntersectionAlias = EuSpec & FastSpec;
        export type CheckoutNameAlias = 'checkout';
        export type RealtimeEuTuple = readonly ['realtime', (EuSpec)];
        export type AllGatewaysAlias = AnyBrand<PaymentGateway>;
        export type DefaultGatewayAlias = DefaultBrand<PaymentGateway>;

        export const Region = defineQualifier<RegionSpec>();
        export const Lane = defineQualifier<LaneSpec>({ defaults: { speed: 'fast' } });

        export interface PaymentGateway {
          readonly id: string;
        }

        export const PaymentGatewayContract = defineContract<PaymentGateway>('PaymentGateway');
        export const EuCheckoutGatewayContract = defineContract<PaymentGateway>('PaymentGateway', {
          qualifier: ['checkout', { region: 'eu' }]
        });

        export type PaymentAuditEvent = {
          readonly txId: string;
        };

        export const disposedHandles: string[] = [];

        @Singleton()
        @Named('checkout')
        @Region({ region: 'eu' })
        @Lane({ speed: 'fast' })
        @MapKey('eu-fast-checkout')
        export class EuFastCheckoutGateway implements PaymentGateway {
          public readonly id = 'eu-fast-checkout';
        }

        @Singleton()
        @Named('checkout')
        @Region({ region: 'eu' })
        @Lane({ speed: 'batch' })
        @MapKey('eu-batch-checkout')
        export class EuBatchCheckoutGateway implements PaymentGateway {
          public readonly id = 'eu-batch-checkout';
        }

        @Singleton()
        @Region({ region: 'us' })
        @Default()
        @MapKey('us-explicit-default')
        export class UsExplicitDefaultGateway implements PaymentGateway {
          public readonly id = 'us-explicit-default';
        }

        @Singleton()
        @Named('legacy-base')
        @Qualifier({ tier: 'gold' })
        export class BaseSpecializedReport {
          public label(): string {
            return 'base-gold';
          }
        }

        @Specializes()
        export class CustomSpecializedReport extends BaseSpecializedReport {
          public override label(): string {
            return 'specialized-gold';
          }
        }

        export interface PooledSocket {
          readonly tag: string;
          readonly seenQualifiers?: readonly string[];
        }

        @Singleton()
        export class SocketProducerModule {
          @Produces()
          @Dependent()
          @Named('realtime')
          @Region({ region: 'eu' })
          public openEuRealtimeSocket(ip: InjectionPoint): PooledSocket {
            return {
              tag: \`eu-rt:\${ip.beanClassName}.\${ip.memberName}\`,
              seenQualifiers: ip.qualifiers
            };
          }

          @Produces()
          @Singleton()
          @Default()
          @Qualifier({ channel: 'fallback-wire' })
          public createDefaultWireLabel(): string {
            return 'default-wire';
          }

          @Disposes()
          public closeEuRealtimeSocket(
            socket: Qualified<PooledSocket, RealtimeEuTuple>
          ): void {
            disposedHandles.push(socket.tag);
          }
        }

        @Singleton()
        @Any()
        export class PaymentAuditObserver {
          public readonly log: string[] = [];

          @Observes()
          @Priority(30)
          public onEuCheckout(
            ev: Qualified<NamedBrand<PaymentAuditEvent, CheckoutNameAlias>, EuSpec>
          ): void {
            this.log.push(\`exact:\${ev.txId}\`);
          }

          @Observes()
          @Priority(20)
          public onAnyCheckout(ev: NamedBrand<PaymentAuditEvent, 'checkout'>): void {
            this.log.push(\`subset-named:\${ev.txId}\`);
          }

          @Observes()
          @Priority(10)
          public onAnyRegionEu(ev: Qualified<PaymentAuditEvent, { readonly region: 'eu' }>): void {
            this.log.push(\`subset-region:\${ev.txId}\`);
          }

          @Observes()
          @Priority(1)
          public onAnyPayment(ev: AnyBrand<PaymentAuditEvent>): void {
            this.log.push(\`any:\${ev.txId}\`);
          }
        }

        @Singleton()
        export class CheckoutOrchestrator {
          @Inject()
          public readonly intersectionFastEu!: Qualified<PaymentGateway, readonly [('checkout'), (EuSpec & FastSpec)]>;

          @Inject()
          public readonly intersectionAliasEuFast!: Qualified<
            PaymentGateway,
            readonly ['checkout', EuFastIntersectionAlias]
          >;

          @Inject()
          public readonly inlineSyntacticEuFast!: Qualified<
            PaymentGateway,
            readonly ['checkout', ({ readonly region: 'eu' } & { readonly speed: 'fast' })]
          >;

          public readonly tupleStringAndRecord = inject<
            Qualified<PaymentGateway, ['checkout', { readonly region: 'eu' }, { readonly speed: 'batch' }]>
          >();

          public constructor(
            public readonly nestedEuFast: Qualified<
              NamedBrand<PaymentGateway, CheckoutNameAlias>,
              [{ readonly region: 'eu' }, { readonly speed: 'fast' }]
            >,
            public readonly tupleEuGateways: readonly Qualified<
              PaymentGateway,
              ['checkout', { readonly region: 'eu' }]
            >[],
            public readonly euFastMap: ReadonlyMap<
              string,
              Qualified<PaymentGateway, [{ readonly region: 'eu' }, { readonly speed: 'fast' }]>
            >,
            public readonly defaultGateway: PaymentGateway,
            public readonly explicitDefaultBrand: DefaultGatewayAlias,
            public readonly defaultWireLabel: string,
            public readonly defaultGatewaysOnly: readonly PaymentGateway[],
            public readonly allGatewaysViaAny: readonly AllGatewaysAlias[],
            public readonly anyInstance: Instance<AnyBrand<PaymentGateway>>,
            public readonly defaultInstance: Instance<PaymentGateway>,
            public readonly explicitDefaultInstance: Instance<DefaultBrand<PaymentGateway>>,
            public readonly report: Qualified<NamedBrand<BaseSpecializedReport, 'legacy-base'>, { readonly tier: 'gold' }>,
            public readonly socket: Qualified<NamedBrand<PooledSocket, 'realtime'>, { readonly region: 'eu' }>,
            public readonly euCheckoutEmitter: EventEmitter<
              Qualified<NamedBrand<PaymentAuditEvent, 'checkout'>, { readonly region: 'eu' }>
            >
          ) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          checkoutOrchestrator: {
            nestedEuFast: { id: string };
            intersectionFastEu: { id: string };
            intersectionAliasEuFast: { id: string };
            tupleStringAndRecord: { id: string };
            tupleEuGateways: readonly { id: string }[];
            euFastMap: ReadonlyMap<string, { id: string }>;
            defaultGateway: { id: string };
            explicitDefaultBrand: { id: string };
            defaultGatewaysOnly: readonly { id: string }[];
            allGatewaysViaAny: readonly { id: string }[];
            anyInstance: Instance<{ id: string }>;
            defaultInstance: Instance<{ id: string }>;
            explicitDefaultInstance: Instance<{ id: string }>;
            report: { label(): string };
            socket: { tag: string; seenQualifiers?: readonly string[] };
            euCheckoutEmitter: { fire(ev: { txId: string }): void };
          };
          paymentAuditObserver: { log: string[] };
          dispose(): Promise<void>;
        };
      }>();

      ws.assertTypechecksCleanly();

      const container = mod.createAppContainer();
      const orch = container.checkoutOrchestrator;

      expect(orch.nestedEuFast.id).toBe('eu-fast-checkout');
      expect(orch.intersectionFastEu.id).toBe('eu-fast-checkout');
      expect(orch.intersectionAliasEuFast.id).toBe('eu-fast-checkout');
      expect(orch.tupleStringAndRecord.id).toBe('eu-batch-checkout');
      expect(orch.tupleEuGateways.map(g => g.id)).toEqual(['eu-batch-checkout', 'eu-fast-checkout']);
      expect([...orch.euFastMap.keys()]).toEqual(['eu-fast-checkout']);

      // @Default semantics: custom @Region beans lose @Default unless @Default() is stacked
      expect(orch.defaultGateway.id).toBe('us-explicit-default');
      expect(orch.explicitDefaultBrand.id).toBe('us-explicit-default');
      expect(orch.defaultGatewaysOnly.map(g => g.id)).toEqual(['us-explicit-default']);

      // Any<PaymentGateway> collects all active beans across both qualified and default sets
      expect(orch.allGatewaysViaAny.map(g => g.id)).toEqual([
        'eu-batch-checkout',
        'eu-fast-checkout',
        'us-explicit-default'
      ]);
      expect(orch.anyInstance.toArray().map(g => g.id)).toEqual([
        'eu-batch-checkout',
        'eu-fast-checkout',
        'us-explicit-default'
      ]);
      expect(orch.defaultInstance.toArray().map(g => g.id)).toEqual(['us-explicit-default']);

      // Chained and variadic Instance.select(...) with multi-qualifiers
      expect(orch.defaultInstance.select('checkout').select({ region: 'eu' }).isAmbiguous()).toBe(true);
      expect(orch.defaultInstance.select('checkout').select({ region: 'eu' }).select({ speed: 'fast' }).get().id).toBe(
        'eu-fast-checkout'
      );
      expect(orch.anyInstance.select('checkout', { region: 'eu' }, { speed: 'batch' }).get().id).toBe(
        'eu-batch-checkout'
      );
      expect(orch.explicitDefaultInstance.select({ region: 'us' }).get().id).toBe('us-explicit-default');
      expect(orch.explicitDefaultInstance.select({ region: 'eu' }).isUnsatisfied()).toBe(true);

      // @Specializes inherits multi-qualifiers & @Produces/@Disposes tracks multi-qualifiers on InjectionPoint
      expect(orch.report.label()).toBe('specialized-gold');
      expect(orch.socket.tag).toBe('eu-rt:CheckoutOrchestrator.socket');
      expect(orch.socket.seenQualifiers).toEqual(['@{region="eu"}', 'realtime']);

      // Polymorphic subset event dispatch for multi-qualified EventEmitter
      orch.euCheckoutEmitter.fire({ txId: 'TX-9' });
      expect(container.paymentAuditObserver.log).toEqual([
        'exact:TX-9',
        'subset-named:TX-9',
        'subset-region:TX-9',
        'any:TX-9'
      ]);

      const liveMod = (await import(modulePath)) as {
        disposedHandles: string[];
        PaymentGatewayContract: ReturnType<typeof defineContract<{ id: string }>>;
        EuFastCheckoutGateway: new () => { id: string };
        EuBatchCheckoutGateway: new () => { id: string };
        UsExplicitDefaultGateway: new () => { id: string };
        BaseSpecializedReport: new () => { label(): string };
        CustomSpecializedReport: new () => { label(): string };
        SocketProducerModule: new () => object;
        PaymentAuditObserver: new () => { log: string[] };
        CheckoutOrchestrator: new (
          ...args: never[]
        ) => {
          nestedEuFast: { id: string };
          intersectionFastEu: { id: string };
          defaultGateway: { id: string };
          allGatewaysViaAny: readonly { id: string }[];
          euCheckoutEmitter: { fire(ev: { txId: string }): void };
        };
      };

      await container.dispose();
      expect(liveMod.disposedHandles).toEqual(['eu-rt:CheckoutOrchestrator.socket']);

      // TestDeployment in-memory execution parity + multi-qualifier deployment.get(...)
      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: modulePath
      })
        .addClasses(
          liveMod.EuFastCheckoutGateway,
          liveMod.EuBatchCheckoutGateway,
          liveMod.UsExplicitDefaultGateway,
          liveMod.BaseSpecializedReport,
          liveMod.CustomSpecializedReport,
          liveMod.SocketProducerModule,
          liveMod.PaymentAuditObserver,
          liveMod.CheckoutOrchestrator
        )
        .boot();

      const shrinkOrch = deployment.get(liveMod.CheckoutOrchestrator);
      expect(shrinkOrch.nestedEuFast.id).toBe('eu-fast-checkout');
      expect(shrinkOrch.intersectionFastEu.id).toBe('eu-fast-checkout');
      expect(shrinkOrch.defaultGateway.id).toBe('us-explicit-default');
      expect(shrinkOrch.allGatewaysViaAny).toHaveLength(3);
      expect(deployment.get(liveMod.PaymentGatewayContract, ['checkout', { region: 'eu' }, { speed: 'fast' }]).id).toBe(
        'eu-fast-checkout'
      );
      expect(deployment.getAllByName<{ id: string }>('PaymentGateway', ['checkout', { region: 'eu' }])).toHaveLength(2);

      // Zero-codegen CdiBuilder multi-qualifier parity
      interface ZeroPort {
        readonly name: string;
      }
      const ZeroPortToken = defineContract<ZeroPort>('ZeroPort');
      const ZeroEuContract = defineContract<ZeroPort>('ZeroPort', {
        qualifier: ['checkout', { region: 'eu' }]
      });
      const ZeroNonbinding = defineQualifier<{ readonly channel: string; readonly hint?: string }>({
        nonbinding: ['hint']
      });

      @Singleton()
      class ZeroEuCheckout implements ZeroPort {
        public readonly name = 'zero-eu-checkout';
      }

      @Singleton()
      @Default()
      @ZeroNonbinding({ channel: 'main', hint: 'class-default' })
      class ZeroDefault implements ZeroPort {
        public readonly name = 'zero-default';
      }

      @Default()
      @ZeroNonbinding({ channel: 'plugin', hint: 'plugin-default' })
      class ZeroDynamicPlugin implements ZeroPort {
        public readonly name = 'zero-dynamic-plugin';
      }

      const SelectedEuToken = defineContract<string>('SelectedEu');
      const AllEuToken = defineContract<readonly ZeroPort[]>('AllEu');
      const AllDefaultToken = defineContract<readonly ZeroPort[]>('AllDefault');
      const ZeroPluginContract = definePluginContract<ZeroPort>('ZeroPort');

      await using built = await CdiBuilder.create()
        .bind(ZeroEuContract, ZeroEuCheckout)
        .bind(ZeroPortToken, ZeroDefault)
        .bindFactory(SelectedEuToken, [dep.qualified(ZeroPortToken, ['checkout', { region: 'eu' }])], port => port.name)
        .bindFactory(AllEuToken, [dep.all(ZeroEuContract)], ports => ports)
        .bindFactory(AllDefaultToken, [dep.all(ZeroPortToken)], ports => ports)
        .boot();

      await built.scope.registerPlugin(ZeroPluginContract, { useClass: ZeroDynamicPlugin });

      expect(built.get(ZeroPortToken, { qualifier: { channel: 'main', hint: 'override' } }).name).toBe('zero-default');
      expect(built.get(SelectedEuToken)).toBe('zero-eu-checkout');
      expect(built.get(AllEuToken).map(p => p.name)).toEqual(['zero-eu-checkout']);
      expect(built.get(AllDefaultToken).map(p => p.name)).toEqual(['zero-default', 'zero-dynamic-plugin']);
      expect(built.select(ZeroEuContract).get().name).toBe('zero-eu-checkout');
      expect(built.select(ZeroPortToken, { channel: 'plugin', hint: 'runtime' }).get().name).toBe(
        'zero-dynamic-plugin'
      );
      expect(built.getAll(ZeroPortToken, ['checkout', { region: 'eu' }]).map(p => p.name)).toEqual([
        'zero-eu-checkout'
      ]);
    });

    it('detects DUPLICATE_QUALIFIER on identical multi-qualifier sets and AMBIGUOUS_BINDING on partial superset queries unless disambiguated', async () => {
      const dupWs = createWorkspace();
      dupWs.writeFile(
        'src/dup-multi.ts',
        `
        import { Named, Qualifier, Singleton } from '@sateen/cdi';

        export interface Gateway { readonly id: string; }

        @Singleton()
        @Named('checkout')
        @Qualifier({ region: 'eu' })
        export class FirstEuCheckout implements Gateway { public readonly id = '1'; }

        @Singleton()
        @Qualifier({ region: 'eu' })
        @Named('checkout')
        export class SecondEuCheckout implements Gateway { public readonly id = '2'; }
      `
      );
      expect(() => dupWs.generate()).toThrow(/\[DUPLICATE_QUALIFIER\]/);

      const ambigWs = createWorkspace();
      ambigWs.writeFile(
        'src/ambig-superset.ts',
        `
        import { Named, type Qualified, Qualifier, Singleton } from '@sateen/cdi';

        export interface Gateway { readonly id: string; }

        @Singleton()
        @Named('checkout')
        @Qualifier({ region: 'eu' })
        @Qualifier({ speed: 'fast' })
        export class FastEuCheckout implements Gateway { public readonly id = 'fast'; }

        @Singleton()
        @Named('checkout')
        @Qualifier({ region: 'eu' })
        @Qualifier({ speed: 'batch' })
        export class BatchEuCheckout implements Gateway { public readonly id = 'batch'; }

        @Singleton()
        export class PartialSupersetConsumer {
          public constructor(
            public readonly gw: Qualified<Gateway, ['checkout', { readonly region: 'eu' }]>
          ) {}
        }
      `
      );
      expect(() => ambigWs.generate()).toThrow(/\[AMBIGUOUS_BINDING\]/);

      // Disambiguating one superset candidate with @Primary resolves cleanly
      const disambigWs = createWorkspace();
      disambigWs.writeFile(
        'src/disambig-superset.ts',
        `
        import { Named, Primary, type Qualified, Qualifier, Singleton } from '@sateen/cdi';

        export interface Gateway { readonly id: string; }

        @Singleton()
        @Primary()
        @Named('checkout')
        @Qualifier({ region: 'eu' })
        @Qualifier({ speed: 'fast' })
        export class FastPrimaryEuCheckout implements Gateway { public readonly id = 'fast-primary'; }

        @Singleton()
        @Named('checkout')
        @Qualifier({ region: 'eu' })
        @Qualifier({ speed: 'batch' })
        export class BatchEuCheckout implements Gateway { public readonly id = 'batch'; }

        @Singleton()
        export class PartialSupersetConsumer {
          public constructor(
            public readonly gw: Qualified<Gateway, ['checkout', { readonly region: 'eu' }]>
          ) {}
        }
      `
      );
      const { mod } = await disambigWs.generateAndImport<{
        createAppContainer: () => { partialSupersetConsumer: { gw: { id: string } } };
      }>();
      expect(mod.createAppContainer().partialSupersetConsumer.gw.id).toBe('fast-primary');
    });
  });

  describe('@Nonbinding qualifier attributes (defineQualifier nonbinding configuration and @nonbinding property JSDoc)', () => {
    it('ignores nonbinding attributes during candidate matching while preserving raw call-site qualifierAttributes on InjectionPoint across codegen, SPI, TypeChecker fallback, and TestDeployment', async () => {
      // All-nonbinding qualifier factory produces canonical '@{}' without throwing empty-record error
      const RetryPolicy = defineQualifier<{ readonly maxRetries: number }>({
        defaults: { maxRetries: 3 },
        nonbinding: ['maxRetries']
      });

      @Dependent()
      @RetryPolicy({ maxRetries: 5 })
      class RetryProbe {}

      expect(getBeanMetadata(RetryProbe)?.qualifier).toBe('@{}');
      expect(getBeanMetadata(RetryProbe)?.qualifiers).toBeUndefined();
      expect(getBeanMetadata(RetryProbe)?.nonbindingKeys).toEqual(['maxRetries']);

      // SPI package exporting defineQualifier with defaults + nonbinding and multi-qualified bean
      const spiWs = createWorkspace();
      spiWs.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/pool-spi',
          version: '1.0.0',
          exports: { '.': './src/index.ts' }
        })
      );
      spiWs.writeFile(
        'src/index.ts',
        `
        import { Dependent, type InjectionPoint, Named, defineQualifier } from '@sateen/cdi';

        export type HttpPoolSpec = {
          readonly poolName: string;
          /** @nonbinding */
          readonly maxConnections?: number;
          /** @nonbinding */
          readonly timeoutMs?: number;
        };

        export interface ConnectionPool {
          readonly poolName: string;
          readonly maxConnections: number;
          readonly timeoutMs: number;
          readonly owner: string;
        }

        export interface RetryHeaderSpec {
          readonly header: string;
          /** @nonbinding */
          readonly traceSample?: number;
        }

        export const RetryHeader = defineQualifier<RetryHeaderSpec>();
        export const HeaderOnlyNonbinding = defineQualifier<RetryHeaderSpec>({
          nonbinding: ['traceSample']
        });
        export type ZoneOnlySpec = {
          readonly zone: string;
          readonly requestId?: string;
        };
        export const ZoneQual = defineQualifier<ZoneOnlySpec>({
          nonbinding: ['requestId']
        });
        const fallbackPoolDefaults = { maxConnections: 5 };
        export const DynamicDefaultsPool = defineQualifier<HttpPoolSpec>({
          defaults: fallbackPoolDefaults,
          nonbinding: ['timeoutMs']
        });
        export const PlainTier = defineQualifier<{ readonly tier: number }>({ tier: 1 });

        export const HttpPool = defineQualifier<HttpPoolSpec>({
          defaults: { maxConnections: 10, timeoutMs: 1000 },
          nonbinding: ['maxConnections', 'timeoutMs']
        });

        @Dependent()
        @Named('managed')
        @HttpPool({ poolName: 'primary' })
        export class ManagedHttpPool implements ConnectionPool {
          public readonly poolName: string;
          public readonly maxConnections: number;
          public readonly timeoutMs: number;
          public readonly owner: string;

          public constructor(ip: InjectionPoint) {
            const attrs = ip.qualifierAttributes ?? {};
            this.poolName = String(attrs.poolName ?? 'primary');
            this.maxConnections = Number(attrs.maxConnections ?? 10);
            this.timeoutMs = Number(attrs.timeoutMs ?? 1000);
            this.owner = \`\${ip.beanClassName}.\${ip.memberName}\`;
          }
        }
      `
      );

      const spiManifestResult = generateSpiManifest({ rootDir: spiWs.rootDir });
      const exportedQual = spiManifestResult.manifest.qualifierFactories.find(q => q.exportName === 'HttpPool');
      expect(exportedQual?.nonbinding).toEqual(['maxConnections', 'timeoutMs']);
      const exportedZoneQual = spiManifestResult.manifest.qualifierFactories.find(q => q.exportName === 'ZoneQual');
      expect(exportedZoneQual?.nonbinding).toEqual(['requestId']);
      const exportedDynamicDefaults = spiManifestResult.manifest.qualifierFactories.find(
        q => q.exportName === 'DynamicDefaultsPool'
      );
      expect(exportedDynamicDefaults?.defaults).toEqual({});
      const exportedBean = spiManifestResult.manifest.moduleSummary.classes.find(c => c.name === 'ManagedHttpPool');
      expect(exportedBean?.qualifiers).toEqual(['managed']);
      expect(exportedBean?.customClassDecorators.map(d => d.ident)).toEqual(['HttpPool']);

      const appWs = createWorkspace();
      const depDir = path.join(appWs.rootDir, 'node_modules/@acme/pool-spi');
      fs.mkdirSync(path.join(depDir, 'src'), { recursive: true });
      fs.copyFileSync(path.join(spiWs.rootDir, 'package.json'), path.join(depDir, 'package.json'));
      fs.copyFileSync(path.join(spiWs.rootDir, 'src/index.ts'), path.join(depDir, 'src/index.ts'));
      fs.copyFileSync(spiManifestResult.outputPath, path.join(depDir, 'cdi-spi.json'));

      appWs.writeFile(
        'package.json',
        JSON.stringify({
          name: 'pool-consumer-app',
          dependencies: { '@acme/pool-spi': '1.0.0' }
        })
      );
      appWs.writeFile(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            baseUrl: '.',
            paths: {
              '@sateen/cdi': [CONTAINER_ENTRY_PATH],
              '@acme/pool-spi': ['./node_modules/@acme/pool-spi/src/index.ts']
            }
          },
          include: ['src']
        })
      );

      const appSourcePath = appWs.writeFile(
        'src/app.ts',
        `
        import {
          type Any,
          Dependent,
          Inject,
          type InjectionPoint,
          type Instance,
          type Named,
          Produces,
          type Qualified,
          Singleton,
          defineQualifier
        } from '@sateen/cdi';
        import type { ConnectionPool } from '@acme/pool-spi';

        type ComputedPoolName = 'primary';

        export type TypeCheckedBurstSpec = {
          readonly poolName: ComputedPoolName;
          /** @nonbinding */
          readonly maxConnections: 80;
          /** @nonbinding */
          readonly timeoutMs: 250;
        };

        export type LocalLoggerSpec = {
          readonly category: string;
          /** @nonbinding */
          readonly format?: string;
        };

        export const CategoryLogger = defineQualifier<LocalLoggerSpec>({
          defaults: { format: 'json' },
          nonbinding: ['format']
        });

        export interface StructuredLogger {
          readonly category: string;
          readonly format: string;
          readonly caller: string;
        }

        @Singleton()
        export class LoggerFactoryBean {
          @Produces()
          @Dependent()
          @CategoryLogger({ category: 'billing', format: 'compact' })
          public createBillingLogger(ip: InjectionPoint): StructuredLogger {
            const attrs = ip.qualifierAttributes ?? {};
            return {
              category: String(attrs.category ?? 'billing'),
              format: String(attrs.format ?? 'compact'),
              caller: \`\${ip.beanClassName}.\${ip.memberName}\`
            };
          }
        }

        @Singleton()
        export class OrderIngestionService {
          @Inject()
          public readonly burstPool!: Qualified<Named<ConnectionPool, 'managed'>, TypeCheckedBurstSpec>;

          public constructor(
            public readonly inlinePool: Qualified<
              Named<ConnectionPool, 'managed'>,
              {
                readonly poolName: 'primary';
                readonly maxConnections: 25;
                readonly timeoutMs: 3000;
              }
            >,
            public readonly prettyLogger: Qualified<
              StructuredLogger,
              {
                readonly category: 'billing';
                /** @nonbinding */
                readonly format: 'pretty-yaml';
              }
            >,
            public readonly plainLogger: Qualified<
              StructuredLogger,
              {
                readonly category: 'billing';
                readonly format: 'csv-line';
              }
            >,
            public readonly loggerInstance: Instance<Any<StructuredLogger>>
          ) {}
        }
      `
      );

      const { mod } = await appWs.generateAndImport<{
        createAppContainer: () => {
          orderIngestionService: {
            inlinePool: { poolName: string; maxConnections: number; timeoutMs: number; owner: string };
            burstPool: { poolName: string; maxConnections: number; timeoutMs: number; owner: string };
            prettyLogger: { category: string; format: string; caller: string };
            plainLogger: { category: string; format: string; caller: string };
            loggerInstance: Instance<{ category: string; format: string; caller: string }>;
          };
          dispose(): Promise<void>;
        };
      }>();

      appWs.assertTypechecksCleanly({
        '@acme/pool-spi': ['./node_modules/@acme/pool-spi/src/index.ts']
      });

      const container = mod.createAppContainer();
      const ingestion = container.orderIngestionService;

      expect(ingestion.inlinePool).toEqual({
        poolName: 'primary',
        maxConnections: 25,
        timeoutMs: 3000,
        owner: 'OrderIngestionService.inlinePool'
      });
      expect(ingestion.burstPool).toEqual({
        poolName: 'primary',
        maxConnections: 80,
        timeoutMs: 250,
        owner: 'OrderIngestionService.burstPool'
      });
      expect(ingestion.prettyLogger).toEqual({
        category: 'billing',
        format: 'pretty-yaml',
        caller: 'OrderIngestionService.prettyLogger'
      });
      expect(ingestion.plainLogger).toEqual({
        category: 'billing',
        format: 'csv-line',
        caller: 'OrderIngestionService.plainLogger'
      });
      expect(ingestion.loggerInstance.select({ category: 'billing', format: 'dynamic' }).get().category).toBe(
        'billing'
      );
      await container.dispose();

      // Verify AST cache serialization round-trip preserves multi-qualifiers and nonbinding attributes
      const parser = new TsAstSourceParser();
      const parsedApp = parser.parseFile(appSourcePath, fs.readFileSync(appSourcePath, 'utf8'));
      const roundTripped = deserializeParsedSourceFile(
        JSON.parse(JSON.stringify(serializeParsedSourceFile(parsedApp)))
      );
      expect(roundTripped.boundQualifierFactories.get('CategoryLogger')?.nonbinding).toEqual(['format']);

      // TestDeployment in-memory parity for @Nonbinding qualifierAttributes
      const appLive = (await import(appSourcePath)) as {
        LoggerFactoryBean: new () => object;
        OrderIngestionService: new (
          ...args: never[]
        ) => {
          inlinePool: { maxConnections: number; timeoutMs: number };
          burstPool: { maxConnections: number; timeoutMs: number };
          prettyLogger: { format: string };
          plainLogger: { format: string };
          loggerInstance: Instance<{ category: string }>;
        };
      };

      await using deployment = await TestDeployment.create({
        rootDir: appWs.rootDir,
        callerFile: appSourcePath
      })
        .addSpiPackages('@acme/pool-spi')
        .addClasses(appLive.LoggerFactoryBean, appLive.OrderIngestionService)
        .boot();

      const shrinkSvc = deployment.get(appLive.OrderIngestionService);
      expect(shrinkSvc.inlinePool.maxConnections).toBe(25);
      expect(shrinkSvc.burstPool.maxConnections).toBe(80);
      expect(shrinkSvc.prettyLogger.format).toBe('pretty-yaml');
      expect(shrinkSvc.plainLogger.format).toBe('csv-line');
      expect(shrinkSvc.loggerInstance.select({ category: 'billing', format: 'dynamic' }).get().category).toBe(
        'billing'
      );
    });
  });

  describe('TypeScript Language Service diagnostics for multi-qualifiers and TestDeployment test buffers', () => {
    it('surfaces MISSING_BINDING and DUPLICATE_QUALIFIER squiggles on multi-qualifier graphs and TestDeployment lookups', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/beans.ts',
        `
        import { Named, type Qualified, Qualifier, Singleton, defineContract } from '@sateen/cdi';

        export interface Messenger {
          send(text: string): string;
        }

        const dynamicRegion = 'eu';
        export const MessengerContract = defineContract<Messenger>('Messenger');
        export const EmptyArrayMessengerContract = defineContract<Messenger>('Messenger', { qualifier: [] });
        export const DynamicObjMessengerContract = defineContract<Messenger>('Messenger', {
          qualifier: { region: dynamicRegion }
        });

        @Singleton()
        @Named('alerts')
        @Qualifier({ region: 'eu' })
        export class EuAlertsMessenger implements Messenger {
          public send(text: string): string {
            return text;
          }
        }

        @Singleton()
        export class UnsatisfiedMultiQualConsumer {
          public constructor(
            public readonly missingUs: Qualified<Messenger, ['alerts', { readonly region: 'us' }]>
          ) {}
        }
      `
      );
      ws.writeFile(
        'tests/messenger.test.ts',
        `
        import { TestDeployment } from '@sateen/test-harness';
        import { EuAlertsMessenger, MessengerContract } from '../src/beans';

        async function runCase() {
          const deployment = await TestDeployment.create()
            .addClasses(EuAlertsMessenger)
            .boot();
          deployment.get(MessengerContract, ['alerts', { region: 'eu' }]);
          deployment.get(MessengerContract, ['alerts', { region: 'us' }]);
          const dynamicQual = 'alerts';
          deployment.get(MessengerContract, dynamicQual);
          deployment.get(MessengerContract, {} as never);
          deployment.get(MessengerContract, [dynamicQual]);
          deployment.get(MessengerContract, [] as never);
        }
        void runCase;
      `
      );

      const service = createEditorService(ws.rootDir, ['src/beans.ts', 'tests/messenger.test.ts']);
      const beanDiags = service.getSemanticDiagnostics(path.join(ws.rootDir, 'src/beans.ts'));
      expect(beanDiags.some(d => d.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING)).toBe(true);

      const testDiags = service.getSemanticDiagnostics(path.join(ws.rootDir, 'tests/messenger.test.ts'));
      const missingInTest = testDiags.filter(d => d.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING);
      expect(missingInTest).toHaveLength(1);
    });
  });
});
