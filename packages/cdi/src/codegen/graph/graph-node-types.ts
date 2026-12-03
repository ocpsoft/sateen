/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CdiDiagnosticLocation } from '../../errors';
import type { BeanScope, InjectionPoint, MapKeyValue, ObserverReception } from '../../types';
import type { ParsedMapValueMode, SymbolId } from '../models';

/**
 * Resolved external input slot required by a validated container graph.
 */
export type ResolvedExternalSlot = {
  /**
   * Property key on the generated `externals` input object.
   */
  readonly propertyName: string;

  /**
   * Canonical {@link SymbolId} of the external value's type.
   */
  readonly targetSymbolId: SymbolId;

  /**
   * Exported, parameterized, or primitive TypeScript type annotation.
   */
  readonly typeName: string;

  /**
   * Canonical workspace file path when `typeName` is imported from a single non-generic project file.
   */
  readonly typeImportFile?: string;

  /**
   * External package specifier when `typeName` is imported from `node_modules` or a built-in module.
   */
  readonly typeModuleSpecifier?: string;

  /**
   * TypeScript type annotation emitted on the generated `Externals` interface.
   */
  readonly rawTypeText: string;

  /**
   * Optional `@Named` or joined multi-qualifier key extracted from `Named<T, 'qualifier'>` / `Qualified<...>`.
   */
  readonly qualifier?: string;

  /**
   * Canonical sorted qualifier set on this external slot.
   */
  readonly qualifiers: readonly string[];

  /**
   * Optional child contextual scope name owning this external slot (`undefined` for root container externals).
   */
  readonly scope?: string;

  /**
   * Whether this external slot is optional (`prop?: T` or `prop: T | undefined`).
   */
  readonly optional?: boolean;

  /**
   * Unparameterized runtime value symbol name when the external slot references an imported class/token (including generic tokens like `ElementRef<HTMLElement>`).
   */
  readonly valueTokenName?: string;

  /**
   * Canonical workspace file exporting `valueTokenName` as a runtime value (never a type-only `interface` or `type` alias).
   */
  readonly valueTokenImportFile?: string;

  /**
   * External package specifier exporting `valueTokenName` (for example `'@angular/core'` or `'@angular/common/http'`).
   */
  readonly valueTokenModuleSpecifier?: string;
};

/**
 * Resolved creation method on a synthesized `@AssistedFactory` bean node.
 */
export type ResolvedAssistedFactoryMethod = {
  /**
   * Declared method name on the factory interface or abstract class.
   */
  readonly methodName: string;

  /**
   * Ordered caller-supplied parameters forwarded to the target bean's `Assisted<T>` constructor parameters.
   */
  readonly params: readonly {
    /**
     * Parameter identifier emitted in `.gen.ts`.
     */
    readonly paramName: string;

    /**
     * Rendered TypeScript parameter type emitted in `.gen.ts`.
     */
    readonly typeText: string;
  }[];

  /**
   * Canonical {@link SymbolId} of the target assisted bean instantiated by this method.
   */
  readonly targetBeanId: SymbolId;
};

/**
 * Synthesized `@AssistedFactory` metadata attached to a factory bean node.
 */
export type ResolvedAssistedFactoryBinding = {
  /**
   * Structural declaration kind (`'interface'` for `/** @assistedFactory *\/ interface`, or `'abstractClass'` for `@AssistedFactory() abstract class`).
   */
  readonly kind: 'interface' | 'abstractClass';

  /**
   * Validated factory methods delegating to assisted bean instantiation helpers.
   */
  readonly methods: readonly ResolvedAssistedFactoryMethod[];
};

/**
 * Resolved method-level or class-expanded interceptor binding attached to a managed bean.
 */
export type ResolvedInterceptorBinding = {
  /**
   * Intercepted method name on the target bean class.
   */
  readonly methodName: string;

  /**
   * Canonical {@link SymbolId} of the resolved `MethodInterceptor` bean.
   */
  readonly interceptorBeanId: SymbolId;

  /**
   * Origin kind used by test-harness runtime metadata matching (`'stereotype'`, `'class'`, or `'method'`).
   */
  readonly bindingSource: 'stereotype' | 'class' | 'method';

  /**
   * Optional raw TypeScript expression emitted as `ctx.options`.
   */
  readonly optionsExpression?: string;
};

