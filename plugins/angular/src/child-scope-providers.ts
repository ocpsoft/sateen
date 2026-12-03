/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DestroyRef,
  EnvironmentInjector,
  Injector,
  inject,
  type Provider,
  type ProviderToken,
  runInInjectionContext
} from '@angular/core';
import { CdiDeploymentError, type ContainerScope, type StartupRunFilter } from '@sateen/cdi';
import { CDI_CONTAINER_BRIDGE, type CdiBridgeLookup, type CdiLookupToken } from './tokens';

/**
 * Minimal teardown handle returned by `Router.events.subscribe(...)`.
 */
export interface RouterSubscriptionLike {
  /**
   * Detaches the router event listener.
   */
  unsubscribe(): void;
}

/**
 * Minimal observable/subscribable contract implemented by Angular's `Router.events` stream.
 */
export interface RouterSubscribableLike<EventType = unknown> {
  /**
   * Subscribes `next` to emitted router navigation events.
   */
  subscribe(next: (event: EventType) => void): RouterSubscriptionLike;
}

/**
 * Structural subset of Angular's internal `Route` configuration node carrying cached `EnvironmentInjector` references.
 */
export type ActivatedRouteConfigLike = {
  /**
   * Static `Route.providers` `EnvironmentInjector` cached on the `Route` record by Angular Router.
   */
  readonly _injector?: unknown;

  /**
   * Lazy-loaded child `EnvironmentInjector` cached on the `Route` record by Angular Router.
   */
  readonly _loadedInjector?: unknown;
};

/**
 * Structural subset of Angular's `ActivatedRouteSnapshot` tree inspected on settled navigations to detect route branch deactivation.
 */
export type ActivatedRouteSnapshotLike = {
  /**
   * Matched `Route` configuration object for this snapshot node, if any.
   */
  readonly routeConfig?: ActivatedRouteConfigLike | null;

  /**
   * Active child route snapshots beneath this node.
   */
  readonly children: readonly ActivatedRouteSnapshotLike[];
};

/**
 * Zero-dependency structural contract satisfied by `@angular/router`'s `Router` service.
 */
export interface RouterLike {
  /**
   * Stream of router navigation lifecycle events (`NavigationEnd`, `NavigationCancel`, `NavigationError`, etc.).
   */
  readonly events: RouterSubscribableLike<unknown>;

  /**
   * Current router state exposing the active `ActivatedRouteSnapshot` tree.
   */
  readonly routerState: {
    /**
     * Current immutable router state snapshot.
     */
    readonly snapshot: {
      /**
       * Root `ActivatedRouteSnapshot` of the active route tree.
       */
      readonly root: ActivatedRouteSnapshotLike;
    };
  };
}

/**
 * Options accepted by {@link provideCdiChildScope} when binding both contextual externals and explicit child-scoped tokens.
 */
export type ProvideCdiChildScopeOptions<
  ExternalsType extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>
> = {
  /**
   * Optional factory executed inside the child Angular injection context to produce contextual externals (for example `ActivatedRoute` params or `ChangeDetectorRef`).
   */
  readonly externals?: () => ExternalsType;

  /**
   * Optional child-scoped contract or class tokens re-provided at this Angular `Route` or `@Component` injector boundary so `inject(Token)` resolves from the child scope rather than the root injector.
   */
  readonly tokens?: readonly ProviderToken<unknown>[];
};

/**
 * Options accepted by {@link provideCdiRouteScope} when binding route-scoped externals, tokens, and an optional `Router` token for automatic deactivation disposal.
 */
export type ProvideCdiRouteScopeOptions<
  ExternalsType extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>
> = ProvideCdiChildScopeOptions<ExternalsType> & {
  /**
   * Optional Angular `Router` token (`import { Router } from '@angular/router'`) used to observe route branch deactivation on static `Route.providers`.
   */
  readonly routerToken?: ProviderToken<RouterLike>;
};

function isSettledRouterEvent(event: unknown): boolean {
  if (typeof event !== 'object' || event === null) {
    return false;
  }
  const candidate = event as { readonly type?: unknown; readonly urlAfterRedirects?: unknown };
  return (
    candidate.type === 1 ||
    candidate.type === 2 ||
    candidate.type === 3 ||
    typeof candidate.urlAfterRedirects === 'string'
  );
}

function isRouteInjectorActive(snapshot: ActivatedRouteSnapshotLike, envInjector: EnvironmentInjector): boolean {
  const cfg = snapshot.routeConfig;
  if (cfg !== null && cfg !== undefined && (cfg._injector === envInjector || cfg._loadedInjector === envInjector)) {
    return true;
  }
  for (const child of snapshot.children) {
    if (isRouteInjectorActive(child, envInjector)) {
      return true;
    }
  }
  return false;
}

class RouteScopeBridgeController<
  ExternalsType extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>
