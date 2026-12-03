/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CdiSecurityError } from '@sateen/cdi';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type AgentKitCliLogger,
  BundledAgentKitAssetRepository,
  checkAgentKitFreshness,
  type DiscoveredPluginAgentManifest,
  installAgentKit,
  PackageJsonProjectDetector,
  runAgentKitCli
} from '../src/index';

class RecordingCliLogger implements AgentKitCliLogger {
  public readonly infoMessages: string[] = [];
  public readonly errorMessages: string[] = [];

  public info(message: string): void {
    this.infoMessages.push(message);
  }

  public error(message: string): void {
    this.errorMessages.push(message);
  }
}

type FakePluginOptions = {
  readonly packageName: string;
  readonly sateenAgent?: unknown;
  readonly ruleContent?: string;
  readonly migrateContent?: string;
  readonly ruleFileRelative?: string;
  readonly migrateFileRelative?: string;
  readonly rawPackageJson?: string;
};

describe('@sateen/agent-kit dynamic sateenAgent plugin discovery', () => {
  const tempDirs: string[] = [];

  function createTempWorkspace(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sateen-agent-plugin-${prefix}-`));
    tempDirs.push(dir);
    return dir;
  }

  function installFakePlugin(nodeModulesRoot: string, options: FakePluginOptions): string {
    const pkgDir = path.join(nodeModulesRoot, 'node_modules', ...options.packageName.split('/'));
    fs.mkdirSync(pkgDir, { recursive: true });
    if (options.rawPackageJson !== undefined) {
      fs.writeFileSync(path.join(pkgDir, 'package.json'), options.rawPackageJson, 'utf8');
    } else {
      const manifest: Record<string, unknown> = {
        name: options.packageName,
        version: '1.0.0'
      };
      if (options.sateenAgent !== undefined) {
        manifest.sateenAgent = options.sateenAgent;
      }
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(manifest, null, 2), 'utf8');
    }

    if (options.ruleContent !== undefined) {
      const ruleFile = path.join(pkgDir, options.ruleFileRelative ?? 'agent/rule.md');
      fs.mkdirSync(path.dirname(ruleFile), { recursive: true });
      fs.writeFileSync(ruleFile, options.ruleContent, 'utf8');
    }
    if (options.migrateContent !== undefined) {
      const migrateFile = path.join(pkgDir, options.migrateFileRelative ?? 'agent/migrate.md');
      fs.mkdirSync(path.dirname(migrateFile), { recursive: true });
      fs.writeFileSync(migrateFile, options.migrateContent, 'utf8');
    }
    return pkgDir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('discovers official and third-party sateenAgent manifests across dependencies, devDependencies, peerDependencies, and hoisted node_modules', () => {
    const monorepoRoot = createTempWorkspace('monorepo');
    const appDir = path.join(monorepoRoot, 'apps', 'storefront');
    fs.mkdirSync(appDir, { recursive: true });

    installFakePlugin(monorepoRoot, {
      packageName: '@sateen/plugin-http',
      sateenAgent: { id: 'http', rule: './agent/rule.md', migrate: './agent/migrate.md' },
      ruleContent: '# HTTP Rules\nKeep req/res at the edge.\n',
      migrateContent: '# HTTP Migration\nWrap routes incrementally.\n'
    });
    installFakePlugin(appDir, {
      packageName: '@sateen/plugin-otel',
      sateenAgent: { id: 'otel', rule: './agent/rule.md' },
      ruleContent: '# OTel Rules\nTrace service boundaries.\n'
    });
    installFakePlugin(appDir, {
      packageName: 'acme-sateen-graphql',
      sateenAgent: { id: 'graphql', rule: './agent/rule.md', migrate: './agent/migrate.md' },
      ruleContent: '# GraphQL Rules\nKeep resolvers thin.\n',
      migrateContent: '# GraphQL Migration\nAdopt DataLoader beans.\n'
    });
    installFakePlugin(appDir, {
      packageName: 'plain-helper-lib',
      ruleContent: undefined
    });
    installFakePlugin(appDir, {
      packageName: 'broken-manifest-lib',
      rawPackageJson: '{ not valid json'
    });
    installFakePlugin(appDir, {
      packageName: 'array-manifest-lib',
      rawPackageJson: JSON.stringify(['not-an-object'])
    });
    installFakePlugin(appDir, {
      packageName: 'migrate-only-plugin',
      sateenAgent: { id: 'legacy-sql', migrate: './agent/migrate.md' },
      migrateContent: '# Legacy SQL Migration\nWrap connection pool via @Produces.\n'
    });

    fs.writeFileSync(
      path.join(appDir, 'package.json'),
      JSON.stringify({
        name: 'storefront',
        dependencies: {
          '@sateen/plugin-http': '^0.1.0',
          'acme-sateen-graphql': '^1.0.0',
          'plain-helper-lib': '^1.0.0',
          'broken-manifest-lib': '^1.0.0',
          'array-manifest-lib': '^1.0.0',
          '../unsafe-dep-key': '1.0.0',
          'not-installed-dep': '^1.0.0'
        },
        devDependencies: {
          '@sateen/plugin-otel': '^0.1.0'
        },
        peerDependencies: {
          'migrate-only-plugin': '^1.0.0'
        }
      }),
      'utf8'
    );

    const detector = new PackageJsonProjectDetector();
    const manifests = detector.discoverPluginAgentManifests(appDir);

    expect(manifests.map(m => m.id)).toEqual(['graphql', 'http', 'legacy-sql', 'otel']);
    expect(manifests.find(m => m.id === 'http')?.rulePath).toMatch(/agent[/\\]rule\.md$/);
    expect(manifests.find(m => m.id === 'http')?.migratePath).toMatch(/agent[/\\]migrate\.md$/);
    expect(manifests.find(m => m.id === 'otel')?.migratePath).toBeUndefined();
    expect(manifests.find(m => m.id === 'legacy-sql')?.rulePath).toBeUndefined();

    const emptyDir = createTempWorkspace('no-pkg');
    expect(detector.discoverPluginAgentManifests(emptyDir)).toEqual([]);
  });

  it('installs and verifies discovered official and third-party plugin rules and migration playbooks idempotently and detects drift', () => {
    const workspaceDir = createTempWorkspace('install-plugins');
    installFakePlugin(workspaceDir, {
      packageName: '@sateen/plugin-angular',
      sateenAgent: { id: 'angular', rule: './agent/rule.md', migrate: './agent/migrate.md' },
      ruleContent: '# Plugin-Owned Angular Rules\nUse pure interfaces.\n',
      migrateContent: '# Angular Strangler-Fig Migration\nLeave local UI signals untouched.\n'
    });
    installFakePlugin(workspaceDir, {
      packageName: 'community-sateen-kafka',
      sateenAgent: { id: 'kafka', rule: './agent/rule.md', migrate: './agent/migrate.md' },
      ruleContent: '# Kafka Plugin Rules\nIsolate consumer offsets.\n',
      migrateContent: '# Kafka Migration\nBridge legacy topics.\n'
    });

    fs.writeFileSync(
      path.join(workspaceDir, 'package.json'),
      JSON.stringify({
        name: 'orders-app',
        dependencies: {
          '@sateen/plugin-angular': '^0.1.0',
          'community-sateen-kafka': '^1.2.0'
        }
      }),
      'utf8'
    );

    const installed = installAgentKit({ rootDir: workspaceDir, agentsMdEnabled: true });
    expect(installed.angularEnabled).toBe(true);
    expect(installed.discoveredPlugins).toEqual(['angular', 'kafka']);
    expect(installed.writtenFiles).toContain('.agents/rules/sateen-angular.md');
    expect(installed.writtenFiles).toContain('.agents/rules/sateen-kafka.md');
    expect(installed.writtenFiles).toContain('.agents/skills/sateen-design-feature/SKILL.md');
    expect(installed.writtenFiles).toContain('.agents/skills/sateen-phased-refactoring/references/migrate-pure-ts.md');
    expect(installed.writtenFiles).toContain('.agents/skills/sateen-phased-refactoring/references/migrate-angular.md');
    expect(installed.writtenFiles).toContain('.agents/skills/sateen-phased-refactoring/references/migrate-kafka.md');

    expect(fs.readFileSync(path.join(workspaceDir, '.agents/rules/sateen-angular.md'), 'utf8')).toBe(
      '# Plugin-Owned Angular Rules\nUse pure interfaces.\n'
    );
    expect(fs.readFileSync(path.join(workspaceDir, '.agents/rules/sateen-kafka.md'), 'utf8')).toBe(
      '# Kafka Plugin Rules\nIsolate consumer offsets.\n'
    );
    expect(fs.readFileSync(path.join(workspaceDir, 'AGENTS.md'), 'utf8')).toContain('.agents/rules/sateen-kafka.md');

    const secondPass = installAgentKit({ rootDir: workspaceDir, agentsMdEnabled: true });
    expect(secondPass.writtenFiles).toEqual([]);
    expect(secondPass.discoveredPlugins).toEqual(['angular', 'kafka']);

    const freshCheck = checkAgentKitFreshness({ rootDir: workspaceDir });
    expect(freshCheck.fresh).toBe(true);
    expect(freshCheck.discoveredPlugins).toEqual(['angular', 'kafka']);

    fs.writeFileSync(
      path.join(workspaceDir, '.agents/skills/sateen-phased-refactoring/references/migrate-kafka.md'),
      '# drifted\n',
      'utf8'
    );
    const driftedCheck = checkAgentKitFreshness({ rootDir: workspaceDir });
    expect(driftedCheck.fresh).toBe(false);
    expect(driftedCheck.staleFiles).toEqual(['.agents/skills/sateen-phased-refactoring/references/migrate-kafka.md']);

    const cliInitLogger = new RecordingCliLogger();
    expect(runAgentKitCli(['init', '--root', workspaceDir], process.cwd(), cliInitLogger)).toBe(0);
    expect(cliInitLogger.infoMessages.join('\n')).toContain('plugins: angular, kafka');

    const cliUpToDateLogger = new RecordingCliLogger();
    expect(runAgentKitCli(['init', '--root', workspaceDir], process.cwd(), cliUpToDateLogger)).toBe(0);
    expect(cliUpToDateLogger.infoMessages.join('\n')).toContain('plugins: angular, kafka');

    const cliCheckLogger = new RecordingCliLogger();
    expect(runAgentKitCli(['--check', '--root', workspaceDir], process.cwd(), cliCheckLogger)).toBe(0);
    expect(cliCheckLogger.infoMessages.join('\n')).toContain('plugins: angular, kafka');

    const noAngularDir = createTempWorkspace('no-angular-override');
    installFakePlugin(noAngularDir, {
      packageName: '@sateen/plugin-angular',
      sateenAgent: { id: 'angular', rule: './agent/rule.md', migrate: './agent/migrate.md' },
      ruleContent: '# Angular\n',
      migrateContent: '# Migrate Angular\n'
    });
    fs.writeFileSync(
      path.join(noAngularDir, 'package.json'),
      JSON.stringify({ dependencies: { '@sateen/plugin-angular': '^0.1.0' } }),
      'utf8'
    );
    const suppressed = installAgentKit({ rootDir: noAngularDir, angularEnabled: false });
    expect(suppressed.angularEnabled).toBe(false);
    expect(suppressed.discoveredPlugins).toEqual([]);
    expect(fs.existsSync(path.join(noAngularDir, '.agents/rules/sateen-angular.md'))).toBe(false);
    expect(
      fs.existsSync(path.join(noAngularDir, '.agents/skills/sateen-phased-refactoring/references/migrate-angular.md'))
    ).toBe(false);
  });

  it('provides clean Angular fallback rules when angularEnabled is true without @sateen/plugin-angular installed', () => {
    const workspaceDir = createTempWorkspace('angular-fallback');
    fs.writeFileSync(
      path.join(workspaceDir, 'package.json'),
      JSON.stringify({ dependencies: { '@angular/core': '^21.0.0' } }),
      'utf8'
    );

    const installed = installAgentKit({ rootDir: workspaceDir, agentsMdEnabled: true });
    expect(installed.angularEnabled).toBe(true);
    expect(installed.discoveredPlugins).toEqual([]);
    expect(installed.writtenFiles).toContain('.agents/rules/sateen-angular.md');

    const fallbackRule = fs.readFileSync(path.join(workspaceDir, '.agents/rules/sateen-angular.md'), 'utf8');
    expect(fallbackRule).toContain('@sateen/plugin-angular');
    expect(fallbackRule).toContain('npx sateen-agents init');

    const agentsMd = fs.readFileSync(path.join(workspaceDir, 'AGENTS.md'), 'utf8');
    expect(agentsMd).toContain('.agents/rules/sateen-angular.md');

    expect(checkAgentKitFreshness({ rootDir: workspaceDir }).fresh).toBe(true);

    const repo = new BundledAgentKitAssetRepository();
    const angularFallbackAssets = repo.listInstallableAssets(true);
    expect(angularFallbackAssets.map(a => a.relativeTargetPath)).toContain('.agents/rules/sateen-angular.md');
    expect(repo.listInstallableAssets(false).map(a => a.relativeTargetPath)).not.toContain(
      '.agents/rules/sateen-angular.md'
    );
  });

  it('rejects path traversal, absolute escapes, invalid slugs, malformed manifests, duplicate plugin IDs, and missing files via resolveWithinBoundary', () => {
    const detector = new PackageJsonProjectDetector();

    const traversalDir = createTempWorkspace('traversal');
    installFakePlugin(traversalDir, {
      packageName: 'evil-traversal-plugin',
      sateenAgent: { id: 'evil', rule: '../../secret.md' }
    });
    fs.writeFileSync(
      path.join(traversalDir, 'package.json'),
      JSON.stringify({ dependencies: { 'evil-traversal-plugin': '1.0.0' } }),
      'utf8'
    );
    expect(() => detector.discoverPluginAgentManifests(traversalDir)).toThrow(CdiSecurityError);

    const absoluteDir = createTempWorkspace('abs-escape');
    installFakePlugin(absoluteDir, {
      packageName: 'evil-abs-plugin',
      sateenAgent: { id: 'evil-abs', migrate: '/etc/passwd' }
    });
    fs.writeFileSync(
      path.join(absoluteDir, 'package.json'),
      JSON.stringify({ dependencies: { 'evil-abs-plugin': '1.0.0' } }),
      'utf8'
    );
    expect(() => detector.discoverPluginAgentManifests(absoluteDir)).toThrow(CdiSecurityError);

    const badSlugDir = createTempWorkspace('bad-slug');
    installFakePlugin(badSlugDir, {
      packageName: 'bad-slug-plugin',
      sateenAgent: { id: '../escape', rule: './agent/rule.md' }
    });
    fs.writeFileSync(
      path.join(badSlugDir, 'package.json'),
      JSON.stringify({ dependencies: { 'bad-slug-plugin': '1.0.0' } }),
      'utf8'
    );
    expect(() => detector.discoverPluginAgentManifests(badSlugDir)).toThrow(CdiSecurityError);

    const badManifestDir = createTempWorkspace('bad-manifest');
    installFakePlugin(badManifestDir, {
      packageName: 'bad-manifest-plugin',
      sateenAgent: 'not-an-object'
    });
    fs.writeFileSync(
      path.join(badManifestDir, 'package.json'),
      JSON.stringify({ dependencies: { 'bad-manifest-plugin': '1.0.0' } }),
      'utf8'
    );
    expect(() => detector.discoverPluginAgentManifests(badManifestDir)).toThrow(CdiSecurityError);

    const badPathTypeDir = createTempWorkspace('bad-path-type');
    installFakePlugin(badPathTypeDir, {
      packageName: 'bad-path-type-plugin',
      sateenAgent: { id: 'badtype', rule: '   ' }
    });
    fs.writeFileSync(
      path.join(badPathTypeDir, 'package.json'),
      JSON.stringify({ dependencies: { 'bad-path-type-plugin': '1.0.0' } }),
      'utf8'
    );
    expect(() => detector.discoverPluginAgentManifests(badPathTypeDir)).toThrow(CdiSecurityError);

    const dupIdDir = createTempWorkspace('dup-id');
    installFakePlugin(dupIdDir, {
      packageName: 'plugin-one',
      sateenAgent: { id: 'shared-id', rule: './agent/rule.md' },
      ruleContent: '# One\n'
    });
    installFakePlugin(dupIdDir, {
      packageName: 'plugin-two',
      sateenAgent: { id: 'shared-id', rule: './agent/rule.md' },
      ruleContent: '# Two\n'
    });
    fs.writeFileSync(
      path.join(dupIdDir, 'package.json'),
      JSON.stringify({ dependencies: { 'plugin-one': '1.0.0', 'plugin-two': '1.0.0' } }),
      'utf8'
    );
    expect(() => detector.discoverPluginAgentManifests(dupIdDir)).toThrow(/Duplicate sateenAgent id 'shared-id'/);

    const repo = new BundledAgentKitAssetRepository();
    const boundaryDir = createTempWorkspace('direct-repo-boundary');
    const escapedManifest: DiscoveredPluginAgentManifest = {
      packageName: 'manual-escape',
      id: 'escaped',
      packageRoot: boundaryDir,
      rulePath: path.resolve(boundaryDir, '../outside.md')
    };
    expect(() => repo.listInstallableAssets(false, [escapedManifest])).toThrow(CdiSecurityError);

    const angularManifestFiltered: DiscoveredPluginAgentManifest = {
      packageName: '@sateen/plugin-angular',
      id: 'angular',
      packageRoot: boundaryDir,
      rulePath: path.join(boundaryDir, 'agent/rule.md')
    };
    expect(repo.listInstallableAssets(false, [angularManifestFiltered]).map(a => a.id)).not.toContain('sateen-angular');
    expect(repo.getAgentsSummaryMarkdown(false, [angularManifestFiltered])).not.toContain('sateen-angular.md');
  });

  it('discovers and installs all 6 official workspace @sateen/plugin-* packages via symlinked node_modules', () => {
    const workspaceDir = createTempWorkspace('official-six');
    const pluginsRoot = path.resolve(import.meta.dirname, '../../../plugins');
    const officialNames = ['angular', 'http', 'otel', 'react', 'resilience', 'worker'] as const;
    const scopeDir = path.join(workspaceDir, 'node_modules', '@sateen');
    fs.mkdirSync(scopeDir, { recursive: true });

    const dependencies: Record<string, string> = {};
    for (const pluginId of officialNames) {
      const pkgName = `@sateen/plugin-${pluginId}`;
      dependencies[pkgName] = 'workspace:*';
      fs.symlinkSync(path.join(pluginsRoot, pluginId), path.join(scopeDir, `plugin-${pluginId}`), 'dir');
    }
    fs.writeFileSync(path.join(workspaceDir, 'package.json'), JSON.stringify({ dependencies }, null, 2), 'utf8');

    const installed = installAgentKit({ rootDir: workspaceDir });
    expect(installed.discoveredPlugins).toEqual([...officialNames]);
    for (const pluginId of officialNames) {
      expect(fs.existsSync(path.join(workspaceDir, `.agents/rules/sateen-${pluginId}.md`))).toBe(true);
      expect(
        fs.existsSync(
          path.join(workspaceDir, `.agents/skills/sateen-phased-refactoring/references/migrate-${pluginId}.md`)
        )
      ).toBe(true);
    }
    expect(checkAgentKitFreshness({ rootDir: workspaceDir }).fresh).toBe(true);
  });
});
