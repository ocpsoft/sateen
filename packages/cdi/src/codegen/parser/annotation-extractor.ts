/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import {
  ANY_QUALIFIER,
  DEFAULT_QUALIFIER,
  formatQualifierSetKey,
  parseCanonicalQualifierRecord
} from '../../runtime/qualifier-utils';
import type { BeanScope, MapKeyValue, ObserverReception, QualifierRecord } from '../../types';
import type {
  AstSourceSpan,
  ParsedClassInterceptor,
  ParsedCustomDecoratorUsage,
  ParsedImportBinding,
  ParsedMethodInterceptor,
  ParsedStartupAnnotation,
  ParsedTypeExpr
} from '../models';
import type { DecoratorSyntaxReader } from './decorator-syntax-reader';
import type { AstSyntaxHelpers, LexicalScope } from './lexical-utils';

const ANGULAR_UI_CLASS_DECORATORS = new Set(['Component', 'Directive', 'Pipe', 'NgModule']);

function isAngularUiClassDecorator(ident: string, imports: ReadonlyMap<string, ParsedImportBinding>): boolean {
  const dotIdx = ident.indexOf('.');
  if (dotIdx !== -1) {
    const binding = imports.get(ident.slice(0, dotIdx));
    return (
      binding?.typeOnly !== true &&
      binding?.moduleSpecifier === '@angular/core' &&
      binding.importedName === '*' &&
      ANGULAR_UI_CLASS_DECORATORS.has(ident.slice(dotIdx + 1))
    );
  }
  const binding = imports.get(ident);
  return (
    binding?.typeOnly !== true &&
    binding?.moduleSpecifier === '@angular/core' &&
    ANGULAR_UI_CLASS_DECORATORS.has(binding.importedName)
  );
}

const BUILTIN_CLASS_DECORATORS = new Set([
  'Singleton',
  'ApplicationScoped',
  'Dependent',
  'RequestScoped',
  'SessionScoped',
  'Scoped',
  'AssistedFactory',
  'Named',
  'NamedBean',
  'Qualifier',
  'Default',
  'Any',
  'MapKey',
  'Profile',
  'Primary',
  'Alternative',
  'Priority',
  'ContainerRoot',
  'Decorator',
  'Lazy',
  'Startup',
  'Vetoed',
  'Specializes',
  'Typed',
  'UseInterceptor'
]);

const BUILTIN_PRODUCER_META_DECORATORS = new Set([
  'Singleton',
  'ApplicationScoped',
  'Dependent',
  'RequestScoped',
  'SessionScoped',
  'Scoped',
  'Named',
  'NamedBean',
  'Qualifier',
  'Default',
  'Any',
  'MapKey',
  'Profile',
  'Primary',
  'Alternative',
  'Priority',
  'Lazy',
  'Startup',
  'Typed'
]);

const BUILTIN_METHOD_DECORATORS = new Set([
  'Inject',
  'PostConstruct',
  'PreDestroy',
  'Observes',
  'ObservesAsync',
  'Produces',
  'Disposes',
  'UseInterceptor',
  ...BUILTIN_PRODUCER_META_DECORATORS
]);

/**
 * Class-level CDI annotations unified across TC39 Stage 3 decorators, legacy decorators, and JSDoc tags.
 */
export type ExtractedClassAnnotations = {
  readonly explicitScope?: BeanScope;
  readonly explicitScopeProxy?: boolean;
  readonly explicitScopeParent?: string;
  readonly assistedFactory?: boolean;
  readonly annotated: boolean;
  readonly qualifier?: string;
  readonly qualifiers?: readonly string[];
  readonly explicitDefault?: boolean;
  readonly mapKey?: MapKeyValue;
  readonly profiles?: readonly string[];
  readonly primary: boolean;
  readonly alternative: boolean;
  readonly priority: number;
  readonly hasExplicitPriority: boolean;
  readonly decorator: boolean;
  readonly containerRoots: readonly string[];
  readonly lazy: boolean;
  readonly vetoed: boolean;
  readonly specializes: boolean;
  readonly typed?: readonly ParsedTypeExpr[];
  readonly startup?: ParsedStartupAnnotation;
  readonly customClassDecorators: readonly ParsedCustomDecoratorUsage[];
  readonly customDecoratorSpans?: Readonly<Record<string, AstSourceSpan>>;
  readonly classDecoratorNames: readonly string[];
  readonly classInterceptors: readonly ParsedClassInterceptor[];
};

/**
 * Producer member CDI annotations unified across decorators and JSDoc tags.
 */
