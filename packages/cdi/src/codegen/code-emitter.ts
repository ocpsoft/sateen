/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { BeanResolverEmitter } from './emitter/bean-resolver-emitter';
import { ContainerSurfaceEmitter, type EmittedContainerSurface } from './emitter/container-surface-emitter';
import { DependencyExpressionRenderer } from './emitter/dependency-expression-renderer';
import { DirectoryCodeEmitter } from './emitter/directory-code-emitter';
import { InterfaceAndObserverEmitter } from './emitter/interface-and-observer-emitter';
import { StartupSurfaceEmitter } from './emitter/startup-surface-emitter';
import {
  type BeanSymbolNames,
  EmitterNamingHelpers,
  SymbolAndImportPlanner
} from './emitter/symbol-and-import-planner';
import type { ValidatedBeanGraph } from './graph-builder';
import type { ImportExtensionMode } from './models';

/**
 * Options controlling `.gen.ts` TypeScript code emission.
 */
export type EmitCodeOptions = {
  /**
   * Destination `.gen.ts` file path used to compute relative module specifiers.
   */
  readonly outputFilePath: string;

  /**
   * Prefix applied to generated scope and container symbols (defaults to `'App'`).
   */
  readonly containerPrefix?: string;

  /**
   * Import specifier extension policy (defaults to `'auto'`).
   */
  readonly importExtension?: ImportExtensionMode;

  /**
   * Whether the project's `tsconfig.json` prefers `.js` specifiers (`node16` / `nodenext`).
   */
  readonly prefersJsExtension?: boolean;

  /**
   * Restores synchronous `create<Prefix>Container` even when eager singletons declare asynchronous `@PostConstruct()` hooks.
   */
  readonly allowUnawaitedAsyncCreate?: boolean;

  /**
   * Emits `beginScope` and `runScope` on generated container facades even when `graph.customScopes.length === 0`.
   */
  readonly emitChildScopes?: boolean;

  /**
   * Emits `registerPlugin` and `getPlugins` on generated container facades (defaults to `true`).
   */
  readonly emitPluginRegistry?: boolean;

  /**
   * Emits `<Prefix>Overrides` interfaces and `scope.overrides` checks inside generated bean resolvers (defaults to `true`).
   */
  readonly emitOverrides?: boolean;
};

/**
 * Options controlling multi-file `.cdi/` directory code emission via {@link TreeShakableCodeEmitter.emitDirectory}.
 */
export type EmitDirectoryCodeOptions = {
  /**
   * Destination `.cdi` directory path where `contracts.gen.ts`, `chunks/*.gen.ts`, `slices/*.slice.gen.ts`, and `index.gen.ts` are emitted.
   */
  readonly outputDir: string;

  /**
   * Workspace project root directory used to partition beans into deterministic feature/folder chunks (defaults to `path.dirname(outputDir)`).
   */
  readonly projectRoot?: string;

  /**
   * Optional canonical scan directories or file entries used to strip common scan prefixes from chunk slugs.
   */
  readonly scanDirs?: readonly string[];

  /**
   * Prefix applied to generated scope and container symbols (defaults to `'App'`).
   */
  readonly containerPrefix?: string;

  /**
   * Import specifier extension policy (defaults to `'auto'`).
   */
  readonly importExtension?: ImportExtensionMode;

  /**
   * Whether the project's `tsconfig.json` prefers `.js` specifiers (`node16` / `nodenext`).
   */
  readonly prefersJsExtension?: boolean;

  /**
   * Restores synchronous `create<Prefix>Container` even when eager singletons declare asynchronous `@PostConstruct()` hooks.
   */
  readonly allowUnawaitedAsyncCreate?: boolean;

  /**
   * Emits `beginScope` and `runScope` on generated container facades even when `graph.customScopes.length === 0`.
   */
  readonly emitChildScopes?: boolean;

  /**
   * Emits `registerPlugin` and `getPlugins` on generated container facades (defaults to `true`).
   */
  readonly emitPluginRegistry?: boolean;

  /**
   * Emits `<Prefix>Overrides` interfaces and `scope.overrides` checks inside generated bean resolvers (defaults to `true`).
   */
  readonly emitOverrides?: boolean;
};

/**
 * Single generated `.gen.ts` file inside an {@link EmittedDirectoryBundle}.
 */
export type EmittedGeneratedFile = {
  /**
   * POSIX-normalized path relative to {@link EmittedDirectoryBundle.outputDir} (for example `'contracts.gen.ts'` or `'chunks/billing.gen.ts'`).
   */
  readonly relativePath: string;

  /**
   * Canonical absolute path of the generated `.gen.ts` file.
   */
  readonly absolutePath: string;

  /**
   * Synthesized TypeScript source text ending with a trailing newline.
   */
  readonly content: string;
};