/**
 * Resolved Jakarta Interceptors 1.2 `@AroundConstruct` constructor interceptor binding on a managed bean.
 */
export type ResolvedConstructInterceptorBinding = {
  /**
   * Canonical {@link SymbolId} of the resolved `MethodInterceptor` bean implementing `aroundConstruct`.
   */
  readonly interceptorBeanId: SymbolId;

  /**
   * Origin kind (`'stereotype'` or `'class'`).
   */
  readonly bindingSource: 'stereotype' | 'class';

  /**
   * Optional raw TypeScript expression emitted as `ctx.options`.
   */
  readonly optionsExpression?: string;
};

/**
 * Resolved JSR-365 §3.9 `@Inject()` initializer method binding on a managed bean.
 */
export type ResolvedInitializerMethod = {
  /**
   * Declared method identifier on the bean class.
   */
  readonly methodName: string;

  /**
   * Ordered resolved dependency edges passed as arguments when invoking the initializer method.
   */
  readonly dependencies: readonly ResolvedConstructorDep[];
};

/**
 * Resolved `@Observes()` or `@ObservesAsync()` listener method on a managed bean.
 */
export type ResolvedObserverBinding = {
  /**
   * Observer method name on the listening bean class.
   */
  readonly methodName: string;

  /**
   * Canonical {@link SymbolId} of the observed event payload type.
   */
  readonly eventSymbolId: SymbolId;

  /**
   * Human-readable canonical event type name (`'OrderPlaced'` or `'EntitySaved<User>'`).
   */
  readonly eventTypeName: string;

  /**
   * Event bus channel key including optional `@Named` qualifier (`'OrderPlaced'` or `'OrderPlaced@urgent'`).
   */
  readonly channelKey: string;

  /**
   * Conditional reception policy (`'ALWAYS'` or `'IF_EXISTS'`).
   */
  readonly reception: ObserverReception;

  /**
   * True when declared via `@ObservesAsync()` (notified only on `fireAsync`).
   */
  readonly asyncOnly: boolean;

  /**
   * Effective observer priority (method `@Priority` override or owning bean `@Priority`).
   */
  readonly priority: number;

  /**
   * Additional DI-injected parameters passed after the event payload (JSR-365 §10.4.4).
   */
  readonly extraDependencies: readonly ResolvedConstructorDep[];
};

/**
 * Resolved `@Produces()` factory metadata on a producer bean node.
 */
export type ResolvedProducerBinding = {
  /**
   * Canonical {@link SymbolId} of the host bean class declaring the `@Produces()` member.
   */
  readonly hostBeanId: SymbolId;

  /**
   * Declared method, getter, or property name on the host bean class.
   */
  readonly memberName: string;

  /**
   * Structural kind of producer member (`'method'`, `'getter'`, or `'field'`).
   */
  readonly memberKind: 'method' | 'getter' | 'field';

  /**
   * Whether the producer method is `async` (awaited inside `resolve*Async`).
   */
  readonly isAsync: boolean;

  /**
   * Rendered TypeScript return/value type emitted in `.gen.ts`.
   */
  readonly producedTypeText: string;
};

/**
 * Resolved `@Disposes()` teardown binding paired with a producer bean node.
 */
export type ResolvedDisposerBinding = {
  /**
   * Canonical {@link SymbolId} of the host bean class declaring the `@Disposes()` method.
   */
  readonly hostBeanId: SymbolId;

  /**
   * Declared disposer method name on the host bean class.
   */
  readonly methodName: string;

  /**
   * Additional DI-injected parameters passed after the disposed value (JSR-365 §3.3.6).
   */
  readonly extraDependencies: readonly ResolvedConstructorDep[];
};

/**
 * Candidate entry inside a resolved `Instance<T>` programmatic lookup dependency.
 */
