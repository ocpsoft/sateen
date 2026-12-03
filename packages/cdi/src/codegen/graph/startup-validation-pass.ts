/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError, type CdiDiagnosticLocation } from '../../errors';
import { hasDefaultQualifier } from '../../runtime/qualifier-utils';
import type { SymbolId } from '../models';
import type { GraphValidationPass } from './graph-contract-types';
import type { ResolvedBeanNode, ResolvedStartupTask } from './graph-node-types';

const STARTUP_PHASE_HANDLER_ID = '@sateen/cdi#StartupPhaseHandler';
const STARTUP_ERROR_HANDLER_ID = '@sateen/cdi#StartupErrorHandler';

/**
 * Internal compile-time span and bundle-opt-in metadata associated with a {@link ResolvedStartupTask}.
 */
export type StartupValidationMeta = {
  readonly eagerBundle: boolean;
  readonly location: CdiDiagnosticLocation;
};

const startupValidationMetaMap = new WeakMap<ResolvedStartupTask, StartupValidationMeta>();

/**
 * Associates compile-time validation metadata (`eagerBundle` and decorator `location`) with `task`.
 */
export function recordStartupValidationMeta(
  task: ResolvedStartupTask,
  meta: StartupValidationMeta
): ResolvedStartupTask {
  startupValidationMetaMap.set(task, meta);
  return task;
}

/**
 * Returns `true` when `bean` exposes `StartupPhaseHandler` paired with a string `@MapKey(phase)`.
 */
export function isStartupPhaseHandlerBean(bean: ResolvedBeanNode): boolean {
  return (
    !bean.decorator &&
    typeof bean.mapKey === 'string' &&
    bean.exposedTypeIds.some(id => id === STARTUP_PHASE_HANDLER_ID || id.startsWith(`${STARTUP_PHASE_HANDLER_ID}<`))
  );
}

/**
 * Returns `true` when `bean` exposes unqualified `StartupErrorHandler`.
 */
export function isStartupErrorHandlerBean(bean: ResolvedBeanNode): boolean {
  return (
    !bean.decorator &&
    bean.exposedTypeIds.includes(STARTUP_ERROR_HANDLER_ID) &&
    hasDefaultQualifier(bean.qualifiers, bean.explicitDefault)
  );
}

/**
 * Enforces compile-time `@Startup()` / `defineStartup()` scope, lazy-bundle, and custom `@MapKey` phase invariants.
 */
export class StartupValidationPass implements GraphValidationPass {
  public validate(beans: ReadonlyMap<SymbolId, ResolvedBeanNode>): void {
    const availablePhases = new Set<string>();
    for (const bean of beans.values()) {
      if (isStartupPhaseHandlerBean(bean)) {
        availablePhases.add(bean.mapKey as string);
      }
    }

    for (const bean of beans.values()) {
      const task = bean.startup;
      if (task === undefined) {
        continue;
      }
      const { eagerBundle, location } = startupValidationMetaMap.get(task) as StartupValidationMeta;
      if (bean.decorator) {
        throw new CdiDeploymentError(
          'INVALID_STARTUP_CONFIGURATION',
          `@Decorator class '${bean.readableName}' cannot be annotated with @Startup().`,
          location
        );
      }
      if (bean.assistedFactory !== undefined) {
        throw new CdiDeploymentError(
          'INVALID_STARTUP_CONFIGURATION',
          `@AssistedFactory '${bean.readableName}' cannot be annotated with @Startup().`,
          location
        );
      }
      if (bean.scope === 'dependent') {
        throw new CdiDeploymentError(
          'INVALID_STARTUP_CONFIGURATION',
          `Bean '${bean.readableName}' cannot combine @Startup() with @Dependent() scope. Add @Singleton() or a contextual scope.`,
          location
        );
      }
      if (
        task.phase.trim().length === 0 ||
        (task.delayMs !== undefined && task.delayMs < 0) ||
        (task.timeoutMs !== undefined && task.timeoutMs < 0)
      ) {
        throw new CdiDeploymentError(
          'INVALID_STARTUP_CONFIGURATION',
          `@Startup() on '${bean.readableName}' requires a non-empty phase name and non-negative delayMs/timeoutMs.`,
          location
        );
      }
      const isDeferred =
        task.phase !== 'blocking' || task.delayMs !== undefined || task.onEventChannelKey !== undefined;
      if (isDeferred && !(bean.lazy || eagerBundle)) {
        throw new CdiDeploymentError(
          'DEFERRED_STARTUP_REQUIRES_LAZY',
          `Deferred @Startup() bean '${bean.readableName}' (phase '${task.phase}') would remain in the eager initial bundle. Add @Lazy() to code-split it, or pass { eagerBundle: true } if intentional.`,
          location
        );
      }
      const isBuiltIn = task.phase === 'blocking' || task.phase === 'background' || task.phase === 'idle';
      if (!(isBuiltIn || availablePhases.has(task.phase))) {
        throw new CdiDeploymentError(
          'MISSING_BINDING',
          `No @MapKey('${task.phase}') StartupPhaseHandler registered for custom startup phase '${task.phase}' on '${bean.readableName}'. Bind a bean with @MapKey('${task.phase}') implementing StartupPhaseHandler.`,
          location
        );
      }
    }
  }
}
