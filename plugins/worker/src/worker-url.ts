/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WorkerEndpointLike } from './protocol';

/**
 * Fallback base-URL options accepted by {@link resolveWorkerScriptUrl}.
 */
export type ResolveWorkerScriptUrlOptions = {
  /**
   * Optional ESM `import.meta.url` (or transformed base URL/filesystem path) anchoring relative worker resolution.
   */
  readonly metaUrl?: string | URL;

  /**
   * Optional CommonJS `__filename` path fallback used when `metaUrl` is absent or transformed away.
   */
  readonly cjsFilename?: string;

  /**
   * Optional ambient WebView/browser location `href` override (defaults to `globalThis.location?.href`).
   */
  readonly locationHref?: string;
};

/**
 * Contextual metadata passed to a {@link WorkerFactory} when spawning a worker endpoint.
 */
export type WorkerSpawnContext = {
  /**
   * Logical `@RemoteWorker` slice identifier (`'order-search'`).
   */
  readonly targetName: string;

  /**
   * Lazily resolves the target worker script `URL` when requested by the factory.
   */
  readonly resolveScriptUrl?: () => URL;
};

/**
 * Pluggable factory contract spawning a {@link WorkerEndpointLike} for a `@RemoteWorker` client or session factory.
 */
export type WorkerFactory = (context?: WorkerSpawnContext) => WorkerEndpointLike;

/**
 * Scoped restoration handle returned by {@link useWorkerFactoryOverride}.
 */
export interface WorkerFactoryOverrideHandle extends Disposable {
  /**
   * Restores the previous {@link WorkerFactory} override state (idempotent).
   */
  restore(): void;
}

const OPAQUE_OR_NON_HIERARCHICAL_PREFIX = /^(?:about|blob|data|javascript):/iu;
const URI_SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z0-9+.-]+:/u;
const WINDOWS_DRIVE_PATH = /^[a-zA-Z]:[\\/]/u;

let activeWorkerFactoryOverride: WorkerFactory | undefined;

/**
 * Returns the currently active test/runtime {@link WorkerFactory} override installed via {@link useWorkerFactoryOverride}, if any.
 */
/* @__NO_SIDE_EFFECTS__ */
export function getWorkerFactoryOverride(): WorkerFactory | undefined {
  return activeWorkerFactoryOverride;
}

/**
 * Installs a scoped {@link WorkerFactory} override that intercepts worker creation across generated `@RemoteWorker`
 * client stubs and `createRemoteWorkerClient` / `createRemoteSessionFactory` instances until disposed or restored.
 *
 * @param factory - Replacement worker factory (such as `bridge.createWorkerFactory(...)`), or `undefined` to clear.
 */
/* @__NO_SIDE_EFFECTS__ */
export function useWorkerFactoryOverride(factory: WorkerFactory | undefined): WorkerFactoryOverrideHandle {
  const previous = activeWorkerFactoryOverride;
  activeWorkerFactoryOverride = factory;
  let restored = false;
  const restore = (): void => {
    if (restored) {
      return;
    }
    restored = true;
    activeWorkerFactoryOverride = previous;
  };
  return {
    restore,
    [Symbol.dispose]: restore
  };
}

