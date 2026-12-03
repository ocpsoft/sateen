/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import type {
  CdiIdeCodeFix,
  CdiIdeDiagnostic,
  CdiIdeFileEntry,
  CdiIdeRelatedLocation,
  CdiIdeSessionOptions,
  CdiIdeTextEdit,
  CdiIdeWorkspaceSnapshot,
  GetIdeCodeFixesOptions,
  SateenPluginConfig
} from './codegen/models';
import { type AnalyzeTestDeploymentOptions, TestDeploymentCallSiteAnalyzer } from './codegen/test-deployment-analyzer';
import {
  type AngularImportBindings,
  collectAngularImportBindings,
  collectAngularInterfaceCtorParams,
  isAngularInjectCallee,
  isAngularTransformConfigured,
  type ResolvedInterfaceCtorParam
} from './codegen/ts-plugin/angular-ast-scanner';
import {
  AngularConsumerCodeFixProvider,
  CDI_CODE_FIX_NAMES,
  type CdiCodeFixName,
  type ComputeAngularCodeFixesOptions
} from './codegen/ts-plugin/angular-consumer-code-fixes';
import {
  type AnalyzeAngularAstOptions,
  type AnalyzeAngularGraphOptions,
  AngularConsumerAnalyzer
} from './codegen/ts-plugin/angular-consumer-diagnostics';
import {
  type AngularDecoratedConsumerSite,
  collectAngularDecoratedConsumerSites
} from './codegen/ts-plugin/angular-lazy-site-scanner';
import {
  CDI_DIAGNOSTIC_CODES,
  CDI_SUPPORTED_CODE_FIX_CODES,
  CdiIdeDiagnosticsSession
} from './codegen/ts-plugin/ide-diagnostics-session';
import { SateenLanguageServiceEngine } from './codegen/ts-plugin-engine';

export {
  type AnalyzeAngularAstOptions,
  type AnalyzeAngularGraphOptions,
  type AnalyzeTestDeploymentOptions,
  AngularConsumerAnalyzer,
  AngularConsumerCodeFixProvider,
  type AngularDecoratedConsumerSite,
  type AngularImportBindings,
  CDI_CODE_FIX_NAMES,
  CDI_DIAGNOSTIC_CODES,
  CDI_SUPPORTED_CODE_FIX_CODES,
  type CdiCodeFixName,
  type CdiIdeCodeFix,
  type CdiIdeDiagnostic,
  CdiIdeDiagnosticsSession,
  type CdiIdeFileEntry,
  type CdiIdeRelatedLocation,
  type CdiIdeSessionOptions,
  type CdiIdeTextEdit,
  type CdiIdeWorkspaceSnapshot,
  type ComputeAngularCodeFixesOptions,
  collectAngularDecoratedConsumerSites,
  collectAngularImportBindings,
  collectAngularInterfaceCtorParams,
  type GetIdeCodeFixesOptions,
  isAngularInjectCallee,
  isAngularTransformConfigured,
  type ResolvedInterfaceCtorParam,
  SateenLanguageServiceEngine,
  type SateenPluginConfig,
  TestDeploymentCallSiteAnalyzer
};

/**
 * Host module bundle passed by `tsserver` when initializing a TypeScript Language Service Plugin.
 */
export type SateenPluginModules = {
  /**
   * Active TypeScript compiler/server library instance loaded by the editor workspace.
   */
  readonly typescript: typeof ts;
};

/**
 * Standard `tsserver` Language Service Plugin factory signature.
 */
export type SateenPluginModuleFactory = (modules: SateenPluginModules) => ts.server.PluginModule;

/**
 * Initializes the `@sateen/cdi/ts-plugin` TypeScript Language Service Plugin.
 *
 * Register in `tsconfig.json`:
 * ```json
 * {
 *   "compilerOptions": {
 *     "plugins": [{ "name": "@sateen/cdi/ts-plugin" }]
 *   }
 * }
 * ```
 *
 * @param modules - Host `typescript` library reference provided by `tsserver`.
 * @returns A `ts.server.PluginModule` that decorates `getSemanticDiagnostics` with live CDI validation.
 */
export function createSateenLanguageServicePlugin(modules: SateenPluginModules): ts.server.PluginModule {
  return {
    create(info: ts.server.PluginCreateInfo): ts.LanguageService {
      const projectRoot = info.project.getCurrentDirectory();
      const engine = new SateenLanguageServiceEngine(
        modules.typescript,
        projectRoot,
        info.config as SateenPluginConfig
      );
      return engine.decorateLanguageService(info.languageService);
    }
  };
}

export default createSateenLanguageServicePlugin;
