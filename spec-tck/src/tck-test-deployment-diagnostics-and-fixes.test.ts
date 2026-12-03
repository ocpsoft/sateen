/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  generateSpiManifest,
  TsAstSourceParser,
  TypeCheckerFallbackResolver,
  WorkspaceFileScanner
} from '@sateen/cdi/codegen';
import initSateenPlugin, {
  CDI_DIAGNOSTIC_CODES,
  CdiIdeDiagnosticsSession,
  TestDeploymentCallSiteAnalyzer
} from '@sateen/cdi/ts-plugin';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

class TestDeploymentEditorHarness {
  private readonly buffers = new Map<string, { content: string; version: number }>();
  public readonly languageService: ts.LanguageService;
  public readonly rootDir: string;

  public constructor(workspace: TempCdiWorkspace, pluginConfig: Record<string, unknown> = {}) {
    this.rootDir = workspace.rootDir;
    const containerTypesPath = path.resolve(import.meta.dirname, '../../packages/cdi/src/index.ts');
    const testHarnessTypesPath = path.resolve(import.meta.dirname, '../../packages/test-harness/src/index.ts');
    const compilerOptions: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      skipLibCheck: true,
      baseUrl: this.rootDir,
      paths: { '@sateen/cdi': [containerTypesPath], '@sateen/test-harness': [testHarnessTypesPath] }
    };

    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => [...this.buffers.keys()],
      getScriptVersion: fileName => String(this.buffers.get(path.resolve(fileName))?.version ?? 0),
      getScriptSnapshot: fileName => {
        const text = host.readFile(fileName);
        return text !== undefined ? ts.ScriptSnapshot.fromString(text) : undefined;
      },
      getCurrentDirectory: () => this.rootDir,
      getCompilationSettings: () => compilerOptions,
      getDefaultLibFileName: options => ts.getDefaultLibFilePath(options),
      fileExists: fileName => this.buffers.has(path.resolve(fileName)) || fs.existsSync(path.resolve(fileName)),
      readFile: fileName => {
        const resolved = path.resolve(fileName);
        return (
          this.buffers.get(resolved)?.content ??
          (fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : undefined)
        );
      },
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories
    };

    const baseService = ts.createLanguageService(host, ts.createDocumentRegistry());
    const pluginModule = initSateenPlugin({ typescript: ts });
    this.languageService = pluginModule.create({
      languageService: baseService,
      languageServiceHost: host,
      project: { getCurrentDirectory: () => this.rootDir },
      config: pluginConfig
    } as unknown as ts.server.PluginCreateInfo);
  }

  public updateBuffer(relPath: string, content: string): string {
    const absPath = path.join(this.rootDir, relPath);
    this.buffers.set(absPath, { content, version: (this.buffers.get(absPath)?.version ?? 0) + 1 });
    return absPath;
  }

  public readBuffer(absPath: string): string {
    const resolved = path.resolve(absPath);
    return this.buffers.get(resolved)?.content ?? fs.readFileSync(resolved, 'utf8');
  }

  public getCdiDiagnostics(absPath: string): readonly ts.Diagnostic[] {
    return this.languageService.getSemanticDiagnostics(absPath).filter(diag => diag.source === '@sateen');
  }

  public getCodeFixesForDiagnostic(absPath: string, diag: ts.Diagnostic): readonly ts.CodeFixAction[] {
    const start = diag.start ?? 0;
    return this.languageService.getCodeFixesAtPosition(absPath, start, start + (diag.length ?? 0), [diag.code], {}, {});
  }

  public applyCodeFix(fix: ts.CodeFixAction): void {
    for (const fileChange of fix.changes) {
      const resolved = path.resolve(fileChange.fileName);
      let updated = this.readBuffer(resolved);
      const sorted = [...fileChange.textChanges].sort((left, right) => right.span.start - left.span.start);
      for (const tc of sorted) {
        updated = updated.slice(0, tc.span.start) + tc.newText + updated.slice(tc.span.start + tc.span.length);
      }
      this.updateBuffer(path.relative(this.rootDir, resolved), updated);
    }
  }

  public sliceSpan(diag: ts.Diagnostic): string {
    const text = diag.file?.text ?? '';
    const start = diag.start ?? 0;
    return text.slice(start, start + (diag.length ?? 0));
  }
}

