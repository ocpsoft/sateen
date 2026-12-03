/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '@sateen/cdi';
import { describe, expect, it } from 'vitest';
import { TestDeployment, type TestDeploymentBuilder } from '../src/index';
import {
  BillingService,
  type LedgerGateway,
  PrefixingLedgerDecorator,
  ProductionLedgerGateway,
  RequestCorrelationBean,
  SettlementObserver,
  TraceInterceptor
} from './fixtures';

describe('TestDeployment micro-deployment test harness', () => {
  describe('in-container wiring, unannotated classes, alternatives, interceptors, decorators, and lifecycle', () => {
    it('boots an isolated micro-deployment with local inline alternatives, interceptors, decorators, and AsyncDisposable teardown', async () => {
      class InlineFakeLedgerGateway implements LedgerGateway {
        public readonly entries: string[] = [];
        public record(entry: string): string {
          this.entries.push(entry);
          return `fake:${entry}`;
        }
      }

      let capturedBilling: BillingService | undefined;

      {
        const builder: TestDeploymentBuilder = TestDeployment.create({ scanDirs: ['src', 'tests'] })
          .addClasses(
            BillingService,
            ProductionLedgerGateway,
            PrefixingLedgerDecorator,
            TraceInterceptor,
            SettlementObserver,
            RequestCorrelationBean
          )
          .addAlternatives(InlineFakeLedgerGateway)
          .bindExternal('currency', 'USD');

        await using deployment: TestDeployment = await builder.boot();

        const billing = deployment.get(BillingService);
        capturedBilling = billing;
        expect(billing.lifecycle).toEqual(['init']);

        const output = billing.settle('ord-42', 1000);
        expect(output).toBe('decorated(fake:ord-42:1025:USD)');

        const fakeLedger = deployment.get(InlineFakeLedgerGateway);
        expect(fakeLedger.entries).toEqual(['ord-42:1025:USD']);

        const interceptor = deployment.get(TraceInterceptor);
        expect(interceptor.calls).toEqual(['charge:BillingService.settle']);

        const observer = deployment.get(SettlementObserver);
        expect(observer.received).toEqual([{ orderId: 'ord-42', total: 1025 }]);

        await using req1 = deployment.beginScope('request');
        await using req2 = deployment.beginScope('request');
        const c1 = req1.get(RequestCorrelationBean);
        const c2 = req2.get(RequestCorrelationBean);
        c1.id = 'req-1';
        c2.id = 'req-2';
        expect(req1.get(RequestCorrelationBean).id).toBe('req-1');
        expect(req2.get(RequestCorrelationBean).id).toBe('req-2');
      }

      expect(capturedBilling?.lifecycle).toEqual(['init', 'destroy']);
    });

    it('fails fast with CdiDeploymentError when a deployment omits a required interface implementation', () => {
      const builder = TestDeployment.create({ scanDirs: ['src', 'tests'] })
        .addClasses(BillingService)
        .bindExternal('currency', 'USD');
      expect(() => builder.validate()).toThrow(CdiDeploymentError);
    });
  });
});
