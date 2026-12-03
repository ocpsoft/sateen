/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { CdiSecurityError } from '@sateen/cdi';
import { normalizeRootPath, resolveWithinBoundary } from '@sateen/cdi/codegen';

/**
 * Resolved `"sateenAgent"` manifest discovered from an installed plugin's `package.json`.
 */
export type DiscoveredPluginAgentManifest = {
  /**
   * npm package name declaring the `"sateenAgent"` field (for example `'@sateen/plugin-angular'`).
   */
  readonly packageName: string;

  /**
   * Validated lowercase slug used for target asset filenames (`sateen-<id>.md` and `migrate-<id>.md`).
   */
  readonly id: string;

  /**
   * Canonical absolute root directory of the resolved plugin package.
   */
  readonly packageRoot: string;

  /**
   * Canonical absolute path to the plugin's always-on rule markdown file, when declared.
   */
  readonly rulePath?: string;

  /**
   * Canonical absolute path to the plugin's Strangler-Fig migration playbook markdown file, when declared.
   */
  readonly migratePath?: string;
};

/**
 * Behavioral contract inspecting a target workspace directory to detect framework capabilities and plugin `"sateenAgent"` manifests.
 */
export interface WorkspaceFeatureDetector {
  /**
   * Returns `true` when the workspace at `rootDir` declares `@angular/core` in its `package.json`.
   *
   * @param rootDir - Workspace root directory path.
   */
  isAngularWorkspace(rootDir: string): boolean;

  /**
   * Discovers installed dependencies in `<rootDir>/package.json` whose resolved `package.json` declares a `"sateenAgent"` manifest.
   *
   * @param rootDir - Workspace root directory path.
   */
  discoverPluginAgentManifests(rootDir: string): readonly DiscoveredPluginAgentManifest[];
}

type PackageJsonManifestShape = {
  readonly dependencies?: unknown;
  readonly devDependencies?: unknown;
  readonly peerDependencies?: unknown;
  readonly sateenAgent?: unknown;
};

const SAFE_PACKAGE_NAME_RE = /^(?:@[A-Za-z0-9-~][A-Za-z0-9-._~]*\/)?[A-Za-z0-9-~][A-Za-z0-9-._~]*$/;
const SAFE_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasPackageKey(record: unknown, packageName: string): boolean {
  return isPlainRecord(record) && Object.hasOwn(record, packageName);
}

function readPackageJsonObject(packageJsonPath: string): PackageJsonManifestShape | undefined {
  if (!fs.existsSync(packageJsonPath)) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as unknown;
    return isPlainRecord(parsed) ? (parsed as PackageJsonManifestShape) : undefined;
  } catch {
    return undefined;
  }
}

function collectDeclaredDependencyNames(pkg: PackageJsonManifestShape): readonly string[] {
  const names = new Set<string>();
  for (const field of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies]) {
    if (!isPlainRecord(field)) {
      continue;
    }
    for (const key of Object.keys(field)) {
      names.add(key);
    }
  }
  return [...names].sort((left, right) => left.localeCompare(right));
}

