/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { CdiExtension } from '@sateen/cdi/codegen';
import initSateenPlugin, { CDI_DIAGNOSTIC_CODES, createSateenLanguageServicePlugin } from '@sateen/cdi/ts-plugin';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

class LiveEditorHarness {
  private readonly buffers = new Map<string, { content: string; version: number }>();
  public readonly languageService: ts.LanguageService;
  public readonly rootDir: string;

  public constructor(workspace: TempCdiWorkspace, pluginConfig: Record<string, unknown> = {}) {
    this.rootDir = workspace.rootDir;
    const containerTypesPath = path.resolve(import.meta.dirname, '../../packages/cdi/src/index.ts');
    const testHarnessTypesPath = path.resolve(import.meta.dirname, '../../packages/test-harness/src/index.ts');

    const compilerOptions: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      skipLibCheck: true,
      baseUrl: this.rootDir,
      paths: {
        '@sateen/cdi': [containerTypesPath],
        '@sateen/test-harness': [testHarnessTypesPath]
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

  public getCdiDiagnostics(absPath: string): readonly ts.Diagnostic[] {
    return this.languageService.getSemanticDiagnostics(absPath).filter(diag => diag.source === '@sateen');
  }

  public sliceSpan(diag: ts.Diagnostic): string {
    const text = diag.file?.text ?? '';
    const start = diag.start ?? 0;
    const length = diag.length ?? 0;
    return text.slice(start, start + length);
  }
}

describe('TypeScript Language Service Plugin (@sateen/cdi/ts-plugin)', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-ts-plugin-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('live unsaved editor diagnostics for MISSING_BINDING and AMBIGUOUS_BINDING', () => {
    it('anchors MISSING_BINDING on constructor parameters and AMBIGUOUS_BINDING on @Inject members and clears on live buffer edits', () => {
      const ws = createWorkspace();
      const editor = new LiveEditorHarness(ws);

      const orderFile = editor.updateBuffer(
        'src/order-service.ts',
        `import { Singleton } from '@sateen/cdi';

export interface PaymentGateway {
  charge(amount: number): string;
}

@Singleton()
export class OrderService {
  public constructor(private readonly gateway: PaymentGateway) {}
}
`
      );

      const missingDiags = editor.getCdiDiagnostics(orderFile);
      expect(missingDiags).toHaveLength(1);
      expect(ts.flattenDiagnosticMessageText(missingDiags[0].messageText, '\n')).toContain('[MISSING_BINDING]');
      expect(missingDiags[0].category).toBe(ts.DiagnosticCategory.Error);
      expect(editor.sliceSpan(missingDiags[0])).toBe('private readonly gateway: PaymentGateway');

      // Live unsaved buffer update adds two competing implementations -> transitions to AMBIGUOUS_BINDING on member injection
      editor.updateBuffer(
        'src/gateways.ts',
        `import { Singleton } from '@sateen/cdi';
import type { PaymentGateway } from './order-service';

@Singleton()
export class StripeGateway implements PaymentGateway {
  public charge(amount: number): string {
    return \`stripe:\${amount}\`;
  }
}

@Singleton()
export class AdyenGateway implements PaymentGateway {
  public charge(amount: number): string {
    return \`adyen:\${amount}\`;
  }
}
`
      );

      editor.updateBuffer(
        'src/order-service.ts',
        `import { Inject, Singleton } from '@sateen/cdi';

export interface PaymentGateway {
  charge(amount: number): string;
}

@Singleton()
export class OrderService {
  @Inject()
  private gateway!: PaymentGateway;
}
`
      );

      const ambiguousDiags = editor.getCdiDiagnostics(orderFile);
      expect(ambiguousDiags).toHaveLength(1);
      expect(ts.flattenDiagnosticMessageText(ambiguousDiags[0].messageText, '\n')).toContain('[AMBIGUOUS_BINDING]');
      expect(editor.sliceSpan(ambiguousDiags[0])).toContain('private gateway!: PaymentGateway');

      // Live unsaved buffer update adds @Primary() -> clears all CDI diagnostics without touching disk!
      editor.updateBuffer(
        'src/gateways.ts',
        `import { Primary, Singleton } from '@sateen/cdi';
import type { PaymentGateway } from './order-service';

@Singleton()
@Primary()
export class StripeGateway implements PaymentGateway {
  public charge(amount: number): string {
    return \`stripe:\${amount}\`;
  }
}

@Singleton()
export class AdyenGateway implements PaymentGateway {
  public charge(amount: number): string {
    return \`adyen:\${amount}\`;
  }
}
`
      );

      expect(editor.getCdiDiagnostics(orderFile)).toHaveLength(0);
      // Repeated call on unchanged program hits the program cache
      expect(editor.getCdiDiagnostics(orderFile)).toHaveLength(0);
    });
  });

  describe('live unsaved editor diagnostics for CIRCULAR_DEPENDENCY, CAPTIVE_DEPENDENCY, and EAGER_DEPENDENCY_ON_LAZY_BEAN', () => {
    it('anchors cycle, captive scope, and eager-on-lazy diagnostics to exact AST nodes across files and clears when resolved', () => {
      const ws = createWorkspace();
      const editor = new LiveEditorHarness(ws);

      const alphaFile = editor.updateBuffer(
        'src/alpha.ts',
        `import { Singleton } from '@sateen/cdi';
import { BetaService } from './beta';

@Singleton()
export class AlphaService {
  public constructor(public readonly beta: BetaService) {}
}
`
      );

      const betaFile = editor.updateBuffer(
        'src/beta.ts',
        `import { Singleton } from '@sateen/cdi';
import { AlphaService } from './alpha';

@Singleton()
export class BetaService {
  public constructor(public readonly alpha: AlphaService) {}
}
`
      );

      const alphaCycleDiags = editor.getCdiDiagnostics(alphaFile);
      const betaCycleDiags = editor.getCdiDiagnostics(betaFile);
      expect(alphaCycleDiags).toHaveLength(1);
      expect(betaCycleDiags).toHaveLength(1);
      expect(ts.flattenDiagnosticMessageText(alphaCycleDiags[0].messageText, '\n')).toContain('[CIRCULAR_DEPENDENCY]');
      expect(editor.sliceSpan(alphaCycleDiags[0])).toBe('AlphaService');
      expect(editor.sliceSpan(betaCycleDiags[0])).toBe('BetaService');

      // Break cycle with Provider<AlphaService>, then introduce CAPTIVE_DEPENDENCY
      editor.updateBuffer(
        'src/beta.ts',
        `import { type Provider, Singleton } from '@sateen/cdi';
import type { AlphaService } from './alpha';

@Singleton()
export class BetaService {
  public constructor(public readonly alpha: Provider<AlphaService>) {}
}
`
      );

      const captiveFile = editor.updateBuffer(
        'src/captive.ts',
        `import { defineScope, Singleton } from '@sateen/cdi';

export const RequestScope = defineScope('request');

@RequestScope()
export class RequestUser {
  public readonly id = 'u1';
}

@Singleton()
export class GlobalAuditService {
  public constructor(public readonly currentUser: RequestUser) {}
}
`
      );

      const captiveDiags = editor.getCdiDiagnostics(captiveFile);
      expect(captiveDiags).toHaveLength(1);
      expect(ts.flattenDiagnosticMessageText(captiveDiags[0].messageText, '\n')).toContain('[CAPTIVE_DEPENDENCY]');
      expect(editor.sliceSpan(captiveDiags[0])).toBe('public readonly currentUser: RequestUser');

      // Enable ambient normal-scope proxy { proxy: true } to fix CAPTIVE_DEPENDENCY, then introduce EAGER_DEPENDENCY_ON_LAZY_BEAN
      editor.updateBuffer(
        'src/captive.ts',
        `import { defineScope, Singleton } from '@sateen/cdi';

export const RequestScope = defineScope('request', { proxy: true });

@RequestScope()
export class RequestUser {
  public readonly id = 'u1';
}

@Singleton()
export class GlobalAuditService {
  public constructor(public readonly currentUser: RequestUser) {}
}
`
      );
      expect(editor.getCdiDiagnostics(captiveFile)).toHaveLength(0);

      const lazyFile = editor.updateBuffer(
        'src/lazy-violation.ts',
        `import { Lazy, Singleton } from '@sateen/cdi';

@Singleton()
@Lazy()
export class HeavyPdfRenderer {
  public render(): string {
    return 'pdf';
  }
}

@Singleton()
export class EagerInvoiceController {
  public constructor(public readonly renderer: HeavyPdfRenderer) {}
}
`
      );

      const lazyDiags = editor.getCdiDiagnostics(lazyFile);
      expect(lazyDiags).toHaveLength(1);
      expect(ts.flattenDiagnosticMessageText(lazyDiags[0].messageText, '\n')).toContain(
        '[EAGER_DEPENDENCY_ON_LAZY_BEAN]'
      );
      expect(editor.sliceSpan(lazyDiags[0])).toBe('public readonly renderer: HeavyPdfRenderer');

      // Switch to AsyncProvider<HeavyPdfRenderer> -> clears EAGER_DEPENDENCY_ON_LAZY_BEAN
      editor.updateBuffer(
        'src/lazy-violation.ts',
        `import { type AsyncProvider, Lazy, Singleton } from '@sateen/cdi';

@Singleton()
@Lazy()
export class HeavyPdfRenderer {
  public render(): string {
    return 'pdf';
  }
}

@Singleton()
export class EagerInvoiceController {
  public constructor(public readonly renderer: AsyncProvider<HeavyPdfRenderer>) {}
}
`
      );
      expect(editor.getCdiDiagnostics(lazyFile)).toHaveLength(0);
    });
  });

  describe('TypeScript diagnostic preservation, generated/declaration file filtering, and CommonJS tsserver export', () => {
    it('preserves native TypeScript semantic diagnostics, skips .gen.ts/.d.ts/missing files, and loads CJS dist/ts-plugin.cjs', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'cdi.config.json',
        JSON.stringify({
          scan: ['src/ts-error.ts', 'src'],
          output: 'src/container.gen.ts',
          autoDiscoverPackages: false,
          discoveryMode: 'smart',
          typeResolution: 'hybrid'
        })
      );
      const editor = new LiveEditorHarness(ws, { discoveryMode: 'smart' });

      const tsErrFile = editor.updateBuffer(
        'src/ts-error.ts',
        `import { Singleton } from '@sateen/cdi';

@Singleton()
export class ValidBean {
  public readonly count: number = 'not-a-number';
}
`
      );

      const genFile = editor.updateBuffer('src/container.gen.ts', 'export const generated = 1;\n');
      const dtsFile = editor.updateBuffer(
        'src/ambient.d.ts',
        'export interface AmbientThing { readonly ok: boolean; }\n'
      );
      const tsxFile = editor.updateBuffer('src/widget.tsx', 'export const widget = 1;\n');

      const allDiags = editor.languageService.getSemanticDiagnostics(tsErrFile);
      expect(allDiags.some(d => d.source !== '@sateen')).toBe(true);
      expect(allDiags.filter(d => d.source === '@sateen')).toHaveLength(0);

      expect(editor.getCdiDiagnostics(genFile)).toHaveLength(0);
      expect(editor.getCdiDiagnostics(dtsFile)).toHaveLength(0);
      expect(editor.getCdiDiagnostics(tsxFile)).toHaveLength(0);
      expect(editor.getCdiDiagnostics(path.join(ws.rootDir, 'src/non-existent.ts'))).toHaveLength(0);

      // Unsaved buffer hybrid TypeChecker overlay resolution across two unsaved files
      editor.updateBuffer(
        'src/overlay-target.ts',
        `export class OverlayToken {
  public constructor(public readonly tag: string) {}
}
`
      );
      const overlayProducerFile = editor.updateBuffer(
        'src/overlay-producer.ts',
        `import { Produces, Singleton } from '@sateen/cdi';
import { OverlayToken } from './overlay-target';

@Singleton()
export class OverlayFactory {
  @Produces()
  public buildOverlayToken() {
    return new OverlayToken('live');
  }
}

@Singleton()
export class OverlayConsumer {
  public constructor(public readonly token: OverlayToken) {}
}
`
      );
      expect(editor.getCdiDiagnostics(overlayProducerFile)).toHaveLength(0);

      // Undeclared type reference under hybrid TypeChecker reports MISSING_BINDING without crashing symbol lookup
      const undeclaredRefFile = editor.updateBuffer(
        'src/undeclared-ref.ts',
        `import { Singleton } from '@sateen/cdi';

@Singleton()
export class BrokenTypoConsumer {
  public constructor(public readonly ghost: UndeclaredGhostType<NonNullable<string>>) {}
}
`
      );
      expect(editor.getCdiDiagnostics(undeclaredRefFile)).toHaveLength(1);
      editor.updateBuffer('src/undeclared-ref.ts', 'export const clearedTypo = true;\n');

      // Same-file 2-bean cycle produces two @sateen diagnostics on the same file
      const sameFileCycle = editor.updateBuffer(
        'src/same-file-cycle.ts',
        `import { Singleton } from '@sateen/cdi';

@Singleton()
export class LocalCycleA {
  public constructor(public readonly b: LocalCycleB) {}
}

@Singleton()
export class LocalCycleB {
  public constructor(public readonly a: LocalCycleA) {}
}
`
      );
      expect(editor.getCdiDiagnostics(sameFileCycle)).toHaveLength(2);
      editor.updateBuffer('src/same-file-cycle.ts', 'export const cleared = true;\n');

      // Virtual pkg:// SPI service missing dependency skips non-program pkg:// location cleanly
      const spiWs = createWorkspace();
      const spiEditor = new LiveEditorHarness(spiWs, {
        services: [
          {
            implementation: 'VirtualGhostService',
            from: 'virtual-ghost-pkg',
            dependencies: [{ type: 'MissingExternalPort', from: './src/missing-port' }]
          }
        ]
      });
      const missingPortFile = spiEditor.updateBuffer(
        'src/missing-port.ts',
        `export interface MissingExternalPort {
  ping(): void;
}
`
      );
      expect(spiEditor.getCdiDiagnostics(missingPortFile)).toHaveLength(0);

      // Mid-edit malformed cdi.services.json does not crash tsserver semantic diagnostics
      const midEditWs = createWorkspace();
      midEditWs.writeFile('cdi.services.json', '{');
      const midEditEditor = new LiveEditorHarness(midEditWs);
      const cleanBeanFile = midEditEditor.updateBuffer(
        'src/clean.ts',
        `import { Singleton } from '@sateen/cdi';
@Singleton()
export class CleanBean {}
`
      );
      expect(midEditEditor.getCdiDiagnostics(cleanBeanFile)).toHaveLength(0);

      // Verify named factory helper and built CJS tsserver plugin entrypoint
      const namedFactory = createSateenLanguageServicePlugin({ typescript: ts });
      expect(typeof namedFactory.create).toBe('function');

      const cjsPluginPath = path.resolve(import.meta.dirname, '../../packages/cdi/dist/ts-plugin.cjs');
      const requireFn = createRequire(import.meta.url);
      const cjsLoaded = requireFn(cjsPluginPath) as
        | ((mods: { typescript: typeof ts }) => ts.server.PluginModule)
        | { default: (mods: { typescript: typeof ts }) => ts.server.PluginModule };
      const initFn = typeof cjsLoaded === 'function' ? cjsLoaded : cjsLoaded.default;
      expect(typeof initFn({ typescript: ts }).create).toBe('function');
    });
  });