export type ExtractedProducerMeta = {
  readonly isProduces: boolean;
  readonly explicitScope?: BeanScope;
  readonly explicitScopeProxy?: boolean;
  readonly explicitScopeParent?: string;
  readonly customDecorators: readonly ParsedCustomDecoratorUsage[];
  readonly customDecoratorSpans?: Readonly<Record<string, AstSourceSpan>>;
  readonly startup?: ParsedStartupAnnotation;
  readonly qualifier?: string;
  readonly qualifiers?: readonly string[];
  readonly explicitDefault?: boolean;
  readonly mapKey?: MapKeyValue;
  readonly profiles?: readonly string[];
  readonly primary: boolean;
  readonly alternative: boolean;
  readonly priority?: number;
  readonly lazy: boolean;
  readonly typed?: readonly ParsedTypeExpr[];
};

/**
 * Method-level CDI lifecycle, observer, disposer, and interceptor annotations.
 */
export type ExtractedMethodAnnotations = {
  readonly hasInject: boolean;
  readonly injectSpan?: AstSourceSpan;
  readonly hasPostConstruct: boolean;
  readonly hasPreDestroy: boolean;
  readonly observerSpec?: { readonly asyncOnly: boolean; readonly reception: ObserverReception };
  readonly hasDisposes: boolean;
  readonly methodPriority?: number;
};

/**
 * Qualifier decorators and JSDoc tags stacked directly on an `@Inject()` or `= inject(...)` class field.
 */
export type ExtractedMemberInjectionQualifiers = {
  readonly qualifiers: readonly string[];
  readonly qualifierAttributes?: QualifierRecord;
  readonly isLazyProxy?: boolean;
  readonly customDecorators: readonly ParsedCustomDecoratorUsage[];
};

/**
 * Behavioral contract for extracting class and member CDI decorator and JSDoc metadata from TypeScript AST nodes.
 */
export interface AnnotationExtractor {
  /**
   * Extracts class-level scope, qualifier, `@Primary`, `@Alternative`, `@Priority`, `@Decorator`, `@Lazy`, `@Vetoed`, `@Specializes`, `@Typed`, and interceptor metadata.
   */
  extractClassAnnotations(
    node: ts.ClassDeclaration,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    classScope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): ExtractedClassAnnotations;

  /**
   * Extracts `/** @containerRoot <name?> *\/` slice identifiers declared on an interface.
   */
  extractInterfaceContainerRoots(node: ts.InterfaceDeclaration): readonly string[];

  /**
   * Returns `true` when an interface carries a `/** @assistedFactory *\/` JSDoc tag.
   */
  hasInterfaceAssistedFactory(node: ts.InterfaceDeclaration): boolean;

  /**
   * Returns `true` when a property member carries `@Inject()` or `/** @inject *\/`.
   */
  hasInjectAnnotation(
    member: ts.HasDecorators & ts.Node,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>
  ): boolean;

  /**
   * Extracts qualifier decorators (`@Named`, `@Qualifier`, `@Any`, `@Default`, custom `defineQualifier` decorators)
   * and JSDoc qualifier tags (`@named`, `@qualifier`, `@any`, `@default`) stacked on an injected field.
   */
  extractMemberInjectionQualifiers(
    member: ts.HasDecorators & ts.Node,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): ExtractedMemberInjectionQualifiers;

  /**
   * Extracts `@Produces()` and companion scope/qualifier/stereotype annotations from a method, getter, or field.
   */
  extractProducerMeta(
    member: ts.HasDecorators & ts.Node,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): ExtractedProducerMeta;

  /**
   * Extracts lifecycle (`@PostConstruct` / `@PreDestroy`), observer, disposer, and method interceptor annotations.
   */
  extractMethodAnnotations(
    member: ts.MethodDeclaration,
    methodName: string,
    nonInterceptable: boolean,
    invalidTargetReason: 'private' | 'static' | undefined,
    isProduces: boolean,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>,
    postConstructMethods: string[],
    asyncPostConstructMethods: string[],
    preDestroyMethods: string[],
    methodInterceptors: ParsedMethodInterceptor[]
  ): ExtractedMethodAnnotations;

  /**
   * Extracts interceptor usages on class fields (`invalidTargetReason: 'field'`) or `@Produces()` getters so invalid targets report AST diagnostics.
   */
  extractNonMethodInterceptors(
    member: ts.HasDecorators & ts.Node,
    memberName: string,
    invalidTargetReason: 'field' | undefined,
    isProduces: boolean,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>,
    methodInterceptors: ParsedMethodInterceptor[]
  ): void;
}

/**
 * Unified Stage 3 decorator, legacy decorator, and JSDoc tag {@link AnnotationExtractor}.
 */
export class AstAnnotationExtractor implements AnnotationExtractor {
  public constructor(
    private readonly syntax: AstSyntaxHelpers,
    private readonly reader: DecoratorSyntaxReader,
    private readonly tsModule: typeof ts
  ) {}

