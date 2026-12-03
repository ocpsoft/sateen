/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { ValidatedEntrypointSlice } from '../graph-builder';
import type { SymbolId } from '../models';
import type { BeanSymbolNames } from './symbol-and-import-planner';

const PATH_COLLATOR = new Intl.Collator();

/**
 * Compares generated `.gen.ts` / `.slice.gen.ts` relative paths so base slugs precede numeric collision suffixes (`foo.gen.ts` before `foo-2.gen.ts`).
 *
 * @param left - First bundle-relative `.gen.ts` path.
 * @param right - Second bundle-relative `.gen.ts` path.
 */
export function compareGeneratedRelativePaths(left: string, right: string): number {
  const leftStem = left.replace(/(?:\.slice)?\.gen\.ts$/, '');
  const rightStem = right.replace(/(?:\.slice)?\.gen\.ts$/, '');
  return PATH_COLLATOR.compare(leftStem, rightStem);
}

/**
 * Options passed to {@link ChunkPartitionPlanner.planChunks}.
 */
export type PlanChunksOptions = {
  /**
   * Canonical project root directory used to derive relative folder slugs.
   */
  readonly projectRoot: string;

  /**
   * Optional canonical scan directories or file entries configured for the project.
   */
  readonly scanDirs?: readonly string[];
};

/**
 * Deterministic feature/directory bean partition emitted as `chunks/<slug>.gen.ts`.
 */
export type PlannedBeanChunk = {
  /**
   * Collision-free lowercase kebab-case chunk identifier.
   */
  readonly slug: string;

  /**
   * POSIX-normalized path relative to the `.cdi` output directory (`'chunks/<slug>.gen.ts'`).
   */
  readonly relativePath: string;

  /**
   * Canonical source directory path or `pkg://` module origin backing this chunk.
   */
  readonly bucketKey: string;

  /**
   * Topologically ordered beans belonging to this chunk.
   */
  readonly beans: readonly BeanSymbolNames[];

  /**
   * Lookup set of bean {@link SymbolId}s belonging to this chunk.
   */
  readonly beanIds: ReadonlySet<SymbolId>;
};

/**
 * Deterministic `@ContainerRoot` / `entrypoints` slice descriptor emitted as `slices/<slug>.slice.gen.ts`.
 */
export type PlannedSliceFile = {
  /**
   * Validated slice model from `BeanGraphBuilder`.
   */
  readonly slice: ValidatedEntrypointSlice;

  /**
   * Collision-free lowercase kebab-case slice slug.
   */
  readonly slug: string;

  /**
   * POSIX-normalized path relative to the `.cdi` output directory (`'slices/<slug>.slice.gen.ts'`).
   */
  readonly relativePath: string;
};

/**
 * Partitions validated beans into deterministic per-directory chunks and assigns collision-free slice filenames.
 */
export class ChunkPartitionPlanner {
  /**
   * Groups `orderedBeans` by canonical source directory (or `pkg://` package origin) into deterministic `chunks/<slug>.gen.ts` descriptors.
   *
   * @param orderedBeans - Topologically ordered bean symbol descriptors.
   * @param options - Project root and optional scan root directories.
   */
  public planChunks(orderedBeans: readonly BeanSymbolNames[], options: PlanChunksOptions): readonly PlannedBeanChunk[] {
    const beansByBucket = new Map<string, BeanSymbolNames[]>();
    for (const entry of orderedBeans) {
      const bucketKey = entry.bean.filePath.startsWith('pkg://')
        ? entry.bean.filePath
        : path.dirname(entry.bean.filePath);
      let bucket = beansByBucket.get(bucketKey);
      if (bucket === undefined) {
        bucket = [];
        beansByBucket.set(bucketKey, bucket);
      }
      bucket.push(entry);
    }

    const directoryScanRoots = (options.scanDirs ?? [])
      .filter(entry => !entry.endsWith('.ts'))
      .map(entry => path.resolve(entry))
      .sort((left, right) => right.length - left.length);

    const sortedBucketKeys = [...beansByBucket.keys()].sort(PATH_COLLATOR.compare);
    const usedSlugs = new Set<string>();
    const planned: PlannedBeanChunk[] = [];

    for (const bucketKey of sortedBucketKeys) {
      const baseSlug = this.deriveBaseChunkSlug(bucketKey, options.projectRoot, directoryScanRoots);
      const slug = this.allocateUniqueSlug(baseSlug, usedSlugs);
      const beans = beansByBucket.get(bucketKey) as readonly BeanSymbolNames[];
      planned.push({
        slug,
        relativePath: `chunks/${slug}.gen.ts`,
        bucketKey,
        beans,
        beanIds: new Set(beans.map(entry => entry.bean.id))
      });
    }

    return planned.sort((left, right) => compareGeneratedRelativePaths(left.relativePath, right.relativePath));
  }

  /**
   * Assigns deterministic, collision-free `slices/<slug>.slice.gen.ts` descriptors for all entrypoint slices.
   *
   * @param slices - Validated slices from `ValidatedBeanGraph.slices`.
   */
  public planSlices(slices: readonly ValidatedEntrypointSlice[]): readonly PlannedSliceFile[] {
    const usedSlugs = new Set<string>();
    const planned: PlannedSliceFile[] = [];

    for (const slice of slices) {
      const baseSlug = this.toKebabSlug(slice.name, { fallback: 'slice' });
      const slug = this.allocateUniqueSlug(baseSlug, usedSlugs);
      planned.push({
        slice,
        slug,
        relativePath: `slices/${slug}.slice.gen.ts`
      });
    }

    return planned.sort((left, right) => compareGeneratedRelativePaths(left.relativePath, right.relativePath));
  }

  /**
   * Sanitizes an arbitrary folder, package, or identifier string into lowercase `kebab-case`.
   *
   * @param raw - Unsanitized path or identifier text.
   * @param options - Fallback slug configuration when `raw` contains no ASCII alphanumeric characters.
   */
  public toKebabSlug(raw: string, options: { readonly fallback: string }): string {
    const normalized = raw
      .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return normalized.length > 0 ? normalized : options.fallback;
  }

  private deriveBaseChunkSlug(bucketKey: string, projectRoot: string, directoryScanRoots: readonly string[]): string {
    if (bucketKey.startsWith('pkg://')) {
      return this.toKebabSlug(`spi-${bucketKey.slice('pkg://'.length)}`, { fallback: 'spi' });
    }

    for (const scanRoot of directoryScanRoots) {
      if (bucketKey.startsWith(`${scanRoot}${path.sep}`)) {
        return this.toKebabSlug(path.relative(scanRoot, bucketKey), { fallback: 'chunk' });
      }
    }

    const relToProject = path.relative(projectRoot, bucketKey);
    if (relToProject === '') {
      return 'root';
    }
    if (relToProject === '..' || relToProject.startsWith(`..${path.sep}`)) {
      const namedSegments = relToProject.split(path.sep).filter(seg => seg !== '..');
      return namedSegments.length > 0 ? this.toKebabSlug(`ext-${namedSegments.join('-')}`, { fallback: 'ext' }) : 'ext';
    }
    return this.toKebabSlug(relToProject, { fallback: 'chunk' });
  }

  private allocateUniqueSlug(baseSlug: string, usedSlugs: Set<string>): string {
    let candidate = baseSlug;
    let suffix = 2;
    while (usedSlugs.has(candidate)) {
      candidate = `${baseSlug}-${suffix++}`;
    }
    usedSlugs.add(candidate);
    return candidate;
  }
}
