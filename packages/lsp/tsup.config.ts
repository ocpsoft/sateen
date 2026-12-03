/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: {
      index: 'src/index.ts',
      server: 'src/server.ts',
      cli: 'src/cli.ts'
    },
    format: ['esm'],
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: true,
    treeshake: true,
    target: 'es2022',
    external: ['@sateen/cdi', '@sateen/cdi/codegen', '@sateen/cdi/ts-plugin']
  },
  {
    entry: {
      index: 'src/index.ts',
      server: 'src/server.ts',
      cli: 'src/cli.ts'
    },
    format: ['cjs'],
    outExtension: () => ({ js: '.cjs' }),
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: false,
    treeshake: true,
    target: 'es2022',
    external: ['@sateen/cdi', '@sateen/cdi/codegen', '@sateen/cdi/ts-plugin']
  }
]);