  describe('asymmetric primary-site diagnostics for UNHANDLED_THROWS and NON_SERIALIZABLE_WORKER_BEAN', () => {
    it('anchors primary squiggles only on the violating caller or boundary site while preserving relatedInformation on valid callees', () => {
      const throwsExtension: CdiExtension = {
        name: 'test-throws-validator',
        validation(context): void {
          const beans = [...context.graph.beans.values()];
          const caller = beans.find(bean => bean.className === 'CheckoutCaller');
          const callee = beans.find(bean => bean.className === 'PaymentGateway');
          if (caller !== undefined && callee !== undefined) {
            context.addDeploymentError('Unhandled @Throws(PaymentDeclinedError) call in CheckoutCaller.', {
              code: 'UNHANDLED_THROWS',
              location: caller.nameLocation,
              relatedLocations: [callee.nameLocation]
            });
          }
          const siteA = beans.find(bean => bean.className === 'UnanchoredCallerA');
          const siteB = beans.find(bean => bean.className === 'UnanchoredCalleeB');
          if (siteA !== undefined && siteB !== undefined) {
            context.addDeploymentError('Unanchored @Throws diagnostic across related sites.', {
              code: 'UNHANDLED_THROWS',
              relatedLocations: [siteA.nameLocation, siteB.nameLocation]
            });
          }
        }
      };

      const throwsWs = createWorkspace();
      const throwsEditor = new LiveEditorHarness(throwsWs, { extensions: [throwsExtension] });
      const callerFile = throwsEditor.updateBuffer(
        'src/caller.ts',
        `import { Singleton } from '@sateen/cdi';
@Singleton()
export class CheckoutCaller {}
`
      );
      const calleeFile = throwsEditor.updateBuffer(
        'src/callee.ts',
        `import { Singleton } from '@sateen/cdi';
@Singleton()
export class PaymentGateway {}
`
      );

      const callerDiags = throwsEditor.getCdiDiagnostics(callerFile);
      expect(callerDiags).toHaveLength(1);
      expect(callerDiags[0].code).toBe(CDI_DIAGNOSTIC_CODES.UNHANDLED_THROWS);
      expect(callerDiags[0].relatedInformation).toHaveLength(1);
      expect(throwsEditor.getCdiDiagnostics(calleeFile)).toHaveLength(0);

      // Clear primary-anchored beans and verify fallback when location is omitted and only relatedLocations exist
      throwsEditor.updateBuffer(
        'src/caller.ts',
        `import { Singleton } from '@sateen/cdi';
@Singleton()
export class UnanchoredCallerA {}
`
      );
      throwsEditor.updateBuffer(
        'src/callee.ts',
        `import { Singleton } from '@sateen/cdi';
@Singleton()
export class UnanchoredCalleeB {}
`
      );
      expect(throwsEditor.getCdiDiagnostics(callerFile)).toHaveLength(1);
      expect(throwsEditor.getCdiDiagnostics(calleeFile)).toHaveLength(1);

      const workerExtension: CdiExtension = {
        name: 'test-worker-boundary-validator',
        validation(context): void {
          const beans = [...context.graph.beans.values()];
          const workerBean = beans.find(bean => bean.className === 'AnalyticsWorkerBean');
          const badParam = beans.find(bean => bean.className === 'LiveSocketHandle');
          if (workerBean !== undefined && badParam !== undefined) {
            context.addDeploymentError('Non-serializable parameter on @WorkerBean boundary.', {
              code: 'NON_SERIALIZABLE_WORKER_BEAN',
              location: workerBean.nameLocation,
              relatedLocations: [badParam.nameLocation]
            });
          }
        }
      };

      const workerWs = createWorkspace();
      const workerEditor = new LiveEditorHarness(workerWs, { extensions: [workerExtension] });
      const workerFile = workerEditor.updateBuffer(
        'src/worker-bean.ts',
        `import { Singleton } from '@sateen/cdi';
@Singleton()
export class AnalyticsWorkerBean {}
`
      );
      const socketFile = workerEditor.updateBuffer(
        'src/socket-handle.ts',
        `import { Singleton } from '@sateen/cdi';
@Singleton()
export class LiveSocketHandle {}
`
      );

      const workerDiags = workerEditor.getCdiDiagnostics(workerFile);
      expect(workerDiags).toHaveLength(1);
      expect(workerDiags[0].code).toBe(CDI_DIAGNOSTIC_CODES.NON_SERIALIZABLE_WORKER_BEAN);
      expect(workerDiags[0].relatedInformation).toHaveLength(1);
      expect(workerEditor.getCdiDiagnostics(socketFile)).toHaveLength(0);
    });
  });

