/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError, type CdiDiagnosticLocation } from '../../errors';
import {
  ANY_QUALIFIER,
  buildEventEmitterChannelKeys,
  DEFAULT_QUALIFIER,
  formatQualifierSetKey,
  qualifierSetMatches
} from '../../runtime/qualifier-utils';
import type { BeanScope, InjectionPoint, InjectionPointMemberKind, MapKeyValue, QualifierRecord } from '../../types';
import {
  type CanonicalTypeExpr,
  collectWorkspaceTypeImports,
  formatCanonicalKey,
  formatReadableType
} from '../generic-types';
import {
  type AstSourceSpan,
  isAnalyzableFileOrigin,
  type ModuleResolver,
  type ParsedClassInfo,
  type ParsedDependencyKind,
  type ParsedMapValueMode,
  type ParsedSourceFile,
  type SymbolId
} from '../models';
import type { CandidateTypeIndex } from './candidate-type-index';
import type { CandidateClassRecord, DynamicDiscoveryHooks } from './graph-contract-types';
import type { ResolvedConstructorDep, ResolvedInstanceCandidate } from './graph-node-types';
import type { HeritageHierarchyResolver } from './heritage-hierarchy-resolver';

const IDENTIFIER_COLLATOR = new Intl.Collator();

/**
 * Converts an optional {@link AstSourceSpan} within `filePath` into a {@link CdiDiagnosticLocation}.
 */
export function toDiagnosticLocation(filePath: string, span: AstSourceSpan | undefined): CdiDiagnosticLocation {
  return {
    filePath,
    start: span?.start ?? 0,
    length: span?.length ?? 0
  };
}

/**
 * Minimal candidate summary inspected when formatting structural `Did-You-Mean` hints for unsatisfied interfaces.
 */
export type InterfaceHintCandidate = {
  /**
   * Parsed AST declaration of the concrete candidate class.
   */
  readonly info: ParsedClassInfo;

  /**
   * Canonical {@link SymbolId}s already exposed by the candidate class.
   */
  readonly exposedTypeIds: readonly SymbolId[];
};

/**
 * Builds an actionable `Did-You-Mean` hint when `targetExpr` resolves to a TypeScript `interface` and a concrete class
 * in the archive structurally defines all required methods (or matches a marker interface name) without declaring `implements`.
 */
export function formatMissingInterfaceHint(
  resolver: ModuleResolver,
  heritage: HeritageHierarchyResolver,
  targetExpr: CanonicalTypeExpr,
  targetId: SymbolId,
  readableTarget: string,
  candidates: readonly InterfaceHintCandidate[],
  excludeClassName?: string
): string {
  if (targetExpr.kind !== 'symbol') {
    return '';
  }
  const [rootFile, rootName] = heritage.splitSymbolId(targetId);
  if (!isAnalyzableFileOrigin(rootFile)) {
    return '';
  }
  const rootParsed = resolver.getParsedFile(rootFile) as ParsedSourceFile;
  const rootIface = rootParsed.interfaces.get(rootName);
  if (rootIface === undefined) {
    return '';
  }

  const orderedIfaces = [...heritage.expandTransitiveSupertypesFromTypeExpr(targetExpr)]
    .reverse()
    .concat(targetExpr)
    .map(expr => expr as Extract<CanonicalTypeExpr, { readonly kind: 'symbol' }>);

  const requiredMethods = Array.from(
    new Set(
      orderedIfaces.flatMap(symExpr => {
        const [fp, sym] = heritage.splitSymbolId(symExpr.symbolId);
        if (!isAnalyzableFileOrigin(fp)) {
          return [];
        }
        const parsed = resolver.getParsedFile(fp) as ParsedSourceFile;
        return parsed.interfaces.get(sym)?.methodNames ?? [];
      })
    )
  );

  const simpleIfaceName = rootName.split('.').at(-1) as string;
  const emptySubs = new Map<string, CanonicalTypeExpr>();

  for (const candidate of candidates) {
    if (candidate.info.name === excludeClassName || candidate.exposedTypeIds.includes(targetId)) {
      continue;
    }
    if (requiredMethods.length > 0) {
      const chain = heritage.buildHeritageChain(candidate.info, emptySubs);
      const declaredMethods = new Set(chain.flatMap(frame => frame.cls.interceptableMethods));
      if (requiredMethods.every(req => declaredMethods.has(req))) {
        return ` Hint: '${candidate.info.name}' defines matching methods [${requiredMethods.join(', ')}] — did it forget 'implements ${readableTarget}'?`;
      }
    } else if (simpleIfaceName.length >= 3 && candidate.info.name.includes(simpleIfaceName)) {
      return ` Hint: '${candidate.info.name}' matches contract name '${simpleIfaceName}' — did it forget 'implements ${readableTarget}'?`;
    }
  }

  return '';
}

