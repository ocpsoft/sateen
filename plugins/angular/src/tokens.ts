/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type AbstractType,
  InjectionToken,
  type InjectOptions,
  type Injector,
  inject as ngInject,
  type ProviderToken,
  type Type,
  ɵɵdefineInjectable
} from '@angular/core';
import {
  CDI_CONTRACT_METADATA,
  type CdiContract,
  CdiDeploymentError,
  type ContainerScope,
  type StartupRunFilter
} from '@sateen/cdi';

/**
 * Cross-realm global symbol storing `@sateen/plugin-angular` contract metadata on `InjectionToken` instances created via {@link defineAngularContract}.
 */
const CDI_ANGULAR_CONTRACT_METADATA: unique symbol = Symbol.for('@sateen/plugin-angular:contract-metadata');

/**
 * Cross-realm global symbol marking generic contract runtime sentinel functions created via {@link createGenericContractSentinel}.
 */
const CDI_ANGULAR_GENERIC_SENTINEL: unique symbol = Symbol.for('@sateen/plugin-angular:generic-contract-sentinel');

/**
 * Extended Angular `InjectOptions` accepting an optional CDI `@Named` or canonical structured qualifier string.
 */
export type CdiInjectOptions = InjectOptions & {
  /**
   * Optional `@Named` or canonical structured qualifier restricting CDI resolution.
   */
  readonly qualifier?: string;
};

/**
 * Abstract constructor signature produced by generic interface `declare module` augmentations (`Repository<Order>`).
 */
export type CdiAbstractToken<InstanceType> = abstract new (...args: never) => InstanceType;

/**
 * Metadata attached to a generic contract sentinel token created via {@link createGenericContractSentinel}.
 */
export type GenericContractSentinelMetadata = {
  /**
   * Unparameterized TypeScript generic interface or class identifier (`'Repository'`).
   */
  readonly contractName: string;

  /**
   * Ordered generic type parameter names (`['T']` or `['EntityType']`).
   */
  readonly typeParameters: readonly string[];

  /**
   * Formatted generic signature (`'Repository<T>'`).
   */
  readonly signature: string;
};

declare module '@angular/core' {
  /**
   * Resolves a pure or generic CDI interface contract (`inject(PaymentGateway)`, `inject(Repository<Order>)`).
   */
  export function inject<InstanceType>(token: CdiAbstractToken<InstanceType>): InstanceType;

  /**
   * Resolves a pure or generic CDI interface contract with non-optional {@link CdiInjectOptions} (`{ qualifier: '...' }`).
   */
  export function inject<InstanceType>(
    token: CdiAbstractToken<InstanceType>,
    options: CdiInjectOptions & { readonly optional?: false }
  ): InstanceType;

  /**
   * Resolves an optional pure or generic CDI interface contract (`inject(Repository<Order>, { optional: true })`).
   */
  export function inject<InstanceType>(
    token: CdiAbstractToken<InstanceType>,
    options: CdiInjectOptions
  ): InstanceType | null;

  /**
   * Resolves a standard Angular `ProviderToken` with a CDI `{ qualifier }` filter.
   */
  export function inject<InstanceType>(
    token: ProviderToken<InstanceType>,
    options: InjectOptions & { readonly optional?: false; readonly qualifier: string }
  ): InstanceType;

  /**
   * Resolves an optional standard Angular `ProviderToken` with a CDI `{ qualifier }` filter.
   */
  export function inject<InstanceType>(
    token: ProviderToken<InstanceType>,
    options: InjectOptions & { readonly qualifier: string }
  ): InstanceType | null;

  /**
   * Resolves a CDI contract or generic specialization via explicit type argument (`inject<Repository<Order>>()`),
   * while rejecting accidental bare `inject()` calls at compile time (`InstanceType = never`).
   */
  export function inject<InstanceType = never>(
    ...args: [InstanceType] extends [never]
      ? [missingTypeArgument: never]
      : [options?: CdiInjectOptions & { readonly optional?: false; readonly prototype?: never }]
  ): InstanceType;

  /**
   * Resolves an optional CDI contract or generic specialization via explicit type argument (`inject<Repository<Order>>({ optional: true })`).
   */
  export function inject<InstanceType = never>(
    ...args: [InstanceType] extends [never]
      ? [missingTypeArgument: never]
      : [options: CdiInjectOptions & { readonly optional: true; readonly prototype?: never }]
  ): InstanceType | null;
}

