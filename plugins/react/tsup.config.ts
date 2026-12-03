/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: {
      index: 'src/index.ts',
      testing: 'src/testing.ts'
    },
    tsconfig: 'tsconfig.build.json',
    format: ['esm'],
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: true,
    target: 'es2022',
    external: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', '@sateen/cdi', '@sateen/test-harness']
  },
  {
    entry: {
      index: 'src/index.ts',
      testing: 'src/testing.ts'
    },
    tsconfig: 'tsconfig.build.json',
    format: ['cjs'],
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: false,
    target: 'es2022',
    outExtension() {
      return { js: '.cjs' };
    },
    external: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', '@sateen/cdi', '@sateen/test-harness']
  }
]);
