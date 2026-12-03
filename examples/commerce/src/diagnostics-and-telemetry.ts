/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Dependent,
  Disposes,
  defineStereotype,
  type EventEmitter,
  type InjectionPoint,
  type Instance,
  type InvocationContext,
  inject,
  type MethodInterceptor,
  type Named,
  Named as NamedQualifier,
  Observes,
  ObservesAsync,
  PreDestroy,
  Priority,
  Produces,
  Singleton,
  Specializes,
  Typed,
  Vetoed
} from '@sateen/cdi';
import type { OrderCompletedEvent } from './contracts';

/**
 * Managed telemetry transport produced via `@Produces()` and torn down via `@Disposes()`.
 */
export type TelemetryChannel = {
  /**
   * Remote WebSocket endpoint URL bound to the active merchant account.
   */
  readonly endpoint: string;

  /**
   * Whether the matching `@Disposes()` callback has closed the transport.
   */
  closed: boolean;

  /**
   * Recorded diagnostic and lifecycle frames emitted through the channel.
   */
  readonly messages: string[];
};

/**
 * Caller-contextual logger produced via `@Dependent` `@Produces()` inspecting {@link InjectionPoint}.
 */
export interface ComponentLogger {
  /**
   * Static `[ClassName.memberName]` prefix derived from the caller's {@link InjectionPoint}.
   */
  readonly prefix: string;

  /**
   * Formats a message tagged with {@link prefix}.
   */
  format(message: string): string;
}

/**
 * Options passed to {@link BoundaryTraceInterceptor} by the {@link TracedBoundaryService} stereotype.
 */
export type BoundaryTraceOptions = {
  /**
   * Logical architectural layer label recorded before invocation.
   */
  readonly layer: string;
};

/**
 * Behavioral contract for shipping carriers resolved dynamically via `Instance<FulfillmentChannel>`.
 */
export interface FulfillmentChannel {
  /**
   * Carrier service code.
   */
  readonly carrier: string;

  /**
   * Dispatches `orderId` and returns a tracking confirmation token.
   */
  dispatch(orderId: string): string;
}

/**
 * Narrowed read-only summary contract exposed via `@Typed<FulfillmentSummary>()`.
 */
export interface FulfillmentSummary {
  /**
   * Summarizes the active fulfillment capabilities.
   */
  describeCapabilities(): string;
}

/**
 * In-memory trace sink populated by {@link BoundaryTraceInterceptor}.
 */
@Singleton()
export class BoundaryTraceStore {
  public readonly traces: string[] = [];

  public record(trace: string): void {
    this.traces.push(trace);
  }
}

/**
 * Class-level interceptor applied automatically via the {@link TracedBoundaryService} stereotype.
 */
@Singleton()
export class BoundaryTraceInterceptor implements MethodInterceptor<BoundaryTraceOptions | undefined> {
  public constructor(private readonly store: BoundaryTraceStore) {}

  public intercept(context: InvocationContext<BoundaryTraceOptions | undefined>): unknown {
    const layer = context.options?.layer ?? 'boundary';
    this.store.record(`${layer}:${context.className}.${context.methodName}`);
    return context.proceed();
  }
}

/**
 * Reusable architectural stereotype combining `@Singleton()` scope with class-level {@link BoundaryTraceInterceptor}.
 */
export const TracedBoundaryService = defineStereotype({
  scope: 'singleton',
  interceptors: [BoundaryTraceInterceptor]
});

/**
 * Producer and disposer host managing {@link TelemetryChannel} lifecycle and contextual {@link ComponentLogger} creation.
 */
@Singleton()
export class TelemetryChannelFactory {
  /**
   * Opens a singleton {@link TelemetryChannel} configured with the external `merchantCode`.
   */
  @Produces()
  @Singleton()
  public openChannel(merchantCode: Named<string, 'merchantCode'>): TelemetryChannel {
    return {
      endpoint: `wss://telemetry.internal/${merchantCode}`,
      closed: false,
      messages: []
    };
  }

  /**
   * Closes the produced {@link TelemetryChannel} when the owning container scope disposes.
   */
  @Disposes()
  public closeChannel(channel: TelemetryChannel): void {
    channel.closed = true;
    channel.messages.push('channel.closed');
  }

  /**
   * Produces a fresh `@Dependent` {@link ComponentLogger} tailored to the caller's {@link InjectionPoint}.
   */
  @Produces()
  public createComponentLogger(point: InjectionPoint): ComponentLogger {
    const prefix = `[${point.beanClassName}.${point.memberName}]`;
    return {
      prefix,
      format: (message: string) => `${prefix} ${message}`
    };
  }
}

/**
 * Vetoed abstract template base class excluded from standalone bean discovery via `@Vetoed()`.
 */
