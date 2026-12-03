/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { defineConfig } from 'tsup';

const entries = {
  index: 'src/index.ts',
  builders: 'src/builders.ts',
  'builders/application': 'src/builders/application-builder.ts',
  'builders/browser': 'src/builders/browser-builder.ts',
  'builders/dev-server': 'src/builders/dev-server-builder.ts',
  'builders/webpack-loader': 'src/builders/cdi-pre-ngtsc-loader.ts',
  codegen: 'src/codegen.ts',
  jest: 'src/jest.ts',
  testing: 'src/testing.ts',
  vite: 'src/vite.ts',
  zone: 'src/zone.ts'
};

export default defineConfig([
  {
    entry: entries,
    format: ['esm'],
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: true,
    target: 'es2022',
    external: ['@angular/core', '@sateen/cdi', '@sateen/cdi/codegen', '@sateen/test-harness', 'typescript']
  },
  {
    entry: entries,
    format: ['cjs'],
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: false,
    shims: true,
    target: 'es2022',
    outExtension() {
      return { js: '.cjs' };
    },
    external: ['@angular/core', '@sateen/cdi', '@sateen/cdi/codegen', '@sateen/test-harness', 'typescript']
  }
]);
