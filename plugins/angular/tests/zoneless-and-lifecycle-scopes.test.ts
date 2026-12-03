/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import '@angular/compiler';

import { HttpClient, provideHttpClient } from '@angular/common/http';
import {
  ChangeDetectorRef,
  Component,
  createEnvironmentInjector,
  ElementRef,
  EnvironmentInjector,
  InjectionToken,
  Injector,
  isSignal,
  inject as ngInject,
  provideZonelessChangeDetection
} from '@angular/core';
import { getTestBed, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { BrowserDynamicTestingModule, platformBrowserDynamicTesting } from '@angular/platform-browser-dynamic/testing';
import {
  CdiDeploymentError,
  type ContainerScope,
  createContainerScope,
  Dependent,
  getActiveScope,
  getAmbientScopeStorage,
  getBeanMetadata,
  Lazy,
  PostConstruct,
  PreDestroy,
  Singleton
} from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { Subject } from 'rxjs';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type ActivatedRouteSnapshotLike,
  CDI_CONTAINER_BRIDGE,
  ComponentScoped,
  injectLazy,
  injectLazySignal,
  provideCdiChildScope,
  provideCdiRouteScope,
  provideCdiScope,
  type RouterLike,
  RouteScoped
} from '../src/index';
import { provideTestDeployment } from '../src/testing';
import { provideCdiZoneAmbientScopes, runInZoneScope } from '../src/zone';

const FAKE_ROUTER_TOKEN = new InjectionToken<RouterLike>('FAKE_ROUTER_TOKEN');
const PRIMITIVE_ROUTE_BANNER_TOKEN = new InjectionToken<string>('PRIMITIVE_ROUTE_BANNER_TOKEN');

class FakeRouterHarness implements RouterLike {
  public readonly eventsSubject = new Subject<unknown>();
  public readonly events = {
    subscribe: (next: (event: unknown) => void) => this.eventsSubject.subscribe(next)
  };
  private currentRoot: ActivatedRouteSnapshotLike = { children: [] };

  public get routerState(): { readonly snapshot: { readonly root: ActivatedRouteSnapshotLike } } {
    return {
      snapshot: {
        root: this.currentRoot
      }
    };
  }

  public activateInjectors(primaryInjector?: EnvironmentInjector, childLoadedInjector?: EnvironmentInjector): void {
    this.currentRoot = {
      routeConfig: primaryInjector !== undefined ? { _injector: primaryInjector } : null,
      children:
        childLoadedInjector !== undefined
          ? [{ routeConfig: { _loadedInjector: childLoadedInjector }, children: [] }]
          : []
    };
  }

  public emitNavigationEnd(urlAfterRedirects = '/'): void {
    this.eventsSubject.next({ type: 1, urlAfterRedirects });
  }

  public emitNavigationCancel(): void {
    this.eventsSubject.next({ type: 2 });
  }

  public emitNavigationError(): void {
    this.eventsSubject.next({ type: 3 });
  }

  public emitUrlOnlySettledEvent(urlAfterRedirects: string): void {
    this.eventsSubject.next({ urlAfterRedirects });
  }

  public emitUnrelatedEvent(payload: unknown): void {
    this.eventsSubject.next(payload);
  }
}

@RouteScoped()
class RouteCheckoutDraft {
  public static constructedCount = 0;
  public static postConstructCount = 0;
  public static preDestroyCount = 0;

  public readonly instanceNumber: number;
  public couponCode = 'NONE';
  public initialized = false;
  public disposed = false;

  public constructor(public readonly routeId: string) {
    RouteCheckoutDraft.constructedCount += 1;
    this.instanceNumber = RouteCheckoutDraft.constructedCount;
    Object.defineProperty(this, 'lockedFlag', {
      value: 'immutable-slot',
      configurable: false,
      enumerable: true,
      writable: false
    });
  }

  @PostConstruct()
  public initializeDraft(): void {
    RouteCheckoutDraft.postConstructCount += 1;
    this.initialized = true;
  }

  @PreDestroy()
  public releaseDraft(): void {
    RouteCheckoutDraft.preDestroyCount += 1;
    this.disposed = true;
  }

