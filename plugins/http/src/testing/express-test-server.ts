/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createExpressScopeMiddleware, type ExpressMiddleware, type ExpressResponseLike } from '../express-adapter';
import type { HttpRequestScopeOptions } from '../types';
import {
  createAsyncDisposer,
  createBaseUrlFetch,
  DEFAULT_TEST_HOST,
  type HttpTestDeploymentSource,
  type HttpTestFetch,
  startEphemeralHttpServer
} from './ephemeral-server';

/**
 * Minimal structural Express / Connect application contract callable as a `node:http` `RequestListener` and supporting
 * middleware registration via `use(...)`—requiring zero runtime dependency on Express.
 *
 * @typeParam RequestType - Incoming Express request object shape.
 * @typeParam ResponseType - Outgoing Express response object shape.
 */
export interface ExpressTestAppLike<
  RequestType extends object = IncomingMessage,
  ResponseType extends ExpressResponseLike = ServerResponse
> {
  /**
   * Node HTTP request listener signature invoked by `node:http.createServer(app)`.
   *
   * @param request - Incoming Node HTTP request.
   * @param response - Outgoing Node HTTP response.
   */
  (request: IncomingMessage, response: ServerResponse): void;

  /**
   * Registers an Express / Connect middleware function on the application pipeline.
   *
   * @param middleware - Middleware callback `(req, res, next) => void`.
   */
  use(middleware: ExpressMiddleware<RequestType, ResponseType>): unknown;
}

/**
 * Configuration options for {@link createExpressTestServer}.
 *
 * @typeParam RequestType - Incoming Express request object shape.
 * @typeParam ExtraExternalsType - Additional per-request externals returned by `extractExternals`.
 */
export type ExpressTestServerOptions<
  RequestType extends object = IncomingMessage,
  ExtraExternalsType extends object = Record<string, unknown>
> = HttpRequestScopeOptions<RequestType, ExtraExternalsType> & {
  /**
   * Loopback bind hostname for the ephemeral `node:http` server (defaults to `'127.0.0.1'`).
   */
  readonly host?: string;

  /**
   * Whether {@link ExpressTestServer.dispose} and `await using` also dispose `deployment` (defaults to `true`).
   */
  readonly disposeDeployment?: boolean;
};

/**
 * Disposable Express ephemeral test server handle returned by {@link createExpressTestServer}.
 *
 * Implements `AsyncDisposable` so `await using server = await createExpressTestServer(...)` safely closes both
 * the ephemeral `node:http` server and the underlying CDI deployment.
 *
 * @typeParam AppType - Concrete Express application type passed to {@link createExpressTestServer}.
 * @typeParam RequestType - Incoming Express request object shape.
 * @typeParam ResponseType - Outgoing Express response object shape.
 */
export interface ExpressTestServer<
  AppType extends ExpressTestAppLike<RequestType, ResponseType>,
  RequestType extends object = IncomingMessage,
  ResponseType extends ExpressResponseLike = ServerResponse
> extends AsyncDisposable {
  /**
   * Express application instance with `@sateen/plugin-http` request-scope middleware mounted.
   */
  readonly app: AppType;

  /**
   * Bound ephemeral HTTP server origin (for example `http://127.0.0.1:54321`).
   */
  readonly baseUrl: string;

  /**
   * Underlying listening ephemeral Node HTTP server bound to `baseUrl`.
   */
  readonly server: Server;

  /**
   * Convenience Fetch client bound to `baseUrl` accepting relative paths, `URL`s, or `Request` instances.
   */
  readonly fetch: HttpTestFetch;

  /**
   * Safely closes the ephemeral `node:http` server and disposes the underlying deployment
   * unless `disposeDeployment: false`. Idempotent across repeated calls.
   */
  dispose(): Promise<void>;
}

/**
 * Mounts `@sateen/plugin-http` request-scope middleware on an Express application, binds it to an ephemeral `node:http`
 * server on port `0` (`127.0.0.1` by default), and wraps both the server and `deployment` in an `AsyncDisposable` handle.
 *
 * @typeParam AppType - Concrete Express application type.
 * @typeParam RequestType - Incoming Express request object shape.
 * @typeParam ResponseType - Outgoing Express response object shape.
 * @typeParam RootExternalsType - Root container external bindings shape.
 * @typeParam OverridesType - Root container override bindings shape.
 * @typeParam ExtraExternalsType - Per-request external bindings extracted from each Express request.
 * @param deployment - Active `TestDeployment`, generated container, or root `ContainerScope`.
 * @param app - Callable Express / Connect application supporting `app.use(...)`.
 * @param options - Optional scope settings, `host`, and `disposeDeployment` flag.
 */
export async function createExpressTestServer<
  AppType extends ExpressTestAppLike<RequestType, ResponseType>,
  RequestType extends object = IncomingMessage,
  ResponseType extends ExpressResponseLike = ServerResponse,
  RootExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>,
  ExtraExternalsType extends object = Record<string, unknown>
>(
  deployment: HttpTestDeploymentSource<RootExternalsType, OverridesType>,
  app: AppType & ExpressTestAppLike<RequestType, ResponseType>,
  options?: ExpressTestServerOptions<RequestType, ExtraExternalsType>
): Promise<ExpressTestServer<AppType, RequestType, ResponseType>> {
  const middleware = createExpressScopeMiddleware<
    RequestType,
    ResponseType,
    ExtraExternalsType,
    RootExternalsType,
    OverridesType
  >(deployment, options);

  app.use(middleware);

  const host = options?.host ?? DEFAULT_TEST_HOST;
  const started = await startEphemeralHttpServer(app, host);
  const dispose = createAsyncDisposer(started.close, deployment, options?.disposeDeployment ?? true);

  return {
    app,
    baseUrl: started.baseUrl,
    server: started.server,
    fetch: createBaseUrlFetch(started.baseUrl),
    dispose,
    [Symbol.asyncDispose]: dispose
  };
}
