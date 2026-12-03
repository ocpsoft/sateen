/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeRootPath, resolveWithinBoundary } from '@sateen/cdi/codegen';
import type { DiscoveredPluginAgentManifest } from './project-detector';

/**
 * Category of an installable `@sateen/agent-kit` markdown asset.
 */
export type AgentKitInstallableAssetKind = 'rule' | 'skill';

/**
 * Immutable descriptor for a canonical rule or skill bundled inside `@sateen/agent-kit` or discovered from a plugin's `"sateenAgent"` manifest.
 */
export type AgentKitAssetEntry = {
  /**
   * Stable identifier for the installable asset (for example `'sateen-solid-ioc'` or `'sateen-http'`).
   */
  readonly id: string;

  /**
   * Whether the asset installs into `.agents/rules/` or `.agents/skills/`.
   */
  readonly kind: AgentKitInstallableAssetKind;

  /**
   * Workspace-relative installation path using POSIX separators (for example `'.agents/rules/sateen-solid-ioc.md'`).
   */
  readonly relativeTargetPath: string;

  /**
   * `true` when the asset applies specifically to `@sateen/plugin-angular` workspaces.
   */
  readonly angularOnly: boolean;

  /**
   * Canonical UTF-8 markdown content of the asset.
   */
  readonly content: string;
};

/**
 * Behavioral contract supplying canonical `@sateen/agent-kit` rules, skills, plugin assets, and manifest paths.
 */
export interface AgentKitAssetProvider {
  /**
   * Returns the canonical root directory of the installed `@sateen/agent-kit` package.
   */
  getPackageRoot(): string;

  /**
   * Returns the absolute path to the Antigravity `plugin.json` manifest.
   */
  getPluginManifestPath(): string;

  /**
   * Returns the absolute path to the bundled `mcp_config.json` file.
   */
  getMcpConfigPath(): string;

  /**
   * Returns the combined markdown guardrail summary injected into `AGENTS.md` / `CLAUDE.md` fenced blocks.
   *
   * @param angularEnabled - Whether Angular guardrails should be included.
   * @param discoveredPlugins - Optional installed plugin `"sateenAgent"` manifests discovered in the workspace.
   */
  getAgentsSummaryMarkdown(
    angularEnabled: boolean,
    discoveredPlugins?: readonly DiscoveredPluginAgentManifest[]
  ): string;

  /**
   * Lists the canonical `.agents/rules` and `.agents/skills` entries for a target workspace, including discovered plugin rules and migration playbooks.
   *
   * @param angularEnabled - Whether Angular-specific rules should be included.
   * @param discoveredPlugins - Optional installed plugin `"sateenAgent"` manifests discovered in the workspace.
   */
  listInstallableAssets(
    angularEnabled: boolean,
    discoveredPlugins?: readonly DiscoveredPluginAgentManifest[]
  ): readonly AgentKitAssetEntry[];
}

type BundledAssetSpec = {
  readonly id: string;
  readonly kind: AgentKitInstallableAssetKind;
  readonly sourceRelativePath: string;
  readonly relativeTargetPath: string;
};

const BUNDLED_ASSET_SPECS: readonly BundledAssetSpec[] = [
  {
    id: 'sateen-solid-ioc',
    kind: 'rule',
    sourceRelativePath: 'rules/sateen-solid-ioc.md',
    relativeTargetPath: '.agents/rules/sateen-solid-ioc.md'
  },
  {
    id: 'sateen-test-deployment',
    kind: 'rule',
    sourceRelativePath: 'rules/sateen-test-deployment.md',
    relativeTargetPath: '.agents/rules/sateen-test-deployment.md'
  },
  {
    id: 'sateen-design-feature',
    kind: 'skill',
    sourceRelativePath: 'skills/sateen-design-feature/SKILL.md',
    relativeTargetPath: '.agents/skills/sateen-design-feature/SKILL.md'
  },
  {
    id: 'sateen-setup',
    kind: 'skill',
    sourceRelativePath: 'skills/sateen-setup/SKILL.md',
    relativeTargetPath: '.agents/skills/sateen-setup/SKILL.md'
  },
  {
    id: 'sateen-phased-refactoring',
    kind: 'skill',
    sourceRelativePath: 'skills/sateen-phased-refactoring/SKILL.md',
    relativeTargetPath: '.agents/skills/sateen-phased-refactoring/SKILL.md'
  },
  {
    id: 'sateen-phased-refactoring-pure-ts',
    kind: 'skill',
    sourceRelativePath: 'skills/sateen-phased-refactoring/references/migrate-pure-ts.md',
    relativeTargetPath: '.agents/skills/sateen-phased-refactoring/references/migrate-pure-ts.md'
  },
  {
    id: 'sateen-tdd-test-deployment',
    kind: 'skill',
    sourceRelativePath: 'skills/sateen-tdd-test-deployment/SKILL.md',
    relativeTargetPath: '.agents/skills/sateen-tdd-test-deployment/SKILL.md'
  }
];

const ANGULAR_FALLBACK_RULE_MARKDOWN = [
  '# `@sateen/plugin-angular` Rules (Fallback)',
  '',
  '`@sateen/plugin-angular` is not currently installed in `node_modules`. Install `@sateen/plugin-angular` and re-run `npx sateen-agents init` to sync the full plugin-owned Angular rules and Strangler-Fig migration playbook.',
  '',
  '- Keep domain contracts framework-free (pure TypeScript `interface`s—no Angular `InjectionToken` or `@Injectable` in domain libraries).',
  '- Leave local component UI state and signals inside Angular components; use CDI for shared domain services, I/O seams, and scoped lifecycles.',
  '- Use `provideTestDeployment(deployment)` (`@sateen/plugin-angular/testing`) with stateful `@Alternative()` fakes in `TestBed` instead of manual mock objects.',
  ''
].join('\n');