export type ResolvedInstanceCandidate = {
  /**
   * Canonical {@link SymbolId} of the candidate bean.
   */
  readonly beanId: SymbolId;

  /**
   * Human-readable bean name.
   */
  readonly name: string;

  /**
   * Optional `@Named` or joined multi-qualifier key on the candidate bean.
   */
  readonly qualifier?: string;

  /**
   * Canonical sorted qualifier set on the candidate bean.
   */
  readonly qualifiers: readonly string[];

  /**
   * Whether `@Default()` was explicitly applied to the candidate bean.
   */
  readonly explicitDefault?: boolean;

  /**
   * `@Nonbinding` attribute keys declared by the candidate bean's qualifier factory.
   */
  readonly nonbindingKeys: readonly string[];

  /**
   * Whether `@Primary()` is active on the candidate bean.
   */
  readonly primary: boolean;

  /**
   * Whether `@Alternative()` is active on the candidate bean.
   */
  readonly alternative: boolean;

  /**
   * Effective `@Priority` of the candidate bean.
   */
  readonly priority: number;

  /**
   * Whether materialized from an open generic class template.
   */
  readonly isOpenSpecialization: boolean;

  /**
   * Ordered `@Decorator` bean IDs wrapping this candidate.
   */
  readonly decoratorChainIds: readonly SymbolId[];

  /**
   * Effective injectable type names exposed by this candidate bean (honoring `@Typed(...)` restrictions) for `Instance.select(subtype)`.
   */
  readonly exposedTypes: readonly string[];
};

/**
 * Resolved dependency edge in a validated CDI dependency graph.
 */
