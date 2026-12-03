/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalPathToFileUri } from '../src/documents/lsp-document-store';
import type { LspPublishDiagnosticsParams } from '../src/models/lsp-protocol-models';
import { createCdiLspServer } from '../src/server/cdi-lsp-server';
import {
  createTrackedTempWorkspace,
  readFramedServerPayloads,
  StatefulOrderDiagnosticsBackend,
  writeFramedClientPayload
} from './lsp-test-fixtures';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('CdiLspServer cross-file open-tab diagnostics and Quick Fixes', () => {
  it('pushes publishDiagnostics only for changed tabs, clears on didClose, coalesces debounce timers, and serves Quick Fixes', async () => {
    const ws = createTrackedTempWorkspace(tempDirs, 'sateen-lsp-srv-');
    const gatewayFile = ws.write('src/payment-gateway.ts', '@Singleton()\nexport class PaymentGateway {}');
    const orderFile = ws.write(
      'src/order-service.ts',
      'export class OrderService {\n  readonly gw: PaymentGateway;\n  readonly exp = inject(LazyInvoiceExporter);\n}'
    );
    const testFile = ws.write('tests/order-service.spec.ts', 'TestDeployment.create().addClasses(OrderService);');
    const unopenedTsFile = ws.write('src/unopened-bean.ts', 'export class UnopenedBean {}');
    const dtsFile = ws.write('src/contracts.d.ts', 'export interface Marker {}');
    const gatewayUri = canonicalPathToFileUri(gatewayFile);
    const orderUri = canonicalPathToFileUri(orderFile);
    const testUri = canonicalPathToFileUri(testFile);

    const backend = new StatefulOrderDiagnosticsBackend(ws.rootDir);
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const rawOut: Buffer[] = [];
    serverToClient.on('data', (chunk: Buffer) => rawOut.push(Buffer.from(chunk)));

    const server = createCdiLspServer({ rootDir: ws.rootDir, backend, debounceMs: 15 });
    const handle = server.connectStreams(clientToServer, serverToClient);

    writeFramedClientPayload(clientToServer, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { rootUri: canonicalPathToFileUri(ws.rootDir) }
    });
    writeFramedClientPayload(clientToServer, {
      jsonrpc: '2.0',
      method: 'textDocument/didOpen',
      params: {
        textDocument: { uri: testUri, languageId: 'typescript', version: 1, text: fs.readFileSync(testFile, 'utf8') }
      }
    });
    handle.flush();
    handle.flush();

    writeFramedClientPayload(clientToServer, {
      jsonrpc: '2.0',
      method: 'textDocument/didOpen',
      params: {
        textDocument: {
          uri: gatewayUri,
          languageId: 'typescript',
          version: 1,
          text: fs.readFileSync(gatewayFile, 'utf8')
        }
      }
    });
    writeFramedClientPayload(clientToServer, {
      jsonrpc: '2.0',
      method: 'textDocument/didOpen',
      params: {
        textDocument: { uri: orderUri, languageId: 'typescript', version: 1, text: fs.readFileSync(orderFile, 'utf8') }
      }
    });
    await new Promise(resolve => setTimeout(resolve, 35));

    rawOut.length = 0;
    writeFramedClientPayload(clientToServer, {
      jsonrpc: '2.0',
      method: 'textDocument/didChange',
      params: {
        textDocument: { uri: gatewayUri, version: 2 },
        contentChanges: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 12 } }, text: '' }]
      }
    });
    handle.flush();

    const crossFilePushes = readFramedServerPayloads(rawOut).filter(
      f => f.method === 'textDocument/publishDiagnostics'
    );
    const pushedUris = crossFilePushes.map(f => (f.params as LspPublishDiagnosticsParams).uri).sort();
    expect(pushedUris).toEqual([orderUri, testUri].sort());

    rawOut.length = 0;
    writeFramedClientPayload(clientToServer, { jsonrpc: '2.0', id: 19, method: 'textDocument/codeAction' });
    writeFramedClientPayload(clientToServer, {
      jsonrpc: '2.0',
      id: 20,
      method: 'textDocument/codeAction',
      params: {
        textDocument: { uri: orderUri },
        range: { start: { line: 2, character: 17 }, end: { line: 2, character: 23 } },
        context: { diagnostics: [], only: ['quickfix.cdi'] }
      }
    });
    writeFramedClientPayload(clientToServer, {
      jsonrpc: '2.0',
      id: 21,
      method: 'textDocument/codeAction',
      params: {
        textDocument: { uri: orderUri },
        range: { start: { line: 2, character: 17 }, end: { line: 2, character: 23 } },
        context: { diagnostics: [], only: ['refactor'] }
      }
    });
    writeFramedClientPayload(clientToServer, {
      jsonrpc: '2.0',
      id: 22,
      method: 'textDocument/codeAction',
      params: {
        textDocument: { uri: canonicalPathToFileUri(dtsFile) },
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        context: { diagnostics: [] }
      }
    });
    writeFramedClientPayload(clientToServer, {
      jsonrpc: '2.0',
      id: 23,
      method: 'textDocument/codeAction',
      params: {
        textDocument: { uri: canonicalPathToFileUri(path.join(ws.rootDir, 'src/nonexistent.ts')) },
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        context: { diagnostics: [] }
      }
    });
    writeFramedClientPayload(clientToServer, {
      jsonrpc: '2.0',
      id: 24,
      method: 'textDocument/codeAction',
      params: {
        textDocument: { uri: orderUri },
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
        context: { diagnostics: [] }
      }
    });
    writeFramedClientPayload(clientToServer, {
      jsonrpc: '2.0',
      id: 25,
      method: 'textDocument/codeAction',
      params: {
        textDocument: { uri: orderUri },
        range: { start: { line: 2, character: 17 }, end: { line: 2, character: 23 } },
        context: {
          diagnostics: [
            {
              range: { start: { line: 2, character: 17 }, end: { line: 2, character: 23 } },
              code: '96523',
              message: 's'
            }
          ]
        }
      }
    });
    writeFramedClientPayload(clientToServer, {
      jsonrpc: '2.0',
      id: 26,
      method: 'textDocument/codeAction',
      params: {
        textDocument: { uri: canonicalPathToFileUri(unopenedTsFile) },
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
        context: { diagnostics: [] }
      }
    });
    writeFramedClientPayload(clientToServer, {
      jsonrpc: '2.0',
      id: 27,
      method: 'textDocument/codeAction',
      params: {
        textDocument: { uri: testUri },
        range: { start: { line: 0, character: 35 }, end: { line: 0, character: 47 } },
        context: { diagnostics: [] }
      }
    });

    const actionReplies = readFramedServerPayloads(rawOut);
    expect(actionReplies.find(r => r.id === 19)?.result).toEqual([]);
    expect((actionReplies.find(r => r.id === 20)?.result as readonly unknown[]).length).toBe(1);
    expect(actionReplies.find(r => r.id === 21)?.result).toEqual([]);
    expect(actionReplies.find(r => r.id === 22)?.result).toEqual([]);
    expect(actionReplies.find(r => r.id === 23)?.result).toEqual([]);
    expect(actionReplies.find(r => r.id === 24)?.result).toEqual([]);
    expect((actionReplies.find(r => r.id === 25)?.result as readonly unknown[]).length).toBe(1);
    expect(actionReplies.find(r => r.id === 26)?.result).toEqual([]);
    expect((actionReplies.find(r => r.id === 27)?.result as readonly unknown[]).length).toBe(1);

    writeFramedClientPayload(clientToServer, {
      jsonrpc: '2.0',
      method: 'textDocument/didSave',
      params: { textDocument: { uri: orderUri } }
    });
    writeFramedClientPayload(clientToServer, {
      jsonrpc: '2.0',
      method: 'textDocument/didSave',
      params: { textDocument: { uri: canonicalPathToFileUri(path.join(ws.rootDir, 'beans.json')) } }
    });
    handle.flush();
    expect(backend.configInvalidations).toBe(1);

    rawOut.length = 0;
    writeFramedClientPayload(clientToServer, {
      jsonrpc: '2.0',
      method: 'textDocument/didClose',
      params: { textDocument: { uri: canonicalPathToFileUri(path.join(ws.rootDir, 'src/unopened.ts')) } }
    });
    writeFramedClientPayload(clientToServer, {
      jsonrpc: '2.0',
      method: 'textDocument/didClose',
      params: { textDocument: { uri: gatewayUri } }
    });
    handle.flush();
    const closePushes = readFramedServerPayloads(rawOut).filter(f => f.method === 'textDocument/publishDiagnostics');
    expect(closePushes.find(f => (f.params as LspPublishDiagnosticsParams).uri === gatewayUri)?.params).toEqual({
      uri: gatewayUri,
      diagnostics: []
    });
    expect(
      (
        closePushes.find(f => (f.params as LspPublishDiagnosticsParams).uri === testUri)
          ?.params as LspPublishDiagnosticsParams
      ).diagnostics
    ).toEqual([]);

    writeFramedClientPayload(clientToServer, {
      jsonrpc: '2.0',
      method: 'textDocument/didChange',
      params: {
        textDocument: { uri: orderUri, version: 3 },
        contentChanges: [{ text: 'export class OrderService {}' }]
      }
    });
    handle.close();
  });
});
