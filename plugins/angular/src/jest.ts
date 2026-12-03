/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import {
  AngularConsumerTransformer,
  type AngularPreErasureTransformerOptions
} from './transform/angular-consumer-transformer';
import { type AngularTransformCatalog, createAngularTransformCatalog } from './transform/angular-transform-catalog';

/**
 * Unique `ts-jest` AST transformer cache-key identifier for `@sateen/plugin-angular/jest`.
 */
export const name = 'sateen-angular-jest';

/**
 * Monotonic `ts-jest` AST transformer cache-key version number for `@sateen/plugin-angular/jest`.
 */
export const version = 1;

const sharedCatalogsByRoot = new Map<string, AngularTransformCatalog>();

/**
 * Narrow structural representation of `ts-jest`'s `ConfigSet` exposed on `TsCompilerInstance`.
 */
export type TsJestConfigSetLike = {
  /**
   * Jest project `rootDir` configured on `ConfigSet`.
   */
  readonly rootDir?: string;

  /**
   * Working directory fallback configured on `ConfigSet`.
   */
  readonly cwd?: string;
};

/**
 * Narrow structural representation of `ts-jest` / `jest-preset-angular`'s `TsCompilerInstance` passed to `factory(...)`.
 */
export type TsJestCompilerInstanceLike = {
  /**
   * Active TypeScript `ts.Program` when running in typechecked (`isolatedModules: false`) mode.
   */
  readonly program?: ts.Program;

  /**
   * Active `ts-jest` configuration set providing project root paths.
   */
  readonly configSet?: TsJestConfigSetLike;
};

/**
 * Programmatic `ts-jest` custom AST transformer descriptor returned by {@link createAngularJestTransformer}.
 */
export type AngularJestTransformerDescriptor = {
  /**
   * Transformer cache-key identifier.
   */
  readonly name: string;

  /**
   * Transformer cache-key version.
   */
  readonly version: number;

  /**
   * Creates a TypeScript `before` `TransformerFactory` for `compilerInstance`.
   */
  readonly factory: (
    compilerInstance?: TsJestCompilerInstanceLike,
    transformerConfig?: AngularPreErasureTransformerOptions
  ) => ts.TransformerFactory<ts.SourceFile>;
};

/**
 * Entry inside `astTransformers.before` in a `ts-jest` / `jest-preset-angular` configuration object.
 */
export type TsJestBeforeTransformerEntry =
  | string
  | {
      /**
       * Module specifier or filesystem path of the AST transformer.
       */
      readonly path: string;

      /**
       * Custom options passed as the second argument to `factory(compilerInstance, options)`.
       */
      readonly options?: Readonly<Record<string, unknown>>;
    };

/**
 * `astTransformers` configuration block accepted by `ts-jest` and `jest-preset-angular`.
 */
export type TsJestAstTransformersConfig = {
  /**
   * Pre-type-erasure (`before`) TypeScript AST transformers.
   */
  readonly before?: readonly TsJestBeforeTransformerEntry[];

  /**
   * Post-emit (`after`) TypeScript AST transformers.
   */
  readonly after?: readonly TsJestBeforeTransformerEntry[];

  /**
   * Declaration (`afterDeclarations`) TypeScript AST transformers.
   */
  readonly afterDeclarations?: readonly TsJestBeforeTransformerEntry[];
};

/**
 * Transform entry value inside Jest's `transform` configuration map.
 */
export type JestTransformEntryValue = string | readonly [string, Readonly<Record<string, unknown>>];

/**
 * Structural subset of a Jest `Config` object accepted by {@link withCdiJestConfig}.
 */
export type JestConfigLike = Readonly<Record<string, unknown>> & {
  /**
   * Jest regex-to-transformer mapping (`{ '^.+\\.(ts|mjs|js|html)$': 'jest-preset-angular' }`).
   */
  readonly transform?: Readonly<Record<string, JestTransformEntryValue>>;
};

/**
 * Options accepted by {@link withCdiJestConfig}.
 */
export type WithCdiJestConfigOptions = {
  /**
   * Module specifier registered inside `astTransformers.before` (defaults to `'@sateen/plugin-angular/jest'`).
   */
  readonly transformerPath?: string;

  /**
   * Optional custom {@link AngularPreErasureTransformerOptions} forwarded to `factory(...)` via `{ path, options }`.
   */
  readonly transformerOptions?: AngularPreErasureTransformerOptions;

  /**
   * Default preset module used when `jestConfig.transform` contains no TypeScript entry (defaults to `'jest-preset-angular'`).
   */
  readonly defaultPreset?: string;
};

function resolveCatalogForJest(
  resolvedRootDir: string | undefined,
  mergedOptions: AngularPreErasureTransformerOptions
): AngularTransformCatalog {
  if (mergedOptions.catalog !== undefined) {
    return mergedOptions.catalog;
  }
  const canShareRootCatalog =
    resolvedRootDir !== undefined &&
    mergedOptions.contracts === undefined &&
    mergedOptions.genericBeans === undefined &&
    mergedOptions.componentPointcuts === undefined;
  if (!canShareRootCatalog) {
    return createAngularTransformCatalog({ ...mergedOptions, rootDir: resolvedRootDir });
  }
  const existing = sharedCatalogsByRoot.get(resolvedRootDir);
  if (existing !== undefined) {
    return existing;
  }
  const created = createAngularTransformCatalog({ ...mergedOptions, rootDir: resolvedRootDir });
  sharedCatalogsByRoot.set(resolvedRootDir, created);
  return created;
}