  public extractClassAnnotations(
    node: ts.ClassDeclaration,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    classScope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): ExtractedClassAnnotations {
    let explicitScope: BeanScope | undefined;
    let explicitScopeProxy: boolean | undefined;
    let explicitScopeParent: string | undefined;
    let assistedFactory: boolean | undefined;
    let annotated = false;
    const rawQualifiers: string[] = [];
    let explicitDefault = false;
    let mapKey: MapKeyValue | undefined;
    const profiles: string[] = [];
    let primary = false;
    let alternative = false;
    let priority = 0;
    let hasExplicitPriority = false;
    let decorator = false;
    const containerRoots: string[] = [];
    let lazy = false;
    let vetoed = false;
    let hasAngularUiDecorator = false;
    let specializes = false;
    let typed: readonly ParsedTypeExpr[] | undefined;
    let startup: ParsedStartupAnnotation | undefined;
    const customClassDecorators: ParsedCustomDecoratorUsage[] = [];
    const customDecoratorSpans: Record<string, AstSourceSpan> = {};
    const classDecoratorNames: string[] = [];
    const classInterceptors: ParsedClassInterceptor[] = [];
    const leafClassName = (node.name as ts.Identifier).text;

    for (const dec of this.tsModule.getDecorators(node) ?? []) {
      const parsedDec = this.reader.extractDecoratorCall(dec, sf);
      if (parsedDec === undefined) {
        continue;
      }
      const canonical = this.syntax.resolveBuiltinName(parsedDec.ident, imports);
      classDecoratorNames.push(BUILTIN_CLASS_DECORATORS.has(canonical) ? canonical : parsedDec.ident);
      if (BUILTIN_CLASS_DECORATORS.has(canonical)) {
        annotated = true;
        if (canonical === 'Singleton' || canonical === 'ApplicationScoped') {
          explicitScope = 'singleton';
        } else if (canonical === 'Dependent') {
          explicitScope = 'dependent';
        } else if (canonical === 'RequestScoped' || canonical === 'SessionScoped') {
          explicitScope = canonical === 'RequestScoped' ? 'request' : 'session';
          const scopeOpts = this.reader.extractScopeOptions(parsedDec.callExpr);
          explicitScopeProxy = scopeOpts.proxy;
          explicitScopeParent = scopeOpts.parent;
        } else if (canonical === 'AssistedFactory') {
          assistedFactory = true;
        } else if (canonical === 'Scoped' && parsedDec.firstStringArg !== undefined) {
          explicitScope = parsedDec.firstStringArg;
        } else if ((canonical === 'Named' || canonical === 'NamedBean') && parsedDec.firstStringArg !== undefined) {
          rawQualifiers.push(parsedDec.firstStringArg);
        } else if (canonical === 'Qualifier') {
          rawQualifiers.push(this.reader.extractStructuredQualifierArg(parsedDec.callExpr));
        } else if (canonical === 'Default') {
          explicitDefault = true;
        } else if (canonical === 'MapKey') {
          mapKey = this.reader.extractMapKeyArg(parsedDec.callExpr);
        } else if (canonical === 'Profile') {
          profiles.push(...this.reader.extractProfileArgs(parsedDec.callExpr));
        } else if (canonical === 'Primary') {
          primary = true;
        } else if (canonical === 'Alternative') {
          alternative = true;
        } else if (canonical === 'Priority' && parsedDec.firstNumberArg !== undefined) {
          priority = parsedDec.firstNumberArg;
          hasExplicitPriority = true;
        } else if (canonical === 'ContainerRoot') {
          this.appendUniqueSlice(containerRoots, parsedDec.firstStringArg, leafClassName);
        } else if (canonical === 'Decorator') {
          decorator = true;
        } else if (canonical === 'Lazy') {
          lazy = true;
        } else if (canonical === 'Startup') {
          startup = this.reader.extractStartupOptions(parsedDec.callExpr, {
            scope: classScope,
            localDeclarations,
            span: this.nodeSpan(dec, sf)
          });
        } else if (canonical === 'Vetoed') {
          vetoed = true;
        } else if (canonical === 'Specializes') {
          specializes = true;
        } else if (canonical === 'Typed' && parsedDec.callExpr !== undefined) {
          typed = this.reader.extractTypedDecoratorArgs(parsedDec.callExpr, sf, imports, classScope, localDeclarations);
        } else if (canonical === 'UseInterceptor' && parsedDec.firstIdentArg !== undefined) {
          classInterceptors.push({
            interceptorIdent: this.syntax.qualifyLexicalName(parsedDec.firstIdentArg, classScope, localDeclarations),
            optionsExpression: parsedDec.secondRawArg
          });
        }
      } else {
        if (isAngularUiClassDecorator(parsedDec.ident, imports)) {
          hasAngularUiDecorator = true;
        }
        const qualifiedIdent = this.syntax.qualifyLexicalName(parsedDec.ident, classScope, localDeclarations);
        customClassDecorators.push({
          ident: qualifiedIdent,
          optionsExpression: parsedDec.firstRawArg
        });
        customDecoratorSpans[qualifiedIdent] = this.nodeSpan(dec, sf);
      }
    }

    for (const tag of this.tsModule.getJSDocTags(node)) {
      const tagName = tag.tagName.text.toLowerCase();
      const comment = this.tsModule.getTextOfJSDocComment(tag.comment)?.trim() ?? '';
      if (tagName === 'singleton' || tagName === 'applicationscoped') {
        annotated = true;
        explicitScope = 'singleton';
      } else if (tagName === 'dependent') {
        annotated = true;
        explicitScope = 'dependent';
      } else if (tagName === 'requestscoped') {
        annotated = true;
        explicitScope = 'request';
      } else if (tagName === 'sessionscoped') {
        annotated = true;
        explicitScope = 'session';
      } else if (tagName === 'assistedfactory') {
        annotated = true;
        assistedFactory = true;
      } else if (tagName === 'scoped' && comment.length > 0) {
        annotated = true;
        explicitScope = comment;
      } else if (tagName === 'named' && comment.length > 0) {
        annotated = true;
        rawQualifiers.push(comment);
      } else if (tagName === 'qualifier' && comment.length > 0) {
        annotated = true;
        rawQualifiers.push(this.reader.parseJsDocQualifier(comment));
      } else if (tagName === 'mapkey' && comment.length > 0) {
        annotated = true;
        mapKey = this.reader.parseJsDocMapKey(comment);
      } else if (tagName === 'profile' && comment.length > 0) {
        annotated = true;
        profiles.push(...this.reader.parseJsDocProfiles(comment));
      } else if (tagName === 'primary') {
        annotated = true;
        primary = true;
      } else if (tagName === 'alternative') {
        annotated = true;
        alternative = true;
      } else if (tagName === 'priority' && comment.length > 0) {
        annotated = true;
        priority = Number.parseInt(comment, 10);
        hasExplicitPriority = true;
      } else if (tagName === 'containerroot') {
        annotated = true;
        this.appendUniqueSlice(containerRoots, comment, leafClassName);
      } else if (tagName === 'decorator') {
        annotated = true;
        decorator = true;
      } else if (tagName === 'lazy') {
        annotated = true;
        lazy = true;
      } else if (tagName === 'startup') {
        annotated = true;
        startup = this.reader.parseJsDocStartup(comment, {
          scope: classScope,
          imports,
          localDeclarations,
          span: this.nodeSpan(tag, sf)
        });
      } else if (tagName === 'vetoed') {
        annotated = true;
        vetoed = true;
      } else if (tagName === 'specializes') {
        annotated = true;
        specializes = true;
      } else if (tagName === 'typed') {
        annotated = true;
        typed = this.reader.parseJsDocTypeNames(comment, classScope, localDeclarations);
      } else if (tagName === 'useinterceptor' && comment.length > 0) {
        const interceptorIdent = comment.split(/\s+/)[0];
        if (interceptorIdent !== undefined) {
          annotated = true;
          classInterceptors.push({
            interceptorIdent: this.syntax.qualifyLexicalName(interceptorIdent, classScope, localDeclarations)
          });
        }
      }
    }

    if (hasAngularUiDecorator && !annotated) {
      vetoed = true;
    }

    const qualifiers = [...new Set(rawQualifiers)].sort();
    const qualifier = formatQualifierSetKey(qualifiers);

    return {
      explicitScope,
      explicitScopeProxy,
      explicitScopeParent,
      assistedFactory,
      annotated,
      qualifier,
      ...(qualifiers.length > 0 ? { qualifiers } : {}),
      ...(explicitDefault ? { explicitDefault: true } : {}),
      ...(mapKey !== undefined ? { mapKey } : {}),
      ...(profiles.length > 0 ? { profiles } : {}),
      primary,
      alternative,
      priority,
      hasExplicitPriority,
      decorator,
      containerRoots,
      lazy,
      vetoed,
      specializes,
      typed,
      ...(startup !== undefined ? { startup } : {}),
      customClassDecorators,
      ...(Object.keys(customDecoratorSpans).length > 0 ? { customDecoratorSpans } : {}),
      classDecoratorNames,
      classInterceptors
    };
  }

