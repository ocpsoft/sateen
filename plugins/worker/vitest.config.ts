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
        replacement: path.resolve(dirname, '../../packages/cdi/src/index.ts')
      },
      {
        find: /^@sateen\/cdi\/builder$/,
        replacement: path.resolve(dirname, '../../packages/cdi/src/builder.ts')
      },
      {
        find: /^@sateen\/cdi\/codegen$/,
        replacement: path.resolve(dirname, '../../packages/cdi/src/codegen.ts')
      },
      {
        find: /^@sateen\/cdi\/ts-plugin$/,
        replacement: path.resolve(dirname, '../../packages/cdi/src/ts-plugin.ts')
      },
      {
        find: /^@sateen\/test-harness$/,
        replacement: path.resolve(dirname, '../../packages/test-harness/src/index.ts')
      },
      {
        find: /^@sateen\/plugin-worker$/,
        replacement: path.resolve(dirname, 'src/index.ts')
      },
      {
        find: /^@sateen\/plugin-worker\/codegen$/,
        replacement: path.resolve(dirname, 'src/codegen.ts')
      },
      {
        find: /^@sateen\/plugin-worker\/testing$/,
        replacement: path.resolve(dirname, 'src/testing.ts')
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
      exclude: ['**/*.test.ts', 'src/codegen/worker-codegen-models.ts'],
      reporter: ['text', 'json-summary', 'json'],
      thresholds: {
        lines: 100,
        functions: 100,
        branches: 100,
        statements: 100
      }
    }
  }
});
