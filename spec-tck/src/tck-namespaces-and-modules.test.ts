/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { URL } from 'node:url';
import { TsAstSourceParser, WorkspaceModuleResolver } from '@sateen/cdi/codegen';
import { TestDeployment } from '@sateen/test-harness';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('ES Module Namespace Imports, Barrel Namespace Re-Exports, and TypeScript Namespace Declarations', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-namespaces-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('ES module namespace imports (import * as) and barrel namespace re-exports (export * as)', () => {
    it('resolves qualified types, heritage clauses, interceptors, stereotypes, and import * as cdi across multi-hop namespace barrels', async () => {
      const ws = createWorkspace();

      ws.writeFile(
        'src/billing/contracts.ts',
        `
        import * as cdi from '@sateen/cdi';

        export interface Invoice {
          readonly id: string;
          readonly cents: number;
        }

        export interface PaymentGateway<PayloadType> {
          charge(payload: PayloadType): string;
        }

        export abstract class BaseGateway<PayloadType> implements PaymentGateway<PayloadType> {
          public abstract charge(payload: PayloadType): string;
        }

        export interface BillingExternals extends cdi.CdiExternals {
          readonly merchantPrefix: string;
        }
      `
      );

      ws.writeFile(
        'src/billing/aop.ts',
        `
        import * as cdi from '@sateen/cdi';

        @cdi.Singleton()
        export class AuditInterceptor implements cdi.MethodInterceptor<{ readonly tag: string }> {
          public intercept(ctx: cdi.InvocationContext<{ readonly tag: string }>): unknown {
            return \`[\${ctx.options.tag}]\${String(ctx.proceed())}\`;
          }
        }

        export const Traced = cdi.bindInterceptor(AuditInterceptor, { tag: 'TRACED' });
        export const RequestTenantScope = cdi.defineScope('tenant');
        export const BillingServiceStereotype = cdi.defineStereotype({
          scope: 'singleton',
          interceptors: [AuditInterceptor]
        });
      `
      );

      ws.writeFile(
        'src/billing/index.ts',
        `
        export * from './contracts';
        export * from './aop';
      `
      );

      ws.writeFile(
        'src/domain.ts',
        `
        export * as Billing from './billing/index';
      `
      );

      ws.writeFile(
        'src/gateways.ts',
        `
        import * as cdi from '@sateen/cdi';
        import * as Domain from './domain';

        @cdi.Singleton()
        @cdi.Named('stripe')
        @cdi.Primary()
        @cdi.Typed<Domain.Billing.PaymentGateway<Domain.Billing.Invoice>>()
        @cdi.UseInterceptor(Domain.Billing.AuditInterceptor, { tag: 'STRIPE' })
        export class StripeInvoiceGateway extends Domain.Billing.BaseGateway<Domain.Billing.Invoice> {
          private readonly prefix = cdi.inject<string>();

          public override charge(payload: Domain.Billing.Invoice): string {
            return \`\${this.prefix}:\${payload.id}:\${payload.cents}\`;
          }
        }

        @Domain.Billing.RequestTenantScope()
        export class TenantSessionContext {
          public label(): string {
            return 'tenant-active';
          }
        }

        @cdi.Singleton()
        export class CheckoutOrchestrator {
          public constructor(
            private readonly primaryGateway: cdi.Provider<
              cdi.Named<Domain.Billing.PaymentGateway<Domain.Billing.Invoice>, 'stripe'>
            >,
            private readonly tenantSession: cdi.Provider<TenantSessionContext>
          ) {}

          @Domain.Billing.Traced({ tag: 'CHECKOUT' })
          public process(id: string, cents: number): string {
            return \`\${this.primaryGateway().charge({ id, cents })}|\${this.tenantSession().label()}\`;
          }
        }
      `
      );

      const { result, mod } = await ws.generateAndImport<{
        createAppContainer: (ext: { merchantPrefix: string }) => {
          beginScope: (name: string) => { dispose(): Promise<void> };
          scope: unknown;
          checkoutOrchestrator: { process(id: string, cents: number): string };
        };
        resolveCheckoutOrchestrator: (scope: unknown) => { process(id: string, cents: number): string };
      }>();

      const containerDts = path.resolve(import.meta.dirname, '../../packages/cdi/dist/index.d.ts');
      const program = ts.createProgram([result.outputPath], {
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        verbatimModuleSyntax: true,
        noImplicitOverride: true,
        paths: {
          '@sateen/cdi': [containerDts]
        }
      });
      expect(ts.getPreEmitDiagnostics(program)).toHaveLength(0);

      const app = mod.createAppContainer({ merchantPrefix: 'MERCH' });
      const tenantScope = app.beginScope('tenant');
      const orchestrator = mod.resolveCheckoutOrchestrator(tenantScope);
      expect(orchestrator.process('inv-42', 2500)).toBe('[CHECKOUT][STRIPE]MERCH:inv-42:2500|tenant-active');
      await tenantScope.dispose();
    });
  });

  describe('TypeScript namespace declarations (export namespace ...) in codegen and TestDeployment', () => {
    it('wires nested TypeScript namespaces with lexical inner references, @Lazy dynamic imports, interceptors, and TestDeployment lookups', async () => {
      const ws = createWorkspace();

      const nsSourcePath = ws.writeFile(
        'src/commerce-namespace.ts',
        `
        import {
          type AsyncProvider,
          Decorator,
          type Delegate,
          type InvocationContext,
          Lazy,
          type MethodInterceptor,
          Singleton,
          UseInterceptor
        } from '@sateen/cdi';

        namespace InternalSecret {
          export class UnexportedHelper {
            public code(): string {
              return 'secret';
            }
          }
        }
        void InternalSecret;

        export namespace Commerce {
          export interface PricingRule {
            apply(cents: number): number;
          }

          interface LocalScale {
            readonly factor: number;
          }

          @Singleton()
          export class MarginInterceptor implements MethodInterceptor {
            public intercept(ctx: InvocationContext): unknown {
              return Number(ctx.proceed()) + 5;
            }
          }

          export namespace Eu {
            @Singleton()
            @UseInterceptor(MarginInterceptor)
            export class VatPricingRule implements PricingRule {
              private readonly scale: LocalScale = { factor: 1.2 };

              public apply(cents: number): number {
                return Math.round(cents * this.scale.factor);
              }
            }

            @Lazy()
            @Singleton()
            export class LazyCustomsTariff {
              public dutyFor(cents: number): number {
                return Math.round(cents * 0.05);
              }
            }
          }

          @Decorator()
          export class RoundingPricingDecorator implements PricingRule {
            public constructor(private readonly inner: Delegate<PricingRule>) {}

            public apply(cents: number): number {
              return this.inner.apply(cents) + 1;
            }
          }

          @Singleton()
          export class OrderQuoteService {
            public constructor(
              private readonly rule: PricingRule,
              private readonly directVat: Eu.VatPricingRule,
              private readonly tariffLoader: AsyncProvider<Eu.LazyCustomsTariff>
            ) {}

            public async quote(cents: number): Promise<string> {
              const duty = (await this.tariffLoader()).dutyFor(cents);
              return \`decorated=\${this.rule.apply(cents)},direct=\${this.directVat.apply(cents)},duty=\${duty}\`;
            }
          }
        }
      `
      );

      ws.writeFile(
        'src/barrel.ts',
        `
        import { Commerce as InternalCommerce } from './commerce-namespace';
        export { InternalCommerce as PublicCommerce };
      `
      );

      ws.writeFile(
        'src/external-consumer.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import { PublicCommerce } from './barrel';

        @Singleton()
        export class StorefrontQuoteController {
          public constructor(
            private readonly quoteService: PublicCommerce.OrderQuoteService,
            private readonly pricingRule: PublicCommerce.PricingRule
          ) {}

          public async checkoutSummary(cents: number): Promise<string> {
            return \`rule=\${this.pricingRule.apply(cents)}|\${await this.quoteService.quote(cents)}\`;
          }
        }
      `
      );

      const { result, mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          storefrontQuoteController: { checkoutSummary(cents: number): Promise<string> };
          commerce_PricingRule: { apply(cents: number): number };
        };
      }>();

      const containerDts = path.resolve(import.meta.dirname, '../../packages/cdi/dist/index.d.ts');
      const program = ts.createProgram([result.outputPath], {
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        verbatimModuleSyntax: true,
        noImplicitOverride: true,
        paths: {
          '@sateen/cdi': [containerDts]
        }
      });
      expect(ts.getPreEmitDiagnostics(program)).toHaveLength(0);

      const container = mod.createAppContainer();
      // 100 * 1.2 = 120, +5 MarginInterceptor = 125, +1 RoundingPricingDecorator on interface = 126, duty = 5
      expect(await container.storefrontQuoteController.checkoutSummary(100)).toBe(
        'rule=126|decorated=126,direct=125,duty=5'
      );
      expect(container.commerce_PricingRule.apply(100)).toBe(126);

      // Verify TestDeployment supports TypeScript namespace classes directly
      const nsMod = (await import(nsSourcePath)) as {
        Commerce: {
          MarginInterceptor: new () => object;
          RoundingPricingDecorator: new (...args: never[]) => object;
          OrderQuoteService: new (...args: never[]) => { quote(cents: number): Promise<string> };
          Eu: {
            VatPricingRule: new () => { apply(cents: number): number };
            LazyCustomsTariff: new () => { dutyFor(cents: number): number };
          };
        };
      };

      await using deployment = await TestDeployment.create({
        rootDir: ws.rootDir,
        callerFile: nsSourcePath,
        scanDirs: ['src']
      })
        .addClasses(
          nsMod.Commerce.MarginInterceptor,
          nsMod.Commerce.Eu.VatPricingRule,
          nsMod.Commerce.Eu.LazyCustomsTariff,
          nsMod.Commerce.RoundingPricingDecorator,
          nsMod.Commerce.OrderQuoteService
        )
        .boot();

      const quoteSvc = deployment.get(nsMod.Commerce.OrderQuoteService);
      expect(await quoteSvc.quote(200)).toBe('decorated=246,direct=245,duty=10');
      expect(deployment.getByName<{ apply(cents: number): number }>('Commerce.PricingRule').apply(200)).toBe(246);
      const lazyTariff = await deployment.getAsync(nsMod.Commerce.Eu.LazyCustomsTariff);
      expect(lazyTariff.dutyFor(200)).toBe(10);
    });

    it('resolves dotted namespace declarations, auto-named stereotypes on namespaced beans, aliased namespace barrels, and namespace-imported externals', async () => {
      const ws = createWorkspace();

      ws.writeFile(
        'src/dotted-namespace.ts',
        `
        import type * as nodeUrl from 'node:url';
        import { type CdiExternals, defineStereotype, type Named, Singleton } from '@sateen/cdi';

        const classNoopList = [(_target: unknown, _ctx?: unknown): void => {}];
        const methodNoopList = [(_target: unknown, _ctx?: unknown): void => {}];
        const computedValue = ([() => 42][0])();
        void computedValue;

        namespace PrivateDotted.Sub {
          export class InternalHelper {}
        }
        void PrivateDotted;

        export interface EndpointExternals extends CdiExternals {
          readonly apiEndpoint: nodeUrl.URL;
        }

        export namespace Billing.Tax {
          export interface TaxRule {
            describe(): string;
          }

          export const AutoNamedTax = defineStereotype({
            scope: 'singleton',
            named: true
          });

          @AutoNamedTax()
          @(classNoopList[0])
          @([() => classNoopList[0]][0]())
          export class RegionalTaxRule implements TaxRule {
            public constructor(private readonly endpoint: nodeUrl.URL) {}

            @(methodNoopList[0])
            public describe(): string {
              type LocalSummaryLabel = string;
              const label: LocalSummaryLabel = \`tax@\${this.endpoint.host}\`;
              return label;
            }
          }
        }

        export namespace InlineDomain {
          export interface AuditSink {
            record(entry: string): string;
          }

          @Singleton()
          export class MemoryAuditSink implements AuditSink {
            public record(entry: string): string {
              return \`logged:\${entry}\`;
            }
          }
        }

        export { InlineDomain as AliasedInlineDomain };
      `
      );

      ws.writeFile(
        'src/reexport-variants.ts',
        `
        import * as StarUpstream from './dotted-namespace';
        import { Billing } from './dotted-namespace';
        import * as UnresolvedStar from 'unresolved-external-pkg';
        export { StarUpstream as StarDomain, Billing, UnresolvedStar };
        export { Billing as RenamedBilling } from './dotted-namespace';
        export { UnresolvedOrigin as RenamedExternal } from 'unresolved-external-pkg';
      `
      );

      const consumerPath = ws.writeFile(
        'src/dotted-consumer.ts',
        `
        import { type Named, Singleton } from '@sateen/cdi';
        import { AliasedInlineDomain } from './dotted-namespace';
        import { Billing, RenamedBilling, StarDomain } from './reexport-variants';

        @Singleton()
        export class TaxSummaryController {
          public constructor(
            private readonly viaRenamed: Named<RenamedBilling.Tax.TaxRule, 'regionalTaxRule'>,
            private readonly viaDirectReExport: Named<Billing.Tax.TaxRule, 'regionalTaxRule'>,
            private readonly viaStarReExport: StarDomain.AliasedInlineDomain.AuditSink,
            private readonly directInline: AliasedInlineDomain.AuditSink
          ) {}

          public summarize(): string {
            return \`\${this.viaRenamed.describe()}|\${this.viaDirectReExport.describe()}|\${this.viaStarReExport.record('a')}|\${this.directInline.record('b')}\`;
          }
        }
      `
      );

      const probePath = ws.writeFile(
        'src/unresolved-probe.ts',
        `
        import { InlineDomain } from './dotted-namespace';
        import { RenamedExternal, UnresolvedStar } from './reexport-variants';
        export type ProbeA = InlineDomain.NonExistent;
        export type ProbeB = UnresolvedStar.Sub;
        export type ProbeC = RenamedExternal.Sub;
      `
      );

      const resolver = new WorkspaceModuleResolver(ws.rootDir, new TsAstSourceParser(), undefined, [
        path.join(ws.rootDir, 'src')
      ]);
      expect(resolver.resolveSymbol(probePath, 'InlineDomain.NonExistent')).toContain('#InlineDomain.NonExistent');
      expect(resolver.resolveSymbol(probePath, 'UnresolvedStar.Sub')).toContain('#UnresolvedStar.Sub');
      expect(resolver.resolveSymbol(probePath, 'RenamedExternal.Sub')).toContain('#RenamedExternal.Sub');
      void consumerPath;

      const { result, mod } = await ws.generateAndImport<{
        createAppContainer: (ext: { apiEndpoint: URL }) => {
          taxSummaryController: { summarize(): string };
        };
      }>();

      expect(result.code).toContain("import type { URL } from 'node:url';");
      const endpoint = new globalThis.URL('https://tax.acme.example/v1');
      const container = mod.createAppContainer({ apiEndpoint: endpoint });
      expect(container.taxSummaryController.summarize()).toBe(
        'tax@tax.acme.example|tax@tax.acme.example|logged:a|logged:b'
      );
    });
  });
});
