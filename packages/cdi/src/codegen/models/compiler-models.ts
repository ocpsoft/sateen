/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import type { CdiDeploymentErrorCode } from '../../errors';
import type { CdiConfig } from './config-models';

/**
 * Optional lookup parameters accepted by {@link TsConfigResolver.resolveProjectConfig}.
 */
export type ResolveProjectConfigOptions = {
  /**
   * Optional explicit `tsconfig.json` path (absolute or relative to `rootDir`).
   */
  readonly tsconfigPath?: string;

  /**
   * Permitted workspace boundary roots used when validating relative `tsconfigPath` values (defaults to `[rootDir]`).
   */
  readonly allowedRoots?: readonly string[];
};

/**
 * Optional scan and configuration inputs accepted by {@link TsConfigResolver.resolveDefaultOutputDir}.
 */
export type ResolveDefaultOutputDirOptions = {
  /**
   * Configured scan directory or `.ts` file entries relative to `rootDir` (defaults to `['src']` when omitted or empty).
   */
  readonly scanEntries?: readonly string[];

  /**
   * Optional explicit `tsconfig.json` path (absolute or relative to `rootDir`).
   */
  readonly tsconfigPath?: string;
};

/**
 * Normalized compiler configuration metadata resolved from `tsconfig.json` (including JSONC comments, `"extends"`, and Solution-Style `"references"`).
 */
export type ResolvedTsConfigMetadata = {
  /**
   * Canonical path to the effective `tsconfig` file after following Solution-Style `"references"`, when an on-disk config exists.
   */
  readonly effectiveConfigPath?: string;

  /**
   * Resolved `compilerOptions.paths` alias table mapping patterns to replacement arrays.
   */
  readonly paths: Readonly<Record<string, readonly string[]>>;

  /**
   * Resolved base directory against which `paths` target entries are evaluated.
   */
  readonly baseUrlDir: string;

  /**
   * `true` when `compilerOptions.moduleResolution` is `node16` or `nodenext` (case-insensitive).
   */
  readonly prefersJsExtension: boolean;

  /**
   * Canonical directory resolved from `compilerOptions.rootDir`, when configured.
   */
  readonly configuredRootDir?: string;
};

/**
 * Behavioral contract for zero-dependency `tsconfig.json` / JSONC resolution, `"extends"` inheritance, Solution-Style `"references"`, and default `.cdi` output directory selection.
 */
export interface TsConfigResolver {
  /**
   * Loads and merges `tsconfig.json` metadata (`paths`, `baseUrlDir`, `prefersJsExtension`, and `configuredRootDir`) for `rootDir`.
   *
   * @param rootDir - Workspace project root directory.
   * @param options - Optional explicit `tsconfigPath` and workspace boundary `allowedRoots`.
   */
  resolveProjectConfig(rootDir: string, options?: ResolveProjectConfigOptions): ResolvedTsConfigMetadata;

  /**
   * Resolves Solution-Style `tsconfig.json` files (`"files": [], "references": [...]` without `"compilerOptions"`)
   * to their primary non-test referenced configuration (or the first existing referenced configuration).
   *
   * @param candidatePath - Candidate `tsconfig.json` file path.
   */
  resolveEffectiveConfigPath(candidatePath: string): string;

  /**
   * Computes the default `.cdi` output directory inside `rootDir` (`<configuredRootDir>/.cdi` when `compilerOptions.rootDir`
   * resolves within `rootDir`, otherwise `<commonAncestorWithinProject(scanEntries)>/.cdi`).
   *
   * @param rootDir - Workspace project root directory.
   * @param options - Optional `scanEntries` and `tsconfigPath`.
   */
  resolveDefaultOutputDir(rootDir: string, options?: ResolveDefaultOutputDirOptions): string;
}

/**
 * Input options accepted by {@link ConfigScriptTranspiler.transpileToCommonJs}.
 */
