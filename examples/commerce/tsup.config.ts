/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts'
  },
  tsconfig: 'tsconfig.app.json',
  format: ['esm'],
  dts: true,
  sourcemap: true,
  clean: true,
  treeshake: true
});
