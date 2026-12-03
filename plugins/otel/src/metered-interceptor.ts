/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { bindInterceptor, type InvocationContext, type MethodInterceptor, Singleton } from '@sateen/cdi';
import {
  isErrResultLike,
  isPromiseLike,
  NOOP_OTEL_METER,
  type OtelAttributes,
  type OtelClock,
  type OtelCounter,
  type OtelHistogram,
  type OtelMeter,
  type OtelUpDownCounter,
  SystemOtelClock
} from './contracts';

/**
 * Static configuration accepted by {@link Metered} (`@Metered(options?)`).
 */
export type MeteredOptions = {
  /**
   * Base metric name prefix used for `<name>.calls`, `<name>.errors`, `<name>.duration`, and `<name>.active` (defaults to `'<ClassName>.<methodName>'`).
   */
  readonly name?: string;

  /**
   * Optional human-readable description forwarded when creating instruments.
   */
  readonly description?: string;

  /**
   * Measurement unit for the `<name>.duration` histogram (defaults to `'ms'`).
   */
  readonly unit?: string;

  /**
   * Static low-cardinality attributes attached to recorded metric points.
   */
  readonly attributes?: OtelAttributes;

  /**
   * When `true`, tracks concurrent in-flight executions on an `<name>.active` `UpDownCounter` (`+1` on entry, `-1` on settlement).
   */
  readonly trackInFlight?: boolean;

  /**
   * When `true`, increments `<name>.errors` when a method returns an `ErrResult` (`{ ok: false, error }`).
   */
  readonly countResultError?: boolean;
};

/**
 * Metric prefix string shorthand or structured {@link MeteredOptions} accepted by `@Metered(...)`.
 */
export type MeteredInput = string | MeteredOptions;

type CachedMetricBundle = {
  readonly calls: OtelCounter;
  readonly errors: OtelCounter;
  readonly duration: OtelHistogram;
  readonly active?: OtelUpDownCounter;
};

/**
 * CDI {@link MethodInterceptor} recording call counts, failure counts, millisecond duration histograms, and optional in-flight concurrency via {@link OtelMeter}.
 */
@Singleton()
export class MeteredInterceptor implements MethodInterceptor<MeteredInput | undefined> {
  private readonly activeMeter: OtelMeter;
  private readonly activeClock: OtelClock;
  private readonly instruments = new Map<string, CachedMetricBundle>();

  /**
   * Creates a metering interceptor backed by optional DI-supplied {@link OtelMeter} and {@link OtelClock} collaborators.
   *
   * @param meter - Optional OpenTelemetry meter (defaults to {@link NOOP_OTEL_METER}).
   * @param clock - Optional monotonic clock (defaults to {@link SystemOtelClock}).
   */
  public constructor(meter?: OtelMeter, clock?: OtelClock) {
    this.activeMeter = meter ?? NOOP_OTEL_METER;
    this.activeClock = clock ?? new SystemOtelClock();
  }

  /**
   * Measures synchronous and asynchronous invocations around `context.proceed()`.
   */
  public intercept(context: InvocationContext<MeteredInput | undefined>): unknown {
    const normalized: MeteredOptions =
      typeof context.options === 'string' ? { name: context.options } : (context.options ?? {});
    const baseName = normalized.name ?? `${context.className}.${context.methodName}`;
    const trackInFlight = normalized.trackInFlight ?? false;
    const countResultError = normalized.countResultError ?? false;
    const attributes: OtelAttributes = {
      'code.namespace': context.className,
      'code.function': context.methodName,
      ...normalized.attributes
    };

    const bundle = this.getOrCreateBundle(baseName, normalized, trackInFlight);
    bundle.calls.add(1, attributes);
    bundle.active?.add(1, attributes);
    const startMs = this.activeClock.now();

    try {
      const outcome = context.proceed();
      if (isPromiseLike(outcome)) {
        return Promise.resolve(outcome).then(
          resolved => {
            if (countResultError && isErrResultLike(resolved)) {
              bundle.errors.add(1, attributes);
            }
            this.finishMeasurement(bundle, startMs, attributes);
            return resolved;
          },
          rejected => {
            bundle.errors.add(1, attributes);
            this.finishMeasurement(bundle, startMs, attributes);
            throw rejected;
          }
        );
      }

      if (countResultError && isErrResultLike(outcome)) {
        bundle.errors.add(1, attributes);
      }
      this.finishMeasurement(bundle, startMs, attributes);
      return outcome;
    } catch (thrown) {
      bundle.errors.add(1, attributes);
      this.finishMeasurement(bundle, startMs, attributes);
      throw thrown;
    }
  }

  private finishMeasurement(bundle: CachedMetricBundle, startMs: number, attributes: OtelAttributes): void {
    const elapsedMs = Math.max(0, this.activeClock.now() - startMs);
    bundle.duration.record(elapsedMs, attributes);
    bundle.active?.add(-1, attributes);
  }

  private getOrCreateBundle(baseName: string, options: MeteredOptions, trackInFlight: boolean): CachedMetricBundle {
    const cacheKey = `${baseName}|${trackInFlight ? '1' : '0'}`;
    let bundle = this.instruments.get(cacheKey);
    if (bundle === undefined) {
      bundle = {
        calls: this.activeMeter.createCounter(`${baseName}.calls`, {
          description: options.description,
          unit: '1'
        }),
        errors: this.activeMeter.createCounter(`${baseName}.errors`, {
          description: options.description,
          unit: '1'
        }),
        duration: this.activeMeter.createHistogram(`${baseName}.duration`, {
          description: options.description,
          unit: options.unit ?? 'ms'
        }),
        active:
          trackInFlight && this.activeMeter.createUpDownCounter !== undefined
            ? this.activeMeter.createUpDownCounter(`${baseName}.active`, {
                description: options.description,
                unit: '1'
              })
            : undefined
      };
      this.instruments.set(cacheKey, bundle);
    }
    return bundle;
  }
}

/**
 * Class or method decorator binding {@link MeteredInterceptor} around business methods.
 */
export const Metered = bindInterceptor<MeteredInput>(MeteredInterceptor, {});
