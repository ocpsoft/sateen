/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DiscoveryMode } from '../../types';
import type { AsyncContractInspector } from '../async-contract-inspector';
import { type CanonicalTypeExpr, formatSpecializationSuffix } from '../generic-types';
import type { SymbolId } from '../models';
import type { DependencySelector } from './candidate-disambiguator';
import type { CandidateTypeIndex } from './candidate-type-index';
import type {
  CandidateClassRecord,
  ExposedAbstractClassBinding,
  ExposedContractSpecialization,
  ExposedGenericInterfaceDeclaration,
  ExposedInterfaceBinding
} from './graph-contract-types';
import type { ResolvedBeanNode, ResolvedConstructorDep } from './graph-node-types';
import { collectAllBeanDependencyEdges } from './graph-validation-pipeline';
import { isStartupErrorHandlerBean, isStartupPhaseHandlerBean } from './startup-validation-pass';

const IDENTIFIER_COLLATOR = new Intl.Collator();

function isUnqualifiedExposedCandidate(candidate: CandidateClassRecord): boolean {
  return candidate.effectiveQualifiers.length === 0 || candidate.effectiveExplicitDefault;
}

/**
 * Partitions sync vs. async-only (`@Lazy`) beans, computes `@Dependent` teardown tracking, and exposes unambiguous 0-arg interfaces.
 */
export class BeanLifecyclePartitioner {
  public constructor(private readonly selector: DependencySelector) {}

