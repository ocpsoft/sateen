/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '../../errors';
import { resolveObserverChannelKey, resolveStoredQualifiers } from '../../runtime/qualifier-utils';
import type { BeanScope } from '../../types';
import {
  type CanonicalTypeExpr,
  canonicalizeTypeExpr,
  collectWorkspaceTypeImports,
  formatCanonicalKey,
  formatReadableType,
  substituteTypeExpr
} from '../generic-types';
import { isAnalyzableFileOrigin, type ModuleResolver, type SymbolId } from '../models';
import { type DependencySelector, toDiagnosticLocation } from './candidate-disambiguator';
import type { CandidateTypeIndex } from './candidate-type-index';
import type { CustomDecoratorResolver } from './custom-decorator-resolver';
import type {
  CandidateClassRecord,
  DynamicDiscoveryHooks,
  HeritageFrame,
  ProducerRecordSource
} from './graph-contract-types';
import type {
  ResolvedConstructInterceptorBinding,
  ResolvedConstructorDep,
  ResolvedInterceptorBinding,
  ResolvedObserverBinding
} from './graph-node-types';
import type { HeritageHierarchyResolver } from './heritage-hierarchy-resolver';

/**
 * Resolves heritage-aware `MethodInterceptor` chains and `@Observes` / `@ObservesAsync` bindings on managed beans.
 */
export class AopAndObserverResolver {
  public constructor(
    private readonly resolver: ModuleResolver,
    private readonly heritage: HeritageHierarchyResolver,
    private readonly customDecorators: CustomDecoratorResolver,
    private readonly selector: DependencySelector
  ) {}

