/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { type TestAPI, test } from 'vitest';
import type { ResolvedTokenMap, TestDeployment, TokenMap } from './index';

/**
 * Synchronous or asynchronous factory producing an isolated {@link TestDeployment} for each Vitest test case.
 */
export type CdiDeploymentFactory = () => Promise<TestDeployment> | TestDeployment;

/**
 * Strongly typed Vitest fixture context exposed by {@link createCdiTest}, always providing `deployment`
 * alongside each resolved bean or contract key from `FixturesType`.
 *
 * @typeParam FixturesType - Optional mapping of fixture names to bean constructors or `CdiContract` tokens.
 */
export type CdiVitestContext<FixturesType extends TokenMap = Record<never, never>> = {
  /**
   * Fresh isolated {@link TestDeployment} booted for the current test case and disposed automatically on teardown.
   */
  readonly deployment: TestDeployment;
} & ResolvedTokenMap<FixturesType>;

/**
 * Extended Vitest `TestAPI` returned by {@link createCdiTest} with typed `deployment` and resolved CDI fixtures.
 *
 * @typeParam FixturesType - Optional mapping of fixture names to bean constructors or `CdiContract` tokens.
 */
export type CdiTestAPI<FixturesType extends TokenMap = Record<never, never>> = TestAPI<CdiVitestContext<FixturesType>>;

type ResolvedFixtureCallback = (
  context: { readonly deployment: TestDeployment },
  use: (value: unknown) => Promise<void>
) => Promise<void>;

/**
 * Creates a Vitest `test.extend(...)` helper that boots a fresh isolated {@link TestDeployment} per test,
 * automatically disposes it in a `finally` block on teardown, and injects typed resolved fixtures for each entry in `fixtures`.
 *
 * @typeParam FixturesType - Optional mapping of fixture names to bean constructors or `CdiContract` tokens.
 * @param deploymentFactory - Synchronous or asynchronous factory returning a booted {@link TestDeployment}.
 * @param fixtures - Optional map of fixture property names to class constructors or `CdiContract` tokens resolved via `deployment.get(...)`.
 *
 * @example
 * ```ts
 * const cdiTest = createCdiTest(
 *   () => TestDeployment.create().addClasses(CheckoutService, StripePaymentGateway).boot(),
 *   { checkout: CheckoutService, gateway: PaymentGateway }
 * );
 *
 * cdiTest('charges order via CDI fixture', ({ checkout, gateway }) => {
 *   expect(checkout.placeOrder('ord-1', 500)).toBe('stripe:ord-1:500');
 * });
 * ```
 */
/* @__NO_SIDE_EFFECTS__ */
export function createCdiTest<FixturesType extends TokenMap = Record<never, never>>(
  deploymentFactory: CdiDeploymentFactory,
  fixtures?: FixturesType
): CdiTestAPI<FixturesType> {
  const baseTest = test.extend<{ readonly deployment: TestDeployment }>({
    deployment: async ({ task: _task }, use) => {
      const instance = await deploymentFactory();
      try {
        await use(instance);
      } finally {
        await instance.dispose();
      }
    }
  });

  if (fixtures === undefined) {
    return baseTest as unknown as CdiTestAPI<FixturesType>;
  }

  const extendedFixtures: Record<string, ResolvedFixtureCallback> = {};
  for (const [key, token] of Object.entries(fixtures)) {
    if (key === 'deployment') {
      throw new Error("Fixture key 'deployment' is reserved by createCdiTest for the active TestDeployment instance.");
    }
    extendedFixtures[key] = async ({ deployment }, use) => {
      await use(deployment.get(token));
    };
  }

  return baseTest.extend(
    extendedFixtures as unknown as Parameters<typeof baseTest.extend>[0]
  ) as unknown as CdiTestAPI<FixturesType>;
}