  public partitionSyncAndAsyncBeans(
    beans: ReadonlyMap<SymbolId, ResolvedBeanNode>,
    activeCandidates: ReadonlyMap<SymbolId, CandidateClassRecord>,
    discoveryMode: DiscoveryMode,
    topologicalOrder: readonly SymbolId[],
    proxiedScopes: ReadonlySet<string>,
    syncConsumerBeanIds: ReadonlySet<SymbolId>,
    asyncConsumerBeanIds: ReadonlySet<SymbolId>,
    explicitLazyConsumerBeanIds: ReadonlySet<SymbolId>,
    inspector: AsyncContractInspector
  ): Map<SymbolId, ResolvedBeanNode> {
    const syncBeanIds = new Set<SymbolId>();
    const queue: SymbolId[] = [];
    const asyncTargetedIds = new Set<SymbolId>(asyncConsumerBeanIds);
    const explicitLazyProxyTargetedIds = new Set<SymbolId>(explicitLazyConsumerBeanIds);
    const eagerTargetedIds = new Set<SymbolId>(syncConsumerBeanIds);

    for (const bean of beans.values()) {
      for (const dep of collectAllBeanDependencyEdges(bean)) {
        if (dep.kind === 'bean') {
          if (dep.explicitLazyProxy === true) {
            explicitLazyProxyTargetedIds.add(dep.beanId);
          } else if (!(dep.asyncProvider || dep.lazyProxy === true)) {
            eagerTargetedIds.add(dep.beanId);
          }
          for (const decId of dep.decoratorChainIds) {
            eagerTargetedIds.add(decId);
          }
        } else if (dep.kind === 'collection') {
          for (const item of dep.itemBeans) {
            eagerTargetedIds.add(item.beanId);
            for (const decId of item.decoratorChainIds) {
              eagerTargetedIds.add(decId);
            }
          }
        } else if (dep.kind === 'map' && dep.valueMode !== 'asyncProvider') {
          for (const entry of dep.entries) {
            eagerTargetedIds.add(entry.beanId);
            for (const decId of entry.decoratorChainIds) {
              eagerTargetedIds.add(decId);
            }
          }
        } else if (dep.kind === 'instance') {
          for (const cand of dep.candidates) {
            const candBean = beans.get(cand.beanId) as ResolvedBeanNode;
            if (!candBean.lazy) {
              eagerTargetedIds.add(cand.beanId);
            }
          }
        }
      }
      if (bean.producer !== undefined && !bean.lazy) {
        eagerTargetedIds.add(bean.producer.hostBeanId);
      }
      for (const intBinding of bean.interceptors) {
        eagerTargetedIds.add(intBinding.interceptorBeanId);
      }
      for (const ctorInt of bean.constructInterceptors) {
        eagerTargetedIds.add(ctorInt.interceptorBeanId);
      }
    }

    const markSync = (id: SymbolId): void => {
      if (beans.get(id)?.lazy !== true && !syncBeanIds.has(id)) {
        syncBeanIds.add(id);
        queue.push(id);
      }
    };

    for (const id of syncConsumerBeanIds) {
      markSync(id);
    }

    for (const [id, bean] of beans.entries()) {
      for (const dep of collectAllBeanDependencyEdges(bean)) {
        if (dep.kind === 'bean') {
          if (dep.asyncProvider || dep.lazyProxy === true) {
            asyncTargetedIds.add(dep.beanId);
          } else if (dep.lazyProvider) {
            markSync(dep.beanId);
          }
          for (const decId of dep.decoratorChainIds) {
            markSync(decId);
          }
        } else if (dep.kind === 'collection') {
          for (const item of dep.itemBeans) {
            markSync(item.beanId);
            for (const decId of item.decoratorChainIds) {
              markSync(decId);
            }
          }
        } else if (dep.kind === 'map') {
          for (const entry of dep.entries) {
            if (dep.valueMode === 'asyncProvider') {
              asyncTargetedIds.add(entry.beanId);
            } else {
              markSync(entry.beanId);
            }
            for (const decId of entry.decoratorChainIds) {
              markSync(decId);
            }
          }
        } else if (dep.kind === 'instance') {
          for (const cand of dep.candidates) {
            const candBean = beans.get(cand.beanId) as ResolvedBeanNode;
            if (candBean.lazy) {
              asyncTargetedIds.add(cand.beanId);
            } else {
              markSync(cand.beanId);
              if (candBean.asyncPostConstructMethods.length > 0) {
                asyncTargetedIds.add(cand.beanId);
              }
            }
            for (const decId of cand.decoratorChainIds) {
              markSync(decId);
            }
          }
        }
      }
      if (bean.disposer !== undefined) {
        for (const extraDep of bean.disposer.extraDependencies) {
          if (extraDep.kind === 'bean' && !extraDep.asyncProvider && extraDep.lazyProxy !== true) {
            markSync(extraDep.beanId);
          }
        }
      }
      for (const intBinding of bean.interceptors) {
        markSync(intBinding.interceptorBeanId);
      }
      for (const ctorInt of bean.constructInterceptors) {
        markSync(ctorInt.interceptorBeanId);
      }
      const cand = activeCandidates.get(id);
      const hasBlockingStartup =
        bean.startup !== undefined && bean.startup.phase === 'blocking' && bean.startup.onEventChannelKey === undefined;
      const isConsumerOnlyLazy =
        explicitLazyProxyTargetedIds.has(id) &&
        !eagerTargetedIds.has(id) &&
        bean.observers.length === 0 &&
        (cand as CandidateClassRecord).info.containerRoots.length === 0 &&
        !hasBlockingStartup &&
        !isStartupPhaseHandlerBean(bean) &&
        !isStartupErrorHandlerBean(bean) &&
        !bean.decorator &&
        bean.assistedFactory === undefined &&
        bean.assistedTarget !== true;
      const isSyncRoot =
        !(bean.lazy || isConsumerOnlyLazy) &&
        (bean.assistedFactory !== undefined ||
          bean.assistedTarget === true ||
          cand?.resolvedScope !== undefined ||
          cand?.effectiveAnnotated === true ||
          cand?.forcedAlternative === true ||
          discoveryMode === 'all');
      if (isSyncRoot) {
        markSync(id);
      }
    }

    for (const currentId of queue) {
      const bean = beans.get(currentId) as ResolvedBeanNode;
      if (bean.producer !== undefined) {
        markSync(bean.producer.hostBeanId);
      }
      for (const dep of collectAllBeanDependencyEdges(bean)) {
        if (dep.kind === 'bean' && !dep.asyncProvider && dep.lazyProxy !== true) {
          markSync(dep.beanId);
        }
      }
    }

    // Propagate @Dependent teardown tracking bottom-up along topologicalOrder
    const trackingIds = new Set<SymbolId>();
    for (const id of topologicalOrder) {
      const bean = beans.get(id) as ResolvedBeanNode;
      if (bean.scope !== 'dependent' || bean.assistedFactory !== undefined) {
        continue;
      }
      const hasOwnTeardown = bean.preDestroyMethods.length > 0 || bean.disposer !== undefined;
      const hasChildTeardown = collectAllBeanDependencyEdges(bean).some(
        dep =>
          (dep.kind === 'bean' && trackingIds.has(dep.beanId)) ||
          (dep.kind === 'map' && dep.valueMode === 'eager' && dep.entries.some(entry => trackingIds.has(entry.beanId)))
      );
      if (hasOwnTeardown || hasChildTeardown) {
        trackingIds.add(id);
      }
    }

    const updated = new Map<SymbolId, ResolvedBeanNode>();
    for (const [id, bean] of beans.entries()) {
      const asyncOnly = !syncBeanIds.has(id);
      const needsAsyncResolver = !bean.decorator && (asyncOnly || asyncTargetedIds.has(id));
      let lazySurfaceMeta: { readonly lazyProxyable: true; readonly lazyProxyMethods: readonly string[] } | undefined;
      if ((bean.lazy || asyncOnly) && !bean.decorator) {
        const cand = activeCandidates.get(id);
        const surfaceExpr: CanonicalTypeExpr =
          cand?.producerSource !== undefined
            ? cand.producerSource.producedExpr
            : { kind: 'symbol', symbolId: bean.baseSymbolId, typeArgs: [] };
        const analysis = inspector.inspectContract(surfaceExpr);
        if (analysis.proxyable) {
          lazySurfaceMeta = { lazyProxyable: true, lazyProxyMethods: analysis.asyncMethods };
        }
      }
      const rewriteDep = (dep: ResolvedConstructorDep): ResolvedConstructorDep => {
        if (dep.kind === 'bean' && !(dep.lazyProvider || dep.asyncProvider)) {
          const targetBean = beans.get(dep.beanId) as ResolvedBeanNode;
          if (proxiedScopes.has(targetBean.scope) && bean.scope !== targetBean.scope) {
            return {
              ...dep,
              ambientProxyScope: targetBean.scope
            };
          }
        }
        return dep;
      };
      updated.set(id, {
        ...bean,
        dependencies: bean.dependencies.map(rewriteDep),
        memberDependencies: bean.memberDependencies.map(m => ({
          ...m,
          dependency: rewriteDep(m.dependency)
        })),
        initializerMethods: bean.initializerMethods.map(im => ({
          ...im,
          dependencies: im.dependencies.map(rewriteDep)
        })),
        observers: bean.observers.map(obs => ({
          ...obs,
          extraDependencies: obs.extraDependencies.map(rewriteDep)
        })),
        disposer:
          bean.disposer !== undefined
            ? {
                ...bean.disposer,
                extraDependencies: bean.disposer.extraDependencies.map(rewriteDep)
              }
            : undefined,
        asyncOnly,
        requiresDynamicImport: asyncOnly,
        needsAsyncResolver,
        ...(lazySurfaceMeta ?? {}),
        needsDependentTracking: trackingIds.has(id)
      });
    }
    return updated;
  }

