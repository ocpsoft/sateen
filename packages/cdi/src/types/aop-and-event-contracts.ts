/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CdiContract } from '../runtime/contract-token';
import type {
  BeanScope,
  ConcreteConstructor,
  Constructable,
  InjectableToken,
  InjectionPoint,
  QualifierInput
} from './injection-contracts';

/**
 * Conditional observer reception policy matching JSR-365 `javax.enterprise.event.Reception`.
 *
 * - `'ALWAYS'` (default): Resolves (or instantiates if not yet created) the target bean when a matching event fires.
 * - `'IF_EXISTS'`: Notifies the observer ONLY if an instance of the declaring bean already exists in the active scope.
 */
export type ObserverReception = 'ALWAYS' | 'IF_EXISTS';

/**
 * Configuration options accepted by `@Observes(options)` and `@ObservesAsync(options)`.
 */
export interface ObserveOptions {
  /**
   * Whether to instantiate the observer bean if cold (`'ALWAYS'`) or notify only warm instances (`'IF_EXISTS'`).
   */
  readonly reception?: ObserverReception;

  /**
   * Optional runtime event token (`CdiContract`, class constructor, or channel string) enabling zero-codegen `CdiBuilder`
   * to wire `@Observes` / `@ObservesAsync` listeners without AST parsing.
   */
  readonly event?: InjectableToken<unknown> | string;
}

/**
 * Meta-annotation configuration accepted by {@link defineStereotype} matching JSR-365 `@Stereotype`.
 */
export interface StereotypeOptions {
  /**
   * Default lifecycle scope applied when the target bean does not declare an explicit scope annotation.
   */
  readonly scope?: BeanScope;

  /**
   * Marks target beans as `@Alternative()` candidates by default.
   */
  readonly alternative?: boolean;

  /**
   * Default `@Priority` value applied when the target bean does not declare `@Priority(...)`.
   */
  readonly priority?: number;

  /**
   * Marks target beans as `@Lazy()` by default.
   */
  readonly lazy?: boolean;

  /**
   * When `true`, assigns a default `@Named` qualifier equal to the decapitalized bean/member name unless overridden by `@Named('...')`.
   */
  readonly named?: boolean;

  /**
   * Class-level `MethodInterceptor` beans automatically bound around business methods of target classes.
   */
  readonly interceptors?: readonly Constructable<MethodInterceptor<never>>[];
}

/**
 * Invocation context passed to {@link MethodInterceptor.intercept} during an intercepted method call,
 * modeled after JSR-365 `InvocationContext`.
 */
export interface InvocationContext<OptionsType = void> {
  /**
   * Name of the target bean class declaring the intercepted method.
   */
  readonly className: string;

  /**
   * Name of the intercepted method being invoked.
   */
  readonly methodName: string;

  /**
   * Target bean instance receiving the invocation.
   */
  readonly target: object;

  /**
   * Mutable argument list forwarded when {@link proceed} is called.
   */
  readonly args: unknown[];

  /**
   * Static interceptor configuration options supplied at the method or class decorator call site.
   */
  readonly options: OptionsType;

  /**
   * Invokes the next interceptor in the chain or the underlying target method implementation.
   */
  proceed(): unknown;
}

/**
 * Invocation context passed to {@link MethodInterceptor.aroundConstruct} during `@AroundConstruct` constructor interception,
 * modeled after Jakarta Interceptors 1.2 `InvocationContext`.
 */
export interface ConstructInvocationContext<OptionsType = void> {
  /**
   * Concrete target bean constructor being instantiated.
   */
  readonly targetConstructor: ConcreteConstructor;

  /**
   * Mutable argument list forwarded to `new targetConstructor(...)` when {@link proceed} is called.
   */
  readonly parameters: unknown[];

  /**
   * Static interceptor configuration options supplied at the class or stereotype decorator call site.
   */
  readonly options: OptionsType;

  /**
   * Shared per-construction state bag propagated across all interceptors in the constructor invocation chain.
   */
  readonly contextData: Record<string, unknown>;

  /**
   * Invokes the next constructor interceptor in the chain or constructs the underlying bean instance.
   */
  proceed(): unknown;
}

/**
 * Behavioral contract for JSR-365 `@AroundInvoke` method interceptors and Jakarta Interceptors 1.2 `@AroundConstruct` constructor interceptors.
 *
 * Interceptors are full DI-managed beans and may constructor-inject any other beans in the container.
 *
 * @example
 * ```ts
 * @Singleton()
 * export class TimingInterceptor implements MethodInterceptor<{ label: string }> {
 *   public constructor(private metrics: MetricsRecorder) {}
 *   public intercept(ctx: InvocationContext<{ label: string }>): unknown {
 *     return ctx.proceed();
 *   }
 * }
 * ```
 */
