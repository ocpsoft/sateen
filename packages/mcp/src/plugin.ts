/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type { CdiExtension, ValidationContext } from '@sateen/cdi/codegen';
import { normalizeRootPath } from '@sateen/cdi/codegen';
import {
  type BindingExplanationResult,
  CdiGraphQueryService,
  type DependencyPathTraceResult,
  type ListBeansQueryOptions,
  type SolidAndHealthAuditResult
} from './analysis/graph-query-service';
import {
  buildProjectGraphInMemory,
  formatDeploymentErrorRecord,
  InMemoryRefactoringSimulator
} from './analysis/refactoring-simulator';
import { type BuildMetadataManifestOptions, MetadataManifestBuilder } from './metadata/metadata-manifest-builder';
import { type CdiLlmMetadataManifest, type CdiMcpConfig, DEFAULT_MCP_METADATA_RELATIVE_PATH } from './models';
import { resolveSafeWorkspacePath } from './security/path-guard';

export {
  type BindingExplanationResult,
  type BuildMetadataManifestOptions,
  buildProjectGraphInMemory,
  CdiGraphQueryService,
  type DependencyPathTraceResult,
  formatDeploymentErrorRecord,
  InMemoryRefactoringSimulator,
  type ListBeansQueryOptions,
  MetadataManifestBuilder,
  type SolidAndHealthAuditResult
};

/**
 * Options accepted by {@link McpMetadataBuildExtension}.
 */
export type McpMetadataExtensionOptions = CdiMcpConfig & {
  /**
   * Project root directory (can also be supplied dynamically via `McpValidationContext.rootDir`).
   */
  readonly rootDir?: string;

  /**
   * Container symbol prefix (`'App'`).
   */
  readonly containerPrefix?: string;
};

/**
 * Extended validation context metadata forwarded during `@sateen` buildgen.
 */
export type McpValidationContext = ValidationContext & {
  /**
   * Canonical project root directory supplied by `IncrementalContainerCompiler`.
   */
  readonly rootDir?: string;

  /**
   * Active container symbol prefix supplied by `IncrementalContainerCompiler`.
   */
  readonly containerPrefix?: string;

  /**
   * True when invoked inside a non-mutating `checkFreshness()` (`sateen check`) pass.
   */
  readonly readOnlyCheck?: boolean;
};

/**
 * Build-compatible CDI extension emitting `cdi-meta.json` during `@sateen` container compilation.
 */
export class McpMetadataBuildExtension implements CdiExtension {
  public readonly name = '@sateen/mcp';

  private latestManifest: CdiLlmMetadataManifest | undefined;
  private latestOutputPath: string | undefined;
  private latestWritten = false;

  public constructor(
    private readonly options: McpMetadataExtensionOptions = {},
    private readonly builder: MetadataManifestBuilder = new MetadataManifestBuilder()
  ) {}

  /**
   * Most recently built {@link CdiLlmMetadataManifest}, or `undefined` when disabled or not yet executed.
   */
  public get lastManifest(): CdiLlmMetadataManifest | undefined {
    return this.latestManifest;
  }

  /**
   * Canonical output file path of `cdi-meta.json` from the most recent validation pass.
   */
  public get lastOutputPath(): string | undefined {
    return this.latestOutputPath;
  }

  /**
   * Whether `cdi-meta.json` was written or updated on disk during the most recent pass (`false` when byte-identical or read-only).
   */
  public get lastWritten(): boolean {
    return this.latestWritten;
  }

  /**
   * Projects `context.graph` into `cdi-meta.json` and writes it atomically when changed.
   */
  public validation(context: McpValidationContext): void {
    if (this.options.enabled === false) {
      this.latestWritten = false;
      return;
    }

    const rootDir = normalizeRootPath(this.options.rootDir ?? context.rootDir ?? process.cwd());
    const containerPrefix = this.options.containerPrefix ?? context.containerPrefix ?? 'App';
    const relativeOutput = this.options.metadataOutput ?? DEFAULT_MCP_METADATA_RELATIVE_PATH;
    const outputPath = resolveSafeWorkspacePath(rootDir, relativeOutput);

    const manifest = this.builder.build(context.graph, {
      rootDir,
      containerPrefix,
      mcpConfig: this.options
    });

    this.latestManifest = manifest;
    this.latestOutputPath = outputPath;

    if (context.readOnlyCheck === true) {
      this.latestWritten = false;
      return;
    }

    const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
    const existing = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, 'utf8') : undefined;
    if (existing === serialized) {
      this.latestWritten = false;
      return;
    }

    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, serialized, 'utf8');
    this.latestWritten = true;
  }
}

/**
 * Creates a build-compatible {@link McpMetadataBuildExtension} instance.
 *
 * @param options - Optional output path, root directory, and SOLID threshold overrides.
 */
export function createMcpMetadataExtension(options: McpMetadataExtensionOptions = {}): McpMetadataBuildExtension {
  return new McpMetadataBuildExtension(options);
}

/**
 * Auto-discovery factory invoked by `@sateen/cdi` buildgen when `@sateen/mcp` is installed in `node_modules`.
 *
 * @param context - Project root, container prefix, and optional `"mcp"` configuration block.
 */
export function createAutoDiscoveredCdiExtension(context: {
  readonly rootDir: string;
  readonly containerPrefix?: string;
  readonly mcpConfig?: CdiMcpConfig;
}): CdiExtension {
  return new McpMetadataBuildExtension({
    ...context.mcpConfig,
    rootDir: context.rootDir,
    containerPrefix: context.containerPrefix
  });
}
