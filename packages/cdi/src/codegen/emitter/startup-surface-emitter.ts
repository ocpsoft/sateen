/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { StartupOptionValue } from '../../types';
import type { ResolvedStartupTask } from '../graph-builder';
import type { SymbolId } from '../models';
import type { EmittedContainerSurface } from './container-surface-emitter';
import type { BeanSymbolNames, EmitterNamingHelpers } from './symbol-and-import-planner';

const IDENTIFIER_COLLATOR = new Intl.Collator();
const IDENTIFIER_KEY_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * Emits tree-shakable `register<Prefix>Startup` orchestration functions when `@Startup()` / `defineStartup()` tasks are active.
 */
export class StartupSurfaceEmitter {
  public constructor(private readonly naming: EmitterNamingHelpers) {}

  /**
   * Returns `true` when at least one startup task requires `DefaultContainerScope` (`onEvent` trigger or child scope).
   */
  public requiresFullContainerScope(tasks: readonly ResolvedStartupTask[] | undefined): boolean {
    return tasks?.some(task => task.onEventChannelKey !== undefined || task.scope !== 'singleton') === true;
  }

  /**
   * Emits `register<Prefix>Startup(scope, mode?)` when `surface.startupTasks` is non-empty, omitting all output when empty.
   */
  public emitStartupRegistrationFn(
    lines: string[],
    surface: EmittedContainerSurface,
    beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>
  ): void {
    if (surface.startupTasks.length === 0) {
      return;
    }
    const { prefix, rootPrefix, startupTasks, startupPhaseHandlers, startupErrorHandlerBeanId } = surface;
    const scopeCastExpr = `currentScope as unknown as ${rootPrefix}Scope`;

    lines.push(
      `export /* @__NO_SIDE_EFFECTS__ */ function register${prefix}Startup(scope: ${prefix}Scope, mode?: StartupExecutionMode): Promise<void> {`
    );
    lines.push('  const coordinator = createStartupCoordinator({');
    lines.push('    tasks: [');

    for (let idx = 0; idx < startupTasks.length; idx++) {
      const task = startupTasks[idx];
      const beanMeta = beanMetaMap.get(task.beanId) as BeanSymbolNames;
      const resolverFn = beanMeta.bean.asyncOnly ? beanMeta.asyncResolverFnName : beanMeta.resolverFnName;
      lines.push('      {');
      lines.push(`        beanName: ${this.naming.quoteString(task.beanName)},`);
      lines.push(`        scopeName: ${this.naming.quoteString(task.scope)},`);
      lines.push(`        phase: ${this.naming.quoteString(task.phase)},`);
      lines.push(`        priority: ${task.priority},`);
      lines.push(`        lazy: ${String(task.lazy)},`);
      if (task.delayMs !== undefined) {
        lines.push(`        delayMs: ${task.delayMs},`);
      }
      if (task.timeoutMs !== undefined) {
        lines.push(`        timeoutMs: ${task.timeoutMs},`);
      }
      if (task.onEventChannelKey !== undefined) {
        lines.push(`        onEventChannelKey: ${this.naming.quoteString(task.onEventChannelKey)},`);
      }
      if (task.optionsLiteralJson !== undefined) {
        const parsedOpts = JSON.parse(task.optionsLiteralJson) as StartupOptionValue;
        lines.push(`        options: ${this.renderOptionValue(parsedOpts)},`);
      }
      lines.push(`        activate: currentScope => ${resolverFn}(${scopeCastExpr})`);
      lines.push(idx < startupTasks.length - 1 ? '      },' : '      }');
    }

    const hasPhaseHandlers = startupPhaseHandlers !== undefined && startupPhaseHandlers.size > 0;
    const hasErrorHandler = startupErrorHandlerBeanId !== undefined;
    lines.push(hasPhaseHandlers || hasErrorHandler ? '    ],' : '    ]');

    if (hasPhaseHandlers) {
      const sortedEntries = [...startupPhaseHandlers.entries()].sort((a, b) => IDENTIFIER_COLLATOR.compare(a[0], b[0]));
      lines.push('    phaseHandlers: {');
      for (let idx = 0; idx < sortedEntries.length; idx++) {
        const [phaseName, handlerBeanId] = sortedEntries[idx];
        const handlerMeta = beanMetaMap.get(handlerBeanId) as BeanSymbolNames;
        const handlerFn = handlerMeta.bean.asyncOnly ? handlerMeta.asyncResolverFnName : handlerMeta.resolverFnName;
        const propKey = this.formatPropertyKey(phaseName);
        const comma = idx < sortedEntries.length - 1 ? ',' : '';
        lines.push(`      ${propKey}: currentScope => ${handlerFn}(${scopeCastExpr})${comma}`);
      }
      lines.push(hasErrorHandler ? '    },' : '    }');
    }

    if (hasErrorHandler) {
      const errMeta = beanMetaMap.get(startupErrorHandlerBeanId) as BeanSymbolNames;
      const errFn = errMeta.bean.asyncOnly ? errMeta.asyncResolverFnName : errMeta.resolverFnName;
      lines.push(`    resolveErrorHandler: currentScope => ${errFn}(${scopeCastExpr})`);
    }

    lines.push('  });');
    lines.push('  return coordinator.attachToScope(scope, mode !== undefined ? { mode } : undefined);');
    lines.push('}');
    lines.push('');
  }

  private formatPropertyKey(key: string): string {
    return IDENTIFIER_KEY_PATTERN.test(key) ? key : this.naming.quoteString(key);
  }

  private renderOptionValue(value: StartupOptionValue): string {
    if (value === null || typeof value === 'number' || typeof value === 'boolean') {
      return String(value);
    }
    if (typeof value === 'string') {
      return this.naming.quoteString(value);
    }
    if (Array.isArray(value)) {
      return `[${value.map(item => this.renderOptionValue(item)).join(', ')}]`;
    }
    const entries = Object.entries(value as Readonly<Record<string, StartupOptionValue>>);
    if (entries.length === 0) {
      return '{}';
    }
    const renderedProps = entries.map(([k, v]) => `${this.formatPropertyKey(k)}: ${this.renderOptionValue(v)}`);
    return `{ ${renderedProps.join(', ')} }`;
  }
}
