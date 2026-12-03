/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ExposedContractSpecialization,
  ExposedInterfaceBinding,
  ResolvedObserverBinding,
  ValidatedBeanGraph
} from '../graph-builder';
import type { SymbolId } from '../models';
import type { EmittedContainerSurface } from './container-surface-emitter';
import type { DependencyExpressionRenderer } from './dependency-expression-renderer';
import type { BeanSymbolNames, EmitterNamingHelpers } from './symbol-and-import-planner';

/**
 * Options passed to {@link InterfaceAndObserverEmitter.emitInterfaceResolvers}.
 */
export type EmitInterfaceResolversOptions = {
  readonly prefix: string;
  readonly beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>;
  readonly emitOverrides: boolean;
  readonly targetBeanIds?: ReadonlySet<SymbolId>;
  readonly pureAnnotation?: boolean;
};

/**
 * Emits synchronous and asynchronous `resolve<Interface>` functions and conditional `register<Prefix>Observers` functions.
 */
export class InterfaceAndObserverEmitter {
  public constructor(
    private readonly naming: EmitterNamingHelpers,
    private readonly exprRenderer: DependencyExpressionRenderer
  ) {}

  /**
   * Returns `true` when at least one non-lazy bean in `orderedBeans` declares an `@Observes` or `@ObservesAsync` listener.
   */
  public hasSurfaceObservers(orderedBeans: readonly BeanSymbolNames[]): boolean {
    return this.collectObserverEntries(orderedBeans).length > 0;
  }

  /**
   * Emits synchronous and asynchronous `resolve<Interface>` functions for all unambiguously bound exported interfaces and decorated specializations.
   */
  public emitInterfaceResolvers(
    lines: string[],
    graph: ValidatedBeanGraph,
    options: EmitInterfaceResolversOptions
  ): void {
    const { prefix, beanMetaMap, emitOverrides, targetBeanIds, pureAnnotation } = options;
    const isPure = pureAnnotation === true;
    const sliceNamesByInterface = new Map<string, string[]>();
    for (const slice of graph.slices) {
      for (const exposed of slice.exposedInterfaces) {
        const existing = sliceNamesByInterface.get(exposed.interfaceName);
        if (existing !== undefined) {
          existing.push(slice.name);
        } else {
          sliceNamesByInterface.set(exposed.interfaceName, [slice.name]);
        }
      }
    }
    for (const exposed of graph.exposedInterfaces) {
      if (targetBeanIds !== undefined && !targetBeanIds.has(exposed.targetBeanId)) {
        continue;
      }
      const sliceNames = sliceNamesByInterface.get(exposed.interfaceName) ?? [];
      if (exposed.asyncOnly) {
        this.emitAsyncInterfaceResolverFunction(lines, prefix, exposed, beanMetaMap, sliceNames, emitOverrides, isPure);
      } else {
        this.emitInterfaceResolverFunction(lines, prefix, exposed, beanMetaMap, sliceNames, emitOverrides, isPure);
      }
      lines.push('');
    }
    for (const spec of graph.exposedSpecializations as readonly ExposedContractSpecialization[]) {
      if (
        spec.resolverIdentifier !== undefined &&
        (targetBeanIds === undefined || targetBeanIds.has(spec.targetBeanId))
      ) {
        const sliceNames = graph.slices.filter(s => s.beanIds.includes(spec.targetBeanId)).map(s => s.name);
        const syntheticExposed: ExposedInterfaceBinding = {
          interfaceSymbolId: spec.contractSymbolId,
          interfaceName: spec.contractName,
          filePath: '',
          targetBeanId: spec.targetBeanId,
          decoratorChainIds: spec.decoratorChainIds,
          asyncOnly: spec.asyncOnly
        };
        if (spec.asyncOnly) {
          this.emitAsyncInterfaceResolverFunction(
            lines,
            prefix,
            syntheticExposed,
            beanMetaMap,
            sliceNames,
            emitOverrides,
            isPure,
            spec.resolverIdentifier
          );
        } else {
          this.emitInterfaceResolverFunction(
            lines,
            prefix,
            syntheticExposed,
            beanMetaMap,
            sliceNames,
            emitOverrides,
            isPure,
            spec.resolverIdentifier
          );
        }
        lines.push('');
      }
    }
  }

