/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { bindInterceptor, type InvocationContext, type MethodInterceptor, Singleton } from '@sateen/cdi';
import {
  isErrResultLike,
  isPromiseLike,
  NOOP_OTEL_TRACER,
  OTEL_SPAN_STATUS_CODE,
  type OtelAttributes,
  type OtelSpan,
  type OtelSpanOptions,
  type OtelTracer,
  toErrorMessage,
  toRecordableException
} from './contracts';

/**
 * Static configuration accepted by {@link Traced} (`@Traced(options?)`).
 */
export type TracedOptions = {
  /**
   * Explicit span operation name (defaults to `'<ClassName>.<methodName>'`).
   */
  readonly name?: string;

  /**
   * Optional numeric OpenTelemetry `SpanKind`.
   */
  readonly kind?: number;

  /**
   * Static attributes merged alongside `code.namespace` and `code.function` (raw method arguments are never recorded automatically).
   */
  readonly attributes?: OtelAttributes;

  /**
   * Whether to launch the span via `tracer.startActiveSpan` when supported (defaults to `true`).
   */
  readonly useActiveSpan?: boolean;

  /**
   * Whether discriminated `Result` return values with `{ ok: false, error }` mark the span as `ERROR` (defaults to `false`).
   */
  readonly recordResultError?: boolean;
};

/**
 * Span name string shorthand or structured {@link TracedOptions} accepted by `@Traced(...)`.
 */
export type TracedInput = string | TracedOptions;

/**
 * CDI {@link MethodInterceptor} wrapping synchronous and asynchronous business methods in OpenTelemetry spans.
 *
 * Never serializes raw method arguments by default to prevent accidental PII or credential leakage into telemetry backends.
 */
@Singleton()
export class TracedInterceptor implements MethodInterceptor<TracedInput | undefined> {
  private readonly activeTracer: OtelTracer;

  /**
   * Creates a tracing interceptor backed by an optional DI-supplied {@link OtelTracer}.
   *
   * @param tracer - Optional OpenTelemetry tracer (defaults to {@link NOOP_OTEL_TRACER}).
   */
  public constructor(tracer?: OtelTracer) {
    this.activeTracer = tracer ?? NOOP_OTEL_TRACER;
  }

  /**
   * Starts a span around `context.proceed()`, propagating active context and recording completion status and exceptions.
   */
  public intercept(context: InvocationContext<TracedInput | undefined>): unknown {
    const normalized: TracedOptions =
      typeof context.options === 'string' ? { name: context.options } : (context.options ?? {});
    const spanName = normalized.name ?? `${context.className}.${context.methodName}`;
    const spanOptions: OtelSpanOptions = {
      kind: normalized.kind,
      attributes: {
        'code.namespace': context.className,
        'code.function': context.methodName,
        ...normalized.attributes
      }
    };
    const useActiveSpan = normalized.useActiveSpan ?? true;
    const recordResultError = normalized.recordResultError ?? false;

    if (useActiveSpan && this.activeTracer.startActiveSpan !== undefined) {
      return this.activeTracer.startActiveSpan(spanName, spanOptions, span =>
        this.executeWithinSpan(span, context, recordResultError)
      );
    }

    const span = this.activeTracer.startSpan(spanName, spanOptions);
    return this.executeWithinSpan(span, context, recordResultError);
  }

  private executeWithinSpan(
    span: OtelSpan,
    context: InvocationContext<TracedInput | undefined>,
    recordResultError: boolean
  ): unknown {
    try {
      const outcome = context.proceed();
      if (isPromiseLike(outcome)) {
        return Promise.resolve(outcome).then(
          resolved => {
            this.finalizeSuccessOrResult(span, resolved, recordResultError);
            return resolved;
          },
          rejected => {
            this.finalizeFailure(span, rejected);
            throw rejected;
          }
        );
      }

      this.finalizeSuccessOrResult(span, outcome, recordResultError);
      return outcome;
    } catch (thrown) {
      this.finalizeFailure(span, thrown);
      throw thrown;
    }
  }

  private finalizeSuccessOrResult(span: OtelSpan, value: unknown, recordResultError: boolean): void {
    if (recordResultError && isErrResultLike(value)) {
      this.finalizeFailure(span, value.error);
      return;
    }
    span.setStatus({ code: OTEL_SPAN_STATUS_CODE.OK });
    span.end();
  }

  private finalizeFailure(span: OtelSpan, failure: unknown): void {
    span.recordException(toRecordableException(failure));
    span.setStatus({
      code: OTEL_SPAN_STATUS_CODE.ERROR,
      message: toErrorMessage(failure)
    });
    span.end();
  }
}

/**
 * Class or method decorator binding {@link TracedInterceptor} around business methods.
 */
export const Traced = bindInterceptor<TracedInput>(TracedInterceptor, {});
