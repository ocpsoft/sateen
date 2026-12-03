/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import {
  type AsyncProvider,
  CdiDeploymentError,
  getBeanMetadata,
  Inject,
  inject,
  Lazy,
  Named,
  Qualifier,
  Singleton,
  withInjectedMembers
} from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('CDI Constructor-less Member Injection (inject() and @Inject())', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-member-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('withInjectedMembers unit-test helper and outside-context safety guard', () => {
    it('populates inject() fields without a container and throws CdiDeploymentError when called outside an injection context', () => {
      interface UnitGateway {
        readonly baseUrl: string;
      }

      class UnitWorkflow {
        private readonly gateway: UnitGateway = inject();
        private readonly derivedUrl = `${this.gateway.baseUrl}/checkout`;
        #tag = inject<string>();

        public describe(): string {
          return `${this.#tag}:${this.derivedUrl}`;
        }
      }

      expect(() => new UnitWorkflow()).toThrow(CdiDeploymentError);
      expect(() => inject<string>()).toThrow(CdiDeploymentError);
      expect(() => withInjectedMembers([{ baseUrl: 'https://api.example' }], () => new UnitWorkflow())).toThrow(
        CdiDeploymentError
      );

      const instance = withInjectedMembers([{ baseUrl: 'https://api.example' }, 'EU'], () => new UnitWorkflow());
      expect(instance.describe()).toBe('EU:https://api.example/checkout');
    });

    it('records @Inject() property metadata under both Stage 3 and legacy experimentalDecorators conventions', () => {
      @Singleton()
      class Stage3FieldBean {
        @Inject()
        public dep!: string;
      }

      class LegacyFieldBean {
        public legacyDep?: string;
      }
      Inject()(LegacyFieldBean.prototype, 'legacyDep');

      expect(getBeanMetadata(Stage3FieldBean)?.injectedProperties).toEqual(['dep']);
      expect(getBeanMetadata(LegacyFieldBean)?.injectedProperties).toEqual(['legacyDep']);
    });
  });

  describe('all four member injection forms, inheritance chains, nested beans, and mixed constructors', () => {
    it('wires contextual inject(), generic inject<T>(), deduplicated @Inject() + inject(), and @Inject() fields across inheritance', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/domain.ts',
        `
        import {
          type AsyncProvider,
          type EventEmitter,
          Inject,
          inject,
          Lazy,
          Named,
          Observes,
          PostConstruct,
          Priority,
          type Provider,
          Singleton
        } from '@sateen/cdi';

        export interface PaymentGateway {
          readonly endpoint: string;
          charge(cents: number): string;
        }

        export interface CacheStore {
          readonly backend: string;
        }

        export interface PricingRule {
          apply(cents: number): number;
        }

        export interface PdfInvoiceEngine {
          renderPdf(summary: string): string;
        }

        export interface OptionalTelemetry {
          trace(msg: string): void;
        }

        export type WorkflowCompleted = {
          readonly receipt: string;
        };

        @Singleton()
        export class StripeGateway implements PaymentGateway {
          public readonly endpoint = 'https://stripe.internal';
          public charge(cents: number): string {
            return \`charged:\${cents}\`;
          }
        }

        @Singleton()
        @Named('redis')
        export class RedisCacheStore implements CacheStore {
          public readonly backend = 'redis-cluster';
        }

        @Singleton()
        @Priority(20)
        export class TenPercentOffRule implements PricingRule {
          public apply(cents: number): number {
            return Math.floor(cents * 0.9);
          }
        }

        @Singleton()
        @Priority(10)
        export class FlatFiveOffRule implements PricingRule {
          public apply(cents: number): number {
            return cents - 5;
          }
        }

        @Singleton()
        export class SecretVault {
          public secretKey(): string {
            return 'vault-k1';
          }
        }

        @Singleton()
        export class NestedTaxHelper {
          private readonly vault = inject<SecretVault>();
          public computeTax(cents: number): string {
            return \`\${cents}@\${this.vault.secretKey()}\`;
          }
        }

        @Singleton()
        export class AuditRecorder {
          public readonly entries: string[] = [];
          @Observes()
          public onDone(ev: WorkflowCompleted): void {
            this.entries.push(ev.receipt);
          }
        }

        @Lazy()
        @Singleton()
        export class LazyPdfInvoiceEngine implements PdfInvoiceEngine {
          private readonly vault = inject<SecretVault>();
          public renderPdf(summary: string): string {
            return \`PDF[\${this.vault.secretKey()}]:\${summary}\`;
          }
        }

        export abstract class BaseOrderWorkflow {
          protected readonly gateway: PaymentGateway = inject();
          protected readonly webhookUrl = \`\${this.gateway.endpoint}/hooks\`;
          @Inject()
          protected readonly baseAudit!: AuditRecorder;
        }

        @Singleton()
        export class CheckoutOrderWorkflow extends BaseOrderWorkflow {
          // Form (a): contextual type annotation = inject()
          private readonly cache: Named<CacheStore, 'redis'> = inject();
          // Form (b): explicit generic = inject<T>() including #private ECMAScript field
          private readonly rules = inject<readonly PricingRule[]>();
          private readonly lazyPdf = inject<AsyncProvider<PdfInvoiceEngine>>();
          private readonly events = inject<EventEmitter<WorkflowCompleted>>();
          private readonly optionalTelemetry = inject<OptionalTelemetry | undefined>({ optional: true });
          #vault = inject<Provider<SecretVault>>();
          // Form (c): @Inject() + = inject() deduplicated into single slot (no !)
          @Inject()
          private readonly nestedTax: NestedTaxHelper = inject();
          // Form (d): @Inject() without initializer (with !)
          @Inject()
          private readonly ownAudit!: AuditRecorder;

          private postConstructReady = false;

          public constructor(private readonly fallbackRate: NestedTaxHelper) {
            super();
          }

          @PostConstruct()
          public verifyWiredBeforePostConstruct(): void {
            this.postConstructReady = this.ownAudit === this.baseAudit && this.fallbackRate !== undefined;
          }

          public async checkout(initialCents: number): Promise<string> {
            let total = initialCents;
            for (const rule of this.rules) {
              total = rule.apply(total);
            }
            const chargeResult = this.gateway.charge(total);
            const tax = this.nestedTax.computeTax(total);
            const pdf = await this.lazyPdf();
            const summary = [
              chargeResult,
              tax,
              this.cache.backend,
              this.webhookUrl,
              this.#vault().secretKey(),
              String(this.optionalTelemetry),
              String(this.postConstructReady),
              pdf.renderPdf(chargeResult)
            ].join('|');
            this.events.fire({ receipt: summary });
            return summary;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        bootstrapAppContainer: () => Promise<{
          checkoutOrderWorkflow: { checkout(cents: number): Promise<string> };
          auditRecorder: { entries: string[] };
          dispose(): Promise<void>;
        }>;
      }>();

      const container = await mod.bootstrapAppContainer();
      const output = await container.checkoutOrderWorkflow.checkout(100);
      expect(output).toBe(
        'charged:85|85@vault-k1|redis-cluster|https://stripe.internal/hooks|vault-k1|undefined|true|PDF[vault-k1]:charged:85'
      );
      expect(container.auditRecorder.entries).toEqual([output]);
      await container.dispose();
    });
  });

  describe('compiler compatibility across Stage 3, experimentalDecorators: true, and erasableSyntaxOnly: true', () => {
    it('typechecks without ! for inject() forms and supports @Inject() without ! and JSDoc @inject under erasableSyntaxOnly', async () => {
      const containerSrcEntry = path.resolve(import.meta.dirname, '../../packages/cdi/dist/index.d.ts');

      // 1. Stage 3 decorators + strict: true + strictPropertyInitialization: true
      const wsStage3 = createWorkspace();
      wsStage3.writeFile(
        'src/stage3-members.ts',
        `
        import { Inject, inject, Singleton } from '@sateen/cdi';

        @Singleton()
        export class ClockBean {
          public tick(): string {
            return 'tock';
          }
        }

        @Singleton()
        export class Stage3Consumer {
          private readonly a: ClockBean = inject();
          private readonly b = inject<ClockBean>();
          @Inject()
          private readonly c: ClockBean = inject();
          @Inject()
          private readonly d!: ClockBean;

          public readAll(): string {
            return [this.a.tick(), this.b.tick(), this.c.tick(), this.d.tick()].join(':');
          }
        }
      `
      );
      const stage3Gen = wsStage3.generate();
      const stage3Prog = ts.createProgram([stage3Gen.outputPath], {
        strict: true,
        strictPropertyInitialization: true,
        experimentalDecorators: false,
        noEmit: true,
        skipLibCheck: true,
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        verbatimModuleSyntax: true,
        paths: { '@sateen/cdi': [containerSrcEntry] }
      });
      expect(ts.getPreEmitDiagnostics(stage3Prog)).toHaveLength(0);

      // 2. Legacy experimentalDecorators: true (including @Inject() without ! when strictPropertyInitialization: false)
      const wsLegacy = createWorkspace();
      wsLegacy.writeFile(
        'src/legacy-members.ts',
        `
        import { Inject, inject, Singleton } from '@sateen/cdi';

        @Singleton()
        export class LegacyDep {
          public id(): string {
            return 'leg';
          }
        }

        @Singleton()
        export class LegacyConsumer {
          private readonly contextual: LegacyDep = inject();
          @Inject()
          private readonly withoutBang: LegacyDep;
          @Inject()
          private readonly optionalProp?: LegacyDep;

          public check(): string {
            return \`\${this.contextual.id()}:\${this.withoutBang.id()}:\${this.optionalProp?.id()}\`;
          }
        }
      `
      );
      const { result: legacyGen, mod: legacyMod } = await wsLegacy.generateAndImport<{
        createAppContainer: () => { legacyConsumer: { check(): string } };
      }>();
      const legacyProg = ts.createProgram([legacyGen.outputPath], {
        strict: true,
        strictPropertyInitialization: false,
        experimentalDecorators: true,
        noEmit: true,
        skipLibCheck: true,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        paths: { '@sateen/cdi': [containerSrcEntry] }
      });
      expect(ts.getPreEmitDiagnostics(legacyProg)).toHaveLength(0);
      expect(legacyMod.createAppContainer().legacyConsumer.check()).toBe('leg:leg:leg');

      // 3. erasableSyntaxOnly: true (zero decorators, JSDoc @singleton + @inject + inject())
      const wsErasable = createWorkspace();
      wsErasable.writeFile(
        'src/erasable-members.ts',
        `
        import { inject } from '@sateen/cdi';

        /** @singleton */
        export class ErasableStore {
          public value(): string {
            return 'erasable-ok';
          }
        }

        /** @singleton */
        export class ErasableService {
          private readonly contextual: ErasableStore = inject();
          private readonly generic = inject<ErasableStore>();
          /** @inject */
          private readonly jsdocField!: ErasableStore;

          public run(): string {
            return \`\${this.contextual.value()}|\${this.generic.value()}|\${this.jsdocField.value()}\`;
          }
        }
      `
      );
      const { result: erasableGen, mod: erasableMod } = await wsErasable.generateAndImport<{
        createAppContainer: () => { erasableService: { run(): string } };
      }>();
      const erasableOptions: ts.CompilerOptions & { erasableSyntaxOnly?: boolean } = {
        strict: true,
        erasableSyntaxOnly: true,
        noEmit: true,
        skipLibCheck: true,
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        verbatimModuleSyntax: true,
        paths: { '@sateen/cdi': [containerSrcEntry] }
      };
      const erasableProg = ts.createProgram([erasableGen.outputPath], erasableOptions);
      expect(ts.getPreEmitDiagnostics(erasableProg)).toHaveLength(0);
      expect(erasableMod.createAppContainer().erasableService.run()).toBe('erasable-ok|erasable-ok|erasable-ok');
    });
  });

  describe('TestDeployment support for constructor-less member injection', () => {
    it('supports inject() and @Inject() member fields on @Decorator() wrapper classes in generated containers', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/decorator-member-injection.ts',
        `
        import { Decorator, type Delegate, Inject, Singleton, inject } from '@sateen/cdi';

        export interface GreeterPort {
          greet(name: string): string;
        }

        @Singleton()
        export class PrefixTag {
          public tag(): string {
            return 'PRE';
          }
        }

        @Singleton()
        export class SuffixTag {
          public tag(): string {
            return 'SUF';
          }
        }

        @Singleton()
        export class BaseGreeter implements GreeterPort {
          public greet(name: string): string {
            return \`hello \${name}\`;
          }
        }

        @Decorator()
        export class TaggingGreeterDecorator implements GreeterPort {
          private readonly prefix: PrefixTag = inject();

          @Inject()
          private readonly suffix!: SuffixTag;

          public constructor(private readonly inner: Delegate<GreeterPort>) {}

          public greet(name: string): string {
            return \`\${this.prefix.tag()}:\${this.inner.greet(name)}:\${this.suffix.tag()}\`;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => { greeterPort: { greet(name: string): string } };
      }>();

      expect(mod.createAppContainer().greeterPort.greet('Ada')).toBe('PRE:hello Ada:SUF');
    });
    it('wires inject(), @Inject(), and AsyncProvider<T> member fields inside TestDeployment micro-deployments', async () => {
      interface SliceClock {
        now(): number;
      }

      @Singleton()
      class FakeClock implements SliceClock {
        public now(): number {
          return 42;
        }
      }

      @Lazy()
      @Singleton()
      class LazyFormatter {
        public fmt(n: number): string {
          return `T=${n}`;
        }
      }

      @Singleton()
      class SliceConstructorlessService {
        private readonly clock: SliceClock = inject();
        private readonly formatter = inject<AsyncProvider<LazyFormatter>>();
        @Inject()
        private readonly injectedClock!: SliceClock;

        public async report(): Promise<string> {
          const f = await this.formatter();
          return `${f.fmt(this.clock.now())}:${this.injectedClock.now()}`;
        }
      }

      await using deployment = await TestDeployment.create({ scanDirs: ['src'] })
        .addClasses(FakeClock, LazyFormatter, SliceConstructorlessService)
        .boot();

      const svc = deployment.get(SliceConstructorlessService);
      expect(await svc.report()).toBe('T=42:42');
    });
  });

  describe('@Inject() plural collection injection across interfaces, concrete classes, qualifiers, and array forms', () => {
    it('wires T[], readonly T[], Array<T>, ReadonlyArray<T>, Readonly<T[]>, parenthesized arrays, stacked field qualifiers, and smart-discovered concrete classes', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/plural-domain.ts',
        `
        import {
          Any,
          Default,
          Dependent,
          defineQualifier,
          Inject,
          type InjectionPoint,
          Named,
          Primary,
          Priority,
          Qualifier,
          Singleton
        } from '@sateen/cdi';

        export interface ValidationRule {
          readonly id: string;
        }

        export interface UnimplementedRule {
          check(): boolean;
        }

        export abstract class BasePipelineStep {
          public abstract stepName(): string;
        }

        export class UnannotatedTaskWorker {
          public runTask(): string {
            return 'worker-ok';
          }
        }

        @Singleton()
        export class BaseOrderValidator {
          public label(): string {
            return 'base-validator';
          }
        }

        @Singleton()
        @Priority(25)
        export class StrictOrderValidator extends BaseOrderValidator {
          public override label(): string {
            return 'strict-validator';
          }
        }

        export const Region = defineQualifier<{ readonly zone: string; readonly note?: string }>({
          defaults: { note: 'default' },
          nonbinding: ['note']
        });

        export function TrackField() {
          return (_target: undefined, _ctx: ClassFieldDecoratorContext): void => {};
        }

        @Singleton()
        export class SelfPeerProbe {
          @Inject()
          public peers!: SelfPeerProbe[];
        }

        @Singleton()
        @Priority(30)
        export class AlphaValidationRule implements ValidationRule {
          public readonly id = 'alpha';
        }

        @Singleton()
        @Priority(10)
        export class BetaValidationRule implements ValidationRule {
          public readonly id = 'beta';
        }

        @Singleton()
        @Named('vip')
        @Primary()
        @Priority(50)
        export class VipGoldRule implements ValidationRule {
          public readonly id = 'vip-gold';
        }

        @Singleton()
        @Named('vip')
        @Priority(20)
        export class VipSilverRule implements ValidationRule {
          public readonly id = 'vip-silver';
        }

        @Singleton()
        @Qualifier({ region: 'eu' })
        export class EuComplianceRule implements ValidationRule {
          public readonly id = 'eu-compliance';
        }

        @Dependent()
        @Region({ zone: 'west', note: 'provider-note' })
        export class WestCoastRule implements ValidationRule {
          public readonly id: string;
          public constructor(ip: InjectionPoint) {
            this.id = \`west:\${String(ip.qualifierAttributes?.note ?? 'none')}\`;
          }
        }

        @Singleton()
        @Priority(15)
        export class ParseStep extends BasePipelineStep {
          public stepName(): string {
            return 'parse';
          }
        }

        @Singleton()
        @Priority(5)
        export class PersistStep extends BasePipelineStep {
          public stepName(): string {
            return 'persist';
          }
        }

        export type AliasedFrozenRules = Readonly<ValidationRule[]>;

        @Singleton()
        export class PluralInjectionCoordinator {
          @Inject()
          public rules!: ValidationRule[];

          @Inject()
          public emptyRules: UnimplementedRule[] = [];

          @Inject()
          public steps: BasePipelineStep[] = [];

          @Inject()
          public workers!: UnannotatedTaskWorker[];

          @Inject()
          public validators!: BaseOrderValidator[];

          @Inject()
          public readonlyRules!: readonly ValidationRule[];

          @Inject()
          public genericArrayRules!: Array<ValidationRule>;

          @Inject()
          public genericReadonlyArrayRules!: ReadonlyArray<ValidationRule>;

          @Inject()
          public utilityReadonlyRules!: Readonly<ValidationRule[]>;

          @Inject()
          public elemParenRules!: (ValidationRule)[];

          @Inject()
          public outerParenRules!: (ValidationRule[]);

          @Inject()
          public aliasedRules!: AliasedFrozenRules;

          @Inject()
          @Named('vip')
          public vipRules!: ValidationRule[];

          @Inject()
          @Qualifier({ region: 'eu' })
          public euRules!: ValidationRule[];

          @Inject()
          @Any()
          public anyRules!: ValidationRule[];

          @Inject()
          @Default()
          public explicitDefaultRules!: ValidationRule[];

          @Inject()
          @Region({ zone: 'west', note: 'caller-note' })
          public westRules!: ValidationRule[];

          @Inject()
          @Named('nonexistent')
          public missingVipRules: ValidationRule[] = [];

          @Inject()
          @TrackField()
          @(TrackField())
          public trackedRules!: ValidationRule[];

          /**
           * @inject
           * @named vip
           */
          public jsdocVipRules!: ValidationRule[];

          /**
           * @inject
           * @qualifier {"region":"eu"}
           */
          public jsdocEuRules!: ValidationRule[];

          /**
           * @inject
           * @any
           */
          public jsdocAnyRules!: ValidationRule[];

          /**
           * @inject
           * @default
           */
          public jsdocDefaultRules!: ValidationRule[];
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          selfPeerProbe: {
            peers: unknown[];
          };
          pluralInjectionCoordinator: {
            rules: ValidationRule[];
            emptyRules: unknown[];
            steps: { stepName(): string }[];
            workers: { runTask(): string }[];
            validators: { label(): string }[];
            readonlyRules: readonly ValidationRule[];
            genericArrayRules: ValidationRule[];
            genericReadonlyArrayRules: readonly ValidationRule[];
            utilityReadonlyRules: Readonly<ValidationRule[]>;
            elemParenRules: ValidationRule[];
            outerParenRules: ValidationRule[];
            aliasedRules: Readonly<ValidationRule[]>;
            vipRules: ValidationRule[];
            euRules: ValidationRule[];
            anyRules: ValidationRule[];
            explicitDefaultRules: ValidationRule[];
            westRules: ValidationRule[];
            missingVipRules: ValidationRule[];
            trackedRules: ValidationRule[];
            jsdocVipRules: ValidationRule[];
            jsdocEuRules: ValidationRule[];
            jsdocAnyRules: ValidationRule[];
            jsdocDefaultRules: ValidationRule[];
          };
        };
      }>({ discoveryMode: 'smart' });

      type ValidationRule = { readonly id: string };
      ws.assertTypechecksCleanly();

      const defaultRuleIds = ['vip-gold', 'alpha', 'vip-silver', 'beta'];
      const app = mod.createAppContainer();
      expect(app.selfPeerProbe.peers).toEqual([]);
      const coord = app.pluralInjectionCoordinator;
      expect(coord.rules.map(r => r.id)).toEqual(defaultRuleIds);
      expect(coord.emptyRules).toEqual([]);
      expect(coord.steps.map(s => s.stepName())).toEqual(['parse', 'persist']);
      expect(coord.workers.map(w => w.runTask())).toEqual(['worker-ok']);
      expect(coord.validators.map(v => v.label())).toEqual(['strict-validator', 'base-validator']);
      expect(coord.readonlyRules.map(r => r.id)).toEqual(defaultRuleIds);
      expect(coord.genericArrayRules.map(r => r.id)).toEqual(defaultRuleIds);
      expect(coord.genericReadonlyArrayRules.map(r => r.id)).toEqual(defaultRuleIds);
      expect(coord.utilityReadonlyRules.map(r => r.id)).toEqual(defaultRuleIds);
      expect(coord.elemParenRules.map(r => r.id)).toEqual(defaultRuleIds);
      expect(coord.outerParenRules.map(r => r.id)).toEqual(defaultRuleIds);
      expect(coord.aliasedRules.map(r => r.id)).toEqual(defaultRuleIds);
      expect(coord.vipRules.map(r => r.id)).toEqual(['vip-gold', 'vip-silver']);
      expect(coord.euRules.map(r => r.id)).toEqual(['eu-compliance']);
      expect(coord.anyRules.map(r => r.id)).toEqual([
        'vip-gold',
        'alpha',
        'vip-silver',
        'beta',
        'eu-compliance',
        'west:none'
      ]);
      expect(coord.explicitDefaultRules.map(r => r.id)).toEqual(defaultRuleIds);
      expect(coord.westRules.map(r => r.id)).toEqual(['west:caller-note']);
      expect(coord.missingVipRules).toEqual([]);
      expect(coord.trackedRules.map(r => r.id)).toEqual(defaultRuleIds);
      expect(coord.jsdocVipRules.map(r => r.id)).toEqual(['vip-gold', 'vip-silver']);
      expect(coord.jsdocEuRules.map(r => r.id)).toEqual(['eu-compliance']);
      expect(coord.jsdocAnyRules.map(r => r.id)).toHaveLength(6);
      expect(coord.jsdocDefaultRules.map(r => r.id)).toEqual(defaultRuleIds);
    });

    it('discovers unannotated concrete class arrays and stacked @Inject() field qualifiers in TestDeployment smart mode', async () => {
      interface AuditSink {
        sinkName(): string;
      }

      @Singleton()
      @Named('archive')
      class ArchiveAuditSink implements AuditSink {
        public sinkName(): string {
          return 'archive';
        }
      }

      @Singleton()
      @Qualifier({ tier: 'cold' })
      class ColdStorageSink implements AuditSink {
        public sinkName(): string {
          return 'cold';
        }
      }

      class PlainBatchHandler {
        public handle(): string {
          return 'batch-handled';
        }
      }

      @Singleton()
      class BatchConsumer {
        @Inject()
        public handlers!: PlainBatchHandler[];

        @Inject()
        @Named('archive')
        public archiveSinks!: AuditSink[];

        @Inject()
        public defaultSinks!: AuditSink[];
      }

      await using deployment = await TestDeployment.create({ discoveryMode: 'smart' })
        .addClasses(PlainBatchHandler, ArchiveAuditSink, ColdStorageSink, BatchConsumer)
        .boot();

      const consumer = deployment.get(BatchConsumer);
      expect(consumer.handlers.map(h => h.handle())).toEqual(['batch-handled']);
      expect(consumer.archiveSinks.map(s => s.sinkName())).toEqual(['archive']);
      expect(consumer.defaultSinks.map(s => s.sinkName())).toEqual(['archive']);
    });
  });
});
