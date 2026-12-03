/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ExposedContractSpecialization,
  ExposedInterfaceBinding,
  ResolvedExternalSlot,
  ResolvedStartupTask,
  ValidatedBeanGraph
} from '../graph-builder';
import type { SymbolId } from '../models';
import type { StartupSurfaceEmitter } from './startup-surface-emitter';
import type { BeanSymbolNames, EmitterNamingHelpers } from './symbol-and-import-planner';

/**
 * Projection of either the root container or a `@ContainerRoot` entrypoint slice emitted into `.gen.ts`.
 */
export type EmittedContainerSurface = {
  readonly prefix: string;
  readonly rootPrefix: string;
  readonly externals: readonly ResolvedExternalSlot[];
  readonly scopedExternals: ReadonlyMap<string, readonly ResolvedExternalSlot[]>;
  readonly exposedInterfaces: readonly ExposedInterfaceBinding[];
  readonly orderedBeans: readonly BeanSymbolNames[];
  readonly hasEagerAsyncLifecycle: boolean;
  readonly allowUnawaitedAsyncCreate: boolean;
  readonly hasObservers: boolean;
  readonly emitChildScopes: boolean;
  readonly emitPluginRegistry: boolean;
  readonly emitOverrides: boolean;
  readonly useLiteScope: boolean;
  readonly startupTasks: readonly ResolvedStartupTask[];
  readonly startupPhaseHandlers?: ReadonlyMap<string, SymbolId>;
  readonly startupErrorHandlerBeanId?: SymbolId;
};

/**
 * Emits generated externals/overrides types, scope tokens, scope factories, and container bootstrap/facade APIs.
 */
export class ContainerSurfaceEmitter {
  public constructor(
    private readonly naming: EmitterNamingHelpers,
    private readonly startupEmitter: StartupSurfaceEmitter
  ) {}

  /**
   * Returns `true` when at least one startup task requires `DefaultContainerScope` (`onEvent` trigger or child scope).
   */
  public requiresFullContainerScope(tasks: readonly ResolvedStartupTask[] | undefined): boolean {
    return this.startupEmitter.requiresFullContainerScope(tasks);
  }

  /**
   * Emits `<Prefix>GeneratedExternals`, `<Prefix>Overrides`, and `<Prefix>Scope` type declarations.
   */
  public emitExternalsAndOverridesInterfaces(lines: string[], surface: EmittedContainerSurface): void {
    const { prefix, externals, scopedExternals, exposedInterfaces, orderedBeans } = surface;
    if (externals.length === 0) {
      lines.push(`export type ${prefix}GeneratedExternals = Record<string, unknown>;`);
    } else {
      lines.push(`export interface ${prefix}GeneratedExternals {`);
      for (const ext of externals) {
        lines.push(`  readonly ${ext.propertyName}${ext.optional === true ? '?' : ''}: ${ext.typeName};`);
      }
      lines.push('}');
    }
    lines.push('');

    if (scopedExternals.size > 0) {
      for (const [scopeName, slots] of scopedExternals.entries()) {
        const ifaceName = `${prefix}${this.naming.toPascalCase(scopeName)}ScopeExternals`;
        lines.push(`export interface ${ifaceName} {`);
        for (const slot of slots) {
          lines.push(`  readonly ${slot.propertyName}${slot.optional === true ? '?' : ''}: ${slot.typeName};`);
        }
        lines.push('}');
        lines.push('');
      }
      lines.push(`export interface ${prefix}ScopeExternalsMap {`);
      for (const scopeName of scopedExternals.keys()) {
        const keyText = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(scopeName) ? scopeName : this.naming.quoteString(scopeName);
        const ifaceName = `${prefix}${this.naming.toPascalCase(scopeName)}ScopeExternals`;
        lines.push(`  readonly ${keyText}: ${ifaceName};`);
      }
      lines.push('}');
      lines.push('');
    }

    if (surface.emitOverrides) {
      const overrideFields: Array<{ readonly key: string; readonly typeName: string }> = [];
      const seenKeys = new Set<string>();
      for (const meta of orderedBeans) {
        if (
          !(meta.bean.decorator || meta.bean.assistedTarget === true || meta.bean.assistedFactory?.kind === 'interface')
        ) {
          seenKeys.add(meta.propertyKey);
          overrideFields.push({ key: meta.propertyKey, typeName: meta.instanceTypeText });
        }
      }
      for (const exposed of exposedInterfaces) {
        const ifaceProp = this.naming.toCamelCase(exposed.interfaceName);
        if (!seenKeys.has(ifaceProp)) {
          seenKeys.add(ifaceProp);
          overrideFields.push({ key: ifaceProp, typeName: exposed.interfaceName });
        }
      }

      if (overrideFields.length === 0) {
        lines.push(`export type ${prefix}Overrides = Record<string, never>;`);
      } else {
        lines.push(`export interface ${prefix}Overrides {`);
        for (const field of overrideFields) {
          lines.push(`  readonly ${field.key}?: ${field.typeName};`);
        }
        lines.push('}');
      }
      lines.push('');
      lines.push(`export type ${prefix}Scope = ContainerScope<${prefix}GeneratedExternals, ${prefix}Overrides>;`);
    } else {
      lines.push(`export type ${prefix}Scope = ContainerScope<${prefix}GeneratedExternals>;`);
    }
    lines.push('');
  }