  public resolveAllInterceptors(
    record: CandidateClassRecord,
    heritageChain: readonly HeritageFrame[],
    allClasses: ReadonlyMap<SymbolId, CandidateClassRecord>,
    hooks: DynamicDiscoveryHooks,
    enabledInterceptors?: readonly string[]
  ): {
    readonly interceptors: readonly ResolvedInterceptorBinding[];
    readonly constructInterceptors: readonly ResolvedConstructInterceptorBinding[];
  } {
    const resolved: ResolvedInterceptorBinding[] = [];
    const constructResolved: ResolvedConstructInterceptorBinding[] = [];

    const classLevelChain: ResolvedConstructInterceptorBinding[] = [];

    for (let frameIdx = 0; frameIdx < heritageChain.length; frameIdx++) {
      const frame = heritageChain[frameIdx];
      const customSource =
        frameIdx === heritageChain.length - 1
          ? {
              stereotypeInterceptors: record.stereotypeInterceptors,
              boundClassInterceptors: record.boundClassInterceptors
            }
          : this.customDecorators.resolveCustomDecorators(
              frame.filePath,
              frame.cls.name,
              undefined,
              undefined,
              undefined,
              undefined,
              false,
              0,
              false,
              false,
              frame.cls.customClassDecorators
            );

      for (const stereoInt of customSource.stereotypeInterceptors) {
        const intBeanId = this.resolveInterceptorClass(
          stereoInt.originFile,
          stereoInt.interceptorIdent,
          frame.cls.name,
          allClasses,
          hooks
        );
        classLevelChain.push({ interceptorBeanId: intBeanId, bindingSource: 'stereotype' });
      }

      for (const boundInt of customSource.boundClassInterceptors) {
        const intBeanId = this.resolveInterceptorClass(
          boundInt.originFile,
          boundInt.interceptorIdent,
          boundInt.factoryExport,
          allClasses,
          hooks
        );
        classLevelChain.push({
          interceptorBeanId: intBeanId,
          bindingSource: 'class',
          optionsExpression: boundInt.optionsExpression
        });
      }

      for (const directClassInt of frame.cls.classInterceptors) {
        const intBeanId = this.resolveInterceptorClass(
          frame.filePath,
          directClassInt.interceptorIdent,
          frame.cls.name,
          allClasses,
          hooks
        );
        classLevelChain.push({
          interceptorBeanId: intBeanId,
          bindingSource: 'class',
          optionsExpression: directClassInt.optionsExpression
        });
      }
    }

    if (classLevelChain.length > 0) {
      const effectiveInitNames = new Set(
        this.heritage.collectEffectiveInitializerMethods(heritageChain).map(entry => entry.method.methodName)
      );
      const interceptableSet = new Set<string>();
      for (const frame of heritageChain) {
        for (const m of frame.cls.interceptableMethods) {
          if (!effectiveInitNames.has(m)) {
            interceptableSet.add(m);
          }
        }
      }
      for (const classStep of classLevelChain) {
        const capabilities = this.inspectInterceptorCapabilities(classStep.interceptorBeanId, allClasses);
        if (capabilities.hasAroundConstruct) {
          constructResolved.push(classStep);
        }
        if (capabilities.hasAroundInvoke) {
          for (const methodName of interceptableSet) {
            resolved.push({
              methodName,
              interceptorBeanId: classStep.interceptorBeanId,
              bindingSource: classStep.bindingSource,
              optionsExpression: classStep.optionsExpression
            });
          }
        }
      }
    }

    for (let frameIdx = 0; frameIdx < heritageChain.length; frameIdx++) {
      const frame = heritageChain[frameIdx];
      const overridden = this.heritage.collectOverriddenMethodsAfter(heritageChain, frameIdx);

      for (const rawInt of frame.cls.methodInterceptors) {
        if (rawInt.isProduces === true) {
          continue;
        }

        if (rawInt.directUseInterceptor) {
          if (rawInt.invalidTargetReason !== undefined || rawInt.nonInterceptableVisibility) {
            throw new CdiDeploymentError(
              'INVALID_INTERCEPTOR_TARGET',
              this.formatInvalidTargetMessage(frame.cls.name, rawInt.methodName, rawInt.invalidTargetReason),
              toDiagnosticLocation(frame.filePath, rawInt.span)
            );
          }
          if (overridden.has(rawInt.methodName)) {
            continue;
          }
          const intBeanId = this.resolveInterceptorClass(
            frame.filePath,
            rawInt.decoratorOrInterceptorIdent,
            `${frame.cls.name}.${rawInt.methodName}`,
            allClasses,
            hooks
          );
          resolved.push({
            methodName: rawInt.methodName,
            interceptorBeanId: intBeanId,
            bindingSource: 'method',
            optionsExpression: rawInt.optionsExpression
          });
        } else {
          const factorySym = this.resolver.resolveSymbol(frame.filePath, rawInt.decoratorOrInterceptorIdent);
          const [factoryFile, factoryExport] = this.heritage.splitSymbolId(factorySym);
          if (!isAnalyzableFileOrigin(factoryFile)) {
            continue;
          }
          const parsedFactoryFile = this.resolver.getParsedFile(factoryFile);
          const boundFactory = parsedFactoryFile?.boundInterceptorFactories.get(factoryExport);
          if (boundFactory === undefined) {
            continue;
          }
          if (rawInt.invalidTargetReason !== undefined || rawInt.nonInterceptableVisibility) {
            throw new CdiDeploymentError(
              'INVALID_INTERCEPTOR_TARGET',
              this.formatInvalidTargetMessage(frame.cls.name, rawInt.methodName, rawInt.invalidTargetReason),
              toDiagnosticLocation(frame.filePath, rawInt.span)
            );
          }
          if (overridden.has(rawInt.methodName)) {
            continue;
          }
          const intBeanId = this.resolveInterceptorClass(
            factoryFile,
            boundFactory.interceptorIdent,
            factoryExport,
            allClasses,
            hooks
          );
          resolved.push({
            methodName: rawInt.methodName,
            interceptorBeanId: intBeanId,
            bindingSource: 'method',
            optionsExpression: rawInt.optionsExpression ?? boundFactory.defaultOptionsExpression
          });
        }
      }
    }

    return {
      interceptors: this.filterAndOrderInterceptors(resolved, allClasses, enabledInterceptors),
      constructInterceptors: this.filterAndOrderConstructInterceptors(
        constructResolved,
        allClasses,
        enabledInterceptors
      )
    };
  }

