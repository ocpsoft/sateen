/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { type ContainerScope, Observes, ObservesAsync, Singleton } from '@sateen/cdi';
import {
  NOOP_OTEL_TRACER,
  OTEL_SPAN_STATUS_CODE,
  type OtelAttributes,
  type OtelSpan,
  type OtelTracer,
  toErrorMessage,
  toRecordableException
} from './contracts';

/**
 * Polymorphic event contract observed by {@link OtelEventSpanObserver} to emit structured OpenTelemetry spans for domain and lifecycle CDI events.
 */
export interface OtelTracedEvent {
  /**
   * Span operation name recorded when this event is observed.
   */
  readonly spanName: string;

  /**
   * Optional low-cardinality attributes attached to the event span.
   */
  readonly spanAttributes?: OtelAttributes;

  /**
   * Optional failure payload marking the event span with `OTEL_SPAN_STATUS_CODE.ERROR`.
   */
  readonly spanError?: unknown;
}

/**
 * Container scope lifecycle transition tracked by {@link CdiLifecycleSpanEvent} and {@link instrumentScopeLifecycle}.
 */
export type CdiLifecycleStage = 'init' | 'dispose';

/**
 * Typed CDI lifecycle event emitted when {@link instrumentScopeLifecycle} is configured with `emitEvents: true`.
 */
export class CdiLifecycleSpanEvent implements OtelTracedEvent {
  /**
   * Span name (`'<prefix>.init'` or `'<prefix>.dispose'`).
   */
  public readonly spanName: string;

  /**
   * Attributes describing the scope and lifecycle transition.
   */
  public readonly spanAttributes?: OtelAttributes;

  /**
   * Optional lifecycle failure payload.
   */
  public readonly spanError?: unknown;

  /**
   * Creates a CDI scope lifecycle telemetry event.
   *
   * @param scopeName - Name of the `ContainerScope` (`'singleton'`, `'request'`, etc.).
   * @param stage - Lifecycle transition (`'init'` or `'dispose'`).
   * @param spanName - Span name associated with the transition.
   * @param spanAttributes - Optional span attributes.
   * @param spanError - Optional error thrown during the lifecycle transition.
   */
  public constructor(
    public readonly scopeName: string,
    public readonly stage: CdiLifecycleStage,
    spanName: string,
    spanAttributes?: OtelAttributes,
    spanError?: unknown
  ) {
    this.spanName = spanName;
    this.spanAttributes = spanAttributes;
    this.spanError = spanError;
  }
}

/**
 * CDI observer bean bridging any fired {@link OtelTracedEvent} into an OpenTelemetry span on the injected {@link OtelTracer}.
 */
@Singleton()
export class OtelEventSpanObserver {
  private readonly activeTracer: OtelTracer;

  /**
   * Creates an event-to-span observer backed by an optional DI-supplied {@link OtelTracer}.
   *
   * @param tracer - Optional OpenTelemetry tracer (defaults to {@link NOOP_OTEL_TRACER}).
   */
  public constructor(tracer?: OtelTracer) {
    this.activeTracer = tracer ?? NOOP_OTEL_TRACER;
  }

  /**
   * Records a completed span whenever a CDI event implementing {@link OtelTracedEvent} is fired synchronously via `fire(...)`.
   */
  @Observes({ event: 'OtelTracedEvent' })
  public onTracedEvent(event: OtelTracedEvent): void {
    const span = this.activeTracer.startSpan(event.spanName, {
      attributes: event.spanAttributes
    });
    if (event.spanError !== undefined) {
      span.recordException(toRecordableException(event.spanError));
      span.setStatus({
        code: OTEL_SPAN_STATUS_CODE.ERROR,
        message: toErrorMessage(event.spanError)
      });
    } else {
      span.setStatus({ code: OTEL_SPAN_STATUS_CODE.OK });
    }
    span.end();
  }

  /**
   * Records a completed span whenever a CDI event implementing {@link OtelTracedEvent} is fired asynchronously via `fireAsync(...)`.
   */
  @ObservesAsync({ event: 'OtelTracedEvent' })
  public onTracedEventAsync(event: OtelTracedEvent): void {
    this.onTracedEvent(event);
  }
}

