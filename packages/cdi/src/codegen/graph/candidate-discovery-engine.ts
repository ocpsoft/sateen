/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '../../errors';
import {
  formatQualifierSetKey,
  normalizeQualifierFilter,
  qualifierSetMatches,
  resolveStoredQualifiers
} from '../../runtime/qualifier-utils';
import type { DiscoveryMode } from '../../types';
import {
  type CanonicalTypeExpr,
  canonicalizeTypeExpr,
  collectWorkspaceTypeImports,
  formatCanonicalKey,
  formatReadableType,
  substituteTypeExpr,
  unifyTypeExpr
} from '../generic-types';
import {
  type CdiAlternativesConfig,
  type ExternalDependencyConfig,
  isAnalyzableFileOrigin,
  type ModuleResolver,
  type ParsedSourceFile,
  type SymbolId
} from '../models';
import { assertSafePropertyKey } from '../security-paths';
import type { CandidateTypeIndex } from './candidate-type-index';
import type { CustomDecoratorResolver } from './custom-decorator-resolver';
import type {
  CandidateClassRecord,
  DynamicDiscoveryHooks,
  ExposedGenericInterfaceDeclaration,
  OpenGenericTemplate
} from './graph-contract-types';
import type { ResolvedExternalSlot } from './graph-node-types';
import type { HeritageHierarchyResolver } from './heritage-hierarchy-resolver';

const IDENTIFIER_COLLATOR = new Intl.Collator();

/**
 * Evaluates whether a bean or `@Produces()` member's `@Profile(...)` expressions are satisfied by `activeProfiles`.
 */
export function isProfileActive(profiles: readonly string[] | undefined, activeProfiles: ReadonlySet<string>): boolean {
  if (profiles === undefined || profiles.length === 0) {
    return true;
  }
  let hasPositive = false;
  let positiveMatched = false;
  for (const expr of profiles) {
    if (expr.startsWith('!')) {
      if (activeProfiles.has(expr.slice(1))) {
        return false;
      }
    } else {
      hasPositive = true;
      if (activeProfiles.has(expr)) {
        positiveMatched = true;
      }
    }
  }
  return !hasPositive || positiveMatched;
}

/**
 * Evaluates whether a candidate bean is permitted under `beans.json` `alternatives` configuration.
 */
export function isCandidateAlternativeEnabled(
  record: Pick<CandidateClassRecord, 'effectiveAlternative' | 'forcedAlternative' | 'appliedStereotypes' | 'info'>,
  alternativesConfig: CdiAlternativesConfig | undefined
): boolean {
  if (!record.effectiveAlternative || record.forcedAlternative || alternativesConfig === undefined) {
    return true;
  }
  if (record.info.hasExplicitPriority && record.info.alternative) {
    return true;
  }
  const isListConfig = (cfg: CdiAlternativesConfig): cfg is readonly string[] => Array.isArray(cfg);
  const enabledClasses = isListConfig(alternativesConfig) ? alternativesConfig : (alternativesConfig.classes ?? []);
  if (enabledClasses.includes(record.info.name)) {
    return true;
  }
  const enabledStereotypes = isListConfig(alternativesConfig) ? [] : (alternativesConfig.stereotypes ?? []);
  return record.appliedStereotypes.some(st => enabledStereotypes.includes(st));
}

/**
 * Indexes workspace and SPI AST files, `@Specializes` hierarchies, `CdiExternals`, `@Decorator` chains, and open generic templates.
 */
export class CandidateDiscoveryEngine {
  public constructor(
    private readonly resolver: ModuleResolver,
    private readonly heritage: HeritageHierarchyResolver,
    private readonly customDecorators: CustomDecoratorResolver
  ) {}

  public registerProgrammaticExternals(
    programmaticExternals: readonly ExternalDependencyConfig[] | undefined,
    externalsMap: Map<string, ResolvedExternalSlot>,
    typeIndex: CandidateTypeIndex
  ): void {
    for (const ext of programmaticExternals ?? []) {
      assertSafePropertyKey(ext.name);
      const targetSymbolId = ext.from !== undefined ? `${ext.from}#${ext.typeName}` : `primitive#${ext.typeName}`;
      const extQualifiers = normalizeQualifierFilter(ext.qualifier);
      const slot: ResolvedExternalSlot = {
        propertyName: ext.name,
        targetSymbolId,
        typeName: ext.typeName,
        typeModuleSpecifier: ext.from,
        rawTypeText: ext.typeName,
        qualifier: formatQualifierSetKey(extQualifiers),
        qualifiers: extQualifiers,
        scope: ext.scope,
        optional: ext.optional
      };
      externalsMap.set(`${ext.scope ?? ''}::${ext.name}`, slot);
      typeIndex.registerExternal(slot);
    }
  }

