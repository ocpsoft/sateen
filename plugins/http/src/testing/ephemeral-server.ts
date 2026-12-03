/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DisposableContainer, ScopeSource } from '../types';

/**
 * Structural CDI deployment or root scope source accepted by `@sateen/plugin-http/testing` adapters.
 *
 * Satisfied naturally by `TestDeployment`, generated CDI containers, and `ContainerScope` instances without
 * importing `@sateen/test-harness` at runtime.
 *
 * @typeParam ExternalsType - Root container external bindings shape.
 * @typeParam OverridesType - Root container override bindings shape.
 */
export type HttpTestDeploymentSource<
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>
> = ScopeSource<ExternalsType, OverridesType> & DisposableContainer;

/**
 * Convenience Fetch function bound to a test client or ephemeral HTTP test server origin.
 *
 * Accepts relative paths (such as `'/orders'`), absolute URL strings, `URL` instances, or Web Standards `Request` instances.
 *
 * @param input - Relative path, URL, or Web Standards `Request`.
 * @param init - Optional `RequestInit` options.
 */
export type HttpTestFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Internal handle representing a started ephemeral `node:http` loopback server.
 */
export interface StartedEphemeralHttpServer {
  /**
   * Underlying listening Node HTTP server instance.
   */
  readonly server: Server;

  /**
   * Bound ephemeral server origin (`http://<host>:<port>`).
   */
  readonly baseUrl: string;

  /**
   * Closes the ephemeral server and forcefully terminates idle keep-alive sockets.
   */
  close(): Promise<void>;
}

/**
 * Default loopback bind hostname used by ephemeral HTTP test servers.
 */
export const DEFAULT_TEST_HOST = '127.0.0.1';

/**
 * Default synthetic origin used to resolve relative URLs in in-process Fetch test clients.
 */
export const DEFAULT_IN_PROCESS_BASE_URL = 'http://test.local';

/**
 * Creates a Fetch wrapper that resolves relative path strings and `URL` objects against `baseUrl`.
 *
 * @param baseUrl - Bound HTTP server origin (`http://127.0.0.1:<port>`).
 */
/* @__NO_SIDE_EFFECTS__ */
export function createBaseUrlFetch(baseUrl: string): HttpTestFetch {
  return (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (input instanceof Request) {
      return globalThis.fetch(input, init);
    }
    return globalThis.fetch(new URL(input, baseUrl), init);
  };
}

/**
 * Converts a relative path, `URL`, or `Request` plus optional `RequestInit` into a concrete Web Standards `Request`.
 *
 * @param baseUrl - Base origin for resolving relative paths.
 * @param input - Relative path, URL, or `Request` instance.
 * @param init - Optional `RequestInit` overrides.
 */
/* @__NO_SIDE_EFFECTS__ */
export function toWebRequest(baseUrl: string, input: string | URL | Request, init?: RequestInit): Request {
  if (input instanceof Request) {
    return init === undefined ? input : new Request(input, init);
  }
  return new Request(new URL(input, baseUrl), init);
}

/**
 * Converts a Node `IncomingMessage` received by `node:http.Server` into a Web Standards `Request`.
 *
 * @param request - Incoming Node HTTP request stream.
 * @param baseUrl - Origin of the listening `node:http` server.
 */
export async function incomingMessageToWebRequest(request: IncomingMessage, baseUrl: string): Promise<Request> {
  const method = request.method as string;
  const url = new URL(request.url as string, baseUrl);
  const headers = new Headers();
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    headers.append(request.rawHeaders[index], request.rawHeaders[index + 1]);
  }

  let body: ArrayBuffer | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks: Buffer[] = [];
    for await (const chunk of request as AsyncIterable<Buffer>) {
      chunks.push(chunk);
    }
    if (chunks.length > 0) {
      const combined = Buffer.concat(chunks);
      body = combined.buffer.slice(combined.byteOffset, combined.byteOffset + combined.byteLength);
    }
  }

  return new Request(url, { method, headers, body });
}

/**
 * Serializes a Web Standards `Response` onto a Node `http.ServerResponse`.
 *
 * @param response - Web Standards `Response` returned by a Fetch handler.
 * @param target - Active Node `ServerResponse` stream.
 */
export async function writeWebResponseToServerResponse(response: Response, target: ServerResponse): Promise<void> {
  target.statusCode = response.status;
  const setCookies = response.headers.getSetCookie();
  for (const [key, value] of response.headers.entries()) {
    if (key !== 'set-cookie') {
      target.setHeader(key, value);
    }
  }
  if (setCookies.length > 0) {
    target.setHeader('set-cookie', setCookies);
  }
  const payload = Buffer.from(await response.arrayBuffer());
  target.end(payload);
}

/**
 * Closes a Node `http.Server` and immediately terminates keep-alive connections so test teardown never stalls.
 *
 * @param server - Node HTTP server instance to close.
 */
export function closeNodeHttpServer(server: Server): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.close(error => {
      if (error !== undefined) {
        reject(error);
        return;
      }
      resolve();
    });
    server.closeAllConnections();
  });
}

/**
 * Binds an ephemeral `node:http` server on port `0` for `host` and returns its listening handle and origin URL.
 *
 * @param listener - Request listener invoked for each incoming HTTP connection.
 * @param host - Loopback interface hostname (defaults to `'127.0.0.1'`).
 */
export async function startEphemeralHttpServer(
  listener: RequestListener,
  host: string
): Promise<StartedEphemeralHttpServer> {
  const server = createServer(listener);
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, host);
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://${host}:${address.port}`;

  return {
    server,
    baseUrl,
    close: () => closeNodeHttpServer(server)
  };
}

/**
 * Creates an idempotent async disposer that safely closes an optional server target AND disposes the CDI deployment,
 * guaranteeing deployment disposal still executes even if server shutdown throws.
 *
 * @param closeTarget - Optional server/app close callback.
 * @param deployment - CDI deployment or container scope to dispose.
 * @param disposeDeployment - Whether `deployment.dispose()` should run during teardown.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createAsyncDisposer(
  closeTarget: (() => Promise<void>) | undefined,
  deployment: DisposableContainer,
  disposeDeployment: boolean
): () => Promise<void> {
  let disposalPromise: Promise<void> | undefined;

  return (): Promise<void> => {
    disposalPromise ??= (async (): Promise<void> => {
      let closeError: unknown;
      let hasCloseError = false;

      if (closeTarget !== undefined) {
        try {
          await closeTarget();
        } catch (error) {
          closeError = error;
          hasCloseError = true;
        }
      }

      if (disposeDeployment) {
        try {
          await deployment.dispose();
        } catch (disposeError) {
          if (hasCloseError) {
            throw new AggregateError(
              [closeError, disposeError],
              'Failed to close HTTP test server and dispose CDI deployment.'
            );
          }
          throw disposeError;
        }
      }

      if (hasCloseError) {
        throw closeError;
      }
    })();

    return disposalPromise;
  };
}
