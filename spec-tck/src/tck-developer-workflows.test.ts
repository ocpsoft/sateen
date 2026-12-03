/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { withInjectedMembers } from '@sateen/cdi';
import { CdiBuilder } from '@sateen/cdi/builder';
import { generateSpiManifest, IncrementalContainerCompiler } from '@sateen/cdi/codegen';
import initSateenPlugin from '@sateen/cdi/ts-plugin';
import { TestDeployment } from '@sateen/test-harness';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';
import {
  TckAppEnvironment,
  TckAuditingRepoDecorator,
  TckBuilderAuditSink,
  TckBuilderUserRepo,
  TckFallbackUserRepo,
  TckInMemoryAuditSink,
  TckLowercaseEmailDecorator,
  TckPortableCheckoutService,
  TckSqlUserRepo,
  TckTraceInterceptor
} from './zero-codegen-builder-fixtures';

describe('End-to-End Developer Workflows (Graduation, Live Watch/HMR Config, and IDE Language Service)', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-dev-workflow-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('seamless zero-edit graduation across unit tests, CdiBuilder, TestDeployment, and sateen generate', () => {
    it('executes identical token-injected bean classes across all four stages without modifying domain source', async () => {
      const unitAuditEntries: string[] = [];
      const unitService = withInjectedMembers(
        [
          { findEmail: (id: string) => `${id}@unit-primary` },
          { findEmail: (id: string) => `${id}@unit-backup` },
          {
            entries: unitAuditEntries,
            record(entry: string): void {
              unitAuditEntries.push(entry);
            }
          },
          'unit-env'
        ],
        () => new TckPortableCheckoutService()
      );
      expect(unitService.checkout('sam', 1200)).toBe('unit-env|sam@unit-primary|sam@unit-backup|1200');
      expect(unitAuditEntries).toEqual(['checkout:sam@unit-primary:1200:unit-env']);

      await using builderContainer = await CdiBuilder.create()
        .bind(TckBuilderAuditSink, TckInMemoryAuditSink)
        .bind(TckBuilderUserRepo, TckSqlUserRepo, [TckBuilderAuditSink])
        .bind(TckBuilderUserRepo, TckFallbackUserRepo, [], { qualifier: 'backup' })
        .bindValue(TckAppEnvironment, 'builder-env')
        .decorate(TckBuilderUserRepo, TckLowercaseEmailDecorator)
        .decorate(TckBuilderUserRepo, TckAuditingRepoDecorator, [TckBuilderAuditSink])
        .intercept(TckTraceInterceptor, { deps: [TckBuilderAuditSink] })
        .bindClass(TckPortableCheckoutService)
        .boot();

      expect(builderContainer.get(TckPortableCheckoutService).checkout(' SAM ', 1200)).toBe(
        'builder-env|[verified]sam@sql.example|[verified]sam@backup.example|1200'
      );

      await using testDeployment = await TestDeployment.create()
        .addClasses(
          TckInMemoryAuditSink,
          TckSqlUserRepo,
          TckFallbackUserRepo,
          TckLowercaseEmailDecorator,
          TckAuditingRepoDecorator,
          TckTraceInterceptor,
          TckPortableCheckoutService
        )
        .bindExternal('appEnv', 'test-deployment-env', { typeName: 'string', qualifier: 'appEnv' })
        .boot();

      expect(testDeployment.get(TckPortableCheckoutService).checkout(' SAM ', 1200)).toBe(
        'test-deployment-env|[verified]sam@sql.example|[verified]sam@backup.example|1200'
      );

      const libWs = createWorkspace();
      libWs.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/portable-domain',
          version: '1.0.0',
          type: 'module',
          exports: {
            '.': './src/index.ts'
          },
          cdiSpi: './cdi-spi.json'
        })
      );
      const fixtureSourcePath = path.resolve(import.meta.dirname, './zero-codegen-builder-fixtures.ts');
      libWs.writeFile('src/index.ts', fs.readFileSync(fixtureSourcePath, 'utf8'));
      generateSpiManifest({ rootDir: libWs.rootDir });

      const appWs = createWorkspace();
      const nmLibDir = path.join(appWs.rootDir, 'node_modules/@acme/portable-domain');
      fs.mkdirSync(path.dirname(nmLibDir), { recursive: true });
      fs.cpSync(libWs.rootDir, nmLibDir, { recursive: true });

      appWs.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/app',
          type: 'module',
          dependencies: {
            '@acme/portable-domain': '1.0.0'
          }
        })
      );
      appWs.writeFile(
        'src/app.ts',
        `
        import { type CdiExternals, Named, Singleton } from '@sateen/cdi';
        import { TckPortableCheckoutService } from '@acme/portable-domain';

        export interface AppExternals extends CdiExternals {
          readonly appEnv: Named<string, 'appEnv'>;
        }

        @Singleton()
        export class AppCheckoutController {
          public constructor(private readonly service: TckPortableCheckoutService) {}

          public handle(userId: string, cents: number): string {
            return this.service.checkout(userId, cents);
          }
        }
      `
      );

      const { mod } = await appWs.generateAndImport<{
        bootstrapAppContainer: (ext: { readonly appEnv: string }) => Promise<{
          appCheckoutController: { handle(userId: string, cents: number): string };
          dispose(): Promise<void>;
        }>;
      }>();
      appWs.assertTypechecksCleanly({
        '@acme/portable-domain': [path.join(nmLibDir, 'src/index.ts')]
      });

      const prodContainer = await mod.bootstrapAppContainer({ appEnv: 'codegen-prod' });
      expect(prodContainer.appCheckoutController.handle(' SAM ', 1200)).toBe(
        'codegen-prod|[verified]sam@sql.example|[verified]sam@backup.example|1200'
      );
      await prodContainer.dispose();
    });
  });

  describe('live CdiConfig mutations (profiles, alternatives, plugins) across incremental watch and HMR rebuilds', () => {
    it('invalidates and re-synthesizes containers deterministically as profiles, alternatives, plugins, and source files mutate', async () => {
      const ws = createWorkspace();
      const snapshotsLogPath = path.join(ws.rootDir, 'plugin-snapshots.log');

      const gateExtDir = path.join(ws.rootDir, 'node_modules/sateen-feature-gate');
      fs.mkdirSync(gateExtDir, { recursive: true });
      fs.writeFileSync(
        path.join(gateExtDir, 'package.json'),
        JSON.stringify({
          name: 'sateen-feature-gate',
          version: '1.0.0',
          cdiExtension: './index.cjs'
        }),
        'utf8'
      );
      fs.writeFileSync(
        path.join(gateExtDir, 'index.cjs'),
        `
        const fs = require('node:fs');
        const path = require('node:path');
        module.exports = {
          createAutoDiscoveredCdiExtension() {
            return {
              name: 'feature-gate-extension',
              validation(ctx) {
                const mode = (ctx.plugins && ctx.plugins.featureGate && ctx.plugins.featureGate.mode) || 'unset';
                fs.appendFileSync(path.join(ctx.rootDir, 'plugin-snapshots.log'), mode + ':' + ctx.graph.beans.size + '\\n');
              }
            };
          }
        };
      `,
        'utf8'
      );
      ws.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/watch-app',
          type: 'module',
          dependencies: {
            'sateen-feature-gate': '1.0.0'
          }
        })
      );

      ws.writeFile(
        'src/gateways.ts',
        `
        import { Alternative, Profile, Singleton } from '@sateen/cdi';

        export interface MailTransport {
          send(recipient: string): string;
        }

        @Singleton()
        @Profile('dev')
        export class ConsoleMailTransport implements MailTransport {
          public send(recipient: string): string {
            return \`dev-console:\${recipient}\`;
          }
        }

        @Singleton()
        @Profile('prod')
        export class SmtpMailTransport implements MailTransport {
          public send(recipient: string): string {
            return \`prod-smtp:\${recipient}\`;
          }
        }

        @Singleton()
        @Alternative()
        export class ChaosMailTransport implements MailTransport {
          public send(recipient: string): string {
            return \`chaos:\${recipient}\`;
          }
        }

        @Singleton()
        export class NotificationService {
          public constructor(private readonly transport: MailTransport) {}
          public notify(recipient: string): string {
            return this.transport.send(recipient);
          }
        }
      `
      );

      const compiler = new IncrementalContainerCompiler({
        rootDir: ws.rootDir,
        output: 'src/cdi-container.gen.ts',
        profiles: ['dev'],
        alternatives: [],
        plugins: { featureGate: { mode: 'alpha' } }
      });

      const firstBuild = compiler.compile();
      expect(firstBuild.written).toBe(true);
      const v1Path = ws.writeFile('src/cdi-v1.gen.ts', fs.readFileSync(firstBuild.outputPath, 'utf8'));
      const modV1 = (await import(pathToFileURL(v1Path).href)) as {
        createAppContainer: () => { notificationService: { notify(r: string): string } };
      };
      expect(modV1.createAppContainer().notificationService.notify('ops@acme')).toBe('dev-console:ops@acme');

      const cachedNoOp = compiler.compile();
      expect(cachedNoOp.written).toBe(false);
      expect(cachedNoOp.diagnostics.graphRebuilt).toBe(false);

      const prodBuild = compiler.compile({
        rootDir: ws.rootDir,
        output: 'src/cdi-container.gen.ts',
        profiles: ['prod'],
        alternatives: [],
        plugins: { featureGate: { mode: 'alpha' } }
      });
      expect(prodBuild.written).toBe(true);
      const v2Path = ws.writeFile('src/cdi-v2.gen.ts', fs.readFileSync(prodBuild.outputPath, 'utf8'));
      const modV2 = (await import(pathToFileURL(v2Path).href)) as {
        createAppContainer: () => { notificationService: { notify(r: string): string } };
      };
      expect(modV2.createAppContainer().notificationService.notify('ops@acme')).toBe('prod-smtp:ops@acme');

      const altBuild = compiler.compile({
        rootDir: ws.rootDir,
        output: 'src/cdi-container.gen.ts',
        profiles: ['prod'],
        alternatives: ['ChaosMailTransport'],
        plugins: { featureGate: { mode: 'beta' } }
      });
      expect(altBuild.written).toBe(true);
      const v3Path = ws.writeFile('src/cdi-v3.gen.ts', fs.readFileSync(altBuild.outputPath, 'utf8'));
      const modV3 = (await import(pathToFileURL(v3Path).href)) as {
        createAppContainer: () => { notificationService: { notify(r: string): string } };
      };
      expect(modV3.createAppContainer().notificationService.notify('ops@acme')).toBe('chaos:ops@acme');

      const pluginOnlyBuild = compiler.compile({
        rootDir: ws.rootDir,
        output: 'src/cdi-container.gen.ts',
        profiles: ['prod'],
        alternatives: ['ChaosMailTransport'],
        plugins: { featureGate: { mode: 'ga' } }
      });
      expect(pluginOnlyBuild.diagnostics.graphRebuilt).toBe(true);

      const gatewaysPath = ws.writeFile(
        'src/gateways.ts',
        fs.readFileSync(path.join(ws.rootDir, 'src/gateways.ts'), 'utf8').replace('chaos:', 'chaos-hmr:')
      );
      const hmrBuild = compiler.compileChangedFile(gatewaysPath);
      expect(hmrBuild.diagnostics.reparsedFiles).toBe(1);

      const observedPluginSnapshots = fs.readFileSync(snapshotsLogPath, 'utf8').trim().split('\n');
      expect(observedPluginSnapshots).toEqual(['alpha:2', 'alpha:2', 'beta:3', 'ga:3', 'ga:3']);
    });
  });

  describe('live ts-plugin IDE diagnostics with auto-discovered extensions and dynamic beans.json updates', () => {
    it('surfaces span-accurate diagnostics from auto-discovered plugin extensions and reacts to beans.json edits without writing .gen.ts', () => {
      const ws = createWorkspace();

      const extDir = path.join(ws.rootDir, 'node_modules/sateen-audit-guard');
      fs.mkdirSync(extDir, { recursive: true });
      fs.writeFileSync(
        path.join(extDir, 'package.json'),
        JSON.stringify({
          name: 'sateen-audit-guard',
          version: '1.0.0',
          cdiExtension: './index.cjs'
        }),
        'utf8'
      );
      fs.writeFileSync(
        path.join(extDir, 'index.cjs'),
        `
        const fs = require('node:fs');
        const path = require('node:path');

        module.exports = {
          createAutoDiscoveredCdiExtension() {
            return {
              name: 'audit-guard-ext',
              validation(ctx) {
                if (!ctx.readOnlyCheck) {
                  fs.writeFileSync(path.join(ctx.rootDir, 'src/unexpected-sidecar.gen.ts'), '// should not happen in IDE');
                }
                const strictNaming = ctx.plugins && ctx.plugins.auditGuard && ctx.plugins.auditGuard.forbidTempNames === true;
                if (!strictNaming) {
                  return;
                }
                for (const bean of ctx.graph.beans.values()) {
                  if (bean.className.startsWith('Temp')) {
                    ctx.addDeploymentError(
                      \`Bean '\${bean.className}' violates auditGuard.forbidTempNames policy.\`,
                      {
                        code: 'CONFIGURATION_ERROR',
                        location: bean.nameLocation
                      }
                    );
                  }
                }
              }
            };
          }
        };
      `,
        'utf8'
      );

      ws.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/ide-app',
          type: 'module',
          dependencies: {
            'sateen-audit-guard': '1.0.0'
          }
        })
      );
      ws.writeFile(
        'cdi.config.json',
        JSON.stringify({
          plugins: {
            auditGuard: { forbidTempNames: true }
          }
        })
      );
      ws.writeFile(
        'beans.json',
        JSON.stringify({
          profiles: ['dev']
        })
      );

      const buffers = new Map<string, { content: string; version: number }>();
      const containerIndexSrc = path.resolve(import.meta.dirname, '../../packages/cdi/src/index.ts');
      const compilerOptions: ts.CompilerOptions = {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        strict: true,
        skipLibCheck: true,
        baseUrl: ws.rootDir,
        paths: {
          '@sateen/cdi': [containerIndexSrc]
        }
      };

      const host: ts.LanguageServiceHost = {
        getScriptFileNames: () => [...buffers.keys()],
        getScriptVersion: fileName => String(buffers.get(path.resolve(fileName))?.version ?? 0),
        getScriptSnapshot: fileName => {
          const resolved = path.resolve(fileName);
          const mem = buffers.get(resolved);
          if (mem !== undefined) {
            return ts.ScriptSnapshot.fromString(mem.content);
          }
          return fs.existsSync(resolved) ? ts.ScriptSnapshot.fromString(fs.readFileSync(resolved, 'utf8')) : undefined;
        },
        getCurrentDirectory: () => ws.rootDir,
        getCompilationSettings: () => compilerOptions,
        getDefaultLibFileName: opts => ts.getDefaultLibFilePath(opts),
        fileExists: fileName => buffers.has(path.resolve(fileName)) || fs.existsSync(path.resolve(fileName)),
        readFile: fileName => {
          const resolved = path.resolve(fileName);
          return (
            buffers.get(resolved)?.content ?? (fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : undefined)
          );
        },
        readDirectory: ts.sys.readDirectory,
        directoryExists: ts.sys.directoryExists,
        getDirectories: ts.sys.getDirectories
      };

      const baseLs = ts.createLanguageService(host, ts.createDocumentRegistry());
      const ls = initSateenPlugin({ typescript: ts }).create({
        languageService: baseLs,
        languageServiceHost: host,
        project: { getCurrentDirectory: () => ws.rootDir },
        config: {}
      } as unknown as ts.server.PluginCreateInfo);

      const servicePath = path.join(ws.rootDir, 'src/temp-service.ts');
      const setBuffer = (content: string): void => {
        buffers.set(servicePath, {
          content,
          version: (buffers.get(servicePath)?.version ?? 0) + 1
        });
      };

      setBuffer(`
        import { defineContract, inject, Profile, Singleton } from '@sateen/cdi';

        export interface Repo {
          id(): string;
        }
        export const Repo = defineContract<Repo>('Repo');

        @Singleton()
        @Profile('prod')
        export class ProdOnlyRepo implements Repo {
          public id(): string {
            return 'prod';
          }
        }

        @Singleton()
        export class TempOrderService {
          private readonly repo = inject(Repo);
          public check(): string {
            return this.repo.id();
          }
        }
      `);

      const missingDiags = ls.getSemanticDiagnostics(servicePath).filter(d => d.source === '@sateen');
      expect(missingDiags).toHaveLength(1);
      expect(String(missingDiags[0]?.messageText)).toContain('Repo');

      // Switch beans.json profile to 'prod' on disk — prod Repo activates and auditGuard extension flags TempOrderService!
      ws.writeFile(
        'beans.json',
        JSON.stringify({
          profiles: ['prod']
        })
      );

      const extensionDiags = ls.getSemanticDiagnostics(servicePath).filter(d => d.source === '@sateen');
      expect(extensionDiags).toHaveLength(1);
      expect(String(extensionDiags[0]?.messageText)).toContain('violates auditGuard.forbidTempNames');
      const highlighted = (extensionDiags[0]?.file?.text ?? '').slice(
        extensionDiags[0]?.start ?? 0,
        (extensionDiags[0]?.start ?? 0) + (extensionDiags[0]?.length ?? 0)
      );
      expect(highlighted).toBe('TempOrderService');

      setBuffer((buffers.get(servicePath)?.content ?? '').replace('class TempOrderService', 'class LiveOrderService'));
      const cleanDiags = ls.getSemanticDiagnostics(servicePath).filter(d => d.source === '@sateen');
      expect(cleanDiags).toHaveLength(0);

      expect(fs.existsSync(path.join(ws.rootDir, 'src/cdi-container.gen.ts'))).toBe(false);
      expect(fs.existsSync(path.join(ws.rootDir, 'src/unexpected-sidecar.gen.ts'))).toBe(false);
    });
  });
});
