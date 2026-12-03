/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ResolvedBeanNode, ResolvedStartupTask, SymbolId } from '@sateen/cdi/codegen';
import { quoteLiteral } from './angular-child-scope-emitter';
import type {
  ScannedAngularStartupConfig,
  ScannedAngularStartupErrorHandler,
  ScannedAngularStartupPhaseHandler,
  ScannedAngularStartupTask
} from './angular-scanner-models';

/**
 * Minimal bean resolver metadata required when scanning `@Startup()` tasks on a surface.
 */
export type AssignedStartupBeanMeta = {
  readonly bean: ResolvedBeanNode;
  readonly resolverFnName: string;
  readonly asyncResolverFnName: string;
};

/**
 * Inputs accepted by {@link scanAngularSurfaceStartup}.
 */
export type ScanAngularStartupOptions = {
  readonly tasks: readonly ResolvedStartupTask[];
  readonly phaseHandlers?: ReadonlyMap<string, SymbolId>;
  readonly errorHandlerBeanId?: SymbolId;
  readonly beanMetaMap: ReadonlyMap<SymbolId, AssignedStartupBeanMeta>;
};

function selectStartupResolverFn(meta: AssignedStartupBeanMeta, asyncOnly: boolean): string {
  return asyncOnly ? meta.asyncResolverFnName : meta.resolverFnName;
}

/**
 * Classifies `@Startup()` tasks, custom `@MapKey` phase handlers, and error handlers for a root or slice Angular surface.
 *
 * @param options - Surface startup graph descriptors and assigned bean resolver metadata.
 */
export function scanAngularSurfaceStartup(options: ScanAngularStartupOptions): {
  readonly startupBeanIds: ReadonlySet<SymbolId>;
  readonly startup?: ScannedAngularStartupConfig;
} {
  const startupBeanIds = new Set<SymbolId>();
  if (options.tasks.length === 0) {
    return { startupBeanIds };
  }

  const tasks: ScannedAngularStartupTask[] = [];
  for (const task of options.tasks) {
    startupBeanIds.add(task.beanId);
    const meta = options.beanMetaMap.get(task.beanId) as AssignedStartupBeanMeta;
    tasks.push({
      beanName: task.beanName,
      scopeName: task.scope,
      phase: task.phase,
      priority: task.priority,
      lazy: task.lazy,
      asyncOnly: task.asyncOnly,
      resolverFnName: selectStartupResolverFn(meta, task.asyncOnly),
      delayMs: task.delayMs,
      timeoutMs: task.timeoutMs,
      onEventChannelKey: task.onEventChannelKey,
      optionsLiteralJson: task.optionsLiteralJson
    });
  }

  const phaseHandlers: ScannedAngularStartupPhaseHandler[] = [];
  for (const [phase, handlerBeanId] of options.phaseHandlers ?? []) {
    startupBeanIds.add(handlerBeanId);
    const handlerMeta = options.beanMetaMap.get(handlerBeanId) as AssignedStartupBeanMeta;
    phaseHandlers.push({
      phase,
      resolverFnName: selectStartupResolverFn(handlerMeta, handlerMeta.bean.asyncOnly)
    });
  }

  let errorHandler: ScannedAngularStartupErrorHandler | undefined;
  if (options.errorHandlerBeanId !== undefined) {
    startupBeanIds.add(options.errorHandlerBeanId);
    const errMeta = options.beanMetaMap.get(options.errorHandlerBeanId) as AssignedStartupBeanMeta;
    errorHandler = {
      resolverFnName: selectStartupResolverFn(errMeta, errMeta.bean.asyncOnly)
    };
  }

  return {
    startupBeanIds,
    startup: {
      tasks,
      phaseHandlers,
      errorHandler
    }
  };
}

/**
 * Appends the `registerStartup` coordinator property inside an emitted `provide<Prefix>Cdi` call.
 *
 * @param lines - Output source line buffer.
 * @param startup - Classified startup configuration for the surface.
 * @param rootPrefix - Root container PascalCase prefix (`'App'`).
 */
export function emitRegisterStartupProperty(
  lines: string[],
  startup: ScannedAngularStartupConfig,
  rootPrefix: string
): void {
  lines.push('    registerStartup: (scope, startupOptions) =>');
  lines.push('      createStartupCoordinator({');
  lines.push('        tasks: [');
  for (const task of startup.tasks) {
    lines.push('          {');
    lines.push(`            beanName: ${quoteLiteral(task.beanName)},`);
    lines.push(`            scopeName: ${quoteLiteral(task.scopeName)},`);
    lines.push(`            phase: ${quoteLiteral(task.phase)},`);
    lines.push(`            priority: ${task.priority},`);
    lines.push(`            lazy: ${task.lazy},`);
    if (task.delayMs !== undefined) {
      lines.push(`            delayMs: ${task.delayMs},`);
    }
    if (task.timeoutMs !== undefined) {
      lines.push(`            timeoutMs: ${task.timeoutMs},`);
    }
    if (task.onEventChannelKey !== undefined) {
      lines.push(`            onEventChannelKey: ${quoteLiteral(task.onEventChannelKey)},`);
    }
    if (task.optionsLiteralJson !== undefined) {
      lines.push(
        `            options: JSON.parse(${quoteLiteral(task.optionsLiteralJson)}) as Readonly<Record<string, unknown>>,`
      );
    }
    if (task.asyncOnly) {
      lines.push(`            activate: s => ${task.resolverFnName}(s as unknown as ${rootPrefix}Scope)`);
    } else {
      lines.push('            activate: async s => {');
      lines.push(`              const instance = ${task.resolverFnName}(s as unknown as ${rootPrefix}Scope);`);
      lines.push('              s.flushSyncInits();');
      lines.push('              await s.init();');
      lines.push('              return instance;');
      lines.push('            }');
    }
    lines.push('          },');
  }
  lines.push('        ],');
  if (startup.phaseHandlers.length > 0) {
    lines.push('        phaseHandlers: {');
    for (const handler of startup.phaseHandlers) {
      lines.push(
        `          ${quoteLiteral(handler.phase)}: s => ${handler.resolverFnName}(s as unknown as ${rootPrefix}Scope),`
      );
    }
    lines.push('        },');
  }
  if (startup.errorHandler !== undefined) {
    lines.push(
      `        resolveErrorHandler: s => ${startup.errorHandler.resolverFnName}(s as unknown as ${rootPrefix}Scope),`
    );
  }
  lines.push('      }).attachToScope(scope, startupOptions),');
}
