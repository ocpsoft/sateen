/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CdiContract,
  CdiDeploymentError,
  type Constructable,
  type ContainerScope,
  canonicalizeQualifier,
  type QualifierInput,
  readContractMetadata
} from '@sateen/cdi';

/**
 * Synchronous code-generated bean resolver function `(scope) => BeanType`.
 */
export type SyncBeanResolver<
  BeanType,
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>
> = (scope: ContainerScope<ExternalsType, OverridesType>) => BeanType;

/**
 * Asynchronous code-generated `@Lazy()` bean resolver function `(scope) => Promise<BeanType>`.
 */
export type AsyncBeanResolver<
  BeanType,
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>
> = (scope: ContainerScope<ExternalsType, OverridesType>) => Promise<BeanType>;

/**
 * Accepted synchronous lookup target passed to {@link useBean}.
 */
export type ReactBeanTarget<
  BeanType,
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>
> = SyncBeanResolver<BeanType, ExternalsType, OverridesType> | CdiContract<BeanType> | Constructable<BeanType> | string;

/**
 * Accepted asynchronous lookup target passed to {@link useLazyBean}.
 */
export type ReactLazyBeanTarget<
  BeanType,
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>
> =
  | AsyncBeanResolver<BeanType, ExternalsType, OverridesType>
  | CdiContract<BeanType>
  | Constructable<BeanType>
  | string;

/**
 * Static contract or class binding entry registered on `<CdiScopeProvider bindings={...}>` when resolving tokens without TestDeployment.
 */
export type ReactCdiBindingEntry<ScopeType> = {
  /**
   * Optional runtime `CdiContract<T>` or class constructor token.
   */
  readonly token?: CdiContract<unknown> | Constructable<unknown>;

  /**
   * Canonical TypeScript contract or class name.
   */
  readonly name: string;

  /**
   * Optional `@Named` string or structured qualifier associated with this binding.
   */
  readonly qualifier?: QualifierInput;

  /**
   * Synchronous resolver callback for non-lazy beans.
   */
  readonly resolve?: (scope: ScopeType) => unknown;

  /**
   * Asynchronous resolver callback for `@Lazy()` code-split beans.
   */
  readonly resolveAsync?: (scope: ScopeType) => Promise<unknown>;
};

/**
 * Behavioral lookup bridge propagated through React context by `<CdiScopeProvider>` and `<CdiChildScope>`.
 */
export interface ReactCdiBridge {
  /**
   * Active `ContainerScope` backing the current React subtree.
   */
  readonly scope: ContainerScope<Record<string, unknown>, Record<string, unknown>>;

  /**
   * Synchronously resolves a resolver function, `CdiContract`, class constructor, or contract name against this scope.
   */
  resolveSync<
    BeanType,
    ExternalsType extends object = Record<string, unknown>,
    OverridesType extends object = Record<string, never>
  >(target: ReactBeanTarget<BeanType, ExternalsType, OverridesType>, qualifier?: QualifierInput): BeanType;

  /**
   * Asynchronously resolves an async resolver function, `CdiContract`, class constructor, or contract name against this scope.
   */
  resolveAsync<
    BeanType,
    ExternalsType extends object = Record<string, unknown>,
    OverridesType extends object = Record<string, never>
  >(target: ReactLazyBeanTarget<BeanType, ExternalsType, OverridesType>, qualifier?: QualifierInput): Promise<BeanType>;

  /**
   * Creates an isolated child `ReactCdiBridge` for `<CdiChildScope name={scopeName} externals={externals}>`.
   */
  createChildBridge(scopeName: string, externals?: Readonly<Record<string, unknown>>): ReactCdiBridge;

  /**
   * Disposes all contextual instances owned by this bridge's scope in reverse instantiation order.
   */
  dispose(): Promise<void>;
}

/**
 * Structural container wrapper exposing a `.scope` property (such as a generated `AppContainer` facade).
 */
export type ReactContainerFacade<ScopeType> = {
  /**
   * Root `ContainerScope` exposed by the container facade.
   */
  readonly scope?: ScopeType;
};

/**
 * Accepted `scope` prop values for `<CdiScopeProvider>`.
 */
export type ReactScopeInput<
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>,
  ScopeType extends ContainerScope<ExternalsType, OverridesType> = ContainerScope<ExternalsType, OverridesType>
> = ScopeType | ReactContainerFacade<ScopeType> | ReactCdiBridge;

