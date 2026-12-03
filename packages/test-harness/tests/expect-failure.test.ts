/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '@sateen/cdi';
import { CDI_DIAGNOSTIC_CODES } from '@sateen/cdi/ts-plugin';
import { describe, expect, it } from 'vitest';
import { type ExpectedDeploymentFailure, type ExpectedDiagnosticCode, TestDeployment } from '../src/index';
import {
  AdyenPaymentGateway,
  CheckoutService,
  FailingInitBean,
  LifecycleAuditBean,
  NonErrorThrowInitBean,
  StripePaymentGateway
} from './enrichment-fixtures';

describe('TestDeploymentBuilder.expectFailure', () => {
  it('matches CdiDeploymentError by string code, numeric CDI_DIAGNOSTIC_CODES value, and expected code arrays', async () => {
    const missingCode: ExpectedDiagnosticCode = 'MISSING_BINDING';
    const missingErr = await TestDeployment.create({ scanDirs: ['src', 'tests'] })
      .addClasses(CheckoutService)
      .expectFailure(missingCode);
    expect(missingErr).toBeInstanceOf(CdiDeploymentError);
    expect(missingErr.code).toBe('MISSING_BINDING');

    const numericMissingErr = await TestDeployment.create({ scanDirs: ['src', 'tests'] })
      .addClasses(CheckoutService)
      .expectFailure(CDI_DIAGNOSTIC_CODES.MISSING_BINDING);
    expect(numericMissingErr.code).toBe('MISSING_BINDING');

    const expectedArray: ExpectedDeploymentFailure = ['MISSING_BINDING', CDI_DIAGNOSTIC_CODES.AMBIGUOUS_BINDING];
    const ambiguousErr = await TestDeployment.create({ scanDirs: ['src', 'tests'] })
      .addClasses(CheckoutService, StripePaymentGateway, AdyenPaymentGateway)
      .expectFailure(expectedArray);
    expect(ambiguousErr.code).toBe('AMBIGUOUS_BINDING');
  });

  it('disposes the deployment and fails loudly when boot succeeds unexpectedly', async () => {
    const lifecycleEvents: string[] = [];
    await expect(
      TestDeployment.create({ scanDirs: ['src', 'tests'] })
        .addClasses(LifecycleAuditBean)
        .bindExternal('lifecycleAuditLog', {
          record(entry: string): void {
            lifecycleEvents.push(entry);
          }
        })
        .expectFailure('MISSING_BINDING')
    ).rejects.toThrow(/Expected TestDeployment to fail with \[MISSING_BINDING\], but deployment booted successfully/);
    expect(lifecycleEvents).toEqual(['init', 'destroy']);
  });

  it('fails loudly with expected vs actual details when a different CdiDeploymentError code or unrelated error is thrown', async () => {
    await expect(
      TestDeployment.create({ scanDirs: ['src', 'tests'] })
        .addClasses(CheckoutService)
        .expectFailure('AMBIGUOUS_BINDING')
    ).rejects.toThrow(
      /Expected TestDeployment to fail with \[AMBIGUOUS_BINDING\], but received CdiDeploymentError 'MISSING_BINDING' \(96501\)/
    );

    await expect(
      TestDeployment.create({ scanDirs: ['src', 'tests'] })
        .addClasses(CheckoutService)
        .expectFailure(CDI_DIAGNOSTIC_CODES.CIRCULAR_DEPENDENCY)
    ).rejects.toThrow(
      /Expected TestDeployment to fail with \[96503\], but received CdiDeploymentError 'MISSING_BINDING' \(96501\)/
    );

    await expect(
      TestDeployment.create({ scanDirs: ['src', 'tests'] })
        .addClasses(FailingInitBean)
        .expectFailure('MISSING_BINDING')
    ).rejects.toThrow(/received unexpected error: TypeError: Simulated startup runtime failure/);

    await expect(
      TestDeployment.create({ scanDirs: ['src', 'tests'] })
        .addClasses(NonErrorThrowInitBean)
        .expectFailure('MISSING_BINDING')
    ).rejects.toThrow(/received unexpected error: raw-startup-failure/);

    await expect(
      TestDeployment.create({ scanDirs: ['src', 'tests'] })
        .addClasses(CheckoutService)
        .expectFailure([])
    ).rejects.toThrow(/at least one expected/);
  });
});
