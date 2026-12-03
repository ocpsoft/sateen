/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type {
  CdiBuilderDelegateSpec,
  CdiEsbuildPluginFactoryFn,
  CdiWebpackConfigTransformFn,
  EsbuildPluginLike,
  WebpackConfigurationLike
} from './builder-contracts';

function isObjectRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null;
}

function isEsbuildPluginLike(value: unknown): value is EsbuildPluginLike {
  return isObjectRecord(value) && typeof value.name === 'string' && typeof value.setup === 'function';
}

function isPromiseLike<ValueType>(value: ValueType | Promise<ValueType>): value is Promise<ValueType> {
  return isObjectRecord(value) && typeof (value as { readonly then?: unknown }).then === 'function';
}

/**
 * Chains an optional synchronous or asynchronous Webpack configuration transform onto `current`
 * while keeping purely synchronous pipelines synchronous.
 *
 * @param current - Current Webpack configuration object or pending `Promise`.
 * @param next - Optional downstream configuration transform.
 */
export function chainWebpackTransform(
  current: WebpackConfigurationLike | Promise<WebpackConfigurationLike>,
  next: ((config: WebpackConfigurationLike) => WebpackConfigurationLike | Promise<WebpackConfigurationLike>) | undefined
): WebpackConfigurationLike | Promise<WebpackConfigurationLike> {
  if (next === undefined) {
    return current;
  }
  if (isPromiseLike(current)) {
    return current.then(next);
  }
  return next(current);
}

/**
 * Options passed to {@link CustomBuilderExtensionResolver.loadEsbuildPlugins}.
 */
export type LoadEsbuildPluginsOptions = {
  /**
   * Standard Angular CLI builder options forwarded to plugin factory functions.
   */
  readonly angularOptions: Record<string, unknown>;
};

/**
 * Resolves declarative `cdi.delegate`, `cdi.webpackConfig`, and `cdi.esbuildPlugins` entries configured in
 * `angular.json` or `project.json` relative to an Angular workspace root.
 */
export class CustomBuilderExtensionResolver {
  private readonly resolvedRoot: string;
  private readonly workspaceRequire: NodeRequire;

  /**
   * Creates a {@link CustomBuilderExtensionResolver} anchored to `workspaceRoot`.
   *
   * @param workspaceRoot - Absolute Angular workspace root directory.
   */
  public constructor(workspaceRoot: string) {
    this.resolvedRoot = path.resolve(workspaceRoot);
    this.workspaceRequire = createRequire(path.join(this.resolvedRoot, 'package.json'));
  }

  /**
   * Resolves a custom Angular builder execution function from either an Architect `'@scope/pkg:builderName'` string
   * or an explicit `{ module, export? }` module reference, automatically unwrapping `@angular-devkit/architect` `Builder` handlers.
   *
   * @param spec - Declarative builder delegate target or module reference.
   */
  public resolveDelegate<FnType>(spec: CdiBuilderDelegateSpec): FnType {
    if (typeof spec === 'string') {
      return this.resolveArchitectTargetString<FnType>(spec);
    }
    const loaded = this.loadWorkspaceModule(spec.module);
    const label = spec.export !== undefined ? `${spec.module}#${spec.export}` : spec.module;
    return this.unwrapBuilderCandidate<FnType>(this.extractExportedCandidate(loaded, spec.export), label);
  }

  /**
   * Loads a synchronous or asynchronous `(config, options) => config` Webpack configuration transform module.
   *
   * @param modulePath - Workspace-relative file path or npm package specifier.
   */
  public loadWebpackConfigTransform(modulePath: string): CdiWebpackConfigTransformFn {
    const loaded = this.loadWorkspaceModule(modulePath);
    const candidate = this.extractExportedCandidate(loaded, undefined);
    if (typeof candidate !== 'function') {
      throw new Error(
        `[CDI:INVALID_WEBPACK_CONFIG_TRANSFORM] Module '${modulePath}' configured in 'cdi.webpackConfig' must export a '(config, options) => config' function.`
      );
    }
    return candidate as CdiWebpackConfigTransformFn;
  }

