/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '../errors';
import { resolveStoredQualifiers } from '../runtime/qualifier-utils';
import type { BeanScope } from '../types';
import { AsyncContractInspector } from './async-contract-inspector';
import {
  type CanonicalTypeExpr,
  canonicalizeTypeExpr,
  collectWorkspaceTypeImports,
  formatCanonicalKey,
  formatReadableType,
  formatSpecializationSuffix,
  substituteTypeExpr
} from './generic-types';
import { AopAndObserverResolver } from './graph/aop-and-observer-resolver';
import { AssistedFactoryIndexer } from './graph/assisted-factory-indexer';
import {
  type DependencySelector,
  Jsr365CandidateDisambiguator,
  toDiagnosticLocation
} from './graph/candidate-disambiguator';
import { CandidateDiscoveryEngine, isCandidateAlternativeEnabled } from './graph/candidate-discovery-engine';
import { CandidateTypeIndex } from './graph/candidate-type-index';
import { CustomDecoratorResolver } from './graph/custom-decorator-resolver';
import { EntrypointSlicePlanner } from './graph/entrypoint-slice-planner';
import type {
  BuildGraphOptions,
  CandidateClassRecord,
  DynamicDiscoveryHooks,
  ExposedAbstractClassBinding,
  ExposedContractSpecialization,
  ExposedGenericInterfaceDeclaration,
  ExposedInterfaceBinding,
  OpenGenericClassInfo,
  OpenGenericTemplate,
  ReferencedWorkspaceTypeImport,
  ValidatedBeanGraph,
  ValidatedEntrypointSlice
} from './graph/graph-contract-types';
import type {
  ResolvedAssistedFactoryBinding,
  ResolvedAssistedFactoryMethod,
  ResolvedBeanNode,
  ResolvedConstructInterceptorBinding,
  ResolvedConstructorDep,
  ResolvedDisposerBinding,
  ResolvedExternalSlot,
  ResolvedInitializerMethod,
  ResolvedInstanceCandidate,
  ResolvedInterceptorBinding,
  ResolvedMemberDep,
  ResolvedObserverBinding,
  ResolvedProducerBinding,
  ResolvedStartupTask
} from './graph/graph-node-types';
import { BeanLifecyclePartitioner } from './graph/graph-post-processor';
import {
  CaptiveScopeValidationPass,
  GraphValidationPipeline,
  LazyDependencyValidationPass,
  TopologicalCycleAnalyzer
} from './graph/graph-validation-pipeline';
import { HeritageHierarchyResolver } from './graph/heritage-hierarchy-resolver';
import { ProducerDisposerIndexer } from './graph/producer-disposer-indexer';
import { RootReachabilityPruner } from './graph/root-reachability-pruner';
import {
  isStartupErrorHandlerBean,
  isStartupPhaseHandlerBean,
  recordStartupValidationMeta,
  StartupValidationPass
} from './graph/startup-validation-pass';
import {
  isAnalyzableFileOrigin,
  type ModuleResolver,
  type ParsedConstructorParam,
  type ParsedSourceFile,
  type ParsedTypeExpr,
  type SymbolId
} from './models';

export type {
  BuildGraphOptions,
  ExposedAbstractClassBinding,
  ExposedContractSpecialization,
  ExposedGenericInterfaceDeclaration,
  ExposedInterfaceBinding,
  OpenGenericClassInfo,
  ReferencedWorkspaceTypeImport,
  ResolvedAssistedFactoryBinding,
  ResolvedAssistedFactoryMethod,
  ResolvedBeanNode,
  ResolvedConstructorDep,
  ResolvedConstructInterceptorBinding,
  ResolvedDisposerBinding,
  ResolvedExternalSlot,
  ResolvedInitializerMethod,
  ResolvedInstanceCandidate,
  ResolvedInterceptorBinding,
  ResolvedMemberDep,
  ResolvedObserverBinding,
  ResolvedProducerBinding,
  ResolvedStartupTask,
  ValidatedBeanGraph,
  ValidatedEntrypointSlice
};

/**
 * Resolves and validates a complete CDI dependency graph from parsed TypeScript AST files.
 */
export class BeanGraphBuilder {
  private readonly heritage: HeritageHierarchyResolver;
  private readonly customDecorators: CustomDecoratorResolver;
  private readonly discovery: CandidateDiscoveryEngine;
  private readonly selector: DependencySelector;
  private readonly producerIndexer: ProducerDisposerIndexer;
  private readonly assistedIndexer: AssistedFactoryIndexer;
  private readonly aopAndObservers: AopAndObserverResolver;
  private readonly lazyValidator: LazyDependencyValidationPass;
  private readonly validationPipeline: GraphValidationPipeline;
  private readonly partitioner: BeanLifecyclePartitioner;
  private readonly slicePlanner: EntrypointSlicePlanner;
  private readonly reachabilityPruner: RootReachabilityPruner;

