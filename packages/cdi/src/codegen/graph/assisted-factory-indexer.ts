/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '../../errors';
import type { InjectionPoint } from '../../types';
import {
  type CanonicalTypeExpr,
  canonicalizeTypeExpr,
  collectWorkspaceTypeImports,
  formatCanonicalKey,
  formatReadableType,
  substituteTypeExpr
} from '../generic-types';
import type {
  AstSourceSpan,
  ModuleResolver,
  ParsedAssistedFactoryMethod,
  ParsedClassInfo,
  ParsedSourceFile,
  SymbolId
} from '../models';
import { toDiagnosticLocation } from './candidate-disambiguator';
import type { AssistedFactoryRecordSource, CandidateClassRecord } from './graph-contract-types';
import type { ResolvedAssistedFactoryMethod, ResolvedBeanNode, ResolvedConstructorDep } from './graph-node-types';
import type { HeritageHierarchyResolver } from './heritage-hierarchy-resolver';

/**
 * Indexes `Assisted<T>` target classes and synthesizes `@AssistedFactory()` interface and abstract-class factory bindings.
 */
export class AssistedFactoryIndexer {
  public constructor(
    private readonly resolver: ModuleResolver,
    private readonly heritage: HeritageHierarchyResolver
  ) {}

  /**
   * Collects the canonical {@link SymbolId}s of all concrete classes whose effective constructor declares at least one `Assisted<T>` parameter.
   */
  public collectAssistedTargetIds(allClasses: ReadonlyMap<SymbolId, CandidateClassRecord>): Set<SymbolId> {
    const ids = new Set<SymbolId>();
    for (const record of allClasses.values()) {
      if (record.info.isAbstract) {
        continue;
      }
      const chain = this.heritage.buildHeritageChain(record.info, record.substitutions);
      if (this.heritage.collectEffectiveConstructorParams(chain).some(entry => entry.param.assisted === true)) {
        ids.add(record.id);
      }
    }
    return ids;
  }

  /**
   * Discovers and validates all `@AssistedFactory()` abstract classes and `/** @assistedFactory *\/` interfaces across `parsedFiles`.
   */
  public indexAssistedFactories(
    parsedFiles: readonly ParsedSourceFile[],
    allClasses: ReadonlyMap<SymbolId, CandidateClassRecord>,
    disabledSuperIds: ReadonlySet<SymbolId>,
    allowedClasses: ReadonlySet<SymbolId> | undefined
  ): readonly CandidateClassRecord[] {
    const records: CandidateClassRecord[] = [];

    for (const file of parsedFiles) {
      for (const cls of file.classes) {
        if (cls.vetoed || cls.assistedFactory !== true) {
          continue;
        }
        const clsId = `${file.filePath}#${cls.name}`;
        if (disabledSuperIds.has(clsId)) {
          continue;
        }
        if (allowedClasses !== undefined && !allowedClasses.has(clsId)) {
          continue;
        }

        if (!cls.isAbstract || cls.typeParameters.length > 0) {
          throw new CdiDeploymentError(
            'CONFIGURATION_ERROR',
            `@AssistedFactory class '${cls.name}' must be a non-generic abstract class.`,
            toDiagnosticLocation(cls.filePath, cls.nameSpan)
          );
        }
        const methods = cls.assistedFactoryMethods as readonly ParsedAssistedFactoryMethod[];
        if (methods.length === 0) {
          throw new CdiDeploymentError(
            'CONFIGURATION_ERROR',
            `@AssistedFactory '${cls.name}' must declare at least one abstract creation method.`,
            toDiagnosticLocation(cls.filePath, cls.nameSpan)
          );
        }

        const existing = allClasses.get(clsId) as CandidateClassRecord;
        records.push({
          ...existing,
          resolvedScope: 'dependent',
          effectiveAnnotated: true,
          assistedFactorySource: {
            kind: 'abstractClass',
            factoryName: cls.name,
            filePath: cls.filePath,
            exported: cls.exported,
            nameSpan: cls.nameSpan,
            methods
          }
        });
      }

      for (const [ifaceName, ifaceMeta] of file.interfaces.entries()) {
        if (ifaceMeta.assistedFactory !== true) {
          continue;
        }
        const ifaceId = `${file.filePath}#${ifaceName}`;
        const factoryId = `${ifaceId}$AssistedFactory`;
        if (ifaceMeta.typeParameters.length > 0) {
          throw new CdiDeploymentError(
            'CONFIGURATION_ERROR',
            `@AssistedFactory interface '${ifaceName}' cannot declare generic type parameters.`,
            toDiagnosticLocation(file.filePath, ifaceMeta.nameSpan)
          );
        }
        const methods = ifaceMeta.assistedFactoryMethods as readonly ParsedAssistedFactoryMethod[];
        if (methods.length === 0) {
          throw new CdiDeploymentError(
            'CONFIGURATION_ERROR',
            `@AssistedFactory '${ifaceName}' must declare at least one creation method.`,
            toDiagnosticLocation(file.filePath, ifaceMeta.nameSpan)
          );
        }

        if (allowedClasses !== undefined && !allowedClasses.has(ifaceId)) {
          const allTargetsAllowed = methods.every(
            method =>
              method.returnType !== undefined &&
              allowedClasses.has(
                formatCanonicalKey(canonicalizeTypeExpr(method.returnType, file.filePath, this.resolver))
              )
          );
          if (!allTargetsAllowed) {
            continue;
          }
        }

        const ifaceExpr: CanonicalTypeExpr = { kind: 'symbol', symbolId: ifaceId, typeArgs: [] };
        records.push({
          id: factoryId,
          baseId: ifaceId,
          info: this.createSyntheticInterfaceClassInfo(ifaceName, file.filePath, ifaceMeta.nameSpan),
          resolvedScope: 'dependent',
          resolvedScopeProxied: false,
          effectiveAnnotated: true,
          effectiveQualifier: undefined,
          effectiveQualifiers: [],
          effectiveExplicitDefault: false,
          effectiveNonbindingKeys: [],
          effectiveMapKey: undefined,
          appliedStereotypes: [],
          effectivePrimary: false,
          effectiveAlternative: false,
          effectivePriority: 0,
          effectiveLazy: false,
          stereotypeInterceptors: [],
          boundClassInterceptors: [],
          supertypeExprs: [ifaceExpr],
          supertypeIds: [ifaceId],
          supertypeNames: [ifaceName],
          exposedTypeExprs: [ifaceExpr],
          exposedTypeIds: [ifaceId],
          exposedTypeNames: [ifaceName],
          forcedAlternative: false,
          isOpenSpecialization: false,
          substitutions: new Map(),
          specializationArgs: [],
          assistedFactorySource: {
            kind: 'interface',
            factoryName: ifaceName,
            filePath: file.filePath,
            exported: false,
            nameSpan: ifaceMeta.nameSpan,
            methods
          }
        });
      }
    }

    return records;
  }

