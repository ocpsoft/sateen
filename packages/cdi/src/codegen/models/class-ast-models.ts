/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BeanScope, MapKeyValue, ObserverReception } from '../../types';
import type {
  AstSourceSpan,
  ParsedConstructorParam,
  ParsedCustomDecoratorUsage,
  ParsedMemberInjection,
  ParsedTypeExpr
} from './type-expr-models';

/**
 * Static syntax-level summary of a contract interface or class's own declared public surface,
 * used by `AsyncContractInspector` to determine 100%-async lazy proxy eligibility without invoking `TypeChecker` on the fast path.
 */
export type ParsedContractSurfaceSummary = {
  /**
   * Sorted public method names declared directly on this type that syntactically return `Promise<...>` or `PromiseLike<...>`.
   */
  readonly asyncMethods: readonly string[];

  /**
   * Sorted public data properties, getters, setters, synchronous/`void` methods, or index/call signatures declared directly on this type.
   */
  readonly nonAsyncMembers: readonly string[];

  /**
   * Sorted public method names whose return type requires `TypeChecker` resolution (for example omitted return types, type parameters, or type aliases).
   */
  readonly unresolvedMethods?: readonly string[];
};

/**
 * Factory creation method signature extracted from an `@AssistedFactory()` abstract class or `/** @assistedFactory *\/` interface.
 */
export type ParsedAssistedFactoryMethod = {
  /**
   * Declared factory method identifier.
   */
  readonly methodName: string;

  /**
   * Ordered caller-supplied parameters on the factory method signature.
   */
  readonly params: readonly ParsedConstructorParam[];

  /**
   * Declared return type expression targeting the assisted bean class (`undefined` when omitted or `void`).
   */
  readonly returnType?: ParsedTypeExpr;

  /**
   * Optional AST character span of this factory method declaration in its source file.
   */
  readonly span?: AstSourceSpan;
};

/**
 * Static AST representation of an `interface` declaration and its generic heritage clauses.
 */
export type ParsedInterfaceInfo = {
  /**
   * Interface declaration identifier.
   */
  readonly name: string;

  /**
   * Ordered generic type parameter names declared on the interface (`['T']` for `interface Repository<T>`).
   */
  readonly typeParameters: readonly string[];

  /**
   * Parent interface type expressions declared in `extends ...` clauses.
   */
  readonly supertypes: readonly ParsedTypeExpr[];

  /**
   * Entrypoint slice names attached via `/** @containerRoot <name?> *\/` JSDoc tags on this interface.
   */
  readonly containerRoots: readonly string[];

  /**
   * True when an exported unqualified `defineContract<Interface>('Interface')` companion value is declared alongside this interface.
   */
  readonly hasContractToken?: boolean;

  /**
   * True when the declaring module also defines a runtime value binding (variable, function, class, enum, or non-ambient namespace) with the same identifier as this interface.
   */
  readonly hasValueDeclaration?: boolean;

  /**
   * True when marked with a `/** @assistedFactory *\/` JSDoc tag.
   */
  readonly assistedFactory?: boolean;

  /**
   * Method signatures declared on this interface when `assistedFactory === true`.
   */
  readonly assistedFactoryMethods?: readonly ParsedAssistedFactoryMethod[];

  /**
   * Ordered method signature names declared directly on this interface, used for structural `Did-You-Mean` diagnostics.
   */
  readonly methodNames?: readonly string[];

  /**
   * Static public-member surface summary used by `AsyncContractInspector`.
   */
  readonly surfaceSummary?: ParsedContractSurfaceSummary;

  /**
   * Optional AST character span of the interface declaration identifier.
   */
  readonly nameSpan?: AstSourceSpan;
};

/**
 * Direct class-level `@UseInterceptor(...)` or `/** @useInterceptor ... *\/` binding on a parsed class.
 */
export type ParsedClassInterceptor = {
  /**
   * Local identifier of the `MethodInterceptor` class.
   */
  readonly interceptorIdent: string;

  /**
   * Raw TypeScript source expression of the options argument, if supplied.
   */
  readonly optionsExpression?: string;

  /**
   * Reason this member cannot be intercepted by subclassing (`'private'`, `'static'`, or `'field'`), if invalid.
   */
  readonly invalidTargetReason?: 'private' | 'static' | 'field';

  /**
   * True when attached to a `@Produces()` member rather than a host business method.
   */
  readonly isProduces?: boolean;

  /**
   * Optional AST character span of the decorated member or decorator site.
   */
  readonly span?: AstSourceSpan;
};

