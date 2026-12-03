/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { normalizeRootPath, resolveWithinBoundary } from '@sateen/cdi/codegen';
import { type AgentKitAssetProvider, BundledAgentKitAssetRepository } from './asset-repository';
import { AGENT_KIT_FENCE_START, FencedDocUpdater, type FencedMarkdownSyncer } from './fenced-doc-updater';
import {
  type DiscoveredPluginAgentManifest,
  PackageJsonProjectDetector,
  type WorkspaceFeatureDetector
} from './project-detector';

/**
 * Configuration options accepted by {@link AgentKitInstaller}, {@link installAgentKit}, and {@link checkAgentKitFreshness}.
 */
export type InstallAgentKitOptions = {
  /**
   * Target workspace root directory (defaults to `process.cwd()`).
   */
  readonly rootDir?: string;

  /**
   * Explicit override enabling (`true`) or omitting (`false`) `@sateen/plugin-angular` rules. Auto-detected from `package.json` when omitted.
   */
  readonly angularEnabled?: boolean;

  /**
   * When `true`, inserts or updates a fenced `<!-- sateen:begin -->` block inside `<rootDir>/AGENTS.md`.
   */
  readonly agentsMdEnabled?: boolean;

  /**
   * When `true`, inserts or updates a fenced `<!-- sateen:begin -->` block inside `<rootDir>/CLAUDE.md`.
   */
  readonly claudeMdEnabled?: boolean;
};

/**
 * Summary returned by {@link AgentKitInstaller.install} and {@link installAgentKit}.
 */
export type InstallAgentKitResult = {
  /**
   * Canonical workspace root directory where assets were installed.
   */
  readonly rootDir: string;

  /**
   * Effective Angular rule inclusion state (`true` when `@sateen/plugin-angular` or Angular fallback rules were included).
   */
  readonly angularEnabled: boolean;

  /**
   * Sorted `"sateenAgent"` plugin IDs discovered and synced for this workspace (for example `['angular', 'http']`).
   */
  readonly discoveredPlugins: readonly string[];

  /**
   * Workspace-relative paths of files created or updated during installation.
   */
  readonly writtenFiles: readonly string[];

  /**
   * Workspace-relative paths of files that were already byte-for-byte up to date.
   */
  readonly unchangedFiles: readonly string[];
};

/**
 * Summary returned by {@link AgentKitInstaller.checkFreshness} and {@link checkAgentKitFreshness}.
 */
export type CheckAgentKitFreshnessResult = {
  /**
   * Canonical workspace root directory inspected.
   */
  readonly rootDir: string;

  /**
   * Effective Angular rule inclusion state inspected.
   */
  readonly angularEnabled: boolean;

  /**
   * Sorted `"sateenAgent"` plugin IDs discovered and verified for this workspace.
   */
  readonly discoveredPlugins: readonly string[];

  /**
   * `true` when all expected `.agents/` files and managed markdown sections are present and byte-for-byte current.
   */
  readonly fresh: boolean;

  /**
   * Workspace-relative paths of missing or out-of-date files.
   */
  readonly staleFiles: readonly string[];

  /**
   * Workspace-relative paths of files that matched canonical `@sateen/agent-kit` contents.
   */
  readonly verifiedFiles: readonly string[];
};

type ResolvedWorkspaceContext = {
  readonly rootDir: string;
  readonly angularEnabled: boolean;
  readonly activePlugins: readonly DiscoveredPluginAgentManifest[];
  readonly discoveredPlugins: readonly string[];
};

const MANAGED_DOC_CANDIDATES: ReadonlyArray<{
  readonly fileName: 'AGENTS.md' | 'CLAUDE.md';
  readonly optionKey: 'agentsMdEnabled' | 'claudeMdEnabled';
}> = [
  { fileName: 'AGENTS.md', optionKey: 'agentsMdEnabled' },
  { fileName: 'CLAUDE.md', optionKey: 'claudeMdEnabled' }
];

/**
 * Coordinates workspace feature detection, dynamic `"sateenAgent"` plugin discovery, `.agents/rules` & `.agents/skills` installation, and fenced `AGENTS.md` / `CLAUDE.md` synchronization.
 */
export class AgentKitInstaller {
  /**
   * Creates an installer with injectable asset, project-detection, and markdown-fencing collaborators.
   *
   * @param assets - Provider for bundled `@sateen/agent-kit` and plugin markdown assets.
   * @param detector - Detector for workspace frameworks and installed `"sateenAgent"` plugins.
   * @param docSyncer - Synchronizer for fenced `AGENTS.md` and `CLAUDE.md` blocks.
   */
  public constructor(
    private readonly assets: AgentKitAssetProvider = new BundledAgentKitAssetRepository(),
    private readonly detector: WorkspaceFeatureDetector = new PackageJsonProjectDetector(),
    private readonly docSyncer: FencedMarkdownSyncer = new FencedDocUpdater()
  ) {}

  /**
   * Idempotently installs `.agents/rules/` files, `.agents/skills/` files (including discovered plugin rules and migration playbooks), and optional fenced `AGENTS.md` / `CLAUDE.md` sections into the target workspace.
   *
   * @param options - Optional root directory, Angular toggle, and markdown fence targets.
   */
  public install(options: InstallAgentKitOptions = {}): InstallAgentKitResult {
    const context = this.resolveWorkspaceContext(options);
    const writtenFiles: string[] = [];
    const unchangedFiles: string[] = [];

    for (const asset of this.assets.listInstallableAssets(context.angularEnabled, context.activePlugins)) {
      const targetPath = resolveWithinBoundary(context.rootDir, asset.relativeTargetPath, [context.rootDir]);
      if (fs.existsSync(targetPath) && fs.readFileSync(targetPath, 'utf8') === asset.content) {
        unchangedFiles.push(asset.relativeTargetPath);
        continue;
      }
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, asset.content, 'utf8');
      writtenFiles.push(asset.relativeTargetPath);
    }

