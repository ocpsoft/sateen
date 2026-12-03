/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CdiContract } from '../runtime/contract-token';

/**
 * Built-in bean lifecycle scopes defined by `@sateen/cdi`, plus extensible user-defined custom scope names.
 *
 * - `'singleton'`: One shared instance per root {@link ContainerScope} (`@Singleton()` and `@ApplicationScoped()`).
 * - `'dependent'`: Pseudo-scope creating one dedicated instance per injection point, tied to the owning bean's lifecycle (`@Dependent()`, default unannotated concrete classes, and default `@Produces()` members).
 * - Custom `string`: User-defined contextual scope created via {@link defineScope} or `@Scoped(name)` (for example `'request'`, `'job'`, or `'tenant'`).
 */
export type BeanScope = 'singleton' | 'dependent' | (string & {});

/**
 * Controls how unannotated concrete classes participate in bean discovery during graph resolution.
 *
 * - `'smart'` (default): Annotated classes satisfy both concrete and interface bindings; unannotated concrete classes are auto-wired on demand when injected directly by class type.
 * - `'all'`: JSR-365 `bean-discovery-mode="all"` — unannotated concrete classes also satisfy `implements` interface bindings and multi-bindings.
 * - `'annotated'`: Strict JSR-365 `bean-discovery-mode="annotated"` — only explicitly annotated classes are eligible for injection.
 * - `'none'`: JSR-365 `bean-discovery-mode="none"` — disables automatic class scanning so only explicit SPI / service provider bindings participate.
 */
export type DiscoveryMode = 'smart' | 'all' | 'annotated' | 'none';

/**
 * Primitive literal key types supported by `@MapKey(...)` and `ReadonlyMap<KeyType, ValueType>` multi-bindings.
 */
export type MapKeyValue = string | number | boolean;

/**
 * Primitive attribute value types supported inside structured {@link QualifierRecord} annotations.
 */
export type QualifierValue = string | number | boolean;

/**
 * Immutable multi-attribute structured qualifier specification (`{ readonly region: 'eu'; readonly tier: 1 }`).
 */
export type QualifierRecord = Readonly<Record<string, QualifierValue>>;

/**
 * Union of string `@Named` qualifiers and structured multi-attribute {@link QualifierRecord} objects.
 */
export type QualifierInput = string | QualifierRecord;

/**
 * Single {@link QualifierInput} or array of stacked {@link QualifierInput} qualifiers accepted by programmatic lookup APIs.
 */
export type QualifierFilter = QualifierInput | readonly QualifierInput[];

/**
 * Homomorphic constraint verifying that every attribute declared on a structured qualifier `type` or `interface`
 * resolves to a primitive {@link QualifierValue} (or optional `QualifierValue | undefined` for `@Nonbinding` attributes).
 *
 * @typeParam Spec - Structured qualifier `type` or `interface` shape.
 */
export type QualifierSpecShape<Spec extends object> = {
  readonly [Key in keyof Spec]: QualifierValue | undefined;
};

/**
 * Type-level qualifier specification accepted as the second type argument of {@link Qualified}:
 * either a single structured qualifier `type` / `interface` (including intersections)
 * or a tuple of `@Named` string literals and structured qualifier records.
 */
export type QualifierTypeSpec = object | readonly (object | string)[];

/**
 * Default scope assigned to auto-discovered unannotated concrete classes.
 */
export type UnannotatedScope = 'dependent' | 'singleton';

/**
 * Erased compile-time marker identifying constructor parameters supplied dynamically by an `@AssistedFactory()` caller
 * rather than resolved from the CDI container.
 *
 * At runtime and to TypeScript's structural type-checker, `Assisted<ParamType>` resolves directly to `ParamType`,
 * preserving standalone `new Bean(...)` instantiation in unit tests.
 *
 * @example
 * ```ts
 * export class PaymentOrder {
 *   public constructor(
 *     private readonly gateway: PaymentGateway,
 *     public readonly transactionId: Assisted<string>
 *   ) {}
 * }
 * ```
 */
export type Assisted<ParamType> = ParamType;

