/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BeanScope, QualifierRecord } from '../../types';
import type { ParsedClassInfo, ParsedInterfaceInfo } from './class-ast-models';
import type { AstSourceSpan, ParsedTypeExpr, SymbolId } from './type-expr-models';

/**
 * Property entry extracted from an interface extending `CdiExternals` or `CdiScopeExternals<ScopeName>`.
 */
export type ParsedExternalProperty = {
  /**
   * Property key on the externals object.
   */
  readonly propertyName: string;

  /**
   * Target type expression of the external value.
   */
  readonly target: ParsedTypeExpr;

  /**
   * Optional string qualifier or joined multi-qualifier key from `Named<T, 'qualifier'>` / `Qualified<...>`.
   */
  readonly qualifier?: string;

  /**
   * Canonical sorted qualifier set extracted from `Named<...>` / `Qualified<...>` on this external property.
   */
  readonly qualifiers?: readonly string[];

  /**
   * Raw TypeScript type text for emission in generated external interfaces.
   */
  readonly rawTypeText: string;

  /**
   * Optional child contextual scope name when declared inside `extends CdiScopeExternals<'scopeName'>` (`undefined` for root `CdiExternals`).
   */
  readonly scope?: string;

  /**
   * Whether the property was declared optional (`prop?: T` or `prop: T | undefined`).
   */
  readonly optional?: boolean;
};

/**
 * Static `bindInterceptor(InterceptorClass, defaultOptions?)` declaration discovered in source AST.
 */
export type ParsedBoundInterceptorFactory = {
  /**
   * Exported or local constant name of the bound decorator factory.
   */
  readonly factoryName: string;

  /**
   * Local identifier of the target `MethodInterceptor` class passed to `bindInterceptor(...)`.
   */
  readonly interceptorIdent: string;

  /**
   * Optional raw TypeScript expression for default options.
   */
  readonly defaultOptionsExpression?: string;
};

/**
 * Static `defineQualifier<Spec>(optionsOrDefaults?)` custom qualifier decorator factory discovered in source AST.
 */
export type ParsedBoundQualifierFactory = {
  /**
   * Exported or local constant name of the custom qualifier decorator factory.
   */
  readonly factoryName: string;

  /**
   * Default structured qualifier attributes passed to `defineQualifier` (`{}` when omitted).
   */
  readonly defaults: QualifierRecord;

  /**
   * Optional `@Nonbinding` attribute keys stripped from candidate matching keys while retained in `InjectionPoint.qualifierAttributes`.
   */
  readonly nonbinding?: readonly string[];

  /**
   * Optional referenced `Spec` type alias or interface identifier passed to `defineQualifier<Spec>(...)`.
   */
  readonly specTypeName?: string;
};

/**
 * Static `defineStereotype({ ... })` declaration discovered in source AST.
 */
export type ParsedStereotypeDefinition = {
  /**
   * Exported or local constant name of the stereotype decorator factory.
   */
  readonly stereotypeName: string;

  /**
   * Default scope specified in the stereotype options, if any.
   */
  readonly scope?: BeanScope;

  /**
   * Whether `alternative: true` was set in the stereotype options.
   */
  readonly alternative: boolean;

  /**
   * Default numeric `priority` set in the stereotype options, if any.
   */
  readonly priority?: number;

  /**
   * Whether `lazy: true` was set in the stereotype options.
   */
  readonly lazy: boolean;

  /**
   * Whether `named: true` was set in the stereotype options.
   */
  readonly named: boolean;

  /**
   * Local identifiers of `MethodInterceptor` classes listed in `interceptors: [...]`.
   */
  readonly interceptorIdents: readonly string[];
};

/**
 * Static `defineContract<T>(contractName, options?)` companion token declaration discovered in source AST.
 */
export type ParsedContractToken = {
  /**
   * Declared constant identifier (`'PurchaseGateway'` or `'PriorityPurchaseGateway'`).
   */
  readonly tokenName: string;

  /**
   * Canonical contract/interface name passed to `defineContract(...)`.
   */
  readonly contractName: string;

  /**
   * Optional `@Named` or joined multi-qualifier key extracted from `{ qualifier: ... }`.
   */
  readonly qualifier?: string;

  /**
   * Canonical sorted qualifier set extracted from `{ qualifier: ... }`.
   */
  readonly qualifiers?: readonly string[];

  /**
   * Optional explicit type argument passed to `defineContract<TargetType>(...)`.
   */
  readonly targetType?: ParsedTypeExpr;

  /**
   * Whether the companion constant declaration is exported from its declaring module.
   */
  readonly exported: boolean;
};

