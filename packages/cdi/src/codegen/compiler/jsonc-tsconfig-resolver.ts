/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type {
  ResolveDefaultOutputDirOptions,
  ResolvedTsConfigMetadata,
  ResolveProjectConfigOptions,
  TsConfigResolver
} from '../models/compiler-models';
import { canonicalizeWorkspacePath, normalizeRootPath, resolveWithinBoundary } from '../security-paths';

type RawCompilerOptions = {
  readonly baseUrl?: unknown;
  readonly paths?: unknown;
  readonly moduleResolution?: unknown;
  readonly rootDir?: unknown;
};

type RawTsConfigJson = {
  readonly extends?: unknown;
  readonly compilerOptions?: RawCompilerOptions;
  readonly references?: readonly { readonly path?: unknown }[];
};

type AccumulatedCompilerConfig = {
  baseUrlDir?: string;
  paths?: Readonly<Record<string, readonly string[]>>;
  pathsOriginDir?: string;
  moduleResolution?: string;
  configuredRootDir?: string;
};

function isExistingFile(filePath: string): boolean {
  return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
}

function isExistingDirectory(dirPath: string): boolean {
  return fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
}

function skipComment(input: string, index: number): number {
  if (input[index] === '/' && input[index + 1] === '/') {
    let end = index + 2;
    while (end < input.length && input[end] !== '\n') {
      end += 1;
    }
    return end;
  }
  if (input[index] === '/' && input[index + 1] === '*') {
    const closeIdx = input.indexOf('*/', index + 2);
    return closeIdx === -1 ? input.length : closeIdx + 2;
  }
  return index;
}

function isTrailingComma(input: string, fromIndex: number): boolean {
  let cursor = fromIndex;
  while (cursor < input.length) {
    const ch = input[cursor];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      cursor += 1;
      continue;
    }
    const afterComment = skipComment(input, cursor);
    if (afterComment > cursor) {
      cursor = afterComment;
      continue;
    }
    break;
  }
  const nextChar = input[cursor];
  return nextChar === '}' || nextChar === ']';
}

function stripJsoncCommentsAndTrailingCommas(input: string): string {
  const chunks: string[] = [];
  let index = 0;

  while (index < input.length) {
    const ch = input[index];
    if (ch === '"') {
      let end = index + 1;
      while (end < input.length) {
        const strCh = input[end];
        if (strCh === '\\') {
          end += 2;
          continue;
        }
        end += 1;
        if (strCh === '"') {
          break;
        }
      }
      chunks.push(input.slice(index, end));
      index = end;
      continue;
    }

    const afterComment = skipComment(input, index);
    if (afterComment > index) {
      index = afterComment;
      continue;
    }

    if (ch === ',' && isTrailingComma(input, index + 1)) {
      index += 1;
      continue;
    }

    chunks.push(ch);
    index += 1;
  }

  return chunks.join('');
}

function readJsoncConfigFile(filePath: string): RawTsConfigJson {
  try {
    const rawText = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(stripJsoncCommentsAndTrailingCommas(rawText)) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as RawTsConfigJson;
    }
    return {};
  } catch {
    return {};
  }
}

function expandConfigDir(value: string, leafConfigDir: string): string {
  return value.replace(/\$\{configDir\}/g, leafConfigDir);
}

function resolveRelativeExtendsPath(fromConfigDir: string, spec: string): string | undefined {
  const baseTarget = path.resolve(fromConfigDir, spec);
  if (isExistingFile(baseTarget)) {
    return canonicalizeWorkspacePath(baseTarget);
  }
  const withJsonExt = `${baseTarget}.json`;
  if (!baseTarget.endsWith('.json') && isExistingFile(withJsonExt)) {
    return canonicalizeWorkspacePath(withJsonExt);
  }
  if (isExistingDirectory(baseTarget)) {
    const dirConfig = path.join(baseTarget, 'tsconfig.json');
    if (isExistingFile(dirConfig)) {
      return canonicalizeWorkspacePath(dirConfig);
    }
  }
  return undefined;
}

function resolvePackageExtendsPath(fromConfigDir: string, spec: string): string | undefined {
  const localRequire = createRequire(path.join(fromConfigDir, '__tsconfig__.json'));
  for (const candidate of [spec, `${spec}.json`]) {
    try {
      return canonicalizeWorkspacePath(localRequire.resolve(candidate));
    } catch {
      // Continue trying package.json "tsconfig" or root tsconfig.json conventions.
    }
  }
  try {
    const pkgJsonPath = localRequire.resolve(`${spec}/package.json`);
    const pkgDir = path.dirname(pkgJsonPath);
    const rawPkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { readonly tsconfig?: unknown };
    if (typeof rawPkg.tsconfig === 'string') {
      return canonicalizeWorkspacePath(path.resolve(pkgDir, rawPkg.tsconfig));
    }
  } catch {
    // Package either does not exist or does not expose ./package.json; try ./tsconfig.json below.
  }
  try {
    return canonicalizeWorkspacePath(localRequire.resolve(`${spec}/tsconfig.json`));
  } catch {
    return undefined;
  }
}

