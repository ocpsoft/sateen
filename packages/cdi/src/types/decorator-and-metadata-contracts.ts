/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MethodInterceptor, ObserverReception } from './aop-and-event-contracts';
import type { BeanScope, Constructable, MapKeyValue, QualifierSpecShape } from './injection-contracts';
import type { StartupMetadataRecord } from './startup-contracts';

/**
 * Configuration options accepted by `defineQualifier<Spec>(options)` for default attribute values
 * and JSR-365 §5.2.5 `@Nonbinding` attribute keys.
 *
 * @typeParam Spec - Complete structured qualifier attribute shape.
 */
export type DefineQualifierOptions<Spec extends QualifierSpecShape<Spec>> = {
  /**
   * Default attribute values merged underneath call-site attributes.
   */
  readonly defaults?: Partial<Spec>;

  /**
   * Attribute keys stripped during candidate matching while preserved on `InjectionPoint.qualifierAttributes`.
   */
  readonly nonbinding?: readonly (keyof Spec & string)[];
};

/**
 * Dual-mode class decorator callable under both standard TC39 Stage 3 decorators (`experimentalDecorators: false`)
 * and legacy TypeScript `experimentalDecorators: true` (such as Angular projects).
 */
export type UniversalClassDecorator = <TargetType extends Constructable>(
  value: TargetType,
  context?: ClassDecoratorContext<TargetType>
) => void;

/**
 * Dual-mode bean-target decorator usable on classes, `@Produces()` methods, `@Produces()` getters, and `@Produces()` fields
 * under both TC39 Stage 3 decorators and legacy `experimentalDecorators: true`.
 */
export interface UniversalBeanDecorator {
  /**
   * TC39 Stage 3 and legacy class decorator signature.
   *
   * @typeParam TargetType - Class constructor receiving the decorator.
   */
  <TargetType extends Constructable>(value: TargetType, context?: ClassDecoratorContext<TargetType>): void;

  /**
   * TC39 Stage 3 method decorator signature (for `@Produces()` methods).
   *
   * @typeParam ThisType - Enclosing host class instance type.
   * @typeParam ValueType - Producer method function type.
   */
  <ThisType, ValueType extends (...args: never[]) => unknown>(
    value: ValueType,
    context: ClassMethodDecoratorContext<ThisType>
  ): void;

  /**
   * TC39 Stage 3 getter decorator signature (for `@Produces()` getters).
   *
   * @typeParam ThisType - Enclosing host class instance type.
   * @typeParam ValueType - Produced getter return value type.
   */
  <ThisType, ValueType>(value: () => ValueType, context: ClassGetterDecoratorContext<ThisType, ValueType>): void;

  /**
   * TC39 Stage 3 field decorator signature (for `@Produces()` fields).
   *
   * @typeParam ThisType - Enclosing host class instance type.
   * @typeParam ValueType - Produced field value type.
   */
  <ThisType, ValueType>(value: undefined, context: ClassFieldDecoratorContext<ThisType, ValueType>): void;

  /**
   * Legacy `experimentalDecorators: true` method, getter, or property decorator signature.
   *
   * @typeParam TargetType - Class prototype or constructor object receiving the decorator.
   * @typeParam ValueType - Decorated member value type.
   */
  <TargetType extends object, ValueType = unknown>(
    target: TargetType,
    propertyKey: string | symbol,
    descriptor?: TypedPropertyDescriptor<ValueType>
  ): void;
}

/**
 * Dual-mode `@Lazy()` decorator usable on bean classes, `@Produces()` members, `@Inject()` fields, and
 * legacy constructor/method parameters under both TC39 Stage 3 decorators and legacy `experimentalDecorators: true`.
 */
export interface UniversalLazyDecorator extends UniversalBeanDecorator {
  /**
   * Legacy `experimentalDecorators: true` constructor or method parameter decorator signature.
   *
   * @param target - Class constructor (for constructor parameters) or prototype (for method parameters).
   * @param propertyKey - Member name (`undefined` for constructor parameters).
   * @param parameterIndex - Zero-based parameter index.
   */
  (target: object, propertyKey: string | symbol | undefined, parameterIndex: number): void;
}

/**
 * Dual-mode decorator usable on `@Produces()` methods, getters, and fields under both TC39 Stage 3 and legacy decorators.
 */