  public summary(): string {
    return `#${this.instanceNumber}:${this.routeId}:${this.couponCode}:init=${this.initialized}`;
  }
}

@Singleton()
class AngularHttpGatewayBean {
  private readonly http = ngInject(HttpClient);
  public postConstructHttpVerified = false;

  @PostConstruct()
  public verifyContextInPostConstruct(): void {
    this.postConstructHttpVerified = ngInject(HttpClient) === this.http;
  }

  public hasHttpClient(): boolean {
    return this.http instanceof HttpClient;
  }
}

@Lazy()
@Singleton()
class LazyAngularHttpAnalyticsBean {
  private readonly http = ngInject(HttpClient);

  public describeClient(): string {
    return this.http instanceof HttpClient ? 'http-ready-after-lazy-boundary' : 'missing';
  }
}

@ComponentScoped()
class ComponentInspectorPresenter {
  public readonly cdr = ngInject(ChangeDetectorRef);
  public readonly elementRef = ngInject<ElementRef<HTMLElement>>(ElementRef);
  public postConstructTag = '';
  public disposed = false;

  @PostConstruct()
  public captureHostTag(): void {
    const hostEl = ngInject<ElementRef<HTMLElement>>(ElementRef);
    this.postConstructTag = hostEl.nativeElement.tagName.toLowerCase();
  }

  @PreDestroy()
  public onDestroy(): void {
    this.disposed = true;
  }

  public hostTagName(): string {
    return this.elementRef.nativeElement.tagName.toLowerCase();
  }
}

@Lazy()
@Dependent()
class LazyComponentDomReader {
  public readonly cdr = ngInject(ChangeDetectorRef);
  public readonly elementRef = ngInject<ElementRef<HTMLElement>>(ElementRef);

  public readHostClass(): string {
    return `${this.elementRef.nativeElement.tagName.toLowerCase()}:${typeof this.cdr.markForCheck}`;
  }
}

type LazyAnalyticsChart = {
  readonly title: string;
};

const LAZY_CHART_TOKEN = new InjectionToken<LazyAnalyticsChart>('LAZY_CHART_TOKEN');
const FAILING_LAZY_TOKEN = new InjectionToken<LazyAnalyticsChart>('FAILING_LAZY_TOKEN');

@Component({
  standalone: true,
  selector: 'td-zoneless-chart-card',
  template: `
    <div class="status">
      @if (immediateChart.loading()) {
        <span class="loading">loading</span>
      } @else if (immediateChart()) {
        <span class="ready">{{ immediateChart()?.title }}</span>
      }
      <span class="manual">{{ manualChart.value()?.title ?? 'empty' }}</span>
      <span class="err">{{ failingChart.error() ? 'failed' : 'ok' }}</span>
    </div>
  `
})
class ZonelessChartCardComponent {
  public readonly immediateChart = injectLazySignal(LAZY_CHART_TOKEN, { immediate: true });
  public readonly manualChart = injectLazySignal(LAZY_CHART_TOKEN, { qualifier: 'detailed' });
  public readonly failingChart = injectLazySignal(FAILING_LAZY_TOKEN);
}

@Component({
  standalone: true,
  selector: 'td-zoneless-inspector-widget',
  providers: [
    provideCdiChildScope('component', {
      tokens: [ComponentInspectorPresenter]
    })
  ],
  template: `<article class="host-tag">{{ presenter.hostTagName() }}|{{ presenter.postConstructTag }}|{{ lazySummary }}</article>`
})
class ZonelessInspectorWidgetComponent {
  public readonly presenter = ngInject(ComponentInspectorPresenter);
  public readonly loadLazyReader = injectLazy(LazyComponentDomReader);
  public lazySummary = 'pending';

  public async inspectLazily(): Promise<void> {
    const reader = await this.loadLazyReader();
    this.lazySummary = reader.readHostClass();
    this.presenter.cdr.markForCheck();
  }
}

@Component({
  standalone: true,
  selector: 'td-zoneless-inspector-shell',
  imports: [ZonelessInspectorWidgetComponent],
  template: '<section><td-zoneless-inspector-widget /></section>'
})
class ZonelessInspectorShellComponent {}