  public indexParsedFile(
    file: ParsedSourceFile,
    allClasses: Map<SymbolId, CandidateClassRecord>,
    openTemplates: Map<SymbolId, OpenGenericTemplate>,
    interfaceDeclarations: Map<
      SymbolId,
      {
        readonly name: string;
        readonly filePath: string;
        readonly hasContractToken: boolean;
        readonly hasValueDeclaration: boolean;
      }
    >,
    externalsMap: Map<string, ResolvedExternalSlot>,
    externalsSourceInterfaces: Array<{ readonly filePath: string; readonly interfaceName: string }>,
    forcedAlternatives: ReadonlySet<SymbolId>,
    workspaceTypeImportsMap: Map<string, Set<string>>,
    typeIndex: CandidateTypeIndex,
    activeProfiles: ReadonlySet<string> = new Set(),
    genericInterfaceDeclarations: Map<SymbolId, ExposedGenericInterfaceDeclaration> = new Map(),
    exportedAbstractGenericIds: Set<SymbolId> = new Set(),
    forcedAlternativePriorities?: ReadonlyMap<SymbolId, number>
  ): void {
    for (const symName of file.typeOnlyDeclarations) {
      const ifaceMeta = file.interfaces.get(symName);
      if (file.localExports.has(symName) && !file.externalsInterfaces.includes(symName) && ifaceMeta !== undefined) {
        const ifaceSymbolId: SymbolId = `${file.filePath}#${symName}`;
        if (ifaceMeta.typeParameters.length === 0) {
          interfaceDeclarations.set(ifaceSymbolId, {
            name: symName,
            filePath: file.filePath,
            hasContractToken: ifaceMeta.hasContractToken === true,
            hasValueDeclaration: ifaceMeta.hasValueDeclaration === true
          });
        } else {
          genericInterfaceDeclarations.set(ifaceSymbolId, {
            interfaceSymbolId: ifaceSymbolId,
            interfaceName: symName,
            filePath: file.filePath,
            typeParameters: ifaceMeta.typeParameters,
            hasContractToken: ifaceMeta.hasContractToken === true,
            hasValueDeclaration: ifaceMeta.hasValueDeclaration === true
          });
        }
      }
    }

    for (const ifaceName of file.externalsInterfaces) {
      const exists = externalsSourceInterfaces.some(
        entry => entry.filePath === file.filePath && entry.interfaceName === ifaceName
      );
      if (!exists) {
        externalsSourceInterfaces.push({ filePath: file.filePath, interfaceName: ifaceName });
      }
    }

    for (const ext of file.externals) {
      const slotKey = `${ext.scope ?? ''}::${ext.propertyName}`;
      if (!externalsMap.has(slotKey)) {
        const canonTarget = canonicalizeTypeExpr(ext.target, file.filePath, this.resolver);
        const targetSymbolId = formatCanonicalKey(canonTarget);
        const tempImports = new Map<string, Set<string>>();
        const allExported = collectWorkspaceTypeImports(canonTarget, this.resolver, tempImports);
        if (allExported) {
          this.heritage.mergeTypeImports(workspaceTypeImportsMap, tempImports);
        }

        let typeImportFile: string | undefined;
        let typeModuleSpecifier: string | undefined;
        let valueTokenName: string | undefined;
        let valueTokenImportFile: string | undefined;
        let valueTokenModuleSpecifier: string | undefined;
        if (canonTarget.kind === 'symbol') {
          const [targetOrigin, targetSymName] = this.heritage.splitSymbolId(canonTarget.symbolId);
          if (isAnalyzableFileOrigin(targetOrigin)) {
            if (canonTarget.typeArgs.length === 0) {
              typeImportFile = targetOrigin;
            }
            const targetParsed = this.resolver.getParsedFile(targetOrigin);
            if (
              targetParsed?.localExports.has(targetSymName) &&
              !targetParsed.typeOnlyDeclarations.has(targetSymName)
            ) {
              valueTokenName = targetSymName;
              valueTokenImportFile = targetOrigin;
            }
          } else if (ext.target.kind === 'ref') {
            const rootRef = ext.target.name.includes('.')
              ? ext.target.name.slice(0, ext.target.name.indexOf('.'))
              : ext.target.name;
            const importBinding = file.imports.get(rootRef);
            if (allExported) {
              typeModuleSpecifier = importBinding?.moduleSpecifier;
            }
            if (
              importBinding !== undefined &&
              importBinding.importedName !== '*' &&
              importBinding.importedName !== 'default'
            ) {
              valueTokenName = importBinding.importedName;
              valueTokenModuleSpecifier = importBinding.moduleSpecifier;
            }
          }
        }

        const extQualifiers = resolveStoredQualifiers(ext.qualifiers, ext.qualifier);
        const slot: ResolvedExternalSlot = {
          propertyName: ext.propertyName,
          targetSymbolId,
          typeName: allExported ? formatReadableType(canonTarget) : ext.rawTypeText,
          typeImportFile,
          typeModuleSpecifier,
          rawTypeText: ext.rawTypeText,
          qualifier: formatQualifierSetKey(extQualifiers),
          qualifiers: extQualifiers,
          scope: ext.scope,
          optional: ext.optional,
          valueTokenName,
          valueTokenImportFile,
          valueTokenModuleSpecifier
        };
        externalsMap.set(slotKey, slot);
        typeIndex.registerExternal(slot);
      }
    }

    for (const cls of file.classes) {
      if (cls.vetoed || !isProfileActive(cls.profiles, activeProfiles)) {
        continue;
      }
      const baseId = `${file.filePath}#${cls.name}`;
      if (cls.typeParameters.length > 0) {
        if (cls.isAbstract) {
          if (cls.exported) {
            exportedAbstractGenericIds.add(baseId);
          }
          continue;
        }
        if (openTemplates.has(baseId)) {
          continue;
        }
        const customEffects = this.customDecorators.resolveCustomDecorators(
          cls.filePath,
          cls.name,
          cls.explicitScope,
          cls.explicitScopeProxy,
          cls.explicitScopeParent,
          resolveStoredQualifiers(cls.qualifiers, cls.qualifier),
          cls.hasExplicitPriority,
          cls.priority,
          cls.alternative,
          cls.lazy,
          cls.customClassDecorators
        );
        const typeParamScope = new Set(cls.typeParameters);
        const selfPattern: CanonicalTypeExpr = {
          kind: 'symbol',
          symbolId: baseId,
          typeArgs: cls.typeParameters.map(name => ({ kind: 'typeParam', name }))
        };
        const supertypePatterns = this.heritage.expandTransitiveSupertypes(cls, file, typeParamScope);
        const exposedPatterns = this.heritage.computeExposedTypes(
          [selfPattern, ...supertypePatterns],
          cls.typed,
          cls.filePath,
          typeParamScope,
          cls.name
        );
        let delegatePattern: CanonicalTypeExpr | undefined;
        if (cls.decorator) {
          const delegateParams = cls.constructorParams.filter(p => p.kind === 'delegate');
          if (delegateParams.length === 1) {
            delegatePattern = canonicalizeTypeExpr(
              delegateParams[0].target,
              cls.filePath,
              this.resolver,
              typeParamScope
            );
          }
        }
        const template: OpenGenericTemplate = {
          baseId,
          info: cls,
          customEffects,
          forcedAlternative: forcedAlternatives.has(baseId),
          forcedAlternativePriority: forcedAlternativePriorities?.get(baseId),
          selfPattern,
          supertypePatterns,
          exposedPatterns,
          delegatePattern
        };
        openTemplates.set(baseId, template);
        typeIndex.registerOpenTemplate(template);
        continue;
      }

      if (allClasses.has(baseId)) {
        continue;
      }
      const customEffects = this.customDecorators.resolveCustomDecorators(
        cls.filePath,
        cls.name,
        cls.explicitScope,
        cls.explicitScopeProxy,
        cls.explicitScopeParent,
        resolveStoredQualifiers(cls.qualifiers, cls.qualifier),
        cls.hasExplicitPriority,
        cls.priority,
        cls.alternative,
        cls.lazy,
        cls.customClassDecorators
      );
      const selfExpr: CanonicalTypeExpr = { kind: 'symbol', symbolId: baseId, typeArgs: [] };
      const supertypeExprs = this.heritage.expandTransitiveSupertypes(cls, file, new Set<string>());
      const exposedTypeExprs = this.heritage.computeExposedTypes(
        [selfExpr, ...supertypeExprs],
        cls.typed,
        cls.filePath,
        new Set<string>(),
        cls.name
      );

      allClasses.set(baseId, {
        id: baseId,
        baseId,
        info: cls,
        resolvedScope: customEffects.resolvedScope,
        resolvedScopeProxied: customEffects.resolvedScopeProxied,
        resolvedScopeParent: customEffects.resolvedScopeParent,
        effectiveAnnotated: cls.annotated || customEffects.matchedAnyCdiDecorator,
        effectiveQualifier: customEffects.effectiveQualifier,
        effectiveQualifiers: customEffects.effectiveQualifiers,
        effectiveExplicitDefault: cls.explicitDefault === true,
        effectiveNonbindingKeys: customEffects.effectiveNonbindingKeys,
        effectiveMapKey: cls.mapKey,
        appliedStereotypes: customEffects.appliedStereotypes,
        effectivePrimary: cls.primary,
        effectiveAlternative: customEffects.effectiveAlternative,
        effectivePriority: customEffects.effectivePriority,
        effectiveLazy: customEffects.effectiveLazy,
        stereotypeInterceptors: customEffects.stereotypeInterceptors,
        boundClassInterceptors: customEffects.boundClassInterceptors,
        supertypeExprs,
        supertypeIds: supertypeExprs.map(formatCanonicalKey),
        supertypeNames: supertypeExprs.map(formatReadableType),
        exposedTypeExprs,
        exposedTypeIds: exposedTypeExprs.map(formatCanonicalKey),
        exposedTypeNames: exposedTypeExprs.map(formatReadableType),
        forcedAlternative: forcedAlternatives.has(baseId),
        forcedAlternativePriority: forcedAlternativePriorities?.get(baseId),
        isOpenSpecialization: false,
        substitutions: new Map(),
        specializationArgs: []
      });
    }
  }