  describe('solution-style tsconfig isolation and subpath import boundary enforcement', () => {
    it('rejects deep @sateen/cdi/src imports with TS2307 under tsconfig.spec.json and resolves paths across solution-style references', () => {
      const exampleRoot = path.resolve(import.meta.dirname, '../../examples/commerce');
      const parseHost: ts.ParseConfigFileHost = {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: diag => {
          throw new Error(ts.flattenDiagnosticMessageText(diag.messageText, '\n'));
        }
      };

      const solutionParsed = ts.getParsedCommandLineOfConfigFile(
        path.join(exampleRoot, 'tsconfig.json'),
        {},
        parseHost
      );
      expect(solutionParsed?.errors ?? []).toHaveLength(0);
      expect(solutionParsed?.projectReferences?.length).toBe(2);

      const specParsed = ts.getParsedCommandLineOfConfigFile(
        path.join(exampleRoot, 'tsconfig.spec.json'),
        {},
        parseHost
      );
      expect(specParsed?.errors ?? []).toHaveLength(0);

      const virtualSpecFile = path.join(exampleRoot, 'tests/__subpath-boundary-check.test.ts');
      const specOptions = { ...(specParsed?.options ?? {}), noEmit: true };
      const baseHost = ts.createCompilerHost(specOptions, true);
      baseHost.fileExists = fileName => path.resolve(fileName) === virtualSpecFile || ts.sys.fileExists(fileName);
      baseHost.readFile = fileName =>
        path.resolve(fileName) === virtualSpecFile
          ? `import { Singleton } from '@sateen/cdi';\nimport { Inject } from '@sateen/cdi/src';\nexport const keepRefs = [Singleton, Inject];\n`
          : ts.sys.readFile(fileName);
      baseHost.getSourceFile = (fileName, languageVersion) => {
        if (path.resolve(fileName) === virtualSpecFile) {
          return ts.createSourceFile(
            fileName,
            `import { Singleton } from '@sateen/cdi';\nimport { Inject } from '@sateen/cdi/src';\nexport const keepRefs = [Singleton, Inject];\n`,
            languageVersion,
            true
          );
        }
        const text = ts.sys.readFile(fileName);
        return text !== undefined ? ts.createSourceFile(fileName, text, languageVersion, true) : undefined;
      };

      const prog = ts.createProgram([virtualSpecFile], specOptions, baseHost);
      const sf = prog.getSourceFile(virtualSpecFile);
      const diags = prog.getSemanticDiagnostics(sf);
      expect(
        diags.some(
          d => d.code === 2307 && ts.flattenDiagnosticMessageText(d.messageText, '\n').includes('@sateen/cdi/src')
        )
      ).toBe(true);

      // Solution-style tsconfig.json with paths defined in referenced tsconfig.app.json (and spec-only fallback)
      const solWs = createWorkspace();
      solWs.writeFile(
        'tsconfig.app.json',
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            baseUrl: '.',
            paths: {
              '@aliased/*': ['src/aliased/*']
            }
          },
          include: ['src']
        })
      );
      solWs.writeFile(
        'tsconfig.spec.json',
        JSON.stringify({
          compilerOptions: {
            noEmit: true
          },
          include: ['src', 'tests']
        })
      );
      solWs.writeFile(
        'tsconfig.json',
        JSON.stringify({
          files: [],
          references: [{ path: './tsconfig.app.json' }, { path: './tsconfig.spec.json' }]
        })
      );
      solWs.writeFile(
        'src/aliased/token-port.ts',
        `import { Singleton } from '@sateen/cdi';
export interface AliasedPort {
  ping(): string;
}
@Singleton()
export class AliasedPortImpl implements AliasedPort {
  public ping(): string {
    return 'pong';
  }
}
`
      );
      const solEditor = new LiveEditorHarness(solWs, { typeResolution: 'typechecker' });
      const consumerFile = solEditor.updateBuffer(
        'src/consumer.ts',
        `import { Singleton } from '@sateen/cdi';
import type { AliasedPort } from '@aliased/token-port';

@Singleton()
export class AliasedConsumer {
  public constructor(public readonly port: NonNullable<AliasedPort>) {}
}
`
      );
      expect(solEditor.getCdiDiagnostics(consumerFile)).toHaveLength(0);

      const specOnlyWs = createWorkspace();
      specOnlyWs.writeFile(
        'tsconfig.spec.json',
        JSON.stringify({
          compilerOptions: {
            moduleResolution: 'nodenext',
            module: 'NodeNext'
          },
          include: ['src']
        })
      );
      specOnlyWs.writeFile(
        'tsconfig.json',
        JSON.stringify({
          files: [],
          references: [{ path: './tsconfig.spec.json' }, { path: './missing-ref.json' }]
        })
      );
      const specOnlyEditor = new LiveEditorHarness(specOnlyWs);
      const cleanSpecOnly = specOnlyEditor.updateBuffer(
        'src/simple.ts',
        `import { Singleton } from '@sateen/cdi';
@Singleton()
export class SimpleNodeNextBean {}
`
      );
      expect(specOnlyEditor.getCdiDiagnostics(cleanSpecOnly)).toHaveLength(0);

      const missingRefsWs = createWorkspace();
      missingRefsWs.writeFile(
        'tsconfig.json',
        JSON.stringify({
          files: [],
          references: [{ path: './missing-only.json' }]
        })
      );
      const missingRefsEditor = new LiveEditorHarness(missingRefsWs);
      const cleanMissingRefs = missingRefsEditor.updateBuffer(
        'src/fallback.ts',
        `import { Singleton } from '@sateen/cdi';
@Singleton()
export class FallbackConfigBean {}
`
      );
      expect(missingRefsEditor.getCdiDiagnostics(cleanMissingRefs)).toHaveLength(0);
    });
  });

  describe('live unsaved TestDeployment micro-deployment diagnostics and structural interface hints', () => {
    it('flags missing implements clauses with structural method hints, validates deployment.get tokens, and clears on live buffer edits', () => {
      const ws = createWorkspace();
      const editor = new LiveEditorHarness(ws);

      const testFile = editor.updateBuffer(
        'tests/hello-world.test.ts',
        `import type { InspectOptions } from 'node:util';
import { Decorator, type Delegate, Dependent, defineContract, Inject, Priority, Singleton } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';

interface BaseGreeter extends InspectOptions {
  basePing?: () => string;
}

interface Greeter extends BaseGreeter {
  formatGreeting(recipient: string): string;
}

const GreeterContract = defineContract<Greeter>('Greeter');

@Dependent()
class SalutationProvider {
  public salutation(): string {
    return 'Hello';
  }
}

@Singleton()
class StandardGreeter {
  public constructor(private readonly salutations: SalutationProvider) {}

  public basePing(): string {
    return 'ok';
  }

  public formatGreeting(recipient: string): string {
    return \`\${this.salutations.salutation()}, \${recipient}\`;
  }
}

@Decorator()
@Priority(10)
class ExclamationGreeterDecorator implements Greeter {
  public constructor(private readonly delegate: Delegate<Greeter>) {}

  public formatGreeting(recipient: string): string {
    return \`\${this.delegate.formatGreeting(recipient)}!\`;
  }
}

@Singleton()
class WelcomeMessenger {
  @Inject()
  private readonly greeter!: Greeter;
}

export async function runBrokenDeployment(): Promise<void> {
  const deployment = await TestDeployment.create()
    .addClasses(SalutationProvider, StandardGreeter, ExclamationGreeterDecorator, WelcomeMessenger)
    .boot();
  deployment.get(GreeterContract);

  await TestDeployment.create()
    .addClasses(SalutationProvider, StandardGreeter, ExclamationGreeterDecorator, WelcomeMessenger)
    .boot();
}
`
      );

      const brokenDiags = editor.getCdiDiagnostics(testFile);
      expect(brokenDiags).toHaveLength(3);
      for (const diag of brokenDiags) {
        expect(diag.code).toBe(CDI_DIAGNOSTIC_CODES.MISSING_BINDING);
        expect(ts.flattenDiagnosticMessageText(diag.messageText, '\n')).toContain(
          "Hint: 'StandardGreeter' defines matching methods [basePing, formatGreeting] — did it forget 'implements Greeter'?"
        );
      }
      const fieldDiag = brokenDiags.find(diag => editor.sliceSpan(diag).includes('private readonly greeter!: Greeter'));
      expect(fieldDiag).toBeDefined();
      expect(fieldDiag?.relatedInformation).toHaveLength(2);
      for (const rel of fieldDiag?.relatedInformation ?? []) {
        expect(editor.sliceSpan({ file: rel.file, start: rel.start, length: rel.length } as ts.Diagnostic)).toBe(
          'WelcomeMessenger'
        );
      }
      const argDiags = brokenDiags.filter(diag => editor.sliceSpan(diag) === 'WelcomeMessenger');
      expect(argDiags).toHaveLength(2);
      for (const argDiag of argDiags) {
        expect(argDiag.relatedInformation).toHaveLength(1);
        const backRef = argDiag.relatedInformation?.[0];
        expect(
          editor.sliceSpan({ file: backRef?.file, start: backRef?.start, length: backRef?.length } as ts.Diagnostic)
        ).toContain('private readonly greeter!: Greeter');
      }

      // Validate downstream deployment.get / getAsync / getByName / getByNameAsync when archive graph builds cleanly
      editor.updateBuffer(
        'tests/hello-world.test.ts',
        `import { defineContract, Lazy, Named, Singleton } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { ExternalDraftBean } from 'unindexed-external-pkg';

interface Greeter {
  formatGreeting(recipient: string): string;
}
const GreeterContract = defineContract<Greeter>('Greeter');
const CustomAliasContract = defineContract<Greeter>('UnboundAliasedGreeter');
const VipGreeterContract = defineContract<Greeter>('Greeter', { qualifier: 'vip' });

interface MarkerPort {}
const MarkerPortContract = defineContract<MarkerPort>('MarkerPort');

interface CompetingPort {
  run(): string;
}
const CompetingPortContract = defineContract<CompetingPort>('CompetingPort');

export interface LazyReportPort {
  build(): string;
}
export const LazyReportContract = defineContract<LazyReportPort>('LazyReportPort');

export interface SyncPort {
  ok(): boolean;
}
export const SyncPortContract = defineContract<SyncPort>('SyncPort');

interface GenericPort<T> {
  read(): T;
}

@Singleton()
class StandardGreeter {
  public formatGreeting(recipient: string): string {
    return recipient;
  }
}

@Singleton()
class DefaultMarkerPort {}

@Singleton()
class CompetingAlpha implements CompetingPort {
  public run(): string {
    return 'a';
  }
}

@Singleton()
class CompetingBeta implements CompetingPort {
  public run(): string {
    return 'b';
  }
}

@Singleton()
@Lazy()
class HeavyLazyReport implements LazyReportPort {
  public build(): string {
    return 'report';
  }
}

@Singleton()
class HealthySyncPort implements SyncPort {
  public ok(): boolean {
    return true;
  }
}

@Singleton()
class AlphaGenericPort<T> implements GenericPort<T> {
  public read(): T {
    return undefined as never;
  }
}

@Singleton()
class BetaGenericPort<T> implements GenericPort<T> {
  public read(): T {
    return undefined as never;
  }
}

@Singleton()
class GenericListConsumer {
  public constructor(public readonly ports: readonly GenericPort<string>[]) {}
}

class UnregisteredHelper {}

export async function inspectLookups(): Promise<void> {
  const deployment = await TestDeployment.create()
    .addClasses(
      StandardGreeter,
      DefaultMarkerPort,
      CompetingAlpha,
      CompetingBeta,
      HeavyLazyReport,
      HealthySyncPort,
      AlphaGenericPort,
      BetaGenericPort,
      GenericListConsumer,
      ExternalDraftBean
    )
    .boot();

  deployment.get(GreeterContract);
  deployment.get(CustomAliasContract);
  deployment.get(MarkerPortContract);
  deployment.get(UnregisteredHelper);
  deployment.get(ExternalDraftBean);
  deployment.get(CompetingPortContract);
  deployment.get(LazyReportContract);
  await deployment.getAsync(LazyReportContract);
  deployment.get(SyncPortContract);
  deployment.get(HeavyLazyReport);
  await deployment.getAsync(HeavyLazyReport);
  deployment.getByName('MissingByName');
  deployment.getByName('CompetingPort');
  deployment.getByName('GenericPort<string>');
  deployment.getByName('HeavyLazyReport');
  await deployment.getByNameAsync('HeavyLazyReport');
  deployment.get(StandardGreeter, 'nonexistentQualifier');
  void VipGreeterContract;
}
`
      );

      const lookupDiags = editor.getCdiDiagnostics(testFile);
      const lookupMessages = lookupDiags.map(d => ({
        code: d.code,
        span: editor.sliceSpan(d),
        msg: ts.flattenDiagnosticMessageText(d.messageText, '\n')
      }));

      expect(
        lookupMessages.some(
          item =>
            item.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING &&
            item.span === 'GreeterContract' &&
            item.msg.includes(
              "Hint: 'StandardGreeter' defines matching methods [formatGreeting] — did it forget 'implements Greeter'?"
            )
        )
      ).toBe(true);
      expect(
        lookupMessages.some(
          item => item.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING && item.span === 'CustomAliasContract'
        )
      ).toBe(true);
      expect(
        lookupMessages.some(
          item =>
            item.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING &&
            item.span === 'MarkerPortContract' &&
            item.msg.includes(
              "Hint: 'DefaultMarkerPort' matches contract name 'MarkerPort' — did it forget 'implements MarkerPort'?"
            )
        )
      ).toBe(true);
      expect(
        lookupMessages.some(
          item => item.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING && item.span === 'UnregisteredHelper'
        )
      ).toBe(true);
      expect(
        lookupMessages.some(
          item => item.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING && item.span === 'ExternalDraftBean'
        )
      ).toBe(true);
      expect(
        lookupMessages.some(
          item => item.code === CDI_DIAGNOSTIC_CODES.AMBIGUOUS_BINDING && item.span === 'CompetingPortContract'
        )
      ).toBe(true);
      expect(
        lookupMessages.some(
          item => item.code === CDI_DIAGNOSTIC_CODES.EAGER_DEPENDENCY_ON_LAZY_BEAN && item.span === 'LazyReportContract'
        )
      ).toBe(true);
      expect(
        lookupMessages.some(
          item => item.code === CDI_DIAGNOSTIC_CODES.EAGER_DEPENDENCY_ON_LAZY_BEAN && item.span === 'HeavyLazyReport'
        )
      ).toBe(true);
      expect(
        lookupMessages.some(
          item => item.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING && item.span === "'MissingByName'"
        )
      ).toBe(true);
      expect(
        lookupMessages.some(
          item => item.code === CDI_DIAGNOSTIC_CODES.AMBIGUOUS_BINDING && item.span === "'CompetingPort'"
        )
      ).toBe(true);
      expect(
        lookupMessages.some(
          item => item.code === CDI_DIAGNOSTIC_CODES.AMBIGUOUS_BINDING && item.span === "'GenericPort<string>'"
        )
      ).toBe(true);
      expect(
        lookupMessages.some(
          item => item.code === CDI_DIAGNOSTIC_CODES.EAGER_DEPENDENCY_ON_LAZY_BEAN && item.span === "'HeavyLazyReport'"
        )
      ).toBe(true);
      expect(
        lookupMessages.some(
          item => item.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING && item.span === 'StandardGreeter'
        )
      ).toBe(true);

      // Verify no false 'implements' hint when bean already implements the interface under a different qualifier
      editor.updateBuffer(
        'tests/hello-world.test.ts',
        `import { Named, Singleton } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';

interface Greeter {
  formatGreeting(recipient: string): string;
}

@Singleton()
@Named('standard')
class StandardGreeter implements Greeter {
  public formatGreeting(recipient: string): string {
    return recipient;
  }
}

@Singleton()
class VipConsumer {
  public constructor(public readonly greeter: Named<Greeter, 'vip'>) {}
}

export async function runQualifierMismatch(): Promise<void> {
  await TestDeployment.create().addClasses(StandardGreeter, VipConsumer).boot();
}
`
      );
      const qualMismatchDiags = editor.getCdiDiagnostics(testFile);
      expect(qualMismatchDiags).toHaveLength(2);
      expect(qualMismatchDiags.map(diag => editor.sliceSpan(diag))).toEqual([
        "public readonly greeter: Named<Greeter, 'vip'>",
        'VipConsumer'
      ]);
      expect(ts.flattenDiagnosticMessageText(qualMismatchDiags[0].messageText, '\n')).not.toContain('did it forget');

      // Live buffer fix adds matching qualifier -> clears to 0 diagnostics and caches per-program test result
      editor.updateBuffer(
        'tests/hello-world.test.ts',
        `import { Alternative, defineContract, Named, Priority, Primary, Singleton } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';

interface Greeter {
  formatGreeting(recipient: string): string;
}

const VipContract = defineContract<Greeter>('Greeter', { qualifier: 'vip' });

@Singleton()
@Named('vip')
class FallbackVipGreeter implements Greeter {
  public formatGreeting(recipient: string): string {
    return recipient;
  }
}

@Singleton()
@Named('vip')
@Primary()
class VipGreeter implements Greeter {
  public formatGreeting(recipient: string): string {
    return recipient;
  }
}

@Singleton()
@Named('alt')
class DefaultAltGreeter implements Greeter {
  public formatGreeting(recipient: string): string {
    return recipient;
  }
}

@Singleton()
@Named('alt')
@Alternative()
@Priority(10)
class PriorityAltGreeter implements Greeter {
  public formatGreeting(recipient: string): string {
    return recipient;
  }
}

@Singleton()
class VipConsumer {
  public constructor(public readonly greeter: Named<Greeter, 'vip'>) {}
}

export async function runClean(): Promise<void> {
  const deployment = await TestDeployment.create()
    .addClasses(FallbackVipGreeter, VipGreeter, DefaultAltGreeter, PriorityAltGreeter, VipContract)
    .addRoots(VipConsumer)
    .boot();
  deployment.get(VipContract);
  deployment.get(VipGreeter, 'vip');
  deployment.getByName('Greeter', 'vip');
  deployment.getByName('Greeter', 'alt');

  await (TestDeployment.create()).addClasses(VipGreeter, VipConsumer).boot();
}
`
      );
      expect(editor.getCdiDiagnostics(testFile)).toHaveLength(0);
      expect(editor.getCdiDiagnostics(testFile)).toHaveLength(0);

      // Plain test file with no TestDeployment chains returns zero diagnostics immediately
      editor.updateBuffer('tests/hello-world.test.ts', 'export const plainUnitAssertion = 42;\n');
      expect(editor.getCdiDiagnostics(testFile)).toHaveLength(0);
    });

    it('isolates multiple TestDeployment deployments per test block, tracks cross-file src edits, and supports fluent builder options', () => {
      const ws = createWorkspace();
      const spiDir = path.join(ws.rootDir, 'vendor-spi');
      fs.mkdirSync(spiDir, { recursive: true });
      fs.writeFileSync(
        path.join(spiDir, 'cdi-spi.json'),
        JSON.stringify({
          schemaVersion: 1,
          packageName: 'vendor-spi-pkg',
          moduleSummary: {
            filePath: 'pkg://vendor-spi-pkg',
            imports: [],
            localDeclarations: ['SpiClock'],
            localExports: ['SpiClock'],
            localExportAliases: [],
            typeOnlyDeclarations: [],
            nonTrivialTypeAliases: [],
            interfaces: [],
            interfaceSupertypes: [],
            reExports: [],
            classes: [
              {
                name: 'SpiClock',
                filePath: 'pkg://vendor-spi-pkg',
                exported: true,
                isAbstract: false,
                typeParameters: [],
                annotated: true,
                explicitScope: 'singleton',
                customClassDecorators: [],
                primary: false,
                alternative: false,
                specializes: false,
                vetoed: false,
                lazy: false,
                decorator: false,
                assistedFactory: false,
                assistedFactoryMethods: [],
                containerRoots: [],
                classInterceptors: [],
                supertypes: [],
                hasExplicitConstructor: false,
                constructorParams: [],
                memberInjections: [],
                interceptableMethods: ['now'],
                postConstructMethods: [],
                asyncPostConstructMethods: [],
                preDestroyMethods: [],
                observerMethods: [],
                producers: [],
                disposers: [],
                methodInterceptors: []
              }
            ],
            externals: [],
            externalsInterfaces: [],
            boundInterceptorFactories: [],
            boundQualifierFactories: [],
            boundScopeFactories: [],
            proxiedScopes: [],
            scopeParents: [],
            stereotypes: [],
            contractTokens: []
          },
          qualifierFactories: []
        }),
        'utf8'
      );

      const initialSrcSource = `import { type CdiExternals, Disposes, type Named, Produces, Profile, Singleton } from '@sateen/cdi';

export interface CheckoutExternals extends CdiExternals {
  readonly merchantId: Named<string, 'merchantId'>;
  readonly disposerAuditKey: Named<string, 'disposerAuditKey'>;
}

export interface ShippingGateway {
  ship(id: string): string;
}

export interface AuditSink {
  close(): void;
}

@Singleton()
@Profile('eu')
export class EuShippingGateway implements ShippingGateway {
  public ship(id: string): string {
    return \`eu:\${id}\`;
  }

  @Produces()
  @Singleton()
  public createAuditSink(): AuditSink {
    return { close: () => undefined };
  }

  @Disposes()
  public closeAuditSink(_sink: AuditSink, _auditKey: Named<string, 'disposerAuditKey'>): void {}
}

export class LegacyPlainHelper {
  public help(): string {
    return 'ok';
  }
}

export class DefaultPlainHelper {
  public label(): string {
    return 'default';
  }
}

@Singleton()
export class OrderProcessor {
  public constructor(
    public readonly shipping: ShippingGateway,
    public readonly merchantId: Named<string, 'merchantId'>
  ) {}
}
`;
      ws.writeFile('src/order-processor.ts', initialSrcSource);
      ws.writeFile('src/barrel.ts', "export * from './order-processor';\n");

      const editor = new LiveEditorHarness(ws);
      ws.writeFile('src/late-disk-bean.ts', 'export class LateDiskBean {}\n');

      // Cross-file src bean imported into a .spec.ts file
      const srcProcessorFile = editor.updateBuffer('src/order-processor.ts', initialSrcSource);

      // Missing both EuShippingGateway profile and merchantId external in TestDeployment -> underlines OrderProcessor in .addClasses(...)!
      const specFile = editor.updateBuffer(
        'tests/order-processor.spec.ts',
        `import { TestDeployment } from '@sateen/test-harness';
import { EuShippingGateway, OrderProcessor } from '../src/barrel';

export async function missingProfileTest(): Promise<void> {
  await TestDeployment.create()
    .addClasses(OrderProcessor, EuShippingGateway)
    .boot();
}
`
      );

      const missingProfileDiags = editor.getCdiDiagnostics(specFile);
      expect(missingProfileDiags).toHaveLength(1);
      expect(missingProfileDiags[0].code).toBe(CDI_DIAGNOSTIC_CODES.MISSING_BINDING);
      expect(editor.sliceSpan(missingProfileDiags[0])).toBe('OrderProcessor');
      expect(missingProfileDiags[0].relatedInformation?.[0].file?.fileName).toBe(srcProcessorFile);

      // Activate profile 'eu' and bind 'merchantId', leaving disposer external 'disposerAuditKey' unbound -> underlines EuShippingGateway in .addClasses(...)
      editor.updateBuffer(
        'tests/order-processor.spec.ts',
        `import { TestDeployment } from '@sateen/test-harness';
import { EuShippingGateway, OrderProcessor } from '../src/barrel';

export async function missingExternalTest(): Promise<void> {
  await TestDeployment.create()
    .addClasses(OrderProcessor, EuShippingGateway)
    .withProfiles('eu')
    .bindExternal('merchantId', 'MERCH_0')
    .boot();
}
`
      );
      const missingExtDiags = editor.getCdiDiagnostics(specFile);
      expect(missingExtDiags).toHaveLength(1);
      expect(ts.flattenDiagnosticMessageText(missingExtDiags[0].messageText, '\n')).toContain(
        "Missing external value 'disposerAuditKey'"
      );
      expect(editor.sliceSpan(missingExtDiags[0])).toBe('EuShippingGateway');

      // Exercise two isolated test blocks with identically-named block-local alternatives + full fluent configuration
      editor.updateBuffer(
        'tests/order-processor.spec.ts',
        `import { type Named, Singleton } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { DefaultPlainHelper, EuShippingGateway, LegacyPlainHelper, OrderProcessor, type ShippingGateway } from '../src/barrel';

export async function firstIsolatedBlock(): Promise<void> {
  class LocalShippingOverride implements ShippingGateway {
    public ship(id: string): string {
      return \`override-1:\${id}\`;
    }
  }

  const deployment = await TestDeployment.create({
    discoveryMode: 'all',
    defaultUnannotatedScope: 'dependent',
    typeResolution: 'hybrid',
    scanDirs: ['src']
  })
    .addClasses(OrderProcessor, EuShippingGateway)
    .addAlternatives(LocalShippingOverride)
    .withProfiles('eu')
    .bindExternals({ merchantId: 'MERCH_1', disposerAuditKey: 'AUDIT_1' })
    .boot();

  deployment.get(OrderProcessor);
}

export function secondIsolatedValidationBlock(): void {
  @Singleton()
  class LocalShippingOverride implements ShippingGateway {
    public ship(id: string): string {
      return \`override-2:\${id}\`;
    }
  }

  @Singleton()
  class ProgrammaticExtConsumer {
    public constructor(
      public readonly regionCode: Named<string, 'regionCode'>,
      public readonly helper: LegacyPlainHelper,
      public readonly defaultHelper: DefaultPlainHelper
    ) {}
  }

  TestDeployment.create()
    .addClasses(OrderProcessor, LocalShippingOverride, ProgrammaticExtConsumer)
    .addSpiPackages('./vendor-spi/cdi-spi.json')
    .addServiceProviders(
      {
        implementation: 'LegacyPlainHelper',
        from: './src/order-processor',
        scope: 'singleton'
      },
      {
        implementation: 'DefaultPlainHelper',
        from: './src/order-processor'
      }
    )
    .withDiscoveryMode('smart')
    .withDefaultUnannotatedScope('singleton')
    .withTypeResolution('typechecker')
    .bindExternal('merchantId', 'MERCH_2')
    .bindExternal('disposerAuditKey', 'AUDIT_2')
    .bindExternal('regionCode', 'EU_WEST', { typeName: 'string', qualifier: 'regionCode' })
    .validate();
}
`
      );

      expect(editor.getCdiDiagnostics(specFile)).toHaveLength(0);

      // Underlines broken .addAlternatives(...) parameters, cross-file cycle participants, and falls back to .boot()/.validate() when unpassed scanned beans fail
      editor.updateBuffer(
        'src/cycle-peer.ts',
        `import { Singleton } from '@sateen/cdi';

export default class {}

export interface CycleContract {
  ping(): string;
}

@Singleton()
export class RemoteCyclePeer {
  public constructor(public readonly backRef: CycleContract) {}
}
`
      );
      ws.writeFile(
        'src/unopened-disk-broken.ts',
        `import { Singleton } from '@sateen/cdi';

export interface UnopenedPort {
  send(): void;
}

@Singleton()
export class UnopenedDiskConsumer {
  public constructor(public readonly port: UnopenedPort) {}
}
`
      );

      editor.updateBuffer(
        'tests/order-processor.spec.ts',
        `import { Singleton } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { type CycleContract, RemoteCyclePeer } from '../src/cycle-peer';
import type { ShippingGateway } from '../src/barrel';

export interface MissingAltAuditPort {
  audit(): void;
}

@Singleton()
class BrokenShippingAlternative implements ShippingGateway {
  public constructor(public readonly auditPort: MissingAltAuditPort) {}
  public ship(id: string): string {
    return id;
  }
}

@Singleton()
class LocalCycleParticipant implements CycleContract {
  public constructor(public readonly peer: RemoteCyclePeer) {}
  public ping(): string {
    return 'pong';
  }
}

@Singleton()
export class LocalServiceConsumer {
  public constructor(public readonly missingPort: MissingAltAuditPort) {}
}

export async function verifyArgumentAndFallbackAnchors(): Promise<void> {
  await TestDeployment.create()
    .addAlternatives(BrokenShippingAlternative)
    .boot();

  TestDeployment.create()
    .addClasses(LocalCycleParticipant, RemoteCyclePeer)
    .validate();

  TestDeployment.create()
    .addClasses(LocalCycleParticipant, RemoteCyclePeer)
    .validate();

  TestDeployment.create()
    .addServiceProviders({
      implementation: 'UnopenedDiskConsumer',
      from: './src/unopened-disk-broken',
      scope: 'singleton'
    })
    .validate();

  TestDeployment.create()
    .addServiceProviders({
      implementation: 'LocalServiceConsumer',
      from: './tests/order-processor.spec',
      scope: 'singleton'
    })
    .validate();
}
`
      );

      const anchorDiags = editor.getCdiDiagnostics(specFile);
      const anchorSpans = anchorDiags.map(diag => ({
        code: diag.code,
        span: editor.sliceSpan(diag),
        relatedCount: diag.relatedInformation?.length ?? 0
      }));
      expect(
        anchorSpans.filter(
          item => item.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING && item.span === 'BrokenShippingAlternative'
        )
      ).toHaveLength(1);
      expect(
        anchorSpans.filter(
          item => item.code === CDI_DIAGNOSTIC_CODES.CIRCULAR_DEPENDENCY && item.span === 'LocalCycleParticipant'
        )
      ).toHaveLength(3);
      expect(
        anchorSpans.filter(
          item => item.code === CDI_DIAGNOSTIC_CODES.CIRCULAR_DEPENDENCY && item.span === 'RemoteCyclePeer'
        )
      ).toHaveLength(2);
      expect(
        anchorSpans.filter(
          item =>
            item.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING &&
            item.span.includes("implementation: 'UnopenedDiskConsumer'")
        )
      ).toHaveLength(1);
      expect(
        anchorSpans.filter(
          item =>
            item.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING &&
            item.span === 'public readonly missingPort: MissingAltAuditPort'
        )
      ).toHaveLength(1);
    });

    it('suppresses diagnostics inside negative-test assertions, @sateen-expect-error comments, and dynamic archive chains', () => {
      const ws = createWorkspace();
      const editor = new LiveEditorHarness(ws);

      const negativeTestFile = editor.updateBuffer(
        'tests/negative-and-dynamic.test.ts',
        `import assert from 'node:assert';
import { defineContract, Lazy, Singleton } from '@sateen/cdi';
import type { CdiExtension, ServiceProviderDescriptor } from '@sateen/cdi/codegen';
import { TestDeployment, type TestDeploymentSlice } from '@sateen/test-harness';

declare function expect(actual: unknown): {
  readonly rejects: { toThrow(expected?: unknown): Promise<void> };
  toThrow(expected?: unknown): void;
};

interface MissingPort {
  call(): void;
}
const MissingPortContract = defineContract<MissingPort>('MissingPort');

@Singleton()
class BrokenBean {
  public constructor(public readonly missing: MissingPort) {}
}

@Singleton()
@Lazy()
class LazyOnlyBean {}

@Singleton()
class HealthyBean {}

export async function verifySuppression(
  dynamicClasses: readonly (typeof HealthyBean)[],
  slice: TestDeploymentSlice,
  ext: CdiExtension,
  dynamicProfiles: readonly string[],
  dynamicSpi: readonly string[],
  dynamicService: ServiceProviderDescriptor,
  dynamicOpts: Record<string, unknown>,
  dynamicExternals: Record<string, unknown>,
  dynamicKey: string
): Promise<void> {
  await expect(TestDeployment.create().addClasses(BrokenBean).boot()).rejects.toThrow();
  expect(() => TestDeployment.create().addClasses(BrokenBean).validate()).toThrow();
  await assert.rejects(async () => {
    await TestDeployment.create().addClasses(BrokenBean).boot();
  });
  assert.throws(() => {
    TestDeployment.create().addClasses(BrokenBean).validate();
  });

  // @sateen-expect-error intentional broken deployment
  await TestDeployment.create().addClasses(BrokenBean).boot();

  await TestDeployment.create().addClasses(...dynamicClasses).boot();
  await TestDeployment.create().apply(slice).boot();
  await TestDeployment.create().addClasses(HealthyBean).addExtensions(ext).boot();
  await TestDeployment.create().addClasses(HealthyBean).withProfiles(...dynamicProfiles).boot();
  await TestDeployment.create().addClasses(HealthyBean).addSpiPackages(...dynamicSpi).boot();
  await TestDeployment.create().addClasses(HealthyBean).addServiceProviders(dynamicService).boot();
  await TestDeployment.create(dynamicOpts).addClasses(HealthyBean).boot();

  const healthy = await TestDeployment.create()
    .addClasses(HealthyBean, LazyOnlyBean)
    .bindExternals(dynamicExternals)
    .bindExternal(dynamicKey, 123)
    .boot();

  expect(() => healthy.get(MissingPortContract)).toThrow();
  assert.throws(() => healthy.get(LazyOnlyBean));
  healthy.get((() => HealthyBean)());
  // @sateen-expect-error intentional missing lookup
  healthy.get(MissingPortContract);
}
`
      );

      expect(editor.getCdiDiagnostics(negativeTestFile)).toHaveLength(0);
    });

    it('reloads configuration when sateen.config.json changes on disk', () => {
      const workspace = new TempCdiWorkspace('tck-lsp-sateen-config-json-');
      workspaces.push(workspace);

      workspace.writeFile(
        'sateen.config.json',
        JSON.stringify({
          scan: ['src']
        })
      );

      const editor = new LiveEditorHarness(workspace);
      const consumerFile = editor.updateBuffer(
        'src/config-consumer.ts',
        `import { type Named, Singleton } from '@sateen/cdi';

@Singleton()
export class ConfiguredEndpointBean {
  public constructor(public readonly apiOrigin: Named<string, 'apiOrigin'>) {}
}
`
      );

      expect(editor.getCdiDiagnostics(consumerFile).map(d => d.code)).toEqual([CDI_DIAGNOSTIC_CODES.MISSING_BINDING]);

      workspace.writeFile(
        'sateen.config.json',
        JSON.stringify({
          scan: ['src'],
          externals: [{ name: 'apiOrigin', typeName: 'string', qualifier: 'apiOrigin' }]
        })
      );

      // Bump a buffer so a fresh ts.Program is evaluated alongside the updated sateen.config.json stamp
      editor.updateBuffer(
        'src/config-consumer.ts',
        `import { type Named, Singleton } from '@sateen/cdi';

@Singleton()
export class ConfiguredEndpointBean {
  public constructor(public readonly apiOrigin: Named<string, 'apiOrigin'>) {}
}
// refreshed
`
      );

      expect(editor.getCdiDiagnostics(consumerFile)).toHaveLength(0);
    });
  });

  describe('real tsserver child-process IPC integration', () => {
    it('loads @sateen/cdi/ts-plugin via Node10 tsserver resolution across solution-style tsconfig references and emits live TestDeployment and src squiggles', async () => {
      const workspace = new TempCdiWorkspace('tck-tsserver-ipc-');
      workspaces.push(workspace);

      const containerPkgDir = path.resolve(import.meta.dirname, '../../packages/cdi');
      const testHarnessPkgDir = path.resolve(import.meta.dirname, '../../packages/test-harness');
      const localRequire = createRequire(import.meta.url);
      const tsServerScriptPath = localRequire.resolve('typescript/lib/tsserver.js');

      const scopedNodeModules = path.join(workspace.rootDir, 'node_modules', '@sateen');
      fs.mkdirSync(scopedNodeModules, { recursive: true });
      fs.symlinkSync(containerPkgDir, path.join(scopedNodeModules, 'cdi'), 'dir');
      fs.symlinkSync(testHarnessPkgDir, path.join(scopedNodeModules, 'test-harness'), 'dir');

      workspace.writeFile(
        'tsconfig.base.json',
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            skipLibCheck: true,
            noEmit: true
          }
        })
      );
      workspace.writeFile(
        'tsconfig.json',
        JSON.stringify({
          files: [],
          references: [{ path: './tsconfig.app.json' }, { path: './tsconfig.spec.json' }]
        })
      );
      workspace.writeFile(
        'tsconfig.app.json',
        JSON.stringify({
          extends: './tsconfig.base.json',
          compilerOptions: {
            rootDir: 'src',
            plugins: [{ name: '@sateen/cdi/ts-plugin' }]
          },
          include: ['src'],
          exclude: ['node_modules', '**/*.test.ts', '**/*.spec.ts']
        })
      );
      workspace.writeFile(
        'tsconfig.spec.json',
        JSON.stringify({
          extends: './tsconfig.base.json',
          compilerOptions: {
            plugins: [{ name: '@sateen/cdi/ts-plugin' }]
          },
          include: ['src', 'tests'],
          exclude: ['node_modules']
        })
      );

      const brokenSrcPath = workspace.writeFile(
        'src/broken-service.ts',
        `import { Singleton } from '@sateen/cdi';

export interface OrderGateway {
  submit(orderId: string): string;
}

@Singleton()
export class OrderService {
  public constructor(private readonly gateway: OrderGateway) {}

  public place(orderId: string): string {
    return this.gateway.submit(orderId);
  }
}
`
      );

      const brokenTestDeploymentTestSource = `import { Decorator, type Delegate, Dependent, Inject, Priority, Singleton } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';

interface Greeter {
  formatGreeting(recipient: string): string;
}

@Dependent()
class SalutationProvider {
  public salutation(): string {
    return 'Hello';
  }
}

@Singleton()
class StandardGreeter {
  public constructor(private readonly salutations: SalutationProvider) {}

  public formatGreeting(recipient: string): string {
    return \`\${this.salutations.salutation()}, \${recipient}\`;
  }
}

@Decorator()
@Priority(10)
class ExclamationGreeterDecorator implements Greeter {
  public constructor(private readonly delegate: Delegate<Greeter>) {}

  public formatGreeting(recipient: string): string {
    return \`\${this.delegate.formatGreeting(recipient)}!\`;
  }
}

@Singleton()
class WelcomeMessenger {
  @Inject()
  private readonly greeter!: Greeter;

  public welcome(recipient: string): string {
    return this.greeter.formatGreeting(recipient);
  }
}

export async function runScenario(): Promise<void> {
  await TestDeployment.create()
    .addClasses(SalutationProvider, StandardGreeter, ExclamationGreeterDecorator, WelcomeMessenger)
    .boot();
}
`;
      const testDeploymentTestPath = workspace.writeFile('tests/hello-world.test.ts', brokenTestDeploymentTestSource);
      const tsServerLogPath = path.join(workspace.rootDir, 'tsserver.log');

      type TsServerDiagnostic = {
        readonly code: number;
        readonly message?: string;
        readonly text?: string;
      };
      type TsServerResponse = {
        readonly type: string;
        readonly request_seq?: number;
        readonly success?: boolean;
        readonly body?: unknown;
      };

      const child = spawn(
        process.execPath,
        [tsServerScriptPath, '--allowLocalPluginLoads', '--logVerbosity', 'normal', '--logFile', tsServerLogPath],
        {
          cwd: workspace.rootDir,
          stdio: ['pipe', 'pipe', 'pipe']
        }
      );

      const pendingResponses = new Map<number, (msg: TsServerResponse) => void>();
      let stdoutBuffer = Buffer.alloc(0);

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuffer = Buffer.concat([stdoutBuffer, chunk]);
        while (true) {
          const headerSeparator = stdoutBuffer.indexOf('\r\n\r\n');
          if (headerSeparator === -1) {
            break;
          }
          const headerText = stdoutBuffer.subarray(0, headerSeparator).toString('utf8');
          const lengthMatch = /Content-Length:\s*(\d+)/i.exec(headerText);
          if (lengthMatch === null) {
            break;
          }
          const contentLength = Number(lengthMatch[1]);
          const bodyStart = headerSeparator + 4;
          if (stdoutBuffer.length < bodyStart + contentLength) {
            break;
          }
          const jsonText = stdoutBuffer
            .subarray(bodyStart, bodyStart + contentLength)
            .toString('utf8')
            .trim();
          stdoutBuffer = stdoutBuffer.subarray(bodyStart + contentLength);
          if (jsonText.length > 0) {
            const parsed = JSON.parse(jsonText) as TsServerResponse;
            if (parsed.type === 'response' && typeof parsed.request_seq === 'number') {
              const resolver = pendingResponses.get(parsed.request_seq);
              if (resolver !== undefined) {
                pendingResponses.delete(parsed.request_seq);
                resolver(parsed);
              }
            }
          }
        }
      });

      let seq = 0;
      const sendRequest = (command: string, args: Record<string, unknown>): Promise<TsServerResponse> => {
        seq += 1;
        const currentSeq = seq;
        return new Promise<TsServerResponse>((resolve, reject) => {
          const timeoutId = setTimeout(() => {
            pendingResponses.delete(currentSeq);
            reject(new Error(`Timed out waiting for tsserver response to '${command}' (seq=${currentSeq})`));
          }, 20_000);
          pendingResponses.set(currentSeq, response => {
            clearTimeout(timeoutId);
            resolve(response);
          });
          child.stdin.write(`${JSON.stringify({ seq: currentSeq, type: 'request', command, arguments: args })}\n`);
        });
      };

      try {
        await sendRequest('open', { file: brokenSrcPath });
        const srcDiagResponse = await sendRequest('semanticDiagnosticsSync', {
          file: brokenSrcPath,
          includeLinePosition: true
        });
        expect(srcDiagResponse.success).toBe(true);
        const srcDiagnostics = srcDiagResponse.body as readonly TsServerDiagnostic[];
        expect(srcDiagnostics.some(d => d.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING)).toBe(true);

        await sendRequest('open', { file: testDeploymentTestPath });
        const testDiagResponse = await sendRequest('semanticDiagnosticsSync', {
          file: testDeploymentTestPath,
          includeLinePosition: true
        });
        expect(testDiagResponse.success).toBe(true);
        const testDiagnostics = testDiagResponse.body as readonly TsServerDiagnostic[];
        const missingGreeterDiags = testDiagnostics.filter(d => d.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING);
        expect(missingGreeterDiags).toHaveLength(2);
        expect(missingGreeterDiags[0]?.message ?? missingGreeterDiags[0]?.text).toContain(
          "did it forget 'implements Greeter'?"
        );

        const fixedTestSource = brokenTestDeploymentTestSource.replace(
          'class StandardGreeter {',
          'class StandardGreeter implements Greeter {'
        );
        await sendRequest('updateOpen', {
          openFiles: [{ file: testDeploymentTestPath, fileContent: fixedTestSource }]
        });
        const fixedDiagResponse = await sendRequest('semanticDiagnosticsSync', {
          file: testDeploymentTestPath,
          includeLinePosition: true
        });
        const fixedDiagnostics = fixedDiagResponse.body as readonly TsServerDiagnostic[];
        expect(fixedDiagnostics.filter(d => d.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING)).toHaveLength(0);

        // Also verify the real workspace 'example/' project opened from a parent IDE root directory
        const exampleDir = path.resolve(import.meta.dirname, '../../examples/commerce');
        const realHelloWorldPath = path.join(exampleDir, 'tests/hello-world.test.ts');
        const realHelloWorldDisk = fs.readFileSync(realHelloWorldPath, 'utf8');
        const unsavedBrokenHelloWorld = realHelloWorldDisk.replace(
          'class StandardGreeter implements Greeter {',
          'class StandardGreeter {'
        );

        await sendRequest('open', {
          file: realHelloWorldPath,
          fileContent: unsavedBrokenHelloWorld,
          projectRootPath: path.dirname(exampleDir)
        });
        const realExampleTestDiagResponse = await sendRequest('semanticDiagnosticsSync', {
          file: realHelloWorldPath,
          includeLinePosition: true
        });
        expect(realExampleTestDiagResponse.success).toBe(true);
        const realExampleTestDiags = realExampleTestDiagResponse.body as readonly TsServerDiagnostic[];
        const realGreeterDiags = realExampleTestDiags.filter(d => d.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING);
        expect(realGreeterDiags).toHaveLength(3);
        expect(realGreeterDiags[0]?.message ?? realGreeterDiags[0]?.text).toContain(
          "did it forget 'implements Greeter'?"
        );

        const realGatewaysPath = path.join(exampleDir, 'src/gateways-and-cache.ts');
        const realGatewaysDisk = fs.readFileSync(realGatewaysPath, 'utf8');
        const unsavedBrokenGateways = `${realGatewaysDisk}\nexport interface UnboundAuditSink { record(msg: string): void; }\n@Singleton()\nexport class BrokenGatewayProbe {\n  public constructor(public readonly sink: UnboundAuditSink) {}\n}\n`;

        await sendRequest('open', {
          file: realGatewaysPath,
          fileContent: unsavedBrokenGateways,
          projectRootPath: path.dirname(exampleDir)
        });
        const realExampleSrcDiagResponse = await sendRequest('semanticDiagnosticsSync', {
          file: realGatewaysPath,
          includeLinePosition: true
        });
        expect(realExampleSrcDiagResponse.success).toBe(true);
        const realExampleSrcDiags = realExampleSrcDiagResponse.body as readonly TsServerDiagnostic[];
        expect(realExampleSrcDiags.some(d => d.code === CDI_DIAGNOSTIC_CODES.MISSING_BINDING)).toBe(true);
      } finally {
        child.stdin.write(`${JSON.stringify({ seq: seq + 1, type: 'request', command: 'exit' })}\n`);
        child.kill();
      }
    }, 30_000);
  });
});
