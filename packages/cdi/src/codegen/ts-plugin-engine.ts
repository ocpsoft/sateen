/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import type { CdiIdeDiagnostic, CdiIdeFileEntry, CdiIdeWorkspaceSnapshot, SateenPluginConfig } from './models';
import { canonicalizeWorkspacePath } from './security-paths';
import { CDI_SUPPORTED_CODE_FIX_CODES, CdiIdeDiagnosticsSession } from './ts-plugin/ide-diagnostics-session';

type CachedProgramSnapshot = {
  readonly snapshot: CdiIdeWorkspaceSnapshot;
};

/**
 * Incremental TypeScript Language Service decorator that adapts `tsserver`'s `ts.Program` onto
 * {@link CdiIdeDiagnosticsSession} and emits AST-anchored `ts.Diagnostic` squiggles and `ts.CodeFixAction` Quick Fixes.
 */
export class SateenLanguageServiceEngine {
  private readonly session: CdiIdeDiagnosticsSession;
  private readonly programSnapshots = new WeakMap<ts.Program, CachedProgramSnapshot>();
  private nextProgramSeq = 0;

  /**
   * Creates a language service engine anchored to `projectRoot`.
   *
   * @param tsModule - Host TypeScript compiler API object supplied by `tsserver`.
   * @param projectRoot - Project root directory reported by the TypeScript server project.
   * @param pluginConfig - Inline plugin overrides from `tsconfig.json`.
   */
  public constructor(
    private readonly tsModule: typeof ts,
    projectRoot: string,
    pluginConfig: SateenPluginConfig
  ) {
    this.session = new CdiIdeDiagnosticsSession(projectRoot, {
      pluginConfig,
      tsModule
    });
  }

  /**
   * Wraps `baseService` so `getSemanticDiagnostics`, `getSupportedCodeFixes`, and `getCodeFixesAtPosition`
   * surface live `@sateen` deployment diagnostics and 1-click Quick Fixes for workspace `.ts` files.
   *
   * @param baseService - Underlying TypeScript `LanguageService` instance.
   */
  public decorateLanguageService(baseService: ts.LanguageService): ts.LanguageService {
    return {
      ...baseService,
      getSemanticDiagnostics: (fileName: string): ts.Diagnostic[] => this.getSemanticDiagnostics(baseService, fileName),
      getSupportedCodeFixes: (fileName?: string): readonly string[] => [
        ...new Set([...baseService.getSupportedCodeFixes(fileName), ...CDI_SUPPORTED_CODE_FIX_CODES])
      ],
      getCodeFixesAtPosition: (
        fileName: string,
        start: number,
        end: number,
        errorCodes: readonly number[],
        formatOptions: ts.FormatCodeSettings,
        preferences: ts.UserPreferences
      ): readonly ts.CodeFixAction[] =>
        this.getCodeFixesAtPosition(baseService, fileName, start, end, errorCodes, formatOptions, preferences)
    };
  }

  private getSemanticDiagnostics(baseService: ts.LanguageService, fileName: string): ts.Diagnostic[] {
    const program = baseService.getProgram() as ts.Program;
    const targetSf = program.getSourceFile(fileName);
    if (targetSf === undefined) {
      return [];
    }
    const prior = baseService.getSemanticDiagnostics(fileName);
    if (targetSf.isDeclarationFile) {
      return prior;
    }
    const snapshot = this.wrapProgramSnapshot(program);
    const ideDiagnostics = this.session.getDiagnostics(snapshot, targetSf.fileName);
    if (ideDiagnostics.length === 0) {
      return prior;
    }
    return [...prior, ...ideDiagnostics.map(diag => this.toTsDiagnostic(targetSf, diag))];
  }