  public constructor(private readonly resolver: ModuleResolver) {
    this.heritage = new HeritageHierarchyResolver(resolver);
    this.customDecorators = new CustomDecoratorResolver(resolver, this.heritage);
    this.discovery = new CandidateDiscoveryEngine(resolver, this.heritage, this.customDecorators);
    this.selector = new Jsr365CandidateDisambiguator(resolver, this.heritage);
    this.producerIndexer = new ProducerDisposerIndexer(resolver, this.heritage, this.customDecorators, this.selector);
    this.assistedIndexer = new AssistedFactoryIndexer(resolver, this.heritage);
    this.aopAndObservers = new AopAndObserverResolver(resolver, this.heritage, this.customDecorators, this.selector);
    this.lazyValidator = new LazyDependencyValidationPass();
    this.validationPipeline = new GraphValidationPipeline(
      [new CaptiveScopeValidationPass(), new StartupValidationPass()],
      new TopologicalCycleAnalyzer()
    );
    this.partitioner = new BeanLifecyclePartitioner(this.selector);
    this.slicePlanner = new EntrypointSlicePlanner(this.selector);
    this.reachabilityPruner = new RootReachabilityPruner(this.slicePlanner);
  }

  /**
   * Builds and validates a complete {@link ValidatedBeanGraph} from parsed source files, throwing {@link CdiDeploymentError} on any violation.
   *
   * @param parsedFiles - Parsed AST summaries of scanned source files.
   * @param options - Optional discovery, alternative, and external binding settings.
   */
  public build(parsedFiles: readonly ParsedSourceFile[], options: BuildGraphOptions = {}): ValidatedBeanGraph {
    const discoveryMode = options.discoveryMode ?? 'smart';
    const defaultUnannotatedScope = options.defaultUnannotatedScope ?? 'dependent';
    const forcedAlternatives = options.forcedAlternatives ?? new Set<SymbolId>();
    const forcedAlternativePriorities = options.forcedAlternativePriorities;
    const allowedClasses = options.allowedClasses;
    const activeProfiles = new Set<string>(options.profiles ?? []);
    const alternativesConfig = options.alternatives;
    const enabledInterceptors = options.interceptors;
    const enabledDecorators = options.decorators;
    const injectedSymbolIds = options.injectedSymbolIds;

    const allClasses = new Map<SymbolId, CandidateClassRecord>();
    const openTemplates = new Map<SymbolId, OpenGenericTemplate>();
    const materializedOpenRecords = new Map<SymbolId, CandidateClassRecord>();
    const interfaceDeclarations = new Map<
      SymbolId,
      {
        readonly name: string;
        readonly filePath: string;
        readonly hasContractToken: boolean;
        readonly hasValueDeclaration: boolean;
      }
    >();
    const genericInterfaceDeclarations = new Map<SymbolId, ExposedGenericInterfaceDeclaration>();
    const exportedAbstractGenericIds = new Set<SymbolId>();
    const externalsMap = new Map<string, ResolvedExternalSlot>();
    const externalsSourceInterfaces: Array<{ readonly filePath: string; readonly interfaceName: string }> = [];
    const workspaceTypeImportsMap = new Map<string, Set<string>>();
    const typeIndex = new CandidateTypeIndex();
    const proxiedScopes = new Set<string>();
    const scopeParents = new Map<string, string>();

    for (const file of parsedFiles) {
      for (const scopeName of file.proxiedScopes) {
        proxiedScopes.add(scopeName);
      }
      for (const [childScope, parentScope] of file.scopeParents.entries()) {
        scopeParents.set(childScope, parentScope);
      }
      this.discovery.indexParsedFile(
        file,
        allClasses,
        openTemplates,
        interfaceDeclarations,
        externalsMap,
        externalsSourceInterfaces,
        forcedAlternatives,
        workspaceTypeImportsMap,
        typeIndex,
        activeProfiles,
        genericInterfaceDeclarations,
        exportedAbstractGenericIds,
        forcedAlternativePriorities
      );
    }

    for (const record of allClasses.values()) {
      if (record.resolvedScope !== undefined) {
        if (record.resolvedScopeProxied) {
          proxiedScopes.add(record.resolvedScope);
        }
        if (record.resolvedScopeParent !== undefined) {
          scopeParents.set(record.resolvedScope, record.resolvedScopeParent);
        }
      }
    }

    this.discovery.registerProgrammaticExternals(options.programmaticExternals, externalsMap, typeIndex);

    const disabledSuperIds = this.discovery.applySpecializations(allClasses, allowedClasses);
    const assistedTargetIds = this.assistedIndexer.collectAssistedTargetIds(allClasses);
    const producerRecords = this.producerIndexer.indexProducersAndDisposers(
      allClasses,
      disabledSuperIds,
      allowedClasses,
      workspaceTypeImportsMap,
      activeProfiles
    );
    const assistedFactoryRecords = this.assistedIndexer.indexAssistedFactories(
      parsedFiles,
      allClasses,
      disabledSuperIds,
      allowedClasses
    );

    const activeCandidates = new Map<SymbolId, CandidateClassRecord>();
    for (const [id, record] of allClasses.entries()) {
      if (record.info.isAbstract || disabledSuperIds.has(id) || assistedTargetIds.has(id)) {
        continue;
      }
      if (allowedClasses !== undefined && !allowedClasses.has(id)) {
        continue;
      }
      if (discoveryMode === 'none' && allowedClasses === undefined && injectedSymbolIds?.has(id) !== true) {
        continue;
      }
      if (!isCandidateAlternativeEnabled(record, alternativesConfig)) {
        continue;
      }
      typeIndex.registerPotentialClass(record);
      const includeByDefault =
        record.resolvedScope !== undefined ||
        record.effectiveAnnotated ||
        record.forcedAlternative ||
        discoveryMode === 'all';
      if (includeByDefault) {
        activeCandidates.set(id, record);
        typeIndex.registerCandidate(record);
      }
    }

    for (const prodRecord of producerRecords) {
      const hostId = prodRecord.producerSource?.hostRecord.id as SymbolId;
      if (discoveryMode === 'none' && allowedClasses === undefined && injectedSymbolIds?.has(hostId) !== true) {
        continue;
      }
      if (!isCandidateAlternativeEnabled(prodRecord, alternativesConfig)) {
        continue;
      }
      activeCandidates.set(prodRecord.id, prodRecord);
      typeIndex.registerCandidate(prodRecord);
    }

    for (const factoryRecord of assistedFactoryRecords) {
      if (
        discoveryMode === 'none' &&
        allowedClasses === undefined &&
        injectedSymbolIds?.has(factoryRecord.baseId) !== true
      ) {
        continue;
      }
      activeCandidates.set(factoryRecord.id, factoryRecord);
      typeIndex.registerCandidate(factoryRecord);
    }

    this.selector.validateDuplicateNamedQualifiers(activeCandidates);

    const closedDecoratorsByTarget = this.discovery.indexClosedDecorators(activeCandidates, enabledDecorators);
    const resolvedBeans = new Map<SymbolId, ResolvedBeanNode>();
    const pendingQueue: CandidateClassRecord[] = [...activeCandidates.values()];
    const queuedIds = new Set<SymbolId>(activeCandidates.keys());

    const enqueueAssistedTarget = (targetRecord: CandidateClassRecord): void => {
      if (!queuedIds.has(targetRecord.id)) {
        queuedIds.add(targetRecord.id);
        activeCandidates.set(targetRecord.id, targetRecord);
        pendingQueue.push(targetRecord);
      }
    };

    const hooks = this.discovery.createDynamicHooks({
      discoveryMode,
      disabledSuperIds,
      allowedClasses,
      injectedSymbolIds,
      activeProfiles,
      alternativesConfig,
      enabledDecorators,
      forcedAlternatives,
      allClasses,
      openTemplates,
      materializedOpenRecords,
      interfaceDeclarations,
      genericInterfaceDeclarations,
      exportedAbstractGenericIds,
      externalsMap,
      externalsSourceInterfaces,
      workspaceTypeImportsMap,
      closedDecoratorsByTarget,
      activeCandidates,
      typeIndex,
      pendingQueue,
      queuedIds,
      proxiedScopes,
      scopeParents,
      assistedTargetIds
    });

    const syncConsumerBeanIds = new Set<SymbolId>();
    const asyncConsumerBeanIds = new Set<SymbolId>();
    const explicitLazyConsumerBeanIds = new Set<SymbolId>();
    const contractExprById = new Map<SymbolId, CanonicalTypeExpr>();

    if (allowedClasses === undefined) {
      for (const file of parsedFiles) {
        for (const ci of file.consumerInjections ?? []) {
          const targetExpr = canonicalizeTypeExpr(ci.target, file.filePath, this.resolver);
          if (targetExpr.kind !== 'symbol') {
            continue;
          }
          const requestedQuals = resolveStoredQualifiers(ci.qualifiers, ci.qualifier);
          const isLazyCall =
            ci.fnKind === 'injectLazy' ||
            ci.fnKind === 'injectLazySignal' ||
            ci.isAsyncProvider === true ||
            ci.isLazyProxy === true;
          if (targetExpr.typeArgs.length > 0) {
            const tempImports = new Map<string, Set<string>>();
            if (collectWorkspaceTypeImports(targetExpr, this.resolver, tempImports)) {
              this.heritage.mergeTypeImports(workspaceTypeImportsMap, tempImports);
            }
            const rawSpecs = hooks.findOpenBeanSpecializations(targetExpr, requestedQuals);
            const matchingSpecs =
              requestedQuals.length === 0
                ? rawSpecs.filter(s => s.effectiveQualifiers.length === 0 || s.effectiveExplicitDefault)
                : rawSpecs;
            const specsToEnqueue = this.selector.narrowDisambiguatedCandidates(matchingSpecs);
            for (const specRecord of specsToEnqueue) {
              hooks.enqueueRecord(specRecord);
              if (isLazyCall) {
                asyncConsumerBeanIds.add(specRecord.id);
                if (ci.isLazyProxy === true) {
                  explicitLazyConsumerBeanIds.add(specRecord.id);
                }
              } else {
                syncConsumerBeanIds.add(specRecord.id);
              }
            }
          }
          if (isLazyCall) {
            for (const cand of typeIndex.getCandidatesForType(formatCanonicalKey(targetExpr))) {
              asyncConsumerBeanIds.add(cand.id);
              if (ci.isLazyProxy === true) {
                explicitLazyConsumerBeanIds.add(cand.id);
              }
            }
          }
        }
      }
    }

    for (const current of pendingQueue) {
      if (current.resolvedScopeProxied) {
        proxiedScopes.add(current.resolvedScope as string);
      }
      if (current.resolvedScopeParent !== undefined && current.resolvedScope !== undefined) {
        scopeParents.set(current.resolvedScope, current.resolvedScopeParent);
      }
      if (current.assistedFactorySource !== undefined) {
        const baseFactoryNode = this.assistedIndexer.buildAssistedFactoryBeanNode(
          current,
          allClasses,
          workspaceTypeImportsMap,
          enqueueAssistedTarget
        );
        resolvedBeans.set(
          current.id,
          this.attachBeanStartup(baseFactoryNode, {
            directStartup: current.info.startup,
            customDecorators: current.info.customClassDecorators,
            customDecoratorSpans: current.info.customDecoratorSpans
          })
        );
        continue;
      }
      if (current.producerSource !== undefined) {
        const prodInterceptors = this.aopAndObservers.resolveProducerInterceptors(
          current,
          allClasses,
          hooks,
          enabledInterceptors
        );
        const baseProdNode = this.producerIndexer.buildProducerBeanNode(
          current,
          typeIndex,
          hooks,
          workspaceTypeImportsMap,
          prodInterceptors
        );
        const prodMember = current.producerSource.member;
        resolvedBeans.set(
          current.id,
          this.attachBeanStartup(baseProdNode, {
            directStartup: prodMember.startup,
            customDecorators: prodMember.customDecorators,
            customDecoratorSpans: prodMember.customDecoratorSpans
          })
        );
        continue;
      }

      const isAssistedTarget = assistedTargetIds.has(current.id);
      if (!(current.info.decorator || isAssistedTarget)) {
        for (let superIdx = 0; superIdx < current.supertypeExprs.length; superIdx++) {
          hooks.resolveDecoratorsForTarget(current.supertypeExprs[superIdx], current.supertypeIds[superIdx]);
        }
      }

      const effectiveScope: BeanScope = isAssistedTarget
        ? 'dependent'
        : (current.resolvedScope ?? (current.forcedAlternative ? 'singleton' : defaultUnannotatedScope));
      const heritageChain = this.heritage.buildHeritageChain(current.info, current.substitutions);
      for (const frame of heritageChain) {
        for (const im of frame.cls.initializerMethods) {
          if (im.conflictingAnnotation !== undefined) {
            throw new CdiDeploymentError(
              'INVALID_DECORATOR',
              `Method '${frame.cls.name}.${im.methodName}' cannot combine @Inject() with ${im.conflictingAnnotation}.`,
              toDiagnosticLocation(frame.filePath, im.span)
            );
          }
        }
      }
      const { interceptors, constructInterceptors } = this.aopAndObservers.resolveAllInterceptors(
        current,
        heritageChain,
        allClasses,
        hooks,
        enabledInterceptors
      );
      const observers = this.aopAndObservers.resolveObservers(
        current,
        effectiveScope,
        typeIndex,
        hooks,
        workspaceTypeImportsMap
      );

      const effectiveCtorParams = this.heritage.collectEffectiveConstructorParams(heritageChain);
      const effectiveMembers = this.heritage.collectEffectiveMemberInjections(heritageChain);
      const effectiveInitMethods = this.heritage.collectEffectiveInitializerMethods(heritageChain);

      const dependencies: ResolvedConstructorDep[] = [];
      let delegateTargetId: SymbolId | undefined;
      let delegateTargetExpr: CanonicalTypeExpr | undefined;
      let delegateCount = 0;
      let assistedParamIndex = 0;

      for (const entry of effectiveCtorParams) {
        const typeParamScope = new Set(entry.owner.typeParameters);
        const rawTargetExpr = canonicalizeTypeExpr(entry.param.target, entry.filePath, this.resolver, typeParamScope);
        const targetExpr = substituteTypeExpr(rawTargetExpr, entry.substitutions);
        const targetId = formatCanonicalKey(targetExpr);
        contractExprById.set(targetId, targetExpr);

        if (entry.param.assisted === true) {
          const tempImports = new Map<string, Set<string>>();
          const exported = collectWorkspaceTypeImports(targetExpr, this.resolver, tempImports);
          if (exported) {
            this.heritage.mergeTypeImports(workspaceTypeImportsMap, tempImports);
          }
          dependencies.push({
            kind: 'assisted',
            paramIndex: assistedParamIndex++,
            paramName: entry.param.paramName,
            typeText: exported ? formatReadableType(targetExpr) : 'unknown'
          });
          continue;
        }

        if (entry.param.kind === 'delegate') {
          delegateCount += 1;
          delegateTargetId = targetId;
          delegateTargetExpr = targetExpr;
          dependencies.push({
            kind: 'delegate',
            paramName: entry.param.paramName,
            targetInterfaceId: targetId
          });
          continue;
        }

        const resolvedCtorDep = this.resolveStandardParamDependency(
          current,
          effectiveScope,
          'constructor',
          entry.param.paramName,
          typeParamScope,
          entry.filePath,
          entry.substitutions,
          entry.param,
          targetExpr,
          targetId,
          typeIndex,
          hooks,
          workspaceTypeImportsMap
        );
        const hasDefault =
          resolvedCtorDep.kind === 'optionalMissing' &&
          entry.owner.defaultConstructorParams?.includes(entry.param.paramName) === true;
        dependencies.push(hasDefault ? { ...resolvedCtorDep, hasDefaultValue: true } : resolvedCtorDep);
      }

      const memberDependencies: ResolvedMemberDep[] = [];
      for (const entry of effectiveMembers) {
        const typeParamScope = new Set(entry.owner.typeParameters);
        let rawTargetExpr = canonicalizeTypeExpr(entry.member.target, entry.filePath, this.resolver, typeParamScope);
        const baseMemberQualifiers = resolveStoredQualifiers(entry.member.qualifiers, entry.member.qualifier);
        const resolvedMemberQuals =
          entry.member.customDecorators.length > 0
            ? this.customDecorators.resolveInjectionPointQualifiers(entry.filePath, {
                baseQualifiers: baseMemberQualifiers,
                baseAttributes: entry.member.qualifierAttributes,
                customDecorators: entry.member.customDecorators
              })
            : {
                qualifiers: baseMemberQualifiers,
                qualifierAttributes: entry.member.qualifierAttributes
              };
        let memberQualifiers = resolvedMemberQuals.qualifiers;
        if (entry.member.contractTokenIdent !== undefined) {
          const resolvedTokenSym = this.resolver.resolveSymbol(entry.filePath, entry.member.contractTokenIdent);
          const [tokenFile, tokenExport] = this.heritage.splitSymbolId(resolvedTokenSym);
          if (isAnalyzableFileOrigin(tokenFile)) {
            const contractToken = this.resolver.getParsedFile(tokenFile)?.contractTokens.get(tokenExport);
            if (contractToken !== undefined) {
              if (memberQualifiers.length === 0) {
                memberQualifiers = resolveStoredQualifiers(contractToken.qualifiers, contractToken.qualifier);
              }
              if (entry.member.fromTokenOnly === true) {
                const contractParsedExpr: ParsedTypeExpr = contractToken.targetType ?? {
                  kind: 'ref',
                  name: contractToken.contractName,
                  typeArgs: []
                };
                rawTargetExpr = canonicalizeTypeExpr(contractParsedExpr, tokenFile, this.resolver, new Set());
              }
            }
          }
        }
        const targetExpr = substituteTypeExpr(rawTargetExpr, entry.substitutions);
        const targetId = formatCanonicalKey(targetExpr);
        contractExprById.set(targetId, targetExpr);
        const memberMapSpec =
          entry.member.kind === 'map' &&
          entry.member.mapKeyType !== undefined &&
          entry.member.mapValueMode !== undefined
            ? {
                keyExpr: substituteTypeExpr(
                  canonicalizeTypeExpr(entry.member.mapKeyType, entry.filePath, this.resolver, typeParamScope),
                  entry.substitutions
                ),
                valueMode: entry.member.mapValueMode
              }
            : undefined;

        const resolvedDep = this.selector.resolveInputDependency(
          current,
          effectiveScope,
          'field',
          entry.member.memberName,
          entry.member.kind,
          targetExpr,
          targetId,
          memberQualifiers,
          entry.member.optional,
          entry.member.innerOptional,
          typeIndex,
          hooks,
          workspaceTypeImportsMap,
          toDiagnosticLocation(entry.filePath, entry.member.span),
          memberMapSpec,
          resolvedMemberQuals.qualifierAttributes,
          entry.member.isLazyProxy
        );
        memberDependencies.push({
          memberName: entry.member.memberName,
          bindingMode: entry.member.bindingMode,
          dependency: resolvedDep
        });
      }

      const initializerMethods: ResolvedInitializerMethod[] = [];
      for (const entry of effectiveInitMethods) {
        const typeParamScope = new Set(entry.owner.typeParameters);
        const initDeps: ResolvedConstructorDep[] = [];
        for (const param of entry.method.params) {
          const rawTargetExpr = canonicalizeTypeExpr(param.target, entry.filePath, this.resolver, typeParamScope);
          const targetExpr = substituteTypeExpr(rawTargetExpr, entry.substitutions);
          const targetId = formatCanonicalKey(targetExpr);
          contractExprById.set(targetId, targetExpr);
          initDeps.push(
            this.resolveStandardParamDependency(
              current,
              effectiveScope,
              'method',
              entry.method.methodName,
              typeParamScope,
              entry.filePath,
              entry.substitutions,
              param,
              targetExpr,
              targetId,
              typeIndex,
              hooks,
              workspaceTypeImportsMap
            )
          );
        }
        initializerMethods.push({
          methodName: entry.method.methodName,
          dependencies: initDeps
        });
      }

      if (current.info.decorator) {
        if (delegateCount !== 1 || delegateTargetId === undefined || !current.supertypeIds.includes(delegateTargetId)) {
          throw new CdiDeploymentError(
            'INVALID_DECORATOR',
            `@Decorator class '${current.info.name}' must declare exactly one Delegate<Interface> constructor parameter matching an implemented interface.`,
            toDiagnosticLocation(current.info.filePath, current.info.nameSpan)
          );
        }
      }

      const { readableName, specializationSuffix, typeArgumentsText } = this.formatBeanTypeMetadata(
        current,
        workspaceTypeImportsMap
      );
      const delegateTypeText = this.formatDelegateTypeText(delegateTargetExpr, workspaceTypeImportsMap);
      const usesInjectionPoint =
        dependencies.some(d => d.kind === 'injectionPoint') ||
        memberDependencies.some(m => m.dependency.kind === 'injectionPoint') ||
        initializerMethods.some(im => im.dependencies.some(d => d.kind === 'injectionPoint'));
      const lifecycle = this.heritage.collectEffectiveLifecycleMethods(heritageChain);

      const baseClassNode: ResolvedBeanNode = {
        id: current.id,
        baseSymbolId: current.baseId,
        className: current.info.name,
        readableName,
        specializationSuffix,
        typeArgumentsText,
        filePath: current.info.filePath,
        nameLocation: toDiagnosticLocation(current.info.filePath, current.info.nameSpan),
        exported: current.info.exported,
        scope: effectiveScope,
        qualifier: current.effectiveQualifier,
        qualifiers: current.effectiveQualifiers,
        explicitDefault: current.effectiveExplicitDefault,
        nonbindingKeys: current.effectiveNonbindingKeys,
        mapKey: current.effectiveMapKey,
        primary: current.effectivePrimary,
        alternative: current.effectiveAlternative || current.forcedAlternative,
        priority: current.forcedAlternative && current.effectivePriority === 0 ? 1000 : current.effectivePriority,
        decorator: current.info.decorator,
        delegateTargetId,
        delegateTypeText,
        lazy: current.effectiveLazy,
        asyncOnly: false,
        needsAsyncResolver: false,
        usesInjectionPoint,
        needsDependentTracking: false,
        assistedTarget: isAssistedTarget ? true : undefined,
        supertypeIds: current.supertypeIds,
        supertypeNames: current.supertypeNames,
        exposedTypeIds: current.exposedTypeIds,
        exposedTypeNames: current.exposedTypeNames,
        dependencies,
        memberDependencies,
        initializerMethods,
        postConstructMethods: lifecycle.postConstructMethods,
        asyncPostConstructMethods: lifecycle.asyncPostConstructMethods,
        preDestroyMethods: lifecycle.preDestroyMethods,
        observers,
        interceptors,
        constructInterceptors
      };
      resolvedBeans.set(
        current.id,
        this.attachBeanStartup(baseClassNode, {
          directStartup: current.info.startup,
          customDecorators: current.info.customClassDecorators,
          customDecoratorSpans: current.info.customDecoratorSpans
        })
      );
    }

    const contractInspector = new AsyncContractInspector(this.resolver, {
      getProgram: options.resolveTypeProgram
    });
    const lazyValidatedBeans = this.lazyValidator.resolveAndValidate(
      resolvedBeans,
      contractInspector,
      contractExprById
    );
    const topologicalOrder = this.validationPipeline.validateAndOrder(lazyValidatedBeans, proxiedScopes, scopeParents);
    const partitionedBeans = this.partitioner.partitionSyncAndAsyncBeans(
      lazyValidatedBeans,
      activeCandidates,
      discoveryMode,
      topologicalOrder,
      proxiedScopes,
      syncConsumerBeanIds,
      asyncConsumerBeanIds,
      explicitLazyConsumerBeanIds,
      contractInspector
    );

    const exposedInterfaces = this.partitioner.computeExposedInterfaces(
      interfaceDeclarations,
      typeIndex,
      hooks.resolveDecoratorsForTarget,
      partitionedBeans,
      contractInspector
    );
    const augmentableInterfaces = this.partitioner.computeAugmentableInterfaces(
      interfaceDeclarations,
      typeIndex,
      partitionedBeans
    );
    const exposedGenericInterfaces = this.partitioner.computeExposedGenericInterfaces(
      genericInterfaceDeclarations,
      typeIndex,
      activeCandidates,
      partitionedBeans
    );
    const exposedSpecializations = this.partitioner.computeExposedSpecializations(
      interfaceDeclarations,
      genericInterfaceDeclarations,
      exportedAbstractGenericIds,
      activeCandidates,
      typeIndex,
      hooks.resolveDecoratorsForTarget,
      partitionedBeans,
      contractInspector
    );
    const exposedAbstractClasses = this.partitioner.computeExposedAbstractClasses(
      allClasses,
      typeIndex,
      partitionedBeans,
      contractInspector
    );
    const openGenericClasses: OpenGenericClassInfo[] = [...openTemplates.values()]
      .filter(tmpl => !tmpl.info.decorator)
      .map(tmpl => ({
        baseSymbolId: tmpl.baseId,
        className: tmpl.info.name,
        filePath: tmpl.info.filePath,
        exported: tmpl.info.exported,
        typeParameters: tmpl.info.typeParameters
      }));

    const allExternalSlots = [...externalsMap.values()];
    const externals = allExternalSlots.filter(slot => slot.scope === undefined);
    const rawScopedBuckets = new Map<string, ResolvedExternalSlot[]>();
    for (const slot of allExternalSlots) {
      if (slot.scope !== undefined) {
        let bucket = rawScopedBuckets.get(slot.scope);
        if (bucket === undefined) {
          bucket = [];
          rawScopedBuckets.set(slot.scope, bucket);
        }
        bucket.push(slot);
      }
    }
    const scopedExternals = new Map<string, readonly ResolvedExternalSlot[]>();
    for (const scopeKey of [...rawScopedBuckets.keys()].sort()) {
      scopedExternals.set(scopeKey, rawScopedBuckets.get(scopeKey) as readonly ResolvedExternalSlot[]);
    }

    const customScopesSet = new Set<string>(scopedExternals.keys());
    for (const bean of partitionedBeans.values()) {
      if (bean.scope !== 'singleton' && bean.scope !== 'dependent') {
        customScopesSet.add(bean.scope);
      }
    }

    const referencedTypeImports: ReferencedWorkspaceTypeImport[] = [];
    for (const [filePath, names] of workspaceTypeImportsMap.entries()) {
      for (const exportedName of names) {
        referencedTypeImports.push({ filePath, exportedName });
      }
    }

    const hasEagerAsyncLifecycle = this.slicePlanner.computeHasEagerAsyncLifecycle(
      topologicalOrder,
      partitionedBeans,
      exposedInterfaces
    );
    const startupOrchestration = this.resolveStartupOrchestration(topologicalOrder, partitionedBeans, activeCandidates);
    const slices = this.slicePlanner.planSlices({
      parsedFiles,
      entrypointsConfig: options.entrypoints,
      rootPrefix: options.containerPrefix ?? 'App',
      allowedClasses,
      beans: partitionedBeans,
      topologicalOrder,
      externals,
      scopedExternals,
      exposedInterfaces,
      exposedAbstractClasses,
      exposedGenericInterfaces,
      exposedSpecializations,
      augmentableInterfaces,
      interfaceDeclarations,
      typeIndex,
      startupTasks: startupOrchestration.startupTasks,
      startupPhaseHandlers: startupOrchestration.startupPhaseHandlers,
      startupErrorHandlerBeanId: startupOrchestration.startupErrorHandlerBeanId
    });

    const fullGraph: ValidatedBeanGraph = {
      beans: partitionedBeans,
      topologicalOrder,
      externals,
      scopedExternals,
      externalsSourceInterfaces,
      exposedInterfaces,
      exposedAbstractClasses,
      exposedGenericInterfaces,
      exposedSpecializations,
      augmentableInterfaces,
      openGenericClasses,
      customScopes: [...customScopesSet].sort(),
      referencedTypeImports,
      hasEagerAsyncLifecycle,
      slices,
      ...(startupOrchestration.startupTasks.length > 0 ? { startupTasks: startupOrchestration.startupTasks } : {}),
      ...(startupOrchestration.startupPhaseHandlers.size > 0
        ? { startupPhaseHandlers: startupOrchestration.startupPhaseHandlers }
        : {}),
      ...(startupOrchestration.startupErrorHandlerBeanId !== undefined
        ? { startupErrorHandlerBeanId: startupOrchestration.startupErrorHandlerBeanId }
        : {})
    };

    return this.reachabilityPruner.pruneIfConfigured(fullGraph, {
      roots: options.roots,
      pruneUnreachable: options.pruneUnreachable,
      interfaceDeclarations,
      typeIndex,
      selector: this.selector
    });
  }

