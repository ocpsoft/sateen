/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  type CdiWebpackCompilerLike,
  sateenEsbuildPlugin,
  sateenPlugin,
  sateenWebpackPlugin
} from '@sateen/cdi/bundler';
import { runCli } from '@sateen/cdi/cli';
import type { IncrementalGenerateResult, WatchDirectoryAdapter } from '@sateen/cdi/codegen';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('Bundler Plugins (Vite/Rollup transform delegation, Webpack 5 watchRun/beforeCompile) and CLI Fresh-Clone Watch Workflow', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-bundler-watch-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('sateenPlugin transform delegation and sateenWebpackPlugin lifecycle integration', () => {
    it('delegates optional Vite/Rollup transform(code, id) hooks while keeping default sateenPlugin free of transform overhead', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/order-service.ts',
        `import { Singleton } from '@sateen/cdi';

@Singleton()
export class OrderService {
  public status(): string {
    return 'confirmed';
  }
}
`
      );

      const defaultVitePlugin = sateenPlugin({ rootDir: ws.rootDir });
      expect(defaultVitePlugin.transform).toBeUndefined();
      defaultVitePlugin.buildStart();
      expect(fs.existsSync(path.join(ws.rootDir, 'src/.cdi/index.gen.ts'))).toBe(true);

      const seenIds: string[] = [];
      const transformingVitePlugin = sateenPlugin(
        { rootDir: ws.rootDir },
        {
          transform(code, id) {
            seenIds.push(id);
            if (!id.endsWith('.component.ts')) {
              return null;
            }
            return {
              code: `${code}\nexport const TRANSFORMED_MARKER = true;`,
              map: null
            };
          }
        }
      );

      expect(typeof transformingVitePlugin.transform).toBe('function');
      expect(await transformingVitePlugin.transform?.('const x = 1;', '/app/src/util.ts')).toBeNull();
      expect(
        await transformingVitePlugin.transform?.('export class OrderView {}', '/app/src/order.component.ts')
      ).toEqual({
        code: 'export class OrderView {}\nexport const TRANSFORMED_MARKER = true;',
        map: null
      });
      expect(seenIds).toEqual(['/app/src/util.ts', '/app/src/order.component.ts']);

      // Verify default zero-arg sateenEsbuildPlugin construction
      const prevCwd = process.cwd();
      process.chdir(ws.rootDir);
      try {
        const defaultEsbuild = sateenEsbuildPlugin();
        let started = false;
        defaultEsbuild.setup({
          onStart(cb) {
            cb();
            started = true;
          }
        });
        expect(started).toBe(true);
      } finally {
        process.chdir(prevCwd);
      }
    });

    it('drives Webpack 5 single-shot beforeCompile, incremental watchRun modifiedFiles/removedFiles, config reloads, and Tapable error callbacks', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'beans.json',
        JSON.stringify({
          profiles: ['dev']
        })
      );
      const paymentFile = ws.writeFile(
        'src/payment-gateway.ts',
        `import { Profile, Singleton } from '@sateen/cdi';

export interface PaymentGateway {
  charge(cents: number): string;
}

@Singleton()
@Profile('dev')
export class SandboxPaymentGateway implements PaymentGateway {
  public charge(cents: number): string {
    return \`sandbox:\${cents}\`;
  }
}

@Singleton()
@Profile('prod')
export class LivePaymentGateway implements PaymentGateway {
  public charge(cents: number): string {
    return \`live:\${cents}\`;
  }
}
`
      );

      // 1. Single-shot Webpack compiler using synchronous .tap hooks and default zero-arg options
      let syncBeforeCompile: ((arg: unknown) => void) | undefined;
      let syncWatchRun: ((arg: CdiWebpackCompilerLike) => void) | undefined;
      const syncWebpackCompiler: CdiWebpackCompilerLike = {
        hooks: {
          beforeCompile: {
            tap(_name, fn) {
              syncBeforeCompile = fn;
            }
          },
          watchRun: {
            tap(_name, fn) {
              syncWatchRun = fn;
            }
          }
        }
      };

      const prevCwd = process.cwd();
      process.chdir(ws.rootDir);
      try {
        const defaultWebpackPlugin = sateenWebpackPlugin();
        expect(defaultWebpackPlugin.name).toBe('sateen-webpack');
        defaultWebpackPlugin.apply(syncWebpackCompiler);
        syncBeforeCompile?.({});
        expect(fs.existsSync(path.join(ws.rootDir, 'src/.cdi/index.gen.ts'))).toBe(true);
        // Legacy watchRun invocation without modifiedFiles/removedFiles falls back to incremental compile()
        syncWatchRun?.(syncWebpackCompiler);
      } finally {
        process.chdir(prevCwd);
      }

      // Remove generated directory to test cold watchRun -> beforeCompile deduplication on Tapable tapAsync Webpack 5 compiler
      const genDir = path.join(ws.rootDir, 'src/.cdi');
      const genPath = path.join(genDir, 'index.gen.ts');
      fs.rmSync(genDir, { recursive: true, force: true });

      const rebuildResults: IncrementalGenerateResult[] = [];
      let asyncBeforeCompile: ((params: unknown, callback: (error?: Error | null) => void) => void) | undefined;
      let asyncWatchRun:
        | ((compiler: CdiWebpackCompilerLike, callback: (error?: Error | null) => void) => void)
        | undefined;

      const asyncWebpackCompiler: CdiWebpackCompilerLike = {
        hooks: {
          beforeCompile: {
            tapAsync(name, fn) {
              expect(name).toBe('custom-cdi-webpack');
              asyncBeforeCompile = fn;
            }
          },
          watchRun: {
            tapAsync(name, fn) {
              expect(name).toBe('custom-cdi-webpack');
              asyncWatchRun = fn;
            }
          }
        }
      };

      const webpackPlugin = sateenWebpackPlugin(
        { rootDir: ws.rootDir },
        {
          name: 'custom-cdi-webpack',
          onRebuild: res => rebuildResults.push(res)
        }
      );
      webpackPlugin.apply(asyncWebpackCompiler);

      const invokeWatchCycle = (
        modifiedFiles?: ReadonlySet<string>,
        removedFiles?: ReadonlySet<string>
      ): Error | null | undefined => {
        let recordedError: Error | null | undefined;
        asyncWatchRun?.(
          {
            ...asyncWebpackCompiler,
            modifiedFiles,
            removedFiles
          },
          err => {
            recordedError = err;
          }
        );
        if (recordedError === undefined) {
          asyncBeforeCompile?.({}, err => {
            recordedError = err;
          });
        }
        return recordedError;
      };

      // Cycle 1: Cold watchRun compiles initial container; paired beforeCompile does NOT double-compile
      expect(invokeWatchCycle()).toBeUndefined();
      expect(rebuildResults).toHaveLength(1);
      expect(rebuildResults[0]?.written).toBe(true);

      // Cycle 2: Webpack reports only .gen.ts and .scss in modifiedFiles -> 0 CDI rebuilds!
      expect(
        invokeWatchCycle(
          new Set([genPath, path.join(ws.rootDir, 'src/theme.scss'), path.join(ws.rootDir, 'src/other.gen.ts')])
        )
      ).toBeUndefined();
      expect(rebuildResults).toHaveLength(1);

      // Cycle 3: Add a new @Singleton bean file reported in modifiedFiles -> single-file compileChangedFile rebuild!
      const auditFile = ws.writeFile(
        'src/audit-logger.ts',
        `import { Singleton } from '@sateen/cdi';

@Singleton()
export class AuditLogger {
  public record(msg: string): string {
    return msg;
  }
}
`
      );
      expect(invokeWatchCycle(new Set([auditFile]))).toBeUndefined();
      expect(rebuildResults).toHaveLength(2);
      expect(rebuildResults[1]?.diagnostics.reparsedFiles).toBe(1);
      expect(rebuildResults[1]?.written).toBe(true);

      // Cycle 4: Delete audit-logger.ts reported in removedFiles -> evicts file incrementally!
      fs.unlinkSync(auditFile);
      expect(invokeWatchCycle(undefined, new Set([auditFile]))).toBeUndefined();
      expect(rebuildResults).toHaveLength(3);
      expect(rebuildResults[2]?.diagnostics.reparsedFiles).toBe(0);
      expect(rebuildResults[2]?.written).toBe(true);

      // Cycle 5: Modify beans.json profile from 'dev' to 'prod' -> triggers full compile() and switches active bean!
      ws.writeFile('beans.json', JSON.stringify({ profiles: ['prod'] }));
      expect(invokeWatchCycle(new Set([path.join(ws.rootDir, 'beans.json'), paymentFile]))).toBeUndefined();
      expect(rebuildResults).toHaveLength(4);
      expect(fs.readFileSync(genPath, 'utf8')).toContain('LivePaymentGateway');

      // Cycle 6: Invalid CDI dependency surfaces error via Tapable callback(err) without unhandled throw
      const brokenFile = ws.writeFile(
        'src/broken-consumer.ts',
        `import { Singleton } from '@sateen/cdi';
export interface MissingPort { run(): void; }
@Singleton()
export class BrokenConsumer {
  public constructor(public readonly missing: MissingPort) {}
}
`
      );
      const surfacedErr = invokeWatchCycle(new Set([brokenFile]));
      expect(surfacedErr).toBeInstanceOf(Error);
      expect(surfacedErr?.message).toContain('MissingPort');
    });
  });

  describe('sateen watch --initial .gitignore-friendly fresh-clone workflow and mtime stability', () => {
    it('generates missing .gen.ts on fresh clones before signaling ready, emits ready on warm startups, and preserves .gen.ts mtime on non-structural edits', async () => {
      const ws = createWorkspace();
      ws.writeFile('.gitignore', 'node_modules\ndist\n**/.cdi/\n');
      const invoicePath = ws.writeFile(
        'src/invoice-service.ts',
        `import { Singleton } from '@sateen/cdi';

@Singleton()
export class InvoiceService {
  public formatTotal(cents: number): string {
    return \`$\${(cents / 100).toFixed(2)}\`;
  }
}
`
      );

      const genPath = path.join(ws.rootDir, 'src/.cdi/index.gen.ts');
      expect(fs.existsSync(genPath)).toBe(false);

      // Unknown CLI flag is rejected cleanly
      const flagErrors: string[] = [];
      expect(
        await runCli(['watch', '--unsupported-flag'], ws.rootDir, {
          info: () => undefined,
          error: msg => flagErrors.push(msg)
        })
      ).toBe(1);
      expect(flagErrors[0]).toContain("Unknown option '--unsupported-flag'");

      // 1. Fresh clone startup (`src/cdi-container.gen.ts` absent): `sateen watch --initial` generates .gen.ts and logs deterministic ready line
      let watchListener: ((eventType: string, filename: string | null) => void) | undefined;
      const watchAdapter: WatchDirectoryAdapter = (_dir, listener) => {
        watchListener = listener;
        return { close: () => undefined };
      };

      const coldInfos: string[] = [];
      const coldErrors: string[] = [];
      let coldHandle: { close(): void } | undefined;

      const coldExit = await runCli(
        ['watch', '--initial'],
        ws.rootDir,
        {
          info: msg => coldInfos.push(msg),
          error: msg => coldErrors.push(msg)
        },
        {
          watchAdapter,
          onWatchReady: handle => {
            // At the exact moment onWatchReady fires, .gen.ts MUST already exist on disk for concurrently / ng serve!
            expect(fs.existsSync(genPath)).toBe(true);
            coldHandle = handle;
          }
        }
      );

      expect(coldExit).toBe(0);
      expect(coldErrors).toEqual([]);
      expect(coldInfos.some(line => line.includes('[sateen] Ready and watching (generated:'))).toBe(true);

      // Set a deterministic past mtime on .gen.ts so any unnecessary disk write would visibly advance mtimeMs
      const fixedPastDate = new Date('2025-01-15T12:00:00.000Z');
      fs.utimesSync(genPath, fixedPastDate, fixedPastDate);
      const baselineMtimeMs = fs.statSync(genPath).mtimeMs;

      // 2. Non-structural method-body edit while watching MUST NOT touch .gen.ts mtime (prevents ng serve / nodemon loops)
      fs.writeFileSync(
        invoicePath,
        `import { Singleton } from '@sateen/cdi';

@Singleton()
export class InvoiceService {
  public formatTotal(cents: number): string {
    const dollars = (cents / 100).toFixed(2);
    return \`USD \${dollars}\`;
  }
}
`,
        'utf8'
      );
      const infoCountBeforeBodyEdit = coldInfos.length;
      watchListener?.('change', 'invoice-service.ts');
      expect(fs.statSync(genPath).mtimeMs).toBe(baselineMtimeMs);
      expect(coldInfos.length).toBe(infoCountBeforeBodyEdit);

      coldHandle?.close();

      // 3. Warm restart (`sateen watch --initial` when .gen.ts is already fresh) emits ready status WITHOUT touching .gen.ts mtime!
      const warmInfos: string[] = [];
      let warmHandle: { close(): void } | undefined;
      const warmExit = await runCli(
        ['watch', '--initial'],
        ws.rootDir,
        {
          info: msg => warmInfos.push(msg),
          error: msg => coldErrors.push(msg)
        },
        {
          watchAdapter,
          onWatchReady: handle => {
            warmHandle = handle;
          }
        }
      );
      expect(warmExit).toBe(0);
      expect(warmInfos).toHaveLength(1);
      expect(warmInfos[0]).toContain('[sateen] Ready and watching (up to date:');
      expect(fs.statSync(genPath).mtimeMs).toBe(baselineMtimeMs);

      // 4. Structural DI graph change (adding a new @Singleton collaborator) DOES update .gen.ts and advance mtime
      ws.writeFile(
        'src/tax-calculator.ts',
        `import { Singleton } from '@sateen/cdi';

@Singleton()
export class TaxCalculator {
  public rate(): number {
    return 0.08;
  }
}
`
      );
      watchListener?.('change', 'tax-calculator.ts');
      expect(fs.statSync(genPath).mtimeMs).toBeGreaterThan(baselineMtimeMs);
      expect(warmInfos.some(line => line.includes('[sateen] Updated'))).toBe(true);
      warmHandle?.close();
    });
  });
});
