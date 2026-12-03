/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterAll, describe, expect, it } from 'vitest';
import {
  type ResolvedTokenMap,
  type ResolvedTokenType,
  TestDeployment,
  type TestToken,
  type TokenMap
} from '../src/index';
import { createCdiTest } from '../src/vitest';
import { CheckoutService, PaymentGateway, RequestAuditContext, StripePaymentGateway } from './enrichment-fixtures';

describe('TestDeployment.resolve and @sateen/test-harness/vitest createCdiTest', () => {
  describe('runner-agnostic deployment.resolve and scoped.resolve', () => {
    it('resolves mixed concrete class constructors and CdiContract tokens into a strongly typed object on both root and child scopes', async () => {
      await using deployment = await TestDeployment.create({ scanDirs: ['src', 'tests'] })
        .addClasses(CheckoutService, StripePaymentGateway, RequestAuditContext)
        .boot();

      const tokenMap = {
        checkout: CheckoutService,
        gateway: PaymentGateway
      } satisfies TokenMap;

      const resolved: ResolvedTokenMap<typeof tokenMap> = deployment.resolve(tokenMap);
      const checkoutInstance: ResolvedTokenType<typeof CheckoutService> = resolved.checkout;
      const gatewayInstance: ResolvedTokenType<typeof PaymentGateway> = resolved.gateway;
      const genericToken: TestToken<PaymentGateway> = PaymentGateway;

      expect(genericToken).toBe(PaymentGateway);
      expect(checkoutInstance).toBeInstanceOf(CheckoutService);
      expect(gatewayInstance).toBeInstanceOf(StripePaymentGateway);
      expect(checkoutInstance.placeOrder('ord-100', 500)).toBe('stripe:ord-100:500');
      expect((gatewayInstance as StripePaymentGateway).charges).toEqual(['stripe:ord-100:500']);

      await using reqScope = deployment.beginScope('request');
      const scoped = reqScope.resolve({
        audit: RequestAuditContext,
        gateway: PaymentGateway
      });
      scoped.audit.traceId = 'trace-1';
      expect(reqScope.get(RequestAuditContext).traceId).toBe('trace-1');
      expect(scoped.gateway).toBe(gatewayInstance);
    });
  });

  describe('createCdiTest Vitest fixture enrichment', () => {
    const lifecycleLog: string[] = [];
    const seenCheckoutInstances = new Set<CheckoutService>();

    const cdiTest = createCdiTest(
      () =>
        TestDeployment.create({ scanDirs: ['src', 'tests'] })
          .addClasses(CheckoutService, StripePaymentGateway)
          .boot(),
      {
        checkout: CheckoutService,
        gateway: PaymentGateway
      }
    );

    cdiTest(
      'boots an isolated deployment and injects typed class and contract fixtures',
      ({ deployment, checkout, gateway }) => {
        expect(deployment.get(CheckoutService)).toBe(checkout);
        expect(deployment.get(PaymentGateway)).toBe(gateway);
        expect(checkout.lifecycle).toEqual(['init']);
        expect(checkout.placeOrder('ord-201', 900)).toBe('stripe:ord-201:900');
        seenCheckoutInstances.add(checkout);
        lifecycleLog.push('test-1');
      }
    );

    cdiTest(
      'disposes the previous deployment before booting a fresh isolated deployment for the next test',
      ({ checkout }) => {
        for (const prior of seenCheckoutInstances) {
          expect(prior.lifecycle).toEqual(['init', 'destroy']);
        }
        expect(seenCheckoutInstances.has(checkout)).toBe(false);
        expect(checkout.lifecycle).toEqual(['init']);
        seenCheckoutInstances.add(checkout);
        lifecycleLog.push('test-2');
      }
    );

    const deploymentOnlyTest = createCdiTest(async () =>
      TestDeployment.create({ scanDirs: ['src', 'tests'] })
        .addClasses(StripePaymentGateway)
        .boot()
    );

    deploymentOnlyTest('works without an explicit fixtures map and exposes deployment', ({ deployment }) => {
      const gateway = deployment.get(PaymentGateway);
      expect(gateway.charge('ord-301', 150)).toBe('stripe:ord-301:150');
    });

    let syncDisposed = false;
    const syncFactoryTest = createCdiTest(() => {
      const fakeDeployment = {
        get: <InstanceType>(_target: TestToken<InstanceType>): InstanceType => ({ ok: true }) as InstanceType,
        dispose: async (): Promise<void> => {
          syncDisposed = true;
        }
      } as unknown as TestDeployment;
      return fakeDeployment;
    });

    syncFactoryTest('accepts a synchronous deployment factory and disposes it on teardown', ({ deployment }) => {
      expect(deployment).toBeDefined();
      expect(syncDisposed).toBe(false);
    });

    afterAll(() => {
      expect(lifecycleLog).toEqual(['test-1', 'test-2']);
      for (const instance of seenCheckoutInstances) {
        expect(instance.lifecycle).toEqual(['init', 'destroy']);
      }
      expect(syncDisposed).toBe(true);
    });

    it('rejects a fixtures map that attempts to override the reserved deployment key', () => {
      expect(() =>
        createCdiTest(
          () =>
            TestDeployment.create({ scanDirs: ['src', 'tests'] })
              .addClasses(StripePaymentGateway)
              .boot(),
          { deployment: StripePaymentGateway }
        )
      ).toThrow(/reserved/i);
    });
  });
});