  public computeExposedInterfaces(
    interfaceDeclarations: ReadonlyMap<
      SymbolId,
      {
        readonly name: string;
        readonly filePath: string;
        readonly hasContractToken: boolean;
        readonly hasValueDeclaration?: boolean;
      }
    >,
    typeIndex: CandidateTypeIndex,
    resolveDecoratorsForTarget: (expr: CanonicalTypeExpr, id: SymbolId) => readonly SymbolId[],
    beans: ReadonlyMap<SymbolId, ResolvedBeanNode>,
    inspector: AsyncContractInspector
  ): readonly ExposedInterfaceBinding[] {
    const exposed: ExposedInterfaceBinding[] = [];
    const usedInterfaceNames = new Set<string>();

    for (const [ifaceId, ifaceInfo] of interfaceDeclarations.entries()) {
      if (usedInterfaceNames.has(ifaceInfo.name)) {
        continue;
      }
      const matches = typeIndex.getCandidatesForType(ifaceId).filter(isUnqualifiedExposedCandidate);
      const hasExternal = typeIndex.getExternalsForType(ifaceId).length > 0;
      if (matches.length === 0 || hasExternal) {
        continue;
      }
      const narrowed = this.selector.narrowDisambiguatedCandidates(matches);
      if (narrowed.length === 1) {
        usedInterfaceNames.add(ifaceInfo.name);
        const ifaceExpr: CanonicalTypeExpr = { kind: 'symbol', symbolId: ifaceId, typeArgs: [] };
        const decoratorChainIds = resolveDecoratorsForTarget(ifaceExpr, ifaceId);
        const targetNode = beans.get(narrowed[0].id) as ResolvedBeanNode;
        const analysis = targetNode.lazy || targetNode.asyncOnly ? inspector.inspectContract(ifaceExpr) : undefined;
        exposed.push({
          interfaceSymbolId: ifaceId,
          interfaceName: ifaceInfo.name,
          filePath: ifaceInfo.filePath,
          targetBeanId: narrowed[0].id,
          decoratorChainIds,
          asyncOnly: targetNode.asyncOnly,
          ...(analysis?.proxyable === true ? { lazyProxyable: true, lazyProxyMethods: analysis.asyncMethods } : {}),
          hasContractToken: ifaceInfo.hasContractToken,
          hasValueDeclaration: ifaceInfo.hasValueDeclaration
        });
      }
    }

    return exposed.sort((left, right) => IDENTIFIER_COLLATOR.compare(left.interfaceName, right.interfaceName));
  }