export interface UniversalProducesDecorator {
  /**
   * TC39 Stage 3 method decorator signature.
   *
   * @typeParam ThisType - Enclosing host class instance type.
   * @typeParam ValueType - Producer method function type.
   */
  <ThisType, ValueType extends (...args: never[]) => unknown>(
    value: ValueType,
    context: ClassMethodDecoratorContext<ThisType>
  ): void;

  /**
   * TC39 Stage 3 getter decorator signature.
   *
   * @typeParam ThisType - Enclosing host class instance type.
   * @typeParam ValueType - Produced getter return value type.
   */
  <ThisType, ValueType>(value: () => ValueType, context: ClassGetterDecoratorContext<ThisType, ValueType>): void;

  /**
   * TC39 Stage 3 field decorator signature.
   *
   * @typeParam ThisType - Enclosing host class instance type.
   * @typeParam ValueType - Produced field value type.
   */
  <ThisType, ValueType>(value: undefined, context: ClassFieldDecoratorContext<ThisType, ValueType>): void;

  /**
   * Legacy `experimentalDecorators: true` method, getter, or property decorator signature.
   *
   * @typeParam TargetType - Class prototype or constructor object receiving the decorator.
   * @typeParam ValueType - Decorated member value type.
   */
  <TargetType extends object, ValueType = unknown>(
    target: TargetType,
    propertyKey: string | symbol,
    descriptor?: TypedPropertyDescriptor<ValueType>
  ): void;
}

/**
 * Dual-mode method decorator callable under both standard TC39 Stage 3 decorators (`experimentalDecorators: false`)
 * and legacy TypeScript `experimentalDecorators: true`.
 *
 * @typeParam MethodType - Upper-bound function signature constrained by the decorator.
 */
export interface UniversalMethodDecorator<MethodType = (...args: never[]) => unknown> {
  /**
   * Standard TC39 Stage 3 method decorator signature.
   */
  <ThisType, ValueType extends MethodType>(value: ValueType, context: ClassMethodDecoratorContext<ThisType>): void;

  /**
   * Legacy TypeScript `experimentalDecorators: true` method decorator signature.
   */
  <TargetType extends object, ValueType extends MethodType>(
    target: TargetType,
    propertyKey: string | symbol,
    descriptor: TypedPropertyDescriptor<ValueType>
  ): void;
}

/**
 * Dual-mode interceptor decorator usable on both bean classes (wrapping all public business methods)
 * and individual methods under both TC39 Stage 3 and legacy `experimentalDecorators: true`.
 *
 * @typeParam MethodType - Upper-bound function signature constrained by the decorator.
 */
export interface UniversalInterceptorDecorator<MethodType = (...args: never[]) => unknown>
  extends UniversalMethodDecorator<MethodType> {
  /**
   * TC39 Stage 3 and legacy class decorator signature.
   */
  <TargetType extends Constructable>(value: TargetType, context?: ClassDecoratorContext<TargetType>): void;

  /**
   * TC39 Stage 3 class field signature (captured so arrow-function field usages report a deterministic `INVALID_INTERCEPTOR_TARGET` diagnostic).
   */
  <ThisType, ValueType extends MethodType>(
    value: undefined,
    context: ClassFieldDecoratorContext<ThisType, ValueType>
  ): void;

  /**
   * Legacy property decorator signature (captured so arrow-function field usages report a deterministic `INVALID_INTERCEPTOR_TARGET` diagnostic).
   */
  (target: object, propertyKey: string | symbol): void;
}

/**
 * Dual-mode class field / property decorator callable under both standard TC39 Stage 3 decorators (`experimentalDecorators: false`)
 * and legacy TypeScript `experimentalDecorators: true`.
 */
export interface UniversalFieldDecorator {
  /**
   * Standard TC39 Stage 3 class field decorator signature.
   */
  <ThisType, ValueType>(value: undefined, context: ClassFieldDecoratorContext<ThisType, ValueType>): void;

  /**
   * Legacy TypeScript `experimentalDecorators: true` property decorator signature.
   */
  (target: object, propertyKey: string | symbol): void;
}

/**
 * Metadata recorded for a class-level interceptor binding attached to a bean class or stereotype.
 */
export interface ClassInterceptorMetadata {
  /**
   * Interceptor bean constructor bound at the class level.
   */
  readonly interceptor: Constructable<MethodInterceptor<never>>;

  /**
   * Optional configuration payload passed at decoration time.
   */
  readonly options: unknown;
}