  /**
   * Loads one or more `esbuild` plugins from workspace-relative paths or npm package specifiers, accepting either
   * direct `{ name, setup(build) }` plugin objects or `(options) => plugin` factory functions.
   *
   * @param pluginSpecs - Ordered module specifiers from `cdi.esbuildPlugins`.
   * @param options - Forwarded Angular CLI target options.
   */
  public loadEsbuildPlugins(
    pluginSpecs: readonly string[],
    options: LoadEsbuildPluginsOptions
  ): readonly EsbuildPluginLike[] {
    const plugins: EsbuildPluginLike[] = [];
    for (const spec of pluginSpecs) {
      const loaded = this.loadWorkspaceModule(spec);
      const candidate = this.extractExportedCandidate(loaded, undefined);
      const produced =
        typeof candidate === 'function' ? (candidate as CdiEsbuildPluginFactoryFn)(options.angularOptions) : candidate;
      if (!isEsbuildPluginLike(produced)) {
        throw new Error(
          `[CDI:INVALID_ESBUILD_PLUGIN] Module '${spec}' configured in 'cdi.esbuildPlugins' must export an esbuild plugin '{ name, setup(build) }' or a factory function returning one.`
        );
      }
      plugins.push(produced);
    }
    return plugins;
  }

  private resolveArchitectTargetString<FnType>(spec: string): FnType {
    const colonIdx = spec.indexOf(':');
    if (colonIdx <= 0 || colonIdx === spec.length - 1) {
      throw new Error(
        `[CDI:INVALID_BUILDER_DELEGATE] Invalid builder delegate string '${spec}'. Expected '<package>:<builderName>' (for example '@nx/angular:webpack-browser') or '{ module, export? }'.`
      );
    }
    const packageName = spec.slice(0, colonIdx);
    const builderName = spec.slice(colonIdx + 1);

    let pkgJsonPath: string;
    try {
      pkgJsonPath = this.workspaceRequire.resolve(`${packageName}/package.json`);
    } catch {
      throw new Error(
        `[CDI:BUILDER_DELEGATE_NOT_FOUND] Could not resolve builder package '${packageName}/package.json' from workspace '${this.resolvedRoot}' for delegate '${spec}'.`
      );
    }

    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
      readonly builders?: unknown;
    };
    if (typeof pkgJson.builders !== 'string') {
      throw new Error(
        `[CDI:INVALID_BUILDER_DELEGATE] Package '${packageName}' does not declare a "builders" manifest in '${pkgJsonPath}'.`
      );
    }

    const buildersManifestPath = path.resolve(path.dirname(pkgJsonPath), pkgJson.builders);
    const manifest = JSON.parse(fs.readFileSync(buildersManifestPath, 'utf8')) as {
      readonly builders: Readonly<Record<string, { readonly implementation?: string } | undefined>>;
    };
    const implementation = manifest.builders[builderName]?.implementation;
    if (typeof implementation !== 'string') {
      throw new Error(
        `[CDI:BUILDER_DELEGATE_NOT_FOUND] Builder '${builderName}' was not found in '${buildersManifestPath}' for delegate '${spec}'.`
      );
    }

    const hashIdx = implementation.indexOf('#');
    const relImplPath = hashIdx === -1 ? implementation : implementation.slice(0, hashIdx);
    const exportName = hashIdx === -1 ? undefined : implementation.slice(hashIdx + 1);
    const absImplPath = path.resolve(path.dirname(buildersManifestPath), relImplPath);
    const loaded = this.workspaceRequire(absImplPath) as unknown;
    return this.unwrapBuilderCandidate<FnType>(this.extractExportedCandidate(loaded, exportName), spec);
  }

  private loadWorkspaceModule(specifier: string): unknown {
    const resolvedTarget =
      specifier.startsWith('.') || path.isAbsolute(specifier) ? path.resolve(this.resolvedRoot, specifier) : specifier;
    return this.workspaceRequire(resolvedTarget) as unknown;
  }

  private extractExportedCandidate(loadedModule: unknown, exportName: string | undefined): unknown {
    if (exportName !== undefined) {
      return (loadedModule as Readonly<Record<string, unknown>>)[exportName];
    }
    if (isObjectRecord(loadedModule) && 'default' in loadedModule) {
      return loadedModule.default;
    }
    return loadedModule;
  }

  private unwrapBuilderCandidate<FnType>(candidate: unknown, label: string): FnType {
    if (typeof candidate === 'function') {
      return candidate as FnType;
    }
    if (isObjectRecord(candidate) && typeof candidate.handler === 'function') {
      return candidate.handler as FnType;
    }
    throw new Error(
      `[CDI:INVALID_BUILDER_DELEGATE] Resolved builder delegate '${label}' must export a callable builder function or an '@angular-devkit/architect' Builder handler.`
    );
  }
}
