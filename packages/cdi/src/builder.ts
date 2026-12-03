/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CdiContract } from './runtime/contract-token';
import {
  type RuntimeDepDescriptor,
  type RuntimeDepInput,
  type ZeroCodegenBindOptions,
  type ZeroCodegenFactoryOptions,
  ZeroCodegenRegistry
} from './runtime/zero-codegen-registry';
import { type ContainerScope, runScopeStartupTasks } from './scope';
import type {
  BeanScope,
  ConcreteConstructor,
  Constructable,
  InjectableToken,
  InjectOptions,
  Instance,
  MethodInterceptor,
  QualifierFilter,
  ScopeOptions,
  StartupExecutionMode,
  StartupRunFilter
} from './types';

export type { RuntimeDepDescriptor, RuntimeDepInput, ZeroCodegenBindOptions, ZeroCodegenFactoryOptions };

/**
 * Invariant phantom token brand preserving exact covariance and contravariance of `BeanType` inside `Provided` and `Missing` type sets.
 *
 * @typeParam BeanType - Managed bean contract or class instance type.
 */
export type InvariantTokenTag<BeanType> = (value: BeanType) => BeanType;

/**
 * Compile-time diagnostic brand surfaced on `CdiBuilder.buildSync()` and `CdiBuilder.boot()` when one or more required
 * dependency tokens (`Missing`) have not been registered on the builder.
 *
 * @typeParam MissingTags - Remaining unsatisfied {@link InvariantTokenTag} entries.
 */
export type UnsatisfiedDependenciesError<MissingTags> = {
  /**
   * Unsatisfied dependency tags blocking container construction.
   */
  readonly __cdiUnsatisfiedDependencies: MissingTags;
};

/**
 * Compile-time diagnostic brand surfaced on `BuiltScope.get(token)` when `token` was not registered on the originating `CdiBuilder`.
 *
 * @typeParam BeanType - Unregistered token instance type.
 */
export type UnregisteredTokenError<BeanType> = {
  /**
   * Unregistered bean type requested from `BuiltScope.get`.
   */
  readonly __cdiUnregisteredToken: BeanType;
};

/**
 * Strongly-typed dependency modifier descriptor produced by {@link dep} helpers (`dep.optional`, `dep.provider`, `dep.all`, `dep.qualified`).
 *
 * @typeParam ResolvedType - Runtime value type injected into the target parameter.
 * @typeParam RequiredTag - Phantom {@link InvariantTokenTag} added to `Missing` (`never` for `optional` and `all`).
 */
export type DepDescriptor<ResolvedType, RequiredTag = never> = RuntimeDepDescriptor & {
  /**
   * Covariant phantom carrier for the parameter value type produced at runtime.
   */
  readonly __resolvedBrand?: () => ResolvedType;

  /**
   * Covariant phantom carrier for the required token tag tracked in `CdiBuilder<Provided, Missing>`.
   */
  readonly __requiredBrand?: () => RequiredTag;
};

/**
 * Union of raw {@link InjectableToken} values and {@link DepDescriptor} modifiers accepted inside `deps` tuples.
 */
export type AnyDepSlot = InjectableToken<unknown> | DepDescriptor<unknown, unknown>;

/**
 * Dependency slot constraint matching a single constructor parameter of type `ParamType`.
 *
 * @typeParam ParamType - Expected parameter type at a given constructor index.
 */
export type DepSlotFor<ParamType> = InjectableToken<ParamType> | DepDescriptor<ParamType, unknown>;

/**
 * Extracts constructor parameter tuple types from a class constructor `Ctor`.
 *
 * @typeParam Ctor - Class constructor to inspect.
 */
export type InferCtorParams<Ctor> = Ctor extends abstract new (...args: infer Params) => unknown ? Params : readonly [];

/**
 * Strips the leading `Delegate<ContractType>` parameter from a `@Decorator()` constructor parameter tuple.
 *
 * @typeParam Params - Full constructor parameter tuple of the decorator class.
 */
export type TailParams<Params extends readonly unknown[]> = Params extends readonly [unknown, ...infer Rest]
  ? Rest
  : readonly [];

