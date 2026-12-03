/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Zone.js ambient scope propagation adapter for `@sateen/plugin-angular`, keeping `{ proxy: true }` normal-scoped beans
 * active across `await`, `Promise`, and macrotask (`setTimeout`, XHR, DOM event) boundaries in Zone-enabled Angular apps
 * while gracefully falling back to the active {@link AmbientScopeStorage} in Angular 20+ zoneless apps.
 *
 * @module @sateen/plugin-angular/zone
 */

import {
  DestroyRef,
  ENVIRONMENT_INITIALIZER,
  type EnvironmentProviders,
  inject,
  makeEnvironmentProviders
} from '@angular/core';
import {
  type AmbientScopeStorage,
  type ContextualScopeHandle,
  configureAmbientScopeStorage,
  getAmbientScopeStorage,
  runInScope
} from '@sateen/cdi';

const ZONE_AMBIENT_SCOPE_KEY = '@sateen/plugin-angular:ambient-scope-stack';

/**
 * Minimal Zone specification accepted by `Zone.current.fork(...)`.
 */
export type ZoneSpecLike = {
  /**
   * Diagnostic Zone name visible in stack traces.
   */
  readonly name: string;

  /**
   * Inherited key-value properties attached to the forked Zone.
   */
  readonly properties?: Readonly<Record<string, unknown>>;
};

/**
 * Minimal structural Zone.js runtime contract used by {@link ZoneAmbientScopeStorage} without hard runtime imports of `zone.js`.
 */
export interface ZoneLike {
  /**
   * Name of this Zone.
   */
  readonly name: string;

  /**
   * Looks up an inherited property across this Zone and its parent Zones.
   *
   * @param key - Zone property key.
   */
  get(key: string): unknown;

  /**
   * Forks a child Zone carrying `zoneSpec.properties`.
   *
   * @param zoneSpec - Child Zone name and properties.
   */
  fork(zoneSpec: ZoneSpecLike): ZoneLike;

  /**
   * Invokes `callback` synchronously inside this Zone, propagating the Zone across scheduled microtasks and macrotasks.
   *
   * @param callback - Execution body.
   */
  run<ResultType>(callback: () => ResultType): ResultType;
}

/**
 * Global `Zone` constructor/namespace shape when `zone.js` has patched the runtime.
 */
export interface ZoneConstructorLike {
  /**
   * Currently executing Zone.
   */
  readonly current?: ZoneLike;
}

/**
 * Global host object (`globalThis`) optionally exposing `Zone`.
 */
export interface ZoneGlobalHost {
  /**
   * Optional global `Zone` namespace installed by `zone.js`.
   */
  readonly Zone?: ZoneConstructorLike;
}

/**
 * {@link AmbientScopeStorage} implementation backed by `Zone.current.fork(...)` when `Zone.js` is active,
 * falling back transparently to `fallbackStorage` in Angular 20+ zoneless environments where `globalThis.Zone` is absent.
 */
export class ZoneAmbientScopeStorage implements AmbientScopeStorage {
  public constructor(
    private readonly fallbackStorage: AmbientScopeStorage = getAmbientScopeStorage(),
    private readonly host: ZoneGlobalHost = globalThis as ZoneGlobalHost
  ) {}

  public getStore(): readonly ContextualScopeHandle[] | undefined {
    const currentZone = this.host.Zone?.current;
    if (currentZone === undefined) {
      return this.fallbackStorage.getStore();
    }
    return (
      (currentZone.get(ZONE_AMBIENT_SCOPE_KEY) as readonly ContextualScopeHandle[] | undefined) ??
      this.fallbackStorage.getStore()
    );
  }

  public run<ResultType>(store: readonly ContextualScopeHandle[], callback: () => ResultType): ResultType {
    const currentZone = this.host.Zone?.current;
    if (currentZone === undefined) {
      return this.fallbackStorage.run(store, callback);
    }
    const childZone = currentZone.fork({
      name: '@sateen/plugin-angular:ambient-scope',
      properties: {
        [ZONE_AMBIENT_SCOPE_KEY]: store
      }
    });
    return childZone.run(() => this.fallbackStorage.run(store, callback));
  }
}

/**
 * Registers {@link ZoneAmbientScopeStorage} as the active `@sateen/cdi` ambient scope storage for the lifetime of the
 * Angular `EnvironmentInjector`, automatically restoring the prior {@link AmbientScopeStorage} via `DestroyRef.onDestroy`
 * so `TestBed` specs stay completely isolated.
 */
/* @__NO_SIDE_EFFECTS__ */
export function provideCdiZoneAmbientScopes(): EnvironmentProviders {
  return makeEnvironmentProviders([
    {
      provide: ENVIRONMENT_INITIALIZER,
      multi: true,
      useValue: () => {
        const previousStorage = getAmbientScopeStorage();
        const zoneStorage = new ZoneAmbientScopeStorage(previousStorage);
        configureAmbientScopeStorage(zoneStorage);
        inject(DestroyRef).onDestroy(() => {
          configureAmbientScopeStorage(previousStorage);
        });
      }
    }
  ]);
}

/**
 * Executes `fn` with `scope` pushed onto the active Zone.js ambient scope stack (or falls back to `runInScope(scope, fn)`
 * when `globalThis.Zone` is absent in Angular 20+ zoneless applications).
 *
 * @param scope - Active contextual scope handle to bind across async continuations.
 * @param fn - Synchronous or asynchronous callback executed inside `scope`.
 * @param host - Optional global host override (defaults to `globalThis`).
 */
export function runInZoneScope<ScopeType extends ContextualScopeHandle, ResultType>(
  scope: ScopeType,
  fn: () => ResultType,
  host: ZoneGlobalHost = globalThis as ZoneGlobalHost
): ResultType {
  const activeStorage = getAmbientScopeStorage();
  if (activeStorage instanceof ZoneAmbientScopeStorage || host.Zone?.current === undefined) {
    return runInScope(scope, fn);
  }
  const zoneStorage = new ZoneAmbientScopeStorage(activeStorage, host);
  const current = zoneStorage.getStore() ?? [];
  return zoneStorage.run([...current, scope], fn);
}