  /**
   * Emits `register<Prefix>Observers(scope)` when `surface.hasObservers` is `true`, omitting it completely when `0` observers exist.
   */
  public emitObserversRegistrationFn(
    lines: string[],
    surface: EmittedContainerSurface,
    beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>
  ): void {
    const observerEntries = this.collectObserverEntries(surface.orderedBeans);
    if (observerEntries.length === 0) {
      return;
    }
    lines.push(`export function register${surface.prefix}Observers(scope: ${surface.prefix}Scope): void {`);
    const rootScopeExpr =
      surface.prefix === surface.rootPrefix ? 'scope' : `(scope as unknown as ${surface.rootPrefix}Scope)`;
    for (const entry of observerEntries) {
      this.emitObserverRegistration(lines, surface.rootPrefix, rootScopeExpr, entry.beanMeta, entry.obs, beanMetaMap);
    }
    lines.push('}');
    lines.push('');
  }

  private emitInterfaceResolverFunction(
    lines: string[],
    prefix: string,
    exposed: ExposedInterfaceBinding,
    beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>,
    sliceNames: readonly string[],
    emitOverrides: boolean,
    pureAnnotation: boolean,
    identOverride?: string
  ): void {
    const targetMeta = beanMetaMap.get(exposed.targetBeanId) as BeanSymbolNames;
    const ident = identOverride ?? this.naming.toIdentifierPart(exposed.interfaceName);
    const propKey = this.naming.toCamelCase(ident);
    const resolverName = `resolve${ident}`;
    const fnDecl = pureAnnotation ? 'export /* @__NO_SIDE_EFFECTS__ */ function' : 'export function';
    const scopeParam = this.naming.bindResolverScopeParam(prefix, sliceNames);
    if (identOverride === undefined) {
      lines.push(`/** @see {@link ${exposed.interfaceName}} */`);
    }
    if (exposed.decoratorChainIds.length > 0 && targetMeta.bean.scope !== 'dependent') {
      const ifaceToken = `TOKEN_IFACE_${this.naming.toScreamingSnake(ident)}`;
      lines.push(`${fnDecl} ${resolverName}(${scopeParam.paramDecl}): ${exposed.interfaceName} {`);
      this.naming.emitScopeNarrowing(lines, scopeParam.narrowingLine);
      lines.push(`  return scope.getOrCreate(${ifaceToken}, currentScope => {`);
      if (emitOverrides && identOverride === undefined) {
        lines.push(`    if (currentScope.overrides?.${propKey} !== undefined) {`);
        lines.push(`      return currentScope.overrides.${propKey};`);
        lines.push('    }');
      }
      const expr = this.exprRenderer.wrapWithDecorators(
        `${targetMeta.resolverFnName}(currentScope)`,
        exposed.decoratorChainIds,
        'currentScope',
        beanMetaMap
      );
      lines.push(`    return ${expr};`);
      lines.push(`  }, '${targetMeta.bean.scope}');`);
      lines.push('}');
      return;
    }
    lines.push(`${fnDecl} ${resolverName}(${scopeParam.paramDecl}): ${exposed.interfaceName} {`);
    this.naming.emitScopeNarrowing(lines, scopeParam.narrowingLine);
    if (emitOverrides && identOverride === undefined) {
      lines.push(`  if (scope.overrides?.${propKey} !== undefined) {`);
      lines.push(`    return scope.overrides.${propKey};`);
      lines.push('  }');
    }
    const expr = this.exprRenderer.wrapWithDecorators(
      `${targetMeta.resolverFnName}(scope)`,
      exposed.decoratorChainIds,
      'scope',
      beanMetaMap
    );
    lines.push(`  return ${expr};`);
    lines.push('}');
  }