function convertFilesystemPathToFileUrl(rawPath: string): string {
  const posixSlashes = rawPath.replace(/\\/gu, '/');
  const encoded = encodeURI(posixSlashes).replace(/#/gu, '%23').replace(/\?/gu, '%3F');
  return WINDOWS_DRIVE_PATH.test(rawPath) ? `file:///${encoded}` : `file://${encoded}`;
}

function normalizeCandidateBaseUrl(rawBase: string | URL | undefined): string | undefined {
  if (rawBase instanceof URL) {
    return rawBase.href;
  }
  if (typeof rawBase !== 'string' || rawBase.length === 0) {
    return undefined;
  }
  if (WINDOWS_DRIVE_PATH.test(rawBase) || rawBase.startsWith('/')) {
    return convertFilesystemPathToFileUrl(rawBase);
  }
  const unwrapped = rawBase.startsWith('blob:') ? rawBase.slice('blob:'.length) : rawBase;
  if (OPAQUE_OR_NON_HIERARCHICAL_PREFIX.test(unwrapped) || !URI_SCHEME_PREFIX.test(unwrapped)) {
    return undefined;
  }
  return unwrapped;
}

function readAmbientLocationHref(): string | undefined {
  const maybeHref = (globalThis as { readonly location?: { readonly href?: unknown } }).location?.href;
  return typeof maybeHref === 'string' ? maybeHref : undefined;
}

/**
 * Returns `true` when `candidateUrl` is a non-empty hierarchical URL string accepted directly by `new URL('./worker.js', candidateUrl)`
 * without throwing `ERR_INVALID_URL` (supporting `http:`, `https:`, `file:`, `capacitor:`, and `ionic:` while rejecting `undefined`,
 * raw CommonJS filesystem paths, `blob:`, `about:blank`, and `data:` URLs).
 *
 * @param candidateUrl - Runtime `import.meta.url` candidate to inspect.
 */
/* @__NO_SIDE_EFFECTS__ */
export function isDirectWorkerBaseUrl(candidateUrl: unknown): candidateUrl is string {
  if (typeof candidateUrl !== 'string' || candidateUrl.length === 0) {
    return false;
  }
  if (!URI_SCHEME_PREFIX.test(candidateUrl) || OPAQUE_OR_NON_HIERARCHICAL_PREFIX.test(candidateUrl)) {
    return false;
  }
  try {
    new URL('./__probe__.js', candidateUrl);
    return true;
  } catch {
    return false;
  }
}

function isResolveWorkerUrlOptions(
  value: string | URL | ResolveWorkerScriptUrlOptions | undefined
): value is ResolveWorkerScriptUrlOptions {
  return typeof value === 'object' && value !== null && !(value instanceof URL);
}

/**
 * Portable browser-, Capacitor-, ESM-, and CommonJS/Jest-safe worker script URL resolver.
 *
 * Resolves `specifier` against the first valid hierarchical base among `metaUrl`, `options.cjsFilename` (`__filename`),
 * ambient `globalThis.location.href` (`capacitor://localhost/...`, `ionic://localhost/...`, `http://localhost/...`,
 * `https://localhost/...`), or a local `'http://localhost/'` fallback when running in headless CommonJS/JSDOM test VMs.
 *
 * @param specifier - Relative worker module specifier (`'./cdi-order-search.worker.gen.js'`) or absolute `URL`/string.
 * @param baseOrOptions - Optional ESM `import.meta.url` base or {@link ResolveWorkerScriptUrlOptions} bag.
 * @param options - Optional CommonJS `__filename` and ambient `locationHref` fallback options.
 */
/* @__NO_SIDE_EFFECTS__ */
export function resolveWorkerScriptUrl(
  specifier: string | URL,
  baseOrOptions?: string | URL | ResolveWorkerScriptUrlOptions,
  options?: ResolveWorkerScriptUrlOptions
): URL {
  if (specifier instanceof URL) {
    return new URL(specifier.href);
  }
  if (URI_SCHEME_PREFIX.test(specifier)) {
    return new URL(specifier);
  }

  let resolvedOptions: ResolveWorkerScriptUrlOptions | undefined;
  let explicitBase: string | URL | undefined;
  if (isResolveWorkerUrlOptions(baseOrOptions)) {
    resolvedOptions = baseOrOptions;
    explicitBase = baseOrOptions.metaUrl;
  } else {
    resolvedOptions = options;
    explicitBase = baseOrOptions;
  }

  const normalizedSpecifier = specifier.replace(/\\/gu, '/');
  const candidates: ReadonlyArray<string | URL | undefined> = [
    explicitBase,
    resolvedOptions?.cjsFilename,
    resolvedOptions?.locationHref ?? readAmbientLocationHref()
  ];

  for (const candidate of candidates) {
    const normalizedBase = normalizeCandidateBaseUrl(candidate);
    if (normalizedBase !== undefined) {
      try {
        return new URL(normalizedSpecifier, normalizedBase);
      } catch {
        // Continue to next fallback base candidate
      }
    }
  }

  return new URL(normalizedSpecifier, 'http://localhost/');
}