/**
 * Behavioral contract for resolving single bindings, collections, `Instance<T>`, `EventEmitter<T>`, and `InjectionPoint` dependencies.
 */
export interface DependencySelector {
  validateDuplicateNamedQualifiers(activeCandidates: ReadonlyMap<SymbolId, CandidateClassRecord>): void;
  narrowDisambiguatedCandidates(candidates: readonly CandidateClassRecord[]): readonly CandidateClassRecord[];
  resolveInputDependency(
    consumer: CandidateClassRecord,
    consumerEffectiveScope: BeanScope,
    memberKind: InjectionPointMemberKind,
    slotName: string,
    kind: ParsedDependencyKind,
    targetExpr: CanonicalTypeExpr,
    targetId: SymbolId,
    requestedQualifiers: readonly string[],
    optional: boolean,
    innerOptional: boolean,
    typeIndex: CandidateTypeIndex,
    hooks: DynamicDiscoveryHooks,
    workspaceTypeImportsMap: Map<string, Set<string>>,
    location?: CdiDiagnosticLocation,
    mapSpec?: { readonly keyExpr: CanonicalTypeExpr; readonly valueMode: ParsedMapValueMode },
    qualifierAttributes?: QualifierRecord,
    isLazyProxy?: boolean
  ): ResolvedConstructorDep;
}

/**
 * JSR-365 candidate disambiguator enforcing `@Alternative` + `@Priority`, `@Primary`, closed-over-open generic specificity, and composable multi-qualifiers.
 */
export class Jsr365CandidateDisambiguator implements DependencySelector {
  public constructor(
    private readonly resolver: ModuleResolver,
    private readonly heritage: HeritageHierarchyResolver
  ) {}

  public validateDuplicateNamedQualifiers(activeCandidates: ReadonlyMap<SymbolId, CandidateClassRecord>): void {
    const byTypeAndQualifier = new Map<string, CandidateClassRecord[]>();
    for (const candidate of activeCandidates.values()) {
      if (candidate.info.decorator || candidate.effectiveQualifiers.length === 0) {
        continue;
      }
      const qualKey = formatQualifierSetKey(candidate.effectiveQualifiers) as string;
      for (const target of candidate.exposedTypeIds) {
        const key = `${target}::${qualKey}`;
        let group = byTypeAndQualifier.get(key);
        if (group === undefined) {
          group = [];
          byTypeAndQualifier.set(key, group);
        }
        group.push(candidate);
      }
    }

    for (const [key, group] of byTypeAndQualifier.entries()) {
      if (group.length <= 1) {
        continue;
      }
      const narrowed = this.narrowDisambiguatedCandidates(group);
      if (narrowed.length > 1) {
        const names = narrowed.map(c => c.info.name).join(', ');
        throw new CdiDeploymentError(
          'DUPLICATE_QUALIFIER',
          `Duplicate @Named qualifier '${key.split('::')[1]}' shared by beans [${names}] without @Primary or @Alternative disambiguation.`
        );
      }
    }
  }