  /**
   * Emits module-shared `/* @__PURE__ *\/ Symbol(...)` scope tokens for all stateful beans and decorated interfaces.
   */
  public emitModuleTokens(
    lines: string[],
    graph: ValidatedBeanGraph,
    beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>,
    orderedBeans: readonly BeanSymbolNames[],
    options?: { readonly exported?: boolean }
  ): void {
    const tokenDecl = options?.exported === true ? 'export const' : 'const';
    for (const meta of orderedBeans) {
      if (!meta.bean.decorator && meta.bean.scope !== 'dependent') {
        lines.push(
          `${tokenDecl} ${meta.tokenConst} = /* @__PURE__ */ Symbol(${this.naming.quoteString(meta.bean.readableName)});`
        );
      }
    }
    for (const exposed of graph.exposedInterfaces) {
      const targetMeta = beanMetaMap.get(exposed.targetBeanId) as BeanSymbolNames;
      if (exposed.decoratorChainIds.length > 0 && targetMeta.bean.scope !== 'dependent') {
        const ifaceToken = `TOKEN_IFACE_${this.naming.toScreamingSnake(exposed.interfaceName)}`;
        lines.push(`${tokenDecl} ${ifaceToken} = /* @__PURE__ */ Symbol('Interface:${exposed.interfaceName}');`);
      }
    }
    for (const spec of graph.exposedSpecializations as readonly ExposedContractSpecialization[]) {
      if (spec.resolverIdentifier !== undefined) {
        const targetMeta = beanMetaMap.get(spec.targetBeanId) as BeanSymbolNames;
        if (targetMeta.bean.scope !== 'dependent') {
          const specToken = `TOKEN_IFACE_${this.naming.toScreamingSnake(spec.resolverIdentifier)}`;
          lines.push(
            `${tokenDecl} ${specToken} = /* @__PURE__ */ Symbol(${this.naming.quoteString(`Interface:${spec.contractName}`)});`
          );
        }
      }
    }
    lines.push('');
  }

  /**
   * Emits `create<Prefix>Scope` typed to `surface.externals` and `surface.orderedBeans`.
   */
  public emitScopeFactory(lines: string[], surface: EmittedContainerSurface): void {
    const { prefix, externals, emitOverrides, useLiteScope } = surface;
    const extParam =
      externals.length > 0 ? `externals: ${prefix}GeneratedExternals` : `externals?: ${prefix}GeneratedExternals`;
    const scopeFactoryFn = useLiteScope ? 'createLiteContainerScope' : 'createContainerScope';
    const overridesParam = emitOverrides ? `, overrides?: ${prefix}Overrides` : '';
    const overridesArg = emitOverrides ? ', overrides' : '';
    lines.push(`export function create${prefix}Scope(${extParam}${overridesParam}): ${prefix}Scope {`);
    lines.push(`  return ${scopeFactoryFn}(externals${overridesArg});`);
    lines.push('}');
    lines.push('');
  }

