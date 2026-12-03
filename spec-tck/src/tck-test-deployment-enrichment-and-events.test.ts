/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  defineContract,
  defineScope,
  type EventEmitter,
  enterTokenInjectionContext,
  Inject,
  inject,
  Lazy,
  ObservesAsync,
  PreDestroy,
  Singleton,
  Startup
} from '@sateen/cdi';
import { CDI_DIAGNOSTIC_CODES } from '@sateen/cdi/ts-plugin';
import { TestDeployment } from '@sateen/test-harness';
import { createCdiTest, TestDeployment as VitestTestDeployment } from '@sateen/test-harness/vitest';
import { describe, expect, it } from 'vitest';

const RequestScope = defineScope('request');

interface PaymentGateway {
  charge(cents: number): string;
}

const PaymentGatewayContract = defineContract<PaymentGateway>('PaymentGateway');

@Singleton()
class StripePaymentGateway implements PaymentGateway {
  public charge(cents: number): string {
    return `stripe:${cents}`;
  }
}

@Singleton()
class AdyenPaymentGateway implements PaymentGateway {
  public charge(cents: number): string {
    return `adyen:${cents}`;
  }
}

@Singleton()
class CheckoutService {
  private counter = 0;

  public constructor(private readonly gateway: PaymentGateway) {}

  public checkout(cents: number): string {
    this.counter += 1;
    return `${this.counter}:${this.gateway.charge(cents)}`;
  }

  public getCallCount(): number {
    return this.counter;
  }
}

@RequestScope()
class RequestTraceToken {
  public readonly id = Math.random().toString(36).slice(2);
}

class OrderCreatedEvent {
  public constructor(
    public readonly orderId: string,
    public readonly amountCents: number
  ) {}
}

class InvoiceReadyEvent {
  public constructor(public readonly orderId: string) {}
}

interface EntitySaved<EntityType> {
  readonly entity: EntityType;
}

interface User {
  readonly email: string;
}

class WarmupCompletedEvent {
  public constructor(public readonly phase: string) {}
}

@Singleton()
class OrderEventPublisher {
  @Inject()
  private readonly createdEvents!: EventEmitter<OrderCreatedEvent>;

  @Inject()
  private readonly savedUserEvents!: EventEmitter<EntitySaved<User>>;

  public publishSync(orderId: string, amountCents: number): void {
    this.createdEvents.fire(new OrderCreatedEvent(orderId, amountCents));
  }

  public async publishAsync(orderId: string, amountCents: number): Promise<void> {
    await this.createdEvents.fireAsync(new OrderCreatedEvent(orderId, amountCents));
  }

  public publishUserSaved(email: string): void {
    this.savedUserEvents.fire({ entity: { email } });
  }
}

@Singleton()
class AsyncInvoiceGenerator {
  @Inject()
  private readonly invoiceEvents!: EventEmitter<InvoiceReadyEvent>;

  @ObservesAsync()
  public async onOrderCreated(event: OrderCreatedEvent): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 10));
    await this.invoiceEvents.fireAsync(new InvoiceReadyEvent(event.orderId));
  }
}

@Singleton()
@Lazy()
@Startup({ phase: 'idle' })
class DeferredIndexWarmup {
  public constructor(private readonly warmupEvents: EventEmitter<WarmupCompletedEvent>) {
    this.warmupEvents.fire(new WarmupCompletedEvent('idle'));
  }
}

const lifecycleLog: string[] = [];

@Singleton()
class TrackedDisposableService {
  @PreDestroy()
  public cleanup(): void {
    lifecycleLog.push('disposed');
  }
}

const checkoutTest = createCdiTest(
  () => TestDeployment.create().addClasses(StripePaymentGateway, CheckoutService, TrackedDisposableService).boot(),
  {
    checkout: CheckoutService,
    gateway: PaymentGatewayContract
  }
);

