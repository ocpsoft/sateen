/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CdiContract,
  CdiDeploymentError,
  type ConcreteConstructor,
  type Constructable,
  defineContract,
  enterTokenInjectionContext,
  type InjectableToken,
  type InjectOptions
} from '@sateen/cdi';
import type { CdiExtension, ServiceProviderDescriptor } from '@sateen/cdi/codegen';
import type { TestDeployment, TestDeploymentBuilder, TestDeploymentOptions, TestDeploymentSlice } from './index';

/**
 * Lifecycle hook pair (`beforeEach` / `afterEach`) used by {@link TestDeployment.setup} to boot and dispose isolated deployments per test.
 */
export type TestLifecycleHooks = {
  /**
   * Registers an asynchronous setup hook executed before each test case in the current file or `describe` block.
   */
  readonly beforeEach: (fn: () => Promise<void> | void) => void;

  /**
   * Registers an asynchronous teardown hook executed after each test case in the current file or `describe` block.
   */
  readonly afterEach: (fn: () => Promise<void> | void) => void;
};

/**
 * Declarative configuration accepted by {@link TestDeployment.create}, {@link TestDeployment.boot}, {@link TestDeployment.setup}, and {@link TestDeploymentBuilder.extend}.
 */
export type TestDeploymentConfig = TestDeploymentOptions & {
  /**
   * Managed classes or {@link CdiContract} tokens included in the deployment.
   */
  readonly classes?: readonly (Constructable<unknown> | CdiContract<unknown>)[];

  /**
   * Explicit root beans or contracts eagerly activated after boot.
   */
  readonly roots?: readonly (Constructable<unknown> | CdiContract<unknown>)[];

  /**
   * Test-double classes promoted to high-priority `@Alternative` status.
   */
  readonly alternatives?: readonly ConcreteConstructor[];

  /**
   * Reusable {@link TestDeploymentSlice} presets applied in order.
   */
  readonly slices?: readonly TestDeploymentSlice[];

  /**
   * Cross-package `cdi-spi.json` package specifiers or directories loaded into the deployment.
   */
  readonly spiPackages?: readonly string[];

  /**
   * Declarative {@link ServiceProviderDescriptor} bindings for unannotated classes.
   */
  readonly serviceProviders?: readonly ServiceProviderDescriptor[];

  /**
   * Build-compatible {@link CdiExtension} hooks run during graph compilation.
   */
  readonly extensions?: readonly CdiExtension[];

  /**
   * External dependency values bound on the root scope.
   */
  readonly externals?: Readonly<Record<string, unknown>>;

  /**
   * Active `@Profile(...)` names enabled for this deployment.
   */
  readonly profiles?: readonly string[];
};

/**
 * Input accepted by {@link TestDeployment.setup}: a declarative {@link TestDeploymentConfig}, a {@link TestDeploymentBuilder}, or a factory returning one (or a booted {@link TestDeployment}).
 */
export type TestDeploymentSetupInput =
  | TestDeploymentConfig
  | TestDeploymentBuilder
  | (() => TestDeploymentConfig | TestDeploymentBuilder | Promise<TestDeployment>);

/**
 * Options controlling nested layering and runner hooks for {@link TestDeployment.setup}.
 */
export type TestDeploymentSetupOptions = {
  /**
   * When `true`, starts an independent deployment instead of inheriting classes, externals, profiles, and alternatives from an enclosing `TestDeployment.setup(...)` block (defaults to `false`).
   */
  readonly isolate?: boolean;

  /**
   * Explicit test-runner `beforeEach` / `afterEach` hooks (auto-detected from globals in Jest/Vitest `globals: true`, or pre-bound in `@sateen/test-harness/vitest`).
   */
  readonly hooks?: TestLifecycleHooks;
};

/**
 * Live suite handle returned by {@link TestDeployment.setup} exposing the current test's booted {@link TestDeployment}.
 */
export interface TestDeploymentSetupHandle {
  /**
   * Active {@link TestDeployment} booted for the currently executing test case.
   */
  readonly deployment: TestDeployment;
}

/**
 * Internal mergeable builder contract implemented by {@link DefaultTestDeploymentBuilder} for layered nested setups.
 */
export interface LayeredTestDeploymentBuilder extends TestDeploymentBuilder {
  /**
   * Returns an independent clone of this builder preserving all configured classes, alternatives, externals, and options.
   */
  clone(): LayeredTestDeploymentBuilder;

  /**
   * Applies declarative {@link TestDeploymentConfig} fields onto this builder, optionally tagging alternatives with `alternativePriority`.
   */
  applyConfig(config: TestDeploymentConfig, alternativePriority?: number): LayeredTestDeploymentBuilder;

  /**
   * Merges all configuration from `child` onto a clone of this builder, assigning `childAlternativePriority` to `child`'s alternatives.
   */
  mergeLayer(child: LayeredTestDeploymentBuilder, childAlternativePriority: number): LayeredTestDeploymentBuilder;

