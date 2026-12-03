/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CdiDeploymentErrorCode } from '@sateen/cdi';
import type { CdiConfig } from '@sateen/cdi/codegen';

/**
 * In-memory editor buffer entry inside an {@link LspWorkspaceSnapshot}.
 */
export type LspWorkspaceFileEntry = {
  /**
   * Symlink-resolved canonical filesystem path of the open document.
   */
  readonly canonicalPath: string;

  /**
   * Current unsaved UTF-16 source text of the buffer.
   */
  readonly sourceText: string;

  /**
   * `true` when `canonicalPath` is a TypeScript declaration file (`*.d.ts`).
   */
  readonly isDeclarationFile?: boolean;
};

/**
 * Protocol-neutral point-in-time snapshot of unsaved editor buffers passed to {@link LspDiagnosticsBackend}.
 */
export interface LspWorkspaceSnapshot {
  /**
   * Monotonic snapshot revision key used by backend caches to skip redundant graph rebuilds.
   */
  readonly versionKey: string;

  /**
   * Looks up an open editor buffer by canonical or raw filesystem path (`undefined` when not open in the editor).
   *
   * @param filePath - Candidate filesystem path.
   */
  getFile(filePath: string): LspWorkspaceFileEntry | undefined;

  /**
   * Lists all currently open editor buffers in deterministic insertion/path order.
   */
  listOpenFiles(): readonly LspWorkspaceFileEntry[];
}

/**
 * Participating AST span attached to an {@link LspBackendDiagnostic}.
 */
export type LspBackendRelatedLocation = {
  /**
   * Canonical filesystem path of the participating file.
   */
  readonly filePath: string;

  /**
   * Zero-based UTF-16 character start offset in `filePath`.
   */
  readonly start: number;

  /**
   * UTF-16 character length of the participating span.
   */
  readonly length: number;

  /**
   * Explanation attached to the related location.
   */
  readonly message: string;
};

/**
 * Protocol-neutral `@sateen` diagnostic emitted by {@link LspDiagnosticsBackend}.
 */
export type LspBackendDiagnostic = {
  /**
   * Canonical filesystem path containing the primary diagnostic span.
   */
  readonly filePath: string;

  /**
   * Zero-based UTF-16 character start offset in `filePath`.
   */
  readonly start: number;

  /**
   * UTF-16 character length of the highlighted AST node.
   */
  readonly length: number;

  /**
   * Numeric diagnostic code (`96501`–`96527`).
   */
  readonly code: number;

  /**
   * Symbolic `@sateen` deployment error code.
   */
  readonly errorCode: CdiDeploymentErrorCode;

  /**
   * Detailed human-readable diagnostic message.
   */
  readonly message: string;

  /**
   * Additional participating spans (such as peer beans in a circular or ambiguous binding).
   */
  readonly relatedLocations: readonly LspBackendRelatedLocation[];

  /**
   * Optional diagnostic severity category (`'error'` by default, or `'warning'` for non-fatal advisories such as unused `TestDeployment` bindings).
   */
  readonly category?: 'error' | 'warning';

  /**
   * When `true`, marks the diagnostic span with LSP 3.17 `DiagnosticTag.Unnecessary` (`tags: [1]`).
   */
  readonly reportsUnnecessary?: boolean;
};

/**
 * UTF-16 offset-based text replacement inside an {@link LspBackendCodeFix}.
 */
export type LspBackendTextEdit = {
  /**
   * Canonical filesystem path modified by this edit.
   */
  readonly filePath: string;

  /**
   * Zero-based UTF-16 character start offset in `filePath`.
   */
  readonly start: number;

  /**
   * UTF-16 character length replaced by `newText`.
   */
  readonly length: number;

  /**
   * Replacement source text.
   */
  readonly newText: string;
};

/**
 * Protocol-neutral 1-click Quick Fix returned by {@link LspDiagnosticsBackend.evaluateCodeFixes}.
 */
export type LspBackendCodeFix = {
  /**
   * Stable machine-readable fix identifier.
   */
  readonly fixName: string;

  /**
   * User-facing Quick Fix title.
   */
  readonly description: string;

  /**
   * Ordered UTF-16 span edits implementing the fix.
   */
  readonly edits: readonly LspBackendTextEdit[];
};

