/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { isAnalyzableFileOrigin, type ModuleResolver, type ParsedTypeExpr, type SymbolId } from './models';

/**
 * Canonicalized, module-resolved TypeScript type expression used for generic bean matching,
 * heritage substitution, open generic unification, and deterministic code emission.
 */
export type CanonicalTypeExpr =
  | {
      /**
       * Resolved class, interface, type alias, or ambient generic symbol (`Repository<User>`).
       */
      readonly kind: 'symbol';

      /**
       * Originating `<filePath>#<ExportedName>` or `global#<Name>` identifier.
       */
      readonly symbolId: SymbolId;

      /**
       * Canonicalized generic type arguments (`[]` when unparameterized).
       */
      readonly typeArgs: readonly CanonicalTypeExpr[];
    }
  | {
      /**
       * Unbound generic type parameter placeholder (`T` inside `class MemoryCache<T>`).
       */
      readonly kind: 'typeParam';

      /**
       * Declared type parameter identifier.
       */
      readonly name: string;
    }
  | {
      /**
       * Canonical array or `ReadonlyArray` type expression.
       */
      readonly kind: 'array';

      /**
       * Canonical element type expression.
       */
      readonly elementType: CanonicalTypeExpr;

      /**
       * Whether the array is `readonly` (`readonly T[]` / `ReadonlyArray<T>`).
       */
      readonly readonly: boolean;
    }
  | {
      /**
       * Canonical tuple type expression (`[string, Order]`).
       */
      readonly kind: 'tuple';

      /**
       * Ordered canonical tuple element types.
       */
      readonly elements: readonly CanonicalTypeExpr[];

      /**
       * Whether the tuple is marked `readonly`.
       */
      readonly readonly: boolean;
    }
  | {
      /**
       * Canonical union type with deterministically sorted, deduplicated constituent types.
       */
      readonly kind: 'union';

      /**
       * Sorted constituent union member expressions.
       */
      readonly types: readonly CanonicalTypeExpr[];
    }
  | {
      /**
       * String, numeric, or boolean literal type (`'usd'`, `42`, `true`).
       */
      readonly kind: 'literal';

      /**
       * Literal source representation.
       */
      readonly literalText: string;
    }
  | {
      /**
       * Built-in TypeScript primitive keyword (`string`, `number`, `boolean`, etc.).
       */
      readonly kind: 'primitive';

      /**
       * Primitive type name.
       */
      readonly name: string;
    };

function normalizeUnionMembers(members: readonly CanonicalTypeExpr[]): CanonicalTypeExpr {
  const byKey = new Map<string, CanonicalTypeExpr>();
  for (const item of members) {
    byKey.set(formatCanonicalKey(item), item);
  }
  const sortedKeys = [...byKey.keys()].sort((left, right) => left.localeCompare(right));
  const sorted = sortedKeys.map(key => byKey.get(key) as CanonicalTypeExpr);
  return sorted.length === 1 ? sorted[0] : { kind: 'union', types: sorted };
}

/**
 * Resolves all identifier references inside a syntax-level {@link ParsedTypeExpr} into a canonical {@link CanonicalTypeExpr}.
 *
 * @param expr - Parsed syntax-level type expression.
 * @param fromFilePath - File where `expr` was written.
 * @param resolver - Workspace module symbol resolver.
 * @param typeParamScope - Active generic type parameter names in lexical scope.
 */
export function canonicalizeTypeExpr(
  expr: ParsedTypeExpr,
  fromFilePath: string,
  resolver: ModuleResolver,
  typeParamScope?: ReadonlySet<string>
): CanonicalTypeExpr {
  if (expr.kind === 'ref') {
    if (expr.typeArgs.length === 0 && typeParamScope?.has(expr.name) === true) {
      return { kind: 'typeParam', name: expr.name };
    }
    const symbolId = resolver.resolveSymbol(fromFilePath, expr.name);
    return {
      kind: 'symbol',
      symbolId,
      typeArgs: expr.typeArgs.map(arg => canonicalizeTypeExpr(arg, fromFilePath, resolver, typeParamScope))
    };
  }

  if (expr.kind === 'array') {
    return {
      kind: 'array',
      elementType: canonicalizeTypeExpr(expr.elementType, fromFilePath, resolver, typeParamScope),
      readonly: expr.readonly
    };
  }

  if (expr.kind === 'tuple') {
    return {
      kind: 'tuple',
      elements: expr.elements.map(el => canonicalizeTypeExpr(el, fromFilePath, resolver, typeParamScope)),
      readonly: expr.readonly
    };
  }

  if (expr.kind === 'union') {
    return normalizeUnionMembers(
      expr.types.map(part => canonicalizeTypeExpr(part, fromFilePath, resolver, typeParamScope))
    );
  }

  if (expr.kind === 'literal') {
    return { kind: 'literal', literalText: expr.literalText };
  }

  return { kind: 'primitive', name: expr.name };
}