/**
 * Maps a constructor parameter tuple `Params` to its corresponding strongly-typed `deps` tuple constraint.
 *
 * @typeParam Params - Target constructor parameter tuple.
 */
export type DepsTupleFor<Params extends readonly unknown[]> = {
  readonly [Index in keyof Params]: DepSlotFor<Params[Index]>;
};

/**
 * Extracts the required {@link InvariantTokenTag} (or `never` for optional/multi-binding slots) from a single `deps` tuple element.
 *
 * @typeParam Item - Element of a `deps` tuple.
 */
export type RequiredTagOfItem<Item> =
  Item extends DepDescriptor<unknown, infer ReqTag>
    ? ReqTag
    : Item extends CdiContract<infer ContractBean>
      ? InvariantTokenTag<ContractBean>
      : Item extends Constructable<infer ClassBean>
        ? InvariantTokenTag<ClassBean>
        : never;

/**
 * Union of all required {@link InvariantTokenTag} entries across a `deps` tuple.
 *
 * @typeParam Deps - Dependency tuple passed to `bind`, `bindClass`, `bindFactory`, `decorate`, or `intercept`.
 */
export type RequiredTagsFromDeps<Deps extends readonly unknown[]> = RequiredTagOfItem<Deps[number]>;

/**
 * Resolves the concrete runtime argument type produced by a single element of a `bindFactory` `deps` tuple.
 *
 * @typeParam Item - Element of a `deps` tuple.
 */
export type ResolvedDepItem<Item> =
  Item extends DepDescriptor<infer ResolvedType, unknown>
    ? ResolvedType
    : Item extends CdiContract<infer ContractBean>
      ? ContractBean
      : Item extends Constructable<infer ClassBean>
        ? ClassBean
        : never;

/**
 * Maps a `bindFactory` `deps` tuple to the resolved parameter tuple passed to `factoryFn`.
 *
 * @typeParam Deps - Dependency tuple passed to `bindFactory`.
 */
export type ResolvedDepsTuple<Deps extends readonly AnyDepSlot[]> = {
  -readonly [Index in keyof Deps]: ResolvedDepItem<Deps[Index]>;
};

/**
 * Top-level configuration options accepted by {@link CdiBuilder.create}.
 */
export type CdiBuilderOptions = {
  /**
   * Default scope assigned to bindings that omit an explicit scope annotation (`'singleton'` by default).
   */
  readonly defaultScope?: BeanScope;

  /**
   * Custom contextual scope definitions (`{ proxy?: boolean; parent?: string }`) keyed by scope name.
   */
  readonly scopes?: Readonly<Record<string, ScopeOptions>>;

  /**
   * Default `@Startup()` phase execution mode applied during {@link CdiBuilder.boot} (`'all'` by default).
   */
  readonly startupMode?: StartupExecutionMode;
};

/**
 * Runtime bootstrap options accepted by {@link CdiBuilder.boot}.
 */
export type BootContainerOptions = {
  /**
   * Overrides the `@Startup()` execution mode for this container boot (`'all'`, `'blocking'`, or `'none'`).
   */
  readonly startupMode?: StartupExecutionMode;
};

/**
 * Decorator registration options accepted by {@link CdiBuilder.decorate}.
 */
export type DecorateBindOptions = {
  /**
   * Explicit `@Priority` override controlling decorator nesting order (higher wraps outermost).
   */
  readonly priority?: number;
};

/**
 * Interceptor registration configuration accepted by {@link CdiBuilder.intercept}.
 *
 * @typeParam OptionsType - Interceptor options payload type accepted by `MethodInterceptor<OptionsType>`.
 * @typeParam Deps - Constructor dependency tuple for instantiating the interceptor bean.
 */
export type InterceptBindConfig<OptionsType, Deps extends readonly AnyDepSlot[]> = {
  /**
   * Constructor dependencies injected when instantiating the interceptor bean.
   */
  readonly deps?: Deps;

  /**
   * Optional target contract or class tokens whose bound instances should be intercepted programmatically.
   */
  readonly targets?: readonly InjectableToken<unknown>[];

  /**
   * Optional method names on `targets` to intercept (validated against target class prototypes).
   */
  readonly methods?: readonly string[];

  /**
   * Static options payload passed on `InvocationContext.options` for `targets`.
   */
  readonly options?: OptionsType;
};

