/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { ImportExtensionMode } from '@sateen/cdi/codegen';
import {
  emitAutoWiredExternalsExpression,
  emitNamedScopeProviderFunction,
  namedScopeFnName,
  quoteLiteral,
  renderExternalsParamType
} from './angular-child-scope-emitter';
import type { ScannedAngularSurface, ScannedTokenImport } from './angular-contract-scanner';
import { emitRegisterStartupProperty } from './angular-startup-codegen';

const MODULE_COLLATOR = new Intl.Collator();

/**
 * Options controlling TypeScript source emission for a `.ng.gen.ts` module.
 */
export type EmitAngularBridgeOptions = {
  /**
   * Canonical destination path of the `.ng.gen.ts` file being emitted.
   */
  readonly angularOutputFilePath: string;

  /**
   * Canonical path of the paired `cdi-container.gen.ts` module.
   */
  readonly containerOutputFilePath: string;

  /**
   * Import specifier extension policy (`'auto'`, `'none'`, `'.js'`, or `'.ts'`).
   */
  readonly importExtension?: ImportExtensionMode;

  /**
   * Whether the project's `tsconfig.json` prefers `.js` specifiers (`node16` / `nodenext`).
   */
  readonly prefersJsExtension?: boolean;
};

function resolveExtensionSuffix(mode: ImportExtensionMode, prefersJs: boolean): string {
  if (mode === '.js') {
    return '.js';
  }
  if (mode === '.ts') {
    return '.ts';
  }
  if (mode === 'none') {
    return '';
  }
  return prefersJs ? '.js' : '';
}

function formatModuleSpecifier(fromDir: string, targetFilePath: string, extSuffix: string): string {
  if (targetFilePath.startsWith('pkg://')) {
    return targetFilePath.slice('pkg://'.length);
  }
  const withoutTs = targetFilePath.replace(/\.ts$/, '');
  let rel = path.relative(fromDir, withoutTs).split(path.sep).join('/');
  if (!rel.startsWith('../')) {
    rel = `./${rel}`;
  }
  return `${rel}${extSuffix}`;
}

function sortImportSpecifiers(typeIdents: Iterable<string>, valueIdents: Iterable<string>): string[] {
  const combined: Array<{ readonly sortKey: string; readonly rendered: string }> = [];
  for (const t of typeIdents) {
    combined.push({ sortKey: t, rendered: `type ${t}` });
  }
  for (const v of valueIdents) {
    combined.push({ sortKey: v, rendered: v });
  }
  combined.sort((left, right) => MODULE_COLLATOR.compare(left.sortKey, right.sortKey));
  return combined.map(entry => entry.rendered);
}

/**
 * Synthesizes tree-shakable, Biome-clean, `verbatimModuleSyntax`-compliant `.ng.gen.ts` modules from {@link ScannedAngularSurface} descriptors.
 */
