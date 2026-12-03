/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { ResolvedBeanNode, ResolvedConstructorDep, ValidatedBeanGraph } from '../graph-builder';
import type { ImportExtensionMode, SymbolId } from '../models';

const IDENTIFIER_COLLATOR = new Intl.Collator();
const DECLARATION_KEYWORDS = new Set(['class', 'const', 'function', 'interface', 'type']);
const MEMBER_KEYWORDS = new Set(['get', 'override', 'readonly']);

/**
 * Options passed to {@link SymbolAndImportPlanner.emitScopedHeaderImports}.
 */
export type EmitScopedHeaderImportsOptions = {
  readonly fromDir: string;
  readonly extSuffix: string;
  readonly runtimeTypes: readonly string[];
  readonly runtimeValues: readonly string[];
  readonly externalPkgTypeImports: ReadonlyMap<string, ReadonlySet<string>>;
  readonly typeImportsByFile: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly valueImportsByFile: ReadonlyMap<string, ReadonlyMap<string, string>>;
};

/**
 * Assigned TypeScript identifier names, import aliases, and scope tokens for a single {@link ResolvedBeanNode}.
 */
export type BeanSymbolNames = {
  readonly bean: ResolvedBeanNode;
  readonly importedRootExportName: string;
  readonly importedRootAlias: string;
  readonly classImportAlias: string;
  readonly uniqueBeanKey: string;
  readonly instanceTypeText: string;
  readonly propertyKey: string;
  readonly tokenConst: string;
  readonly resolverFnName: string;
  readonly asyncResolverFnName: string;
  readonly decoratorFnName: string;
  readonly assistedHelperFnName: string;
  readonly sliceNames: readonly string[];
};

/**
 * Pure identifier-casing and module-specifier formatting utilities shared across code emission stages.
 */