/**
 * Replaces `typeParam` nodes inside `expr` using `substitutions`.
 *
 * @param expr - Template canonical type expression.
 * @param substitutions - Mapping from type parameter name to replacement {@link CanonicalTypeExpr}.
 */
export function substituteTypeExpr(
  expr: CanonicalTypeExpr,
  substitutions: ReadonlyMap<string, CanonicalTypeExpr>
): CanonicalTypeExpr {
  if (substitutions.size === 0) {
    return expr;
  }
  if (expr.kind === 'typeParam') {
    return substitutions.get(expr.name) ?? expr;
  }
  if (expr.kind === 'symbol') {
    if (expr.typeArgs.length === 0) {
      return expr;
    }
    return {
      kind: 'symbol',
      symbolId: expr.symbolId,
      typeArgs: expr.typeArgs.map(arg => substituteTypeExpr(arg, substitutions))
    };
  }
  if (expr.kind === 'array') {
    return {
      kind: 'array',
      elementType: substituteTypeExpr(expr.elementType, substitutions),
      readonly: expr.readonly
    };
  }
  if (expr.kind === 'tuple') {
    return {
      kind: 'tuple',
      elements: expr.elements.map(el => substituteTypeExpr(el, substitutions)),
      readonly: expr.readonly
    };
  }
  if (expr.kind === 'union') {
    return normalizeUnionMembers(expr.types.map(part => substituteTypeExpr(part, substitutions)));
  }
  return expr;
}

/**
 * Structural pattern unifier binding open generic `typeParam` placeholders in `pattern` against concrete `target`.
 *
 * @param pattern - Open generic type expression containing `typeParam` nodes.
 * @param target - Closed target type expression requested at an injection point.
 * @param bindings - Mutable map populated with bound `typeParam -> CanonicalTypeExpr` entries.
 */
export function unifyTypeExpr(
  pattern: CanonicalTypeExpr,
  target: CanonicalTypeExpr,
  bindings: Map<string, CanonicalTypeExpr>
): boolean {
  if (pattern.kind === 'typeParam') {
    const existing = bindings.get(pattern.name);
    if (existing !== undefined) {
      return formatCanonicalKey(existing) === formatCanonicalKey(target);
    }
    bindings.set(pattern.name, target);
    return true;
  }

  if (pattern.kind === 'symbol' && target.kind === 'symbol') {
    if (pattern.symbolId !== target.symbolId || pattern.typeArgs.length !== target.typeArgs.length) {
      return false;
    }
    for (let index = 0; index < pattern.typeArgs.length; index++) {
      if (!unifyTypeExpr(pattern.typeArgs[index], target.typeArgs[index], bindings)) {
        return false;
      }
    }
    return true;
  }

  return formatCanonicalKey(pattern) === formatCanonicalKey(target);
}

/**
 * Formats a globally unique canonical {@link SymbolId} key for `expr`.
 *
 * Unparameterized symbol references return their exact `<filePath>#<Name>` `symbolId`.
 *
 * @param expr - Canonical type expression to serialize.
 */
export function formatCanonicalKey(expr: CanonicalTypeExpr): SymbolId {
  if (expr.kind === 'symbol') {
    if (expr.typeArgs.length === 0) {
      return expr.symbolId;
    }
    return `${expr.symbolId}<${expr.typeArgs.map(formatCanonicalKey).join(', ')}>`;
  }
  if (expr.kind === 'typeParam') {
    return `$param#${expr.name}`;
  }
  if (expr.kind === 'array') {
    return `${expr.readonly ? 'readonly ' : ''}${formatCanonicalKey(expr.elementType)}[]`;
  }
  if (expr.kind === 'tuple') {
    return `${expr.readonly ? 'readonly ' : ''}[${expr.elements.map(formatCanonicalKey).join(', ')}]`;
  }
  if (expr.kind === 'union') {
    return `(${expr.types.map(formatCanonicalKey).join(' | ')})`;
  }
  if (expr.kind === 'literal') {
    return `literal#${expr.literalText}`;
  }
  return `primitive#${expr.name}`;
}

