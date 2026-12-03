/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

export {
  InMemoryOtelMeter,
  InMemoryOtelTracer,
  isErrResultLike,
  isPromiseLike,
  NOOP_OTEL_METER,
  NOOP_OTEL_TRACER,
  OTEL_SPAN_STATUS_CODE,
  type OtelAttributeScalar,
  type OtelAttributes,
  type OtelAttributeValue,
  OtelClock,
  type OtelCounter,
  type OtelErrResultShape,
  type OtelHistogram,
  OtelMeter,
  type OtelMetricOptions,
  type OtelSpan,
  type OtelSpanOptions,
  type OtelSpanStatus,
  type OtelSpanStatusCode,
  OtelTracer,
  type OtelUpDownCounter,
  type RecordedMetricPoint,
  type RecordedOtelSpan,
  SystemOtelClock,
  toErrorMessage,
  toRecordableException
} from './contracts';
export {
  CdiLifecycleSpanEvent,
  type CdiLifecycleStage,
  instrumentScopeLifecycle,
  OtelEventSpanObserver,
  type OtelTracedEvent,
  type ScopeLifecycleInstrumentationOptions
} from './event-span-bridge';
export {
  Metered,
  type MeteredInput,
  MeteredInterceptor,
  type MeteredOptions
} from './metered-interceptor';
export {
  Traced,
  type TracedInput,
  TracedInterceptor,
  type TracedOptions
} from './traced-interceptor';
