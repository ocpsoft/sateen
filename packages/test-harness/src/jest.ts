/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import { createTestInjectTsTransformer, type TestInjectTransformOptions } from './transform/test-inject-transformer';

/**
 * Unique `ts-jest` AST transformer cache-key identifier for `@sateen/test-harness/jest`.
 */
export const name = 'sateen-test-harness-jest';

/**
 * Monotonic `ts-jest` AST transformer cache-key version number for `@sateen/test-harness/jest`.
 */
export const version = 1;

/**
 * Programmatic `ts-jest` custom AST transformer descriptor returned by {@link createTestJestTransformer}.
 */
export type TestJestTransformerDescriptor = {
  /**
   * Transformer cache-key identifier.
   */
  readonly name: string;

  /**
   * Transformer cache-key version.
   */
  readonly version: number;

  /**
   * Creates a TypeScript `before` `TransformerFactory` rewriting zero-token `inject<Interface>()` calls in test files.
   */
  readonly factory: (
    compilerInstance?: unknown,
    transformerConfig?: TestInjectTransformOptions
  ) => ts.TransformerFactory<ts.SourceFile>;
};

/**
 * `ts-jest` custom AST transformer factory entry point (`astTransformers.before`).
 *
 * @param _compilerInstance - Optional `ts-jest` compiler instance (unused).
 * @param transformerConfig - Optional file inclusion filter.
 */
/* @__NO_SIDE_EFFECTS__ */
export function factory(
  _compilerInstance?: unknown,
  transformerConfig?: TestInjectTransformOptions
): ts.TransformerFactory<ts.SourceFile> {
  return createTestInjectTsTransformer(transformerConfig);
}

/**
 * Returns a programmatic `ts-jest` transformer descriptor enabling pure-interface `inject<Interface>()` calls in Jest tests.
 *
 * @example
 * ```ts
 * // jest.config.ts
 * export default {
 *   transform: {
 *     '^.+\\.tsx?$': ['ts-jest', { astTransformers: { before: ['@sateen/test-harness/jest'] } }]
 *   }
 * };
 * ```
 */
/* @__NO_SIDE_EFFECTS__ */
export function createTestJestTransformer(): TestJestTransformerDescriptor {
  return {
    name,
    version,
    factory
  };
}

export type { TestInjectTransformOptions } from './transform/test-inject-transformer';
export { createTestInjectTsTransformer } from './transform/test-inject-transformer';
