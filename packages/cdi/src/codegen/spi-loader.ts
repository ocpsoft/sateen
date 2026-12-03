/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TsAstSourceParser } from './ast-parser';
import { WorkspaceFileScanner } from './file-scanner';
import type { ValidatedBeanGraph } from './graph-builder';
import type {
  CdiAngularPluginConfig,
  CdiExtension,
  CdiMcpPluginConfig,
  CdiPluginConfigs,
  ExternalDependencyConfig,
  GenerateSpiManifestOptions,
  GenerateSpiManifestResult,
  ImportExtensionMode,
  ParsedSourceFile,
  ServiceProviderDescriptor,
  SymbolId,
  ValidationExecutionOptions
} from './models';
import type { WorkspaceModuleResolver } from './module-resolver';
import { ExtensionPipelineRunner } from './spi/extension-pipeline-runner';
import { ServiceProviderSynthesizer } from './spi/service-provider-synthesizer';
import {
  deserializeParsedSourceFile,
  SpiManifestCompiler,
  serializeParsedSourceFile
} from './spi/spi-manifest-compiler';

export { deserializeParsedSourceFile, serializeParsedSourceFile };

const defaultManifestCompiler = new SpiManifestCompiler(new WorkspaceFileScanner());
const defaultServiceProviderSynthesizer = new ServiceProviderSynthesizer();
const defaultExtensionPipelineRunner = new ExtensionPipelineRunner();

/**
 * Input configuration for {@link prepareSpiAndExtensions}.
 */
export type PrepareSpiAndExtensionsOptions = {
  /**
   * Canonical project root directory.
   */
  readonly rootDir: string;

  /**
   * Active workspace module resolver.
   */
  readonly resolver: WorkspaceModuleResolver;

  /**
   * Active AST source parser.
   */
  readonly parser: TsAstSourceParser;

  /**
   * Initially scanned workspace source files.
   */
  readonly initialParsedFiles: readonly ParsedSourceFile[];

  /**
   * Explicit SPI package names or `cdi-spi.json` paths.
   */
  readonly spiPackages?: readonly string[];

  /**
   * Whether to scan `<rootDir>/package.json` `dependencies` for `cdi-spi.json` manifests.
   */
  readonly autoDiscoverPackages: boolean;

  /**
   * Whether to automatically load `<rootDir>/cdi.services.json` if present.
   */
  readonly loadServicesJson: boolean;

  /**
   * Programmatic `ServiceProviderDescriptor` entries.
   */
  readonly services?: readonly ServiceProviderDescriptor[];

  /**
   * Programmatic external dependency slots.
   */
  readonly externals?: readonly ExternalDependencyConfig[];

  /**
   * Build-compatible `CdiExtension` plugins.
   */
  readonly extensions?: readonly CdiExtension[];

  /**
   * Optional canonical `.gen.ts` output path forwarded to auto-discovered buildgen extensions.
   */
  readonly outputPath?: string;

  /**
   * Optional container symbol prefix forwarded to auto-discovered buildgen extensions.
   */
  readonly containerPrefix?: string;

  /**
   * Optional import extension rewrite policy forwarded to auto-discovered buildgen extensions.
   */
  readonly importExtension?: ImportExtensionMode;

  /**
   * Whether the project's `tsconfig.json` prefers `.js` specifiers (`node16` / `nodenext`).
   */
  readonly prefersJsExtension?: boolean;

  /**
   * Optional `@sateen/mcp` settings forwarded to auto-discovered buildgen extensions.
   */
  readonly mcpConfig?: CdiMcpPluginConfig;

  /**
   * Optional `@sateen/plugin-angular` settings forwarded to auto-discovered buildgen extensions.
   */
  readonly angularConfig?: CdiAngularPluginConfig;

  /**
   * Optional open plugin configuration map forwarded to auto-discovered buildgen extensions.
   */
  readonly plugins?: Readonly<CdiPluginConfigs> & Readonly<Record<string, unknown>>;

  /**
   * True when invoked inside a non-mutating `checkFreshness()` (`sateen check`) or `ts-plugin` pass so extensions skip disk writes.
   */
  readonly readOnlyCheck?: boolean;

  /**
   * Optional in-memory source text overlays keyed by canonical file path when invoked inside `ts-plugin` on unsaved editor buffers.
   */
  readonly fileOverlays?: ReadonlyMap<string, string>;
};

/**
 * Output of {@link prepareSpiAndExtensions} ready to pass into `BeanGraphBuilder.build`.
 */
export type PreparedSpiEnvironment = {
  /**
   * Combined and enhanced workspace + SPI + service-provider {@link ParsedSourceFile}s.
   */
  readonly parsedFiles: readonly ParsedSourceFile[];

  /**
   * Combined programmatic and extension-discovered external dependency configs.
   */
  readonly externals: readonly ExternalDependencyConfig[];

  /**
   * All class {@link SymbolId}s contributed by SPI packages or `ServiceProviderDescriptor`s.
   */
  readonly injectedSymbolIds: ReadonlySet<SymbolId>;

  /**
   * Resolved on-disk package root directories keyed by SPI `packageName`.
   */
  readonly spiPackageDirs: ReadonlyMap<string, string>;

  /**
   * Explicit and auto-discovered `CdiExtension` instances active for this compilation pass.
   */
  readonly effectiveExtensions: readonly CdiExtension[];
};

