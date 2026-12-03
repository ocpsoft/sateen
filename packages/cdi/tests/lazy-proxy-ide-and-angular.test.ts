/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CDI_CODE_FIX_NAMES,
  CDI_DIAGNOSTIC_CODES,
  type CdiIdeCodeFix,
  CdiIdeDiagnosticsSession,
  type CdiIdeFileEntry,
  type CdiIdeWorkspaceSnapshot
} from '../src/ts-plugin';

class InMemoryIdeSnapshot implements CdiIdeWorkspaceSnapshot {
  private readonly files = new Map<string, string>();
  private revision = 0;

  public constructor(private readonly rootDir: string) {}

  public get versionKey(): string {
    return `rev:${this.revision}`;
  }

  public setFile(relPath: string, sourceText: string): string {
    const absPath = path.join(this.rootDir, relPath);
    this.files.set(absPath, sourceText);
    this.revision += 1;
    return absPath;
  }

  public getFile(canonicalPath: string): CdiIdeFileEntry | undefined {
    const text = this.files.get(canonicalPath);
    return text !== undefined ? { canonicalPath, sourceText: text, isDeclarationFile: false } : undefined;
  }

  public listOpenFiles(): readonly CdiIdeFileEntry[] {
    return [...this.files.entries()].map(([canonicalPath, sourceText]) => ({
      canonicalPath,
      sourceText,
      isDeclarationFile: false
    }));
  }
}

function applyCodeFix(sourceText: string, fix: CdiIdeCodeFix): string {
  const sortedEdits = [...fix.edits].sort((left, right) => right.start - left.start);
  let out = sourceText;
  for (const edit of sortedEdits) {
    out = `${out.slice(0, edit.start)}${edit.newText}${out.slice(edit.start + edit.length)}`;
  }
  return out;
}