/**
 * Deterministic multi-file `.cdi/` container bundle produced by {@link TreeShakableCodeEmitter.emitDirectory}.
 */
export type EmittedDirectoryBundle = {
  /**
   * Canonical target `.cdi` directory path.
   */
  readonly outputDir: string;

  /**
   * Canonical path to the public container entrypoint (`path.join(outputDir, 'index.gen.ts')`).
   */
  readonly entryFilePath: string;

  /**
   * Deterministically sorted list of generated `.gen.ts` files (`contracts.gen.ts`, `chunks/*.gen.ts`, `slices/*.slice.gen.ts`, and `index.gen.ts`).
   */
  readonly files: readonly EmittedGeneratedFile[];
};

/**
 * Emits strict, Biome-clean, tree-shakable TypeScript container modules from a `ValidatedBeanGraph`.
 */
export class TreeShakableCodeEmitter {
  private readonly naming: EmitterNamingHelpers;
  private readonly importPlanner: SymbolAndImportPlanner;
  private readonly beanResolverEmitter: BeanResolverEmitter;
  private readonly startupEmitter: StartupSurfaceEmitter;
  private readonly surfaceEmitter: ContainerSurfaceEmitter;
  private readonly interfaceAndObserverEmitter: InterfaceAndObserverEmitter;
  private readonly directoryEmitter: DirectoryCodeEmitter;

  public constructor() {
    this.naming = new EmitterNamingHelpers();
    this.importPlanner = new SymbolAndImportPlanner(this.naming);
    const exprRenderer = new DependencyExpressionRenderer(this.naming);
    this.beanResolverEmitter = new BeanResolverEmitter(this.naming, exprRenderer);
    this.startupEmitter = new StartupSurfaceEmitter(this.naming);
    this.surfaceEmitter = new ContainerSurfaceEmitter(this.naming, this.startupEmitter);
    this.interfaceAndObserverEmitter = new InterfaceAndObserverEmitter(this.naming, exprRenderer);
    this.directoryEmitter = new DirectoryCodeEmitter(
      this.naming,
      this.importPlanner,
      this.beanResolverEmitter,
      this.surfaceEmitter,
      this.interfaceAndObserverEmitter
    );
  }

  /**
   * Generates a multi-file `.cdi/` directory bundle (`contracts.gen.ts`, `chunks/*.gen.ts`, `slices/*.slice.gen.ts`, and `index.gen.ts`) from a validated CDI dependency graph.
   *
   * @param graph - Validated bean graph produced by `BeanGraphBuilder`.
   * @param options - Directory code emission options.
   */
  public emitDirectory(graph: ValidatedBeanGraph, options: EmitDirectoryCodeOptions): EmittedDirectoryBundle {
    return this.directoryEmitter.emitDirectory(graph, options);
  }

