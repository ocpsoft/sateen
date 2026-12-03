/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { bindInterceptor, type InvocationContext, type MethodInterceptor, Singleton } from '@sateen/cdi';

/**
 * Options passed to the {@link Audited} method interceptor decorator.
 */
export type AuditOptions = {
  /**
   * Logical audit action label recorded before invocation.
   */
  readonly action: string;
};

/**
 * In-memory audit trail populated by {@link AuditMethodInterceptor}.
 */
@Singleton()
export class AuditLogStore {
  public readonly entries: string[] = [];

  public record(entry: string): void {
    this.entries.push(entry);
  }
}

/**
 * `@AroundInvoke`-equivalent method interceptor with full constructor DI (`AuditLogStore`).
 */
@Singleton()
export class AuditMethodInterceptor implements MethodInterceptor<AuditOptions> {
  public constructor(private readonly store: AuditLogStore) {}

  public intercept(context: InvocationContext<AuditOptions>): unknown {
    const firstArg = context.args[0];
    const tag = typeof firstArg === 'string' ? `(${firstArg})` : '';
    this.store.record(`${context.options.action}:${context.className}.${context.methodName}${tag}`);
    return context.proceed();
  }
}

/**
 * Strongly-typed method decorator bound to {@link AuditMethodInterceptor}.
 */
export const Audited = bindInterceptor(AuditMethodInterceptor, { action: 'default' });