> implements CdiBridgeLookup
{
  private activeChildBridge: CdiBridgeLookup | undefined;
  private activationEpoch = 0;

  public constructor(
    private readonly parentBridge: CdiBridgeLookup,
    private readonly ngInjector: Injector,
    private readonly externalsFactory?: () => ExternalsType
  ) {}

  public get epoch(): number {
    return this.activationEpoch;
  }

  public get scope(): ContainerScope<Record<string, unknown>, Record<string, unknown>> | undefined {
    return this.activeChildBridge?.scope;
  }

  public get<InstanceType>(token: CdiLookupToken<InstanceType>, qualifier?: string): InstanceType {
    return this.ensureActiveBridge().get(token, qualifier);
  }

  public getAsync<InstanceType>(token: CdiLookupToken<InstanceType>, qualifier?: string): Promise<InstanceType> {
    return this.ensureActiveBridge().getAsync(token, qualifier);
  }

  public getByName<InstanceType>(name: string, qualifier?: string): InstanceType {
    return this.ensureActiveBridge().getByName(name, qualifier);
  }

  public getByNameAsync<InstanceType>(name: string, qualifier?: string): Promise<InstanceType> {
    return this.ensureActiveBridge().getByNameAsync(name, qualifier);
  }

  public hasByName(name: string, qualifier?: string): boolean {
    return this.ensureActiveBridge().hasByName(name, qualifier);
  }

  public getLazyProxyByName<InstanceType>(name: string, qualifier?: string): InstanceType {
    return this.ensureActiveBridge().getLazyProxyByName(name, qualifier);
  }

  public createChildBridge(
    scopeName: string,
    externals?: Readonly<Record<string, unknown>>,
    childNgInjector?: Injector
  ): CdiBridgeLookup {
    return this.ensureActiveBridge().createChildBridge(scopeName, externals, childNgInjector);
  }

  public init(): Promise<void> {
    return this.ensureActiveBridge().init();
  }

  public runStartupTasks(filter?: StartupRunFilter): Promise<void> {
    return this.ensureActiveBridge().runStartupTasks(filter);
  }

  public activate(): void {
    this.ensureActiveBridge();
  }

  public deactivate(): Promise<void> {
    this.activationEpoch += 1;
    return this.dispose();
  }

  public dispose(): Promise<void> {
    const previous = this.activeChildBridge;
    this.activeChildBridge = undefined;
    return previous !== undefined ? previous.dispose() : Promise.resolve();
  }

  private ensureActiveBridge(): CdiBridgeLookup {
    if (this.activeChildBridge === undefined) {
      const childExternals =
        this.externalsFactory !== undefined ? runInInjectionContext(this.ngInjector, this.externalsFactory) : undefined;
      this.activeChildBridge = this.parentBridge.createChildBridge('route', childExternals, this.ngInjector);
    }
    return this.activeChildBridge;
  }
}

/**
 * Creates Angular `Provider[]` entries (compatible with both `Route.providers` and `@Component({ providers })`) that open a contextual CDI child scope and automatically dispose its `@PreDestroy()` / `@Disposes()` hooks when the route or component injector is destroyed.
 *
 * @param scopeName - Custom CDI scope identifier (`'component'`, `'request'`, `'routeSession'`, etc.).
 * @param externalsOrOptions - Optional externals factory `() => ChildExternals` or {@link ProvideCdiChildScopeOptions}.
 */
/* @__NO_SIDE_EFFECTS__ */
export function provideCdiChildScope<
  ExternalsType extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>
>(
  scopeName: string,
  externalsOrOptions?: (() => ExternalsType) | ProvideCdiChildScopeOptions<ExternalsType>
): Provider[] {
  const options: ProvideCdiChildScopeOptions<ExternalsType> =
    typeof externalsOrOptions === 'function' ? { externals: externalsOrOptions } : (externalsOrOptions ?? {});

  const childTokenProviders: Provider[] = [];
  for (const token of options.tokens ?? []) {
    childTokenProviders.push({
      provide: token,
      useFactory: () => inject(CDI_CONTAINER_BRIDGE).get(token as CdiLookupToken<unknown>)
    });
  }

  return [
    {
      provide: CDI_CONTAINER_BRIDGE,
      useFactory: () => {
        const parentBridge = inject(CDI_CONTAINER_BRIDGE, { skipSelf: true, optional: true });
        if (parentBridge === null) {
          throw new CdiDeploymentError(
            'CONFIGURATION_ERROR',
            `Cannot create CDI child scope '${scopeName}': no parent CDI_CONTAINER_BRIDGE was found above this Angular injector.`
          );
        }
        const childNgInjector = inject(Injector);
        const childExternals = options.externals !== undefined ? options.externals() : undefined;
        const childBridge = parentBridge.createChildBridge(scopeName, childExternals, childNgInjector);
        inject(DestroyRef).onDestroy(() => {
          void childBridge.dispose();
        });
        return childBridge;
      }
    },
    ...childTokenProviders
  ];
}

