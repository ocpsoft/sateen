/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { QualifierRecord } from '../../types';

/**
 * Canonical identifier (`<absoluteFilePath>#<exportedOrLocalName>`) uniquely naming a TypeScript declaration or parameterized specialization.
 */
export type SymbolId = string;

/**
 * UTF-16 character offset and length of an AST node within its enclosing source file.
 */
export type AstSourceSpan = {
  /**
   * Zero-based start offset in the source file.
   */
  readonly start: number;

  /**
   * Character length of the AST node.
   */
  readonly length: number;
};

/**
 * Recursive syntax-level TypeScript type expression extracted from constructors, member fields, heritage clauses, externals, producers, and observers.
 */
export type ParsedTypeExpr =
  | {
      /**
       * Named class, interface, type alias, or type parameter reference (`Repository<User>`).
       */
      readonly kind: 'ref';

      /**
       * Local identifier name written in source code.
       */
      readonly name: string;

      /**
       * Recursive generic type arguments (`[]` when unparameterized).
       */
      readonly typeArgs: readonly ParsedTypeExpr[];
    }
  | {
      /**
       * Array or `ReadonlyArray` type (`User[]` or `readonly User[]`).
       */
      readonly kind: 'array';

      /**
       * Element type expression.
       */
      readonly elementType: ParsedTypeExpr;

      /**
       * Whether the array is marked `readonly` or `ReadonlyArray`.
       */
      readonly readonly: boolean;
    }
  | {
      /**
       * Tuple type (`[string, Order]` or `readonly [string, Order]`).
       */
      readonly kind: 'tuple';

      /**
       * Ordered tuple element type expressions.
       */
      readonly elements: readonly ParsedTypeExpr[];

      /**
       * Whether the tuple is marked `readonly`.
       */
      readonly readonly: boolean;
    }
  | {
      /**
       * Union type (`User | Guest`).
       */
      readonly kind: 'union';

      /**
       * Constituent union member type expressions.
       */
      readonly types: readonly ParsedTypeExpr[];
    }
  | {
      /**
       * String, numeric, or boolean literal type (`'usd'`, `1`, `true`).
       */
      readonly kind: 'literal';

      /**
       * Canonical literal text.
       */
      readonly literalText: string;
    }
  | {
      /**
       * Built-in primitive or structural fallback type (`string`, `number`, `boolean`, `bigint`, `symbol`).
       */
      readonly kind: 'primitive';

      /**
       * Primitive keyword or normalized structural text.
       */
      readonly name: string;
    };

/**
 * Alias for {@link ParsedTypeExpr} representing an unresolved AST type reference.
 */
export type ParsedTypeRef = ParsedTypeExpr;

/**
 * Dependency injection shape extracted from a constructor parameter, method parameter, or class field in source AST.
 */
export type ParsedDependencyKind =
  | 'single'
  | 'provider'
  | 'asyncProvider'
  | 'delegate'
  | 'collection'
  | 'map'
  | 'event'
  | 'instance'
  | 'injectionPoint';

/**
 * Value wrapper mode inside a `ReadonlyMap<KeyType, ValueType>` multi-binding injection point.
 */
export type ParsedMapValueMode = 'eager' | 'provider' | 'asyncProvider';

/**
 * Single parameter dependency extracted from a constructor, `@Produces()` method, `@Disposes()` method, or `@Observes()` method.
 */
export type ParsedConstructorParam = {
  /**
   * Parameter identifier name.
   */
  readonly paramName: string;

  /**
   * Resolution mode (`single`, `provider`, `asyncProvider`, `delegate`, `collection`, `event`, `instance`, or `injectionPoint`).
   */
  readonly kind: ParsedDependencyKind;

  /**
   * Target class, interface, or event payload type expression.
   */
  readonly target: ParsedTypeExpr;

  /**
   * Optional string qualifier or joined multi-qualifier key extracted from `Named<Target, 'qualifier'>` / `Qualified<...>`.
   */
  readonly qualifier?: string;

  /**
   * Canonical sorted qualifier set extracted from stacked `Named<...>`, `Qualified<...>`, `Any<...>`, and `Default<...>` wrappers.
   */
  readonly qualifiers?: readonly string[];

  /**
   * Raw call-site structured qualifier attributes (including `@Nonbinding` entries) for `InjectionPoint.qualifierAttributes`.
   */
  readonly qualifierAttributes?: QualifierRecord;

  /**
   * Whether the parameter has a default value, `?` optional marker, or outer `| undefined` union.
   */
  readonly optional: boolean;

  /**
   * Whether `Provider<T | undefined>` or `AsyncProvider<T | undefined>` permits an inner `undefined` resolution.
   */
  readonly innerOptional: boolean;

  /**
   * Whether wrapped in `Assisted<T>` as a runtime caller-supplied factory argument rather than a container-resolved dependency.
   */
  readonly assisted?: boolean;

  /**
   * Whether the injection point requested a lazy client proxy via `Lazy<T>` or `@Lazy()`.
   */
  readonly isLazyProxy?: boolean;

  /**
   * Key type expression when `kind === 'map'` (`ReadonlyMap<KeyType, ValueType>`).
   */
  readonly mapKeyType?: ParsedTypeExpr;

  /**
   * Value resolution mode when `kind === 'map'` (`'eager'`, `'provider'`, or `'asyncProvider'`).
   */
  readonly mapValueMode?: ParsedMapValueMode;

  /**
   * True when `Qualified<Target, TypeAlias>` requires `TypeChecker` expansion to extract structured qualifier attributes.
   */
  readonly hasUnresolvedQualifierAlias?: boolean;

  /**
   * Optional lexical identifier of the runtime class or `CdiContract` value passed to `inject(Token, options?)`.
   */
  readonly contractTokenIdent?: string;

  /**
   * True when `inject(Token)` omitted both a property type annotation and an explicit `<TypeArg>`.
   */
  readonly fromTokenOnly?: boolean;

  /**
   * Optional AST character span of this parameter declaration in its source file.
   */
  readonly span?: AstSourceSpan;
};