/**
 * Options accepted by {@link DepModifiers.lazy} when configuring a consumer-side lazy client proxy dependency.
 */
export type LazyDepOptions = {
  /**
   * Optional `@Named` string, structured `@Qualifier` record, or stacked qualifier array narrowing the target binding.
   */
  readonly qualifier?: QualifierFilter;

  /**
   * Optional explicit public async method names forwarded by the lazy proxy stub (uses a non-thenable `Proxy` when omitted).
   */
  readonly methods?: readonly string[];
};

/**
 * Dependency modifier helpers for zero-codegen {@link CdiBuilder} constructor and factory dependency arrays.
 */
export interface DepModifiers {
  /**
   * Injects `token` if bound, or `undefined` when unsatisfied (does not add `token` to `Missing`).
   *
   * @param token - Optional dependency token.
   */
  optional<BeanType>(token: InjectableToken<BeanType>): DepDescriptor<BeanType | undefined, never>;

  /**
   * Injects a lazy `Provider<BeanType>` (`() => BeanType`) thunk, breaking eager cycles and captive-scope boundaries.
   *
   * @param token - Target dependency token.
   */
  provider<BeanType>(token: InjectableToken<BeanType>): DepDescriptor<() => BeanType, InvariantTokenTag<BeanType>>;

  /**
   * Injects a lightweight non-thenable lazy client proxy for a 100%-async service `token` that defers instantiation
   * until the first async method call on the proxy, breaking eager cycles and deferring `@PostConstruct()`.
   *
   * @param token - Target contract or class token.
   * @param options - Optional qualifier filter and/or explicit async method list.
   */
  lazy<BeanType extends object>(
    token: InjectableToken<BeanType>,
    options?: LazyDepOptions
  ): DepDescriptor<BeanType, InvariantTokenTag<BeanType>>;

  /**
   * Injects all bindings and dynamic runtime plugins registered for `token` sorted by descending `@Priority`.
   *
   * @param token - Multi-binding element contract or class token.
   */
  all<BeanType>(token: InjectableToken<BeanType>): DepDescriptor<readonly BeanType[], never>;

  /**
   * Injects the binding of `token` matching `qualifier` (`@Named` string, structured `@Qualifier` record, or stacked qualifier array).
   *
   * @param token - Target contract or class token.
   * @param qualifier - String qualifier, structured attribute record, or stacked qualifier array.
   */
  qualified<BeanType>(
    token: InjectableToken<BeanType>,
    qualifier: QualifierFilter
  ): DepDescriptor<BeanType, InvariantTokenTag<BeanType>>;
}

/**
 * Dependency modifier namespace for zero-codegen {@link CdiBuilder} bindings (`dep.optional`, `dep.provider`, `dep.lazy`, `dep.all`, `dep.qualified`).
 */
export const dep: DepModifiers = {
  optional: token => ({ __cdiDepKind: 'optional', token }),
  provider: token => ({ __cdiDepKind: 'provider', token }),
  lazy: (token, options) => ({
    __cdiDepKind: 'lazy',
    token,
    ...(options?.qualifier !== undefined ? { qualifier: options.qualifier } : {}),
    ...(options?.methods !== undefined ? { methods: options.methods } : {})
  }),
  all: token => ({ __cdiDepKind: 'all', token }),
  qualified: (token, qualifier) => ({ __cdiDepKind: 'qualified', token, qualifier })
};

/**
 * Type-safe runtime container/scope handle returned by {@link CdiBuilder.buildSync}, {@link CdiBuilder.boot},
 * {@link BuiltScope.beginScope}, and {@link BuiltScope.runScope}.
 *
 * @typeParam Provided - Union of {@link InvariantTokenTag} brands registered on the originating `CdiBuilder`.
 * @typeParam ExternalsType - Contextual external values attached to this scope.
 */