/**
 * Span and error-code filter passed to {@link LspDiagnosticsBackend.evaluateCodeFixes}.
 */
export type LspCodeFixQueryOptions = {
  /**
   * Canonical filesystem path of the document requesting Quick Fixes.
   */
  readonly filePath: string;

  /**
   * Inclusive UTF-16 selection start offset.
   */
  readonly start: number;

  /**
   * Inclusive/exclusive UTF-16 selection end offset.
   */
  readonly end: number;

  /**
   * Numeric diagnostic error codes overlapping `[start, end]`.
   */
  readonly errorCodes: readonly number[];
};

/**
 * Narrow compiler/session strategy evaluated by `CdiLspServer` to compute live CDI diagnostics and Quick Fixes.
 */
export interface LspDiagnosticsBackend {
  /**
   * Evaluates workspace bean-graph and consumer diagnostics across `snapshot`, keyed by canonical file path.
   *
   * @param snapshot - Current open-buffer overlay snapshot.
   */
  evaluateDiagnostics(snapshot: LspWorkspaceSnapshot): ReadonlyMap<string, readonly LspBackendDiagnostic[]>;

  /**
   * Evaluates `TestDeployment` diagnostics for a single open `.test.ts` or `.spec.ts` file.
   *
   * @param snapshot - Current open-buffer overlay snapshot.
   * @param canonicalTestFile - Symlink-resolved canonical path of the test file.
   */
  evaluateTestFileDiagnostics(
    snapshot: LspWorkspaceSnapshot,
    canonicalTestFile: string
  ): readonly LspBackendDiagnostic[];

  /**
   * Evaluates 1-click Quick Fixes overlapping `[options.start, options.end]` in `options.filePath`.
   *
   * @param snapshot - Current open-buffer overlay snapshot.
   * @param options - Target file, UTF-16 span, and candidate diagnostic codes.
   */
  evaluateCodeFixes(snapshot: LspWorkspaceSnapshot, options: LspCodeFixQueryOptions): readonly LspBackendCodeFix[];

  /**
   * Invalidates cached project configuration (`beans.json`, `sateen.config.*`, `tsconfig.json`, `angular.json`).
   */
  invalidateConfig(): void;
}

/**
 * Factory signature creating an {@link LspDiagnosticsBackend} anchored to a workspace `rootDir`.
 */
export type LspDiagnosticsBackendFactory = (rootDir: string, config?: CdiConfig) => LspDiagnosticsBackend;

/**
 * Configuration options accepted by `CdiLspServer` and `createCdiLspServer`.
 */
export type CdiLspServerOptions = {
  /**
   * Explicit workspace root directory (when omitted, inferred from `initialize` `rootUri` / `workspaceFolders` or `process.cwd()`).
   */
  readonly rootDir?: string;

  /**
   * Optional inline `@sateen` configuration overrides forwarded to the diagnostics backend.
   */
  readonly config?: CdiConfig;

  /**
   * Optional prebuilt {@link LspDiagnosticsBackend} collaborator (takes precedence over `backendFactory`).
   */
  readonly backend?: LspDiagnosticsBackend;

  /**
   * Optional custom factory used to instantiate the {@link LspDiagnosticsBackend} for the resolved workspace root.
   */
  readonly backendFactory?: LspDiagnosticsBackendFactory;

  /**
   * Optional debounce delay in milliseconds before coalesced `textDocument/publishDiagnostics` pushes fire (`0` publishes synchronously).
   */
  readonly debounceMs?: number;

  /**
   * Optional maximum LSP frame size in bytes enforced on stream connections (defaults to 4 MiB).
   */
  readonly maxFrameBytes?: number;

  /**
   * Optional lifecycle callback invoked when the client sends the LSP `exit` notification (`0` after `shutdown`, `1` otherwise).
   */
  readonly onExit?: (exitCode: number) => void;
};

/**
 * Active stream connection handle returned by `CdiLspServer.connectStreams`.
 */
export interface LspConnectionHandle {
  /**
   * Synchronously flushes any pending debounced diagnostic recomputation.
   */
  flush(): void;

  /**
   * Detaches stream listeners, cancels pending debounce timers, and stops emitting outgoing frames.
   */
  close(): void;
}
