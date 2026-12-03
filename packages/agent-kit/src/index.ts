/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Canonical SOLID + IoC LLM rules, TestDeployment TDD skills, Antigravity plugin helpers, dynamic `"sateenAgent"` plugin discovery, and multi-agent workspace installer for `@sateen`.
 *
 * @packageDocumentation
 */

export type {
  CheckAgentKitFreshnessResult,
  InstallAgentKitOptions,
  InstallAgentKitResult
} from './agent-kit-installer';
export {
  AgentKitInstaller,
  checkAgentKitFreshness,
  getAgentKitMcpConfigPath,
  getAgentKitPluginManifestPath,
  installAgentKit
} from './agent-kit-installer';
export type {
  AgentKitAssetEntry,
  AgentKitAssetProvider,
  AgentKitInstallableAssetKind
} from './asset-repository';
export { BundledAgentKitAssetRepository } from './asset-repository';
export type { AgentKitCliLogger } from './cli';
export { runAgentKitCli } from './cli';
export type { FencedDocumentUpdateResult, FencedMarkdownSyncer } from './fenced-doc-updater';
export { AGENT_KIT_FENCE_END, AGENT_KIT_FENCE_START, FencedDocUpdater } from './fenced-doc-updater';
export type { DiscoveredPluginAgentManifest, WorkspaceFeatureDetector } from './project-detector';
export { PackageJsonProjectDetector } from './project-detector';