/**
 * Method-level interceptor usage extracted from a parsed class method.
 */
export type ParsedMethodInterceptor = {
  /**
   * Name of the decorated method on the bean class.
   */
  readonly methodName: string;

  /**
   * Whether the method has a `private` or `#private` visibility modifier.
   */
  readonly nonInterceptableVisibility: boolean;

  /**
   * Local identifier of either the `MethodInterceptor` class (for `@UseInterceptor`) or bound decorator factory (`bindInterceptor`).
   */
  readonly decoratorOrInterceptorIdent: string;

  /**
   * Whether `decoratorOrInterceptorIdent` came from `@UseInterceptor(Ident, opts)` directly (`true`) or a custom `@BoundDecorator(opts)` (`false`).
   */
  readonly directUseInterceptor: boolean;

  /**
   * Raw TypeScript source expression of the options argument, if supplied.
   */
  readonly optionsExpression?: string;

  /**
   * Reason this member cannot be intercepted by subclassing (`'private'`, `'static'`, or `'field'`), if invalid.
   */
  readonly invalidTargetReason?: 'private' | 'static' | 'field';

  /**
   * True when attached to a `@Produces()` member rather than a host business method.
   */
  readonly isProduces?: boolean;

  /**
   * Optional AST character span of the decorated member or decorator site.
   */
  readonly span?: AstSourceSpan;
};

/**
 * Event observer method extracted from `@Observes()`, `@ObservesAsync()`, `/** @observes *\/`, or `/** @observesAsync *\/`.
 */
export type ParsedObserverMethod = {
  /**
   * Name of the observer method on the bean class.
   */
  readonly methodName: string;

  /**
   * Event payload type expression read from the first parameter.
   */
  readonly eventType: ParsedTypeExpr;

  /**
   * Optional `@Named` or joined multi-qualifier key extracted from the first parameter.
   */
  readonly qualifier?: string;

  /**
   * Canonical sorted qualifier set extracted from the first parameter.
   */
  readonly qualifiers?: readonly string[];

  /**
   * True when `Qualified<EventType, TypeAlias>` on the first parameter requires `TypeChecker` expansion.
   */
  readonly hasUnresolvedQualifierAlias?: boolean;

  /**
   * Conditional reception policy (`'ALWAYS'` or `'IF_EXISTS'`).
   */
  readonly reception: ObserverReception;

  /**
   * True when declared via `@ObservesAsync()` or `/** @observesAsync *\/`.
   */
  readonly asyncOnly: boolean;

  /**
   * Optional method-level `@Priority(n)` override for observer ordering.
   */
  readonly priority?: number;

  /**
   * Additional DI-injected parameters after the event payload parameter (JSR-365 §10.4.4).
   */
  readonly extraParams: readonly ParsedConstructorParam[];
};

/**
 * `@Produces()` method, getter, or field extracted from a host bean class.
 */
