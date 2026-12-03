/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '@sateen/cdi';
import { type FastifyInstanceLike, registerFastifyRequestScope } from '../fastify-adapter';
import { extractRootScope, type HttpRequestScopeOptions } from '../types';
import {
  createAsyncDisposer,
  createBaseUrlFetch,
  DEFAULT_TEST_HOST,
  type HttpTestDeploymentSource,
  type HttpTestFetch
} from './ephemeral-server';

/**
 * Minimal structural Fastify `listen` options passed when starting an ephemeral Fastify test server.
 */
export type FastifyListenOptions = {
  /**
   * TCP port to bind (`0` selects an OS-assigned ephemeral port).
   */
  readonly port: number;

  /**
   * Network interface hostname (for example `'127.0.0.1'`).
   */
  readonly host: string;
};

/**
 * Minimal structural Fastify `inject` request descriptor compatible with `light-my-request`.
 */
export type FastifyInjectOptions = {
  /**
   * HTTP request method (defaults to `'GET'` in Fastify).
   */
  readonly method?: string;

  /**
   * Request path or URL (for example `'/orders'`).
   */
  readonly url: string;

  /**
   * Optional HTTP headers map.
   */
  readonly headers?: Readonly<Record<string, string | readonly string[] | undefined>>;

  /**
   * Optional request body payload.
   */
  readonly payload?: string | object | Uint8Array;

  /**
   * Optional query string parameters.
   */
  readonly query?: Readonly<Record<string, string>>;
};

/**
 * Minimal structural Fastify server contract extending {@link FastifyInstanceLike} with optional `inject`, `listen`,
 * and `close` testing lifecycle methods—requiring zero runtime dependency on Fastify.
 *
 * @typeParam RequestType - Fastify request object shape.
 * @typeParam ReplyType - Fastify reply object shape.
 */
export interface FastifyTestInstanceLike<
  RequestType extends object = Record<string, unknown>,
  ReplyType extends object = Record<string, unknown>
> extends FastifyInstanceLike<RequestType, ReplyType> {
  /**
   * Optional Fastify `light-my-request` in-process HTTP injection method.
   *
   * @param options - Request path string or structured {@link FastifyInjectOptions}.
   */
  inject?(options: string | FastifyInjectOptions): Promise<unknown>;

  /**
   * Optional Fastify network listener method (`app.listen({ port: 0, host: '127.0.0.1' })`), returning the bound URL string.
   *
   * @param options - Port and host binding configuration.
   */
  listen?(options: FastifyListenOptions): Promise<string>;

  /**
   * Optional Fastify shutdown method closing active listeners and running `onClose` hooks.
   */
  close?(): Promise<void> | void;
}

/**
 * Configuration options for {@link createFastifyTestServer}.
 *
 * @typeParam RequestType - Fastify request object shape.
 * @typeParam ExtraExternalsType - Additional per-request externals returned by `extractExternals`.
 */
export type FastifyTestServerOptions<
  RequestType extends object = Record<string, unknown>,
  ExtraExternalsType extends object = Record<string, unknown>
> = HttpRequestScopeOptions<RequestType, ExtraExternalsType> & {
  /**
   * When `true`, binds `app` via `app.listen({ port: 0, host })` and populates `baseUrl` and `fetch`.
   * When `false` or omitted (default), keeps `app` in in-process `app.inject(...)` mode without opening a socket.
   */
  readonly listen?: boolean;

  /**
   * Loopback bind hostname passed to `app.listen(...)` when `listen: true` (defaults to `'127.0.0.1'`).
   */
  readonly host?: string;

  /**
   * Whether {@link FastifyTestServer.dispose} and `await using` also dispose `deployment` (defaults to `true`).
   */
  readonly disposeDeployment?: boolean;
};

/**
 * Disposable Fastify test server handle returned by {@link createFastifyTestServer}.
 *
 * Implements `AsyncDisposable` so `await using server = await createFastifyTestServer(...)` safely closes both
 * the Fastify app and the underlying CDI deployment.
 *
 * @typeParam AppType - Concrete Fastify instance type passed to {@link createFastifyTestServer}.
 * @typeParam RequestType - Fastify request object shape.
 * @typeParam ReplyType - Fastify reply object shape.
 */
