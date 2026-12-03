/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolveStoredQualifiers } from '../../runtime/qualifier-utils';
import type { InjectionPoint } from '../../types';
import type { ResolvedConstructorDep } from '../graph-builder';
import type { SymbolId } from '../models';
import type { BeanSymbolNames, EmitterNamingHelpers } from './symbol-and-import-planner';

/**
 * Renders TypeScript expressions for constructor, member, observer, and disposer dependencies, `InjectionPoint` literals, and `@Decorator` chains.
 */
export class DependencyExpressionRenderer {
  public constructor(private readonly naming: EmitterNamingHelpers) {}

  /**
   * Renders an inline object literal representing an {@link InjectionPoint}.
   */
  public renderInjectionPointLiteral(ip: InjectionPoint): string {
    const parts = [
      `beanClassName: ${this.naming.quoteString(ip.beanClassName)}`,
      `memberName: ${this.naming.quoteString(ip.memberName)}`,
      `memberKind: '${ip.memberKind}'`,
      `declaredType: ${this.naming.quoteString(ip.declaredType)}`
    ];
    if (ip.qualifier !== undefined) {
      parts.push(`qualifier: ${this.naming.quoteString(ip.qualifier)}`);
    }
    if (ip.qualifiers !== undefined) {
      parts.push(`qualifiers: [${ip.qualifiers.map(q => this.naming.quoteString(q)).join(', ')}]`);
    }
    if (ip.qualifierAttributes !== undefined) {
      const attrEntries = Object.entries(ip.qualifierAttributes).map(([k, v]) => {
        const formattedVal = typeof v === 'string' ? this.naming.quoteString(v) : String(v);
        return `${this.naming.quoteString(k)}: ${formattedVal}`;
      });
      parts.push(`qualifierAttributes: { ${attrEntries.join(', ')} }`);
    }
    parts.push(`optional: ${String(ip.optional)}`);
    return `{ ${parts.join(', ')} }`;
  }

  /**
   * Renders the optional `, injectionPoint: InjectionPoint = { ... }` parameter signature on `@Dependent` resolver functions that inspect `InjectionPoint`.
   */
  public renderDefaultInjectionPointParam(meta: BeanSymbolNames): string {
    if (!meta.bean.usesInjectionPoint) {
      return '';
    }
    const defaultIp: InjectionPoint = {
      beanClassName: '<root>',
      memberName: '<root>',
      memberKind: 'constructor',
      declaredType: meta.bean.readableName,
      optional: false
    };
    return `, injectionPoint: InjectionPoint = ${this.renderInjectionPointLiteral(defaultIp)}`;
  }

