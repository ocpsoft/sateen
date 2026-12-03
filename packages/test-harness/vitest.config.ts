/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@sateen/cdi/codegen': path.resolve(__dirname, '../cdi/src/codegen.ts'),
      '@sateen/cdi/bundler': path.resolve(__dirname, '../cdi/src/bundler.ts'),
      '@sateen/cdi/ts-plugin': path.resolve(__dirname, '../cdi/src/ts-plugin.ts'),
      '@sateen/cdi': path.resolve(__dirname, '../cdi/src/index.ts')
    }
  },
  test: {
    environment: 'node',
    testTimeout: 30000,
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/loaders/module-import-strategy.ts']
    }
  }
});