export type ParsedProducerMember = {
  /**
   * Declared method, getter, or field identifier on the host class.
   */
  readonly memberName: string;

  /**
   * Structural member kind (`'method'`, `'getter'`, or `'field'`).
   */
  readonly memberKind: 'method' | 'getter' | 'field';

  /**
   * Whether the producer method is `async` (unwrapping `Promise<BeanType>` as an async-only bean).
   */
  readonly isAsync: boolean;

  /**
   * Produced bean type expression (`undefined` when untyped, `void`, or invalid `async` non-`Promise`).
   */
  readonly producedType?: ParsedTypeExpr;

  /**
   * True when the `@Produces()` method, getter, or field omitted an explicit TypeScript type annotation (`member.type === undefined`).
   */
  readonly hasOmittedType?: boolean;

  /**
   * True when illegally combined with `@Inject`, `@PostConstruct`, `@PreDestroy`, `@Observes`, `@ObservesAsync`, or `@Disposes`.
   */
  readonly hasConflictingLifecycleDecorator: boolean;

  /**
   * Explicit scope annotation (`@Singleton`, `@Scoped`, etc.) placed on the producer member, if any.
   */
  readonly explicitScope?: BeanScope;

  /**
   * Whether `{ proxy: true }` was passed to `@RequestScoped(...)` or `@SessionScoped(...)` on this producer member.
   */
  readonly explicitScopeProxy?: boolean;

  /**
   * Optional hierarchical parent scope declared via `{ parent: '...' }` on `@RequestScoped(...)` or `@SessionScoped(...)` on this producer member.
   */
  readonly explicitScopeParent?: string;

  /**
   * Unresolved custom decorator usages (such as `defineScope` or `defineStereotype`) placed on the producer member.
   */
  readonly customDecorators: readonly ParsedCustomDecoratorUsage[];

  /**
   * Optional AST spans of custom decorators placed on the producer member, keyed by qualified decorator identifier.
   */
  readonly customDecoratorSpans?: Readonly<Record<string, AstSourceSpan>>;

  /**
   * Optional `@Startup(...)` or `/** @startup ... *\/` annotation extracted on this producer member.
   */
  readonly startup?: {
    /** Explicit startup phase identifier (`'blocking'` by default). */
    readonly phase: string;
    /** Optional activation delay in milliseconds. */
    readonly delayMs?: number;
    /** Optional maximum idle wait timeout in milliseconds. */
    readonly timeoutMs?: number;
    /** Optional lexical event class or `CdiContract` identifier passed to `onEvent`. */
    readonly onEventIdent?: string;
    /** Optional string channel literal passed to `onEvent`. */
    readonly onEventChannel?: string;
    /** Explicit opt-in allowing deferred startup without `@Lazy()`. */
    readonly eagerBundle?: boolean;
    /** Optional serialized JSON custom options literal extracted from JSDoc `@startup`. */
    readonly optionsLiteralJson?: string;
    /** Source span of the `@Startup` decorator or `@startup` JSDoc tag. */
    readonly span?: AstSourceSpan;
  };

  /**
   * Optional AST span of the producer member declaration.
   */
  readonly span?: AstSourceSpan;

  /**
   * Optional `@Named` or canonical structured `@Qualifier` string attached to the producer member.
   */
  readonly qualifier?: string;

  /**
   * Canonical sorted qualifier set attached directly to the producer member via `@Named` / `@Qualifier`.
   */
  readonly qualifiers?: readonly string[];

  /**
   * Whether `@Default()` or `/** @defaultQualifier *\/` was explicitly stacked on this producer member.
   */
  readonly explicitDefault?: boolean;

  /**
   * Optional `@MapKey(...)` literal value attached to the producer member.
   */
  readonly mapKey?: MapKeyValue;

  /**
   * Optional `@Profile(...)` environment activation rules attached to the producer member.
   */
  readonly profiles?: readonly string[];

  /**
   * Whether marked with `@Primary()`.
   */
  readonly primary: boolean;

  /**
   * Whether marked with `@Alternative()`.
   */
  readonly alternative: boolean;

  /**
   * Optional `@Priority(n)` value placed on the producer member.
   */
  readonly priority?: number;

  /**
   * Whether marked with `@Lazy()`.
   */
  readonly lazy: boolean;

  /**
   * Restricted bean type expressions specified via `@Typed<...>()` / `@Typed(...)` / `/** @typed ... *\/`, if present.
   */
  readonly typed?: readonly ParsedTypeExpr[];

  /**
   * DI-injected parameters when `memberKind === 'method'`.
   */
  readonly params: readonly ParsedConstructorParam[];
};

/**
 * `@Disposes()` method extracted from a host bean class.
 */
export type ParsedDisposerMethod = {
  /**
   * Declared disposer method identifier on the host class.
   */
  readonly methodName: string;

  /**
   * Disposed parameter type expression from parameter 0 (`undefined` when 0 parameters or untyped).
   */
  readonly disposedType?: ParsedTypeExpr;

  /**
   * Optional `@Named` or joined multi-qualifier key extracted from parameter 0.
   */
  readonly qualifier?: string;

  /**
   * Canonical sorted qualifier set extracted from parameter 0.
   */
  readonly qualifiers?: readonly string[];

  /**
   * True when `Qualified<Type, TypeAlias>` on parameter 0 requires `TypeChecker` expansion.
   */
  readonly hasUnresolvedQualifierAlias?: boolean;

  /**
   * True when illegally combined with `@Produces`, `@PostConstruct`, `@PreDestroy`, `@Observes`, or `@ObservesAsync`.
   */
  readonly hasConflictingLifecycleDecorator: boolean;

  /**
   * Additional DI-injected parameters after the disposed parameter (JSR-365 §3.3.6).
   */
  readonly extraParams: readonly ParsedConstructorParam[];
};

/**
 * JSR-365 §3.9 `@Inject()` or `/** @inject *\/` initializer method extracted from a class declaration.
 */
