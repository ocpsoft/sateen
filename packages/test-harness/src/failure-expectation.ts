/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError, type CdiDeploymentErrorCode } from '@sateen/cdi';
import { CDI_DIAGNOSTIC_CODES } from '@sateen/cdi/ts-plugin';
import type { TestDeployment } from './index';

/**
 * Single expected CDI deployment diagnostic matcher: either a symbolic {@link CdiDeploymentErrorCode} string
 * (such as `'MISSING_BINDING'`) or its numeric `CDI_DIAGNOSTIC_CODES` identifier (such as `96501`).
 */
export type ExpectedDiagnosticCode = CdiDeploymentErrorCode | number;

/**
 * Single expected diagnostic code or non-empty list of acceptable diagnostic codes passed to {@link TestDeploymentBuilder.expectFailure}.
 */
export type ExpectedDeploymentFailure = ExpectedDiagnosticCode | readonly ExpectedDiagnosticCode[];

function matchesExpectedCode(actualCode: CdiDeploymentErrorCode, expected: ExpectedDiagnosticCode): boolean {
  return typeof expected === 'number' ? CDI_DIAGNOSTIC_CODES[actualCode] === expected : actualCode === expected;
}

/**
 * Executes `bootDeployment` expecting it to fail with a {@link CdiDeploymentError} matching `expected`.
 *
 * Returns the matched {@link CdiDeploymentError}, disposes the deployment and throws if boot unexpectedly succeeds,
 * or throws a descriptive error when an unexpected diagnostic code or non-CDI error is raised.
 *
 * @param bootDeployment - Deployment boot thunk to evaluate.
 * @param expected - Expected symbolic or numeric diagnostic code(s).
 */
export async function expectDeploymentFailure(
  bootDeployment: () => Promise<TestDeployment>,
  expected: ExpectedDeploymentFailure
): Promise<CdiDeploymentError> {
  const expectedList: readonly ExpectedDiagnosticCode[] = Array.isArray(expected) ? expected : [expected];
  if (expectedList.length === 0) {
    throw new Error(
      'expectFailure(...) requires at least one expected CdiDeploymentErrorCode or numeric diagnostic code.'
    );
  }
  const formattedExpected = expectedList.map(String).join(', ');

  let bootedDeployment: TestDeployment;
  try {
    bootedDeployment = await bootDeployment();
  } catch (error) {
    if (error instanceof CdiDeploymentError) {
      if (expectedList.some(candidate => matchesExpectedCode(error.code, candidate))) {
        return error;
      }
      const actualNumeric = CDI_DIAGNOSTIC_CODES[error.code];
      throw new Error(
        `Expected TestDeployment to fail with [${formattedExpected}], but received CdiDeploymentError '${error.code}' (${actualNumeric}): ${error.message}`,
        { cause: error }
      );
    }
    const actualDetail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    throw new Error(
      `Expected TestDeployment to fail with CdiDeploymentError [${formattedExpected}], but received unexpected error: ${actualDetail}`,
      { cause: error }
    );
  }

  await bootedDeployment.dispose();
  throw new Error(`Expected TestDeployment to fail with [${formattedExpected}], but deployment booted successfully.`);
}