export interface FastifyTestServer<
  AppType extends FastifyTestInstanceLike<RequestType, ReplyType>,
  RequestType extends object = Record<string, unknown>,
  ReplyType extends object = Record<string, unknown>
> extends AsyncDisposable {
  /**
   * Fastify application instance with CDI request-scope lifecycle hooks registered.
   */
  readonly app: AppType;

  /**
   * Bound ephemeral origin URL returned by `app.listen(...)` when `listen: true`, or `undefined` in `inject` mode.
   */
  readonly baseUrl?: string;

  /**
   * Convenience Fetch client bound to `baseUrl` when `listen: true`, or `undefined` in `inject` mode.
   */
  readonly fetch?: HttpTestFetch;

  /**
   * Safely closes the Fastify instance (when `app.close` is defined) and disposes the underlying deployment
   * unless `disposeDeployment: false`. Idempotent across repeated calls.
   */
  dispose(): Promise<void>;
}

/**
 * Registers `@sateen/plugin-http` request-scope hooks on a Fastify instance and wraps both `app` and `deployment`
 * in an `AsyncDisposable` test server handle.
 *
 * Defaults to Fastify's fast in-process `app.inject(...)` mode. Pass `{ listen: true }` to bind `app` on an ephemeral
 * loopback port (`127.0.0.1:0`) and expose `baseUrl` and `fetch`.
 *
 * @typeParam AppType - Concrete Fastify application type.
 * @typeParam RequestType - Fastify request object shape.
 * @typeParam ReplyType - Fastify reply object shape.
 * @typeParam RootExternalsType - Root container external bindings shape.
 * @typeParam OverridesType - Root container override bindings shape.
 * @typeParam ExtraExternalsType - Per-request external bindings extracted from each Fastify request.
 * @param deployment - Active `TestDeployment`, generated container, or root `ContainerScope`.
 * @param app - Fastify server or encapsulated plugin instance.
 * @param options - Optional scope settings, `listen` mode, `host`, and `disposeDeployment` flag.
 */
export async function createFastifyTestServer<
  AppType extends FastifyTestInstanceLike<RequestType, ReplyType>,
  RequestType extends object = Record<string, unknown>,
  ReplyType extends object = Record<string, unknown>,
  RootExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>,
  ExtraExternalsType extends object = Record<string, unknown>
>(
  deployment: HttpTestDeploymentSource<RootExternalsType, OverridesType>,
  app: AppType & FastifyTestInstanceLike<RequestType, ReplyType>,
  options?: FastifyTestServerOptions<RequestType, ExtraExternalsType>
): Promise<FastifyTestServer<AppType, RequestType, ReplyType>> {
  extractRootScope(deployment);

  const shouldListen = options?.listen === true;
  const host = options?.host ?? DEFAULT_TEST_HOST;
  const listenMethod = shouldListen ? app.listen : undefined;
  if (shouldListen && listenMethod === undefined) {
    throw new CdiDeploymentError(
      'CONFIGURATION_ERROR',
      'Cannot start Fastify test server in listen mode because the provided Fastify instance does not implement listen().'
    );
  }

  registerFastifyRequestScope(app, deployment, options);

  let baseUrl: string | undefined;
  let fetchClient: HttpTestFetch | undefined;
  if (listenMethod !== undefined) {
    baseUrl = await listenMethod.call(app, { port: 0, host });
    fetchClient = createBaseUrlFetch(baseUrl);
  }

  const closeMethod = app.close;
  const closeTarget =
    closeMethod !== undefined
      ? async (): Promise<void> => {
          await closeMethod.call(app);
        }
      : undefined;

  const dispose = createAsyncDisposer(closeTarget, deployment, options?.disposeDeployment ?? true);

  return {
    app,
    baseUrl,
    fetch: fetchClient,
    dispose,
    [Symbol.asyncDispose]: dispose
  };
}
