/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Runner-agnostic Angular `TestBed` integration for `@sateen/test-harness` (`TestDeployment`), working identically across Jest (CommonJS/ESM) and Vitest without rewriting consumer test code.
 *
 * @module @sateen/plugin-angular/testing
 */

export { DeploymentTokenMapper, type ProvideTestDeploymentOptions } from './testing/deployment-token-mapper';
export {
  provideTestDeployment,
  TestDeploymentBridgeAdapter,
  type TestDeploymentLookupTarget
} from './testing/provide-test-deployment';
