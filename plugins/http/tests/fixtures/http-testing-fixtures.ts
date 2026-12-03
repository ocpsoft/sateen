/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { PostConstruct, PreDestroy, RequestScoped, Singleton } from '@sateen/cdi';

@Singleton()
export class OrderCatalogService {
  public initialized = false;
  public disposed = false;
  private sequence = 0;

  @PostConstruct()
  public initialize(): void {
    this.initialized = true;
  }

  public nextOrderCode(tenant: string): string {
    this.sequence += 1;
    return `${tenant}-ORD-${this.sequence}`;
  }

  @PreDestroy()
  public shutdown(): void {
    this.disposed = true;
  }
}

@RequestScoped()
export class RequestAuditTracker {
  public static disposedTraceIds: string[] = [];
  public traceId = 'unset';
  public ready = false;
  public readonly events: string[] = [];

  @PostConstruct()
  public initialize(): void {
    this.ready = true;
  }

  public record(event: string): void {
    this.events.push(`${this.traceId}:${event}`);
  }

  @PreDestroy()
  public cleanup(): void {
    RequestAuditTracker.disposedTraceIds.push(this.traceId);
  }
}
