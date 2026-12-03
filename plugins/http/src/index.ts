/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Zero-dependency Web Standards Fetch, Fastify, and Express request-scope adapter and graceful shutdown lifecycle integration for `@sateen/cdi`.
 *
 * @module @sateen/plugin-http
 */

export type {
  ExpressMiddleware,
  ExpressNextFunction,
  ExpressResponseLike,
  ScopedExpressRouteHandler
} from './express-adapter';
export { createExpressScopeMiddleware, withExpressRequestScope } from './express-adapter';
export type {
  FastifyDoneCallback,
  FastifyErrorHookHandler,
  FastifyHookHandler,
  FastifyInstanceLike,
  ScopedFastifyRouteHandler
} from './fastify-adapter';
export { registerFastifyRequestScope, withFastifyRequestScope } from './fastify-adapter';
export type {
  FetchMiddlewareContextLike,
  FetchMiddlewareNext,
  FetchRawRequestHolder,
  ScopedFetchHandler
} from './fetch-adapter';
export { createFetchScopeMiddleware, withFetchRequestScope } from './fetch-adapter';
export type {
  GracefulShutdownHandle,
  GracefulShutdownOptions,
  ShutdownSignal,
  SignalProcessLike
} from './graceful-shutdown';
export { registerGracefulShutdown } from './graceful-shutdown';
export type {
  ContainerScopeHolder,
  DisposableContainer,
  HttpRequestScopeOptions,
  RequestExternals,
  ScopeSource
} from './types';
export {
  attachRequestScope,
  extractRootScope,
  getRequestScope,
  isPromiseLike,
  requireRequestScope
} from './types';