/**
 * Metadata attached to an Angular `InjectionToken` created by {@link defineAngularContract}.
 */
export type AngularContractMetadata = {
  /**
   * Exported TypeScript interface or contract identifier resolved in the active CDI container.
   */
  readonly contractName: string;

  /**
   * Optional `@Named` qualifier associated with this contract token.
   */
  readonly qualifier?: string;
};

/**
 * Optional configuration passed to {@link defineAngularContract}, `defineAsyncContract`, and `defineLazyContract`.
 */
export type AngularContractOptions = {
  /**
   * Optional `@Named` string qualifier restricting resolution to a matching qualified bean.
   */
  readonly qualifier?: string;

  /**
   * When `true`, returns `null` instead of throwing when no active {@link CDI_CONTAINER_BRIDGE} or matching binding is registered.
   */
  readonly optional?: boolean;
};

/**
 * Union of all contract and class tokens accepted by {@link CdiBridgeLookup}, `injectLazy`, and `injectLazySignal`.
 */
export type CdiLookupToken<InstanceType> =
  | CdiContract<InstanceType>
  | CdiAbstractToken<InstanceType>
  | AbstractType<InstanceType>
  | Type<InstanceType>
  | InjectionToken<InstanceType>
  | string;

/**
 * Behavioral lookup and lifecycle contract bridging a `@sateen/cdi` `ContainerScope` (or `TestDeployment`) into Angular's `Injector` hierarchy.
 */
export interface CdiBridgeLookup {
  /**
   * Active `@sateen/cdi` scope backing this Angular injector level when backed by a live `ContainerScope`.
   */
  readonly scope?: ContainerScope<Record<string, unknown>, Record<string, unknown>>;

  /**
   * Synchronously resolves `token` from the active CDI scope.
   *
   * @param token - `CdiContract`, `abstract class`, concrete class constructor, `InjectionToken`, or string contract name.
   * @param qualifier - Optional `@Named` qualifier override.
   */
  get<InstanceType>(token: CdiLookupToken<InstanceType>, qualifier?: string): InstanceType;

  /**
   * Asynchronously resolves a `@Lazy()` or synchronous bean identified by `token`.
   *
   * @param token - `CdiContract`, `abstract class`, concrete class constructor, `InjectionToken`, or string contract name.
   * @param qualifier - Optional `@Named` qualifier override.
   */
  getAsync<InstanceType>(token: CdiLookupToken<InstanceType>, qualifier?: string): Promise<InstanceType>;

  /**
   * Synchronously resolves a contract or bean by its TypeScript symbol name.
   *
   * @param name - Exported interface, abstract class, or concrete bean identifier.
   * @param qualifier - Optional `@Named` qualifier.
   */
  getByName<InstanceType>(name: string, qualifier?: string): InstanceType;

  /**
   * Asynchronously resolves a `@Lazy()` or synchronous contract/bean by its TypeScript symbol name.
   *
   * @param name - Exported interface, abstract class, or concrete bean identifier.
   * @param qualifier - Optional `@Named` qualifier.
   */
  getByNameAsync<InstanceType>(name: string, qualifier?: string): Promise<InstanceType>;

  /**
   * Returns `true` when a binding matching `name` (and optional `qualifier`) is registered in this bridge.
   *
   * @param name - Exported interface, abstract class, or concrete bean identifier.
   * @param qualifier - Optional `@Named` qualifier.
   */
  hasByName(name: string, qualifier?: string): boolean;

  /**
   * Synchronously creates a non-thenable lazy client proxy deferring asynchronous resolution of `name`
   * (whether `@Lazy()` or eager) until the first async method call on the returned proxy.
   *
   * @param name - Exported interface, abstract class, or concrete bean identifier.
   * @param qualifier - Optional `@Named` qualifier.
   */
  getLazyProxyByName<InstanceType>(name: string, qualifier?: string): InstanceType;

