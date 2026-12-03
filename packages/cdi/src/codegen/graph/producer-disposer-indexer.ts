/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '../../errors';
import { qualifierSetMatches, resolveStoredQualifiers } from '../../runtime/qualifier-utils';
import type { BeanScope } from '../../types';
import {
  canonicalizeTypeExpr,
  collectWorkspaceTypeImports,
  formatCanonicalKey,
  formatReadableType
} from '../generic-types';
import type { ModuleResolver, SymbolId } from '../models';
import { type DependencySelector, toDiagnosticLocation } from './candidate-disambiguator';
import { isProfileActive } from './candidate-discovery-engine';
import type { CandidateTypeIndex } from './candidate-type-index';
import type { CustomDecoratorResolver } from './custom-decorator-resolver';
import type { CandidateClassRecord, DynamicDiscoveryHooks, ProducerRecordSource } from './graph-contract-types';
import type {
  ResolvedBeanNode,
  ResolvedConstructorDep,
  ResolvedDisposerBinding,
  ResolvedInterceptorBinding
} from './graph-node-types';
import type { HeritageHierarchyResolver } from './heritage-hierarchy-resolver';

function capitalizeName(value: string): string {
  return `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
}

/**
 * Indexes `@Produces()` members, pairs `@Disposes()` methods on host classes, and constructs producer `ResolvedBeanNode`s.
 */
export class ProducerDisposerIndexer {
  public constructor(
    private readonly resolver: ModuleResolver,
    private readonly heritage: HeritageHierarchyResolver,
    private readonly customDecorators: CustomDecoratorResolver,
    private readonly selector: DependencySelector
  ) {}

  public indexProducersAndDisposers(
    allClasses: ReadonlyMap<SymbolId, CandidateClassRecord>,
    disabledSuperIds: ReadonlySet<SymbolId>,
    allowedClasses: ReadonlySet<SymbolId> | undefined,
    workspaceTypeImportsMap: Map<string, Set<string>>,
    activeProfiles: ReadonlySet<string> = new Set()
  ): readonly CandidateClassRecord[] {
    const allProducerRecords: CandidateClassRecord[] = [];

    for (const hostRec of allClasses.values()) {
      if (hostRec.info.isAbstract || disabledSuperIds.has(hostRec.id)) {
        continue;
      }
      if (allowedClasses !== undefined && !allowedClasses.has(hostRec.id)) {
        continue;
      }
      if (hostRec.info.producers.length === 0 && hostRec.info.disposers.length === 0) {
        continue;
      }

      const hostProducers: CandidateClassRecord[] = [];
      for (const prod of hostRec.info.producers) {
        if (!isProfileActive(prod.profiles, activeProfiles)) {
          continue;
        }
        if (prod.producedType === undefined || prod.hasConflictingLifecycleDecorator) {
          throw new CdiDeploymentError(
            'INVALID_PRODUCER',
            `@Produces member '${hostRec.info.name}.${prod.memberName}' must declare an explicit non-void TypeScript type and cannot combine with @Inject, @PostConstruct, @PreDestroy, @Observes, or @Disposes.`,
            toDiagnosticLocation(hostRec.info.filePath, hostRec.info.nameSpan)
          );
        }

        const customEffects = this.customDecorators.resolveCustomDecorators(
          hostRec.info.filePath,
          prod.memberName,
          prod.explicitScope,
          prod.explicitScopeProxy,
          prod.explicitScopeParent,
          resolveStoredQualifiers(prod.qualifiers, prod.qualifier),
          prod.priority !== undefined,
          prod.priority ?? 0,
          prod.alternative,
          prod.lazy,
          prod.customDecorators
        );

        const producedExpr = canonicalizeTypeExpr(prod.producedType, hostRec.info.filePath, this.resolver);
        const supertypes = this.heritage.expandTransitiveSupertypesFromTypeExpr(producedExpr);
        const unrestricted = [producedExpr, ...supertypes];
        const exposedTypeExprs = this.heritage.computeExposedTypes(
          unrestricted,
          prod.typed,
          hostRec.info.filePath,
          new Set<string>(),
          `${hostRec.info.name}.${prod.memberName}`
        );

        const tempImports = new Map<string, Set<string>>();
        const isExportedType = collectWorkspaceTypeImports(producedExpr, this.resolver, tempImports);
        if (isExportedType) {
          this.heritage.mergeTypeImports(workspaceTypeImportsMap, tempImports);
        }
        const producedTypeText = isExportedType ? formatReadableType(producedExpr) : 'unknown';

        const prodId = `${hostRec.info.filePath}#${hostRec.info.name}.${prod.memberName}`;
        const prodRecord: CandidateClassRecord = {
          id: prodId,
          baseId: hostRec.baseId,
          info: hostRec.info,
          resolvedScope: customEffects.resolvedScope ?? 'dependent',
          resolvedScopeProxied: customEffects.resolvedScopeProxied,
          resolvedScopeParent: customEffects.resolvedScopeParent,
          effectiveAnnotated: true,
          effectiveQualifier: customEffects.effectiveQualifier,
          effectiveQualifiers: customEffects.effectiveQualifiers,
          effectiveExplicitDefault: prod.explicitDefault === true,
          effectiveNonbindingKeys: customEffects.effectiveNonbindingKeys,
          effectiveMapKey: prod.mapKey,
          appliedStereotypes: customEffects.appliedStereotypes,
          effectivePrimary: prod.primary,
          effectiveAlternative: customEffects.effectiveAlternative,
          effectivePriority: customEffects.effectivePriority,
          effectiveLazy: customEffects.effectiveLazy || prod.isAsync,
          stereotypeInterceptors: [],
          boundClassInterceptors: [],
          supertypeExprs: unrestricted,
          supertypeIds: unrestricted.map(formatCanonicalKey),
          supertypeNames: unrestricted.map(formatReadableType),
          exposedTypeExprs,
          exposedTypeIds: exposedTypeExprs.map(formatCanonicalKey),
          exposedTypeNames: exposedTypeExprs.map(formatReadableType),
          forcedAlternative: false,
          isOpenSpecialization: false,
          substitutions: new Map(),
          specializationArgs: [],
          producerSource: {
            hostRecord: hostRec,
            member: prod,
            producedExpr,
            producedTypeText
          }
        };
        hostProducers.push(prodRecord);
        allProducerRecords.push(prodRecord);
      }

      for (const disp of hostRec.info.disposers) {
        if (disp.disposedType === undefined || disp.hasConflictingLifecycleDecorator) {
          throw new CdiDeploymentError(
            'INVALID_DISPOSER',
            `@Disposes method '${hostRec.info.name}.${disp.methodName}' must declare a typed first parameter and cannot combine with @Produces, @PostConstruct, @PreDestroy, or @Observes.`
          );
        }
        const disposedExpr = canonicalizeTypeExpr(disp.disposedType, hostRec.info.filePath, this.resolver);
        const disposedId = formatCanonicalKey(disposedExpr);
        const dispQualifiers = resolveStoredQualifiers(disp.qualifiers, disp.qualifier);
        const matches = hostProducers.filter(
          p =>
            p.exposedTypeIds.includes(disposedId) &&
            (dispQualifiers.length === 0
              ? p.effectiveQualifiers.length === 0
              : qualifierSetMatches(
                  p.effectiveQualifiers,
                  dispQualifiers,
                  p.effectiveExplicitDefault,
                  p.effectiveNonbindingKeys
                ))
        );
        if (matches.length !== 1) {
          throw new CdiDeploymentError(
            'INVALID_DISPOSER',
            `@Disposes method '${hostRec.info.name}.${disp.methodName}' does not uniquely match a @Produces member on '${hostRec.info.name}'.`
          );
        }
        const matchedProd = matches[0].producerSource as ProducerRecordSource;
        if (matchedProd.matchedDisposer !== undefined) {
          throw new CdiDeploymentError(
            'INVALID_DISPOSER',
            `Multiple @Disposes methods ('${matchedProd.matchedDisposer.methodName}' and '${disp.methodName}') match @Produces member '${hostRec.info.name}.${matchedProd.member.memberName}'.`
          );
        }
        matchedProd.matchedDisposer = disp;
      }
    }

    return allProducerRecords;
  }

  public buildProducerBeanNode(
    current: CandidateClassRecord,
    typeIndex: CandidateTypeIndex,
    hooks: DynamicDiscoveryHooks,
    workspaceTypeImportsMap: Map<string, Set<string>>,
    interceptors: readonly ResolvedInterceptorBinding[] = []
  ): ResolvedBeanNode {
    const prodSrc = current.producerSource as ProducerRecordSource;
    const hostRec = prodSrc.hostRecord;
    const effectiveScope: BeanScope = current.resolvedScope as BeanScope;

    const dependencies: ResolvedConstructorDep[] = [];
    for (const param of prodSrc.member.params) {
      const rawTargetExpr = canonicalizeTypeExpr(param.target, hostRec.info.filePath, this.resolver);
      const targetId = formatCanonicalKey(rawTargetExpr);
      const mapSpec =
        param.kind === 'map' && param.mapKeyType !== undefined && param.mapValueMode !== undefined
          ? {
              keyExpr: canonicalizeTypeExpr(param.mapKeyType, hostRec.info.filePath, this.resolver),
              valueMode: param.mapValueMode
            }
          : undefined;
      dependencies.push(
        this.selector.resolveInputDependency(
          current,
          effectiveScope,
          'producer',
          param.paramName,
          param.kind,
          rawTargetExpr,
          targetId,
          resolveStoredQualifiers(param.qualifiers, param.qualifier),
          param.optional,
          param.innerOptional,
          typeIndex,
          hooks,
          workspaceTypeImportsMap,
          toDiagnosticLocation(hostRec.info.filePath, param.span),
          mapSpec,
          param.qualifierAttributes,
          param.isLazyProxy
        )
      );
    }

    let disposer: ResolvedDisposerBinding | undefined;
    if (prodSrc.matchedDisposer !== undefined) {
      const extraDependencies: ResolvedConstructorDep[] = [];
      for (const param of prodSrc.matchedDisposer.extraParams) {
        const rawTargetExpr = canonicalizeTypeExpr(param.target, hostRec.info.filePath, this.resolver);
        const targetId = formatCanonicalKey(rawTargetExpr);
        const mapSpec =
          param.kind === 'map' && param.mapKeyType !== undefined && param.mapValueMode !== undefined
            ? {
                keyExpr: canonicalizeTypeExpr(param.mapKeyType, hostRec.info.filePath, this.resolver),
                valueMode: param.mapValueMode
              }
            : undefined;
        extraDependencies.push(
          this.selector.resolveInputDependency(
            hostRec,
            'singleton',
            'disposer',
            param.paramName,
            param.kind,
            rawTargetExpr,
            targetId,
            resolveStoredQualifiers(param.qualifiers, param.qualifier),
            param.optional,
            param.innerOptional,
            typeIndex,
            hooks,
            workspaceTypeImportsMap,
            toDiagnosticLocation(hostRec.info.filePath, param.span),
            mapSpec,
            param.qualifierAttributes,
            param.isLazyProxy
          )
        );
      }
      disposer = {
        hostBeanId: hostRec.id,
        methodName: prodSrc.matchedDisposer.methodName,
        extraDependencies
      };
    }

    const usesInjectionPoint = dependencies.some(d => d.kind === 'injectionPoint');
    return {
      id: current.id,
      baseSymbolId: hostRec.baseId,
      className: hostRec.info.name,
      readableName: `${hostRec.info.name}.${prodSrc.member.memberName}`,
      specializationSuffix: capitalizeName(prodSrc.member.memberName),
      filePath: hostRec.info.filePath,
      nameLocation: toDiagnosticLocation(hostRec.info.filePath, hostRec.info.nameSpan),
      exported: hostRec.info.exported,
      scope: effectiveScope,
      qualifier: current.effectiveQualifier,
      qualifiers: current.effectiveQualifiers,
      explicitDefault: current.effectiveExplicitDefault,
      nonbindingKeys: current.effectiveNonbindingKeys,
      mapKey: current.effectiveMapKey,
      primary: current.effectivePrimary,
      alternative: current.effectiveAlternative,
      priority: current.effectivePriority,
      decorator: false,
      lazy: current.effectiveLazy || prodSrc.member.isAsync,
      asyncOnly: false,
      needsAsyncResolver: false,
      usesInjectionPoint,
      needsDependentTracking: false,
      producer: {
        hostBeanId: hostRec.id,
        memberName: prodSrc.member.memberName,
        memberKind: prodSrc.member.memberKind,
        isAsync: prodSrc.member.isAsync,
        producedTypeText: prodSrc.producedTypeText
      },
      disposer,
      supertypeIds: current.supertypeIds,
      supertypeNames: current.supertypeNames,
      exposedTypeIds: current.exposedTypeIds,
      exposedTypeNames: current.exposedTypeNames,
      dependencies,
      memberDependencies: [],
      initializerMethods: [],
      postConstructMethods: [],
      asyncPostConstructMethods: [],
      preDestroyMethods: [],
      observers: [],
      interceptors,
      constructInterceptors: []
    };
  }
}
