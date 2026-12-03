/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CdiSecurityError } from '@sateen/cdi';
import { type CdiWebpackCompilerLike, sateenPlugin, sateenWebpackPlugin } from '@sateen/cdi/bundler';
import { runCli } from '@sateen/cdi/cli';
import {
  type CdiIdeFileEntry,
  type CdiIdeWorkspaceSnapshot,
  checkContainerFreshness,
  createIncrementalCompiler,
  generateContainer,
  type IncrementalGenerateResult,
  type WatchDirectoryAdapter,
  watchContainer
} from '@sateen/cdi/codegen';
import { CdiIdeDiagnosticsSession } from '@sateen/cdi/ts-plugin';
import * as esbuild from 'esbuild';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

const CONTAINER_SRC_INDEX = path.resolve(import.meta.dirname, '../../packages/cdi/src/index.ts');
const CONTAINER_DTS_INDEX = path.resolve(import.meta.dirname, '../../packages/cdi/dist/index.d.ts');

class InMemoryEditorSnapshot implements CdiIdeWorkspaceSnapshot {
  private seq = 1;
  private readonly openFiles = new Map<string, CdiIdeFileEntry>();

  public get versionKey(): string {
    return `v-${this.seq}`;
  }

  public open(canonicalPath: string, sourceText: string): void {
    this.seq += 1;
    this.openFiles.set(canonicalPath, { canonicalPath, sourceText });
  }

  public getFile(filePath: string): CdiIdeFileEntry | undefined {
    return this.openFiles.get(path.resolve(filePath));
  }

  public listOpenFiles(): readonly CdiIdeFileEntry[] {
    return [...this.openFiles.values()];
  }
}

