/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  assertSafePropertyKey,
  type CdiAngularPluginConfig,
  type CdiExtension,
  type CdiPluginConfigs,
  DEFAULT_CONTAINER_OUTPUT,
  type ImportExtensionMode,
  normalizeRootPath,
  resolveWithinBoundary,
  type ValidatedBeanGraph,
  type ValidationContext
} from '@sateen/cdi/codegen';
import { AngularBridgeEmitter } from './angular-bridge-emitter';
import { AngularContractScanner } from './angular-contract-scanner';

/**
 * Default relative path written by {@link AngularCdiExtension} when `CdiConfig.output` and `angular.output` are omitted.
 */
export const DEFAULT_ANGULAR_CONTAINER_OUTPUT = 'src/cdi-container.ng.gen.ts';

/**
 * Options accepted by {@link createAngularCdiExtension} and {@link generateAngularBridge}.
 */
export type AngularCdiExtensionOptions = CdiAngularPluginConfig & {
  /**
   * Optional explicit project root directory override.
   */
  readonly rootDir?: string;

  /**
   * Optional explicit `.gen.ts` container output path used to compute relative imports.
   */
  readonly containerOutputPath?: string;

  /**
   * Optional container symbol prefix override (`'App'`).
   */
  readonly containerPrefix?: string;

  /**
   * Optional import extension rewrite policy (`'auto'`, `'none'`, `'.js'`, or `'.ts'`).
   */
  readonly importExtension?: ImportExtensionMode;

  /**
   * Whether the project's `tsconfig.json` prefers `.js` specifiers.
   */
  readonly prefersJsExtension?: boolean;
};

/**
 * Emitted file summary returned by {@link generateAngularBridge}.
 */
export type GeneratedAngularBridgeFile = {
  /**
   * Canonical absolute path of the emitted `.ng.gen.ts` file.
   */
  readonly outputPath: string;

  /**
   * Emitted TypeScript source code.
   */
  readonly code: string;

  /**
   * True when written to disk (`false` when unchanged or `readOnlyCheck` is active).
   */
  readonly written: boolean;
};

function stripTrailingPathSeparators(targetPath: string): string {
  return targetPath.replace(/[\\/]+$/, '');
}

function isChunkedContainerOutput(containerOutputPath: string): boolean {
  const trimmed = stripTrailingPathSeparators(containerOutputPath);
  return path.basename(trimmed) === 'index.gen.ts' || !trimmed.endsWith('.ts');
}

function resolveContainerBundleDir(containerOutputPath: string): string {
  const trimmed = stripTrailingPathSeparators(containerOutputPath);
  return path.basename(trimmed) === 'index.gen.ts' ? path.dirname(trimmed) : trimmed;
}

function allocateSliceKebabSlug(name: string, usedSlugs: Set<string>): string {
  const normalized = name
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const baseSlug = normalized.length > 0 ? normalized : 'slice';
  let candidate = baseSlug;
  let suffix = 2;
  while (usedSlugs.has(candidate)) {
    candidate = `${baseSlug}-${suffix++}`;
  }
  usedSlugs.add(candidate);
  return candidate;
}

/**
 * Derives the target `.ng.gen.ts` path from `containerOutputPath` (colocating `<outputDir>/angular.ng.gen.ts` when targeting a `.cdi` chunk directory or `index.gen.ts`, swapping `.gen.ts` -> `.ng.gen.ts` for standalone single-file outputs, or honoring an explicit `angularConfig.output` override).
 *
 * @param containerOutputPath - Configured or default `.gen.ts` container file or `.cdi` directory path.
 * @param angularConfig - Optional `@sateen/plugin-angular` configuration block.
 */
