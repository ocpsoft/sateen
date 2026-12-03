/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ResolvedBeanNode, ValidatedBeanGraph } from '@sateen/cdi/codegen';
import type { CdiLlmSolidSignals } from '../models';
import { formatRootRelativePosixPath } from '../security/path-guard';

const DEFAULT_SRP_DEPENDENCY_THRESHOLD = 6;

/**
 * Computes static SOLID and lifecycle architecture signals (`srpHighFanOutBeans`, `dipConcreteInjectionEdges`,
 * and `dependentRetentionRisks`) from a `ValidatedBeanGraph`.
 */
export class SolidSignalAnalyzer {
  /**
   * Analyzes `graph` for high-fan-out SRP split candidates, concrete-over-interface DIP opportunities,
   * and stateful `@Dependent` retention on `@Singleton` beans.
   */
  public analyze(graph: ValidatedBeanGraph, rootDir: string, srpThreshold?: number): CdiLlmSolidSignals {
    const effectiveThreshold = srpThreshold ?? DEFAULT_SRP_DEPENDENCY_THRESHOLD;
    const exposedInterfaceNames = new Set<string>(graph.exposedInterfaces.map(exp => exp.interfaceName));

    const srpHighFanOutBeans: {
      readonly bean: string;
      readonly source: string;
      readonly dependencyCount: number;
    }[] = [];
    const dipConcreteInjectionEdges: {
      readonly consumer: string;
      readonly slot: string;
      readonly concreteTarget: string;
      readonly availableInterfaces: readonly string[];
    }[] = [];
    const dependentRetentionRisks: {
      readonly singletonConsumer: string;
      readonly slot: string;
      readonly dependentBean: string;
    }[] = [];

    for (const id of graph.topologicalOrder) {
      const bean = graph.beans.get(id) as ResolvedBeanNode;
      if (bean.decorator) {
        continue;
      }

      const directEdges = [
        ...bean.dependencies.map(dep => ({ slot: dep.paramName, dep })),
        ...bean.memberDependencies.map(member => ({ slot: member.memberName, dep: member.dependency }))
      ];

      if (directEdges.length >= effectiveThreshold) {
        srpHighFanOutBeans.push({
          bean: bean.readableName,
          source: formatRootRelativePosixPath(rootDir, bean.filePath),
          dependencyCount: directEdges.length
        });
      }

      for (const { slot, dep } of directEdges) {
        if (dep.kind !== 'bean') {
          continue;
        }
        const targetBean = graph.beans.get(dep.beanId) as ResolvedBeanNode;
        const declared = dep.injectionPointMeta.declaredType;
        if (declared === targetBean.className || declared === targetBean.readableName) {
          const availableInterfaces = targetBean.exposedTypeNames.filter(typeName =>
            exposedInterfaceNames.has(typeName)
          );
          if (availableInterfaces.length > 0) {
            dipConcreteInjectionEdges.push({
              consumer: bean.readableName,
              slot,
              concreteTarget: targetBean.readableName,
              availableInterfaces
            });
          }
        }

        if (
          bean.scope === 'singleton' &&
          !(dep.lazyProvider || dep.asyncProvider) &&
          targetBean.scope === 'dependent' &&
          targetBean.needsDependentTracking
        ) {
          dependentRetentionRisks.push({
            singletonConsumer: bean.readableName,
            slot,
            dependentBean: targetBean.readableName
          });
        }
      }
    }

    srpHighFanOutBeans.sort((left, right) => right.dependencyCount - left.dependencyCount);

    return {
      srpHighFanOutBeans,
      dipConcreteInjectionEdges,
      dependentRetentionRisks
    };
  }
}
