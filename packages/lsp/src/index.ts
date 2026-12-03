/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Zero-dependency Language Server Protocol (LSP 3.17) companion server for `@sateen`.
 *
 * @packageDocumentation
 */

export { type LspCliOptions, runLspCli } from './cli';
export {
  canonicalPathToFileUri,
  fileUriToCanonicalPath,
  LspDocumentStore,
  type LspOpenDocument
} from './documents/lsp-document-store';
export { type LspDocumentConversionContext, LspOffsetConverter } from './mapping/lsp-offset-converter';
export type {
  CdiLspServerOptions,
  LspBackendCodeFix,
  LspBackendDiagnostic,
  LspBackendRelatedLocation,
  LspBackendTextEdit,
  LspCodeAction,
  LspCodeActionContext,
  LspCodeActionParams,
  LspCodeFixQueryOptions,
  LspConnectionHandle,
  LspDiagnostic,
  LspDiagnosticRelatedInformation,
  LspDiagnosticSeverity,
  LspDiagnosticsBackend,
  LspDiagnosticsBackendFactory,
  LspDiagnosticTag,
  LspDidChangeTextDocumentParams,
  LspDidChangeWatchedFilesParams,
  LspDidCloseTextDocumentParams,
  LspDidOpenTextDocumentParams,
  LspDidSaveTextDocumentParams,
  LspFileEvent,
  LspInitializeParams,
  LspInitializeResult,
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
  LspPublishDiagnosticsParams,
  LspRange,
  LspRequestId,
  LspServerCapabilities,
  LspTextDocumentContentChangeEvent,
  LspTextDocumentIdentifier,
  LspTextDocumentItem,
  LspTextEdit,
  LspVersionedTextDocumentIdentifier,
  LspWorkspaceEdit,
  LspWorkspaceFileEntry,
  LspWorkspaceFolder,
  LspWorkspaceSnapshot
} from './models';
export { CdiLspServer, createCdiLspServer } from './server/cdi-lsp-server';
export { LspWorkspaceCoordinator } from './server/lsp-workspace-coordinator';
export {
  DEFAULT_MAX_LSP_FRAME_BYTES,
  type LspFramedMessageHandler,
  LspFramingTransport,
  type LspFramingTransportOptions
} from './transport/lsp-framing-transport';
