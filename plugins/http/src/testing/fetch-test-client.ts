/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Server } from 'node:http';
import { type ScopedFetchHandler, withFetchRequestScope } from '../fetch-adapter';
import type { HttpRequestScopeOptions } from '../types';
import {
  createAsyncDisposer,
  createBaseUrlFetch,
  DEFAULT_IN_PROCESS_BASE_URL,
  DEFAULT_TEST_HOST,
  type HttpTestDeploymentSource,
  type HttpTestFetch,
  incomingMessageToWebRequest,
  startEphemeralHttpServer,
  toWebRequest,
  writeWebResponseToServerResponse
} from './ephemeral-server';

/**
 * Configuration options for {@link createFetchTestClient}.
 *
 * @typeParam ExtraExternalsType - Additional per-request externals returned by `extractExternals`.
 */
export type FetchTestClientOptions<ExtraExternalsType extends object = Record<string, unknown>> =
  HttpRequestScopeOptions<Request, ExtraExternalsType> & {
    /**
     * When `true`, starts an ephemeral `node:http` loopback server on port `0` (`127.0.0.1` by default) and sends
     * `client.fetch(...)` requests over real HTTP. When `false` or omitted (default), invokes the wrapped handler
     * directly in-process without opening a socket.
     */
    readonly listen?: boolean;

    /**
     * Loopback bind hostname used when `listen: true` (defaults to `'127.0.0.1'`).
     */
    readonly host?: string;

    /**
     * Synthetic base URL used to resolve relative paths in in-process mode (defaults to `'http://test.local'`).
     * Ignored when `listen: true`, where the ephemeral server origin (`http://127.0.0.1:<port>`) is exposed instead.
     */
    readonly baseUrl?: string;

    /**
     * Whether {@link FetchTestClient.dispose} and `await using` also dispose `deployment` (defaults to `true`).
     */
    readonly disposeDeployment?: boolean;
  };

/**
 * Disposable Web Standards Fetch test client returned by {@link createFetchTestClient}.
 *
 * Supports `await using client = await createFetchTestClient(...)` for deterministic server and deployment teardown.
 */
export interface FetchTestClient extends AsyncDisposable {
  /**
   * Base origin URL used to resolve relative request paths (for example `http://test.local` in-process,
   * or `http://127.0.0.1:<port>` when `listen: true`).
   */
  readonly baseUrl: string;

  /**
   * Underlying listening Node HTTP server when `listen: true`, or `undefined` in in-process mode.
   */
  readonly server?: Server;

  /**
   * Sends a Web Standards HTTP request through the request-scoped Fetch handler.
   *
   * @param input - Relative path (such as `'/orders'`), full URL string, `URL`, or `Request` instance.
   * @param init - Optional `RequestInit` overrides.
   */
  readonly fetch: HttpTestFetch;

  /**
   * Closes the ephemeral HTTP server (if started) and disposes the underlying deployment unless `disposeDeployment: false`.
   * Idempotent across repeated calls.
   */
  dispose(): Promise<void>;
}

/**
 * Wraps a request-scoped Web Standards Fetch handler in a disposable test client backed by `deployment`.
 *
 * By default, requests execute directly in-process without opening a network socket. Pass `{ listen: true }` to bind
 * an ephemeral `node:http` server on `127.0.0.1:0` and execute real loopback HTTP requests.
 *
 * @typeParam RootExternalsType - Root container external bindings shape.
 * @typeParam OverridesType - Root container override bindings shape.
 * @typeParam ExtraExternalsType - Per-request external bindings extracted from each `Request`.
 * @param deployment - Active `TestDeployment`, generated container, or root `ContainerScope`.
 * @param handler - Request handler receiving `(reqScope, request)` inside an isolated per-request CDI scope.
 * @param options - Optional scope settings, `listen` mode, `host`, `baseUrl`, and `disposeDeployment` flag.
 */
export async function createFetchTestClient<
  RootExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>,
  ExtraExternalsType extends object = Record<string, unknown>
>(
  deployment: HttpTestDeploymentSource<RootExternalsType, OverridesType>,
  handler: ScopedFetchHandler<RootExternalsType, OverridesType, NoInfer<ExtraExternalsType>, [], Response>,
  options?: FetchTestClientOptions<ExtraExternalsType>
): Promise<FetchTestClient> {
  const scopedHandler = withFetchRequestScope(deployment, handler, options);
  const disposeDeployment = options?.disposeDeployment ?? true;

  if (options?.listen === true) {
    const host = options.host ?? DEFAULT_TEST_HOST;
    let boundBaseUrl = '';
    const started = await startEphemeralHttpServer((req, res) => {
      void (async (): Promise<void> => {
        try {
          const webRequest = await incomingMessageToWebRequest(req, boundBaseUrl);
          const webResponse = await scopedHandler(webRequest);
          await writeWebResponseToServerResponse(webResponse, res);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          res.statusCode = 500;
          res.setHeader('content-type', 'text/plain; charset=utf-8');
          res.end(message);
        }
      })();
    }, host);
    boundBaseUrl = started.baseUrl;

    const dispose = createAsyncDisposer(started.close, deployment, disposeDeployment);
    return {
      baseUrl: started.baseUrl,
      server: started.server,
      fetch: createBaseUrlFetch(started.baseUrl),
      dispose,
      [Symbol.asyncDispose]: dispose
    };
  }

  const baseUrl = options?.baseUrl ?? DEFAULT_IN_PROCESS_BASE_URL;
  const dispose = createAsyncDisposer(undefined, deployment, disposeDeployment);
  return {
    baseUrl,
    fetch: (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
      scopedHandler(toWebRequest(baseUrl, input, init)),
    dispose,
    [Symbol.asyncDispose]: dispose
  };
}