export class AngularBridgeEmitter {
  /**
   * Emits TypeScript source code for one or more {@link ScannedAngularSurface}s into a single `.ng.gen.ts` file.
   *
   * @param surfaces - Root and/or slice surfaces to emit in this file.
   * @param options - File path and import-extension emission options.
   */
  public emitModule(surfaces: readonly ScannedAngularSurface[], options: EmitAngularBridgeOptions): string {
    const outDir = path.dirname(options.angularOutputFilePath);
    const extSuffix = resolveExtensionSuffix(options.importExtension ?? 'auto', options.prefersJsExtension ?? false);
    const trimmedContainerTarget = options.containerOutputFilePath.replace(/[\\/]+$/, '');
    const containerEntryPath = trimmedContainerTarget.endsWith('.ts')
      ? trimmedContainerTarget
      : path.join(trimmedContainerTarget, 'index.gen.ts');
    const containerSpecifier = formatModuleSpecifier(outDir, containerEntryPath, extSuffix);

    const containerValueImports = new Set<string>();
    const containerTypeImports = new Set<string>();
    const externalValueImports = new Map<string, Map<string, string>>();
    const externalTypeImports = new Map<string, Map<string, string>>();
    const aliasByFileAndExport = new Map<string, string>();
    const usedLocalIdents = new Set<string>([
      'CdiContract',
      'createStartupCoordinator',
      'EnvironmentProviders',
      'inject',
      'Provider',
      'ProvideCdiOptions',
      'provideCdiChildScope',
      'provideCdiRouteScope',
      'provideCdiScope',
      'StartupExecutionMode'
    ]);

    for (const surface of surfaces) {
      usedLocalIdents.add(`Provide${surface.prefix}CdiOptions`);
      usedLocalIdents.add(`provide${surface.prefix}Cdi`);
      usedLocalIdents.add(`provide${surface.prefix}ChildScope`);
      containerValueImports.add(`create${surface.prefix}Scope`);
      if (surface.hasObservers) {
        containerValueImports.add(`register${surface.prefix}Observers`);
      }
      if (surface.startup !== undefined) {
        for (const task of surface.startup.tasks) {
          containerValueImports.add(task.resolverFnName);
        }
        for (const handler of surface.startup.phaseHandlers) {
          containerValueImports.add(handler.resolverFnName);
        }
        if (surface.startup.errorHandler !== undefined) {
          containerValueImports.add(surface.startup.errorHandler.resolverFnName);
        }
      }
      containerTypeImports.add(`${surface.prefix}GeneratedExternals`);
      containerTypeImports.add(`${surface.prefix}Overrides`);
      containerTypeImports.add(`${surface.prefix}Scope`);
      if (surface.prefix !== surface.rootPrefix) {
        containerTypeImports.add(`${surface.rootPrefix}Scope`);
      }

      for (const namedScope of surface.namedScopeProviders) {
        usedLocalIdents.add(namedScopeFnName(surface, namedScope));
        if (namedScope.externalsTypeName !== undefined) {
          containerTypeImports.add(namedScope.externalsTypeName);
        }
      }

      for (const binding of surface.bindings) {
        if (binding.resolverFnName !== undefined) {
          containerValueImports.add(binding.resolverFnName);
        }
        if (binding.asyncResolverFnName !== undefined) {
          containerValueImports.add(binding.asyncResolverFnName);
        }
      }
    }

    for (const ident of containerValueImports) {
      usedLocalIdents.add(ident);
    }
    for (const ident of containerTypeImports) {
      usedLocalIdents.add(ident);
    }

    const angularCoreValueImports = new Set<string>();
    const angularCoreTypeImports = new Set<string>(['EnvironmentProviders']);

    const registerTokenAlias = (tokenImport: ScannedTokenImport): string => {
      const modSpec = formatModuleSpecifier(outDir, tokenImport.filePath, extSuffix);
      if (modSpec === '@angular/core') {
        angularCoreValueImports.add(tokenImport.exportName);
        usedLocalIdents.add(tokenImport.exportName);
        return `${tokenImport.exportName}${tokenImport.memberSuffix}`;
      }
      const key = `${tokenImport.filePath}#${tokenImport.exportName}`;
      const existing = aliasByFileAndExport.get(key);
      if (existing !== undefined) {
        return `${existing}${tokenImport.memberSuffix}`;
      }
      let alias = tokenImport.exportName;
      let suffix = 2;
      while (usedLocalIdents.has(alias)) {
        alias = `${tokenImport.exportName}${suffix++}`;
      }
      usedLocalIdents.add(alias);
      aliasByFileAndExport.set(key, alias);

      let modMap = externalValueImports.get(modSpec);
      if (modMap === undefined) {
        modMap = new Map<string, string>();
        externalValueImports.set(modSpec, modMap);
      }
      modMap.set(tokenImport.exportName, alias);
      return `${alias}${tokenImport.memberSuffix}`;
    };

    let needsAngularInject = false;
    let needsProviderType = false;
    let needsProvideCdiOptionsType = false;
    let needsProvideCdiChildScope = false;
    let needsProvideCdiRouteScope = false;
    const cdiContainerTypeImports = new Set<string>();
    const cdiContainerValueImports = new Set<string>();

    type PreparedAugmentation = {
      readonly modSpec: string;
      readonly interfaceName: string;
      readonly typeAlias: string;
      readonly typeParameters: readonly string[];
    };
    const seenAugKeys = new Set<string>();
    const augmentationsBySpec = new Map<string, PreparedAugmentation[]>();

    for (const surface of surfaces) {
      if (!(surface.requiresExternals || surface.hasAutoExternals)) {
        needsProvideCdiOptionsType = true;
      }
      if (surface.hasAutoExternals) {
        needsAngularInject = true;
      }
      if (surface.startup !== undefined) {
        cdiContainerValueImports.add('createStartupCoordinator');
        if (surface.requiresExternals || surface.hasAutoExternals) {
          cdiContainerTypeImports.add('StartupExecutionMode');
        }
      }
      for (const slot of surface.externalSlots) {
        if (slot.autoTokenImport !== undefined) {
          registerTokenAlias(slot.autoTokenImport);
        }
      }
      for (const binding of surface.bindings) {
        if (binding.tokenImport !== undefined) {
          registerTokenAlias(binding.tokenImport);
        }
      }
      if (surface.childScopeTokenImports.length > 0) {
        needsProviderType = true;
        needsProvideCdiChildScope = true;
        for (const childToken of surface.childScopeTokenImports) {
          registerTokenAlias(childToken);
        }
      }
      for (const namedScope of surface.namedScopeProviders) {
        needsProviderType = true;
        if (namedScope.scopeName === 'route') {
          needsProvideCdiRouteScope = true;
        } else {
          needsProvideCdiChildScope = true;
        }
        if (namedScope.hasAutoExternals) {
          needsAngularInject = true;
        }
        if (namedScope.routerTokenImport !== undefined) {
          registerTokenAlias(namedScope.routerTokenImport);
        }
        for (const slot of namedScope.externalSlots) {
          if (slot.autoTokenImport !== undefined) {
            registerTokenAlias(slot.autoTokenImport);
          }
        }
        for (const scopeToken of namedScope.tokenImports) {
          registerTokenAlias(scopeToken);
        }
      }
      for (const aug of surface.moduleAugmentations) {
        const augKey = `${aug.filePath}#${aug.interfaceName}`;
        if (seenAugKeys.has(augKey)) {
          continue;
        }
        seenAugKeys.add(augKey);
        if (aug.typeParameters.length === 0) {
          cdiContainerTypeImports.add('CdiContract');
        }
        const modSpec = formatModuleSpecifier(outDir, aug.filePath, extSuffix);
        let typeAlias = `${aug.interfaceName}Contract`;
        let suffix = 2;
        while (usedLocalIdents.has(typeAlias)) {
          typeAlias = `${aug.interfaceName}Contract${suffix++}`;
        }
        usedLocalIdents.add(typeAlias);

        let modTypes = externalTypeImports.get(modSpec);
        if (modTypes === undefined) {
          modTypes = new Map<string, string>();
          externalTypeImports.set(modSpec, modTypes);
        }
        modTypes.set(aug.interfaceName, typeAlias);

        let specAugs = augmentationsBySpec.get(modSpec);
        if (specAugs === undefined) {
          specAugs = [];
          augmentationsBySpec.set(modSpec, specAugs);
        }
        specAugs.push({
          modSpec,
          interfaceName: aug.interfaceName,
          typeAlias,
          typeParameters: aug.typeParameters
        });
      }
    }

    if (needsAngularInject) {
      angularCoreValueImports.add('inject');
    }
    if (needsProviderType) {
      angularCoreTypeImports.add('Provider');
    }

    const lines: string[] = [];
    lines.push('// Auto-generated by @sateen/plugin-angular — DO NOT EDIT MANUALLY.');

    const ngCoreSpecs = sortImportSpecifiers(angularCoreTypeImports, angularCoreValueImports);
    lines.push(`import { ${ngCoreSpecs.join(', ')} } from '@angular/core';`);

    const pluginTypeImports: string[] = [];
    const pluginValueImports: string[] = ['provideCdiScope'];
    if (needsProvideCdiOptionsType) {
      pluginTypeImports.push('ProvideCdiOptions');
    }
    if (needsProvideCdiChildScope) {
      pluginValueImports.push('provideCdiChildScope');
    }
    if (needsProvideCdiRouteScope) {
      pluginValueImports.push('provideCdiRouteScope');
    }

    const allExternalSpecs = new Set<string>([...externalValueImports.keys(), ...externalTypeImports.keys()]);
    const bareSpecs = [...allExternalSpecs].filter(spec => !spec.startsWith('.')).sort(MODULE_COLLATOR.compare);
    const relSpecs = [...allExternalSpecs].filter(spec => spec.startsWith('.')).sort(MODULE_COLLATOR.compare);

    const allBareModules = new Map<string, string>();
    if (cdiContainerValueImports.size > 0) {
      const cdiSpecs = sortImportSpecifiers(cdiContainerTypeImports, cdiContainerValueImports);
      allBareModules.set('@sateen/cdi', `import { ${cdiSpecs.join(', ')} } from '@sateen/cdi';`);
    } else if (cdiContainerTypeImports.size > 0) {
      const pureTypes = [...cdiContainerTypeImports].sort(MODULE_COLLATOR.compare);
      allBareModules.set('@sateen/cdi', `import type { ${pureTypes.join(', ')} } from '@sateen/cdi';`);
    }
    const pluginSpecs = sortImportSpecifiers(pluginTypeImports, pluginValueImports);
    allBareModules.set('@sateen/plugin-angular', `import { ${pluginSpecs.join(', ')} } from '@sateen/plugin-angular';`);
    for (const spec of bareSpecs) {
      allBareModules.set(
        spec,
        this.formatCombinedImportLine(spec, externalValueImports.get(spec), externalTypeImports.get(spec))
      );
    }

    for (const spec of [...allBareModules.keys()].sort(MODULE_COLLATOR.compare)) {
      lines.push(allBareModules.get(spec) as string);
    }

    const containerCombinedSpecs = sortImportSpecifiers(containerTypeImports, containerValueImports);
    lines.push(`import { ${containerCombinedSpecs.join(', ')} } from ${quoteLiteral(containerSpecifier)};`);

    for (const spec of relSpecs) {
      lines.push(this.formatCombinedImportLine(spec, externalValueImports.get(spec), externalTypeImports.get(spec)));
    }

    for (const surface of surfaces) {
      lines.push('');
      this.emitSurfaceFunctions(lines, surface, registerTokenAlias);
    }

    for (const modSpec of [...augmentationsBySpec.keys()].sort(MODULE_COLLATOR.compare)) {
      const entries = [...(augmentationsBySpec.get(modSpec) as readonly PreparedAugmentation[])].sort((left, right) =>
        MODULE_COLLATOR.compare(left.interfaceName, right.interfaceName)
      );
      lines.push('');
      lines.push(`declare module ${quoteLiteral(modSpec)} {`);
      for (const entry of entries) {
        if (entry.typeParameters.length === 0) {
          lines.push(`  export const ${entry.interfaceName}: CdiContract<${entry.typeAlias}>;`);
        } else {
          const paramsList = entry.typeParameters.join(', ');
          lines.push(
            `  export const ${entry.interfaceName}: abstract new <${paramsList}>(...args: never) => ${entry.typeAlias}<${paramsList}>;`
          );
        }
      }
      lines.push('}');
    }

    return `${lines.join('\n').trimEnd()}\n`;
  }

