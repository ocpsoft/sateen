/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { fileUriToCanonicalPath, LspDocumentStore } from '../documents/lsp-document-store';
import { type LspDocumentConversionContext, LspOffsetConverter } from '../mapping/lsp-offset-converter';
import type { LspCodeAction, LspCodeActionParams } from '../models/lsp-action-and-lifecycle-models';
import type { LspBackendDiagnostic, LspDiagnosticsBackend } from '../models/lsp-backend-models';
import type { LspJsonRpcNotificationMessage } from '../models/lsp-jsonrpc-models';
import type {
  LspDidChangeTextDocumentParams,
  LspDidCloseTextDocumentParams,
  LspDidOpenTextDocumentParams,
  LspDidSaveTextDocumentParams
} from '../models/lsp-protocol-models';

const CONFIG_FILENAMES = new Set([
  'angular.json',
  'beans.json',
  'cdi.config.json',
  'package.json',
  'sateen.config.json',
  'sateen.config.ts',
  'tsconfig.json'
]);

function isTestSourcePath(canonicalPath: string): boolean {
  return canonicalPath.endsWith('.test.ts') || canonicalPath.endsWith('.spec.ts');
}

/**
 * Coordinates open-buffer mutations, debounced cross-file `publishDiagnostics` diffing, and `codeAction` Quick Fixes.
 */
export class LspWorkspaceCoordinator {
  private readonly offsetConverter = new LspOffsetConverter();
  private readonly documentStore = new LspDocumentStore(this.offsetConverter);
  private readonly lastPublishedPayloadByUri = new Map<string, string>();
  private readonly latestBackendDiagnosticsByPath = new Map<string, readonly LspBackendDiagnostic[]>();
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingRecompute = false;

  /**
   * Creates an open-tab diagnostics and Quick Fix coordinator.
   *
   * @param resolveBackend - Lazy accessor returning the active {@link LspDiagnosticsBackend}.
   * @param emitNotification - Callback writing server-pushed notifications (`textDocument/publishDiagnostics`).
   * @param debounceMs - Coalescing window in milliseconds (`0` publishes synchronously).
   */
  public constructor(
    private readonly resolveBackend: () => LspDiagnosticsBackend,
    private readonly emitNotification: (notification: LspJsonRpcNotificationMessage) => void,
    private readonly debounceMs = 0
  ) {}

  /**
   * Records `textDocument/didOpen` and schedules cross-file open-tab diagnostics.
   *
   * @param params - Opened document payload.
   */
  public didOpen(params: LspDidOpenTextDocumentParams): void {
    this.documentStore.openDocument(params.textDocument);
    this.scheduleRecompute();
  }

  /**
   * Applies `textDocument/didChange` edits and schedules cross-file open-tab diagnostics.
   *
   * @param params - Incremental or full document change payload.
   */
  public didChange(params: LspDidChangeTextDocumentParams): void {
    this.documentStore.changeDocument(params.textDocument, params.contentChanges);
    this.scheduleRecompute();
  }

  /**
   * Synchronizes `textDocument/didSave`, invalidates config when a project descriptor was saved, and schedules recomputation.
   *
   * @param params - Saved document payload.
   */
  public didSave(params: LspDidSaveTextDocumentParams): void {
    this.documentStore.saveDocument(params.textDocument.uri, params.text);
    if (CONFIG_FILENAMES.has(path.basename(fileUriToCanonicalPath(params.textDocument.uri)))) {
      this.resolveBackend().invalidateConfig();
    }
    this.scheduleRecompute();
  }

  /**
   * Closes an open buffer, immediately clears its squiggles (`diagnostics: []`), and re-evaluates remaining open tabs against disk.
   *
   * @param params - Closed document payload.
   */
  public didClose(params: LspDidCloseTextDocumentParams): void {
    const uri = params.textDocument.uri;
    const closed = this.documentStore.closeDocument(uri);
    const targetUri = closed !== undefined ? closed.uri : uri;
    this.lastPublishedPayloadByUri.delete(targetUri);
    if (closed !== undefined) {
      this.latestBackendDiagnosticsByPath.delete(closed.canonicalPath);
    }
    this.emitNotification({
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: { uri: targetUri, diagnostics: [] }
    });
    this.scheduleRecompute();
  }

  /**
   * Invalidates cached configuration on `workspace/didChangeWatchedFiles` and schedules open-tab recomputation.
   */
  public didChangeWatchedFiles(): void {
    this.resolveBackend().invalidateConfig();
    this.documentStore.bumpRevision();
    this.scheduleRecompute();
  }