/**
 * Metadata recorded for a single method interceptor binding attached to a bean method.
 */
export interface MethodInterceptorMetadata {
  /**
   * Name of the intercepted method on the bean class.
   */
  readonly methodName: string;

  /**
   * Interceptor bean constructor bound to this method.
   */
  readonly interceptor: Constructable<MethodInterceptor<never>>;

  /**
   * Optional configuration payload passed at decoration time.
   */
  readonly options: unknown;
}

/**
 * Options passed to `defineScope(scopeName, options)`, `@RequestScoped(options)`, or `@SessionScoped(options)` when declaring or applying a contextual scope.
 */
export interface ScopeOptions {
  /**
   * When `true`, marks the scope as a JSR-365 normal scope with ambient client proxies so `@Singleton()` and wider-scoped
   * beans can inject beans in this scope directly without `Provider<T>`, forwarding member access and `instanceof` to the active scope.
   */
  readonly proxy?: boolean;

  /**
   * Optional broader parent scope name in the contextual scope hierarchy (for example `'session'` for `'route'`, or `'route'` for `'component'`).
   *
   * Used by `CaptiveScopeValidationPass` to reject broader ancestor scopes directly injecting narrower descendant beans or `CdiScopeExternals` without `Provider<T>` or `{ proxy: true }`.
   */
  readonly parent?: string;
}

/**
 * Runtime metadata recorded for a `@Produces()` method, getter, or field on a host bean class.
 */
export interface ProducerMemberRuntimeMetadata {
  /**
   * Declared method, getter, or field name on the host class.
   */
  readonly memberName: string;

  /**
   * Configured scope override on the producer member, if any (defaults to `'dependent'` in graph resolution).
   */
  readonly scope?: BeanScope;

  /**
   * Whether the configured custom scope was created with `{ proxy: true }`.
   */
  readonly scopeProxy?: boolean;

  /**
   * Optional parent scope identifier configured on the producer member's scope.
   */
  readonly scopeParent?: string;

  /**
   * Optional primary `@Named` or canonical structured `@Qualifier` string attached to the producer member.
   */
  readonly qualifier?: string;

  /**
   * Canonical sorted qualifier set declared on the producer member when multiple qualifiers are stacked.
   */
  readonly qualifiers?: readonly string[];

  /**
   * Whether `@Default()` was explicitly applied to the producer member.
   */
  readonly explicitDefault?: boolean;

  /**
   * Optional `@Nonbinding` qualifier attribute keys declared on the producer member.
   */
  readonly nonbindingKeys?: readonly string[];

  /**
   * Optional `@MapKey` primitive key literal attached to the producer member for `ReadonlyMap<K, V>` multi-bindings.
   */
  readonly mapKey?: MapKeyValue;

  /**
   * Optional `@Profile(...)` environment activation rules attached to the producer member.
   */
  readonly profiles?: readonly string[];

  /**
   * Whether `@Primary()` was applied to the producer member.
   */
  readonly primary: boolean;

  /**
   * Whether `@Alternative()` was applied to the producer member.
   */
  readonly alternative: boolean;

  /**
   * Ordering priority set via `@Priority(value)` on the producer member.
   */
  readonly priority: number;

  /**
   * Whether `@Lazy()` was applied to the producer member.
   */
  readonly lazy: boolean;

  /**
   * Runtime constructor references passed to `@Typed(...)` on the producer member, if any.
   */
  readonly typed?: readonly Constructable[];

  /**
   * Optional `@Startup(...)` or `defineStartup(...)` activation metadata attached to the producer member.
   */
  readonly startup?: StartupMetadataRecord;
}

/**
 * Runtime metadata recorded for an `@Observes({ event })` or `@ObservesAsync({ event })` listener method on a bean class.
 */
export type ObserverRuntimeMetadata = {
  /**
   * Name of the observer handler method on the bean class.
   */
  readonly methodName: string;

  /**
   * Whether the handler was decorated with `@ObservesAsync()` (`true`) or `@Observes()` (`false`).
   */
  readonly asyncOnly: boolean;

  /**
   * Conditional reception policy (`'ALWAYS'` by default, or `'IF_EXISTS'`).
   */
  readonly reception: ObserverReception;

  /**
   * Canonical runtime event channel resolved from `ObserveOptions.event`.
   */
  readonly channel: string;
};

