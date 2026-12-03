/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * JSON-RPC 2.0 wire primitives and base source-location shapes for LSP 3.17.
 */

/**
 * Scalar JSON primitive carried in JSON-RPC 2.0 payloads.
 */
export type LspJsonPrimitive = string | number | boolean | null;

/**
 * Recursive JSON value carried in JSON-RPC 2.0 payloads.
 */
export type LspJsonValue = LspJsonPrimitive | readonly LspJsonValue[] | LspJsonObject;

/**
 * Immutable JSON object map carried in JSON-RPC 2.0 payloads.
 */
export type LspJsonObject = {
  readonly [key: string]: LspJsonValue | undefined;
};

/**
 * JSON-RPC 2.0 request correlation identifier.
 */
export type LspRequestId = string | number | null;

/**
 * Structured JSON-RPC 2.0 error object returned when request parsing or dispatch fails.
 */
export type LspJsonRpcErrorObject = {
  /**
   * Standard JSON-RPC 2.0 or LSP error code.
   */
  readonly code: number;

  /**
   * Human-readable error summary.
   */
  readonly message: string;

  /**
   * Optional structured error metadata.
   */
  readonly data?: LspJsonValue;
};

/**
 * Incoming JSON-RPC 2.0 request message expecting a correlated response.
 */
export type LspJsonRpcRequestMessage = {
  /**
   * Protocol version literal (`"2.0"`).
   */
  readonly jsonrpc: '2.0';

  /**
   * Correlation identifier echoed back on {@link LspJsonRpcResponseMessage}.
   */
  readonly id: LspRequestId;

  /**
   * LSP method name (for example `"initialize"` or `"textDocument/codeAction"`).
   */
  readonly method: string;

  /**
   * Optional method parameter payload.
   */
  readonly params?: LspJsonValue;
};

/**
 * One-way JSON-RPC 2.0 notification message (either client-to-server or server-to-client).
 */
export type LspJsonRpcNotificationMessage = {
  /**
   * Protocol version literal (`"2.0"`).
   */
  readonly jsonrpc: '2.0';

  /**
   * Notification method name (for example `"textDocument/didChange"` or `"textDocument/publishDiagnostics"`).
   */
  readonly method: string;

  /**
   * Optional notification parameter payload.
   */
  readonly params?: LspJsonValue;
};

/**
 * Outgoing JSON-RPC 2.0 response message correlated to an {@link LspJsonRpcRequestMessage}.
 */
export type LspJsonRpcResponseMessage = {
  /**
   * Protocol version literal (`"2.0"`).
   */
  readonly jsonrpc: '2.0';

  /**
   * Echoed request correlation identifier (`null` when request ID could not be parsed).
   */
  readonly id: LspRequestId;

  /**
   * Successful method result payload when `error` is absent.
   */
  readonly result?: LspJsonValue;

  /**
   * Structured failure payload when request execution failed.
   */
  readonly error?: LspJsonRpcErrorObject;
};

/**
 * Union of incoming JSON-RPC 2.0 client messages handled by the server.
 */
export type LspJsonRpcIncomingMessage = LspJsonRpcRequestMessage | LspJsonRpcNotificationMessage;

/**
 * Union of outgoing JSON-RPC 2.0 server messages written to the framing transport.
 */
export type LspJsonRpcOutgoingMessage = LspJsonRpcResponseMessage | LspJsonRpcNotificationMessage;

/**
 * Zero-based line and UTF-16 code-unit character offset inside a text document (LSP 3.17).
 */
export type LspPosition = {
  /**
   * Zero-based line index.
   */
  readonly line: number;

  /**
   * Zero-based UTF-16 code-unit column offset within `line`.
   */
  readonly character: number;
};

/**
 * Half-open `[start, end)` span inside a text document (LSP 3.17).
 */
export type LspRange = {
  /**
   * Inclusive start position.
   */
  readonly start: LspPosition;

  /**
   * Exclusive end position.
   */
  readonly end: LspPosition;
};

/**
 * Concrete document URI and UTF-16 range pinpointing a related declaration or call site.
 */
export type LspLocation = {
  /**
   * Document `file://` URI.
   */
  readonly uri: string;

  /**
   * Highlighted UTF-16 range inside `uri`.
   */
  readonly range: LspRange;
};

/**
 * Clamped half-open `[start, end)` UTF-16 character offset pair inside a source document.
 */
export type LspOffsetSpan = {
  /**
   * Zero-based inclusive UTF-16 character start offset.
   */
  readonly start: number;

  /**
   * Zero-based exclusive UTF-16 character end offset (`end >= start`).
   */
  readonly end: number;
};
