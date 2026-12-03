/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import { CdiDeploymentError, type CdiDiagnosticLocation } from '../../errors';
import {
  formatQualifierRecord,
  formatQualifierSetKey,
  isCustomStructuredQualifier,
  resolveObserverChannelKey,
  resolveStoredQualifiers
} from '../../runtime/qualifier-utils';
import type { BeanScope, QualifierRecord, StartupOptionValue } from '../../types';
import { resolveJsTypeScriptApi } from '../compiler/ts-runtime-loader';
import { canonicalizeTypeExpr, formatReadableType } from '../generic-types';
import {
  type AstSourceSpan,
  isAnalyzableFileOrigin,
  type ModuleResolver,
  type ParsedCustomDecoratorUsage,
  type ParsedSourceFile,
  type ParsedStartupAnnotation
} from '../models';
import { AstSyntaxHelpers } from '../parser/lexical-utils';
import { toDiagnosticLocation } from './candidate-disambiguator';
import type { ResolvedCustomDecoratorEffects } from './graph-contract-types';
import type { ResolvedBeanNode, ResolvedStartupTask } from './graph-node-types';
import type { HeritageHierarchyResolver } from './heritage-hierarchy-resolver';

function decapitalizeName(value: string): string {
  return `${value.charAt(0).toLowerCase()}${value.slice(1)}`;
}

type AnalyzableDecoratorTarget = {
  readonly targetFile: string;
  readonly targetExport: string;
  readonly parsedTarget: ParsedSourceFile;
};

/**
 * Options for resolving custom `defineQualifier(...)` decorators stacked on an injection point.
 */
export type ResolveInjectionPointQualifiersOptions = {
  /**
   * Canonical qualifiers already extracted from built-in decorators, JSDoc tags, or type wrappers.
   */
  readonly baseQualifiers: readonly string[];

  /**
   * Raw call-site qualifier attributes already extracted from `@Qualifier(...)` or `Qualified<...>`.
   */
  readonly baseAttributes?: QualifierRecord;

  /**
   * Custom decorator usages stacked on the injected field.
   */
  readonly customDecorators: readonly ParsedCustomDecoratorUsage[];
};

/**
 * Resolves custom `defineScope`, `defineStereotype`, `defineQualifier`, and `bindInterceptor` decorators applied to classes and producer members.
 */
export class CustomDecoratorResolver {
  /**
   * Creates a custom decorator resolver.
   *
   * @param resolver - Workspace module and barrel re-export symbol resolver.
   * @param heritage - Heritage supertype hierarchy resolver.
   * @param explicitTsModule - Optional TypeScript compiler API object (lazily resolved via {@link resolveJsTypeScriptApi} when evaluating qualifier/scope options).
   */
  public constructor(
    private readonly resolver: ModuleResolver,
    private readonly heritage: HeritageHierarchyResolver,
    private readonly explicitTsModule?: typeof ts
  ) {}