export class BuiltScope<Provided = never, ExternalsType extends Record<string, unknown> = Record<string, unknown>>
  implements AsyncDisposable
{
  /**
   * Underlying `@sateen/cdi` {@link ContainerScope} backing lifecycle hooks, events, and dynamic plugins.
   */
  public readonly scope: ContainerScope<ExternalsType, Record<string, never>>;

  /**
   * Wraps a {@link ContainerScope} with strongly-typed zero-codegen lookup operations.
   *
   * @param registry - Validated zero-codegen binding registry.
   * @param scope - Active root or child `ContainerScope`.
   */
  public constructor(
    private readonly registry: ZeroCodegenRegistry,
    scope: ContainerScope<ExternalsType, Record<string, never>>
  ) {
    this.scope = scope;
  }

  /**
   * Resolves an optional dependency token in this scope, returning `undefined` when unsatisfied.
   *
   * @param token - Runtime contract or class token.
   * @param options - Injection options with `{ optional: true }`.
   */
  public get<BeanType>(
    token: InjectableToken<BeanType>,
    options: InjectOptions & { readonly optional: true }
  ): BeanType | undefined;

  /**
   * Resolves a registered bean token in this scope, statically rejecting unregistered tokens at compile time.
   *
   * @param token - Registered contract or class token.
   * @param options - Optional qualifier or lookup options.
   */
  public get<BeanType>(
    token: InjectableToken<BeanType> &
      ([InvariantTokenTag<BeanType>] extends [Provided] ? unknown : UnregisteredTokenError<BeanType>),
    options?: InjectOptions
  ): BeanType;

  public get<BeanType>(token: InjectableToken<BeanType>, options?: InjectOptions): BeanType | undefined {
    return this.registry.getFromScope(this.scope, token, options);
  }

  /**
   * Resolves all static bindings and dynamically registered runtime plugins for `token` in descending `@Priority` order.
   *
   * @param token - Contract or class token.
   * @param qualifier - Optional qualifier or multi-qualifier filter.
   */
  public getAll<BeanType>(token: InjectableToken<BeanType>, qualifier?: QualifierFilter): readonly BeanType[] {
    return this.registry.getAllFromScope(this.scope, token, qualifier);
  }

  /**
   * Obtains a programmatic JSR-365 {@link Instance} handle over all candidates and runtime plugins matching `token`.
   *
   * @param token - Contract or class token.
   * @param qualifier - Optional initial qualifier or multi-qualifier filter.
   */
  public select<BeanType>(token: InjectableToken<BeanType>, qualifier?: QualifierFilter): Instance<BeanType> {
    return this.registry.selectFromScope(this.scope, token, qualifier);
  }

  /**
   * Creates an explicit child contextual scope (supporting `await using child = scope.beginScope('session')`).
   *
   * @param scopeName - Contextual child scope name.
   * @param childExternals - Optional contextual external values merged into the child scope.
   */
  public beginScope<ChildExternalsType extends Record<string, unknown> = ExternalsType>(
    scopeName: string,
    childExternals?: ChildExternalsType
  ): BuiltScope<Provided, ChildExternalsType> {
    return new BuiltScope(this.registry, this.scope.createChildScope(scopeName, childExternals));
  }

  /**
   * Executes `callback` inside an initialized ambient child contextual scope (`runInScope`) and disposes it automatically.
   *
   * @param scopeName - Contextual child scope name.
   * @param callback - Callback receiving the child {@link BuiltScope}.
   */
  public runScope<ResultType>(
    scopeName: string,
    callback: (scope: BuiltScope<Provided, ExternalsType>) => Promise<ResultType> | ResultType
  ): Promise<ResultType>;

  /**
   * Executes `callback` inside an initialized ambient child contextual scope with `childExternals` and disposes it automatically.
   *
   * @param scopeName - Contextual child scope name.
   * @param childExternals - Contextual external values merged onto the child scope.
   * @param callback - Callback receiving the child {@link BuiltScope}.
   */
  public runScope<ChildExternalsType extends Record<string, unknown>, ResultType>(
    scopeName: string,
    childExternals: ChildExternalsType,
    callback: (scope: BuiltScope<Provided, ExternalsType & ChildExternalsType>) => Promise<ResultType> | ResultType
  ): Promise<ResultType>;

  public runScope<ChildExternalsType extends Record<string, unknown>, ResultType>(
    scopeName: string,
    externalsOrCallback:
      | ChildExternalsType
      | ((scope: BuiltScope<Provided, ExternalsType>) => Promise<ResultType> | ResultType),
    maybeCallback?: (
      scope: BuiltScope<Provided, ExternalsType & ChildExternalsType>
    ) => Promise<ResultType> | ResultType
  ): Promise<ResultType> {
    if (typeof externalsOrCallback === 'function') {
      return this.scope.runScope(scopeName, child => externalsOrCallback(new BuiltScope(this.registry, child)));
    }
    const callback = maybeCallback as (
      scope: BuiltScope<Provided, ExternalsType & ChildExternalsType>
    ) => Promise<ResultType> | ResultType;
    return this.scope.runScope(scopeName, externalsOrCallback, child =>
      callback(
        new BuiltScope(
          this.registry,
          child as ContainerScope<ExternalsType & ChildExternalsType, Record<string, never>>
        )
      )
    );
  }

  /**
   * Deterministically executes and awaits `@Startup()` tasks matching this scope (and optional `filter`).
   *
   * @param filter - Optional phase and/or bean name filter.
   */
  public runStartupTasks(filter?: StartupRunFilter): Promise<void> {
    return runScopeStartupTasks(this.scope, filter);
  }

  /**
   * Disposes this scope and executes all registered `@PreDestroy`, factory `dispose`, and plugin teardown callbacks in reverse order.
   */
  public dispose(): Promise<void> {
    return this.scope.dispose();
  }

  /**
   * `AsyncDisposable` hook enabling `await using container = ...`.
   */
  public [Symbol.asyncDispose](): Promise<void> {
    return this.scope.dispose();
  }
}