export type ParsedInitializerMethod = {
  /**
   * Declared method identifier on the bean class.
   */
  readonly methodName: string;

  /**
   * Ordered DI-injected parameters declared on the initializer method.
   */
  readonly params: readonly ParsedConstructorParam[];

  /**
   * Conflicting CDI method annotation (`'@Produces()'`, `'@Disposes()'`, `'@Observes()'`, or `'@ObservesAsync()'`) when illegally combined with `@Inject()`.
   */
  readonly conflictingAnnotation?: string;

  /**
   * Source span of the `@Inject()` decorator (or method identifier for `/** @inject *\/`) for IDE diagnostic reporting (`96508`).
   */
  readonly span: AstSourceSpan;
};

/**
 * Complete static AST representation of a class declaration inside a TypeScript source file.
 */
export type ParsedClassInfo = {
  /**
   * Class declaration identifier.
   */
  readonly name: string;

  /**
   * Absolute path of the containing source file.
   */
  readonly filePath: string;

  /**
   * Optional AST character span of the class declaration identifier.
   */
  readonly nameSpan?: AstSourceSpan;

  /**
   * Whether the class carries an `export` modifier at module top level.
   */
  readonly exported: boolean;

  /**
   * Whether the class carries the `abstract` modifier.
   */
  readonly isAbstract: boolean;

  /**
   * Ordered generic type parameter names declared on the class (`['T']` for `class MemoryCache<T>`).
   */
  readonly typeParameters: readonly string[];

  /**
   * Explicit scope annotation (`@Singleton`, `@ApplicationScoped`, `@Dependent`, `@Scoped`, or JSDoc equivalent), if present.
   */
  readonly explicitScope?: BeanScope;

  /**
   * Whether `{ proxy: true }` was passed to `@RequestScoped(...)` or `@SessionScoped(...)` on this class.
   */
  readonly explicitScopeProxy?: boolean;

  /**
   * Optional hierarchical parent scope declared via `{ parent: '...' }` on `@RequestScoped(...)` or `@SessionScoped(...)` on this class.
   */
  readonly explicitScopeParent?: string;

  /**
   * Whether marked with `@AssistedFactory()` or `/** @assistedFactory *\/`.
   */
  readonly assistedFactory?: boolean;

  /**
   * Abstract factory methods declared on this class when `assistedFactory === true`.
   */
  readonly assistedFactoryMethods?: readonly ParsedAssistedFactoryMethod[];

  /**
   * Whether the class carries any explicit CDI annotation, stereotype, or JSDoc tag.
   */
  readonly annotated: boolean;

  /**
   * Optional class-level qualifier from `@Named('...')`, `@Qualifier({...})`, or JSDoc equivalent.
   */
  readonly qualifier?: string;

  /**
   * Canonical sorted class-level qualifier set from stacked `@Named(...)` and `@Qualifier({...})` annotations.
   */
  readonly qualifiers?: readonly string[];

  /**
   * Whether `@Default()` or `/** @defaultQualifier *\/` was explicitly stacked on this class.
   */
  readonly explicitDefault?: boolean;

  /**
   * Optional `@MapKey(...)` literal value attached to this class.
   */
  readonly mapKey?: MapKeyValue;

  /**
   * Optional `@Profile(...)` environment activation rules attached to this class.
   */
  readonly profiles?: readonly string[];

  /**
   * Whether marked with `@Primary()` or `/** @primary *\/`.
   */
  readonly primary: boolean;

  /**
   * Whether marked with `@Alternative()` or `/** @alternative *\/`.
   */
  readonly alternative: boolean;

  /**
   * Numeric priority from `@Priority(n)` or `/** @priority n *\/` (defaults to `0`).
   */
  readonly priority: number;

  /**
   * Whether `@Priority(n)` or `/** @priority n *\/` was explicitly declared on this class.
   */
  readonly hasExplicitPriority: boolean;

  /**
   * Whether marked with `@Decorator()` or `/** @decorator *\/`.
   */
  readonly decorator: boolean;

  /**
   * Entrypoint slice names attached via `@ContainerRoot(name?)` or `/** @containerRoot <name?> *\/` on this class.
   */
  readonly containerRoots: readonly string[];

  /**
   * Whether marked with `@Lazy()` or `/** @lazy *\/`.
   */
  readonly lazy: boolean;

  /**
   * Whether excluded from bean discovery via `@Vetoed()` or `/** @vetoed *\/`.
   */
  readonly vetoed: boolean;

  /**
   * Whether marked with `@Specializes()` or `/** @specializes *\/`.
   */
  readonly specializes: boolean;

  /**
   * Restricted bean type expressions from `@Typed<...>()` / `@Typed(...)` / `/** @typed ... *\/`, if present.
   */
  readonly typed?: readonly ParsedTypeExpr[];

  /**
   * Custom class-level decorator usages (`defineScope`, `defineStereotype`, or `bindInterceptor`) in declaration order.
   */
  readonly customClassDecorators: readonly ParsedCustomDecoratorUsage[];

  /**
   * Optional AST spans of custom class-level decorators keyed by qualified decorator identifier.
   */
  readonly customDecoratorSpans?: Readonly<Record<string, AstSourceSpan>>;

  /**
   * Optional `@Startup(...)` or `/** @startup ... *\/` annotation extracted on this class.
   */
  readonly startup?: {
    /** Explicit startup phase identifier (`'blocking'` by default). */
    readonly phase: string;
    /** Optional activation delay in milliseconds. */
    readonly delayMs?: number;
    /** Optional maximum idle wait timeout in milliseconds. */
    readonly timeoutMs?: number;
    /** Optional lexical event class or `CdiContract` identifier passed to `onEvent`. */
    readonly onEventIdent?: string;
    /** Optional string channel literal passed to `onEvent`. */
    readonly onEventChannel?: string;
    /** Explicit opt-in allowing deferred startup without `@Lazy()`. */
    readonly eagerBundle?: boolean;
    /** Optional serialized JSON custom options literal extracted from JSDoc `@startup`. */
    readonly optionsLiteralJson?: string;
    /** Source span of the `@Startup` decorator or `@startup` JSDoc tag. */
    readonly span?: AstSourceSpan;
  };

  /**
   * Ordered class-level decorator names attached to this class declaration (both built-in CDI and external framework/custom decorators).
   */
  readonly classDecoratorNames?: readonly string[];

  /**
   * Direct class-level `@UseInterceptor(...)` or `/** @useInterceptor ... *\/` bindings in declaration order.
   */
  readonly classInterceptors: readonly ParsedClassInterceptor[];

  /**
   * Direct `extends` superclass type expression when present.
   */
  readonly extendsType?: ParsedTypeExpr;

  /**
   * Interfaces listed in `implements ...` clauses, plus superclass in `extends ...` if present.
   */
  readonly supertypes: readonly ParsedTypeExpr[];

  /**
   * Whether the class explicitly declares a `constructor(...)` implementation.
   */
  readonly hasExplicitConstructor: boolean;

  /**
   * Ordered implementation constructor parameters.
   */
  readonly constructorParams: readonly ParsedConstructorParam[];

  /**
   * Parameter names on the implementation constructor that declare a JavaScript default initializer (`param = defaultExpr`).
   */
  readonly defaultConstructorParams?: readonly string[];

  /**
   * Ordered constructor-less field injections declared directly on this class.
   */
  readonly memberInjections: readonly ParsedMemberInjection[];

  /**
   * Ordered JSR-365 §3.9 `@Inject()` / `/** @inject *\/` initializer methods declared directly on this class.
   */
  readonly initializerMethods: readonly ParsedInitializerMethod[];

  /**
   * Public/protected non-lifecycle, non-observer, non-producer, non-disposer instance methods eligible for class-level interception.
   */
  readonly interceptableMethods: readonly string[];

  /**
   * Methods marked with `@PostConstruct()`.
   */
  readonly postConstructMethods: readonly string[];

  /**
   * Subset of `postConstructMethods` declared `async` or returning `Promise<...>`.
   */
  readonly asyncPostConstructMethods: readonly string[];

  /**
   * Methods marked with `@PreDestroy()`.
   */
  readonly preDestroyMethods: readonly string[];

  /**
   * Methods marked with `@Observes()` or `@ObservesAsync()`.
   */
  readonly observerMethods: readonly ParsedObserverMethod[];

  /**
   * `@Produces()` methods, getters, and fields declared on this class.
   */
  readonly producers: readonly ParsedProducerMember[];

  /**
   * `@Disposes()` methods declared on this class.
   */
  readonly disposers: readonly ParsedDisposerMethod[];

  /**
   * Method-level interceptor usages.
   */
  readonly methodInterceptors: readonly ParsedMethodInterceptor[];

  /**
   * Static public-member surface summary used by `AsyncContractInspector` when this class is injected directly as a contract.
   */
  readonly surfaceSummary?: ParsedContractSurfaceSummary;
};
