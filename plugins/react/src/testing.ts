/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * React Testing Library and Vitest `TestDeployment` wrapper utilities for `@sateen/plugin-react`.
 *
 * @module @sateen/plugin-react/testing
 */

export type {
  TestDeploymentReactLookupTarget,
  TestDeploymentWrapperOptions,
  TestDeploymentWrapperProps
} from './testing/test-deployment-wrapper';
export { createTestDeploymentWrapper, TestDeploymentReactBridge } from './testing/test-deployment-wrapper';