  /**
   * Validates method-to-constructor `Assisted<T>` alignment and builds a synthesized factory {@link ResolvedBeanNode}.
   */
  public buildAssistedFactoryBeanNode(
    current: CandidateClassRecord,
    allClasses: ReadonlyMap<SymbolId, CandidateClassRecord>,
    workspaceTypeImportsMap: Map<string, Set<string>>,
    enqueueAssistedTarget: (target: CandidateClassRecord) => void
  ): ResolvedBeanNode {
    const src = current.assistedFactorySource as AssistedFactoryRecordSource;
    const resolvedMethods: ResolvedAssistedFactoryMethod[] = [];
    const dependencies: ResolvedConstructorDep[] = [];
    const linkedTargets = new Set<SymbolId>();

    for (const method of src.methods) {
      const resolved = this.resolveFactoryMethod(
        src,
        method,
        allClasses,
        workspaceTypeImportsMap,
        enqueueAssistedTarget
      );
      resolvedMethods.push(resolved);
      if (!linkedTargets.has(resolved.targetBeanId)) {
        linkedTargets.add(resolved.targetBeanId);
        const injectionPointMeta: InjectionPoint = {
          beanClassName: src.factoryName,
          memberName: method.methodName,
          memberKind: 'constructor',
          declaredType: formatReadableType({ kind: 'symbol', symbolId: resolved.targetBeanId, typeArgs: [] }),
          optional: false
        };
        dependencies.push({
          kind: 'bean',
          paramName: method.methodName,
          beanId: resolved.targetBeanId,
          decoratorChainIds: [],
          lazyProvider: false,
          asyncProvider: false,
          injectionPointMeta,
          location: toDiagnosticLocation(src.filePath, src.nameSpan)
        });
      }
    }

    return {
      id: current.id,
      baseSymbolId: current.baseId,
      className: src.factoryName,
      readableName: src.factoryName,
      specializationSuffix: src.kind === 'interface' ? 'AssistedFactory' : undefined,
      filePath: src.filePath,
      nameLocation: toDiagnosticLocation(src.filePath, src.nameSpan),
      exported: src.exported,
      scope: 'dependent',
      qualifier: undefined,
      qualifiers: [],
      primary: false,
      alternative: false,
      priority: 0,
      decorator: false,
      lazy: false,
      asyncOnly: false,
      needsAsyncResolver: false,
      usesInjectionPoint: false,
      needsDependentTracking: false,
      assistedFactory: {
        kind: src.kind,
        methods: resolvedMethods
      },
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
      interceptors: [],
      constructInterceptors: []
    };
  }

