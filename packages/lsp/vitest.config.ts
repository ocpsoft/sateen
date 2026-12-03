/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const require = createRequire(import.meta.url);
const dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@vitest\/coverage-v8$/,
        replacement: require.resolve('@vitest/coverage-v8', {
          paths: [path.resolve(dirname, '../../spec-tck')]
        })
      },
      {
        find: /^@sateen\/cdi$/,
        replacement: path.resolve(dirname, '../cdi/src/index.ts')
      },
      {
        find: /^@sateen\/cdi\/codegen$/,
        replacement: path.resolve(dirname, '../cdi/src/codegen.ts')
      },
      {
        find: /^@sateen\/cdi\/ts-plugin$/,
        replacement: path.resolve(dirname, '../cdi/src/ts-plugin.ts')
      },
      {
        find: /^@sateen\/test-harness$/,
        replacement: path.resolve(dirname, '../test-harness/src/index.ts')
      }
    ]
  },
  test: {
    environment: 'node',
    testTimeout: 30000,
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reportsDirectory: path.resolve(dirname, 'coverage'),
      all: true,
      include: ['src/**/*.ts'],
      exclude: ['**/*.test.ts', 'src/models.ts', 'src/models/**/*.ts'],
      reporter: ['text', 'json-summary'],
      thresholds: {
        lines: 100,
        functions: 100,
        branches: 100,
        statements: 100
      }
    }
  }
});