  public narrowDisambiguatedCandidates(candidates: readonly CandidateClassRecord[]): readonly CandidateClassRecord[] {
    const alternatives = candidates.filter(c => c.effectiveAlternative || c.forcedAlternative);
    if (alternatives.length > 0) {
      const effectivePriority = (c: CandidateClassRecord): number =>
        c.forcedAlternative && c.effectivePriority === 0 ? (c.forcedAlternativePriority ?? 1000) : c.effectivePriority;
      const maxPriority = Math.max(...alternatives.map(effectivePriority));
      return alternatives.filter(c => effectivePriority(c) === maxPriority);
    }

    const primaries = candidates.filter(c => c.effectivePrimary);
    if (primaries.length > 0) {
      return primaries;
    }

    const closedOnly = candidates.filter(c => !c.isOpenSpecialization);
    if (closedOnly.length > 0) {
      return closedOnly;
    }

    return candidates;
  }

  public resolveInputDependency(
    consumer: CandidateClassRecord,
    consumerEffectiveScope: BeanScope,
    memberKind: InjectionPointMemberKind,
    slotName: string,
    kind: ParsedDependencyKind,
    targetExpr: CanonicalTypeExpr,
    targetId: SymbolId,
    requestedQualifiers: readonly string[],
    optional: boolean,
    innerOptional: boolean,
    typeIndex: CandidateTypeIndex,
    hooks: DynamicDiscoveryHooks,
    workspaceTypeImportsMap: Map<string, Set<string>>,
    location?: CdiDiagnosticLocation,
    mapSpec?: { readonly keyExpr: CanonicalTypeExpr; readonly valueMode: ParsedMapValueMode },
    qualifierAttributes?: QualifierRecord,
    isLazyProxy?: boolean
  ): ResolvedConstructorDep {
    if (kind === 'injectionPoint') {
      const canInjectIp =
        consumerEffectiveScope === 'dependent' &&
        (memberKind === 'constructor' ||
          memberKind === 'field' ||
          memberKind === 'method' ||
          memberKind === 'producer');
      if (!canInjectIp) {
        throw new CdiDeploymentError(
          'INVALID_INJECTION_POINT_METADATA',
          `InjectionPoint metadata cannot be injected into '${consumer.info.name}.${slotName}' with scope '${consumerEffectiveScope}'. Only @Dependent beans and @Dependent @Produces() methods may inject InjectionPoint.`,
          location
        );
      }
      return {
        kind: 'injectionPoint',
        paramName: slotName
      };
    }

    if (kind === 'single' && targetId === '@sateen/cdi#EventMetadata') {
      if (memberKind !== 'observer') {
        throw new CdiDeploymentError(
          'INVALID_INJECTION_POINT_METADATA',
          `EventMetadata cannot be injected into '${consumer.info.name}.${slotName}'. Only @Observes() and @ObservesAsync() observer methods may inject EventMetadata.`,
          location
        );
      }
      return {
        kind: 'eventMetadata',
        paramName: slotName
      };
    }

    const readableTarget = formatReadableType(targetExpr);
    const ipQualifiers = requestedQualifiers.filter(q => q !== ANY_QUALIFIER && q !== DEFAULT_QUALIFIER);
    const ipQualifierKey = formatQualifierSetKey(ipQualifiers);
    const qualifier = formatQualifierSetKey(requestedQualifiers);
    const injectionPointMeta: InjectionPoint = {
      beanClassName: consumer.info.name,
      memberName: slotName,
      memberKind,
      declaredType: readableTarget,
      ...(ipQualifierKey !== undefined ? { qualifier: ipQualifierKey } : {}),
      ...(ipQualifiers.length > 1 ? { qualifiers: ipQualifiers } : {}),
      ...(qualifierAttributes !== undefined ? { qualifierAttributes } : {}),
      optional: optional || innerOptional
    };

    if (kind === 'event') {
      const tempImports = new Map<string, Set<string>>();
      const isExported = collectWorkspaceTypeImports(targetExpr, this.resolver, tempImports);
      if (isExported) {
        this.heritage.mergeTypeImports(workspaceTypeImportsMap, tempImports);
      }
      const eventTypeNames = [targetExpr, ...this.heritage.expandTransitiveSupertypesFromTypeExpr(targetExpr)].map(
        expr => formatReadableType(expr)
      );
      const { primaryKey, channelKeys } = buildEventEmitterChannelKeys(eventTypeNames, requestedQualifiers);
      const subtypeMap: Record<string, readonly string[]> = {};
      if (targetExpr.kind === 'symbol') {
        const recordSubtype = (subName: string, superNames: readonly string[]): void => {
          const extra = superNames.filter(n => n !== subName && !eventTypeNames.includes(n));
          if (extra.length > 0) {
            subtypeMap[subName] = extra;
          }
        };
        for (const rec of typeIndex.getPotentialClasses()) {
          if (rec.id !== targetId && rec.supertypeIds.includes(targetId)) {
            recordSubtype(rec.info.name, rec.supertypeNames);
          }
        }
        const [eventFile] = this.heritage.splitSymbolId(targetId);
        const eventParsed = this.resolver.getParsedFile(eventFile);
        if (eventParsed !== undefined) {
          for (const cls of eventParsed.classes) {
            const clsId: SymbolId = `${eventParsed.filePath}#${cls.name}`;
            if (cls.typeParameters.length === 0 && subtypeMap[cls.name] === undefined && clsId !== targetId) {
              const supers = this.heritage.expandTransitiveSupertypesFromTypeExpr({
                kind: 'symbol',
                symbolId: clsId,
                typeArgs: []
              });
              if (supers.some(s => formatCanonicalKey(s) === targetId)) {
                recordSubtype(
                  cls.name,
                  supers.map(s => formatReadableType(s))
                );
              }
            }
          }
        }
      }
      const hasSubtypes = Object.keys(subtypeMap).length > 0;
      return {
        kind: 'event',
        paramName: slotName,
        eventSymbolId: targetId,
        eventTypeName: isExported ? readableTarget : 'unknown',
        eventKey: primaryKey,
        channelKeys,
        injectionPointMeta,
        ...(hasSubtypes ? { subtypeSupertypes: subtypeMap } : {})
      };
    }

    if (kind === 'instance') {
      const tempImports = new Map<string, Set<string>>();
      const isExported = collectWorkspaceTypeImports(targetExpr, this.resolver, tempImports);
      if (isExported) {
        this.heritage.mergeTypeImports(workspaceTypeImportsMap, tempImports);
      }
      const candidates = this.resolveInstanceCandidates(targetExpr, targetId, typeIndex, hooks, consumer.id);
      return {
        kind: 'instance',
        paramName: slotName,
        targetTypeName: isExported ? readableTarget : 'unknown',
        label: readableTarget,
        qualifier,
        qualifiers: requestedQualifiers,
        injectionPointMeta,
        candidates
      };
    }

    if (kind === 'collection') {
      const tempImports = new Map<string, Set<string>>();
      const isExported = collectWorkspaceTypeImports(targetExpr, this.resolver, tempImports);
      if (isExported) {
        this.heritage.mergeTypeImports(workspaceTypeImportsMap, tempImports);
      }
      const items = this.resolveCollectionCandidates(
        targetExpr,
        targetId,
        requestedQualifiers,
        ipQualifiers,
        injectionPointMeta,
        typeIndex,
        hooks,
        consumer.id
      );
      return {
        kind: 'collection',
        paramName: slotName,
        targetTypeName: isExported ? readableTarget : 'unknown',
        label: readableTarget,
        qualifier,
        qualifiers: requestedQualifiers,
        location,
        itemBeans: items
      };
    }

    if (kind === 'map') {
      const effectiveMapSpec = mapSpec as {
        readonly keyExpr: CanonicalTypeExpr;
        readonly valueMode: ParsedMapValueMode;
      };
      const keyImports = new Map<string, Set<string>>();
      const isKeyExported = collectWorkspaceTypeImports(effectiveMapSpec.keyExpr, this.resolver, keyImports);
      if (isKeyExported) {
        this.heritage.mergeTypeImports(workspaceTypeImportsMap, keyImports);
      }
      const valImports = new Map<string, Set<string>>();
      const isValExported = collectWorkspaceTypeImports(targetExpr, this.resolver, valImports);
      if (isValExported) {
        this.heritage.mergeTypeImports(workspaceTypeImportsMap, valImports);
      }
      const entries = this.resolveMapCandidates(
        targetExpr,
        targetId,
        effectiveMapSpec.keyExpr,
        effectiveMapSpec.valueMode,
        requestedQualifiers,
        injectionPointMeta,
        typeIndex,
        hooks,
        consumer.id,
        location
      );
      return {
        kind: 'map',
        paramName: slotName,
        keyTypeText: isKeyExported ? formatReadableType(effectiveMapSpec.keyExpr) : 'unknown',
        valueTypeText: isValExported ? readableTarget : 'unknown',
        valueMode: effectiveMapSpec.valueMode,
        qualifier,
        qualifiers: requestedQualifiers,
        location,
        entries
      };
    }

    const lazyProvider = kind === 'provider';
    const asyncProvider = kind === 'asyncProvider';
    const resolvedTarget = this.selectSingleBinding(
      consumer.info.name,
      slotName,
      targetExpr,
      targetId,
      requestedQualifiers,
      ipQualifiers,
      optional || innerOptional,
      typeIndex,
      hooks,
      location
    );

    if (resolvedTarget.kind === 'external') {
      return {
        kind: 'external',
        paramName: slotName,
        externalProperty: resolvedTarget.externalProperty,
        externalScope: resolvedTarget.externalScope,
        lazyProvider,
        asyncProvider,
        location
      };
    }

    if (resolvedTarget.kind === 'optionalMissing') {
      const undefinedProviderMode = !optional && innerOptional ? (asyncProvider ? 'async' : 'sync') : undefined;
      return {
        kind: 'optionalMissing',
        paramName: slotName,
        undefinedProviderMode
      };
    }

    return {
      kind: 'bean',
      paramName: slotName,
      beanId: resolvedTarget.beanId,
      decoratorChainIds: resolvedTarget.decoratorChainIds,
      lazyProvider,
      asyncProvider,
      ...(isLazyProxy === true ? { explicitLazyProxy: true } : {}),
      targetContractId: targetId,
      injectionPointMeta,
      location
    };
  }

