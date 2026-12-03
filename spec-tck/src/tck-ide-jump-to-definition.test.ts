/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('IDE Jump-to-Definition Declaration Maps and Generated JSDoc Links', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-jump-def-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('declaration source maps (.d.ts.map) and TypeScript LanguageService definition resolution', () => {
    it('resolves Go-to-Definition on @sateen/cdi, @sateen/test-harness, and generated container members directly to .ts source files', () => {
      const containerDist = path.resolve(import.meta.dirname, '../../packages/cdi/dist');
      const harnessDist = path.resolve(import.meta.dirname, '../../packages/test-harness/dist');

      for (const dtsMap of ['index.d.ts.map', 'codegen.d.ts.map', 'bundler.d.ts.map', 'cli.d.ts.map']) {
        expect(fs.existsSync(path.join(containerDist, dtsMap))).toBe(true);
      }
      expect(fs.existsSync(path.join(harnessDist, 'index.d.ts.map'))).toBe(true);

      const ws = createWorkspace();
      const servicePath = ws.writeFile(
        'src/invoice-engine.ts',
        `
        import { Singleton } from '@sateen/cdi';

        export interface InvoicePolicy {
          computeTotal(cents: number): number;
        }

        @Singleton()
        export class InvoiceEngine implements InvoicePolicy {
          public computeTotal(cents: number): number {
            return Math.round(cents * 1.1);
          }
        }
      `
      );

      const genResult = ws.generate();
      expect(genResult.code).toContain('@see {@link InvoiceEngine}');
      expect(genResult.code).toContain('@see {@link InvoicePolicy}');

      const consumerSource = [
        "import { Singleton } from '@sateen/cdi';",
        "import { TestDeployment } from '@sateen/test-harness';",
        "import { createAppContainer } from './.cdi/index.gen';",
        'void Singleton;',
        'void TestDeployment;',
        'const app = createAppContainer();',
        'app.invoiceEngine.computeTotal(100);'
      ].join('\n');
      const consumerPath = ws.writeFile('src/consumer.ts', consumerSource);

      const containerPkgRoot = path.resolve(import.meta.dirname, '../../packages/cdi');
      const harnessPkgRoot = path.resolve(import.meta.dirname, '../../packages/test-harness');
      const scopeNmDir = path.join(ws.rootDir, 'node_modules', '@sateen');
      fs.mkdirSync(scopeNmDir, { recursive: true });
      fs.symlinkSync(containerPkgRoot, path.join(scopeNmDir, 'cdi'), 'dir');
      fs.symlinkSync(harnessPkgRoot, path.join(scopeNmDir, 'test-harness'), 'dir');
      ws.writeFile(
        'tsconfig.json',
        JSON.stringify({
          compilerOptions: {
            target: 'ESNext',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true
          }
        })
      );

      const noopLogger: ts.server.Logger = {
        close: () => undefined,
        hasLevel: () => false,
        loggingEnabled: () => false,
        perftrc: () => undefined,
        info: () => undefined,
        startGroup: () => undefined,
        endGroup: () => undefined,
        msg: () => undefined,
        getLogFileName: () => undefined
      };
      const serverHost: ts.server.ServerHost = {
        ...ts.sys,
        watchFile: () => ({ close: () => undefined }),
        watchDirectory: () => ({ close: () => undefined }),
        setTimeout: () => 0,
        clearTimeout: () => undefined,
        setImmediate: () => 0,
        clearImmediate: () => undefined
      };
      const projectService = new ts.server.ProjectService({
        host: serverHost,
        logger: noopLogger,
        cancellationToken: ts.server.nullCancellationToken,
        useSingleInferredProject: true,
        useInferredProjectPerProjectRoot: false,
        typingsInstaller: ts.server.nullTypingsInstaller,
        session: undefined
      });

      projectService.openClientFile(consumerPath);
      const scriptInfo = projectService.getScriptInfo(consumerPath);
      const project = scriptInfo?.containingProjects[0];
      expect(project).toBeDefined();
      const languageService = project?.getLanguageService() as ts.LanguageService;
      const sourceMapper = (
        project as unknown as {
          getSourceMapper(): {
            tryGetSourcePosition(loc: { fileName: string; pos: number }): { fileName: string; pos: number } | undefined;
          };
        }
      ).getSourceMapper();

      const singletonOffset = consumerSource.indexOf('Singleton;');
      const singletonDefs = languageService.getDefinitionAtPosition(consumerPath, singletonOffset) ?? [];
      expect(singletonDefs.length).toBeGreaterThan(0);
      const singletonMapped = sourceMapper.tryGetSourcePosition({
        fileName: singletonDefs[0]?.fileName ?? '',
        pos: singletonDefs[0]?.textSpan.start ?? 0
      });
      expect(singletonMapped?.fileName).toMatch(/cdi\/src\/decorators\.ts$/);
      const decoratorsSrc = fs.readFileSync(singletonMapped?.fileName ?? '', 'utf8');
      expect(decoratorsSrc.slice(singletonMapped?.pos ?? 0, (singletonMapped?.pos ?? 0) + 40)).toContain('Singleton');

      const testDeploymentOffset = consumerSource.indexOf('TestDeployment;');
      const testDeploymentDefs = languageService.getDefinitionAtPosition(consumerPath, testDeploymentOffset) ?? [];
      expect(testDeploymentDefs.length).toBeGreaterThan(0);
      const testDeploymentMapped = sourceMapper.tryGetSourcePosition({
        fileName: testDeploymentDefs[0]?.fileName ?? '',
        pos: testDeploymentDefs[0]?.textSpan.start ?? 0
      });
      expect(testDeploymentMapped?.fileName).toMatch(/test-harness\/src\/index\.ts$/);

      const methodOffset = consumerSource.indexOf('computeTotal(100)');
      const methodDefs = languageService.getDefinitionAtPosition(consumerPath, methodOffset) ?? [];
      expect(methodDefs.length).toBeGreaterThan(0);
      expect(fs.realpathSync(methodDefs[0]?.fileName ?? '')).toBe(fs.realpathSync(servicePath));
    });
  });
});