/**
 * Alias for root {@link BuiltScope} instances returned by {@link CdiBuilder.buildSync} and {@link CdiBuilder.boot}.
 */
export type BuiltContainer<Provided = never> = BuiltScope<Provided, Record<string, unknown>>;

/**
 * Fluent, browser-safe, zero-codegen dependency injection container builder with compile-time phantom
 * `Provided` / `Missing` dependency verification and full `@sateen/cdi` lifecycle parity.
 *
 * @typeParam Provided - Accumulated union of {@link InvariantTokenTag} entries registered so far.
 * @typeParam Missing - Remaining union of {@link InvariantTokenTag} dependencies not yet satisfied (`never` when complete).
 */
export class CdiBuilder<Provided = never, Missing = never> {
  private constructor(private readonly registry: ZeroCodegenRegistry) {}

  /**
   * Creates a new empty {@link CdiBuilder} instance.
   *
   * @param options - Optional default scope and custom contextual scope hierarchy/proxy settings.
   */
  /* @__NO_SIDE_EFFECTS__ */
  public static create(options?: CdiBuilderOptions): CdiBuilder<never, never> {
    return new CdiBuilder(new ZeroCodegenRegistry(options?.defaultScope, options?.scopes, options?.startupMode));
  }

  /**
   * Binds `contract` to `impl`, statically verifying `deps` against `ConstructorParameters<ImplCtor>`.
   *
   * @param contract - Target `CdiContract` or base class token.
   * @param impl - Concrete implementation class constructor.
   * @param rest - Constructor dependency tuple (optional when zero-arg) and optional binding metadata.
   */
  public bind<
    ContractType extends object,
    ImplCtor extends ConcreteConstructor<ContractType>,
    const Deps extends DepsTupleFor<InferCtorParams<ImplCtor>> = [] & DepsTupleFor<InferCtorParams<ImplCtor>>
  >(
    contract: InjectableToken<ContractType>,
    impl: ImplCtor,
    ...rest: [] extends InferCtorParams<ImplCtor>
      ? [deps?: Deps, options?: ZeroCodegenBindOptions]
      : [deps: Deps, options?: ZeroCodegenBindOptions]
  ): CdiBuilder<
    Provided | InvariantTokenTag<ContractType>,
    Exclude<Missing | RequiredTagsFromDeps<Deps>, Provided | InvariantTokenTag<ContractType>>
  > {
    this.registry.bindClassImpl(contract, impl, (rest[0] ?? []) as readonly RuntimeDepInput[], rest[1]);
    return this as unknown as CdiBuilder<
      Provided | InvariantTokenTag<ContractType>,
      Exclude<Missing | RequiredTagsFromDeps<Deps>, Provided | InvariantTokenTag<ContractType>>
    >;
  }

