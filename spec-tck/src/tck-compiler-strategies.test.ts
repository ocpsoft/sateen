/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as nodeModule from 'node:module';
import path from 'node:path';
import { CdiDeploymentError } from '@sateen/cdi';
import {
  type CdiIdeFileEntry,
  type CdiIdeWorkspaceSnapshot,
  JsoncTsConfigResolver,
  loadProjectConfig,
  resolveEffectiveTsConfigPath,
  resolveJsTypeScriptApi,
  SpiManifestCompiler,
  TsAstSourceParser,
  TsModuleConfigTranspiler,
  TypeCheckerFallbackResolver,
  WorkspaceFileScanner,
  WorkspaceModuleResolver
} from '@sateen/cdi/codegen';
import {
  AngularConsumerAnalyzer,
  CDI_CODE_FIX_NAMES,
  CDI_DIAGNOSTIC_CODES,
  CdiIdeDiagnosticsSession,
  createSateenLanguageServicePlugin,
  TestDeploymentCallSiteAnalyzer
} from '@sateen/cdi/ts-plugin';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

class InMemoryIdeSnapshot implements CdiIdeWorkspaceSnapshot {
  private versionCounter = 1;
  private readonly files = new Map<string, CdiIdeFileEntry>();

  public get versionKey(): string {
    return `snap-${this.versionCounter}`;
  }

  public setOpenFile(canonicalPath: string, sourceText: string, isDeclarationFile?: boolean): void {
    this.versionCounter += 1;
    this.files.set(canonicalPath, {
      canonicalPath,
      sourceText,
      ...(isDeclarationFile !== undefined ? { isDeclarationFile } : {})
    });
  }

  public closeFile(canonicalPath: string): void {
    this.versionCounter += 1;
    this.files.delete(canonicalPath);
  }

  public getFile(filePath: string): CdiIdeFileEntry | undefined {
    return this.files.get(path.resolve(filePath));
  }

  public listOpenFiles(): readonly CdiIdeFileEntry[] {
    return [...this.files.values()];
  }
}

