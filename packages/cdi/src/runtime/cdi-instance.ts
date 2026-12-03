/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '../errors';
import type { ContainerScope } from '../scope';
import type { CdiInstanceDescriptor, Constructable, Instance, QualifierFilter, QualifierInput } from '../types';
import { type CdiContract, readContractMetadata } from './contract-token';
import {
  ANY_QUALIFIER,
  formatQualifierSetKey,
  normalizeQualifierFilter,
  normalizeQualifierSet,
  qualifierSetMatches,
  resolveStoredQualifiers
} from './qualifier-utils';

type InstanceSubtypeFilter = {
  readonly typeName: string;
  readonly ctor?: Constructable<unknown>;
};

function narrowInstanceCandidates<BeanType>(
  candidates: readonly CdiInstanceDescriptor<BeanType>[]
): readonly CdiInstanceDescriptor<BeanType>[] {
  const alternatives = candidates.filter(candidate => candidate.alternative);
  if (alternatives.length > 0) {
    const maxPriority = Math.max(...alternatives.map(alt => alt.priority));
    return alternatives.filter(alt => alt.priority === maxPriority);
  }
  const primaries = candidates.filter(candidate => candidate.primary);
  if (primaries.length > 0) {
    return primaries;
  }
  const closed = candidates.filter(candidate => !candidate.isOpenSpecialization);
  return closed.length > 0 ? closed : candidates;
}

class RuntimeCdiInstance<BeanType> implements Instance<BeanType> {
  public constructor(
    private readonly candidates: readonly CdiInstanceDescriptor<BeanType>[],
    private readonly scope: Pick<ContainerScope<object, object>, 'destroyInstance' | 'getPluginCandidates'>,
    private readonly rootLabel: string,
    private readonly activeQualifiers: readonly string[],
    private readonly activeSubtypes: readonly InstanceSubtypeFilter[] = []
  ) {}

  public get(): BeanType {
    return this.resolveCandidateSync(this.selectUnambiguousCandidate());
  }

  public async getAsync(): Promise<BeanType> {
    return this.resolveCandidateAsync(this.selectUnambiguousCandidate());
  }

  public isUnsatisfied(): boolean {
    return this.evaluateCandidates().filtered.length === 0;
  }

  public isAmbiguous(): boolean {
    return this.evaluateCandidates().narrowed.length > 1;
  }

  public isResolvable(): boolean {
    return this.evaluateCandidates().narrowed.length === 1;
  }

  public select<SubBeanType extends BeanType>(
    subtype: Constructable<SubBeanType> | CdiContract<SubBeanType>,
    ...qualifiers: readonly QualifierInput[]
  ): Instance<SubBeanType>;
  public select(...qualifiers: readonly [QualifierInput, ...QualifierInput[]]): Instance<BeanType>;
  public select<SubBeanType extends BeanType = BeanType>(
    first: Constructable<SubBeanType> | CdiContract<SubBeanType> | QualifierInput,
    ...rest: readonly QualifierInput[]
  ): Instance<SubBeanType> {
    if (typeof first === 'function') {
      const contractMeta = readContractMetadata(first);
      const subtypeFilter: InstanceSubtypeFilter =
        contractMeta !== undefined ? { typeName: contractMeta.contractName } : { typeName: first.name, ctor: first };
      const rawQualifiers =
        contractMeta !== undefined
          ? [...resolveStoredQualifiers(contractMeta.qualifiers, contractMeta.qualifier), ...rest]
          : rest;
      const added = normalizeQualifierSet(rawQualifiers);
      const nextQualifiers =
        added.length > 0
          ? [...new Set([...this.activeQualifiers.filter(q => q !== ANY_QUALIFIER), ...added])].sort()
          : this.activeQualifiers;
      return new RuntimeCdiInstance<SubBeanType>(
        this.candidates as unknown as readonly CdiInstanceDescriptor<SubBeanType>[],
        this.scope,
        this.rootLabel,
        nextQualifiers,
        [...this.activeSubtypes, subtypeFilter]
      );
    }

    const added = normalizeQualifierSet([first, ...rest]);
    const baseWithoutAny = this.activeQualifiers.filter(q => q !== ANY_QUALIFIER);
    const merged = [...new Set([...baseWithoutAny, ...added])].sort();
    return new RuntimeCdiInstance<SubBeanType>(
      this.candidates as unknown as readonly CdiInstanceDescriptor<SubBeanType>[],
      this.scope,
      this.rootLabel,
      merged,
      this.activeSubtypes
    );
  }

  public toArray(): readonly BeanType[] {
    return [...this];
  }

  public async toArrayAsync(): Promise<readonly BeanType[]> {
    const resolved: BeanType[] = [];
    for await (const item of this) {
      resolved.push(item);
    }
    return resolved;
  }

  public destroy(instance: BeanType): Promise<void> {
    return this.scope.destroyInstance(instance);
  }

