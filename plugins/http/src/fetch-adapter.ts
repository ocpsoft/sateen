/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ContainerScope } from '@sateen/cdi';
import {
  attachRequestScope,
  extractRootScope,
  type HttpRequestScopeOptions,
  type RequestExternals,
  type ScopeSource
} from './types';

/**
 * Route or edge worker callback executed inside an isolated per-request `ContainerScope` for Web Standards `Request` / `Response` runtimes.
 */
export type ScopedFetchHandler<
  RootExternalsType extends object,
  OverridesType extends object,
  ExtraExternalsType extends object,
  RestArgs extends readonly unknown[] = readonly unknown[],
  ResponseType = Response
> = (
  reqScope: ContainerScope<RootExternalsType & RequestExternals<Request, ExtraExternalsType>, OverridesType>,
  request: Request,
  ...rest: RestArgs
) => Promise<ResponseType> | ResponseType;

/**
 * Minimal structural request wrapper exposed on Hono-compatible context objects (`c.req.raw`).
 */
export interface FetchRawRequestHolder {
  /**
   * Underlying Web Standards `Request` instance.
   */
  readonly raw: Request;
}

/**
 * Minimal structural context contract matching Hono and edge Fetch middleware pipelines (`c.req.raw`).
 */
export interface FetchMiddlewareContextLike {
  /**
   * Framework request wrapper exposing the raw Web `Request`.
   */
  readonly req: FetchRawRequestHolder;
}

/**
 * Downstream continuation callback passed to Fetch/Hono middleware functions.
 */
export type FetchMiddlewareNext<ResultType = Response | undefined> = () => Promise<ResultType>;

/**
 * Wraps a Web Standards Fetch handler (Cloudflare Workers, Bun, Deno, Hono, Next.js App Router) so every incoming `Request`
 * runs inside `container.runScope('request', { request, ...extractExternals(request) }, ...)` with deterministic `@PreDestroy` / `@Disposes` cleanup.
 *
 * @param source - Root `ContainerScope`, generated container facade, or `TestDeployment`.
 * @param handler - Request handler receiving `(reqScope, request, ...rest)` so request entrypoints resolve from `reqScope` rather than root `container`.
 * @param options - Optional `scopeName` override and `extractExternals` callback for `CdiScopeExternals<'request'>`.
 */
/* @__NO_SIDE_EFFECTS__ */
export function withFetchRequestScope<
  RootExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>,
  ExtraExternalsType extends object = Record<string, unknown>,
  RestArgs extends readonly unknown[] = readonly unknown[],
  ResponseType = Response
>(
  source: ScopeSource<RootExternalsType, OverridesType>,
  handler: ScopedFetchHandler<RootExternalsType, OverridesType, ExtraExternalsType, RestArgs, ResponseType>,
  options?: HttpRequestScopeOptions<Request, ExtraExternalsType>
): (request: Request, ...rest: RestArgs) => Promise<ResponseType> {
  const rootScope = extractRootScope(source);
  const scopeName = options?.scopeName ?? 'request';
  const extractExternals = options?.extractExternals;

  return async (request: Request, ...rest: RestArgs): Promise<ResponseType> => {
    const extra = extractExternals !== undefined ? await extractExternals(request) : ({} as ExtraExternalsType);
    const mergedExternals = {
      request,
      ...extra
    } as RootExternalsType & RequestExternals<Request, ExtraExternalsType>;

    return rootScope.runScope(scopeName, mergedExternals, async reqScope => {
      attachRequestScope(request, reqScope);
      return handler(reqScope, request, ...rest);
    });
  };
}

/**
 * Creates a Hono-compatible Fetch middleware `(ctx, next) => Promise<Response | undefined>` that opens an isolated
 * CDI `'request'` scope around `await next()`, attaches the scope to both `ctx` and `ctx.req.raw`, and disposes it when `next()` settles.
 *
 * @param source - Root `ContainerScope`, generated container facade, or `TestDeployment`.
 * @param options - Optional `scopeName` override and `extractExternals` callback receiving `ctx.req.raw`.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createFetchScopeMiddleware<
  ContextType extends FetchMiddlewareContextLike = FetchMiddlewareContextLike,
  RootExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>,
  ExtraExternalsType extends object = Record<string, unknown>,
  ResultType = Response | undefined
>(
  source: ScopeSource<RootExternalsType, OverridesType>,
  options?: HttpRequestScopeOptions<Request, ExtraExternalsType>
): (context: ContextType, next: FetchMiddlewareNext<ResultType>) => Promise<ResultType> {
  const rootScope = extractRootScope(source);
  const scopeName = options?.scopeName ?? 'request';
  const extractExternals = options?.extractExternals;

  return async (context: ContextType, next: FetchMiddlewareNext<ResultType>): Promise<ResultType> => {
    const rawRequest = context.req.raw;
    const extra = extractExternals !== undefined ? await extractExternals(rawRequest) : ({} as ExtraExternalsType);
    const mergedExternals = {
      request: rawRequest,
      ...extra
    } as RootExternalsType & RequestExternals<Request, ExtraExternalsType>;

    return rootScope.runScope(scopeName, mergedExternals, async reqScope => {
      attachRequestScope(context, reqScope);
      attachRequestScope(rawRequest, reqScope);
      return next();
    });
  };
}
