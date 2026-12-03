/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { defineContract, Vetoed } from '@sateen/cdi';

/**
 * OpenTelemetry-compatible SpanStatusCode numeric constants (`@opentelemetry/api` `SpanStatusCode`).
 */
export const OTEL_SPAN_STATUS_CODE = {
  /**
   * Default unset status (`0`).
   */
  UNSET: 0,

  /**
   * Operation validated as error-free (`1`).
   */
  OK: 1,

  /**
   * Operation encountered an unhandled or domain error (`2`).
   */
  ERROR: 2
} as const;

/**
 * Union of valid OpenTelemetry span status codes (`0 | 1 | 2`).
 */
export type OtelSpanStatusCode = (typeof OTEL_SPAN_STATUS_CODE)[keyof typeof OTEL_SPAN_STATUS_CODE];

/**
 * Primitive attribute value supported by OpenTelemetry spans and metrics.
 */
export type OtelAttributeScalar = string | number | boolean;

/**
 * Scalar or homogeneous array attribute value compatible with `@opentelemetry/api` `AttributeValue`.
 */
export type OtelAttributeValue = OtelAttributeScalar | readonly string[] | readonly number[] | readonly boolean[];

/**
 * Key-value attribute map compatible with `@opentelemetry/api` `Attributes`.
 */
export type OtelAttributes = Readonly<Record<string, OtelAttributeValue>>;

/**
 * Status payload passed to {@link OtelSpan.setStatus}.
 */
export type OtelSpanStatus = {
  /**
   * Numeric OpenTelemetry status code (`0` = UNSET, `1` = OK, `2` = ERROR).
   */
  readonly code: OtelSpanStatusCode;

  /**
   * Optional human-readable error message when `code === 2`.
   */
  readonly message?: string;
};

/**
 * Minimal structural OpenTelemetry `Span` contract compatible with `@opentelemetry/api` without requiring runtime lock-in.
 */
export interface OtelSpan {
  /**
   * Sets a single key-value attribute on this span.
   */
  setAttribute(key: string, value: OtelAttributeValue): unknown;

  /**
   * Sets multiple key-value attributes on this span.
   */
  setAttributes(attributes: OtelAttributes): unknown;

  /**
   * Records an `Error` instance or string exception event on this span.
   */
  recordException(exception: Error | string): void;

  /**
   * Updates the span's completion status.
   */
  setStatus(status: OtelSpanStatus): unknown;

  /**
   * Marks the end of span execution.
   *
   * @param endTime - Optional explicit end timestamp.
   */
  end(endTime?: number): void;
}

/**
 * Span creation options accepted by {@link OtelTracer.startSpan} and {@link OtelTracer.startActiveSpan}.
 */
export type OtelSpanOptions = {
  /**
   * Numeric OpenTelemetry `SpanKind` (`0` = INTERNAL, `1` = SERVER, `2` = CLIENT, `3` = PRODUCER, `4` = CONSUMER).
   */
  readonly kind?: number;

  /**
   * Initial span attributes attached at span start.
   */
  readonly attributes?: OtelAttributes;
};

/**
 * Minimal structural OpenTelemetry `Tracer` contract compatible with `@opentelemetry/api` `Tracer`.
 */
export interface OtelTracer {
  /**
   * Starts a new {@link OtelSpan} without mutating the ambient active context.
   */
  startSpan(name: string, options?: OtelSpanOptions): OtelSpan;

  /**
   * Starts a span and binds it as active across synchronous and asynchronous execution inside `fn`.
   */
  startActiveSpan?<ResultType>(name: string, fn: (span: OtelSpan) => ResultType): ResultType;

  /**
   * Starts a span with explicit {@link OtelSpanOptions} and binds it as active inside `fn`.
   */
  startActiveSpan?<ResultType>(name: string, options: OtelSpanOptions, fn: (span: OtelSpan) => ResultType): ResultType;
}

/**
 * Runtime contract token for injecting or overriding {@link OtelTracer} in CDI scopes and `TestDeployment` tests.
 */
export const OtelTracer = defineContract<OtelTracer>('OtelTracer');

/**
 * Monotonic counter instrument compatible with `@opentelemetry/api` `Counter`.
 */
export interface OtelCounter {
  /**
   * Adds a non-negative increment to the counter.
   */
  add(value: number, attributes?: OtelAttributes): void;
}

/**
 * Signed additive instrument compatible with `@opentelemetry/api` `UpDownCounter`.
 */
export interface OtelUpDownCounter {
  /**
   * Adds a positive or negative delta (such as `+1` / `-1` in-flight concurrency) to the counter.
   */
  add(value: number, attributes?: OtelAttributes): void;
}