export class EmitterNamingHelpers {
  /**
   * Resolves the file extension suffix appended to relative module specifiers.
   */
  public resolveExtensionSuffix(mode: ImportExtensionMode, prefersJs: boolean): string {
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

  /**
   * Computes a POSIX-normalized relative import specifier (or bare package specifier for `pkg://` origins).
   */
  public formatRelativeSpecifier(fromDir: string, targetFilePath: string, extSuffix: string): string {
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

  /**
   * Replaces namespace dots with underscores so dotted names form valid TypeScript identifiers.
   */
  public toIdentifierPart(name: string): string {
    return name.replace(/\./g, '_');
  }

  /**
   * Converts a PascalCase or dotted symbol name into a `camelCase` property key.
   */
  public toCamelCase(name: string): string {
    const ident = this.toIdentifierPart(name);
    return `${ident.charAt(0).toLowerCase()}${ident.slice(1)}`;
  }

  /**
   * Converts an identifier into `SCREAMING_SNAKE_CASE` for generated `Symbol(...)` token constants.
   */
  public toScreamingSnake(name: string): string {
    return name
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/[^A-Za-z0-9]+/g, '_')
      .toUpperCase();
  }

  /**
   * Converts a scope or identifier string into `PascalCase` (for example `'request'` -> `'Request'`).
   */
  public toPascalCase(name: string): string {
    return name
      .split(/[^A-Za-z0-9]+/)
      .filter(part => part.length > 0)
      .map(part => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
      .join('');
  }

  /**
   * Formats `value` as a Biome-compatible TypeScript string literal, switching to double quotes when `value` contains `'`.
   */
  public quoteString(value: string): string {
    return value.includes("'") ? JSON.stringify(value) : `'${value.replace(/\\/g, '\\\\')}'`;
  }

  /**
   * Formats a resolver `scope` parameter declaration and optional root-scope narrowing statement when `@ContainerRoot` slices share the resolver.
   */
  public bindResolverScopeParam(
    rootPrefix: string,
    sliceNames: readonly string[]
  ): { readonly paramDecl: string; readonly narrowingLine?: string } {
    if (sliceNames.length === 0) {
      return { paramDecl: `scope: ${rootPrefix}Scope` };
    }
    const unionType = [rootPrefix, ...sliceNames].map(name => `${name}Scope`).join(' | ');
    return {
      paramDecl: `rawScope: ${unionType}`,
      narrowingLine: `  const scope = rawScope as unknown as ${rootPrefix}Scope;`
    };
  }

  /**
   * Appends `narrowingLine` to `lines` when a slice-union resolver narrows `rawScope` to the root container scope.
   */
  public emitScopeNarrowing(lines: string[], narrowingLine: string | undefined): void {
    if (narrowingLine !== undefined) {
      lines.push(narrowingLine);
    }
  }
}

/**
 * Options passed to {@link SymbolAndImportPlanner.emitHeaderImports}.
 */
export type EmitHeaderImportsOptions = {
  readonly outputDir: string;
  readonly extSuffix: string;
  readonly emitPluginRegistry: boolean;
  readonly useLiteScope: boolean;
};

/**
 * Assigns collision-free bean aliases/tokens and emits sorted value and `import type` header blocks.
 */
export class SymbolAndImportPlanner {
  public constructor(private readonly naming: EmitterNamingHelpers) {}

  /**
   * Assigns collision-free import aliases, resolver function names, and token constants in topological order.
   */
  public assignBeanSymbolNames(graph: ValidatedBeanGraph): {
    readonly map: ReadonlyMap<SymbolId, BeanSymbolNames>;
    readonly ordered: readonly BeanSymbolNames[];
  } {
    const map = new Map<SymbolId, BeanSymbolNames>();
    const ordered: BeanSymbolNames[] = [];
    const rootAliasByFileAndExport = new Map<string, string>();
    const usedRootAliases = new Set<string>();
    const usedBeanKeys = new Set<string>();
    const sliceNamesByBeanId = new Map<SymbolId, string[]>();
    for (const slice of graph.slices) {
      for (const beanId of slice.beanIds) {
        const existing = sliceNamesByBeanId.get(beanId);
        if (existing !== undefined) {
          existing.push(slice.name);
        } else {
          sliceNamesByBeanId.set(beanId, [slice.name]);
        }
      }
    }

    for (const id of graph.topologicalOrder) {
      const bean = graph.beans.get(id) as ResolvedBeanNode;
      const dotIdx = bean.className.indexOf('.');
      const rootExportName = dotIdx === -1 ? bean.className : bean.className.slice(0, dotIdx);
      const memberSuffix = dotIdx === -1 ? '' : bean.className.slice(dotIdx);
      const fileRootKey = `${bean.filePath}#${rootExportName}`;

      let rootAlias = rootAliasByFileAndExport.get(fileRootKey);
      if (rootAlias === undefined) {
        rootAlias = rootExportName;
        let suffix = 2;
        while (usedRootAliases.has(rootAlias)) {
          rootAlias = `${rootExportName}${suffix++}`;
        }
        usedRootAliases.add(rootAlias);
        rootAliasByFileAndExport.set(fileRootKey, rootAlias);
      }

      const classAlias = `${rootAlias}${memberSuffix}`;
      const sanitizedClassAlias = this.naming.toIdentifierPart(classAlias);
      const rawKey =
        bean.specializationSuffix !== undefined
          ? `${sanitizedClassAlias}_${bean.specializationSuffix}`
          : sanitizedClassAlias;
      let uniqueBeanKey = rawKey;
      let keySuffix = 2;
      while (usedBeanKeys.has(uniqueBeanKey)) {
        uniqueBeanKey = `${rawKey}${keySuffix++}`;
      }
      usedBeanKeys.add(uniqueBeanKey);

      const instanceTypeText =
        bean.producer !== undefined
          ? bean.producer.producedTypeText
          : bean.assistedFactory?.kind === 'interface'
            ? classAlias
            : bean.typeArgumentsText !== undefined
              ? `${classAlias}<${bean.typeArgumentsText}>`
              : bean.specializationSuffix !== undefined
                ? `${classAlias}<unknown>`
                : classAlias;

      const entry: BeanSymbolNames = {
        bean,
        importedRootExportName: rootExportName,
        importedRootAlias: rootAlias,
        classImportAlias: classAlias,
        uniqueBeanKey,
        instanceTypeText,
        propertyKey: this.naming.toCamelCase(uniqueBeanKey),
        tokenConst: `TOKEN_${this.naming.toScreamingSnake(uniqueBeanKey)}`,
        resolverFnName: `resolve${uniqueBeanKey}`,
        asyncResolverFnName: `resolve${uniqueBeanKey}Async`,
        decoratorFnName: `wrapWith${uniqueBeanKey}`,
        assistedHelperFnName: `createAssisted${uniqueBeanKey}`,
        sliceNames: sliceNamesByBeanId.get(id) ?? []
      };
      map.set(id, entry);
      ordered.push(entry);
    }

    return { map, ordered };
  }

  /**
   * Emits the generated file banner, `@sateen/cdi` runtime imports, external package type imports, and sorted workspace imports.
   */
  public emitHeaderImports(
    lines: string[],
    graph: ValidatedBeanGraph,
    orderedBeans: readonly BeanSymbolNames[],
    options: EmitHeaderImportsOptions
  ): void {
    const { outputDir, extSuffix, emitPluginRegistry, useLiteScope } = options;
    const valueImportsByFile = new Map<string, Map<string, string>>();
    const typeImportsByFile = new Map<string, Set<string>>();
    const externalPkgTypeImports = new Map<string, Set<string>>();

    const addValueImport = (filePath: string, exportedName: string, localAlias: string): void => {
      let fileMap = valueImportsByFile.get(filePath);
      if (fileMap === undefined) {
        fileMap = new Map<string, string>();
        valueImportsByFile.set(filePath, fileMap);
      }
      fileMap.set(exportedName, localAlias);
    };

    const addTypeImport = (filePath: string, exportedName: string): void => {
      const rootName = exportedName.includes('.') ? exportedName.slice(0, exportedName.indexOf('.')) : exportedName;
      if (valueImportsByFile.get(filePath)?.has(rootName) === true) {
        return;
      }
      let fileSet = typeImportsByFile.get(filePath);
      if (fileSet === undefined) {
        fileSet = new Set<string>();
        typeImportsByFile.set(filePath, fileSet);
      }
      fileSet.add(rootName);
    };

    for (const entry of orderedBeans) {
      if (entry.bean.producer === undefined && entry.bean.exported && !entry.bean.asyncOnly) {
        addValueImport(entry.bean.filePath, entry.importedRootExportName, entry.importedRootAlias);
      }
    }

    for (const entry of orderedBeans) {
      if (entry.bean.producer === undefined && entry.bean.exported && entry.bean.asyncOnly) {
        addTypeImport(entry.bean.filePath, entry.bean.className);
      }
    }

    for (const exposed of graph.exposedInterfaces) {
      addTypeImport(exposed.filePath, exposed.interfaceName);
    }

    for (const ref of graph.referencedTypeImports) {
      addTypeImport(ref.filePath, ref.exportedName);
    }

    const allExternals = [...graph.externals, ...[...graph.scopedExternals.values()].flat()];
    for (const ext of allExternals) {
      if (ext.typeImportFile !== undefined) {
        addTypeImport(ext.typeImportFile, ext.typeName);
      } else if (ext.typeModuleSpecifier !== undefined) {
        let pkgSet = externalPkgTypeImports.get(ext.typeModuleSpecifier);
        if (pkgSet === undefined) {
          pkgSet = new Set<string>();
          externalPkgTypeImports.set(ext.typeModuleSpecifier, pkgSet);
        }
        pkgSet.add(ext.typeName.split('<')[0].split('.')[0]);
      }
    }

    const usesInjectionContext = orderedBeans.some(entry =>
      entry.bean.memberDependencies.some(m => m.bindingMode === 'initializer')
    );
    const usesInjectionPointType = orderedBeans.some(entry => entry.bean.usesInjectionPoint);
    const usesCdiInstanceHelper = orderedBeans.some(entry =>
      this.collectAllDepsOfBean(entry.bean).some(d => d.kind === 'instance')
    );
    const usesMultiBindingHelper = orderedBeans.some(entry =>
      this.collectAllDepsOfBean(entry.bean).some(d => d.kind === 'collection')
    );
    const usesNormalScopeProxy = orderedBeans.some(entry =>
      this.collectAllDepsOfBean(entry.bean).some(
        d => d.kind === 'bean' && d.lazyProxy !== true && d.ambientProxyScope !== undefined
      )
    );
    const usesLazyBeanProxy = orderedBeans.some(entry =>
      this.collectAllDepsOfBean(entry.bean).some(d => d.kind === 'bean' && d.lazyProxy === true)
    );
    const usesAmbientLazyProxy = orderedBeans.some(entry =>
      this.collectAllDepsOfBean(entry.bean).some(
        d => d.kind === 'bean' && d.lazyProxy === true && d.ambientProxyScope !== undefined
      )
    );
    const usesInterfaceInterceptorProxy = orderedBeans.some(
      entry => entry.bean.producer !== undefined && entry.bean.interceptors.length > 0
    );
    const usesAroundConstruct = orderedBeans.some(entry => entry.bean.constructInterceptors.length > 0);
    const usesStartup = (graph.startupTasks?.length ?? 0) > 0;

    const runtimeTypeImports = ['ContainerScope'];
    if (emitPluginRegistry) {
      runtimeTypeImports.push('PluginContract', 'QualifierFilter', 'RuntimePluginRegistration');
    }
    if (usesInjectionPointType) {
      runtimeTypeImports.push('InjectionPoint');
    }
    if (usesStartup) {
      runtimeTypeImports.push('StartupExecutionMode', 'StartupRunFilter');
    }
    runtimeTypeImports.sort();

    const runtimeValueImports = [useLiteScope ? 'createLiteContainerScope' : 'createContainerScope'];
    if (usesCdiInstanceHelper) {
      runtimeValueImports.push('createCdiInstance');
    }
    if (usesInterfaceInterceptorProxy) {
      runtimeValueImports.push('createInterceptedInterfaceProxy');
    }
    if (usesLazyBeanProxy) {
      runtimeValueImports.push('createLazyBeanProxy');
    }
    if (usesNormalScopeProxy) {
      runtimeValueImports.push('createNormalScopeProxy');
    }
    if (usesStartup) {
      runtimeValueImports.push('createStartupCoordinator', 'runScopeStartupTasks');
    }
    if (usesAroundConstruct) {
      runtimeValueImports.push('invokeAroundConstruct');
    }
    if (usesAmbientLazyProxy) {
      runtimeValueImports.push('requireActiveScope');
    }
    if (usesMultiBindingHelper) {
      runtimeValueImports.push('resolveMultiBinding');
    }
    if (usesInjectionContext) {
      runtimeValueImports.push('withInjectionContext');
    }
    runtimeValueImports.sort();

    lines.push('// Generated by @sateen/cdi — do not edit manually.');
    lines.push(`import type { ${runtimeTypeImports.join(', ')} } from '@sateen/cdi';`);
    lines.push(`import { ${runtimeValueImports.join(', ')} } from '@sateen/cdi';`);

    for (const [pkg, names] of [...externalPkgTypeImports.entries()].sort((a, b) =>
      IDENTIFIER_COLLATOR.compare(a[0], b[0])
    )) {
      const sorted = [...names].sort(IDENTIFIER_COLLATOR.compare).join(', ');
      lines.push(`import type { ${sorted} } from '${pkg}';`);
    }

    const allImportFiles = new Set<string>([...valueImportsByFile.keys(), ...typeImportsByFile.keys()]);
    const specifierByFile = new Map<string, string>();
    for (const filePath of allImportFiles) {
      specifierByFile.set(filePath, this.naming.formatRelativeSpecifier(outputDir, filePath, extSuffix));
    }
    const sortedFiles = [...allImportFiles].sort((left, right) =>
      IDENTIFIER_COLLATOR.compare(specifierByFile.get(left) as string, specifierByFile.get(right) as string)
    );

    for (const filePath of sortedFiles) {
      const specifier = specifierByFile.get(filePath) as string;
      const typeSet = typeImportsByFile.get(filePath);
      if (typeSet !== undefined && typeSet.size > 0) {
        const parts = [...typeSet].sort(IDENTIFIER_COLLATOR.compare);
        lines.push(`import type { ${parts.join(', ')} } from '${specifier}';`);
      }
      const valMap = valueImportsByFile.get(filePath);
      if (valMap !== undefined && valMap.size > 0) {
        const parts = [...valMap.entries()]
          .sort((a, b) => IDENTIFIER_COLLATOR.compare(a[0], b[0]))
          .map(([exp, alias]) => (exp === alias ? exp : `${exp} as ${alias}`));
        lines.push(`import { ${parts.join(', ')} } from '${specifier}';`);
      }
    }
  }

  /**
   * Collects all constructor, member, initializer-method, observer, and disposer dependencies referenced by `bean`.
   */
  public collectAllDepsOfBean(bean: ResolvedBeanNode): readonly ResolvedConstructorDep[] {
    const extraObs = bean.observers.flatMap(o => o.extraDependencies);
    const extraDisp = bean.disposer !== undefined ? bean.disposer.extraDependencies : [];
    const initDeps = bean.initializerMethods.flatMap(im => im.dependencies);
    return [
      ...bean.dependencies,
      ...bean.memberDependencies.map(m => m.dependency),
      ...initDeps,
      ...extraObs,
      ...extraDisp
    ];
  }

  /**
   * Scans generated TypeScript body lines for top-level type and value identifier references while excluding local declarations, member accesses, comments, and string literals.
   */
  public collectExternalReferences(lines: readonly string[]): ReadonlySet<string> {
    const source = lines.join('\n');
    const referenced = new Set<string>();
    const declaredLocally = new Set<string>();
    let prevToken = '';
    let idx = 0;
    const length = source.length;

    while (idx < length) {
      const ch = source[idx];
      if (ch === '/' && source[idx + 1] === '*') {
        idx = source.indexOf('*/', idx + 2) + 2;
        continue;
      }
      if (ch === "'" || ch === '"') {
        const quote = ch;
        idx += 1;
        while (source[idx] !== quote) {
          idx += source[idx] === '\\' ? 2 : 1;
        }
        idx += 1;
        prevToken = '';
        continue;
      }
      if (ch <= ' ') {
        idx += 1;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let end = idx + 1;
        while (end < length && /[A-Za-z0-9_$]/.test(source[end])) {
          end += 1;
        }
        const ident = source.slice(idx, end);
        const isColonLabel = source[end] === ':' || (source[end] === '?' && source[end + 1] === ':');
        if (DECLARATION_KEYWORDS.has(prevToken)) {
          declaredLocally.add(ident);
        } else if (!(prevToken === '.' || MEMBER_KEYWORDS.has(prevToken) || isColonLabel)) {
          referenced.add(ident);
        }
        prevToken = ident;
        idx = end;
        continue;
      }
      prevToken = ch;
      idx += 1;
    }

    for (const local of declaredLocally) {
      referenced.delete(local);
    }
    return referenced;
  }

  /**
   * Emits the generated file banner and sorted `@sateen/cdi`, external package, and relative/workspace `import type` and `import` declarations for a single chunk/module.
   */
  public emitScopedHeaderImports(headerLines: string[], options: EmitScopedHeaderImportsOptions): void {
    const {
      fromDir,
      extSuffix,
      runtimeTypes,
      runtimeValues,
      externalPkgTypeImports,
      typeImportsByFile,
      valueImportsByFile
    } = options;

    headerLines.push('// Generated by @sateen/cdi — do not edit manually.');
    if (runtimeTypes.length > 0) {
      headerLines.push(`import type { ${runtimeTypes.join(', ')} } from '@sateen/cdi';`);
    }
    if (runtimeValues.length > 0) {
      headerLines.push(`import { ${runtimeValues.join(', ')} } from '@sateen/cdi';`);
    }

    for (const [pkg, names] of [...externalPkgTypeImports.entries()].sort((a, b) =>
      IDENTIFIER_COLLATOR.compare(a[0], b[0])
    )) {
      headerLines.push(`import type { ${[...names].sort(IDENTIFIER_COLLATOR.compare).join(', ')} } from '${pkg}';`);
    }

    const allTargetFiles = new Set<string>([...valueImportsByFile.keys(), ...typeImportsByFile.keys()]);
    const specifierByTarget = new Map<string, string>();
    for (const targetFile of allTargetFiles) {
      specifierByTarget.set(targetFile, this.naming.formatRelativeSpecifier(fromDir, targetFile, extSuffix));
    }
    const sortedTargets = [...allTargetFiles].sort((left, right) =>
      IDENTIFIER_COLLATOR.compare(specifierByTarget.get(left) as string, specifierByTarget.get(right) as string)
    );

    for (const targetFile of sortedTargets) {
      const specifier = specifierByTarget.get(targetFile) as string;
      const typeMap = typeImportsByFile.get(targetFile);
      if (typeMap !== undefined) {
        const parts = [...typeMap.entries()]
          .sort((a, b) => IDENTIFIER_COLLATOR.compare(a[0], b[0]))
          .map(([exp, alias]) => (exp === alias ? exp : `${exp} as ${alias}`));
        headerLines.push(`import type { ${parts.join(', ')} } from '${specifier}';`);
      }
      const valMap = valueImportsByFile.get(targetFile);
      if (valMap !== undefined) {
        const parts = [...valMap.entries()]
          .sort((a, b) => IDENTIFIER_COLLATOR.compare(a[0], b[0]))
          .map(([exp, alias]) => (exp === alias ? exp : `${exp} as ${alias}`));
        headerLines.push(`import { ${parts.join(', ')} } from '${specifier}';`);
      }
    }
  }
}