/**
 * `ts-jest` and `jest-preset-angular` `astTransformers.before` factory rewriting CDI pure-interface and generic
 * `inject(...)`, `injectLazy(...)`, and `injectLazySignal(...)` call sites and `@Component` pointcuts in `TestBed` suites.
 *
 * @param compilerInstance - Active `ts-jest` compiler instance (`program` + `configSet`).
 * @param transformerConfig - Optional per-transformer configuration passed from `jest.config.ts`.
 */
/* @__NO_SIDE_EFFECTS__ */
export function factory(
  compilerInstance?: TsJestCompilerInstanceLike,
  transformerConfig?: AngularPreErasureTransformerOptions
): ts.TransformerFactory<ts.SourceFile> {
  const mergedOptions: AngularPreErasureTransformerOptions = {
    ...transformerConfig,
    program: transformerConfig?.program ?? compilerInstance?.program
  };
  const resolvedRootDir =
    mergedOptions.rootDir ?? compilerInstance?.configSet?.rootDir ?? compilerInstance?.configSet?.cwd;
  const catalog = resolveCatalogForJest(resolvedRootDir, mergedOptions);
  return new AngularConsumerTransformer({
    ...mergedOptions,
    rootDir: resolvedRootDir,
    catalog
  }).createTransformerFactory({ program: mergedOptions.program });
}

/**
 * Creates a pre-configured `ts-jest` custom AST transformer descriptor bound to `baseOptions`.
 *
 * @param baseOptions - Base {@link AngularPreErasureTransformerOptions} merged into every `factory(...)` invocation.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createAngularJestTransformer(
  baseOptions?: AngularPreErasureTransformerOptions
): AngularJestTransformerDescriptor {
  return {
    name,
    version,
    factory: (compilerInstance, perCallConfig) =>
      factory(compilerInstance, {
        ...baseOptions,
        ...perCallConfig
      })
  };
}

function isTsJestRunnerName(runner: string): boolean {
  return runner.includes('jest-preset-angular') || runner.includes('ts-jest');
}

function hasExistingTransformerEntry(beforeList: readonly TsJestBeforeTransformerEntry[], targetPath: string): boolean {
  return beforeList.some(entry => (typeof entry === 'string' ? entry === targetPath : entry.path === targetPath));
}

/**
 * Augmented Jest configuration returned by {@link withCdiJestConfig}.
 */
export type WithCdiJestConfigResult<ConfigType extends JestConfigLike> = Omit<ConfigType, 'transform'> & {
  /**
   * Jest regex-to-transformer mapping with `@sateen/plugin-angular/jest` registered in `astTransformers.before`.
   */
  readonly transform: Readonly<Record<string, JestTransformEntryValue>>;
};

/**
 * Augments a Jest configuration (`jest-preset-angular` or `ts-jest`) by registering `@sateen/plugin-angular/jest`
 * inside `astTransformers.before` across all TypeScript transform entries without duplicating existing registrations.
 *
 * @param jestConfig - Base Jest configuration object.
 * @param options - Optional custom transformer module path, transformer options, and fallback preset name.
 */
/* @__NO_SIDE_EFFECTS__ */
export function withCdiJestConfig<ConfigType extends JestConfigLike>(
  jestConfig: ConfigType,
  options?: WithCdiJestConfigOptions
): WithCdiJestConfigResult<ConfigType> {
  const targetPath = options?.transformerPath ?? '@sateen/plugin-angular/jest';
  const entryToInsert: TsJestBeforeTransformerEntry =
    options?.transformerOptions !== undefined
      ? { path: targetPath, options: options.transformerOptions as Readonly<Record<string, unknown>> }
      : targetPath;

  const existingTransform = jestConfig.transform ?? {};
  const nextTransform: Record<string, JestTransformEntryValue> = {};
  let matchedAnyTsRunner = false;

  for (const [pattern, rawEntry] of Object.entries(existingTransform)) {
    const runnerName = typeof rawEntry === 'string' ? rawEntry : rawEntry[0];
    if (!isTsJestRunnerName(runnerName)) {
      nextTransform[pattern] = rawEntry;
      continue;
    }
    matchedAnyTsRunner = true;
    const runnerOpts: Readonly<Record<string, unknown>> = typeof rawEntry === 'string' ? {} : rawEntry[1];
    const existingAst = (runnerOpts.astTransformers as TsJestAstTransformersConfig | undefined) ?? {};
    const existingBefore = existingAst.before ?? [];
    const nextBefore = hasExistingTransformerEntry(existingBefore, targetPath)
      ? existingBefore
      : [...existingBefore, entryToInsert];
    nextTransform[pattern] = [
      runnerName,
      {
        ...runnerOpts,
        astTransformers: {
          ...existingAst,
          before: nextBefore
        }
      }
    ];
  }

  if (!matchedAnyTsRunner) {
    const defaultPreset = options?.defaultPreset ?? 'jest-preset-angular';
    nextTransform['^.+\\.(ts|mjs|js|html)$'] = [
      defaultPreset,
      {
        astTransformers: {
          before: [entryToInsert]
        }
      }
    ];
  }

  return {
    ...jestConfig,
    transform: nextTransform
  };
}
