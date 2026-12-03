/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CDI_DIAGNOSTIC_CODES } from '@sateen/cdi/ts-plugin';
import {
  canonicalPathToFileUri,
  type LspCodeAction,
  type LspDiagnostic,
  type LspInitializeResult,
  type LspJsonObject,
  LspOffsetConverter,
  type LspPublishDiagnosticsParams,
  type LspRange
} from '@sateen/lsp';
import { runLspCli } from '@sateen/lsp/cli';
import { createCdiLspServer } from '@sateen/lsp/server';
import { afterEach, describe, expect, it } from 'vitest';

const LSP_BIN_PATH = path.resolve(import.meta.dirname, '../../packages/lsp/bin/sateen-lsp.mjs');

type TempProject = {
  readonly rootDir: string;
  writeFile(relativePath: string, content: string): string;
};

class StdioLspClientHarness {
  private readonly child: ChildProcessWithoutNullStreams;
  private stdoutBuffer: Buffer = Buffer.alloc(0);
  private readonly stderrChunks: Buffer[] = [];
  private nextRequestId = 0;
  private readonly pendingRequests = new Map<number, (response: LspJsonObject) => void>();
  private readonly latestDiagnosticsByUri = new Map<string, readonly LspDiagnostic[]>();
  private readonly waiters: Array<{
    readonly uri: string;
    readonly predicate: (diags: readonly LspDiagnostic[]) => boolean;
    readonly resolve: (diags: readonly LspDiagnostic[]) => void;
  }> = [];
  public readonly publishedEvents: LspPublishDiagnosticsParams[] = [];
  private readonly exitPromise: Promise<number | null>;