  public extractInterfaceContainerRoots(node: ts.InterfaceDeclaration): readonly string[] {
    const roots: string[] = [];
    const leafInterfaceName = node.name.text;
    for (const tag of this.tsModule.getJSDocTags(node)) {
      if (tag.tagName.text.toLowerCase() === 'containerroot') {
        const comment = this.tsModule.getTextOfJSDocComment(tag.comment)?.trim() ?? '';
        this.appendUniqueSlice(roots, comment, leafInterfaceName);
      }
    }
    return roots;
  }

  public hasInterfaceAssistedFactory(node: ts.InterfaceDeclaration): boolean {
    return this.tsModule.getJSDocTags(node).some(tag => tag.tagName.text.toLowerCase() === 'assistedfactory');
  }

  public hasInjectAnnotation(
    member: ts.HasDecorators & ts.Node,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>
  ): boolean {
    let hasInjectDecorator = false;
    for (const dec of this.tsModule.getDecorators(member) ?? []) {
      const parsedDec = this.reader.extractDecoratorCall(dec, sf);
      if (parsedDec !== undefined && this.syntax.resolveBuiltinName(parsedDec.ident, imports) === 'Inject') {
        hasInjectDecorator = true;
      }
    }
    for (const tag of this.tsModule.getJSDocTags(member)) {
      if (tag.tagName.text.toLowerCase() === 'inject') {
        hasInjectDecorator = true;
      }
    }
    return hasInjectDecorator;
  }