@Component({
  standalone: true,
  selector: 'td-route-scope-on-component',
  providers: [
    provideCdiRouteScope({
      externals: () => ({ routeId: 'inline-component-route' }),
      tokens: [RouteCheckoutDraft]
    })
  ],
  template: `<p class="draft">{{ draft.summary() }}</p>`
})
class InlineRouteScopedComponent {
  public readonly draft = ngInject(RouteCheckoutDraft);
}

describe('@sateen/plugin-angular zoneless reactivity, lifecycle scopes, guard-safe @PostConstruct, and Angular DI forwarding', () => {
  const activeInjectors: EnvironmentInjector[] = [];

  function trackInjector(injector: EnvironmentInjector): EnvironmentInjector {
    activeInjectors.push(injector);
    return injector;
  }

  beforeAll(() => {
    const testBed = getTestBed();
    if (!testBed.platform) {
      testBed.initTestEnvironment(BrowserDynamicTestingModule, platformBrowserDynamicTesting());
    }
  });

  afterEach(() => {
    while (activeInjectors.length > 0) {
      activeInjectors.pop()?.destroy();
    }
    TestBed.resetTestingModule();
    RouteCheckoutDraft.constructedCount = 0;
    RouteCheckoutDraft.postConstructCount = 0;
    RouteCheckoutDraft.preDestroyCount = 0;
  });

  it('runs in a genuine zoneless runtime without globalThis.Zone and exports @RouteScoped and @ComponentScoped metadata', () => {
    expect((globalThis as { Zone?: unknown }).Zone).toBeUndefined();

    @RouteScoped()
    class DefaultRouteBean {}

    @RouteScoped({ proxy: true })
    class ProxiedRouteBean {}

    @ComponentScoped()
    class DefaultComponentBean {}

    @ComponentScoped({ proxy: true })
    class ProxiedComponentBean {}

    expect(getBeanMetadata(DefaultRouteBean)).toMatchObject({
      scope: 'route',
      scopeProxy: false,
      scopeParent: 'session'
    });
    expect(getBeanMetadata(ProxiedRouteBean)).toMatchObject({
      scope: 'route',
      scopeProxy: true,
      scopeParent: 'session'
    });
    expect(getBeanMetadata(DefaultComponentBean)).toMatchObject({
      scope: 'component',
      scopeProxy: false,
      scopeParent: 'route'
    });
    expect(getBeanMetadata(ProxiedComponentBean)).toMatchObject({
      scope: 'component',
      scopeProxy: true,
      scopeParent: 'route'
    });

    const priorStorage = getAmbientScopeStorage();
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideCdiZoneAmbientScopes()]
    });
    const rootScope = createContainerScope().createChildScope('route');
    const seen = runInZoneScope(rootScope, () => getActiveScope('route'));
    expect(seen).toBe(rootScope);
    TestBed.resetTestingModule();
    expect(getAmbientScopeStorage()).toBe(priorStorage);
  });

  it('drives zoneless Angular Signals and templates via injectLazySignal with deduplication, caching, error recovery, and post-destroy safety', async () => {
    let immediateLoads = 0;
    let qualifiedLoads = 0;
    let shouldFail = true;
    let resolveDeferredAfterDestroy: ((chart: LazyAnalyticsChart) => void) | undefined;
    let rejectDeferredAfterDestroy: ((reason: Error) => void) | undefined;

    const DEFERRED_RESOLVE_TOKEN = new InjectionToken<LazyAnalyticsChart>('DEFERRED_RESOLVE_TOKEN');
    const DEFERRED_REJECT_TOKEN = new InjectionToken<LazyAnalyticsChart>('DEFERRED_REJECT_TOKEN');
    const IMMEDIATE_FAIL_TOKEN = new InjectionToken<LazyAnalyticsChart>('IMMEDIATE_FAIL_TOKEN');

    TestBed.configureTestingModule({
      imports: [ZonelessChartCardComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideCdiScope({
          createScope: () => createContainerScope(),
          bindings: [
            {
              token: LAZY_CHART_TOKEN,
              name: 'LazyAnalyticsChart',
              scope: 'singleton',
              resolveAsync: async () => {
                immediateLoads += 1;
                await Promise.resolve();
                return { title: 'Revenue Overview' };
              }
            },
            {
              name: 'LazyAnalyticsChart',
              qualifier: 'detailed',
              scope: 'singleton',
              resolveAsync: async () => {
                qualifiedLoads += 1;
                await new Promise<void>(resolve => {
                  setTimeout(resolve, 5);
                });
                return { title: 'Detailed Cohort Breakdown' };
              }
            },
            {
              token: FAILING_LAZY_TOKEN,
              name: 'FailingChart',
              scope: 'dependent',
              resolveAsync: async () => {
                await Promise.resolve();
                if (shouldFail) {
                  throw new Error('chart-network-failure');
                }
                return { title: 'Recovered Chart' };
              }
            },
            {
              token: DEFERRED_RESOLVE_TOKEN,
              name: 'DeferredResolveChart',
              scope: 'dependent',
              resolveAsync: () =>
                new Promise<LazyAnalyticsChart>(resolve => {
                  resolveDeferredAfterDestroy = resolve;
                })
            },
            {
              token: DEFERRED_REJECT_TOKEN,
              name: 'DeferredRejectChart',
              scope: 'dependent',
              resolveAsync: () =>
                new Promise<LazyAnalyticsChart>((_resolve, reject) => {
                  rejectDeferredAfterDestroy = reject;
                })
            },
            {
              token: IMMEDIATE_FAIL_TOKEN,
              name: 'ImmediateFailChart',
              scope: 'dependent',
              resolveAsync: async () => {
                await Promise.resolve();
                throw new Error('immediate-load-rejected');
              }
            }
          ]
        })
      ]
    });

    const fixture = TestBed.createComponent(ZonelessChartCardComponent);
    const comp = fixture.componentInstance;

    expect(isSignal(comp.immediateChart)).toBe(true);
    expect(comp.immediateChart.loading()).toBe(true);

    // Zoneless change detection automatically re-renders when immediateChart signal settles!
    await fixture.whenStable();
    expect(immediateLoads).toBe(1);
    expect(comp.immediateChart.loading()).toBe(false);
    expect(comp.immediateChart()?.title).toBe('Revenue Overview');
    expect(fixture.nativeElement.querySelector('.ready')?.textContent).toBe('Revenue Overview');
    expect(fixture.nativeElement.querySelector('.manual')?.textContent).toBe('empty');

    // Concurrent manual load() calls deduplicate in-flight promise and cache settled value
    const [firstManual, secondManual] = await Promise.all([comp.manualChart.load(), comp.manualChart.load()]);
    expect(firstManual).toBe(secondManual);
    expect(qualifiedLoads).toBe(1);
    const cachedManual = await comp.manualChart.load();
    expect(cachedManual).toBe(firstManual);
    expect(qualifiedLoads).toBe(1);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.manual')?.textContent).toBe('Detailed Cohort Breakdown');

    // Error state is captured cleanly and subsequent retry succeeds
    await expect(comp.failingChart.load()).rejects.toThrow('chart-network-failure');
    expect(comp.failingChart.loading()).toBe(false);
    expect(comp.failingChart.error()).toBeInstanceOf(Error);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.err')?.textContent).toBe('failed');

    shouldFail = false;
    const recovered = await comp.failingChart.load();
    expect(recovered.title).toBe('Recovered Chart');
    expect(comp.failingChart.error()).toBeUndefined();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.err')?.textContent).toBe('ok');

    // Verify immediate: true with async failure captures error without unhandled rejection, and post-destroy suppresses signal writes
    const childEnv = createEnvironmentInjector([], TestBed.inject(EnvironmentInjector));
    const deferredResolveSig = childEnv.runInContext(() => injectLazySignal(DEFERRED_RESOLVE_TOKEN));
    const deferredRejectSig = childEnv.runInContext(() => injectLazySignal(DEFERRED_REJECT_TOKEN));
    const immediateFailSig = childEnv.runInContext(() => injectLazySignal(IMMEDIATE_FAIL_TOKEN, { immediate: true }));
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    expect(immediateFailSig.error()).toBeInstanceOf(Error);

    const pendingResolve = deferredResolveSig.load();
    const pendingReject = deferredRejectSig.load();
    childEnv.destroy();

    resolveDeferredAfterDestroy?.({ title: 'Stale After Destroy' });
    rejectDeferredAfterDestroy?.(new Error('stale-rejection'));

    await expect(pendingResolve).resolves.toEqual({ title: 'Stale After Destroy' });
    await expect(pendingReject).rejects.toThrow('stale-rejection');
    expect(deferredResolveSig()).toBeUndefined();
    expect(deferredRejectSig.error()).toBeUndefined();
  });

  it('keeps cancelled route guards zero-cost, flushes sync @PostConstruct on demand, disposes @RouteScoped beans on route deactivation, and refreshes on re-entry', async () => {
    const routerHarness = new FakeRouterHarness();
    const TOKEN_ROUTE_DRAFT = Symbol('RouteCheckoutDraft');
    const TOKEN_ROUTE_BANNER = Symbol('RouteBanner');

    const rootInjector = trackInjector(
      createEnvironmentInjector(
        [
          { provide: FAKE_ROUTER_TOKEN, useValue: routerHarness },
          provideCdiScope({
            createScope: () => createContainerScope(),
            bindings: [
              {
                token: RouteCheckoutDraft,
                name: 'RouteCheckoutDraft',
                scope: 'route',
                resolve: (scope: ContainerScope<Record<string, unknown>, Record<string, unknown>>) =>
                  scope.getOrCreate(
                    TOKEN_ROUTE_DRAFT,
                    currentScope => {
                      const ext = currentScope.externals as { readonly routeId?: string };
                      const instance = new RouteCheckoutDraft(ext.routeId ?? 'default-route');
                      currentScope.registerInit(() => instance.initializeDraft());
                      currentScope.registerDisposable(() => instance.releaseDraft());
                      return instance;
                    },
                    'route'
                  )
              },
              {
                token: PRIMITIVE_ROUTE_BANNER_TOKEN,
                name: 'RouteBanner',
                scope: 'route',
                resolve: (scope: ContainerScope<Record<string, unknown>, Record<string, unknown>>) =>
                  scope.getOrCreate(TOKEN_ROUTE_BANNER, () => 'checkout-banner-v1', 'route')
              }
            ]
          })
        ],
        Injector.create({ providers: [] }) as EnvironmentInjector
      )
    );

    let currentOrderParam = 'ORD-100';
    // Static Route.providers EnvironmentInjector created by Angular Router BEFORE running canMatch / canActivate guards
    const checkoutRouteInjector = trackInjector(
      createEnvironmentInjector(
        [
          ...provideCdiRouteScope({
            routerToken: FAKE_ROUTER_TOKEN,
            externals: () => ({ routeId: currentOrderParam }),
            tokens: [RouteCheckoutDraft, PRIMITIVE_ROUTE_BANNER_TOKEN]
          })
        ],
        rootInjector
      )
    );

    // 1. Guard cancels navigation before any route component renders -> ZERO route beans constructed, ZERO @PostConstruct calls!
    const canActivateCancelled = (): boolean => false;
    expect(canActivateCancelled()).toBe(false);
    routerHarness.activateInjectors(undefined);
    routerHarness.emitNavigationCancel();
    expect(RouteCheckoutDraft.constructedCount).toBe(0);
    expect(RouteCheckoutDraft.postConstructCount).toBe(0);

    // Even if CDI_CONTAINER_BRIDGE handle itself is obtained before a cancelled navigation, no child scope is allocated until a bean is requested
    const routeBridgeHandle = checkoutRouteInjector.get(CDI_CONTAINER_BRIDGE);
    expect(routeBridgeHandle.scope).toBeUndefined();
    routerHarness.emitUnrelatedEvent(null);
    routerHarness.emitUnrelatedEvent({ type: 0 });
    expect(RouteCheckoutDraft.constructedCount).toBe(0);

    // 2. Guard passes and route activates -> resolving RouteCheckoutDraft flushes sync @PostConstruct immediately without APP_INITIALIZER
    const childStepInjector = trackInjector(createEnvironmentInjector([], checkoutRouteInjector));
    routerHarness.activateInjectors(checkoutRouteInjector, childStepInjector);

    const draftProxy = checkoutRouteInjector.get(RouteCheckoutDraft);
    const bannerValue = checkoutRouteInjector.get(PRIMITIVE_ROUTE_BANNER_TOKEN);
    expect(bannerValue).toBe('checkout-banner-v1');
    expect(RouteCheckoutDraft.constructedCount).toBe(1);
    expect(RouteCheckoutDraft.postConstructCount).toBe(1);
    expect(draftProxy.initialized).toBe(true);
    expect(draftProxy instanceof RouteCheckoutDraft).toBe(true);
    expect('couponCode' in draftProxy).toBe(true);
    expect(Object.keys(draftProxy)).toContain('couponCode');
    expect(Object.getOwnPropertyDescriptor(draftProxy, 'couponCode')?.configurable).toBe(true);
    expect(Object.getOwnPropertyDescriptor(draftProxy, 'lockedFlag')?.configurable).toBe(false);
    expect(Object.getOwnPropertyDescriptor(draftProxy, 'nonExistentProp')).toBeUndefined();

    draftProxy.couponCode = 'SAVE20';
    expect(draftProxy.summary()).toBe('#1:ORD-100:SAVE20:init=true');
    expect(routeBridgeHandle.scope?.scopeName).toBe('route');
    expect(routeBridgeHandle.getByName<RouteCheckoutDraft>('RouteCheckoutDraft').couponCode).toBe('SAVE20');
    expect((await routeBridgeHandle.getAsync(RouteCheckoutDraft)).couponCode).toBe('SAVE20');
    expect((await routeBridgeHandle.getByNameAsync<RouteCheckoutDraft>('RouteCheckoutDraft')).couponCode).toBe(
      'SAVE20'
    );
    await routeBridgeHandle.init();

    // Child route navigation keeps the active @RouteScoped bean alive (both as root routeConfig._injector and as a nested child _loadedInjector)
    routerHarness.emitNavigationEnd('/checkout/shipping');
    expect(RouteCheckoutDraft.preDestroyCount).toBe(0);
    expect(draftProxy.couponCode).toBe('SAVE20');

    routerHarness.activateInjectors(childStepInjector, checkoutRouteInjector);
    routerHarness.emitNavigationEnd('/shell/checkout');
    expect(RouteCheckoutDraft.preDestroyCount).toBe(0);
    expect(draftProxy.couponCode).toBe('SAVE20');

    // Also verify _loadedInjector match keeps a lazy-loaded route config injector alive
    const lazyLoadedRouteInjector = trackInjector(
      createEnvironmentInjector([...provideCdiRouteScope(() => ({ routeId: 'LAZY-1' }))], rootInjector)
    );
    const lazyRouteBridge = lazyLoadedRouteInjector.get(CDI_CONTAINER_BRIDGE);
    expect(lazyRouteBridge.get(RouteCheckoutDraft).routeId).toBe('LAZY-1');

    // 3. Navigating away from /checkout to /home deactivates checkoutRouteInjector and disposes @PreDestroy immediately!
    routerHarness.activateInjectors(undefined, lazyLoadedRouteInjector);
    routerHarness.emitNavigationEnd('/home');
    await Promise.resolve();
    expect(RouteCheckoutDraft.preDestroyCount).toBe(1);
    expect(routeBridgeHandle.scope).toBeUndefined();

    // 4. Re-entering /checkout later in the session creates a fresh contextual RouteCheckoutDraft (#3, after #1 and LAZY-1 #2) through the cached Angular token!
    currentOrderParam = 'ORD-205';
    routerHarness.activateInjectors(checkoutRouteInjector);
    expect(draftProxy.summary()).toBe('#3:ORD-205:NONE:init=true');
    expect(RouteCheckoutDraft.constructedCount).toBe(3);
    expect(RouteCheckoutDraft.postConstructCount).toBe(3);

    // Deactivation via NavigationError and urlAfterRedirects duck-typed event also disposes cleanly
    routerHarness.activateInjectors(undefined);
    routerHarness.emitNavigationError();
    await Promise.resolve();
    expect(RouteCheckoutDraft.preDestroyCount).toBe(2);

    // Re-activate once more and deactivate via urlAfterRedirects duck-typed event, then call explicit dispose()
    routerHarness.activateInjectors(checkoutRouteInjector);
    expect(draftProxy.instanceNumber).toBe(4);
    routerHarness.activateInjectors(undefined);
    routerHarness.emitUrlOnlySettledEvent('/signed-out');
    await routeBridgeHandle.dispose();
    expect(RouteCheckoutDraft.preDestroyCount).toBe(3);

    // Nested child scope under route scope + 0-arg provideCdiRouteScope() + missing parent error + component NodeInjector placement
    const nestedComponentBridge = routeBridgeHandle.createChildBridge('component');
    await nestedComponentBridge.dispose();

    const zeroArgRouteInjector = trackInjector(createEnvironmentInjector([...provideCdiRouteScope()], rootInjector));
    expect(zeroArgRouteInjector.get(CDI_CONTAINER_BRIDGE).get(RouteCheckoutDraft).routeId).toBe('default-route');

    const orphanRouteInjector = trackInjector(
      createEnvironmentInjector([...provideCdiRouteScope()], Injector.create({ providers: [] }) as EnvironmentInjector)
    );
    expect(() => orphanRouteInjector.get(CDI_CONTAINER_BRIDGE)).toThrowError(CdiDeploymentError);

    // Component-level provideCdiRouteScope (NodeInjector !== EnvironmentInjector) disposes on component destroy
    TestBed.configureTestingModule({
      imports: [InlineRouteScopedComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideCdiScope({
          createScope: () => createContainerScope(),
          bindings: [
            {
              token: RouteCheckoutDraft,
              name: 'RouteCheckoutDraft',
              scope: 'route',
              resolve: (scope: ContainerScope<Record<string, unknown>, Record<string, unknown>>) =>
                scope.getOrCreate(
                  TOKEN_ROUTE_DRAFT,
                  currentScope => {
                    const ext = currentScope.externals as { readonly routeId?: string };
                    const instance = new RouteCheckoutDraft(ext.routeId ?? 'default');
                    currentScope.registerInit(() => instance.initializeDraft());
                    currentScope.registerDisposable(() => instance.releaseDraft());
                    return instance;
                  },
                  'route'
                )
            }
          ]
        })
      ]
    });
    const compFixture = TestBed.createComponent(InlineRouteScopedComponent);
    await compFixture.whenStable();
    expect(compFixture.nativeElement.querySelector('.draft')?.textContent).toContain('inline-component-route');
    const inlineDraft = compFixture.componentInstance.draft;
    compFixture.destroy();
    await Promise.resolve();
    expect(inlineDraft.disposed).toBe(true);
  });

  it('executes CDI bean construction and @PostConstruct inside Angular runInInjectionContext for root HttpClient and component ChangeDetectorRef / ElementRef across sync, @Lazy, and TestDeployment', async () => {
    // 1. Verify via runtime provideCdiScope + provideCdiChildScope on a Zoneless @Component
    const TOKEN_HTTP_GATEWAY = Symbol('AngularHttpGatewayBean');
    const TOKEN_LAZY_ANALYTICS = Symbol('LazyAngularHttpAnalyticsBean');
    const TOKEN_COMP_PRESENTER = Symbol('ComponentInspectorPresenter');

    TestBed.configureTestingModule({
      imports: [ZonelessInspectorShellComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideCdiScope({
          createScope: () => createContainerScope(),
          bindings: [
            {
              token: AngularHttpGatewayBean,
              name: 'AngularHttpGatewayBean',
              scope: 'singleton',
              eagerSingleton: true,
              resolve: (scope: ContainerScope<Record<string, unknown>, Record<string, unknown>>) =>
                scope.getOrCreate(
                  TOKEN_HTTP_GATEWAY,
                  currentScope => {
                    const instance = new AngularHttpGatewayBean();
                    currentScope.registerInit(() => instance.verifyContextInPostConstruct());
                    return instance;
                  },
                  'singleton'
                )
            },
            {
              name: 'LazyAngularHttpAnalyticsBean',
              scope: 'singleton',
              resolveAsync: (scope: ContainerScope<Record<string, unknown>, Record<string, unknown>>) =>
                scope.getOrCreateAsync(
                  TOKEN_LAZY_ANALYTICS,
                  async currentScope => {
                    await Promise.resolve();
                    return currentScope.runInHostContext(() => new LazyAngularHttpAnalyticsBean());
                  },
                  'singleton'
                )
            },
            {
              token: ComponentInspectorPresenter,
              name: 'ComponentInspectorPresenter',
              scope: 'component',
              resolve: (scope: ContainerScope<Record<string, unknown>, Record<string, unknown>>) =>
                scope.getOrCreate(
                  TOKEN_COMP_PRESENTER,
                  currentScope => {
                    const instance = new ComponentInspectorPresenter();
                    currentScope.registerInit(() => instance.captureHostTag());
                    currentScope.registerDisposable(() => instance.onDestroy());
                    return instance;
                  },
                  'component'
                )
            },
            {
              name: 'LazyComponentDomReader',
              scope: 'dependent',
              resolveAsync: async (scope: ContainerScope<Record<string, unknown>, Record<string, unknown>>) => {
                await Promise.resolve();
                return scope.runInHostContext(() => new LazyComponentDomReader());
              }
            }
          ]
        })
      ]
    });

    const gateway = TestBed.inject(AngularHttpGatewayBean);
    expect(gateway.hasHttpClient()).toBe(true);
    expect(gateway.postConstructHttpVerified).toBe(true);

    const rootBridge = TestBed.inject(CDI_CONTAINER_BRIDGE);
    const lazyAnalytics = await rootBridge.getAsync(LazyAngularHttpAnalyticsBean);
    expect(lazyAnalytics.describeClient()).toBe('http-ready-after-lazy-boundary');

    const widgetFixture = TestBed.createComponent(ZonelessInspectorShellComponent);
    widgetFixture.autoDetectChanges();
    await widgetFixture.whenStable();
    expect(widgetFixture.nativeElement.querySelector('.host-tag')?.textContent).toBe(
      'td-zoneless-inspector-widget|td-zoneless-inspector-widget|pending'
    );

    const childWidget = widgetFixture.debugElement.query(By.directive(ZonelessInspectorWidgetComponent))
      .componentInstance as ZonelessInspectorWidgetComponent;
    await childWidget.inspectLazily();
    await widgetFixture.whenStable();
    expect(widgetFixture.nativeElement.querySelector('.host-tag')?.textContent).toBe(
      'td-zoneless-inspector-widget|td-zoneless-inspector-widget|td-zoneless-inspector-widget:function'
    );

    const presenterInstance = childWidget.presenter;
    widgetFixture.destroy();
    await Promise.resolve();
    expect(presenterInstance.disposed).toBe(true);
    TestBed.resetTestingModule();

    // 2. Verify identical Angular DI injection context forwarding inside TestDeployment TestBed integration!
    await using deployment = await TestDeployment.create()
      .addClasses(LazyAngularHttpAnalyticsBean, ComponentInspectorPresenter, LazyComponentDomReader)
      .boot();

    TestBed.configureTestingModule({
      imports: [ZonelessInspectorShellComponent],
      providers: [provideZonelessChangeDetection(), provideHttpClient(), provideTestDeployment(deployment)]
    });

    const swWidget = TestBed.createComponent(ZonelessInspectorShellComponent);
    swWidget.autoDetectChanges();
    await swWidget.whenStable();
    const swChildWidget = swWidget.debugElement.query(By.directive(ZonelessInspectorWidgetComponent))
      .componentInstance as ZonelessInspectorWidgetComponent;
    await swChildWidget.inspectLazily();
    await swWidget.whenStable();
    expect(swWidget.nativeElement.querySelector('.host-tag')?.textContent).toBe(
      'td-zoneless-inspector-widget|td-zoneless-inspector-widget|td-zoneless-inspector-widget:function'
    );

    const swRootBridge = TestBed.inject(CDI_CONTAINER_BRIDGE);
    const swLazyAnalytics = await swRootBridge.getAsync(LazyAngularHttpAnalyticsBean);
    expect(swLazyAnalytics.describeClient()).toBe('http-ready-after-lazy-boundary');
  });
});
