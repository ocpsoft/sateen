/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure compile-time JSON-RPC 2.0, LSP 3.17, and `@sateen` diagnostics backend contracts.
 *
 * @packageDocumentation
 */

export type {
  LspCodeAction,
  LspCodeActionContext,
  LspCodeActionParams,
  LspInitializeParams,
  LspInitializeResult,
  LspServerCapabilities,
  LspTextEdit,
  LspWorkspaceEdit,
  LspWorkspaceFolder
} from './models/lsp-action-and-lifecycle-models';
export type {
  CdiLspServerOptions,
  LspBackendCodeFix,
  LspBackendDiagnostic,
  LspBackendRelatedLocation,
  LspBackendTextEdit,
  LspCodeFixQueryOptions,
  LspConnectionHandle,
  LspDiagnosticsBackend,
  LspDiagnosticsBackendFactory,
  LspWorkspaceFileEntry,
  LspWorkspaceSnapshot
} from './models/lsp-backend-models';
export type {
  LspJsonObject,
  LspJsonPrimitive,
  LspJsonRpcErrorObject,
  LspJsonRpcIncomingMessage,
  LspJsonRpcNotificationMessage,
  LspJsonRpcOutgoingMessage,
  LspJsonRpcRequestMessage,
  LspJsonRpcResponseMessage,
  LspJsonValue,
  LspLocation,
  LspOffsetSpan,
  LspPosition,
  LspRange,
  LspRequestId
} from './models/lsp-jsonrpc-models';
export type {
  LspDiagnostic,
  LspDiagnosticRelatedInformation,
  LspDiagnosticSeverity,
  LspDiagnosticTag,
  LspDidChangeTextDocumentParams,
  LspDidChangeWatchedFilesParams,
  LspDidCloseTextDocumentParams,
  LspDidOpenTextDocumentParams,
  LspDidSaveTextDocumentParams,
  LspFileEvent,
  LspPublishDiagnosticsParams,
  LspTextDocumentContentChangeEvent,
  LspTextDocumentIdentifier,
  LspTextDocumentItem,
  LspVersionedTextDocumentIdentifier
} from './models/lsp-protocol-models';