  public extractMemberInjectionQualifiers(
    member: ts.HasDecorators & ts.Node,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): ExtractedMemberInjectionQualifiers {
    const rawQualifiers: string[] = [];
    const rawAttributes: Record<string, MapKeyValue> = {};
    const customDecorators: ParsedCustomDecoratorUsage[] = [];
    let isLazyProxy = false;

    for (const dec of this.tsModule.getDecorators(member) ?? []) {
      const parsedDec = this.reader.extractDecoratorCall(dec, sf);
      if (parsedDec === undefined) {
        continue;
      }
      const canonical = this.syntax.resolveBuiltinName(parsedDec.ident, imports);
      const firstStringArg = parsedDec.firstStringArg;
      if (canonical === 'Named' && firstStringArg !== undefined) {
        rawQualifiers.push(firstStringArg);
      } else if (canonical === 'Qualifier') {
        const formatted = this.reader.extractStructuredQualifierArg(parsedDec.callExpr);
        Object.assign(rawAttributes, parseCanonicalQualifierRecord(formatted));
        rawQualifiers.push(formatted);
      } else if (canonical === 'Any') {
        rawQualifiers.push(ANY_QUALIFIER);
      } else if (canonical === 'Default') {
        rawQualifiers.push(DEFAULT_QUALIFIER);
      } else if (canonical === 'Lazy') {
        isLazyProxy = true;
      } else if (!BUILTIN_METHOD_DECORATORS.has(canonical)) {
        customDecorators.push({
          ident: this.syntax.qualifyLexicalName(parsedDec.ident, scope, localDeclarations),
          optionsExpression: parsedDec.firstRawArg
        });
      }
    }

    for (const tag of this.tsModule.getJSDocTags(member)) {
      const tagName = tag.tagName.text.toLowerCase();
      const comment = this.tsModule.getTextOfJSDocComment(tag.comment)?.trim() ?? '';
      if (tagName === 'named' && comment.length > 0) {
        rawQualifiers.push(comment);
      } else if (tagName === 'qualifier' && comment.length > 0) {
        const formatted = this.reader.parseJsDocQualifier(comment);
        Object.assign(rawAttributes, parseCanonicalQualifierRecord(formatted));
        rawQualifiers.push(formatted);
      } else if (tagName === 'any') {
        rawQualifiers.push(ANY_QUALIFIER);
      } else if (tagName === 'default') {
        rawQualifiers.push(DEFAULT_QUALIFIER);
      } else if (tagName === 'lazy') {
        isLazyProxy = true;
      }
    }

    return {
      qualifiers: [...new Set(rawQualifiers)].sort(),
      ...(Object.keys(rawAttributes).length > 0 ? { qualifierAttributes: rawAttributes } : {}),
      ...(isLazyProxy ? { isLazyProxy: true } : {}),
      customDecorators
    };
  }