/**
 * Erased compile-time qualifier brand matching JSR-365 `@Named` semantics without runtime parameter decorators.
 *
 * At runtime and to TypeScript's structural type-checker, `Named<BeanType, Name>` resolves directly to `BeanType`,
 * allowing plain instances to be passed in unit tests while preserving the qualifier literal `Name` in the AST for codegen.
 *
 * @example
 * ```ts
 * @Singleton()
 * export class OrderService {
 *   public constructor(private cache: Named<CacheStore, 'redis'>) {}
 * }
 * ```
 */
export type Named<BeanType, _Name extends string> = BeanType;

/**
 * Erased compile-time multi-attribute or stacked multi-qualifier brand paired with `@Qualifier({ ... })`, `@Named(...)`, and `defineQualifier<Spec>()`.
 *
 * Supports single structured attribute records, intersections (`EuRegion & FastLane`), nested brands (`Qualified<Named<T, 'checkout'>, { region: 'eu' }>`),
 * and qualifier tuples (`Qualified<T, ['checkout', { region: 'eu' }, { speed: 'fast' }]>`), matching any candidate whose qualifier set is a superset of the requested qualifiers.
 *
 * @example
 * ```ts
 * @Singleton()
 * export class OrderRouter {
 *   public constructor(
 *     private euGateway: Qualified<PaymentGateway, { readonly region: 'eu'; readonly tier: 1 }>
 *   ) {}
 * }
 * ```
 */
export type Qualified<BeanType, _Spec extends QualifierTypeSpec = QualifierRecord> = BeanType;

/**
 * Erased compile-time JSR-365 `@Any` built-in qualifier brand matching all active beans of `BeanType` regardless of custom qualifiers.
 *
 * Use inside `Instance<Any<PaymentGateway>>` or `readonly Any<PaymentGateway>[]` to collect both `@Default` and custom `@Qualifier` beans.
 */
export type Any<BeanType> = BeanType;

/**
 * Erased compile-time JSR-365 `@Default` built-in qualifier brand explicitly selecting `@Default`-carrying beans of `BeanType`.
 */
export type Default<BeanType> = BeanType;

/**
 * Erased lazy and multi-instance provider function matching JSR-330 `Provider<T>` and JSR-365 `Instance<T>.get()`.
 *
 * Wrapping a dependency in `Provider<BeanType>` defers instantiation until invoked, safely breaks circular dependencies,
 * and allows `@Singleton` beans to resolve contextual custom-scoped beans from an active scope when provided via a scope-aware factory.
 *
 * @example
 * ```ts
 * @Singleton()
 * export class ReportService {
 *   public constructor(private engine: Provider<HeavySimulationEngine>) {}
 * }
 * ```
 */
export type Provider<BeanType> = () => BeanType;

/**
 * Erased compile-time lazy client proxy brand requesting deferred instantiation and automatic code-splitting
 * for a 100%-async contract without wrapping call sites in `AsyncProvider<T>`.
 *
 * At runtime and to TypeScript's structural type-checker, `Lazy<TargetType>` resolves directly to `TargetType`
 * with zero runtime bytes, enabling direct `await this.service.execute()` invocations while the container
 * injects a lazy proxy that loads the target bean on first method call.
 *
 * @typeParam TargetType - Injected 100%-async contract interface or class type.
 *
 * @example
 * ```ts
 * @Singleton()
 * export class ReportController {
 *   public constructor(private readonly pdfExporter: Lazy<PdfExporter>) {}
 *
 *   public exportPdf(docId: string): Promise<Uint8Array> {
 *     return this.pdfExporter.exportPdf(docId);
 *   }
 * }
 * ```
 */
export type Lazy<TargetType> = TargetType;

/**
 * Erased asynchronous lazy provider function (`() => Promise<BeanType>`) enabling on-demand instantiation
 * and automatic bundler code-splitting (`import()`) into separate async chunks.
 *
 * @example
 * ```ts
 * @Singleton()
 * export class ReportController {
 *   public constructor(private pdfRenderer: AsyncProvider<PdfRenderer>) {}
 *
 *   public async exportPdf(): Promise<Uint8Array> {
 *     const renderer = await this.pdfRenderer();
 *     return renderer.render();
 *   }
 * }
 * ```
 */