  public computeAugmentableInterfaces(
    interfaceDeclarations: ReadonlyMap<
      SymbolId,
      {
        readonly name: string;
        readonly filePath: string;
        readonly hasContractToken: boolean;
        readonly hasValueDeclaration?: boolean;
      }
    >,
    typeIndex: CandidateTypeIndex,
    beans: ReadonlyMap<SymbolId, ResolvedBeanNode>
  ): readonly ExposedInterfaceBinding[] {
    const augmentable: ExposedInterfaceBinding[] = [];
    for (const [ifaceId, ifaceInfo] of interfaceDeclarations.entries()) {
      if (typeIndex.getExternalsForType(ifaceId).length > 0) {
        continue;
      }
      const candidates = typeIndex.getCandidatesForType(ifaceId).filter(c => !c.info.decorator && beans.has(c.id));
      if (candidates.length === 0) {
        continue;
      }
      const targetNode = beans.get(candidates[0].id) as ResolvedBeanNode;
      augmentable.push({
        interfaceSymbolId: ifaceId,
        interfaceName: ifaceInfo.name,
        filePath: ifaceInfo.filePath,
        targetBeanId: candidates[0].id,
        decoratorChainIds: [],
        asyncOnly: targetNode.asyncOnly,
        hasContractToken: ifaceInfo.hasContractToken,
        hasValueDeclaration: ifaceInfo.hasValueDeclaration
      });
    }
    return augmentable.sort((left, right) => IDENTIFIER_COLLATOR.compare(left.interfaceName, right.interfaceName));
  }

  public computeExposedGenericInterfaces(
    genericInterfaceDeclarations: ReadonlyMap<SymbolId, ExposedGenericInterfaceDeclaration>,
    typeIndex: CandidateTypeIndex,
    activeCandidates: ReadonlyMap<SymbolId, CandidateClassRecord>,
    beans: ReadonlyMap<SymbolId, ResolvedBeanNode>
  ): readonly ExposedGenericInterfaceDeclaration[] {
    const usedGenericBaseIds = new Set<SymbolId>();
    for (const cand of activeCandidates.values()) {
      if (cand.info.decorator || !beans.has(cand.id)) {
        continue;
      }
      for (const expr of cand.exposedTypeExprs) {
        if (expr.kind === 'symbol' && expr.typeArgs.length > 0) {
          usedGenericBaseIds.add(expr.symbolId);
        }
      }
    }

    const exposed: ExposedGenericInterfaceDeclaration[] = [];
    for (const [ifaceId, decl] of genericInterfaceDeclarations.entries()) {
      if (usedGenericBaseIds.has(ifaceId) || typeIndex.getOpenBeanTemplatesForSymbol(ifaceId).length > 0) {
        exposed.push(decl);
      }
    }
    return exposed.sort((left, right) => IDENTIFIER_COLLATOR.compare(left.interfaceName, right.interfaceName));
  }