  private resolveInstanceCandidates(
    targetExpr: CanonicalTypeExpr,
    targetId: SymbolId,
    typeIndex: CandidateTypeIndex,
    hooks: DynamicDiscoveryHooks,
    requesterId: SymbolId
  ): readonly ResolvedInstanceCandidate[] {
    const seenIds = new Set<SymbolId>();
    const matches: CandidateClassRecord[] = [];
    for (const candidate of typeIndex.getCandidatesForType(targetId)) {
      if (candidate.id === requesterId) {
        continue;
      }
      seenIds.add(candidate.id);
      matches.push(candidate);
    }

    for (const openSpec of hooks.findOpenBeanSpecializations(targetExpr, [ANY_QUALIFIER])) {
      if (!seenIds.has(openSpec.id) && openSpec.id !== requesterId) {
        seenIds.add(openSpec.id);
        hooks.enqueueRecord(openSpec);
        matches.push(openSpec);
      }
    }

    const chain = matches.length > 0 ? hooks.resolveDecoratorsForTarget(targetExpr, targetId) : [];
    return matches.map(m => ({
      beanId: m.id,
      name: m.producerSource !== undefined ? `${m.info.name}.${m.producerSource.member.memberName}` : m.info.name,
      qualifier: m.effectiveQualifier,
      qualifiers: m.effectiveQualifiers,
      explicitDefault: m.effectiveExplicitDefault,
      nonbindingKeys: m.effectiveNonbindingKeys,
      primary: m.effectivePrimary,
      alternative: m.effectiveAlternative || m.forcedAlternative,
      priority: m.forcedAlternative && m.effectivePriority === 0 ? 1000 : m.effectivePriority,
      isOpenSpecialization: m.isOpenSpecialization,
      decoratorChainIds: m.producerSource !== undefined || m.id !== targetId ? chain : [],
      exposedTypes: m.exposedTypeNames
    }));
  }

