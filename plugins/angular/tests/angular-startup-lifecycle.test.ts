/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import '@angular/compiler';

import {
  ApplicationInitStatus,
  Component,
  createEnvironmentInjector,
  type EnvironmentInjector,
  InjectionToken,
  Injector,
  inject as ngInject,
  provideZonelessChangeDetection
} from '@angular/core';
import { getTestBed, TestBed } from '@angular/core/testing';
import { BrowserDynamicTestingModule, platformBrowserDynamicTesting } from '@angular/platform-browser-dynamic/testing';
import {
  createContainerScope,
  createStartupCoordinator,
  defineScope,
  Lazy,
  PostConstruct,
  PreDestroy,
  Priority,
  Singleton,
  Startup,
  type StartupPhaseContext,
  type StartupTask
} from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { Subject } from 'rxjs';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type ActivatedRouteSnapshotLike,
  CDI_CONTAINER_BRIDGE,
  ContainerScopeBridge,
  provideCdiChildScope,
  provideCdiRouteScope,
  provideCdiScope,
  type RouterLike,
  RouteScoped
} from '../src/index';
import { provideTestDeployment } from '../src/testing';

const ROUTER_TOKEN = new InjectionToken<RouterLike>('STARTUP_TEST_ROUTER_TOKEN');
const ROUTE_TENANT_TOKEN = new InjectionToken<string>('ROUTE_TENANT_TOKEN');

const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

type TelemetryBatchSpec = {
  readonly batchSize: number;
};

class OrderPlacedEvent {
  public constructor(public readonly orderId: string) {}
}

class InMemoryRouterHarness implements RouterLike {
  private readonly stream = new Subject<unknown>();
  public readonly events = {
    subscribe: (next: (event: unknown) => void) => this.stream.subscribe(next)
  };
  private rootSnapshot: ActivatedRouteSnapshotLike = { children: [] };

  public get routerState(): { readonly snapshot: { readonly root: ActivatedRouteSnapshotLike } } {
    return { snapshot: { root: this.rootSnapshot } };
  }

  public setActiveRouteInjector(activeInjector?: EnvironmentInjector): void {
    this.rootSnapshot = {
      routeConfig: activeInjector !== undefined ? { _injector: activeInjector } : null,
      children: []
    };
  }

  public emitNavigationEnd(urlAfterRedirects: string): void {
    this.stream.next({ type: 1, urlAfterRedirects });
  }

  public emitNavigationCancel(): void {
    this.stream.next({ type: 2 });
  }
}

const AngularSessionScoped = defineScope('session');

@Singleton()
@Priority(100)
@Startup()
class OrderSchemaStartupBean {
  public static timeline: string[] = [];

  @PostConstruct()
  public initSchema(): void {
    OrderSchemaStartupBean.timeline.push('root:blocking:sync');
  }
}

@Singleton()
@Priority(20)
@Lazy()
@Startup({ phase: 'blocking' })
class LazyPaymentKeyWarmup {
  @PostConstruct()
  public async loadKeys(): Promise<void> {
    await Promise.resolve();
    OrderSchemaStartupBean.timeline.push('root:blocking:lazy');
  }
}

@Singleton()
@Lazy()
@Startup({ phase: 'idle', timeoutMs: 100 })
class LazySearchIndexWarmup {
  @PostConstruct()
  public warmSearch(): void {
    OrderSchemaStartupBean.timeline.push('root:idle:search');
  }
}

@AngularSessionScoped()
@Startup()
class SessionAuditStartupBean {
  @PostConstruct()
  public openSession(): void {
    OrderSchemaStartupBean.timeline.push('session:blocking:open');
  }

  @PreDestroy()
  public closeSession(): void {
    OrderSchemaStartupBean.timeline.push('session:blocking:close');
  }
}

@RouteScoped()
@Startup()
class RouteBreadcrumbStartupBean {
  private readonly tenant = ngInject(ROUTE_TENANT_TOKEN);

  @PostConstruct()
  public activateBreadcrumb(): void {
    OrderSchemaStartupBean.timeline.push(`route:blocking:open:${this.tenant}`);
  }

  @PreDestroy()
  public clearBreadcrumb(): void {
    OrderSchemaStartupBean.timeline.push(`route:blocking:close:${this.tenant}`);
  }
}

@RouteScoped()
@Lazy()
@Startup({ phase: 'background', delayMs: 45 })
class DelayedRouteTelemetryExporter {
  @PostConstruct()
  public flushRouteMetrics(): void {
    OrderSchemaStartupBean.timeline.push('route:background:flushed');
  }
}

@Component({
  standalone: true,
  selector: 'td-order-boot-probe',
  template: `<div class="timeline">{{ renderedTimeline }}</div>`
})
class OrderBootProbeComponent {
  public readonly renderedTimeline = OrderSchemaStartupBean.timeline.join('|');
}