function resolveExtendsTarget(fromConfigDir: string, rawSpec: string, leafConfigDir: string): string | undefined {
  const spec = expandConfigDir(rawSpec, leafConfigDir);
  if (spec.startsWith('.') || path.isAbsolute(spec)) {
    return resolveRelativeExtendsPath(fromConfigDir, spec);
  }
  return resolvePackageExtendsPath(fromConfigDir, spec);
}

function extractExtendsList(rawExtends: unknown): readonly string[] {
  if (typeof rawExtends === 'string') {
    return [rawExtends];
  }
  if (Array.isArray(rawExtends)) {
    return rawExtends.filter((item): item is string => typeof item === 'string');
  }
  return [];
}

function normalizePathsRecord(
  rawPaths: Record<string, unknown>,
  leafConfigDir: string
): Readonly<Record<string, readonly string[]>> {
  const normalized: Record<string, readonly string[]> = {};
  for (const [pattern, rawTargets] of Object.entries(rawPaths)) {
    if (Array.isArray(rawTargets)) {
      normalized[pattern] = rawTargets
        .filter((entry): entry is string => typeof entry === 'string')
        .map(entry => expandConfigDir(entry, leafConfigDir));
    }
  }
  return normalized;
}

function resolveReferenceCandidate(baseDir: string, refPath: string): string | undefined {
  const resolved = path.resolve(baseDir, refPath);
  const candidateFile = isExistingDirectory(resolved) ? path.join(resolved, 'tsconfig.json') : resolved;
  return isExistingFile(candidateFile) ? canonicalizeWorkspacePath(candidateFile) : undefined;
}

/**
 * Zero-dependency JSONC `tsconfig.json` resolver supporting `//` and `/* ... *\/` comments, trailing commas,
 * relative/package/array `"extends"`, `${configDir}`, Solution-Style `"references"`, and `rootDir`-aware `.cdi` output resolution.
 */
export class JsoncTsConfigResolver implements TsConfigResolver {
  /**
   * Loads and merges `tsconfig.json` metadata (`paths`, `baseUrlDir`, `prefersJsExtension`, and `configuredRootDir`) for `rootDir`.
   *
   * @param rootDir - Workspace project root directory.
   * @param options - Optional explicit `tsconfigPath` and workspace boundary `allowedRoots`.
   */
  public resolveProjectConfig(rootDir: string, options?: ResolveProjectConfigOptions): ResolvedTsConfigMetadata {
    const normalizedRoot = normalizeRootPath(rootDir);
    const allowedRoots = options?.allowedRoots ?? [normalizedRoot];
    const candidate =
      options?.tsconfigPath !== undefined
        ? resolveWithinBoundary(normalizedRoot, options.tsconfigPath, allowedRoots)
        : path.join(normalizedRoot, 'tsconfig.json');

    if (!isExistingFile(candidate)) {
      return {
        paths: {},
        baseUrlDir: normalizedRoot,
        prefersJsExtension: false
      };
    }

    const effectiveConfigPath = this.resolveEffectiveConfigPath(candidate);
    const leafConfigDir = path.dirname(effectiveConfigPath);
    const accumulated: AccumulatedCompilerConfig = {};
    this.mergeConfigRecursive(effectiveConfigPath, leafConfigDir, new Set<string>(), accumulated);

    const mrLower = accumulated.moduleResolution?.toLowerCase();
    const prefersJsExtension = mrLower === 'node16' || mrLower === 'nodenext';
    const baseUrlDir = accumulated.baseUrlDir ?? accumulated.pathsOriginDir ?? leafConfigDir;
    const paths = accumulated.paths ?? {};

    return {
      effectiveConfigPath,
      paths,
      baseUrlDir,
      prefersJsExtension,
      ...(accumulated.configuredRootDir !== undefined ? { configuredRootDir: accumulated.configuredRootDir } : {})
    };
  }