  public resolveCustomDecorators(
    fromFilePath: string,
    targetName: string,
    explicitScope: BeanScope | undefined,
    explicitScopeProxy: boolean | undefined,
    explicitScopeParent: string | undefined,
    explicitQualifiers: readonly string[] | undefined,
    hasExplicitPriority: boolean,
    rawPriority: number,
    rawAlternative: boolean,
    rawLazy: boolean,
    customDecorators: readonly ParsedCustomDecoratorUsage[]
  ): ResolvedCustomDecoratorEffects {
    let matchedAnyCdiDecorator = false;
    let boundScope: BeanScope | undefined;
    let boundScopeProxied = false;
    let boundScopeParent: string | undefined;
    const stereotypeScopes: BeanScope[] = [];
    const appliedStereotypes: string[] = [];
    const qualifiersSet = new Set<string>(explicitQualifiers);
    const nonbindingSet = new Set<string>();
    let effectiveAlternative = rawAlternative;
    let effectivePriority = rawPriority;
    let prioritySet = hasExplicitPriority;
    let effectiveLazy = rawLazy;
    const stereotypeInterceptors: Array<{ readonly originFile: string; readonly interceptorIdent: string }> = [];
    const boundClassInterceptors: Array<{
      readonly originFile: string;
      readonly interceptorIdent: string;
      readonly factoryExport: string;
      readonly optionsExpression?: string;
    }> = [];

    for (const custom of customDecorators) {
      const target = this.lookupAnalyzableTarget(fromFilePath, custom.ident);
      const boundQual = this.tryEvaluateBoundQualifier(target, custom.optionsExpression);
      if (boundQual !== undefined) {
        matchedAnyCdiDecorator = true;
        for (const nbKey of boundQual.nonbindingKeys) {
          nonbindingSet.add(nbKey);
        }
        qualifiersSet.add(boundQual.canonicalQualifier);
        continue;
      }
      if (target === undefined) {
        continue;
      }
      const { targetFile, targetExport, parsedTarget } = target;

      const customScopeVal = parsedTarget.boundScopeFactories.get(targetExport);
      if (customScopeVal !== undefined) {
        matchedAnyCdiDecorator = true;
        boundScope = customScopeVal;
        const callScopeOpts =
          custom.optionsExpression !== undefined ? this.parseScopeCallExpression(custom.optionsExpression) : undefined;
        boundScopeProxied = callScopeOpts?.proxy ?? parsedTarget.proxiedScopes.has(customScopeVal);
        boundScopeParent = callScopeOpts?.parent ?? parsedTarget.scopeParents.get(customScopeVal);
        continue;
      }

      const stereotype = parsedTarget.stereotypes.get(targetExport);
      if (stereotype !== undefined) {
        matchedAnyCdiDecorator = true;
        appliedStereotypes.push(stereotype.stereotypeName);
        if (stereotype.scope !== undefined) {
          stereotypeScopes.push(stereotype.scope);
        }
        if (stereotype.alternative) {
          effectiveAlternative = true;
        }
        if (!prioritySet && stereotype.priority !== undefined) {
          effectivePriority = stereotype.priority;
          prioritySet = true;
        }
        if (stereotype.lazy) {
          effectiveLazy = true;
        }
        const hasNamedQualifier = [...qualifiersSet].some(q => !isCustomStructuredQualifier(q));
        if (stereotype.named && !hasNamedQualifier) {
          const leafName = targetName.includes('.') ? targetName.slice(targetName.lastIndexOf('.') + 1) : targetName;
          qualifiersSet.add(decapitalizeName(leafName));
        }
        for (const intIdent of stereotype.interceptorIdents) {
          stereotypeInterceptors.push({ originFile: targetFile, interceptorIdent: intIdent });
        }
        continue;
      }

      const boundFactory = parsedTarget.boundInterceptorFactories.get(targetExport);
      if (boundFactory !== undefined) {
        matchedAnyCdiDecorator = true;
        boundClassInterceptors.push({
          originFile: targetFile,
          interceptorIdent: boundFactory.interceptorIdent,
          factoryExport: targetExport,
          optionsExpression: custom.optionsExpression ?? boundFactory.defaultOptionsExpression
        });
        continue;
      }

      if (parsedTarget.boundStartupFactories?.has(targetExport) === true) {
        matchedAnyCdiDecorator = true;
      }
    }

    const chosenExplicitScope = explicitScope ?? boundScope;
    if (chosenExplicitScope === undefined && new Set(stereotypeScopes).size > 1) {
      throw new CdiDeploymentError(
        'CONFIGURATION_ERROR',
        `Bean '${targetName}' inherits conflicting default scopes [${[...new Set(stereotypeScopes)].join(', ')}] from multiple stereotypes. Add an explicit scope decorator to disambiguate.`
      );
    }

    const sortedQualifiers = [...qualifiersSet].sort();
    const sortedNonbinding = [...nonbindingSet].sort();

    return {
      matchedAnyCdiDecorator,
      resolvedScope: chosenExplicitScope ?? stereotypeScopes[0],
      resolvedScopeProxied: explicitScope !== undefined ? explicitScopeProxy === true : boundScopeProxied,
      resolvedScopeParent: explicitScope !== undefined ? explicitScopeParent : boundScopeParent,
      effectiveQualifier: formatQualifierSetKey(sortedQualifiers),
      effectiveQualifiers: sortedQualifiers,
      effectiveNonbindingKeys: sortedNonbinding,
      effectiveAlternative,
      effectivePriority,
      effectiveLazy,
      appliedStereotypes,
      stereotypeInterceptors,
      boundClassInterceptors
    };
  }