/**
 * Creates guard-safe Angular `Provider[]` entries for `'route'` (`@RouteScoped()`) contextual scopes.
 *
 * Unlike raw static `Route.providers` entries (which Angular Router caches across route navigations),
 * `provideCdiRouteScope` defers CDI child-scope creation until a bean is actually resolved (so cancelled `canMatch` / `canActivate`
 * guards construct zero beans and run zero `@PostConstruct()` hooks) and automatically disposes `@RouteScoped` beans as soon as
 * the route branch leaves the active `RouterState` tree, transparently creating a fresh contextual instance if the user re-enters the route.
 *
 * @param externalsOrOptions - Optional externals factory `() => RouteExternals` or {@link ProvideCdiRouteScopeOptions}.
 */
/* @__NO_SIDE_EFFECTS__ */
export function provideCdiRouteScope<
  ExternalsType extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>
>(externalsOrOptions?: (() => ExternalsType) | ProvideCdiRouteScopeOptions<ExternalsType>): Provider[] {
  const options: ProvideCdiRouteScopeOptions<ExternalsType> =
    typeof externalsOrOptions === 'function' ? { externals: externalsOrOptions } : (externalsOrOptions ?? {});

  const routeTokenProviders: Provider[] = [];
  for (const token of options.tokens ?? []) {
    routeTokenProviders.push({
      provide: token,
      useFactory: () => {
        const controller = inject(CDI_CONTAINER_BRIDGE) as RouteScopeBridgeController<ExternalsType>;
        let cachedEpoch = controller.epoch;
        let cachedInstance = controller.get(token as CdiLookupToken<unknown>);
        if ((typeof cachedInstance !== 'object' || cachedInstance === null) && typeof cachedInstance !== 'function') {
          return cachedInstance;
        }
        const resolveCurrent = (): object => {
          if (cachedEpoch !== controller.epoch) {
            cachedEpoch = controller.epoch;
            cachedInstance = controller.get(token as CdiLookupToken<unknown>);
          }
          return cachedInstance as object;
        };
        const proxyTarget = Object.create(Reflect.getPrototypeOf(cachedInstance as object)) as object;
        return new Proxy(proxyTarget, {
          get(_target, prop): unknown {
            const target = resolveCurrent();
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? (value as (...args: never[]) => unknown).bind(target) : value;
          },
          set(_target, prop, value): boolean {
            const target = resolveCurrent();
            return Reflect.set(target, prop, value, target);
          },
          has(_target, prop): boolean {
            return Reflect.has(resolveCurrent(), prop);
          },
          ownKeys(_target): ArrayLike<string | symbol> {
            return Reflect.ownKeys(resolveCurrent());
          },
          getOwnPropertyDescriptor(proxyObj, prop): PropertyDescriptor | undefined {
            const desc = Reflect.getOwnPropertyDescriptor(resolveCurrent(), prop);
            if (desc === undefined) {
              return undefined;
            }
            if (!desc.configurable) {
              Object.defineProperty(proxyObj, prop, desc);
              return desc;
            }
            return { ...desc, configurable: true };
          },
          getPrototypeOf(_target): object | null {
            return Reflect.getPrototypeOf(resolveCurrent());
          }
        });
      }
    });
  }

  return [
    {
      provide: CDI_CONTAINER_BRIDGE,
      useFactory: () => {
        const parentBridge = inject(CDI_CONTAINER_BRIDGE, { skipSelf: true, optional: true });
        if (parentBridge === null) {
          throw new CdiDeploymentError(
            'CONFIGURATION_ERROR',
            `Cannot create CDI child scope 'route': no parent CDI_CONTAINER_BRIDGE was found above this Angular injector.`
          );
        }
        const ngInjector = inject(Injector);
        const envInjector = inject(EnvironmentInjector);
        const router: RouterLike | null =
          options.routerToken !== undefined ? inject(options.routerToken, { optional: true }) : null;
        const controller = new RouteScopeBridgeController<ExternalsType>(parentBridge, ngInjector, options.externals);

        let routerSub: RouterSubscriptionLike | undefined;
        if (router !== null && ngInjector === envInjector) {
          routerSub = router.events.subscribe(event => {
            if (isSettledRouterEvent(event)) {
              if (isRouteInjectorActive(router.routerState.snapshot.root, envInjector)) {
                controller.activate();
              } else {
                void controller.deactivate();
              }
            }
          });
        }

        inject(DestroyRef).onDestroy(() => {
          routerSub?.unsubscribe();
          void controller.dispose();
        });
        return controller;
      }
    },
    ...routeTokenProviders
  ];
}
