/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { defineScope, PostConstruct, PreDestroy, Produces, Singleton } from '@sateen/cdi';

export const RequestContextScoped = defineScope('request', { proxy: true });
export const UnproxiedTenantScoped = defineScope('tenant');

export interface RequestPrincipal {
  readonly tenantId: string;
  readonly actorId: string;
  describeActor(): string;
}

@RequestContextScoped()
export class MutableRequestTrace implements RequestPrincipal {
  readonly #secretStamp: string;
  public tenantId = 'default-tenant';
  public actorId: string;
  public correlationCount = 0;
  public initialized = false;
  public destroyed = false;

  public constructor(requestActorId: string) {
    this.actorId = requestActorId;
    this.#secretStamp = `stamp:${requestActorId}`;
  }

  @PostConstruct()
  public onInit(): void {
    this.initialized = true;
  }

  @PreDestroy()
  public onDestroy(): void {
    this.destroyed = true;
  }

  public describeActor(): string {
    this.correlationCount += 1;
    return `${this.tenantId}/${this.actorId}#${this.correlationCount}[${this.#secretStamp}]`;
  }
}

export class DependentAuditFormatter {
  public constructor(public readonly trace: MutableRequestTrace) {}

  public formatAction(action: string): string {
    return `${action}@${this.trace.describeActor()}`;
  }
}

export interface RequestCorrelationTag {
  readonly tag: string;
}

@Singleton()
export class RequestCorrelationProducer {
  @Produces()
  @RequestContextScoped()
  public createTag(requestActorId: string): RequestCorrelationTag {
    return { tag: `corr:${requestActorId}` };
  }
}

@RequestContextScoped()
export class AsyncWarmupRequestBean {
  public warmedUp = false;

  @PostConstruct()
  public async warmUp(): Promise<void> {
    await Promise.resolve();
    this.warmedUp = true;
  }
}

@Singleton()
export class SingletonOrderFacade {
  public constructor(
    public readonly principal: RequestPrincipal,
    public readonly concreteTrace: MutableRequestTrace,
    public readonly auditFormatter: DependentAuditFormatter,
    public readonly correlationTag: RequestCorrelationTag
  ) {}

  public placeOrder(sku: string): string {
    return `${sku}->${this.principal.describeActor()}|${this.auditFormatter.formatAction('ORDER')}|${this.correlationTag.tag}`;
  }
}

@UnproxiedTenantScoped()
export class StrictTenantLedger {
  public readonly ledgerName = 'strict';
}

@Singleton()
export class InvalidCaptiveSingleton {
  public constructor(public readonly ledger: StrictTenantLedger) {}
}