  private formatBeanTypeMetadata(
    current: CandidateClassRecord,
    workspaceTypeImportsMap: Map<string, Set<string>>
  ): {
    readonly readableName: string;
    readonly specializationSuffix?: string;
    readonly typeArgumentsText?: string;
  } {
    if (current.specializationArgs.length === 0) {
      return { readableName: current.info.name };
    }
    const specializationSuffix = formatSpecializationSuffix(current.specializationArgs);
    const argLabels = current.specializationArgs.map(formatReadableType).join(', ');
    const readableName = `${current.info.name}<${argLabels}>`;
    const tempImports = new Map<string, Set<string>>();
    const allExported = current.specializationArgs.every(arg =>
      collectWorkspaceTypeImports(arg, this.resolver, tempImports)
    );
    if (!allExported) {
      return { readableName, specializationSuffix };
    }
    this.heritage.mergeTypeImports(workspaceTypeImportsMap, tempImports);
    return { readableName, specializationSuffix, typeArgumentsText: argLabels };
  }

  private formatDelegateTypeText(
    delegateTargetExpr: CanonicalTypeExpr | undefined,
    workspaceTypeImportsMap: Map<string, Set<string>>
  ): string | undefined {
    if (delegateTargetExpr === undefined) {
      return undefined;
    }
    const tempImports = new Map<string, Set<string>>();
    if (collectWorkspaceTypeImports(delegateTargetExpr, this.resolver, tempImports)) {
      this.heritage.mergeTypeImports(workspaceTypeImportsMap, tempImports);
      return formatReadableType(delegateTargetExpr);
    }
    return 'unknown';
  }

