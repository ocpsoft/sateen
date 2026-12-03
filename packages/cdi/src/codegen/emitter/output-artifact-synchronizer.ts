/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type { EmittedDirectoryBundle, EmittedGeneratedFile, TreeShakableCodeEmitter } from '../code-emitter';
import { JsoncTsConfigResolver } from '../compiler/jsonc-tsconfig-resolver';
import type { ValidatedBeanGraph } from '../graph-builder';
import type { ImportExtensionMode } from '../models';
import { resolveWithinBoundary } from '../security-paths';

const MANAGED_SUBDIRECTORIES = ['chunks', 'slices'] as const;
const defaultTsConfigResolver = new JsoncTsConfigResolver();

function isManagedContainerGenFile(fileName: string): boolean {
  return fileName.endsWith('.gen.ts') && !fileName.endsWith('.ng.gen.ts');
}

/**
 * Resolved container code generation output destination discriminating single-file `.ts` mode from chunked directory mode.
 */
export type ContainerOutputTarget =
  | {
      /**
       * Single-file `.gen.ts` emission mode.
       */
      readonly mode: 'file';

      /**
       * Canonical path of the standalone `.gen.ts` file.
       */
      readonly outputPath: string;

      /**
       * Undefined in single-file mode.
       */
      readonly outputDir?: undefined;
    }
  | {
      /**
       * Multi-file chunked `.cdi/` directory emission mode.
       */
      readonly mode: 'directory';

      /**
       * Canonical path of the generated directory entrypoint (`<outputDir>/index.gen.ts`).
       */
      readonly outputPath: string;

      /**
       * Canonical path of the generated `.cdi/` directory.
       */
      readonly outputDir: string;
    };

/**
 * Configuration inputs used by {@link resolveContainerOutputTarget} to determine the canonical container output destination.
 */
export type ResolveContainerOutputTargetOptions = {
  /**
   * Optional explicit `CdiConfig.output` path (`.ts` file for single-file mode, directory path for chunked mode, or `undefined` for `rootDir`-aware `.cdi/` default).
   */
  readonly output?: string;

  /**
   * Optional scan directory or file entries relative to `rootDir`.
   */
  readonly scanEntries?: readonly string[];

  /**
   * Optional explicit `tsconfig.json` path relative to `rootDir`.
   */
  readonly tsconfigPath?: string;
};

/**
 * Code emission options forwarded to {@link OutputArtifactSynchronizer.emitArtifact}.
 */
export type EmitArtifactOptions = {
  /**
   * Canonical workspace project root directory.
   */
  readonly projectRoot: string;

  /**
   * Canonical scan directory or `.ts` file entry paths.
   */
  readonly scanPaths: readonly string[];

  /**
   * Optional symbol prefix applied to generated scope and container symbols.
   */
  readonly containerPrefix?: string;

  /**
   * Import specifier extension policy (`'auto'`, `'none'`, `'.js'`, or `'.ts'`).
   */
  readonly importExtension?: ImportExtensionMode;

  /**
   * Whether `tsconfig.json` prefers `.js` specifiers (`node16` / `nodenext`).
   */
  readonly prefersJsExtension: boolean;

  /**
   * Whether synchronous `create<Prefix>Container` is emitted when eager async `@PostConstruct` hooks exist.
   */
  readonly allowUnawaitedAsyncCreate?: boolean;

  /**
   * Whether `beginScope` and `runScope` are forced onto container facades with zero custom scopes.
   */
  readonly emitChildScopes?: boolean;

  /**
   * Whether `registerPlugin` and `getPlugins` are emitted on container facades.
   */
  readonly emitPluginRegistry?: boolean;

  /**
   * Whether `<Prefix>Overrides` interfaces and `scope.overrides` checks are emitted.
   */
  readonly emitOverrides?: boolean;
};

/**
 * In-memory synthesized container output payload produced by {@link OutputArtifactSynchronizer.emitArtifact}.
 */