const DEFAULT_PACKAGE_ROOT = normalizeRootPath(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));

/**
 * Reads canonical markdown rules, skills, and plugin manifests shipped inside `@sateen/agent-kit` and merges dynamically discovered plugin `"sateenAgent"` assets.
 */
export class BundledAgentKitAssetRepository implements AgentKitAssetProvider {
  private readonly packageRoot: string;

  /**
   * Creates an asset repository rooted at the `@sateen/agent-kit` package directory.
   *
   * @param packageRoot - Optional override for the `@sateen/agent-kit` package root directory.
   */
  public constructor(packageRoot: string = DEFAULT_PACKAGE_ROOT) {
    this.packageRoot = normalizeRootPath(packageRoot);
  }

  /**
   * Returns the canonical package root directory.
   */
  public getPackageRoot(): string {
    return this.packageRoot;
  }

  /**
   * Returns the canonical path to `plugin.json`.
   */
  public getPluginManifestPath(): string {
    return resolveWithinBoundary(this.packageRoot, 'plugin.json', [this.packageRoot]);
  }

  /**
   * Returns the canonical path to `mcp_config.json`.
   */
  public getMcpConfigPath(): string {
    return resolveWithinBoundary(this.packageRoot, 'mcp_config.json', [this.packageRoot]);
  }

  /**
   * Reads `rules/AGENTS.md` and appends active installed plugin rule references when applicable.
   *
   * @param angularEnabled - Whether Angular guardrails should be included.
   * @param discoveredPlugins - Optional installed plugin `"sateenAgent"` manifests discovered in the workspace.
   */
  public getAgentsSummaryMarkdown(
    angularEnabled: boolean,
    discoveredPlugins: readonly DiscoveredPluginAgentManifest[] = []
  ): string {
    const summaryPath = resolveWithinBoundary(this.packageRoot, 'rules/AGENTS.md', [this.packageRoot]);
    const baseSummary = fs.readFileSync(summaryPath, 'utf8').trim();

    const activeRuleIds = new Set<string>();
    for (const plugin of discoveredPlugins) {
      if (plugin.id === 'angular' && !angularEnabled) {
        continue;
      }
      if (plugin.rulePath !== undefined) {
        activeRuleIds.add(plugin.id);
      }
    }
    if (angularEnabled) {
      activeRuleIds.add('angular');
    }

    if (activeRuleIds.size === 0) {
      return baseSummary;
    }

    const sortedIds = [...activeRuleIds].sort((left, right) => left.localeCompare(right));
    const formattedPaths = sortedIds.map(id => `\`.agents/rules/sateen-${id}.md\``).join(', ');
    return `${baseSummary}\n\n## Installed Plugin Rules\n- Active plugin rule packs: ${formattedPaths}.`;
  }

  /**
   * Loads core bundled assets plus rule and migration playbook assets from discovered `"sateenAgent"` plugins (with Angular fallback when `angularEnabled` is `true` without `@sateen/plugin-angular` installed).
   *
   * @param angularEnabled - Whether Angular-specific rules should be included.
   * @param discoveredPlugins - Optional installed plugin `"sateenAgent"` manifests discovered in the workspace.
   */
  public listInstallableAssets(
    angularEnabled: boolean,
    discoveredPlugins: readonly DiscoveredPluginAgentManifest[] = []
  ): readonly AgentKitAssetEntry[] {
    const entries: AgentKitAssetEntry[] = [];
    for (const spec of BUNDLED_ASSET_SPECS) {
      const sourcePath = resolveWithinBoundary(this.packageRoot, spec.sourceRelativePath, [this.packageRoot]);
      entries.push({
        id: spec.id,
        kind: spec.kind,
        relativeTargetPath: spec.relativeTargetPath,
        angularOnly: false,
        content: fs.readFileSync(sourcePath, 'utf8')
      });
    }

    let hasAngularRule = false;
    for (const plugin of discoveredPlugins) {
      const isAngularPlugin = plugin.id === 'angular';
      if (isAngularPlugin && !angularEnabled) {
        continue;
      }
      if (plugin.rulePath !== undefined) {
        const safeRulePath = resolveWithinBoundary(plugin.packageRoot, plugin.rulePath, [plugin.packageRoot]);
        entries.push({
          id: `sateen-${plugin.id}`,
          kind: 'rule',
          relativeTargetPath: `.agents/rules/sateen-${plugin.id}.md`,
          angularOnly: isAngularPlugin,
          content: fs.readFileSync(safeRulePath, 'utf8')
        });
        if (isAngularPlugin) {
          hasAngularRule = true;
        }
      }
      if (plugin.migratePath !== undefined) {
        const safeMigratePath = resolveWithinBoundary(plugin.packageRoot, plugin.migratePath, [plugin.packageRoot]);
        entries.push({
          id: `sateen-migrate-${plugin.id}`,
          kind: 'skill',
          relativeTargetPath: `.agents/skills/sateen-phased-refactoring/references/migrate-${plugin.id}.md`,
          angularOnly: isAngularPlugin,
          content: fs.readFileSync(safeMigratePath, 'utf8')
        });
      }
    }

    if (angularEnabled && !hasAngularRule) {
      entries.push({
        id: 'sateen-angular',
        kind: 'rule',
        relativeTargetPath: '.agents/rules/sateen-angular.md',
        angularOnly: true,
        content: ANGULAR_FALLBACK_RULE_MARKDOWN
      });
    }

    return entries;
  }
}