export type AsyncProvider<BeanType> = () => Promise<BeanType>;

/**
 * Options passed to {@link inject} when declaring constructor-less field dependencies.
 */
export interface InjectOptions {
  /**
   * When `true`, resolves to `undefined` instead of failing graph validation when no matching binding exists.
   */
  readonly optional?: boolean;

  /**
   * Optional `@Named` qualifier string, structured {@link QualifierRecord}, or array of stacked qualifiers narrowing the target binding.
   */
  readonly qualifier?: QualifierFilter;
}

/**
 * Programmatic dynamic lookup, iteration, subtype/qualifier narrowing, asynchronous `@Lazy()` resolution,
 * and `@Dependent` lifecycle handle modeled after JSR-365 `javax.enterprise.inject.Instance<T>`.
 *
 * Inject `Instance<BeanType>` when zero, one, or multiple implementations may exist, when selecting
 * subtypes or `@Named` implementations dynamically at runtime, when loading `@Lazy()` candidates on demand
 * via {@link getAsync}, or when explicitly destroying `@Dependent` instances before scope teardown.
 */
export interface Instance<BeanType> extends Iterable<BeanType>, AsyncIterable<BeanType> {
  /**
   * Resolves and returns the unambiguous matching synchronous bean instance, or throws `CdiDeploymentError`
   * (`'MISSING_BINDING'` when unsatisfied, `'AMBIGUOUS_BINDING'` when multiple candidates are tied,
   * or `'EAGER_DEPENDENCY_ON_LAZY_BEAN'` when the selected candidate is `@Lazy()` or asynchronous).
   */
  get(): BeanType;

  /**
   * Asynchronously resolves and returns the unambiguous matching bean instance (supporting `@Lazy()` code-split chunks,
   * `async @Produces()` factories, and `async @PostConstruct()` hooks), or rejects with `CdiDeploymentError`
   * (`'MISSING_BINDING'` when unsatisfied, `'AMBIGUOUS_BINDING'` when multiple candidates are tied).
   */
  getAsync(): Promise<BeanType>;

  /**
   * Returns `true` when zero active beans match the required type and qualifier.
   */
  isUnsatisfied(): boolean;

  /**
   * Returns `true` when more than one highest-precedence candidate matches without disambiguation.
   */
  isAmbiguous(): boolean;

  /**
   * Returns `true` when {@link get} or {@link getAsync} can resolve a single unambiguous candidate.
   */
  isResolvable(): boolean;

  /**
   * Returns a narrowed {@link Instance} view restricted to candidates assignable to `subtype` and carrying any additional `qualifiers`
   * (accumulating across chained `.select(...)` calls per JSR-365 §5.6).
   *
   * @typeParam SubBeanType - Narrowed bean subtype assignable to `BeanType`.
   * @param subtype - Concrete/abstract subclass constructor or {@link CdiContract} subtype token.
   * @param qualifiers - Optional `@Named` qualifier strings or structured {@link QualifierRecord} objects to filter by.
   */
  select<SubBeanType extends BeanType>(
    subtype: Constructable<SubBeanType> | CdiContract<SubBeanType>,
    ...qualifiers: readonly QualifierInput[]
  ): Instance<SubBeanType>;

  /**
   * Returns a narrowed {@link Instance} view restricted to candidates carrying all requested qualifiers
   * (accumulating across chained `.select(...)` calls).
   *
   * @param qualifiers - One or more `@Named` qualifier strings or structured {@link QualifierRecord} objects to filter by.
   */
  select(...qualifiers: readonly [QualifierInput, ...QualifierInput[]]): Instance<BeanType>;

  /**
   * Resolves and returns all matching synchronous active bean instances sorted by descending `@Priority`,
   * or throws `CdiDeploymentError` (`'EAGER_DEPENDENCY_ON_LAZY_BEAN'`) if any matching candidate is `@Lazy()` or asynchronous.
   */
  toArray(): readonly BeanType[];

