/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Readable, Writable } from 'node:stream';
import type { LspJsonRpcOutgoingMessage, LspJsonValue } from '../models/lsp-jsonrpc-models';

/**
 * Default maximum allowed byte length (`4 MiB`) for a single LSP header or JSON body frame.
 */
export const DEFAULT_MAX_LSP_FRAME_BYTES = 4 * 1024 * 1024;

/**
 * Configuration options for {@link LspFramingTransport}.
 */
export type LspFramingTransportOptions = {
  /**
   * Maximum allowed byte length for an incoming header block or JSON payload (defaults to {@link DEFAULT_MAX_LSP_FRAME_BYTES}).
   */
  readonly maxFrameBytes?: number;
};

/**
 * Callback invoked for each decoded JSON-RPC payload read from an {@link LspFramingTransport}.
 */
export type LspFramedMessageHandler = (payload: LspJsonValue) => void;

function parseContentLength(headerBlock: string): number | undefined {
  let parsedLength: number | undefined;
  for (const rawLine of headerBlock.split('\r\n')) {
    const colonIdx = rawLine.indexOf(':');
    if (colonIdx === -1) {
      continue;
    }
    const name = rawLine.slice(0, colonIdx).trim().toLowerCase();
    const value = rawLine.slice(colonIdx + 1).trim();
    if (name === 'content-length') {
      if (!/^\d+$/.test(value)) {
        return undefined;
      }
      parsedLength = Number(value);
    }
  }
  return parsedLength;
}

/**
 * Standard LSP 3.17 `Content-Length: <utf8ByteLength>\r\n\r\n<json>` framing reader and writer over Node streams.
 */
export class LspFramingTransport {
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;
  private readonly maxFrameBytes: number;
  private readonly onDataListener: (chunk: Buffer | string) => void;

  /**
   * Attaches `Content-Length` framing to `input` and `output`.
   *
   * @param input - Readable byte stream carrying client LSP frames.
   * @param output - Writable byte stream receiving server LSP frames.
   * @param onMessage - Synchronous callback invoked with each parsed JSON payload.
   * @param options - Optional frame-size security limits.
   */
  public constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly onMessage: LspFramedMessageHandler,
    options: LspFramingTransportOptions = {}
  ) {
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_LSP_FRAME_BYTES;
    this.onDataListener = (chunk: Buffer | string): void => {
      this.handleDataChunk(chunk);
    };
    this.input.on('data', this.onDataListener);
  }

  /**
   * Serializes `message` as UTF-8 JSON prefixed with an exact `Content-Length` byte header.
   *
   * @param message - Outgoing JSON-RPC response or notification.
   */
  public writeMessage(message: LspJsonRpcOutgoingMessage): void {
    if (this.closed) {
      return;
    }
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    this.output.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.output.write(body);
  }

  /**
   * Detaches stream listeners, discards buffered partial bytes, and ignores subsequent writes.
   */
  public close(): void {
    this.closed = true;
    this.buffer = Buffer.alloc(0);
    this.input.off('data', this.onDataListener);
  }

  private writeProtocolError(code: number, message: string): void {
    this.writeMessage({
      jsonrpc: '2.0',
      id: null,
      error: {
        code,
        message
      }
    });
  }

  private handleDataChunk(chunk: Buffer | string): void {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    this.buffer = this.buffer.length === 0 ? incoming : Buffer.concat([this.buffer, incoming]);

    while (!this.closed) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (this.buffer.length > this.maxFrameBytes) {
          this.buffer = Buffer.alloc(0);
          this.writeProtocolError(-32600, 'LSP header exceeds maximum allowed frame size.');
        }
        return;
      }

      const headerBlock = this.buffer.subarray(0, headerEnd).toString('ascii');
      const contentLength = parseContentLength(headerBlock);
      if (contentLength === undefined) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        this.writeProtocolError(-32600, 'Invalid LSP header: missing or malformed Content-Length.');
        continue;
      }

      if (contentLength > this.maxFrameBytes) {
        this.buffer = Buffer.alloc(0);
        this.writeProtocolError(-32600, 'Declared LSP Content-Length exceeds maximum allowed frame size.');
        return;
      }

      const frameEnd = headerEnd + 4 + contentLength;
      if (this.buffer.length < frameEnd) {
        return;
      }

      const rawJson = this.buffer.subarray(headerEnd + 4, frameEnd).toString('utf8');
      this.buffer = this.buffer.subarray(frameEnd);

      let decoded: LspJsonValue;
      try {
        decoded = JSON.parse(rawJson) as LspJsonValue;
      } catch {
        this.writeProtocolError(-32700, 'Parse error: invalid JSON payload.');
        continue;
      }

      this.onMessage(decoded);
    }
  }
}