export type ResolvedConstructorDep =
  | {
      /**
       * Single managed bean dependency edge.
       */
      readonly kind: 'bean';

      /**
       * Parameter or member name on the consumer class.
       */
      readonly paramName: string;

      /**
       * Canonical {@link SymbolId} of the target managed bean.
       */
      readonly beanId: SymbolId;

      /**
       * Ordered `@Decorator` bean IDs wrapping this injection point.
       */
      readonly decoratorChainIds: readonly SymbolId[];

      /**
       * Whether the dependency is wrapped in synchronous `Provider<T>` (`() => T`).
       */
      readonly lazyProvider: boolean;

      /**
       * Whether the dependency is wrapped in asynchronous `AsyncProvider<T>` (`() => Promise<T>`).
       */
      readonly asyncProvider: boolean;

      /**
       * Whether the dependency is wired through a synchronous non-thenable lazy client proxy
       * (either transparent Tier 1 `@Lazy()` proxying or explicit Tier 2 `Lazy<T>` / `@Lazy()` injection).
       */
      readonly lazyProxy?: boolean;

      /**
       * Whether the consumer explicitly requested `Lazy<T>` or `@Lazy()` at this injection point (Tier 2).
       */
      readonly explicitLazyProxy?: boolean;

      /**
       * Statically validated public async method names on the injected contract when `lazyProxy === true`.
       */
      readonly lazyProxyMethods?: readonly string[];

      /**
       * Canonical {@link SymbolId} of the injected contract type written at this injection site.
       */
      readonly targetContractId?: SymbolId;

      /**
       * Static `InjectionPoint` call-site metadata forwarded when the target `@Dependent` bean inspects `InjectionPoint`.
       */
      readonly injectionPointMeta: InjectionPoint;

      /**
       * When set, wraps this injection point in a JSR-365 normal-scope client proxy (`defineScope(..., { proxy: true })`)
       * targeting the named ambient contextual scope.
       */
      readonly ambientProxyScope?: string;

      /**
       * Optional AST source span of this injection point in its enclosing file.
       */
      readonly location?: CdiDiagnosticLocation;
    }
  | {
      /**
       * External runtime value dependency edge.
       */
      readonly kind: 'external';

      /**
       * Parameter or member name on the consumer class.
       */
      readonly paramName: string;

      /**
       * Property key read from `scope.externals`.
       */
      readonly externalProperty: string;

      /**
       * Whether the external dependency is wrapped in synchronous `Provider<T>`.
       */
      readonly lazyProvider: boolean;

      /**
       * Whether the external dependency is wrapped in `AsyncProvider<T>`.
       */
      readonly asyncProvider: boolean;

      /**
       * Optional child contextual scope name owning this external property (`undefined` for root externals).
       */
      readonly externalScope?: string;

      /**
       * Optional AST source span of this injection point in its enclosing file.
       */
      readonly location?: CdiDiagnosticLocation;
    }
  | {
      /**
       * Runtime caller-supplied `Assisted<T>` parameter edge forwarded by an `@AssistedFactory` method.
       */
      readonly kind: 'assisted';

      /**
       * Zero-based index among the target bean's `Assisted<T>` constructor parameters.
       */
      readonly paramIndex: number;

      /**
       * Parameter identifier on the target bean constructor.
       */
      readonly paramName: string;

      /**
       * Rendered TypeScript parameter type emitted on the assisted instantiation helper.
       */
      readonly typeText: string;
    }
  | {
      /**
       * Multi-binding array dependency edge (`readonly T[]` / `T[]` / `Array<T>`).
       */
      readonly kind: 'collection';

      /**
       * Parameter or member name on the consumer class.
       */
      readonly paramName: string;

      /**
       * TypeScript type argument emitted for `resolveMultiBinding<TargetType>(...)`.
       */
      readonly targetTypeName: string;

      /**
       * Human-readable target element type name used for runtime plugin channel matching.
       */
      readonly label: string;

      /**
       * Optional `@Named` or joined multi-qualifier key filter on the collection.
       */
      readonly qualifier?: string;

      /**
       * Canonical sorted qualifier set requested on the collection.
       */
      readonly qualifiers?: readonly string[];

      /**
       * Optional AST source span of this multi-binding injection point in its enclosing file.
       */
      readonly location?: CdiDiagnosticLocation;

      /**
       * Ordered list of matching beans and their `@Decorator` chains sorted by `@Priority`.
       */
      readonly itemBeans: readonly {
        /**
         * Canonical {@link SymbolId} of the collection element bean.
         */
        readonly beanId: SymbolId;

        /**
         * Human-readable bean name used for tie-breaking against dynamic runtime plugins.
         */
        readonly name: string;

        /**
         * Effective `@Priority` value of the static candidate.
         */
        readonly priority: number;

        /**
         * Ordered `@Decorator` bean IDs wrapping this collection element.
         */
        readonly decoratorChainIds: readonly SymbolId[];

        /**
         * Static `InjectionPoint` metadata for `@Dependent` collection elements.
         */
        readonly injectionPointMeta: InjectionPoint;
      }[];
    }
  | {
      /**
       * Keyed multi-binding map dependency edge (`ReadonlyMap<K, V>` / `Map<K, V>`).
       */
      readonly kind: 'map';

      /**
       * Parameter or member name on the consumer class.
       */
      readonly paramName: string;

      /**
       * Rendered TypeScript key type emitted for `new Map<KeyType, ...>(...)`.
       */
      readonly keyTypeText: string;

      /**
       * Rendered TypeScript value interface/class type emitted inside the `Map` value signature.
       */
      readonly valueTypeText: string;

      /**
       * Resolution mode of each map value (`'eager'`, `'provider'`, or `'asyncProvider'`).
       */
      readonly valueMode: ParsedMapValueMode;

      /**
       * Optional canonical qualifier filter applied to the map injection point.
       */
      readonly qualifier?: string;

      /**
       * Canonical sorted qualifier set applied to the map injection point.
       */
      readonly qualifiers?: readonly string[];

      /**
       * Optional AST source span of this map injection point in its enclosing file.
       */
      readonly location?: CdiDiagnosticLocation;

      /**
       * Deterministically sorted `@MapKey` entries backing this map.
       */
      readonly entries: readonly {
        /**
         * Literal primitive `@MapKey` value (`string | number | boolean`).
         */
        readonly mapKey: MapKeyValue;

        /**
         * Canonical {@link SymbolId} of the keyed target bean.
         */
        readonly beanId: SymbolId;

        /**
         * Human-readable bean label.
         */
        readonly name: string;

        /**
         * Ordered `@Decorator` bean IDs wrapping this map entry.
         */
        readonly decoratorChainIds: readonly SymbolId[];

        /**
         * Static `InjectionPoint` metadata forwarded when the keyed bean is `@Dependent`.
         */
        readonly injectionPointMeta: InjectionPoint;
      }[];
    }
  | {
      /**
       * Programmatic JSR-365 `Instance<T>` lookup dependency edge.
       */
      readonly kind: 'instance';

      /**
       * Parameter or member name on the consumer class.
       */
      readonly paramName: string;

      /**
       * TypeScript type argument emitted for `createCdiInstance<TargetType>(...)`.
       */
      readonly targetTypeName: string;

      /**
       * Human-readable target type label used in runtime diagnostic messages.
       */
      readonly label: string;

      /**
       * Optional static `@Named` or joined multi-qualifier key from `Instance<...>`.
       */
      readonly qualifier?: string;

      /**
       * Canonical sorted initial qualifier set from `Instance<...>`.
       */
      readonly qualifiers?: readonly string[];

      /**
       * Static `InjectionPoint` metadata passed when `Instance<T>` instantiates a `@Dependent` candidate.
       */
      readonly injectionPointMeta: InjectionPoint;

      /**
       * Pre-indexed candidate descriptors matching the requested bean type.
       */
      readonly candidates: readonly ResolvedInstanceCandidate[];
    }
  | {
      /**
       * Static JSR-365 `InjectionPoint` metadata dependency edge (valid only on `@Dependent` beans).
       */
      readonly kind: 'injectionPoint';

      /**
       * Parameter or member name on the `@Dependent` bean.
       */
      readonly paramName: string;
    }
  | {
      /**
       * Dynamic JSR-365 §10.4.4 `EventMetadata` parameter edge injected into `@Observes()` / `@ObservesAsync()` methods.
       */
      readonly kind: 'eventMetadata';

      /**
       * Parameter name on the observer method.
       */
      readonly paramName: string;
    }
  | {
      /**
       * `@Decorator` inner `Delegate<T>` parameter edge.
       */
      readonly kind: 'delegate';

      /**
       * Constructor parameter name on the decorator class.
       */
      readonly paramName: string;

      /**
       * Canonical {@link SymbolId} of the decorated interface contract.
       */
      readonly targetInterfaceId: SymbolId;
    }
  | {
      /**
       * Typed `EventEmitter<T>` dependency edge.
       */
      readonly kind: 'event';

      /**
       * Parameter or member name on the producer class.
       */
      readonly paramName: string;

      /**
       * Canonical {@link SymbolId} of the emitted event payload type.
       */
      readonly eventSymbolId: SymbolId;

      /**
       * TypeScript type argument emitted for `getEventEmitter<...>`.
       */
      readonly eventTypeName: string;

      /**
       * Primary runtime event channel key.
       */
      readonly eventKey: string;

      /**
       * All polymorphic supertype and qualified channel keys notified when an event is fired.
       */
      readonly channelKeys: readonly string[];

      /**
       * Static `InjectionPoint` metadata of the `EventEmitter<T>` injection site forwarded into `EventMetadata.injectionPoint`.
       */
      readonly injectionPointMeta?: InjectionPoint;

      /**
       * Optional compile-time subtype-to-supertypes map enabling `EventEmitter.select(...)` to notify erased intermediate interfaces.
       */
      readonly subtypeSupertypes?: Readonly<Record<string, readonly string[]>>;
    }
  | {
      /**
       * Unbound optional parameter or member falling back to `undefined` (or an `undefined`-returning provider).
       */
      readonly kind: 'optionalMissing';

      /**
       * Parameter or member name on the consumer class.
       */
      readonly paramName: string;

      /**
       * When `Provider<T | undefined>` (`'sync'`) or `AsyncProvider<T | undefined>` (`'async'`) has no binding, emits a thunk returning `undefined`.
       */
      readonly undefinedProviderMode?: 'sync' | 'async';

      /**
       * True when the constructor parameter declares a JavaScript `= defaultExpr` initializer so trailing unbound arguments can be omitted.
       */
      readonly hasDefaultValue?: boolean;
    };