  private resolveCollectionCandidates(
    targetExpr: CanonicalTypeExpr,
    targetId: SymbolId,
    requestedQualifiers: readonly string[],
    explicitQualifiers: readonly string[],
    injectionPointMeta: InjectionPoint,
    typeIndex: CandidateTypeIndex,
    hooks: DynamicDiscoveryHooks,
    requesterId: SymbolId
  ): readonly {
    readonly beanId: SymbolId;
    readonly name: string;
    readonly priority: number;
    readonly decoratorChainIds: readonly SymbolId[];
    readonly injectionPointMeta: InjectionPoint;
  }[] {
    const seenIds = new Set<SymbolId>();
    const matches: CandidateClassRecord[] = [];
    for (const candidate of typeIndex.getCandidatesForType(targetId)) {
      if (candidate.id === requesterId) {
        continue;
      }
      if (
        qualifierSetMatches(
          candidate.effectiveQualifiers,
          requestedQualifiers,
          candidate.effectiveExplicitDefault,
          candidate.effectiveNonbindingKeys
        )
      ) {
        seenIds.add(candidate.id);
        matches.push(candidate);
      }
    }

    for (const openSpec of hooks.findOpenBeanSpecializations(targetExpr, requestedQualifiers)) {
      if (!seenIds.has(openSpec.id) && openSpec.id !== requesterId) {
        seenIds.add(openSpec.id);
        hooks.enqueueRecord(openSpec);
        matches.push(openSpec);
      }
    }

    if (matches.length === 0 && explicitQualifiers.length === 0) {
      const discovered = hooks.tryDiscoverConcreteClass(targetId);
      if (discovered !== undefined && discovered.id !== requesterId) {
        matches.push(discovered);
      }
    }

    matches.sort((left, right) => {
      if (right.effectivePriority !== left.effectivePriority) {
        return right.effectivePriority - left.effectivePriority;
      }
      return IDENTIFIER_COLLATOR.compare(left.info.name, right.info.name);
    });

    const chain = matches.length > 0 ? hooks.resolveDecoratorsForTarget(targetExpr, targetId) : [];
    return matches.map(m => ({
      beanId: m.id,
      name: m.producerSource !== undefined ? `${m.info.name}.${m.producerSource.member.memberName}` : m.info.name,
      priority: m.effectivePriority,
      decoratorChainIds: m.producerSource !== undefined || m.id !== targetId ? chain : [],
      injectionPointMeta
    }));
  }