/**
 * Configuration options for {@link instrumentScopeLifecycle}.
 */
export type ScopeLifecycleInstrumentationOptions = {
  /**
   * OpenTelemetry tracer receiving `'cdi.scope.init'` and `'cdi.scope.dispose'` spans (defaults to {@link NOOP_OTEL_TRACER}).
   */
  readonly tracer?: OtelTracer;

  /**
   * Span name prefix (defaults to `'cdi.scope'`).
   */
  readonly spanPrefix?: string;

  /**
   * Additional static attributes merged onto lifecycle spans alongside `'cdi.scope'` and `'cdi.lifecycle.stage'`.
   */
  readonly attributes?: OtelAttributes;

  /**
   * When `true`, emits a {@link CdiLifecycleSpanEvent} on the scope's CDI event bus after `init()` and before `dispose()` finishes.
   */
  readonly emitEvents?: boolean;
};

async function runPhaseInSpan(
  tracer: OtelTracer,
  spanName: string,
  attributes: OtelAttributes,
  action: () => Promise<void>
): Promise<void> {
  const executeWithSpan = async (span: OtelSpan): Promise<void> => {
    try {
      await action();
      span.setStatus({ code: OTEL_SPAN_STATUS_CODE.OK });
      span.end();
    } catch (failure) {
      span.recordException(toRecordableException(failure));
      span.setStatus({
        code: OTEL_SPAN_STATUS_CODE.ERROR,
        message: toErrorMessage(failure)
      });
      span.end();
      throw failure;
    }
  };

  if (tracer.startActiveSpan !== undefined) {
    await tracer.startActiveSpan(spanName, { attributes }, executeWithSpan);
    return;
  }
  const span = tracer.startSpan(spanName, { attributes });
  await executeWithSpan(span);
}

/**
 * Instruments `scope.init()` and `scope.dispose()` (including `await using` `AsyncDisposable` teardown) with OpenTelemetry spans and optional {@link CdiLifecycleSpanEvent} notifications.
 *
 * @param scope - Target CDI `ContainerScope` to instrument.
 * @param options - Optional tracer, span prefix, attributes, and CDI event emission flag.
 * @returns The instrumented `scope` for fluent chaining.
 */
export function instrumentScopeLifecycle<ExternalsType extends object, OverridesType extends object>(
  scope: ContainerScope<ExternalsType, OverridesType>,
  options: ScopeLifecycleInstrumentationOptions = {}
): ContainerScope<ExternalsType, OverridesType> {
  const tracer = options.tracer ?? NOOP_OTEL_TRACER;
  const prefix = options.spanPrefix ?? 'cdi.scope';
  const emitEvents = options.emitEvents ?? false;
  const originalInit = scope.init.bind(scope);
  const originalDispose = scope.dispose.bind(scope);
  const emitter = emitEvents ? scope.getEventEmitter<CdiLifecycleSpanEvent>(['CdiLifecycleSpanEvent']) : undefined;

  const mutableScope = scope as {
    init: () => Promise<void>;
    dispose: () => Promise<void>;
  };

  mutableScope.init = async (): Promise<void> => {
    const spanName = `${prefix}.init`;
    const spanAttributes: OtelAttributes = {
      'cdi.scope': scope.scopeName,
      'cdi.lifecycle.stage': 'init',
      ...options.attributes
    };
    await runPhaseInSpan(tracer, spanName, spanAttributes, async () => {
      await originalInit();
      if (emitter !== undefined) {
        await emitter.fireAsync(new CdiLifecycleSpanEvent(scope.scopeName, 'init', spanName, spanAttributes));
      }
    });
  };

  mutableScope.dispose = async (): Promise<void> => {
    const spanName = `${prefix}.dispose`;
    const spanAttributes: OtelAttributes = {
      'cdi.scope': scope.scopeName,
      'cdi.lifecycle.stage': 'dispose',
      ...options.attributes
    };
    await runPhaseInSpan(tracer, spanName, spanAttributes, async () => {
      if (emitter !== undefined) {
        await emitter.fireAsync(new CdiLifecycleSpanEvent(scope.scopeName, 'dispose', spanName, spanAttributes));
      }
      await originalDispose();
    });
  };

  return scope;
}
