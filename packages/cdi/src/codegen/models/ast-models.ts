/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ParsedClassInfo, ParsedInterfaceInfo } from './class-ast-models';
import type {
  ParsedBoundInterceptorFactory,
  ParsedBoundQualifierFactory,
  ParsedConsumerInjection,
  ParsedContractToken,
  ParsedExternalProperty,
  ParsedImportBinding,
  ParsedReExport,
  ParsedStereotypeDefinition
} from './module-ast-models';
import type { AstSourceSpan, ParsedTypeExpr, SymbolId } from './type-expr-models';

export type * from './class-ast-models';
export type {
  ConsumerInjectionFnKind,
  ParsedBoundInterceptorFactory,
  ParsedBoundQualifierFactory,
  ParsedConsumerInjection,
  ParsedContractToken,
  ParsedExternalProperty,
  ParsedImportBinding,
  ParsedReExport,
  ParsedStereotypeDefinition
} from './module-ast-models';
export type * from './type-expr-models';

/**
 * Extracted `@Startup(...)` or `/** @startup ... *\/` AST annotation shape.
 */
export type ParsedStartupAnnotation = {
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
 * Static `defineStartup<Spec>(phase, options?)` custom startup decorator factory discovered in source AST.
 */
export type ParsedBoundStartupFactory = {
  /** Exported or local constant name of the custom startup decorator factory. */
  readonly factoryName: string;
  /** Custom startup phase identifier passed to `defineStartup(...)`. */
  readonly phase: string;
  /** Optional JSON-serialized default attributes passed in `{ defaults: { ... } }`. */
  readonly defaultsJson?: string;
  /** Optional `eagerBundle` flag configured in `defineStartup(...)` options. */
  readonly eagerBundle?: boolean;
};

/**
 * Parsed syntax summary of a single TypeScript file.
 */
export type ParsedSourceFile = {
  /** Canonical absolute file path. */
  readonly filePath: string;
  /** Imported bindings keyed by local identifier name. */
  readonly imports: ReadonlyMap<string, ParsedImportBinding>;
  /** All top-level and nested class/interface/type/function/variable declaration names in this file. */
  readonly localDeclarations: ReadonlySet<string>;
  /** Exported symbol names declared locally in this file (classes, interfaces, types, variables). */
  readonly localExports: ReadonlySet<string>;
  /** Local export aliases (`export { OriginalName as ExportedAlias }`) mapping exported alias -> local declaration name. */
  readonly localExportAliases: ReadonlyMap<string, string>;
  /** Exported symbol names that represent pure types (`interface` or `type` declarations). */
  readonly typeOnlyDeclarations: ReadonlySet<string>;
  /** Local or exported `type` alias names whose right-hand side is non-trivial. */
  readonly nonTrivialTypeAliases: ReadonlySet<string>;
  /** Parsed interface declarations keyed by local interface name. */
  readonly interfaces: ReadonlyMap<string, ParsedInterfaceInfo>;
  /** Parent interface references declared via `extends` on interfaces in this file, keyed by local interface name. */
  readonly interfaceSupertypes: ReadonlyMap<string, readonly ParsedTypeExpr[]>;
  /** Barrel re-exports declared in this file. */
  readonly reExports: readonly ParsedReExport[];
  /** Parsed classes declared in this file (both top-level and nested block classes). */
  readonly classes: readonly ParsedClassInfo[];
  /** External dependency properties discovered from interfaces extending `CdiExternals`. */
  readonly externals: readonly ParsedExternalProperty[];
  /** Exported interface names extending `CdiExternals` in this file. */
  readonly externalsInterfaces: readonly string[];
  /** Bound interceptor factories created via `bindInterceptor(...)`. */
  readonly boundInterceptorFactories: ReadonlyMap<string, ParsedBoundInterceptorFactory>;
  /** Custom structured qualifier factories created via `defineQualifier(...)`. */
  readonly boundQualifierFactories: ReadonlyMap<string, ParsedBoundQualifierFactory>;
  /** `@nonbinding` JSDoc property names indexed by local `type` alias or `interface` declaration name. */
  readonly qualifierTypeNonbinding?: ReadonlyMap<string, readonly string[]>;
  /** Custom scope decorator factories created via `defineScope('scopeName')`. */
  readonly boundScopeFactories: ReadonlyMap<string, string>;
  /** Custom scope identifiers declared with `{ proxy: true }` in `defineScope(scopeName, { proxy: true })`. */
  readonly proxiedScopes: ReadonlySet<string>;
  /** Hierarchical child-to-parent scope relationships declared via `defineScope(scopeName, { parent: '...' })`. */
  readonly scopeParents: ReadonlyMap<string, string>;
  /** Stereotype decorator factories created via `defineStereotype({ ... })`. */
  readonly stereotypes: ReadonlyMap<string, ParsedStereotypeDefinition>;
  /** Runtime contract tokens created via `defineContract(...)`, keyed by declared constant name. */
  readonly contractTokens: ReadonlyMap<string, ParsedContractToken>;
  /** Custom startup decorator factories created via `defineStartup<Spec>(phase, options?)`. */
  readonly boundStartupFactories?: ReadonlyMap<
    string,
    {
      /** Exported or local constant name of the custom startup decorator factory. */
      readonly factoryName: string;
      /** Custom startup phase identifier passed to `defineStartup(...)`. */
      readonly phase: string;
      /** Optional JSON-serialized default attributes passed in `{ defaults: { ... } }`. */
      readonly defaultsJson?: string;
      /** Optional `eagerBundle` flag configured in `defineStartup(...)` options. */
      readonly eagerBundle?: boolean;
    }
  >;
  /** External consumer injection call sites (`inject(...)`, `inject<...>()`, `injectLazy(...)`, `injectLazySignal(...)`) discovered in this file. */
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