  public resolveProducerInterceptors(
    prodRecord: CandidateClassRecord,
    allClasses: ReadonlyMap<SymbolId, CandidateClassRecord>,
    hooks: DynamicDiscoveryHooks,
    enabledInterceptors?: readonly string[]
  ): readonly ResolvedInterceptorBinding[] {
    const prodSrc = prodRecord.producerSource as ProducerRecordSource;
    const hostCls = prodSrc.hostRecord.info;
    const matchingRaw = hostCls.methodInterceptors.filter(
      mi => mi.isProduces === true && mi.methodName === prodSrc.member.memberName
    );
    if (matchingRaw.length === 0) {
      return [];
    }

    const resolved: ResolvedInterceptorBinding[] = [];
    for (const rawInt of matchingRaw) {
      let originFile = hostCls.filePath;
      let interceptorIdent = rawInt.decoratorOrInterceptorIdent;
      let contextLabel = `${hostCls.name}.${prodSrc.member.memberName}`;
      let optionsExpression = rawInt.optionsExpression;

      if (!rawInt.directUseInterceptor) {
        const factorySym = this.resolver.resolveSymbol(hostCls.filePath, rawInt.decoratorOrInterceptorIdent);
        const [factoryFile, factoryExport] = this.heritage.splitSymbolId(factorySym);
        if (!isAnalyzableFileOrigin(factoryFile)) {
          continue;
        }
        const parsedFactoryFile = this.resolver.getParsedFile(factoryFile);
        const boundFactory = parsedFactoryFile?.boundInterceptorFactories.get(factoryExport);
        if (boundFactory === undefined) {
          continue;
        }
        originFile = factoryFile;
        interceptorIdent = boundFactory.interceptorIdent;
        contextLabel = factoryExport;
        optionsExpression = rawInt.optionsExpression ?? boundFactory.defaultOptionsExpression;
      }

      const validProducerTarget =
        prodSrc.member.memberKind === 'method' &&
        rawInt.invalidTargetReason === undefined &&
        !rawInt.nonInterceptableVisibility &&
        this.isInterfaceTypeExpr(prodSrc.producedExpr);
      if (!validProducerTarget) {
        throw new CdiDeploymentError(
          'INVALID_INTERCEPTOR_TARGET',
          `Cannot apply method interceptor to @Produces member '${hostCls.name}.${prodSrc.member.memberName}'. Only public or protected @Produces() methods returning an interface contract can be intercepted.`,
          toDiagnosticLocation(hostCls.filePath, rawInt.span)
        );
      }

      const intBeanId = this.resolveInterceptorClass(originFile, interceptorIdent, contextLabel, allClasses, hooks);
      resolved.push({
        methodName: '*',
        interceptorBeanId: intBeanId,
        bindingSource: 'method',
        optionsExpression
      });
    }

    return this.filterAndOrderInterceptors(resolved, allClasses, enabledInterceptors);
  }

  public resolveObservers(
    record: CandidateClassRecord,
    effectiveScope: BeanScope,
    typeIndex: CandidateTypeIndex,
    hooks: DynamicDiscoveryHooks,
    workspaceTypeImportsMap: Map<string, Set<string>>
  ): readonly ResolvedObserverBinding[] {
    const typeParamScope = new Set(record.info.typeParameters);
    return record.info.observerMethods.map(obs => {
      if (obs.reception === 'IF_EXISTS' && effectiveScope === 'dependent') {
        throw new CdiDeploymentError(
          'INVALID_OBSERVER',
          `Conditional observer '${record.info.name}.${obs.methodName}' with reception 'IF_EXISTS' cannot be declared on a @Dependent bean.`
        );
      }
      const rawExpr = canonicalizeTypeExpr(obs.eventType, record.info.filePath, this.resolver, typeParamScope);
      const eventExpr = substituteTypeExpr(rawExpr, record.substitutions);
      const tempImports = new Map<string, Set<string>>();
      if (collectWorkspaceTypeImports(eventExpr, this.resolver, tempImports)) {
        this.heritage.mergeTypeImports(workspaceTypeImportsMap, tempImports);
      }
      const eventTypeName = formatReadableType(eventExpr);
      const channelKey = resolveObserverChannelKey(
        eventTypeName,
        resolveStoredQualifiers(obs.qualifiers, obs.qualifier)
      );

      const extraDependencies: ResolvedConstructorDep[] = obs.extraParams.map(param => {
        const rawParamExpr = canonicalizeTypeExpr(param.target, record.info.filePath, this.resolver, typeParamScope);
        const paramExpr = substituteTypeExpr(rawParamExpr, record.substitutions);
        const mapSpec =
          param.kind === 'map' && param.mapKeyType !== undefined && param.mapValueMode !== undefined
            ? {
                keyExpr: substituteTypeExpr(
                  canonicalizeTypeExpr(param.mapKeyType, record.info.filePath, this.resolver, typeParamScope),
                  record.substitutions
                ),
                valueMode: param.mapValueMode
              }
            : undefined;
        return this.selector.resolveInputDependency(
          record,
          effectiveScope,
          'observer',
          param.paramName,
          param.kind,
          paramExpr,
          formatCanonicalKey(paramExpr),
          resolveStoredQualifiers(param.qualifiers, param.qualifier),
          param.optional,
          param.innerOptional,
          typeIndex,
          hooks,
          workspaceTypeImportsMap,
          toDiagnosticLocation(record.info.filePath, param.span),
          mapSpec,
          param.qualifierAttributes,
          param.isLazyProxy
        );
      });

      const beanPriority = record.forcedAlternative && record.effectivePriority === 0 ? 1000 : record.effectivePriority;

      return {
        methodName: obs.methodName,
        eventSymbolId: formatCanonicalKey(eventExpr),
        eventTypeName,
        channelKey,
        reception: obs.reception,
        asyncOnly: obs.asyncOnly,
        priority: obs.priority ?? beanPriority,
        extraDependencies
      };
    });
  }

  private isInterfaceTypeExpr(expr: CanonicalTypeExpr): boolean {
    if (expr.kind !== 'symbol') {
      return false;
    }
    const [originFile, symName] = this.heritage.splitSymbolId(expr.symbolId);
    if (!isAnalyzableFileOrigin(originFile)) {
      return false;
    }
    return this.resolver.getParsedFile(originFile)?.interfaces.has(symName) === true;
  }