  /**
   * Creates an isolated child {@link CdiBridgeLookup} for a nested Angular route or component scope (`'route'`, `'component'`, etc.).
   *
   * @param scopeName - Custom CDI scope identifier.
   * @param externals - Optional contextual external values bound exclusively to the child scope.
   * @param ngInjector - Optional child Angular `Injector` (`EnvironmentInjector` or `NodeInjector`) bound around bean instantiation.
   */
  createChildBridge(
    scopeName: string,
    externals?: Readonly<Record<string, unknown>>,
    ngInjector?: Injector
  ): CdiBridgeLookup;

  /**
   * Runs eager singleton instantiation and awaits all registered asynchronous `@PostConstruct()` initializers.
   */
  init(): Promise<void>;

  /**
   * Deterministically executes and awaits `@Startup()` tasks targeting this bridge's scope matching optional `filter`.
   *
   * @param filter - Optional phase and/or bean name filter.
   */
  runStartupTasks(filter?: StartupRunFilter): Promise<void>;

  /**
   * Tears down all contextual instances in reverse creation order (`@PreDestroy()` and `@Disposes()`).
   */
  dispose(): Promise<void>;
}

/**
 * Root and hierarchical Angular `InjectionToken` holding the active {@link CdiBridgeLookup} instance.
 */
export const CDI_CONTAINER_BRIDGE: InjectionToken<CdiBridgeLookup> =
  /* @__PURE__ */ new InjectionToken<CdiBridgeLookup>('@sateen/plugin-angular:CDI_CONTAINER_BRIDGE');

/**
 * Validates and trims a contract name passed to {@link defineAngularContract} or `defineAsyncContract`.
 *
 * @param name - Candidate contract identifier.
 */
export function assertValidAngularContractName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    throw new CdiDeploymentError(
      'CONFIGURATION_ERROR',
      'defineAngularContract(name) requires a non-empty TypeScript interface or contract name.'
    );
  }
  return trimmed;
}

/**
 * Creates a tree-shakable Angular `InjectionToken<ContractType>` backed by the active {@link CDI_CONTAINER_BRIDGE} for plain TypeScript interfaces that do not declare a framework-free `defineContract<T>()` companion.
 *
 * @param name - Exported TypeScript interface identifier resolved in the CDI graph.
 * @param options - Optional `@Named` qualifier settings.
 */
/* @__NO_SIDE_EFFECTS__ */
export function defineAngularContract<ContractType>(
  name: string,
  options?: AngularContractOptions
): InjectionToken<ContractType> {
  const trimmed = assertValidAngularContractName(name);
  const metadata: AngularContractMetadata = {
    contractName: trimmed,
    qualifier: options?.qualifier
  };
  const token = new InjectionToken<ContractType>(`@sateen/plugin-angular:${trimmed}`, {
    providedIn: 'root',
    factory: () => {
      const bridge = ngInject(CDI_CONTAINER_BRIDGE, { optional: true });
      if (bridge === null) {
        if (options?.optional === true) {
          return null as unknown as ContractType;
        }
        throw new CdiDeploymentError(
          'CONFIGURATION_ERROR',
          `Cannot resolve Angular contract '${trimmed}': no @sateen/plugin-angular provider (provide<Prefix>Cdi or provideTestDeployment) is registered in the active EnvironmentInjector.`
        );
      }
      if (options?.optional === true && !bridge.hasByName(trimmed, options.qualifier)) {
        return null as unknown as ContractType;
      }
      return bridge.getByName<ContractType>(trimmed, options?.qualifier);
    }
  });
  Object.defineProperty(token, CDI_ANGULAR_CONTRACT_METADATA, {
    value: metadata,
    enumerable: false,
    configurable: false,
    writable: false
  });
  return token;
}

/**
 * Extracts {@link AngularContractMetadata} when `value` was created by {@link defineAngularContract}; returns `undefined` otherwise.
 *
 * @param value - Candidate token value.
 */
/* @__NO_SIDE_EFFECTS__ */
export function readAngularContractMetadata(value: unknown): AngularContractMetadata | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  return (value as { readonly [CDI_ANGULAR_CONTRACT_METADATA]?: AngularContractMetadata })[
    CDI_ANGULAR_CONTRACT_METADATA
  ];
}