describe('TypeScript Compiler Strategy Layer and Protocol-Neutral IDE Diagnostics Session', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-compiler-strategy-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('resolveJsTypeScriptApi runtime discovery and companion fallback', () => {
    it('accepts injected tsModule, falls back from non-programmatic typescript 7.0 stubs to @typescript/typescript6, and throws CONFIGURATION_ERROR when neither provides createSourceFile', () => {
      const defaultResolved = resolveJsTypeScriptApi();
      expect(typeof defaultResolved.createSourceFile).toBe('function');
      expect(resolveJsTypeScriptApi()).toBe(defaultResolved);

      expect(resolveJsTypeScriptApi(ts)).toBe(ts);

      const fallbackCalls: string[] = [];
      const fallbackApi = resolveJsTypeScriptApi({ version: '7.0.0' } as unknown as typeof ts, {
        moduleRequire: id => {
          fallbackCalls.push(id);
          if (id === 'typescript') {
            return { version: '7.0.0-native-preview' };
          }
          if (id === '@typescript/typescript6') {
            return ts;
          }
          throw new Error(`Unexpected module id: ${id}`);
        }
      });
      expect(fallbackApi).toBe(ts);
      expect(fallbackCalls).toEqual(['typescript', '@typescript/typescript6']);

      expect(() =>
        resolveJsTypeScriptApi(undefined, {
          moduleRequire: id => {
            if (id === 'typescript') {
              throw new Error('Cannot find module typescript');
            }
            return null;
          }
        })
      ).toThrowError(CdiDeploymentError);

      try {
        resolveJsTypeScriptApi(undefined, {
          moduleRequire: () => 'non-object-export'
        });
        expect.unreachable('Expected resolveJsTypeScriptApi to throw CdiDeploymentError');
      } catch (err) {
        expect(err).toBeInstanceOf(CdiDeploymentError);
        expect((err as CdiDeploymentError).code).toBe('CONFIGURATION_ERROR');
        expect((err as CdiDeploymentError).message).toContain('@typescript/typescript6');
      }
    });
  });

  describe('JsoncTsConfigResolver comments, extends, references, and rootDir-aware default output directory', () => {
    it('parses JSONC comments, globs, URLs, trailing commas, TS 5+ array extends, package extends, and configDir variables', () => {
      const ws = createWorkspace();
      const resolver = new JsoncTsConfigResolver();

      // Missing tsconfig returns safe defaults
      const missingMeta = resolver.resolveProjectConfig(ws.rootDir);
      expect(missingMeta.effectiveConfigPath).toBeUndefined();
      expect(missingMeta.paths).toEqual({});
      expect(missingMeta.baseUrlDir).toBe(ws.rootDir);
      expect(missingMeta.prefersJsExtension).toBe(false);
      expect(missingMeta.configuredRootDir).toBeUndefined();

      // Malformed and non-object JSONC files return safe defaults without throwing
      ws.writeFile('tsconfig.malformed.json', '{ / "compilerOptions": ');
      expect(resolver.resolveProjectConfig(ws.rootDir, { tsconfigPath: 'tsconfig.malformed.json' }).paths).toEqual({});

      ws.writeFile('tsconfig.array.json', '["not-an-object"]');
      expect(resolver.resolveProjectConfig(ws.rootDir, { tsconfigPath: 'tsconfig.array.json' }).paths).toEqual({});

      // Package extends inside node_modules (@acme/tsconfig-pkg, @acme/tsconfig-custom, @acme/tsconfig-sub)
      ws.writeFile(
        'node_modules/@acme/tsconfig-pkg/package.json',
        JSON.stringify({
          name: '@acme/tsconfig-pkg'
        })
      );
      ws.writeFile(
        'node_modules/@acme/tsconfig-pkg/tsconfig.json',
        `{
          // Line comment with URL https://json.schemastore.org/tsconfig
          "$schema": "https://json.schemastore.org/tsconfig",
          "compilerOptions": {
            "moduleResolution": "Node16",
            "paths": {
              "@pkg/*": ["\${configDir}/src/pkg/*"],
              "@ignored": "not-an-array"
            }, // trailing comma before comment
          },
          "include": ["src/**/*.ts", "src/**/escaped-\\"quote\\".ts",], /* unclosed trailing block comment`
      );

      ws.writeFile(
        'node_modules/@acme/tsconfig-custom/package.json',
        JSON.stringify({
          name: '@acme/tsconfig-custom',
          tsconfig: './shared-base.json'
        })
      );
      const configDirToken = ['$', '{configDir}'].join('');
      ws.writeFile(
        'node_modules/@acme/tsconfig-custom/shared-base.json',
        JSON.stringify({
          compilerOptions: {
            rootDir: `${configDirToken}/src`
          }
        })
      );
      ws.writeFile(
        'node_modules/@acme/tsconfig-custom/sub-profile.json',
        JSON.stringify({
          compilerOptions: {
            moduleResolution: 'NodeNext'
          }
        })
      );

      ws.writeFile(
        'configs/tsconfig.json',
        JSON.stringify({
          extends: './cycle-a',
          compilerOptions: {
            baseUrl: configDirToken
          }
        })
      );
      ws.writeFile(
        'configs/cycle-a.json',
        JSON.stringify({
          extends: './tsconfig.json'
        })
      );

      ws.writeFile(
        'tsconfig.json',
        `{
          /* Block comment containing // and /* markers */
          "extends": [
            "@acme/tsconfig-pkg",
            "@acme/tsconfig-custom",
            "@acme/tsconfig-custom/sub-profile",
            "@acme/missing-tsconfig-pkg",
            "./configs",
            "./missing-local-base"
          ],
          "compilerOptions": {
            "paths": {
              "@orders/*": ["src/orders/*"],
            },
          },
        }`
      );

      const resolved = resolver.resolveProjectConfig(ws.rootDir);
      expect(resolved.effectiveConfigPath).toBe(path.join(ws.rootDir, 'tsconfig.json'));
      expect(resolved.prefersJsExtension).toBe(true);
      expect(resolved.baseUrlDir).toBe(ws.rootDir);
      expect(resolved.configuredRootDir).toBe(path.join(ws.rootDir, 'src'));
      expect(resolved.paths).toEqual({
        '@orders/*': ['src/orders/*']
      });

      // Verify parent paths without baseUrl resolve relative to the parent config directory
      const subAppWs = createWorkspace();
      subAppWs.writeFile(
        'tsconfig.base.json',
        JSON.stringify({
          compilerOptions: {
            moduleResolution: 'Bundler',
            paths: {
              '@shared/*': ['packages/shared/src/*']
            }
          }
        })
      );
      subAppWs.writeFile(
        'packages/app/tsconfig.json',
        JSON.stringify({
          extends: '../../tsconfig.base.json',
          compilerOptions: {}
        })
      );
      subAppWs.writeFile(
        'packages/shared/src/audit-logger.ts',
        'export interface AuditLogger { record(entry: string): void; }\n'
      );
      subAppWs.writeFile(
        'packages/app/src/order-service.ts',
        "import type { AuditLogger } from '@shared/audit-logger';\nexport class OrderService { public constructor(public readonly logger: AuditLogger) {} }\n"
      );

      const appRoot = path.join(subAppWs.rootDir, 'packages/app');
      const parentPathsMeta = resolver.resolveProjectConfig(appRoot);
      expect(parentPathsMeta.prefersJsExtension).toBe(false);
      expect(parentPathsMeta.baseUrlDir).toBe(subAppWs.rootDir);

      const modResolver = new WorkspaceModuleResolver(appRoot, new TsAstSourceParser(), undefined, [subAppWs.rootDir]);
      expect(modResolver.configuredRootDir).toBeUndefined();
      expect(modResolver.resolveSymbol(path.join(appRoot, 'src/order-service.ts'), 'AuditLogger')).toBe(
        `${path.join(subAppWs.rootDir, 'packages/shared/src/audit-logger.ts')}#AuditLogger`
      );
    });

    it('follows Solution-Style references (including directory references) and computes rootDir-aware default .cdi output directories', () => {
      const ws = createWorkspace();
      const resolver = new JsoncTsConfigResolver();

      ws.writeFile(
        'packages/app-ref/tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            rootDir: '../../'
          }
        })
      );
      ws.writeFile(
        'tsconfig.spec.json',
        JSON.stringify({
          compilerOptions: {
            noEmit: true
          }
        })
      );
      const rootTsConfig = ws.writeFile(
        'tsconfig.json',
        JSON.stringify({
          files: [],
          references: [{ path: './tsconfig.spec.json' }, { path: './packages/app-ref' }, { path: './missing-dir' }]
        })
      );

      expect(resolveEffectiveTsConfigPath(rootTsConfig)).toBe(path.join(ws.rootDir, 'packages/app-ref/tsconfig.json'));

      // Monorepo rootDir ('../..') points above packages/app-ref -> falls back to common ancestor of scanEntries
      const appRefRoot = path.join(ws.rootDir, 'packages/app-ref');
      expect(resolver.resolveDefaultOutputDir(appRefRoot)).toBe(path.join(appRefRoot, 'src/.cdi'));
      expect(resolver.resolveDefaultOutputDir(appRefRoot, { scanEntries: [] })).toBe(path.join(appRefRoot, 'src/.cdi'));
      expect(resolver.resolveDefaultOutputDir(appRefRoot, { scanEntries: ['app'] })).toBe(
        path.join(appRefRoot, 'app/.cdi')
      );
      expect(resolver.resolveDefaultOutputDir(appRefRoot, { scanEntries: ['.'] })).toBe(path.join(appRefRoot, '.cdi'));
      expect(resolver.resolveDefaultOutputDir(appRefRoot, { scanEntries: ['src', 'shared'] })).toBe(
        path.join(appRefRoot, '.cdi')
      );
      expect(resolver.resolveDefaultOutputDir(appRefRoot, { scanEntries: ['src/orders', 'src/invoices'] })).toBe(
        path.join(appRefRoot, 'src/.cdi')
      );
      ws.writeFile('packages/app-ref/src/orders/order-bean.ts', 'export class OrderBean {}\n');
      expect(
        resolver.resolveDefaultOutputDir(appRefRoot, {
          scanEntries: ['src/orders/order-bean.ts', 'src/invoices']
        })
      ).toBe(path.join(appRefRoot, 'src/.cdi'));

      // Explicit rootDir inside projectRoot ('lib/domain' and '.') selects <configuredRootDir>/.cdi
      const libWs = createWorkspace();
      libWs.writeFile(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            rootDir: 'lib/domain'
          }
        })
      );
      expect(resolver.resolveDefaultOutputDir(libWs.rootDir, { scanEntries: ['src'] })).toBe(
        path.join(libWs.rootDir, 'lib/domain/.cdi')
      );

      libWs.writeFile(
        'tsconfig.root.json',
        JSON.stringify({
          compilerOptions: {
            rootDir: '.'
          }
        })
      );
      expect(resolver.resolveDefaultOutputDir(libWs.rootDir, { tsconfigPath: 'tsconfig.root.json' })).toBe(
        path.join(libWs.rootDir, '.cdi')
      );
    });
  });

  describe('TsModuleConfigTranspiler and sateen.config.ts evaluation', () => {
    it('transpiles sateen.config.ts via ts.transpileModule and falls back to node:module stripTypeScriptTypes when TypeScript JS API is unavailable', () => {
      const ws = createWorkspace();
      const configPath = ws.writeFile(
        'sateen.config.ts',
        `import { defineConfig as cfg } from '@sateen/cdi/codegen';
import type { CdiConfig } from '@sateen/cdi/codegen';

const sharedScan: readonly string[] = ['src'];
export const extraFlag: boolean = true;
const config: CdiConfig = cfg({
  scan: sharedScan,
  containerPrefix: 'Billing'
});
export default config;
`
      );

      const loaded = loadProjectConfig(ws.rootDir);
      expect(loaded.containerPrefix).toBe('Billing');
      expect(loaded.scan).toEqual(['src']);

      const explicitTranspiler = new TsModuleConfigTranspiler({ tsModule: ts });
      const cjsFromTs = explicitTranspiler.transpileToCommonJs(fs.readFileSync(configPath, 'utf8'), {
        filePath: configPath
      });
      expect(cjsFromTs).toContain('Billing');

      const evaluateTranspiledConfig = (
        cjsCode: string
      ): { default?: { containerPrefix?: string }; label?: string } => {
        const localReq = nodeModule.createRequire(configPath);
        const exportsObj: Record<string, unknown> = {};
        const moduleObj: { exports: unknown } = { exports: exportsObj };
        const fn = new Function('exports', 'require', 'module', cjsCode) as (
          exp: Record<string, unknown>,
          req: (id: string) => unknown,
          mod: { exports: unknown }
        ) => void;
        fn(
          exportsObj,
          id => (id === '@sateen/cdi/codegen' ? { defineConfig: <T>(x: T): T => x } : localReq(id)),
          moduleObj
        );
        return moduleObj.exports as { default?: { containerPrefix?: string }; label?: string };
      };

      // Fallback to built-in node:module stripTypeScriptTypes + ESM-to-CJS rewrite when typescript is TS 7.0 stub
      const fallbackTranspiler = new TsModuleConfigTranspiler({
        moduleRequire: () => ({ version: '7.0.0' })
      });
      const fallbackSource = `import * as pathMod from 'node:path';
import defaultPath from 'node:path';
import { defineConfig as makeCfg } from '@sateen/cdi/codegen';

export const label: string = 'stripped';
export default makeCfg({
  containerPrefix: typeof pathMod.join === 'function' && typeof defaultPath.sep === 'string' ? 'Stripped' : 'Broken'
});
`;
      const hasNativeStripTypes =
        typeof (nodeModule as unknown as { readonly stripTypeScriptTypes?: unknown }).stripTypeScriptTypes ===
        'function';
      if (hasNativeStripTypes) {
        const strippedCjs = fallbackTranspiler.transpileToCommonJs(fallbackSource, { filePath: configPath });
        const evaluated = evaluateTranspiledConfig(strippedCjs);
        expect(evaluated.label).toBe('stripped');
        expect(evaluated.default?.containerPrefix).toBe('Stripped');
      } else {
        expect(() => fallbackTranspiler.transpileToCommonJs(fallbackSource, { filePath: configPath })).toThrow(
          CdiDeploymentError
        );
      }

      // Custom stripTypes callback + disabled stripTypes error path (exercises ESM-to-CJS rewrite on all Node versions)
      const customStripTranspiler = new TsModuleConfigTranspiler({
        moduleRequire: () => ({}),
        stripTypes: src => src.replace(/:\s*string/g, '')
      });
      const customStrippedCjs = customStripTranspiler.transpileToCommonJs(fallbackSource, { filePath: configPath });
      const customEvaluated = evaluateTranspiledConfig(customStrippedCjs);
      expect(customEvaluated.label).toBe('stripped');
      expect(customEvaluated.default?.containerPrefix).toBe('Stripped');
      expect(
        customStripTranspiler.transpileToCommonJs("export const mode: string = 'custom';", { filePath: configPath })
      ).toContain("exports.mode = 'custom'");

      const disabledStripTranspiler = new TsModuleConfigTranspiler({
        moduleRequire: () => ({}),
        stripTypes: null
      });
      expect(() => disabledStripTranspiler.transpileToCommonJs('export default {};', { filePath: configPath })).toThrow(
        CdiDeploymentError
      );
    });
  });

  describe('Injected tsModule propagation across TsAstSourceParser, TypeCheckerFallbackResolver, and SpiManifestCompiler', () => {
    it('reuses existing ts.SourceFile and existingProgram instances and propagates injected parser through SpiManifestCompiler', () => {
      const ws = createWorkspace();
      const beanPath = ws.writeFile(
        'src/invoice-producer.ts',
        `import { Produces, Singleton } from '@sateen/cdi';

export class InvoiceNumber {
  public constructor(public readonly value: string) {}
}

@Singleton()
export class InvoiceProducer {
  @Produces()
  public nextInvoiceNumber() {
    return new InvoiceNumber('INV-100');
  }
}
`
      );
      ws.writeFile('package.json', JSON.stringify({ name: '@acme/invoice-spi', version: '1.0.0' }));
      ws.writeFile('beans.json', JSON.stringify({ discoveryMode: 'annotated' }));

      const parser = new TsAstSourceParser(ts);
      const rawText = fs.readFileSync(beanPath, 'utf8');
      const existingSf = ts.createSourceFile(beanPath, rawText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const parsedFromSf = parser.parseSourceFile(beanPath, existingSf);
      expect(parsedFromSf.classes.map(c => c.name)).toEqual(['InvoiceNumber', 'InvoiceProducer']);

      const modResolver = new WorkspaceModuleResolver(ws.rootDir, parser);
      modResolver.registerParsedFile(parsedFromSf);

      const containerTypesPath = path.resolve(import.meta.dirname, '../../packages/cdi/src/index.ts');
      const existingProgram = ts.createProgram([beanPath], {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        strict: true,
        skipLibCheck: true,
        noEmit: true,
        baseUrl: ws.rootDir,
        paths: {
          '@sateen/cdi': [containerTypesPath]
        }
      });

      const checkerResolver = new TypeCheckerFallbackResolver(ts);
      const enriched = checkerResolver.resolveIfNeeded([parsedFromSf], modResolver, {
        rootDir: ws.rootDir,
        mode: 'hybrid',
        existingProgram
      });
      expect(enriched.typeCheckerUsed).toBe(true);
      const producerClass = enriched.files[0]?.classes.find(c => c.name === 'InvoiceProducer');
      expect(producerClass?.producers[0]?.producedType).toEqual({
        kind: 'ref',
        name: 'InvoiceNumber',
        typeArgs: []
      });

      const spiCompiler = new SpiManifestCompiler(new WorkspaceFileScanner(), parser);
      const spiResult = spiCompiler.compile({ rootDir: ws.rootDir });
      expect(spiResult.classCount).toBe(2);
      const beanArchiveManifest = spiCompiler.compileBeanArchive(ws.rootDir, { discoveryMode: 'annotated' });
      expect(beanArchiveManifest?.packageName).toBe('@acme/invoice-spi');

      // Direct TestDeploymentCallSiteAnalyzer invocation with explicit ts.Program
      const testPath = ws.writeFile(
        'tests/direct-program.test.ts',
        `import { Singleton } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';

export interface UnboundGateway { send(): void; }

@Singleton()
export class DirectConsumer {
  public constructor(public readonly gw: UnboundGateway) {}
}

export async function runDirect(): Promise<void> {
  await TestDeployment.create().addClasses(DirectConsumer).boot();
}
`
      );
      const testHarnessTypesPath = path.resolve(import.meta.dirname, '../../packages/test-harness/src/index.ts');
      const testProg = ts.createProgram([testPath], {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        strict: true,
        skipLibCheck: true,
        noEmit: true,
        baseUrl: ws.rootDir,
        paths: {
          '@sateen/cdi': [containerTypesPath],
          '@sateen/test-harness': [testHarnessTypesPath]
        }
      });
      const testDeploymentAnalyzer = new TestDeploymentCallSiteAnalyzer(
        ts,
        ws.rootDir,
        parser,
        new WorkspaceFileScanner(),
        checkerResolver
      );
      const directTargetSf = testProg.getSourceFile(testPath) as ts.SourceFile;
      const directDiags = testDeploymentAnalyzer.analyzeTestFile({
        program: testProg,
        targetSf: directTargetSf,
        canonicalTestFile: testPath,
        config: { rootDir: ws.rootDir },
        diagnosticCodes: CDI_DIAGNOSTIC_CODES,
        parseCached: (canonicalPath, sourceText) => parser.parseFile(canonicalPath, sourceText)
      });
      expect(directDiags.length).toBeGreaterThan(0);
    });
  });

  describe('CdiIdeDiagnosticsSession protocol-neutral diagnostics and Quick Fixes without ts.LanguageService', () => {
    it('evaluates workspace CDI errors, cross-file cycles with closed disk peers, TestDeployment .addClasses underlining, and Angular Quick Fixes over CdiIdeWorkspaceSnapshot', () => {
      const ws = createWorkspace();
      const session = new CdiIdeDiagnosticsSession(ws.rootDir);
      const emptyOptsSession = new CdiIdeDiagnosticsSession(ws.rootDir, {});
      expect(emptyOptsSession).toBeInstanceOf(CdiIdeDiagnosticsSession);
      const snapshot = new InMemoryIdeSnapshot();

      // Closed on-disk peer participating in a cycle with an unsaved open buffer + closed on-disk .d.ts
      const diskDtsPath = ws.writeFile('src/disk-ambient.d.ts', 'export interface DiskAmbient {}\n');
      const diskPeerPath = ws.writeFile(
        'src/payment-ledger.ts',
        `import { Singleton } from '@sateen/cdi';
import { OrderOrchestrator } from './order-orchestrator';

@Singleton()
export class PaymentLedger {
  public constructor(public readonly orchestrator: OrderOrchestrator) {}
}
`
      );

      const openOrchestratorPath = path.join(ws.rootDir, 'src/order-orchestrator.ts');
      snapshot.setOpenFile(
        openOrchestratorPath,
        `import { Singleton } from '@sateen/cdi';
import { PaymentLedger } from './payment-ledger';

@Singleton()
export class OrderOrchestrator {
  public constructor(public readonly ledger: PaymentLedger) {}
}
`
      );

      // Declaration (both explicit flag and .d.ts extension), generated, non-existent, and out-of-scan files return empty diagnostics and fixes
      const dtsPath = path.join(ws.rootDir, 'src/types.d.ts');
      snapshot.setOpenFile(dtsPath, 'export interface AmbientMarker {}\n');
      const virtualDeclPath = path.join(ws.rootDir, 'src/virtual-decl.ts');
      snapshot.setOpenFile(virtualDeclPath, 'export interface VirtualDecl {}\n', true);
      const genPath = path.join(ws.rootDir, 'src/cdi-container.gen.ts');
      snapshot.setOpenFile(genPath, 'export const generated = true;\n');

      const openMap = session.getOpenFilesDiagnostics(snapshot);
      expect(openMap.get(dtsPath)).toEqual([]);
      expect(openMap.get(virtualDeclPath)).toEqual([]);
      expect(openMap.get(genPath)).toEqual([]);
      expect(session.getDiagnostics(snapshot, diskDtsPath)).toEqual([]);
      expect(session.getDiagnostics(snapshot, diskPeerPath)).toHaveLength(1);
      expect(session.getDiagnostics(snapshot, path.join(ws.rootDir, 'src/missing-file.ts'))).toEqual([]);
      expect(
        session.getCodeFixes(snapshot, {
          filePath: path.join(ws.rootDir, 'src/missing-file.ts'),
          start: 0,
          end: 1
        })
      ).toEqual([]);
      expect(session.getCodeFixes(snapshot, { filePath: dtsPath, start: 0, end: 5 })).toEqual([]);
      expect(session.getCodeFixes(snapshot, { filePath: genPath, start: 0, end: 5 })).toEqual([]);

      const cycleDiags = openMap.get(openOrchestratorPath) ?? [];
      expect(cycleDiags).toHaveLength(1);
      expect(cycleDiags[0]?.code).toBe(CDI_DIAGNOSTIC_CODES.CIRCULAR_DEPENDENCY);
      expect(cycleDiags[0]?.errorCode).toBe('CIRCULAR_DEPENDENCY');
      expect(cycleDiags[0]?.relatedLocations[0]?.filePath).toBe(diskPeerPath);

      // Fix cycle in open buffer using Provider<PaymentLedger>
      snapshot.setOpenFile(
        openOrchestratorPath,
        `import { type Provider, Singleton } from '@sateen/cdi';
import type { PaymentLedger } from './payment-ledger';

@Singleton()
export class OrderOrchestrator {
  public constructor(public readonly ledger: Provider<PaymentLedger>) {}
}
`
      );
      expect(session.getDiagnostics(snapshot, openOrchestratorPath)).toEqual([]);

      // TestDeployment test buffer referencing a broken closed on-disk service underlines the .addClasses(...) identifier!
      ws.writeFile(
        'src/broken-exporter.ts',
        `import { Singleton } from '@sateen/cdi';

export interface StorageBucket {
  put(key: string, data: string): void;
}

@Singleton()
export class DocumentExporter {
  public constructor(public readonly bucket: StorageBucket) {}
}
`
      );

      ws.writeFile(
        'broken-spi/cdi-spi.json',
        JSON.stringify({
          schemaVersion: 1,
          packageName: 'broken-spi-pkg',
          moduleSummary: {
            filePath: 'pkg://broken-spi-pkg',
            imports: [],
            localDeclarations: ['BrokenSpiBean'],
            localExports: ['BrokenSpiBean'],
            localExportAliases: [],
            typeOnlyDeclarations: [],
            nonTrivialTypeAliases: [],
            interfaces: [],
            interfaceSupertypes: [],
            reExports: [],
            classes: [
              {
                name: 'BrokenSpiBean',
                filePath: 'pkg://broken-spi-pkg',
                nameSpan: { start: 0, length: 13 },
                exported: true,
                isAbstract: false,
                typeParameters: [],
                annotated: true,
                explicitScope: 'singleton',
                customClassDecorators: [],
                primary: false,
                alternative: false,
                priority: 0,
                hasExplicitPriority: false,
                specializes: false,
                vetoed: false,
                lazy: false,
                decorator: false,
                containerRoots: [],
                classInterceptors: [],
                supertypes: [],
                hasExplicitConstructor: true,
                constructorParams: [
                  {
                    paramName: 'missingDep',
                    kind: 'single',
                    target: { kind: 'ref', name: 'UnregisteredSpiPort', typeArgs: [] },
                    optional: false,
                    innerOptional: false,
                    span: { start: 0, length: 10 }
                  }
                ],
                memberInjections: [],
                initializerMethods: [],
                interceptableMethods: [],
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
        })
      );

      const testDeploymentTestPath = path.join(ws.rootDir, 'tests/exporter.test.ts');
      const testSource = `import { Singleton } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { DocumentExporter } from '../src/broken-exporter';

@Singleton()
class LocalHealthyProbe {}

export async function verifyExporter(dynamicQual: string): Promise<void> {
  await TestDeployment.create()
    .addClasses(DocumentExporter)
    .boot();

  await TestDeployment.create()
    .addSpiPackages('./broken-spi/cdi-spi.json')
    .boot();

  const ok = await TestDeployment.create().addClasses(LocalHealthyProbe).boot();
  ok.get(LocalHealthyProbe, dynamicQual);
}
`;
      snapshot.setOpenFile(testDeploymentTestPath, testSource);
      const testDiags = session.getDiagnostics(snapshot, testDeploymentTestPath);
      expect(testDiags).toHaveLength(2);
      expect(testDiags[0]?.errorCode).toBe('MISSING_BINDING');
      expect(testSource.slice(testDiags[0]?.start, (testDiags[0]?.start ?? 0) + (testDiags[0]?.length ?? 0))).toBe(
        'DocumentExporter'
      );
      expect(testDiags[0]?.relatedLocations[0]?.filePath).toBe(path.join(ws.rootDir, 'src/broken-exporter.ts'));
      expect(session.getDiagnostics(snapshot, testDeploymentTestPath)).toHaveLength(2);

      // Close broken-exporter or satisfy StorageBucket so workspace graph is clean for Angular consumer checks
      ws.writeFile(
        'src/broken-exporter.ts',
        `import { Lazy, Singleton } from '@sateen/cdi';

export interface AuditLogger {
  log(event: string): void;
}

@Singleton()
export class ConsoleAuditLogger implements AuditLogger {
  public log(_event: string): void {}
}

@Singleton()
@Lazy()
export class HeavyInvoiceExporter {
  public exportPdf(): string {
    return 'pdf';
  }
}
`
      );

      const ngComponentPath = path.join(ws.rootDir, 'src/invoice-panel.component.ts');
      const ngSource = `import { Component, inject } from '@angular/core';
import { type AuditLogger, HeavyInvoiceExporter } from './broken-exporter';

@Component({ selector: 'app-invoice-panel', template: '' })
export class InvoicePanelComponent {
  private readonly exporter = inject(HeavyInvoiceExporter);

  public constructor(private readonly logger: AuditLogger) {}
}
`;
      snapshot.setOpenFile(ngComponentPath, ngSource);

      const ngDiags = session.getDiagnostics(snapshot, ngComponentPath);
      expect(ngDiags.map(d => d.errorCode).sort()).toEqual(['ANGULAR_CTOR_INTERFACE', 'LAZY_SYNC_INJECTION']);

      const lazyDiag = ngDiags.find(d => d.errorCode === 'LAZY_SYNC_INJECTION');
      const ctorDiag = ngDiags.find(d => d.errorCode === 'ANGULAR_CTOR_INTERFACE');
      expect(lazyDiag).toBeDefined();
      expect(ctorDiag).toBeDefined();

      // Request Quick Fixes without explicit errorCodes (uses default supported fix codes)
      const lazyFixes = session.getCodeFixes(snapshot, {
        filePath: ngComponentPath,
        start: lazyDiag?.start ?? 0,
        end: (lazyDiag?.start ?? 0) + (lazyDiag?.length ?? 0)
      });
      expect(lazyFixes.map(f => f.fixName)).toEqual([
        CDI_CODE_FIX_NAMES.REPLACE_WITH_INJECT_ASYNC_PROVIDER,
        CDI_CODE_FIX_NAMES.REPLACE_WITH_INJECT_LAZY,
        CDI_CODE_FIX_NAMES.REPLACE_WITH_INJECT_LAZY_SIGNAL
      ]);

      const ctorFixes = session.getCodeFixes(snapshot, {
        filePath: ngComponentPath,
        start: ctorDiag?.start ?? 0,
        end: (ctorDiag?.start ?? 0) + (ctorDiag?.length ?? 0),
        errorCodes: [CDI_DIAGNOSTIC_CODES.ANGULAR_CTOR_INTERFACE]
      });
      expect(ctorFixes.map(f => f.fixName)).toEqual([CDI_CODE_FIX_NAMES.CONVERT_CTOR_INTERFACE_TO_FIELD_INJECT]);

      // Verify SateenLanguageServiceEngine delegates getSupportedCodeFixes and getCodeFixesAtPosition cleanly
      ws.writeFile('src/invoice-panel.component.ts', ngSource);
      const host: ts.LanguageServiceHost = {
        getScriptFileNames: () => [ngComponentPath, diskDtsPath],
        getScriptVersion: () => '1',
        getScriptSnapshot: fileName =>
          fs.existsSync(fileName) ? ts.ScriptSnapshot.fromString(fs.readFileSync(fileName, 'utf8')) : undefined,
        getCurrentDirectory: () => ws.rootDir,
        getCompilationSettings: () => ({
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          strict: true,
          skipLibCheck: true
        }),
        getDefaultLibFileName: opts => ts.getDefaultLibFilePath(opts),
        fileExists: ts.sys.fileExists,
        readFile: ts.sys.readFile,
        readDirectory: ts.sys.readDirectory,
        directoryExists: ts.sys.directoryExists,
        getDirectories: ts.sys.getDirectories
      };
      const baseLs = ts.createLanguageService(host, ts.createDocumentRegistry());
      const decoratedLs = createSateenLanguageServicePlugin({ typescript: ts }).create({
        languageService: baseLs,
        languageServiceHost: host,
        project: { getCurrentDirectory: () => ws.rootDir },
        config: {}
      } as unknown as ts.server.PluginCreateInfo);

      expect(decoratedLs.getSupportedCodeFixes(ngComponentPath)).toContain(
        String(CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION)
      );
      expect(decoratedLs.getCodeFixesAtPosition(path.join(ws.rootDir, 'src/missing.ts'), 0, 1, [], {}, {})).toEqual([]);
      expect(decoratedLs.getCodeFixesAtPosition(diskDtsPath, 0, 1, [], {}, {})).toEqual([]);
      expect(decoratedLs.getCodeFixesAtPosition(ngComponentPath, 0, 1, [], {}, {})).toEqual([]);
      const lsFixes = decoratedLs.getCodeFixesAtPosition(
        ngComponentPath,
        lazyDiag?.start ?? 0,
        (lazyDiag?.start ?? 0) + (lazyDiag?.length ?? 0),
        [CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION],
        {},
        {}
      );
      expect(lsFixes.map(f => f.fixName)).toEqual([
        CDI_CODE_FIX_NAMES.REPLACE_WITH_INJECT_ASYNC_PROVIDER,
        CDI_CODE_FIX_NAMES.REPLACE_WITH_INJECT_LAZY,
        CDI_CODE_FIX_NAMES.REPLACE_WITH_INJECT_LAZY_SIGNAL
      ]);

      // Config reload on sateen.config.json edit and explicit invalidateConfig() refresh CdiIdeDiagnosticsSession state
      ws.writeFile('sateen.config.json', JSON.stringify({ scan: ['src'] }));
      snapshot.closeFile(ngComponentPath);
      expect(session.getDiagnostics(snapshot, testDeploymentTestPath)).toHaveLength(1);
      session.invalidateConfig();
      expect(session.getWorkspaceDiagnostics(snapshot).get(ngComponentPath)).toHaveLength(2);

      // AngularConsumerAnalyzer safely skips SourceFiles absent from parsedByCanonicalPath
      const externalFilePath = path.join(ws.rootDir, 'scripts/external.ts');
      const ngAnalyzer = new AngularConsumerAnalyzer(ts);
      const unparsedDiagnostics = new Map<string, ts.Diagnostic[]>();
      const unparsedSf = ts.createSourceFile(
        externalFilePath,
        'export const externalValue = 1;',
        ts.ScriptTarget.Latest
      );
      ngAnalyzer.analyzeAstConsumers({
        sourceFileByCanonicalPath: new Map([[externalFilePath, unparsedSf]]),
        parsedByCanonicalPath: new Map(),
        resolver: new WorkspaceModuleResolver(ws.rootDir, new TsAstSourceParser(ts)),
        diagnosticCodes: CDI_DIAGNOSTIC_CODES,
        diagnosticsByFile: unparsedDiagnostics
      });
      expect(unparsedDiagnostics.size).toBe(0);
    });
  });
});