  /**
   * Resolves custom `defineQualifier(...)` decorators stacked on an injection point into canonical qualifiers and raw `InjectionPoint.qualifierAttributes`.
   *
   * @param fromFilePath - Source file declaring the injection point.
   * @param options - Base qualifiers, base raw attributes, and custom decorator usages stacked on the field.
   */
  public resolveInjectionPointQualifiers(
    fromFilePath: string,
    options: ResolveInjectionPointQualifiersOptions
  ): {
    readonly qualifiers: readonly string[];
    readonly qualifierAttributes?: QualifierRecord;
  } {
    const qualifiersSet = new Set<string>(options.baseQualifiers);
    const mergedAttributes: Record<string, string | number | boolean> = Object.assign({}, options.baseAttributes);

    for (const custom of options.customDecorators) {
      const target = this.lookupAnalyzableTarget(fromFilePath, custom.ident);
      const boundQual = this.tryEvaluateBoundQualifier(target, custom.optionsExpression);
      if (boundQual !== undefined) {
        Object.assign(mergedAttributes, boundQual.attributes);
        qualifiersSet.add(boundQual.canonicalQualifier);
      }
    }

    return {
      qualifiers: [...qualifiersSet].sort(),
      ...(Object.keys(mergedAttributes).length > 0 ? { qualifierAttributes: mergedAttributes } : {})
    };
  }

  /**
   * Resolves direct `@Startup(...)` / `/** @startup *\/` or bound `defineStartup(...)` decorators on `bean` into a {@link ResolvedStartupTask}.
   */
  public resolveStartupTask(
    bean: ResolvedBeanNode,
    options: {
      readonly directStartup?: ParsedStartupAnnotation;
      readonly customDecorators: readonly ParsedCustomDecoratorUsage[];
      readonly customDecoratorSpans?: Readonly<Record<string, AstSourceSpan>>;
    }
  ):
    | { readonly task: ResolvedStartupTask; readonly eagerBundle: boolean; readonly location: CdiDiagnosticLocation }
    | undefined {
    if (options.directStartup !== undefined) {
      const direct = options.directStartup;
      const onEventChannelKey =
        direct.onEventChannel ??
        (direct.onEventIdent !== undefined
          ? this.resolveEventChannelKey(bean.filePath, direct.onEventIdent)
          : undefined);
      return {
        task: {
          beanId: bean.id,
          beanName: bean.readableName,
          scope: bean.scope,
          phase: direct.phase,
          priority: bean.priority,
          lazy: bean.lazy,
          asyncOnly: bean.lazy,
          ...(direct.delayMs !== undefined ? { delayMs: direct.delayMs } : {}),
          ...(direct.timeoutMs !== undefined ? { timeoutMs: direct.timeoutMs } : {}),
          ...(onEventChannelKey !== undefined ? { onEventChannelKey } : {}),
          ...(direct.optionsLiteralJson !== undefined ? { optionsLiteralJson: direct.optionsLiteralJson } : {})
        },
        eagerBundle: direct.eagerBundle === true,
        location: toDiagnosticLocation(bean.filePath, direct.span)
      };
    }

    for (const custom of options.customDecorators) {
      const target = this.lookupAnalyzableTarget(bean.filePath, custom.ident);
      const startupFactory = target?.parsedTarget.boundStartupFactories?.get(target.targetExport);
      if (startupFactory !== undefined) {
        const defaults =
          startupFactory.defaultsJson !== undefined
            ? (JSON.parse(startupFactory.defaultsJson) as Record<string, StartupOptionValue>)
            : {};
        const callOpts =
          custom.optionsExpression !== undefined ? this.parseStartupCallExpression(custom.optionsExpression) : {};
        const merged = { ...defaults, ...callOpts };
        const optionsLiteralJson = Object.keys(merged).length > 0 ? JSON.stringify(merged) : undefined;
        return {
          task: {
            beanId: bean.id,
            beanName: bean.readableName,
            scope: bean.scope,
            phase: startupFactory.phase,
            priority: bean.priority,
            lazy: bean.lazy,
            asyncOnly: bean.lazy,
            ...(optionsLiteralJson !== undefined ? { optionsLiteralJson } : {})
          },
          eagerBundle: startupFactory.eagerBundle === true,
          location: toDiagnosticLocation(bean.filePath, options.customDecoratorSpans?.[custom.ident])
        };
      }
    }

    return undefined;
  }

