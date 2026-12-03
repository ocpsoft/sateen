/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import esbuild from 'esbuild';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';

type PackedTarballRecord = {
  readonly packageName: string;
  readonly tarballPath: string;
  readonly extractedDir: string;
  readonly manifestText: string;
  readonly manifestJson: Record<string, unknown>;
};

describe('Tarball Packaging, Subpath Exports Isolation, and Installed Manifest Auto-Discovery', () => {
  const tempRoots: string[] = [];

  const createTempRoot = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  };

  afterEach(() => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  const resolveExecutableInPath = (binaryName: string): string => {
    const pathEntries = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
    for (const dir of pathEntries) {
      const candidate = path.join(dir, binaryName);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // Skip inaccessible or missing PATH entries (such as sandboxed user-home shims)
      }
    }
    return binaryName;
  };

  const pnpmBin = resolveExecutableInPath('pnpm');
  const tarBin = resolveExecutableInPath('tar');

  const packAndExtractPackage = (
    sourcePkgDir: string,
    packDestDir: string,
    consumerNodeModulesDir: string,
    packageName: string
  ): PackedTarballRecord => {
    const beforeFiles = new Set(fs.readdirSync(packDestDir));
    execFileSync(pnpmBin, ['pack', '--pack-destination', packDestDir], {
      cwd: sourcePkgDir,
      stdio: 'pipe'
    });
    const createdTarball = fs.readdirSync(packDestDir).find(entry => entry.endsWith('.tgz') && !beforeFiles.has(entry));
    expect(createdTarball).toBeDefined();

    const tarballPath = path.join(packDestDir, createdTarball as string);
    expect(fs.statSync(tarballPath).size).toBeGreaterThan(0);

    const extractedDir = path.join(consumerNodeModulesDir, ...packageName.split('/'));
    fs.mkdirSync(extractedDir, { recursive: true });
    execFileSync(tarBin, ['-xzf', tarballPath, '-C', extractedDir, '--strip-components=1'], {
      stdio: 'pipe'
    });

    const manifestPath = path.join(extractedDir, 'package.json');
    const manifestText = fs.readFileSync(manifestPath, 'utf8');
    const manifestJson = JSON.parse(manifestText) as Record<string, unknown>;

    return {
      packageName,
      tarballPath,
      extractedDir,
      manifestText,
      manifestJson
    };
  };

  it('packs clean tarballs free of workspace:* specifiers, enforces exports across ESM/CJS/esbuild/tsc, and auto-discovers cdi-spi.json and beans.json', async () => {
    const workspacePackagesRoot = path.resolve(import.meta.dirname, '../..');
    const scratchRoot = createTempRoot('tck-tarball-smoke-');
    const packDestDir = path.join(scratchRoot, 'tarballs');
    const consumerDir = path.join(scratchRoot, 'consumer-app');
    const consumerNodeModules = path.join(consumerDir, 'node_modules');
    fs.mkdirSync(packDestDir, { recursive: true });
    fs.mkdirSync(consumerNodeModules, { recursive: true });

    // Symlink external third-party peer/toolchain packages ('typescript', '@angular/core', 'rxjs') into consumer node_modules
    const localRequire = createRequire(import.meta.url);
    const tsPackageDir = path.dirname(path.dirname(localRequire.resolve('typescript')));
    fs.symlinkSync(tsPackageDir, path.join(consumerNodeModules, 'typescript'), 'dir');

    const angularRequire = createRequire(path.join(workspacePackagesRoot, 'plugins/angular/package.json'));
    const realNgCoreDir = path.dirname(angularRequire.resolve('@angular/core/package.json'));
    fs.mkdirSync(path.join(consumerNodeModules, '@angular'), { recursive: true });
    fs.symlinkSync(realNgCoreDir, path.join(consumerNodeModules, '@angular', 'core'), 'dir');

    const workerRequire = createRequire(path.join(workspacePackagesRoot, 'plugins/worker/package.json'));
    const realRxjsDir = path.dirname(workerRequire.resolve('rxjs/package.json'));
    fs.symlinkSync(realRxjsDir, path.join(consumerNodeModules, 'rxjs'), 'dir');

    // 1. Pack @sateen/cdi, @sateen/lsp, @sateen/test-harness, @sateen/plugin-angular, @sateen/plugin-worker, and @sateen/plugin-resilience
    const targets: readonly { readonly dir: string; readonly name: string }[] = [
      { dir: path.join(workspacePackagesRoot, 'packages/cdi'), name: '@sateen/cdi' },
      { dir: path.join(workspacePackagesRoot, 'packages/lsp'), name: '@sateen/lsp' },
      { dir: path.join(workspacePackagesRoot, 'packages/test-harness'), name: '@sateen/test-harness' },
      { dir: path.join(workspacePackagesRoot, 'plugins/angular'), name: '@sateen/plugin-angular' },
      { dir: path.join(workspacePackagesRoot, 'plugins/worker'), name: '@sateen/plugin-worker' },
      { dir: path.join(workspacePackagesRoot, 'plugins/resilience'), name: '@sateen/plugin-resilience' }
    ];

    const packedRecords = targets.map(target =>
      packAndExtractPackage(target.dir, packDestDir, consumerNodeModules, target.name)
    );

    for (const record of packedRecords) {
      expect(record.manifestText).not.toContain('workspace:');
      expect(fs.existsSync(path.join(record.extractedDir, 'dist/index.js'))).toBe(true);
      expect(fs.existsSync(path.join(record.extractedDir, 'dist/index.cjs'))).toBe(true);
      expect(fs.existsSync(path.join(record.extractedDir, 'dist/index.d.ts'))).toBe(true);
    }

    const packedContainer = packedRecords.find(r => r.packageName === '@sateen/cdi') as PackedTarballRecord;
    expect(fs.existsSync(path.join(packedContainer.extractedDir, 'ts-plugin/package.json'))).toBe(true);
    expect(fs.existsSync(path.join(packedContainer.extractedDir, 'ts-plugin/index.js'))).toBe(true);

    const packedLsp = packedRecords.find(r => r.packageName === '@sateen/lsp') as PackedTarballRecord;
    expect(fs.existsSync(path.join(packedLsp.extractedDir, 'bin/sateen-lsp.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(packedLsp.extractedDir, 'dist/server.js'))).toBe(true);
    expect(fs.existsSync(path.join(packedLsp.extractedDir, 'dist/server.cjs'))).toBe(true);
    expect(fs.existsSync(path.join(packedLsp.extractedDir, 'dist/server.d.ts'))).toBe(true);
    expect(fs.existsSync(path.join(packedLsp.extractedDir, 'dist/cli.js'))).toBe(true);
    expect(fs.existsSync(path.join(packedLsp.extractedDir, 'dist/cli.cjs'))).toBe(true);
    expect(fs.existsSync(path.join(packedLsp.extractedDir, 'dist/cli.d.ts'))).toBe(true);

    const packedAngular = packedRecords.find(r => r.packageName === '@sateen/plugin-angular') as PackedTarballRecord;
    expect(fs.existsSync(path.join(packedAngular.extractedDir, 'builders.json'))).toBe(true);
    expect(fs.existsSync(path.join(packedAngular.extractedDir, 'dist/cdi-spi.json'))).toBe(true);
    expect(fs.existsSync(path.join(packedAngular.extractedDir, 'dist/builders.cjs'))).toBe(true);
    expect(fs.existsSync(path.join(packedAngular.extractedDir, 'dist/jest.cjs'))).toBe(true);
    expect(fs.existsSync(path.join(packedAngular.extractedDir, 'dist/vite.js'))).toBe(true);

    const packedWorker = packedRecords.find(r => r.packageName === '@sateen/plugin-worker') as PackedTarballRecord;
    expect(fs.existsSync(path.join(packedWorker.extractedDir, 'dist/cdi-spi.json'))).toBe(true);

    // Also pack a simulated external library shipping beans.json to verify packed beans.json auto-discovery
    const externalBeanLibSrc = path.join(scratchRoot, 'billing-beans-src');
    fs.mkdirSync(path.join(externalBeanLibSrc, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(externalBeanLibSrc, 'package.json'),
      JSON.stringify({
        name: '@acme/billing-beans',
        version: '1.0.0',
        type: 'module',
        exports: {
          '.': {
            types: './src/index.ts',
            default: './src/index.js'
          }
        },
        files: ['beans.json', 'src']
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(externalBeanLibSrc, 'beans.json'), JSON.stringify({ scan: ['src'] }), 'utf8');
    fs.writeFileSync(
      path.join(externalBeanLibSrc, 'src/index.ts'),
      `import { Singleton } from '@sateen/cdi';

@Singleton()
export class InvoiceTaxCalculator {
  public computeCents(subtotalCents: number): number {
    return Math.round(subtotalCents * 0.07);
  }
}
`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(externalBeanLibSrc, 'src/index.js'),
      `export class InvoiceTaxCalculator {
  computeCents(subtotalCents) {
    return Math.round(subtotalCents * 0.07);
  }
}
`,
      'utf8'
    );
    packAndExtractPackage(externalBeanLibSrc, packDestDir, consumerNodeModules, '@acme/billing-beans');

    // Write consumer package.json referencing the unpacked tarballs
    fs.writeFileSync(
      path.join(consumerDir, 'package.json'),
      JSON.stringify({
        name: 'tarball-consumer-app',
        version: '0.0.1',
        private: true,
        type: 'module',
        dependencies: {
          '@acme/billing-beans': '1.0.0',
          '@angular/core': '20.0.0',
          '@sateen/cdi': '0.1.0',
          '@sateen/plugin-angular': '0.1.0',
          '@sateen/plugin-resilience': '0.1.0',
          '@sateen/plugin-worker': '0.1.0'
        },
        devDependencies: {
          '@sateen/lsp': '0.1.0',
          '@sateen/test-harness': '0.1.0'
        }
      }),
      'utf8'
    );

    const lspBinVersionOutput = execFileSync(
      process.execPath,
      [path.join(packedLsp.extractedDir, 'bin/sateen-lsp.mjs'), '--version'],
      { cwd: consumerDir, encoding: 'utf8' }
    );
    expect(lspBinVersionOutput.trim()).toBe('0.1.0');

    // 2. Verify Node ESM import resolution + runtime rejection of private '/src' subpaths
    const esmProbeOutput = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import * as container from '@sateen/cdi';
import * as bundler from '@sateen/cdi/bundler';
import * as cli from '@sateen/cdi/cli';
import * as codegen from '@sateen/cdi/codegen';
import * as builder from '@sateen/cdi/builder';
import * as tsPlugin from '@sateen/cdi/ts-plugin';
import * as lsp from '@sateen/lsp';
import * as lspServer from '@sateen/lsp/server';
import * as lspCli from '@sateen/lsp/cli';
import * as harness from '@sateen/test-harness';
import * as ngPlugin from '@sateen/plugin-angular';
import * as ngVite from '@sateen/plugin-angular/vite';
import * as ngJest from '@sateen/plugin-angular/jest';
import * as workerPlugin from '@sateen/plugin-worker';
import * as workerTesting from '@sateen/plugin-worker/testing';

let blockedPrivateSrc = false;
try {
  await import('@sateen/cdi/src');
} catch (err) {
  blockedPrivateSrc = err.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED';
}
let blockedLspPrivateSrc = false;
try {
  await import('@sateen/lsp/src');
} catch (err) {
  blockedLspPrivateSrc = err.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED';
}
console.log(JSON.stringify({
  singletonFn: typeof container.Singleton === 'function',
  webpackFn: typeof bundler.sateenWebpackPlugin === 'function',
  cliFn: typeof cli.runCli === 'function',
  genFn: typeof codegen.generateContainer === 'function',
  builderFn: typeof builder.CdiBuilder === 'function',
  pluginFn: typeof tsPlugin.createSateenLanguageServicePlugin === 'function',
  lspFn: typeof lsp.createCdiLspServer === 'function',
  lspServerFn: typeof lspServer.CdiLspServer === 'function',
  lspCliFn: typeof lspCli.runLspCli === 'function',
  testDeployment: typeof harness.TestDeployment?.create === 'function',
  ngBridge: typeof ngPlugin.provideCdiScope === 'function',
  ngViteFn: typeof ngVite.sateenAngularVitePlugin === 'function',
  ngJestFn: typeof ngJest.withCdiJestConfig === 'function',
  workerUrlFn: typeof workerPlugin.resolveWorkerScriptUrl === 'function',
  loopbackFn: typeof workerTesting.createWorkerLoopbackBridge === 'function',
  blockedPrivateSrc,
  blockedLspPrivateSrc
}));`
      ],
      { cwd: consumerDir, encoding: 'utf8' }
    );
    expect(JSON.parse(esmProbeOutput.trim())).toEqual({
      singletonFn: true,
      webpackFn: true,
      cliFn: true,
      genFn: true,
      builderFn: true,
      pluginFn: true,
      lspFn: true,
      lspServerFn: true,
      lspCliFn: true,
      testDeployment: true,
      ngBridge: true,
      ngViteFn: true,
      ngJestFn: true,
      workerUrlFn: true,
      loopbackFn: true,
      blockedPrivateSrc: true,
      blockedLspPrivateSrc: true
    });

    // 3. Verify Node CJS require() resolution + runtime rejection of private '/src' subpaths
    const cjsProbeOutput = execFileSync(
      process.execPath,
      [
        '-e',
        `const container = require('@sateen/cdi');
const bundler = require('@sateen/cdi/bundler');
const tsPlugin = require('@sateen/cdi/ts-plugin');
const tsPluginNode10 = require('./node_modules/@sateen/cdi/ts-plugin');
const lsp = require('@sateen/lsp');
const lspServer = require('@sateen/lsp/server');
const lspCli = require('@sateen/lsp/cli');
const harness = require('@sateen/test-harness');
const ngJest = require('@sateen/plugin-angular/jest');
const ngBuilders = require('@sateen/plugin-angular/builders');
const workerPlugin = require('@sateen/plugin-worker');

let blockedPrivateSrc = false;
try {
  require('@sateen/cdi/src');
} catch (err) {
  blockedPrivateSrc = err.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED';
}
console.log(JSON.stringify({
  singletonFn: typeof container.Singleton === 'function',
  webpackFn: typeof bundler.sateenWebpackPlugin === 'function',
  tsPluginDirectFn: typeof tsPlugin === 'function',
  tsPluginNode10Fn: typeof tsPluginNode10 === 'function',
  tsPluginCodes: tsPluginNode10?.CDI_DIAGNOSTIC_CODES?.MISSING_BINDING === 96501,
  lspFn: typeof lsp.createCdiLspServer === 'function',
  lspServerFn: typeof lspServer.CdiLspServer === 'function',
  lspCliFn: typeof lspCli.runLspCli === 'function',
  testDeployment: typeof harness.TestDeployment?.create === 'function',
  ngJestFactory: typeof ngJest.factory === 'function',
  ngBuildersApp: typeof ngBuilders.runCdiApplicationBuilder === 'function',
  workerUrlFn: typeof workerPlugin.resolveWorkerScriptUrl === 'function',
  blockedPrivateSrc
}));`
      ],
      { cwd: consumerDir, encoding: 'utf8' }
    );
    expect(JSON.parse(cjsProbeOutput.trim())).toEqual({
      singletonFn: true,
      webpackFn: true,
      tsPluginDirectFn: true,
      tsPluginNode10Fn: true,
      tsPluginCodes: true,
      lspFn: true,
      lspServerFn: true,
      lspCliFn: true,
      testDeployment: true,
      ngJestFactory: true,
      ngBuildersApp: true,
      workerUrlFn: true,
      blockedPrivateSrc: true
    });

    // 4. Verify esbuild bundling against unpacked tarballs
    fs.mkdirSync(path.join(consumerDir, 'src'), { recursive: true });
    const bundleEntry = path.join(consumerDir, 'src/bundle-entry.ts');
    fs.writeFileSync(
      bundleEntry,
      `import { Singleton } from '@sateen/cdi';
import { resolveWorkerScriptUrl } from '@sateen/plugin-worker';

@Singleton()
export class BundledOrderService {
  public workerUrl(): string {
    return resolveWorkerScriptUrl('./order.worker.js', 'https://localhost/assets/main.js').href;
  }
}
`,
      'utf8'
    );
    const bundled = await esbuild.build({
      entryPoints: [bundleEntry],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      absWorkingDir: consumerDir
    });
    expect(bundled.outputFiles).toHaveLength(1);
    expect(bundled.outputFiles[0]?.text).toContain('BundledOrderService');

    // 5. Verify TypeScript moduleResolution: "bundler" AND "nodenext" (accepting public subpaths, rejecting '/src')
    const validTsFile = path.join(consumerDir, 'src/valid-imports.ts');
    fs.writeFileSync(
      validTsFile,
      `import { Singleton } from '@sateen/cdi';
import { sateenWebpackPlugin } from '@sateen/cdi/bundler';
import { CDI_CODE_FIX_NAMES } from '@sateen/cdi/ts-plugin';
import { createCdiLspServer } from '@sateen/lsp';
import { CdiLspServer } from '@sateen/lsp/server';
import { runLspCli } from '@sateen/lsp/cli';
import { TestDeployment } from '@sateen/test-harness';
import { withCdiJestConfig } from '@sateen/plugin-angular/jest';
import { sateenAngularVitePlugin } from '@sateen/plugin-angular/vite';
import { resolveWorkerScriptUrl } from '@sateen/plugin-worker';

export const verifiedExports = [
  Singleton,
  sateenWebpackPlugin,
  CDI_CODE_FIX_NAMES,
  createCdiLspServer,
  CdiLspServer,
  runLspCli,
  TestDeployment,
  withCdiJestConfig,
  sateenAngularVitePlugin,
  resolveWorkerScriptUrl
];
`,
      'utf8'
    );

    const invalidSrcImportFile = path.join(consumerDir, 'src/invalid-src-import.ts');
    fs.writeFileSync(
      invalidSrcImportFile,
      `import { Singleton } from '@sateen/cdi/src';
export const illegalRef = Singleton;
`,
      'utf8'
    );

    const compileWithResolution = (
      entryFile: string,
      moduleKind: ts.ModuleKind,
      moduleResolution: ts.ModuleResolutionKind
    ): readonly ts.Diagnostic[] => {
      const options: ts.CompilerOptions = {
        target: ts.ScriptTarget.ES2022,
        module: moduleKind,
        moduleResolution,
        strict: true,
        skipLibCheck: true,
        noEmit: true
      };
      const host = ts.createCompilerHost(options, true);
      host.getCurrentDirectory = () => consumerDir;
      const program = ts.createProgram([entryFile], options, host);
      return ts.getPreEmitDiagnostics(program, program.getSourceFile(entryFile));
    };

    expect(compileWithResolution(validTsFile, ts.ModuleKind.ESNext, ts.ModuleResolutionKind.Bundler)).toEqual([]);
    expect(compileWithResolution(validTsFile, ts.ModuleKind.NodeNext, ts.ModuleResolutionKind.NodeNext)).toEqual([]);

    const bundlerPrivateDiags = compileWithResolution(
      invalidSrcImportFile,
      ts.ModuleKind.ESNext,
      ts.ModuleResolutionKind.Bundler
    );
    const nodeNextPrivateDiags = compileWithResolution(
      invalidSrcImportFile,
      ts.ModuleKind.NodeNext,
      ts.ModuleResolutionKind.NodeNext
    );
    expect(bundlerPrivateDiags.some(d => d.code === 2307)).toBe(true);
    expect(nodeNextPrivateDiags.some(d => d.code === 2307)).toBe(true);
    fs.unlinkSync(invalidSrcImportFile);
    fs.unlinkSync(validTsFile);
    fs.unlinkSync(bundleEntry);

    // 6. Verify cdi-spi.json, cdiExtension, and beans.json auto-discovery from unpacked node_modules via generateContainer
    fs.writeFileSync(
      path.join(consumerDir, 'src/order-pricing.ts'),
      `import { InvoiceTaxCalculator } from '@acme/billing-beans';
import { Singleton } from '@sateen/cdi';
import { Retry } from '@sateen/plugin-resilience';

@Singleton()
export class OrderPricingService {
  public constructor(private readonly taxCalculator: InvoiceTaxCalculator) {}

  @Retry({ maxAttempts: 2 })
  public totalWithTax(subtotalCents: number): number {
    return subtotalCents + this.taxCalculator.computeCents(subtotalCents);
  }
}
`,
      'utf8'
    );

    const autoDiscoveryOutput = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { generateContainer } from '@sateen/cdi/codegen';
const result = generateContainer({ rootDir: process.cwd() });
console.log(JSON.stringify({ outputPath: result.outputPath, beanCount: result.beanCount }));`
      ],
      { cwd: consumerDir, encoding: 'utf8' }
    );
    const genSummary = JSON.parse(autoDiscoveryOutput.trim()) as {
      readonly outputPath: string;
      readonly beanCount: number;
    };
    expect(genSummary.beanCount).toBeGreaterThanOrEqual(3);

    const collectGeneratedText = (targetPath: string): string => {
      if (fs.statSync(targetPath).isFile()) {
        return fs.readFileSync(targetPath, 'utf8');
      }
      const chunks: string[] = [];
      for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
        const childPath = path.join(targetPath, entry.name);
        chunks.push(entry.isDirectory() ? collectGeneratedText(childPath) : fs.readFileSync(childPath, 'utf8'));
      }
      return chunks.join('\n');
    };

    const cdiOutDir = path.join(consumerDir, 'src/.cdi');
    const generatedContainerText = fs.existsSync(cdiOutDir)
      ? collectGeneratedText(cdiOutDir)
      : fs.readFileSync(path.join(consumerDir, 'src/cdi-container.gen.ts'), 'utf8');
    expect(generatedContainerText).toContain('OrderPricingService');
    expect(generatedContainerText).toContain('InvoiceTaxCalculator');
    expect(generatedContainerText).toContain('@acme/billing-beans');
    expect(generatedContainerText).toContain('@sateen/plugin-resilience');
    expect(
      fs.existsSync(path.join(cdiOutDir, 'angular.ng.gen.ts')) ||
        fs.existsSync(path.join(consumerDir, 'src/cdi-container.ng.gen.ts'))
    ).toBe(true);
  }, 60_000);
});
