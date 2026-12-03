/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '../../errors';
import {
  type CanonicalTypeExpr,
  canonicalizeTypeExpr,
  formatCanonicalKey,
  formatReadableType,
  substituteTypeExpr
} from '../generic-types';
import {
  isAnalyzableFileOrigin,
  type ModuleResolver,
  type ParsedClassInfo,
  type ParsedConstructorParam,
  type ParsedInitializerMethod,
  type ParsedMemberInjection,
  type ParsedSourceFile,
  type ParsedTypeExpr,
  type SymbolId
} from '../models';
import type { HeritageFrame } from './graph-contract-types';

/**
 * Resolves transitive supertypes, generic heritage substitutions, `@Typed` restrictions, and inherited constructors, members, and lifecycle methods.
 */
export class HeritageHierarchyResolver {
  private readonly classesByNameCache = new WeakMap<ParsedSourceFile, ReadonlyMap<string, ParsedClassInfo>>();

  public constructor(private readonly resolver: ModuleResolver) {}

  private getClassByName(parsed: ParsedSourceFile, className: string): ParsedClassInfo | undefined {
    let byName = this.classesByNameCache.get(parsed);
    if (byName === undefined) {
      const built = new Map<string, ParsedClassInfo>();
      for (const cls of parsed.classes) {
        built.set(cls.name, cls);
      }
      this.classesByNameCache.set(parsed, built);
      byName = built;
    }
    return byName.get(className);
  }

  public splitSymbolId(symbolId: SymbolId): readonly [string, string] {
    const idx = symbolId.indexOf('#');
    return [symbolId.slice(0, idx), symbolId.slice(idx + 1)];
  }

  public mergeTypeImports(target: Map<string, Set<string>>, additions: ReadonlyMap<string, ReadonlySet<string>>): void {
    for (const [filePath, names] of additions.entries()) {
      let set = target.get(filePath);
      if (set === undefined) {
        set = new Set<string>();
        target.set(filePath, set);
      }
      for (const n of names) {
        set.add(n);
      }
    }
  }

  public computeExposedTypes(
    unrestrictedExprs: readonly CanonicalTypeExpr[],
    typedRawExprs: readonly ParsedTypeExpr[] | undefined,
    fromFilePath: string,
    typeParamScope: ReadonlySet<string>,
    ownerLabel: string
  ): readonly CanonicalTypeExpr[] {
    if (typedRawExprs === undefined) {
      return unrestrictedExprs;
    }
    const allowedByKey = new Map<SymbolId, CanonicalTypeExpr>();
    for (const expr of unrestrictedExprs) {
      allowedByKey.set(formatCanonicalKey(expr), expr);
    }
    const restricted: CanonicalTypeExpr[] = [];
    for (const rawTyped of typedRawExprs) {
      const canon = canonicalizeTypeExpr(rawTyped, fromFilePath, this.resolver, typeParamScope);
      const key = formatCanonicalKey(canon);
      const matched = allowedByKey.get(key);
      if (matched === undefined) {
        throw new CdiDeploymentError(
          'INVALID_TYPED_RESTRICTION',
          `@Typed restriction '${formatReadableType(canon)}' on '${ownerLabel}' is not assignable from '${ownerLabel}'.`
        );
      }
      restricted.push(matched);
    }
    return restricted;
  }

  public expandTransitiveSupertypesFromTypeExpr(rootExpr: CanonicalTypeExpr): readonly CanonicalTypeExpr[] {
    if (rootExpr.kind !== 'symbol') {
      return [];
    }
    const [rootFile, rootName] = this.splitSymbolId(rootExpr.symbolId);
    if (!isAnalyzableFileOrigin(rootFile)) {
      return [];
    }
    const parsed = this.resolver.getParsedFile(rootFile) as ParsedSourceFile;
    const cls = this.getClassByName(parsed, rootName);
    const iface = parsed.interfaces.get(rootName);
    const declaredTypeParams = cls?.typeParameters ?? iface?.typeParameters ?? [];
    const directRawSupers = cls?.supertypes ?? iface?.supertypes ?? [];
    if (directRawSupers.length === 0) {
      return [];
    }

    const subs = new Map<string, CanonicalTypeExpr>();
    for (let i = 0; i < declaredTypeParams.length && i < rootExpr.typeArgs.length; i++) {
      subs.set(declaredTypeParams[i], rootExpr.typeArgs[i]);
    }
    const scope = new Set(declaredTypeParams);
    const seeded = directRawSupers.map(raw =>
      substituteTypeExpr(canonicalizeTypeExpr(raw, parsed.filePath, this.resolver, scope), subs)
    );
    return this.expandSupertypeQueue(seeded, parsed);
  }

