/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalPathToFileUri, fileUriToCanonicalPath, LspDocumentStore } from '../src/documents/lsp-document-store';
import { LspOffsetConverter } from '../src/mapping/lsp-offset-converter';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('LspOffsetConverter', () => {
  it('computes line starts across LF, CRLF, and CR endings and converts offsets and ranges accurately with astral UTF-16 pairs', () => {
    const converter = new LspOffsetConverter();
    const mixedText = 'const icon = "🚀";\r\nexport class OrderService {}\r// trailing\nconst end = 1;';
    const starts = converter.computeLineStarts(mixedText);
    expect(starts).toEqual([0, 20, 49, 61]);
    expect(converter.computeLineStarts(mixedText)).toBe(starts);

    const classIndex = mixedText.indexOf('OrderService');
    const classPos = converter.offsetToPosition(mixedText, classIndex);
    expect(classPos).toEqual({ line: 1, character: 13 });
    expect(converter.positionToOffset(mixedText, classPos)).toBe(classIndex);

    const emojiLineText = 'const badge = "🚀🧪"; export class InvoiceExporter {}';
    const exporterIndex = emojiLineText.indexOf('InvoiceExporter');
    const exporterRange = converter.spanToRange(emojiLineText, exporterIndex, 'InvoiceExporter'.length);
    expect(exporterRange).toEqual({
      start: { line: 0, character: exporterIndex },
      end: { line: 0, character: exporterIndex + 'InvoiceExporter'.length }
    });
    expect(converter.rangeToOffsets(emojiLineText, exporterRange)).toEqual({
      start: exporterIndex,
      end: exporterIndex + 'InvoiceExporter'.length
    });

    expect(converter.offsetToPosition(mixedText, -10)).toEqual({ line: 0, character: 0 });
    expect(converter.offsetToPosition(mixedText, 9999)).toEqual({ line: 3, character: 14 });
    expect(converter.positionToOffset(mixedText, { line: -2, character: 5 })).toBe(0);
    expect(converter.positionToOffset(mixedText, { line: 99, character: 0 })).toBe(mixedText.length);
    expect(converter.positionToOffset(mixedText, { line: 0, character: 999 })).toBe(18);
    expect(converter.positionToOffset(mixedText, { line: 1, character: 999 })).toBe(48);
    expect(
      converter.rangeToOffsets(mixedText, {
        start: { line: 2, character: 5 },
        end: { line: 1, character: 0 }
      })
    ).toEqual({ start: 54, end: 54 });
  });

  it('maps backend diagnostics and multi-file Quick Fix edits into LSP 3.17 payloads', () => {
    const converter = new LspOffsetConverter();
    const sources = new Map<string, string>([
      [
        '/workspace/src/order-service.ts',
        'import { inject } from "@angular/core";\nconst svc = inject(PaymentGateway);'
      ],
      ['/workspace/src/payment-gateway.ts', 'export interface PaymentGateway {\n  charge(cents: number): void;\n}']
    ]);
    const context = {
      resolveSourceText: (filePath: string) => sources.get(filePath),
      resolveUri: (filePath: string) => `file://${filePath}`
    };

    const standaloneDiag = converter.toLspDiagnostic(
      {
        filePath: '/workspace/src/missing.ts',
        start: 0,
        length: 4,
        code: 96501,
        errorCode: 'MISSING_BINDING',
        message: 'No binding found for PaymentGateway.',
        relatedLocations: []
      },
      context
    );
    expect(standaloneDiag).toEqual({
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      severity: 1,
      code: 96501,
      source: '@sateen',
      message: 'No binding found for PaymentGateway.'
    });

    const warningUnnecessaryDiag = converter.toLspDiagnostic(
      {
        filePath: '/workspace/src/order-service.ts',
        start: 0,
        length: 6,
        code: 96527,
        errorCode: 'UNUSED_TEST_DEPLOYMENT_BINDING',
        message: "Unused binding 'FakeGateway' in TestDeployment.",
        relatedLocations: [],
        category: 'warning',
        reportsUnnecessary: true
      },
      context
    );
    expect(warningUnnecessaryDiag).toEqual({
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
      severity: 2,
      tags: [1],
      code: 96527,
      source: '@sateen',
      message: "Unused binding 'FakeGateway' in TestDeployment."
    });

    const linkedDiag = converter.toLspDiagnostic(
      {
        filePath: '/workspace/src/order-service.ts',
        start: 52,
        length: 22,
        code: 96523,
        errorCode: 'LAZY_SYNC_INJECTION',
        message: 'Use injectLazy for lazy PaymentGateway.',
        relatedLocations: [
          {
            filePath: '/workspace/src/payment-gateway.ts',
            start: 17,
            length: 14,
            message: 'Declared here'
          },
          {
            filePath: '/workspace/src/untracked.ts',
            start: 0,
            length: 5,
            message: 'Fallback span'
          }
        ]
      },
      context
    );
    expect(linkedDiag.relatedInformation).toHaveLength(2);
    expect(linkedDiag.relatedInformation?.[0]?.location.uri).toBe('file:///workspace/src/payment-gateway.ts');

    const action = converter.toLspCodeAction(
      {
        fixName: 'cdiReplaceWithInjectLazy',
        description: "Replace 'inject(...)' with 'injectLazy(...)'",
        edits: [
          {
            filePath: '/workspace/src/order-service.ts',
            start: 39,
            length: 0,
            newText: '\nimport { injectLazy } from "@sateen/plugin-angular";'
          },
          {
            filePath: '/workspace/src/order-service.ts',
            start: 52,
            length: 6,
            newText: 'injectLazy'
          },
          {
            filePath: '/workspace/src/untracked.ts',
            start: 0,
            length: 0,
            newText: '// header\n'
          }
        ]
      },
      context,
      [linkedDiag]
    );
    expect(action.kind).toBe('quickfix');
    expect(action.diagnostics).toEqual([linkedDiag]);
    expect(action.edit?.changes?.['file:///workspace/src/order-service.ts']).toHaveLength(2);

    const actionWithoutDiagnostics = converter.toLspCodeAction(
      {
        fixName: 'cdiNoop',
        description: 'Insert comment',
        edits: []
      },
      context
    );
    expect(actionWithoutDiagnostics.diagnostics).toBeUndefined();
  });
});