  public extractProducerMeta(
    member: ts.HasDecorators & ts.Node,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): ExtractedProducerMeta {
    let isProduces = false;
    let explicitScope: BeanScope | undefined;
    let explicitScopeProxy: boolean | undefined;
    let explicitScopeParent: string | undefined;
    const customDecorators: ParsedCustomDecoratorUsage[] = [];
    const customDecoratorSpans: Record<string, AstSourceSpan> = {};
    let startup: ParsedStartupAnnotation | undefined;
    const rawQualifiers: string[] = [];
    let explicitDefault = false;
    let mapKey: MapKeyValue | undefined;
    const profiles: string[] = [];
    let primary = false;
    let alternative = false;
    let priority: number | undefined;
    let lazy = false;
    let typed: readonly ParsedTypeExpr[] | undefined;

    for (const dec of this.tsModule.getDecorators(member) ?? []) {
      const parsedDec = this.reader.extractDecoratorCall(dec, sf);
      if (parsedDec === undefined) {
        continue;
      }
      const canonical = this.syntax.resolveBuiltinName(parsedDec.ident, imports);
      if (canonical === 'Produces') {
        isProduces = true;
      } else if (canonical === 'Singleton' || canonical === 'ApplicationScoped') {
        explicitScope = 'singleton';
      } else if (canonical === 'Dependent') {
        explicitScope = 'dependent';
      } else if (canonical === 'RequestScoped' || canonical === 'SessionScoped') {
        explicitScope = canonical === 'RequestScoped' ? 'request' : 'session';
        const scopeOpts = this.reader.extractScopeOptions(parsedDec.callExpr);
        explicitScopeProxy = scopeOpts.proxy;
        explicitScopeParent = scopeOpts.parent;
      } else if (canonical === 'Scoped' && parsedDec.firstStringArg !== undefined) {
        explicitScope = parsedDec.firstStringArg;
      } else if ((canonical === 'Named' || canonical === 'NamedBean') && parsedDec.firstStringArg !== undefined) {
        rawQualifiers.push(parsedDec.firstStringArg);
      } else if (canonical === 'Qualifier') {
        rawQualifiers.push(this.reader.extractStructuredQualifierArg(parsedDec.callExpr));
      } else if (canonical === 'Default') {
        explicitDefault = true;
      } else if (canonical === 'MapKey') {
        mapKey = this.reader.extractMapKeyArg(parsedDec.callExpr);
      } else if (canonical === 'Profile') {
        profiles.push(...this.reader.extractProfileArgs(parsedDec.callExpr));
      } else if (canonical === 'Primary') {
        primary = true;
      } else if (canonical === 'Alternative') {
        alternative = true;
      } else if (canonical === 'Priority' && parsedDec.firstNumberArg !== undefined) {
        priority = parsedDec.firstNumberArg;
      } else if (canonical === 'Lazy') {
        lazy = true;
      } else if (canonical === 'Startup') {
        startup = this.reader.extractStartupOptions(parsedDec.callExpr, {
          scope,
          localDeclarations,
          span: this.nodeSpan(dec, sf)
        });
      } else if (canonical === 'Typed' && parsedDec.callExpr !== undefined) {
        typed = this.reader.extractTypedDecoratorArgs(parsedDec.callExpr, sf, imports, scope, localDeclarations);
      } else if (!BUILTIN_METHOD_DECORATORS.has(canonical) && canonical !== 'Inject') {
        const qualifiedIdent = this.syntax.qualifyLexicalName(parsedDec.ident, scope, localDeclarations);
        customDecorators.push({
          ident: qualifiedIdent,
          optionsExpression: parsedDec.firstRawArg
        });
        customDecoratorSpans[qualifiedIdent] = this.nodeSpan(dec, sf);
      }
    }

    for (const tag of this.tsModule.getJSDocTags(member)) {
      const tagName = tag.tagName.text.toLowerCase();
      const comment = this.tsModule.getTextOfJSDocComment(tag.comment)?.trim() ?? '';
      if (tagName === 'produces') {
        isProduces = true;
      } else if (tagName === 'singleton' || tagName === 'applicationscoped') {
        explicitScope = 'singleton';
      } else if (tagName === 'dependent') {
        explicitScope = 'dependent';
      } else if (tagName === 'requestscoped') {
        explicitScope = 'request';
      } else if (tagName === 'sessionscoped') {
        explicitScope = 'session';
      } else if (tagName === 'scoped' && comment.length > 0) {
        explicitScope = comment;
      } else if (tagName === 'named' && comment.length > 0) {
        rawQualifiers.push(comment);
      } else if (tagName === 'qualifier' && comment.length > 0) {
        rawQualifiers.push(this.reader.parseJsDocQualifier(comment));
      } else if (tagName === 'mapkey' && comment.length > 0) {
        mapKey = this.reader.parseJsDocMapKey(comment);
      } else if (tagName === 'profile' && comment.length > 0) {
        profiles.push(...this.reader.parseJsDocProfiles(comment));
      } else if (tagName === 'primary') {
        primary = true;
      } else if (tagName === 'alternative') {
        alternative = true;
      } else if (tagName === 'priority' && comment.length > 0) {
        priority = Number.parseInt(comment, 10);
      } else if (tagName === 'lazy') {
        lazy = true;
      } else if (tagName === 'startup') {
        startup = this.reader.parseJsDocStartup(comment, {
          scope,
          imports,
          localDeclarations,
          span: this.nodeSpan(tag, sf)
        });
      } else if (tagName === 'typed') {
        typed = this.reader.parseJsDocTypeNames(comment, scope, localDeclarations);
      }
    }

    const qualifiers = [...new Set(rawQualifiers)].sort();
    const qualifier = formatQualifierSetKey(qualifiers);

    return {
      isProduces,
      explicitScope,
      explicitScopeProxy,
      explicitScopeParent,
      customDecorators,
      ...(Object.keys(customDecoratorSpans).length > 0 ? { customDecoratorSpans } : {}),
      ...(startup !== undefined ? { startup } : {}),
      qualifier,
      ...(qualifiers.length > 0 ? { qualifiers } : {}),
      ...(explicitDefault ? { explicitDefault: true } : {}),
      ...(mapKey !== undefined ? { mapKey } : {}),
      ...(profiles.length > 0 ? { profiles } : {}),
      primary,
      alternative,
      priority,
      lazy,
      typed
    };
  }

