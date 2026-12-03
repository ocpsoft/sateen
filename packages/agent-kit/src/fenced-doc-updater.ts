/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Opening HTML comment marker delimiting a `@sateen/agent-kit` managed markdown section.
 */
export const AGENT_KIT_FENCE_START = '<!-- sateen:begin -->';

/**
 * Closing HTML comment marker delimiting a `@sateen/agent-kit` managed markdown section.
 */
export const AGENT_KIT_FENCE_END = '<!-- sateen:end -->';

/**
 * Result of synchronizing a fenced `@sateen/agent-kit` block inside a markdown document.
 */
export type FencedDocumentUpdateResult = {
  /**
   * Complete rendered markdown document content with trailing newline.
   */
  readonly content: string;

  /**
   * `true` when `content` differs from the prior document content.
   */
  readonly changed: boolean;
};

/**
 * Behavioral contract synchronizing fenced `@sateen` rule blocks inside `AGENTS.md` or `CLAUDE.md`.
 */
export interface FencedMarkdownSyncer {
  /**
   * Inserts or updates the managed `<!-- sateen:begin --> ... <!-- sateen:end -->` section while preserving surrounding user content.
   *
   * @param existingContent - Current file content, or `undefined` when the target file does not exist yet.
   * @param sectionMarkdown - Canonical markdown body to place inside the fence markers.
   */
  renderManagedDocument(existingContent: string | undefined, sectionMarkdown: string): FencedDocumentUpdateResult;

  /**
   * Returns `true` when `existingContent` already contains an up-to-date fenced section matching `sectionMarkdown`.
   *
   * @param existingContent - Current file content, or `undefined` when missing.
   * @param sectionMarkdown - Expected canonical markdown body.
   */
  isDocumentFresh(existingContent: string | undefined, sectionMarkdown: string): boolean;
}

/**
 * Idempotently injects and updates fenced `<!-- sateen:begin --> ... <!-- sateen:end -->` sections inside markdown files.
 */
export class FencedDocUpdater implements FencedMarkdownSyncer {
  /**
   * Renders the target markdown document with an inserted or updated `@sateen` fenced section.
   *
   * @param existingContent - Existing markdown content on disk, if any.
   * @param sectionMarkdown - Canonical section body to wrap in fence markers.
   */
  public renderManagedDocument(
    existingContent: string | undefined,
    sectionMarkdown: string
  ): FencedDocumentUpdateResult {
    const fencedBlock = `${AGENT_KIT_FENCE_START}\n${sectionMarkdown.trim()}\n${AGENT_KIT_FENCE_END}`;
    if (existingContent === undefined || existingContent.trim().length === 0) {
      const content = `${fencedBlock}\n`;
      return {
        content,
        changed: content !== existingContent
      };
    }

    const startIndex = existingContent.indexOf(AGENT_KIT_FENCE_START);
    const endIndex = existingContent.indexOf(AGENT_KIT_FENCE_END);
    if (startIndex !== -1 && endIndex > startIndex) {
      const prefix = existingContent.slice(0, startIndex);
      const suffix = existingContent.slice(endIndex + AGENT_KIT_FENCE_END.length);
      const nextContent = `${prefix}${fencedBlock}${suffix}`;
      return {
        content: nextContent,
        changed: nextContent !== existingContent
      };
    }

    const nextContent = `${existingContent.trimEnd()}\n\n${fencedBlock}\n`;
    return {
      content: nextContent,
      changed: true
    };
  }

  /**
   * Checks whether `existingContent` is defined and matches the rendered output of {@link renderManagedDocument}.
   *
   * @param existingContent - Existing markdown content on disk, if any.
   * @param sectionMarkdown - Expected canonical section body.
   */
  public isDocumentFresh(existingContent: string | undefined, sectionMarkdown: string): boolean {
    if (existingContent === undefined) {
      return false;
    }
    return !this.renderManagedDocument(existingContent, sectionMarkdown).changed;
  }
}