  private resolveFactoryMethod(
    src: AssistedFactoryRecordSource,
    method: ParsedAssistedFactoryMethod,
    allClasses: ReadonlyMap<SymbolId, CandidateClassRecord>,
    workspaceTypeImportsMap: Map<string, Set<string>>,
    enqueueAssistedTarget: (target: CandidateClassRecord) => void
  ): ResolvedAssistedFactoryMethod {
    if (method.returnType === undefined) {
      throw new CdiDeploymentError(
        'CONFIGURATION_ERROR',
        `@AssistedFactory '${src.factoryName}.${method.methodName}' must declare an explicit concrete return type.`,
        toDiagnosticLocation(src.filePath, src.nameSpan)
      );
    }
    const returnExpr = canonicalizeTypeExpr(method.returnType, src.filePath, this.resolver);
    const targetId = formatCanonicalKey(returnExpr);
    const targetRecord = allClasses.get(targetId);

    if (targetRecord === undefined || targetRecord.info.isAbstract) {
      throw new CdiDeploymentError(
        'CONFIGURATION_ERROR',
        `@AssistedFactory '${src.factoryName}.${method.methodName}' must return a concrete bean class (got '${formatReadableType(returnExpr)}').`,
        toDiagnosticLocation(src.filePath, src.nameSpan)
      );
    }

    const targetChain = this.heritage.buildHeritageChain(targetRecord.info, targetRecord.substitutions);
    const assistedEntries = this.heritage
      .collectEffectiveConstructorParams(targetChain)
      .filter(entry => entry.param.assisted === true);

    if (method.params.length !== assistedEntries.length) {
      throw new CdiDeploymentError(
        'CONFIGURATION_ERROR',
        `@AssistedFactory '${src.factoryName}.${method.methodName}' declares ${method.params.length} parameter(s), but '${targetRecord.info.name}' declares ${assistedEntries.length} Assisted<T> constructor parameter(s).`,
        toDiagnosticLocation(src.filePath, src.nameSpan)
      );
    }

    const params: Array<{ readonly paramName: string; readonly typeText: string }> = [];
    for (let i = 0; i < method.params.length; i++) {
      const factoryParam = method.params[i];
      const ctorEntry = assistedEntries[i];
      const factoryParamExpr = canonicalizeTypeExpr(factoryParam.target, src.filePath, this.resolver);
      const ctorTypeParamScope = new Set(ctorEntry.owner.typeParameters);
      const rawCtorExpr = canonicalizeTypeExpr(
        ctorEntry.param.target,
        ctorEntry.filePath,
        this.resolver,
        ctorTypeParamScope
      );
      const ctorParamExpr = substituteTypeExpr(rawCtorExpr, ctorEntry.substitutions);

      if (formatCanonicalKey(factoryParamExpr) !== formatCanonicalKey(ctorParamExpr)) {
        throw new CdiDeploymentError(
          'CONFIGURATION_ERROR',
          `@AssistedFactory '${src.factoryName}.${method.methodName}' parameter '${factoryParam.paramName}: ${formatReadableType(factoryParamExpr)}' does not match Assisted<${formatReadableType(ctorParamExpr)}> on '${targetRecord.info.name}'.`,
          toDiagnosticLocation(src.filePath, src.nameSpan)
        );
      }

      const tempImports = new Map<string, Set<string>>();
      const exported = collectWorkspaceTypeImports(factoryParamExpr, this.resolver, tempImports);
      if (exported) {
        this.heritage.mergeTypeImports(workspaceTypeImportsMap, tempImports);
      }
      params.push({
        paramName: factoryParam.paramName,
        typeText: exported ? formatReadableType(factoryParamExpr) : 'unknown'
      });
    }

    enqueueAssistedTarget(targetRecord);
    return {
      methodName: method.methodName,
      targetBeanId: targetRecord.id,
      params
    };
  }

  private createSyntheticInterfaceClassInfo(
    name: string,
    filePath: string,
    nameSpan: AstSourceSpan | undefined
  ): ParsedClassInfo {
    return {
      name,
      filePath,
      nameSpan,
      exported: false,
      isAbstract: false,
      typeParameters: [],
      annotated: true,
      explicitScope: 'dependent',
      primary: false,
      alternative: false,
      specializes: false,
      decorator: false,
      vetoed: false,
      lazy: false,
      priority: 0,
      hasExplicitPriority: false,
      containerRoots: [],
      supertypes: [],
      hasExplicitConstructor: false,
      constructorParams: [],
      memberInjections: [],
      initializerMethods: [],
      postConstructMethods: [],
      asyncPostConstructMethods: [],
      preDestroyMethods: [],
      observerMethods: [],
      producers: [],
      disposers: [],
      interceptableMethods: [],
      classInterceptors: [],
      methodInterceptors: [],
      customClassDecorators: []
    };
  }
}
