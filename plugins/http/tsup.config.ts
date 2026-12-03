/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { defineConfig } from 'tsup';

const externalDeps = ['@sateen/cdi', 'node:http', 'node:net'];

export default defineConfig([
  {
    entry: {
      index: 'src/index.ts',
      testing: 'src/testing.ts'
    },
    format: ['esm'],
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: true,
    target: 'es2022',
    external: externalDeps
  },
  {
    entry: {
      index: 'src/index.ts',
      testing: 'src/testing.ts'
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
    external: externalDeps
  }
]);