export type TranspileConfigScriptOptions = {
  /**
   * Absolute path of the TypeScript configuration script (`sateen.config.ts`) being transpiled.
   */
  readonly filePath: string;
};

/**
 * Optional dependency injection overrides accepted by `TsModuleConfigTranspiler`.
 */
export type TsModuleConfigTranspilerOptions = {
  /**
   * Optional explicit TypeScript compiler API object.
   */
  readonly tsModule?: typeof ts;

  /**
   * Optional module loader function forwarded when probing for `'typescript'` or `'@typescript/typescript6'`.
   */
  readonly moduleRequire?: (id: string) => unknown;

  /**
   * Optional TypeScript type-stripping callback override (`null` disables built-in `node:module` `stripTypeScriptTypes` fallback).
   */
  readonly stripTypes?: ((sourceText: string) => string) | null;
};

/**
 * Behavioral contract for transpiling `sateen.config.ts` scripts into CommonJS source suitable for in-memory evaluation.
 */
export interface ConfigScriptTranspiler {
  /**
   * Transpiles TypeScript configuration module `sourceText` into executable CommonJS JavaScript code.
   *
   * @param sourceText - Raw `sateen.config.ts` TypeScript source text.
   * @param options - Configuration file path metadata.
   */
  transpileToCommonJs(sourceText: string, options: TranspileConfigScriptOptions): string;
}

/**
 * Optional loader overrides accepted by `resolveJsTypeScriptApi`.
 */
export type ResolveTypeScriptApiOptions = {
  /**
   * Optional CommonJS-style module loader function used to probe `'typescript'` and `'@typescript/typescript6'` without mocks.
   */
  readonly moduleRequire?: (id: string) => unknown;
};

/**
 * Optional plugin configuration block inside `tsconfig.json` `compilerOptions.plugins` or IDE session initialization options.
 */
export type SateenPluginConfig = Omit<CdiConfig, 'rootDir'> & {
  /**
   * Plugin package specifier configured in `tsconfig.json` (`"@sateen/cdi/ts-plugin"`).
   */
  readonly name?: string;

  /**
   * Explicit override indicating whether `@sateen/plugin-angular`'s pre-erasure build transform is active
   * (auto-detected from `angular.json` `@sateen/plugin-angular:*` builders when omitted).
   */
  readonly angularTransformEnabled?: boolean;
};

/**
 * Snapshot record for a single open or workspace TypeScript source file supplied to `CdiIdeDiagnosticsSession`.
 */
export type CdiIdeFileEntry = {
  /**
   * Canonical absolute filesystem path of the file.
   */
  readonly canonicalPath: string;

  /**
   * Current in-memory UTF-16 source text of the file.
   */
  readonly sourceText: string;

  /**
   * Whether the file is an ambient `.d.ts` declaration file.
   */
  readonly isDeclarationFile?: boolean;
};

/**
 * Protocol-neutral in-memory editor workspace snapshot consumed by `CdiIdeDiagnosticsSession` across `tsserver` and `@sateen/lsp`.
 */
export interface CdiIdeWorkspaceSnapshot {
  /**
   * Monotonic or content-derived key uniquely identifying the current state of open editor buffers.
   */
  readonly versionKey: string;

  /**
   * Returns the open in-memory {@link CdiIdeFileEntry} for `filePath`, or `undefined` when `filePath` is not held in the snapshot.
   *
   * @param filePath - File path to look up.
   */
  getFile(filePath: string): CdiIdeFileEntry | undefined;

  /**
   * Lists all open in-memory editor buffers in this snapshot.
   */
  listOpenFiles(): readonly CdiIdeFileEntry[];
}

/**
 * Secondary related source span attached to a {@link CdiIdeDiagnostic} (for example peer cycle participants or external `TestDeployment` bean declarations).
 */
