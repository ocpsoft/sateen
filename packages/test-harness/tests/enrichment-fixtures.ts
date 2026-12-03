/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CdiExternals,
  defineContract,
  defineScope,
  type EventEmitter,
  ObservesAsync,
  PostConstruct,
  PreDestroy,
  Singleton
} from '@sateen/cdi';

export interface PaymentGateway {
  charge(orderId: string, amountCents: number): string;
}

export const PaymentGateway = defineContract<PaymentGateway>('PaymentGateway');

@Singleton()
export class StripePaymentGateway implements PaymentGateway {
  public readonly charges: string[] = [];

  public charge(orderId: string, amountCents: number): string {
    const receipt = `stripe:${orderId}:${amountCents}`;
    this.charges.push(receipt);
    return receipt;
  }
}

@Singleton()
export class AdyenPaymentGateway implements PaymentGateway {
  public charge(orderId: string, amountCents: number): string {
    return `adyen:${orderId}:${amountCents}`;
  }
}

export class OrderPlacedEvent {
  public constructor(
    public readonly orderId: string,
    public readonly amountCents: number
  ) {}
}

export interface EntitySaved<EntityType> {
  readonly entityName: string;
  readonly entity: EntityType;
}

export interface User {
  readonly id: string;
  readonly email: string;
}

const RequestScoped = defineScope('request');

@RequestScoped()
export class RequestAuditContext {
  public traceId = 'unset';

  public constructor(private readonly orderEvents: EventEmitter<OrderPlacedEvent>) {}

  public emitFromRequest(orderId: string, amountCents: number): void {
    this.orderEvents.fire(new OrderPlacedEvent(orderId, amountCents));
  }
}

@Singleton()
export class CheckoutService {
  public readonly lifecycle: string[] = [];

  public constructor(
    private readonly gateway: PaymentGateway,
    private readonly orderEvents: EventEmitter<OrderPlacedEvent>,
    private readonly userSavedEvents: EventEmitter<EntitySaved<User>>
  ) {}

  @PostConstruct()
  public onInit(): void {
    this.lifecycle.push('init');
  }

  @PreDestroy()
  public onDestroy(): void {
    this.lifecycle.push('destroy');
  }

  public placeOrder(orderId: string, amountCents: number): string {
    const receipt = this.gateway.charge(orderId, amountCents);
    this.orderEvents.fire(new OrderPlacedEvent(orderId, amountCents));
    return receipt;
  }

  public async placeOrderAsync(orderId: string, amountCents: number): Promise<string> {
    const receipt = this.gateway.charge(orderId, amountCents);
    await this.orderEvents.fireAsync(new OrderPlacedEvent(orderId, amountCents));
    return receipt;
  }

  public saveUser(user: User): void {
    this.userSavedEvents.fire({ entityName: 'User', entity: user });
  }
}

@Singleton()
export class AsyncOrderAuditObserver {
  public readonly observedOrderIds: string[] = [];

  @ObservesAsync()
  public async onOrderPlaced(event: OrderPlacedEvent): Promise<void> {
    await Promise.resolve();
    this.observedOrderIds.push(event.orderId);
  }
}

@Singleton()
export class FailingInitBean {
  @PostConstruct()
  public onInit(): void {
    throw new TypeError('Simulated startup runtime failure');
  }
}

@Singleton()
export class NonErrorThrowInitBean {
  @PostConstruct()
  public onInit(): void {
    throw 'raw-startup-failure';
  }
}

export interface LifecycleAuditLog {
  record(entry: string): void;
}

export interface LifecycleAuditExternals extends CdiExternals {
  readonly lifecycleAuditLog?: LifecycleAuditLog;
}

@Singleton()
export class LifecycleAuditBean {
  public constructor(private readonly lifecycleAuditLog: LifecycleAuditLog) {}

  @PostConstruct()
  public onInit(): void {
    this.lifecycleAuditLog.record('init');
  }

  @PreDestroy()
  public onDestroy(): void {
    this.lifecycleAuditLog.record('destroy');
  }
}
