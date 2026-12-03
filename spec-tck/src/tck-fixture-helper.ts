/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { type CdiConfig, type GenerateContainerResult, generateContainer } from '@sateen/cdi/codegen';
import ts from 'typescript';

const CONTAINER_DTS_PATH = path.resolve(import.meta.dirname, '../../packages/cdi/dist/index.d.ts');

/**
 * Isolated temporary project workspace for compiling and executing generated CDI containers during TCK suites.
 */
export class TempCdiWorkspace {
  public readonly rootDir: string;
  private importSeq = 0;

  public constructor(prefix = 'sateen-tck-') {
    const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    this.rootDir = fs.realpathSync(rawDir);
  }

  public writeFile(relativePath: string, content: string): string {
    const fullPath = path.join(this.rootDir, relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
    return fullPath;
  }

  public generate(overrides: Omit<CdiConfig, 'rootDir'> = {}): GenerateContainerResult {
    return generateContainer({
      rootDir: this.rootDir,
      ...overrides
    });
  }

  public async generateAndImport<ModuleShape = Record<string, unknown>>(
    overrides: Omit<CdiConfig, 'rootDir'> = {}
  ): Promise<{ readonly result: GenerateContainerResult; readonly mod: ModuleShape }> {
    this.importSeq += 1;
    const output =
      overrides.output ??
      (this.importSeq === 1 ? 'src/cdi-container.gen.ts' : `src/cdi-container-${this.importSeq}.gen.ts`);
    const result = this.generate({ ...overrides, output });
    const mod = (await import(pathToFileURL(result.outputPath).href)) as ModuleShape;
    return { result, mod };
  }

  /**
   * Type-checks all TypeScript source and generated `.gen.ts` files in `src/` under strict compiler flags.
   */
  public assertTypechecksCleanly(extraPaths: Readonly<Record<string, readonly string[]>> = {}): void {
    const tsconfigName = 'tsconfig.tck-check.json';
    const includeDirs = ['src'];
    if (fs.existsSync(path.join(this.rootDir, 'src/.cdi'))) {
      includeDirs.push('src/.cdi');
    }
    if (fs.existsSync(path.join(this.rootDir, '.cdi'))) {
      includeDirs.push('.cdi');
    }
    this.writeFile(
      tsconfigName,
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true,
          verbatimModuleSyntax: true,
          noImplicitOverride: true,
          skipLibCheck: true,
          baseUrl: '.',
          paths: {
            '@sateen/cdi': [CONTAINER_DTS_PATH],
            ...extraPaths
          }
        },
        include: includeDirs
      })
    );
    const cfgPath = path.join(this.rootDir, tsconfigName);
    const cfgFile = ts.readConfigFile(cfgPath, filePath => fs.readFileSync(filePath, 'utf8'));
    const parsedCfg = ts.parseJsonConfigFileContent(cfgFile.config, ts.sys, this.rootDir);
    const program = ts.createProgram(parsedCfg.fileNames, parsedCfg.options);
    const diagnostics = ts.getPreEmitDiagnostics(program);
    if (diagnostics.length > 0) {
      const messages = diagnostics.map(diag => {
        const prefix = diag.file !== undefined ? `${path.relative(this.rootDir, diag.file.fileName)}: ` : '';
        return `${prefix}${ts.flattenDiagnosticMessageText(diag.messageText, '\n')}`;
      });
      throw new Error(`TypeScript diagnostics failed:\n${messages.join('\n')}`);
    }
  }

  public cleanup(): void {
    fs.rmSync(this.rootDir, { recursive: true, force: true });
  }
}