/**
 * Resolved constructor-less field dependency on a managed bean.
 */
export type ResolvedMemberDep = {
  /**
   * Property or `#private` field name declared on the class or an ancestor class.
   */
  readonly memberName: string;

  /**
   * Wiring mode: `'initializer'` for `= inject(...)` slots, or `'property'` for `@Inject()` / `/** @inject *\/` assignments.
   */
  readonly bindingMode: 'initializer' | 'property';

  /**
   * Resolved dependency target edge.
   */
  readonly dependency: ResolvedConstructorDep;
};

/**
 * Validated managed bean node inside `ValidatedBeanGraph`.
 */
export type ResolvedBeanNode = {
  /**
   * Canonical `<filePath>#<className>` (or specialized/producer) identifier of this bean.
   */
  readonly id: SymbolId;

  /**
   * Originating unparameterized `<filePath>#<className>` host or bean class declaration symbol ID.
   */
  readonly baseSymbolId: SymbolId;

  /**
   * Declared TypeScript class name (or host class name for `@Produces` beans).
   */
  readonly className: string;

  /**
   * Human-readable bean label (`'StripeGateway'`, `'MemoryCache<Deck>'`, or `'InfraConfigModule.createPrimaryCache'`).
   */
  readonly readableName: string;

  /**
   * Deterministic identifier suffix when materialized from an open generic class or `@Produces` member.
   */
  readonly specializationSuffix?: string;

  /**
   * Rendered TypeScript generic type arguments (`'Deck'`) when specialized and all referenced symbols are exported.
   */
  readonly typeArgumentsText?: string;

  /**
   * Canonical file path where the class is declared.
   */
  readonly filePath: string;

  /**
   * Source span of the class declaration identifier used by IDE diagnostics.
   */
  readonly nameLocation: CdiDiagnosticLocation;

  /**
   * Whether the class declaration is exported from `filePath`.
   */
  readonly exported: boolean;

  /**
   * Effective CDI scope (`'singleton'`, `'dependent'`, or custom scope name).
   */
  readonly scope: BeanScope;

  /**
   * Optional `@Named` or joined canonicalized structured qualifier string on this bean.
   */
  readonly qualifier?: string;

  /**
   * Canonical sorted qualifier set on this bean.
   */
  readonly qualifiers: readonly string[];

  /**
   * Whether `@Default()` was explicitly applied to this bean.
   */
  readonly explicitDefault?: boolean;

  /**
   * Optional `@Nonbinding` attribute keys stripped from candidate matching keys on this bean.
   */
  readonly nonbindingKeys?: readonly string[];

  /**
   * Optional primitive `@MapKey` literal value (`string | number | boolean`) assigned to this bean.
   */
  readonly mapKey?: MapKeyValue;

  /**
   * Whether `@Primary()` is active on this bean.
   */
  readonly primary: boolean;

  /**
   * Whether `@Alternative()` (or stereotype / `TestDeployment` `.addAlternatives`) is active on this bean.
   */
  readonly alternative: boolean;

  /**
   * Effective `@Priority(n)` value used for alternative selection, collection ordering, and observers.
   */
  readonly priority: number;

  /**
   * Whether this bean is a `@Decorator()` wrapper rather than a standalone target bean.
   */
  readonly decorator: boolean;

  /**
   * Canonical {@link SymbolId} of the decorated interface when `decorator === true`.
   */
  readonly delegateTargetId?: SymbolId;

  /**
   * Rendered TypeScript type of the decorated interface parameter when `decorator === true`.
   */
  readonly delegateTypeText?: string;

  /**
   * Whether this bean is marked `@Lazy()`, `/** @lazy *\/`, or is an `async` `@Produces()` method.
   */
  readonly lazy: boolean;

  /**
   * Whether this bean is excluded from synchronous top-level resolution and loaded via `resolve*Async`.
   */
  readonly asyncOnly: boolean;

  /**
   * Whether this bean is dynamically code-split (`import type` only + `await import(...)` inside `resolve*Async`),
   * true for `@Lazy()` beans, `async @Produces()` beans, their exclusive dependencies, and consumer-only `Lazy<T>` targets.
   */
  readonly requiresDynamicImport?: boolean;

  /**
   * Whether `.gen.ts` should emit an asynchronous `resolve<Bean>Async(scope)` function for this bean.
   */
  readonly needsAsyncResolver: boolean;

  /**
   * When this bean is lazy/async-only, whether its own concrete public class surface is 100%-async proxyable.
   */
  readonly lazyProxyable?: boolean;

  /**
   * Public async method names on this bean's own class surface when `lazyProxyable === true`.
   */
  readonly lazyProxyMethods?: readonly string[];

  /**
   * Whether this `@Dependent` bean directly injects `InjectionPoint` metadata.
   */
  readonly usesInjectionPoint: boolean;

  /**
   * Whether this `@Dependent` bean (or a transitive `@Dependent` child) registers `@PreDestroy` or `@Disposes` teardown hooks.
   */
  readonly needsDependentTracking: boolean;

  /**
   * Optional `@Produces()` factory descriptor when this bean is produced by a method, getter, or field.
   */
  readonly producer?: ResolvedProducerBinding;

  /**
   * Optional `@Disposes()` teardown descriptor paired with a `@Produces()` bean.
   */
  readonly disposer?: ResolvedDisposerBinding;

  /**
   * True when this bean declares `Assisted<T>` constructor parameters and is instantiated exclusively through an `@AssistedFactory`.
   */
  readonly assistedTarget?: boolean;

  /**
   * Synthesized `@AssistedFactory` implementation metadata when this bean is a generated factory interface or abstract class.
   */
  readonly assistedFactory?: ResolvedAssistedFactoryBinding;

  /**
   * Unrestricted transitive superclasses and implemented interfaces assignable from this bean.
   */
  readonly supertypeIds: readonly SymbolId[];

  /**
   * Human-readable canonical names corresponding to `supertypeIds`.
   */
  readonly supertypeNames: readonly string[];

  /**
   * Effective injectable bean type {@link SymbolId}s after applying any `@Typed(...)` restriction.
   */
  readonly exposedTypeIds: readonly SymbolId[];

  /**
   * Human-readable canonical names corresponding to `exposedTypeIds`.
   */
  readonly exposedTypeNames: readonly string[];

  /**
   * Resolved constructor (or `@Produces()` method) parameter edges in declaration order.
   */
  readonly dependencies: readonly ResolvedConstructorDep[];

  /**
   * Resolved constructor-less field edges in base-to-derived execution order.
   */
  readonly memberDependencies: readonly ResolvedMemberDep[];

  /**
   * Resolved JSR-365 §3.9 `@Inject()` initializer methods in superclass-to-subclass execution order (excluding overridden superclass methods per §4.2).
   */
  readonly initializerMethods: readonly ResolvedInitializerMethod[];

  /**
   * `@PostConstruct()` method names declared on this bean.
   */
  readonly postConstructMethods: readonly string[];

  /**
   * Subset of `postConstructMethods` declared `async` or returning `Promise<...>`.
   */
  readonly asyncPostConstructMethods: readonly string[];

  /**
   * `@PreDestroy()` method names declared on this bean.
   */
  readonly preDestroyMethods: readonly string[];

  /**
   * `@Observes()` and `@ObservesAsync()` event listener bindings declared on this bean.
   */
  readonly observers: readonly ResolvedObserverBinding[];

  /**
   * Method interceptor bindings active on this bean in outermost-to-innermost execution order.
   */
  readonly interceptors: readonly ResolvedInterceptorBinding[];

  /**
   * `@AroundConstruct` constructor interceptor bindings active on this bean in outermost-to-innermost execution order.
   */
  readonly constructInterceptors: readonly ResolvedConstructInterceptorBinding[];

  /**
   * Optional resolved `@Startup` / `defineStartup` task descriptor attached to this bean.
   */
  readonly startup?: ResolvedStartupTask;
};