export function deriveAngularOutputPath(containerOutputPath: string, angularConfig?: CdiAngularPluginConfig): string {
  if (angularConfig?.output !== undefined) {
    return angularConfig.output;
  }
  if (isChunkedContainerOutput(containerOutputPath)) {
    const bundleDir = resolveContainerBundleDir(containerOutputPath);
    return bundleDir === '.' ? 'angular.ng.gen.ts' : `${bundleDir}/angular.ng.gen.ts`;
  }
  if (containerOutputPath.endsWith('.gen.ts')) {
    return `${containerOutputPath.slice(0, -'.gen.ts'.length)}.ng.gen.ts`;
  }
  return `${containerOutputPath.slice(0, -'.ts'.length)}.ng.gen.ts`;
}

function writeFileIfChanged(targetPath: string, code: string, readOnlyCheck: boolean): boolean {
  if (readOnlyCheck) {
    return false;
  }
  const existing = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, 'utf8') : undefined;
  if (existing === code) {
    return false;
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, code, 'utf8');
  return true;
}

/**
 * Synthesizes primary and optional per-slice `.ng.gen.ts` Angular DI bridge files from a `ValidatedBeanGraph`.
 *
 * @param graph - Validated CDI dependency graph.
 * @param options - Root directory, output path, slice output overrides, and import extension settings.
 * @param readOnlyCheck - When `true`, synthesizes code in memory without mutating disk.
 */
export function generateAngularBridge(
  graph: ValidatedBeanGraph,
  options?: AngularCdiExtensionOptions,
  readOnlyCheck = false
): readonly GeneratedAngularBridgeFile[] {
  if (options?.enabled === false) {
    return [];
  }
  const resolvedOptions = options ?? {};
  const rootDir = normalizeRootPath(resolvedOptions.rootDir ?? process.cwd());
  const rawContainerAbs = resolveWithinBoundary(
    rootDir,
    resolvedOptions.containerOutputPath ?? DEFAULT_CONTAINER_OUTPUT,
    [rootDir]
  );
  const directoryMode = isChunkedContainerOutput(rawContainerAbs);
  const containerDirAbs = resolveContainerBundleDir(rawContainerAbs);
  const containerOutputAbs = directoryMode ? path.join(containerDirAbs, 'index.gen.ts') : rawContainerAbs;
  const derivedNgOutput = deriveAngularOutputPath(rawContainerAbs, resolvedOptions);
  const primaryNgAbs = resolveWithinBoundary(rootDir, derivedNgOutput, [rootDir]);

  const scanner = new AngularContractScanner();
  const emitter = new AngularBridgeEmitter();
  const prefix = resolvedOptions.containerPrefix ?? 'App';
  const scanned = scanner.scanGraph(graph, prefix, rootDir);

  const sliceOutputsMap = resolvedOptions.sliceOutputs ?? {};
  const dedicatedSliceFiles = new Map<string, string>();
  for (const [sliceName, relPath] of Object.entries(sliceOutputsMap)) {
    assertSafePropertyKey(sliceName);
    dedicatedSliceFiles.set(sliceName, resolveWithinBoundary(rootDir, relPath, [rootDir]));
  }
  if (directoryMode && resolvedOptions.output === undefined) {
    const usedSliceSlugs = new Set<string>();
    for (const slice of scanned.slices) {
      if (!dedicatedSliceFiles.has(slice.prefix)) {
        const slug = allocateSliceKebabSlug(slice.prefix, usedSliceSlugs);
        dedicatedSliceFiles.set(slice.prefix, path.join(containerDirAbs, 'slices', `${slug}.ng.gen.ts`));
      }
    }
  }

  const inlineSlices = scanned.slices.filter(slice => !dedicatedSliceFiles.has(slice.prefix));
  const primarySurfaces = [scanned.root, ...inlineSlices];
  const primaryCode = emitter.emitModule(primarySurfaces, {
    angularOutputFilePath: primaryNgAbs,
    containerOutputFilePath: containerOutputAbs,
    importExtension: resolvedOptions.importExtension,
    prefersJsExtension: resolvedOptions.prefersJsExtension
  });

  const outputs: GeneratedAngularBridgeFile[] = [
    {
      outputPath: primaryNgAbs,
      code: primaryCode,
      written: writeFileIfChanged(primaryNgAbs, primaryCode, readOnlyCheck)
    }
  ];

  for (const slice of scanned.slices) {
    const dedicatedAbs = dedicatedSliceFiles.get(slice.prefix);
    if (dedicatedAbs === undefined) {
      continue;
    }
    const sliceCode = emitter.emitModule([slice], {
      angularOutputFilePath: dedicatedAbs,
      containerOutputFilePath: containerOutputAbs,
      importExtension: resolvedOptions.importExtension,
      prefersJsExtension: resolvedOptions.prefersJsExtension
    });
    outputs.push({
      outputPath: dedicatedAbs,
      code: sliceCode,
      written: writeFileIfChanged(dedicatedAbs, sliceCode, readOnlyCheck)
    });
  }

  return outputs;
}