  public extractMethodAnnotations(
    member: ts.MethodDeclaration,
    methodName: string,
    nonInterceptable: boolean,
    invalidTargetReason: 'private' | 'static' | undefined,
    isProduces: boolean,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>,
    postConstructMethods: string[],
    asyncPostConstructMethods: string[],
    preDestroyMethods: string[],
    methodInterceptors: ParsedMethodInterceptor[]
  ): ExtractedMethodAnnotations {
    let hasInject = false;
    let injectSpan: AstSourceSpan | undefined;
    let hasPostConstruct = false;
    let hasPreDestroy = false;
    let observerSpec: { readonly asyncOnly: boolean; readonly reception: ObserverReception } | undefined;
    let hasDisposes = false;
    let methodPriority: number | undefined;

    for (const dec of this.tsModule.getDecorators(member) ?? []) {
      const parsedDec = this.reader.extractDecoratorCall(dec, sf);
      if (parsedDec === undefined) {
        continue;
      }
      const decSpan = this.nodeSpan(dec, sf);
      const canonical = this.syntax.resolveBuiltinName(parsedDec.ident, imports);
      if (BUILTIN_METHOD_DECORATORS.has(canonical)) {
        if (canonical === 'Inject') {
          hasInject = true;
          injectSpan = decSpan;
        } else if (canonical === 'PostConstruct') {
          hasPostConstruct = true;
          this.recordPostConstructMethod(member, methodName, postConstructMethods, asyncPostConstructMethods);
        } else if (canonical === 'PreDestroy') {
          hasPreDestroy = true;
          preDestroyMethods.push(methodName);
        } else if (canonical === 'Observes' || canonical === 'ObservesAsync') {
          observerSpec = {
            asyncOnly: canonical === 'ObservesAsync',
            reception: this.reader.extractObserveReception(parsedDec.callExpr)
          };
        } else if (canonical === 'Disposes') {
          hasDisposes = true;
        } else if (canonical === 'Priority' && parsedDec.firstNumberArg !== undefined) {
          methodPriority = parsedDec.firstNumberArg;
        } else if (canonical === 'UseInterceptor' && parsedDec.firstIdentArg !== undefined) {
          methodInterceptors.push({
            methodName,
            nonInterceptableVisibility: nonInterceptable,
            ...(invalidTargetReason !== undefined ? { invalidTargetReason } : {}),
            ...(isProduces ? { isProduces: true } : {}),
            decoratorOrInterceptorIdent: this.syntax.qualifyLexicalName(
              parsedDec.firstIdentArg,
              scope,
              localDeclarations
            ),
            directUseInterceptor: true,
            optionsExpression: parsedDec.secondRawArg,
            span: decSpan
          });
        }
      } else {
        methodInterceptors.push({
          methodName,
          nonInterceptableVisibility: nonInterceptable,
          ...(invalidTargetReason !== undefined ? { invalidTargetReason } : {}),
          ...(isProduces ? { isProduces: true } : {}),
          decoratorOrInterceptorIdent: this.syntax.qualifyLexicalName(parsedDec.ident, scope, localDeclarations),
          directUseInterceptor: false,
          optionsExpression: parsedDec.firstRawArg,
          span: decSpan
        });
      }
    }

    for (const tag of this.tsModule.getJSDocTags(member)) {
      const tagName = tag.tagName.text.toLowerCase();
      const comment = this.tsModule.getTextOfJSDocComment(tag.comment)?.trim() ?? '';
      if (tagName === 'inject') {
        hasInject = true;
        injectSpan ??= this.nodeSpan(member.name, sf);
      } else if (tagName === 'postconstruct') {
        hasPostConstruct = true;
        this.recordPostConstructMethod(member, methodName, postConstructMethods, asyncPostConstructMethods);
      } else if (tagName === 'predestroy') {
        hasPreDestroy = true;
        preDestroyMethods.push(methodName);
      } else if (tagName === 'observes' || tagName === 'observesasync') {
        observerSpec = {
          asyncOnly: tagName === 'observesasync',
          reception: comment.toUpperCase() === 'IF_EXISTS' ? 'IF_EXISTS' : 'ALWAYS'
        };
      } else if (tagName === 'disposes') {
        hasDisposes = true;
      } else if (tagName === 'priority' && comment.length > 0) {
        methodPriority = Number.parseInt(comment, 10);
      } else if (tagName === 'useinterceptor' && comment.length > 0) {
        const interceptorIdent = comment.replace(/\s+.*$/, '');
        methodInterceptors.push({
          methodName,
          nonInterceptableVisibility: nonInterceptable,
          ...(invalidTargetReason !== undefined ? { invalidTargetReason } : {}),
          ...(isProduces ? { isProduces: true } : {}),
          decoratorOrInterceptorIdent: this.syntax.qualifyLexicalName(interceptorIdent, scope, localDeclarations),
          directUseInterceptor: true,
          span: this.nodeSpan(member, sf)
        });
      }
    }

    return {
      hasInject,
      ...(injectSpan !== undefined ? { injectSpan } : {}),
      hasPostConstruct,
      hasPreDestroy,
      observerSpec,
      hasDisposes,
      methodPriority
    };
  }

