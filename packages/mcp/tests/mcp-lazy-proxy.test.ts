/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CdiGraphQueryService } from '../src/index';

const tempDirs: string[] = [];

function createTempWorkspace(): {
  readonly rootDir: string;
  write(relPath: string, content: string): string;
} {
  const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sateen-mcp-lazy-proxy-')));
  tempDirs.push(rootDir);
  fs.writeFileSync(
    path.join(rootDir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true
      },
      include: ['src']
    }),
    'utf8'
  );
  return {
    rootDir,
    write(relPath: string, content: string): string {
      const fullPath = path.join(rootDir, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, 'utf8');
      return fullPath;
    }
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('@sateen/mcp 3-tier lazy proxy metadata, cut-point isolation, and diagnostics', () => {
  it('records lazy-proxy edge modes, requiresDynamicImport flags, activeAsyncBoundaries without false leakedLazyBeans, and TypeChecker-backed inferred async surfaces', () => {
    const ws = createTempWorkspace();
    ws.write(
      'src/exporters.ts',
      `
import { Lazy, PostConstruct, Singleton } from '@sateen/cdi';

export interface AsyncPdfExporter {
  exportPdf(orderId: string): Promise<string>;
}

@Lazy()
@Singleton()
export class ProductionPdfExporter implements AsyncPdfExporter {
  public async exportPdf(orderId: string): Promise<string> {
    return 'pdf:' + orderId;
  }
}

export interface AsyncAuditArchiver {
  archive(entryId: string): Promise<string>;
}

@Singleton()
export class DeferredAuditArchiver implements AsyncAuditArchiver {
  @PostConstruct()
  public async warmup(): Promise<void> {
    await Promise.resolve();
  }

  public async archive(entryId: string): Promise<string> {
    return 'archived:' + entryId;
  }
}

@Lazy()
@Singleton()
export class InferredAsyncPriceEngine {
  public quote(sku: string) {
    return Promise.resolve(sku.length * 100);
  }
}
`
    );
    ws.write(
      'src/order-coordinator.ts',
      `
import { type Lazy, Singleton } from '@sateen/cdi';
import type { AsyncAuditArchiver, AsyncPdfExporter, InferredAsyncPriceEngine } from './exporters';

@Singleton()
export class OrderCoordinator {
  public constructor(
    private readonly pdf: AsyncPdfExporter,
    private readonly archiver: Lazy<AsyncAuditArchiver>,
    private readonly pricing: InferredAsyncPriceEngine
  ) {}

  public async process(orderId: string): Promise<string> {
    const price = await this.pricing.quote(orderId);
    const pdf = await this.pdf.exportPdf(orderId);
    const archived = await this.archiver.archive(orderId);
    return pdf + ':' + archived + ':' + price;
  }
}
`
    );

    const service = new CdiGraphQueryService(ws.rootDir);
    const manifest = service.getManifest(true);

    const coordinator = manifest.beans.find(b => b.name === 'OrderCoordinator');
    expect(coordinator?.requiresDynamicImport).toBe(false);
    expect(coordinator?.dependencies.map(d => ({ slot: d.slot, mode: d.mode }))).toEqual([
      { slot: 'pdf', mode: 'lazy-proxy' },
      { slot: 'archiver', mode: 'lazy-proxy' },
      { slot: 'pricing', mode: 'lazy-proxy' }
    ]);

    const pdfBean = manifest.beans.find(b => b.name === 'ProductionPdfExporter');
    expect(pdfBean).toMatchObject({
      lazy: true,
      asyncOnly: true,
      requiresDynamicImport: true
    });

    const archiverBean = manifest.beans.find(b => b.name === 'DeferredAuditArchiver');
    expect(archiverBean).toMatchObject({
      lazy: false,
      asyncOnly: true,
      requiresDynamicImport: true
    });

    const pricingBean = manifest.beans.find(b => b.name === 'InferredAsyncPriceEngine');
    expect(pricingBean).toMatchObject({
      lazy: true,
      asyncOnly: true,
      requiresDynamicImport: true
    });

    expect(manifest.cutPoints.leakedLazyBeans).toEqual([]);
    expect(manifest.cutPoints.activeAsyncBoundaries.map(b => b.targetBean).sort()).toEqual([
      'DeferredAuditArchiver',
      'InferredAsyncPriceEngine',
      'ProductionPdfExporter'
    ]);
    expect(manifest.slices[0]?.syncCreateAvailable).toBe(true);
    expect(manifest.slices[0]?.asyncBlockerChain).toEqual([]);
  });

  it('reports offending non-async member names in auditSolidAndHealth for invalid lazy proxy contracts', () => {
    const ws = createTempWorkspace();
    ws.write(
      'src/invalid-lazy.ts',
      `
import { Lazy, Singleton } from '@sateen/cdi';

export interface MixedExportPort {
  exportPdf(orderId: string): Promise<string>;
  formatTitle(orderId: string): string;
}

@Lazy()
@Singleton()
export class MixedExporter implements MixedExportPort {
  public async exportPdf(orderId: string): Promise<string> {
    return orderId;
  }

  public formatTitle(orderId: string): string {
    return orderId;
  }
}

@Singleton()
export class BrokenReportConsumer {
  public constructor(public readonly exporter: MixedExportPort) {}
}
`
    );

    const service = new CdiGraphQueryService(ws.rootDir);
    const audit = service.auditSolidAndHealth();
    expect(audit.healthy).toBe(false);
    expect(audit.deploymentError?.code).toBe('EAGER_DEPENDENCY_ON_LAZY_BEAN');
    expect(audit.deploymentError?.message).toContain('formatTitle');
    expect(audit.deploymentError?.message).toContain('AsyncProvider<MixedExportPort>');
  });
});