  /**
   * Binds a concrete class `impl` directly to itself, statically verifying `deps` against `ConstructorParameters<ImplCtor>`.
   *
   * @param impl - Concrete bean class constructor.
   * @param rest - Constructor dependency tuple (optional when zero-arg) and optional binding metadata.
   */
  public bindClass<
    ImplCtor extends ConcreteConstructor<object>,
    const Deps extends DepsTupleFor<InferCtorParams<ImplCtor>> = [] & DepsTupleFor<InferCtorParams<ImplCtor>>
  >(
    impl: ImplCtor,
    ...rest: [] extends InferCtorParams<ImplCtor>
      ? [deps?: Deps, options?: ZeroCodegenBindOptions]
      : [deps: Deps, options?: ZeroCodegenBindOptions]
  ): CdiBuilder<
    Provided | InvariantTokenTag<InstanceType<ImplCtor>>,
    Exclude<Missing | RequiredTagsFromDeps<Deps>, Provided | InvariantTokenTag<InstanceType<ImplCtor>>>
  > {
    this.registry.bindClassImpl(impl, impl, (rest[0] ?? []) as readonly RuntimeDepInput[], rest[1]);
    return this as unknown as CdiBuilder<
      Provided | InvariantTokenTag<InstanceType<ImplCtor>>,
      Exclude<Missing | RequiredTagsFromDeps<Deps>, Provided | InvariantTokenTag<InstanceType<ImplCtor>>>
    >;
  }

  /**
   * Binds `token` to a synchronous factory function receiving resolved `deps` followed by the owning {@link ContainerScope}.
   *
   * @param token - Target contract or class token.
   * @param deps - Dependency tokens/modifiers injected into `factory`.
   * @param factory - Factory callback returning the bound instance.
   * @param options - Optional scope, qualifier, priority, and `dispose` teardown callback.
   */
  public bindFactory<BeanType, const Deps extends readonly AnyDepSlot[]>(
    token: InjectableToken<BeanType>,
    deps: Deps,
    factory: (
      ...args: [...ResolvedDepsTuple<Deps>, ContainerScope<Record<string, unknown>, Record<string, never>>]
    ) => BeanType,
    options?: ZeroCodegenFactoryOptions<BeanType>
  ): CdiBuilder<
    Provided | InvariantTokenTag<BeanType>,
    Exclude<Missing | RequiredTagsFromDeps<Deps>, Provided | InvariantTokenTag<BeanType>>
  > {
    this.registry.bindFactoryImpl(
      token,
      deps as readonly RuntimeDepInput[],
      factory as (...args: unknown[]) => unknown,
      options as ZeroCodegenFactoryOptions<unknown> | undefined
    );
    return this as unknown as CdiBuilder<
      Provided | InvariantTokenTag<BeanType>,
      Exclude<Missing | RequiredTagsFromDeps<Deps>, Provided | InvariantTokenTag<BeanType>>
    >;
  }

  /**
   * Binds `token` to a pre-constructed constant value in `'singleton'` scope.
   *
   * @param token - Target contract or class token.
   * @param value - Constant value bound to `token`.
   * @param options - Optional qualifier or disambiguation metadata.
   */
  public bindValue<BeanType>(
    token: InjectableToken<BeanType>,
    value: BeanType,
    options?: ZeroCodegenBindOptions
  ): CdiBuilder<Provided | InvariantTokenTag<BeanType>, Exclude<Missing, Provided | InvariantTokenTag<BeanType>>> {
    this.registry.bindValueImpl(token, value, options);
    return this as unknown as CdiBuilder<
      Provided | InvariantTokenTag<BeanType>,
      Exclude<Missing, Provided | InvariantTokenTag<BeanType>>
    >;
  }