  public computeExposedSpecializations(
    interfaceDeclarations: ReadonlyMap<
      SymbolId,
      {
        readonly name: string;
        readonly filePath: string;
        readonly hasContractToken: boolean;
        readonly hasValueDeclaration?: boolean;
      }
    >,
    genericInterfaceDeclarations: ReadonlyMap<SymbolId, ExposedGenericInterfaceDeclaration>,
    exportedAbstractGenericIds: ReadonlySet<SymbolId>,
    activeCandidates: ReadonlyMap<SymbolId, CandidateClassRecord>,
    typeIndex: CandidateTypeIndex,
    resolveDecoratorsForTarget: (expr: CanonicalTypeExpr, id: SymbolId) => readonly SymbolId[],
    beans: ReadonlyMap<SymbolId, ResolvedBeanNode>,
    inspector: AsyncContractInspector
  ): readonly ExposedContractSpecialization[] {
    const result: ExposedContractSpecialization[] = [];

    for (const [ifaceId, ifaceInfo] of interfaceDeclarations.entries()) {
      const qualifiedBuckets = new Map<string, CandidateClassRecord[]>();
      for (const cand of typeIndex.getCandidatesForType(ifaceId)) {
        if (cand.info.decorator || cand.effectiveQualifier === undefined || !beans.has(cand.id)) {
          continue;
        }
        let bucket = qualifiedBuckets.get(cand.effectiveQualifier);
        if (bucket === undefined) {
          bucket = [];
          qualifiedBuckets.set(cand.effectiveQualifier, bucket);
        }
        bucket.push(cand);
      }
      for (const [qualifier, bucket] of qualifiedBuckets.entries()) {
        const narrowed = this.selector.narrowDisambiguatedCandidates(bucket);
        if (narrowed.length === 1) {
          const ifaceExpr: CanonicalTypeExpr = { kind: 'symbol', symbolId: ifaceId, typeArgs: [] };
          const decoratorChainIds = resolveDecoratorsForTarget(ifaceExpr, ifaceId);
          const targetNode = beans.get(narrowed[0].id) as ResolvedBeanNode;
          const analysis = targetNode.lazy || targetNode.asyncOnly ? inspector.inspectContract(ifaceExpr) : undefined;
          result.push({
            contractSymbolId: ifaceId,
            contractName: ifaceInfo.name,
            baseSymbolId: ifaceId,
            qualifier,
            targetBeanId: narrowed[0].id,
            decoratorChainIds,
            asyncOnly: targetNode.asyncOnly,
            ...(analysis?.proxyable === true ? { lazyProxyable: true, lazyProxyMethods: analysis.asyncMethods } : {})
          });
        }
      }
    }

    type SpecEntryMeta = {
      readonly contractSymbolId: SymbolId;
      readonly contractName: string;
      readonly expr: CanonicalTypeExpr & { readonly kind: 'symbol' };
      readonly qualifier?: string;
      readonly candidates: CandidateClassRecord[];
    };
    const specBuckets = new Map<string, SpecEntryMeta>();

    for (const cand of activeCandidates.values()) {
      if (cand.info.decorator || !beans.has(cand.id)) {
        continue;
      }
      for (let idx = 0; idx < cand.exposedTypeExprs.length; idx++) {
        const expr = cand.exposedTypeExprs[idx];
        const typeId = cand.exposedTypeIds[idx];
        const typeName = cand.exposedTypeNames[idx];
        if (expr.kind !== 'symbol' || expr.typeArgs.length === 0 || typeId === cand.id) {
          continue;
        }
        const isGenericIface = genericInterfaceDeclarations.has(expr.symbolId);
        const isExportedAbstractGeneric = exportedAbstractGenericIds.has(expr.symbolId);
        if (!(isGenericIface || isExportedAbstractGeneric)) {
          continue;
        }

        if (isUnqualifiedExposedCandidate(cand)) {
          const unqualKey = `unqual::${typeId}`;
          let bucket = specBuckets.get(unqualKey);
          if (bucket === undefined) {
            bucket = {
              contractSymbolId: typeId,
              contractName: typeName,
              expr,
              candidates: []
            };
            specBuckets.set(unqualKey, bucket);
          }
          bucket.candidates.push(cand);
        }

        if (cand.effectiveQualifier !== undefined) {
          const qualKey = `qual::${typeId}::${cand.effectiveQualifier}`;
          let bucket = specBuckets.get(qualKey);
          if (bucket === undefined) {
            bucket = {
              contractSymbolId: typeId,
              contractName: typeName,
              expr,
              qualifier: cand.effectiveQualifier,
              candidates: []
            };
            specBuckets.set(qualKey, bucket);
          }
          bucket.candidates.push(cand);
        }
      }
    }

    const usedResolverIdents = new Set<string>();
    for (const meta of specBuckets.values()) {
      if (meta.qualifier === undefined && typeIndex.getExternalsForType(meta.contractSymbolId).length > 0) {
        continue;
      }
      const narrowed = this.selector.narrowDisambiguatedCandidates(meta.candidates);
      if (narrowed.length !== 1) {
        continue;
      }
      const genericDecl = genericInterfaceDeclarations.get(meta.expr.symbolId);
      const decoratorChainIds =
        genericDecl !== undefined ? resolveDecoratorsForTarget(meta.expr, meta.contractSymbolId) : [];
      let resolverIdentifier: string | undefined;
      if (meta.qualifier === undefined && decoratorChainIds.length > 0 && genericDecl !== undefined) {
        const baseIdent = `${genericDecl.interfaceName.replace(/\./g, '_')}_${formatSpecializationSuffix(meta.expr.typeArgs)}`;
        let uniqueIdent = baseIdent;
        let suffix = 2;
        while (usedResolverIdents.has(uniqueIdent)) {
          uniqueIdent = `${baseIdent}${suffix++}`;
        }
        usedResolverIdents.add(uniqueIdent);
        resolverIdentifier = uniqueIdent;
      }
      const targetNode = beans.get(narrowed[0].id) as ResolvedBeanNode;
      const analysis = targetNode.lazy || targetNode.asyncOnly ? inspector.inspectContract(meta.expr) : undefined;
      result.push({
        contractSymbolId: meta.contractSymbolId,
        contractName: meta.contractName,
        baseSymbolId: meta.expr.symbolId,
        qualifier: meta.qualifier,
        targetBeanId: narrowed[0].id,
        decoratorChainIds,
        ...(resolverIdentifier !== undefined ? { resolverIdentifier } : {}),
        asyncOnly: targetNode.asyncOnly,
        ...(analysis?.proxyable === true ? { lazyProxyable: true, lazyProxyMethods: analysis.asyncMethods } : {})
      });
    }

    return result.sort((left, right) => {
      const nameCmp = IDENTIFIER_COLLATOR.compare(left.contractName, right.contractName);
      return nameCmp !== 0 ? nameCmp : IDENTIFIER_COLLATOR.compare(left.qualifier ?? '', right.qualifier ?? '');
    });
  }