  /**
   * Asynchronously resolves and returns all matching active bean instances (including `@Lazy()` and async `@Produces()` beans)
   * sorted by descending `@Priority`.
   */
  toArrayAsync(): Promise<readonly BeanType[]>;

  /**
   * Immediately executes and removes any `@PreDestroy` or `@Disposes` callbacks registered for a
   * `@Dependent` bean instance (and its transitive `@Dependent` dependencies) created by this scope.
   *
   * @param instance - `@Dependent` bean instance to destroy.
   */
  destroy(instance: BeanType): Promise<void>;

  /**
   * Lazily iterates synchronously over all matching synchronous active bean instances in descending `@Priority` order.
   */
  [Symbol.iterator](): Iterator<BeanType>;

  /**
   * Lazily iterates asynchronously over all matching active bean instances (including `@Lazy()` and async `@Produces()` beans)
   * in descending `@Priority` order.
   */
  [Symbol.asyncIterator](): AsyncIterator<BeanType>;
}

/**
 * Synchronous or asynchronous candidate descriptor accepted by `createCdiInstance` to evaluate `Instance<T>` lookups.
 */
export interface CdiInstanceDescriptor<BeanType> {
  /**
   * Human-readable bean name used in diagnostic messages and tie-breaker sorting.
   */
  readonly name: string;

  /**
   * Optional canonical type names exposed by this candidate (`implements` interfaces, base classes, and concrete class name)
   * used for runtime `Instance.select(Subtype)` narrowing.
   */
  readonly exposedTypes?: readonly string[];

  /**
   * Optional primary `@Named` or canonical structured qualifier string attached to this candidate.
   */
  readonly qualifier?: string;

  /**
   * Canonical sorted qualifier set declared on this candidate.
   */
  readonly qualifiers?: readonly string[];

  /**
   * Whether `@Default()` was explicitly stacked on this candidate alongside custom qualifiers.
   */
  readonly explicitDefault?: boolean;

  /**
   * Optional `@Nonbinding` attribute keys stripped when matching structured qualifiers against this candidate.
   */
  readonly nonbindingKeys?: readonly string[];

  /**
   * Whether this candidate is marked `@Primary()`.
   */
  readonly primary: boolean;

  /**
   * Whether this candidate is an active `@Alternative()`.
   */
  readonly alternative: boolean;

  /**
   * Effective `@Priority` value (higher runs/wins first).
   */
  readonly priority: number;

  /**
   * Whether this candidate was materialized from an open generic class template.
   */
  readonly isOpenSpecialization: boolean;

  /**
   * Synchronous thunk resolving the candidate bean (omitted for `@Lazy()` and `async @Produces()` candidates).
   */
  readonly resolve?: () => BeanType;

  /**
   * Asynchronous thunk resolving `@Lazy()`, `async @Produces()`, or `async @PostConstruct()` candidates on demand.
   */
  readonly resolveAsync?: () => Promise<BeanType>;
}

/**
 * Synchronous runtime candidate descriptor returned by dynamic plugin registries and consumed by `Instance<T>` and multi-bindings.
 */
export interface CdiInstanceCandidate<BeanType> extends CdiInstanceDescriptor<BeanType> {
  /**
   * Thunk synchronously resolving the candidate bean (including any `@Decorator` chain) from the active scope.
   */
  readonly resolve: () => BeanType;
}

/**
 * Kind of member site where a `@Dependent` bean or `@Produces()` factory was injected.
 */
export type InjectionPointMemberKind = 'constructor' | 'field' | 'method' | 'producer' | 'disposer' | 'observer';

/**
 * Static injection-site metadata modeled after JSR-365 `javax.enterprise.inject.spi.InjectionPoint`.
 *
 * May be injected into any `@Dependent`-scoped class or `@Dependent` `@Produces()` factory method
 * to tailor the created instance (such as logger category prefixes or contextual configuration) to its consumer.
 */
export interface InjectionPoint {
  /**
   * Name of the consuming bean class (or `'<root>'` when resolved directly from the container or test harness).
   */
  readonly beanClassName: string;

