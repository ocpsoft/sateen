/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LspLocation, LspRange } from './lsp-jsonrpc-models';

/**
 * LSP 3.17 diagnostic severity (`1` = Error, `2` = Warning, `3` = Information, `4` = Hint).
 */
export type LspDiagnosticSeverity = 1 | 2 | 3 | 4;

/**
 * LSP 3.17 diagnostic tag (`1` = Unnecessary, `2` = Deprecated).
 */
export type LspDiagnosticTag = 1 | 2;

/**
 * Secondary source location attached to an {@link LspDiagnostic}.
 */
export type LspDiagnosticRelatedInformation = {
  /**
   * Target URI and UTF-16 range of the related symbol or injection site.
   */
  readonly location: LspLocation;

  /**
   * Explanation describing how `location` participates in the diagnostic.
   */
  readonly message: string;
};

/**
 * Editor squiggle diagnostic published via `textDocument/publishDiagnostics` (LSP 3.17).
 */
export type LspDiagnostic = {
  /**
   * Primary UTF-16 range underlined in the editor.
   */
  readonly range: LspRange;

  /**
   * Severity level (`1` = Error, `2` = Warning).
   */
  readonly severity?: LspDiagnosticSeverity;

  /**
   * Optional LSP 3.17 diagnostic tags (for example `[1]` for `DiagnosticTag.Unnecessary` on unused `TestDeployment` bindings).
   */
  readonly tags?: readonly LspDiagnosticTag[];

  /**
   * Numeric or string diagnostic code (for example `96501` for `MISSING_BINDING`).
   */
  readonly code?: number | string;

  /**
   * Human-readable tool origin (`"@sateen"`).
   */
  readonly source?: string;

  /**
   * Actionable diagnostic message shown on hover and in the Problems panel.
   */
  readonly message: string;

  /**
   * Optional participating cross-file or intra-file locations.
   */
  readonly relatedInformation?: readonly LspDiagnosticRelatedInformation[];
};

/**
 * Payload of a server-pushed `textDocument/publishDiagnostics` notification.
 */
export type LspPublishDiagnosticsParams = {
  /**
   * Target document `file://` URI.
   */
  readonly uri: string;

  /**
   * Active `@sateen` diagnostics for `uri` (empty array clears prior squiggles).
   */
  readonly diagnostics: readonly LspDiagnostic[];
};

/**
 * Minimal document reference carrying a `file://` URI.
 */
export type LspTextDocumentIdentifier = {
  /**
   * Document `file://` URI.
   */
  readonly uri: string;
};

/**
 * Versioned document reference sent on `textDocument/didChange`.
 */
export type LspVersionedTextDocumentIdentifier = {
  /**
   * Document `file://` URI.
   */
  readonly uri: string;

  /**
   * Monotonic client document version (`null` when unversioned).
   */
  readonly version: number | null;
};

/**
 * Full document snapshot transferred on `textDocument/didOpen`.
 */
export type LspTextDocumentItem = {
  /**
   * Document `file://` URI.
   */
  readonly uri: string;

  /**
   * Editor language identifier (for example `"typescript"`).
   */
  readonly languageId: string;

  /**
   * Initial client document version number.
   */
  readonly version: number;

  /**
   * Complete UTF-8/UTF-16 source text currently open in the editor buffer.
   */
  readonly text: string;
};

/**
 * Incremental UTF-16 range replacement or full-buffer replacement event in `textDocument/didChange`.
 */
export type LspTextDocumentContentChangeEvent =
  | {
      /**
       * UTF-16 range in the prior buffer state to replace with `text`.
       */
      readonly range: LspRange;

      /**
       * Optional deprecated UTF-16 range length reported by older clients.
       */
      readonly rangeLength?: number;

      /**
       * Replacement text inserted over `range`.
       */
      readonly text: string;
    }
  | {
      /**
       * Omitted on full-document replacement events.
       */
      readonly range?: undefined;

      /**
       * New full document text.
       */
      readonly text: string;
    };

/**
 * Parameters for `textDocument/didOpen`.
 */
export type LspDidOpenTextDocumentParams = {
  /**
   * Opened document metadata and full text.
   */
  readonly textDocument: LspTextDocumentItem;
};

/**
 * Parameters for `textDocument/didChange`.
 */
export type LspDidChangeTextDocumentParams = {
  /**
   * Target versioned document identifier.
   */
  readonly textDocument: LspVersionedTextDocumentIdentifier;

  /**
   * Sequential incremental or full content change events.
   */
  readonly contentChanges: readonly LspTextDocumentContentChangeEvent[];
};

/**
 * Parameters for `textDocument/didSave`.
 */
export type LspDidSaveTextDocumentParams = {
  /**
   * Saved document identifier.
   */
  readonly textDocument: LspTextDocumentIdentifier;

  /**
   * Optional saved buffer text when supplied by the client.
   */
  readonly text?: string;
};

/**
 * Parameters for `textDocument/didClose`.
 */
export type LspDidCloseTextDocumentParams = {
  /**
   * Closed document identifier.
   */
  readonly textDocument: LspTextDocumentIdentifier;
};

/**
 * Single filesystem change entry inside `workspace/didChangeWatchedFiles` (`1` = Created, `2` = Changed, `3` = Deleted).
 */
export type LspFileEvent = {
  /**
   * Changed file `file://` URI.
   */
  readonly uri: string;

  /**
   * LSP `FileChangeType` code (`1` | `2` | `3`).
   */
  readonly type: 1 | 2 | 3;
};

/**
 * Parameters for `workspace/didChangeWatchedFiles`.
 */
export type LspDidChangeWatchedFilesParams = {
  /**
   * Batch of watched file creation, modification, or deletion events.
   */
  readonly changes: readonly LspFileEvent[];
};