/**
 * Build-compatible `CdiExtension` emitting `cdi-container.ng.gen.ts` (and optional slice modules) during `sateen generate` and `sateen watch`.
 */
export class AngularCdiExtension implements CdiExtension {
  public readonly name = '@sateen/plugin-angular/codegen';

  public constructor(private readonly options: AngularCdiExtensionOptions = {}) {}

  public validation(context: ValidationContext): void {
    const mergedAngular: CdiAngularPluginConfig = {
      ...context.angularConfig,
      ...context.plugins?.angular
    };
    const enabled = this.options.enabled ?? mergedAngular.enabled ?? true;
    if (!enabled) {
      return;
    }
    if (context.parsedFiles !== undefined && context.resolver !== undefined) {
      const violations = new AngularContractScanner().findBarrelExportTypeViolations(
        context.graph,
        context.parsedFiles,
        context.resolver
      );
      if (violations.length > 0) {
        for (const violation of violations) {
          context.addDeploymentError(violation.message, {
            code: 'CONFIGURATION_ERROR',
            location: violation.location
          });
        }
        return;
      }
    }
    generateAngularBridge(
      context.graph,
      {
        enabled: true,
        rootDir: this.options.rootDir ?? context.rootDir,
        containerOutputPath: this.options.containerOutputPath ?? context.outputPath,
        containerPrefix: this.options.containerPrefix ?? context.containerPrefix,
        importExtension: this.options.importExtension ?? context.importExtension,
        prefersJsExtension: this.options.prefersJsExtension ?? context.prefersJsExtension,
        output: this.options.output ?? mergedAngular.output,
        sliceOutputs: this.options.sliceOutputs ?? mergedAngular.sliceOutputs
      },
      context.readOnlyCheck === true
    );
  }
}

/**
 * Creates a programmatic {@link AngularCdiExtension} for `CdiConfig.extensions`.
 *
 * @param options - Optional Angular bridge output and slice configuration.
 */
export function createAngularCdiExtension(options: AngularCdiExtensionOptions = {}): CdiExtension {
  return new AngularCdiExtension(options);
}

/**
 * Auto-discovery entrypoint invoked by `@sateen/cdi` when `@sateen/plugin-angular` (`"cdiExtension": "./dist/codegen.cjs"`) is installed in `package.json`.
 *
 * @param context - Project root, output path, prefix, import extension, and `angular` / `plugins.angular` config block forwarded by `@sateen/cdi`.
 */
export function createAutoDiscoveredCdiExtension(context: {
  readonly rootDir: string;
  readonly outputPath?: string;
  readonly containerPrefix?: string;
  readonly importExtension?: ImportExtensionMode;
  readonly prefersJsExtension?: boolean;
  readonly angularConfig?: CdiAngularPluginConfig;
  readonly plugins?: Readonly<CdiPluginConfigs> & Readonly<Record<string, unknown>>;
}): CdiExtension {
  const mergedAngular: CdiAngularPluginConfig = {
    ...context.angularConfig,
    ...context.plugins?.angular
  };
  return new AngularCdiExtension({
    rootDir: context.rootDir,
    containerOutputPath: context.outputPath,
    containerPrefix: context.containerPrefix,
    importExtension: context.importExtension,
    prefersJsExtension: context.prefersJsExtension,
    ...mergedAngular
  });
}