/**
 * Imported symbol binding inside a TypeScript module.
 */
export type ParsedImportBinding = {
  /**
   * Local alias inside this file.
   */
  readonly localName: string;

  /**
   * Imported export name in the target module (`'default'` or named symbol).
   */
  readonly importedName: string;

  /**
   * Module specifier string (`'./foo'`, `'@pkg/bar'`, etc.).
   */
  readonly moduleSpecifier: string;

  /**
   * True when imported via `import type { ... }` or an inline `import { type Foo }` specifier.
   */
  readonly typeOnly?: boolean;
};

/**
 * Re-export entry (`export * from '...'`, `export * as Ns from '...'`, or `export { A as B } from '...'`) inside a barrel module.
 */
export type ParsedReExport = {
  /**
   * Source module specifier string.
   */
  readonly moduleSpecifier: string;

  /**
   * Re-export form: `'wildcard'` (`export * from`), `'namespace'` (`export * as Ns from`), or `'named'` (`export { A } from`).
   */
  readonly kind: 'wildcard' | 'named' | 'namespace';

  /**
   * True when declared as a module-level `export type ... from '...'` statement.
   */
  readonly typeOnly?: boolean;

  /**
   * Exported namespace identifier when `kind === 'namespace'` (`export * as Billing from './billing'`).
   */
  readonly namespaceExportName?: string;

  /**
   * Exported alias -> original symbol mappings when `kind === 'named'`.
   */
  readonly mappings?: readonly {
    /**
     * Publicly exported symbol name exposed by this barrel module.
     */
    readonly exportedName: string;

    /**
     * Original symbol name imported from `moduleSpecifier`.
     */
    readonly localOrImportedName: string;

    /**
     * True when exported via `export type { Foo }` or inline `export { type Foo }`.
     */
    readonly typeOnly?: boolean;
  }[];
};

/**
 * External host injection helper kind (`@angular/core` `inject` or `@sateen/plugin-angular` `injectLazy` / `injectLazySignal`).
 */
export type ConsumerInjectionFnKind = 'inject' | 'injectLazy' | 'injectLazySignal';

/**
 * External consumer injection call site (`inject(Repository<Order>)`, `inject<Repository<Invoice>>()`, `injectLazy(...)`, `injectLazySignal(...)`)
 * extracted from scanned workspace files to drive generic specialization demand and Angular bridge validation.
 */
export type ParsedConsumerInjection = {
  /**
   * Invoked injection helper kind (`'inject'`, `'injectLazy'`, or `'injectLazySignal'`).
   */
  readonly fnKind: ConsumerInjectionFnKind;

  /**
   * Requested contract or bean type expression (`PaymentGateway`, `Repository<Order>`).
   */
  readonly target: ParsedTypeExpr;

  /**
   * Local identifier referenced in value-token position (`'PaymentGateway'`, `'Repository'`), omitted for type-only `inject<T>()` calls.
   */
  readonly valueTokenIdent?: string;

  /**
   * Optional `@Named` or canonical structured qualifier string extracted from call options or `Named<...>` / `Qualified<...>`.
   */
  readonly qualifier?: string;

  /**
   * Optional canonical sorted qualifier set extracted from the call site.
   */
  readonly qualifiers?: readonly string[];

  /**
   * True when `{ optional: true }` or `| undefined` was specified at the call site.
   */
  readonly optional?: boolean;

  /**
   * True when `inject<AsyncProvider<T>>()` requested an asynchronous provider handle.
   */
  readonly isAsyncProvider?: boolean;

  /**
   * True when `inject<Lazy<T>>()` explicitly requested a lazy client proxy.
   */
  readonly isLazyProxy?: boolean;

  /**
   * Source span of the call expression for IDE and build diagnostics.
   */
  readonly span: AstSourceSpan;
};

/**
 * Parsed syntax summary of a single TypeScript file.
 */