  private formatCombinedImportLine(
    specifier: string,
    valueBindings: ReadonlyMap<string, string> | undefined,
    typeBindings: ReadonlyMap<string, string> | undefined
  ): string {
    const hasValues = valueBindings !== undefined && valueBindings.size > 0;
    if (!hasValues) {
      const pureTypeParts = [...(typeBindings as ReadonlyMap<string, string>).entries()]
        .sort(([left], [right]) => MODULE_COLLATOR.compare(left, right))
        .map(([exportedName, localAlias]) => `${exportedName} as ${localAlias}`);
      return `import type { ${pureTypeParts.join(', ')} } from ${quoteLiteral(specifier)};`;
    }
    const entries: Array<{ readonly sortKey: string; readonly rendered: string }> = [];
    for (const [exportedName, localAlias] of valueBindings.entries()) {
      entries.push({
        sortKey: exportedName,
        rendered: exportedName === localAlias ? exportedName : `${exportedName} as ${localAlias}`
      });
    }
    for (const [exportedName, localAlias] of typeBindings?.entries() ?? []) {
      entries.push({
        sortKey: exportedName,
        rendered: `type ${exportedName} as ${localAlias}`
      });
    }
    entries.sort((left, right) => MODULE_COLLATOR.compare(left.sortKey, right.sortKey));
    return `import { ${entries.map(e => e.rendered).join(', ')} } from ${quoteLiteral(specifier)};`;
  }

