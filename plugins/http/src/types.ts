/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError, type ContainerScope } from '@sateen/cdi';

/**
 * Behavioral contract implemented by generated CDI containers, `ContainerScope` instances, and `TestDeployment` handles.
 */
export interface DisposableContainer {
  /**
   * Disposes all managed singleton/scoped beans in reverse instantiation order.
   */
  dispose(): Promise<void>;
}

/**
 * Structural wrapper exposing a root `ContainerScope` property (such as a generated `AppContainer` or `TestDeployment`).
 */
export type ContainerScopeHolder<
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>
> = {
  /**
   * Underlying root `ContainerScope` backing the container or deployment.
   */
  readonly scope?: ContainerScope<ExternalsType, OverridesType>;
};

/**
 * Accepted container or root scope source passed to `@sateen/plugin-http` request adapters.
 */
export type ScopeSource<
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>
> = ContainerScope<ExternalsType, OverridesType> | ContainerScopeHolder<ExternalsType, OverridesType>;

/**
 * Contextual external values bound on each HTTP `'request'` scope (`{ request, ...extracted }`).
 */
export type RequestExternals<RequestType, ExtraExternalsType extends object = Record<string, unknown>> = {
  /**
   * Raw incoming HTTP request object for the active request scope.
   */
  readonly request: RequestType;
} & ExtraExternalsType;

/**
 * Common configuration options shared by Fetch, Fastify, and Express request-scope adapters.
 */
export type HttpRequestScopeOptions<RequestType, ExtraExternalsType extends object = Record<string, unknown>> = {
  /**
   * Contextual scope name opened per incoming HTTP request (defaults to `'request'`, matching `@RequestScoped()` and `CdiScopeExternals<'request'>`).
   */
  readonly scopeName?: string;

  /**
   * Optional synchronous or asynchronous extractor supplying typed `CdiScopeExternals<'request'>` properties merged alongside `{ request }`.
   */
  readonly extractExternals?: (request: RequestType) => ExtraExternalsType | Promise<ExtraExternalsType>;
};

const REQUEST_SCOPE_MAP = new WeakMap<object, ContainerScope<Record<string, unknown>, Record<string, never>>>();

function isContainerScope<ExternalsType extends object, OverridesType extends object>(
  source: ScopeSource<ExternalsType, OverridesType>
): source is ContainerScope<ExternalsType, OverridesType> {
  return 'createChildScope' in source && typeof source.createChildScope === 'function';
}

/**
 * Extracts the active root {@link ContainerScope} from either a direct `ContainerScope` or a generated container / `TestDeployment` facade.
 *
 * @param source - Root `ContainerScope` or container object exposing `.scope`.
 */
export function extractRootScope<
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>
>(source: ScopeSource<ExternalsType, OverridesType>): ContainerScope<ExternalsType, OverridesType> {
  if (isContainerScope(source)) {
    return source;
  }
  if (source.scope !== undefined) {
    return source.scope;
  }
  throw new CdiDeploymentError(
    'CONFIGURATION_ERROR',
    'Provided HTTP container handle does not expose an active root ContainerScope.'
  );
}

/**
 * Associates an active request `ContainerScope` with a request or framework context object in a non-mutating `WeakMap`.
 *
 * @param target - Request or framework context object.
 * @param scope - Active child request `ContainerScope`.
 */
export function attachRequestScope<ExternalsType extends object, OverridesType extends object>(
  target: object,
  scope: ContainerScope<ExternalsType, OverridesType>
): void {
  REQUEST_SCOPE_MAP.set(target, scope as unknown as ContainerScope<Record<string, unknown>, Record<string, never>>);
}

/**
 * Returns the active request `ContainerScope` previously bound to `requestOrContext`, or `undefined` when outside an HTTP request scope.
 *
 * @param requestOrContext - Incoming Web `Request`, Fastify request, Express request, or Hono context object.
 */
export function getRequestScope<
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>
>(requestOrContext: object): ContainerScope<ExternalsType, OverridesType> | undefined {
  return REQUEST_SCOPE_MAP.get(requestOrContext) as ContainerScope<ExternalsType, OverridesType> | undefined;
}

/**
 * Returns the active request `ContainerScope` bound to `requestOrContext`, throwing `CdiDeploymentError('SCOPE_NOT_ACTIVE', ...)` if none is attached.
 *
 * @param requestOrContext - Incoming Web `Request`, Fastify request, Express request, or Hono context object.
 */
export function requireRequestScope<
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>
>(requestOrContext: object): ContainerScope<ExternalsType, OverridesType> {
  const found = getRequestScope<ExternalsType, OverridesType>(requestOrContext);
  if (found !== undefined) {
    return found;
  }
  throw new CdiDeploymentError(
    'SCOPE_NOT_ACTIVE',
    'No active CDI request scope is attached to the provided HTTP request object. Ensure @sateen/plugin-http middleware or route wrapper is registered.'
  );
}

/**
 * Checks whether a value is a `PromiseLike` instance.
 *
 * @param value - Candidate return value from `extractExternals`.
 */
export function isPromiseLike<ValueType>(value: ValueType | Promise<ValueType>): value is Promise<ValueType> {
  return typeof value === 'object' && value !== null && 'then' in value && typeof value.then === 'function';
}
