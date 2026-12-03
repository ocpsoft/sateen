/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import initSateenPlugin, {
  CDI_DIAGNOSTIC_CODES,
  CdiIdeDiagnosticsSession,
  type CdiIdeFileEntry,
  type CdiIdeWorkspaceSnapshot
} from '@sateen/cdi/ts-plugin';
import {
  canonicalPathToFileUri,
  type LspJsonObject,
  LspOffsetConverter,
  type LspPublishDiagnosticsParams
} from '@sateen/lsp';
import { createCdiLspServer } from '@sateen/lsp/server';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

class TckIdeSnapshot implements CdiIdeWorkspaceSnapshot {
  private readonly files = new Map<string, string>();
  private revision = 0;

  public constructor(private readonly rootDir: string) {}

  public get versionKey(): string {
    return `tck-rev:${this.revision}`;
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

describe('TestDeployment .expectFailure(...) IDE Suppression across ts-plugin and @sateen/lsp', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-expect-failure-ide-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  it('suppresses only matched diagnostic codes in CdiIdeDiagnosticsSession and ts-plugin LanguageService while surfacing unmatched errors and tracking .resolve(...)', () => {
    const ws = createWorkspace();
    const realRoot = fs.realpathSync(ws.rootDir);
    const snapshot = new TckIdeSnapshot(realRoot);
    const session = new CdiIdeDiagnosticsSession(realRoot, { tsModule: ts });

    const domainSource = [
      "import { type CdiExternals, type Named, Singleton } from '@sateen/cdi';",
      "export interface BillingExternals extends CdiExternals { readonly billingKey: Named<string, 'billingKey'>; }",
      'export interface PaymentGateway { charge(cents: number): string; }',
      '@Singleton() export class StripeGateway implements PaymentGateway { public charge(c: number): string { return String(c); } }',
      '@Singleton() export class AdyenGateway implements PaymentGateway { public charge(c: number): string { return String(c); } }',
      '@Singleton() export class OrderProcessor { public constructor(public readonly gateway: PaymentGateway) {} }',
      "@Singleton() export class BillingClient { public constructor(public readonly billingKey: Named<string, 'billingKey'>) {} }",
      '@Singleton() export class AuditLogger {}',
      '@Singleton() export class CycleAlpha { public constructor(public readonly beta: CycleBeta) {} }',
      '@Singleton() export class CycleBeta { public constructor(public readonly alpha: CycleAlpha) {} }'
    ].join('\n');
    const domainFile = snapshot.setFile('src/billing-domain.ts', domainSource);

    const matchedSpec = [
      "import { CDI_DIAGNOSTIC_CODES } from '@sateen/cdi/ts-plugin';",
      "import { TestDeployment } from '@sateen/test-harness';",
      'import {',
      '  AdyenGateway, AuditLogger, BillingClient, CycleAlpha, CycleBeta, OrderProcessor, StripeGateway',
      "} from '../src/billing-domain';",
      'class UnusedFakeGateway { public charge(c: number): string { return String(c); } }',
      'export async function verifyMatchedExpectFailure(dynamicMap: Record<string, unknown>, extraTokens: Record<string, unknown>, getToken: () => unknown): Promise<void> {',
      "  await TestDeployment.create().addClasses(OrderProcessor).expectFailure('MISSING_BINDING');",
      '  await TestDeployment.create().addClasses(OrderProcessor).expectFailure(96501);',
      '  await TestDeployment.create().addClasses(OrderProcessor).expectFailure((96501));',
      '  await TestDeployment.create().addClasses(OrderProcessor, StripeGateway, AdyenGateway).expectFailure(CDI_DIAGNOSTIC_CODES.AMBIGUOUS_BINDING);',
      "  await TestDeployment.create().addClasses(CycleAlpha, CycleBeta).expectFailure(['MISSING_BINDING', 96502, CDI_DIAGNOSTIC_CODES.CIRCULAR_DEPENDENCY] as const);",
      "  await TestDeployment.create().addClasses(BillingClient).expectFailure('MISSING_BINDING');",
      "  await TestDeployment.create().addClasses(OrderProcessor, StripeGateway).addAlternatives(UnusedFakeGateway).expectFailure(['MISSING_BINDING', 96527]);",
      '  const resolvedDep = await TestDeployment.create().addClasses(StripeGateway, OrderProcessor, AuditLogger).boot();',
      '  const { processor, AuditLogger: audit } = resolvedDep.resolve({ processor: OrderProcessor, AuditLogger });',
      '  void processor;',
      '  void audit;',
      '  const spreadDep = await TestDeployment.create().addClasses(AuditLogger).boot();',
      '  spreadDep.resolve({ ...extraTokens });',
      '  const dynPropDep = await TestDeployment.create().addClasses(AuditLogger).boot();',
      '  dynPropDep.resolve({ audit: getToken() });',
      '  const dynArgDep = await TestDeployment.create().addClasses(AuditLogger).boot();',
      '  dynArgDep.resolve(dynamicMap);',
      '}'
    ].join('\n');
    const matchedTestFile = snapshot.setFile('tests/matched-expect-failure.test.ts', matchedSpec);

    expect(session.getDiagnostics(snapshot, matchedTestFile)).toEqual([]);

    const unmatchedSpec = [
      "import { CDI_DIAGNOSTIC_CODES } from '@sateen/cdi/ts-plugin';",
      "import { TestDeployment } from '@sateen/test-harness';",
      "import { AdyenGateway, BillingClient, OrderProcessor, StripeGateway } from '../src/billing-domain';",
      'class UnusedFakeGateway { public charge(c: number): string { return String(c); } }',
      'const customCodes = { MISSING_BINDING: 96501 };',
      'function getCustomCodes(): { readonly MISSING_BINDING: number } { return customCodes; }',
      'export async function verifyUnmatchedAndPerChainIsolation(dynamicCode: string): Promise<void> {',
      "  const err = await TestDeployment.create().addClasses(OrderProcessor, StripeGateway, AdyenGateway).expectFailure('MISSING_BINDING');",
      '  void err;',
      "  await TestDeployment.create().addClasses(OrderProcessor, StripeGateway).addAlternatives(UnusedFakeGateway).bindExternal('staleExt', 1).expectFailure('MISSING_BINDING');",
      "  await TestDeployment.create().addClasses(BillingClient).expectFailure('AMBIGUOUS_BINDING');",
      "  await TestDeployment.create().addClasses(OrderProcessor).expectFailure('INVALID_KEY');",
      '  await TestDeployment.create().addClasses(OrderProcessor).expectFailure(99999);',
      '  await TestDeployment.create().addClasses(OrderProcessor).expectFailure(CDI_DIAGNOSTIC_CODES.UNKNOWN_KEY);',
      '  await TestDeployment.create().addClasses(OrderProcessor).expectFailure(customCodes.MISSING_BINDING);',
      '  await TestDeployment.create().addClasses(OrderProcessor).expectFailure(getCustomCodes().MISSING_BINDING);',
      '  await TestDeployment.create().addClasses(OrderProcessor).expectFailure(dynamicCode);',
      "  await TestDeployment.create().addClasses(OrderProcessor).expectFailure('MISSING_BINDING');",
      '  await TestDeployment.create().addClasses(OrderProcessor).boot();',
      '}'
    ].join('\n');
    const unmatchedTestFile = snapshot.setFile('tests/unmatched-expect-failure.test.ts', unmatchedSpec);

    const unmatchedDiags = session.getDiagnostics(snapshot, unmatchedTestFile);
    expect(unmatchedDiags.some(d => d.code === CDI_DIAGNOSTIC_CODES.AMBIGUOUS_BINDING)).toBe(true);
    expect(
      unmatchedDiags.some(
        d =>
          d.code === CDI_DIAGNOSTIC_CODES.UNUSED_TEST_DEPLOYMENT_BINDING &&
          unmatchedSpec.slice(d.start, d.start + d.length) === 'UnusedFakeGateway'
      )
    ).toBe(true);
    expect(
      unmatchedDiags.some(
        d =>
          d.code === CDI_DIAGNOSTIC_CODES.UNUSED_TEST_DEPLOYMENT_BINDING &&
          unmatchedSpec.slice(d.start, d.start + d.length) === "'staleExt'"
      )
    ).toBe(true);
    expect(
      unmatchedDiags.filter(
        d =>
          d.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING &&
          unmatchedSpec.slice(d.start, d.start + d.length) === 'BillingClient'
      )
    ).toHaveLength(1);
    expect(
      unmatchedDiags.filter(
        d =>
          d.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING &&
          unmatchedSpec.slice(d.start, d.start + d.length) === 'OrderProcessor'
      )
    ).toHaveLength(7);

    const buffers = new Map<string, string>([
      [domainFile, domainSource],
      [matchedTestFile, matchedSpec]
    ]);
    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => [...buffers.keys()],
      getScriptVersion: () => '1',
      getScriptSnapshot: fileName => {
        const text = buffers.get(path.resolve(fileName));
        return text !== undefined ? ts.ScriptSnapshot.fromString(text) : undefined;
      },
      getCurrentDirectory: () => realRoot,
      getCompilationSettings: () => ({ target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, strict: true }),
      getDefaultLibFileName: opts => ts.getDefaultLibFilePath(opts),
      fileExists: fileName => buffers.has(path.resolve(fileName)) || fs.existsSync(path.resolve(fileName)),
      readFile: fileName =>
        buffers.get(path.resolve(fileName)) ??
        (fs.existsSync(path.resolve(fileName)) ? fs.readFileSync(path.resolve(fileName), 'utf8') : undefined)
    };
    const ls = initSateenPlugin({ typescript: ts }).create({
      languageService: ts.createLanguageService(host, ts.createDocumentRegistry()),
      languageServiceHost: host,
      project: { getCurrentDirectory: () => realRoot },
      config: {}
    } as unknown as ts.server.PluginCreateInfo);

    expect(ls.getSemanticDiagnostics(matchedTestFile).filter(d => d.source === '@sateen')).toEqual([]);
  });

  it('publishes only unmatched diagnostics for .expectFailure(...) chains through CdiLspServer and updates live on edit', () => {
    const ws = createWorkspace();
    const converter = new LspOffsetConverter();
    const domainSource = [
      "import { Singleton } from '@sateen/cdi';",
      'export interface InvoiceStore { save(id: string): void; }',
      '@Singleton() export class SqlInvoiceStore implements InvoiceStore { public save(_id: string): void {} }',
      '@Singleton() export class MemoryInvoiceStore implements InvoiceStore { public save(_id: string): void {} }',
      '@Singleton() export class InvoiceService { public constructor(public readonly store: InvoiceStore) {} }'
    ].join('\n');
    const domainFile = ws.writeFile('src/invoice-domain.ts', domainSource);

    const specSource = [
      "import { CDI_DIAGNOSTIC_CODES } from '@sateen/cdi/ts-plugin';",
      "import { TestDeployment } from '@sateen/test-harness';",
      "import { InvoiceService, MemoryInvoiceStore, SqlInvoiceStore } from '../src/invoice-domain';",
      'class UnusedFakeStore { public save(_id: string): void {} }',
      'export async function verifyLspExpectFailure(): Promise<void> {',
      "  await TestDeployment.create().addClasses(InvoiceService).expectFailure('MISSING_BINDING');",
      '  await TestDeployment.create().addClasses(InvoiceService, SqlInvoiceStore, MemoryInvoiceStore).expectFailure(96502);',
      "  await TestDeployment.create().addClasses(InvoiceService).expectFailure('AMBIGUOUS_BINDING');",
      "  await TestDeployment.create().addClasses(InvoiceService, SqlInvoiceStore).addAlternatives(UnusedFakeStore).expectFailure('MISSING_BINDING');",
      '}'
    ].join('\n');
    const specFile = ws.writeFile('tests/invoice-expect-failure.spec.ts', specSource);
    const domainUri = canonicalPathToFileUri(domainFile);
    const specUri = canonicalPathToFileUri(specFile);

    const server = createCdiLspServer({ rootDir: ws.rootDir });
    const outgoing: LspJsonObject[] = [];
    server.onOutgoingMessage(msg => outgoing.push(msg as LspJsonObject));
    server.receiveMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { rootUri: canonicalPathToFileUri(ws.rootDir) }
    });
    server.receiveMessage({
      jsonrpc: '2.0',
      method: 'textDocument/didOpen',
      params: { textDocument: { uri: domainUri, languageId: 'typescript', version: 1, text: domainSource } }
    });
    server.receiveMessage({
      jsonrpc: '2.0',
      method: 'textDocument/didOpen',
      params: { textDocument: { uri: specUri, languageId: 'typescript', version: 1, text: specSource } }
    });

    const latestFor = (uri: string): LspPublishDiagnosticsParams => {
      const published = outgoing
        .filter(msg => msg.method === 'textDocument/publishDiagnostics')
        .map(msg => msg.params as LspPublishDiagnosticsParams)
        .filter(p => p.uri === uri);
      return published.at(-1) as LspPublishDiagnosticsParams;
    };

    expect(
      latestFor(specUri)
        .diagnostics.map(d => d.code)
        .sort()
    ).toEqual([CDI_DIAGNOSTIC_CODES.MISSING_BINDING, CDI_DIAGNOSTIC_CODES.UNUSED_TEST_DEPLOYMENT_BINDING].sort());

    const needle = ".expectFailure('AMBIGUOUS_BINDING')";
    const offset = specSource.indexOf(needle);
    server.receiveMessage({
      jsonrpc: '2.0',
      method: 'textDocument/didChange',
      params: {
        textDocument: { uri: specUri, version: 2 },
        contentChanges: [
          {
            range: converter.spanToRange(specSource, offset, needle.length),
            text: '.expectFailure(CDI_DIAGNOSTIC_CODES.MISSING_BINDING)'
          }
        ]
      }
    });

    const afterFix = latestFor(specUri);
    expect(afterFix.diagnostics).toHaveLength(1);
    expect(afterFix.diagnostics[0]?.code).toBe(CDI_DIAGNOSTIC_CODES.UNUSED_TEST_DEPLOYMENT_BINDING);
    server.dispose();
  });
});
