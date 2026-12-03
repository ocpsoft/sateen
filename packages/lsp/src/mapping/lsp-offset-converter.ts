/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LspCodeAction, LspTextEdit } from '../models/lsp-action-and-lifecycle-models';
import type { LspBackendCodeFix, LspBackendDiagnostic } from '../models/lsp-backend-models';
import type { LspOffsetSpan, LspPosition, LspRange } from '../models/lsp-jsonrpc-models';
import type { LspDiagnostic, LspDiagnosticRelatedInformation } from '../models/lsp-protocol-models';

/**
 * Source-text and URI lookup callbacks passed to {@link LspOffsetConverter} when mapping diagnostics and Quick Fixes.
 */
export type LspDocumentConversionContext = {
  /**
   * Resolves current UTF-16 text for `filePath` from open editor buffers or disk fallback.
   */
  readonly resolveSourceText: (filePath: string) => string | undefined;

  /**
   * Resolves the client-facing `file://` URI for `filePath`.
   */
  readonly resolveUri: (filePath: string) => string;
};

function computeLineContentEnd(sourceText: string, lineStarts: readonly number[], lineIndex: number): number {
  if (lineIndex + 1 >= lineStarts.length) {
    return sourceText.length;
  }
  const beforeBreak = lineStarts[lineIndex + 1] - 1;
  return sourceText.charCodeAt(beforeBreak) === 10 && sourceText.charCodeAt(beforeBreak - 1) === 13
    ? beforeBreak - 1
    : beforeBreak;
}

/**
 * Converts UTF-16 character offsets to and from LSP 3.17 `{ line, character }` coordinates in `O(log L)` time.
 */
export class LspOffsetConverter {
  private cachedText: string | undefined;
  private cachedLineStarts: readonly number[] = [0];

  /**
   * Precomputes zero-based UTF-16 character start offsets for each line (`\n`, `\r\n`, and `\r`).
   *
   * @param sourceText - Document text to index.
   */
  public computeLineStarts(sourceText: string): readonly number[] {
    if (this.cachedText === sourceText) {
      return this.cachedLineStarts;
    }
    const starts: number[] = [0];
    for (let index = 0; index < sourceText.length; index += 1) {
      const code = sourceText.charCodeAt(index);
      if (code === 13) {
        if (index + 1 < sourceText.length && sourceText.charCodeAt(index + 1) === 10) {
          index += 1;
        }
        starts.push(index + 1);
      } else if (code === 10) {
        starts.push(index + 1);
      }
    }
    this.cachedText = sourceText;
    this.cachedLineStarts = starts;
    return starts;
  }