  public applySpecializations(
    allClasses: Map<SymbolId, CandidateClassRecord>,
    allowedClasses?: ReadonlySet<SymbolId>
  ): ReadonlySet<SymbolId> {
    const specializedSuperToChild = new Map<SymbolId, CandidateClassRecord>();

    for (const record of allClasses.values()) {
      if (!record.info.specializes) {
        continue;
      }
      if (allowedClasses !== undefined && !allowedClasses.has(record.id)) {
        continue;
      }
      if (record.info.extendsType === undefined) {
        throw new CdiDeploymentError(
          'INVALID_SPECIALIZATION',
          `@Specializes class '${record.info.name}' must directly extend another managed bean class.`
        );
      }
      const parentExpr = canonicalizeTypeExpr(record.info.extendsType, record.info.filePath, this.resolver);
      const parentId = formatCanonicalKey(parentExpr);
      const parentRecord = allClasses.get(parentId);
      if (parentRecord === undefined) {
        throw new CdiDeploymentError(
          'INVALID_SPECIALIZATION',
          `@Specializes class '${record.info.name}' extends '${formatReadableType(parentExpr)}', which is not a managed bean.`
        );
      }
      const existingChild = specializedSuperToChild.get(parentId);
      if (existingChild !== undefined) {
        throw new CdiDeploymentError(
          'INVALID_SPECIALIZATION',
          `Inconsistent specialization: both '${existingChild.info.name}' and '${record.info.name}' specialize '${parentRecord.info.name}'.`
        );
      }
      specializedSuperToChild.set(parentId, record);
    }

    for (const [superId, childRecord] of specializedSuperToChild.entries()) {
      let ancestor: CandidateClassRecord | undefined = allClasses.get(superId);
      while (ancestor !== undefined) {
        if (childRecord.resolvedScope === undefined && ancestor.resolvedScope !== undefined) {
          childRecord.resolvedScope = ancestor.resolvedScope;
        }
        if (childRecord.effectiveQualifiers.length === 0 && ancestor.effectiveQualifiers.length > 0) {
          childRecord.effectiveQualifier = ancestor.effectiveQualifier;
          childRecord.effectiveQualifiers = ancestor.effectiveQualifiers;
          childRecord.effectiveExplicitDefault = ancestor.effectiveExplicitDefault;
          childRecord.effectiveNonbindingKeys = ancestor.effectiveNonbindingKeys;
        }
        if (childRecord.effectiveMapKey === undefined && ancestor.effectiveMapKey !== undefined) {
          childRecord.effectiveMapKey = ancestor.effectiveMapKey;
        }
        const nextParentExpr =
          ancestor.info.extendsType !== undefined
            ? canonicalizeTypeExpr(ancestor.info.extendsType, ancestor.info.filePath, this.resolver)
            : undefined;
        ancestor = nextParentExpr !== undefined ? allClasses.get(formatCanonicalKey(nextParentExpr)) : undefined;
      }
    }

    return new Set<SymbolId>(specializedSuperToChild.keys());
  }

