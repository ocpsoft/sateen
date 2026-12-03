/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Readable, Writable } from 'node:stream';
import { type CdiConfig, normalizeRootPath } from '@sateen/cdi/codegen';
import { CdiIdeDiagnosticsSession } from '@sateen/cdi/ts-plugin';
import { fileUriToCanonicalPath } from '../documents/lsp-document-store';
import type { LspCodeActionParams, LspInitializeResult } from '../models/lsp-action-and-lifecycle-models';
import type {
  CdiLspServerOptions,
  LspConnectionHandle,
  LspDiagnosticsBackend,
  LspDiagnosticsBackendFactory
} from '../models/lsp-backend-models';
import type {
  LspJsonObject,
  LspJsonRpcOutgoingMessage,
  LspJsonValue,
  LspRequestId
} from '../models/lsp-jsonrpc-models';
import type {
  LspDidChangeTextDocumentParams,
  LspDidCloseTextDocumentParams,
  LspDidOpenTextDocumentParams,
  LspDidSaveTextDocumentParams
} from '../models/lsp-protocol-models';
import { LspFramingTransport } from '../transport/lsp-framing-transport';
import { LspWorkspaceCoordinator } from './lsp-workspace-coordinator';

const SERVER_NAME = '@sateen/lsp';
const SERVER_VERSION = '0.1.0';

function isJsonObject(value: LspJsonValue | undefined): value is LspJsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractRequestId(payload: LspJsonObject): LspRequestId | undefined {
  const raw = payload.id;
  return typeof raw === 'string' || typeof raw === 'number' || raw === null ? raw : undefined;
}

function createDefaultDiagnosticsBackend(rootDir: string, config?: CdiConfig): LspDiagnosticsBackend {
  const session = new CdiIdeDiagnosticsSession(rootDir, { pluginConfig: config });
  return {
    evaluateDiagnostics: snapshot => session.getWorkspaceDiagnostics(snapshot),
    evaluateTestFileDiagnostics: (snapshot, canonicalTestFile) => session.getDiagnostics(snapshot, canonicalTestFile),
    evaluateCodeFixes: (snapshot, options) => session.getCodeFixes(snapshot, options),
    invalidateConfig: () => session.invalidateConfig()
  };
}

/**
 * Zero-dependency LSP 3.17 companion server surfacing live `@sateen` diagnostics and 1-click Quick Fixes.
 */
export class CdiLspServer {
  private rootDir: string;
  private readonly explicitRootPinned: boolean;
  private readonly backendFactory: LspDiagnosticsBackendFactory;
  private activeBackend: LspDiagnosticsBackend | undefined;
  private readonly coordinator: LspWorkspaceCoordinator;
  private readonly outgoingListeners = new Set<(message: LspJsonRpcOutgoingMessage) => void>();
  private isShutdown = false;

  /**
   * Creates an LSP server instance.
   *
   * @param options - Workspace root, CDI config, backend injection, and transport settings.
   */
  public constructor(private readonly options: CdiLspServerOptions = {}) {
    this.explicitRootPinned = options.rootDir !== undefined;
    this.rootDir = normalizeRootPath(options.rootDir ?? process.cwd());
    this.backendFactory = options.backendFactory ?? createDefaultDiagnosticsBackend;
    this.activeBackend = options.backend;
    this.coordinator = new LspWorkspaceCoordinator(
      () => this.getBackend(),
      notification => this.emitOutgoing(notification),
      options.debounceMs ?? 0
    );
  }

  /**
   * Returns the active canonical workspace root directory.
   */
  public getRootDir(): string {
    return this.rootDir;
  }

  /**
   * Subscribes a listener to outgoing JSON-RPC responses and `publishDiagnostics` notifications.
   *
   * @param listener - Callback invoked for each outgoing server message.
   * @returns Disposer function removing `listener`.
   */
  public onOutgoingMessage(listener: (message: LspJsonRpcOutgoingMessage) => void): () => void {
    this.outgoingListeners.add(listener);
    return (): void => {
      this.outgoingListeners.delete(listener);
    };
  }

  /**
   * Processes a decoded JSON-RPC 2.0 client request or notification.
   *
   * @param rawMessage - Decoded JSON payload.
   */
  public receiveMessage(rawMessage: LspJsonValue): void {
    if (!isJsonObject(rawMessage) || rawMessage.jsonrpc !== '2.0' || typeof rawMessage.method !== 'string') {
      this.emitOutgoing({
        jsonrpc: '2.0',
        id: isJsonObject(rawMessage) ? (extractRequestId(rawMessage) ?? null) : null,
        error: { code: -32600, message: 'Invalid Request: expected a JSON-RPC 2.0 object with string method.' }
      });
      return;
    }

    const requestId = extractRequestId(rawMessage);
    const method = rawMessage.method;
    const params = isJsonObject(rawMessage.params) ? rawMessage.params : undefined;

    if (method === 'exit') {
      this.dispose();
      this.options.onExit?.(this.isShutdown ? 0 : 1);
      return;
    }

    if (requestId !== undefined) {
      this.handleRequest(requestId, method, params);
      return;
    }

    this.handleNotification(method, params);
  }

