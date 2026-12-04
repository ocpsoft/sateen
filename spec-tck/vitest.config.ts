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
const workspaceRoot = path.resolve(dirname, '..');

export default defineConfig({
  root: workspaceRoot,
  resolve: {
    alias: [
      {
        find: /^@vitest\/coverage-v8$/,
        replacement: require.resolve('@vitest/coverage-v8')
      },
      {
        find: /^@sateen\/cdi$/,
        replacement: path.resolve(workspaceRoot, 'packages/cdi/src/index.ts')
      },
      {
        find: /^@sateen\/cdi\/builder$/,
        replacement: path.resolve(workspaceRoot, 'packages/cdi/src/builder.ts')
      },
      {
        find: /^@sateen\/cdi\/codegen$/,
        replacement: path.resolve(workspaceRoot, 'packages/cdi/src/codegen.ts')
      },
      {
        find: /^@sateen\/cdi\/bundler$/,
        replacement: path.resolve(workspaceRoot, 'packages/cdi/src/bundler.ts')
      },
      {
        find: /^@sateen\/cdi\/cli$/,
        replacement: path.resolve(workspaceRoot, 'packages/cdi/src/cli.ts')
      },
      {
        find: /^@sateen\/cdi\/ts-plugin$/,
        replacement: path.resolve(workspaceRoot, 'packages/cdi/src/ts-plugin.ts')
      },
      {
        find: /^@sateen\/test-harness$/,
        replacement: path.resolve(workspaceRoot, 'packages/test-harness/src/index.ts')
      },
      {
        find: /^@sateen\/test-harness\/vitest$/,
        replacement: path.resolve(workspaceRoot, 'packages/test-harness/src/vitest.ts')
      },
      {
        find: /^@sateen\/mcp$/,
        replacement: path.resolve(workspaceRoot, 'packages/mcp/src/index.ts')
      },
      {
        find: /^@sateen\/mcp\/plugin$/,
        replacement: path.resolve(workspaceRoot, 'packages/mcp/src/plugin.ts')
      },
      {
        find: /^@sateen\/mcp\/runtime$/,
        replacement: path.resolve(workspaceRoot, 'packages/mcp/src/runtime.ts')
      },
      {
        find: /^@sateen\/mcp\/server$/,
        replacement: path.resolve(workspaceRoot, 'packages/mcp/src/server.ts')
      },
      {
        find: /^@sateen\/mcp\/cli$/,
        replacement: path.resolve(workspaceRoot, 'packages/mcp/src/cli.ts')
      },
      {
        find: /^@sateen\/lsp$/,
        replacement: path.resolve(workspaceRoot, 'packages/lsp/src/index.ts')
      },
      {
        find: /^@sateen\/lsp\/server$/,
        replacement: path.resolve(workspaceRoot, 'packages/lsp/src/server.ts')
      },
      {
        find: /^@sateen\/lsp\/cli$/,
        replacement: path.resolve(workspaceRoot, 'packages/lsp/src/cli.ts')
      }
    ]
  },
  test: {
    environment: 'node',
    testTimeout: 120000,
    hookTimeout: 120000,
    teardownTimeout: 120000,
    pool: 'forks',
    poolOptions: {
      forks: {
        maxForks: process.env.CI ? 2 : undefined
      }
    },
    include: [
      'spec-tck/src/**/*.test.ts',
      'packages/test-harness/tests/**/*.test.ts',
      'packages/lsp/tests/**/*.test.ts'
    ],
    coverage: {
      provider: 'v8',
      reportsDirectory: path.resolve(dirname, 'coverage'),
      all: true,
      include: [
        'packages/cdi/src/**/*.ts',
        'packages/test-harness/src/**/*.ts',
        'packages/mcp/src/**/*.ts',
        'packages/lsp/src/**/*.ts'
      ],
      exclude: [
        '**/*.test.ts',
        'packages/cdi/src/types.ts',
        'packages/cdi/src/types/**/*.ts',
        'packages/cdi/src/codegen/models.ts',
        'packages/cdi/src/codegen/models/**/*.ts',
        'packages/cdi/src/codegen/graph/*-types.ts',
        'packages/test-harness/src/loaders/module-import-strategy.ts',
        'packages/mcp/src/models.ts',
        'packages/mcp/src/models/**/*.ts',
        'packages/lsp/src/models.ts',
        'packages/lsp/src/models/**/*.ts'
      ],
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
