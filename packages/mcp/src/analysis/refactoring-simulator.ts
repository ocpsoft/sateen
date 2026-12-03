/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { CdiDeploymentError } from '@sateen/cdi';
import {
  BeanGraphBuilder,
  type CdiConfig,
  type CdiExtension,
  DEFAULT_CONTAINER_OUTPUT,
  loadProjectConfig,
  normalizeRootPath,
  prepareSpiAndExtensions,
  resolveWithinBoundary,
  runValidationExtensions,
  TsAstSourceParser,
  TypeCheckerFallbackResolver,
  type ValidatedBeanGraph,
  WorkspaceFileScanner,
  WorkspaceModuleResolver
} from '@sateen/cdi/codegen';
import type { RefactoringSimulationInput, RefactoringSimulationResult } from '../models';
import { formatRootRelativePosixPath } from '../security/path-guard';

/**
 * Compiles a project's `ValidatedBeanGraph` purely in memory without writing `.gen.ts` or AST cache files to disk.
 */
export function buildProjectGraphInMemory(
  rawRootDir: string,
  configOverrides: CdiConfig = {},
  extraExtensions: readonly CdiExtension[] = []
): {
  /**
   * Canonicalized workspace root directory.
   */
  readonly rootDir: string;
  /**
   * Merged effective `@sateen` configuration.
   */
  readonly effectiveConfig: CdiConfig;
  /**
   * Validated in-memory bean dependency graph.
   */
  readonly graph: ValidatedBeanGraph;
} {
  const rootDir = normalizeRootPath(rawRootDir);
  const effectiveConfig = loadProjectConfig(rootDir, configOverrides);
  const scanEntries = effectiveConfig.scan ?? ['src'];
  const scanPaths = scanEntries.map(entry => resolveWithinBoundary(rootDir, entry, [rootDir]));
  const outputPath = resolveWithinBoundary(rootDir, effectiveConfig.output ?? DEFAULT_CONTAINER_OUTPUT, [rootDir]);

  const scanner = new WorkspaceFileScanner();
  const parser = new TsAstSourceParser();
  const resolver = new WorkspaceModuleResolver(rootDir, parser, effectiveConfig.tsconfig, scanPaths);
  const typeChecker = new TypeCheckerFallbackResolver();
  const graphBuilder = new BeanGraphBuilder(resolver);

  const scanned = scanner.scanFilesWithStats(scanPaths, { excludedFilePath: outputPath });
  const initialFiles = scanned.map(entry => parser.parseFile(entry.filePath, fs.readFileSync(entry.filePath, 'utf8')));
  for (const parsed of initialFiles) {
    resolver.registerParsedFile(parsed);
  }

  const typeResolved = typeChecker.resolveIfNeeded(initialFiles, resolver, {
    rootDir,
    tsconfigPath: effectiveConfig.tsconfig,
    mode: effectiveConfig.typeResolution ?? 'hybrid'
  });

  const combinedExtensions = [...(effectiveConfig.extensions ?? []), ...extraExtensions];
  const prepared = prepareSpiAndExtensions({
    rootDir,
    resolver,
    parser,
    initialParsedFiles: typeResolved.files,
    spiPackages: effectiveConfig.spiPackages,
    autoDiscoverPackages: effectiveConfig.autoDiscoverPackages ?? true,
    loadServicesJson: true,
    services: effectiveConfig.services,
    externals: effectiveConfig.externals,
    extensions: combinedExtensions
  });

  const graph = graphBuilder.build(prepared.parsedFiles, {
    discoveryMode: effectiveConfig.discoveryMode,
    defaultUnannotatedScope: effectiveConfig.defaultUnannotatedScope,
    programmaticExternals: prepared.externals,
    entrypoints: effectiveConfig.entrypoints,
    containerPrefix: effectiveConfig.containerPrefix,
    resolveTypeProgram: () =>
      typeChecker.getOrCreateProgram(prepared.parsedFiles, {
        rootDir,
        tsconfigPath: effectiveConfig.tsconfig
      })
  });

  runValidationExtensions(graph, combinedExtensions);
  return { rootDir, effectiveConfig, graph };
}