/**
 * Validated `@Startup()` or `defineStartup()` task descriptor emitted into generated container startup coordinators.
 */
export type ResolvedStartupTask = {
  /**
   * Canonical {@link SymbolId} of the target managed or `@Produces()` bean.
   */
  readonly beanId: SymbolId;

  /**
   * Human-readable bean name (`'SearchIndexWarmup'` or `'IndexModule.warmIndex'`).
   */
  readonly beanName: string;

  /**
   * Owning CDI lifecycle scope (`'singleton'` or custom contextual scope name such as `'session'` or `'route'`).
   */
  readonly scope: BeanScope;

  /**
   * Resolved startup phase identifier (`'blocking'`, `'background'`, `'idle'`, or custom `@MapKey` phase name).
   */
  readonly phase: string;

  /**
   * Effective `@Priority` value ordering startup execution (higher runs earlier).
   */
  readonly priority: number;

  /**
   * Whether the target bean is marked `@Lazy()`.
   */
  readonly lazy: boolean;

  /**
   * Whether the target bean requires asynchronous resolution (`resolve<Bean>Async`).
   */
  readonly asyncOnly: boolean;

  /**
   * Optional activation delay in milliseconds.
   */
  readonly delayMs?: number;

  /**
   * Optional maximum idle wait timeout in milliseconds when `phase === 'idle'`.
   */
  readonly timeoutMs?: number;

  /**
   * Optional canonical event bus channel key triggering lazy activation via `ContainerScope.registerObserver`.
   */
  readonly onEventChannelKey?: string;

  /**
   * Optional serialized JSON/TypeScript object literal representing custom `defineStartup` options.
   */
  readonly optionsLiteralJson?: string;
};
