/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: {
      index: 'src/index.ts',
      plugin: 'src/plugin.ts',
      runtime: 'src/runtime.ts',
      server: 'src/server.ts',
      cli: 'src/cli.ts'
    },
    format: ['esm'],
    dts: false,
    sourcemap: true,
    clean: false,
    treeshake: true
  },
  {
    entry: {
      plugin: 'src/plugin.ts'
    },
    format: ['cjs'],
    outExtension: () => ({ js: '.cjs' }),
    noExternal: ['@sateen/cdi'],
    shims: true,
    splitting: false,
    dts: false,
    sourcemap: true,
    clean: false,
    treeshake: true
  }
]);
