/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ScannedAngularSurface,
  ScannedExternalSlot,
  ScannedNamedScopeProvider,
  ScannedTokenImport
} from './angular-scanner-models';

/**
 * Formats `value` as a Biome-clean single-quoted (or JSON-escaped when containing `'`) TypeScript string literal.
 *
 * @param value - Raw string value.
 */
export function quoteLiteral(value: string): string {
  return value.includes("'") ? JSON.stringify(value) : `'${value.replace(/\\/g, '\\\\')}'`;
}

/**
 * Computes the exported named child-scope provider function name (`provideRouteScope` or `provide<Slice>RouteScope`).
 *
 * @param surface - Owning scanned Angular surface.
 * @param scopeProvider - Scanned named child-scope provider descriptor.
 */
export function namedScopeFnName(surface: ScannedAngularSurface, scopeProvider: ScannedNamedScopeProvider): string {
  return surface.prefix === surface.rootPrefix
    ? `provide${scopeProvider.scopePascalName}Scope`
    : `provide${surface.prefix}${scopeProvider.scopePascalName}Scope`;
}

/**
 * Renders the caller-facing TypeScript parameter type for externals, making Angular auto-wired slots optional.
 *
 * @param totalTypeName - Generated externals interface identifier.
 * @param slots - Classified external property slots.
 */
export function renderExternalsParamType(totalTypeName: string, slots: readonly ScannedExternalSlot[]): string {
  const autoKeys = slots.filter(s => s.autoTokenImport !== undefined).map(s => quoteLiteral(s.propertyName));
  const requiresManual = slots.some(s => !s.optional && s.autoTokenImport === undefined);
  if (!requiresManual && autoKeys.length > 0) {
    return `Partial<${totalTypeName}>`;
  }
  if (requiresManual && autoKeys.length > 0) {
    const union = autoKeys.join(' | ');
    return `Omit<${totalTypeName}, ${union}> & Partial<Pick<${totalTypeName}, ${union}>>`;
  }
  return totalTypeName;
}

/**
 * Emits an `externals: () => { ... }` object literal merging caller overrides with Angular `inject(...)` fallbacks.
 */
export function emitAutoWiredExternalsExpression(
  lines: string[],
  indent: string,
  customCallExpr: string,
  optionalCustom: boolean,
  slots: readonly ScannedExternalSlot[],
  resolveAlias: (tokenImport: ScannedTokenImport) => string
): void {
  lines.push(`${indent}externals: () => {`);
  lines.push(`${indent}  const custom = ${customCallExpr};`);
  lines.push(`${indent}  return {`);
  lines.push(`${indent}    ...custom,`);
  const autoSlots = slots.filter(s => s.autoTokenImport !== undefined);
  for (let idx = 0; idx < autoSlots.length; idx++) {
    const slot = autoSlots[idx];
    const tokenExpr = resolveAlias(slot.autoTokenImport as ScannedTokenImport);
    const customAccess = optionalCustom ? `custom?.${slot.propertyName}` : `custom.${slot.propertyName}`;
    const fallbackInject = slot.optional
      ? `(inject(${tokenExpr}, { optional: true }) ?? undefined)`
      : `inject(${tokenExpr})`;
    const comma = idx < autoSlots.length - 1 ? ',' : '';
    lines.push(`${indent}    ${slot.propertyName}: ${customAccess} ?? ${fallbackInject}${comma}`);
  }
  lines.push(`${indent}  };`);
  lines.push(`${indent}},`);
}

/**
 * Emits a named child-scope Angular provider helper (`provideRouteScope`, `provideComponentScope`, etc.).
 */
export function emitNamedScopeProviderFunction(
  lines: string[],
  surface: ScannedAngularSurface,
  scopeProvider: ScannedNamedScopeProvider,
  resolveAlias: (tokenImport: ScannedTokenImport) => string
): void {
  const fnName = namedScopeFnName(surface, scopeProvider);
  const { externalsTypeName, externalSlots, requiresManualExternals, hasAutoExternals } = scopeProvider;

  if (externalsTypeName === undefined) {
    lines.push(
      `export /* @__PURE__ */ function ${fnName}<ScopeExternals extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>>(`
    );
    lines.push('  externals?: () => ScopeExternals');
    lines.push('): Provider[] {');
  } else {
    const paramType = renderExternalsParamType(externalsTypeName, externalSlots);
    const paramMod = requiresManualExternals ? 'externals:' : 'externals?:';
    lines.push(`export /* @__PURE__ */ function ${fnName}(${paramMod} () => ${paramType}): Provider[] {`);
  }

  const tokenExprs = scopeProvider.tokenImports.map(resolveAlias).join(', ');
  if (scopeProvider.scopeName === 'route') {
    lines.push('  return provideCdiRouteScope({');
    if (scopeProvider.routerTokenImport !== undefined) {
      lines.push(`    routerToken: ${resolveAlias(scopeProvider.routerTokenImport)},`);
    }
  } else {
    lines.push(`  return provideCdiChildScope(${quoteLiteral(scopeProvider.scopeName)}, {`);
  }

  if (hasAutoExternals) {
    emitAutoWiredExternalsExpression(
      lines,
      '    ',
      requiresManualExternals ? 'externals()' : 'externals?.()',
      !requiresManualExternals,
      externalSlots,
      resolveAlias
    );
  } else {
    lines.push('    externals,');
  }

  if (scopeProvider.tokenImports.length > 0) {
    lines.push(`    tokens: [${tokenExprs}]`);
  }
  lines.push('  });');
  lines.push('}');
}
