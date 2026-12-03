/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import initSateenPlugin, { CDI_CODE_FIX_NAMES, CDI_DIAGNOSTIC_CODES } from '@sateen/cdi/ts-plugin';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

const ANGULAR_CORE_DTS = `export declare function Component(meta?: Record<string, unknown>): ClassDecorator;
export declare function Directive(meta?: Record<string, unknown>): ClassDecorator;
export declare function Pipe(meta?: Record<string, unknown>): ClassDecorator;
export declare function Injectable(meta?: Record<string, unknown>): ClassDecorator;
export declare function Inject(token: unknown): ParameterDecorator & PropertyDecorator;
export declare function Optional(): ParameterDecorator & PropertyDecorator;
export declare function inject<TokenType>(token: TokenType, options?: { readonly optional?: boolean; readonly qualifier?: string }): TokenType;
export declare function inject<TokenType>(options?: { readonly optional?: boolean; readonly qualifier?: string }): TokenType;
`;

const PLUGIN_ANGULAR_DTS = `export declare function injectLazy<TokenType>(token?: unknown, options?: { readonly optional?: boolean; readonly qualifier?: string }): Promise<TokenType>;
export declare function injectLazySignal<TokenType>(token?: unknown, options?: { readonly optional?: boolean; readonly qualifier?: string }): () => TokenType | undefined;
`;

class AngularLazyEditorHarness {
  private readonly buffers = new Map<string, { content: string; version: number }>();
  public readonly languageService: ts.LanguageService;
  public readonly rootDir: string;

  public constructor(workspace: TempCdiWorkspace) {
    this.rootDir = workspace.rootDir;
    const containerTypesPath = path.resolve(import.meta.dirname, '../../packages/cdi/src/index.ts');
    const ngCorePath = workspace.writeFile('ambient-types/angular-core.d.ts', ANGULAR_CORE_DTS);
    const pluginNgPath = workspace.writeFile('ambient-types/plugin-angular.d.ts', PLUGIN_ANGULAR_DTS);

    const compilerOptions: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      experimentalDecorators: true,
      strict: true,
      skipLibCheck: true,
      baseUrl: this.rootDir,
      paths: {
        '@sateen/cdi': [containerTypesPath],
        '@angular/core': [ngCorePath],
        '@sateen/plugin-angular': [pluginNgPath]
      }
    };

    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => [...this.buffers.keys()],
      getScriptVersion: fileName => String(this.buffers.get(path.resolve(fileName))?.version ?? 0),
      getScriptSnapshot: fileName => {
        const resolved = path.resolve(fileName);
        const open = this.buffers.get(resolved);
        if (open !== undefined) {
          return ts.ScriptSnapshot.fromString(open.content);
        }
        if (fs.existsSync(resolved)) {
          return ts.ScriptSnapshot.fromString(fs.readFileSync(resolved, 'utf8'));
        }
        return undefined;
      },
      getCurrentDirectory: () => this.rootDir,
      getCompilationSettings: () => compilerOptions,
      getDefaultLibFileName: opts => ts.getDefaultLibFilePath(opts),
      fileExists: fileName => this.buffers.has(path.resolve(fileName)) || ts.sys.fileExists(fileName),
      readFile: fileName => this.buffers.get(path.resolve(fileName))?.content ?? ts.sys.readFile(fileName),
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories
    };

    const baseLs = ts.createLanguageService(host, ts.createDocumentRegistry());
    const pluginFactory = initSateenPlugin({ typescript: ts });
    this.languageService = pluginFactory.create({
      languageService: baseLs,
      languageServiceHost: host,
      project: { getCurrentDirectory: () => this.rootDir },
      config: { angularTransformEnabled: true }
    } as unknown as ts.server.PluginCreateInfo);
  }

  public updateBuffer(relPath: string, content: string): string {
    const absPath = path.join(this.rootDir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
    const prev = this.buffers.get(absPath);
    this.buffers.set(absPath, { content, version: (prev?.version ?? 0) + 1 });
    return absPath;
  }

  public getCdiDiagnostics(absPath: string): readonly ts.Diagnostic[] {
    return this.languageService.getSemanticDiagnostics(absPath).filter(d => d.source === '@sateen');
  }

  public getCodeFixes(absPath: string, diag: ts.Diagnostic): readonly ts.CodeFixAction[] {
    const start = diag.start ?? 0;
    const end = start + (diag.length ?? 0);
    return this.languageService.getCodeFixesAtPosition(absPath, start, end, [diag.code], {}, {});
  }

  public applyCodeFix(absPath: string, fix: ts.CodeFixAction): string {
    const fileChanges = fix.changes.find(c => path.resolve(c.fileName) === path.resolve(absPath));
    expect(fileChanges).toBeDefined();
    let text = this.buffers.get(absPath)?.content ?? fs.readFileSync(absPath, 'utf8');
    const sorted = [...(fileChanges?.textChanges ?? [])].sort((a, b) => b.span.start - a.span.start);
    for (const change of sorted) {
      text = text.slice(0, change.span.start) + change.newText + text.slice(change.span.start + change.span.length);
    }
    this.updateBuffer(path.relative(this.rootDir, absPath), text);
    return text;
  }
}