/**
 * Distinguishes plain generated/arrow resolver functions `(scope) => T` from ES `class` constructors and `CdiContract` tokens.
 *
 * Per ECMA-262 ClassDefinitionEvaluation, every ES `class` constructor defines a non-writable `.prototype` data descriptor,
 * whereas arrow functions have no `.prototype` and standard `function` declarations have a writable `.prototype`.
 *
 * @param target - Candidate lookup target passed to `useBean` or `useLazyBean`.
 */
export function isPlainBeanResolverFunction<BeanType, ExternalsType extends object, OverridesType extends object>(
  target:
    | ReactBeanTarget<BeanType, ExternalsType, OverridesType>
    | ReactLazyBeanTarget<BeanType, ExternalsType, OverridesType>
): target is
  | SyncBeanResolver<BeanType, ExternalsType, OverridesType>
  | AsyncBeanResolver<BeanType, ExternalsType, OverridesType> {
  if (typeof target !== 'function' || readContractMetadata(target) !== undefined) {
    return false;
  }
  const protoDescriptor = Object.getOwnPropertyDescriptor(target, 'prototype');
  return protoDescriptor?.writable !== false;
}

function formatQualifiedName(name: string, qualifier: QualifierInput | undefined): string {
  if (qualifier === undefined) {
    return name;
  }
  return `${name}@${canonicalizeQualifier(qualifier)}`;
}

/**
 * Production {@link ReactCdiBridge} implementation backed by a `ContainerScope` and optional static binding table.
 */
export class ContainerScopeReactBridge<
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>,
  ScopeType extends ContainerScope<ExternalsType, OverridesType> = ContainerScope<ExternalsType, OverridesType>
