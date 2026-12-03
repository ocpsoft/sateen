/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { defineConfig } from 'tsup';

function rewriteCoreIndexImport(targetSpecifier: string) {
  return {
    name: 'rewrite-core-index-import',
    setup(build: {
      onResolve(options: { filter: RegExp }, callback: () => { path: string; external: boolean }): void;
    }): void {
      build.onResolve({ filter: /^\.\.\/index$/ }, () => ({
        path: targetSpecifier,
        external: true
      }));
    }
  };
}

export default defineConfig([
  {
    entry: {
      index: 'src/index.ts',
      codegen: 'src/codegen.ts',
      bundler: 'src/bundler.ts',
      cli: 'src/cli.ts',
      'ts-plugin': 'src/ts-plugin.ts'
    },
    format: ['esm'],
    dts: false,
    sourcemap: true,
    clean: false,
    treeshake: true
  },
  {
    entry: {
      builder: 'src/builder.ts'
    },
    format: ['esm'],
    splitting: false,
    dts: false,
    sourcemap: true,
    clean: false,
    treeshake: true,
    esbuildPlugins: [rewriteCoreIndexImport('./index.js')]
  },
  {
    entry: {
      builder: 'src/builder.ts'
    },
    format: ['cjs'],
    outExtension: () => ({ js: '.cjs' }),
    splitting: false,
    dts: false,
    sourcemap: true,
    clean: false,
    treeshake: true,
    esbuildPlugins: [rewriteCoreIndexImport('./index.cjs')]
  },
  {
    entry: {
      index: 'src/index.ts',
      codegen: 'src/codegen.ts',
      bundler: 'src/bundler.ts',
      cli: 'src/cli.ts'
    },
    format: ['cjs'],
    outExtension: () => ({ js: '.cjs' }),
    define: {
      'import.meta.url': 'importMetaNodeUrl'
    },
    banner: {
      js: 'const importMetaNodeUrl = require("node:url").pathToFileURL(__filename).href;'
    },
    dts: false,
    sourcemap: true,
    clean: false,
    treeshake: true
  },
  {
    entry: {
      'ts-plugin': 'src/ts-plugin.ts'
    },
    format: ['cjs'],
    outExtension: () => ({ js: '.cjs' }),
    define: {
      'import.meta.url': 'importMetaNodeUrl'
    },
    banner: {
      js: 'const importMetaNodeUrl = require("node:url").pathToFileURL(__filename).href;'
    },
    splitting: false,
    dts: false,
    sourcemap: true,
    clean: false,
    treeshake: false,
    footer: {
      js: [
        'const __cdiExports = module.exports;',
        'const __cdiFactory = typeof __cdiExports === "function" ? __cdiExports : __cdiExports.default;',
        'if (typeof __cdiFactory === "function") {',
        '  for (const __k of Object.keys(__cdiExports)) {',
        '    if (__k !== "length" && __k !== "name" && __k !== "prototype") {',
        '      __cdiFactory[__k] = __cdiExports[__k];',
        '    }',
        '  }',
        '  __cdiFactory.default = __cdiFactory;',
        '  module.exports = __cdiFactory;',
        '}'
      ].join('\n')
    }
  }
]);