    const sectionMarkdown = this.assets.getAgentsSummaryMarkdown(context.angularEnabled, context.activePlugins);
    for (const candidate of MANAGED_DOC_CANDIDATES) {
      if (options[candidate.optionKey] !== true) {
        continue;
      }
      const docPath = resolveWithinBoundary(context.rootDir, candidate.fileName, [context.rootDir]);
      const existing = fs.existsSync(docPath) ? fs.readFileSync(docPath, 'utf8') : undefined;
      const rendered = this.docSyncer.renderManagedDocument(existing, sectionMarkdown);
      if (!rendered.changed) {
        unchangedFiles.push(candidate.fileName);
        continue;
      }
      fs.writeFileSync(docPath, rendered.content, 'utf8');
      writtenFiles.push(candidate.fileName);
    }

    return {
      rootDir: context.rootDir,
      angularEnabled: context.angularEnabled,
      discoveredPlugins: context.discoveredPlugins,
      writtenFiles,
      unchangedFiles
    };
  }

  /**
   * Verifies without mutating disk whether installed `.agents/` rules, skills, discovered plugin assets, and any enabled or previously fenced `AGENTS.md` / `CLAUDE.md` blocks are current.
   *
   * @param options - Optional root directory, Angular toggle, and markdown fence targets.
   */
  public checkFreshness(options: InstallAgentKitOptions = {}): CheckAgentKitFreshnessResult {
    const context = this.resolveWorkspaceContext(options);
    const staleFiles: string[] = [];
    const verifiedFiles: string[] = [];

    for (const asset of this.assets.listInstallableAssets(context.angularEnabled, context.activePlugins)) {
      const targetPath = resolveWithinBoundary(context.rootDir, asset.relativeTargetPath, [context.rootDir]);
      if (fs.existsSync(targetPath) && fs.readFileSync(targetPath, 'utf8') === asset.content) {
        verifiedFiles.push(asset.relativeTargetPath);
      } else {
        staleFiles.push(asset.relativeTargetPath);
      }
    }

    const sectionMarkdown = this.assets.getAgentsSummaryMarkdown(context.angularEnabled, context.activePlugins);
    for (const candidate of MANAGED_DOC_CANDIDATES) {
      const docPath = resolveWithinBoundary(context.rootDir, candidate.fileName, [context.rootDir]);
      const existing = fs.existsSync(docPath) ? fs.readFileSync(docPath, 'utf8') : undefined;
      const shouldVerify = options[candidate.optionKey] === true || existing?.includes(AGENT_KIT_FENCE_START) === true;
      if (!shouldVerify) {
        continue;
      }
      if (this.docSyncer.isDocumentFresh(existing, sectionMarkdown)) {
        verifiedFiles.push(candidate.fileName);
      } else {
        staleFiles.push(candidate.fileName);
      }
    }

    return {
      rootDir: context.rootDir,
      angularEnabled: context.angularEnabled,
      discoveredPlugins: context.discoveredPlugins,
      fresh: staleFiles.length === 0,
      staleFiles,
      verifiedFiles
    };
  }

  private resolveWorkspaceContext(options: InstallAgentKitOptions): ResolvedWorkspaceContext {
    const rootDir = normalizeRootPath(options.rootDir ?? process.cwd());
    const discoveredManifests = this.detector.discoverPluginAgentManifests(rootDir);
    const hasAngularPlugin = discoveredManifests.some(plugin => plugin.id === 'angular');
    const angularEnabled = options.angularEnabled ?? (hasAngularPlugin || this.detector.isAngularWorkspace(rootDir));
    const activePlugins = angularEnabled
      ? discoveredManifests
      : discoveredManifests.filter(plugin => plugin.id !== 'angular');

    return {
      rootDir,
      angularEnabled,
      activePlugins,
      discoveredPlugins: activePlugins.map(plugin => plugin.id)
    };
  }
}

const defaultAssetRepository = new BundledAgentKitAssetRepository();
const defaultInstaller = new AgentKitInstaller(defaultAssetRepository);

/**
 * Installs canonical `@sateen/agent-kit` rules, skills, discovered plugin `"sateenAgent"` assets, and optional fenced markdown sections into a workspace.
 *
 * @param options - Installation options.
 */
export function installAgentKit(options?: InstallAgentKitOptions): InstallAgentKitResult {
  return defaultInstaller.install(options);
}

/**
 * Checks whether installed `@sateen/agent-kit` rules, skills, discovered plugin `"sateenAgent"` assets, and fenced markdown sections in a workspace match the current package versions.
 *
 * @param options - Freshness check options.
 */
export function checkAgentKitFreshness(options?: InstallAgentKitOptions): CheckAgentKitFreshnessResult {
  return defaultInstaller.checkFreshness(options);
}

/**
 * Returns the canonical filesystem path to `@sateen/agent-kit`'s Antigravity `plugin.json` manifest.
 */
export function getAgentKitPluginManifestPath(): string {
  return defaultAssetRepository.getPluginManifestPath();
}

/**
 * Returns the canonical filesystem path to `@sateen/agent-kit`'s bundled `mcp_config.json` file.
 */
export function getAgentKitMcpConfigPath(): string {
  return defaultAssetRepository.getMcpConfigPath();
}
