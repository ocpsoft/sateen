/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '../errors';
import type { QualifierFilter, QualifierInput, QualifierRecord, QualifierValue } from '../types';

/**
 * Built-in JSR-365 `@Default` qualifier token implicitly carried by unqualified and `@Named`-only beans.
 */
export const DEFAULT_QUALIFIER = '@Default';

/**
 * Built-in JSR-365 `@Any` qualifier token implicitly carried by every active managed and producer bean.
 */
export const ANY_QUALIFIER = '@Any';

/**
 * Formats a multi-attribute {@link QualifierRecord} into its canonical key-sorted CDI qualifier string (`'@{region="eu",tier=1}'`),
 * optionally omitting attributes marked `@Nonbinding` (`nonbindingKeys`).
 *
 * @param spec - Structured qualifier attribute record containing at least one primitive key/value entry.
 * @param nonbindingKeys - Optional attribute names stripped from the canonical matching key per JSR-365 §5.2.5.
 */
/* @__NO_SIDE_EFFECTS__ */
export function formatQualifierRecord(
  spec: QualifierRecord,
  nonbindingKeys?: ReadonlySet<string> | readonly string[]
): string {
  const rawKeys = Object.keys(spec);
  if (rawKeys.length === 0) {
    throw new CdiDeploymentError(
      'CONFIGURATION_ERROR',
      'Structured qualifier object must declare at least one attribute.'
    );
  }
  const excluded =
    nonbindingKeys === undefined ? undefined : nonbindingKeys instanceof Set ? nonbindingKeys : new Set(nonbindingKeys);
  const bindingKeys = (excluded === undefined ? rawKeys : rawKeys.filter(key => !excluded.has(key))).sort();
  const entries = bindingKeys.map(key => `${key}=${JSON.stringify(spec[key])}`);
  return `@{${entries.join(',')}}`;
}

/**
 * Parses a canonical structured qualifier token (`'@{region="eu",tier=1}'`) back into its {@link QualifierRecord},
 * or returns `undefined` for plain `@Named` / built-in string qualifiers.
 *
 * @param canonical - Canonical qualifier string to inspect.
 */
/* @__NO_SIDE_EFFECTS__ */
export function parseCanonicalQualifierRecord(canonical: string): QualifierRecord | undefined {
  if (!(canonical.startsWith('@{') && canonical.endsWith('}'))) {
    return undefined;
  }
  const inner = canonical.slice(2, -1);
  if (inner.length === 0) {
    return {};
  }
  const out: Record<string, QualifierValue> = {};
  let cursor = 0;
  while (cursor < inner.length) {
    const eqIndex = inner.indexOf('=', cursor);
    const key = inner.slice(cursor, eqIndex);
    cursor = eqIndex + 1;
    if (inner[cursor] === '"') {
      let endQuote = cursor + 1;
      while (endQuote < inner.length) {
        if (inner[endQuote] === '\\') {
          endQuote += 2;
          continue;
        }
        if (inner[endQuote] === '"') {
          break;
        }
        endQuote += 1;
      }
      out[key] = JSON.parse(inner.slice(cursor, endQuote + 1)) as string;
      cursor = endQuote + 1;
    } else {
      const nextComma = inner.indexOf(',', cursor);
      const rawEnd = nextComma === -1 ? inner.length : nextComma;
      out[key] = JSON.parse(inner.slice(cursor, rawEnd)) as number | boolean;
      cursor = rawEnd;
    }
    if (inner[cursor] === ',') {
      cursor += 1;
    }
  }
  return out;
}

/**
 * Normalizes either a `@Named` string qualifier or a structured {@link QualifierRecord} into its canonical comparison string.
 *
 * @param input - String qualifier identifier or structured attribute object.
 * @param nonbindingKeys - Optional attribute names omitted from structured qualifier comparison keys.
 */
/* @__NO_SIDE_EFFECTS__ */
export function canonicalizeQualifier(
  input: QualifierInput,
  nonbindingKeys?: ReadonlySet<string> | readonly string[]
): string {
  return typeof input === 'string' ? input : formatQualifierRecord(input, nonbindingKeys);
}

/**
 * Normalizes an iterable of {@link QualifierInput} values into a deduplicated, canonically sorted qualifier array.
 *
 * @param inputs - Qualifier strings or structured attribute records.
 * @param nonbindingKeys - Optional `@Nonbinding` attribute keys stripped from structured records.
 */