export type ParsedSourceFile = {
  /**
   * Canonical absolute file path.
   */
  readonly filePath: string;

  /**
   * Imported bindings keyed by local identifier name.
   */
  readonly imports: ReadonlyMap<string, ParsedImportBinding>;

  /**
   * All top-level and nested class/interface/type/function/variable declaration names in this file.
   */
  readonly localDeclarations: ReadonlySet<string>;

  /**
   * Exported symbol names declared locally in this file (classes, interfaces, types, variables).
   */
  readonly localExports: ReadonlySet<string>;

  /**
   * Local export aliases (`export { OriginalName as ExportedAlias }`) mapping exported alias -> local declaration name.
   */
  readonly localExportAliases: ReadonlyMap<string, string>;

  /**
   * Exported symbol names that represent pure types (`interface` or `type` declarations).
   */
  readonly typeOnlyDeclarations: ReadonlySet<string>;

  /**
   * Local or exported `type` alias names whose right-hand side is non-trivial (parameterized, wrapping another type/utility, union, tuple, conditional, mapped, or indexed access).
   */
  readonly nonTrivialTypeAliases: ReadonlySet<string>;

  /**
   * Parsed interface declarations keyed by local interface name.
   */
  readonly interfaces: ReadonlyMap<string, ParsedInterfaceInfo>;

  /**
   * Parent interface references declared via `extends` on interfaces in this file, keyed by local interface name.
   */
  readonly interfaceSupertypes: ReadonlyMap<string, readonly ParsedTypeExpr[]>;

  /**
   * Barrel re-exports declared in this file.
   */
  readonly reExports: readonly ParsedReExport[];

  /**
   * Parsed classes declared in this file (both top-level and nested block classes).
   */
  readonly classes: readonly ParsedClassInfo[];

  /**
   * External dependency properties discovered from interfaces extending `CdiExternals`.
   */
  readonly externals: readonly ParsedExternalProperty[];

  /**
   * Exported interface names extending `CdiExternals` in this file.
   */
  readonly externalsInterfaces: readonly string[];

  /**
   * Bound interceptor factories created via `bindInterceptor(...)`.
   */
  readonly boundInterceptorFactories: ReadonlyMap<string, ParsedBoundInterceptorFactory>;

  /**
   * Custom structured qualifier factories created via `defineQualifier(...)`.
   */
  readonly boundQualifierFactories: ReadonlyMap<string, ParsedBoundQualifierFactory>;

  /**
   * `@nonbinding` JSDoc property names indexed by local `type` alias or `interface` declaration name.
   */
  readonly qualifierTypeNonbinding?: ReadonlyMap<string, readonly string[]>;

  /**
   * Custom scope decorator factories created via `defineScope('scopeName')`.
   */
  readonly boundScopeFactories: ReadonlyMap<string, string>;

  /**
   * Custom scope identifiers declared with `{ proxy: true }` in `defineScope(scopeName, { proxy: true })`.
   */
  readonly proxiedScopes: ReadonlySet<string>;

  /**
   * Hierarchical child-to-parent scope relationships declared via `defineScope(scopeName, { parent: '...' })`.
   */
  readonly scopeParents: ReadonlyMap<string, string>;

  /**
   * Stereotype decorator factories created via `defineStereotype({ ... })`.
   */
  readonly stereotypes: ReadonlyMap<string, ParsedStereotypeDefinition>;

  /**
   * Runtime contract tokens created via `defineContract(...)`, keyed by declared constant name.
   */
  readonly contractTokens: ReadonlyMap<string, ParsedContractToken>;

  /**
   * External consumer injection call sites (`inject(...)`, `inject<...>()`, `injectLazy(...)`, `injectLazySignal(...)`) discovered in this file.
   */
  readonly consumerInjections?: readonly ParsedConsumerInjection[];
};

/**
 * Behavioral contract for syntax-level TypeScript source parsers (Open/Closed for alternative AST backends).
 */
export interface SourceParser {
  /**
   * Parses TypeScript source code into a structured {@link ParsedSourceFile}.
   *
   * @param filePath - Canonical file path associated with `sourceText`.
   * @param sourceText - Raw TypeScript file content.
   */
  parseFile(filePath: string, sourceText: string): ParsedSourceFile;
}

/**
 * Behavioral contract for resolving TypeScript imports, `tsconfig` paths, and barrel re-exports to canonical {@link SymbolId}s.
 */
export interface ModuleResolver {
  /**
   * Resolves a local symbol name referenced inside `fromFilePath` to its canonical originating `<filePath>#<symbolName>`.
   *
   * @param fromFilePath - File where `localName` is referenced.
   * @param localName - Identifier referenced in `fromFilePath`.
   */
  resolveSymbol(fromFilePath: string, localName: string): SymbolId;

  /**
   * Retrieves the parsed source file for a canonical path, parsing and caching on demand if within allowed roots.
   *
   * @param filePath - Canonical path to inspect.
   */
  getParsedFile(filePath: string): ParsedSourceFile | undefined;

  /**
   * Resolves a relative or path-mapped module specifier from `fromFilePath` to its canonical workspace or virtual `pkg://` file path.
   *
   * @param fromFilePath - Importing file path.
   * @param moduleSpecifier - Module specifier string.
   */
  resolveModuleFile?(fromFilePath: string, moduleSpecifier: string): string | undefined;
}
