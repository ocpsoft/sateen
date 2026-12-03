/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LspJsonObject, LspRange } from './lsp-jsonrpc-models';
import type { LspDiagnostic, LspTextDocumentIdentifier } from './lsp-protocol-models';

/**
 * Contiguous UTF-16 text replacement inside a single document.
 */
export type LspTextEdit = {
  /**
   * Target UTF-16 span replaced by `newText`.
   */
  readonly range: LspRange;

  /**
   * Replacement text (`""` for deletions).
   */
  readonly newText: string;
};

/**
 * Workspace-wide atomic edit map keyed by document `file://` URI.
 */
export type LspWorkspaceEdit = {
  /**
   * Ordered edits per target document URI.
   */
  readonly changes?: Readonly<Record<string, readonly LspTextEdit[]>>;
};

/**
 * Diagnostic and action-kind filter context passed inside {@link LspCodeActionParams}.
 */
export type LspCodeActionContext = {
  /**
   * Client-known diagnostics overlapping the requested range.
   */
  readonly diagnostics: readonly LspDiagnostic[];

  /**
   * Optional requested action kind prefixes (for example `["quickfix"]`).
   */
  readonly only?: readonly string[];
};

/**
 * Parameters for `textDocument/codeAction`.
 */
export type LspCodeActionParams = {
  /**
   * Target document where code actions were requested.
   */
  readonly textDocument: LspTextDocumentIdentifier;

  /**
   * Highlighted editor selection or cursor UTF-16 range.
   */
  readonly range: LspRange;

  /**
   * Overlapping diagnostics and optional kind filter.
   */
  readonly context: LspCodeActionContext;
};

/**
 * 1-click Quick Fix action returned from `textDocument/codeAction`.
 */
export type LspCodeAction = {
  /**
   * Human-readable Quick Fix label displayed in the lightbulb menu.
   */
  readonly title: string;

  /**
   * Code action category (`"quickfix"`).
   */
  readonly kind?: string;

  /**
   * Diagnostics resolved by applying this code action.
   */
  readonly diagnostics?: readonly LspDiagnostic[];

  /**
   * Concrete workspace text edits applied when selected.
   */
  readonly edit?: LspWorkspaceEdit;
};

/**
 * Workspace folder descriptor sent during `initialize`.
 */
export type LspWorkspaceFolder = {
  /**
   * Workspace root `file://` URI.
   */
  readonly uri: string;

  /**
   * Display name of the workspace folder.
   */
  readonly name: string;
};

/**
 * Subset of LSP 3.17 `InitializeParams` consumed by `@sateen/lsp`.
 */
export type LspInitializeParams = {
  /**
   * Host editor process ID (`null` when not monitored).
   */
  readonly processId?: number | null;

  /**
   * Primary workspace `file://` URI (`null` for untitled single-file sessions).
   */
  readonly rootUri?: string | null;

  /**
   * Legacy filesystem root path fallback.
   */
  readonly rootPath?: string | null;

  /**
   * Multi-root workspace folders configured in the client editor.
   */
  readonly workspaceFolders?: readonly LspWorkspaceFolder[] | null;

  /**
   * Optional inline `@sateen` configuration overrides supplied by the LSP client.
   */
  readonly initializationOptions?: LspJsonObject;
};

/**
 * Server capabilities advertised in {@link LspInitializeResult}.
 */
export type LspServerCapabilities = {
  /**
   * Negotiated character offset encoding (`"utf-16"`).
   */
  readonly positionEncoding?: 'utf-16';

  /**
   * Incremental document synchronization capabilities (`change: 2`).
   */
  readonly textDocumentSync: {
    /**
     * Subscribes to `didOpen` and `didClose` notifications.
     */
    readonly openClose: boolean;

    /**
     * Requests `TextDocumentSyncKind.Incremental` (`2`) UTF-16 range patches.
     */
    readonly change: 2;

    /**
     * Subscribes to `didSave` notifications without requiring full text payloads.
     */
    readonly save: {
      /**
       * Whether saved full text must be echoed on `didSave`.
       */
      readonly includeText: boolean;
    };
  };

  /**
   * Quick Fix code action capability descriptor.
   */
  readonly codeActionProvider: {
    /**
     * Supported code action kinds (`["quickfix"]`).
     */
    readonly codeActionKinds: readonly string[];
  };
};

/**
 * Response payload returned from the `initialize` handshake request.
 */
export type LspInitializeResult = {
  /**
   * Supported LSP 3.17 server capabilities.
   */
  readonly capabilities: LspServerCapabilities;

  /**
   * Package identity and version metadata.
   */
  readonly serverInfo: {
    /**
     * Server package name (`"@sateen/lsp"`).
     */
    readonly name: string;

    /**
     * Server semantic version.
     */
    readonly version: string;
  };
};
