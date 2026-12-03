/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { type ContainerScope, runInScope } from '@sateen/cdi';
import {
  attachRequestScope,
  extractRootScope,
  type HttpRequestScopeOptions,
  isPromiseLike,
  type RequestExternals,
  type ScopeSource
} from './types';

/**
 * Express / Connect `next(err?)` continuation callback signature.
 */
export type ExpressNextFunction = (error?: unknown) => void;

/**
 * Minimal structural HTTP response emitter contract compatible with Node `http.ServerResponse` and Express v4/v5 `Response`.
 */
export interface ExpressResponseLike {
  /**
   * Registers a persistent listener for `'finish'` or `'close'` lifecycle events.
   */
  on(event: 'finish' | 'close', listener: () => void): unknown;

  /**
   * Registers a one-time listener for `'finish'` or `'close'` lifecycle events when supported.
   */
  once?(event: 'finish' | 'close', listener: () => void): unknown;
}

/**
 * Standard Express / Connect `(req, res, next) => void` middleware signature.
 */
export type ExpressMiddleware<RequestType extends object, ResponseType extends ExpressResponseLike> = (
  request: RequestType,
  response: ResponseType,
  next: ExpressNextFunction
) => void;

/**
 * Express route handler callback executed inside a per-request `ContainerScope`.
 */
export type ScopedExpressRouteHandler<
  RootExternalsType extends object,
  OverridesType extends object,
  RequestType extends object,
  ResponseType extends object,
  ExtraExternalsType extends object
> = (
  reqScope: ContainerScope<RootExternalsType & RequestExternals<RequestType, ExtraExternalsType>, OverridesType>,
  request: RequestType,
  response: ResponseType,
  next: ExpressNextFunction
) => Promise<unknown> | unknown;

function subscribeResponseCompletion(response: ExpressResponseLike, cleanup: () => void): void {
  if (response.once !== undefined) {
    response.once('finish', cleanup);
    response.once('close', cleanup);
    return;
  }
  response.on('finish', cleanup);
  response.on('close', cleanup);
}

/**
 * Creates an Express / Connect middleware `(req, res, next)` that opens a child CDI `'request'` scope,
 * propagates it across async continuations via `runInScope`, attaches it for `requireRequestScope(req)`,
 * and disposes it idempotently when `res` emits `'finish'` or `'close'`.
 *
 * @param source - Root `ContainerScope`, generated container facade, or `TestDeployment`.
 * @param options - Optional `scopeName` override and `extractExternals` callback.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createExpressScopeMiddleware<
  RequestType extends object = Record<string, unknown>,
  ResponseType extends ExpressResponseLike = ExpressResponseLike,
  ExtraExternalsType extends object = Record<string, unknown>,
  RootExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>
>(
  source: ScopeSource<RootExternalsType, OverridesType>,
  options?: HttpRequestScopeOptions<RequestType, ExtraExternalsType>
): ExpressMiddleware<RequestType, ResponseType> {
  const rootScope = extractRootScope(source);
  const scopeName = options?.scopeName ?? 'request';
  const extractExternals = options?.extractExternals;

  const activateRequestScope = (
    request: RequestType,
    response: ResponseType,
    extra: ExtraExternalsType,
    next: ExpressNextFunction
  ): void => {
    const mergedExternals = {
      request,
      ...extra
    } as RootExternalsType & RequestExternals<RequestType, ExtraExternalsType>;
    const reqScope = rootScope.createChildScope(scopeName, mergedExternals);
    attachRequestScope(request, reqScope);

    let settled = false;
    const cleanup = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      void reqScope.init().then(() => reqScope.dispose());
    };
    subscribeResponseCompletion(response, cleanup);

    runInScope(reqScope, () => {
      next();
    });
  };

  return (request: RequestType, response: ResponseType, next: ExpressNextFunction): void => {
    if (extractExternals === undefined) {
      activateRequestScope(request, response, {} as ExtraExternalsType, next);
      return;
    }
    const extracted = extractExternals(request);
    if (isPromiseLike(extracted)) {
      extracted.then(
        extra => activateRequestScope(request, response, extra, next),
        err => next(err)
      );
      return;
    }
    activateRequestScope(request, response, extracted, next);
  };
}

/**
 * Wraps an Express route handler `(reqScope, req, res, next)` inside `container.runScope('request', ...)`
 * and automatically forwards rejected promises to `next(err)` after request-scope `@PreDestroy` / `@Disposes` cleanup completes.
 *
 * @param source - Root `ContainerScope`, generated container facade, or `TestDeployment`.
 * @param handler - Express route handler receiving `(reqScope, req, res, next)`.
 * @param options - Optional `scopeName` override and `extractExternals` callback.
 */
/* @__NO_SIDE_EFFECTS__ */
export function withExpressRequestScope<
  RootExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>,
  RequestType extends object = Record<string, unknown>,
  ResponseType extends object = Record<string, unknown>,
  ExtraExternalsType extends object = Record<string, unknown>
>(
  source: ScopeSource<RootExternalsType, OverridesType>,
  handler: ScopedExpressRouteHandler<RootExternalsType, OverridesType, RequestType, ResponseType, ExtraExternalsType>,
  options?: HttpRequestScopeOptions<RequestType, ExtraExternalsType>
): (request: RequestType, response: ResponseType, next: ExpressNextFunction) => Promise<void> {
  const rootScope = extractRootScope(source);
  const scopeName = options?.scopeName ?? 'request';
  const extractExternals = options?.extractExternals;

  return async (request: RequestType, response: ResponseType, next: ExpressNextFunction): Promise<void> => {
    try {
      const extra = extractExternals !== undefined ? await extractExternals(request) : ({} as ExtraExternalsType);
      const mergedExternals = {
        request,
        ...extra
      } as RootExternalsType & RequestExternals<RequestType, ExtraExternalsType>;

      await rootScope.runScope(scopeName, mergedExternals, async reqScope => {
        attachRequestScope(request, reqScope);
        await handler(reqScope, request, response, next);
      });
    } catch (error) {
      next(error);
    }
  };
}
