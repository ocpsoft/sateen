/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { CDI_DIAGNOSTIC_CODES } from '@sateen/cdi/ts-plugin';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalPathToFileUri } from '../src/documents/lsp-document-store';
import { LspOffsetConverter } from '../src/mapping/lsp-offset-converter';
import type { LspJsonObject } from '../src/models/lsp-jsonrpc-models';
import type { LspPublishDiagnosticsParams } from '../src/models/lsp-protocol-models';
import { createCdiLspServer } from '../src/server/cdi-lsp-server';
import { createTrackedTempWorkspace } from './lsp-test-fixtures';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('CdiLspServer TestDeployment .expectFailure(...) targeted diagnostic suppression', () => {
  it('suppresses matched expected failures while publishing unmatched deployment and unused-binding diagnostics, updating live on didChange', () => {
    const ws = createTrackedTempWorkspace(tempDirs, 'sateen-lsp-expect-fail-');
    const converter = new LspOffsetConverter();

    const domainText = [
      "import { Singleton } from '@sateen/cdi';",
      'export interface PaymentGateway { charge(cents: number): string; }',
      '@Singleton() export class StripeGateway implements PaymentGateway { public charge(c: number): string { return String(c); } }',
      '@Singleton() export class AdyenGateway implements PaymentGateway { public charge(c: number): string { return String(c); } }',
      '@Singleton() export class OrderProcessor { public constructor(public readonly gateway: PaymentGateway) {} }'
    ].join('\n');
    const domainFile = ws.write('src/payment-domain.ts', domainText);

    const specText = [
      "import { CDI_DIAGNOSTIC_CODES } from '@sateen/cdi/ts-plugin';",
      "import { TestDeployment } from '@sateen/test-harness';",
      "import { AdyenGateway, OrderProcessor, StripeGateway } from '../src/payment-domain';",
      'class UnusedFakeGateway { public charge(c: number): string { return String(c); } }',
      'export async function verifyExpectFailureInLsp(): Promise<void> {',
      "  await TestDeployment.create().addClasses(OrderProcessor).expectFailure('MISSING_BINDING');",
      '  await TestDeployment.create().addClasses(OrderProcessor, StripeGateway, AdyenGateway).expectFailure(CDI_DIAGNOSTIC_CODES.AMBIGUOUS_BINDING);',
      "  await TestDeployment.create().addClasses(OrderProcessor).expectFailure(['MISSING_BINDING', 96502]);",
      "  await TestDeployment.create().addClasses(OrderProcessor).expectFailure('AMBIGUOUS_BINDING');",
      "  await TestDeployment.create().addClasses(OrderProcessor, StripeGateway).addAlternatives(UnusedFakeGateway).expectFailure('MISSING_BINDING');",
      '}'
    ].join('\n');
    const specFile = ws.write('tests/expect-failure.spec.ts', specText);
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
      params: { textDocument: { uri: domainUri, languageId: 'typescript', version: 1, text: domainText } }
    });
    server.receiveMessage({
      jsonrpc: '2.0',
      method: 'textDocument/didOpen',
      params: { textDocument: { uri: specUri, languageId: 'typescript', version: 1, text: specText } }
    });

    const latestFor = (uri: string): LspPublishDiagnosticsParams => {
      const matches = outgoing
        .filter(m => m.method === 'textDocument/publishDiagnostics')
        .map(m => m.params as LspPublishDiagnosticsParams)
        .filter(p => p.uri === uri);
      return matches.at(-1) as LspPublishDiagnosticsParams;
    };

    const initialPublished = latestFor(specUri);
    expect(initialPublished.diagnostics).toHaveLength(2);
    expect(initialPublished.diagnostics.map(d => d.code).sort()).toEqual(
      [CDI_DIAGNOSTIC_CODES.MISSING_BINDING, CDI_DIAGNOSTIC_CODES.UNUSED_TEST_DEPLOYMENT_BINDING].sort()
    );

    const mismatchNeedle = ".expectFailure('AMBIGUOUS_BINDING')";
    const mismatchStart = specText.indexOf(mismatchNeedle);
    server.receiveMessage({
      jsonrpc: '2.0',
      method: 'textDocument/didChange',
      params: {
        textDocument: { uri: specUri, version: 2 },
        contentChanges: [
          {
            range: converter.spanToRange(specText, mismatchStart, mismatchNeedle.length),
            text: '.expectFailure(96501)'
          }
        ]
      }
    });

    const updatedPublished = latestFor(specUri);
    expect(updatedPublished.diagnostics).toHaveLength(1);
    expect(updatedPublished.diagnostics[0]?.code).toBe(CDI_DIAGNOSTIC_CODES.UNUSED_TEST_DEPLOYMENT_BINDING);
    server.dispose();
  });
});