  /**
   * Renders a TypeScript value expression resolving a single {@link ResolvedConstructorDep} against `scopeVar`.
   */
  public renderDependencyExpr(
    dep: ResolvedConstructorDep,
    scopeVar: string,
    beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>,
    rootPrefix = 'App'
  ): string {
    if (dep.kind === 'assisted') {
      return dep.typeText === 'unknown' ? `assistedArg${dep.paramIndex} as never` : `assistedArg${dep.paramIndex}`;
    }
    if (dep.kind === 'injectionPoint') {
      return 'injectionPoint';
    }
    if (dep.kind === 'eventMetadata') {
      return 'eventMetadata';
    }
    if (dep.kind === 'external') {
      const expr =
        dep.externalScope !== undefined
          ? `(${scopeVar}.externals as unknown as ${rootPrefix}${this.naming.toPascalCase(dep.externalScope)}ScopeExternals).${dep.externalProperty}`
          : `${scopeVar}.externals.${dep.externalProperty}`;
      if (dep.asyncProvider) {
        return `async () => ${expr}`;
      }
      return dep.lazyProvider ? `() => ${expr}` : expr;
    }
    if (dep.kind === 'optionalMissing') {
      if (dep.undefinedProviderMode === 'async') {
        return 'async () => undefined';
      }
      if (dep.undefinedProviderMode === 'sync') {
        return '() => undefined';
      }
      return 'undefined';
    }
    if (dep.kind === 'event') {
      const usesEventMetadata = [...beanMetaMap.values()].some(m =>
        m.bean.observers.some(o => o.extraDependencies.some(d => d.kind === 'eventMetadata'))
      );
      const optParts: string[] = [];
      if (usesEventMetadata) {
        optParts.push(`injectionPoint: ${this.renderInjectionPointLiteral(dep.injectionPointMeta as InjectionPoint)}`);
      }
      if (dep.subtypeSupertypes !== undefined) {
        const subEntries = Object.entries(dep.subtypeSupertypes).map(
          ([sub, supers]) =>
            `${this.naming.quoteString(sub)}: [${supers.map(s => this.naming.quoteString(s)).join(', ')}]`
        );
        optParts.push(`subtypeSupertypes: { ${subEntries.join(', ')} }`);
      }
      const optArg = optParts.length > 0 ? `, { ${optParts.join(', ')} }` : '';
      const keysArg =
        dep.channelKeys.length === 1
          ? this.naming.quoteString(dep.channelKeys[0])
          : `[${dep.channelKeys.map(k => this.naming.quoteString(k)).join(', ')}]`;
      return `${scopeVar}.getEventEmitter<${dep.eventTypeName}>(${keysArg}${optArg})`;
    }
    if (dep.kind === 'instance') {
      const candidateExprs = dep.candidates.map(cand => {
        const meta = beanMetaMap.get(cand.beanId) as BeanSymbolNames;
        const ipArg =
          meta.bean.scope === 'dependent' && meta.bean.usesInjectionPoint
            ? `, ${this.renderInjectionPointLiteral(dep.injectionPointMeta)}`
            : '';
        const trackDecorated = cand.decoratorChainIds.length > 0 && meta.bean.needsDependentTracking;
        const resolverParts: string[] = [];
        if (!meta.bean.asyncOnly) {
          const resolved = this.wrapWithDecorators(
            `${meta.resolverFnName}(${scopeVar}${ipArg})`,
            cand.decoratorChainIds,
            scopeVar,
            beanMetaMap
          );
          resolverParts.push(
            trackDecorated
              ? `resolve: () => ${scopeVar}.trackDependentInstance(() => ${resolved})`
              : `resolve: () => ${resolved}`
          );
        }
        if (meta.bean.needsAsyncResolver) {
          const asyncCall = `${meta.asyncResolverFnName}(${scopeVar}${ipArg})`;
          if (cand.decoratorChainIds.length === 0) {
            resolverParts.push(`resolveAsync: () => ${asyncCall}`);
          } else {
            const wrappedAsync = this.wrapWithDecorators(
              `await ${asyncCall}`,
              cand.decoratorChainIds,
              scopeVar,
              beanMetaMap
            );
            resolverParts.push(
              trackDecorated
                ? `resolveAsync: () => ${scopeVar}.trackDependentInstanceAsync(async () => ${wrappedAsync})`
                : `resolveAsync: async () => ${wrappedAsync}`
            );
          }
        }
        const hasIntermediateTypes = cand.exposedTypes.some(t => t !== cand.name && t !== dep.label);
        const exposedProp = hasIntermediateTypes
          ? `exposedTypes: [${cand.exposedTypes.map(t => this.naming.quoteString(t)).join(', ')}], `
          : '';
        const qualProp = cand.qualifier !== undefined ? `qualifier: ${this.naming.quoteString(cand.qualifier)}, ` : '';
        const qualsProp =
          cand.qualifiers.length > 0
            ? `qualifiers: [${cand.qualifiers.map(q => this.naming.quoteString(q)).join(', ')}], `
            : '';
        const defProp = cand.explicitDefault === true ? 'explicitDefault: true, ' : '';
        const nbProp =
          cand.nonbindingKeys.length > 0
            ? `nonbindingKeys: [${cand.nonbindingKeys.map(k => this.naming.quoteString(k)).join(', ')}], `
            : '';
        return `{ name: ${this.naming.quoteString(cand.name)}, ${exposedProp}${qualProp}${qualsProp}${defProp}${nbProp}primary: ${String(cand.primary)}, alternative: ${String(cand.alternative)}, priority: ${cand.priority}, isOpenSpecialization: ${String(cand.isOpenSpecialization)}, ${resolverParts.join(', ')} }`;
      });
      const qualArg = this.renderQualifierFilterArg(dep.qualifiers, dep.qualifier);
      return `createCdiInstance<${dep.targetTypeName}>([${candidateExprs.join(', ')}], ${scopeVar}, ${this.naming.quoteString(dep.label)}${qualArg})`;
    }
    if (dep.kind === 'collection') {
      const elements = dep.itemBeans.map(item => {
        const meta = beanMetaMap.get(item.beanId) as BeanSymbolNames;
        const ipArg =
          meta.bean.scope === 'dependent' && meta.bean.usesInjectionPoint
            ? `, ${this.renderInjectionPointLiteral(item.injectionPointMeta)}`
            : '';
        const resolved = this.wrapWithDecorators(
          `${meta.resolverFnName}(${scopeVar}${ipArg})`,
          item.decoratorChainIds,
          scopeVar,
          beanMetaMap
        );
        return `{ name: ${this.naming.quoteString(item.name)}, priority: ${item.priority}, resolve: () => ${resolved} }`;
      });
      const qualArg = this.renderQualifierFilterArg(dep.qualifiers, dep.qualifier);
      const castSuffix = dep.targetTypeName === 'unknown' ? ' as never' : '';
      return `resolveMultiBinding<${dep.targetTypeName}>(${scopeVar}, ${this.naming.quoteString(dep.label)}, [${elements.join(', ')}]${qualArg})${castSuffix}`;
    }
    if (dep.kind === 'map') {
      const pairs = dep.entries.map(entry => {
        const meta = beanMetaMap.get(entry.beanId) as BeanSymbolNames;
        const ipArg =
          meta.bean.scope === 'dependent' && meta.bean.usesInjectionPoint
            ? `, ${this.renderInjectionPointLiteral(entry.injectionPointMeta)}`
            : '';
        const keyLiteral =
          typeof entry.mapKey === 'string'
            ? `${this.naming.quoteString(entry.mapKey)} as const`
            : `${String(entry.mapKey)} as const`;
        if (dep.valueMode === 'asyncProvider') {
          const asyncExpr =
            entry.decoratorChainIds.length === 0
              ? `() => ${meta.asyncResolverFnName}(${scopeVar}${ipArg})`
              : `async () => ${this.wrapWithDecorators(`await ${meta.asyncResolverFnName}(${scopeVar}${ipArg})`, entry.decoratorChainIds, scopeVar, beanMetaMap)}`;
          return `[${keyLiteral}, ${asyncExpr}]`;
        }
        const syncExpr = this.wrapWithDecorators(
          `${meta.resolverFnName}(${scopeVar}${ipArg})`,
          entry.decoratorChainIds,
          scopeVar,
          beanMetaMap
        );
        const valExpr = dep.valueMode === 'provider' ? `() => ${syncExpr}` : syncExpr;
        return `[${keyLiteral}, ${valExpr}]`;
      });
      const valSigType =
        dep.valueMode === 'asyncProvider'
          ? `() => Promise<${dep.valueTypeText}>`
          : dep.valueMode === 'provider'
            ? `() => ${dep.valueTypeText}`
            : dep.valueTypeText;
      const castSuffix = dep.keyTypeText === 'unknown' || dep.valueTypeText === 'unknown' ? ' as never' : '';
      return `new Map<${dep.keyTypeText}, ${valSigType}>([${pairs.join(', ')}])${castSuffix}`;
    }
    const beanDep = dep as Extract<ResolvedConstructorDep, { readonly kind: 'bean' }>;
    const targetMeta = beanMetaMap.get(beanDep.beanId) as BeanSymbolNames;
    const ipArg =
      targetMeta.bean.scope === 'dependent' && targetMeta.bean.usesInjectionPoint
        ? `, ${this.renderInjectionPointLiteral(beanDep.injectionPointMeta)}`
        : '';

    if (beanDep.asyncProvider) {
      if (beanDep.decoratorChainIds.length === 0) {
        return `() => ${targetMeta.asyncResolverFnName}(${scopeVar}${ipArg})`;
      }
      const wrappedAsync = this.wrapWithDecorators(
        `await ${targetMeta.asyncResolverFnName}(${scopeVar}${ipArg})`,
        beanDep.decoratorChainIds,
        scopeVar,
        beanMetaMap
      );
      return `async () => ${wrappedAsync}`;
    }
    if (beanDep.lazyProxy === true) {
      const methodsList = `[${(beanDep.lazyProxyMethods as readonly string[]).map(m => this.naming.quoteString(m)).join(', ')}]`;
      const memoizeArg = targetMeta.bean.scope === 'dependent' ? ', { memoize: true }' : '';
      const resolveScopeExpr =
        beanDep.ambientProxyScope !== undefined
          ? `(requireActiveScope(${this.naming.quoteString(beanDep.ambientProxyScope)}, ${this.naming.quoteString(targetMeta.bean.readableName)}, ${scopeVar}) as unknown as ${rootPrefix}Scope)`
          : scopeVar;
      if (beanDep.decoratorChainIds.length === 0) {
        return `createLazyBeanProxy(() => ${targetMeta.asyncResolverFnName}(${resolveScopeExpr}${ipArg}), ${methodsList}${memoizeArg})`;
      }
      const trackDecorated = targetMeta.bean.needsDependentTracking;
      const wrappedAsync = this.wrapWithDecorators(
        `await ${targetMeta.asyncResolverFnName}(${resolveScopeExpr}${ipArg})`,
        beanDep.decoratorChainIds,
        resolveScopeExpr,
        beanMetaMap
      );
      const loaderExpr = trackDecorated
        ? `() => ${resolveScopeExpr}.trackDependentInstanceAsync(async () => ${wrappedAsync})`
        : `async () => ${wrappedAsync}`;
      return `createLazyBeanProxy(${loaderExpr}, ${methodsList}${memoizeArg})`;
    }
    if (beanDep.ambientProxyScope !== undefined) {
      const activeExpr = this.wrapWithDecorators(
        `${targetMeta.resolverFnName}(activeScope)`,
        beanDep.decoratorChainIds,
        'activeScope',
        beanMetaMap
      );
      const canPassCtor =
        beanDep.decoratorChainIds.length === 0 && targetMeta.bean.producer === undefined && targetMeta.bean.exported;
      const protoArg = canPassCtor ? `, ${targetMeta.classImportAlias}` : '';
      return `createNormalScopeProxy(${this.naming.quoteString(beanDep.ambientProxyScope)}, ${this.naming.quoteString(targetMeta.bean.readableName)}, activeScope => ${activeExpr}, ${scopeVar}${protoArg})`;
    }
    const resolvedExpr = this.wrapWithDecorators(
      `${targetMeta.resolverFnName}(${scopeVar}${ipArg})`,
      beanDep.decoratorChainIds,
      scopeVar,
      beanMetaMap
    );
    return beanDep.lazyProvider ? `() => ${resolvedExpr}` : resolvedExpr;
  }

  /**
   * Wraps `baseExpr` in ordered `@Decorator` wrapper calls from innermost to outermost.
   */
  public wrapWithDecorators(
    baseExpr: string,
    decoratorChainIds: readonly SymbolId[],
    scopeVar: string,
    beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>
  ): string {
    let current = baseExpr;
    for (const decId of decoratorChainIds) {
      const decMeta = beanMetaMap.get(decId) as BeanSymbolNames;
      current = `${decMeta.decoratorFnName}(${scopeVar}, ${current})`;
    }
    return current;
  }

  private renderQualifierFilterArg(
    qualifiers: readonly string[] | undefined,
    fallbackQualifier: string | undefined
  ): string {
    const quals = resolveStoredQualifiers(qualifiers, fallbackQualifier);
    if (quals.length === 0) {
      return '';
    }
    if (quals.length === 1) {
      return `, ${this.naming.quoteString(quals[0])}`;
    }
    return `, [${quals.map(q => this.naming.quoteString(q)).join(', ')}]`;
  }
}