  public expandTransitiveSupertypes(
    cls: ParsedClassInfo,
    currentFile: ParsedSourceFile,
    initialTypeParamScope: ReadonlySet<string>
  ): readonly CanonicalTypeExpr[] {
    const seeded = cls.supertypes.map(rawSuper =>
      canonicalizeTypeExpr(rawSuper, cls.filePath, this.resolver, initialTypeParamScope)
    );
    return this.expandSupertypeQueue(seeded, currentFile);
  }

  public buildHeritageChain(
    leafClass: ParsedClassInfo,
    leafSubstitutions: ReadonlyMap<string, CanonicalTypeExpr>
  ): readonly HeritageFrame[] {
    const frames: HeritageFrame[] = [
      {
        cls: leafClass,
        filePath: leafClass.filePath,
        substitutions: leafSubstitutions
      }
    ];
    const visited = new Set<SymbolId>([`${leafClass.filePath}#${leafClass.name}`]);

    let cursor = frames[0];
    while (cursor.cls.extendsType !== undefined) {
      const scope = new Set(cursor.cls.typeParameters);
      const rawParent = canonicalizeTypeExpr(cursor.cls.extendsType, cursor.filePath, this.resolver, scope);
      const parentExpr = substituteTypeExpr(rawParent, cursor.substitutions) as Extract<
        CanonicalTypeExpr,
        { readonly kind: 'symbol' }
      >;
      if (visited.has(parentExpr.symbolId)) {
        break;
      }
      visited.add(parentExpr.symbolId);
      const [parentFile, parentName] = this.splitSymbolId(parentExpr.symbolId);
      if (!isAnalyzableFileOrigin(parentFile)) {
        break;
      }
      const parsedParentFile = this.resolver.getParsedFile(parentFile) as ParsedSourceFile;
      const parentCls = this.getClassByName(parsedParentFile, parentName);
      if (parentCls === undefined) {
        break;
      }
      const parentSubs = new Map<string, CanonicalTypeExpr>();
      for (let i = 0; i < parentCls.typeParameters.length && i < parentExpr.typeArgs.length; i++) {
        parentSubs.set(parentCls.typeParameters[i], parentExpr.typeArgs[i]);
      }
      const nextFrame: HeritageFrame = {
        cls: parentCls,
        filePath: parentFile,
        substitutions: parentSubs
      };
      frames.unshift(nextFrame);
      cursor = nextFrame;
    }

    return frames;
  }

  public collectEffectiveConstructorParams(chain: readonly HeritageFrame[]): readonly {
    readonly param: ParsedConstructorParam;
    readonly owner: ParsedClassInfo;
    readonly filePath: string;
    readonly substitutions: ReadonlyMap<string, CanonicalTypeExpr>;
  }[] {
    for (let index = chain.length - 1; index >= 0; index--) {
      const frame = chain[index];
      if (frame.cls.hasExplicitConstructor) {
        return frame.cls.constructorParams.map(param => ({
          param,
          owner: frame.cls,
          filePath: frame.filePath,
          substitutions: frame.substitutions
        }));
      }
    }
    return [];
  }

  public collectEffectiveMemberInjections(chain: readonly HeritageFrame[]): readonly {
    readonly member: ParsedMemberInjection;
    readonly owner: ParsedClassInfo;
    readonly filePath: string;
    readonly substitutions: ReadonlyMap<string, CanonicalTypeExpr>;
  }[] {
    const initializers: Array<{
      readonly member: ParsedMemberInjection;
      readonly owner: ParsedClassInfo;
      readonly filePath: string;
      readonly substitutions: ReadonlyMap<string, CanonicalTypeExpr>;
    }> = [];
    const propertiesByName = new Map<
      string,
      {
        readonly member: ParsedMemberInjection;
        readonly owner: ParsedClassInfo;
        readonly filePath: string;
        readonly substitutions: ReadonlyMap<string, CanonicalTypeExpr>;
      }
    >();

    for (const frame of chain) {
      for (const member of frame.cls.memberInjections) {
        const wrapped = {
          member,
          owner: frame.cls,
          filePath: frame.filePath,
          substitutions: frame.substitutions
        };
        if (member.bindingMode === 'initializer') {
          initializers.push(wrapped);
        } else {
          propertiesByName.set(member.memberName, wrapped);
        }
      }
    }

    return [...initializers, ...propertiesByName.values()];
  }

