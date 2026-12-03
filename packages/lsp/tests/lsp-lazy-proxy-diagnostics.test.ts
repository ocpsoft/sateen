/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { CDI_DIAGNOSTIC_CODES } from '@sateen/cdi/ts-plugin';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalPathToFileUri } from '../src/documents/lsp-document-store';
import type { LspCodeAction } from '../src/models/lsp-action-and-lifecycle-models';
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

describe('CdiLspServer 3-tier lazy proxy diagnostics, Quick Fixes, and expectFailure(96505) suppression', () => {
  it('surfaces 96505 offending-member diagnostics, transitions live to 96523 with all 3 Quick Fixes, and suppresses matched expectFailure(96505)', () => {
    const ws = createTrackedTempWorkspace(tempDirs, 'sateen-lsp-lazy-proxy-');
    ws.write(
      'package.json',
      JSON.stringify({
        name: 'lsp-lazy-proxy-app',
        dependencies: { '@angular/core': '^19.0.0' },
        cdi: { scan: ['src'], angular: { transform: true } }
      })
    );
    ws.write(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true
        }
      })
    );

    const contractsText = [
      "import { defineContract, Lazy, Singleton } from '@sateen/cdi';",
      'export interface AsyncDocumentExporter {',
      '  exportPdf(orderId: string): Promise<string>;',
      '}',
      "export const AsyncDocumentExporter = defineContract<AsyncDocumentExporter>('AsyncDocumentExporter');",
      '@Lazy()',
      '@Singleton()',
      'export class PdfDocumentExporter implements AsyncDocumentExporter {',
      '  public async exportPdf(orderId: string): Promise<string> {',
      '    return orderId;',
      '  }',
      '}',
      'export interface MixedDocumentExporter {',
      '  exportPdf(orderId: string): Promise<string>;',
      '  formatLabel(orderId: string): string;',
      '  readonly version: number;',
      '}',
      "export const MixedDocumentExporter = defineContract<MixedDocumentExporter>('MixedDocumentExporter');",
      '@Lazy()',
      '@Singleton()',
      'export class LegacyMixedExporter implements MixedDocumentExporter {',
      '  public readonly version = 2;',
      '  public async exportPdf(orderId: string): Promise<string> {',
      '    return orderId;',
      '  }',
      '  public formatLabel(orderId: string): string {',
      '    return orderId;',
      '  }',
      '}'
    ].join('\n');
    const contractsFile = ws.write('src/document-exporters.ts', contractsText);

    const cdiConsumerInvalidText = [
      "import { type AsyncProvider, Singleton } from '@sateen/cdi';",
      "import type { AsyncDocumentExporter, MixedDocumentExporter } from './document-exporters';",
      '@Singleton()',
      'export class ValidTransparentConsumer {',
      '  public constructor(private readonly exporter: AsyncDocumentExporter) {}',
      '}',
      '@Singleton()',
      'export class InvalidMixedLazyConsumer {',
      '  public constructor(private readonly mixed: MixedDocumentExporter) {}',
      '}',
      'export type KeepAsyncProviderImport = AsyncProvider<MixedDocumentExporter>;'
    ].join('\n');
    const cdiConsumerFile = ws.write('src/report-consumers.ts', cdiConsumerInvalidText);

    const angularComponentText = [
      "import { Component, inject } from '@angular/core';",
      "import { AsyncDocumentExporter, MixedDocumentExporter } from './document-exporters';",
      '@Component({ selector: "app-report-panel", template: "" })',
      'export class ReportPanelComponent {',
      '  readonly asyncExporter = inject(AsyncDocumentExporter);',
      '  readonly mixedExporter = inject(MixedDocumentExporter);',
      '}'
    ].join('\n');
    const angularComponentFile = ws.write('src/report-panel.component.ts', angularComponentText);

    const specText = [
      "import { TestDeployment } from '@sateen/test-harness';",
      "import { LegacyMixedExporter } from '../src/document-exporters';",
      "import { InvalidMixedLazyConsumer } from '../src/report-consumers';",
      'export async function verifyLazyExpectFailure(): Promise<void> {',
      '  await TestDeployment.create().addClasses(InvalidMixedLazyConsumer, LegacyMixedExporter).expectFailure(96505);',
      "  await TestDeployment.create().addClasses(InvalidMixedLazyConsumer, LegacyMixedExporter).expectFailure('EAGER_DEPENDENCY_ON_LAZY_BEAN');",
      "  await TestDeployment.create().addClasses(InvalidMixedLazyConsumer, LegacyMixedExporter).expectFailure('MISSING_BINDING');",
      '}'
    ].join('\n');
    const specFile = ws.write('tests/lazy-expect-failure.spec.ts', specText);

    const contractsUri = canonicalPathToFileUri(contractsFile);
    const cdiConsumerUri = canonicalPathToFileUri(cdiConsumerFile);
    const angularComponentUri = canonicalPathToFileUri(angularComponentFile);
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
    for (const [uri, text] of [
      [contractsUri, contractsText],
      [cdiConsumerUri, cdiConsumerInvalidText],
      [angularComponentUri, angularComponentText],
      [specUri, specText]
    ] as const) {
      server.receiveMessage({
        jsonrpc: '2.0',
        method: 'textDocument/didOpen',
        params: { textDocument: { uri, languageId: 'typescript', version: 1, text } }
      });
    }

    const latestDiagnosticsFor = (uri: string): LspPublishDiagnosticsParams => {
      const matches = outgoing
        .filter(msg => msg.method === 'textDocument/publishDiagnostics')
        .map(msg => msg.params as LspPublishDiagnosticsParams)
        .filter(params => params.uri === uri);
      return matches.at(-1) as LspPublishDiagnosticsParams;
    };

    const cdiDiags = latestDiagnosticsFor(cdiConsumerUri).diagnostics;
    expect(cdiDiags).toHaveLength(1);
    expect(cdiDiags[0]?.code).toBe(CDI_DIAGNOSTIC_CODES.EAGER_DEPENDENCY_ON_LAZY_BEAN);
    expect(cdiDiags[0]?.message).toContain('formatLabel');
    expect(cdiDiags[0]?.message).toContain('version');
    expect(cdiDiags[0]?.message).toContain('AsyncProvider<MixedDocumentExporter>');

    const specDiags = latestDiagnosticsFor(specUri).diagnostics;
    expect(specDiags).toHaveLength(1);
    expect(specDiags[0]?.code).toBe(CDI_DIAGNOSTIC_CODES.EAGER_DEPENDENCY_ON_LAZY_BEAN);
    expect(specDiags[0]?.message).toContain('formatLabel');
    expect(specDiags[0]?.message).toContain('version');

    const cdiConsumerFixedText = cdiConsumerInvalidText.replace(
      'private readonly mixed: MixedDocumentExporter',
      'private readonly mixed: AsyncProvider<MixedDocumentExporter>'
    );
    server.receiveMessage({
      jsonrpc: '2.0',
      method: 'textDocument/didChange',
      params: {
        textDocument: { uri: cdiConsumerUri, version: 2 },
        contentChanges: [{ text: cdiConsumerFixedText }]
      }
    });

    expect(latestDiagnosticsFor(cdiConsumerUri).diagnostics).toEqual([]);

    const angularDiags = latestDiagnosticsFor(angularComponentUri).diagnostics;
    const lazySyncDiag = angularDiags.find(d => d.code === CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION);
    expect(lazySyncDiag).toBeDefined();
    expect(lazySyncDiag?.message).toContain('formatLabel');
    expect(lazySyncDiag?.message).toContain('version');
    expect(angularDiags.filter(d => d.code === CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION)).toHaveLength(1);

    server.receiveMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'textDocument/codeAction',
      params: {
        textDocument: { uri: angularComponentUri },
        range: lazySyncDiag?.range,
        context: { diagnostics: lazySyncDiag !== undefined ? [lazySyncDiag] : [] }
      }
    });

    const codeActionReply = outgoing.find(msg => msg.id === 2);
    const actions = (codeActionReply?.result ?? []) as readonly LspCodeAction[];
    expect(actions).toHaveLength(3);
    const titles = actions.map(action => action.title);
    expect(titles.some(t => t.includes('AsyncProvider'))).toBe(true);
    expect(titles.some(t => t.includes('injectLazy(') || t.includes('injectLazy'))).toBe(true);
    expect(titles.some(t => t.includes('injectLazySignal'))).toBe(true);
    for (const action of actions) {
      expect(action.kind).toBe('quickfix');
      expect(action.edit?.changes?.[angularComponentUri]?.length).toBeGreaterThan(0);
    }

    server.dispose();
  });
});