/* @__NO_SIDE_EFFECTS__ */
export function normalizeQualifierSet(
  inputs: Iterable<QualifierInput>,
  nonbindingKeys?: ReadonlySet<string> | readonly string[]
): readonly string[] {
  const unique = new Set<string>();
  for (const item of inputs) {
    unique.add(canonicalizeQualifier(item, nonbindingKeys));
  }
  return [...unique].sort();
}

/**
 * Normalizes an optional single {@link QualifierInput} or array of {@link QualifierInput} items into a sorted qualifier set.
 *
 * @param filter - Optional single qualifier or array of stacked qualifiers.
 */
/* @__NO_SIDE_EFFECTS__ */
export function normalizeQualifierFilter(filter: QualifierFilter | undefined): readonly string[] {
  if (filter === undefined) {
    return [];
  }
  if (Array.isArray(filter)) {
    return normalizeQualifierSet(filter as readonly QualifierInput[]);
  }
  return [canonicalizeQualifier(filter as QualifierInput)];
}

/**
 * Returns `true` when `qualifier` is a custom structured qualifier token (`'@{...}'`).
 *
 * @param qualifier - Canonical qualifier token.
 */
/* @__NO_SIDE_EFFECTS__ */
export function isCustomStructuredQualifier(qualifier: string): boolean {
  return qualifier.startsWith('@{');
}

/**
 * Evaluates JSR-365 §2.3.1 `@Default` membership: a bean carries `@Default` when it declares no qualifiers other than
 * `@Named` or `@Any`, or when `@Default()` is explicitly stacked on it.
 *
 * @param beanQualifiers - Canonical explicit qualifiers attached to the bean.
 * @param explicitDefault - Whether `@Default()` was explicitly applied to the bean.
 */
/* @__NO_SIDE_EFFECTS__ */
export function hasDefaultQualifier(beanQualifiers: readonly string[], explicitDefault = false): boolean {
  if (explicitDefault || beanQualifiers.includes(DEFAULT_QUALIFIER)) {
    return true;
  }
  return !beanQualifiers.some(isCustomStructuredQualifier);
}

function matchesSingleQualifierToken(
  beanQualifiers: readonly string[],
  requestedToken: string,
  beanNonbindingKeys?: readonly string[]
): boolean {
  if (beanQualifiers.includes(requestedToken)) {
    return true;
  }
  if (beanNonbindingKeys === undefined || beanNonbindingKeys.length === 0) {
    return false;
  }
  const parsed = parseCanonicalQualifierRecord(requestedToken);
  if (parsed === undefined || Object.keys(parsed).length === 0) {
    return false;
  }
  const stripped = formatQualifierRecord(parsed, beanNonbindingKeys);
  return beanQualifiers.includes(stripped);
}

/**
 * Evaluates JSR-365 §2.3 & §5.2 qualifier set matching:
 * - Requesting `@Any` matches every active bean of the type.
 * - Requesting no qualifiers (`[]`) or `@Default` requires {@link hasDefaultQualifier}.
 * - Requesting one or more explicit qualifiers matches any candidate whose qualifier set is a superset of the requested qualifiers
 *   (honoring `@Nonbinding` attribute stripping when `beanNonbindingKeys` is present).
 *
 * @param beanQualifiers - Canonical qualifier set declared on the candidate bean.
 * @param requestedQualifiers - Canonical qualifier set requested at the injection or lookup site.
 * @param explicitDefault - Whether `@Default()` was explicitly declared on the candidate bean.
 * @param beanNonbindingKeys - Optional `@Nonbinding` attribute keys declared by the candidate bean's qualifier factory.
 */
/* @__NO_SIDE_EFFECTS__ */
export function qualifierSetMatches(
  beanQualifiers: readonly string[],
  requestedQualifiers: readonly string[],
  explicitDefault = false,
  beanNonbindingKeys?: readonly string[]
): boolean {
  if (requestedQualifiers.length === 0) {
    return hasDefaultQualifier(beanQualifiers, explicitDefault);
  }
  if (requestedQualifiers.includes(DEFAULT_QUALIFIER) && !hasDefaultQualifier(beanQualifiers, explicitDefault)) {
    return false;
  }
  for (const req of requestedQualifiers) {
    if (req === ANY_QUALIFIER || req === DEFAULT_QUALIFIER) {
      continue;
    }
    if (!matchesSingleQualifierToken(beanQualifiers, req, beanNonbindingKeys)) {
      return false;
    }
  }
  return true;
}

