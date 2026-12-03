/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import 'zone.js';
import 'zone.js/testing';
import '@angular/compiler';

import { createRequire } from 'node:module';
import { Injector } from '@angular/core';
import { getTestBed, TestBed } from '@angular/core/testing';
import { BrowserDynamicTestingModule, platformBrowserDynamicTesting } from '@angular/platform-browser-dynamic/testing';
import { CdiDeploymentError } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CDI_CONTAINER_BRIDGE } from '../src/index';
import { DeploymentTokenMapper, provideTestDeployment, TestDeploymentBridgeAdapter } from '../src/testing';
import { BillingLedger, CheckoutOrchestrator, LazyCsvReportExporter } from './fixtures';
import {
  CheckoutSummaryComponent,
  EXTRA_CUSTOM_TOKEN,
  FakeInMemoryBillingLedger,
  LEGACY_PORT_CONTRACT,
  LivePlainLegacyAdapter,
  ProductionTestBedLedger,
  ScopedRequestBannerComponent,
  type TeardownRecorder,
  TestBedRequestTrace,
  TestBedStripeGateway,
  UNARCHIVED_ANGULAR_CONTRACT,
  UNMAPPED_RAW_INJECTION_TOKEN
} from './testing-fixtures';

describe('@sateen/plugin-angular/testing runner-agnostic provideTestDeployment TestBed integration', () => {
  beforeAll(() => {
    const testBed = getTestBed();
    if (!testBed.platform) {
      testBed.initTestEnvironment(BrowserDynamicTestingModule, platformBrowserDynamicTesting());
    }
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('wires TestDeployment archives and @Alternative fakes into standalone Angular components with zero mocks or spies', async () => {
    const teardownLog: string[] = [];
    const teardownRecorder: TeardownRecorder = {
      push: step => {
        teardownLog.push(step);
      }
    };

    await using deployment = await TestDeployment.create()
      .addClasses(
        CheckoutOrchestrator,
        TestBedStripeGateway,
        ProductionTestBedLedger,
        LivePlainLegacyAdapter,
        LazyCsvReportExporter
      )
      .addAlternatives(FakeInMemoryBillingLedger)
      .bindExternals({
        apiOrigin: 'https://testbed.example.test',
        teardownRecorder
      })
      .boot();

    TestBed.configureTestingModule({
      imports: [CheckoutSummaryComponent],
      providers: [provideTestDeployment(deployment)]
    });

    const fixture = TestBed.createComponent(CheckoutSummaryComponent);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.summary')?.textContent).toBe('idle|live-legacy-adapter|');

    fixture.componentInstance.pay(4200);
    await fixture.componentInstance.exportSummary(['ord-1', 'ord-2']);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.summary')?.textContent).toBe(
      'fake-ledger:charge:4200|live-legacy-adapter|ord-1,ord-2'
    );
    const activeLedger = TestBed.inject(BillingLedger) as FakeInMemoryBillingLedger;
    expect(activeLedger.recorded).toEqual(['fake-ledger:charge:4200']);

    const activeBridge = TestBed.inject(CDI_CONTAINER_BRIDGE);
    expect(activeBridge.get(LEGACY_PORT_CONTRACT).describe()).toBe('live-legacy-adapter');
    expect((await activeBridge.getAsync(LEGACY_PORT_CONTRACT)).describe()).toBe('live-legacy-adapter');
    expect(() => activeBridge.get(LEGACY_PORT_CONTRACT, 'missing-qual')).toThrowError(CdiDeploymentError);
    await expect(activeBridge.getAsync(LEGACY_PORT_CONTRACT, 'missing-qual')).rejects.toThrowError(CdiDeploymentError);

    // Resetting TestBed triggers DestroyRef -> reverse-order @PreDestroy teardown automatically, and second dispose() is idempotent
    TestBed.resetTestingModule();
    await activeBridge.dispose();
    expect(teardownLog).toEqual(['ledger:closed', 'gateway:shutdown', 'fake-ledger:closed']);
  });

  it('supports component-level child scopes, sealed missing-binding errors, disposeOnReset: false, and extra tokens', async () => {
    const teardownLog: string[] = [];
    const teardownRecorder: TeardownRecorder = {
      push: step => {
        teardownLog.push(step);
      }
    };

    await using deployment = await TestDeployment.create()
      .addClasses(ProductionTestBedLedger, TestBedStripeGateway, TestBedRequestTrace, LazyCsvReportExporter)
      .bindExternals({
        apiOrigin: 'https://scoped.example.test',
        requestId: 'root-fallback',
        teardownRecorder
      })
      .boot();

    TestBed.configureTestingModule({
      imports: [ScopedRequestBannerComponent],
      providers: [
        provideTestDeployment(deployment, {
          disposeOnReset: false,
          tokens: [BillingLedger]
        })
      ]
    });

    const fixture = TestBed.createComponent(ScopedRequestBannerComponent);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.trace')?.textContent).toBe('component-req-77');
    const traceBean = fixture.componentInstance.trace;
    expect(traceBean.disposed).toBe(false);

    // Destroying the component disposes its child CDI scope while leaving root deployment alive when disposeOnReset is false
    fixture.destroy();
    await Promise.resolve();
    expect(traceBean.disposed).toBe(true);

    // Sealed bridge rejects unarchived contracts and unmapped raw InjectionTokens cleanly
    const bridge = TestBed.inject(CDI_CONTAINER_BRIDGE);
    await bridge.init();
    const directChildBridge = bridge.createChildBridge('request', { requestId: 'direct-child-88' });
    expect(directChildBridge.get(TestBedRequestTrace).requestId).toBe('direct-child-88');
    await directChildBridge.dispose();
    expect(() => TestBed.inject(UNARCHIVED_ANGULAR_CONTRACT)).toThrowError(CdiDeploymentError);
    expect(() => bridge.get('NonExistentContract')).toThrowError(CdiDeploymentError);
    expect(() => bridge.get(UNMAPPED_RAW_INJECTION_TOKEN)).toThrowError(CdiDeploymentError);
    await expect(bridge.getAsync(UNMAPPED_RAW_INJECTION_TOKEN)).rejects.toThrowError(CdiDeploymentError);
    await expect(bridge.getAsync('NonExistentContract')).rejects.toThrowError(CdiDeploymentError);
    expect(() => bridge.getByName('NonExistentContract')).toThrowError(CdiDeploymentError);
    expect(() => bridge.get(LazyCsvReportExporter)).toThrowError(
      "[CDI:LAZY_SYNC_INJECTION] 'LazyCsvReportExporter' is @Lazy() (async code-split). Replace 'inject(LazyCsvReportExporter)' with 'injectLazy(LazyCsvReportExporter)' or 'injectLazySignal(LazyCsvReportExporter)'."
    );
    expect(() => bridge.getByName('LazyCsvReportExporter')).toThrowError(
      "[CDI:LAZY_SYNC_INJECTION] 'LazyCsvReportExporter' is @Lazy() (async code-split). Replace 'inject(LazyCsvReportExporter)' with 'injectLazy(LazyCsvReportExporter)' or 'injectLazySignal(LazyCsvReportExporter)'."
    );
    await expect(bridge.getByNameAsync('NonExistentContract')).rejects.toThrowError(CdiDeploymentError);
    expect(await bridge.getByNameAsync<BillingLedger>('BillingLedger')).toBe(TestBed.inject(BillingLedger));

    // Resetting TestBed with disposeOnReset: false preserves root singletons until `await using deployment` exits
    TestBed.resetTestingModule();
    await Promise.resolve();
    expect(teardownLog).toEqual([]);

    // Synthetic deployment without runtimeTokens exercises DeploymentTokenMapper fallback cleanly
    const mapper = new DeploymentTokenMapper();
    const syntheticDeployment = {
      graph: deployment.graph,
      get: deployment.get,
      resolve: deployment.resolve,
      getAsync: deployment.getAsync,
      getByName: deployment.getByName,
      getByNameAsync: deployment.getByNameAsync,
      getAllByName: deployment.getAllByName,
      registerPlugin: deployment.registerPlugin,
      getPlugins: deployment.getPlugins,
      beginScope: deployment.beginScope,
      runScope: deployment.runScope,
      fireEvent: deployment.fireEvent,
      fireEventAsync: deployment.fireEventAsync,
      recordEvents: deployment.recordEvents,
      runStartupTasks: deployment.runStartupTasks,
      dispose: deployment.dispose,
      [Symbol.asyncDispose]: deployment[Symbol.asyncDispose]
    };
    const mappedProviders = mapper.mapDeploymentProviders(syntheticDeployment, [
      EXTRA_CUSTOM_TOKEN,
      EXTRA_CUSTOM_TOKEN
    ]);
    expect(mappedProviders.length).toBe(1);
    const headlessAdapter = new TestDeploymentBridgeAdapter(syntheticDeployment);
    const syntheticChild = headlessAdapter.createChildBridge('request', { requestId: 'synth-99' }, Injector.NULL);
    await syntheticChild.dispose();
  });

  it('loads ESM and CommonJS entrypoints (index, codegen, testing, zone) cleanly via createRequire inside jsdom for Jest compatibility', () => {
    const req = createRequire(import.meta.url);
    const cjsIndex = req('../dist/index.cjs') as Record<string, unknown>;
    const cjsCodegen = req('../dist/codegen.cjs') as Record<string, unknown>;
    const cjsTesting = req('../dist/testing.cjs') as Record<string, unknown>;
    const cjsZone = req('../dist/zone.cjs') as Record<string, unknown>;
    expect(typeof cjsIndex.provideCdiScope).toBe('function');
    expect(typeof cjsIndex.RouteScoped).toBe('function');
    expect(typeof cjsIndex.ComponentScoped).toBe('function');
    expect(typeof cjsCodegen.createAngularCdiExtension).toBe('function');
    expect(typeof cjsTesting.provideTestDeployment).toBe('function');
    expect(typeof cjsZone.provideCdiZoneAmbientScopes).toBe('function');
    expect(typeof cjsZone.ZoneAmbientScopeStorage).toBe('function');
  });
});