function findInstalledPackageRoot(rootDir: string, packageName: string): string | undefined {
  const segments = packageName.split('/');
  let current = rootDir;
  for (;;) {
    const candidateDir = path.join(current, 'node_modules', ...segments);
    if (fs.existsSync(path.join(candidateDir, 'package.json'))) {
      return normalizeRootPath(candidateDir);
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function resolvePluginAssetPath(
  packageRoot: string,
  rawPath: unknown,
  packageName: string,
  fieldName: 'rule' | 'migrate'
): string {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new CdiSecurityError(
      `Invalid sateenAgent.${fieldName} path declared by '${packageName}': expected a non-empty relative path.`
    );
  }
  if (path.isAbsolute(rawPath)) {
    throw new CdiSecurityError(
      `Invalid sateenAgent.${fieldName} path '${rawPath}' declared by '${packageName}': absolute paths are forbidden.`
    );
  }
  return resolveWithinBoundary(packageRoot, rawPath, [packageRoot]);
}

function parseSateenAgentManifest(
  packageName: string,
  packageRoot: string,
  rawManifest: unknown
): DiscoveredPluginAgentManifest {
  if (!isPlainRecord(rawManifest)) {
    throw new CdiSecurityError(`Invalid sateenAgent manifest declared by '${packageName}': expected an object.`);
  }
  const id = rawManifest.id;
  if (typeof id !== 'string' || !SAFE_PLUGIN_ID_RE.test(id)) {
    throw new CdiSecurityError(
      `Invalid sateenAgent.id '${String(id)}' declared by '${packageName}': expected a lowercase slug matching /^[a-z0-9][a-z0-9-]*$/.`
    );
  }
  const rulePath =
    rawManifest.rule !== undefined
      ? resolvePluginAssetPath(packageRoot, rawManifest.rule, packageName, 'rule')
      : undefined;
  const migratePath =
    rawManifest.migrate !== undefined
      ? resolvePluginAssetPath(packageRoot, rawManifest.migrate, packageName, 'migrate')
      : undefined;

  return {
    packageName,
    id,
    packageRoot,
    ...(rulePath !== undefined ? { rulePath } : {}),
    ...(migratePath !== undefined ? { migratePath } : {})
  };
}

/**
 * Inspects `<rootDir>/package.json` to detect installed framework packages (such as `@angular/core`) and plugin `"sateenAgent"` manifests.
 */
export class PackageJsonProjectDetector implements WorkspaceFeatureDetector {
  /**
   * Checks `dependencies`, `devDependencies`, and `peerDependencies` in `<rootDir>/package.json` for `@angular/core`.
   *
   * @param rootDir - Workspace root directory path.
   */
  public isAngularWorkspace(rootDir: string): boolean {
    const canonicalRoot = normalizeRootPath(rootDir);
    const packageJsonPath = resolveWithinBoundary(canonicalRoot, 'package.json', [canonicalRoot]);
    const parsed = readPackageJsonObject(packageJsonPath);
    if (parsed === undefined) {
      return false;
    }
    return (
      hasPackageKey(parsed.dependencies, '@angular/core') ||
      hasPackageKey(parsed.devDependencies, '@angular/core') ||
      hasPackageKey(parsed.peerDependencies, '@angular/core')
    );
  }

  /**
   * Scans `dependencies`, `devDependencies`, and `peerDependencies` in `<rootDir>/package.json` and resolves installed packages declaring `"sateenAgent"`.
   *
   * @param rootDir - Workspace root directory path.
   */
  public discoverPluginAgentManifests(rootDir: string): readonly DiscoveredPluginAgentManifest[] {
    const canonicalRoot = normalizeRootPath(rootDir);
    const packageJsonPath = resolveWithinBoundary(canonicalRoot, 'package.json', [canonicalRoot]);
    const rootPkg = readPackageJsonObject(packageJsonPath);
    if (rootPkg === undefined) {
      return [];
    }

    const discovered: DiscoveredPluginAgentManifest[] = [];
    const seenIds = new Map<string, string>();

    for (const packageName of collectDeclaredDependencyNames(rootPkg)) {
      if (!SAFE_PACKAGE_NAME_RE.test(packageName)) {
        continue;
      }
      const packageRoot = findInstalledPackageRoot(canonicalRoot, packageName);
      if (packageRoot === undefined) {
        continue;
      }
      const depPkg = readPackageJsonObject(resolveWithinBoundary(packageRoot, 'package.json', [packageRoot]));
      if (depPkg === undefined || depPkg.sateenAgent === undefined) {
        continue;
      }
      const manifest = parseSateenAgentManifest(packageName, packageRoot, depPkg.sateenAgent);
      const existingOwner = seenIds.get(manifest.id);
      if (existingOwner !== undefined) {
        throw new Error(
          `Duplicate sateenAgent id '${manifest.id}' declared by '${existingOwner}' and '${packageName}'.`
        );
      }
      seenIds.set(manifest.id, packageName);
      discovered.push(manifest);
    }

    return discovered.sort((left, right) => left.id.localeCompare(right.id));
  }
}
