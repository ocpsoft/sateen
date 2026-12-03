/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { type EventRecorder, type EventWaitOptions, TestDeployment } from '../src/index';
import {
  AsyncOrderAuditObserver,
  CheckoutService,
  type EntitySaved,
  OrderPlacedEvent,
  RequestAuditContext,
  StripePaymentGateway,
  type User
} from './enrichment-fixtures';

describe('TestDeployment.recordEvents deterministic event recording', () => {
  it('captures synchronous and asynchronous events fired via beans, child scopes, and deployment helpers', async () => {
    await using deployment = await TestDeployment.create({ scanDirs: ['src', 'tests'] })
      .addClasses(CheckoutService, StripePaymentGateway, AsyncOrderAuditObserver, RequestAuditContext)
      .boot();

    const { checkout, observer } = deployment.resolve({
      checkout: CheckoutService,
      observer: AsyncOrderAuditObserver
    });

    using orderRecorder: EventRecorder<OrderPlacedEvent> = deployment.recordEvents(OrderPlacedEvent);
    using userSavedRecorder = deployment.recordEvents<EntitySaved<User>>('EntitySaved<User>');

    expect(orderRecorder.count).toBe(0);
    expect(orderRecorder.last).toBeUndefined();
    expect(orderRecorder.events).toEqual([]);

    // 1. Bean EventEmitter.fire()
    checkout.placeOrder('ord-1', 100);
    // 2. Bean EventEmitter.fireAsync()
    await checkout.placeOrderAsync('ord-2', 200);
    // 3. Deployment fireEvent() and fireEventAsync()
    deployment.fireEvent('OrderPlacedEvent', new OrderPlacedEvent('ord-3', 300));
    await deployment.fireEventAsync('OrderPlacedEvent', new OrderPlacedEvent('ord-4', 400));
    // 4. Child-scope bean EventEmitter.fire()
    await deployment.runScope('request', scope => {
      scope.get(RequestAuditContext).emitFromRequest('ord-5', 500);
    });
    // 5. Generic interface event via canonical string channel name
    checkout.saveUser({ id: 'u-1', email: 'alice@example.com' });

    expect(orderRecorder.count).toBe(5);
    expect(orderRecorder.events.map(event => event.orderId)).toEqual(['ord-1', 'ord-2', 'ord-3', 'ord-4', 'ord-5']);
    expect(orderRecorder.last?.orderId).toBe('ord-5');
    expect(observer.observedOrderIds).toEqual(['ord-2', 'ord-4']);

    expect(userSavedRecorder.count).toBe(1);
    expect(userSavedRecorder.last).toEqual({
      entityName: 'User',
      entity: { id: 'u-1', email: 'alice@example.com' }
    });

    // clear() resets recorded buffer without stopping recording
    orderRecorder.clear();
    expect(orderRecorder.count).toBe(0);
    expect(orderRecorder.last).toBeUndefined();
    expect(orderRecorder.events).toEqual([]);

    checkout.placeOrder('ord-6', 600);
    expect(orderRecorder.count).toBe(1);
    expect(orderRecorder.last?.orderId).toBe('ord-6');

    // stop() is idempotent and suppresses further recording while preserving captured events
    orderRecorder.stop();
    orderRecorder.stop();
    checkout.placeOrder('ord-7', 700);
    await checkout.placeOrderAsync('ord-8', 800);
    expect(orderRecorder.count).toBe(1);
    expect(orderRecorder.last?.orderId).toBe('ord-6');
  });

  it('resolves waitForNext with optional predicate and rejects cleanly on timeout, stop, or deployment dispose', async () => {
    const deployment = await TestDeployment.create({ scanDirs: ['src', 'tests'] })
      .addClasses(CheckoutService, StripePaymentGateway, AsyncOrderAuditObserver)
      .boot();

    const checkout = deployment.get(CheckoutService);
    const recorder = deployment.recordEvents(OrderPlacedEvent);

    // Default waitForNext() resolves on next event
    const nextPromise = recorder.waitForNext();
    setTimeout(() => {
      void checkout.placeOrderAsync('ord-async-1', 150);
    }, 10);
    const first = await nextPromise;
    expect(first.orderId).toBe('ord-async-1');

    // Predicate filtering with concurrent waiters resolves only matching waiter
    const predicateOptions: EventWaitOptions<OrderPlacedEvent> = {
      timeoutMs: 1000,
      predicate: event => event.amountCents >= 500
    };
    const highValuePromise = recorder.waitForNext(predicateOptions);
    const lowValuePromise = recorder.waitForNext({
      timeoutMs: 1000,
      predicate: event => event.amountCents < 500
    });

    checkout.placeOrder('ord-small', 250);
    expect((await lowValuePromise).orderId).toBe('ord-small');

    setTimeout(() => {
      checkout.placeOrder('ord-large', 750);
    }, 10);
    expect((await highValuePromise).orderId).toBe('ord-large');

    // Timeout expiry rejects with clear error
    await expect(recorder.waitForNext({ timeoutMs: 20 })).rejects.toThrow(
      /Timed out after 20ms waiting for event 'OrderPlacedEvent'/
    );

    // Pending waiter rejects immediately when deployment.dispose() runs (automatic cleanup, no dangling timer)
    const pendingOnDispose = recorder.waitForNext({ timeoutMs: 60_000 });
    await deployment.dispose();
    await expect(pendingOnDispose).rejects.toThrow(/stopped before a matching event arrived/);

    // Calling waitForNext() after stop/dispose rejects immediately
    await expect(recorder.waitForNext()).rejects.toThrow(/already been stopped/);
  });
});