  private resolveMapCandidates(
    targetExpr: CanonicalTypeExpr,
    targetId: SymbolId,
    keyExpr: CanonicalTypeExpr,
    valueMode: ParsedMapValueMode,
    requestedQualifiers: readonly string[],
    injectionPointMeta: InjectionPoint,
    typeIndex: CandidateTypeIndex,
    hooks: DynamicDiscoveryHooks,
    requesterId: SymbolId,
    location?: CdiDiagnosticLocation
  ): readonly {
    readonly mapKey: MapKeyValue;
    readonly beanId: SymbolId;
    readonly name: string;
    readonly decoratorChainIds: readonly SymbolId[];
    readonly injectionPointMeta: InjectionPoint;
  }[] {
    const matchesMapKeyExpr = (mapKey: MapKeyValue, expr: CanonicalTypeExpr): boolean => {
      if (expr.kind === 'primitive') {
        return typeof mapKey === expr.name;
      }
      if (expr.kind === 'literal') {
        const formatted = typeof mapKey === 'string' ? `'${mapKey}'` : String(mapKey);
        return expr.literalText === formatted;
      }
      if (expr.kind === 'union') {
        return expr.types.some(member => matchesMapKeyExpr(mapKey, member));
      }
      return true;
    };

    const seenIds = new Set<SymbolId>();
    const seenByKey = new Map<string, CandidateClassRecord>();
    const matches: CandidateClassRecord[] = [];

    const considerCandidate = (candidate: CandidateClassRecord): void => {
      if (candidate.id === requesterId || candidate.effectiveMapKey === undefined) {
        return;
      }
      if (!matchesMapKeyExpr(candidate.effectiveMapKey, keyExpr)) {
        return;
      }
      if (
        requestedQualifiers.length > 0 &&
        !qualifierSetMatches(
          candidate.effectiveQualifiers,
          requestedQualifiers,
          candidate.effectiveExplicitDefault,
          candidate.effectiveNonbindingKeys
        )
      ) {
        return;
      }
      if (valueMode === 'provider' && candidate.effectiveLazy) {
        return;
      }
      const keyToken = `${typeof candidate.effectiveMapKey}:${String(candidate.effectiveMapKey)}`;
      const existing = seenByKey.get(keyToken);
      if (existing !== undefined) {
        throw new CdiDeploymentError(
          'DUPLICATE_MAP_KEY',
          `Duplicate @MapKey(${JSON.stringify(candidate.effectiveMapKey)}) for '${formatReadableType(targetExpr)}' shared by '${existing.info.name}' and '${candidate.info.name}'.`,
          location
        );
      }
      seenByKey.set(keyToken, candidate);
      seenIds.add(candidate.id);
      matches.push(candidate);
    };

    for (const candidate of typeIndex.getCandidatesForType(targetId)) {
      considerCandidate(candidate);
    }

    const mapOpenQualifiers = requestedQualifiers.length > 0 ? requestedQualifiers : [ANY_QUALIFIER];
    for (const openSpec of hooks.findOpenBeanSpecializations(targetExpr, mapOpenQualifiers)) {
      if (!seenIds.has(openSpec.id)) {
        hooks.enqueueRecord(openSpec);
        considerCandidate(openSpec);
      }
    }

    matches.sort((left, right) =>
      IDENTIFIER_COLLATOR.compare(String(left.effectiveMapKey), String(right.effectiveMapKey))
    );

    const chain = matches.length > 0 ? hooks.resolveDecoratorsForTarget(targetExpr, targetId) : [];
    return matches.map(m => ({
      mapKey: m.effectiveMapKey as MapKeyValue,
      beanId: m.id,
      name: m.producerSource !== undefined ? `${m.info.name}.${m.producerSource.member.memberName}` : m.info.name,
      decoratorChainIds: m.producerSource !== undefined || m.id !== targetId ? chain : [],
      injectionPointMeta
    }));
  }