describe('TestDeployment Runtime Enrichment: resolve, createCdiTest, recordEvents, and expectFailure', () => {
  describe('runner-agnostic deployment.resolve(...) and scoped resolve(...)', () => {
    it('resolves class and CdiContract tokens strongly typed on root and child scopes', async () => {
      await using deployment = await TestDeployment.create()
        .addClasses(StripePaymentGateway, CheckoutService, RequestTraceToken)
        .boot();

      const { checkout, gateway } = deployment.resolve({
        checkout: CheckoutService,
        gateway: PaymentGatewayContract
      });

      expect(checkout.checkout(500)).toBe('1:stripe:500');
      expect(gateway.charge(250)).toBe('stripe:250');

      const scopedA = await deployment.runScope('request', scope => scope.resolve({ trace: RequestTraceToken }));
      const scopedB = await deployment.runScope('request', scope => scope.resolve({ trace: RequestTraceToken }));
      expect(scopedA.trace).toBeInstanceOf(RequestTraceToken);
      expect(scopedB.trace).toBeInstanceOf(RequestTraceToken);
      expect(scopedA.trace.id).not.toBe(scopedB.trace.id);
    });
  });

  describe('createCdiTest(@sateen/test-harness/vitest) isolated fixture lifecycle', () => {
    checkoutTest('boots fresh isolated fixtures per test', ({ deployment, checkout, gateway }) => {
      expect(deployment.get(CheckoutService)).toBe(checkout);
      expect(gateway.charge(100)).toBe('stripe:100');
      expect(checkout.checkout(100)).toBe('1:stripe:100');
      expect(checkout.getCallCount()).toBe(1);
    });

    checkoutTest('isolates bean state across consecutive tests and disposes prior deployment', ({ checkout }) => {
      expect(checkout.getCallCount()).toBe(0);
      expect(lifecycleLog).toContain('disposed');
    });
  });

  describe('deployment.recordEvents(...) across sync, @ObservesAsync, deferred @Startup, and cleanup', () => {
    it('captures sync/async EventEmitter and deployment.fireEvent calls with waitForNext, predicate, timeout, and disposal', async () => {
      await using deployment = await TestDeployment.create({ startupMode: 'blocking' })
        .addClasses(OrderEventPublisher, AsyncInvoiceGenerator, DeferredIndexWarmup)
        .boot();

      const createdRecorder = deployment.recordEvents(OrderCreatedEvent);
      const invoiceRecorder = deployment.recordEvents(InvoiceReadyEvent);
      const genericRecorder = deployment.recordEvents<EntitySaved<User>>('EntitySaved<User>');

      const { publisher } = deployment.resolve({ publisher: OrderEventPublisher });

      const nextLargeOrder = createdRecorder.waitForNext({
        timeoutMs: 1000,
        predicate: event => event.amountCents >= 500
      });
      const nextInvoice = invoiceRecorder.waitForNext({ timeoutMs: 1000 });

      publisher.publishSync('ORD-1', 200);
      await publisher.publishAsync('ORD-2', 750);
      publisher.publishUserSaved('ada@example.com');
      deployment.fireEvent('OrderCreatedEvent', new OrderCreatedEvent('ORD-3', 300));

      expect((await nextLargeOrder).orderId).toBe('ORD-2');
      expect((await nextInvoice).orderId).toBe('ORD-2');
      expect(createdRecorder.count).toBe(3);
      expect(createdRecorder.last?.orderId).toBe('ORD-3');
      expect(genericRecorder.events).toEqual([{ entity: { email: 'ada@example.com' } }]);

      createdRecorder.clear();
      expect(createdRecorder.count).toBe(0);
      expect(createdRecorder.last).toBeUndefined();

      await expect(createdRecorder.waitForNext({ timeoutMs: 25 })).rejects.toThrow(/Timed out/i);

      {
        using scopedRecorder = deployment.recordEvents(OrderCreatedEvent);
        publisher.publishSync('ORD-4', 100);
        expect(scopedRecorder.count).toBe(1);
      }

      createdRecorder.stop();
      publisher.publishSync('ORD-5', 100);
      expect(createdRecorder.count).toBe(1);
      expect(createdRecorder.last?.orderId).toBe('ORD-4');

      const warmupRecorder = deployment.recordEvents(WarmupCompletedEvent);
      await deployment.runStartupTasks({ phase: 'idle' });
      expect(warmupRecorder.events.map(event => event.phase)).toEqual(['idle']);
    });
  });

  describe('runtime TestDeployment.create()...expectFailure(...) assertions', () => {
    it('returns matching CdiDeploymentError across string, numeric, and array codes and fails loudly on mismatch or unexpected success', async () => {
      const missingErr = await TestDeployment.create().addClasses(CheckoutService).expectFailure('MISSING_BINDING');
      expect(missingErr.code).toBe('MISSING_BINDING');

      const numericErr = await TestDeployment.create()
        .addClasses(CheckoutService)
        .expectFailure(CDI_DIAGNOSTIC_CODES.MISSING_BINDING);
      expect(numericErr.code).toBe('MISSING_BINDING');

      const arrayErr = await TestDeployment.create()
        .addClasses(CheckoutService, StripePaymentGateway, AdyenPaymentGateway)
        .expectFailure(['MISSING_BINDING', 96502]);
      expect(arrayErr.code).toBe('AMBIGUOUS_BINDING');

      await expect(
        TestDeployment.create().addClasses(CheckoutService).expectFailure('AMBIGUOUS_BINDING')
      ).rejects.toThrow(/AMBIGUOUS_BINDING.*MISSING_BINDING/s);

      const beforeDisposeCount = lifecycleLog.length;
      await expect(
        TestDeployment.create().addClasses(TrackedDisposableService).expectFailure('MISSING_BINDING')
      ).rejects.toThrow(/booted successfully/i);
      expect(lifecycleLog.length).toBeGreaterThan(beforeDisposeCount);
    });
  });

  describe('enterTokenInjectionContext LIFO stack', () => {
    it('supports nested and out-of-order idempotent token-context disposal', () => {
      const exitOuter = enterTokenInjectionContext(() => 'outer' as never);
      expect(inject(PaymentGatewayContract)).toBe('outer');

      const exitInner = enterTokenInjectionContext(() => 'inner' as never);
      expect(inject(PaymentGatewayContract)).toBe('inner');

      exitOuter();
      exitOuter();
      expect(inject(PaymentGatewayContract)).toBe('inner');

      exitInner();
      exitInner();
      expect(inject(PaymentGatewayContract, { optional: true })).toBeUndefined();
    });
  });

  describe('nested TestDeployment.setup layering', () => {
    VitestTestDeployment.setup({
      classes: [CheckoutService],
      alternatives: [StripePaymentGateway]
    });

    it('resolves outer setup alternative via ambient inject()', () => {
      expect(inject(CheckoutService).checkout(400)).toBe('1:stripe:400');
    });

    describe('inner describe layered alternative override', () => {
      VitestTestDeployment.setup({
        alternatives: [AdyenPaymentGateway]
      });

      it('outranks outer alternative via forcedAlternativePriorities without ambiguity', () => {
        expect(inject(CheckoutService).checkout(400)).toBe('1:adyen:400');
      });
    });
  });
});