describe('@sateen/plugin-angular APP_INITIALIZER @Startup() orchestration and child-scope lifecycle', () => {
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
  });

  it('awaits sync and @Lazy blocking @Startup tasks in APP_INITIALIZER before component render and aborts deferred tasks on destroy', async () => {
    OrderSchemaStartupBean.timeline = [];
    const caughtErrors: string[] = [];
    const TOKEN_SYNC = Symbol('SyncBlocking');
    const TOKEN_LAZY_BLOCKING = Symbol('LazyBlocking');
    const TOKEN_BG_DELAYED = Symbol('BgDelayed');
    const TOKEN_IDLE = Symbol('IdleTask');
    const TOKEN_EVENT = Symbol('EventTask');
    const TOKEN_CUSTOM = Symbol('CustomTask');

    const buildScope = () => createContainerScope();
    type TestScope = ReturnType<typeof buildScope>;

    const registerTestStartup = (
      scope: TestScope,
      options?: { readonly mode?: 'all' | 'blocking' | 'none' }
    ): Promise<void> =>
      createStartupCoordinator({
        resolveErrorHandler: () => ({
          handleStartupError: (err, task) => {
            caughtErrors.push(`${task.beanName}:${(err as Error).message}`);
          }
        }),
        phaseHandlers: {
          'telemetry-batch': () => ({
            schedule: async (tasks: readonly StartupTask<TelemetryBatchSpec>[], ctx: StartupPhaseContext) => {
              for (const entry of tasks) {
                if (!ctx.signal.aborted) {
                  OrderSchemaStartupBean.timeline.push(`custom:batch:${entry.options.batchSize}`);
                  await entry.activate();
                }
              }
            }
          })
        },
        tasks: [
          {
            beanName: 'LazyPaymentKeyWarmup',
            scopeName: 'singleton',
            phase: 'blocking',
            priority: 20,
            lazy: true,
            activate: s =>
              s.getOrCreateAsync(TOKEN_LAZY_BLOCKING, async () => {
                await pause(5);
                OrderSchemaStartupBean.timeline.push('blocking:lazy');
                return { warm: true };
              })
          },
          {
            beanName: 'OrderSchemaStartupBean',
            scopeName: 'singleton',
            phase: 'blocking',
            priority: 100,
            lazy: false,
            activate: async s => {
              const bean = s.getOrCreate(TOKEN_SYNC, inner => {
                inner.registerInit(() => void OrderSchemaStartupBean.timeline.push('blocking:sync'));
                return { ready: true };
              });
              s.flushSyncInits();
              await s.init();
              return bean;
            }
          },
          {
            beanName: 'AbortedBackgroundExporter',
            scopeName: 'singleton',
            phase: 'background',
            priority: 10,
            lazy: true,
            delayMs: 60_000,
            activate: s =>
              s.getOrCreateAsync(TOKEN_BG_DELAYED, async () => {
                OrderSchemaStartupBean.timeline.push('background:never-runs');
                return {};
              })
          },
          {
            beanName: 'FailingBackgroundWorker',
            scopeName: 'singleton',
            phase: 'background',
            priority: 50,
            lazy: true,
            activate: async () => {
              throw new Error('Telemetry socket closed');
            }
          },
          {
            beanName: 'IdleSearchIndexWarmup',
            scopeName: 'singleton',
            phase: 'idle',
            priority: 5,
            lazy: true,
            timeoutMs: 50,
            activate: s =>
              s.getOrCreateAsync(TOKEN_IDLE, async () => {
                OrderSchemaStartupBean.timeline.push('idle:search');
                return {};
              })
          },
          {
            beanName: 'OrderEventProjector',
            scopeName: 'singleton',
            phase: 'blocking',
            priority: 15,
            lazy: true,
            onEventChannelKey: 'OrderPlacedEvent',
            activate: s =>
              s.getOrCreateAsync(TOKEN_EVENT, async () => {
                OrderSchemaStartupBean.timeline.push('event:order-placed');
                return {};
              })
          },
          {
            beanName: 'CustomTelemetryBatch',
            scopeName: 'singleton',
            phase: 'telemetry-batch',
            priority: 10,
            lazy: true,
            options: { batchSize: 40 },
            activate: s =>
              s.getOrCreateAsync(TOKEN_CUSTOM, async () => {
                OrderSchemaStartupBean.timeline.push('custom:activated');
                return {};
              })
          }
        ]
      }).attachToScope(scope, options);

    TestBed.configureTestingModule({
      imports: [OrderBootProbeComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideCdiScope({
          createScope: buildScope,
          registerStartup: registerTestStartup,
          bindings: []
        })
      ]
    });

    await TestBed.inject(ApplicationInitStatus).donePromise;

    const fixture = TestBed.createComponent(OrderBootProbeComponent);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.timeline')?.textContent).toContain('blocking:sync|blocking:lazy');

    await pause(15);
    expect(OrderSchemaStartupBean.timeline).toContain('idle:search');
    expect(OrderSchemaStartupBean.timeline).toContain('custom:batch:40');
    expect(OrderSchemaStartupBean.timeline).toContain('custom:activated');
    expect(caughtErrors).toEqual(['FailingBackgroundWorker:Telemetry socket closed']);

    const bridge = TestBed.inject(CDI_CONTAINER_BRIDGE);
    bridge.scope?.getEventEmitter<OrderPlacedEvent>('OrderPlacedEvent').fire(new OrderPlacedEvent('ord-1'));
    await pause(5);
    expect(OrderSchemaStartupBean.timeline).toContain('event:order-placed');

    TestBed.resetTestingModule();
    expect(OrderSchemaStartupBean.timeline).not.toContain('background:never-runs');

    OrderSchemaStartupBean.timeline = [];
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideCdiScope({
          createScope: buildScope,
          registerStartup: registerTestStartup,
          startupMode: 'none',
          bindings: []
        })
      ]
    });
    await TestBed.inject(ApplicationInitStatus).donePromise;
    expect(OrderSchemaStartupBean.timeline).toEqual([]);

    const manualBridge = TestBed.inject(CDI_CONTAINER_BRIDGE);
    await manualBridge.runStartupTasks({ phase: 'blocking' });
    expect(OrderSchemaStartupBean.timeline).toEqual(['blocking:sync', 'blocking:lazy']);

    const headlessScope = createContainerScope();
    const headlessBridge = new ContainerScopeBridge(headlessScope, []);
    const headlessChild = headlessBridge.createChildBridge('session', undefined, TestBed.inject(Injector));
    await headlessChild.runStartupTasks();
    await headlessChild.dispose();
    await headlessBridge.dispose();
  });

  it('runs session and route @Startup tasks on scope/route activation with Angular DI context and cancels/disposes on route deactivation', async () => {
    OrderSchemaStartupBean.timeline = [];
    const routerHarness = new InMemoryRouterHarness();

    await using deployment = await TestDeployment.create({ startupMode: 'all' })
      .addClasses(
        OrderSchemaStartupBean,
        LazyPaymentKeyWarmup,
        LazySearchIndexWarmup,
        SessionAuditStartupBean,
        RouteBreadcrumbStartupBean,
        DelayedRouteTelemetryExporter
      )
      .boot();

    await pause(15);
    expect(OrderSchemaStartupBean.timeline).toEqual(['root:blocking:sync', 'root:blocking:lazy', 'root:idle:search']);

    const rootInjector = trackInjector(
      createEnvironmentInjector(
        [
          { provide: ROUTER_TOKEN, useValue: routerHarness },
          provideTestDeployment(deployment, { disposeOnReset: false })
        ],
        Injector.create({ providers: [] }) as EnvironmentInjector
      )
    );

    await rootInjector.get(CDI_CONTAINER_BRIDGE).runStartupTasks({ phase: 'blocking' });

    const sessionInjector = trackInjector(
      createEnvironmentInjector([...provideCdiChildScope('session')], rootInjector)
    );
    const sessionBridge = sessionInjector.get(CDI_CONTAINER_BRIDGE);
    expect(OrderSchemaStartupBean.timeline).toContain('session:blocking:open');

    const routeInjector = trackInjector(
      createEnvironmentInjector(
        [
          { provide: ROUTE_TENANT_TOKEN, useValue: 'tenant-alpha' },
          ...provideCdiRouteScope({ routerToken: ROUTER_TOKEN })
        ],
        sessionInjector
      )
    );
    const routeBridge = routeInjector.get(CDI_CONTAINER_BRIDGE);

    routerHarness.setActiveRouteInjector(undefined);
    routerHarness.emitNavigationCancel();
    expect(OrderSchemaStartupBean.timeline).not.toContain('route:blocking:open:tenant-alpha');

    routerHarness.setActiveRouteInjector(routeInjector);
    routerHarness.emitNavigationEnd('/tenant-alpha/orders');
    expect(OrderSchemaStartupBean.timeline).toContain('route:blocking:open:tenant-alpha');

    routerHarness.setActiveRouteInjector(undefined);
    routerHarness.emitNavigationEnd('/home');
    await pause(60);
    expect(OrderSchemaStartupBean.timeline).toContain('route:blocking:close:tenant-alpha');
    expect(OrderSchemaStartupBean.timeline).not.toContain('route:background:flushed');

    routerHarness.setActiveRouteInjector(routeInjector);
    await routeBridge.runStartupTasks({ phase: 'background' });
    expect(OrderSchemaStartupBean.timeline).toContain('route:background:flushed');

    const directSessionChild = sessionBridge.createChildBridge('component');
    await directSessionChild.dispose();
    sessionInjector.destroy();
    activeInjectors.splice(activeInjectors.indexOf(sessionInjector), 1);
    await pause(5);
    expect(OrderSchemaStartupBean.timeline).toContain('session:blocking:close');
  });
});