  private selectSingleBinding(
    consumerClassName: string,
    paramName: string,
    targetExpr: CanonicalTypeExpr,
    targetId: SymbolId,
    requestedQualifiers: readonly string[],
    explicitQualifiers: readonly string[],
    optional: boolean,
    typeIndex: CandidateTypeIndex,
    hooks: DynamicDiscoveryHooks,
    location?: CdiDiagnosticLocation
  ):
    | { readonly kind: 'bean'; readonly beanId: SymbolId; readonly decoratorChainIds: readonly SymbolId[] }
    | { readonly kind: 'external'; readonly externalProperty: string; readonly externalScope?: string }
    | { readonly kind: 'optionalMissing' } {
    const seenIds = new Set<SymbolId>();
    const matches: CandidateClassRecord[] = [];

    for (const candidate of typeIndex.getCandidatesForType(targetId)) {
      if (
        !qualifierSetMatches(
          candidate.effectiveQualifiers,
          requestedQualifiers,
          candidate.effectiveExplicitDefault,
          candidate.effectiveNonbindingKeys
        )
      ) {
        continue;
      }
      seenIds.add(candidate.id);
      matches.push(candidate);
    }

    for (const openSpec of hooks.findOpenBeanSpecializations(targetExpr, requestedQualifiers)) {
      if (!seenIds.has(openSpec.id)) {
        seenIds.add(openSpec.id);
        matches.push(openSpec);
      }
    }

    if (
      matches.length === 0 &&
      explicitQualifiers.length === 0 &&
      targetExpr.kind === 'symbol' &&
      targetExpr.typeArgs.length === 0
    ) {
      const discovered = hooks.tryDiscoverConcreteClass(targetId);
      if (discovered !== undefined) {
        matches.push(discovered);
      }
    }

    const matchingExternals = typeIndex
      .getExternalsForType(targetId)
      .filter(ext =>
        explicitQualifiers.length === 0
          ? ext.qualifiers.length === 0
          : explicitQualifiers.every(req => ext.qualifiers.includes(req))
      );

    const hasAlternativeBean = matches.some(m => m.effectiveAlternative || m.forcedAlternative);
    if (!hasAlternativeBean && matchingExternals.length === 1 && matches.length === 0) {
      return {
        kind: 'external',
        externalProperty: matchingExternals[0].propertyName,
        externalScope: matchingExternals[0].scope
      };
    }

    if (matchingExternals.length > 1 && matches.length === 0) {
      throw new CdiDeploymentError(
        'AMBIGUOUS_BINDING',
        `Ambiguous external bindings for '${paramName}' on '${consumerClassName}': matched [${matchingExternals.map(e => e.propertyName).join(', ')}].`,
        location
      );
    }

    if (matches.length === 0) {
      if (hooks.isAssistedTargetClass?.(targetId) === true) {
        const readableTarget = formatReadableType(targetExpr);
        throw new CdiDeploymentError(
          'CONFIGURATION_ERROR',
          `Bean '${readableTarget}' declares Assisted<T> constructor parameters and cannot be injected directly into '${consumerClassName}.${paramName}'. Inject its @AssistedFactory instead.`,
          location
        );
      }
      if (optional) {
        return { kind: 'optionalMissing' };
      }
      const reqQualKey = formatQualifierSetKey(requestedQualifiers);
      const qualDesc = reqQualKey !== undefined ? ` with qualifier '${reqQualKey}'` : '';
      const readableTarget = formatReadableType(targetExpr);
      const hint = formatMissingInterfaceHint(
        this.resolver,
        this.heritage,
        targetExpr,
        targetId,
        readableTarget,
        typeIndex.getPotentialClasses(),
        consumerClassName
      );
      throw new CdiDeploymentError(
        'MISSING_BINDING',
        `Unresolved dependency '${paramName}: ${readableTarget}'${qualDesc} required by '${consumerClassName}'.${hint}`,
        location
      );
    }

    const narrowed = this.narrowDisambiguatedCandidates(matches);
    if (narrowed.length > 1) {
      const names = narrowed.map(c => c.info.name).join(', ');
      const readableTarget = formatReadableType(targetExpr);
      throw new CdiDeploymentError(
        'AMBIGUOUS_BINDING',
        `Ambiguous dependency '${paramName}: ${readableTarget}' on '${consumerClassName}': matched [${names}]. Mark one with @Primary(), @Alternative(), or use Named<T, '...'>.`,
        location
      );
    }

    const chosen = narrowed[0];
    hooks.enqueueRecord(chosen);
    const decoratorChainIds =
      chosen.producerSource !== undefined || chosen.id !== targetId
        ? hooks.resolveDecoratorsForTarget(targetExpr, targetId)
        : [];
    return {
      kind: 'bean',
      beanId: chosen.id,
      decoratorChainIds
    };
  }
}