describe('Chunked .cdi Directory Build Generation, Incremental Per-Chunk Diffing, and Generated Directory Exclusion', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-chunked-buildgen-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('rootDir-aware default .cdi output resolution and explicit file vs directory output modes', () => {
    it('resolves default .cdi output from tsconfig rootDir, solution references, and scan common ancestors while keeping .ts single-file mode intact', () => {
      // 1. Zero-config project without tsconfig.json defaults to src/.cdi/index.gen.ts
      const defaultWs = createWorkspace();
      defaultWs.writeFile(
        'src/orders/order-service.ts',
        `import { Singleton } from '@sateen/cdi';
@Singleton()
export class OrderService {
  public label(): string { return 'orders'; }
}
`
      );
      const defaultResult = generateContainer({ rootDir: defaultWs.rootDir });
      const expectedDefaultDir = path.join(defaultWs.rootDir, 'src/.cdi');
      expect(defaultResult.outputDir).toBe(expectedDefaultDir);
      expect(defaultResult.outputPath).toBe(path.join(expectedDefaultDir, 'index.gen.ts'));
      expect(defaultResult.written).toBe(true);
      expect(defaultResult.writtenFiles).toEqual([
        path.join(expectedDefaultDir, 'chunks/orders.gen.ts'),
        path.join(expectedDefaultDir, 'contracts.gen.ts'),
        path.join(expectedDefaultDir, 'index.gen.ts')
      ]);
      expect(fs.existsSync(path.join(expectedDefaultDir, 'contracts.gen.ts'))).toBe(true);
      expect(fs.existsSync(path.join(expectedDefaultDir, 'chunks/orders.gen.ts'))).toBe(true);
      expect(fs.existsSync(defaultResult.outputPath)).toBe(true);

      // 2. Solution-style tsconfig.json referencing tsconfig.app.json with compilerOptions.rootDir: "lib" -> lib/.cdi
      const solutionWs = createWorkspace();
      solutionWs.writeFile(
        'tsconfig.base.json',
        JSON.stringify({
          compilerOptions: {
            rootDir: 'lib'
          }
        })
      );
      solutionWs.writeFile(
        'tsconfig.app.json',
        JSON.stringify({
          extends: './tsconfig.base.json',
          compilerOptions: {
            strict: true
          }
        })
      );
      solutionWs.writeFile(
        'tsconfig.json',
        JSON.stringify({
          files: [],
          references: [{ path: './tsconfig.app.json' }]
        })
      );
      solutionWs.writeFile(
        'lib/billing/invoice-calculator.ts',
        `import { Singleton } from '@sateen/cdi';
@Singleton()
export class InvoiceCalculator {
  public total(net: number): number { return net; }
}
`
      );
      const solutionRes = generateContainer({
        rootDir: solutionWs.rootDir,
        scan: ['lib']
      });
      expect(solutionRes.outputDir).toBe(path.join(solutionWs.rootDir, 'lib/.cdi'));
      expect(solutionRes.outputPath).toBe(path.join(solutionWs.rootDir, 'lib/.cdi/index.gen.ts'));

      // 3. Monorepo rootDir ('../..') above projectRoot falls back to common ancestor of scan entries
      const monoRootWs = createWorkspace();
      const pkgDir = path.join(monoRootWs.rootDir, 'packages/commerce');
      monoRootWs.writeFile(
        'packages/commerce/tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            rootDir: '../..'
          }
        })
      );
      monoRootWs.writeFile(
        'packages/commerce/src/order-repo.ts',
        `import { Singleton } from '@sateen/cdi';
@Singleton()
export class OrderRepo {}
`
      );
      monoRootWs.writeFile(
        'packages/commerce/shared/audit-logger.ts',
        `import { Singleton } from '@sateen/cdi';
@Singleton()
export class AuditLogger {}
`
      );
      const singleScanMono = generateContainer({ rootDir: pkgDir, scan: ['src'] });
      expect(singleScanMono.outputDir).toBe(path.join(pkgDir, 'src/.cdi'));

      const multiScanMono = generateContainer({ rootDir: pkgDir, scan: ['src', 'shared'] });
      expect(multiScanMono.outputDir).toBe(path.join(pkgDir, '.cdi'));
      expect(multiScanMono.outputPath).toBe(path.join(pkgDir, '.cdi/index.gen.ts'));

      // 4. Explicit .ts output preserves legacy single-file mode (outputDir & writtenFiles omitted)
      const singleFileRes = generateContainer({
        rootDir: defaultWs.rootDir,
        output: 'src/legacy-single.gen.ts'
      });
      expect(singleFileRes.outputPath).toBe(path.join(defaultWs.rootDir, 'src/legacy-single.gen.ts'));
      expect(singleFileRes.outputDir).toBeUndefined();
      expect(singleFileRes.writtenFiles).toBeUndefined();
      expect(singleFileRes.written).toBe(true);
      expect(generateContainer({ rootDir: defaultWs.rootDir, output: 'src/legacy-single.gen.ts' }).written).toBe(false);

      // 5. Boundary escape on directory output throws CdiSecurityError
      expect(() =>
        generateContainer({
          rootDir: defaultWs.rootDir,
          output: '../escaped-cdi-dir'
        })
      ).toThrow(CdiSecurityError);
    });
  });

  describe('per-chunk incremental disk diffing, orphan pruning, sibling plugin preservation, and freshness checks', () => {
    it('rewrites only changed chunk files on feature-local DI edits, prunes stale chunks and slices while preserving .ng.gen.ts siblings, and validates freshness', async () => {
      const ws = createWorkspace();
      ws.writeFile('package.json', JSON.stringify({ name: 'chunked-hmr-app', type: 'module', sideEffects: false }));
      ws.writeFile(
        'src/shared/audit-logger.ts',
        `import { Singleton } from '@sateen/cdi';

export interface AuditLogger {
  record(entry: string): string;
}

@Singleton()
export class DefaultAuditLogger implements AuditLogger {
  public record(entry: string): string {
    return \`audit:\${entry}\`;
  }
}

@Singleton()
export class CurrencyFormatter {
  public format(cents: number): string {
    return \`USD:\${cents}\`;
  }
}
`
      );
      const billingPath = ws.writeFile(
        'src/billing/payment-service.ts',
        `import { ContainerRoot, Lazy, type AsyncProvider, Singleton } from '@sateen/cdi';
import type { AuditLogger } from '../shared/audit-logger';

@Lazy()
@Singleton()
export class LazyInvoiceExporter {
  public readonly marker = 'LAZY_INVOICE_EXPORTER_SPLIT_MARKER';
  public exportPdf(invoiceId: string): string {
    return \`pdf:\${invoiceId}\`;
  }
}

@ContainerRoot('BillingSlice')
@Singleton()
export class PaymentService {
  public constructor(
    private readonly audit: AuditLogger,
    private readonly exporter: AsyncProvider<LazyInvoiceExporter>
  ) {}

  public settle(invoiceId: string): string {
    return this.audit.record(invoiceId);
  }

  public async renderPdf(invoiceId: string): Promise<string> {
    const exp = await this.exporter();
    return exp.exportPdf(invoiceId);
  }
}
`
      );
      const legacyPath = ws.writeFile(
        'src/legacy/legacy-batch.ts',
        `import { ContainerRoot, Singleton } from '@sateen/cdi';

@ContainerRoot('LegacySlice')
@Singleton()
export class LegacyBatchRunner {
  public readonly marker = 'UNUSED_LEGACY_BATCH_MARKER';
  public runBatch(): string {
    return 'legacy-batch';
  }
}
`
      );

      // Freshness is false before initial generation
      expect(checkContainerFreshness({ rootDir: ws.rootDir })).toBe(false);

      const compiler = createIncrementalCompiler({ rootDir: ws.rootDir });
      const outputDir = path.join(ws.rootDir, 'src/.cdi');
      expect(compiler.outputDir).toBe(outputDir);
      expect(compiler.outputPath).toBe(path.join(outputDir, 'index.gen.ts'));

      const cold = compiler.compile();
      expect(cold.written).toBe(true);
      expect(cold.outputDir).toBe(outputDir);
      expect(cold.writtenFiles).toEqual([
        path.join(outputDir, 'chunks/billing.gen.ts'),
        path.join(outputDir, 'chunks/legacy.gen.ts'),
        path.join(outputDir, 'chunks/shared.gen.ts'),
        path.join(outputDir, 'contracts.gen.ts'),
        path.join(outputDir, 'index.gen.ts'),
        path.join(outputDir, 'slices/billing-slice.slice.gen.ts'),
        path.join(outputDir, 'slices/legacy-slice.slice.gen.ts')
      ]);
      expect(compiler.checkFreshness()).toBe(true);

      // Warm no-op compile writes zero files
      const noop = compiler.compile();
      expect(noop.written).toBe(false);
      expect(noop.writtenFiles).toEqual([]);

      // Seed sibling @sateen/plugin-angular outputs and non-.gen.ts notes to prove orphan pruning & freshness ignore them
      const angularRootBridge = ws.writeFile('src/.cdi/angular.ng.gen.ts', 'export const NG_BRIDGE = true;\n');
      const angularSliceBridge = ws.writeFile(
        'src/.cdi/slices/billing-slice.ng.gen.ts',
        'export const NG_BILLING_SLICE = true;\n'
      );
      const chunkSiblingNg = ws.writeFile('src/.cdi/chunks/custom.ng.gen.ts', 'export const NG_CHUNK = true;\n');
      const chunkReadme = ws.writeFile('src/.cdi/chunks/README.md', '# chunks\n');
      expect(compiler.checkFreshness()).toBe(true);

      // Stamp past mtimes across all generated files, then add an internal dependency inside src/billing/payment-service.ts
      // on existing CurrencyFormatter in src/shared/audit-logger.ts -> ONLY chunks/billing.gen.ts is rewritten!
      const fixedPastDate = new Date('2025-02-01T00:00:00.000Z');
      for (const filePath of cold.writtenFiles ?? []) {
        fs.utimesSync(filePath, fixedPastDate, fixedPastDate);
      }
      const baselineMtime = fs.statSync(path.join(outputDir, 'contracts.gen.ts')).mtimeMs;

      fs.writeFileSync(
        billingPath,
        `import { ContainerRoot, Lazy, type AsyncProvider, Singleton } from '@sateen/cdi';
import { type AuditLogger, CurrencyFormatter } from '../shared/audit-logger';

@Lazy()
@Singleton()
export class LazyInvoiceExporter {
  public readonly marker = 'LAZY_INVOICE_EXPORTER_SPLIT_MARKER';
  public exportPdf(invoiceId: string): string {
    return \`pdf:\${invoiceId}\`;
  }
}

@ContainerRoot('BillingSlice')
@Singleton()
export class PaymentService {
  public constructor(
    private readonly audit: AuditLogger,
    private readonly currency: CurrencyFormatter,
    private readonly exporter: AsyncProvider<LazyInvoiceExporter>
  ) {}

  public settle(invoiceId: string): string {
    return \`\${this.audit.record(invoiceId)}|\${this.currency.format(500)}\`;
  }

  public async renderPdf(invoiceId: string): Promise<string> {
    const exp = await this.exporter();
    return exp.exportPdf(invoiceId);
  }
}
`,
        'utf8'
      );

      const isolatedHmr = compiler.compileChangedFile(billingPath);
      expect(isolatedHmr.written).toBe(true);
      // PaymentService (@ContainerRoot('BillingSlice')) added CurrencyFormatter into BillingSlice's closure, widening
      // resolveCurrencyFormatter(scope: AppScope | BillingSliceScope) in chunks/shared.gen.ts and updating slices/billing-slice.slice.gen.ts,
      // while contracts.gen.ts, chunks/legacy.gen.ts, slices/legacy-slice.slice.gen.ts, and index.gen.ts stay untouched!
      expect(isolatedHmr.writtenFiles).toEqual([
        path.join(outputDir, 'chunks/billing.gen.ts'),
        path.join(outputDir, 'chunks/shared.gen.ts'),
        path.join(outputDir, 'slices/billing-slice.slice.gen.ts')
      ]);
      expect(fs.statSync(path.join(outputDir, 'contracts.gen.ts')).mtimeMs).toBe(baselineMtime);
      expect(fs.statSync(path.join(outputDir, 'chunks/legacy.gen.ts')).mtimeMs).toBe(baselineMtime);
      expect(fs.statSync(path.join(outputDir, 'index.gen.ts')).mtimeMs).toBe(baselineMtime);
      expect(fs.statSync(path.join(outputDir, 'slices/legacy-slice.slice.gen.ts')).mtimeMs).toBe(baselineMtime);

      // Now modify ONLY an internal dependency within billing where CurrencyFormatter is already in BillingSlice -> ONLY chunks/billing.gen.ts updates!
      for (const filePath of isolatedHmr.writtenFiles ?? []) {
        fs.utimesSync(filePath, fixedPastDate, fixedPastDate);
      }
      fs.writeFileSync(
        billingPath,
        fs
          .readFileSync(billingPath, 'utf8')
          .replace(
            "public readonly marker = 'LAZY_INVOICE_EXPORTER_SPLIT_MARKER';",
            "public readonly marker = 'LAZY_INVOICE_EXPORTER_SPLIT_MARKER';\n  public constructor(private readonly currency: CurrencyFormatter) {}\n  public currencyPreview(): string { return this.currency.format(100); }"
          ),
        'utf8'
      );
      const singleChunkOnly = compiler.compileChangedFile(billingPath);
      expect(singleChunkOnly.written).toBe(true);
      expect(singleChunkOnly.writtenFiles).toEqual([path.join(outputDir, 'chunks/billing.gen.ts')]);
      expect(fs.statSync(path.join(outputDir, 'chunks/shared.gen.ts')).mtimeMs).toBe(baselineMtime);
      expect(fs.statSync(path.join(outputDir, 'slices/billing-slice.slice.gen.ts')).mtimeMs).toBe(baselineMtime);

      // Delete src/legacy/legacy-batch.ts -> prunes chunks/legacy.gen.ts and slices/legacy-slice.slice.gen.ts while keeping .ng.gen.ts siblings!
      fs.unlinkSync(legacyPath);
      const afterDelete = compiler.compileChangedFile(legacyPath);
      expect(afterDelete.written).toBe(true);
      expect(fs.existsSync(path.join(outputDir, 'chunks/legacy.gen.ts'))).toBe(false);
      expect(fs.existsSync(path.join(outputDir, 'slices/legacy-slice.slice.gen.ts'))).toBe(false);
      expect(fs.existsSync(angularRootBridge)).toBe(true);
      expect(fs.existsSync(angularSliceBridge)).toBe(true);
      expect(fs.existsSync(chunkSiblingNg)).toBe(true);
      expect(fs.existsSync(chunkReadme)).toBe(true);
      expect(compiler.checkFreshness()).toBe(true);

      // Tampering with a single chunk file causes checkFreshness() === false, and compile() heals ONLY that chunk
      const sharedChunkPath = path.join(outputDir, 'chunks/shared.gen.ts');
      fs.appendFileSync(sharedChunkPath, '\n// tampered\n', 'utf8');
      expect(compiler.checkFreshness()).toBe(false);
      const healedTamper = compiler.compile();
      expect(healedTamper.written).toBe(true);
      expect(healedTamper.writtenFiles).toEqual([sharedChunkPath]);
      expect(compiler.checkFreshness()).toBe(true);

      // Deleting a single chunk file causes checkFreshness() === false, and compile() restores ONLY that chunk
      fs.unlinkSync(sharedChunkPath);
      expect(compiler.checkFreshness()).toBe(false);
      const healedMissing = compiler.compile();
      expect(healedMissing.written).toBe(true);
      expect(healedMissing.writtenFiles).toEqual([sharedChunkPath]);
      expect(compiler.checkFreshness()).toBe(true);

      // Dropping an orphan .gen.ts in chunks/ or slices/ causes checkFreshness() === false without deleting during check, and compile() prunes it
      const orphanChunk = ws.writeFile('src/.cdi/chunks/stale-orphan.gen.ts', 'export const STALE = 1;\n');
      expect(checkContainerFreshness({ rootDir: ws.rootDir })).toBe(false);
      expect(fs.existsSync(orphanChunk)).toBe(true);
      const prunedChunkPass = compiler.compile();
      expect(prunedChunkPass.written).toBe(false);
      expect(prunedChunkPass.writtenFiles).toEqual([]);
      expect(fs.existsSync(orphanChunk)).toBe(false);
      expect(compiler.checkFreshness()).toBe(true);

      const orphanSlice = ws.writeFile('src/.cdi/slices/stale-orphan.slice.gen.ts', 'export const STALE_SLICE = 1;\n');
      expect(compiler.checkFreshness()).toBe(false);
      compiler.compile();
      expect(fs.existsSync(orphanSlice)).toBe(false);
      expect(compiler.checkFreshness()).toBe(true);

      // Strict tsc verification of entire workspace + .cdi directory
      fs.unlinkSync(angularRootBridge);
      fs.unlinkSync(angularSliceBridge);
      fs.unlinkSync(chunkSiblingNg);
      ws.assertTypechecksCleanly();

      // Real esbuild splitting + tree-shaking bundle of .cdi/index.gen.ts
      const entryFile = ws.writeFile(
        'src/bundle-entry.ts',
        `import { createAppScope, resolvePaymentService } from './.cdi/index.gen';

export async function executeSettlement(): Promise<{ sync: string; pdf: string }> {
  const scope = createAppScope();
  const svc = resolvePaymentService(scope);
  return {
    sync: svc.settle('INV-700'),
    pdf: await svc.renderPdf('INV-700')
  };
}
`
      );
      const bundleOutDir = path.join(ws.rootDir, 'dist-esm');
      await esbuild.build({
        entryPoints: [entryFile],
        outdir: bundleOutDir,
        bundle: true,
        splitting: true,
        format: 'esm',
        target: 'es2022',
        treeShaking: true,
        alias: {
          '@sateen/cdi': CONTAINER_SRC_INDEX
        }
      });

      const jsFiles = fs.readdirSync(bundleOutDir).filter(f => f.endsWith('.js'));
      expect(jsFiles.length).toBeGreaterThanOrEqual(2);
      const mainJs = fs.readFileSync(path.join(bundleOutDir, 'bundle-entry.js'), 'utf8');
      expect(mainJs).not.toContain('LAZY_INVOICE_EXPORTER_SPLIT_MARKER');
      const lazyChunksJs = jsFiles
        .filter(f => f !== 'bundle-entry.js')
        .map(f => fs.readFileSync(path.join(bundleOutDir, f), 'utf8'))
        .join('\n');
      expect(lazyChunksJs).toContain('LAZY_INVOICE_EXPORTER_SPLIT_MARKER');

      const executedMod = (await import(pathToFileURL(path.join(bundleOutDir, 'bundle-entry.js')).href)) as {
        executeSettlement(): Promise<{ sync: string; pdf: string }>;
      };
      expect(await executedMod.executeSettlement()).toEqual({
        sync: 'audit:INV-700|USD:500',
        pdf: 'pdf:INV-700'
      });

      // Removing @ContainerRoot('BillingSlice') prunes slices/billing-slice.slice.gen.ts leaving zero slices
      fs.writeFileSync(
        billingPath,
        fs.readFileSync(billingPath, 'utf8').replace("@ContainerRoot('BillingSlice')\n", ''),
        'utf8'
      );
      compiler.compileChangedFile(billingPath);
      expect(fs.existsSync(path.join(outputDir, 'slices/billing-slice.slice.gen.ts'))).toBe(false);
      expect(compiler.checkFreshness()).toBe(true);
    });
  });

  describe('custom non-dot output directory exclusion across WorkspaceFileScanner, watchers, bundlers, CLI, and CdiIdeDiagnosticsSession', () => {
    it('excludes custom generated directories (output: src/generated-cdi) from scanning, watcher/bundler HMR loops, and IDE diagnostics', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'sateen.config.json',
        JSON.stringify({
          scan: ['src'],
          output: 'src/generated-cdi'
        })
      );
      const orderFile = ws.writeFile(
        'src/orders/order-processor.ts',
        `import { Singleton } from '@sateen/cdi';

@Singleton()
export class OrderProcessor {
  public process(orderId: string): string {
    return \`processed:\${orderId}\`;
  }
}
`
      );

      // Seed non-.gen.ts and .test.ts files inside src/generated-cdi BEFORE compiling — scanner MUST skip the entire excludedDirPath!
      const scratchInsideOutDir = ws.writeFile(
        'src/generated-cdi/scratch-helper.ts',
        `import { Singleton } from '@sateen/cdi';
export interface UnboundPort { fail(): void; }
@Singleton()
export class IgnoredInsideGeneratedDir {
  public constructor(public readonly port: UnboundPort) {}
}
`
      );
      const testInsideOutDir = ws.writeFile(
        'src/generated-cdi/scratch-helper.test.ts',
        `import { TestDeployment } from '@sateen/test-harness';
import { IgnoredInsideGeneratedDir } from './scratch-helper';
export async function badTest(): Promise<void> {
  await TestDeployment.create().addClasses(IgnoredInsideGeneratedDir).boot();
}
`
      );

      // 1. CLI check -> generate -> check against sateen.config.json output: 'src/generated-cdi'
      const cliInfos: string[] = [];
      const cliErrors: string[] = [];
      const logger = {
        info: (msg: string): void => {
          cliInfos.push(msg);
        },
        error: (msg: string): void => {
          cliErrors.push(msg);
        }
      };
      expect(await runCli(['check'], ws.rootDir, logger)).toBe(1);
      expect(await runCli(['generate'], ws.rootDir, logger)).toBe(0);
      expect(await runCli(['check'], ws.rootDir, logger)).toBe(0);
      expect(fs.existsSync(path.join(ws.rootDir, 'src/generated-cdi/index.gen.ts'))).toBe(true);
      expect(fs.existsSync(path.join(ws.rootDir, 'src/generated-cdi/chunks/orders.gen.ts'))).toBe(true);

      // 2. watchContainer ignores changes inside src/generated-cdi/ while rebuilding on src/orders/ changes
      const watchEvents: IncrementalGenerateResult[] = [];
      let capturedWatchListener: ((eventType: string, filename: string | null) => void) | undefined;
      const watchAdapter: WatchDirectoryAdapter = (_dir, listener) => {
        capturedWatchListener = listener;
        return { close: () => undefined };
      };
      const watchHandle = watchContainer(
        { rootDir: ws.rootDir, scan: ['src'], output: 'src/generated-cdi' },
        (_err, res) => {
          if (res !== undefined) {
            watchEvents.push(res as IncrementalGenerateResult);
          }
        },
        watchAdapter
      );
      expect(watchEvents).toHaveLength(1);
      capturedWatchListener?.('change', 'generated-cdi/scratch-helper.ts');
      capturedWatchListener?.('change', 'generated-cdi/index.gen.ts');
      expect(watchEvents).toHaveLength(1);
      capturedWatchListener?.('change', 'orders/order-processor.ts');
      expect(watchEvents).toHaveLength(2);
      watchHandle.close();

      // 3. Vite/Rollup sateenPlugin and Webpack sateenWebpackPlugin ignore files inside compiler.outputDir
      const vitePlugin = sateenPlugin({ rootDir: ws.rootDir, scan: ['src'], output: 'src/generated-cdi' });
      vitePlugin.buildStart();
      vitePlugin.handleHotUpdate({ file: scratchInsideOutDir });
      vitePlugin.handleHotUpdate({ file: orderFile });

      const webpackRebuilds: IncrementalGenerateResult[] = [];
      let asyncWatchRun:
        | ((compiler: CdiWebpackCompilerLike, callback: (error?: Error | null) => void) => void)
        | undefined;
      const webpackCompiler: CdiWebpackCompilerLike = {
        hooks: {
          beforeCompile: { tapAsync: () => undefined },
          watchRun: {
            tapAsync(_name, fn) {
              asyncWatchRun = fn;
            }
          }
        }
      };
      const webpackPlugin = sateenWebpackPlugin(
        { rootDir: ws.rootDir, scan: ['src'], output: 'src/generated-cdi' },
        { onRebuild: res => webpackRebuilds.push(res) }
      );
      webpackPlugin.apply(webpackCompiler);
      asyncWatchRun?.(webpackCompiler, () => undefined);
      expect(webpackRebuilds).toHaveLength(1);
      asyncWatchRun?.(
        {
          ...webpackCompiler,
          modifiedFiles: new Set([scratchInsideOutDir, path.join(ws.rootDir, 'src/generated-cdi/index.gen.ts')])
        },
        () => undefined
      );
      expect(webpackRebuilds).toHaveLength(1);
      asyncWatchRun?.({ ...webpackCompiler, modifiedFiles: new Set([orderFile]) }, () => undefined);
      expect(webpackRebuilds).toHaveLength(2);

      // 4. CdiIdeDiagnosticsSession ignores buffers inside src/generated-cdi/ while flagging real workspace errors
      const ideSession = new CdiIdeDiagnosticsSession(ws.rootDir);
      const snapshot = new InMemoryEditorSnapshot();
      snapshot.open(scratchInsideOutDir, fs.readFileSync(scratchInsideOutDir, 'utf8'));
      snapshot.open(testInsideOutDir, fs.readFileSync(testInsideOutDir, 'utf8'));
      const brokenOrderPath = path.join(ws.rootDir, 'src/orders/broken-order.ts');
      snapshot.open(
        brokenOrderPath,
        `import { Singleton } from '@sateen/cdi';
export interface MissingGateway { send(): void; }
@Singleton()
export class BrokenOrderConsumer {
  public constructor(public readonly gw: MissingGateway) {}
}
`
      );

      expect(ideSession.getDiagnostics(snapshot, scratchInsideOutDir)).toEqual([]);
      expect(ideSession.getDiagnostics(snapshot, testInsideOutDir)).toEqual([]);
      expect(ideSession.getCodeFixes(snapshot, { filePath: scratchInsideOutDir, start: 0, end: 10 })).toEqual([]);
      const realDiags = ideSession.getDiagnostics(snapshot, brokenOrderPath);
      expect(realDiags).toHaveLength(1);
      expect(realDiags[0]?.errorCode).toBe('MISSING_BINDING');

      // Verify generated src/generated-cdi compiles cleanly under strict tsc and CLI --output=<dir> override works
      fs.unlinkSync(scratchInsideOutDir);
      fs.unlinkSync(testInsideOutDir);

      // Verify single-file output mode in sateenWebpackPlugin also processes modified .ts source files cleanly
      const singleFileWebpackRebuilds: IncrementalGenerateResult[] = [];
      let singleFileWatchRun:
        | ((compiler: CdiWebpackCompilerLike, callback: (error?: Error | null) => void) => void)
        | undefined;
      const singleFileWebpackCompiler: CdiWebpackCompilerLike = {
        hooks: {
          beforeCompile: { tapAsync: () => undefined },
          watchRun: {
            tapAsync(_name, fn) {
              singleFileWatchRun = fn;
            }
          }
        }
      };
      sateenWebpackPlugin(
        { rootDir: ws.rootDir, scan: ['src'], output: 'src/single-webpack.gen.ts' },
        { onRebuild: res => singleFileWebpackRebuilds.push(res) }
      ).apply(singleFileWebpackCompiler);
      singleFileWatchRun?.(singleFileWebpackCompiler, () => undefined);
      singleFileWatchRun?.({ ...singleFileWebpackCompiler, modifiedFiles: new Set([orderFile]) }, () => undefined);
      expect(singleFileWebpackRebuilds).toHaveLength(2);
      fs.unlinkSync(path.join(ws.rootDir, 'src/single-webpack.gen.ts'));

      expect(await runCli(['generate', '--output=src/cli-cdi-dir'], ws.rootDir, logger)).toBe(0);
      expect(await runCli(['check', '--output=src/cli-cdi-dir'], ws.rootDir, logger)).toBe(0);
      expect(fs.existsSync(path.join(ws.rootDir, 'src/cli-cdi-dir/index.gen.ts'))).toBe(true);
      fs.rmSync(path.join(ws.rootDir, 'src/cli-cdi-dir'), { recursive: true, force: true });
      const program = ts.createProgram([path.join(ws.rootDir, 'src/generated-cdi/index.gen.ts'), orderFile], {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        strict: true,
        verbatimModuleSyntax: true,
        noImplicitOverride: true,
        noUnusedLocals: true,
        skipLibCheck: true,
        baseUrl: ws.rootDir,
        paths: {
          '@sateen/cdi': [CONTAINER_DTS_INDEX]
        }
      });
      expect(ts.getPreEmitDiagnostics(program)).toEqual([]);
    });
  });
});