  public *[Symbol.iterator](): Iterator<BeanType> {
    for (const candidate of this.evaluateCandidates().filtered) {
      yield this.resolveCandidateSync(candidate);
    }
  }

  public async *[Symbol.asyncIterator](): AsyncIterator<BeanType> {
    for (const candidate of this.evaluateCandidates().filtered) {
      yield await this.resolveCandidateAsync(candidate);
    }
  }

  private get displayLabel(): string {
    return this.activeSubtypes.length > 0
      ? this.activeSubtypes[this.activeSubtypes.length - 1].typeName
      : this.rootLabel;
  }

  private selectUnambiguousCandidate(): CdiInstanceDescriptor<BeanType> {
    const { filtered, narrowed } = this.evaluateCandidates();
    const label = this.displayLabel;
    if (filtered.length === 0) {
      const qualKey = formatQualifierSetKey(this.activeQualifiers);
      const qualNote = qualKey !== undefined ? ` with qualifier '${qualKey}'` : '';
      throw new CdiDeploymentError(
        'MISSING_BINDING',
        `Unsatisfied Instance<${label}>${qualNote}: no matching beans available.`
      );
    }
    if (narrowed.length > 1) {
      throw new CdiDeploymentError(
        'AMBIGUOUS_BINDING',
        `Ambiguous Instance<${label}>: matched [${narrowed.map(candidate => candidate.name).join(', ')}].`
      );
    }
    return narrowed[0];
  }

  private resolveCandidateSync(candidate: CdiInstanceDescriptor<BeanType>): BeanType {
    if (candidate.resolve === undefined) {
      throw new CdiDeploymentError(
        'EAGER_DEPENDENCY_ON_LAZY_BEAN',
        `Cannot synchronously resolve @Lazy or asynchronous candidate '${candidate.name}' from Instance<${this.displayLabel}>. Use getAsync(), toArrayAsync(), or for await (... of instance) instead.`
      );
    }
    return candidate.resolve();
  }

  private resolveCandidateAsync(candidate: CdiInstanceDescriptor<BeanType>): Promise<BeanType> {
    if (candidate.resolveAsync !== undefined) {
      return candidate.resolveAsync();
    }
    return Promise.resolve((candidate.resolve as () => BeanType)());
  }

  private matchesSubtypes(candidate: CdiInstanceDescriptor<BeanType>): boolean {
    for (const sub of this.activeSubtypes) {
      if (sub.typeName === this.rootLabel) {
        continue;
      }
      if (candidate.exposedTypes !== undefined) {
        if (!candidate.exposedTypes.includes(sub.typeName)) {
          return false;
        }
        continue;
      }
      if (candidate.name === sub.typeName) {
        continue;
      }
      if (sub.ctor !== undefined && candidate.resolve !== undefined && candidate.resolve() instanceof sub.ctor) {
        continue;
      }
      return false;
    }
    return true;
  }

  private evaluateCandidates(): {
    readonly filtered: readonly CdiInstanceDescriptor<BeanType>[];
    readonly narrowed: readonly CdiInstanceDescriptor<BeanType>[];
  } {
    const combined: CdiInstanceDescriptor<BeanType>[] = [
      ...this.candidates,
      ...this.scope.getPluginCandidates<BeanType>(this.rootLabel)
    ];
    const matching = combined.filter(
      candidate =>
        this.matchesSubtypes(candidate) &&
        qualifierSetMatches(
          resolveStoredQualifiers(candidate.qualifiers, candidate.qualifier),
          this.activeQualifiers,
          candidate.explicitDefault === true,
          candidate.nonbindingKeys
        )
    );
    matching.sort((left, right) =>
      right.priority !== left.priority ? right.priority - left.priority : left.name.localeCompare(right.name)
    );
    const narrowed = matching.length > 0 ? narrowInstanceCandidates(matching) : [];
    return { filtered: matching, narrowed };
  }
}

/**
 * Constructs a JSR-365 {@link Instance} programmatic lookup handle over a pre-indexed candidate set and active runtime plugins.
 *
 * @param candidates - Synchronous and/or asynchronous candidate descriptors matching the requested bean type.
 * @param scope - Owning {@link ContainerScope} used for `@Dependent` instance destruction and dynamic plugin lookup.
 * @param label - Human-readable target type name used in diagnostic messages and runtime plugin channel matching.
 * @param activeQualifier - Optional initial qualifier or multi-qualifier filter.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createCdiInstance<BeanType>(
  candidates: readonly CdiInstanceDescriptor<BeanType>[],
  scope: Pick<ContainerScope<object, object>, 'destroyInstance' | 'getPluginCandidates'>,
  label: string,
  activeQualifier?: QualifierFilter
): Instance<BeanType> {
  return new RuntimeCdiInstance(candidates, scope, label, normalizeQualifierFilter(activeQualifier));
}
