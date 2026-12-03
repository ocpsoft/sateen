/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import 'zone.js';
import 'zone.js/testing';
import '@angular/compiler';

import { Component, inject as ngInject } from '@angular/core';
import { getTestBed, TestBed } from '@angular/core/testing';
import { BrowserDynamicTestingModule, platformBrowserDynamicTesting } from '@angular/platform-browser-dynamic/testing';
import {
  type AmbientScopeStorage,
  type ContextualScopeHandle,
  configureAmbientScopeStorage,
  createContainerScope,
  createNormalScopeProxy,
  defineScope,
  getActiveScope,
  getAmbientScopeStorage,
  LexicalScopeStorage,
  Singleton
} from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { provideTestDeployment } from '../src/testing';
import { provideCdiZoneAmbientScopes, runInZoneScope, ZoneAmbientScopeStorage, type ZoneGlobalHost } from '../src/zone';

const ZoneTicketScoped = defineScope('zoneTicket', { proxy: true });

@ZoneTicketScoped()
class ZoneTicketContext {
  public ticketId = 'unassigned';

  public assign(id: string): void {
    this.ticketId = id;
  }
}

@Singleton()
class ZoneSupportCoordinator {
  public constructor(private readonly ticket: ZoneTicketContext) {}

  public async processTicketAsync(id: string, delayMs: number): Promise<string> {
    this.ticket.assign(id);
    await Promise.resolve();
    await new Promise<void>(resolve => {
      setTimeout(resolve, delayMs);
    });
    return `processed:${this.ticket.ticketId}`;
  }
}

@Component({
  standalone: true,
  selector: 'td-zone-ticket-host',
  template: `<span class="ticket">{{ status }}</span>`
})
class ZoneTicketHostComponent {
  public readonly coordinator = ngInject(ZoneSupportCoordinator);
  public status = 'idle';
}

