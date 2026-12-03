/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CDI_DIAGNOSTIC_CODES,
  CdiIdeDiagnosticsSession,
  type CdiIdeFileEntry,
  type CdiIdeWorkspaceSnapshot
} from '../src/ts-plugin';

class InMemoryIdeSnapshot implements CdiIdeWorkspaceSnapshot {
  private readonly files = new Map<string, string>();
  private revision = 0;

  public constructor(private readonly rootDir: string) {}

  public get versionKey(): string {
    return `rev:${this.revision}`;
  }

  public setFile(relPath: string, sourceText: string): string {
    const absPath = path.join(this.rootDir, relPath);
    this.files.set(absPath, sourceText);
    this.revision += 1;
    return absPath;
  }

  public getFile(canonicalPath: string): CdiIdeFileEntry | undefined {
    const text = this.files.get(canonicalPath);
    return text !== undefined ? { canonicalPath, sourceText: text, isDeclarationFile: false } : undefined;
  }

  public listOpenFiles(): readonly CdiIdeFileEntry[] {
    return [...this.files.entries()].map(([canonicalPath, sourceText]) => ({
      canonicalPath,
      sourceText,
      isDeclarationFile: false
    }));
  }
}

describe('TestDeployment .expectFailure(...) static IDE suppression and .resolve(...) usage tracking', () => {
  const tempRoots: string[] = [];

  const createWorkspace = (): { readonly rootDir: string; readonly snapshot: InMemoryIdeSnapshot } => {
    const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sateen-cdi-expect-failure-')));
    tempRoots.push(rootDir);
    fs.writeFileSync(
      path.join(rootDir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext' } }),
      'utf8'
    );
    return { rootDir, snapshot: new InMemoryIdeSnapshot(rootDir) };
  };

  afterEach(() => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('suppresses only diagnostics matching .expectFailure(...) across string, numeric, property access, and array forms while surfacing unmatched codes', () => {
    const { rootDir, snapshot } = createWorkspace();
    const session = new CdiIdeDiagnosticsSession(rootDir, { tsModule: ts });

    snapshot.setFile(
      'src/order-domain.ts',
      [
        "import { type CdiExternals, type Named, Singleton } from '@sateen/cdi';",
        "export interface AppExternals extends CdiExternals { readonly apiKey: Named<string, 'apiKey'>; }",
        'export interface PaymentGateway { charge(cents: number): string; }',
        '@Singleton() export class StripeGateway implements PaymentGateway { public charge(c: number): string { return String(c); } }',
        '@Singleton() export class AdyenGateway implements PaymentGateway { public charge(c: number): string { return String(c); } }',
        '@Singleton() export class OrderProcessor { public constructor(public readonly gateway: PaymentGateway) {} }',
        "@Singleton() export class ExternalConsumer { public constructor(public readonly apiKey: Named<string, 'apiKey'>) {} }",
        '@Singleton() export class CycleAlpha { public constructor(public readonly beta: CycleBeta) {} }',
        '@Singleton() export class CycleBeta { public constructor(public readonly alpha: CycleAlpha) {} }'
      ].join('\n')
    );

    const suppressedTestFile = snapshot.setFile(
      'tests/expect-failure-suppressed.test.ts',
      [
        "import { CDI_DIAGNOSTIC_CODES } from '@sateen/cdi/ts-plugin';",
        "import { TestDeployment } from '@sateen/test-harness';",
        'import {',
        '  AdyenGateway, CycleAlpha, CycleBeta, ExternalConsumer, OrderProcessor, StripeGateway',
        "} from '../src/order-domain';",
        'class UnusedFakeGateway { public charge(c: number): string { return String(c); } }',
        'export async function verifyExpectedFailures(): Promise<void> {',
        "  await TestDeployment.create().addClasses(OrderProcessor).expectFailure('MISSING_BINDING');",
        '  await TestDeployment.create().addClasses(OrderProcessor).expectFailure(96501);',
        '  await TestDeployment.create().addClasses(OrderProcessor).expectFailure((96501));',
        '  await TestDeployment.create().addClasses(OrderProcessor, StripeGateway, AdyenGateway).expectFailure(CDI_DIAGNOSTIC_CODES.AMBIGUOUS_BINDING);',
        "  await TestDeployment.create().addClasses(CycleAlpha, CycleBeta).expectFailure(['MISSING_BINDING', 96502, CDI_DIAGNOSTIC_CODES.CIRCULAR_DEPENDENCY] as const);",
        "  await TestDeployment.create().addClasses(ExternalConsumer).expectFailure('MISSING_BINDING');",
        "  await TestDeployment.create().addClasses(OrderProcessor, StripeGateway).addAlternatives(UnusedFakeGateway).expectFailure(['MISSING_BINDING', 96527]);",
        '}'
      ].join('\n')
    );

    expect(session.getDiagnostics(snapshot, suppressedTestFile)).toEqual([]);

    const unmatchedSource = [
      "import { CDI_DIAGNOSTIC_CODES } from '@sateen/cdi/ts-plugin';",
      "import { TestDeployment } from '@sateen/test-harness';",
      'import {',
      '  AdyenGateway, ExternalConsumer, OrderProcessor, StripeGateway',
      "} from '../src/order-domain';",
      'class UnusedFakeGateway { public charge(c: number): string { return String(c); } }',
      'const otherCodes = { MISSING_BINDING: 96501 };',
      'function getCodes(): { readonly MISSING_BINDING: number } { return otherCodes; }',
      'export async function verifyUnmatchedFailures(dynamicCode: string): Promise<void> {',
      "  const err1 = await TestDeployment.create().addClasses(OrderProcessor, StripeGateway, AdyenGateway).expectFailure('MISSING_BINDING');",
      '  void err1;',
      "  const err2 = await TestDeployment.create().addClasses(OrderProcessor, StripeGateway).addAlternatives(UnusedFakeGateway).bindExternal('unusedExt', 1).expectFailure('MISSING_BINDING');",
      '  void err2;',
      "  await TestDeployment.create().addClasses(ExternalConsumer).expectFailure('AMBIGUOUS_BINDING');",
      "  await TestDeployment.create().addClasses(OrderProcessor).expectFailure('NOT_A_REAL_CODE');",
      '  await TestDeployment.create().addClasses(OrderProcessor).expectFailure(99999);',
      '  await TestDeployment.create().addClasses(OrderProcessor).expectFailure(CDI_DIAGNOSTIC_CODES.UNKNOWN_CODE);',
      '  await TestDeployment.create().addClasses(OrderProcessor).expectFailure(otherCodes.MISSING_BINDING);',
      '  await TestDeployment.create().addClasses(OrderProcessor).expectFailure(getCodes().MISSING_BINDING);',
      '  await TestDeployment.create().addClasses(OrderProcessor).expectFailure(dynamicCode);',
      '}'
    ].join('\n');
    const unmatchedTestFile = snapshot.setFile('tests/expect-failure-unmatched.test.ts', unmatchedSource);

    const unmatchedDiags = session.getDiagnostics(snapshot, unmatchedTestFile);
    const summary = unmatchedDiags.map(diag => ({
      code: diag.code,
      errorCode: diag.errorCode,
      span: unmatchedSource.slice(diag.start, diag.start + diag.length)
    }));

    expect(summary.some(item => item.code === CDI_DIAGNOSTIC_CODES.AMBIGUOUS_BINDING)).toBe(true);
    expect(
      summary.some(
        item => item.code === CDI_DIAGNOSTIC_CODES.UNUSED_TEST_DEPLOYMENT_BINDING && item.span === 'UnusedFakeGateway'
      )
    ).toBe(true);
    expect(
      summary.some(
        item => item.code === CDI_DIAGNOSTIC_CODES.UNUSED_TEST_DEPLOYMENT_BINDING && item.span === "'unusedExt'"
      )
    ).toBe(true);
    expect(
      summary.filter(item => item.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING && item.span === 'ExternalConsumer')
    ).toHaveLength(1);
    expect(
      summary.filter(item => item.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING && item.span === 'OrderProcessor')
    ).toHaveLength(6);
  });

  it('isolates .expectFailure suppression per chain and tracks deployment.resolve(...) tokens to prevent false unused warnings', () => {
    const { rootDir, snapshot } = createWorkspace();
    const session = new CdiIdeDiagnosticsSession(rootDir, { tsModule: ts });

    snapshot.setFile(
      'src/checkout-domain.ts',
      [
        "import { Singleton } from '@sateen/cdi';",
        'export interface PaymentGateway { charge(cents: number): string; }',
        '@Singleton() export class StripeGateway implements PaymentGateway { public charge(c: number): string { return String(c); } }',
        '@Singleton() export class CheckoutService { public constructor(public readonly gateway: PaymentGateway) {} }',
        '@Singleton() export class AuditService {}'
      ].join('\n')
    );

    const isolatedSource = [
      "import { TestDeployment } from '@sateen/test-harness';",
      "import { AuditService, CheckoutService, StripeGateway } from '../src/checkout-domain';",
      'export async function verifyIsolationAndResolve(dynamicMap: Record<string, unknown>, extraTokens: Record<string, unknown>, getToken: () => unknown): Promise<void> {',
      "  await TestDeployment.create().addClasses(CheckoutService).expectFailure('MISSING_BINDING');",
      '  await TestDeployment.create().addClasses(CheckoutService).boot();',
      '  const resolvedDep = await TestDeployment.create().addClasses(StripeGateway, CheckoutService, AuditService).boot();',
      '  const { checkout, AuditService: audit } = resolvedDep.resolve({ checkout: CheckoutService, AuditService });',
      '  void checkout;',
      '  void audit;',
      '  const spreadDep = await TestDeployment.create().addClasses(AuditService).boot();',
      '  spreadDep.resolve({ ...extraTokens });',
      '  const dynPropDep = await TestDeployment.create().addClasses(AuditService).boot();',
      '  dynPropDep.resolve({ audit: getToken() });',
      '  const dynArgDep = await TestDeployment.create().addClasses(AuditService).boot();',
      '  dynArgDep.resolve(dynamicMap);',
      '}'
    ].join('\n');
    const testFile = snapshot.setFile('tests/isolation-and-resolve.test.ts', isolatedSource);

    const diags = session.getDiagnostics(snapshot, testFile);
    expect(diags).toHaveLength(1);
    expect(diags[0]?.code).toBe(CDI_DIAGNOSTIC_CODES.MISSING_BINDING);
    const bootLineOffset = isolatedSource.indexOf('await TestDeployment.create().addClasses(CheckoutService).boot();');
    expect(diags[0]?.start).toBeGreaterThan(bootLineOffset);
  });
});
