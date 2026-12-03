/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import type { CdiDeploymentErrorCode } from '../../errors';
import type { CanonicalTypeExpr } from '../generic-types';
import { formatMissingInterfaceHint, type InterfaceHintCandidate } from '../graph/candidate-disambiguator';
import { collectAllBeanDependencyEdges } from '../graph/graph-validation-pipeline';
import { HeritageHierarchyResolver } from '../graph/heritage-hierarchy-resolver';
import type { ResolvedBeanNode, ValidatedBeanGraph } from '../graph-builder';
import type { ParsedClassInfo, ParsedSourceFile, SymbolId } from '../models';
import type { WorkspaceModuleResolver } from '../module-resolver';
import type { TestDeploymentTerminalMethod } from './test-deployment-chain-extractor';

/**
 * Downstream AST usage summary of a `TestDeployment` variable within its lexical block.
 */
export type TestDeploymentUsage = {
  readonly hasDeploymentVar: boolean;
  readonly escaped: boolean;
  readonly hasDynamicLookup: boolean;
  readonly queriedIds: ReadonlySet<SymbolId>;
  readonly queriedNames: ReadonlySet<string>;
};

/**
 * Inputs passed to {@link TestDeploymentUnusedBindingDetector.detectUnusedBindings}.
 */
export type DetectUnusedTestDeploymentBindingsOptions = {
  readonly terminalMethodName: TestDeploymentTerminalMethod;
  readonly warnUnusedBindings: boolean;
  readonly usage: TestDeploymentUsage;
  readonly targetSf: ts.SourceFile;
  readonly graph: ValidatedBeanGraph;
  readonly activeFiles: readonly ParsedSourceFile[];
  readonly resolver: WorkspaceModuleResolver;
  readonly classArgumentNodes: ReadonlyMap<SymbolId, readonly ts.Identifier[]>;
  readonly alternativeArgumentNodes: ReadonlyMap<SymbolId, readonly ts.Identifier[]>;
  readonly explicitRootSymbolIds: ReadonlySet<SymbolId>;
  readonly boundExternalKeyNodes: ReadonlyMap<string, readonly ts.Node[]>;
  readonly programmaticExternalNames: ReadonlySet<string>;
  readonly diagnosticCodes: Readonly<Record<CdiDeploymentErrorCode, number>>;
  readonly diagnostics: ts.Diagnostic[];
};

/**
 * Emits IDE-only `UNUSED_TEST_DEPLOYMENT_BINDING` (`96527`) warnings (`DiagnosticCategory.Warning` + `reportsUnnecessary: true`)
 * for unconsumed `.addAlternatives(...)`, `.addClasses(...)`, and `.bindExternal(...)` / `.bindExternals(...)` bindings.
 */
export class TestDeploymentUnusedBindingDetector {
  public constructor(private readonly tsModule: typeof ts) {}

  public detectUnusedBindings(options: DetectUnusedTestDeploymentBindingsOptions): void {
    if (!options.warnUnusedBindings) {
      return;
    }
    this.detectUnusedExternals(options);
    const { usage, graph, activeFiles, resolver } = options;
    if (usage.escaped || usage.hasDynamicLookup) {
      return;
    }

    const heritage = new HeritageHierarchyResolver(resolver);
    const classByBaseId = new Map<SymbolId, ParsedClassInfo>();
    const extendedSuperIds = new Set<SymbolId>();
    for (const file of activeFiles) {
      for (const cls of file.classes) {
        classByBaseId.set(`${file.filePath}#${cls.name}`, cls);
        if (cls.extendsType?.kind === 'ref') {
          extendedSuperIds.add(resolver.resolveSymbol(file.filePath, cls.extendsType.name));
        }
      }
    }

    const inboundBeanIds = this.collectInboundBeanIds(graph, usage.queriedIds, usage.queriedNames);
    const consumedContractIds = new Set<SymbolId>(usage.queriedIds);
    for (const bean of graph.beans.values()) {
      if (inboundBeanIds.has(bean.id) || this.isBeanQueried(bean, usage.queriedIds, usage.queriedNames)) {
        for (const expId of bean.exposedTypeIds) {
          if (expId !== bean.id) {
            consumedContractIds.add(expId);
          }
        }
      }
    }

    const isBeanActive = (bean: ResolvedBeanNode): boolean =>
      inboundBeanIds.has(bean.id) ||
      this.isBeanQueried(bean, usage.queriedIds, usage.queriedNames) ||
      bean.observers.length > 0 ||
      bean.exposedTypeIds.some(id => id !== bean.id && consumedContractIds.has(id));

    const hintFor = (symbolId: SymbolId): string =>
      this.computeMissingImplementsHint(symbolId, classByBaseId, consumedContractIds, resolver, heritage);

    for (const [symbolId, identNodes] of options.alternativeArgumentNodes.entries()) {
      const beans = [...graph.beans.values()].filter(b => b.baseSymbolId === symbolId && b.producer === undefined);
      if (!beans.some(isBeanActive)) {
        const hint = hintFor(symbolId);
        for (const identNode of identNodes) {
          this.pushWarning(
            identNode,
            `Alternative '${identNode.text}' is not consumed by any bean in this archive.${hint}`,
            options
          );
        }
      }
    }

    if (options.terminalMethodName !== 'boot' || !usage.hasDeploymentVar) {
      return;
    }

    for (const [symbolId, identNodes] of options.classArgumentNodes.entries()) {
      const clsInfo = classByBaseId.get(symbolId);
      const exemptClass =
        clsInfo !== undefined &&
        (clsInfo.isAbstract ||
          clsInfo.containerRoots.length > 0 ||
          clsInfo.specializes ||
          clsInfo.startup !== undefined);
      if (options.explicitRootSymbolIds.has(symbolId) || extendedSuperIds.has(symbolId) || exemptClass) {
        continue;
      }
      const beans = [...graph.beans.values()].filter(b => b.baseSymbolId === symbolId && b.producer === undefined);
      const used = beans.some(
        b =>
          isBeanActive(b) || b.startup !== undefined || (b.scope === 'singleton' && b.postConstructMethods.length > 0)
      );
      if (!used) {
        const hint = hintFor(symbolId);
        for (const identNode of identNodes) {
          this.pushWarning(
            identNode,
            `Binding '${identNode.text}' in .addClasses(...) is never resolved or consumed in this TestDeployment.${hint}`,
            options
          );
        }
      }
    }
  }