  /**
   * Converts a zero-based UTF-16 character offset into an {@link LspPosition} via binary search.
   *
   * @param sourceText - Document text containing `offset`.
   * @param offset - Zero-based UTF-16 character offset.
   */
  public offsetToPosition(sourceText: string, offset: number): LspPosition {
    const lineStarts = this.computeLineStarts(sourceText);
    const clamped = Math.max(0, Math.min(offset, sourceText.length));
    let low = 0;
    let high = lineStarts.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      if (lineStarts[mid] <= clamped) {
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return {
      line: high,
      character: clamped - lineStarts[high]
    };
  }

  /**
   * Converts an {@link LspPosition} into a clamped zero-based UTF-16 character offset.
   *
   * @param sourceText - Document text addressed by `position`.
   * @param position - Zero-based line and UTF-16 character column.
   */
  public positionToOffset(sourceText: string, position: LspPosition): number {
    if (position.line < 0) {
      return 0;
    }
    const lineStarts = this.computeLineStarts(sourceText);
    if (position.line >= lineStarts.length) {
      return sourceText.length;
    }
    const lineStart = lineStarts[position.line];
    const lineContentEnd = computeLineContentEnd(sourceText, lineStarts, position.line);
    const clampedCharacter = Math.max(0, Math.min(position.character, lineContentEnd - lineStart));
    return lineStart + clampedCharacter;
  }

  /**
   * Converts a UTF-16 `(startOffset, length)` span into an {@link LspRange}.
   *
   * @param sourceText - Document text containing the span.
   * @param startOffset - Zero-based UTF-16 start offset.
   * @param length - UTF-16 character length.
   */
  public spanToRange(sourceText: string, startOffset: number, length: number): LspRange {
    const clampedStart = Math.max(0, Math.min(startOffset, sourceText.length));
    const clampedEnd = Math.max(clampedStart, Math.min(clampedStart + Math.max(0, length), sourceText.length));
    return {
      start: this.offsetToPosition(sourceText, clampedStart),
      end: this.offsetToPosition(sourceText, clampedEnd)
    };
  }

  /**
   * Converts an {@link LspRange} into clamped `[start, end]` UTF-16 character offsets.
   *
   * @param sourceText - Document text addressed by `range`.
   * @param range - Half-open UTF-16 range.
   */
  public rangeToOffsets(sourceText: string, range: LspRange): LspOffsetSpan {
    const start = this.positionToOffset(sourceText, range.start);
    const rawEnd = this.positionToOffset(sourceText, range.end);
    return {
      start,
      end: Math.max(start, rawEnd)
    };
  }

  /**
   * Maps a protocol-neutral {@link LspBackendDiagnostic} into an LSP 3.17 {@link LspDiagnostic}.
   *
   * @param diagnostic - Backend diagnostic with UTF-16 character spans.
   * @param context - Source-text and URI lookup callbacks.
   */
  public toLspDiagnostic(diagnostic: LspBackendDiagnostic, context: LspDocumentConversionContext): LspDiagnostic {
    const primarySource = context.resolveSourceText(diagnostic.filePath) ?? '';
    const range = this.spanToRange(primarySource, diagnostic.start, diagnostic.length);
    const relatedInformation: LspDiagnosticRelatedInformation[] = [];

    for (const related of diagnostic.relatedLocations) {
      const relatedSource = context.resolveSourceText(related.filePath) ?? '';
      relatedInformation.push({
        location: {
          uri: context.resolveUri(related.filePath),
          range: this.spanToRange(relatedSource, related.start, related.length)
        },
        message: related.message
      });
    }

    return {
      range,
      severity: diagnostic.category === 'warning' ? 2 : 1,
      ...(diagnostic.reportsUnnecessary === true ? { tags: [1] } : {}),
      code: diagnostic.code,
      source: '@sateen',
      message: diagnostic.message,
      ...(relatedInformation.length > 0 ? { relatedInformation } : {})
    };
  }

  /**
   * Maps a protocol-neutral {@link LspBackendCodeFix} into an LSP 3.17 `quickfix` {@link LspCodeAction}.
   *
   * @param fix - Backend code-fix descriptor.
   * @param context - Source-text and URI lookup callbacks.
   * @param diagnostics - Optional client diagnostics resolved by this Quick Fix.
   */
  public toLspCodeAction(
    fix: LspBackendCodeFix,
    context: LspDocumentConversionContext,
    diagnostics?: readonly LspDiagnostic[]
  ): LspCodeAction {
    const changes: Record<string, LspTextEdit[]> = {};
    for (const edit of fix.edits) {
      const targetUri = context.resolveUri(edit.filePath);
      const sourceText = context.resolveSourceText(edit.filePath) ?? '';
      const lspEdit: LspTextEdit = {
        range: this.spanToRange(sourceText, edit.start, edit.length),
        newText: edit.newText
      };
      const existing = changes[targetUri];
      if (existing !== undefined) {
        existing.push(lspEdit);
      } else {
        changes[targetUri] = [lspEdit];
      }
    }

    return {
      title: fix.description,
      kind: 'quickfix',
      ...(diagnostics !== undefined && diagnostics.length > 0 ? { diagnostics } : {}),
      edit: {
        changes
      }
    };
  }
}