  private resolveEventChannelKey(fromFilePath: string, eventIdent: string): string {
    const resolvedSym = this.resolver.resolveSymbol(fromFilePath, eventIdent);
    const [targetFile, targetExport] = this.heritage.splitSymbolId(resolvedSym);
    if (isAnalyzableFileOrigin(targetFile)) {
      const contractToken = this.resolver.getParsedFile(targetFile)?.contractTokens.get(targetExport);
      if (contractToken !== undefined) {
        return resolveObserverChannelKey(
          contractToken.contractName,
          resolveStoredQualifiers(contractToken.qualifiers, contractToken.qualifier)
        );
      }
    }
    const expr = canonicalizeTypeExpr({ kind: 'ref', name: eventIdent, typeArgs: [] }, fromFilePath, this.resolver);
    return formatReadableType(expr);
  }

  private parseStartupCallExpression(optionsExpression: string): Readonly<Record<string, StartupOptionValue>> {
    const tsModule = resolveJsTypeScriptApi(this.explicitTsModule);
    const sf = tsModule.createSourceFile(
      'startup-call.ts',
      `(${optionsExpression})`,
      tsModule.ScriptTarget.Latest,
      false
    );
    const stmt = sf.statements[0] as ts.ExpressionStatement;
    const paren = stmt.expression as ts.ParenthesizedExpression;
    return new AstSyntaxHelpers(tsModule).extractStartupObjectRecord(paren.expression);
  }

  private lookupAnalyzableTarget(fromFilePath: string, ident: string): AnalyzableDecoratorTarget | undefined {
    const resolvedSym = this.resolver.resolveSymbol(fromFilePath, ident);
    const [targetFile, targetExport] = this.heritage.splitSymbolId(resolvedSym);
    if (!isAnalyzableFileOrigin(targetFile)) {
      return undefined;
    }
    return {
      targetFile,
      targetExport,
      parsedTarget: this.resolver.getParsedFile(targetFile) as ParsedSourceFile
    };
  }

  private tryEvaluateBoundQualifier(
    target: AnalyzableDecoratorTarget | undefined,
    optionsExpression: string | undefined
  ):
    | {
        readonly canonicalQualifier: string;
        readonly attributes: Readonly<Record<string, string | number | boolean>>;
        readonly nonbindingKeys: ReadonlySet<string>;
      }
    | undefined {
    const qualFactory = target?.parsedTarget.boundQualifierFactories.get(target.targetExport);
    if (target === undefined || qualFactory === undefined) {
      return undefined;
    }
    const callAttrs =
      optionsExpression !== undefined ? this.parseQualifierCallExpression(optionsExpression) : undefined;
    const merged: Record<string, string | number | boolean> = {
      ...qualFactory.defaults,
      ...(callAttrs ?? {})
    };
    const factoryNonbinding = new Set<string>(qualFactory.nonbinding);
    if (qualFactory.specTypeName !== undefined) {
      const resolvedSpecSym = this.resolver.resolveSymbol(target.targetFile, qualFactory.specTypeName);
      const [specFile, specExport] = this.heritage.splitSymbolId(resolvedSpecSym);
      if (isAnalyzableFileOrigin(specFile)) {
        const parsedSpecFile = this.resolver.getParsedFile(specFile);
        for (const nbKey of parsedSpecFile?.qualifierTypeNonbinding?.get(specExport) ?? []) {
          factoryNonbinding.add(nbKey);
        }
      }
    }
    return {
      canonicalQualifier: formatQualifierRecord(merged, factoryNonbinding),
      attributes: merged,
      nonbindingKeys: factoryNonbinding
    };
  }

  private parseQualifierCallExpression(
    optionsExpression: string
  ): Readonly<Record<string, string | number | boolean>> | undefined {
    const tsModule = resolveJsTypeScriptApi(this.explicitTsModule);
    const sf = tsModule.createSourceFile(
      'qualifier-call.ts',
      `(${optionsExpression})`,
      tsModule.ScriptTarget.Latest,
      false
    );
    const stmt = sf.statements[0] as ts.ExpressionStatement;
    const paren = stmt.expression as ts.ParenthesizedExpression;
    return new AstSyntaxHelpers(tsModule).extractQualifierObjectLiteral(paren.expression);
  }

  private parseScopeCallExpression(
    optionsExpression: string
  ): { readonly proxy?: boolean; readonly parent?: string } | undefined {
    const literal = this.parseQualifierCallExpression(optionsExpression);
    if (literal === undefined) {
      return undefined;
    }
    const proxy = typeof literal.proxy === 'boolean' ? literal.proxy : undefined;
    const parent = typeof literal.parent === 'string' && literal.parent.length > 0 ? literal.parent : undefined;
    return {
      ...(proxy !== undefined ? { proxy } : {}),
      ...(parent !== undefined ? { parent } : {})
    };
  }
}