export type EmittedContainerArtifact =
  | {
      /**
       * Single-file `.gen.ts` emission mode.
       */
      readonly mode: 'file';

      /**
       * Canonical `.gen.ts` file path.
       */
      readonly outputPath: string;

      /**
       * Synthesized single-file TypeScript source text.
       */
      readonly code: string;
    }
  | {
      /**
       * Multi-file chunked `.cdi/` directory emission mode.
       */
      readonly mode: 'directory';

      /**
       * Deterministic multi-file `.cdi/` bundle.
       */
      readonly bundle: EmittedDirectoryBundle;

      /**
       * Synthesized `index.gen.ts` entrypoint TypeScript source text.
       */
      readonly code: string;
    };

/**
 * Disk write summary returned by {@link OutputArtifactSynchronizer.writeOrSkip}.
 */
export type SynchronizedContainerOutput = {
  /**
   * Canonical path of the generated `.gen.ts` entrypoint file.
   */
  readonly outputPath: string;

  /**
   * Canonical generated directory path when operating in chunked directory mode.
   */
  readonly outputDir?: string;

  /**
   * Synthesized entrypoint TypeScript source text.
   */
  readonly code: string;

  /**
   * Whether at least one generated file was newly created or updated on disk.
   */
  readonly written: boolean;

  /**
   * Deterministically ordered absolute paths of files written during this pass in chunked directory mode.
   */
  readonly writtenFiles?: readonly string[];
};

/**
 * Resolves `CdiConfig.output` into either a legacy single-file `.ts` target or a chunked `.cdi/` directory target.
 *
 * @param rootDir - Canonical workspace project root directory.
 * @param options - Explicit `output` override, `scanEntries`, and `tsconfigPath`.
 * @returns Discriminated {@link ContainerOutputTarget} with validated workspace boundary paths.
 */
export function resolveContainerOutputTarget(
  rootDir: string,
  options: ResolveContainerOutputTargetOptions
): ContainerOutputTarget {
  if (options.output !== undefined) {
    const resolved = resolveWithinBoundary(rootDir, options.output, [rootDir]);
    if (resolved.endsWith('.ts')) {
      return {
        mode: 'file',
        outputPath: resolved
      };
    }
    return {
      mode: 'directory',
      outputPath: path.join(resolved, 'index.gen.ts'),
      outputDir: resolved
    };
  }

  const outputDir = defaultTsConfigResolver.resolveDefaultOutputDir(rootDir, {
    scanEntries: options.scanEntries,
    tsconfigPath: options.tsconfigPath
  });
  return {
    mode: 'directory',
    outputPath: path.join(outputDir, 'index.gen.ts'),
    outputDir
  };
}

/**
 * Synchronizes single-file `.gen.ts` or multi-file `.cdi/` directory bundles to disk with per-chunk content diffing,
 * stale `.gen.ts` orphan pruning (preserving sibling `.ng.gen.ts` plugin files), and non-mutating freshness checks.
 */
export class OutputArtifactSynchronizer {
  /**
   * Creates an output artifact synchronizer delegating code synthesis to `emitter`.
   *
   * @param emitter - Tree-shakable CDI code emitter.
   */
  public constructor(private readonly emitter: TreeShakableCodeEmitter) {}

  /**
   * Synthesizes either a single-file `.gen.ts` module or a deterministic `.cdi/` directory bundle in memory.
   *
   * @param graph - Validated CDI bean graph.
   * @param target - Resolved file or directory output target.
   * @param options - Emitter configuration options.
   * @returns In-memory {@link EmittedContainerArtifact}.
   */
  public emitArtifact(
    graph: ValidatedBeanGraph,
    target: ContainerOutputTarget,
    options: EmitArtifactOptions
  ): EmittedContainerArtifact {
    if (target.mode === 'file') {
      const code = this.emitter.emit(graph, {
        outputFilePath: target.outputPath,
        containerPrefix: options.containerPrefix,
        importExtension: options.importExtension,
        prefersJsExtension: options.prefersJsExtension,
        allowUnawaitedAsyncCreate: options.allowUnawaitedAsyncCreate,
        emitChildScopes: options.emitChildScopes,
        emitPluginRegistry: options.emitPluginRegistry,
        emitOverrides: options.emitOverrides
      });
      return {
        mode: 'file',
        outputPath: target.outputPath,
        code
      };
    }

    const bundle = this.emitter.emitDirectory(graph, {
      outputDir: target.outputDir,
      projectRoot: options.projectRoot,
      scanDirs: options.scanPaths,
      containerPrefix: options.containerPrefix,
      importExtension: options.importExtension,
      prefersJsExtension: options.prefersJsExtension,
      allowUnawaitedAsyncCreate: options.allowUnawaitedAsyncCreate,
      emitChildScopes: options.emitChildScopes,
      emitPluginRegistry: options.emitPluginRegistry,
      emitOverrides: options.emitOverrides
    });
    const entryFile = bundle.files.find(file => file.relativePath === 'index.gen.ts') as EmittedGeneratedFile;
    return {
      mode: 'directory',
      bundle,
      code: entryFile.content
    };
  }

