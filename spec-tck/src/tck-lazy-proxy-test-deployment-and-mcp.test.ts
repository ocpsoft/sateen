/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  Alternative,
  type AsyncProvider,
  CdiDeploymentError,
  type EventEmitter,
  Inject,
  Lazy,
  PostConstruct,
  Priority,
  Singleton
} from '@sateen/cdi';
import {
  CDI_DIAGNOSTIC_CODES,
  CdiIdeDiagnosticsSession,
  type CdiIdeFileEntry,
  type CdiIdeWorkspaceSnapshot
} from '@sateen/cdi/ts-plugin';
import { CdiGraphQueryService } from '@sateen/mcp';
import { TestDeployment } from '@sateen/test-harness';
import { createCdiTest } from '@sateen/test-harness/vitest';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

class InvoiceRenderedEvent {
  public constructor(public readonly invoiceId: string) {}
}

interface AsyncInvoiceRenderer {
  renderInvoice(invoiceId: string): Promise<string>;
}

interface AsyncAuditReporter {
  report(message: string): Promise<string>;
}

interface SyncLedgerExporter {
  exportCsv(): string;
}

const lazyInitTrace: string[] = [];

@Lazy()
@Singleton()
class DefaultAsyncInvoiceRenderer implements AsyncInvoiceRenderer {
  public constructor(private readonly renderedEvents: EventEmitter<InvoiceRenderedEvent>) {}

  @PostConstruct()
  public init(): void {
    lazyInitTrace.push('default-renderer:init');
  }

  public async renderInvoice(invoiceId: string): Promise<string> {
    await this.renderedEvents.fireAsync(new InvoiceRenderedEvent(invoiceId));
    return `pdf:${invoiceId}`;
  }
}

@Alternative()
@Priority(100)
@Lazy()
@Singleton()
class StubAsyncInvoiceRenderer implements AsyncInvoiceRenderer {
  public async renderInvoice(invoiceId: string): Promise<string> {
    return `stub-pdf:${invoiceId}`;
  }
}

@Singleton()
class EagerAsyncAuditReporter implements AsyncAuditReporter {
  @PostConstruct()
  public init(): void {
    lazyInitTrace.push('audit-reporter:init');
  }

  public async report(message: string): Promise<string> {
    return `audit:${message}`;
  }
}

@Lazy()
@Singleton()
class LazySyncLedgerExporter implements SyncLedgerExporter {
  public exportCsv(): string {
    return 'id,total';
  }
}

@Singleton()
class BillingOrchestrator {
  @Inject()
  @Lazy()
  private readonly auditor!: AsyncAuditReporter;

  public constructor(
    private readonly renderer: AsyncInvoiceRenderer,
    private readonly csvLoader: AsyncProvider<SyncLedgerExporter>
  ) {}

  public async process(invoiceId: string): Promise<{
    readonly rendered: string;
    readonly audited: string;
    readonly csv: string;
  }> {
    const rendered = await this.renderer.renderInvoice(invoiceId);
    const audited = await this.auditor.report(invoiceId);
    const csv = (await this.csvLoader()).exportCsv();
    return { rendered, audited, csv };
  }
}

@Singleton()
class InvalidSyncLazyConsumer {
  public constructor(public readonly ledger: SyncLedgerExporter) {}
}

class InMemoryIdeSnapshot implements CdiIdeWorkspaceSnapshot {
  private readonly files = new Map<string, string>();
  private revision = 0;

  public constructor(private readonly rootDir: string) {}

