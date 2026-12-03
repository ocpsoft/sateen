/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Embeddable LSP 3.17 server, workspace coordinator, framing transport, document store, and UTF-16 offset converter for `@sateen`.
 *
 * @packageDocumentation
 */

export {
  canonicalPathToFileUri,
  fileUriToCanonicalPath,
  LspDocumentStore,
  type LspOpenDocument
} from './documents/lsp-document-store';
export { type LspDocumentConversionContext, LspOffsetConverter } from './mapping/lsp-offset-converter';
export type { LspOffsetSpan } from './models/lsp-jsonrpc-models';
export { CdiLspServer, createCdiLspServer } from './server/cdi-lsp-server';
export { LspWorkspaceCoordinator } from './server/lsp-workspace-coordinator';
export {
  DEFAULT_MAX_LSP_FRAME_BYTES,
  type LspFramedMessageHandler,
  LspFramingTransport,
  type LspFramingTransportOptions
} from './transport/lsp-framing-transport';