  /**
   * Writes changed generated files to disk while skipping byte-identical files and pruning orphaned container `.gen.ts`
   * files inside `<outputDir>/chunks` and `<outputDir>/slices`.
   *
   * @param artifact - Synthesized container artifact to persist.
   * @returns Summary of written paths and entrypoint code.
   */
  public writeOrSkip(artifact: EmittedContainerArtifact): SynchronizedContainerOutput {
    if (artifact.mode === 'file') {
      const existing = fs.existsSync(artifact.outputPath) ? fs.readFileSync(artifact.outputPath, 'utf8') : undefined;
      if (existing === artifact.code) {
        return {
          outputPath: artifact.outputPath,
          code: artifact.code,
          written: false
        };
      }
      fs.mkdirSync(path.dirname(artifact.outputPath), { recursive: true });
      fs.writeFileSync(artifact.outputPath, artifact.code, 'utf8');
      return {
        outputPath: artifact.outputPath,
        code: artifact.code,
        written: true
      };
    }

    const expectedPaths = new Set<string>();
    const writtenFiles: string[] = [];

    for (const file of artifact.bundle.files) {
      expectedPaths.add(file.absolutePath);
      const existing = fs.existsSync(file.absolutePath) ? fs.readFileSync(file.absolutePath, 'utf8') : undefined;
      if (existing !== file.content) {
        fs.mkdirSync(path.dirname(file.absolutePath), { recursive: true });
        fs.writeFileSync(file.absolutePath, file.content, 'utf8');
        writtenFiles.push(file.absolutePath);
      }
    }

    for (const subDirName of MANAGED_SUBDIRECTORIES) {
      const subDir = path.join(artifact.bundle.outputDir, subDirName);
      if (!fs.existsSync(subDir)) {
        continue;
      }
      for (const entryName of fs.readdirSync(subDir)) {
        const candidatePath = path.join(subDir, entryName);
        if (isManagedContainerGenFile(entryName) && !expectedPaths.has(candidatePath)) {
          fs.unlinkSync(candidatePath);
        }
      }
    }

    return {
      outputPath: artifact.bundle.entryFilePath,
      outputDir: artifact.bundle.outputDir,
      code: artifact.code,
      written: writtenFiles.length > 0,
      writtenFiles
    };
  }

  /**
   * Verifies without mutating disk that every expected generated file exists with byte-identical contents and no stale
   * container `.gen.ts` orphan remains inside `<outputDir>/chunks` or `<outputDir>/slices`.
   *
   * @param artifact - Synthesized container artifact to compare against disk.
   * @returns `true` when on-disk generated artifacts are completely up to date; `false` otherwise.
   */
  public isFresh(artifact: EmittedContainerArtifact): boolean {
    if (artifact.mode === 'file') {
      if (!fs.existsSync(artifact.outputPath)) {
        return false;
      }
      return fs.readFileSync(artifact.outputPath, 'utf8') === artifact.code;
    }

    const expectedPaths = new Set<string>();
    for (const file of artifact.bundle.files) {
      if (!fs.existsSync(file.absolutePath)) {
        return false;
      }
      if (fs.readFileSync(file.absolutePath, 'utf8') !== file.content) {
        return false;
      }
      expectedPaths.add(file.absolutePath);
    }

    for (const subDirName of MANAGED_SUBDIRECTORIES) {
      const subDir = path.join(artifact.bundle.outputDir, subDirName);
      if (!fs.existsSync(subDir)) {
        continue;
      }
      for (const entryName of fs.readdirSync(subDir)) {
        const candidatePath = path.join(subDir, entryName);
        if (isManagedContainerGenFile(entryName) && !expectedPaths.has(candidatePath)) {
          return false;
        }
      }
    }

    return true;
  }
}
