/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: {
      index: 'src/index.ts',
      codegen: 'src/codegen.ts'
    },
    format: ['esm'],
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: true,
    target: 'es2022',
    external: ['@sateen/cdi', '@sateen/cdi/codegen', 'typescript']
  },
  {
    entry: {
      index: 'src/index.ts',
      codegen: 'src/codegen.ts'
    },
    format: ['cjs'],
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: false,
    target: 'es2022',
    outExtension() {
      return { js: '.cjs' };
    },
    external: ['@sateen/cdi', '@sateen/cdi/codegen', 'typescript']
  }
]);
