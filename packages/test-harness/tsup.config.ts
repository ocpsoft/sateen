/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: {
      index: 'src/index.ts',
      vitest: 'src/vitest.ts'
    },
    external: ['vitest'],
    format: ['esm'],
    dts: false,
    sourcemap: true,
    clean: false,
    treeshake: true
  },
  {
    entry: {
      index: 'src/index.ts'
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
      vitest: 'src/vitest.ts'
    },
    external: ['vitest'],
    format: ['cjs'],
    outExtension: () => ({ js: '.cjs' }),
    dts: false,
    sourcemap: true,
    clean: false,
    treeshake: true
  }
]);