export interface MethodInterceptor<OptionsType = void> {
  /**
   * Intercepts a business method invocation (`@AroundInvoke`) and returns either its synchronous result or a `Promise`.
   *
   * @param context - Invocation metadata, arguments, options, and `proceed()` continuation.
   */
  intercept?(context: InvocationContext<OptionsType>): unknown;

  /**
   * Intercepts bean construction (`@AroundConstruct`) when bound at the class or stereotype level, allowing inspection/mutation
   * of constructor `parameters` or substitution/wrapping of the constructed instance.
   *
   * @param context - Target constructor, mutable parameters, options, shared `contextData`, and `proceed()` continuation.
   */
  aroundConstruct?(context: ConstructInvocationContext<OptionsType>): unknown;
}

/**
 * Contextual metadata about a fired event delivered to `@Observes()` and `@ObservesAsync()` observer methods
 * declaring an `EventMetadata` parameter, modeled after JSR-365 `javax.enterprise.inject.spi.EventMetadata`.
 */
export interface EventMetadata {
  /**
   * Primary canonical event channel key on which the event was fired (`'OrderPlaced'` or `'OrderPlaced@urgent'`).
   */
  readonly channel: string;

  /**
   * Canonical sorted qualifier tokens active on the firing {@link EventEmitter} (empty when unqualified).
   */
  readonly qualifiers: readonly string[];

  /**
   * Static {@link InjectionPoint} metadata of the {@link EventEmitter} that fired the event, when dispatched through a DI-injected emitter.
   */
  readonly injectionPoint?: InjectionPoint;
}

/**
 * Strongly-typed synchronous and asynchronous event dispatcher modeled after JSR-365 `Event<T>`.
 *
 * Inject `EventEmitter<MyEvent>` (or qualified `EventEmitter<Named<MyEvent, 'qualifier'>>`) into any bean
 * to broadcast events to matching `@Observes()` and `@ObservesAsync()` handler methods, or call {@link select}
 * to narrow payload subtypes and accumulate qualifiers dynamically at runtime.
 */
export interface EventEmitter<PayloadType> {
  /**
   * Synchronously notifies all registered `@Observes()` listeners matching `PayloadType` in `@Priority` order
   * (skipping `@ObservesAsync()`).
   *
   * @param event - Event payload delivered to synchronous observers.
   */
  fire(event: PayloadType): void;

  /**
   * Asynchronously notifies all registered `@ObservesAsync()` listeners matching `PayloadType` in `@Priority` order
   * (skipping synchronous `@Observes()` unless legacy combined dispatch is explicitly enabled on the event bus).
   *
   * Executes every matching `@ObservesAsync()` listener even when one or more reject, throwing a standard `AggregateError`
   * containing all observer failures once settlement completes.
   *
   * @param event - Event payload delivered to asynchronous observers.
   */
  fireAsync(event: PayloadType): Promise<void>;

  /**
   * Returns a narrowed {@link EventEmitter} restricted to `subtype` and any additional qualifiers per JSR-365 §10.2.
   *
   * @typeParam SubPayload - Narrowed event payload subtype assignable to `PayloadType`.
   * @param subtype - Concrete/abstract event subclass constructor or {@link CdiContract} subtype token.
   * @param qualifiers - Optional `@Named` qualifier strings or structured {@link QualifierRecord} objects to accumulate.
   */
  select<SubPayload extends PayloadType>(
    subtype: Constructable<SubPayload> | CdiContract<SubPayload>,
    ...qualifiers: readonly QualifierInput[]
  ): EventEmitter<SubPayload>;

  /**
   * Returns a narrowed {@link EventEmitter} accumulating additional runtime qualifiers per JSR-365 §10.2.
   *
   * @param qualifiers - One or more `@Named` qualifier strings or structured {@link QualifierRecord} objects to accumulate.
   */
  select(...qualifiers: readonly [QualifierInput, ...QualifierInput[]]): EventEmitter<PayloadType>;

  /**
   * Returns a narrowed {@link EventEmitter} applying runtime subtype and/or qualifier filters.
   *
   * @typeParam SubPayload - Narrowed event payload subtype assignable to `PayloadType`.
   * @param qualifiersOrContract - Runtime qualifiers and/or subtype constructor/{@link CdiContract} token.
   */
  select<SubPayload extends PayloadType = PayloadType>(
    ...qualifiersOrContract: readonly (QualifierInput | Constructable<SubPayload> | CdiContract<SubPayload>)[]
  ): EventEmitter<SubPayload>;
}