> implements ReactCdiBridge
{
  public readonly scope: ContainerScope<Record<string, unknown>, Record<string, unknown>>;
  private readonly byToken = new Map<object, ReactCdiBindingEntry<ScopeType>>();
  private readonly byQualifiedName = new Map<string, ReactCdiBindingEntry<ScopeType>>();
  private disposePromise: Promise<void> | undefined;

  public constructor(
    private readonly typedScope: ScopeType,
    private readonly bindings: readonly ReactCdiBindingEntry<ScopeType>[] = []
  ) {
    this.scope = typedScope as unknown as ContainerScope<Record<string, unknown>, Record<string, unknown>>;
    for (const entry of bindings) {
      if (entry.token !== undefined && !this.byToken.has(entry.token)) {
        this.byToken.set(entry.token, entry);
      }
      const qualifiedKey = formatQualifiedName(entry.name, entry.qualifier);
      if (!this.byQualifiedName.has(qualifiedKey)) {
        this.byQualifiedName.set(qualifiedKey, entry);
      }
    }
  }

  public resolveSync<
    BeanType,
    TargetExternals extends object = Record<string, unknown>,
    TargetOverrides extends object = Record<string, never>
  >(target: ReactBeanTarget<BeanType, TargetExternals, TargetOverrides>, qualifier?: QualifierInput): BeanType {
    if (isPlainBeanResolverFunction(target)) {
      const value = (target as SyncBeanResolver<BeanType, TargetExternals, TargetOverrides>)(
        this.typedScope as unknown as ContainerScope<TargetExternals, TargetOverrides>
      );
      this.typedScope.flushSyncInits();
      return value;
    }
    const entry = this.locateBinding(target, qualifier);
    if (entry === undefined) {
      throw new CdiDeploymentError(
        'MISSING_BINDING',
        `No CDI binding registered in @sateen/plugin-react bridge for '${this.describeTarget(target, qualifier)}'.`
      );
    }
    return this.invokeSyncEntry<BeanType>(entry);
  }

  public async resolveAsync<
    BeanType,
    TargetExternals extends object = Record<string, unknown>,
    TargetOverrides extends object = Record<string, never>
  >(
    target: ReactLazyBeanTarget<BeanType, TargetExternals, TargetOverrides>,
    qualifier?: QualifierInput
  ): Promise<BeanType> {
    if (isPlainBeanResolverFunction(target)) {
      return (target as AsyncBeanResolver<BeanType, TargetExternals, TargetOverrides>)(
        this.typedScope as unknown as ContainerScope<TargetExternals, TargetOverrides>
      );
    }
    const entry = this.locateBinding(target, qualifier);
    if (entry === undefined) {
      throw new CdiDeploymentError(
        'MISSING_BINDING',
        `No CDI binding registered in @sateen/plugin-react bridge for '${this.describeTarget(target, qualifier)}'.`
      );
    }
    if (entry.resolveAsync !== undefined) {
      return (await entry.resolveAsync(this.typedScope)) as BeanType;
    }
    return this.invokeSyncEntry<BeanType>(entry);
  }

  public createChildBridge(scopeName: string, externals?: Readonly<Record<string, unknown>>): ReactCdiBridge {
    const childScope = this.typedScope.createChildScope(scopeName, externals);
    return new ContainerScopeReactBridge<ExternalsType, OverridesType, ScopeType>(
      childScope as unknown as ScopeType,
      this.bindings
    );
  }

  public dispose(): Promise<void> {
    if (this.disposePromise === undefined) {
      this.disposePromise = this.typedScope.dispose();
    }
    return this.disposePromise;
  }

  private invokeSyncEntry<BeanType>(entry: ReactCdiBindingEntry<ScopeType>): BeanType {
    if (entry.resolve === undefined) {
      throw new CdiDeploymentError(
        'CONFIGURATION_ERROR',
        `Bean '${entry.name}' is @Lazy() / asynchronous-only; resolve it inside <Suspense> using useLazyBean(${entry.name}) instead of synchronous useBean(${entry.name}).`
      );
    }
    const instance = (entry.resolve as (scope: ScopeType) => BeanType)(this.typedScope);
    this.typedScope.flushSyncInits();
    return instance;
  }

  private locateBinding(
    target: CdiContract<unknown> | Constructable<unknown> | string,
    qualifier: QualifierInput | undefined
  ): ReactCdiBindingEntry<ScopeType> | undefined {
    if (typeof target !== 'string') {
      const direct = this.byToken.get(target);
      if (direct !== undefined) {
        return qualifier === undefined ? direct : this.byQualifiedName.get(formatQualifiedName(direct.name, qualifier));
      }
    }
    const contractMeta = readContractMetadata(target);
    if (contractMeta !== undefined) {
      return this.byQualifiedName.get(
        formatQualifiedName(contractMeta.contractName, qualifier ?? contractMeta.qualifier)
      );
    }
    if (typeof target === 'string') {
      return this.byQualifiedName.get(formatQualifiedName(target, qualifier));
    }
    return this.byQualifiedName.get(formatQualifiedName(target.name, qualifier));
  }

  private describeTarget(
    target: CdiContract<unknown> | Constructable<unknown> | string,
    qualifier: QualifierInput | undefined
  ): string {
    const contractMeta = readContractMetadata(target);
    if (contractMeta !== undefined) {
      return formatQualifiedName(contractMeta.contractName, qualifier ?? contractMeta.qualifier);
    }
    const rawName = typeof target === 'string' ? target : target.name;
    return formatQualifiedName(rawName, qualifier);
  }
}

function isReactCdiBridge(value: object): value is ReactCdiBridge {
  return 'resolveSync' in value && typeof value.resolveSync === 'function';
}

function isContainerScope<ExternalsType extends object, OverridesType extends object>(
  value: object
): value is ContainerScope<ExternalsType, OverridesType> {
  return 'createChildScope' in value && typeof value.createChildScope === 'function';
}

/**
 * Normalizes a `ContainerScope`, generated container facade `{ scope }`, or custom {@link ReactCdiBridge} into a {@link ReactCdiBridge}.
 *
 * @param input - Scope, container facade, or bridge instance.
 * @param bindings - Optional static contract/class bindings.
 */
export function toReactCdiBridge<
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>,
  ScopeType extends ContainerScope<ExternalsType, OverridesType> = ContainerScope<ExternalsType, OverridesType>
>(
  input: ReactScopeInput<ExternalsType, OverridesType, ScopeType>,
  bindings?: readonly ReactCdiBindingEntry<ScopeType>[]
): ReactCdiBridge {
  if (isReactCdiBridge(input)) {
    return input;
  }
  if (isContainerScope<ExternalsType, OverridesType>(input)) {
    return new ContainerScopeReactBridge<ExternalsType, OverridesType, ScopeType>(input as ScopeType, bindings);
  }
  if (input.scope !== undefined) {
    return new ContainerScopeReactBridge<ExternalsType, OverridesType, ScopeType>(input.scope, bindings);
  }
  throw new CdiDeploymentError(
    'CONFIGURATION_ERROR',
    'Provided <CdiScopeProvider> scope prop does not expose an active ContainerScope.'
  );
}
