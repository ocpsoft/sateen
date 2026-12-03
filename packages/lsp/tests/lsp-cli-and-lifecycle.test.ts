/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalPathToFileUri, createCdiLspServer, type LspJsonObject, runLspCli } from '../src/index';
import { CdiLspServer, LspWorkspaceCoordinator } from '../src/server';

const tempDirs: string[] = [];

function createTempWorkspace(): { readonly rootDir: string; write(rel: string, text: string): string } {
  const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sateen-lsp-cli-')));
  tempDirs.push(rootDir);
  return {
    rootDir,
    write(rel: string, text: string): string {
      const full = path.join(rootDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text, 'utf8');
      return full;
    }
  };
}

function sendLspFrame(stream: PassThrough, payload: object): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  stream.write(`Content-Length: ${body.length}\r\n\r\n`);
  stream.write(body);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('CdiLspServer lifecycle & runLspCli', () => {
  it('completes initialize root discovery variants, exercises default backend, and handles malformed or post-shutdown requests', () => {
    expect(typeof LspWorkspaceCoordinator).toBe('function');
    const ws = createTempWorkspace();
    const orderFile = ws.write('src/order-service.ts', 'export class OrderService {}');
    const testFile = ws.write('tests/order-service.test.ts', 'export const ok = true;');
    const exitCodes: number[] = [];

    const defaultServer = new CdiLspServer({ onExit: code => exitCodes.push(code) });
    const outgoing: LspJsonObject[] = [];
    const unsubscribe = defaultServer.onOutgoingMessage(msg => outgoing.push(msg as LspJsonObject));

    defaultServer.receiveMessage('not-an-object');
    defaultServer.receiveMessage({ jsonrpc: '2.0', method: 42 } as unknown as LspJsonObject);
    defaultServer.receiveMessage({ jsonrpc: '2.0', id: 10, method: 42 } as unknown as LspJsonObject);
    defaultServer.receiveMessage({ jsonrpc: '2.0', id: 90, method: 'initialize' });
    defaultServer.receiveMessage({ jsonrpc: '2.0', id: 91, method: 'initialize', params: {} });
    defaultServer.receiveMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { rootUri: canonicalPathToFileUri(ws.rootDir) }
    });
    expect(defaultServer.getRootDir()).toBe(ws.rootDir);

    defaultServer.receiveMessage({ jsonrpc: '2.0', method: 'initialized' });
    defaultServer.receiveMessage({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id: 1 } });
    defaultServer.receiveMessage({ jsonrpc: '2.0', method: '$/setTrace', params: { value: 'off' } });
    defaultServer.receiveMessage({ jsonrpc: '2.0', method: 'textDocument/didOpen' });
    defaultServer.receiveMessage({
      jsonrpc: '2.0',
      method: 'textDocument/didOpen',
      params: {
        textDocument: {
          uri: canonicalPathToFileUri(orderFile),
          languageId: 'typescript',
          version: 1,
          text: 'export class OrderService {}'
        }
      }
    });
    defaultServer.receiveMessage({
      jsonrpc: '2.0',
      method: 'textDocument/didOpen',
      params: {
        textDocument: {
          uri: canonicalPathToFileUri(testFile),
          languageId: 'typescript',
          version: 1,
          text: 'export const ok = true;'
        }
      }
    });
    defaultServer.receiveMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'textDocument/codeAction',
      params: {
        textDocument: { uri: canonicalPathToFileUri(orderFile) },
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
        context: {
          diagnostics: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
              code: 96523,
              message: 'test'
            }
          ]
        }
      }
    });
    defaultServer.receiveMessage({
      jsonrpc: '2.0',
      method: 'workspace/didChangeWatchedFiles',
      params: { changes: [] }
    });
    defaultServer.receiveMessage({ jsonrpc: '2.0', id: 3, method: 'workspace/unknownMethod' });
    defaultServer.receiveMessage({ jsonrpc: '2.0', id: 4, method: 'shutdown' });
    defaultServer.receiveMessage({ jsonrpc: '2.0', id: 5, method: 'textDocument/codeAction', params: {} });
    defaultServer.receiveMessage({ jsonrpc: '2.0', method: 'exit' });

    expect(exitCodes).toEqual([0]);
    expect(outgoing.some(m => m.id === 1 && (m.result as LspJsonObject)?.capabilities !== undefined)).toBe(true);
    expect(outgoing.some(m => m.id === 3 && (m.error as LspJsonObject)?.code === -32601)).toBe(true);
    expect(outgoing.some(m => m.id === 5 && (m.error as LspJsonObject)?.code === -32600)).toBe(true);

    unsubscribe();
    defaultServer.dispose();

    const workspaceFoldersServer = createCdiLspServer({
      backendFactory: () => ({
        evaluateDiagnostics: () => new Map(),
        evaluateTestFileDiagnostics: () => [],
        evaluateCodeFixes: () => [],
        invalidateConfig: () => undefined
      })
    });
    workspaceFoldersServer.receiveMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { workspaceFolders: [{ uri: canonicalPathToFileUri(ws.rootDir), name: 'ws' }] }
    });
    expect(workspaceFoldersServer.getRootDir()).toBe(ws.rootDir);

    const rootPathServer = createCdiLspServer();
    rootPathServer.receiveMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { rootUri: null, rootPath: ws.rootDir }
    });
    expect(rootPathServer.getRootDir()).toBe(ws.rootDir);

    const nullIdServer = createCdiLspServer();
    const nullIdReplies: LspJsonObject[] = [];
    nullIdServer.onOutgoingMessage(msg => nullIdReplies.push(msg as LspJsonObject));
    nullIdServer.receiveMessage({ jsonrpc: '2.0', id: null, method: 'shutdown' });
    expect(nullIdReplies[0]?.id).toBeNull();

    const directCoordinator = new LspWorkspaceCoordinator(
      () => ({
        evaluateDiagnostics: () => new Map(),
        evaluateTestFileDiagnostics: () => [],
        evaluateCodeFixes: () => [],
        invalidateConfig: () => undefined
      }),
      () => undefined
    );
    directCoordinator.dispose();
  });

  it('executes runLspCli across help, version, flag validation, stdio exit codes, and stream EOF', async () => {
    const ws = createTempWorkspace();
    const collectText = (s: PassThrough): (() => string) => {
      const chunks: Buffer[] = [];
      s.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
      return () => Buffer.concat(chunks).toString('utf8');
    };

    expect(await runLspCli(['-h'])).toBe(0);

    const helpOut = new PassThrough();
    const readHelp = collectText(helpOut);
    expect(await runLspCli(['--help'], { stdout: helpOut })).toBe(0);
    expect(readHelp()).toContain('sateen-lsp');

    const verOut = new PassThrough();
    const readVer = collectText(verOut);
    expect(await runLspCli(['--version'], { stdout: verOut })).toBe(0);
    expect(await runLspCli(['-v'], { stdout: verOut })).toBe(0);
    expect(readVer()).toContain('0.1.0');

    const errOut = new PassThrough();
    const readErr = collectText(errOut);
    expect(await runLspCli(['--root'], { stderr: errOut })).toBe(1);
    expect(await runLspCli(['--root', '--stdio'], { stderr: errOut })).toBe(1);
    expect(await runLspCli(['--root='], { stderr: errOut })).toBe(1);
    expect(await runLspCli(['--unknown-flag'], { stderr: errOut })).toBe(1);
    expect(readErr()).toContain('Unknown option');

    const stdin1 = new PassThrough();
    const stdout1 = new PassThrough();
    const session1 = runLspCli(['--stdio', `--root=${ws.rootDir}`], { stdin: stdin1, stdout: stdout1 });
    sendLspFrame(stdin1, { jsonrpc: '2.0', id: 1, method: 'shutdown' });
    sendLspFrame(stdin1, { jsonrpc: '2.0', method: 'exit' });
    expect(await session1).toBe(0);

    const stdin2 = new PassThrough();
    const stdout2 = new PassThrough();
    const session2 = runLspCli(['--stdio'], { stdin: stdin2, stdout: stdout2 });
    sendLspFrame(stdin2, { jsonrpc: '2.0', method: 'exit' });
    expect(await session2).toBe(1);

    const stdin3 = new PassThrough();
    const stdout3 = new PassThrough();
    const session3 = runLspCli(['--root', ws.rootDir], { stdin: stdin3, stdout: stdout3 });
    stdin3.end();
    expect(await session3).toBe(0);
  });
});
