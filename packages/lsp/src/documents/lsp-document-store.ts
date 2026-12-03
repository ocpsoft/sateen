/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonicalizeWorkspacePath } from '@sateen/cdi/codegen';
import { LspOffsetConverter } from '../mapping/lsp-offset-converter';
import type { LspWorkspaceFileEntry, LspWorkspaceSnapshot } from '../models/lsp-backend-models';
import type {
  LspTextDocumentContentChangeEvent,
  LspTextDocumentItem,
  LspVersionedTextDocumentIdentifier
} from '../models/lsp-protocol-models';

/**
 * Tracked open editor buffer metadata stored in {@link LspDocumentStore}.
 */
export type LspOpenDocument = {
  /**
   * Symlink-resolved canonical filesystem path.
   */
  readonly canonicalPath: string;

  /**
   * Client `file://` URI used when opening the document.
   */
  readonly uri: string;

  /**
   * Editor language identifier.
   */
  readonly languageId: string;

  /**
   * Latest client document version (`null` when unversioned).
   */
  readonly version: number | null;

  /**
   * Current unsaved UTF-16 source text.
   */
  readonly sourceText: string;

  /**
   * `true` when `canonicalPath` ends with `.d.ts`.
   */
  readonly isDeclarationFile: boolean;
};

/**
 * Converts a `file://` URI or filesystem path into a symlink-resolved canonical path (resolving the nearest existing ancestor directory for unsaved files).
 *
 * @param uriOrPath - `file://` URI or raw filesystem path.
 */
export function fileUriToCanonicalPath(uriOrPath: string): string {
  const rawPath = uriOrPath.startsWith('file://') ? fileURLToPath(uriOrPath) : uriOrPath;
  return canonicalizeWorkspacePath(rawPath);
}

/**
 * Converts a filesystem path into a canonical `file://` URI after resolving ancestor directory symlinks.
 *
 * @param filePath - Raw or canonical filesystem path.
 */
export function canonicalPathToFileUri(filePath: string): string {
  return pathToFileURL(canonicalizeWorkspacePath(filePath)).href;
}

/**
 * In-memory store tracking open LSP text documents, incremental UTF-16 edits, and monotonic snapshot revisions.
 */
export class LspDocumentStore {
  private readonly documentsByPath = new Map<string, LspOpenDocument>();
  private revision = 0;

  /**
   * Creates an open-buffer document store.
   *
   * @param offsetConverter - UTF-16 line/column converter used to apply incremental `didChange` ranges.
   */
  public constructor(private readonly offsetConverter: LspOffsetConverter = new LspOffsetConverter()) {}

  /**
   * Registers or replaces an open buffer on `textDocument/didOpen`.
   *
   * @param item - Opened document descriptor.
   */
  public openDocument(item: LspTextDocumentItem): LspOpenDocument {
    const canonicalPath = fileUriToCanonicalPath(item.uri);
    const entry: LspOpenDocument = {
      canonicalPath,
      uri: item.uri,
      languageId: item.languageId,
      version: item.version,
      sourceText: item.text,
      isDeclarationFile: canonicalPath.endsWith('.d.ts')
    };
    this.documentsByPath.set(canonicalPath, entry);
    this.revision += 1;
    return entry;
  }

  /**
   * Applies sequential incremental or full `contentChanges` on `textDocument/didChange`.
   *
   * @param identifier - Versioned document identifier.
   * @param changes - Ordered incremental or full replacement events.
   */
  public changeDocument(
    identifier: LspVersionedTextDocumentIdentifier,
    changes: readonly LspTextDocumentContentChangeEvent[]
  ): LspOpenDocument {
    const canonicalPath = fileUriToCanonicalPath(identifier.uri);
    const existing = this.documentsByPath.get(canonicalPath);
    let currentText =
      existing !== undefined
        ? existing.sourceText
        : fs.existsSync(canonicalPath)
          ? fs.readFileSync(canonicalPath, 'utf8')
          : '';

    for (const change of changes) {
      if (change.range === undefined) {
        currentText = change.text;
      } else {
        const { start, end } = this.offsetConverter.rangeToOffsets(currentText, change.range);
        currentText = `${currentText.slice(0, start)}${change.text}${currentText.slice(end)}`;
      }
    }

    const updated: LspOpenDocument = {
      canonicalPath,
      uri: existing !== undefined ? existing.uri : identifier.uri,
      languageId: existing !== undefined ? existing.languageId : 'typescript',
      version: identifier.version,
      sourceText: currentText,
      isDeclarationFile: canonicalPath.endsWith('.d.ts')
    };
    this.documentsByPath.set(canonicalPath, updated);
    this.revision += 1;
    return updated;
  }

