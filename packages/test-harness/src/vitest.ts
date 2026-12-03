/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, type TestAPI, test } from 'vitest';
import {
  getCurrentTestDeployment,
  isTestDeploymentBuilder,
  resolveTestTypeContract,
  setupTestDeployment,
  type TestDeploymentConfig,
  type TestDeploymentSetupHandle,
  type TestDeploymentSetupInput,
  type TestDeploymentSetupOptions,
  type TestLifecycleHooks
} from './ambient-test-deployment';
import type { TestDeployment as BaseTestDeployment, ResolvedTokenMap, TestDeploymentBuilder, TokenMap } from './index';
import { DefaultTestDeploymentBuilder, HARNESS_SOURCE_DIR } from './test-deployment-builder';
import { detectCallerTestFile } from './workspace-index';

const VITEST_HOOKS: TestLifecycleHooks = {
  beforeEach: fn => {
    beforeEach(fn);
  },
  afterEach: fn => {
    afterEach(fn);
  }
};

/**
 * Vitest-prebound {@link BaseTestDeployment | TestDeployment} entrypoint whose `.setup(...)` automatically wires Vitest's
 * `beforeEach` and `afterEach` hooks even when `globals: false` (default).
 */
export const TestDeployment = {
  /**
   * Creates a new fluent {@link TestDeploymentBuilder} pre-bound to Vitest's `beforeEach` / `afterEach` lifecycle hooks.
   *
   * @param config - Optional workspace root, scan directories, discovery mode, startup configuration, and declarative bindings.
   */
  create(config?: TestDeploymentConfig): TestDeploymentBuilder {
    return new DefaultTestDeploymentBuilder(config ?? {}, HARNESS_SOURCE_DIR, VITEST_HOOKS);
  },

  /**
   * Immediately boots a {@link BaseTestDeployment | TestDeployment} from a declarative {@link TestDeploymentConfig} or builder,
   * activating ambient `inject(...)` until disposed.
   *
   * @param configOrBuilder - Declarative deployment configuration or pre-configured builder.
   */
  boot(configOrBuilder: TestDeploymentConfig | TestDeploymentBuilder): Promise<BaseTestDeployment> {
    if (isTestDeploymentBuilder(configOrBuilder)) {
      return configOrBuilder.boot();
    }
    return new DefaultTestDeploymentBuilder(configOrBuilder, HARNESS_SOURCE_DIR, VITEST_HOOKS).boot();
  },

  /**
   * Registers Vitest `beforeEach` / `afterEach` lifecycle hooks at the test file or `describe(...)` level,
   * booting a fresh isolated deployment per test, layering nested `describe(...)` setups by default,
   * binding ambient `inject(...)`, and disposing automatically after each test.
   *
   * @param input - Declarative {@link TestDeploymentConfig}, fluent {@link TestDeploymentBuilder}, or factory returning one.
   * @param options - Optional `{ isolate: true }` opt-out and custom hook overrides.
   */
  setup(input: TestDeploymentSetupInput, options?: TestDeploymentSetupOptions): TestDeploymentSetupHandle {
    const capturedCallerFile = detectCallerTestFile(new Error().stack, HARNESS_SOURCE_DIR);
    return setupTestDeployment(
      input,
      config =>
        new DefaultTestDeploymentBuilder(
          {
            callerFile: capturedCallerFile,
            ...config
          },
          HARNESS_SOURCE_DIR,
          VITEST_HOOKS
        ),
      options,
      VITEST_HOOKS
    );
  },

  /**
   * Returns the active {@link BaseTestDeployment | TestDeployment} for the currently executing Vitest test case.
   */
  current(): BaseTestDeployment {
    return getCurrentTestDeployment();
  },

  /**
   * Returns a cached `CdiContract` token representing a canonical TypeScript interface or parameterized generic type name.
   *
   * @param typeName - Canonical TypeScript interface or parameterized generic name (`'PaymentGateway'`, `'Repository<User>'`).
   */
  resolveTypeContract: resolveTestTypeContract
};

/**
 * Synchronous or asynchronous factory producing an isolated {@link BaseTestDeployment | TestDeployment} for each Vitest test case.
 */
export type CdiDeploymentFactory = () => Promise<BaseTestDeployment> | BaseTestDeployment;

/**
 * Strongly typed Vitest fixture context exposed by {@link createCdiTest}, always providing `deployment`
 * alongside each resolved bean or contract key from `FixturesType`.
 *
 * @typeParam FixturesType - Optional mapping of fixture names to bean constructors or `CdiContract` tokens.
 */
export type CdiVitestContext<FixturesType extends TokenMap = Record<never, never>> = {
  /**
   * Fresh isolated {@link BaseTestDeployment | TestDeployment} booted for the current test case and disposed automatically on teardown.
   */
  readonly deployment: BaseTestDeployment;
} & ResolvedTokenMap<FixturesType>;

/**
 * Extended Vitest `TestAPI` returned by {@link createCdiTest} with typed `deployment` and resolved CDI fixtures.
 *
 * @typeParam FixturesType - Optional mapping of fixture names to bean constructors or `CdiContract` tokens.
 */
export type CdiTestAPI<FixturesType extends TokenMap = Record<never, never>> = TestAPI<CdiVitestContext<FixturesType>>;

type ResolvedFixtureCallback = (
  context: { readonly deployment: BaseTestDeployment },
  use: (value: unknown) => Promise<void>
) => Promise<void>;

/**
 * Creates a Vitest `test.extend(...)` helper that boots a fresh isolated {@link BaseTestDeployment | TestDeployment} per test,
 * automatically disposes it in a `finally` block on teardown, and injects typed resolved fixtures for each entry in `fixtures`.
 *
 * @typeParam FixturesType - Optional mapping of fixture names to bean constructors or `CdiContract` tokens.
 * @param deploymentFactory - Synchronous or asynchronous factory returning a booted {@link BaseTestDeployment | TestDeployment}.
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
  const baseTest = test.extend<{ readonly deployment: BaseTestDeployment }>({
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
