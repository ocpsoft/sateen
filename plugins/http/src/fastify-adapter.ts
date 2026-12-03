/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { type ContainerScope, runInScope } from '@sateen/cdi';
import {
  attachRequestScope,
  extractRootScope,
  getRequestScope,
  type HttpRequestScopeOptions,
  isPromiseLike,
  type RequestExternals,
  type ScopeSource
} from './types';

/**
 * Fastify hook completion callback signature (`done(err?)`).
 */
export type FastifyDoneCallback = (error?: unknown) => void;

/**
 * Callback-style Fastify `onRequest` / `onResponse` lifecycle hook signature preserving `AsyncLocalStorage` context across downstream handlers.
 */
export type FastifyHookHandler<RequestType extends object, ReplyType extends object> = (
  request: RequestType,
  reply: ReplyType,
  done: FastifyDoneCallback
) => void;

/**
 * Callback-style Fastify `onError` lifecycle hook signature.
 */
export type FastifyErrorHookHandler<RequestType extends object, ReplyType extends object> = (
  request: RequestType,
  reply: ReplyType,
  error: unknown,
  done: FastifyDoneCallback
) => void;

/**
 * Minimal structural Fastify server/plugin instance contract compatible with Fastify v4 and v5 without runtime dependencies.
 */
export interface FastifyInstanceLike<
  RequestType extends object = Record<string, unknown>,
  ReplyType extends object = Record<string, unknown>
> {
  /**
   * Registers a request or response lifecycle hook on the Fastify instance.
   */
  addHook(name: 'onRequest' | 'onResponse', hook: FastifyHookHandler<RequestType, ReplyType>): unknown;

  /**
   * Registers an error lifecycle hook on the Fastify instance.
   */
  addHook(name: 'onError', hook: FastifyErrorHookHandler<RequestType, ReplyType>): unknown;
}

/**
 * Fastify route handler callback executed inside a per-request `ContainerScope`.
 */
export type ScopedFastifyRouteHandler<
  RootExternalsType extends object,
  OverridesType extends object,
  RequestType extends object,
  ReplyType extends object,
  ExtraExternalsType extends object,
  ResultType = unknown
> = (
  reqScope: ContainerScope<RootExternalsType & RequestExternals<RequestType, ExtraExternalsType>, OverridesType>,
  request: RequestType,
  reply: ReplyType
) => Promise<ResultType> | ResultType;

/**
 * Registers `onRequest`, `onError`, and `onResponse` lifecycle hooks on a Fastify instance so every request executes inside
 * an isolated CDI `'request'` scope (`runInScope` + `requireRequestScope(req)`) and deterministically disposes on completion.
 *
 * @param fastify - Fastify server or encapsulated plugin instance.
 * @param source - Root `ContainerScope`, generated container facade, or `TestDeployment`.
 * @param options - Optional `scopeName` override and `extractExternals` callback.
 */
export function registerFastifyRequestScope<
  RequestType extends object = Record<string, unknown>,
  ReplyType extends object = Record<string, unknown>,
  RootExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>,
  ExtraExternalsType extends object = Record<string, unknown>
>(
  fastify: FastifyInstanceLike<RequestType, ReplyType>,
  source: ScopeSource<RootExternalsType, OverridesType>,
  options?: HttpRequestScopeOptions<RequestType, ExtraExternalsType>
): void {
  const rootScope = extractRootScope(source);
  const scopeName = options?.scopeName ?? 'request';
  const extractExternals = options?.extractExternals;

  const enterRequestScope = (request: RequestType, extra: ExtraExternalsType, done: FastifyDoneCallback): void => {
    const mergedExternals = {
      request,
      ...extra
    } as RootExternalsType & RequestExternals<RequestType, ExtraExternalsType>;
    const reqScope = rootScope.createChildScope(scopeName, mergedExternals);
    attachRequestScope(request, reqScope);
    runInScope(reqScope, () => {
      done();
    });
  };

  const settleRequestScope = (request: RequestType, done: FastifyDoneCallback): void => {
    const reqScope = getRequestScope(request);
    if (reqScope === undefined) {
      done();
      return;
    }
    void reqScope
      .init()
      .then(() => reqScope.dispose())
      .then(
        () => done(),
        err => done(err)
      );
  };

  fastify.addHook('onRequest', (request, _reply, done) => {
    if (extractExternals === undefined) {
      enterRequestScope(request, {} as ExtraExternalsType, done);
      return;
    }
    const extracted = extractExternals(request);
    if (isPromiseLike(extracted)) {
      extracted.then(
        extra => enterRequestScope(request, extra, done),
        err => done(err)
      );
      return;
    }
    enterRequestScope(request, extracted, done);
  });

  fastify.addHook('onError', (request, _reply, _error, done) => {
    settleRequestScope(request, done);
  });

  fastify.addHook('onResponse', (request, _reply, done) => {
    settleRequestScope(request, done);
  });
}

/**
 * Wraps an individual Fastify route handler in `container.runScope('request', { request, ...extractExternals(request) }, ...)`.
 *
 * @param source - Root `ContainerScope`, generated container facade, or `TestDeployment`.
 * @param handler - Route handler receiving `(reqScope, request, reply)`.
 * @param options - Optional `scopeName` override and `extractExternals` callback.
 */
/* @__NO_SIDE_EFFECTS__ */
export function withFastifyRequestScope<
  RootExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>,
  RequestType extends object = Record<string, unknown>,
  ReplyType extends object = Record<string, unknown>,
  ExtraExternalsType extends object = Record<string, unknown>,
  ResultType = unknown
>(
  source: ScopeSource<RootExternalsType, OverridesType>,
  handler: ScopedFastifyRouteHandler<
    RootExternalsType,
    OverridesType,
    RequestType,
    ReplyType,
    ExtraExternalsType,
    ResultType
  >,
  options?: HttpRequestScopeOptions<RequestType, ExtraExternalsType>
): (request: RequestType, reply: ReplyType) => Promise<ResultType> {
  const rootScope = extractRootScope(source);
  const scopeName = options?.scopeName ?? 'request';
  const extractExternals = options?.extractExternals;

  return async (request: RequestType, reply: ReplyType): Promise<ResultType> => {
    const extra = extractExternals !== undefined ? await extractExternals(request) : ({} as ExtraExternalsType);
    const mergedExternals = {
      request,
      ...extra
    } as RootExternalsType & RequestExternals<RequestType, ExtraExternalsType>;

    return rootScope.runScope(scopeName, mergedExternals, async reqScope => {
      attachRequestScope(request, reqScope);
      return handler(reqScope, request, reply);
    });
  };
}