  /**
   * Resolves Solution-Style `tsconfig.json` files (`"files": [], "references": [...]` without `"compilerOptions"`)
   * to their primary non-test referenced configuration (or the first existing referenced configuration).
   *
   * @param candidatePath - Candidate `tsconfig.json` file path.
   */
  public resolveEffectiveConfigPath(candidatePath: string): string {
    const canonicalCandidate = canonicalizeWorkspacePath(candidatePath);
    const raw = readJsoncConfigFile(canonicalCandidate);
    if (raw.compilerOptions !== undefined || !Array.isArray(raw.references)) {
      return canonicalCandidate;
    }

    const baseDir = path.dirname(canonicalCandidate);
    const existingRefs: string[] = [];
    for (const ref of raw.references) {
      if (typeof ref.path === 'string') {
        const resolvedRef = resolveReferenceCandidate(baseDir, ref.path);
        if (resolvedRef !== undefined) {
          existingRefs.push(resolvedRef);
        }
      }
    }

    const primaryRef = existingRefs.find(refPath => !/\.(?:spec|test)\./i.test(path.basename(refPath)));
    return primaryRef ?? existingRefs[0] ?? canonicalCandidate;
  }

  /**
   * Computes the default `.cdi` output directory inside `rootDir` (`<configuredRootDir>/.cdi` when `compilerOptions.rootDir`
   * resolves within `rootDir`, otherwise `<commonAncestorWithinProject(scanEntries)>/.cdi`).
   *
   * @param rootDir - Workspace project root directory.
   * @param options - Optional `scanEntries` and `tsconfigPath`.
   */
  public resolveDefaultOutputDir(rootDir: string, options?: ResolveDefaultOutputDirOptions): string {
    const projectRoot = normalizeRootPath(rootDir);
    const resolvedConfig = this.resolveProjectConfig(projectRoot, {
      tsconfigPath: options?.tsconfigPath
    });

    const configuredRoot = resolvedConfig.configuredRootDir;
    if (
      configuredRoot !== undefined &&
      (configuredRoot === projectRoot || configuredRoot.startsWith(`${projectRoot}${path.sep}`))
    ) {
      return path.join(configuredRoot, '.cdi');
    }

    const rawEntries = options?.scanEntries;
    const effectiveEntries = rawEntries !== undefined && rawEntries.length > 0 ? rawEntries : ['src'];
    const segmentLists: string[][] = [];

    for (const entry of effectiveEntries) {
      const resolvedEntry = resolveWithinBoundary(projectRoot, entry, [projectRoot]);
      const dirPath =
        resolvedEntry.endsWith('.ts') || isExistingFile(resolvedEntry) ? path.dirname(resolvedEntry) : resolvedEntry;
      const rel = path.relative(projectRoot, dirPath);
      segmentLists.push(rel === '' ? [] : rel.split(path.sep));
    }

    const commonPrefix = [...segmentLists[0]];
    for (let idx = 1; idx < segmentLists.length; idx += 1) {
      const candidateSegs = segmentLists[idx];
      const maxLen = Math.min(commonPrefix.length, candidateSegs.length);
      let matchLen = 0;
      while (matchLen < maxLen && commonPrefix[matchLen] === candidateSegs[matchLen]) {
        matchLen += 1;
      }
      commonPrefix.length = matchLen;
    }

    const ancestorDir = commonPrefix.length === 0 ? projectRoot : path.join(projectRoot, ...commonPrefix);
    return path.join(ancestorDir, '.cdi');
  }

  private mergeConfigRecursive(
    configFilePath: string,
    leafConfigDir: string,
    visited: Set<string>,
    accumulated: AccumulatedCompilerConfig
  ): void {
    const canonicalFile = canonicalizeWorkspacePath(configFilePath);
    if (visited.has(canonicalFile) || !isExistingFile(canonicalFile)) {
      return;
    }
    visited.add(canonicalFile);

    const raw = readJsoncConfigFile(canonicalFile);
    const configDir = path.dirname(canonicalFile);

    for (const extSpec of extractExtendsList(raw.extends)) {
      const parentPath = resolveExtendsTarget(configDir, extSpec, leafConfigDir);
      if (parentPath !== undefined) {
        this.mergeConfigRecursive(parentPath, leafConfigDir, visited, accumulated);
      }
    }

    const co = raw.compilerOptions;
    if (co === undefined) {
      return;
    }

    if (typeof co.baseUrl === 'string') {
      accumulated.baseUrlDir = canonicalizeWorkspacePath(
        path.resolve(configDir, expandConfigDir(co.baseUrl, leafConfigDir))
      );
    }
    if (typeof co.paths === 'object' && co.paths !== null && !Array.isArray(co.paths)) {
      accumulated.paths = normalizePathsRecord(co.paths as Record<string, unknown>, leafConfigDir);
      accumulated.pathsOriginDir = configDir;
    }
    if (typeof co.moduleResolution === 'string') {
      accumulated.moduleResolution = co.moduleResolution;
    }
    if (typeof co.rootDir === 'string') {
      accumulated.configuredRootDir = canonicalizeWorkspacePath(
        path.resolve(configDir, expandConfigDir(co.rootDir, leafConfigDir))
      );
    }
  }
}
