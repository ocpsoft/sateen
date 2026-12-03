/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isTransformableTestFile,
  type TestInjectTransformOptions,
  transformTestInjectSource
} from './transform/test-inject-transformer';

/**
 * Transform output returned by {@link SateenTestVitePlugin.transform}.
 */
export type TestViteTransformResult = {
  /**
   * Rewritten TypeScript source text.
   */
  readonly code: string;

  /**
   * Source map placeholder (`null` because source line offsets are preserved except for the prepended import).
   */
  readonly map: null;
};

/**
 * Vite and Vitest pre-erasure plugin contract returned by {@link sateenTestPlugin}.
 */
export interface SateenTestVitePlugin {
  /**
   * Unique Vite plugin identifier (`'sateen-test-harness'`).
   */
  readonly name: string;

  /**
   * Executes prior to Vite's built-in `esbuild` TypeScript type erasure.
   */
  readonly enforce: 'pre';

  /**
   * Rewrites zero-token `inject<Interface>()` and `inject<Repository<User>>()` calls inside test files before type erasure.
   *
   * @param code - Raw TypeScript module source text.
   * @param id - Vite module identifier / file path.
   */
  transform(code: string, id: string): TestViteTransformResult | null;
}

/**
 * Creates a zero-overhead Vite / Vitest plugin that enables pure TypeScript interface and parameterized generic
 * injection inside test cases (`inject<PaymentGateway>()`, `inject<Repository<User>>()`) without manual `defineContract` tokens.
 *
 * @param options - Optional file inclusion filter (defaults to `*.test.ts`, `*.test.tsx`, `*.spec.ts`, and `*.spec.tsx`).
 *
 * @example
 * ```ts
 * // vitest.config.ts
 * import { sateenTestPlugin } from '@sateen/test-harness/vite';
 * import { defineConfig } from 'vitest/config';
 *
 * export default defineConfig({
 *   plugins: [sateenTestPlugin()]
 * });
 * ```
 */
/* @__NO_SIDE_EFFECTS__ */
export function sateenTestPlugin(options?: TestInjectTransformOptions): SateenTestVitePlugin {
  return {
    name: 'sateen-test-harness',
    enforce: 'pre',
    transform(code: string, id: string): TestViteTransformResult | null {
      if (!isTransformableTestFile(id, options)) {
        return null;
      }
      const rewritten = transformTestInjectSource(code, id.split('?')[0]);
      return rewritten === null ? null : { code: rewritten, map: null };
    }
  };
}

export type { TestInjectTransformOptions } from './transform/test-inject-transformer';
export { isTransformableTestFile, transformTestInjectSource } from './transform/test-inject-transformer';