/**
 * Value distribution instrument compatible with `@opentelemetry/api` `Histogram`.
 */
export interface OtelHistogram {
  /**
   * Records a measurement value (such as latency in milliseconds).
   */
  record(value: number, attributes?: OtelAttributes): void;
}

/**
 * Instrument descriptor metadata compatible with `@opentelemetry/api` `MetricOptions`.
 */
export type OtelMetricOptions = {
  /**
   * Optional human-readable instrument description.
   */
  readonly description?: string;

  /**
   * Optional UCUM measurement unit (`'ms'`, `'1'`, `'By'`).
   */
  readonly unit?: string;
};

/**
 * Minimal structural OpenTelemetry `Meter` contract compatible with `@opentelemetry/api` `Meter`.
 */
export interface OtelMeter {
  /**
   * Creates or retrieves a monotonic {@link OtelCounter}.
   */
  createCounter(name: string, options?: OtelMetricOptions): OtelCounter;

  /**
   * Creates or retrieves a latency/value {@link OtelHistogram}.
   */
  createHistogram(name: string, options?: OtelMetricOptions): OtelHistogram;

  /**
   * Optional factory creating a signed {@link OtelUpDownCounter} for active in-flight tracking.
   */
  createUpDownCounter?(name: string, options?: OtelMetricOptions): OtelUpDownCounter;
}

/**
 * Runtime contract token for injecting or overriding {@link OtelMeter} in CDI scopes and `TestDeployment` tests.
 */
export const OtelMeter = defineContract<OtelMeter>('OtelMeter');

/**
 * Injectable monotonic clock contract used by {@link MeteredInterceptor} to compute invocation durations.
 */
export interface OtelClock {
  /**
   * Returns a monotonic timestamp in milliseconds.
   */
  now(): number;
}

/**
 * Runtime contract token for injecting or overriding {@link OtelClock} in CDI scopes and `TestDeployment` tests.
 */
export const OtelClock = defineContract<OtelClock>('OtelClock');

/**
 * Default high-resolution monotonic {@link OtelClock} backed by `performance.now()`.
 */
@Vetoed()
export class SystemOtelClock implements OtelClock {
  /**
   * Returns `performance.now()`.
   */
  public now(): number {
    return performance.now();
  }
}

/**
 * Immutable finished span record captured by {@link InMemoryOtelTracer}.
 */
export type RecordedOtelSpan = {
  /**
   * Deterministic span identifier within the recorder instance.
   */
  readonly spanId: string;

  /**
   * Parent span identifier when created inside an active parent span.
   */
  readonly parentSpanId: string | undefined;

  /**
   * Span operation name.
   */
  readonly name: string;

  /**
   * Optional OpenTelemetry `SpanKind`.
   */
  readonly kind: number | undefined;

  /**
   * Merged attributes recorded before `end()`.
   */
  readonly attributes: Readonly<Record<string, OtelAttributeValue>>;

  /**
   * Ordered exceptions recorded via `recordException(...)` before `end()`.
   */
  readonly exceptions: readonly (Error | string)[];

  /**
   * Final status recorded before `end()`, if any.
   */
  readonly status: OtelSpanStatus | undefined;

  /**
   * Explicit or wall-clock completion timestamp in milliseconds.
   */
  readonly endTimeMs: number;
};

/**
 * Immutable metric data point captured by {@link InMemoryOtelMeter}.
 */
export type RecordedMetricPoint = {
  /**
   * Recorded numeric delta or observation value.
   */
  readonly value: number;

  /**
   * Optional metric attributes attached to the data point.
   */
  readonly attributes: OtelAttributes | undefined;
};

class InMemorySpanHandle implements OtelSpan {
  private readonly mutableAttributes: Record<string, OtelAttributeValue> = {};
  private readonly mutableExceptions: (Error | string)[] = [];
  private currentStatus: OtelSpanStatus | undefined;
  private ended = false;

  public constructor(
    public readonly spanId: string,
    public readonly parentSpanId: string | undefined,
    public readonly name: string,
    public readonly kind: number | undefined,
    initialAttributes: OtelAttributes | undefined,
    private readonly onEnd: (recorded: RecordedOtelSpan) => void
  ) {
    if (initialAttributes !== undefined) {
      Object.assign(this.mutableAttributes, initialAttributes);
    }
  }

  public setAttribute(key: string, value: OtelAttributeValue): this {
    if (!this.ended) {
      this.mutableAttributes[key] = value;
    }
    return this;
  }

  public setAttributes(attributes: OtelAttributes): this {
    if (!this.ended) {
      Object.assign(this.mutableAttributes, attributes);
    }
    return this;
  }