  private emitSurfaceFunctions(
    lines: string[],
    surface: ScannedAngularSurface,
    resolveAlias: (tokenImport: ScannedTokenImport) => string
  ): void {
    const { prefix, rootPrefix, requiresExternals, hasAutoExternals, externalSlots } = surface;
    const optionsTypeName = `Provide${prefix}CdiOptions`;
    const externalsType = `${prefix}GeneratedExternals`;

    if (requiresExternals) {
      const renderedExtType = renderExternalsParamType(externalsType, externalSlots);
      lines.push(`export type ${optionsTypeName} = {`);
      lines.push(`  readonly externals: () => ${renderedExtType};`);
      lines.push(`  readonly overrides?: ${prefix}Overrides;`);
      if (surface.startup !== undefined) {
        lines.push('  readonly startupMode?: StartupExecutionMode;');
      }
      lines.push('};');
    } else if (hasAutoExternals) {
      lines.push(`export type ${optionsTypeName} = {`);
      lines.push(`  readonly externals?: () => Partial<${externalsType}>;`);
      lines.push(`  readonly overrides?: ${prefix}Overrides;`);
      if (surface.startup !== undefined) {
        lines.push('  readonly startupMode?: StartupExecutionMode;');
      }
      lines.push('};');
    } else {
      lines.push(`export type ${optionsTypeName} = ProvideCdiOptions<${externalsType}, ${prefix}Overrides>;`);
    }
    lines.push('');

    const paramSig = requiresExternals ? `options: ${optionsTypeName}` : `options?: ${optionsTypeName}`;
    lines.push(`export /* @__PURE__ */ function provide${prefix}Cdi(${paramSig}): EnvironmentProviders {`);
    lines.push(`  return provideCdiScope<${externalsType}, ${prefix}Overrides, ${prefix}Scope>({`);
    lines.push(`    createScope: (externals, overrides) => create${prefix}Scope(externals, overrides),`);
    if (surface.hasObservers) {
      lines.push(`    registerObservers: register${prefix}Observers,`);
    }
    if (surface.startup !== undefined) {
      emitRegisterStartupProperty(lines, surface.startup, rootPrefix);
      lines.push(
        requiresExternals ? '    startupMode: options.startupMode,' : '    startupMode: options?.startupMode,'
      );
    }
    if (hasAutoExternals) {
      emitAutoWiredExternalsExpression(
        lines,
        '    ',
        requiresExternals ? 'options.externals()' : 'options?.externals?.()',
        !requiresExternals,
        externalSlots,
        resolveAlias
      );
      lines.push(requiresExternals ? '    overrides: options.overrides,' : '    overrides: options?.overrides,');
    } else if (requiresExternals) {
      lines.push('    externals: options.externals,');
      lines.push('    overrides: options.overrides,');
    } else {
      lines.push('    externals: options?.externals,');
      lines.push('    overrides: options?.overrides,');
    }
    lines.push('    bindings: [');

    for (const binding of surface.bindings) {
      const fields: string[] = [];
      if (binding.tokenImport !== undefined) {
        fields.push(`token: ${resolveAlias(binding.tokenImport)}`);
      }
      fields.push(`name: ${quoteLiteral(binding.name)}`);
      if (binding.qualifier !== undefined) {
        fields.push(`qualifier: ${quoteLiteral(binding.qualifier)}`);
      }
      fields.push(`scope: ${quoteLiteral(binding.scope)}`);
      if (binding.eagerSingleton) {
        fields.push('eagerSingleton: true');
      }
      if (binding.resolverFnName !== undefined) {
        fields.push(
          prefix === rootPrefix
            ? `resolve: ${binding.resolverFnName}`
            : `resolve: scope => ${binding.resolverFnName}(scope as unknown as ${rootPrefix}Scope)`
        );
      }
      if (binding.asyncResolverFnName !== undefined) {
        fields.push(
          prefix === rootPrefix
            ? `resolveAsync: ${binding.asyncResolverFnName}`
            : `resolveAsync: scope => ${binding.asyncResolverFnName}(scope as unknown as ${rootPrefix}Scope)`
        );
      }
      if (binding.lazyProxyMethods !== undefined) {
        fields.push(`lazyProxyMethods: [${binding.lazyProxyMethods.map(quoteLiteral).join(', ')}]`);
      }
      if (binding.erasedGenericParams !== undefined) {
        fields.push(`erasedGenericParams: [${binding.erasedGenericParams.map(quoteLiteral).join(', ')}]`);
      }
      lines.push(`      { ${fields.join(', ')} },`);
    }

    lines.push('    ]');
    lines.push('  });');
    lines.push('}');

    for (const namedScope of surface.namedScopeProviders) {
      lines.push('');
      emitNamedScopeProviderFunction(lines, surface, namedScope, resolveAlias);
    }

    if (surface.childScopeTokenImports.length > 0) {
      const tokenExprs = surface.childScopeTokenImports.map(resolveAlias).join(', ');
      lines.push('');
      lines.push(
        `export /* @__PURE__ */ function provide${prefix}ChildScope<ChildExternals extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>>(`
      );
      lines.push('  scopeName: string,');
      lines.push('  externals?: () => ChildExternals');
      lines.push('): Provider[] {');
      lines.push(`  return provideCdiChildScope(scopeName, { externals, tokens: [${tokenExprs}] });`);
      lines.push('}');
    }
  }
}