  /**
   * Emits `<Prefix>Container`, `create<Prefix>Container` (when synchronous or explicitly unlocked), and `bootstrap<Prefix>Container`.
   */
  public emitContainerFacade(
    lines: string[],
    surface: EmittedContainerSurface,
    beanMetaMap: ReadonlyMap<SymbolId, BeanSymbolNames>
  ): void {
    const {
      prefix,
      rootPrefix,
      externals,
      scopedExternals,
      exposedInterfaces,
      orderedBeans,
      hasObservers,
      emitChildScopes,
      emitPluginRegistry,
      emitOverrides,
      startupTasks
    } = surface;
    const hasStartup = startupTasks.length > 0;
    this.startupEmitter.emitStartupRegistrationFn(lines, surface, beanMetaMap);
    const rootScopeExpr = prefix === rootPrefix ? 'scope' : `(scope as unknown as ${rootPrefix}Scope)`;
    const overridesTypeSuffix = emitOverrides ? `, ${prefix}Overrides` : '';

    const singletonProps: Array<{
      readonly prop: string;
      readonly typeName: string;
      readonly resolverCall: string;
      readonly linkTarget: string;
    }> = [];
    const usedProps = new Set<string>();

    for (const exposed of exposedInterfaces) {
      if (exposed.asyncOnly) {
        continue;
      }
      const targetMeta = beanMetaMap.get(exposed.targetBeanId) as BeanSymbolNames;
      if (targetMeta.bean.scope === 'singleton' || targetMeta.bean.scope === 'dependent') {
        const prop = this.naming.toCamelCase(exposed.interfaceName);
        usedProps.add(prop);
        singletonProps.push({
          prop,
          typeName: exposed.interfaceName,
          resolverCall: `resolve${this.naming.toIdentifierPart(exposed.interfaceName)}(${rootScopeExpr})`,
          linkTarget: exposed.interfaceName
        });
      }
    }

    for (const meta of orderedBeans) {
      const isUnrestrictedClass = meta.bean.producer === undefined && meta.bean.exposedTypeIds.includes(meta.bean.id);
      if (
        isUnrestrictedClass &&
        !(
          meta.bean.decorator ||
          meta.bean.asyncOnly ||
          meta.bean.assistedTarget === true ||
          meta.bean.assistedFactory?.kind === 'interface'
        ) &&
        (meta.bean.scope === 'singleton' || meta.bean.scope === 'dependent') &&
        !usedProps.has(meta.propertyKey)
      ) {
        usedProps.add(meta.propertyKey);
        singletonProps.push({
          prop: meta.propertyKey,
          typeName: meta.instanceTypeText,
          resolverCall: `${meta.resolverFnName}(${rootScopeExpr})`,
          linkTarget: meta.classImportAlias
        });
      }
    }

    lines.push(`export interface ${prefix}Container extends AsyncDisposable {`);
    lines.push(`  readonly scope: ${prefix}Scope;`);
    for (const item of singletonProps) {
      lines.push(`  /** @see {@link ${item.linkTarget}} */`);
      lines.push(`  readonly ${item.prop}: ${item.typeName};`);
    }
    if (emitChildScopes) {
      if (scopedExternals.size > 0) {
        for (const [scopeName, slots] of scopedExternals.entries()) {
          const quotedScope = this.naming.quoteString(scopeName);
          const mappedExt = `${prefix}ScopeExternalsMap[${quotedScope}]`;
          const mergedScope = `ContainerScope<${prefix}GeneratedExternals & ${mappedExt}${overridesTypeSuffix}>`;
          const hasRequired = slots.some(slot => slot.optional !== true);
          if (hasRequired) {
            lines.push(`  beginScope(scopeName: ${quotedScope}, externals: ${mappedExt}): ${mergedScope};`);
          } else {
            lines.push(`  beginScope(scopeName: ${quotedScope}, externals?: ${mappedExt}): ${mergedScope};`);
          }
        }
        lines.push(
          `  beginScope<ScopeName extends string = string, ChildExternals extends object = ${prefix}GeneratedExternals>(scopeName: ScopeName & (ScopeName extends keyof ${prefix}ScopeExternalsMap ? never : unknown), externals?: ChildExternals): ContainerScope<ChildExternals${overridesTypeSuffix}>;`
        );
        for (const [scopeName, slots] of scopedExternals.entries()) {
          const quotedScope = this.naming.quoteString(scopeName);
          const mappedExt = `${prefix}ScopeExternalsMap[${quotedScope}]`;
          const mergedScope = `ContainerScope<${prefix}GeneratedExternals & ${mappedExt}${overridesTypeSuffix}>`;
          const hasRequired = slots.some(slot => slot.optional !== true);
          if (!hasRequired) {
            lines.push(
              `  runScope<ResultType>(scopeName: ${quotedScope}, callback: (scope: ${mergedScope}) => Promise<ResultType> | ResultType): Promise<ResultType>;`
            );
            lines.push(
              `  runScope<ResultType>(scopeName: ${quotedScope}, externals: ${mappedExt} | undefined, callback: (scope: ${mergedScope}) => Promise<ResultType> | ResultType): Promise<ResultType>;`
            );
          } else {
            lines.push(
              `  runScope<ResultType>(scopeName: ${quotedScope}, externals: ${mappedExt}, callback: (scope: ${mergedScope}) => Promise<ResultType> | ResultType): Promise<ResultType>;`
            );
          }
        }
        lines.push(
          `  runScope<ScopeName extends string = string, ResultType = unknown>(scopeName: ScopeName & (ScopeName extends keyof ${prefix}ScopeExternalsMap ? never : unknown), callback: (scope: ${prefix}Scope) => Promise<ResultType> | ResultType): Promise<ResultType>;`
        );
        lines.push(
          `  runScope<ScopeName extends string = string, ChildExternals extends object = ${prefix}GeneratedExternals, ResultType = unknown>(scopeName: ScopeName & (ScopeName extends keyof ${prefix}ScopeExternalsMap ? never : unknown), externals: ChildExternals | undefined, callback: (scope: ContainerScope<ChildExternals${overridesTypeSuffix}>) => Promise<ResultType> | ResultType): Promise<ResultType>;`
        );
      } else {
        lines.push(
          `  beginScope<ChildExternals extends object = ${prefix}GeneratedExternals>(scopeName: string, externals?: ChildExternals): ContainerScope<ChildExternals${overridesTypeSuffix}>;`
        );
        lines.push(
          `  runScope<ResultType>(scopeName: string, callback: (scope: ${prefix}Scope) => Promise<ResultType> | ResultType): Promise<ResultType>;`
        );
        lines.push(
          `  runScope<ChildExternals extends object = ${prefix}GeneratedExternals, ResultType = unknown>(scopeName: string, externals: ChildExternals | undefined, callback: (scope: ContainerScope<ChildExternals${overridesTypeSuffix}>) => Promise<ResultType> | ResultType): Promise<ResultType>;`
        );
      }
    }
    if (emitPluginRegistry) {
      lines.push(
        `  registerPlugin<PluginType extends object>(contract: PluginContract<PluginType> | string, registration: RuntimePluginRegistration<PluginType, ${prefix}Scope>): Promise<PluginType>;`
      );
      lines.push(
        '  getPlugins<PluginType>(contract: PluginContract<PluginType> | string, qualifier?: QualifierFilter): readonly PluginType[];'
      );
    }
    if (hasStartup) {
      lines.push('  runStartupTasks(filter?: StartupRunFilter): Promise<void>;');
    }
    lines.push('  init(): Promise<void>;');
    lines.push('  dispose(): Promise<void>;');
    lines.push('}');
    lines.push('');

    lines.push(`function build${prefix}ContainerInstance(scope: ${prefix}Scope): ${prefix}Container {`);
    if (hasObservers) {
      lines.push(`  register${prefix}Observers(scope);`);
    }
    lines.push('  return {');
    lines.push('    scope,');
    for (const item of singletonProps) {
      lines.push(`    get ${item.prop}(): ${item.typeName} {`);
      lines.push(`      return ${item.resolverCall};`);
      lines.push('    },');
    }
    if (emitChildScopes) {
      if (scopedExternals.size > 0) {
        lines.push(
          `    beginScope: ((scopeName: string, childExternals?: object) => scope.createChildScope(scopeName, childExternals)) as ${prefix}Container['beginScope'],`
        );
        lines.push(`    runScope: scope.runScope.bind(scope) as ${prefix}Container['runScope'],`);
      } else {
        lines.push('    beginScope(scopeName, childExternals) {');
        lines.push('      return scope.createChildScope(scopeName, childExternals);');
        lines.push('    },');
        lines.push(`    runScope: scope.runScope.bind(scope) as ${prefix}Scope['runScope'],`);
      }
    }
    if (emitPluginRegistry) {
      lines.push('    registerPlugin: (contract, registration) => scope.registerPlugin(contract, registration),');
      lines.push('    getPlugins: (contract, qualifier) => scope.getPlugins(contract, qualifier),');
    }
    if (hasStartup) {
      lines.push('    runStartupTasks: filter => runScopeStartupTasks(scope, filter),');
    }
    lines.push('    init: () => scope.init(),');
    lines.push('    dispose: () => scope.dispose(),');
    lines.push('    [Symbol.asyncDispose]: () => scope.dispose()');
    lines.push('  };');
    lines.push('}');
    lines.push('');

    const externalsParam =
      externals.length > 0 ? `externals: ${prefix}GeneratedExternals` : `externals?: ${prefix}GeneratedExternals`;
    const overridesParam = emitOverrides ? `, overrides?: ${prefix}Overrides` : '';
    const overridesArg = emitOverrides ? ', overrides' : '';
    const startupOptionsParam = hasStartup ? ', startupOptions?: { readonly startupMode?: StartupExecutionMode }' : '';

    if (!surface.hasEagerAsyncLifecycle || surface.allowUnawaitedAsyncCreate) {
      lines.push(
        `export /* @__PURE__ */ function create${prefix}Container(${externalsParam}${overridesParam}${startupOptionsParam}): ${prefix}Container {`
      );
      if (hasStartup) {
        lines.push(
          `  const container = build${prefix}ContainerInstance(create${prefix}Scope(externals${overridesArg}));`
        );
        lines.push(`  void register${prefix}Startup(container.scope, startupOptions?.startupMode);`);
        lines.push('  return container;');
      } else {
        lines.push(`  return build${prefix}ContainerInstance(create${prefix}Scope(externals${overridesArg}));`);
      }
      lines.push('}');
      lines.push('');
    }

    const containerRootScopeExpr =
      prefix === rootPrefix ? 'container.scope' : `(container.scope as unknown as ${rootPrefix}Scope)`;

    lines.push(
      `export /* @__PURE__ */ async function bootstrap${prefix}Container(${externalsParam}${overridesParam}${startupOptionsParam}): Promise<${prefix}Container> {`
    );
    lines.push(`  const container = build${prefix}ContainerInstance(create${prefix}Scope(externals${overridesArg}));`);
    for (const meta of orderedBeans) {
      if (
        !(meta.bean.decorator || meta.bean.asyncOnly || meta.bean.startup !== undefined) &&
        meta.bean.scope === 'singleton'
      ) {
        lines.push(`  ${meta.resolverFnName}(${containerRootScopeExpr});`);
      }
    }
    for (const exposed of exposedInterfaces) {
      const targetMeta = beanMetaMap.get(exposed.targetBeanId) as BeanSymbolNames;
      if (
        !exposed.asyncOnly &&
        exposed.decoratorChainIds.length > 0 &&
        targetMeta.bean.startup === undefined &&
        targetMeta.bean.scope === 'singleton'
      ) {
        lines.push(`  resolve${this.naming.toIdentifierPart(exposed.interfaceName)}(${containerRootScopeExpr});`);
      }
    }
    if (hasStartup) {
      lines.push(`  await register${prefix}Startup(container.scope, startupOptions?.startupMode);`);
    }
    lines.push('  await container.init();');
    lines.push('  return container;');
    lines.push('}');
  }
}