  public computeExposedAbstractClasses(
    allClasses: ReadonlyMap<SymbolId, CandidateClassRecord>,
    typeIndex: CandidateTypeIndex,
    beans: ReadonlyMap<SymbolId, ResolvedBeanNode>,
    inspector: AsyncContractInspector
  ): readonly ExposedAbstractClassBinding[] {
    const exposed: ExposedAbstractClassBinding[] = [];
    const usedClassNames = new Set<string>();

    for (const [classId, record] of allClasses.entries()) {
      if (
        !(record.info.isAbstract && record.info.exported && record.info.typeParameters.length === 0) ||
        usedClassNames.has(record.info.name)
      ) {
        continue;
      }
      const matches = typeIndex.getCandidatesForType(classId).filter(isUnqualifiedExposedCandidate);
      const hasExternal = typeIndex.getExternalsForType(classId).length > 0;
      if (matches.length === 0 || hasExternal) {
        continue;
      }
      const narrowed = this.selector.narrowDisambiguatedCandidates(matches);
      if (narrowed.length === 1) {
        usedClassNames.add(record.info.name);
        const targetNode = beans.get(narrowed[0].id) as ResolvedBeanNode;
        const analysis =
          targetNode.lazy || targetNode.asyncOnly
            ? inspector.inspectContract({ kind: 'symbol', symbolId: classId, typeArgs: [] })
            : undefined;
        exposed.push({
          classSymbolId: classId,
          className: record.info.name,
          filePath: record.info.filePath,
          targetBeanId: narrowed[0].id,
          asyncOnly: targetNode.asyncOnly,
          ...(analysis?.proxyable === true ? { lazyProxyable: true, lazyProxyMethods: analysis.asyncMethods } : {})
        });
      }
    }

    return exposed.sort((left, right) => IDENTIFIER_COLLATOR.compare(left.className, right.className));
  }
}