/**
 * Custom decorator usage (`@MyScope()`, `@MyStereotype()`, or `@MyBoundQualifier(opts)`) on a class, producer member, or `@Inject()` field.
 */
export type ParsedCustomDecoratorUsage = {
  /**
   * Local identifier of the invoked custom decorator factory.
   */
  readonly ident: string;

  /**
   * Optional raw TypeScript expression passed as the first call argument.
   */
  readonly optionsExpression?: string;
};

/**
 * Constructor-less field injection entry extracted from `= inject(...)`, `@Inject()`, or `/** @inject *\/`.
 */
export type ParsedMemberInjection = {
  /**
   * Declared property or `#private` field identifier.
   */
  readonly memberName: string;

  /**
   * Wiring strategy: `'initializer'` when initialized via `= inject(...)`, or `'property'` for standalone `@Inject()` / `/** @inject *\/` fields.
   */
  readonly bindingMode: 'initializer' | 'property';

  /**
   * Resolution mode (`single`, `provider`, `asyncProvider`, `delegate`, `collection`, `event`, `instance`, or `injectionPoint`).
   */
  readonly kind: ParsedDependencyKind;

  /**
   * Target class, interface, or event payload type expression.
   */
  readonly target: ParsedTypeExpr;

  /**
   * Optional string qualifier or joined multi-qualifier key extracted from `Named<Target, 'qualifier'>` / `Qualified<...>`.
   */
  readonly qualifier?: string;

  /**
   * Canonical sorted qualifier set extracted from stacked `Named<...>`, `Qualified<...>`, `Any<...>`, and `Default<...>` wrappers.
   */
  readonly qualifiers?: readonly string[];

  /**
   * Raw call-site structured qualifier attributes (including `@Nonbinding` entries) for `InjectionPoint.qualifierAttributes`.
   */
  readonly qualifierAttributes?: QualifierRecord;

  /**
   * Whether the field is optional (`?`, outer `| undefined`, or `inject({ optional: true })`).
   */
  readonly optional: boolean;

  /**
   * Whether `Provider<T | undefined>` or `AsyncProvider<T | undefined>` permits an inner `undefined` resolution.
   */
  readonly innerOptional: boolean;

  /**
   * Whether wrapped in `Assisted<T>` as a runtime caller-supplied factory argument rather than a container-resolved dependency.
   */
  readonly assisted?: boolean;

  /**
   * Whether the injection point requested a lazy client proxy via `Lazy<T>` or `@Lazy()`.
   */
  readonly isLazyProxy?: boolean;

  /**
   * Key type expression when `kind === 'map'` (`ReadonlyMap<KeyType, ValueType>`).
   */
  readonly mapKeyType?: ParsedTypeExpr;

  /**
   * Value resolution mode when `kind === 'map'` (`'eager'`, `'provider'`, or `'asyncProvider'`).
   */
  readonly mapValueMode?: ParsedMapValueMode;

  /**
   * True when `Qualified<Target, TypeAlias>` requires `TypeChecker` expansion to extract structured qualifier attributes.
   */
  readonly hasUnresolvedQualifierAlias?: boolean;

  /**
   * Optional lexical identifier of the runtime class or `CdiContract` value passed to `inject(Token, options?)`.
   */
  readonly contractTokenIdent?: string;

  /**
   * True when `inject(Token)` omitted both a property type annotation and an explicit `<TypeArg>`.
   */
  readonly fromTokenOnly?: boolean;

  /**
   * Custom decorator usages stacked on the field (for example reusable `defineQualifier(...)` decorators).
   */
  readonly customDecorators: readonly ParsedCustomDecoratorUsage[];

  /**
   * Optional AST character span of this field declaration in its source file.
   */
  readonly span?: AstSourceSpan;
};
