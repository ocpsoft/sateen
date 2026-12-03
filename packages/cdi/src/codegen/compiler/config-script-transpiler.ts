/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import * as nodeModule from 'node:module';
import type {
  ConfigScriptTranspiler,
  TranspileConfigScriptOptions,
  TsModuleConfigTranspilerOptions
} from '../models/compiler-models';
import { resolveJsTypeScriptApi } from './ts-runtime-loader';

type NodeModuleWithStripTypes = {
  readonly stripTypeScriptTypes?: (code: string) => string;
};

function rewriteStrippedEsmToCommonJs(strippedSource: string): string {
  return strippedSource
    .replace(/^\s*import\s*\{([^}]+)\}\s*from\s*(['"][^'"]+['"])\s*;?/gm, (_match, clause: string, spec: string) => {
      const bindings = clause
        .split(',')
        .map(part => part.trim())
        .filter(Boolean)
        .map(part => part.replace(/\s+as\s+/, ': '))
        .join(', ');
      return `const { ${bindings} } = require(${spec});`;
    })
    .replace(/^\s*import\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*(['"][^'"]+['"])\s*;?/gm, 'const $1 = require($2);')
    .replace(
      /^\s*import\s+([A-Za-z_$][\w$]*)\s+from\s*(['"][^'"]+['"])\s*;?/gm,
      'const $1 = (m => m?.default ?? m)(require($2));'
    )
    .replace(/^\s*export\s+(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=/gm, 'const $1 = exports.$1 =')
    .replace(/^\s*export\s+default\s+/gm, 'exports.default = ');
}

/**
 * Transpiles `sateen.config.ts` configuration modules to CommonJS using `ts.transpileModule` when available,
 * falling back to Node.js `node:module` `stripTypeScriptTypes` + lightweight ESM-to-CommonJS rewriting in TypeScript `7.0` (`tsgo`) environments.
 */
export class TsModuleConfigTranspiler implements ConfigScriptTranspiler {
  /**
   * Creates a configuration script transpiler.
   *
   * @param options - Optional explicit `tsModule`, `moduleRequire`, or `stripTypes` overrides.
   */
  public constructor(private readonly options?: TsModuleConfigTranspilerOptions) {}

  /**
   * Transpiles TypeScript configuration module `sourceText` into executable CommonJS JavaScript code.
   *
   * @param sourceText - Raw `sateen.config.ts` TypeScript source text.
   * @param options - Configuration file path metadata.
   */
  public transpileToCommonJs(sourceText: string, options: TranspileConfigScriptOptions): string {
    try {
      const tsApi = resolveJsTypeScriptApi(this.options?.tsModule, {
        moduleRequire: this.options?.moduleRequire
      });
      return tsApi.transpileModule(sourceText, {
        fileName: options.filePath,
        compilerOptions: {
          module: tsApi.ModuleKind.CommonJS,
          target: tsApi.ScriptTarget.ES2022
        }
      }).outputText;
    } catch (resolutionError) {
      const stripFn =
        this.options?.stripTypes !== undefined
          ? this.options.stripTypes
          : (nodeModule as unknown as NodeModuleWithStripTypes).stripTypeScriptTypes;
      if (typeof stripFn !== 'function') {
        throw resolutionError;
      }
      return rewriteStrippedEsmToCommonJs(stripFn(sourceText));
    }
  }
}