export type CdiIdeRelatedLocation = {
  /**
   * Canonical file path of the related source span.
   */
  readonly filePath: string;

  /**
   * Zero-based UTF-16 start character offset in `filePath`.
   */
  readonly start: number;

  /**
   * UTF-16 character length of the related span.
   */
  readonly length: number;

  /**
   * Diagnostic message describing the related span.
   */
  readonly message: string;
};

/**
 * Protocol-neutral `@sateen` IDE diagnostic anchored to UTF-16 character offsets (`start`, `length`).
 */
export type CdiIdeDiagnostic = {
  /**
   * Canonical file path where the primary diagnostic squiggle should appear.
   */
  readonly filePath: string;

  /**
   * Zero-based UTF-16 start character offset in `filePath`.
   */
  readonly start: number;

  /**
   * UTF-16 character length of the primary squiggle span.
   */
  readonly length: number;

  /**
   * Numeric `@sateen` diagnostic code (`96501`–`96527`).
   */
  readonly code: number;

  /**
   * Symbolic {@link CdiDeploymentErrorCode} corresponding to `code`.
   */
  readonly errorCode: CdiDeploymentErrorCode;

  /**
   * Human-readable diagnostic message text.
   */
  readonly message: string;

  /**
   * Related jump locations participating in this diagnostic (`[]` when none).
   */
  readonly relatedLocations: readonly CdiIdeRelatedLocation[];

  /**
   * Optional diagnostic severity category (`'error'` by default, or `'warning'` for non-fatal advisories such as unused `TestDeployment` bindings).
   */
  readonly category?: 'error' | 'warning';

  /**
   * When `true`, tags the diagnostic span as unnecessary/unused so `tsserver` (`reportsUnnecessary`) and LSP (`DiagnosticTag.Unnecessary`) dim the symbol.
   */
  readonly reportsUnnecessary?: boolean;
};

/**
 * Single UTF-16 span replacement edit inside a {@link CdiIdeCodeFix}.
 */
export type CdiIdeTextEdit = {
  /**
   * Canonical file path targeted by this text edit.
   */
  readonly filePath: string;

  /**
   * Zero-based UTF-16 start character offset to replace.
   */
  readonly start: number;

  /**
   * UTF-16 character length to replace (`0` for pure insertion).
   */
  readonly length: number;

  /**
   * Replacement text inserted at `[start, start + length]`.
   */
  readonly newText: string;
};

/**
 * Protocol-neutral 1-click Quick Fix action returned by `CdiIdeDiagnosticsSession.getCodeFixes`.
 */
export type CdiIdeCodeFix = {
  /**
   * Stable machine-readable fix identifier (`CDI_CODE_FIX_NAMES`).
   */
  readonly fixName: string;

  /**
   * Human-readable Quick Fix title displayed in IDE lightbulb menus.
   */
  readonly description: string;

  /**
   * Ordered UTF-16 text edits applying the Quick Fix.
   */
  readonly edits: readonly CdiIdeTextEdit[];
};

/**
 * Initialization options accepted by `CdiIdeDiagnosticsSession`.
 */
export type CdiIdeSessionOptions = {
  /**
   * Optional inline plugin configuration overrides.
   */
  readonly pluginConfig?: SateenPluginConfig;

  /**
   * Optional explicit TypeScript compiler API object (lazily resolved via `resolveJsTypeScriptApi` when omitted).
   */
  readonly tsModule?: typeof ts;
};

/**
 * Range and diagnostic filter parameters accepted by `CdiIdeDiagnosticsSession.getCodeFixes`.
 */
export type GetIdeCodeFixesOptions = {
  /**
   * Target file path where Quick Fixes were requested.
   */
  readonly filePath: string;

  /**
   * Zero-based UTF-16 start character offset of the requested selection range.
   */
  readonly start: number;

  /**
   * Zero-based UTF-16 end character offset of the requested selection range.
   */
  readonly end: number;

  /**
   * Optional numeric diagnostic codes overlapping `[start, end]` (defaults to all supported `@sateen` Quick Fix codes when omitted).
   */
  readonly errorCodes?: readonly number[];
};