  /**
   * Boots this builder with optional ambient setup metadata attached to the active LIFO stack frame.
   */
  bootWithMetadata(meta?: AmbientDeploymentMetadata): Promise<TestDeployment>;
}

/**
 * Internal metadata attached to an active ambient test deployment frame for nested `describe()` inheritance.
 */
export type AmbientDeploymentMetadata = {
  readonly templateBuilder?: LayeredTestDeploymentBuilder;
  readonly layerDepth: number;
};

type AmbientDeploymentFrame = {
  readonly deployment: TestDeployment;
  readonly templateBuilder?: LayeredTestDeploymentBuilder;
  readonly layerDepth: number;
  readonly exitTokenContext: () => void;
  disposed: boolean;
};

const BASE_ALTERNATIVE_LAYER_PRIORITY = 1000;
const ALTERNATIVE_LAYER_PRIORITY_STEP = 100;

const ambientDeploymentStack: AmbientDeploymentFrame[] = [];
const cachedTypeContracts = new Map<string, CdiContract<unknown>>();

/**
 * Type guard distinguishing a fluent {@link TestDeploymentBuilder} from a declarative {@link TestDeploymentConfig}.
 */
export function isTestDeploymentBuilder(value: unknown): value is TestDeploymentBuilder {
  return (
    typeof value === 'object' &&
    value !== null &&
    'addClasses' in value &&
    typeof (value as { readonly addClasses?: unknown }).addClasses === 'function'
  );
}

function isBootedTestDeployment(value: unknown): value is TestDeployment {
  return (
    typeof value === 'object' &&
    value !== null &&
    'graph' in value &&
    'dispose' in value &&
    typeof (value as { readonly dispose?: unknown }).dispose === 'function'
  );
}

function resolveTokenFromDeployment<BeanType>(
  deployment: TestDeployment,
  token: InjectableToken<BeanType>,
  options?: InjectOptions
): BeanType {
  if (options?.optional === true) {
    try {
      return deployment.get<BeanType>(token, options.qualifier);
    } catch (error: unknown) {
      if (error instanceof CdiDeploymentError && error.code === 'MISSING_BINDING') {
        return undefined as BeanType;
      }
      throw error;
    }
  }
  return deployment.get<BeanType>(token, options?.qualifier);
}

/**
 * Activates `deployment` on the LIFO ambient test stack and binds `@sateen/cdi`'s `inject(...)` resolver until `deployment.dispose()` runs.
 */
export function activateAmbientDeployment(
  deployment: TestDeployment,
  meta: AmbientDeploymentMetadata = { layerDepth: 0 }
): TestDeployment {
  const exitTokenContext = enterTokenInjectionContext((token, options) =>
    resolveTokenFromDeployment(deployment, token, options)
  );
  const frame: AmbientDeploymentFrame = {
    deployment,
    templateBuilder: meta.templateBuilder,
    layerDepth: meta.layerDepth,
    exitTokenContext,
    disposed: false
  };
  ambientDeploymentStack.push(frame);

  const rawDispose = deployment.dispose.bind(deployment);
  const wrappedDispose = async (): Promise<void> => {
    if (frame.disposed) {
      return;
    }
    frame.disposed = true;
    try {
      await rawDispose();
    } finally {
      frame.exitTokenContext();
      ambientDeploymentStack.splice(ambientDeploymentStack.lastIndexOf(frame), 1);
    }
  };

  Object.defineProperty(deployment, 'dispose', {
    value: wrappedDispose,
    configurable: true,
    writable: true
  });
  Object.defineProperty(deployment, Symbol.asyncDispose, {
    value: wrappedDispose,
    configurable: true,
    writable: true
  });

  return deployment;
}

/**
 * Returns the active {@link TestDeployment} bound to the current test case via {@link TestDeployment.setup} or {@link TestDeployment.boot}.
 */
/* @__NO_SIDE_EFFECTS__ */
export function getCurrentTestDeployment(): TestDeployment {
  const top = ambientDeploymentStack[ambientDeploymentStack.length - 1];
  if (top === undefined) {
    throw new CdiDeploymentError(
      'CONFIGURATION_ERROR',
      'No active TestDeployment found. Call TestDeployment.setup(...) in your test file/describe block or await TestDeployment.boot(...) inside the test.'
    );
  }
  return top.deployment;
}

/**
 * Returns a cached {@link CdiContract} token representing a canonical TypeScript interface or parameterized generic type name
 * (used by `@sateen/test-harness/vite` and `@sateen/test-harness/jest` pre-erasure transforms for zero-token `inject<Interface>()` calls in tests).
 *
 * @param typeName - Canonical TypeScript interface or parameterized generic name (such as `'PaymentGateway'` or `'Repository<User>'`).
 */
