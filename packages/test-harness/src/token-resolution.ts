/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CdiContract, Constructable } from '@sateen/cdi';

/**
 * Runtime bean or interface token accepted by {@link TestDeployment.resolve}, {@link ScopedTestContext.resolve},
 * and Vitest fixture maps: any concrete class constructor, abstract class constructor, or {@link CdiContract} token.
 *
 * @typeParam InstanceType - Bean or interface type resolved by this token.
 */
export type TestToken<InstanceType = unknown> = Constructable<InstanceType> | CdiContract<InstanceType>;

/**
 * Extracts the resolved instance type produced by a {@link TestToken} (`Constructable<InstanceType>` or `CdiContract<ContractType>`).
 *
 * @typeParam TokenType - Class constructor or {@link CdiContract} token type.
 */
export type ResolvedTokenType<TokenType> =
  TokenType extends CdiContract<infer ContractType>
    ? ContractType
    : TokenType extends Constructable<infer InstanceType>
      ? InstanceType
      : never;

/**
 * Mapping from fixture property keys to {@link TestToken} entries accepted by {@link TestDeployment.resolve}
 * and {@link ScopedTestContext.resolve}.
 */
export type TokenMap = Readonly<Record<string, TestToken<unknown>>>;

/**
 * Strongly typed record returned by {@link TestDeployment.resolve} and {@link ScopedTestContext.resolve},
 * mapping each key from `MapType` to its resolved bean or contract instance.
 *
 * @typeParam MapType - Mapping of fixture keys to {@link TestToken} entries.
 */
export type ResolvedTokenMap<MapType extends TokenMap> = {
  readonly [Key in keyof MapType]: ResolvedTokenType<MapType[Key]>;
};

/**
 * Resolves every entry in `tokens` using `lookup` and returns a strongly typed {@link ResolvedTokenMap}.
 *
 * @typeParam MapType - Mapping of fixture keys to {@link TestToken} entries.
 * @param tokens - Record mapping fixture names to class constructors or {@link CdiContract} tokens.
 * @param lookup - Resolver function delegating each token lookup to the active scope or deployment.
 */
export function resolveTokensFromLookup<MapType extends TokenMap>(
  tokens: MapType,
  lookup: (token: TestToken<unknown>) => unknown
): ResolvedTokenMap<MapType> {
  const resolved: Record<string, unknown> = {};
  for (const [key, token] of Object.entries(tokens)) {
    resolved[key] = lookup(token);
  }
  return resolved as ResolvedTokenMap<MapType>;
}