  public indexClosedDecorators(
    activeCandidates: ReadonlyMap<SymbolId, CandidateClassRecord>,
    enabledDecorators?: readonly string[]
  ): ReadonlyMap<SymbolId, readonly CandidateClassRecord[]> {
    const map = new Map<SymbolId, CandidateClassRecord[]>();
    for (const record of activeCandidates.values()) {
      if (!record.info.decorator) {
        continue;
      }
      if (enabledDecorators !== undefined && !enabledDecorators.includes(record.info.name)) {
        continue;
      }
      for (const superId of record.supertypeIds) {
        let list = map.get(superId);
        if (list === undefined) {
          list = [];
          map.set(superId, list);
        }
        list.push(record);
      }
    }
    return map;
  }

  public createDynamicHooks(params: {
    readonly discoveryMode: DiscoveryMode;
    readonly disabledSuperIds: ReadonlySet<SymbolId>;
    readonly allowedClasses?: ReadonlySet<SymbolId>;
    readonly injectedSymbolIds?: ReadonlySet<SymbolId>;
    readonly activeProfiles: ReadonlySet<string>;
    readonly alternativesConfig?: CdiAlternativesConfig;
    readonly enabledDecorators?: readonly string[];
    readonly forcedAlternatives: ReadonlySet<SymbolId>;
    readonly allClasses: Map<SymbolId, CandidateClassRecord>;
    readonly openTemplates: Map<SymbolId, OpenGenericTemplate>;
    readonly materializedOpenRecords: Map<SymbolId, CandidateClassRecord>;
    readonly interfaceDeclarations: Map<
      SymbolId,
      {
        readonly name: string;
        readonly filePath: string;
        readonly hasContractToken: boolean;
        readonly hasValueDeclaration: boolean;
      }
    >;
    readonly genericInterfaceDeclarations: Map<SymbolId, ExposedGenericInterfaceDeclaration>;
    readonly exportedAbstractGenericIds: Set<SymbolId>;
    readonly externalsMap: Map<string, ResolvedExternalSlot>;
    readonly externalsSourceInterfaces: Array<{ readonly filePath: string; readonly interfaceName: string }>;
    readonly workspaceTypeImportsMap: Map<string, Set<string>>;
    readonly closedDecoratorsByTarget: ReadonlyMap<SymbolId, readonly CandidateClassRecord[]>;
    readonly activeCandidates: Map<SymbolId, CandidateClassRecord>;
    readonly typeIndex: CandidateTypeIndex;
    readonly pendingQueue: CandidateClassRecord[];
    readonly queuedIds: Set<SymbolId>;
    readonly proxiedScopes: Set<string>;
    readonly scopeParents: Map<string, string>;
    readonly assistedTargetIds: Set<SymbolId>;
  }): DynamicDiscoveryHooks {
    const enqueueRecord = (record: CandidateClassRecord): void => {
      if (!params.queuedIds.has(record.id)) {
        params.queuedIds.add(record.id);
        params.activeCandidates.set(record.id, record);
        params.typeIndex.registerCandidate(record);
        params.pendingQueue.push(record);
      }
    };

    const hasAssistedParams = (record: CandidateClassRecord): boolean => {
      const chain = this.heritage.buildHeritageChain(record.info, record.substitutions);
      return this.heritage.collectEffectiveConstructorParams(chain).some(entry => entry.param.assisted === true);
    };

    const tryDiscoverConcreteClass = (symbolId: SymbolId): CandidateClassRecord | undefined => {
      if (
        params.discoveryMode === 'annotated' ||
        (params.discoveryMode === 'none' &&
          params.allowedClasses === undefined &&
          params.injectedSymbolIds?.has(symbolId) !== true) ||
        params.disabledSuperIds.has(symbolId) ||
        params.assistedTargetIds.has(symbolId)
      ) {
        return undefined;
      }
      const existing = params.allClasses.get(symbolId);
      if (
        existing !== undefined &&
        !existing.info.isAbstract &&
        !existing.info.decorator &&
        existing.exposedTypeIds.includes(symbolId) &&
        isCandidateAlternativeEnabled(existing, params.alternativesConfig)
      ) {
        enqueueRecord(existing);
        return existing;
      }
      const [targetFile, targetName] = this.heritage.splitSymbolId(symbolId);
      if (!isAnalyzableFileOrigin(targetFile)) {
        return undefined;
      }
      const parsed = this.resolver.getParsedFile(targetFile) as ParsedSourceFile;
      for (const scopeName of parsed.proxiedScopes) {
        params.proxiedScopes.add(scopeName);
      }
      for (const [childScope, parentScope] of parsed.scopeParents.entries()) {
        params.scopeParents.set(childScope, parentScope);
      }
      this.indexParsedFile(
        parsed,
        params.allClasses,
        params.openTemplates,
        params.interfaceDeclarations,
        params.externalsMap,
        params.externalsSourceInterfaces,
        params.forcedAlternatives,
        params.workspaceTypeImportsMap,
        params.typeIndex,
        params.activeProfiles,
        params.genericInterfaceDeclarations,
        params.exportedAbstractGenericIds
      );
      const newlyIndexed = params.allClasses.get(`${parsed.filePath}#${targetName}`);
      if (newlyIndexed !== undefined && !newlyIndexed.info.isAbstract) {
        if (hasAssistedParams(newlyIndexed)) {
          params.assistedTargetIds.add(newlyIndexed.id);
          return undefined;
        }
        if (
          !params.disabledSuperIds.has(newlyIndexed.id) &&
          newlyIndexed.exposedTypeIds.includes(symbolId) &&
          isCandidateAlternativeEnabled(newlyIndexed, params.alternativesConfig)
        ) {
          enqueueRecord(newlyIndexed);
          return newlyIndexed;
        }
      }
      return undefined;
    };

    const findOpenBeanSpecializations = (
      targetExpr: CanonicalTypeExpr,
      requestedQualifiers: readonly string[]
    ): readonly CandidateClassRecord[] => {
      if (targetExpr.kind !== 'symbol') {
        return [];
      }
      const results: CandidateClassRecord[] = [];
      for (const template of params.typeIndex.getOpenBeanTemplatesForSymbol(targetExpr.symbolId)) {
        if (params.allowedClasses !== undefined && !params.allowedClasses.has(template.baseId)) {
          continue;
        }
        if (
          params.discoveryMode === 'none' &&
          params.allowedClasses === undefined &&
          params.injectedSymbolIds?.has(template.baseId) !== true
        ) {
          continue;
        }
        const discoverable =
          template.customEffects.resolvedScope !== undefined ||
          template.info.annotated ||
          template.customEffects.matchedAnyCdiDecorator ||
          template.forcedAlternative ||
          params.discoveryMode !== 'annotated';
        if (!discoverable) {
          continue;
        }
        if (
          !qualifierSetMatches(
            template.customEffects.effectiveQualifiers,
            requestedQualifiers,
            template.info.explicitDefault === true,
            template.customEffects.effectiveNonbindingKeys
          )
        ) {
          continue;
        }
        for (const pattern of template.exposedPatterns) {
          const bindings = new Map<string, CanonicalTypeExpr>();
          if (
            unifyTypeExpr(pattern, targetExpr, bindings) &&
            template.info.typeParameters.every(tp => bindings.has(tp))
          ) {
            const specRecord = this.getOrCreateSpecialization(template, bindings, params.materializedOpenRecords);
            if (isCandidateAlternativeEnabled(specRecord, params.alternativesConfig)) {
              results.push(specRecord);
            }
            break;
          }
        }
      }
      return results;
    };

    const resolveDecoratorsForTarget = (targetExpr: CanonicalTypeExpr, targetId: SymbolId): readonly SymbolId[] => {
      const combined: CandidateClassRecord[] = [...(params.closedDecoratorsByTarget.get(targetId) ?? [])];
      for (const template of params.typeIndex.getOpenDecoratorTemplates()) {
        if (params.allowedClasses !== undefined && !params.allowedClasses.has(template.baseId)) {
          continue;
        }
        if (params.enabledDecorators !== undefined && !params.enabledDecorators.includes(template.info.name)) {
          continue;
        }
        if (template.delegatePattern === undefined) {
          throw new CdiDeploymentError(
            'INVALID_DECORATOR',
            `@Decorator class '${template.info.name}' must declare exactly one Delegate<Interface> constructor parameter matching an implemented interface.`
          );
        }
        const bindings = new Map<string, CanonicalTypeExpr>();
        if (
          unifyTypeExpr(template.delegatePattern, targetExpr, bindings) &&
          template.info.typeParameters.every(tp => bindings.has(tp))
        ) {
          const specializedDec = this.getOrCreateSpecialization(template, bindings, params.materializedOpenRecords);
          enqueueRecord(specializedDec);
          combined.push(specializedDec);
        }
      }
      if (combined.length === 0) {
        return [];
      }
      if (params.enabledDecorators !== undefined) {
        const order = params.enabledDecorators;
        combined.sort((left, right) => order.indexOf(right.info.name) - order.indexOf(left.info.name));
        return combined.map(d => d.id);
      }
      combined.sort((left, right) =>
        left.effectivePriority !== right.effectivePriority
          ? left.effectivePriority - right.effectivePriority
          : IDENTIFIER_COLLATOR.compare(left.info.name, right.info.name)
      );
      return combined.map(d => d.id);
    };

    return {
      enqueueRecord,
      tryDiscoverConcreteClass,
      findOpenBeanSpecializations,
      resolveDecoratorsForTarget,
      isAssistedTargetClass: (symbolId: SymbolId): boolean => params.assistedTargetIds.has(symbolId)
    };
  }

