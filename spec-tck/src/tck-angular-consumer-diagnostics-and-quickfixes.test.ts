/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import initSateenPlugin, { CDI_DIAGNOSTIC_CODES, isAngularTransformConfigured } from '@sateen/cdi/ts-plugin';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

const ANGULAR_CORE_DTS = `export declare function Component(meta?: Record<string, unknown>): ClassDecorator;
export declare function Directive(meta?: Record<string, unknown>): ClassDecorator;
export declare function Pipe(meta?: Record<string, unknown>): ClassDecorator;
export declare function Injectable(meta?: Record<string, unknown>): ClassDecorator;
export declare function Inject(token: unknown): ParameterDecorator & PropertyDecorator;
export declare function Optional(): ParameterDecorator & PropertyDecorator;
export declare function Attribute(name: string): ParameterDecorator;
export declare class ElementRef<ElementType = unknown> {
  readonly nativeElement: ElementType;
}
export declare class InjectionToken<ValueType> {
  constructor(desc: string);
  readonly _type?: ValueType;
}
export declare function inject<TokenType>(token: TokenType, options?: { readonly optional?: boolean; readonly qualifier?: string }): TokenType;
export declare function inject<TokenType>(options?: { readonly optional?: boolean; readonly qualifier?: string }): TokenType;
`;

const ANGULAR_HTTP_DTS = `export declare class HttpClient {
  get(url: string): unknown;
}
`;

const ANGULAR_ROUTER_DTS = `export declare class ActivatedRoute {
  readonly url: string;
}
`;

const PLUGIN_ANGULAR_DTS = `export declare function injectLazy<TokenType>(token?: unknown, options?: { readonly optional?: boolean; readonly qualifier?: string }): Promise<TokenType>;
export declare function injectLazySignal<TokenType>(token?: unknown, options?: { readonly optional?: boolean; readonly qualifier?: string }): () => TokenType | undefined;
export declare function provideCdiScope(): unknown;
`;

class LiveAngularEditorHarness {
  private readonly buffers = new Map<string, { content: string; version: number }>();
  public readonly languageService: ts.LanguageService;
  public readonly rootDir: string;

  public constructor(workspace: TempCdiWorkspace, pluginConfig: Record<string, unknown> = {}) {
    this.rootDir = workspace.rootDir;
    const containerTypesPath = path.resolve(import.meta.dirname, '../../packages/cdi/src/index.ts');
    const ngCorePath = workspace.writeFile('ambient-types/angular-core.d.ts', ANGULAR_CORE_DTS);
    const ngHttpPath = workspace.writeFile('ambient-types/angular-http.d.ts', ANGULAR_HTTP_DTS);
    const ngRouterPath = workspace.writeFile('ambient-types/angular-router.d.ts', ANGULAR_ROUTER_DTS);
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
        '@angular/common/http': [ngHttpPath],
        '@angular/router': [ngRouterPath],
        '@sateen/plugin-angular': [pluginNgPath]
      }
    };

    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => [...this.buffers.keys()],
      getScriptVersion: fileName => String(this.buffers.get(path.resolve(fileName))?.version ?? 0),
      getScriptSnapshot: fileName => {
        const resolved = path.resolve(fileName);
        const mem = this.buffers.get(resolved);
        if (mem !== undefined) {
          return ts.ScriptSnapshot.fromString(mem.content);
        }
        if (fs.existsSync(resolved)) {
          return ts.ScriptSnapshot.fromString(fs.readFileSync(resolved, 'utf8'));
        }
        return undefined;
      },
      getCurrentDirectory: () => this.rootDir,
      getCompilationSettings: () => compilerOptions,
      getDefaultLibFileName: options => ts.getDefaultLibFilePath(options),
      fileExists: fileName => {
        const resolved = path.resolve(fileName);
        return this.buffers.has(resolved) || fs.existsSync(resolved);
      },
      readFile: fileName => {
        const resolved = path.resolve(fileName);
        const mem = this.buffers.get(resolved);
        if (mem !== undefined) {
          return mem.content;
        }
        return fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : undefined;
      },
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories
    };

    const baseLanguageService = ts.createLanguageService(host, ts.createDocumentRegistry());
    const pluginModule = initSateenPlugin({ typescript: ts });
    const createInfo = {
      languageService: baseLanguageService,
      languageServiceHost: host,
      project: {
        getCurrentDirectory: () => this.rootDir
      },
      config: pluginConfig
    } as unknown as ts.server.PluginCreateInfo;

    this.languageService = pluginModule.create(createInfo);
  }

  public updateBuffer(relPath: string, content: string): string {
    const absPath = path.join(this.rootDir, relPath);
    const existing = this.buffers.get(absPath);
    this.buffers.set(absPath, {
      content,
      version: (existing?.version ?? 0) + 1
    });
    return absPath;
  }

  public readBuffer(absPath: string): string {
    return this.buffers.get(path.resolve(absPath))?.content ?? '';
  }

  public getCdiDiagnostics(absPath: string): readonly ts.Diagnostic[] {
    return this.languageService.getSemanticDiagnostics(absPath).filter(diag => diag.source === '@sateen');
  }

  public getCodeFixesForDiagnostic(absPath: string, diag: ts.Diagnostic): readonly ts.CodeFixAction[] {
    const start = diag.start ?? 0;
    const end = start + (diag.length ?? 0);
    return this.languageService.getCodeFixesAtPosition(absPath, start, end, [diag.code], {}, {});
  }

  public applyCodeFix(absPath: string, fix: ts.CodeFixAction): string {
    let updated = this.readBuffer(absPath);
    const fileChanges = fix.changes.find(change => path.resolve(change.fileName) === path.resolve(absPath));
    if (fileChanges !== undefined) {
      const sorted = [...fileChanges.textChanges].sort((left, right) => right.span.start - left.span.start);
      for (const tc of sorted) {
        updated = updated.slice(0, tc.span.start) + tc.newText + updated.slice(tc.span.start + tc.span.length);
      }
      const relPath = path.relative(this.rootDir, absPath);
      this.updateBuffer(relPath, updated);
    }
    return updated;
  }

  public sliceSpan(diag: ts.Diagnostic): string {
    const text = diag.file?.text ?? '';
    const start = diag.start ?? 0;
    const length = diag.length ?? 0;
    return text.slice(start, start + length);
  }
}