  public recordException(exception: Error | string): void {
    if (!this.ended) {
      this.mutableExceptions.push(exception);
    }
  }

  public setStatus(status: OtelSpanStatus): this {
    if (!this.ended) {
      this.currentStatus = status;
    }
    return this;
  }

  public end(endTime?: number): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.onEnd({
      spanId: this.spanId,
      parentSpanId: this.parentSpanId,
      name: this.name,
      kind: this.kind,
      attributes: { ...this.mutableAttributes },
      exceptions: [...this.mutableExceptions],
      status: this.currentStatus,
      endTimeMs: endTime ?? Date.now()
    });
  }
}

/**
 * Zero-dependency in-memory {@link OtelTracer} implementation with `AsyncLocalStorage` parent-child context propagation for `TestDeployment` tests.
 */
@Vetoed()
export class InMemoryOtelTracer implements OtelTracer {
  private readonly activeStorage = new AsyncLocalStorage<InMemorySpanHandle>();
  private readonly completed: RecordedOtelSpan[] = [];
  private sequence = 0;

  /**
   * Currently active span in the ambient execution context, if any.
   */
  public get activeSpan(): OtelSpan | undefined {
    return this.activeStorage.getStore();
  }

  /**
   * Ordered list of spans that have completed via `span.end()`.
   */
  public get finishedSpans(): readonly RecordedOtelSpan[] {
    return this.completed;
  }

  /**
   * Starts a span parented to {@link activeSpan} without changing the ambient active span.
   */
  public startSpan(name: string, options?: OtelSpanOptions): OtelSpan {
    return this.createHandle(name, options);
  }

  /**
   * Starts a span and binds it as {@link activeSpan} across synchronous and asynchronous execution inside `fn`.
   */
  public startActiveSpan<ResultType>(name: string, fn: (span: OtelSpan) => ResultType): ResultType;
  public startActiveSpan<ResultType>(
    name: string,
    options: OtelSpanOptions,
    fn: (span: OtelSpan) => ResultType
  ): ResultType;
  public startActiveSpan<ResultType>(
    name: string,
    optionsOrFn: OtelSpanOptions | ((span: OtelSpan) => ResultType),
    maybeFn?: (span: OtelSpan) => ResultType
  ): ResultType {
    const hasOptions = typeof optionsOrFn !== 'function';
    const options = hasOptions ? optionsOrFn : undefined;
    const callback = (hasOptions ? maybeFn : optionsOrFn) as (span: OtelSpan) => ResultType;
    const handle = this.createHandle(name, options);
    return this.activeStorage.run(handle, () => callback(handle));
  }

  /**
   * Clears all recorded finished spans and resets the span ID counter.
   */
  public clear(): void {
    this.completed.length = 0;
    this.sequence = 0;
  }

  private createHandle(name: string, options?: OtelSpanOptions): InMemorySpanHandle {
    this.sequence += 1;
    const parent = this.activeStorage.getStore();
    return new InMemorySpanHandle(
      `span-${this.sequence}`,
      parent?.spanId,
      name,
      options?.kind,
      options?.attributes,
      recorded => {
        this.completed.push(recorded);
      }
    );
  }
}

/**
 * Zero-dependency in-memory {@link OtelMeter} implementation capturing counter, histogram, and up-down counter points for `TestDeployment` tests.
 */
@Vetoed()
export class InMemoryOtelMeter implements OtelMeter {
  private readonly counters = new Map<string, { instrument: OtelCounter; points: RecordedMetricPoint[] }>();
  private readonly histograms = new Map<string, { instrument: OtelHistogram; points: RecordedMetricPoint[] }>();
  private readonly upDownCounters = new Map<string, { instrument: OtelUpDownCounter; points: RecordedMetricPoint[] }>();

  /**
   * Creates or returns an existing named counter recorder.
   */
  public createCounter(name: string, _options?: OtelMetricOptions): OtelCounter {
    let entry = this.counters.get(name);
    if (entry === undefined) {
      const points: RecordedMetricPoint[] = [];
      entry = {
        points,
        instrument: {
          add(value: number, attributes?: OtelAttributes): void {
            points.push({ value, attributes });
          }
        }
      };
      this.counters.set(name, entry);
    }
    return entry.instrument;
  }

  /**
   * Creates or returns an existing named histogram recorder.
   */
  public createHistogram(name: string, _options?: OtelMetricOptions): OtelHistogram {
    let entry = this.histograms.get(name);
    if (entry === undefined) {
      const points: RecordedMetricPoint[] = [];
      entry = {
        points,
        instrument: {
          record(value: number, attributes?: OtelAttributes): void {
            points.push({ value, attributes });
          }
        }
      };
      this.histograms.set(name, entry);
    }
    return entry.instrument;
  }