describe('IDE ts-plugin Diagnostics (96505, 96523, 96524, 96527) and Quick Fixes for 3-Tier Lazy Injection', () => {
  const tempRoots: string[] = [];

  const createWorkspace = (): { readonly rootDir: string; readonly snapshot: InMemoryIdeSnapshot } => {
    const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sateen-lazy-ide-')));
    tempRoots.push(rootDir);
    fs.writeFileSync(
      path.join(rootDir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext' } }),
      'utf8'
    );
    return { rootDir, snapshot: new InMemoryIdeSnapshot(rootDir) };
  };

  afterEach(() => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('validates Angular inject<AsyncProvider<T>>(), inject<Lazy<T>>(), transparent inject(AsyncLazy), constructor @Inject(Contract), and @Inject() fields', () => {
    const { rootDir, snapshot } = createWorkspace();
    const session = new CdiIdeDiagnosticsSession(rootDir, { tsModule: ts });

    snapshot.setFile(
      'src/services.ts',
      `
      import { defineContract, Lazy, Singleton } from '@sateen/cdi';

      export interface AsyncPdfContract {
        exportPdf(docId: string): Promise<string>;
      }
      export const AsyncPdfContract = defineContract<AsyncPdfContract>('AsyncPdfContract');

      export interface SyncChartContract {
        readonly version: string;
        draw(title: string): string;
      }
      export const SyncChartContract = defineContract<SyncChartContract>('SyncChartContract');

      @Lazy()
      @Singleton()
      export class HeavyAsyncPdfService implements AsyncPdfContract {
        public async exportPdf(docId: string): Promise<string> {
          return docId;
        }
      }

      @Lazy()
      @Singleton()
      export class HeavySyncChartService implements SyncChartContract {
        public readonly version = '1.0';
        public draw(title: string): string {
          return title;
        }
      }

      @Singleton()
      export class EagerAsyncReportService {
        public async buildReport(): Promise<string> {
          return 'ok';
        }
      }

      @Singleton()
      export class EagerSyncAuditService {
        public log(msg: string): void {
          void msg;
        }
      }
    `
    );

    const validComponentPath = snapshot.setFile(
      'src/valid-consumer.component.ts',
      `
      import { Component, Inject as NgInject, inject } from '@angular/core';
      import { type AsyncProvider, Inject, Lazy } from '@sateen/cdi';
      import {
        AsyncPdfContract,
        EagerAsyncReportService,
        HeavyAsyncPdfService,
        HeavySyncChartService,
        SyncChartContract
      } from './services';

      @Component({ selector: 'app-valid', template: '' })
      export class ValidConsumerComponent {
        private readonly tier1Field = inject(AsyncPdfContract);
        private readonly tier1Type = inject<AsyncPdfContract>();
        private readonly tier2Field = inject<Lazy<EagerAsyncReportService>>();
        private readonly tier3Sync = inject<AsyncProvider<SyncChartContract>>();
        private readonly tier3Class = inject<AsyncProvider<HeavySyncChartService>>();

        @Inject()
        @Lazy()
        private readonly cdiLazyField!: AsyncPdfContract;

        @Inject()
        private readonly cdiAsyncField!: AsyncProvider<SyncChartContract>;

        public constructor(
          @NgInject(AsyncPdfContract) private readonly ctorTransparent: AsyncPdfContract,
          @NgInject(AsyncPdfContract) @Lazy() private readonly ctorExplicitLazy: AsyncPdfContract,
          @NgInject(SyncChartContract) private readonly ctorAsyncProv: AsyncProvider<SyncChartContract>,
          private readonly ctorDirectAsyncClass: HeavyAsyncPdfService
        ) {
          void this.tier1Field;
          void this.tier1Type;
          void this.tier2Field;
          void this.tier3Sync;
          void this.tier3Class;
          void this.cdiLazyField;
          void this.cdiAsyncField;
          void this.ctorTransparent;
          void this.ctorExplicitLazy;
          void this.ctorAsyncProv;
          void this.ctorDirectAsyncClass;
        }
      }
    `
    );

    expect(session.getDiagnostics(snapshot, validComponentPath)).toEqual([]);

    const invalidSource = [
      "import { Component, Inject as NgInject, inject } from '@angular/core';",
      "import { Inject, Lazy } from '@sateen/cdi';",
      "import { EagerSyncAuditService, HeavySyncChartService, SyncChartContract } from './services';",
      "@Component({ selector: 'app-invalid', template: '' })",
      'export class InvalidConsumerComponent {',
      '  private readonly badSyncInject = inject(SyncChartContract);',
      '  private readonly badExplicitLazy = inject<Lazy<EagerSyncAuditService>>();',
      '  @Inject() @Lazy() private readonly badFieldLazy!: SyncChartContract;',
      '  public constructor(',
      '    @NgInject(SyncChartContract) @Lazy() private readonly badCtorLazy: SyncChartContract,',
      '    private readonly badCtorClass: HeavySyncChartService',
      '  ) {',
      '    void this.badSyncInject;',
      '    void this.badExplicitLazy;',
      '    void this.badFieldLazy;',
      '    void this.badCtorLazy;',
      '    void this.badCtorClass;',
      '  }',
      '}'
    ].join('\n');

    const invalidComponentPath = snapshot.setFile('src/invalid-consumer.component.ts', invalidSource);
    const diags = session.getDiagnostics(snapshot, invalidComponentPath);

    // Must NOT emit 96524 ANGULAR_CTOR_INTERFACE because @NgInject(SyncChartContract) is explicitly present
    expect(diags.some(d => d.code === CDI_DIAGNOSTIC_CODES.ANGULAR_CTOR_INTERFACE)).toBe(false);

    const lazyDiags = diags.filter(d => d.code === CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION);
    expect(lazyDiags).toHaveLength(5);
    expect(lazyDiags.some(d => d.message.includes('draw') && d.message.includes('version'))).toBe(true);
    expect(lazyDiags.some(d => d.message.includes('log'))).toBe(true);

    // Verify 1-click Quick Fixes on `inject(SyncChartContract)` offer all 3 fixes
    const injectStart = invalidSource.indexOf('inject(SyncChartContract)');
    const injectEnd = injectStart + 'inject(SyncChartContract)'.length;
    const fixes = session.getCodeFixes(snapshot, {
      filePath: invalidComponentPath,
      start: injectStart,
      end: injectEnd,
      errorCodes: [CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION]
    });

    expect(fixes.map(f => f.fixName)).toEqual([
      CDI_CODE_FIX_NAMES.REPLACE_WITH_INJECT_ASYNC_PROVIDER,
      CDI_CODE_FIX_NAMES.REPLACE_WITH_INJECT_LAZY,
      CDI_CODE_FIX_NAMES.REPLACE_WITH_INJECT_LAZY_SIGNAL
    ]);

    const asyncProviderApplied = applyCodeFix(invalidSource, fixes[0]);
    expect(asyncProviderApplied).toContain('type AsyncProvider');
    expect(asyncProviderApplied).toContain('inject<AsyncProvider<SyncChartContract>>()');

    const injectLazyApplied = applyCodeFix(invalidSource, fixes[1]);
    expect(injectLazyApplied).toContain("import { injectLazy } from '@sateen/plugin-angular';");
    expect(injectLazyApplied).toContain('injectLazy(SyncChartContract)');

    // Verify 1-click Quick Fixes on `inject<Lazy<EagerSyncAuditService>>()` unwrap `Lazy<...>` cleanly
    const lazyTypeStart = invalidSource.indexOf('inject<Lazy<EagerSyncAuditService>>()');
    const lazyTypeEnd = lazyTypeStart + 'inject<Lazy<EagerSyncAuditService>>()'.length;
    const lazyFixes = session.getCodeFixes(snapshot, {
      filePath: invalidComponentPath,
      start: lazyTypeStart,
      end: lazyTypeEnd,
      errorCodes: [CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION]
    });
    expect(applyCodeFix(invalidSource, lazyFixes[0])).toContain('inject<AsyncProvider<EagerSyncAuditService>>()');
    expect(applyCodeFix(invalidSource, lazyFixes[1])).toContain('injectLazy<EagerSyncAuditService>()');

    // Verify namespace imports (`* as ngCore`, `* as cdi`) + Quick Fix inserting fresh `import type { AsyncProvider }`
    const nsSource = [
      "import * as ngCore from '@angular/core';",
      "import * as cdi from '@sateen/cdi';",
      "import { SyncChartContract } from './services';",
      "@ngCore.Component({ selector: 'app-ns', template: '' })",
      'export class NamespaceConsumerComponent {',
      '  @cdi.Inject() @cdi.Lazy() private readonly nsBadField!: SyncChartContract;',
      '  public constructor(',
      '    @ngCore.Optional() @ngCore.Inject(SyncChartContract) @cdi.Lazy() private readonly nsBadCtor?: SyncChartContract',
      '  ) {',
      '    void this.nsBadField;',
      '    void this.nsBadCtor;',
      '  }',
      '}'
    ].join('\n');
    const nsPath = snapshot.setFile('src/ns-consumer.component.ts', nsSource);
    const nsDiags = session
      .getDiagnostics(snapshot, nsPath)
      .filter(d => d.code === CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION);
    expect(nsDiags).toHaveLength(2);

    const noCdiImportSource = [
      "import { Component, inject } from '@angular/core';",
      "import { SyncChartContract } from './services';",
      "@Component({ selector: 'app-plain', template: '' })",
      'export class PlainConsumerComponent {',
      '  private readonly chart = inject(SyncChartContract);',
      '  public constructor() { void this.chart; }',
      '}'
    ].join('\n');
    const plainPath = snapshot.setFile('src/plain-consumer.component.ts', noCdiImportSource);
    const plainStart = noCdiImportSource.indexOf('inject(SyncChartContract)');
    const plainFixes = session.getCodeFixes(snapshot, {
      filePath: plainPath,
      start: plainStart,
      end: plainStart + 'inject(SyncChartContract)'.length,
      errorCodes: [CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION]
    });
    const plainApplied = applyCodeFix(noCdiImportSource, plainFixes[0]);
    expect(plainApplied).toContain("import type { AsyncProvider } from '@sateen/cdi';");
    expect(plainApplied).toContain('inject<AsyncProvider<SyncChartContract>>()');
  });

  it('keeps TestDeployment 96527 unused-binding tracking and .expectFailure(96505) accurate for lazy-proxied graphs', () => {
    const { rootDir, snapshot } = createWorkspace();
    const session = new CdiIdeDiagnosticsSession(rootDir, { tsModule: ts });

    snapshot.setFile(
      'src/lazy-domain.ts',
      `
      import { Lazy, Singleton } from '@sateen/cdi';

      export interface AsyncInvoicePort {
        generate(id: string): Promise<string>;
      }
      @Lazy()
      @Singleton()
      export class AsyncInvoiceImpl implements AsyncInvoicePort {
        public async generate(id: string): Promise<string> {
          return id;
        }
      }
      @Singleton()
      export class BillingFacade {
        public constructor(public readonly invoices: AsyncInvoicePort) {}
      }

      export interface SyncPort {
        compute(): string;
      }
      @Lazy()
      @Singleton()
      export class SyncLazyImpl implements SyncPort {
        public compute(): string {
          return 'sync';
        }
      }
      @Singleton()
      export class BrokenSyncConsumer {
        public constructor(public readonly syncPort: SyncPort) {}
      }
    `
    );

    const testFilePath = snapshot.setFile(
      'tests/lazy-deployment.test.ts',
      `
      import { TestDeployment } from '@sateen/test-harness';
      import {
        AsyncInvoiceImpl,
        BillingFacade,
        BrokenSyncConsumer,
        SyncLazyImpl
      } from '../src/lazy-domain';

      export async function verifyTestDeploymentLazy(): Promise<void> {
        const dep = await TestDeployment.create().addClasses(AsyncInvoiceImpl, BillingFacade).boot();
        void dep.get(BillingFacade);

        await TestDeployment.create()
          .addClasses(SyncLazyImpl, BrokenSyncConsumer)
          .expectFailure('EAGER_DEPENDENCY_ON_LAZY_BEAN');
      }
    `
    );

    expect(session.getDiagnostics(snapshot, testFilePath)).toEqual([]);
  });
});