/**
 * Formats a `CdiDeploymentError` into a clean LLM-facing diagnostic record.
 */
export function formatDeploymentErrorRecord(
  error: CdiDeploymentError,
  rootDir: string
): NonNullable<RefactoringSimulationResult['deploymentError']> {
  const source =
    error.location !== undefined
      ? `${formatRootRelativePosixPath(rootDir, error.location.filePath)}@${error.location.start}`
      : undefined;
  return {
    code: error.code,
    message: error.message,
    source
  };
}

/**
 * Executes non-mutating, in-memory `@Lazy()`, `@Vetoed()`, and `@ContainerRoot` slice what-if simulations.
 */
export class InMemoryRefactoringSimulator {
  /**
   * Compares baseline vs. simulated CDI dependency graphs without modifying any source or `.gen.ts` files on disk.
   */
  public simulate(
    rawRootDir: string,
    baseConfig: CdiConfig,
    input: RefactoringSimulationInput
  ): RefactoringSimulationResult {
    const rootDir = normalizeRootPath(rawRootDir);
    try {
      const baseline = buildProjectGraphInMemory(rootDir, baseConfig).graph;
      const baselineEagerIds = new Set<string>();
      for (const [id, bean] of baseline.beans.entries()) {
        if (!bean.asyncOnly) {
          baselineEagerIds.add(id);
        }
      }

      const markLazySet = new Set<string>(input.markLazy ?? []);
      const vetoSet = new Set<string>(input.vetoBeans ?? []);

      const simExtension: CdiExtension = {
        name: '@sateen/mcp-simulator',
        enhancement(ctx): void {
          for (const bean of ctx.getBeans()) {
            if (vetoSet.has(bean.className)) {
              bean.veto();
            } else if (markLazySet.has(bean.className)) {
              bean.markLazy(true);
            }
          }
        }
      };

      const simEntrypoints =
        input.sliceRoots !== undefined && input.sliceRoots.length > 0
          ? {
              ...(baseConfig.entrypoints ?? {}),
              McpSimulatedSlice: input.sliceRoots
            }
          : baseConfig.entrypoints;

      const simulated = buildProjectGraphInMemory(
        rootDir,
        {
          ...baseConfig,
          entrypoints: simEntrypoints
        },
        [simExtension]
      ).graph;

      let simulatedEagerBeanCount = 0;
      const newlyIsolatedAsyncBeans: string[] = [];
      for (const id of simulated.topologicalOrder) {
        const bean = simulated.beans.get(id) as ValidatedBeanGraph['beans'] extends ReadonlyMap<string, infer V>
          ? V
          : never;
        if (bean.asyncOnly) {
          if (baselineEagerIds.has(id)) {
            newlyIsolatedAsyncBeans.push(bean.readableName);
          }
        } else {
          simulatedEagerBeanCount += 1;
        }
      }
      newlyIsolatedAsyncBeans.sort();

      const simSlice = simulated.slices.find(s => s.name === 'McpSimulatedSlice');
      const simulatedSliceBeans = simSlice?.beanIds.map(id => {
        const node = simulated.beans.get(id) as NonNullable<ReturnType<typeof simulated.beans.get>>;
        return node.readableName;
      });

      return {
        valid: true,
        comparison: {
          baselineEagerBeanCount: baselineEagerIds.size,
          simulatedEagerBeanCount,
          newlyIsolatedAsyncBeans,
          simulatedSliceBeans
        }
      };
    } catch (err) {
      if (err instanceof CdiDeploymentError) {
        return {
          valid: false,
          deploymentError: formatDeploymentErrorRecord(err, rootDir)
        };
      }
      throw err;
    }
  }
}