  /**
   * Generates the TypeScript source text for a validated CDI dependency graph.
   *
   * @param graph - Validated bean graph produced by `BeanGraphBuilder`.
   * @param options - Code emission options.
   */
  public emit(graph: ValidatedBeanGraph, options: EmitCodeOptions): string {
    const prefix = options.containerPrefix ?? 'App';
    const allowUnawaitedAsyncCreate = options.allowUnawaitedAsyncCreate === true;
    const emitPluginRegistry = options.emitPluginRegistry !== false;
    const emitOverrides = options.emitOverrides !== false;
    const outputDir = path.dirname(options.outputFilePath);
    const extSuffix = this.naming.resolveExtensionSuffix(
      options.importExtension ?? 'auto',
      options.prefersJsExtension ?? false
    );

    const { map: beanMetaMap, ordered: orderedBeans } = this.importPlanner.assignBeanSymbolNames(graph);
    const rootHasObservers = this.interfaceAndObserverEmitter.hasSurfaceObservers(orderedBeans);
    const usesEvents =
      rootHasObservers ||
      orderedBeans.some(entry => this.importPlanner.collectAllDepsOfBean(entry.bean).some(d => d.kind === 'event'));
    const usesCustomScopes =
      options.emitChildScopes === true ||
      graph.customScopes.length > 0 ||
      this.startupEmitter.requiresFullContainerScope(graph.startupTasks) ||
      orderedBeans.some(entry =>
        this.importPlanner
          .collectAllDepsOfBean(entry.bean)
          .some(d => d.kind === 'bean' && d.ambientProxyScope !== undefined)
      );
    const usesDependentTracking = orderedBeans.some(entry => entry.bean.needsDependentTracking);
    const useLiteScope = !(emitPluginRegistry || usesEvents || usesCustomScopes || usesDependentTracking);

    const rootSurface: EmittedContainerSurface = {
      prefix,
      rootPrefix: prefix,
      externals: graph.externals,
      scopedExternals: graph.scopedExternals,
      exposedInterfaces: graph.exposedInterfaces,
      orderedBeans,
      hasEagerAsyncLifecycle: graph.hasEagerAsyncLifecycle,
      allowUnawaitedAsyncCreate,
      hasObservers: rootHasObservers,
      emitChildScopes: options.emitChildScopes === true || graph.customScopes.length > 0,
      emitPluginRegistry,
      emitOverrides,
      useLiteScope,
      startupTasks: graph.startupTasks ?? [],
      startupPhaseHandlers: graph.startupPhaseHandlers,
      startupErrorHandlerBeanId: graph.startupErrorHandlerBeanId
    };
    const lines: string[] = [];

    this.importPlanner.emitHeaderImports(lines, graph, orderedBeans, {
      outputDir,
      extSuffix,
      emitPluginRegistry,
      useLiteScope
    });
    lines.push('');

    this.surfaceEmitter.emitExternalsAndOverridesInterfaces(lines, rootSurface);
    this.surfaceEmitter.emitModuleTokens(lines, graph, beanMetaMap, orderedBeans);
    this.surfaceEmitter.emitScopeFactory(lines, rootSurface);

    for (const meta of orderedBeans) {
      if (meta.bean.decorator) {
        this.beanResolverEmitter.emitDecoratorFactoryFunction(lines, prefix, meta, beanMetaMap);
        lines.push('');
        continue;
      }
      if (meta.bean.assistedTarget === true) {
        this.beanResolverEmitter.emitAssistedTargetHelperFunction(lines, prefix, meta, beanMetaMap);
        lines.push('');
        continue;
      }
      if (!meta.bean.asyncOnly) {
        this.beanResolverEmitter.emitBeanResolverFunction(lines, meta, { prefix, beanMetaMap, emitOverrides });
        lines.push('');
      }
      if (meta.bean.needsAsyncResolver) {
        this.beanResolverEmitter.emitAsyncBeanResolverFunction(lines, meta, {
          prefix,
          beanMetaMap,
          emitOverrides,
          outputDir,
          extSuffix
        });
        lines.push('');
      }
    }

    this.interfaceAndObserverEmitter.emitInterfaceResolvers(lines, graph, { prefix, beanMetaMap, emitOverrides });
    this.interfaceAndObserverEmitter.emitObserversRegistrationFn(lines, rootSurface, beanMetaMap);
    this.surfaceEmitter.emitContainerFacade(lines, rootSurface, beanMetaMap);

    for (const slice of graph.slices) {
      lines.push('');
      const sliceOrderedBeans = slice.beanIds.map(id => beanMetaMap.get(id) as BeanSymbolNames);
      const sliceHasCustomScopes =
        options.emitChildScopes === true ||
        slice.scopedExternals.size > 0 ||
        sliceOrderedBeans.some(m => m.bean.scope !== 'singleton' && m.bean.scope !== 'dependent');
      const sliceSurface: EmittedContainerSurface = {
        prefix: slice.name,
        rootPrefix: prefix,
        externals: slice.externals,
        scopedExternals: slice.scopedExternals,
        exposedInterfaces: slice.exposedInterfaces,
        orderedBeans: sliceOrderedBeans,
        hasEagerAsyncLifecycle: slice.hasEagerAsyncLifecycle,
        allowUnawaitedAsyncCreate,
        hasObservers: this.interfaceAndObserverEmitter.hasSurfaceObservers(sliceOrderedBeans),
        emitChildScopes: sliceHasCustomScopes,
        emitPluginRegistry,
        emitOverrides,
        useLiteScope,
        startupTasks: slice.startupTasks ?? [],
        startupPhaseHandlers: slice.startupPhaseHandlers,
        startupErrorHandlerBeanId: slice.startupErrorHandlerBeanId
      };
      this.surfaceEmitter.emitExternalsAndOverridesInterfaces(lines, sliceSurface);
      this.surfaceEmitter.emitScopeFactory(lines, sliceSurface);
      this.interfaceAndObserverEmitter.emitObserversRegistrationFn(lines, sliceSurface, beanMetaMap);
      this.surfaceEmitter.emitContainerFacade(lines, sliceSurface, beanMetaMap);
    }

    return `${lines.join('\n').trimEnd()}\n`;
  }
}