  public get versionKey(): string {
    return `lazy-tck-rev:${this.revision}`;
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

describe('TestDeployment, createCdiTest, expectFailure IDE Suppression, and MCP Metadata for 3-Tier Lazy Proxies', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-lazy-harness-mcp-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    lazyInitTrace.length = 0;
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  it('supports Tier 1 transparent @Lazy(), Tier 2 consumer Lazy<T>, Tier 3 AsyncProvider<T>, @Alternative overrides, recordEvents, and expectFailure(96505)', async () => {
    await using deployment = await TestDeployment.create()
      .addClasses(DefaultAsyncInvoiceRenderer, EagerAsyncAuditReporter, LazySyncLedgerExporter, BillingOrchestrator)
      .boot();

    // Neither Tier 1 @Lazy() nor Tier 2 consumer-lazy @PostConstruct() ran during boot()!
    expect(lazyInitTrace).toEqual([]);

    const recorded = deployment.recordEvents(InvoiceRenderedEvent);
    const { orchestrator } = deployment.resolve({ orchestrator: BillingOrchestrator });
    const output = await orchestrator.process('INV-42');

    expect(output).toEqual({
      rendered: 'pdf:INV-42',
      audited: 'audit:INV-42',
      csv: 'id,total'
    });
    expect(lazyInitTrace).toEqual(['default-renderer:init', 'audit-reporter:init']);
    expect(recorded.events.map(e => e.invoiceId)).toEqual(['INV-42']);

    // @Alternative() override seamlessly swaps the lazy-proxied bean
    await using altDeployment = await TestDeployment.create()
      .addClasses(
        DefaultAsyncInvoiceRenderer,
        StubAsyncInvoiceRenderer,
        EagerAsyncAuditReporter,
        LazySyncLedgerExporter,
        BillingOrchestrator
      )
      .boot();

    const { orchestrator: altOrchestrator } = altDeployment.resolve({ orchestrator: BillingOrchestrator });
    const altResult = await altOrchestrator.process('INV-99');
    expect(altResult.rendered).toBe('stub-pdf:INV-99');

    // Runtime .expectFailure(96505) and .expectFailure('EAGER_DEPENDENCY_ON_LAZY_BEAN')
    const byCode = await TestDeployment.create()
      .addClasses(LazySyncLedgerExporter, InvalidSyncLazyConsumer)
      .expectFailure(CDI_DIAGNOSTIC_CODES.EAGER_DEPENDENCY_ON_LAZY_BEAN);
    expect(byCode).toBeInstanceOf(CdiDeploymentError);
    expect(byCode.code).toBe('EAGER_DEPENDENCY_ON_LAZY_BEAN');
    expect(byCode.message).toContain('exportCsv');
    expect(byCode.message).toContain('AsyncProvider<');

    const byName = await TestDeployment.create()
      .addClasses(LazySyncLedgerExporter, InvalidSyncLazyConsumer)
      .expectFailure('EAGER_DEPENDENCY_ON_LAZY_BEAN');
    expect(byName.code).toBe('EAGER_DEPENDENCY_ON_LAZY_BEAN');
  });

  const cdiLazyTest = createCdiTest(
    () =>
      TestDeployment.create()
        .addClasses(DefaultAsyncInvoiceRenderer, EagerAsyncAuditReporter, LazySyncLedgerExporter, BillingOrchestrator)
        .boot(),
    {
      orchestrator: BillingOrchestrator
    }
  );

  cdiLazyTest('works seamlessly with createCdiTest fixtures for lazy-proxied consumers', async ({ orchestrator }) => {
    const result = await orchestrator.process('VITEST-7');
    expect(result.rendered).toBe('pdf:VITEST-7');
    expect(result.audited).toBe('audit:VITEST-7');
    expect(result.csv).toBe('id,total');
  });

  it('suppresses 96505 via TestDeployment.expectFailure(...) in IDE session while tracking 96527 unused bindings accurately', () => {
    const ws = createWorkspace();
    const realRoot = fs.realpathSync(ws.rootDir);
    const snapshot = new InMemoryIdeSnapshot(realRoot);
    const session = new CdiIdeDiagnosticsSession(realRoot, { tsModule: ts });

    const domainFile = snapshot.setFile(
      'src/domain.ts',
      `import { Lazy, Singleton } from '@sateen/cdi';

export interface SyncCsvExporter {
  exportCsv(): string;
}

export interface AsyncPdfExporter {
  renderPdf(id: string): Promise<string>;
}

@Lazy()
@Singleton()
export class LazySyncCsvExporter implements SyncCsvExporter {
  public exportCsv(): string { return 'a,b'; }
}

@Lazy()
@Singleton()
export class LazyAsyncPdfExporter implements AsyncPdfExporter {
  public async renderPdf(id: string): Promise<string> { return id; }
}

@Singleton()
export class InvalidSyncConsumer {
  public constructor(public readonly csv: SyncCsvExporter) {}
}

@Singleton()
export class ValidAsyncConsumer {
  public constructor(public readonly pdf: AsyncPdfExporter) {}
}

@Singleton()
export class UnusedHelperBean {
  public ping(): string { return 'pong'; }
}
`
    );
    ws.writeFile('src/domain.ts', snapshot.getFile(domainFile)?.sourceText ?? '');

    const specFile = snapshot.setFile(
      'src/lazy.spec.ts',
      `import { TestDeployment } from '@sateen/test-harness';
import {
  InvalidSyncConsumer,
  LazyAsyncPdfExporter,
  LazySyncCsvExporter,
  UnusedHelperBean,
  ValidAsyncConsumer
} from './domain';

async function runTests(): Promise<void> {
  await TestDeployment.create()
    .addClasses(LazySyncCsvExporter, InvalidSyncConsumer)
    .expectFailure(96505);

  await using deployment = await TestDeployment.create()
    .addClasses(LazyAsyncPdfExporter, ValidAsyncConsumer, UnusedHelperBean)
    .boot();
  const { consumer } = deployment.resolve({ consumer: ValidAsyncConsumer });
  void consumer;
}
void runTests;
`
    );

    const diags = session.getDiagnostics(snapshot, specFile);
    // 96505 is suppressed on the expectFailure(96505) chain; LazyAsyncPdfExporter is USED via lazyProxy; UnusedHelperBean triggers 96527!
    expect(diags.some(d => d.code === CDI_DIAGNOSTIC_CODES.EAGER_DEPENDENCY_ON_LAZY_BEAN)).toBe(false);
    const unused = diags.filter(d => d.code === CDI_DIAGNOSTIC_CODES.UNUSED_TEST_DEPLOYMENT_BINDING);
    expect(unused).toHaveLength(1);
    expect(unused[0]?.message).toContain('UnusedHelperBean');
  });

  it('classifies lazy-proxy edges and requiresDynamicImport accurately in @sateen/mcp metadata and cut-point analysis', () => {
    const ws = createWorkspace();
    ws.writeFile(
      'src/services.ts',
      `import { type Lazy, Singleton } from '@sateen/cdi';

export interface AsyncReportEngine {
  render(id: string): Promise<string>;
}

@Singleton()
export class DeferredReportEngine implements AsyncReportEngine {
  public async render(id: string): Promise<string> {
    return \`report:\${id}\`;
  }
}

@Singleton()
export class ReportFacade {
  public constructor(public readonly engine: Lazy<AsyncReportEngine>) {}
}
`
    );

    const queryService = new CdiGraphQueryService(ws.rootDir);
    const manifest = queryService.getManifest(true);
    const engineRecord = manifest.beans.find(b => b.name === 'DeferredReportEngine');
    const facadeRecord = manifest.beans.find(b => b.name === 'ReportFacade');

    expect(engineRecord?.requiresDynamicImport).toBe(true);
    expect(facadeRecord?.dependencies.some(edge => edge.mode === 'lazy-proxy')).toBe(true);
    expect(manifest.cutPoints.leakedLazyBeans).toEqual([]);
    expect(manifest.cutPoints.activeAsyncBoundaries.map(b => b.targetBean)).toContain('DeferredReportEngine');
  });
});