  /**
   * Synchronously executes any pending debounced diagnostic recomputation across open tabs.
   */
  public flushPendingDiagnostics(): void {
    this.coordinator.flush();
  }

  /**
   * Cancels pending debounce timers and releases active server schedules.
   */
  public dispose(): void {
    this.coordinator.dispose();
  }

  /**
   * Binds LSP `Content-Length` framing over `input` and `output` streams.
   *
   * @param input - Readable client stream.
   * @param output - Writable server stream.
   */
  public connectStreams(input: Readable, output: Writable): LspConnectionHandle {
    const transport = new LspFramingTransport(input, output, payload => this.receiveMessage(payload), {
      maxFrameBytes: this.options.maxFrameBytes
    });
    const unsubscribe = this.onOutgoingMessage(message => transport.writeMessage(message));
    return {
      flush: (): void => this.flushPendingDiagnostics(),
      close: (): void => {
        unsubscribe();
        this.dispose();
        transport.close();
      }
    };
  }

  private handleRequest(id: LspRequestId, method: string, params: LspJsonObject | undefined): void {
    if (this.isShutdown) {
      this.emitOutgoing({
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Server has already received shutdown request.' }
      });
      return;
    }

    if (method === 'initialize') {
      if (!this.explicitRootPinned) {
        const discoveredRoot = this.resolveRootFromInitialize(params);
        if (discoveredRoot !== undefined && discoveredRoot !== this.rootDir) {
          this.rootDir = discoveredRoot;
          this.activeBackend = this.options.backend;
        }
      }
      const result: LspInitializeResult = {
        capabilities: {
          positionEncoding: 'utf-16',
          textDocumentSync: {
            openClose: true,
            change: 2,
            save: { includeText: false }
          },
          codeActionProvider: {
            codeActionKinds: ['quickfix']
          }
        },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION }
      };
      this.emitOutgoing({ jsonrpc: '2.0', id, result });
      return;
    }

    if (method === 'shutdown') {
      this.isShutdown = true;
      this.dispose();
      this.emitOutgoing({ jsonrpc: '2.0', id, result: null });
      return;
    }

    if (method === 'textDocument/codeAction') {
      this.emitOutgoing({
        jsonrpc: '2.0',
        id,
        result: this.coordinator.computeCodeActions(params as LspCodeActionParams | undefined)
      });
      return;
    }

    this.emitOutgoing({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: '${method}'.` }
    });
  }

  private handleNotification(method: string, params: LspJsonObject | undefined): void {
    if (params !== undefined) {
      if (method === 'textDocument/didOpen') {
        this.coordinator.didOpen(params as LspDidOpenTextDocumentParams);
        return;
      }
      if (method === 'textDocument/didChange') {
        this.coordinator.didChange(params as LspDidChangeTextDocumentParams);
        return;
      }
      if (method === 'textDocument/didSave') {
        this.coordinator.didSave(params as LspDidSaveTextDocumentParams);
        return;
      }
      if (method === 'textDocument/didClose') {
        this.coordinator.didClose(params as LspDidCloseTextDocumentParams);
        return;
      }
    }
    if (method === 'workspace/didChangeWatchedFiles') {
      this.coordinator.didChangeWatchedFiles();
    }
  }

  private resolveRootFromInitialize(params: LspJsonObject | undefined): string | undefined {
    if (params === undefined) {
      return undefined;
    }
    if (typeof params.rootUri === 'string' && params.rootUri.length > 0) {
      return fileUriToCanonicalPath(params.rootUri);
    }
    const firstFolder = Array.isArray(params.workspaceFolders) ? params.workspaceFolders[0] : undefined;
    if (isJsonObject(firstFolder) && typeof firstFolder.uri === 'string' && firstFolder.uri.length > 0) {
      return fileUriToCanonicalPath(firstFolder.uri);
    }
    if (typeof params.rootPath === 'string' && params.rootPath.length > 0) {
      return normalizeRootPath(params.rootPath);
    }
    return undefined;
  }

  private getBackend(): LspDiagnosticsBackend {
    if (this.activeBackend === undefined) {
      this.activeBackend = this.backendFactory(this.rootDir, this.options.config);
    }
    return this.activeBackend;
  }

  private emitOutgoing(message: LspJsonRpcOutgoingMessage): void {
    for (const listener of this.outgoingListeners) {
      listener(message);
    }
  }
}

/**
 * Creates a configured {@link CdiLspServer} instance.
 *
 * @param options - Optional workspace root, CDI config, and backend settings.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createCdiLspServer(options: CdiLspServerOptions = {}): CdiLspServer {
  return new CdiLspServer(options);
}