  private getCodeFixesAtPosition(
    baseService: ts.LanguageService,
    fileName: string,
    start: number,
    end: number,
    errorCodes: readonly number[],
    formatOptions: ts.FormatCodeSettings,
    preferences: ts.UserPreferences
  ): readonly ts.CodeFixAction[] {
    const program = baseService.getProgram() as ts.Program;
    const targetSf = program.getSourceFile(fileName);
    if (targetSf === undefined) {
      return [];
    }
    const prior = baseService.getCodeFixesAtPosition(fileName, start, end, errorCodes, formatOptions, preferences);
    if (targetSf.isDeclarationFile) {
      return prior;
    }
    const snapshot = this.wrapProgramSnapshot(program);
    const ideFixes = this.session.getCodeFixes(snapshot, {
      filePath: targetSf.fileName,
      start,
      end,
      errorCodes
    });
    if (ideFixes.length === 0) {
      return prior;
    }
    const canonicalTarget = canonicalizeWorkspacePath(targetSf.fileName);
    const converted: ts.CodeFixAction[] = ideFixes.map(fix => {
      const grouped = new Map<string, ts.TextChange[]>();
      for (const edit of fix.edits) {
        const outFileName = edit.filePath === canonicalTarget ? targetSf.fileName : edit.filePath;
        const change: ts.TextChange = { span: { start: edit.start, length: edit.length }, newText: edit.newText };
        const existing = grouped.get(outFileName);
        if (existing !== undefined) {
          existing.push(change);
        } else {
          grouped.set(outFileName, [change]);
        }
      }
      return {
        fixName: fix.fixName,
        description: fix.description,
        changes: [...grouped.entries()].map(([outFileName, textChanges]) => ({ fileName: outFileName, textChanges }))
      };
    });
    return [...prior, ...converted];
  }

  private wrapProgramSnapshot(program: ts.Program): CdiIdeWorkspaceSnapshot {
    const existing = this.programSnapshots.get(program);
    if (existing !== undefined) {
      return existing.snapshot;
    }
    this.nextProgramSeq += 1;
    const versionKey = `tsserver-prog-${this.nextProgramSeq}`;
    const byCanonical = new Map<string, CdiIdeFileEntry>();
    const openFiles: CdiIdeFileEntry[] = [];

    for (const sf of program.getSourceFiles()) {
      if (sf.isDeclarationFile) {
        continue;
      }
      const canonicalPath = canonicalizeWorkspacePath(sf.fileName);
      const entry: CdiIdeFileEntry = {
        canonicalPath,
        sourceText: sf.text,
        isDeclarationFile: false
      };
      byCanonical.set(canonicalPath, entry);
      openFiles.push(entry);
    }

    const snapshot: CdiIdeWorkspaceSnapshot = {
      versionKey,
      getFile: (filePath: string): CdiIdeFileEntry | undefined => byCanonical.get(canonicalizeWorkspacePath(filePath)),
      listOpenFiles: (): readonly CdiIdeFileEntry[] => openFiles
    };
    this.programSnapshots.set(program, { snapshot });
    return snapshot;
  }

  private toTsDiagnostic(targetSf: ts.SourceFile, diag: CdiIdeDiagnostic): ts.Diagnostic {
    return {
      file: targetSf,
      start: diag.start,
      length: diag.length,
      category:
        diag.category === 'warning' ? this.tsModule.DiagnosticCategory.Warning : this.tsModule.DiagnosticCategory.Error,
      ...(diag.reportsUnnecessary === true ? { reportsUnnecessary: true } : {}),
      code: diag.code,
      messageText: diag.message,
      source: '@sateen',
      ...(diag.relatedLocations.length > 0
        ? {
            relatedInformation: diag.relatedLocations.map(rel => ({
              category: this.tsModule.DiagnosticCategory.Message,
              code: diag.code,
              file: this.session.getSyntaxSourceFile(rel.filePath) as ts.SourceFile,
              start: rel.start,
              length: rel.length,
              messageText: rel.message
            }))
          }
        : {})
    };
  }
}
