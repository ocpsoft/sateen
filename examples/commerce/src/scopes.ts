/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { defineScope } from '@sateen/cdi';

/**
 * User-defined contextual scope representing a single inbound HTTP/RPC request lifecycle.
 */
export const RequestScoped = defineScope('request');

/**
 * Per-request contextual state isolated across concurrent child request scopes.
 */
@RequestScoped()
export class RequestContext {
  /**
   * Active request correlation identifier.
   */
  public correlationId = 'unassigned';
}