  private resolveStandardParamDependency(
    current: CandidateClassRecord,
    effectiveScope: BeanScope,
    memberKind: 'constructor' | 'method',
    memberName: string,
    typeParamScope: ReadonlySet<string>,
    filePath: string,
    substitutions: ReadonlyMap<string, CanonicalTypeExpr>,
    param: ParsedConstructorParam,
    targetExpr: CanonicalTypeExpr,
    targetId: SymbolId,
    typeIndex: CandidateTypeIndex,
    hooks: DynamicDiscoveryHooks,
    workspaceTypeImportsMap: Map<string, Set<string>>
  ): ResolvedConstructorDep {
    const mapSpec =
      param.kind === 'map' && param.mapKeyType !== undefined && param.mapValueMode !== undefined
        ? {
            keyExpr: substituteTypeExpr(
              canonicalizeTypeExpr(param.mapKeyType, filePath, this.resolver, typeParamScope),
              substitutions
            ),
            valueMode: param.mapValueMode
          }
        : undefined;
    return this.selector.resolveInputDependency(
      current,
      effectiveScope,
      memberKind,
      memberName,
      param.kind,
      targetExpr,
      targetId,
      resolveStoredQualifiers(param.qualifiers, param.qualifier),
      param.optional,
      param.innerOptional,
      typeIndex,
      hooks,
      workspaceTypeImportsMap,
      toDiagnosticLocation(filePath, param.span),
      mapSpec,
      param.qualifierAttributes,
      param.isLazyProxy
    );
  }