describe('LspDocumentStore', () => {
  it('canonicalizes symlinked and percent-encoded URIs and tracks incremental, full, saved, and closed buffers', () => {
    const rawRoot = createTempDir('sateen-lsp-doc-');
    const realProjectDir = path.join(rawRoot, 'Real Workspace');
    const symlinkProjectDir = path.join(rawRoot, 'SymlinkWorkspace');
    fs.mkdirSync(path.join(realProjectDir, 'src'), { recursive: true });
    fs.symlinkSync(realProjectDir, symlinkProjectDir, 'dir');

    const diskOnlyFile = path.join(realProjectDir, 'src', 'saved-gateway.ts');
    fs.writeFileSync(diskOnlyFile, 'export class SavedGateway {}', 'utf8');

    const unsavedViaSymlink = path.join(symlinkProjectDir, 'src', 'unsaved-order.ts');
    const symlinkUri = pathToFileURL(unsavedViaSymlink).href;
    const expectedCanonicalUnsaved = path.join(fs.realpathSync(realProjectDir), 'src', 'unsaved-order.ts');

    expect(fileUriToCanonicalPath(symlinkUri)).toBe(expectedCanonicalUnsaved);
    expect(fileUriToCanonicalPath(unsavedViaSymlink)).toBe(expectedCanonicalUnsaved);
    expect(canonicalPathToFileUri(unsavedViaSymlink)).toBe(pathToFileURL(expectedCanonicalUnsaved).href);

    const store = new LspDocumentStore();
    const opened = store.openDocument({
      uri: symlinkUri,
      languageId: 'typescript',
      version: 1,
      text: 'export class OrderProcessor {\n  public status(): string {\n    return "draft";\n  }\n}'
    });
    expect(opened.canonicalPath).toBe(expectedCanonicalUnsaved);
    expect(opened.isDeclarationFile).toBe(false);
    expect(store.resolveUri(expectedCanonicalUnsaved)).toBe(symlinkUri);
    expect(store.resolveUri(diskOnlyFile)).toBe(canonicalPathToFileUri(diskOnlyFile));

    const dtsUri = pathToFileURL(path.join(realProjectDir, 'src', 'types.d.ts')).href;
    store.openDocument({
      uri: dtsUri,
      languageId: 'typescript',
      version: 1,
      text: 'export interface ExternalConfig {}'
    });
    expect(store.getOpenDocumentByPath(path.join(realProjectDir, 'src', 'types.d.ts'))?.isDeclarationFile).toBe(true);

    const v1Key = store.snapshot().versionKey;
    store.changeDocument({ uri: symlinkUri, version: 2 }, [
      {
        range: { start: { line: 2, character: 12 }, end: { line: 2, character: 17 } },
        text: 'submitted'
      }
    ]);
    expect(store.resolveSourceText(expectedCanonicalUnsaved)).toContain('return "submitted";');

    store.changeDocument({ uri: symlinkUri, version: null }, [{ text: 'export class OrderProcessor {}' }]);
    expect(store.resolveSourceText(expectedCanonicalUnsaved)).toBe('export class OrderProcessor {}');

    const diskUri = pathToFileURL(diskOnlyFile).href;
    store.changeDocument({ uri: diskUri, version: 1 }, [
      {
        range: { start: { line: 0, character: 13 }, end: { line: 0, character: 25 } },
        text: 'EditedGateway'
      }
    ]);
    expect(store.resolveSourceText(diskOnlyFile)).toBe('export class EditedGateway {}');

    const brandNewUri = pathToFileURL(path.join(realProjectDir, 'src', 'brand-new.ts')).href;
    store.changeDocument({ uri: brandNewUri, version: 1 }, [{ text: 'export class BrandNewBean {}' }]);

    expect(
      store.saveDocument(symlinkUri, 'export class OrderProcessor { readonly saved = true; }')?.sourceText
    ).toContain('saved = true');
    expect(store.saveDocument(symlinkUri)?.sourceText).toContain('saved = true');
    expect(store.saveDocument(pathToFileURL(path.join(realProjectDir, 'src', 'never-opened.ts')).href)).toBeUndefined();

    const snap = store.snapshot();
    expect(snap.versionKey).not.toBe(v1Key);
    expect(snap.getFile(expectedCanonicalUnsaved)?.sourceText).toContain('saved = true');
    expect(snap.listOpenFiles().length).toBe(4);
    expect(store.listOpenDocuments().length).toBe(4);
    expect(store.bumpRevision()).not.toBe(snap.versionKey);

    expect(store.closeDocument(symlinkUri)?.canonicalPath).toBe(expectedCanonicalUnsaved);
    expect(store.closeDocument(symlinkUri)).toBeUndefined();
    expect(store.resolveSourceText(diskOnlyFile)).toContain('EditedGateway');
    store.closeDocument(diskUri);
    expect(store.resolveSourceText(diskOnlyFile)).toBe('export class SavedGateway {}');
    expect(store.resolveSourceText(path.join(realProjectDir, 'src', 'missing.ts'))).toBeUndefined();
  });
});