/**
 * Formats the actionable `[CDI:GENERIC_TOKEN_ERASED]` error message surfaced whenever a generic contract or bean class reaches runtime with stripped `<Type>` arguments.
 *
 * @param contractName - Unparameterized generic contract or class name (`'Repository'`).
 * @param typeParameters - Declared generic type parameter names (defaults to `['T']`).
 */
/* @__NO_SIDE_EFFECTS__ */
export function formatGenericTokenErasedMessage(
  contractName: string,
  typeParameters: readonly string[] = ['T']
): string {
  const paramsText = typeParameters.join(', ');
  const signature = `${contractName}<${paramsText}>`;
  return `[CDI:GENERIC_TOKEN_ERASED] Generic contract '${signature}' reached runtime with erased type arguments ('<${paramsText}>' was stripped during compilation). Register '@sateen/plugin-angular/jest' in jest.config.ts (or '@sateen/plugin-angular' builder in angular.json) so 'inject(${contractName}<Type>)' preserves '<Type>'.`;
}

/**
 * Creates a runtime sentinel {@link CdiContract} for a generic TypeScript `interface` (`Repository<T>`) that throws an actionable
 * `GENERIC_TOKEN_ERASED` {@link CdiDeploymentError} if `inject(Repository<Order>)` reaches runtime without `@sateen/plugin-angular`'s pre-erasure AST transform.
 *
 * @param contractName - Unparameterized generic contract name (`'Repository'`).
 * @param typeParameters - Generic type parameter names declared on the interface (defaults to `['T']`).
 */
/* @__NO_SIDE_EFFECTS__ */
export function createGenericContractSentinel<ContractType = unknown>(
  contractName: string,
  typeParameters: readonly string[] = ['T']
): CdiContract<ContractType> {
  const trimmed = assertValidAngularContractName(contractName);
  const frozenParams = Object.freeze([...typeParameters]);
  const signature = `${trimmed}<${frozenParams.join(', ')}>`;
  const message = formatGenericTokenErasedMessage(trimmed, frozenParams);

  const failErased = (): never => {
    throw new CdiDeploymentError('GENERIC_TOKEN_ERASED', message);
  };

  const sentinel = function CdiGenericContractSentinel(): never {
    return failErased();
  };

  const sentinelMeta: GenericContractSentinelMetadata = Object.freeze({
    contractName: trimmed,
    typeParameters: frozenParams,
    signature
  });

  Object.defineProperty(sentinel, 'name', { value: trimmed, configurable: true });
  Object.defineProperty(sentinel, CDI_CONTRACT_METADATA, {
    value: Object.freeze({ contractName: trimmed }),
    enumerable: false,
    configurable: false,
    writable: false
  });
  Object.defineProperty(sentinel, CDI_ANGULAR_GENERIC_SENTINEL, {
    value: sentinelMeta,
    enumerable: false,
    configurable: false,
    writable: false
  });
  Object.defineProperty(sentinel, 'ɵprov', {
    value: ɵɵdefineInjectable({
      token: sentinel,
      providedIn: 'root',
      factory: failErased
    }),
    enumerable: false,
    configurable: false,
    writable: false
  });

  return sentinel as unknown as CdiContract<ContractType>;
}

/**
 * Reads {@link GenericContractSentinelMetadata} when `value` was created by {@link createGenericContractSentinel}; returns `undefined` otherwise.
 *
 * @param value - Candidate token value.
 */
/* @__NO_SIDE_EFFECTS__ */
export function readGenericContractMetadata(value: unknown): GenericContractSentinelMetadata | undefined {
  if (typeof value !== 'function') {
    return undefined;
  }
  return (value as { readonly [CDI_ANGULAR_GENERIC_SENTINEL]?: GenericContractSentinelMetadata })[
    CDI_ANGULAR_GENERIC_SENTINEL
  ];
}

/**
 * Throws a `GENERIC_TOKEN_ERASED` {@link CdiDeploymentError} if `token` is an unrewritten generic contract sentinel.
 *
 * @param token - Candidate lookup token passed at runtime.
 */
export function assertNotErasedGenericToken(token: unknown): void {
  const meta = readGenericContractMetadata(token);
  if (meta !== undefined) {
    throw new CdiDeploymentError(
      'GENERIC_TOKEN_ERASED',
      formatGenericTokenErasedMessage(meta.contractName, meta.typeParameters)
    );
  }
}