  /**
   * Synchronizes optional saved text and bumps the snapshot revision on `textDocument/didSave`.
   *
   * @param uri - Saved document `file://` URI.
   * @param savedText - Optional full text supplied on `didSave`.
   */
  public saveDocument(uri: string, savedText?: string): LspOpenDocument | undefined {
    const canonicalPath = fileUriToCanonicalPath(uri);
    const existing = this.documentsByPath.get(canonicalPath);
    this.revision += 1;
    if (existing === undefined) {
      return undefined;
    }
    if (savedText === undefined) {
      return existing;
    }
    const updated: LspOpenDocument = {
      ...existing,
      sourceText: savedText
    };
    this.documentsByPath.set(canonicalPath, updated);
    return updated;
  }

  /**
   * Removes an open buffer on `textDocument/didClose`, returning its prior record if tracked.
   *
   * @param uri - Closed document `file://` URI.
   */
  public closeDocument(uri: string): LspOpenDocument | undefined {
    const canonicalPath = fileUriToCanonicalPath(uri);
    const existing = this.documentsByPath.get(canonicalPath);
    if (existing === undefined) {
      return undefined;
    }
    this.documentsByPath.delete(canonicalPath);
    this.revision += 1;
    return existing;
  }

  /**
   * Advances the monotonic revision counter when external watched files change on disk.
   */
  public bumpRevision(): string {
    this.revision += 1;
    return `lsp-v${this.revision}`;
  }

  /**
   * Looks up a tracked open document by canonical or raw filesystem path.
   *
   * @param filePath - Candidate filesystem path.
   */
  public getOpenDocumentByPath(filePath: string): LspOpenDocument | undefined {
    return this.documentsByPath.get(fileUriToCanonicalPath(filePath));
  }

  /**
   * Lists all currently open documents sorted deterministically by canonical path.
   */
  public listOpenDocuments(): readonly LspOpenDocument[] {
    return [...this.documentsByPath.values()].sort((left, right) =>
      left.canonicalPath.localeCompare(right.canonicalPath)
    );
  }

  /**
   * Resolves the client `file://` URI for `filePath` (preferring the active tab URI when open).
   *
   * @param filePath - Canonical or raw filesystem path.
   */
  public resolveUri(filePath: string): string {
    const canonicalPath = fileUriToCanonicalPath(filePath);
    const openDoc = this.documentsByPath.get(canonicalPath);
    return openDoc !== undefined ? openDoc.uri : canonicalPathToFileUri(canonicalPath);
  }

  /**
   * Resolves current UTF-16 source text for `filePath` from open editor buffers or disk fallback.
   *
   * @param filePath - Canonical or raw filesystem path.
   */
  public resolveSourceText(filePath: string): string | undefined {
    const canonicalPath = fileUriToCanonicalPath(filePath);
    const openDoc = this.documentsByPath.get(canonicalPath);
    if (openDoc !== undefined) {
      return openDoc.sourceText;
    }
    return fs.existsSync(canonicalPath) ? fs.readFileSync(canonicalPath, 'utf8') : undefined;
  }

  /**
   * Captures an immutable {@link LspWorkspaceSnapshot} for {@link LspDiagnosticsBackend} evaluation.
   */
  public snapshot(): LspWorkspaceSnapshot {
    const versionKey = `lsp-v${this.revision}`;
    const frozenByPath = new Map<string, LspWorkspaceFileEntry>();
    const sortedEntries: LspWorkspaceFileEntry[] = [];

    for (const doc of this.listOpenDocuments()) {
      const entry: LspWorkspaceFileEntry = {
        canonicalPath: doc.canonicalPath,
        sourceText: doc.sourceText,
        isDeclarationFile: doc.isDeclarationFile
      };
      frozenByPath.set(doc.canonicalPath, entry);
      sortedEntries.push(entry);
    }

    return {
      versionKey,
      getFile: (filePath: string): LspWorkspaceFileEntry | undefined =>
        frozenByPath.get(fileUriToCanonicalPath(filePath)),
      listOpenFiles: (): readonly LspWorkspaceFileEntry[] => sortedEntries
    };
  }
}