  private attachBeanStartup(
    bean: ResolvedBeanNode,
    options: Parameters<CustomDecoratorResolver['resolveStartupTask']>[1]
  ): ResolvedBeanNode {
    const resolved = this.customDecorators.resolveStartupTask(bean, options);
    if (resolved === undefined) {
      return bean;
    }
    return {
      ...bean,
      startup: recordStartupValidationMeta(resolved.task, {
        eagerBundle: resolved.eagerBundle,
        location: resolved.location
      })
    };
  }

  private resolveStartupOrchestration(
    topologicalOrder: readonly SymbolId[],
    beans: ReadonlyMap<SymbolId, ResolvedBeanNode>,
    activeCandidates: ReadonlyMap<SymbolId, CandidateClassRecord>
  ): {
    readonly startupTasks: readonly ResolvedStartupTask[];
    readonly startupPhaseHandlers: ReadonlyMap<string, SymbolId>;
    readonly startupErrorHandlerBeanId?: SymbolId;
  } {
    const indexedTasks: Array<{ readonly task: ResolvedStartupTask; readonly topoIdx: number }> = [];
    const phaseBuckets = new Map<string, CandidateClassRecord[]>();
    const errorCandidates: CandidateClassRecord[] = [];

    for (let topoIdx = 0; topoIdx < topologicalOrder.length; topoIdx++) {
      const id = topologicalOrder[topoIdx];
      const bean = beans.get(id) as ResolvedBeanNode;
      if (bean.startup !== undefined) {
        indexedTasks.push({ task: { ...bean.startup, asyncOnly: bean.asyncOnly }, topoIdx });
      }
      if (isStartupPhaseHandlerBean(bean)) {
        const phaseKey = bean.mapKey as string;
        const bucket = phaseBuckets.get(phaseKey) ?? [];
        bucket.push(activeCandidates.get(id) as CandidateClassRecord);
        phaseBuckets.set(phaseKey, bucket);
      }
      if (isStartupErrorHandlerBean(bean)) {
        errorCandidates.push(activeCandidates.get(id) as CandidateClassRecord);
      }
    }

    indexedTasks.sort((a, b) =>
      b.task.priority !== a.task.priority ? b.task.priority - a.task.priority : a.topoIdx - b.topoIdx
    );

    const startupPhaseHandlers = new Map<string, SymbolId>();
    for (const [phaseKey, bucket] of phaseBuckets.entries()) {
      const narrowed = this.selector.narrowDisambiguatedCandidates(bucket);
      if (narrowed.length > 1) {
        throw new CdiDeploymentError(
          'DUPLICATE_MAP_KEY',
          `Duplicate @MapKey('${phaseKey}') StartupPhaseHandler bindings: [${narrowed.map(c => c.info.name).join(', ')}].`,
          (beans.get(narrowed[0].id) as ResolvedBeanNode).nameLocation
        );
      }
      startupPhaseHandlers.set(phaseKey, narrowed[0].id);
    }

    let startupErrorHandlerBeanId: SymbolId | undefined;
    if (errorCandidates.length > 0) {
      const narrowedErr = this.selector.narrowDisambiguatedCandidates(errorCandidates);
      if (narrowedErr.length > 1) {
        throw new CdiDeploymentError(
          'AMBIGUOUS_BINDING',
          `Ambiguous StartupErrorHandler bindings: [${narrowedErr.map(c => c.info.name).join(', ')}].`,
          (beans.get(narrowedErr[0].id) as ResolvedBeanNode).nameLocation
        );
      }
      startupErrorHandlerBeanId = narrowedErr[0].id;
    }

    return {
      startupTasks: indexedTasks.map(entry => entry.task),
      startupPhaseHandlers,
      ...(startupErrorHandlerBeanId !== undefined ? { startupErrorHandlerBeanId } : {})
    };
  }
}