@Vetoed()
export abstract class AbstractFulfillmentGateway {
  protected formatTracking(carrier: string, orderId: string): string {
    return `${carrier}:${orderId}`;
  }
}

/**
 * Domestic ground shipping carrier qualified with `@Named('domestic')`.
 */
@Singleton()
@Priority(10)
@NamedQualifier('domestic')
export class StandardDomesticCarrier extends AbstractFulfillmentGateway implements FulfillmentChannel {
  public readonly carrier: string = 'DOMESTIC-GROUND';

  public dispatch(orderId: string): string {
    return this.formatTracking(this.carrier, orderId);
  }
}

/**
 * Default express air shipping carrier qualified with `@Named('express')`.
 */
@Singleton()
@Priority(50)
@NamedQualifier('express')
export class ExpressAirCarrier extends AbstractFulfillmentGateway implements FulfillmentChannel {
  public readonly carrier: string = 'EXPRESS-STANDARD';

  public dispatch(orderId: string): string {
    return this.formatTracking(this.carrier, orderId);
  }
}

/**
 * Specialized express carrier superseding {@link ExpressAirCarrier} and inheriting its `'express'` qualifier.
 */
@Specializes()
@Priority(100)
export class PriorityExpressAirCarrier extends ExpressAirCarrier {
  public override readonly carrier: string = 'EXPRESS-PRIORITY';
}

/**
 * `@Dependent` preview label destroyed eagerly on demand via `Instance<EphemeralShippingLabel>.destroy(...)`.
 */
@Dependent()
export class EphemeralShippingLabel {
  public static readonly releasedIds: number[] = [];
  private static sequence = 0;

  public readonly labelId = ++EphemeralShippingLabel.sequence;

  @PreDestroy()
  public release(): void {
    EphemeralShippingLabel.releasedIds.push(this.labelId);
  }
}

/**
 * Observers reacting to qualified `'urgent'` {@link OrderCompletedEvent} publications.
 */
@Singleton()
export class HighValueSettlementObserver {
  public readonly urgentLog: string[] = [];

  /**
   * Conditional synchronous observer notified only if {@link HighValueSettlementObserver} is already instantiated in scope.
   */
  @Observes({ reception: 'IF_EXISTS' })
  @Priority(100)
  public onWarmUrgentSync(event: Named<OrderCompletedEvent, 'urgent'>): void {
    this.urgentLog.push(`sync-warm:${event.orderId}`);
  }

  /**
   * Asynchronous observer notified exclusively via `fireAsync(...)` with an extra DI-injected {@link TelemetryChannel}.
   */
  @ObservesAsync()
  @Priority(50)
  public async onUrgentSettlementAsync(
    event: Named<OrderCompletedEvent, 'urgent'>,
    channel: TelemetryChannel
  ): Promise<void> {
    await Promise.resolve();
    this.urgentLog.push(`async:${event.orderId}:${event.totalCents}`);
    channel.messages.push(`urgent-settled:${event.orderId}`);
  }
}

/**
 * Stereotype-managed fulfillment coordinator demonstrating `Instance<T>`, `InjectionPoint`, `@Typed`, and qualified async events.
 */
@TracedBoundaryService()
@Typed<FulfillmentCoordinator | FulfillmentSummary>()
export class FulfillmentCoordinator implements FulfillmentSummary {
  private readonly carriers: Instance<FulfillmentChannel> = inject();
  private readonly labelFactory: Instance<EphemeralShippingLabel> = inject();
  private readonly logger: ComponentLogger = inject();
  private readonly channel: TelemetryChannel = inject();
  private readonly urgentEvents: EventEmitter<Named<OrderCompletedEvent, 'urgent'>> = inject();

  public get telemetryChannel(): TelemetryChannel {
    return this.channel;
  }

  public get loggerPrefix(): string {
    return this.logger.prefix;
  }

  public describeCapabilities(): string {
    return this.logger.format(`carriers=${this.availableCarriers().join(',')}`);
  }

  public availableCarriers(): readonly string[] {
    return this.carriers.toArray().map(carrier => carrier.carrier);
  }

  public dispatchOrder(orderId: string, qualifier: string): string {
    return this.carriers.select(qualifier).get().dispatch(orderId);
  }

  public async printAndRecyclePreviewLabel(_orderId: string): Promise<number> {
    const preview = this.labelFactory.get();
    const id = preview.labelId;
    await this.labelFactory.destroy(preview);
    return id;
  }

  public async notifyUrgentSettlement(orderId: string, totalCents: number): Promise<void> {
    const payload = { orderId, totalCents };
    this.urgentEvents.fire(payload);
    await this.urgentEvents.fireAsync(payload);
  }
}