describe('TestDeployment Parameter Diagnostics, Unused-Binding Warnings, and Quick Fixes', () => {
  const workspaces: TempCdiWorkspace[] = [];
  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-test-deployment-diags-fixes-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('parameter-level squiggles across TestDeployment fluent configuration calls', () => {
    it('underlines .addRoots, .addSpiPackages, .addServiceProviders, and .bindExternal argument nodes on deployment errors', () => {
      const ws = createWorkspace();
      const brokenSpiDir = path.join(ws.rootDir, 'broken-spi');
      fs.mkdirSync(path.join(brokenSpiDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(brokenSpiDir, 'package.json'),
        JSON.stringify({ name: 'broken-spi-pkg', version: '1.0.0', exports: './src/index.ts' }),
        'utf8'
      );
      fs.writeFileSync(
        path.join(brokenSpiDir, 'src/index.ts'),
        [
          "import { Singleton } from '@sateen/cdi';",
          'export interface MissingSpiPort { ping(): void; }',
          '@Singleton() export class BrokenSpiClient { public constructor(public readonly port: MissingSpiPort) {} }'
        ].join('\n'),
        'utf8'
      );
      generateSpiManifest({ rootDir: brokenSpiDir, scan: ['src'], output: 'cdi-spi.json' });

      const editor = new TestDeploymentEditorHarness(ws);
      editor.updateBuffer(
        'src/external-consumers.ts',
        [
          "import { type CdiExternals, type Named, Singleton } from '@sateen/cdi';",
          "export interface OrderExternals extends CdiExternals { readonly apiEndpoint: Named<string, 'apiEndpoint'>; }",
          'export interface UnboundAuditPort { record(entry: string): void; }',
          "@Singleton() export class OrderRootRunner { public constructor(public readonly endpoint: Named<string, 'apiEndpoint'>) {} }",
          "@Singleton() export class SecondaryRootRunner { public constructor(public readonly endpoint: Named<string, 'apiEndpoint'>) {} }",
          '@Singleton() export class BrokenProviderTarget { public constructor(public readonly audit: UnboundAuditPort) {} }',
          '@Singleton() export class TransitiveBrokenDep { public constructor(public readonly audit: UnboundAuditPort) {} }',
          '@Singleton() export class TransitiveEntryBean { public constructor(public readonly dep: TransitiveBrokenDep) {} }'
        ].join('\n')
      );

      const testFile = editor.updateBuffer(
        'tests/parameter-anchors.test.ts',
        [
          "import { Named, Singleton } from '@sateen/cdi';",
          "import { TestDeployment } from '@sateen/test-harness';",
          "import { OrderRootRunner, SecondaryRootRunner, TransitiveEntryBean } from '../src/external-consumers';",
          'interface SharedContract { id(): string; }',
          "@Singleton() @Named('dup') class DuplicateAlpha implements SharedContract { public id(): string { return 'a'; } }",
          "@Singleton() @Named('dup') class DuplicateBeta implements SharedContract { public id(): string { return 'b'; } }",
          '@Singleton() class AmbiguousStringConsumer { public constructor(public readonly label: string) {} }',
          '@Singleton() class UnsafeExternalConsumer {}',
          'export async function verifyParameterAnchors(): Promise<void> {',
          '  TestDeployment.create().addClasses(DuplicateAlpha, DuplicateBeta).validate();',
          '  TestDeployment.create().addClasses(TransitiveEntryBean).validate();',
          '  await TestDeployment.create().addRoots(OrderRootRunner, SecondaryRootRunner).boot();',
          "  TestDeployment.create().addSpiPackages('./nonexistent-spi/cdi-spi.json').validate();",
          "  TestDeployment.create().addSpiPackages('./broken-spi/cdi-spi.json').validate();",
          "  TestDeployment.create().addServiceProviders({ implementation: 'NonExistentImpl', from: './src/external-consumers' }).validate();",
          "  TestDeployment.create().addServiceProviders({ implementation: 'BrokenProviderTarget', from: './src/external-consumers' }).validate();",
          "  TestDeployment.create().addClasses(AmbiguousStringConsumer).bindExternal('originAlpha', 'a', { typeName: 'string' }).bindExternal('originBeta', 'b', { typeName: 'string' }).validate();",
          "  TestDeployment.create().addClasses(UnsafeExternalConsumer).bindExternal('__proto__', 'bad', { typeName: 'string' }).validate();",
          '}'
        ].join('\n')
      );

      const spans = editor.getCdiDiagnostics(testFile).map(diag => ({
        code: diag.code,
        span: editor.sliceSpan(diag),
        msg: ts.flattenDiagnosticMessageText(diag.messageText, '\n')
      }));

      const hasSpan = (code: number, sub: string): boolean => spans.some(s => s.code === code && s.span.includes(sub));
      expect(hasSpan(CDI_DIAGNOSTIC_CODES.DUPLICATE_QUALIFIER, 'validate')).toBe(true);
      expect(hasSpan(CDI_DIAGNOSTIC_CODES.MISSING_BINDING, 'OrderRootRunner')).toBe(true);
      expect(hasSpan(CDI_DIAGNOSTIC_CODES.MISSING_BINDING, 'SecondaryRootRunner')).toBe(true);
      expect(hasSpan(CDI_DIAGNOSTIC_CODES.CONFIGURATION_ERROR, "'./nonexistent-spi/cdi-spi.json'")).toBe(true);
      expect(hasSpan(CDI_DIAGNOSTIC_CODES.MISSING_BINDING, "'./broken-spi/cdi-spi.json'")).toBe(true);
      expect(hasSpan(CDI_DIAGNOSTIC_CODES.CONFIGURATION_ERROR, "implementation: 'NonExistentImpl'")).toBe(true);
      expect(hasSpan(CDI_DIAGNOSTIC_CODES.MISSING_BINDING, "implementation: 'BrokenProviderTarget'")).toBe(true);
      expect(hasSpan(CDI_DIAGNOSTIC_CODES.AMBIGUOUS_BINDING, "'originAlpha'")).toBe(true);
      expect(hasSpan(CDI_DIAGNOSTIC_CODES.AMBIGUOUS_BINDING, "'originBeta'")).toBe(true);
      expect(hasSpan(CDI_DIAGNOSTIC_CODES.CONFIGURATION_ERROR, "'__proto__'")).toBe(true);

      const program = editor.languageService.getProgram() as ts.Program;
      const realRoot = fs.realpathSync(ws.rootDir);
      const parser = new TsAstSourceParser(ts);
      const analyzer = new TestDeploymentCallSiteAnalyzer(
        ts,
        realRoot,
        parser,
        new WorkspaceFileScanner(),
        new TypeCheckerFallbackResolver(ts)
      );
      expect(
        analyzer.analyzeTestFile({
          program,
          targetSf: program.getSourceFile(testFile) as ts.SourceFile,
          canonicalTestFile: `${realRoot}/tests/parameter-anchors.test.ts`,
          config: { rootDir: realRoot },
          diagnosticCodes: CDI_DIAGNOSTIC_CODES,
          parseCached: (p, t) => parser.parseFile(p, t)
        }).length
      ).toBeGreaterThan(0);
    });
  });

  describe('unused TestDeployment binding IDE warnings and exemption rules', () => {
    it('emits UNUSED_TEST_DEPLOYMENT_BINDING warnings with DiagnosticCategory.Warning and reportsUnnecessary while honoring all lifecycle and opt-out exemptions', () => {
      const ws = createWorkspace();
      const editor = new TestDeploymentEditorHarness(ws);

      editor.updateBuffer(
        'src/payment-domain.ts',
        [
          'import {',
          '  type Assisted, AssistedFactory, type CdiExternals, type CdiScopeExternals, ContainerRoot, Decorator, type Delegate,',
          '  defineContract, defineScope, type Instance, type InvocationContext, Lazy, MapKey, type MethodInterceptor, type Named,',
          '  Observes, PostConstruct, Produces, Singleton, Specializes, Startup, UseInterceptor',
          "} from '@sateen/cdi';",
          "export const RequestScope = defineScope('request');",
          "export interface PaymentExternals extends CdiExternals { readonly merchantKey: Named<string, 'merchantKey'>; }",
          "export interface RequestExternals extends CdiScopeExternals<'request'> { readonly correlationId: Named<string, 'correlationId'>; }",
          'export interface PaymentGateway { charge(cents: number): string; }',
          "export const PaymentGatewayContract = defineContract<PaymentGateway>('PaymentGateway');",
          'export interface MarkerLedger {}',
          'export interface TaxPlugin { code(): string; }',
          'export interface RouteRule { match(): boolean; }',
          '@Singleton() export class StripePaymentGateway implements PaymentGateway { public charge(c: number): string { return String(c); } }',
          "@Singleton() export class UsTaxPlugin implements TaxPlugin { public code(): string { return 'us'; } }",
          "@Singleton() @MapKey('default') export class DefaultRouteRule implements RouteRule { public match(): boolean { return true; } }",
          'export class AssistedReceipt { public constructor(public readonly id: Assisted<string>, public readonly gw: PaymentGateway) {} }',
          '@AssistedFactory() export abstract class ReceiptFactory { public abstract create(id: string): AssistedReceipt; }',
          '@Singleton() export class AuditCallInterceptor implements MethodInterceptor { public intercept(ctx: InvocationContext): unknown { return ctx.proceed(); } }',
          '@Decorator() export class TracedPaymentDecorator implements PaymentGateway { public constructor(private readonly d: Delegate<PaymentGateway>) {} public charge(c: number): string { return this.d.charge(c); } }',
          '@Singleton() export class PostConstructWarmupBean { @PostConstruct() public init(): void {} }',
          "@Singleton() @Lazy() @Startup({ phase: 'idle' }) export class DeferredIndexWarmup {}",
          "@Singleton() @ContainerRoot('Worker') export class RootedBatchBean {}",
          'export class OrderSubmittedEvent { public constructor(public readonly orderId: string) {} }',
          '@Singleton() export class OrderEventListener { @Observes() public onSubmitted(_event: OrderSubmittedEvent): void {} }',
          '@Singleton() export class BaseTaxCalculator { public rate(): number { return 5; } }',
          '@Singleton() @Specializes() export class EuTaxCalculator extends BaseTaxCalculator { public override rate(): number { return 20; } }',
          'export class ProducedClock { public readonly epoch = 0; }',
          '@Singleton() export class ClockProducerModule { @Produces() @Singleton() public buildClock(): ProducedClock { return new ProducedClock(); } }',
          "@RequestScope() export class RequestAuditContext { public constructor(public readonly correlationId: Named<string, 'correlationId'>) {} }",
          '@Singleton() @UseInterceptor(AuditCallInterceptor) export class OrderService {',
          '  public constructor(',
          '    public readonly gateway: PaymentGateway,',
          '    public readonly tax: BaseTaxCalculator,',
          '    public readonly clock: ProducedClock,',
          '    public readonly plugins: Instance<TaxPlugin>,',
          '    public readonly rules: ReadonlyMap<string, RouteRule>,',
          '    public readonly receipts: ReceiptFactory,',
          "    public readonly merchantKey: Named<string, 'merchantKey'>",
          '  ) {}',
          "  public submit(): string { return 'ok'; }",
          '}'
        ].join('\n')
      );

      const warningTestFile = editor.updateBuffer(
        'tests/unused-bindings.test.ts',
        [
          "import { Singleton } from '@sateen/cdi';",
          "import { TestDeployment } from '@sateen/test-harness';",
          'import {',
          '  AssistedReceipt, AuditCallInterceptor, BaseTaxCalculator, ClockProducerModule, DefaultRouteRule, DeferredIndexWarmup,',
          '  EuTaxCalculator, type MarkerLedger, OrderEventListener, OrderService, PaymentGatewayContract, PostConstructWarmupBean,',
          '  ReceiptFactory, RequestAuditContext, RootedBatchBean, StripePaymentGateway, TracedPaymentDecorator, UsTaxPlugin',
          "} from '../src/payment-domain';",
          'class FakePaymentGateway { public charge(cents: number): string { return String(cents); } }',
          'class FakeMarkerLedger {}',
          'class CompletelyUnrelatedAlternative { public ping(): number { return 1; } }',
          '@Singleton() class ExplicitRootSideEffectBean {}',
          '@Singleton() class UnusedOrderAuditor { public constructor(public readonly ledger: MarkerLedger) {} }',
          '@Singleton() class UnconsumedStandaloneBean {}',
          '@Singleton() class LedgerHolder implements MarkerLedger {}',
          'function consumeDeploymentExternally(_dep: TestDeployment): void {}',
          'export async function verifyWarningsAndExemptions(dynamicQualifier: string): Promise<void> {',
          "  const deployment = await TestDeployment.create({ startupMode: 'blocking' })",
          '    .addClasses(',
          '      StripePaymentGateway, UsTaxPlugin, DefaultRouteRule, AssistedReceipt, ReceiptFactory, AuditCallInterceptor,',
          '      TracedPaymentDecorator, PostConstructWarmupBean, DeferredIndexWarmup, RootedBatchBean, OrderEventListener,',
          '      BaseTaxCalculator, EuTaxCalculator, ClockProducerModule, RequestAuditContext, OrderService, UnconsumedStandaloneBean',
          '    )',
          '    .addRoots(ExplicitRootSideEffectBean, PaymentGatewayContract)',
          '    .addAlternatives(FakePaymentGateway, CompletelyUnrelatedAlternative)',
          "    .withStartupMode('all')",
          "    .bindExternal('merchantKey', 'MERCH_LIVE')",
          "    .bindExternal('unusedSingleExt', 42)",
          "    .bindExternals({ correlationId: 'REQ_1', unusedBatchExt: 'extra' })",
          '    .boot();',
          '  deployment.get(OrderService, dynamicQualifier);',
          '  deployment.get(OrderService);',
          "  const childReq = deployment.beginScope('request');",
          '  childReq.get(RequestAuditContext);',
          "  await deployment.runScope('request', scope => { scope.get(RequestAuditContext); });",
          '  await using markerDeployment = await TestDeployment.create().addClasses(LedgerHolder, UnusedOrderAuditor).addAlternatives(FakeMarkerLedger).boot();',
          '  markerDeployment.get(UnusedOrderAuditor);',
          '  const escaped = await TestDeployment.create().addClasses(UnconsumedStandaloneBean).boot();',
          '  consumeDeploymentExternally(escaped);',
          '  const dynDeployment = await TestDeployment.create().addClasses(UnconsumedStandaloneBean).boot();',
          '  dynDeployment.getByName(String(dynamicQualifier));',
          "  const optedOutByOption = await TestDeployment.create({ warnUnusedBindings: false }).addClasses(UnconsumedStandaloneBean).bindExternal('ignoredExt', 1).boot();",
          '  void optedOutByOption;',
          '  const optedOutByMethod = await TestDeployment.create().addClasses(UnconsumedStandaloneBean).allowUnusedBindings().boot();',
          '  void optedOutByMethod;',
          '}'
        ].join('\n')
      );

      const diags = editor.getCdiDiagnostics(warningTestFile);
      expect(diags.every(d => d.code === CDI_DIAGNOSTIC_CODES.UNUSED_TEST_DEPLOYMENT_BINDING)).toBe(true);
      expect(diags.every(d => d.category === ts.DiagnosticCategory.Warning && d.reportsUnnecessary === true)).toBe(
        true
      );

      const summary = diags.map(d => ({
        span: editor.sliceSpan(d),
        msg: ts.flattenDiagnosticMessageText(d.messageText, '\n')
      }));
      expect(summary.map(s => s.span)).toEqual([
        "'unusedSingleExt'",
        'unusedBatchExt',
        'FakePaymentGateway',
        'CompletelyUnrelatedAlternative',
        'UnconsumedStandaloneBean',
        'FakeMarkerLedger'
      ]);
      expect(
        summary.some(
          s => s.span === 'FakePaymentGateway' && s.msg.includes("Did you forget 'implements PaymentGateway'?")
        )
      ).toBe(true);
      expect(
        summary.some(s => s.span === 'FakeMarkerLedger' && s.msg.includes("Did you forget 'implements MarkerLedger'?"))
      ).toBe(true);
    });
  });

  describe('one-click IDE Quick Fixes for DEFERRED_STARTUP_REQUIRES_LAZY and UNUSED_TEST_DEPLOYMENT_BINDING', () => {
    it('adds @Lazy() on deferred @Startup classes and @Produces members across import styles', () => {
      const ws = createWorkspace();
      const editor = new TestDeploymentEditorHarness(ws);
      expect(editor.languageService.getSupportedCodeFixes()).toContain(
        String(CDI_DIAGNOSTIC_CODES.DEFERRED_STARTUP_REQUIRES_LAZY)
      );
      expect(editor.languageService.getSupportedCodeFixes()).toContain(
        String(CDI_DIAGNOSTIC_CODES.UNUSED_TEST_DEPLOYMENT_BINDING)
      );

      const warmupFile = editor.updateBuffer(
        'src/deferred-warmup.ts',
        [
          "import { Produces, Singleton, Startup } from '@sateen/cdi';",
          "@Singleton()\n@Startup({ phase: 'idle' })\nexport class DeferredSearchIndexWarmup {}",
          "@Singleton()\nexport class TelemetryProducerHost {\n  @Produces()\n  @Singleton()\n  @Startup({ phase: 'background' })\n  public buildDeferredExporter(): string { return 'exporter'; }\n}"
        ].join('\n\n')
      );

      expect(
        editor.languageService.getCodeFixesAtPosition(
          warmupFile,
          0,
          5,
          [CDI_DIAGNOSTIC_CODES.DEFERRED_STARTUP_REQUIRES_LAZY],
          {},
          {}
        )
      ).toEqual([]);

      const classDiag = editor.getCdiDiagnostics(warmupFile)[0] as ts.Diagnostic;
      const classFixes = editor.getCodeFixesForDiagnostic(warmupFile, classDiag);
      expect(classFixes.map(f => f.description)).toEqual([
        'Add @Lazy() to keep deferred @Startup bean out of initial bundle'
      ]);
      editor.applyCodeFix(classFixes[0]);
      expect(editor.readBuffer(warmupFile)).toContain(
        "import { Produces, Singleton, Startup, Lazy } from '@sateen/cdi';"
      );
      expect(editor.readBuffer(warmupFile)).toContain(
        "@Lazy()\n@Singleton()\n@Startup({ phase: 'idle' })\nexport class DeferredSearchIndexWarmup"
      );

      const memberDiag = editor.getCdiDiagnostics(warmupFile)[0] as ts.Diagnostic;
      editor.applyCodeFix(editor.getCodeFixesForDiagnostic(warmupFile, memberDiag)[0]);
      expect(editor.readBuffer(warmupFile)).toContain('  @Lazy()\n  @Produces()');

      const aliasedFile = editor.updateBuffer(
        'src/aliased-deferred.ts',
        "import { Lazy as CdiLazy, Singleton, Startup } from '@sateen/cdi';\nvoid CdiLazy;\n@Singleton()\n@Startup({ phase: 'idle' })\nexport class DeferredAliasedWarmup {}\n"
      );
      editor.applyCodeFix(editor.getCodeFixesForDiagnostic(aliasedFile, editor.getCdiDiagnostics(aliasedFile)[0])[0]);
      expect(editor.readBuffer(aliasedFile)).toContain('@CdiLazy()\n@Singleton()');

      const nsFile = editor.updateBuffer(
        'src/ns-deferred.ts',
        "import * as cdi from '@sateen/cdi';\n@cdi.Singleton()\n@cdi.Startup({ phase: 'background' })\nexport class DeferredNsWarmup {}\n"
      );
      editor.applyCodeFix(editor.getCodeFixesForDiagnostic(nsFile, editor.getCdiDiagnostics(nsFile)[0])[0]);
      expect(editor.readBuffer(nsFile)).toContain('@cdi.Lazy()\n@cdi.Singleton()');

      const otherImportFile = editor.updateBuffer(
        'src/other-import-deferred.ts',
        "import path from 'node:path';\nvoid path;\n/**\n * @singleton\n * @startup idle\n */\nexport class DeferredWithOtherImport {}\n"
      );
      editor.applyCodeFix(
        editor.getCodeFixesForDiagnostic(otherImportFile, editor.getCdiDiagnostics(otherImportFile)[0])[0]
      );
      expect(editor.readBuffer(otherImportFile)).toContain("import { Lazy } from '@sateen/cdi';");

      const bareJsDocFile = editor.updateBuffer(
        'src/jsdoc-deferred.ts',
        '/**\n * @singleton\n * @startup idle\n */\nexport class DeferredJsDocWarmup {}\n'
      );
      editor.applyCodeFix(
        editor.getCodeFixesForDiagnostic(bareJsDocFile, editor.getCdiDiagnostics(bareJsDocFile)[0])[0]
      );
      expect(editor.readBuffer(bareJsDocFile)).toContain(
        ' * @startup idle\n */\n@Lazy()\nexport class DeferredJsDocWarmup'
      );
    });

    it('applies Remove, Move to .addRoots, and Add implements Quick Fixes on UNUSED_TEST_DEPLOYMENT_BINDING diagnostics', () => {
      const ws = createWorkspace();
      const editor = new TestDeploymentEditorHarness(ws);
      const gatewaySrc = editor.updateBuffer(
        'src/gateway.ts',
        [
          "import { type CdiExternals, type Named, Singleton } from '@sateen/cdi';",
          "export interface AppExternals extends CdiExternals { readonly region: Named<string, 'region'>; }",
          'export interface PaymentGateway { charge(cents: number): string; }',
          'export interface AuditSink { flush(): void; }',
          '@Singleton() export class StripeGateway implements PaymentGateway { public charge(c: number): string { return String(c); } }',
          'export class CrossFileFakeGateway { public charge(c: number): string { return String(c); } }',
          "@Singleton() export class CheckoutService { public constructor(public readonly gw: PaymentGateway, public readonly region: Named<string, 'region'>) {} }"
        ].join('\n')
      );

      const siblingFakeSrc = editor.updateBuffer(
        'src/sibling-fake.ts',
        'export abstract class BaseStub {}\nexport class SiblingFakeGateway extends BaseStub { public charge(c: number): string { return String(c); } }\n'
      );
      const diskOnlySrc = ws.writeFile(
        'src/disk-only-bean.ts',
        "import { Singleton } from '@sateen/cdi';\n@Singleton() export class DiskOnlyBean {}\n"
      );

      const fixTestFile = editor.updateBuffer(
        'tests/quick-fixes.test.ts',
        [
          "import { Priority, Singleton } from '@sateen/cdi';",
          "import { TestDeployment } from '@sateen/test-harness';",
          "import { type AuditSink, CheckoutService, CrossFileFakeGateway, StripeGateway } from '../src/gateway';",
          "import { SiblingFakeGateway } from '../src/sibling-fake';",
          'abstract class BaseGatewayStub {}',
          '@Priority(10) class LocalFakeGateway extends BaseGatewayStub implements AuditSink { public flush(): void {} public charge(c: number): string { return String(c); } }',
          '@Singleton() class ExtraFirstBean {}',
          '@Singleton() class ExtraLastBean {}',
          '@Singleton() class IntentionalSideEffectBean {}',
          'export async function runQuickFixScenarios(): Promise<void> {',
          '  const dep = await TestDeployment.create()',
          '    .addClasses(ExtraFirstBean, CheckoutService, StripeGateway, IntentionalSideEffectBean, ExtraLastBean)',
          '    .addAlternatives(LocalFakeGateway, SiblingFakeGateway)',
          "    .bindExternal('region', 'us-east')",
          "    .bindExternal('staleSingleKey', 'unused')",
          "    .bindExternals({ staleFirstProp: 1, region: 'us-east', staleLastProp: 2 })",
          '    .boot();',
          '  dep.get(CheckoutService);',
          '  const singleCallDep = await TestDeployment.create()',
          '    .addClasses(IntentionalSideEffectBean)',
          '    .addClasses(CheckoutService, StripeGateway)',
          '    .addAlternatives(CrossFileFakeGateway)',
          '    .bindExternals({ onlyStaleProp: true })',
          "    .bindExternal('region', 'eu')",
          '    .boot();',
          '  singleCallDep.get(CheckoutService);',
          '}'
        ].join('\n')
      );

      const session = new CdiIdeDiagnosticsSession(ws.rootDir, { tsModule: ts });
      const openPaths = [gatewaySrc, siblingFakeSrc, fixTestFile];
      const snap = {
        versionKey: 'v1',
        getFile: (p: string) => {
          const resolved = path.resolve(p);
          return openPaths.includes(resolved)
            ? { canonicalPath: resolved, sourceText: editor.readBuffer(resolved), isDeclarationFile: false }
            : undefined;
        },
        listOpenFiles: () => [
          ...openPaths.map(p => ({ canonicalPath: p, sourceText: editor.readBuffer(p), isDeclarationFile: false })),
          { canonicalPath: path.join(ws.rootDir, 'src/ambient.d.ts'), sourceText: '', isDeclarationFile: false },
          { canonicalPath: path.join(ws.rootDir, 'src/flagged-decl.ts'), sourceText: '', isDeclarationFile: true }
        ]
      };
      expect(
        session.getOpenFilesDiagnostics(snap).get(`${fs.realpathSync(ws.rootDir)}/tests/quick-fixes.test.ts`)?.length
      ).toBeGreaterThan(0);
      expect(session.getDiagnostics(snap, diskOnlySrc)).toEqual([]);
      expect(session.getDiagnostics(snap, path.join(ws.rootDir, 'scripts/untracked.ts'))).toEqual([]);
      ws.writeFile('scripts/untracked.ts', 'export const x = 1;\n');
      expect(session.getDiagnostics(snap, path.join(ws.rootDir, 'scripts/untracked.ts'))).toEqual([]);
      expect(session.getCodeFixes(snap, { filePath: fixTestFile, start: 0, end: 5 })).toEqual([]);
      const validClsOffset = editor.readBuffer(fixTestFile).indexOf('CheckoutService, StripeGateway');
      expect(
        editor.languageService.getCodeFixesAtPosition(
          fixTestFile,
          validClsOffset,
          validClsOffset + 5,
          [CDI_DIAGNOSTIC_CODES.UNUSED_TEST_DEPLOYMENT_BINDING],
          {},
          {}
        )
      ).toEqual([]);

      let diags = editor.getCdiDiagnostics(fixTestFile);
      const siblingFixes = editor.getCodeFixesForDiagnostic(
        fixTestFile,
        diags.find(d => editor.sliceSpan(d) === 'SiblingFakeGateway') as ts.Diagnostic
      );
      editor.applyCodeFix(
        siblingFixes.find(f => f.description.includes("Add 'implements PaymentGateway'")) as ts.CodeFixAction
      );
      expect(editor.readBuffer(siblingFakeSrc)).toContain("import { type PaymentGateway } from './gateway';");
      expect(editor.readBuffer(siblingFakeSrc)).toContain(
        'export class SiblingFakeGateway extends BaseStub implements PaymentGateway {'
      );

      diags = editor.getCdiDiagnostics(fixTestFile);
      const localAltFixes = editor.getCodeFixesForDiagnostic(
        fixTestFile,
        diags.find(d => editor.sliceSpan(d) === 'LocalFakeGateway') as ts.Diagnostic
      );
      expect(localAltFixes.map(f => f.description)).toEqual([
        "Remove unused 'LocalFakeGateway' from TestDeployment call",
        "Add 'implements PaymentGateway' to 'LocalFakeGateway'"
      ]);
      editor.applyCodeFix(localAltFixes[1]);
      expect(editor.readBuffer(fixTestFile)).toContain(
        'class LocalFakeGateway extends BaseGatewayStub implements AuditSink, PaymentGateway {'
      );

      diags = editor.getCdiDiagnostics(fixTestFile);
      const crossAltFixes = editor.getCodeFixesForDiagnostic(
        fixTestFile,
        diags.find(d => editor.sliceSpan(d) === 'CrossFileFakeGateway') as ts.Diagnostic
      );
      editor.applyCodeFix(
        crossAltFixes.find(f => f.description.includes("Add 'implements PaymentGateway'")) as ts.CodeFixAction
      );
      expect(editor.readBuffer(gatewaySrc)).toContain('export class CrossFileFakeGateway implements PaymentGateway {');

      for (let round = 0; round < 2; round += 1) {
        diags = editor.getCdiDiagnostics(fixTestFile);
        const sideDiag = diags.find(d => editor.sliceSpan(d) === 'IntentionalSideEffectBean') as ts.Diagnostic;
        const moveFix = editor
          .getCodeFixesForDiagnostic(fixTestFile, sideDiag)
          .find(f => f.description.startsWith('Move ')) as ts.CodeFixAction;
        editor.applyCodeFix(moveFix);
      }
      expect(editor.readBuffer(fixTestFile)).toContain('.addRoots(IntentionalSideEffectBean)');

      while (true) {
        const remaining = editor.getCdiDiagnostics(fixTestFile);
        if (remaining.length === 0) {
          break;
        }
        const removeFix = editor
          .getCodeFixesForDiagnostic(fixTestFile, remaining[0])
          .find(f => f.description.startsWith('Remove unused ')) as ts.CodeFixAction;
        editor.applyCodeFix(removeFix);
      }
      expect(editor.getCdiDiagnostics(fixTestFile)).toHaveLength(0);
    });
  });
});