  private getOrCreateSpecialization(
    template: OpenGenericTemplate,
    bindings: ReadonlyMap<string, CanonicalTypeExpr>,
    cache: Map<SymbolId, CandidateClassRecord>
  ): CandidateClassRecord {
    const specializationArgs = template.info.typeParameters.map(tp => bindings.get(tp) as CanonicalTypeExpr);
    const specExpr: CanonicalTypeExpr = {
      kind: 'symbol',
      symbolId: template.baseId,
      typeArgs: specializationArgs
    };
    const specId = formatCanonicalKey(specExpr);
    const cached = cache.get(specId);
    if (cached !== undefined) {
      return cached;
    }

    const substitutedSupers = template.supertypePatterns.map(pat => substituteTypeExpr(pat, bindings));
    const substitutedExposed = template.exposedPatterns.map(pat => substituteTypeExpr(pat, bindings));
    const created: CandidateClassRecord = {
      id: specId,
      baseId: template.baseId,
      info: template.info,
      resolvedScope: template.customEffects.resolvedScope,
      resolvedScopeProxied: template.customEffects.resolvedScopeProxied,
      resolvedScopeParent: template.customEffects.resolvedScopeParent,
      effectiveAnnotated: template.info.annotated || template.customEffects.matchedAnyCdiDecorator,
      effectiveQualifier: template.customEffects.effectiveQualifier,
      effectiveQualifiers: template.customEffects.effectiveQualifiers,
      effectiveExplicitDefault: template.info.explicitDefault === true,
      effectiveNonbindingKeys: template.customEffects.effectiveNonbindingKeys,
      effectiveMapKey: template.info.mapKey,
      appliedStereotypes: template.customEffects.appliedStereotypes,
      effectivePrimary: template.info.primary,
      effectiveAlternative: template.customEffects.effectiveAlternative,
      effectivePriority: template.customEffects.effectivePriority,
      effectiveLazy: template.customEffects.effectiveLazy,
      stereotypeInterceptors: template.customEffects.stereotypeInterceptors,
      boundClassInterceptors: template.customEffects.boundClassInterceptors,
      supertypeExprs: substitutedSupers,
      supertypeIds: substitutedSupers.map(formatCanonicalKey),
      supertypeNames: substitutedSupers.map(formatReadableType),
      exposedTypeExprs: substitutedExposed,
      exposedTypeIds: substitutedExposed.map(formatCanonicalKey),
      exposedTypeNames: substitutedExposed.map(formatReadableType),
      forcedAlternative: template.forcedAlternative,
      forcedAlternativePriority: template.forcedAlternativePriority,
      isOpenSpecialization: true,
      substitutions: new Map(bindings),
      specializationArgs
    };
    cache.set(specId, created);
    return created;
  }
}