  private formatInvalidTargetMessage(
    className: string,
    memberName: string,
    reason: 'field' | 'static' | 'private' | undefined
  ): string {
    if (reason === 'field') {
      return `Cannot apply method interceptor to class field '${className}.${memberName}'. Subclass interception requires a public or protected prototype method.`;
    }
    if (reason === 'static') {
      return `Cannot apply method interceptor to static method '${className}.${memberName}'. Only public or protected instance methods can be intercepted.`;
    }
    return `Cannot apply method interceptor to private method '${className}.${memberName}'. Only public or protected prototype methods can be intercepted.`;
  }

  private inspectInterceptorCapabilities(
    interceptorBeanId: SymbolId,
    allClasses: ReadonlyMap<SymbolId, CandidateClassRecord>
  ): { readonly hasAroundInvoke: boolean; readonly hasAroundConstruct: boolean } {
    const intRecord = allClasses.get(interceptorBeanId) as CandidateClassRecord;
    const intChain = this.heritage.buildHeritageChain(intRecord.info, intRecord.substitutions);
    let hasAroundInvoke = false;
    let hasAroundConstruct = false;
    for (const frame of intChain) {
      if (frame.cls.interceptableMethods.includes('intercept')) {
        hasAroundInvoke = true;
      }
      if (frame.cls.interceptableMethods.includes('aroundConstruct')) {
        hasAroundConstruct = true;
      }
    }
    return { hasAroundInvoke, hasAroundConstruct };
  }

  private filterAndOrderConstructInterceptors(
    bindings: readonly ResolvedConstructInterceptorBinding[],
    allClasses: ReadonlyMap<SymbolId, CandidateClassRecord>,
    enabledInterceptors: readonly string[] | undefined
  ): readonly ResolvedConstructInterceptorBinding[] {
    if (enabledInterceptors === undefined || bindings.length === 0) {
      return bindings;
    }
    const filtered = bindings.filter(entry =>
      enabledInterceptors.includes((allClasses.get(entry.interceptorBeanId) as CandidateClassRecord).info.name)
    );
    filtered.sort((left, right) => {
      const leftName = (allClasses.get(left.interceptorBeanId) as CandidateClassRecord).info.name;
      const rightName = (allClasses.get(right.interceptorBeanId) as CandidateClassRecord).info.name;
      return enabledInterceptors.indexOf(leftName) - enabledInterceptors.indexOf(rightName);
    });
    return filtered;
  }

  private filterAndOrderInterceptors(
    bindings: readonly ResolvedInterceptorBinding[],
    allClasses: ReadonlyMap<SymbolId, CandidateClassRecord>,
    enabledInterceptors: readonly string[] | undefined
  ): readonly ResolvedInterceptorBinding[] {
    if (enabledInterceptors === undefined || bindings.length === 0) {
      return bindings;
    }
    const byMethod = new Map<string, ResolvedInterceptorBinding[]>();
    for (const entry of bindings) {
      const intName = allClasses.get(entry.interceptorBeanId)?.info.name;
      if (intName === undefined || !enabledInterceptors.includes(intName)) {
        continue;
      }
      let bucket = byMethod.get(entry.methodName);
      if (bucket === undefined) {
        bucket = [];
        byMethod.set(entry.methodName, bucket);
      }
      bucket.push(entry);
    }
    const ordered: ResolvedInterceptorBinding[] = [];
    for (const bucket of byMethod.values()) {
      bucket.sort((left, right) => {
        const leftName = (allClasses.get(left.interceptorBeanId) as CandidateClassRecord).info.name;
        const rightName = (allClasses.get(right.interceptorBeanId) as CandidateClassRecord).info.name;
        return enabledInterceptors.indexOf(leftName) - enabledInterceptors.indexOf(rightName);
      });
      ordered.push(...bucket);
    }
    return ordered;
  }

  private resolveInterceptorClass(
    originFile: string,
    interceptorIdent: string,
    contextLabel: string,
    allClasses: ReadonlyMap<SymbolId, CandidateClassRecord>,
    hooks: DynamicDiscoveryHooks
  ): SymbolId {
    const interceptorSym = this.resolver.resolveSymbol(originFile, interceptorIdent);
    const targetRecord = allClasses.get(interceptorSym) ?? hooks.tryDiscoverConcreteClass(interceptorSym);
    if (targetRecord === undefined) {
      throw new CdiDeploymentError(
        'MISSING_BINDING',
        `Interceptor class '${interceptorIdent}' on '${contextLabel}' could not be resolved.`
      );
    }
    hooks.enqueueRecord(targetRecord);
    return targetRecord.id;
  }
}