  public extractNonMethodInterceptors(
    member: ts.HasDecorators & ts.Node,
    memberName: string,
    invalidTargetReason: 'field' | undefined,
    isProduces: boolean,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>,
    methodInterceptors: ParsedMethodInterceptor[]
  ): void {
    const pushEntry = (
      rawIdent: string,
      directUseInterceptor: boolean,
      optionsExpression: string | undefined,
      span: AstSourceSpan
    ): void => {
      methodInterceptors.push({
        methodName: memberName,
        nonInterceptableVisibility: invalidTargetReason === 'field',
        ...(invalidTargetReason !== undefined ? { invalidTargetReason } : {}),
        ...(isProduces ? { isProduces: true } : {}),
        decoratorOrInterceptorIdent: this.syntax.qualifyLexicalName(rawIdent, scope, localDeclarations),
        directUseInterceptor,
        optionsExpression,
        span
      });
    };

    for (const dec of this.tsModule.getDecorators(member) ?? []) {
      const parsedDec = this.reader.extractDecoratorCall(dec, sf);
      if (parsedDec === undefined) {
        continue;
      }
      const decSpan = this.nodeSpan(dec, sf);
      const canonical = this.syntax.resolveBuiltinName(parsedDec.ident, imports);
      if (canonical === 'UseInterceptor' && parsedDec.firstIdentArg !== undefined) {
        pushEntry(parsedDec.firstIdentArg, true, parsedDec.secondRawArg, decSpan);
      } else if (!BUILTIN_METHOD_DECORATORS.has(canonical) && canonical !== 'Inject') {
        pushEntry(parsedDec.ident, false, parsedDec.firstRawArg, decSpan);
      }
    }

    for (const tag of this.tsModule.getJSDocTags(member)) {
      const tagName = tag.tagName.text.toLowerCase();
      const comment = this.tsModule.getTextOfJSDocComment(tag.comment)?.trim() ?? '';
      if (tagName === 'useinterceptor' && comment.length > 0) {
        pushEntry(comment.replace(/\s+.*$/, ''), true, undefined, this.nodeSpan(member, sf));
      }
    }
  }

  private nodeSpan(node: ts.Node, sf: ts.SourceFile): AstSourceSpan {
    const start = node.getStart(sf);
    return { start, length: node.getEnd() - start };
  }

  private appendUniqueSlice(target: string[], rawSlice: string | undefined, fallbackName: string): void {
    const trimmed = rawSlice?.trim();
    const resolved = trimmed !== undefined && trimmed.length > 0 ? trimmed : fallbackName;
    if (!target.includes(resolved)) {
      target.push(resolved);
    }
  }

  private recordPostConstructMethod(
    member: ts.MethodDeclaration,
    methodName: string,
    postConstructMethods: string[],
    asyncPostConstructMethods: string[]
  ): void {
    postConstructMethods.push(methodName);
    const isAsync =
      this.syntax.hasModifier(member, this.tsModule.SyntaxKind.AsyncKeyword) ||
      (member.type !== undefined &&
        this.tsModule.isTypeReferenceNode(member.type) &&
        this.syntax.entityNameToString(member.type.typeName) === 'Promise');
    if (isAsync) {
      asyncPostConstructMethods.push(methodName);
    }
  }
}