  private emitAsyncInterfaceResolverFunction(
    lines: string[],
    prefix: string,
    exposed: ExposedInterfaceBinding,
    beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>,
    sliceNames: readonly string[],
    emitOverrides: boolean,
    pureAnnotation: boolean,
    identOverride?: string
  ): void {
    const targetMeta = beanMetaMap.get(exposed.targetBeanId) as BeanSymbolNames;
    const ident = identOverride ?? this.naming.toIdentifierPart(exposed.interfaceName);
    const propKey = this.naming.toCamelCase(ident);
    const resolverName = `resolve${ident}Async`;
    const asyncFnDecl = pureAnnotation ? 'export /* @__NO_SIDE_EFFECTS__ */ async function' : 'export async function';
    const scopeParam = this.naming.bindResolverScopeParam(prefix, sliceNames);
    if (identOverride === undefined) {
      lines.push(`/** @see {@link ${exposed.interfaceName}} */`);
    }
    if (exposed.decoratorChainIds.length > 0 && targetMeta.bean.scope !== 'dependent') {
      const ifaceToken = `TOKEN_IFACE_${this.naming.toScreamingSnake(ident)}`;
      lines.push(`${asyncFnDecl} ${resolverName}(${scopeParam.paramDecl}): Promise<${exposed.interfaceName}> {`);
      this.naming.emitScopeNarrowing(lines, scopeParam.narrowingLine);
      lines.push(`  return scope.getOrCreateAsync(${ifaceToken}, async currentScope => {`);
      if (emitOverrides && identOverride === undefined) {
        lines.push(`    if (currentScope.overrides?.${propKey} !== undefined) {`);
        lines.push(`      return currentScope.overrides.${propKey};`);
        lines.push('    }');
      }
      const expr = this.exprRenderer.wrapWithDecorators(
        `await ${targetMeta.asyncResolverFnName}(currentScope)`,
        exposed.decoratorChainIds,
        'currentScope',
        beanMetaMap
      );
      lines.push(`    return ${expr};`);
      lines.push(`  }, '${targetMeta.bean.scope}');`);
      lines.push('}');
      return;
    }
    lines.push(`${asyncFnDecl} ${resolverName}(${scopeParam.paramDecl}): Promise<${exposed.interfaceName}> {`);
    this.naming.emitScopeNarrowing(lines, scopeParam.narrowingLine);
    if (emitOverrides && identOverride === undefined) {
      lines.push(`  if (scope.overrides?.${propKey} !== undefined) {`);
      lines.push(`    return scope.overrides.${propKey};`);
      lines.push('  }');
    }
    const expr = this.exprRenderer.wrapWithDecorators(
      `await ${targetMeta.asyncResolverFnName}(scope)`,
      exposed.decoratorChainIds,
      'scope',
      beanMetaMap
    );
    lines.push(`  return ${expr};`);
    lines.push('}');
  }

  private emitObserverRegistration(
    lines: string[],
    rootPrefix: string,
    rootScopeExpr: string,
    beanMeta: BeanSymbolNames,
    obs: ResolvedObserverBinding,
    beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>
  ): void {
    const optionsArg = obs.asyncOnly ? ', { asyncOnly: true }' : '';
    const needsDynamicScope =
      obs.reception === 'IF_EXISTS' || obs.extraDependencies.length > 0 || beanMeta.bean.scope !== 'singleton';

    if (!needsDynamicScope) {
      lines.push(
        `  scope.registerObserver(${this.naming.quoteString(obs.channelKey)}, event => ${beanMeta.resolverFnName}(${rootScopeExpr}).${obs.methodName}(event as never), ${obs.priority}${optionsArg});`
      );
      return;
    }

    const extraArgs = obs.extraDependencies.map(dep =>
      this.exprRenderer.renderDependencyExpr(dep, 'activeScope', beanMetaMap, rootPrefix)
    );
    const allCallArgs = ['event as never', ...extraArgs].join(', ');
    const cbSig = obs.extraDependencies.some(d => d.kind === 'eventMetadata')
      ? '(event, firingScope, eventMetadata)'
      : '(event, firingScope)';
    lines.push(`  scope.registerObserver(${this.naming.quoteString(obs.channelKey)}, ${cbSig} => {`);
    lines.push(`    const activeScope = firingScope as unknown as ${rootPrefix}Scope;`);
    if (obs.reception === 'IF_EXISTS') {
      lines.push(`    if (!activeScope.hasInstance(${beanMeta.tokenConst}, '${beanMeta.bean.scope}')) {`);
      lines.push('      return;');
      lines.push('    }');
    }
    lines.push(`    return ${beanMeta.resolverFnName}(activeScope).${obs.methodName}(${allCallArgs});`);
    lines.push(`  }, ${obs.priority}${optionsArg});`);
  }

  private collectObserverEntries(
    orderedBeans: readonly BeanSymbolNames[]
  ): readonly { readonly obs: ResolvedObserverBinding; readonly beanMeta: BeanSymbolNames }[] {
    const result: Array<{
      readonly obs: ResolvedObserverBinding;
      readonly beanMeta: BeanSymbolNames;
    }> = [];
    for (const meta of orderedBeans) {
      if (meta.bean.asyncOnly) {
        continue;
      }
      for (const obs of meta.bean.observers) {
        result.push({
          obs,
          beanMeta: meta
        });
      }
    }
    return result;
  }
}