/**
 * Formats `expr` as valid, human-readable TypeScript syntax (`Repository<User>`, `readonly User[]`, `EntitySaved<Order>`).
 *
 * @param expr - Canonical type expression to render.
 */
export function formatReadableType(expr: CanonicalTypeExpr): string {
  if (expr.kind === 'symbol') {
    const shortName = expr.symbolId.slice(expr.symbolId.indexOf('#') + 1);
    if (expr.typeArgs.length === 0) {
      return shortName;
    }
    return `${shortName}<${expr.typeArgs.map(formatReadableType).join(', ')}>`;
  }
  if (expr.kind === 'typeParam') {
    return expr.name;
  }
  if (expr.kind === 'array') {
    const inner = formatReadableType(expr.elementType);
    const wrapped = expr.elementType.kind === 'union' ? `(${inner})` : inner;
    return `${expr.readonly ? 'readonly ' : ''}${wrapped}[]`;
  }
  if (expr.kind === 'tuple') {
    return `${expr.readonly ? 'readonly ' : ''}[${expr.elements.map(formatReadableType).join(', ')}]`;
  }
  if (expr.kind === 'union') {
    return expr.types.map(formatReadableType).join(' | ');
  }
  if (expr.kind === 'literal') {
    return expr.literalText;
  }
  return expr.name;
}

/**
 * Formats a deterministic identifier-safe suffix for specialized generic beans (`MemoryCache<User>` -> `'User'`).
 *
 * @param typeArgs - Concrete canonical type arguments applied to a generic class.
 */
export function formatSpecializationSuffix(typeArgs: readonly CanonicalTypeExpr[]): string {
  return typeArgs
    .map(arg =>
      formatReadableType(arg)
        .replace(/[^A-Za-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
    )
    .join('_');
}

/**
 * Collects all workspace file `<filePath> -> Set<ExportedName>` references nested inside `expr` so `.gen.ts` can emit `import type` statements.
 *
 * @param expr - Canonical type expression to traverse.
 * @param resolver - Workspace module resolver used to check `localExports`.
 * @param out - Destination map of `filePath -> Set<exportedSymbolName>`.
 * @returns `true` if every workspace symbol inside `expr` is exported from its declaring module; `false` otherwise.
 */
export function collectWorkspaceTypeImports(
  expr: CanonicalTypeExpr,
  resolver: ModuleResolver,
  out: Map<string, Set<string>>
): boolean {
  const collectList = (items: readonly CanonicalTypeExpr[]): boolean => {
    let allExported = true;
    for (const item of items) {
      if (!collectWorkspaceTypeImports(item, resolver, out)) {
        allExported = false;
      }
    }
    return allExported;
  };

  if (expr.kind === 'symbol') {
    const hashIdx = expr.symbolId.indexOf('#');
    const filePart = expr.symbolId.slice(0, hashIdx);
    const symPart = expr.symbolId.slice(hashIdx + 1);
    if (isAnalyzableFileOrigin(filePart)) {
      const parsed = resolver.getParsedFile(filePart);
      if (parsed?.localExports.has(symPart) !== true) {
        return false;
      }
      const rootExport = symPart.includes('.') ? symPart.slice(0, symPart.indexOf('.')) : symPart;
      let bucket = out.get(filePart);
      if (bucket === undefined) {
        bucket = new Set<string>();
        out.set(filePart, bucket);
      }
      bucket.add(rootExport);
    }
    return collectList(expr.typeArgs);
  }
  if (expr.kind === 'array') {
    return collectWorkspaceTypeImports(expr.elementType, resolver, out);
  }
  if (expr.kind === 'tuple') {
    return collectList(expr.elements);
  }
  if (expr.kind === 'union') {
    return collectList(expr.types);
  }
  return true;
}
