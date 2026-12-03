/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  bindInterceptor,
  type CdiExternals,
  Decorator,
  type Delegate,
  defineScope,
  type EventEmitter,
  type InvocationContext,
  type MethodInterceptor,
  type Named,
  Observes,
  PostConstruct,
  PreDestroy,
  Priority,
  Singleton
} from '@sateen/cdi';

export interface LedgerGateway {
  record(entry: string): string;
}

export interface DeploymentExternals extends CdiExternals {
  readonly currency: Named<string, 'currency'>;
}

export class UnannotatedFeeCalculator {
  public computeWithFee(amount: number): number {
    return amount + 25;
  }
}

@Singleton()
export class TraceInterceptor implements MethodInterceptor<{ tag: string }> {
  public readonly calls: string[] = [];

  public intercept(ctx: InvocationContext<{ tag: string }>): unknown {
    this.calls.push(`${ctx.options.tag}:${ctx.className}.${ctx.methodName}`);
    return ctx.proceed();
  }
}

export const Traced = bindInterceptor(TraceInterceptor, { tag: 'default' });

@Singleton()
export class ProductionLedgerGateway implements LedgerGateway {
  public record(entry: string): string {
    return `prod:${entry}`;
  }
}

@Decorator()
@Priority(10)
export class PrefixingLedgerDecorator implements LedgerGateway {
  public constructor(private readonly inner: Delegate<LedgerGateway>) {}

  public record(entry: string): string {
    return `decorated(${this.inner.record(entry)})`;
  }
}

export type PaymentSettledEvent = {
  readonly orderId: string;
  readonly total: number;
};

const RequestScoped = defineScope('request');

@RequestScoped()
export class RequestCorrelationBean {
  public id = 'unset';
}

@Singleton()
export class SettlementObserver {
  public readonly received: PaymentSettledEvent[] = [];

  @Observes()
  public onSettled(event: PaymentSettledEvent): void {
    this.received.push(event);
  }
}

@Singleton()
export class BillingService {
  public readonly lifecycle: string[] = [];

  public constructor(
    private readonly ledger: LedgerGateway,
    private readonly fees: UnannotatedFeeCalculator,
    private readonly currency: Named<string, 'currency'>,
    private readonly events: EventEmitter<PaymentSettledEvent>
  ) {}

  @PostConstruct()
  public onInit(): void {
    this.lifecycle.push('init');
  }

  @PreDestroy()
  public onDestroy(): void {
    this.lifecycle.push('destroy');
  }

  @Traced({ tag: 'charge' })
  public settle(orderId: string, cents: number): string {
    const total = this.fees.computeWithFee(cents);
    this.events.fire({ orderId, total });
    return this.ledger.record(`${orderId}:${total}:${this.currency}`);
  }
}