describe('Angular Consumer IDE Diagnostics and 1-Click Quick Fixes (@sateen/cdi/ts-plugin)', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-ng-consumer-plugin-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('GENERIC_TOKEN_ERASURE diagnostics and @sateen/plugin-angular transform detection', () => {
    it('flags generic instantiation expressions in inject(...) when Angular transform is disabled and clears when angular.json or angularTransformEnabled activates it', () => {
      const ws = createWorkspace();
      const editor = new LiveAngularEditorHarness(ws);

      editor.updateBuffer(
        'src/domain.ts',
        `import { Singleton } from '@sateen/cdi';

export type Order = { readonly id: string };

export interface Repository<EntityType> {
  findById(id: string): EntityType | undefined;
}

@Singleton()
export class GenericClass<EntityType> implements Repository<EntityType> {
  public findById(_id: string): EntityType | undefined {
    return undefined;
  }
}
`
      );

      const componentFile = editor.updateBuffer(
        'src/order-list.component.ts',
        `import { Component, inject } from '@angular/core';
import { GenericClass, type Order } from './domain';

@Component({ selector: 'app-order-list', standalone: true, template: '' })
export class OrderListComponent {
  private readonly orders = inject(GenericClass<Order>);
}
`
      );

      const diags = editor.getCdiDiagnostics(componentFile);
      expect(diags).toHaveLength(1);
      expect(diags[0].code).toBe(CDI_DIAGNOSTIC_CODES.GENERIC_TOKEN_ERASURE);
      expect(ts.flattenDiagnosticMessageText(diags[0].messageText, '\n')).toBe(
        "[CDI:GENERIC_TOKEN_ERASURE] Type arguments on 'inject(GenericClass<Order>)' are erased by standard TypeScript compilation unless '@sateen/plugin-angular' build transform is enabled (or use 'inject<GenericClass<Order>>()' with transform enabled)."
      );
      expect(editor.sliceSpan(diags[0])).toBe('inject(GenericClass<Order>)');

      // Enabling @sateen/plugin-angular builder in angular.json refreshes config stamp and clears GENERIC_TOKEN_ERASURE!
      ws.writeFile(
        'angular.json',
        JSON.stringify({
          projects: {
            web: {
              architect: {
                build: {
                  builder: '@sateen/plugin-angular:application'
                }
              }
            }
          }
        })
      );
      expect(editor.getCdiDiagnostics(componentFile)).toHaveLength(0);

      // Explicit angularTransformEnabled: true also suppresses GENERIC_TOKEN_ERASURE without angular.json, while false forces check
      const explicitDisabledEditor = new LiveAngularEditorHarness(ws, { angularTransformEnabled: false });
      explicitDisabledEditor.updateBuffer('src/domain.ts', editor.readBuffer(path.join(ws.rootDir, 'src/domain.ts')));
      const disabledComp = explicitDisabledEditor.updateBuffer(
        'src/order-list.component.ts',
        editor.readBuffer(componentFile)
      );
      expect(explicitDisabledEditor.getCdiDiagnostics(disabledComp)).toHaveLength(1);

      const wsNoNgJson = createWorkspace();
      const explicitEnabledEditor = new LiveAngularEditorHarness(wsNoNgJson, { angularTransformEnabled: true });
      explicitEnabledEditor.updateBuffer('src/domain.ts', editor.readBuffer(path.join(ws.rootDir, 'src/domain.ts')));
      const enabledComp = explicitEnabledEditor.updateBuffer(
        'src/order-list.component.ts',
        editor.readBuffer(componentFile)
      );
      expect(explicitEnabledEditor.getCdiDiagnostics(enabledComp)).toHaveLength(0);

      // In-memory angular.json overlay detection and workspace boundary enforcement
      const overlayMap = new Map<string, string>([
        [path.join(wsNoNgJson.rootDir, 'angular.json'), '{"builder":"@sateen/plugin-angular:dev-server"}']
      ]);
      expect(isAngularTransformConfigured(wsNoNgJson.rootDir, undefined, overlayMap)).toBe(true);
      expect(() => new LiveAngularEditorHarness(wsNoNgJson, { output: '../escaped-container.gen.ts' })).toThrow();
    });
  });

  describe('LAZY_SYNC_INJECTION diagnostics and cdiReplaceWithInjectLazy / cdiReplaceWithInjectLazySignal Quick Fixes', () => {
    it('flags synchronous inject(...) on @Lazy() beans, contracts, and specializations and applies 1-click Quick Fixes with automatic import insertion', () => {
      const ws = createWorkspace();
      const editor = new LiveAngularEditorHarness(ws, { angularTransformEnabled: true });

      const supported = editor.languageService.getSupportedCodeFixes();
      expect(supported).toContain(String(CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION));
      expect(supported).toContain(String(CDI_DIAGNOSTIC_CODES.ANGULAR_CTOR_INTERFACE));

      editor.updateBuffer(
        'src/exporters.ts',
        `import { defineContract, Lazy, Singleton } from '@sateen/cdi';

export type Invoice = { readonly number: string };

export interface DocumentExporter {
  exportDoc(): string;
}

export const LazyExporterContract = defineContract<DocumentExporter>('DocumentExporter');
export const LazyInvoiceArchiveContract = defineContract<ArchiveStore<Invoice>>('ArchiveStore');

export interface ArchiveStore<ItemType> {
  loadAll(): readonly ItemType[];
}

@Singleton()
@Lazy()
export class HeavyPdfExporter implements DocumentExporter {
  public exportDoc(): string {
    return 'pdf';
  }
}

@Singleton()
@Lazy()
export class S3ArchiveStore<ItemType> implements ArchiveStore<ItemType> {
  public loadAll(): readonly ItemType[] {
    return [];
  }
}
`
      );

      const compFile = editor.updateBuffer(
        'src/invoice-export.component.ts',
        `import { Component, inject } from '@angular/core';
import { HeavyPdfExporter } from './exporters';

@Component({ selector: 'app-invoice-export', standalone: true, template: '' })
export class InvoiceExportComponent {
  private readonly exporter = inject(HeavyPdfExporter);
}
`
      );

      const lazyDiags = editor.getCdiDiagnostics(compFile);
      expect(lazyDiags).toHaveLength(1);
      expect(lazyDiags[0].code).toBe(CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION);
      expect(ts.flattenDiagnosticMessageText(lazyDiags[0].messageText, '\n')).toBe(
        "[CDI:LAZY_SYNC_INJECTION] 'HeavyPdfExporter' is @Lazy() (async code-split) and cannot be transparently proxied because contract exposes non-async member(s): exportDoc. Replace with 'inject<AsyncProvider<HeavyPdfExporter>>()', 'injectLazy(HeavyPdfExporter)', or 'injectLazySignal(HeavyPdfExporter)'."
      );
      expect(editor.sliceSpan(lazyDiags[0])).toBe('inject(HeavyPdfExporter)');

      const fixes = editor.getCodeFixesForDiagnostic(compFile, lazyDiags[0]);
      expect(fixes.map(f => f.fixName)).toEqual([
        'cdiReplaceWithInjectAsyncProvider',
        'cdiReplaceWithInjectLazy',
        'cdiReplaceWithInjectLazySignal'
      ]);

      // Apply cdiReplaceWithInjectLazy -> inserts '@sateen/plugin-angular' import and rewrites call
      const updatedLazy = editor.applyCodeFix(compFile, fixes[1]);
      expect(updatedLazy).toContain("import { injectLazy } from '@sateen/plugin-angular';");
      expect(updatedLazy).toContain('injectLazy(HeavyPdfExporter)');
      expect(editor.getCdiDiagnostics(compFile)).toHaveLength(0);

      // Verify interface, contract token, specialization, and type-arg <T>() lazy sync injection + existing @sateen/plugin-angular import update
      const multiLazyFile = editor.updateBuffer(
        'src/multi-lazy.component.ts',
        `import { Component, inject } from '@angular/core';
import { provideCdiScope } from '@sateen/plugin-angular';
import { type ArchiveStore, type DocumentExporter, type Invoice, LazyExporterContract } from './exporters';

@Component({ selector: 'app-multi-lazy', standalone: true, template: '' })
export class MultiLazyComponent {
  public readonly scopeRef = provideCdiScope;
  private readonly byContract = inject(LazyExporterContract);
  private readonly byTypeArg = inject<DocumentExporter>();
  private readonly bySpec = inject<ArchiveStore<Invoice>>();
}
`
      );

      const multiDiags = editor.getCdiDiagnostics(multiLazyFile);
      expect(multiDiags).toHaveLength(3);
      expect(multiDiags.every(d => d.code === CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION)).toBe(true);

      // Apply cdiReplaceWithInjectLazySignal on first diagnostic -> appends injectLazySignal to existing named import!
      const signalFixes = editor.getCodeFixesForDiagnostic(multiLazyFile, multiDiags[0]);
      const updatedSignal = editor.applyCodeFix(multiLazyFile, signalFixes[2]);
      expect(updatedSignal).toContain("import { provideCdiScope, injectLazySignal } from '@sateen/plugin-angular';");
      expect(updatedSignal).toContain('injectLazySignal(LazyExporterContract)');

      // Verify namespace import reuse and already-imported named binding reuse
      const nsLazyFile = editor.updateBuffer(
        'src/ns-lazy.component.ts',
        `import * as ngCore from '@angular/core';
import * as cdiNg from '@sateen/plugin-angular';
import { HeavyPdfExporter } from './exporters';

@ngCore.Component({ selector: 'app-ns-lazy', standalone: true, template: '' })
export class NsLazyComponent {
  public readonly nsRef = cdiNg.provideCdiScope;
  private readonly exporter = ngCore.inject(HeavyPdfExporter);
}
`
      );
      const nsDiags = editor.getCdiDiagnostics(nsLazyFile);
      expect(nsDiags).toHaveLength(1);
      const nsFixes = editor.getCodeFixesForDiagnostic(nsLazyFile, nsDiags[0]);
      const nsUpdated = editor.applyCodeFix(nsLazyFile, nsFixes[1]);
      expect(nsUpdated).toContain('cdiNg.injectLazy(HeavyPdfExporter)');
      expect(editor.getCdiDiagnostics(nsLazyFile)).toHaveLength(0);

      // Already-imported aliased injectLazy binding and type-arg inject<DocumentExporter>() + parameterized contract Quick Fix
      const preImportedFile = editor.updateBuffer(
        'src/pre-imported.component.ts',
        `import { Component, inject } from '@angular/core';
import { injectLazy as loadLazyBean } from '@sateen/plugin-angular';
import { type DocumentExporter, LazyInvoiceArchiveContract } from './exporters';

class UndecoratedLocalHelper {}

@Component({ selector: 'app-pre', standalone: true, template: '' })
export class PreImportedComponent {
  public readonly helper = UndecoratedLocalHelper;
  public readonly ref = loadLazyBean;
  private readonly exporter = inject<DocumentExporter>();
  private readonly viaParameterizedContract = inject(LazyInvoiceArchiveContract);
}
`
      );
      const preDiags = editor.getCdiDiagnostics(preImportedFile);
      expect(preDiags).toHaveLength(2);
      const preFixes = editor.getCodeFixesForDiagnostic(preImportedFile, preDiags[0]);
      const preUpdated = editor.applyCodeFix(preImportedFile, preFixes[1]);
      expect(preUpdated).toContain('loadLazyBean<DocumentExporter>()');
      const secondFixes = editor.getCodeFixesForDiagnostic(
        preImportedFile,
        editor.getCdiDiagnostics(preImportedFile)[0]
      );
      editor.applyCodeFix(preImportedFile, secondFixes[1]);
      expect(editor.getCdiDiagnostics(preImportedFile)).toHaveLength(0);
    });
  });

  describe('ANGULAR_CTOR_INTERFACE diagnostics and cdiConvertCtorInterfaceToFieldInject Quick Fix', () => {
    it('flags undecorated pure interface constructor parameters on Angular classes while allowing @Inject(...) and concrete classes, and converts to field inject(...)', () => {
      const ws = createWorkspace();
      const editor = new LiveAngularEditorHarness(ws, { angularTransformEnabled: true });

      editor.updateBuffer(
        'src/billing.ts',
        `import { Singleton } from '@sateen/cdi';

export interface PurchaseGateway {
  charge(cents: number): string;
}

@Singleton()
export class StripePurchaseGateway implements PurchaseGateway {
  public charge(cents: number): string {
    return \`stripe:\${cents}\`;
  }
}

@Singleton()
export class AuditLogger {
  public log(msg: string): string {
    return msg;
  }
}
`
      );

      const compFile = editor.updateBuffer(
        'src/checkout.component.ts',
        `import { Component } from '@angular/core';
import type { PurchaseGateway } from './billing';

@Component({ selector: 'app-checkout', standalone: true, template: '' })
export class CheckoutComponent {
  public constructor(private readonly gw: PurchaseGateway) {}
}
`
      );

      const ctorDiags = editor.getCdiDiagnostics(compFile);
      expect(ctorDiags).toHaveLength(1);
      expect(ctorDiags[0].code).toBe(CDI_DIAGNOSTIC_CODES.ANGULAR_CTOR_INTERFACE);
      expect(ts.flattenDiagnosticMessageText(ctorDiags[0].messageText, '\n')).toBe(
        "[CDI:ANGULAR_CTOR_INTERFACE] Angular's compiler erases undecorated interface constructor parameter 'gw: PurchaseGateway'. Prefer field injection 'private readonly gw = inject(PurchaseGateway)' (or add '@Inject(PurchaseGateway)')."
      );
      expect(editor.sliceSpan(ctorDiags[0])).toBe('private readonly gw: PurchaseGateway');

      // Apply 1-click cdiConvertCtorInterfaceToFieldInject -> adds inject to @angular/core import, adds field, empties constructor(...)
      const ctorFixes = editor.getCodeFixesForDiagnostic(compFile, ctorDiags[0]);
      expect(ctorFixes).toHaveLength(1);
      expect(ctorFixes[0].fixName).toBe('cdiConvertCtorInterfaceToFieldInject');

      const converted = editor.applyCodeFix(compFile, ctorFixes[0]);
      expect(converted).toContain("import { Component, inject } from '@angular/core';");
      expect(converted).toContain('private readonly gw = inject(PurchaseGateway);');
      expect(converted).toContain('public constructor() {}');
      expect(editor.getCdiDiagnostics(compFile)).toHaveLength(0);

      // Multi-parameter constructor on @Directive / @Pipe / @Injectable + @Inject/@Attribute exemption + optional parameter conversion
      const multiParamFile = editor.updateBuffer(
        'src/order-summary.directive.ts',
        `import { HttpClient } from '@angular/common/http';
import { Attribute, Directive, Inject, Optional } from '@angular/core';
import { AuditLogger, type PurchaseGateway } from './billing';

@Directive({ selector: '[appOrderSummary]', standalone: true })
export class OrderSummaryDirective {
  public constructor(
    firstGw: PurchaseGateway,
    private readonly http: HttpClient,
    @Optional() protected optGw: PurchaseGateway | undefined,
    @Inject('CUSTOM') private readonly explicitGw: PurchaseGateway,
    @Attribute('mode') mode: string,
    private readonly logger: AuditLogger,
    readonly trailingGw?: PurchaseGateway
  ) {}
}
`
      );

      let multiCtorDiags = editor.getCdiDiagnostics(multiParamFile);
      expect(multiCtorDiags).toHaveLength(3);
      expect(multiCtorDiags.every(d => d.code === CDI_DIAGNOSTIC_CODES.ANGULAR_CTOR_INTERFACE)).toBe(true);

      // Convert first parameter ('firstGw'), then middle optional ('optGw'), then trailing ('trailingGw')
      editor.applyCodeFix(multiParamFile, editor.getCodeFixesForDiagnostic(multiParamFile, multiCtorDiags[0])[0]);
      multiCtorDiags = editor.getCdiDiagnostics(multiParamFile);
      expect(multiCtorDiags).toHaveLength(2);

      editor.applyCodeFix(multiParamFile, editor.getCodeFixesForDiagnostic(multiParamFile, multiCtorDiags[0])[0]);
      multiCtorDiags = editor.getCdiDiagnostics(multiParamFile);
      expect(multiCtorDiags).toHaveLength(1);

      const finalMultiText = editor.applyCodeFix(
        multiParamFile,
        editor.getCodeFixesForDiagnostic(multiParamFile, multiCtorDiags[0])[0]
      );
      expect(finalMultiText).toContain('private readonly firstGw = inject(PurchaseGateway);');
      expect(finalMultiText).toContain('protected optGw = inject(PurchaseGateway, { optional: true });');
      expect(finalMultiText).toContain('readonly trailingGw = inject(PurchaseGateway, { optional: true });');
      expect(finalMultiText).toContain('private readonly http: HttpClient');
      expect(finalMultiText).toContain('private readonly logger: AuditLogger');
      expect(editor.getCdiDiagnostics(multiParamFile)).toHaveLength(0);

      // Namespace @ngCore.Pipe, @sateen/cdi @Inject exemption, public modifier preservation, and untyped/primitive/destructured/external ctor params
      const nsPipeFile = editor.updateBuffer(
        'src/currency-format.pipe.ts',
        `import type { InspectOptions } from 'node:util';
import * as ngCore from '@angular/core';
import { Inject as CdiInject } from '@sateen/cdi';
import type { PurchaseGateway } from './billing';

const CustomClassTag: ClassDecorator = target => target;

@CustomClassTag
@ngCore.Pipe({ name: 'currencyFormat', standalone: true })
export class CurrencyFormatPipe {
  public constructor(
    public gw: PurchaseGateway,
    @CdiInject('BILLING') private readonly cdiDecorated: PurchaseGateway,
    untypedDefault = 1,
    primitiveUnion: string | number = 'usd',
    externalIface?: InspectOptions,
    { flag }: { readonly flag: boolean } = { flag: true }
  ) {
    void untypedDefault;
    void primitiveUnion;
    void externalIface;
    void flag;
  }
}
`
      );
      const nsPipeDiags = editor.getCdiDiagnostics(nsPipeFile);
      expect(nsPipeDiags).toHaveLength(1);
      const nsPipeUpdated = editor.applyCodeFix(
        nsPipeFile,
        editor.getCodeFixesForDiagnostic(nsPipeFile, nsPipeDiags[0])[0]
      );
      expect(nsPipeUpdated).toContain('public gw = ngCore.inject(PurchaseGateway);');
      expect(editor.getCdiDiagnostics(nsPipeFile)).toHaveLength(0);

      // File importing only inject (no class decorators) returns zero ctor-interface code fixes
      const fnOnlyFile = editor.updateBuffer(
        'src/inject-helper.ts',
        `import { inject } from '@angular/core';
import type { PurchaseGateway } from './billing';
export const readGateway = (): PurchaseGateway => inject<PurchaseGateway>();
`
      );
      expect(editor.getCdiDiagnostics(fnOnlyFile)).toHaveLength(0);
      expect(
        editor.languageService.getCodeFixesAtPosition(
          fnOnlyFile,
          0,
          10,
          [CDI_DIAGNOSTIC_CODES.ANGULAR_CTOR_INTERFACE],
          {},
          {}
        )
      ).toEqual([]);
    });
  });

  describe('consumer inject(...) MISSING_BINDING, AMBIGUOUS_BINDING, bare inject(), and external Angular token filtering', () => {
    it('validates consumer inject(...) bindings against the active CDI graph while ignoring non-CDI Angular tokens and honoring { optional: true }', () => {
      const ws = createWorkspace();
      const editor = new LiveAngularEditorHarness(ws, { angularTransformEnabled: true });

      editor.updateBuffer(
        'src/contracts.ts',
        `import { InjectionToken } from '@angular/core';
import { Injectable } from '@angular/core';
import { type CdiExternals, Named, Profile, Singleton } from '@sateen/cdi';

export type Order = { readonly id: string };
export type Invoice = { readonly id: string };

export interface AppConfig {
  readonly region: string;
}

export interface HostExternals extends CdiExternals {
  readonly appConfig: AppConfig;
}

export interface UnboundTaxPort {
  calculateTax(cents: number): number;
}

export interface PaymentGateway {
  charge(cents: number): string;
}

export interface Repository<EntityType> {
  findById(id: string): EntityType | undefined;
}

// Structural Did-You-Mean candidate that forgot 'implements UnboundTaxPort'
@Singleton()
export class AlmostUnboundTaxPort {
  public calculateTax(cents: number): number {
    return Math.round(cents * 0.08);
  }
}

@Singleton()
export class StripeGateway implements PaymentGateway {
  public charge(cents: number): string {
    return \`stripe:\${cents}\`;
  }
}

@Singleton()
export class AdyenGateway implements PaymentGateway {
  public charge(cents: number): string {
    return \`adyen:\${cents}\`;
  }
}

@Singleton()
@Named('vip')
export class VipGateway {
  public ping(): string {
    return 'vip';
  }
}

@Singleton()
@Profile('prod')
export class ProdOnlyBean {
  public mode(): string {
    return 'prod';
  }
}

@Singleton()
export class OrderMongoRepository implements Repository<Order> {
  public findById(_id: string): Order | undefined {
    return undefined;
  }
}

@Singleton()
export class OrderMemoryRepository implements Repository<Order> {
  public findById(_id: string): Order | undefined {
    return undefined;
  }
}

// Pure non-CDI Angular @Injectable service, local custom non-CDI decorator, and Angular InjectionToken (MUST be ignored!)
export const LocalNonCdiTag = (): ClassDecorator => target => target;

@LocalNonCdiTag()
export class LocalNonCdiService {}

@Injectable({ providedIn: 'root' })
export class NativeAngularToastService {
  public show(msg: string): string {
    return msg;
  }
}

export const API_URL_TOKEN = new InjectionToken<string>('API_URL');
`
      );

      const consumerFile = editor.updateBuffer(
        'src/dashboard.component.ts',
        `import { HttpClient } from '@angular/common/http';
import { Component, ElementRef, inject } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import {
  API_URL_TOKEN,
  type AppConfig,
  type Invoice,
  LocalNonCdiService,
  NativeAngularToastService,
  type Order,
  type PaymentGateway,
  ProdOnlyBean,
  type Repository,
  type UnboundTaxPort,
  VipGateway
} from './contracts';

@Component({ selector: 'app-dashboard', standalone: true, template: '' })
export class DashboardComponent {
  // Ignored external / native Angular tokens & optional unbound interface & externals-backed interface:
  private readonly http = inject(HttpClient);
  private readonly el = inject(ElementRef);
  private readonly route = inject(ActivatedRoute);
  private readonly toast = inject(NativeAngularToastService);
  private readonly localTag = inject(LocalNonCdiService);
  private readonly apiUrl = inject(API_URL_TOKEN);
  private readonly cfg = inject<AppConfig>();
  private readonly optionalTax = inject<UnboundTaxPort>({ optional: true });
  private readonly vipOk = inject(VipGateway, { qualifier: 'vip' });

  // Offending CDI consumer calls:
  private readonly bare = inject();
  private readonly missingIface = inject<UnboundTaxPort>();
  private readonly missingGeneric = inject(Repository<Invoice>);
  private readonly missingQual = inject(VipGateway, { qualifier: 'missing' });
  private readonly missingProfile = inject(ProdOnlyBean);
  private readonly ambiguousIface = inject<PaymentGateway>();
  private readonly ambiguousGeneric = inject(Repository<Order>);
}
`
      );

      const diags = editor.getCdiDiagnostics(consumerFile);
      expect(diags).toHaveLength(7);

      const messages = diags.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
      expect(messages.some(m => m.includes("Pass a token ('inject(MyContract)') or explicit type argument"))).toBe(
        true
      );
      expect(
        messages.some(
          m =>
            m.includes('[CDI:MISSING_BINDING]') &&
            m.includes("'UnboundTaxPort'") &&
            m.includes("Hint: 'AlmostUnboundTaxPort' defines matching methods [calculateTax]")
        )
      ).toBe(true);
      expect(messages.some(m => m.includes('[CDI:MISSING_BINDING]') && m.includes("'Repository<Invoice>'"))).toBe(true);
      expect(messages.some(m => m.includes('[CDI:MISSING_BINDING]') && m.includes("'VipGateway'"))).toBe(true);
      expect(messages.some(m => m.includes('[CDI:MISSING_BINDING]') && m.includes("'ProdOnlyBean'"))).toBe(true);
      expect(
        messages.some(
          m =>
            m.includes('[CDI:AMBIGUOUS_BINDING]') &&
            m.includes('AdyenGateway') &&
            m.includes('StripeGateway') &&
            m.includes('@Primary()') &&
            m.includes('qualifier')
        )
      ).toBe(true);
      expect(
        messages.some(
          m =>
            m.includes('[CDI:AMBIGUOUS_BINDING]') &&
            m.includes('OrderMemoryRepository') &&
            m.includes('OrderMongoRepository')
        )
      ).toBe(true);

      // Non-matching getCodeFixesAtPosition boundaries return empty array cleanly
      const dtsPath = path.join(ws.rootDir, 'ambient-types/angular-core.d.ts');
      expect(
        editor.languageService.getCodeFixesAtPosition(dtsPath, 0, 5, [CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION], {}, {})
      ).toEqual([]);
      expect(
        editor.languageService.getCodeFixesAtPosition(
          path.join(ws.rootDir, 'src/missing.ts'),
          0,
          5,
          [CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION],
          {},
          {}
        )
      ).toEqual([]);
      const genPath = editor.updateBuffer('src/cdi-container.gen.ts', 'export const x = 1;\n');
      expect(
        editor.languageService.getCodeFixesAtPosition(genPath, 0, 5, [CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION], {}, {})
      ).toEqual([]);
      expect(editor.languageService.getCodeFixesAtPosition(consumerFile, 0, 5, [99999], {}, {})).toEqual([]);

      // Verify @Primary(), @Alternative(), closed-over-open generic disambiguation, primitive/external <T>(), custom stereotype, and discoveryMode: 'all'
      const disambigWs = createWorkspace();
      const disambigEditor = new LiveAngularEditorHarness(disambigWs, {
        angularTransformEnabled: true,
        discoveryMode: 'all',
        alternatives: ['MockShippingProvider']
      });

      disambigEditor.updateBuffer(
        'src/disambig-domain.ts',
        `import { Alternative, defineStereotype, Primary, Priority, Profile, Singleton } from '@sateen/cdi';

export type Order = { readonly id: string };

export const DomainAltStereotype = defineStereotype({ scope: 'singleton', alternative: true });
export const LocalNoopDecorator = (): ClassDecorator => target => target;

@DomainAltStereotype()
export class DisabledStereotypeAltBean {}

@LocalNoopDecorator()
export class NonCdiDecoratedPlainClass {}

export interface AmbiguousGenericCache<EntryType> {
  read(key: string): EntryType | undefined;
}

@Singleton()
export class MemoryGenericCache<EntryType> implements AmbiguousGenericCache<EntryType> {
  public read(_key: string): EntryType | undefined {
    return undefined;
  }
}

@Singleton()
export class RedisGenericCache<EntryType> implements AmbiguousGenericCache<EntryType> {
  public read(_key: string): EntryType | undefined {
    return undefined;
  }
}

export class UnannotatedPlainBean {
  public ok(): boolean {
    return true;
  }
}

export class UnannotatedGenericStore<ItemType> {
  public count(): number {
    return 0;
  }
}

export interface BillingPort {
  bill(): string;
}

@Singleton()
@Primary()
export class PrimaryBillingPort implements BillingPort {
  public bill(): string {
    return 'primary';
  }
}

@Singleton()
export class SecondaryBillingPort implements BillingPort {
  public bill(): string {
    return 'secondary';
  }
}

export interface ShippingProvider {
  ship(): string;
}

@Singleton()
export class StandardShippingProvider implements ShippingProvider {
  public ship(): string {
    return 'standard';
  }
}

@Singleton()
@Alternative()
@Priority(100)
export class MockShippingProvider implements ShippingProvider {
  public ship(): string {
    return 'mock';
  }
}

export interface EntityStore<EntityType> {
  get(id: string): EntityType | undefined;
}

@Singleton()
export class GenericEntityStore<EntityType> implements EntityStore<EntityType> {
  public get(_id: string): EntityType | undefined {
    return undefined;
  }
}

@Singleton()
export class OrderEntityStore implements EntityStore<Order> {
  public get(_id: string): Order | undefined {
    return undefined;
  }
}
`
      );

      const disambigComp = disambigEditor.updateBuffer(
        'src/disambig.component.ts',
        `import { HttpClient } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { inject } from '@angular/core';
import {
  type AmbiguousGenericCache,
  type BillingPort,
  DisabledStereotypeAltBean,
  type EntityStore,
  NonCdiDecoratedPlainClass,
  type Order,
  type ShippingProvider,
  UnannotatedGenericStore,
  UnannotatedPlainBean
} from './disambig-domain';

@Injectable({ providedIn: 'root' })
export class ExternalNgOnlyHelper {}

export function runDisambigLookups(): void {
  void inject<string>();
  void inject<HttpClient>();
  void inject<BillingPort>();
  void inject<ShippingProvider>();
  void inject(EntityStore<Order>);
  void inject(ExternalNgOnlyHelper, { qualifier: 'absent' });
  void inject(NonCdiDecoratedPlainClass, { qualifier: 'absent' });
  void inject(DisabledStereotypeAltBean);
  void inject(UnannotatedPlainBean, { qualifier: 'absent' });
  void inject(UnannotatedGenericStore<Order>, { qualifier: 'absent' });
  void inject(AmbiguousGenericCache<Order>);
}
`
      );

      const disambigDiags = disambigEditor.getCdiDiagnostics(disambigComp);
      expect(disambigDiags).toHaveLength(6);
      expect(disambigDiags.filter(d => d.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING)).toHaveLength(5);
      expect(disambigDiags.filter(d => d.code === CDI_DIAGNOSTIC_CODES.AMBIGUOUS_BINDING)).toHaveLength(1);
    });
  });
});