  /**
   * Creates or returns an existing named up-down counter recorder.
   */
  public createUpDownCounter(name: string, _options?: OtelMetricOptions): OtelUpDownCounter {
    let entry = this.upDownCounters.get(name);
    if (entry === undefined) {
      const points: RecordedMetricPoint[] = [];
      entry = {
        points,
        instrument: {
          add(value: number, attributes?: OtelAttributes): void {
            points.push({ value, attributes });
          }
        }
      };
      this.upDownCounters.set(name, entry);
    }
    return entry.instrument;
  }

  /**
   * Returns all recorded counter points for `name`.
   */
  public getCounterPoints(name: string): readonly RecordedMetricPoint[] {
    return this.counters.get(name)?.points ?? [];
  }

  /**
   * Returns all recorded histogram observations for `name`.
   */
  public getHistogramPoints(name: string): readonly RecordedMetricPoint[] {
    return this.histograms.get(name)?.points ?? [];
  }

  /**
   * Returns all recorded up-down counter points for `name`.
   */
  public getUpDownCounterPoints(name: string): readonly RecordedMetricPoint[] {
    return this.upDownCounters.get(name)?.points ?? [];
  }

  /**
   * Clears all registered instruments and recorded metric points.
   */
  public clear(): void {
    this.counters.clear();
    this.histograms.clear();
    this.upDownCounters.clear();
  }
}

const NOOP_SPAN: OtelSpan = {
  setAttribute: () => NOOP_SPAN,
  setAttributes: () => NOOP_SPAN,
  recordException: () => {},
  setStatus: () => NOOP_SPAN,
  end: () => {}
};

/**
 * Shared zero-allocation no-op {@link OtelTracer} used when no `OtelTracer` bean is bound in the container.
 */
export const NOOP_OTEL_TRACER: OtelTracer = {
  startSpan: () => NOOP_SPAN,
  startActiveSpan: <ResultType>(
    _name: string,
    optionsOrFn: OtelSpanOptions | ((span: OtelSpan) => ResultType),
    maybeFn?: (span: OtelSpan) => ResultType
  ): ResultType => {
    const callback = (typeof optionsOrFn === 'function' ? optionsOrFn : maybeFn) as (span: OtelSpan) => ResultType;
    return callback(NOOP_SPAN);
  }
};

const NOOP_COUNTER: OtelCounter = { add: () => {} };
const NOOP_HISTOGRAM: OtelHistogram = { record: () => {} };
const NOOP_UP_DOWN_COUNTER: OtelUpDownCounter = { add: () => {} };

/**
 * Shared zero-allocation no-op {@link OtelMeter} used when no `OtelMeter` bean is bound in the container.
 */
export const NOOP_OTEL_METER: OtelMeter = {
  createCounter: () => NOOP_COUNTER,
  createHistogram: () => NOOP_HISTOGRAM,
  createUpDownCounter: () => NOOP_UP_DOWN_COUNTER
};

/**
 * Internal helper checking whether `candidate` is a `PromiseLike` instance.
 */
export function isPromiseLike(candidate: unknown): candidate is PromiseLike<unknown> {
  return (
    (typeof candidate === 'object' || typeof candidate === 'function') &&
    candidate !== null &&
    typeof (candidate as { readonly then?: unknown }).then === 'function'
  );
}

/**
 * Structural shape of a failed discriminated `Result` recognized by `@Traced` and `@Metered` without requiring `@sateen/plugin-resilience`.
 */
export type OtelErrResultShape = {
  /**
   * Discriminant indicating a failed `Result` value.
   */
  readonly ok: false;

  /**
   * Underlying domain error value.
   */
  readonly error: unknown;
};

/**
 * Structural check detecting a failed `Result` (`{ ok: false, error: unknown }`) without requiring `@sateen/plugin-resilience`.
 *
 * @param candidate - Return value from an intercepted method.
 */
export function isErrResultLike(candidate: unknown): candidate is OtelErrResultShape {
  return (
    typeof candidate === 'object' &&
    candidate !== null &&
    (candidate as { readonly ok?: unknown }).ok === false &&
    'error' in candidate
  );
}

/**
 * Formats an unknown error payload into an `Error | string` accepted by {@link OtelSpan.recordException}.
 */
export function toRecordableException(failure: unknown): Error | string {
  return failure instanceof Error ? failure : String(failure);
}

/**
 * Extracts a concise status message from an unknown error payload.
 */
export function toErrorMessage(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}