  public constructor(rootDir: string) {
    this.child = spawn(process.execPath, [LSP_BIN_PATH, '--stdio'], {
      cwd: rootDir,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.child.stderr.on('data', (chunk: Buffer) => this.stderrChunks.push(Buffer.from(chunk)));
    this.child.stdout.on('data', (chunk: Buffer) => this.onStdoutChunk(chunk));
    this.exitPromise = new Promise<number | null>(resolve => {
      this.child.once('exit', code => resolve(code));
    });
  }

  public getStderrText(): string {
    return Buffer.concat(this.stderrChunks).toString('utf8');
  }

  public sendNotification(method: string, params?: object): void {
    this.writeFrame({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {})
    });
  }

  public sendRequest<ResultType = unknown>(method: string, params?: object): Promise<ResultType> {
    this.nextRequestId += 1;
    const id = this.nextRequestId;
    return new Promise<ResultType>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(
          new Error(`Timed out waiting for LSP response to '${method}' (id=${id}). Stderr: ${this.getStderrText()}`)
        );
      }, 15_000);
      this.pendingRequests.set(id, response => {
        clearTimeout(timer);
        if (response.error !== undefined) {
          reject(new Error(`LSP error for '${method}': ${JSON.stringify(response.error)}`));
          return;
        }
        resolve(response.result as ResultType);
      });
      this.writeFrame({
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {})
      });
    });
  }

  public waitForDiagnostics(
    uri: string,
    predicate: (diags: readonly LspDiagnostic[]) => boolean
  ): Promise<readonly LspDiagnostic[]> {
    const existing = this.latestDiagnosticsByUri.get(uri);
    if (existing !== undefined && predicate(existing)) {
      return Promise.resolve(existing);
    }
    return new Promise<readonly LspDiagnostic[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out waiting for publishDiagnostics on ${uri}. Latest=${JSON.stringify(this.latestDiagnosticsByUri.get(uri))}`
          )
        );
      }, 15_000);
      this.waiters.push({
        uri,
        predicate,
        resolve: diags => {
          clearTimeout(timer);
          resolve(diags);
        }
      });
    });
  }

  public async shutdownAndExit(): Promise<number | null> {
    const shutdownResult = await this.sendRequest<null>('shutdown');
    expect(shutdownResult).toBeNull();
    this.sendNotification('exit');
    return await this.exitPromise;
  }

  public killIfRunning(): void {
    if (this.child.exitCode === null) {
      this.child.kill();
    }
  }

  private writeFrame(payload: object): void {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    this.child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.child.stdin.write(body);
  }

  private onStdoutChunk(chunk: Buffer): void {
    this.stdoutBuffer = Buffer.concat([this.stdoutBuffer, chunk]);
    while (true) {
      const sep = this.stdoutBuffer.indexOf('\r\n\r\n');
      if (sep === -1) {
        return;
      }
      const header = this.stdoutBuffer.subarray(0, sep).toString('ascii');
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (match === null) {
        return;
      }
      const len = Number(match[1]);
      if (this.stdoutBuffer.length < sep + 4 + len) {
        return;
      }
      const jsonText = this.stdoutBuffer.subarray(sep + 4, sep + 4 + len).toString('utf8');
      this.stdoutBuffer = this.stdoutBuffer.subarray(sep + 4 + len);
      const message = JSON.parse(jsonText) as LspJsonObject;

      if (typeof message.id === 'number') {
        const resolver = this.pendingRequests.get(message.id);
        if (resolver !== undefined) {
          this.pendingRequests.delete(message.id);
          resolver(message);
        }
      } else if (message.method === 'textDocument/publishDiagnostics') {
        const params = message.params as LspPublishDiagnosticsParams;
        this.publishedEvents.push(params);
        this.latestDiagnosticsByUri.set(params.uri, params.diagnostics);
        for (let index = this.waiters.length - 1; index >= 0; index -= 1) {
          const waiter = this.waiters[index];
          if (waiter.uri === params.uri && waiter.predicate(params.diagnostics)) {
            this.waiters.splice(index, 1);
            waiter.resolve(params.diagnostics);
          }
        }
      }
    }
  }
}

describe('Language Server Protocol Companion Server (@sateen/lsp)', () => {
  const tempRoots: string[] = [];
  const activeClients: StdioLspClientHarness[] = [];
  const converter = new LspOffsetConverter();

  const createProject = (): TempProject => {
    const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tck-lsp-stdio-')));
    tempRoots.push(rootDir);
    fs.writeFileSync(
      path.join(rootDir, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            skipLibCheck: true
          },
          include: ['src', 'tests']
        },
        null,
        2
      ),
      'utf8'
    );
    return {
      rootDir,
      writeFile(relativePath: string, content: string): string {
        const fullPath = path.join(rootDir, relativePath);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, content, 'utf8');
        return fullPath;
      }
    };
  };

  const sliceRange = (text: string, range: LspRange): string => {
    const { start, end } = converter.rangeToOffsets(text, range);
    return text.slice(start, end);
  };

  afterEach(() => {
    while (activeClients.length > 0) {
      activeClients.pop()?.killIfRunning();
    }
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('surfaces live unsaved src and TestDeployment .addClasses(...) squiggles over stdio without saving to disk', async () => {
    expect(typeof createCdiLspServer).toBe('function');
    expect(typeof runLspCli).toBe('function');

    const project = createProject();
    const cleanDiskSource = `import { Singleton } from '@sateen/cdi';

export interface OrderGateway {
  submit(orderId: string): string;
}

@Singleton()
export class SmtpOrderGateway implements OrderGateway {
  public submit(orderId: string): string {
    return orderId;
  }
}

@Singleton()
export class OrderService {
  public constructor(private readonly gateway: OrderGateway) {}
}
`;
    const orderFile = project.writeFile('src/order-service.ts', cleanDiskSource);
    const orderUri = canonicalPathToFileUri(orderFile);

    const client = new StdioLspClientHarness(project.rootDir);
    activeClients.push(client);

    const initResult = await client.sendRequest<LspInitializeResult>('initialize', {
      rootUri: canonicalPathToFileUri(project.rootDir)
    });
    expect(initResult.capabilities.textDocumentSync.change).toBe(2);
    expect(initResult.capabilities.codeActionProvider.codeActionKinds).toEqual(['quickfix']);
    client.sendNotification('initialized');

    client.sendNotification('textDocument/didOpen', {
      textDocument: { uri: orderUri, languageId: 'typescript', version: 1, text: cleanDiskSource }
    });
    await client.waitForDiagnostics(orderUri, diags => diags.length === 0);

    const implementsSpanStart = cleanDiskSource.indexOf(' implements OrderGateway');
    const removeImplementsRange = converter.spanToRange(
      cleanDiskSource,
      implementsSpanStart,
      ' implements OrderGateway'.length
    );
    const unsavedBrokenOrderText = cleanDiskSource.replace(' implements OrderGateway', '');

    client.sendNotification('textDocument/didChange', {
      textDocument: { uri: orderUri, version: 2 },
      contentChanges: [{ range: removeImplementsRange, text: '' }]
    });

    const srcDiags = await client.waitForDiagnostics(orderUri, diags => diags.length === 1);
    const firstSrcDiag = srcDiags[0] as LspDiagnostic;
    expect(fs.readFileSync(orderFile, 'utf8')).toContain('implements OrderGateway');
    expect(firstSrcDiag.code).toBe(CDI_DIAGNOSTIC_CODES.MISSING_BINDING);
    expect(firstSrcDiag.source).toBe('@sateen');
    expect(sliceRange(unsavedBrokenOrderText, firstSrcDiag.range)).toBe('private readonly gateway: OrderGateway');

    const brokenArchiveTestText = `import { Inject, Singleton } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';

interface AuditLogger {
  writeEntry(entry: string): void;
}

@Singleton()
class StandardAuditLogger {
  public writeEntry(_entry: string): void {}
}

@Singleton()
class OrderWorkflow {
  @Inject()
  private readonly logger!: AuditLogger;
}

export async function verifyArchive(): Promise<void> {
  await TestDeployment.create().addClasses(StandardAuditLogger, OrderWorkflow).boot();
}
`;
    const testPath = path.join(project.rootDir, 'tests/order-archive.test.ts');
    const testUri = canonicalPathToFileUri(testPath);

    client.sendNotification('textDocument/didOpen', {
      textDocument: { uri: testUri, languageId: 'typescript', version: 1, text: brokenArchiveTestText }
    });

    const testDiags = await client.waitForDiagnostics(testUri, diags => diags.length === 2);
    expect(fs.existsSync(testPath)).toBe(false);
    const underlinedSpans = testDiags.map(diag => sliceRange(brokenArchiveTestText, diag.range));
    expect(underlinedSpans).toContain('OrderWorkflow');
    expect(underlinedSpans.some(span => span.includes('private readonly logger!: AuditLogger'))).toBe(true);
    expect(testDiags[0]?.message).toContain("did it forget 'implements AuditLogger'?");

    const insertPos = converter.offsetToPosition(
      brokenArchiveTestText,
      brokenArchiveTestText.indexOf('class StandardAuditLogger') + 'class StandardAuditLogger'.length
    );
    client.sendNotification('textDocument/didChange', {
      textDocument: { uri: testUri, version: 2 },
      contentChanges: [{ range: { start: insertPos, end: insertPos }, text: ' implements AuditLogger' }]
    });

    await client.waitForDiagnostics(testUri, diags => diags.length === 0);
    expect(await client.shutdownAndExit()).toBe(0);
    expect(client.getStderrText()).toBe('');
  });

  it('pushes cross-file open-tab invalidations, serves 1-click Angular Quick Fixes, and reloads watched sateen.config.json', async () => {
    const project = createProject();
    project.writeFile('sateen.config.json', JSON.stringify({ scan: ['src'] }));

    const gatewaySource = `import { Singleton } from '@sateen/cdi';

export interface PaymentGateway {
  charge(cents: number): string;
}

@Singleton()
export class StripePaymentGateway implements PaymentGateway {
  public charge(cents: number): string {
    return String(cents);
  }
}
`;
    const consumerSource = `import { Singleton } from '@sateen/cdi';
import type { PaymentGateway } from './payment-gateway';

@Singleton()
export class CheckoutProcessor {
  public constructor(private readonly gateway: PaymentGateway) {}
}
`;
    const specSource = `import { TestDeployment } from '@sateen/test-harness';
import { CheckoutProcessor } from '../src/checkout-processor';
import { StripePaymentGateway } from '../src/payment-gateway';

export async function runCheckoutSpec(): Promise<void> {
  await TestDeployment.create().addClasses(StripePaymentGateway, CheckoutProcessor).boot();
}
`;
    const gatewayFile = project.writeFile('src/payment-gateway.ts', gatewaySource);
    const consumerFile = project.writeFile('src/checkout-processor.ts', consumerSource);
    const specFile = project.writeFile('tests/checkout-processor.spec.ts', specSource);
    const gatewayUri = canonicalPathToFileUri(gatewayFile);
    const consumerUri = canonicalPathToFileUri(consumerFile);
    const specUri = canonicalPathToFileUri(specFile);

    const client = new StdioLspClientHarness(project.rootDir);
    activeClients.push(client);

    await client.sendRequest('initialize', { rootUri: canonicalPathToFileUri(project.rootDir) });
    client.sendNotification('initialized');

    client.sendNotification('textDocument/didOpen', {
      textDocument: { uri: gatewayUri, languageId: 'typescript', version: 1, text: gatewaySource }
    });
    client.sendNotification('textDocument/didOpen', {
      textDocument: { uri: consumerUri, languageId: 'typescript', version: 1, text: consumerSource }
    });
    client.sendNotification('textDocument/didOpen', {
      textDocument: { uri: specUri, languageId: 'typescript', version: 1, text: specSource }
    });

    await client.waitForDiagnostics(gatewayUri, d => d.length === 0);
    await client.waitForDiagnostics(consumerUri, d => d.length === 0);
    await client.waitForDiagnostics(specUri, d => d.length === 0);

    client.publishedEvents.length = 0;
    const implIdx = gatewaySource.indexOf(' implements PaymentGateway');
    const implRange = converter.spanToRange(gatewaySource, implIdx, ' implements PaymentGateway'.length);
    client.sendNotification('textDocument/didChange', {
      textDocument: { uri: gatewayUri, version: 2 },
      contentChanges: [{ range: implRange, text: '' }]
    });

    const brokenConsumerDiags = await client.waitForDiagnostics(consumerUri, d => d.length === 1);
    const brokenSpecDiags = await client.waitForDiagnostics(specUri, d => d.length >= 1);
    expect(brokenConsumerDiags[0]?.code).toBe(CDI_DIAGNOSTIC_CODES.MISSING_BINDING);
    expect(brokenSpecDiags.some(d => sliceRange(specSource, d.range) === 'CheckoutProcessor')).toBe(true);
    expect(client.publishedEvents.some(e => e.uri === gatewayUri)).toBe(false);

    const restorePos = implRange.start;
    client.sendNotification('textDocument/didChange', {
      textDocument: { uri: gatewayUri, version: 3 },
      contentChanges: [{ range: { start: restorePos, end: restorePos }, text: ' implements PaymentGateway' }]
    });
    await client.waitForDiagnostics(consumerUri, d => d.length === 0);
    await client.waitForDiagnostics(specUri, d => d.length === 0);

    const ngComponentSource = `import { Component, inject } from '@angular/core';
import { Lazy, Singleton } from '@sateen/cdi';
import type { PaymentGateway } from './payment-gateway';

@Singleton()
@Lazy()
export class LazyInvoiceExporter {
  public exportCsv(): string {
    return 'csv';
  }
}

@Component({ selector: 'app-order-dashboard', template: '' })
export class OrderDashboardComponent {
  private readonly exporter = inject(LazyInvoiceExporter);

  public constructor(private readonly gateway: PaymentGateway) {}
}
`;
    const ngFile = project.writeFile('src/order-dashboard.component.ts', ngComponentSource);
    const ngUri = canonicalPathToFileUri(ngFile);
    client.sendNotification('textDocument/didOpen', {
      textDocument: { uri: ngUri, languageId: 'typescript', version: 1, text: ngComponentSource }
    });

    const ngDiags = await client.waitForDiagnostics(ngUri, d => d.length === 2);
    const lazyDiag = ngDiags.find(d => d.code === CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION) as LspDiagnostic;
    const ctorDiag = ngDiags.find(d => d.code === CDI_DIAGNOSTIC_CODES.ANGULAR_CTOR_INTERFACE) as LspDiagnostic;
    expect(lazyDiag).toBeDefined();
    expect(ctorDiag).toBeDefined();

    const lazyFixes = await client.sendRequest<readonly LspCodeAction[]>('textDocument/codeAction', {
      textDocument: { uri: ngUri },
      range: lazyDiag.range,
      context: { diagnostics: [lazyDiag] }
    });
    expect(lazyFixes.map(f => f.title)).toEqual([
      "Replace with 'inject<AsyncProvider<LazyInvoiceExporter>>()'",
      "Replace 'inject(...)' with 'injectLazy(...)'",
      "Replace 'inject(...)' with 'injectLazySignal(...)'"
    ]);
    expect(lazyFixes[0]?.edit?.changes?.[ngUri]?.some(e => e.newText.includes('AsyncProvider'))).toBe(true);
    expect(lazyFixes[1]?.edit?.changes?.[ngUri]?.some(e => e.newText.includes('@sateen/plugin-angular'))).toBe(true);

    const ctorFixes = await client.sendRequest<readonly LspCodeAction[]>('textDocument/codeAction', {
      textDocument: { uri: ngUri },
      range: ctorDiag.range,
      context: { diagnostics: [ctorDiag] }
    });
    expect(ctorFixes).toHaveLength(1);
    expect(ctorFixes[0]?.title).toContain('private readonly gateway = inject(PaymentGateway)');

    const endpointSource = `import { type Named, Singleton } from '@sateen/cdi';

@Singleton()
export class EndpointClient {
  public constructor(public readonly apiOrigin: Named<string, 'apiOrigin'>) {}
}
`;
    const endpointFile = project.writeFile('src/endpoint-client.ts', endpointSource);
    const endpointUri = canonicalPathToFileUri(endpointFile);
    client.sendNotification('textDocument/didOpen', {
      textDocument: { uri: endpointUri, languageId: 'typescript', version: 1, text: endpointSource }
    });
    await client.waitForDiagnostics(endpointUri, d => d.length === 1);

    const cfgPath = project.writeFile(
      'sateen.config.json',
      JSON.stringify({
        scan: ['src'],
        externals: [{ name: 'apiOrigin', typeName: 'string', qualifier: 'apiOrigin' }]
      })
    );
    client.sendNotification('workspace/didChangeWatchedFiles', {
      changes: [{ uri: canonicalPathToFileUri(cfgPath), type: 2 }]
    });
    await client.waitForDiagnostics(endpointUri, d => d.length === 0);

    expect(await client.shutdownAndExit()).toBe(0);
    expect(client.getStderrText()).toBe('');
  });

  it('publishes UNUSED_TEST_DEPLOYMENT_BINDING warnings with DiagnosticTag.Unnecessary and serves Startup and TestDeployment Quick Fixes', () => {
    const project = createProject();
    const gatewayText = [
      "import { Singleton, Startup } from '@sateen/cdi';",
      'export interface PaymentGateway { charge(cents: number): string; }',
      '@Singleton() export class StripePaymentGateway implements PaymentGateway { public charge(c: number): string { return String(c); } }',
      "@Singleton() @Startup({ phase: 'idle' }) export class DeferredTelemetryWarmup {}"
    ].join('\n');
    const gatewayUri = canonicalPathToFileUri(project.writeFile('src/payment-gateway.ts', gatewayText));
    const unusedSpecSource = [
      "import { Singleton } from '@sateen/cdi';",
      "import { TestDeployment } from '@sateen/test-harness';",
      "import { type PaymentGateway, StripePaymentGateway } from '../src/payment-gateway';",
      '@Singleton() class CheckoutProcessor { public constructor(public readonly gateway: PaymentGateway) {} }',
      'class FakePaymentGateway { public charge(cents: number): string { return String(cents); } }',
      '@Singleton() class UnusedTelemetryCollector {}',
      'export async function verifyUnusedDiagnostics(): Promise<void> {',
      '  const dep = await TestDeployment.create().addClasses(StripePaymentGateway, CheckoutProcessor, UnusedTelemetryCollector).addAlternatives(FakePaymentGateway).boot();',
      '  dep.get(CheckoutProcessor);',
      '}'
    ].join('\n');
    const unusedSpecUri = canonicalPathToFileUri(project.writeFile('tests/unused-bindings.spec.ts', unusedSpecSource));

    const server = createCdiLspServer({ rootDir: project.rootDir });
    const outgoing: LspJsonObject[] = [];
    server.onOutgoingMessage(msg => outgoing.push(msg as LspJsonObject));
    server.receiveMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { rootUri: canonicalPathToFileUri(project.rootDir) }
    });
    server.receiveMessage({
      jsonrpc: '2.0',
      method: 'textDocument/didOpen',
      params: { textDocument: { uri: gatewayUri, languageId: 'typescript', version: 1, text: gatewayText } }
    });
    server.receiveMessage({
      jsonrpc: '2.0',
      method: 'textDocument/didOpen',
      params: { textDocument: { uri: unusedSpecUri, languageId: 'typescript', version: 1, text: unusedSpecSource } }
    });

    const published = outgoing
      .filter(f => f.method === 'textDocument/publishDiagnostics')
      .map(f => f.params as LspPublishDiagnosticsParams);
    const publishedSpec = published.find(p => p.uri === unusedSpecUri) as LspPublishDiagnosticsParams;
    expect(publishedSpec.diagnostics).toHaveLength(2);
    for (const diag of publishedSpec.diagnostics) {
      expect(diag.code).toBe(CDI_DIAGNOSTIC_CODES.UNUSED_TEST_DEPLOYMENT_BINDING);
      expect(diag.severity).toBe(2);
      expect(diag.tags).toEqual([1]);
    }
    const publishedGateway = published.find(p => p.uri === gatewayUri) as LspPublishDiagnosticsParams;
    const startupDiag = publishedGateway.diagnostics.find(
      d => d.code === CDI_DIAGNOSTIC_CODES.DEFERRED_STARTUP_REQUIRES_LAZY
    ) as LspDiagnostic;
    const fakeAltDiag = publishedSpec.diagnostics.find(
      d => sliceRange(unusedSpecSource, d.range) === 'FakePaymentGateway'
    ) as LspDiagnostic;

    server.receiveMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'textDocument/codeAction',
      params: {
        textDocument: { uri: unusedSpecUri },
        range: fakeAltDiag.range,
        context: { diagnostics: [fakeAltDiag] }
      }
    });
    server.receiveMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'textDocument/codeAction',
      params: { textDocument: { uri: gatewayUri }, range: startupDiag.range, context: { diagnostics: [startupDiag] } }
    });
    server.dispose();

    const specFixes = outgoing.find(f => f.id === 2)?.result as readonly LspCodeAction[];
    expect(specFixes.map(f => f.title)).toEqual([
      "Remove unused 'FakePaymentGateway' from TestDeployment call",
      "Add 'implements PaymentGateway' to 'FakePaymentGateway'"
    ]);
    const startupFixes = outgoing.find(f => f.id === 3)?.result as readonly LspCodeAction[];
    expect(startupFixes.map(f => f.title)).toEqual([
      'Add @Lazy() to keep deferred @Startup bean out of initial bundle'
    ]);
  });
});
