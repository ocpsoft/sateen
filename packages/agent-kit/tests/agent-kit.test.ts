/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AGENT_KIT_FENCE_END,
  AGENT_KIT_FENCE_START,
  type AgentKitCliLogger,
  AgentKitInstaller,
  BundledAgentKitAssetRepository,
  checkAgentKitFreshness,
  FencedDocUpdater,
  getAgentKitMcpConfigPath,
  getAgentKitPluginManifestPath,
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

describe('@sateen/agent-kit', () => {
  const tempDirs: string[] = [];

  function createTempWorkspace(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sateen-agent-kit-${prefix}-`));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('PackageJsonProjectDetector', () => {
    it('detects @angular/core across dependencies, devDependencies, and peerDependencies and ignores invalid manifests', () => {
      const detector = new PackageJsonProjectDetector();

      const emptyDir = createTempWorkspace('empty');
      expect(detector.isAngularWorkspace(emptyDir)).toBe(false);

      const nonAngularDir = createTempWorkspace('node-only');
      fs.writeFileSync(
        path.join(nonAngularDir, 'package.json'),
        JSON.stringify({ name: 'billing-cli', dependencies: { '@sateen/cdi': '0.1.0' } }),
        'utf8'
      );
      expect(detector.isAngularWorkspace(nonAngularDir)).toBe(false);

      const depAngularDir = createTempWorkspace('ng-dep');
      fs.writeFileSync(
        path.join(depAngularDir, 'package.json'),
        JSON.stringify({ dependencies: { '@angular/core': '^21.0.0' } }),
        'utf8'
      );
      expect(detector.isAngularWorkspace(depAngularDir)).toBe(true);

      const devAngularDir = createTempWorkspace('ng-dev');
      fs.writeFileSync(
        path.join(devAngularDir, 'package.json'),
        JSON.stringify({ devDependencies: { '@angular/core': '^21.0.0' } }),
        'utf8'
      );
      expect(detector.isAngularWorkspace(devAngularDir)).toBe(true);

      const peerAngularDir = createTempWorkspace('ng-peer');
      fs.writeFileSync(
        path.join(peerAngularDir, 'package.json'),
        JSON.stringify({ peerDependencies: { '@angular/core': '>=19.0.0' } }),
        'utf8'
      );
      expect(detector.isAngularWorkspace(peerAngularDir)).toBe(true);

      const arrayPkgDir = createTempWorkspace('array-pkg');
      fs.writeFileSync(path.join(arrayPkgDir, 'package.json'), JSON.stringify(['not-an-object']), 'utf8');
      expect(detector.isAngularWorkspace(arrayPkgDir)).toBe(false);

      const nonObjectDepsDir = createTempWorkspace('bad-deps-field');
      fs.writeFileSync(
        path.join(nonObjectDepsDir, 'package.json'),
        JSON.stringify({ dependencies: 'invalid' }),
        'utf8'
      );
      expect(detector.isAngularWorkspace(nonObjectDepsDir)).toBe(false);

      const malformedDir = createTempWorkspace('malformed-json');
      fs.writeFileSync(path.join(malformedDir, 'package.json'), '{ malformed json', 'utf8');
      expect(detector.isAngularWorkspace(malformedDir)).toBe(false);
    });
  });

  describe('BundledAgentKitAssetRepository', () => {
    it('resolves valid Antigravity plugin.json, mcp_config.json, rules, and skills with Angular filtering', () => {
      const repo = new BundledAgentKitAssetRepository();
      const pluginPath = getAgentKitPluginManifestPath();
      const mcpPath = getAgentKitMcpConfigPath();

      expect(pluginPath).toBe(repo.getPluginManifestPath());
      expect(mcpPath).toBe(repo.getMcpConfigPath());
      expect(fs.existsSync(pluginPath)).toBe(true);
      expect(fs.existsSync(mcpPath)).toBe(true);

      const pluginManifest = JSON.parse(fs.readFileSync(pluginPath, 'utf8')) as {
        readonly name: string;
        readonly displayName: string;
        readonly suggestedPrompts: readonly string[];
      };
      expect(pluginManifest.name).toBe('sateen');
      expect(pluginManifest.displayName).toContain('@sateen');
      expect(pluginManifest.suggestedPrompts.length).toBe(4);

      const mcpManifest = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) as {
        readonly mcpServers: { readonly 'sateen-mcp': { readonly command: string; readonly args: readonly string[] } };
      };
      expect(mcpManifest.mcpServers['sateen-mcp'].command).toBe('npx');
      expect(mcpManifest.mcpServers['sateen-mcp'].args).toContain('sateen-mcp');

      const coreAssets = repo.listInstallableAssets(false);
      expect(coreAssets.map(asset => asset.relativeTargetPath)).toEqual([
        '.agents/rules/sateen-solid-ioc.md',
        '.agents/rules/sateen-test-deployment.md',
        '.agents/skills/sateen-design-feature/SKILL.md',
        '.agents/skills/sateen-setup/SKILL.md',
        '.agents/skills/sateen-phased-refactoring/SKILL.md',
        '.agents/skills/sateen-phased-refactoring/references/migrate-pure-ts.md',
        '.agents/skills/sateen-tdd-test-deployment/SKILL.md'
      ]);

      const angularAssets = repo.listInstallableAssets(true);
      expect(angularAssets.map(asset => asset.relativeTargetPath)).toContain('.agents/rules/sateen-angular.md');

      const coreSection = repo.getAgentsSummaryMarkdown(false);
      const angularSection = repo.getAgentsSummaryMarkdown(true);
      expect(coreSection).toContain('Earn Your Abstraction');
      expect(coreSection).not.toContain('## Installed Plugin Rules');
      expect(angularSection).toContain('## Installed Plugin Rules');
      expect(angularSection).toContain('.agents/rules/sateen-angular.md');

      const customRootRepo = new BundledAgentKitAssetRepository(repo.getPackageRoot());
      expect(customRootRepo.getPackageRoot()).toBe(repo.getPackageRoot());
    });
  });

  describe('FencedDocUpdater', () => {
    it('creates, appends, and updates fenced sections idempotently without mutating surrounding content', () => {
      const updater = new FencedDocUpdater();
      const section = '# Managed Rules\n- Keep services focused.';

      expect(updater.isDocumentFresh(undefined, section)).toBe(false);

      const created = updater.renderManagedDocument(undefined, section);
      expect(created.changed).toBe(true);
      expect(created.content).toBe(`${AGENT_KIT_FENCE_START}\n${section}\n${AGENT_KIT_FENCE_END}\n`);
      expect(updater.isDocumentFresh(created.content, section)).toBe(true);

      const fromBlank = updater.renderManagedDocument('   \n  ', section);
      expect(fromBlank.changed).toBe(true);
      expect(fromBlank.content).toBe(created.content);

      const userDoc = '# Team Handbook\n\nAlways write tests first.\n';
      const appended = updater.renderManagedDocument(userDoc, section);
      expect(appended.changed).toBe(true);
      expect(appended.content).toContain('# Team Handbook\n\nAlways write tests first.\n\n<!-- sateen:begin -->');
      expect(updater.isDocumentFresh(appended.content, section)).toBe(true);

      const withTrailingNotes = `${appended.content}\n## Release Checklist\n- Tag semver release.\n`;
      const updatedSection = '# Managed Rules\n- Prefer TestDeployment over mocks.';
      expect(updater.isDocumentFresh(withTrailingNotes, updatedSection)).toBe(false);

      const updated = updater.renderManagedDocument(withTrailingNotes, updatedSection);
      expect(updated.changed).toBe(true);
      expect(updated.content).toContain('# Team Handbook');
      expect(updated.content).toContain('- Prefer TestDeployment over mocks.');
      expect(updated.content).not.toContain('- Keep services focused.');
      expect(updated.content).toContain('## Release Checklist\n- Tag semver release.\n');
      expect(updater.isDocumentFresh(updated.content, updatedSection)).toBe(true);

      const secondPass = updater.renderManagedDocument(updated.content, updatedSection);
      expect(secondPass.changed).toBe(false);
      expect(secondPass.content).toBe(updated.content);

      const reversedFences = `${AGENT_KIT_FENCE_END}\norphaned\n${AGENT_KIT_FENCE_START}`;
      const repaired = updater.renderManagedDocument(reversedFences, section);
      expect(repaired.changed).toBe(true);
      expect(repaired.content).toContain(`${reversedFences}\n\n${AGENT_KIT_FENCE_START}`);
    });
  });

  describe('AgentKitInstaller', () => {
    it('installs rules, skills, and fenced AGENTS.md/CLAUDE.md files idempotently and verifies freshness', () => {
      const workspaceDir = createTempWorkspace('installer');
      fs.writeFileSync(
        path.join(workspaceDir, 'package.json'),
        JSON.stringify({ dependencies: { '@angular/core': '^21.0.0' } }),
        'utf8'
      );
      fs.writeFileSync(path.join(workspaceDir, 'AGENTS.md'), '# Existing Project Guidelines\n', 'utf8');

      const initialCheck = checkAgentKitFreshness({ rootDir: workspaceDir, agentsMdEnabled: true });
      expect(initialCheck.fresh).toBe(false);
      expect(initialCheck.angularEnabled).toBe(true);
      expect(initialCheck.staleFiles).toContain('.agents/rules/sateen-angular.md');
      expect(initialCheck.staleFiles).toContain('AGENTS.md');

      const firstInstall = installAgentKit({
        rootDir: workspaceDir,
        agentsMdEnabled: true,
        claudeMdEnabled: true
      });
      expect(firstInstall.angularEnabled).toBe(true);
      expect(firstInstall.unchangedFiles).toEqual([]);
      expect(firstInstall.writtenFiles).toEqual([
        '.agents/rules/sateen-solid-ioc.md',
        '.agents/rules/sateen-test-deployment.md',
        '.agents/skills/sateen-design-feature/SKILL.md',
        '.agents/skills/sateen-setup/SKILL.md',
        '.agents/skills/sateen-phased-refactoring/SKILL.md',
        '.agents/skills/sateen-phased-refactoring/references/migrate-pure-ts.md',
        '.agents/skills/sateen-tdd-test-deployment/SKILL.md',
        '.agents/rules/sateen-angular.md',
        'AGENTS.md',
        'CLAUDE.md'
      ]);

      const agentsContent = fs.readFileSync(path.join(workspaceDir, 'AGENTS.md'), 'utf8');
      expect(agentsContent).toContain('# Existing Project Guidelines');
      expect(agentsContent).toContain(AGENT_KIT_FENCE_START);
      expect(agentsContent).toContain('.agents/rules/sateen-angular.md');

      const secondInstall = installAgentKit({
        rootDir: workspaceDir,
        agentsMdEnabled: true,
        claudeMdEnabled: true
      });
      expect(secondInstall.writtenFiles).toEqual([]);
      expect(secondInstall.unchangedFiles).toHaveLength(10);

      const autoDetectedDocCheck = checkAgentKitFreshness({ rootDir: workspaceDir });
      expect(autoDetectedDocCheck.fresh).toBe(true);
      expect(autoDetectedDocCheck.verifiedFiles).toContain('AGENTS.md');
      expect(autoDetectedDocCheck.verifiedFiles).toContain('CLAUDE.md');

      fs.writeFileSync(
        path.join(workspaceDir, 'CLAUDE.md'),
        `${AGENT_KIT_FENCE_START}\nstale\n${AGENT_KIT_FENCE_END}\n`
      );
      const staleClaudeCheck = checkAgentKitFreshness({ rootDir: workspaceDir });
      expect(staleClaudeCheck.fresh).toBe(false);
      expect(staleClaudeCheck.staleFiles).toEqual(['CLAUDE.md']);

      const installer = new AgentKitInstaller();
      const nonAngularDir = createTempWorkspace('default-cwd');
      const previousCwd = process.cwd();
      process.chdir(nonAngularDir);
      try {
        const cwdInstall = installer.install();
        expect(cwdInstall.angularEnabled).toBe(false);
        expect(cwdInstall.writtenFiles).not.toContain('.agents/rules/sateen-angular.md');
        fs.writeFileSync(path.join(nonAngularDir, 'AGENTS.md'), '# Unmanaged Notes Only\n', 'utf8');
        const cwdCheck = installer.checkFreshness();
        expect(cwdCheck.fresh).toBe(true);
        expect(cwdCheck.verifiedFiles).not.toContain('AGENTS.md');
      } finally {
        process.chdir(previousCwd);
      }
    });
  });

  describe('runAgentKitCli', () => {
    it('supports init, check, print-plugin-path, help, flag overrides, and invalid argument diagnostics', () => {
      const workspaceDir = createTempWorkspace('cli');

      const helpLogger = new RecordingCliLogger();
      expect(runAgentKitCli(['--help'], workspaceDir, helpLogger)).toBe(0);
      expect(helpLogger.infoMessages.join('\n')).toContain('Usage: sateen-agents');

      const subcommandHelpLogger = new RecordingCliLogger();
      expect(runAgentKitCli(['help'], workspaceDir, subcommandHelpLogger)).toBe(0);
      expect(subcommandHelpLogger.infoMessages.join('\n')).toContain('print-plugin-path');

      const pluginPathLogger = new RecordingCliLogger();
      expect(runAgentKitCli(['print-plugin-path'], workspaceDir, pluginPathLogger)).toBe(0);
      expect(pluginPathLogger.infoMessages[0]).toContain('agent-kit');

      const staleCheckLogger = new RecordingCliLogger();
      expect(runAgentKitCli(['--check', '--root', workspaceDir], process.cwd(), staleCheckLogger)).toBe(1);
      expect(staleCheckLogger.errorMessages.join('\n')).toContain('missing or out of date');

      const initLogger = new RecordingCliLogger();
      expect(
        runAgentKitCli(
          ['init', `--root=${workspaceDir}`, '--with-angular', '--agents-md', '--claude-md'],
          process.cwd(),
          initLogger
        )
      ).toBe(0);
      expect(initLogger.infoMessages.join('\n')).toContain('Updated 10 file(s)');

      const secondInitLogger = new RecordingCliLogger();
      expect(runAgentKitCli(['--with-angular', '--agents-md', '--claude-md'], workspaceDir, secondInitLogger)).toBe(0);
      expect(secondInitLogger.infoMessages.join('\n')).toContain('already up to date');

      const freshCheckLogger = new RecordingCliLogger();
      expect(runAgentKitCli(['check', '--with-angular'], workspaceDir, freshCheckLogger)).toBe(0);
      expect(freshCheckLogger.infoMessages.join('\n')).toContain('up to date');

      const noAngularDir = createTempWorkspace('cli-no-ng');
      fs.writeFileSync(
        path.join(noAngularDir, 'package.json'),
        JSON.stringify({ dependencies: { '@angular/core': '^21.0.0' } }),
        'utf8'
      );
      const noAngularLogger = new RecordingCliLogger();
      expect(runAgentKitCli(['init', '--no-angular'], noAngularDir, noAngularLogger)).toBe(0);
      expect(fs.existsSync(path.join(noAngularDir, '.agents/rules/sateen-angular.md'))).toBe(false);

      const conflictLogger = new RecordingCliLogger();
      expect(runAgentKitCli(['init', '--with-angular', '--no-angular'], workspaceDir, conflictLogger)).toBe(1);
      expect(conflictLogger.errorMessages.join('\n')).toContain('Cannot combine');

      const missingRootArgLogger = new RecordingCliLogger();
      expect(runAgentKitCli(['init', '--root'], workspaceDir, missingRootArgLogger)).toBe(1);
      expect(missingRootArgLogger.errorMessages.join('\n')).toContain("Missing path argument for '--root'");

      const missingRootEqualsLogger = new RecordingCliLogger();
      expect(runAgentKitCli(['init', '--root='], workspaceDir, missingRootEqualsLogger)).toBe(1);
      expect(missingRootEqualsLogger.errorMessages.join('\n')).toContain("Missing path argument for '--root'");

      const dashedRootLogger = new RecordingCliLogger();
      expect(runAgentKitCli(['init', '--root', '--check'], workspaceDir, dashedRootLogger)).toBe(1);
      expect(dashedRootLogger.errorMessages.join('\n')).toContain("Missing path argument for '--root'");

      const unknownFlagLogger = new RecordingCliLogger();
      expect(runAgentKitCli(['init', '--bogus'], workspaceDir, unknownFlagLogger)).toBe(1);
      expect(unknownFlagLogger.errorMessages.join('\n')).toContain("Unknown option '--bogus'");

      const unknownCommandLogger = new RecordingCliLogger();
      expect(runAgentKitCli(['deploy'], workspaceDir, unknownCommandLogger)).toBe(1);
      expect(unknownCommandLogger.errorMessages.join('\n')).toContain("Unknown command 'deploy'");

      const brokenRootFile = path.join(workspaceDir, 'not-a-directory.txt');
      fs.writeFileSync(brokenRootFile, 'text', 'utf8');
      const errorCatchLogger = new RecordingCliLogger();
      expect(runAgentKitCli(['init', '--root', brokenRootFile], workspaceDir, errorCatchLogger)).toBe(1);
      expect(errorCatchLogger.errorMessages).toHaveLength(1);
    });

    it('loads cleanly via CommonJS createRequire when dist artifacts are built', () => {
      const distIndexCjs = path.resolve(import.meta.dirname, '../dist/index.cjs');
      const distCliCjs = path.resolve(import.meta.dirname, '../dist/cli.cjs');
      if (!(fs.existsSync(distIndexCjs) && fs.existsSync(distCliCjs))) {
        return;
      }
      const cjsRequire = createRequire(import.meta.url);
      const cjsIndex = cjsRequire(distIndexCjs) as typeof import('../src/index');
      const cjsCli = cjsRequire(distCliCjs) as typeof import('../src/cli');

      expect(fs.existsSync(cjsIndex.getAgentKitPluginManifestPath())).toBe(true);
      const logger = new RecordingCliLogger();
      expect(cjsCli.runAgentKitCli(['print-plugin-path'], process.cwd(), logger)).toBe(0);
    });
  });
});
