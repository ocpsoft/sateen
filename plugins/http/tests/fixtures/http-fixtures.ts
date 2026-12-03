/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { PostConstruct, PreDestroy, RequestScoped } from '@sateen/cdi';

@RequestScoped()
export class ScopedTraceBean {
  public static disposedIds: string[] = [];
  public traceId = 'unset';
  public ready = false;

  @PostConstruct()
  public initialize(): void {
    this.ready = true;
  }

  @PreDestroy()
  public cleanup(): void {
    ScopedTraceBean.disposedIds.push(this.traceId);
  }
}