  /**
   * Registers a JSR-365 `@Decorator()` wrapper around `contract`, passing the inner delegate as argument `0`
   * and statically verifying additional constructor parameters against `deps`.
   *
   * @param contract - Decorated contract token.
   * @param decoratorCtor - Decorator class constructor accepting the inner delegate first.
   * @param rest - Extra constructor dependency tuple (after the inner delegate) and optional priority override.
   */
  public decorate<
    ContractType extends object,
    DecoratorCtor extends ConcreteConstructor<ContractType>,
    const Deps extends DepsTupleFor<TailParams<InferCtorParams<DecoratorCtor>>> = [] &
      DepsTupleFor<TailParams<InferCtorParams<DecoratorCtor>>>
  >(
    contract: InjectableToken<ContractType>,
    decoratorCtor: DecoratorCtor,
    ...rest: [] extends TailParams<InferCtorParams<DecoratorCtor>>
      ? [deps?: Deps, options?: DecorateBindOptions]
      : [deps: Deps, options?: DecorateBindOptions]
  ): CdiBuilder<Provided, Exclude<Missing | RequiredTagsFromDeps<Deps>, Provided>> {
    this.registry.addDecoratorImpl(
      contract,
      decoratorCtor,
      (rest[0] ?? []) as readonly RuntimeDepInput[],
      rest[1]?.priority
    );
    return this as unknown as CdiBuilder<Provided, Exclude<Missing | RequiredTagsFromDeps<Deps>, Provided>>;
  }

  /**
   * Registers a `MethodInterceptor` implementation for `@UseInterceptor` / `bindInterceptor` annotations
   * and optional programmatic `targets`.
   *
   * @param interceptor - Interceptor class constructor.
   * @param rest - Interceptor dependency tuple and optional programmatic target/method configuration.
   */
  public intercept<
    OptionsType,
    InterceptorCtor extends ConcreteConstructor<MethodInterceptor<OptionsType>>,
    const Deps extends DepsTupleFor<InferCtorParams<InterceptorCtor>> = [] &
      DepsTupleFor<InferCtorParams<InterceptorCtor>>
  >(
    interceptor: InterceptorCtor,
    ...rest: [] extends InferCtorParams<InterceptorCtor>
      ? [config?: InterceptBindConfig<OptionsType, Deps>]
      : [config: InterceptBindConfig<OptionsType, Deps> & { readonly deps: Deps }]
  ): CdiBuilder<Provided, Exclude<Missing | RequiredTagsFromDeps<Deps>, Provided>> {
    const config = rest[0];
    this.registry.addInterceptorImpl(
      interceptor as ConcreteConstructor<MethodInterceptor<unknown>>,
      (config?.deps ?? []) as readonly RuntimeDepInput[],
      config?.targets,
      config?.methods,
      config?.options
    );
    return this as unknown as CdiBuilder<Provided, Exclude<Missing | RequiredTagsFromDeps<Deps>, Provided>>;
  }

  /**
   * Validates the registered bean graph synchronously and returns a ready-to-use {@link BuiltContainer}.
   * Blocked at compile time with {@link UnsatisfiedDependenciesError} if `Missing` is not `never`.
   */
  public buildSync(
    this: [Missing] extends [never] ? CdiBuilder<Provided, never> : UnsatisfiedDependenciesError<Missing>
  ): BuiltContainer<Provided> {
    const self = this as CdiBuilder<Provided, never>;
    return new BuiltScope(self.registry, self.registry.createRootScope({ passiveStartup: true }));
  }

  /**
   * Validates the registered bean graph, instantiates `@PostConstruct()` singletons, orchestrates `@Startup()` phases,
   * and resolves to a warm {@link BuiltContainer}.
   * Blocked at compile time with {@link UnsatisfiedDependenciesError} if `Missing` is not `never`.
   *
   * @param options - Optional bootstrap execution overrides (`startupMode`).
   */
  public async boot(
    this: [Missing] extends [never] ? CdiBuilder<Provided, never> : UnsatisfiedDependenciesError<Missing>,
    options?: BootContainerOptions
  ): Promise<BuiltContainer<Provided>> {
    const self = this as CdiBuilder<Provided, never>;
    const rootScope = self.registry.createRootScope();
    await self.registry.warmSingletons(rootScope, options?.startupMode);
    return new BuiltScope(self.registry, rootScope);
  }
}