describe('Angular 3-Tier Lazy Proxy & AsyncProvider<T> IDE Diagnostics and Quick Fixes (@sateen/cdi/ts-plugin)', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-ng-lazy-ide-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  it('allows Tier 1 transparent @Lazy() async proxies, Tier 2 inject<Lazy<T>>(), and Tier 3 inject<AsyncProvider<T>>() while rejecting non-async contracts with 3 Quick Fixes', () => {
    const ws = createWorkspace();
    const editor = new AngularLazyEditorHarness(ws);

    editor.updateBuffer(
      'src/services.ts',
      `import { defineContract, Lazy, Named, Singleton } from '@sateen/cdi';

export interface AsyncPdfExporter {
  renderPdf(doc: string): Promise<string>;
}

export interface AsyncReportService {
  buildReport(id: string): Promise<string>;
}

export interface SyncCsvExporter {
  exportCsv(): string;
}

export const AsyncPdfContract = defineContract<AsyncPdfExporter>('AsyncPdfExporter');
export const SyncCsvContract = defineContract<SyncCsvExporter>('SyncCsvExporter');

@Singleton()
@Lazy()
export class LazyAsyncPdfExporter implements AsyncPdfExporter {
  public async renderPdf(doc: string): Promise<string> {
    return \`pdf:\${doc}\`;
  }
}

@Singleton()
export class EagerAsyncReportService implements AsyncReportService {
  public async buildReport(id: string): Promise<string> {
    return \`report:\${id}\`;
  }
}

@Singleton()
@Lazy()
export class LazySyncCsvExporter implements SyncCsvExporter {
  public exportCsv(): string {
    return 'a,b';
  }
}

@Singleton()
@Named('eu')
export class EuSyncHelper {
  public readonly region = 'eu';
  public async run(): Promise<string> {
    return this.region;
  }
}
`
    );

    // 1. Valid Tier 1, Tier 2, Tier 3 inject() call sites produce zero diagnostics
    const validComp = editor.updateBuffer(
      'src/valid-tiers.component.ts',
      `import { Component, inject } from '@angular/core';
import type { AsyncProvider, Lazy } from '@sateen/cdi';
import {
  type AsyncPdfExporter,
  type AsyncReportService,
  AsyncPdfContract,
  EagerAsyncReportService,
  LazyAsyncPdfExporter,
  LazySyncCsvExporter,
  type SyncCsvExporter
} from './services';

@Component({ selector: 'app-valid-tiers', template: '' })
export class ValidTiersComponent {
  private readonly pdfByContract = inject(AsyncPdfContract);
  private readonly pdfByType = inject<AsyncPdfExporter>();
  private readonly pdfByClass = inject(LazyAsyncPdfExporter);
  private readonly lazyEagerReport = inject<Lazy<AsyncReportService>>();
  private readonly lazyEagerClass = inject<Lazy<EagerAsyncReportService>>();
  private readonly syncLoader = inject<AsyncProvider<SyncCsvExporter>>();
  private readonly syncClassLoader = inject<AsyncProvider<LazySyncCsvExporter>>();
}
`
    );
    expect(editor.getCdiDiagnostics(validComp)).toEqual([]);

    // 2. Invalid Tier 2 inject<Lazy<SyncCsvExporter>>() -> flags 96523 naming exportCsv + unwraps Lazy in Quick Fixes
    const invalidLazyComp = editor.updateBuffer(
      'src/invalid-lazy-typearg.component.ts',
      `import { Component, inject } from '@angular/core';
import type { Lazy } from '@sateen/cdi';
import type { SyncCsvExporter } from './services';

@Component({ selector: 'app-invalid-lazy', template: '' })
export class InvalidLazyComponent {
  private readonly csv = inject<Lazy<SyncCsvExporter>>();
}
`
    );
    const lazyDiags = editor.getCdiDiagnostics(invalidLazyComp);
    expect(lazyDiags).toHaveLength(1);
    expect(lazyDiags[0].code).toBe(CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION);
    const lazyMsg = ts.flattenDiagnosticMessageText(lazyDiags[0].messageText, '\n');
    expect(lazyMsg).toContain('exportCsv');
    expect(lazyMsg).toContain('AsyncProvider<SyncCsvExporter>');

    const lazyFixes = editor.getCodeFixes(invalidLazyComp, lazyDiags[0]);
    expect(lazyFixes.map(f => f.fixName)).toEqual([
      CDI_CODE_FIX_NAMES.REPLACE_WITH_INJECT_ASYNC_PROVIDER,
      CDI_CODE_FIX_NAMES.REPLACE_WITH_INJECT_LAZY,
      CDI_CODE_FIX_NAMES.REPLACE_WITH_INJECT_LAZY_SIGNAL
    ]);

    // Applying cdiReplaceWithInjectAsyncProvider appends AsyncProvider to existing import type and unwraps Lazy<...>
    const fixedAsyncProvider = editor.applyCodeFix(invalidLazyComp, lazyFixes[0]);
    expect(fixedAsyncProvider).toContain("import type { Lazy, AsyncProvider } from '@sateen/cdi';");
    expect(fixedAsyncProvider).toContain('inject<AsyncProvider<SyncCsvExporter>>()');
    expect(editor.getCdiDiagnostics(invalidLazyComp)).toEqual([]);

    // Also verify cdiReplaceWithInjectLazy unwraps Lazy<...> when applied to inject<Lazy<SyncCsvExporter>>()
    const unwrapLazyComp = editor.updateBuffer(
      'src/unwrap-lazy.component.ts',
      `import { Component, inject } from '@angular/core';
import type { Lazy } from '@sateen/cdi';
import type { SyncCsvExporter } from './services';

@Component({ selector: 'app-unwrap-lazy', template: '' })
export class UnwrapLazyComponent {
  private readonly csv = inject<Lazy<SyncCsvExporter>>();
}
`
    );
    const unwrapDiags = editor.getCdiDiagnostics(unwrapLazyComp);
    const unwrapFixes = editor.getCodeFixes(unwrapLazyComp, unwrapDiags[0]);
    const unwrapped = editor.applyCodeFix(unwrapLazyComp, unwrapFixes[1]);
    expect(unwrapped).toContain('injectLazy<SyncCsvExporter>()');
    expect(editor.getCdiDiagnostics(unwrapLazyComp)).toEqual([]);

    // 3. cdiReplaceWithInjectAsyncProvider import insertion variants: fresh import, value import, namespace import, options preservation
    const freshImportComp = editor.updateBuffer(
      'src/fresh-async-provider.component.ts',
      `import { Component, inject } from '@angular/core';
import { LazySyncCsvExporter } from './services';

@Component({ selector: 'app-fresh', template: '' })
export class FreshAsyncProviderComponent {
  private readonly csv = inject(LazySyncCsvExporter, { optional: true });
}
`
    );
    const freshDiags = editor.getCdiDiagnostics(freshImportComp);
    expect(freshDiags).toHaveLength(1);
    const freshFixes = editor.getCodeFixes(freshImportComp, freshDiags[0]);
    const freshUpdated = editor.applyCodeFix(freshImportComp, freshFixes[0]);
    expect(freshUpdated).toContain("import type { AsyncProvider } from '@sateen/cdi';");
    expect(freshUpdated).toContain('inject<AsyncProvider<LazySyncCsvExporter>>({ optional: true })');
    expect(editor.getCdiDiagnostics(freshImportComp)).toEqual([]);

    const nsImportComp = editor.updateBuffer(
      'src/ns-async-provider.component.ts',
      `import { Component, inject } from '@angular/core';
import * as cdi from '@sateen/cdi';
import { LazySyncCsvExporter } from './services';

@Component({ selector: 'app-ns', template: '' })
export class NsAsyncProviderComponent {
  public readonly marker = cdi.Lazy;
  private readonly csv = inject(LazySyncCsvExporter);
}
`
    );
    const nsDiags = editor.getCdiDiagnostics(nsImportComp);
    const nsFixes = editor.getCodeFixes(nsImportComp, nsDiags[0]);
    const nsUpdated = editor.applyCodeFix(nsImportComp, nsFixes[0]);
    expect(nsUpdated).toContain('inject<cdi.AsyncProvider<LazySyncCsvExporter>>()');
    expect(editor.getCdiDiagnostics(nsImportComp)).toEqual([]);
  });

  it('validates Angular constructor @Inject() + @Lazy() and Sateen field @Inject() + @Lazy() sites without misclassifying @Component as a CDI bean', () => {
    const ws = createWorkspace();
    const editor = new AngularLazyEditorHarness(ws);

    editor.updateBuffer(
      'src/contracts.ts',
      `import { defineContract, Lazy, Named, Primary, Singleton } from '@sateen/cdi';

export interface AsyncPdfExporter {
  renderPdf(doc: string): Promise<string>;
}

export interface SyncCsvExporter {
  exportCsv(): string;
}

export const AsyncPdfContract = defineContract<AsyncPdfExporter>('AsyncPdfExporter');
export const SyncCsvContract = defineContract<SyncCsvExporter>('SyncCsvExporter');

@Singleton()
@Lazy()
export class LazyAsyncPdfExporter implements AsyncPdfExporter {
  public async renderPdf(doc: string): Promise<string> {
    return doc;
  }
}

@Singleton()
@Lazy()
@Named('eu')
export class EuSyncCsvExporter implements SyncCsvExporter {
  public exportCsv(): string {
    return 'eu';
  }
}

@Singleton()
@Lazy()
@Primary()
export class DefaultSyncCsvExporter implements SyncCsvExporter {
  public exportCsv(): string {
    return 'default';
  }
}
`
    );

    // Valid constructor @Inject() and Sateen field @Inject() sites -> 0 diagnostics (and never 96524!)
    const validDecorated = editor.updateBuffer(
      'src/valid-decorated.component.ts',
      `import { Component, Inject as NgInject, Optional } from '@angular/core';
import { type AsyncProvider, Inject, Lazy, Named } from '@sateen/cdi';
import {
  type AsyncPdfExporter,
  AsyncPdfContract,
  SyncCsvContract,
  type SyncCsvExporter
} from './contracts';

@Component({ selector: 'app-valid-decorated', template: '' })
export class ValidDecoratedComponent {
  @Inject()
  public readonly pdfField!: AsyncPdfExporter;

  @Inject()
  @Lazy()
  public readonly explicitLazyPdfField!: AsyncPdfExporter;

  @Inject()
  @Named('eu')
  public readonly csvLoaderField!: AsyncProvider<SyncCsvExporter>;

  public readonly plainField: string = 'ignored';

  public constructor(
    @NgInject(AsyncPdfContract) private readonly pdf: AsyncPdfExporter,
    @NgInject(AsyncPdfContract) @Lazy() private readonly lazyPdf: AsyncPdfExporter,
    @NgInject(SyncCsvContract) @Optional() private readonly csvLoader: AsyncProvider<SyncCsvExporter>
  ) {
    void this.pdf;
    void this.lazyPdf;
    void this.csvLoader;
  }
}
`
    );
    expect(editor.getCdiDiagnostics(validDecorated)).toEqual([]);

    // Invalid constructor @Inject(SyncCsvContract) and field @Inject() @Lazy() on SyncCsvExporter -> emits 96523 naming exportCsv!
    const invalidDecorated = editor.updateBuffer(
      'src/invalid-decorated.component.ts',
      `import * as ngCore from '@angular/core';
import * as cdi from '@sateen/cdi';
import { DefaultSyncCsvExporter, SyncCsvContract, type SyncCsvExporter } from './contracts';

@ngCore.Component({ selector: 'app-invalid-decorated', template: '' })
export class InvalidDecoratedComponent {
  @cdi.Inject()
  @cdi.Lazy()
  @cdi.Named('eu')
  public readonly badField!: SyncCsvExporter;

  public constructor(
    @ngCore.Inject(SyncCsvContract) private readonly badCtorContract: SyncCsvExporter,
    @cdi.Lazy() @cdi.Named('eu') private readonly badCtorDirect: DefaultSyncCsvExporter
  ) {
    void this.badCtorContract;
    void this.badCtorDirect;
  }
}
`
    );
    const badDiags = editor.getCdiDiagnostics(invalidDecorated);
    expect(badDiags.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([
      expect.stringContaining('exportCsv'),
      expect.stringContaining('exportCsv')
    ]);
    expect(badDiags.every(d => d.code === CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION)).toBe(true);
    for (const diag of badDiags) {
      const msg = ts.flattenDiagnosticMessageText(diag.messageText, '\n');
      expect(msg).toContain('exportCsv');
      expect(msg).toContain('AsyncProvider<');
    }
  });
});