/**
 * Formats a canonical qualifier set into a single deterministic identifier key (`'@{region="eu"}&checkout'`)
 * or `undefined` when the set is empty.
 *
 * @param qualifiers - Canonical sorted qualifier tokens.
 */
/* @__NO_SIDE_EFFECTS__ */
export function formatQualifierSetKey(qualifiers: readonly string[]): string | undefined {
  if (qualifiers.length === 0) {
    return undefined;
  }
  return qualifiers.length === 1 ? qualifiers[0] : qualifiers.join('&');
}

/**
 * Extracts a canonical qualifier array from optional `qualifiers` and legacy single `qualifier` fields.
 *
 * @param qualifiers - Canonical sorted qualifier array, if populated.
 * @param qualifier - Optional legacy single qualifier string.
 */
/* @__NO_SIDE_EFFECTS__ */
export function resolveStoredQualifiers(
  qualifiers: readonly string[] | undefined,
  qualifier: string | undefined
): readonly string[] {
  if (qualifiers !== undefined) {
    return qualifiers;
  }
  return qualifier !== undefined ? [qualifier] : [];
}

/**
 * Computes the event bus subscription channel key for an `@Observes()` / `@ObservesAsync()` listener.
 *
 * @param eventTypeName - Canonical payload type name.
 * @param rawQualifiers - Raw qualifier tokens extracted from the observer parameter.
 */
/* @__NO_SIDE_EFFECTS__ */
export function resolveObserverChannelKey(eventTypeName: string, rawQualifiers: readonly string[]): string {
  const effective = rawQualifiers.filter(q => q !== ANY_QUALIFIER && q !== DEFAULT_QUALIFIER);
  return effective.length > 0 ? `${eventTypeName}@${effective.join('&')}` : eventTypeName;
}

/**
 * Resolved primary and polymorphic channel keys returned by {@link buildEventEmitterChannelKeys}.
 */
export type EventEmitterChannelResolution = {
  /**
   * Most-specific qualified event channel key (`'EventType@q1&q2'` or `'EventType'`).
   */
  readonly primaryKey: string;

  /**
   * Ordered list of all polymorphic supertype and qualifier-subset channel keys notified on dispatch.
   */
  readonly channelKeys: readonly string[];
};

/**
 * Computes all polymorphic supertype and non-empty qualifier-subset channel keys dispatched when an `EventEmitter<T>` fires.
 *
 * @param eventTypeNames - Ordered payload type names from most-specific runtime type to transitive supertypes.
 * @param rawQualifiers - Raw qualifier tokens declared on the `EventEmitter<T>` injection point.
 */
/* @__NO_SIDE_EFFECTS__ */
export function buildEventEmitterChannelKeys(
  eventTypeNames: readonly string[],
  rawQualifiers: readonly string[]
): EventEmitterChannelResolution {
  const effective = rawQualifiers.filter(q => q !== ANY_QUALIFIER && q !== DEFAULT_QUALIFIER);
  const subsetSuffixes: string[] = [];
  if (effective.length > 0) {
    const subsets: string[][] = [];
    const totalMasks = 1 << effective.length;
    for (let mask = 1; mask < totalMasks; mask++) {
      const current: string[] = [];
      for (let bit = 0; bit < effective.length; bit++) {
        if ((mask & (1 << bit)) !== 0) {
          current.push(effective[bit]);
        }
      }
      subsets.push(current);
    }
    subsets.sort((left, right) => {
      if (right.length !== left.length) {
        return right.length - left.length;
      }
      return left.join('&').localeCompare(right.join('&'));
    });
    for (const sub of subsets) {
      subsetSuffixes.push(sub.join('&'));
    }
  }

  const channelKeys: string[] = [];
  for (const typeName of eventTypeNames) {
    for (const suffix of subsetSuffixes) {
      channelKeys.push(`${typeName}@${suffix}`);
    }
    channelKeys.push(typeName);
  }
  const primaryKey = subsetSuffixes.length > 0 ? `${eventTypeNames[0]}@${subsetSuffixes[0]}` : eventTypeNames[0];
  return { primaryKey, channelKeys };
}
