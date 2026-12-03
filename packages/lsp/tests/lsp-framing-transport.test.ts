/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { LspJsonObject, LspJsonValue } from '../src/models/lsp-jsonrpc-models';
import { DEFAULT_MAX_LSP_FRAME_BYTES, LspFramingTransport } from '../src/transport/lsp-framing-transport';

function encodeRawFrame(bodyText: string, extraHeaders: readonly string[] = []): Buffer {
  const body = Buffer.from(bodyText, 'utf8');
  const headers = [`Content-Length: ${body.length}`, ...extraHeaders].join('\r\n');
  return Buffer.concat([Buffer.from(`${headers}\r\n\r\n`, 'ascii'), body]);
}

function decodeWrittenFrames(chunks: readonly Buffer[]): readonly LspJsonObject[] {
  let buffer = Buffer.concat(chunks);
  const decoded: LspJsonObject[] = [];
  while (buffer.length > 0) {
    const sep = buffer.indexOf('\r\n\r\n');
    if (sep === -1) {
      break;
    }
    const header = buffer.subarray(0, sep).toString('ascii');
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    if (match === null) {
      break;
    }
    const len = Number(match[1]);
    const body = buffer.subarray(sep + 4, sep + 4 + len).toString('utf8');
    decoded.push(JSON.parse(body) as LspJsonObject);
    buffer = buffer.subarray(sep + 4 + len);
  }
  return decoded;
}

describe('LspFramingTransport', () => {
  it('reads and writes standard Content-Length frames with exact UTF-8 byte lengths', () => {
    expect(DEFAULT_MAX_LSP_FRAME_BYTES).toBe(4 * 1024 * 1024);
    const input = new PassThrough();
    const output = new PassThrough();
    const written: Buffer[] = [];
    output.on('data', (chunk: Buffer) => written.push(Buffer.from(chunk)));

    const received: LspJsonValue[] = [];
    const transport = new LspFramingTransport(input, output, payload => {
      received.push(payload);
    });

    const requestJson = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { label: 'Order 🚀 € 日本語' }
    });
    input.write(encodeRawFrame(requestJson));

    expect(received).toEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { label: 'Order 🚀 € 日本語' }
      }
    ]);

    transport.writeMessage({
      jsonrpc: '2.0',
      id: 1,
      result: { status: 'ready 🚀' }
    });

    expect(decodeWrittenFrames(written)).toEqual([
      {
        jsonrpc: '2.0',
        id: 1,
        result: { status: 'ready 🚀' }
      }
    ]);
    transport.close();
  });

  it('reassembles frames split mid-header and mid-UTF-8 multibyte sequence and handles concatenated frames', () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const received: LspJsonValue[] = [];
    const transport = new LspFramingTransport(input, output, payload => {
      received.push(payload);
    });

    const firstFrame = encodeRawFrame(
      JSON.stringify({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { note: '🚀🧪€' } }),
      ['Content-Type: application/vscode-jsonrpc; charset=utf-8']
    );
    const secondFrame = encodeRawFrame(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'shutdown' }));

    const emojiByteIndex = firstFrame.indexOf(Buffer.from('🚀', 'utf8'));
    input.write(firstFrame.subarray(0, 8));
    input.write(firstFrame.subarray(8, emojiByteIndex + 2));
    input.write(Buffer.concat([firstFrame.subarray(emojiByteIndex + 2), secondFrame]));

    expect(received).toEqual([
      { jsonrpc: '2.0', method: 'textDocument/didOpen', params: { note: '🚀🧪€' } },
      { jsonrpc: '2.0', id: 2, method: 'shutdown' }
    ]);

    const stringInput = new PassThrough();
    stringInput.setEncoding('utf8');
    const stringReceived: LspJsonValue[] = [];
    const stringTransport = new LspFramingTransport(stringInput, output, payload => {
      stringReceived.push(payload);
    });
    const pingBody = JSON.stringify({ jsonrpc: '2.0', method: 'initialized' });
    stringInput.write(`Content-Length: ${Buffer.byteLength(pingBody, 'utf8')}\r\n\r\n${pingBody}`);
    expect(stringReceived).toEqual([{ jsonrpc: '2.0', method: 'initialized' }]);

    stringTransport.close();
    transport.close();
  });

  it('reports JSON-RPC protocol and parse errors on malformed headers or invalid JSON while recovering cleanly', () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const written: Buffer[] = [];
    output.on('data', (chunk: Buffer) => written.push(Buffer.from(chunk)));

    const received: LspJsonValue[] = [];
    const transport = new LspFramingTransport(input, output, payload => {
      received.push(payload);
    });

    input.write(Buffer.from('X-Custom-Header: value\r\nMalformedHeaderWithoutColon\r\n\r\n', 'ascii'));
    input.write(Buffer.from('Content-Length: abc\r\n\r\n', 'ascii'));
    input.write(Buffer.from('Content-Length: 4\r\n\r\n{bad', 'ascii'));
    input.write(encodeRawFrame(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'shutdown' })));

    expect(received).toEqual([{ jsonrpc: '2.0', id: 9, method: 'shutdown' }]);
    const errorFrames = decodeWrittenFrames(written);
    expect(errorFrames).toHaveLength(3);
    expect((errorFrames[0]?.error as LspJsonObject).code).toBe(-32600);
    expect((errorFrames[1]?.error as LspJsonObject).code).toBe(-32600);
    expect((errorFrames[2]?.error as LspJsonObject).code).toBe(-32700);

    transport.close();
  });

  it('enforces maxFrameBytes against oversized headers and declared Content-Length bodies and ignores writes after close', () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const written: Buffer[] = [];
    output.on('data', (chunk: Buffer) => written.push(Buffer.from(chunk)));

    const received: LspJsonValue[] = [];
    const transport = new LspFramingTransport(
      input,
      output,
      payload => {
        received.push(payload);
      },
      { maxFrameBytes: 64 }
    );

    input.write(Buffer.from('X-Overflow: '.padEnd(80, 'a'), 'ascii'));
    input.write(Buffer.from('Content-Length: 512\r\n\r\n', 'ascii'));

    const errors = decodeWrittenFrames(written);
    expect(errors).toHaveLength(2);
    expect((errors[0]?.error as LspJsonObject).code).toBe(-32600);
    expect((errors[1]?.error as LspJsonObject).code).toBe(-32600);
    expect(received).toEqual([]);

    transport.close();
    const countBefore = written.length;
    transport.writeMessage({ jsonrpc: '2.0', id: 1, result: null });
    input.write(encodeRawFrame(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' })));
    expect(written).toHaveLength(countBefore);
    expect(received).toEqual([]);

    const midCloseInput = new PassThrough();
    const midCloseReceived: LspJsonValue[] = [];
    const midCloseTransport: LspFramingTransport = new LspFramingTransport(midCloseInput, output, payload => {
      midCloseReceived.push(payload);
      midCloseTransport.close();
    });
    midCloseInput.write(
      Buffer.concat([
        encodeRawFrame(JSON.stringify({ jsonrpc: '2.0', method: 'exit' })),
        encodeRawFrame(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }))
      ])
    );
    expect(midCloseReceived).toEqual([{ jsonrpc: '2.0', method: 'exit' }]);
  });
});
