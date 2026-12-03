/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '../errors';
import type { QualifierFilter } from '../types';
import { formatQualifierSetKey, normalizeQualifierFilter } from './qualifier-utils';

/**
 * Cross-realm global symbol key storing {@link ContractMetadata} on {@link CdiContract} companion functions.
 *
 * Uses `Symbol.for(...)` so ESM (`import`) and CommonJS (`require`) module realms recognize identical contract tokens.
 */
export const CDI_CONTRACT_METADATA: unique symbol = Symbol.for('@sateen/cdi/contract-metadata') as never;

/**
 * Optional configuration accepted when declaring a {@link CdiContract} token via {@link defineContract}.
 */
export type ContractOptions = {
  /**
   * Optional `@Named` qualifier string, structured {@link QualifierRecord}, or array of stacked qualifiers associated with this contract token.
   */
  readonly qualifier?: QualifierFilter;
};

/**
 * Runtime metadata attached to a {@link CdiContract} companion value created via {@link defineContract}.
 */
export type ContractMetadata = {
  /**
   * Canonical TypeScript interface or contract identifier (`'PurchaseGateway'`).
   */
  readonly contractName: string;

  /**
   * Optional `@Named` or canonical qualifier string bound to this contract token.
   */
  readonly qualifier?: string;

  /**
   * Optional canonical sorted qualifier set bound to this contract token.
   */
  readonly qualifiers?: readonly string[];
};

/**
 * Framework-free runtime contract token structurally compatible with Angular's `AbstractType<ContractType>`
 * (`abstract new (...args: never) => ContractType`) and consumable by `@sateen/test-harness` and `@sateen/plugin-angular`.
 *
 * Supports TypeScript Type + Value declaration merging alongside `export interface`:
 * ```ts
 * export interface PurchaseGateway {
 *   charge(planId: string): Promise<string>;
 * }
 * export const PurchaseGateway = defineContract<PurchaseGateway>('PurchaseGateway');
 * ```
 *
 * @typeParam ContractType - Behavioral interface represented by this contract token.
 */
export type CdiContract<ContractType = unknown> = (abstract new (
  ...args: never
) => ContractType) & {
  /**
   * Canonical contract metadata brand inspected by `@sateen/test-harness` and `@sateen/plugin-angular`.
   */
  readonly [CDI_CONTRACT_METADATA]: ContractMetadata;
};

/**
 * Declares a zero-dependency runtime {@link CdiContract} companion token for a TypeScript `interface`,
 * enabling `inject(Contract)` in `@sateen/plugin-angular` and `deployment.get(Contract)` in `@sateen/test-harness`
 * while remaining tree-shakable when unused.
 *
 * @typeParam ContractType - TypeScript `interface` represented by this contract token.
 * @param contractName - Non-empty canonical interface name (for example `'PurchaseGateway'`).
 * @param options - Optional contract qualifier metadata.
 */
/* @__NO_SIDE_EFFECTS__ */
export function defineContract<ContractType = unknown>(
  contractName: string,
  options?: ContractOptions
): CdiContract<ContractType> {
  const normalized = contractName.trim();
  if (normalized.length === 0) {
    throw new CdiDeploymentError(
      'CONFIGURATION_ERROR',
      'Contract name passed to defineContract(...) must be a non-empty string.'
    );
  }

  const normalizedQualifiers =
    options?.qualifier !== undefined ? normalizeQualifierFilter(options.qualifier) : undefined;
  const metadata: ContractMetadata =
    normalizedQualifiers !== undefined && normalizedQualifiers.length > 0
      ? Object.freeze({
          contractName: normalized,
          qualifier: formatQualifierSetKey(normalizedQualifiers),
          ...(normalizedQualifiers.length > 1 ? { qualifiers: Object.freeze(normalizedQualifiers) } : {})
        })
      : Object.freeze({ contractName: normalized });

  const token = function CdiContractToken(): never {
    throw new CdiDeploymentError(
      'CONFIGURATION_ERROR',
      `CdiContract '${normalized}' is an abstract interface token and cannot be invoked directly.`
    );
  };

  Object.defineProperty(token, 'name', {
    value: normalized,
    configurable: true
  });
  Object.defineProperty(token, CDI_CONTRACT_METADATA, {
    value: metadata,
    enumerable: false,
    writable: false,
    configurable: false
  });

  return token as unknown as CdiContract<ContractType>;
}

/**
 * Reads {@link ContractMetadata} from a value if it is a {@link CdiContract} created via {@link defineContract},
 * or returns `undefined` for any other value.
 *
 * @param value - Candidate runtime value to inspect.
 */
/* @__NO_SIDE_EFFECTS__ */
export function readContractMetadata(value: unknown): ContractMetadata | undefined {
  if (typeof value !== 'function') {
    return undefined;
  }
  return (value as { readonly [CDI_CONTRACT_METADATA]?: ContractMetadata })[CDI_CONTRACT_METADATA];
}