/**
 * Scans a library or plugin package's TypeScript sources and emits a pre-parsed `cdi-spi.json` Service Provider Interface manifest.
 *
 * @param options - Manifest compilation options.
 */
export function generateSpiManifest(options: GenerateSpiManifestOptions = {}): GenerateSpiManifestResult {
  return defaultManifestCompiler.compile(options);
}

/**
 * Loads SPI manifests, `cdi.services.json` / `ServiceProviderDescriptor` bindings, and runs `CdiExtension` `discovery` and `enhancement` phases.
 *
 * @param options - SPI and extension preparation inputs.
 */
export function prepareSpiAndExtensions(options: PrepareSpiAndExtensionsOptions): PreparedSpiEnvironment {
  const { rootDir, resolver, parser } = options;
  const filesByPath = new Map<string, ParsedSourceFile>();
  for (const file of options.initialParsedFiles) {
    filesByPath.set(file.filePath, file);
  }

  const spiSpecs: string[] = [...(options.spiPackages ?? [])];
  if (options.autoDiscoverPackages) {
    for (const autoPath of defaultExtensionPipelineRunner.autoDiscoverInstalledSpiManifests(rootDir)) {
      spiSpecs.push(autoPath);
    }
  }

  const serviceDescs: ServiceProviderDescriptor[] = [...(options.services ?? [])];
  if (options.loadServicesJson) {
    for (const item of defaultServiceProviderSynthesizer.loadServicesJson(rootDir)) {
      serviceDescs.push(item);
    }
  }

  const externalsList: ExternalDependencyConfig[] = [...(options.externals ?? [])];
  const effectiveExtensions: CdiExtension[] = [...(options.extensions ?? [])];
  if (options.autoDiscoverPackages) {
    const seenExtensionNames = new Set<string>(effectiveExtensions.map(ext => ext.name));
    for (const autoExt of defaultExtensionPipelineRunner.autoDiscoverInstalledExtensions(rootDir, {
      rootDir,
      outputPath: options.outputPath,
      containerPrefix: options.containerPrefix,
      importExtension: options.importExtension,
      prefersJsExtension: options.prefersJsExtension,
      mcpConfig: options.mcpConfig,
      angularConfig: options.angularConfig,
      plugins: options.plugins,
      readOnlyCheck: options.readOnlyCheck,
      fileOverlays: options.fileOverlays
    })) {
      if (!seenExtensionNames.has(autoExt.name)) {
        seenExtensionNames.add(autoExt.name);
        effectiveExtensions.push(autoExt);
      }
    }
  }

  defaultExtensionPipelineRunner.runDiscovery(effectiveExtensions, serviceDescs, externalsList, spiSpecs, {
    rootDir,
    outputPath: options.outputPath,
    containerPrefix: options.containerPrefix,
    importExtension: options.importExtension,
    prefersJsExtension: options.prefersJsExtension,
    plugins: options.plugins,
    readOnlyCheck: options.readOnlyCheck,
    fileOverlays: options.fileOverlays
  });

  const injectedSymbolIds = new Set<SymbolId>();
  const spiPackageDirs = new Map<string, string>();
  const loadedSpiPackages = new Set<string>();

  defaultExtensionPipelineRunner.loadSpiManifests(
    rootDir,
    spiSpecs,
    resolver,
    filesByPath,
    loadedSpiPackages,
    spiPackageDirs,
    injectedSymbolIds
  );

  for (const desc of serviceDescs) {
    defaultServiceProviderSynthesizer.applyDescriptor(
      rootDir,
      resolver,
      parser,
      filesByPath,
      loadedSpiPackages,
      injectedSymbolIds,
      desc
    );
  }

  defaultExtensionPipelineRunner.runEnhancement(filesByPath, resolver, effectiveExtensions, rootDir);

  return {
    parsedFiles: [...filesByPath.values()],
    externals: externalsList,
    injectedSymbolIds,
    spiPackageDirs,
    effectiveExtensions
  };
}

/**
 * Executes Phase 3 (`validation`) across all registered {@link CdiExtension}s and throws `CdiDeploymentError` if any violation was recorded.
 *
 * @param graph - Validated bean graph produced by `BeanGraphBuilder`.
 * @param extensions - Registered build-compatible extensions.
 * @param executionOptions - Optional project root, prefix, and read-only freshness check flags.
 */
export function runValidationExtensions(
  graph: ValidatedBeanGraph,
  extensions?: readonly CdiExtension[],
  executionOptions?: ValidationExecutionOptions
): void {
  defaultExtensionPipelineRunner.runValidation(graph, extensions, executionOptions);
}