  private detectUnusedExternals(options: DetectUnusedTestDeploymentBindingsOptions): void {
    const validSlots = new Set<string>();
    for (const slot of [...options.graph.externals, ...[...options.graph.scopedExternals.values()].flat()]) {
      if (!options.programmaticExternalNames.has(slot.propertyName)) {
        validSlots.add(slot.propertyName);
      }
    }
    for (const bean of options.graph.beans.values()) {
      for (const dep of collectAllBeanDependencyEdges(bean)) {
        if (dep.kind === 'external') {
          validSlots.add(dep.externalProperty);
        }
      }
    }
    for (const [key, nodes] of options.boundExternalKeyNodes.entries()) {
      if (!validSlots.has(key)) {
        for (const node of nodes) {
          this.pushWarning(
            node,
            `External binding '${key}' is not declared or consumed by any bean in this TestDeployment.`,
            options
          );
        }
      }
    }
  }

  private collectInboundBeanIds(
    graph: ValidatedBeanGraph,
    queriedIds: ReadonlySet<SymbolId>,
    queriedNames: ReadonlySet<string>
  ): Set<SymbolId> {
    const inbound = new Set<SymbolId>();
    const addTarget = (beanId: SymbolId, decorators: readonly SymbolId[]): void => {
      inbound.add(beanId);
      for (const decId of decorators) {
        inbound.add(decId);
      }
    };
    for (const bean of graph.beans.values()) {
      for (const method of bean.assistedFactory?.methods ?? []) {
        inbound.add(method.targetBeanId);
      }
      for (const binding of [...bean.interceptors, ...bean.constructInterceptors]) {
        inbound.add(binding.interceptorBeanId);
      }
      for (const dep of collectAllBeanDependencyEdges(bean)) {
        if (dep.kind === 'bean') {
          addTarget(dep.beanId, dep.decoratorChainIds);
        } else if (dep.kind === 'collection') {
          for (const item of dep.itemBeans) {
            addTarget(item.beanId, item.decoratorChainIds);
          }
        } else if (dep.kind === 'map') {
          for (const entry of dep.entries) {
            addTarget(entry.beanId, entry.decoratorChainIds);
          }
        } else if (dep.kind === 'instance') {
          for (const cand of dep.candidates) {
            addTarget(cand.beanId, cand.decoratorChainIds);
          }
        }
      }
    }
    for (const bean of graph.beans.values()) {
      if (bean.producer !== undefined && (inbound.has(bean.id) || this.isBeanQueried(bean, queriedIds, queriedNames))) {
        inbound.add(bean.producer.hostBeanId);
      }
    }
    return inbound;
  }

  private isBeanQueried(bean: ResolvedBeanNode, ids: ReadonlySet<SymbolId>, names: ReadonlySet<string>): boolean {
    return bean.exposedTypeIds.some(id => ids.has(id)) || bean.exposedTypeNames.some(name => names.has(name));
  }

  private computeMissingImplementsHint(
    symbolId: SymbolId,
    classByBaseId: ReadonlyMap<SymbolId, ParsedClassInfo>,
    consumedContractIds: ReadonlySet<SymbolId>,
    resolver: WorkspaceModuleResolver,
    heritage: HeritageHierarchyResolver
  ): string {
    const candidate: InterfaceHintCandidate = {
      info: classByBaseId.get(symbolId) as ParsedClassInfo,
      exposedTypeIds: [symbolId]
    };
    for (const contractId of consumedContractIds) {
      const [, ifaceName] = heritage.splitSymbolId(contractId);
      const expr: CanonicalTypeExpr = { kind: 'symbol', symbolId: contractId, typeArgs: [] };
      const rawHint = formatMissingInterfaceHint(resolver, heritage, expr, contractId, ifaceName, [candidate]);
      if (rawHint.length > 0) {
        return rawHint.replace('— did it forget', '— Did you forget');
      }
    }
    return '';
  }

  private pushWarning(anchorNode: ts.Node, message: string, options: DetectUnusedTestDeploymentBindingsOptions): void {
    const start = anchorNode.getStart(options.targetSf);
    options.diagnostics.push({
      file: options.targetSf,
      start,
      length: anchorNode.getEnd() - start,
      category: this.tsModule.DiagnosticCategory.Warning,
      reportsUnnecessary: true,
      code: options.diagnosticCodes.UNUSED_TEST_DEPLOYMENT_BINDING,
      messageText: `[UNUSED_TEST_DEPLOYMENT_BINDING] ${message}`,
      source: '@sateen'
    });
  }
}
