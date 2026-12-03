/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PassThrough } from 'node:stream';
import type {
  LspBackendCodeFix,
  LspBackendDiagnostic,
  LspCodeFixQueryOptions,
  LspDiagnosticsBackend,
  LspWorkspaceSnapshot
} from '../src/models/lsp-backend-models';
import type { LspJsonObject } from '../src/models/lsp-jsonrpc-models';

export type TempLspWorkspace = {
  readonly rootDir: string;
  write(relativePath: string, content: string): string;
};

export function createTrackedTempWorkspace(registry: string[], prefix: string): TempLspWorkspace {
  const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  registry.push(rootDir);
  return {
    rootDir,
    write(relativePath: string, content: string): string {
      const fullPath = path.join(rootDir, relativePath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, 'utf8');
      return fullPath;
    }
  };
}

export function writeFramedClientPayload(stream: PassThrough, payload: object): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  stream.write(`Content-Length: ${body.length}\r\n\r\n`);
  stream.write(body);
}

export function readFramedServerPayloads(chunks: readonly Buffer[]): LspJsonObject[] {
  let buffer = Buffer.concat(chunks);
  const frames: LspJsonObject[] = [];
  while (buffer.length > 0) {
    const sep = buffer.indexOf('\r\n\r\n');
    if (sep === -1) {
      break;
    }
    const match = /Content-Length:\s*(\d+)/i.exec(buffer.subarray(0, sep).toString('ascii'));
    if (match === null) {
      break;
    }
    const len = Number(match[1]);
    frames.push(JSON.parse(buffer.subarray(sep + 4, sep + 4 + len).toString('utf8')) as LspJsonObject);
    buffer = buffer.subarray(sep + 4 + len);
  }
  return frames;
}

export class StatefulOrderDiagnosticsBackend implements LspDiagnosticsBackend {
  public configInvalidations = 0;

  public constructor(private readonly rootDir: string) {}

  public evaluateDiagnostics(snapshot: LspWorkspaceSnapshot): ReadonlyMap<string, readonly LspBackendDiagnostic[]> {
    const orderPath = path.join(this.rootDir, 'src/order-service.ts');
    const gatewayPath = path.join(this.rootDir, 'src/payment-gateway.ts');
    const orderText =
      snapshot.getFile(orderPath)?.sourceText ?? (fs.existsSync(orderPath) ? fs.readFileSync(orderPath, 'utf8') : '');
    const gatewayText =
      snapshot.getFile(gatewayPath)?.sourceText ??
      (fs.existsSync(gatewayPath) ? fs.readFileSync(gatewayPath, 'utf8') : '');

    const result = new Map<string, readonly LspBackendDiagnostic[]>();
    if (orderText.includes('PaymentGateway') && !gatewayText.includes('@Singleton()')) {
      const idx = orderText.indexOf('PaymentGateway');
      result.set(orderPath, [
        {
          filePath: orderPath,
          start: idx,
          length: 'PaymentGateway'.length,
          code: 96501,
          errorCode: 'MISSING_BINDING',
          message: 'No @Singleton() binding found for PaymentGateway.',
          relatedLocations: [{ filePath: gatewayPath, start: 0, length: 6, message: 'Candidate gateway module' }]
        }
      ]);
    }
    if (orderText.includes('inject(LazyInvoiceExporter)')) {
      const idx = orderText.indexOf('inject(LazyInvoiceExporter)');
      result.set(orderPath, [
        ...(result.get(orderPath) ?? []),
        {
          filePath: orderPath,
          start: idx,
          length: 'inject(LazyInvoiceExporter)'.length,
          code: 96523,
          errorCode: 'LAZY_SYNC_INJECTION',
          message: 'LazyInvoiceExporter must be injected via injectLazy.',
          relatedLocations: []
        }
      ]);
    }
    return result;
  }

  public evaluateTestFileDiagnostics(
    snapshot: LspWorkspaceSnapshot,
    canonicalTestFile: string
  ): readonly LspBackendDiagnostic[] {
    const testText = snapshot.getFile(canonicalTestFile)?.sourceText ?? '';
    const gatewayPath = path.join(this.rootDir, 'src/payment-gateway.ts');
    const gatewayText =
      snapshot.getFile(gatewayPath)?.sourceText ??
      (fs.existsSync(gatewayPath) ? fs.readFileSync(gatewayPath, 'utf8') : '');
    if (testText.includes('.addClasses(OrderService)') && !gatewayText.includes('@Singleton()')) {
      const idx = testText.indexOf('OrderService');
      return [
        {
          filePath: canonicalTestFile,
          start: idx,
          length: 'OrderService'.length,
          code: 96501,
          errorCode: 'MISSING_BINDING',
          message: 'TestDeployment is missing PaymentGateway for OrderService.',
          relatedLocations: []
        }
      ];
    }
    return [];
  }

  public evaluateCodeFixes(
    snapshot: LspWorkspaceSnapshot,
    options: LspCodeFixQueryOptions
  ): readonly LspBackendCodeFix[] {
    if (!(options.errorCodes.includes(96523) || options.errorCodes.includes(96501))) {
      return [];
    }
    const text = snapshot.getFile(options.filePath)?.sourceText ?? '';
    if (options.errorCodes.includes(96501) && text.includes('.addClasses(OrderService)')) {
      const idx = text.indexOf('OrderService');
      return [
        {
          fixName: 'cdiRemoveOrderService',
          description: "Remove 'OrderService'",
          edits: [{ filePath: options.filePath, start: idx, length: 'OrderService'.length, newText: '' }]
        }
      ];
    }
    const idx = text.indexOf('inject(LazyInvoiceExporter)');
    if (idx === -1 || options.end < idx || options.start > idx + 'inject(LazyInvoiceExporter)'.length) {
      return [];
    }
    return [
      {
        fixName: 'cdiReplaceWithInjectLazy',
        description: "Replace 'inject(...)' with 'injectLazy(...)'",
        edits: [{ filePath: options.filePath, start: idx, length: 'inject'.length, newText: 'injectLazy' }]
      }
    ];
  }

  public invalidateConfig(): void {
    this.configInvalidations += 1;
  }
}