  /**
   * Evaluates 1-click `quickfix` code actions for `textDocument/codeAction`.
   *
   * @param params - Requested document, cursor range, and client diagnostic context.
   */
  public computeCodeActions(params: LspCodeActionParams | undefined): readonly LspCodeAction[] {
    if (params === undefined) {
      return [];
    }
    const onlyKinds = params.context.only;
    if (onlyKinds !== undefined && !onlyKinds.some(kind => kind === 'quickfix' || kind.startsWith('quickfix.'))) {
      return [];
    }
    const canonicalPath = fileUriToCanonicalPath(params.textDocument.uri);
    if (!canonicalPath.endsWith('.ts') || canonicalPath.endsWith('.d.ts')) {
      return [];
    }
    const sourceText = this.documentStore.resolveSourceText(canonicalPath);
    if (sourceText === undefined) {
      return [];
    }
    const { start, end } = this.offsetConverter.rangeToOffsets(sourceText, params.range);
    const contextCodes = params.context.diagnostics
      .map(diag => (typeof diag.code === 'number' ? diag.code : Number(diag.code)))
      .filter(code => Number.isInteger(code));

    const effectiveCodes =
      contextCodes.length > 0
        ? contextCodes
        : (this.latestBackendDiagnosticsByPath.get(canonicalPath) ?? [])
            .filter(diag => start <= diag.start + diag.length && end >= diag.start)
            .map(diag => diag.code);

    if (effectiveCodes.length === 0) {
      return [];
    }

    const fixes = this.resolveBackend().evaluateCodeFixes(this.documentStore.snapshot(), {
      filePath: canonicalPath,
      start,
      end,
      errorCodes: effectiveCodes
    });
    const conversionContext = this.createConversionContext();
    return fixes.map(fix => this.offsetConverter.toLspCodeAction(fix, conversionContext, params.context.diagnostics));
  }

  /**
   * Synchronously flushes any pending debounced diagnostic recomputation.
   */
  public flush(): void {
    this.cancelTimer();
    if (this.pendingRecompute) {
      this.pendingRecompute = false;
      this.recomputeAndPublishDiagnostics();
    }
  }

  /**
   * Cancels any active debounce timer without publishing further diagnostics.
   */
  public dispose(): void {
    this.cancelTimer();
    this.pendingRecompute = false;
  }

  private cancelTimer(): void {
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
  }

  private scheduleRecompute(): void {
    if (this.debounceMs <= 0) {
      this.recomputeAndPublishDiagnostics();
      return;
    }
    this.cancelTimer();
    this.pendingRecompute = true;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.pendingRecompute = false;
      this.recomputeAndPublishDiagnostics();
    }, this.debounceMs);
  }

  private recomputeAndPublishDiagnostics(): void {
    const snapshot = this.documentStore.snapshot();
    const openTsDocs = this.documentStore
      .listOpenDocuments()
      .filter(doc => doc.canonicalPath.endsWith('.ts') && !doc.isDeclarationFile);
    const hasWorkspaceDoc = openTsDocs.some(doc => !isTestSourcePath(doc.canonicalPath));
    const workspaceDiags = hasWorkspaceDoc ? this.resolveBackend().evaluateDiagnostics(snapshot) : undefined;
    const conversionContext = this.createConversionContext();

    for (const doc of openTsDocs) {
      const rawDiags = isTestSourcePath(doc.canonicalPath)
        ? this.resolveBackend().evaluateTestFileDiagnostics(snapshot, doc.canonicalPath)
        : (workspaceDiags?.get(doc.canonicalPath) ?? []);
      this.latestBackendDiagnosticsByPath.set(doc.canonicalPath, rawDiags);
      const lspDiagnostics = rawDiags.map(diag => this.offsetConverter.toLspDiagnostic(diag, conversionContext));
      const serialized = JSON.stringify(lspDiagnostics);
      if (this.lastPublishedPayloadByUri.get(doc.uri) !== serialized) {
        this.lastPublishedPayloadByUri.set(doc.uri, serialized);
        this.emitNotification({
          jsonrpc: '2.0',
          method: 'textDocument/publishDiagnostics',
          params: { uri: doc.uri, diagnostics: lspDiagnostics }
        });
      }
    }
  }

  private createConversionContext(): LspDocumentConversionContext {
    return {
      resolveSourceText: (filePath: string) => this.documentStore.resolveSourceText(filePath),
      resolveUri: (filePath: string) => this.documentStore.resolveUri(filePath)
    };
  }
}