  /**
   * Constructor parameter or class field name on the consumer (or `'<root>'` when resolved directly).
   */
  readonly memberName: string;

  /**
   * Structural kind of member receiving the injected instance.
   */
  readonly memberKind: InjectionPointMemberKind;

  /**
   * Human-readable TypeScript type written at the injection site (for example `'Logger'` or `'Repository<User>'`).
   */
  readonly declaredType: string;

  /**
   * Optional `@Named` or canonical qualifier string requested at the injection site.
   */
  readonly qualifier?: string;

  /**
   * Canonical sorted qualifier set when multiple qualifiers were stacked at the injection site.
   */
  readonly qualifiers?: readonly string[];

  /**
   * Raw structured qualifier attribute values (including `@Nonbinding` attributes) requested at the injection site.
   */
  readonly qualifierAttributes?: QualifierRecord;

  /**
   * Whether the injection site permitted `undefined` (`?`, `| undefined`, or `inject({ optional: true })`).
   */
  readonly optional: boolean;
}

/**
 * Erased marker type identifying the inner delegated target inside a `@Decorator()` wrapper class.
 *
 * Matches JSR-365 `@Delegate` semantics: `@Decorator()` classes implement an interface and receive the next
 * implementation in the decorator chain via `Delegate<InterfaceType>`.
 *
 * @example
 * ```ts
 * @Decorator()
 * @Priority(100)
 * export class CachingRepo implements CardRepository {
 *   public constructor(private inner: Delegate<CardRepository>) {}
 * }
 * ```
 */
export type Delegate<BeanType> = BeanType;

/**
 * Marker base interface for zero-config external runtime dependency declarations.
 *
 * Any exported interface extending `CdiExternals` in scanned source files has its properties registered
 * automatically as strongly-typed external inputs on `createAppScope(externals)` and `createAppContainer(externals)`.
 *
 * @example
 * ```ts
 * export interface AppExternals extends CdiExternals {
 *   readonly dbUrl: Named<string, 'dbUrl'>;
 *   readonly logger: Logger;
 * }
 * ```
 */
export type CdiExternals = object;

/**
 * Phantom type-only symbol key preserving child scope names on {@link CdiScopeExternals} interfaces.
 */
export declare const CDI_SCOPE_EXTERNALS_BRAND: unique symbol;

/**
 * Marker base interface for child-scope external runtime dependency declarations.
 *
 * Any exported interface extending `CdiScopeExternals<ScopeName>` in scanned source files has its properties excluded
 * from root `AppGeneratedExternals` and instead emitted onto `<Prefix><Scope>ScopeExternals` and `<Prefix>ScopeExternalsMap`,
 * enforcing required child-scope inputs on `container.beginScope(scopeName, externals)` and `container.runScope(scopeName, externals, fn)`.
 *
 * @typeParam ScopeName - Contextual child scope identifier (for example `'request'` or `'tenant'`).
 *
 * @example
 * ```ts
 * export interface RequestInputs extends CdiScopeExternals<'request'> {
 *   readonly requestId: Named<string, 'requestId'>;
 * }
 * ```
 */
export type CdiScopeExternals<ScopeName extends string> = {
  /**
   * Optional phantom brand associating declared external properties with `ScopeName`.
   */
  readonly [CDI_SCOPE_EXTERNALS_BRAND]?: ScopeName;
};

/**
 * Constructor contract representing an instantiable or abstract class type.
 */
export type Constructable<InstanceType = object> = abstract new (...args: never) => InstanceType;

/**
 * Concrete class constructor contract that can be instantiated via `new` or `Reflect.construct`.
 */
export type ConcreteConstructor<InstanceType = object> = new (...args: never) => InstanceType;

/**
 * Runtime injection token accepted by {@link inject} and `@sateen/cdi/builder`,
 * encompassing concrete classes, abstract classes, and {@link CdiContract} interface tokens.
 */
export type InjectableToken<BeanType = unknown> = CdiContract<BeanType> | Constructable<BeanType>;
