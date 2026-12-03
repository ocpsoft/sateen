/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CdiContract, Constructable, ContainerScope, QualifierInput } from '@sateen/cdi';
import type { ScopedTestContext, TestDeployment } from '@sateen/test-harness';
import type { FC, ReactNode } from 'react';
import {
  type AsyncBeanResolver,
  isPlainBeanResolverFunction,
  type ReactBeanTarget,
  type ReactCdiBridge,
  type ReactLazyBeanTarget,
  type SyncBeanResolver
} from '../bridge';
import { CdiChildScope, CdiScopeProvider } from '../context';

/**
 * Shared lookup contract implemented by both root {@link TestDeployment} and child {@link ScopedTestContext} instances.
 */
export interface TestDeploymentReactLookupTarget {
  /**
   * Underlying `ContainerScope` backing the deployment or child context.
   */
  readonly scope?: ContainerScope<Record<string, unknown>, Record<string, never>>;

  /**
   * Synchronously resolves a class constructor or `CdiContract` token.
   */
  get<InstanceType>(
    target: Constructable<InstanceType> | CdiContract<InstanceType>,
    qualifier?: QualifierInput
  ): InstanceType;

  /**
   * Asynchronously resolves a `@Lazy()` or regular class constructor or `CdiContract` token.
   */
  getAsync<InstanceType>(
    target: Constructable<InstanceType> | CdiContract<InstanceType>,
    qualifier?: QualifierInput
  ): Promise<InstanceType>;

  /**
   * Synchronously resolves a contract or bean by canonical TypeScript declaration name.
   */
  getByName<InstanceType>(typeName: string, qualifier?: QualifierInput): InstanceType;

  /**
   * Asynchronously resolves a `@Lazy()` or regular contract/bean by canonical TypeScript declaration name.
   */
  getByNameAsync<InstanceType>(typeName: string, qualifier?: QualifierInput): Promise<InstanceType>;

  /**
   * Starts a nested child contextual scope backed by this deployment or child context.
   */
  beginScope(scopeName: string, externals?: Readonly<Record<string, unknown>>): ScopedTestContext;

  /**
   * Disposes all contextual beans owned by this lookup target in reverse instantiation order.
   */
  dispose(): Promise<void>;
}

/**
 * Optional initial child scope configuration accepted by {@link createTestDeploymentWrapper}.
 */
export type TestDeploymentWrapperOptions = {
  /**
   * Optional child scope name (for example `'panel'`) to open automatically around the rendered component under test.
   */
  readonly scopeName?: string;

  /**
   * Optional contextual external values passed when `scopeName` is specified.
   */
  readonly externals?: Readonly<Record<string, unknown>>;
};

/**
 * Props accepted by the React wrapper component returned by {@link createTestDeploymentWrapper}.
 */
export type TestDeploymentWrapperProps = {
  /**
   * Component tree under test.
   */
  readonly children?: ReactNode;
};

/**
 * {@link ReactCdiBridge} implementation backed by a live {@link TestDeployment} or child {@link ScopedTestContext}.
 */
export class TestDeploymentReactBridge implements ReactCdiBridge {
  public readonly scope: ContainerScope<Record<string, unknown>, Record<string, unknown>>;

  public constructor(private readonly target: TestDeploymentReactLookupTarget) {
    this.scope = target.scope as ContainerScope<Record<string, unknown>, Record<string, unknown>>;
  }

  public resolveSync<
    BeanType,
    ExternalsType extends object = Record<string, unknown>,
    OverridesType extends object = Record<string, never>
  >(target: ReactBeanTarget<BeanType, ExternalsType, OverridesType>, qualifier?: QualifierInput): BeanType {
    if (isPlainBeanResolverFunction(target)) {
      const value = (target as SyncBeanResolver<BeanType, ExternalsType, OverridesType>)(
        this.scope as unknown as ContainerScope<ExternalsType, OverridesType>
      );
      this.scope.flushSyncInits();
      return value;
    }
    if (typeof target === 'string') {
      return this.target.getByName<BeanType>(target, qualifier);
    }
    return this.target.get<BeanType>(target, qualifier);
  }

  public resolveAsync<
    BeanType,
    ExternalsType extends object = Record<string, unknown>,
    OverridesType extends object = Record<string, never>
  >(
    target: ReactLazyBeanTarget<BeanType, ExternalsType, OverridesType>,
    qualifier?: QualifierInput
  ): Promise<BeanType> {
    if (isPlainBeanResolverFunction(target)) {
      return (target as AsyncBeanResolver<BeanType, ExternalsType, OverridesType>)(
        this.scope as unknown as ContainerScope<ExternalsType, OverridesType>
      );
    }
    if (typeof target === 'string') {
      return this.target.getByNameAsync<BeanType>(target, qualifier);
    }
    return this.target.getAsync<BeanType>(target, qualifier);
  }

  public createChildBridge(scopeName: string, externals?: Readonly<Record<string, unknown>>): ReactCdiBridge {
    return new TestDeploymentReactBridge(this.target.beginScope(scopeName, externals));
  }

  public dispose(): Promise<void> {
    return this.target.dispose();
  }
}

/**
 * Creates a reusable React wrapper component (`render(<Widget />, { wrapper: createTestDeploymentWrapper(deployment) })`)
 * connecting `useBean`, `useLazyBean`, `useCdiScope`, and `<CdiChildScope>` to a live {@link TestDeployment}.
 *
 * @param deployment - Booted {@link TestDeployment} (`await TestDeployment.create()...boot()`).
 * @param options - Optional initial child scope (`scopeName` + `externals`) to wrap around the rendered component.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createTestDeploymentWrapper(
  deployment: TestDeployment,
  options?: TestDeploymentWrapperOptions
): FC<TestDeploymentWrapperProps> {
  const rootBridge = new TestDeploymentReactBridge(deployment);

  const CdiTestDeploymentWrapper: FC<TestDeploymentWrapperProps> = ({ children }) => {
    if (options?.scopeName !== undefined) {
      return (
        <CdiScopeProvider scope={rootBridge}>
          <CdiChildScope name={options.scopeName} externals={options.externals}>
            {children}
          </CdiChildScope>
        </CdiScopeProvider>
      );
    }
    return <CdiScopeProvider scope={rootBridge}>{children}</CdiScopeProvider>;
  };

  CdiTestDeploymentWrapper.displayName = 'CdiTestDeploymentWrapper';
  return CdiTestDeploymentWrapper;
}