/* @__NO_SIDE_EFFECTS__ */
export function resolveTestTypeContract<TargetType>(typeName: string): CdiContract<TargetType> {
  let existing = cachedTypeContracts.get(typeName);
  if (existing === undefined) {
    existing = defineContract<TargetType>(typeName);
    cachedTypeContracts.set(typeName, existing);
  }
  return existing as CdiContract<TargetType>;
}

function detectGlobalLifecycleHooks(): TestLifecycleHooks | undefined {
  const globalHooks = globalThis as {
    readonly beforeEach?: unknown;
    readonly afterEach?: unknown;
  };
  if (typeof globalHooks.beforeEach === 'function' && typeof globalHooks.afterEach === 'function') {
    return {
      beforeEach: globalHooks.beforeEach as TestLifecycleHooks['beforeEach'],
      afterEach: globalHooks.afterEach as TestLifecycleHooks['afterEach']
    };
  }
  return undefined;
}

function registerSetupLifecycle(
  resolveNext: () =>
    | Promise<LayeredTestDeploymentBuilder | TestDeployment>
    | LayeredTestDeploymentBuilder
    | TestDeployment,
  options?: TestDeploymentSetupOptions,
  defaultHooks?: TestLifecycleHooks
): TestDeploymentSetupHandle {
  const hooks = options?.hooks ?? defaultHooks ?? detectGlobalLifecycleHooks();
  if (hooks === undefined) {
    throw new CdiDeploymentError(
      'CONFIGURATION_ERROR',
      'TestDeployment.setup(...) could not find beforeEach/afterEach hooks. Import TestDeployment from "@sateen/test-harness/vitest", enable runner globals, or pass { hooks: { beforeEach, afterEach } }.'
    );
  }

  const isolate = options?.isolate === true;
  let activeForHandle: TestDeployment | undefined;

  hooks.beforeEach(async () => {
    const outerFrame = !isolate ? ambientDeploymentStack[ambientDeploymentStack.length - 1] : undefined;
    const resolved = await resolveNext();

    if (isBootedTestDeployment(resolved)) {
      activeForHandle = resolved;
      return;
    }

    let builderToBoot = resolved;
    let layerDepth = 0;

    if (outerFrame?.templateBuilder !== undefined) {
      layerDepth = outerFrame.layerDepth + 1;
      const layerPriority = BASE_ALTERNATIVE_LAYER_PRIORITY + layerDepth * ALTERNATIVE_LAYER_PRIORITY_STEP;
      builderToBoot = outerFrame.templateBuilder.mergeLayer(resolved, layerPriority);
      await outerFrame.deployment.dispose();
    }

    activeForHandle = await builderToBoot.bootWithMetadata({
      templateBuilder: builderToBoot.clone(),
      layerDepth
    });
  });

  hooks.afterEach(async () => {
    const toDispose = activeForHandle;
    activeForHandle = undefined;
    if (toDispose !== undefined) {
      await toDispose.dispose();
    }
  });

  return {
    get deployment(): TestDeployment {
      if (activeForHandle === undefined) {
        throw new CdiDeploymentError(
          'CONFIGURATION_ERROR',
          'TestDeployment.setup(...) deployment is only available inside an active test case (it/beforeEach).'
        );
      }
      return activeForHandle;
    }
  };
}

/**
 * Registers per-test `beforeEach` / `afterEach` lifecycle hooks for an existing {@link LayeredTestDeploymentBuilder}.
 */
export function setupTestDeploymentBuilder(
  builder: LayeredTestDeploymentBuilder,
  options?: TestDeploymentSetupOptions,
  defaultHooks?: TestLifecycleHooks
): TestDeploymentSetupHandle {
  const template = builder.clone();
  return registerSetupLifecycle(() => template.clone(), options, defaultHooks);
}

/**
 * Registers per-test `beforeEach` / `afterEach` lifecycle hooks that boot a fresh isolated {@link TestDeployment},
 * inherit/layer outer `TestDeployment.setup(...)` blocks unless `{ isolate: true }`, bind ambient `inject(...)`,
 * and dispose automatically in reverse order after each test.
 */
export function setupTestDeployment(
  input: TestDeploymentSetupInput,
  createBuilder: (config?: TestDeploymentConfig) => LayeredTestDeploymentBuilder,
  options?: TestDeploymentSetupOptions,
  defaultHooks?: TestLifecycleHooks
): TestDeploymentSetupHandle {
  const staticBuilder = isTestDeploymentBuilder(input) ? (input as LayeredTestDeploymentBuilder).clone() : undefined;
  return registerSetupLifecycle(
    async () => {
      const evaluated =
        typeof input === 'function' ? await input() : staticBuilder !== undefined ? staticBuilder.clone() : input;
      if (isBootedTestDeployment(evaluated)) {
        return evaluated;
      }
      return isTestDeploymentBuilder(evaluated)
        ? (evaluated as LayeredTestDeploymentBuilder).clone()
        : createBuilder(evaluated);
    },
    options,
    defaultHooks
  );
}
