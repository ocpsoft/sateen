/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CanonicalTypeExpr } from '../generic-types';
import type { SymbolId } from '../models';
import type { CandidateClassRecord, OpenGenericTemplate } from './graph-contract-types';
import type { ResolvedExternalSlot } from './graph-node-types';

const EMPTY_CANDIDATES: readonly CandidateClassRecord[] = [];
const EMPTY_EXTERNALS: readonly ResolvedExternalSlot[] = [];
const EMPTY_OPEN_TEMPLATES: readonly OpenGenericTemplate[] = [];

/**
 * Constant-time (`O(1)`) inverted lookup index mapping target {@link SymbolId}s to matching active bean candidates,
 * open generic templates, and external dependency slots.
 */
export class CandidateTypeIndex {
  private readonly registeredCandidateIds = new Set<SymbolId>();
  private readonly byExposedTypeId = new Map<SymbolId, CandidateClassRecord[]>();
  private readonly externalsByName = new Map<string, ResolvedExternalSlot>();
  private readonly externalsByTargetId = new Map<SymbolId, ResolvedExternalSlot[]>();
  private readonly openBeansBySymbolId = new Map<SymbolId, OpenGenericTemplate[]>();
  private readonly openDecoratorTemplates: OpenGenericTemplate[] = [];
  private readonly potentialClasses: CandidateClassRecord[] = [];

  /**
   * Indexes a non-decorator {@link CandidateClassRecord} under each of its exposed type {@link SymbolId}s.
   */
  public registerCandidate(record: CandidateClassRecord): void {
    if (record.info.decorator || this.registeredCandidateIds.has(record.id)) {
      return;
    }
    this.registeredCandidateIds.add(record.id);
    for (const typeId of record.exposedTypeIds) {
      let bucket = this.byExposedTypeId.get(typeId);
      if (bucket === undefined) {
        bucket = [];
        this.byExposedTypeId.set(typeId, bucket);
      }
      bucket.push(record);
    }
  }

  /**
   * Indexes a {@link ResolvedExternalSlot} under its `targetSymbolId`, replacing any prior slot with the same scope and `propertyName`.
   */
  public registerExternal(slot: ResolvedExternalSlot): void {
    const slotKey = `${slot.scope ?? ''}::${slot.propertyName}`;
    const previous = this.externalsByName.get(slotKey);
    if (previous !== undefined) {
      const prevBucket = this.externalsByTargetId.get(previous.targetSymbolId) as ResolvedExternalSlot[];
      prevBucket.splice(prevBucket.indexOf(previous), 1);
    }
    this.externalsByName.set(slotKey, slot);
    let bucket = this.externalsByTargetId.get(slot.targetSymbolId);
    if (bucket === undefined) {
      bucket = [];
      this.externalsByTargetId.set(slot.targetSymbolId, bucket);
    }
    bucket.push(slot);
  }

  /**
   * Indexes an {@link OpenGenericTemplate} either as an open `@Decorator` or under its exposed symbol IDs.
   */
  public registerOpenTemplate(template: OpenGenericTemplate): void {
    if (template.info.decorator) {
      this.openDecoratorTemplates.push(template);
      return;
    }
    for (const pattern of template.exposedPatterns) {
      const symPattern = pattern as Extract<CanonicalTypeExpr, { readonly kind: 'symbol' }>;
      let list = this.openBeansBySymbolId.get(symPattern.symbolId);
      if (list === undefined) {
        list = [];
        this.openBeansBySymbolId.set(symPattern.symbolId, list);
      }
      list.push(template);
    }
  }

  /**
   * Returns all active non-decorator candidates exposing `targetId` in `O(1)` time.
   */
  public getCandidatesForType(targetId: SymbolId): readonly CandidateClassRecord[] {
    return this.byExposedTypeId.get(targetId) ?? EMPTY_CANDIDATES;
  }

  /**
   * Returns all external slots bound to `targetId` in `O(1)` time.
   */
  public getExternalsForType(targetId: SymbolId): readonly ResolvedExternalSlot[] {
    return this.externalsByTargetId.get(targetId) ?? EMPTY_EXTERNALS;
  }

  /**
   * Returns all non-decorator open generic templates whose exposed patterns match `symbolId` in `O(1)` time.
   */
  public getOpenBeanTemplatesForSymbol(symbolId: SymbolId): readonly OpenGenericTemplate[] {
    return this.openBeansBySymbolId.get(symbolId) ?? EMPTY_OPEN_TEMPLATES;
  }

  /**
   * Returns all registered open generic `@Decorator()` templates.
   */
  public getOpenDecoratorTemplates(): readonly OpenGenericTemplate[] {
    return this.openDecoratorTemplates;
  }

  /**
   * Records a concrete non-decorator class present in the archive for structural `Did-You-Mean` diagnostics.
   */
  public registerPotentialClass(record: CandidateClassRecord): void {
    if (!record.info.decorator) {
      this.potentialClasses.push(record);
    }
  }

  /**
   * Returns all concrete non-decorator classes present in the archive.
   */
  public getPotentialClasses(): readonly CandidateClassRecord[] {
    return this.potentialClasses;
  }
}