describe('@sateen/plugin-angular/zone ambient scope propagation and TestBed isolation', () => {
  beforeAll(() => {
    const testBed = getTestBed();
    if (!testBed.platform) {
      testBed.initTestEnvironment(BrowserDynamicTestingModule, platformBrowserDynamicTesting());
    }
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    configureAmbientScopeStorage(undefined);
  });

  it('propagates { proxy: true } ambient normal scopes across await and macrotask boundaries in Zone.js without concurrent cross-bleed', async () => {
    const previousDefault = getAmbientScopeStorage();

    // Standalone runInZoneScope before provideCdiZoneAmbientScopes() forks Zone.current directly without mutating global storage
    const standaloneRoot = createContainerScope();
    const standaloneOuter = standaloneRoot.createChildScope('standaloneOuter');
    const standaloneInner = standaloneOuter.createChildScope('standaloneInner');
    const standaloneOutcome = await runInZoneScope(standaloneOuter, () =>
      runInZoneScope(
        standaloneInner,
        () =>
          new Promise<string | undefined>(resolve => {
            setTimeout(() => {
              resolve((globalThis as ZoneGlobalHost).Zone?.current?.name);
            }, 1);
          })
      )
    );
    expect(standaloneOutcome).toBe('@sateen/plugin-angular:ambient-scope');
    expect(getAmbientScopeStorage()).toBe(previousDefault);

    // Pure browser simulation (LexicalScopeStorage fallback without Node AsyncLocalStorage) isolates concurrent macrotasks via Zone.current.fork
    const browserZoneStorage = new ZoneAmbientScopeStorage(new LexicalScopeStorage());
    const browserScopeA = standaloneRoot.createChildScope('browserReq');
    const browserScopeB = standaloneRoot.createChildScope('browserReq');
    const [seenA, seenB] = await Promise.all([
      browserZoneStorage.run(
        [browserScopeA],
        () =>
          new Promise<readonly ContextualScopeHandle[] | undefined>(resolve => {
            setTimeout(() => resolve(browserZoneStorage.getStore()), 10);
          })
      ),
      browserZoneStorage.run(
        [browserScopeB],
        () =>
          new Promise<readonly ContextualScopeHandle[] | undefined>(resolve => {
            setTimeout(() => resolve(browserZoneStorage.getStore()), 2);
          })
      )
    ]);
    expect(seenA).toEqual([browserScopeA]);
    expect(seenB).toEqual([browserScopeB]);

    await using deployment = await TestDeployment.create().addClasses(ZoneTicketContext, ZoneSupportCoordinator).boot();

    TestBed.configureTestingModule({
      imports: [ZoneTicketHostComponent],
      providers: [provideCdiZoneAmbientScopes(), provideTestDeployment(deployment)]
    });

    const fixture = TestBed.createComponent(ZoneTicketHostComponent);
    fixture.detectChanges();
    expect(getAmbientScopeStorage()).toBeInstanceOf(ZoneAmbientScopeStorage);

    const coordinator = fixture.componentInstance.coordinator;

    const [firstResult, secondResult] = await Promise.all([
      deployment.runScope('zoneTicket', () => coordinator.processTicketAsync('T-101', 15)),
      deployment.runScope('zoneTicket', () => coordinator.processTicketAsync('T-202', 5))
    ]);

    expect(firstResult).toBe('processed:T-101');
    expect(secondResult).toBe('processed:T-202');

    // Explicit runInZoneScope helper stacks nested scopes cleanly across Zone forks when ZoneAmbientScopeStorage is active
    const rootScope = createContainerScope();
    const outerScope = rootScope.createChildScope('outerZone');
    const innerScope = rootScope.createChildScope('innerZone');
    const proxy = createNormalScopeProxy('innerZone', 'InnerBean', scope => ({
      owner: scope.scopeName
    }));

    const resolvedViaHelper = await runInZoneScope(outerScope, () =>
      runInZoneScope(innerScope, async () => {
        await Promise.resolve();
        expect(getActiveScope('outerZone')).toBe(outerScope);
        return proxy.owner;
      })
    );
    expect(resolvedViaHelper).toBe('innerZone');

    // Resetting TestBed triggers DestroyRef teardown and restores the exact prior AmbientScopeStorage
    TestBed.resetTestingModule();
    expect(getAmbientScopeStorage()).toBe(previousDefault);
  });

  it('falls back to the prior AmbientScopeStorage when Zone is absent on the host runtime and restores custom prior storage on destroy', () => {
    const customFallback = new LexicalScopeStorage();
    const recordedCalls: string[] = [];
    const trackingFallback: AmbientScopeStorage = {
      getStore(): readonly ContextualScopeHandle[] | undefined {
        recordedCalls.push('getStore');
        return customFallback.getStore();
      },
      run<ResultType>(store: readonly ContextualScopeHandle[], callback: () => ResultType): ResultType {
        recordedCalls.push('run');
        return customFallback.run(store, callback);
      }
    };

    const zonelessHost: ZoneGlobalHost = {};
    const zonelessAdapter = new ZoneAmbientScopeStorage(trackingFallback, zonelessHost);
    const scope = createContainerScope().createChildScope('zonelessReq');

    expect(zonelessAdapter.getStore()).toBeUndefined();
    const value = zonelessAdapter.run([scope], () => zonelessAdapter.getStore());
    expect(value).toEqual([scope]);
    expect(recordedCalls).toEqual(['getStore', 'run', 'getStore']);

    const fallbackHelperResult = runInZoneScope(scope, () => getActiveScope('zonelessReq'), zonelessHost);
    expect(fallbackHelperResult).toBe(scope);

    const defaultZoneStorage = new ZoneAmbientScopeStorage();
    expect(defaultZoneStorage.getStore()).toBeUndefined();

    configureAmbientScopeStorage(trackingFallback);
    TestBed.configureTestingModule({
      providers: [provideCdiZoneAmbientScopes()]
    });
    TestBed.inject(ZoneTicketHostComponent, null, { optional: true });
    expect(getAmbientScopeStorage()).toBeInstanceOf(ZoneAmbientScopeStorage);

    TestBed.resetTestingModule();
    expect(getAmbientScopeStorage()).toBe(trackingFallback);
  });
});