/**
 * Runtime metadata recorded by `@sateen/cdi` decorators on a bean class.
 */
export interface BeanRuntimeMetadata {
  /**
   * Configured lifecycle scope (`'singleton'`, `'dependent'`, or custom scope name).
   */
  readonly scope?: BeanScope;

  /**
   * Whether the configured custom scope was created with `{ proxy: true }`.
   */
  readonly scopeProxy?: boolean;

  /**
   * Optional parent scope identifier configured via `ScopeOptions.parent`.
   */
  readonly scopeParent?: string;

  /**
   * Whether the class is marked with `@AssistedFactory()` to synthesize an assisted-injection factory binding.
   */
  readonly assistedFactory?: boolean;

  /**
   * Entrypoint slice names attached via `@ContainerRoot(name?)` on this class.
   */
  readonly containerRoots?: readonly string[];

  /**
   * Optional primary `@Named` or canonical structured `@Qualifier` string attached to the class.
   */
  readonly qualifier?: string;

  /**
   * Canonical sorted qualifier set declared on the class when multiple qualifiers are stacked.
   */
  readonly qualifiers?: readonly string[];

  /**
   * Whether `@Default()` was explicitly applied to the class.
   */
  readonly explicitDefault?: boolean;

  /**
   * Optional `@Nonbinding` qualifier attribute keys declared on the class.
   */
  readonly nonbindingKeys?: readonly string[];

  /**
   * Optional `@MapKey` primitive key literal attached to the class for `ReadonlyMap<K, V>` multi-bindings.
   */
  readonly mapKey?: MapKeyValue;

  /**
   * Optional `@Profile(...)` environment activation rules attached to the class.
   */
  readonly profiles?: readonly string[];

  /**
   * Whether the bean is marked with `@Primary()`.
   */
  readonly primary: boolean;

  /**
   * Whether the bean is marked with `@Alternative()`.
   */
  readonly alternative: boolean;

  /**
   * Ordering priority set via `@Priority(value)` (defaults to `0`).
   */
  readonly priority: number;

  /**
   * Whether the class is a JSR-365 `@Decorator()` structural wrapper.
   */
  readonly decorator: boolean;

  /**
   * Whether the class is marked `@Lazy()` (forbidding synchronous injection without `AsyncProvider<T>`).
   */
  readonly lazy: boolean;

  /**
   * Whether the class is excluded from bean discovery via `@Vetoed()`.
   */
  readonly vetoed: boolean;

  /**
   * Whether the class replaces its direct superclass via `@Specializes()`.
   */
  readonly specializes: boolean;

  /**
   * Runtime constructor references passed to `@Typed(...)` on the class (`undefined` when unrestricted).
   */
  readonly typed?: readonly Constructable[];

  /**
   * Property names annotated with `@Inject()`.
   */
  readonly injectedProperties: readonly string[];

  /**
   * Initializer method names annotated with `@Inject()` (`undefined` when none are declared).
   */
  readonly injectedMethods?: readonly string[];

  /**
   * Method names annotated with `@PostConstruct()`.
   */
  readonly postConstructMethods: readonly string[];

  /**
   * Method names annotated with `@PreDestroy()`.
   */
  readonly preDestroyMethods: readonly string[];

  /**
   * Method names annotated with `@Observes()`.
   */
  readonly observerMethods: readonly string[];

  /**
   * Method names annotated with `@ObservesAsync()`.
   */
  readonly asyncObserverMethods: readonly string[];

  /**
   * Explicit runtime event-channel observer bindings declared via `@Observes({ event })` or `@ObservesAsync({ event })`.
   */
  readonly observerBindings?: readonly ObserverRuntimeMetadata[];

  /**
   * `@Produces()` methods, getters, and fields declared on this class.
   */
  readonly producerMembers: readonly ProducerMemberRuntimeMetadata[];

  /**
   * `@Disposes()` method names declared on this class.
   */
  readonly disposerMethods: readonly string[];

  /**
   * Class-level interceptor bindings (including stereotype interceptors) in execution order.
   */
  readonly classInterceptors: readonly ClassInterceptorMetadata[];

  /**
   * Method-level interceptor bindings in declaration order.
   */
  readonly interceptors: readonly MethodInterceptorMetadata[];

  /**
   * Optional `@Startup(...)` or `defineStartup(...)` activation metadata attached to this bean class.
   */
  readonly startup?: StartupMetadataRecord;
}