  public collectEffectiveInitializerMethods(chain: readonly HeritageFrame[]): readonly {
    readonly method: ParsedInitializerMethod;
    readonly owner: ParsedClassInfo;
    readonly filePath: string;
    readonly substitutions: ReadonlyMap<string, CanonicalTypeExpr>;
  }[] {
    const effective: Array<{
      readonly method: ParsedInitializerMethod;
      readonly owner: ParsedClassInfo;
      readonly filePath: string;
      readonly substitutions: ReadonlyMap<string, CanonicalTypeExpr>;
    }> = [];

    for (let frameIdx = 0; frameIdx < chain.length; frameIdx++) {
      const frame = chain[frameIdx];
      const overridden = this.collectOverriddenMethodsAfter(chain, frameIdx);
      for (const method of frame.cls.initializerMethods) {
        if (!overridden.has(method.methodName)) {
          effective.push({
            method,
            owner: frame.cls,
            filePath: frame.filePath,
            substitutions: frame.substitutions
          });
        }
      }
    }

    return effective;
  }

  public collectOverriddenMethodsAfter(chain: readonly HeritageFrame[], frameIndex: number): ReadonlySet<string> {
    const overridden = new Set<string>();
    for (let laterIdx = frameIndex + 1; laterIdx < chain.length; laterIdx++) {
      const laterCls = chain[laterIdx].cls;
      for (const methodName of [
        ...laterCls.interceptableMethods,
        ...laterCls.initializerMethods.map(m => m.methodName),
        ...laterCls.postConstructMethods,
        ...laterCls.preDestroyMethods
      ]) {
        overridden.add(methodName);
      }
    }
    return overridden;
  }

  public collectEffectiveLifecycleMethods(chain: readonly HeritageFrame[]): {
    readonly postConstructMethods: readonly string[];
    readonly asyncPostConstructMethods: readonly string[];
    readonly preDestroyMethods: readonly string[];
  } {
    const postConstructMethods: string[] = [];
    const asyncPostConstructMethods: string[] = [];
    const preDestroyMethods: string[] = [];
    for (let frameIdx = 0; frameIdx < chain.length; frameIdx++) {
      const overridden = this.collectOverriddenMethodsAfter(chain, frameIdx);
      const asyncSet = new Set(chain[frameIdx].cls.asyncPostConstructMethods);
      for (const methodName of chain[frameIdx].cls.postConstructMethods) {
        if (!overridden.has(methodName)) {
          postConstructMethods.push(methodName);
          if (asyncSet.has(methodName)) {
            asyncPostConstructMethods.push(methodName);
          }
        }
      }
      for (const methodName of chain[frameIdx].cls.preDestroyMethods) {
        if (!overridden.has(methodName)) {
          preDestroyMethods.push(methodName);
        }
      }
    }

    return { postConstructMethods, asyncPostConstructMethods, preDestroyMethods };
  }

  private expandSupertypeQueue(
    seeded: readonly CanonicalTypeExpr[],
    currentFile: ParsedSourceFile
  ): readonly CanonicalTypeExpr[] {
    const seenKeys = new Set<string>();
    const result: CanonicalTypeExpr[] = [];
    const queue: CanonicalTypeExpr[] = [];

    const pushIfNew = (expr: CanonicalTypeExpr): void => {
      const key = formatCanonicalKey(expr);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        result.push(expr);
        queue.push(expr);
      }
    };

    for (const item of seeded) {
      pushIfNew(item);
    }

    for (const currentExpr of queue) {
      const symExpr = currentExpr as Extract<CanonicalTypeExpr, { readonly kind: 'symbol' }>;
      const [filePart, symPart] = this.splitSymbolId(symExpr.symbolId);
      if (!isAnalyzableFileOrigin(filePart)) {
        continue;
      }
      const parsed =
        filePart === currentFile.filePath ? currentFile : (this.resolver.getParsedFile(filePart) as ParsedSourceFile);

      const parentCls = this.getClassByName(parsed, symPart);
      const parentIface = parsed.interfaces.get(symPart);
      const declaredTypeParams = parentCls?.typeParameters ?? parentIface?.typeParameters ?? [];
      const parentRawSupers: readonly ParsedTypeExpr[] = parentCls?.supertypes ?? parentIface?.supertypes ?? [];

      const subs = new Map<string, CanonicalTypeExpr>();
      for (let i = 0; i < declaredTypeParams.length && i < symExpr.typeArgs.length; i++) {
        subs.set(declaredTypeParams[i], symExpr.typeArgs[i]);
      }

      const parentScope = new Set(declaredTypeParams);
      for (const nextRaw of parentRawSupers) {
        const canonNext = canonicalizeTypeExpr(nextRaw, parsed.filePath, this.resolver, parentScope);
        pushIfNew(substituteTypeExpr(canonNext, subs));
      }
    }

    return result;
  }
}
