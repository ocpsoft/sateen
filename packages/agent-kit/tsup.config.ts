/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: {
      index: 'src/index.ts',
      cli: 'src/cli.ts'
    },
    format: ['esm'],
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: true,
    target: 'es2022',
    external: ['@sateen/cdi', '@sateen/cdi/codegen']
  },
  {
    entry: {
      index: 'src/index.ts',
      cli: 'src/cli.ts'
    },
    format: ['cjs'],
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: false,
    target: 'es2022',
    define: {
      'import.meta.url': 'importMetaNodeUrl'
    },
    banner: {
      js: 'const importMetaNodeUrl = require("node:url").pathToFileURL(__filename).href;'
    },
    outExtension() {
      return { js: '.cjs' };
    },
    external: ['@sateen/cdi', '@sateen/cdi/codegen']
  }
]);
