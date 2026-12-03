/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import { formatQualifierRecord, formatQualifierSetKey } from '../../runtime/qualifier-utils';
import type {
  AstSourceSpan,
  ParsedAssistedFactoryMethod,
  ParsedClassInfo,
  ParsedConstructorParam,
  ParsedDisposerMethod,
  ParsedImportBinding,
  ParsedInitializerMethod,
  ParsedMemberInjection,
  ParsedMethodInterceptor,
  ParsedObserverMethod,
  ParsedProducerMember,
  ParsedTypeExpr
} from '../models';
import type { AnnotationExtractor } from './annotation-extractor';
import { ContractSurfaceExtractor } from './contract-surface-extractor';
import type { AstSyntaxHelpers, LexicalScope } from './lexical-utils';
import type { TypeExpressionParser } from './type-expression-parser';

/**
 * Behavioral contract for extracting class declarations from TypeScript AST nodes.
 */
export interface ClassMetadataExtractor {
  /**
   * Parses a `ClassDeclaration` into its full static {@link ParsedClassInfo} representation.
   */
  parseClassDeclaration(
    node: ts.ClassDeclaration,
    className: string,
    filePath: string,
    exported: boolean,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    nsSegments: readonly string[],
    localDeclarations: ReadonlySet<string>
  ): ParsedClassInfo;

  /**
   * Extracts factory method signatures declared on a `/** @assistedFactory *\/` `InterfaceDeclaration`.
   */
  parseInterfaceFactoryMethods(
    node: ts.InterfaceDeclaration,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): readonly ParsedAssistedFactoryMethod[];
}

/**
 * Default {@link ClassMetadataExtractor} extracting constructors, member injections, producers, disposers, observers, and interceptors.
 */
export class AstClassMetadataExtractor implements ClassMetadataExtractor {
  private readonly surfaceExtractor: ContractSurfaceExtractor;

  public constructor(
    private readonly syntax: AstSyntaxHelpers,
    private readonly typeParser: TypeExpressionParser,
    private readonly annotations: AnnotationExtractor,
    private readonly tsModule: typeof ts
  ) {
    this.surfaceExtractor = new ContractSurfaceExtractor(syntax, tsModule);
  }

  public parseClassDeclaration(
    node: ts.ClassDeclaration,
    className: string,
    filePath: string,
    exported: boolean,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    nsSegments: readonly string[],
    localDeclarations: ReadonlySet<string>
  ): ParsedClassInfo {
    const isAbstract = this.syntax.hasModifier(node, this.tsModule.SyntaxKind.AbstractKeyword);
    const typeParameters = (node.typeParameters ?? []).map(tp => tp.name.text);
    const classScope: LexicalScope = {
      nsSegments,
      typeParams: new Set(typeParameters)
    };

    const classAnnotations = this.annotations.extractClassAnnotations(node, sf, imports, classScope, localDeclarations);
    let annotated = classAnnotations.annotated;

    let extendsType: ParsedTypeExpr | undefined;
    const supertypes: ParsedTypeExpr[] = [];
    for (const clause of node.heritageClauses ?? []) {
      const isExtends = clause.token === this.tsModule.SyntaxKind.ExtendsKeyword;
      for (const expr of clause.types) {
        const rawSuper = this.syntax.exprToDottedIdent(expr.expression);
        if (rawSuper !== undefined) {
          const parsedSuper = this.typeParser.parseHeritageExpr(
            rawSuper,
            expr.typeArguments,
            sf,
            imports,
            classScope,
            localDeclarations
          );
          if (isExtends) {
            extendsType = parsedSuper;
          }
          supertypes.push(parsedSuper);
        }
      }
    }

    const {
      hasExplicitConstructor,
      params: constructorParams,
      defaultConstructorParams
    } = this.parseImplementationConstructor(node, sf, imports, classScope, localDeclarations);
    const memberInjections: ParsedMemberInjection[] = [];
    const initializerMethods: ParsedInitializerMethod[] = [];
    const interceptableMethods: string[] = [];
    const postConstructMethods: string[] = [];
    const asyncPostConstructMethods: string[] = [];
    const preDestroyMethods: string[] = [];
    const observerMethods: ParsedObserverMethod[] = [];
    const producers: ParsedProducerMember[] = [];
    const disposers: ParsedDisposerMethod[] = [];
    const methodInterceptors: ParsedMethodInterceptor[] = [];
    const assistedFactoryMethods: ParsedAssistedFactoryMethod[] = [];

    for (const member of node.members) {
      if (
        this.tsModule.isPropertyDeclaration(member) &&
        (this.tsModule.isIdentifier(member.name) || this.tsModule.isPrivateIdentifier(member.name))
      ) {
        const annotatedMember = this.parsePropertyMember(
          member,
          member.name.text,
          sf,
          imports,
          classScope,
          localDeclarations,
          memberInjections,
          producers,
          methodInterceptors
        );
        if (annotatedMember) {
          annotated = true;
        }
      } else if (this.tsModule.isGetAccessorDeclaration(member) && this.tsModule.isIdentifier(member.name)) {
        if (
          this.parseGetterProducer(
            member,
            member.name.text,
            sf,
            imports,
            classScope,
            localDeclarations,
            producers,
            methodInterceptors
          )
        ) {
          annotated = true;
        }
      } else if (
        classAnnotations.assistedFactory === true &&
        this.tsModule.isMethodDeclaration(member) &&
        member.body === undefined &&
        this.tsModule.isIdentifier(member.name)
      ) {
        assistedFactoryMethods.push(
          this.parseAssistedFactoryMethodSignature(
            member.name.text,
            member.parameters,
            member.type,
            member,
            sf,
            imports,
            classScope,
            localDeclarations
          )
        );
      } else if (this.tsModule.isMethodDeclaration(member) && member.body !== undefined) {
        if (
          this.parseMethodMember(
            member,
            sf,
            imports,
            classScope,
            localDeclarations,
            initializerMethods,
            interceptableMethods,
            postConstructMethods,
            asyncPostConstructMethods,
            preDestroyMethods,
            observerMethods,
            producers,
            disposers,
            methodInterceptors
          )
        ) {
          annotated = true;
        }
      }
    }

    return {
      name: className,
      filePath,
      nameSpan: this.nodeSpan(node.name as ts.Identifier, sf),
      exported,
      isAbstract,
      typeParameters,
      explicitScope: classAnnotations.explicitScope,
      explicitScopeProxy: classAnnotations.explicitScopeProxy,
      explicitScopeParent: classAnnotations.explicitScopeParent,
      assistedFactory: classAnnotations.assistedFactory,
      ...(classAnnotations.assistedFactory === true ? { assistedFactoryMethods } : {}),
      annotated,
      qualifier: classAnnotations.qualifier,
      ...(classAnnotations.qualifiers !== undefined ? { qualifiers: classAnnotations.qualifiers } : {}),
      ...(classAnnotations.explicitDefault === true ? { explicitDefault: true } : {}),
      ...(classAnnotations.mapKey !== undefined ? { mapKey: classAnnotations.mapKey } : {}),
      ...(classAnnotations.profiles !== undefined ? { profiles: classAnnotations.profiles } : {}),
      primary: classAnnotations.primary,
      alternative: classAnnotations.alternative,
      priority: classAnnotations.priority,
      hasExplicitPriority: classAnnotations.hasExplicitPriority,
      decorator: classAnnotations.decorator,
      containerRoots: classAnnotations.containerRoots,
      lazy: classAnnotations.lazy,
      vetoed: classAnnotations.vetoed,
      specializes: classAnnotations.specializes,
      typed: classAnnotations.typed,
      ...(classAnnotations.startup !== undefined ? { startup: classAnnotations.startup } : {}),
      customClassDecorators: classAnnotations.customClassDecorators,
      ...(classAnnotations.customDecoratorSpans !== undefined
        ? { customDecoratorSpans: classAnnotations.customDecoratorSpans }
        : {}),
      ...(classAnnotations.classDecoratorNames.length > 0
        ? { classDecoratorNames: classAnnotations.classDecoratorNames }
        : {}),
      classInterceptors: classAnnotations.classInterceptors,
      extendsType,
      supertypes,
      hasExplicitConstructor,
      constructorParams,
      ...(defaultConstructorParams.length > 0 ? { defaultConstructorParams } : {}),
      memberInjections,
      initializerMethods,
      interceptableMethods,
      postConstructMethods,
      asyncPostConstructMethods,
      preDestroyMethods,
      observerMethods,
      producers,
      disposers,
      methodInterceptors,
      surfaceSummary: this.surfaceExtractor.extractClassSurface(node)
    };
  }

  private parseGetterProducer(
    member: ts.GetAccessorDeclaration,
    memberName: string,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>,
    producers: ParsedProducerMember[],
    methodInterceptors: ParsedMethodInterceptor[]
  ): boolean {
    const meta = this.annotations.extractProducerMeta(member, sf, imports, scope, localDeclarations);
    this.annotations.extractNonMethodInterceptors(
      member,
      memberName,
      undefined,
      meta.isProduces,
      sf,
      imports,
      scope,
      localDeclarations,
      methodInterceptors
    );
    if (!meta.isProduces) {
      return false;
    }
    const producedType =
      member.type !== undefined && member.type.kind !== this.tsModule.SyntaxKind.VoidKeyword
        ? this.typeParser.parseTypeExpr(member.type, sf, imports, scope, localDeclarations)
        : undefined;
    producers.push({
      memberName,
      memberKind: 'getter',
      isAsync: false,
      producedType,
      hasOmittedType: member.type === undefined,
      hasConflictingLifecycleDecorator: false,
      explicitScope: meta.explicitScope,
      explicitScopeProxy: meta.explicitScopeProxy,
      explicitScopeParent: meta.explicitScopeParent,
      customDecorators: meta.customDecorators,
      customDecoratorSpans: meta.customDecoratorSpans,
      startup: meta.startup,
      span: this.nodeSpan(member.name, sf),
      qualifier: meta.qualifier,
      qualifiers: meta.qualifiers,
      explicitDefault: meta.explicitDefault,
      ...(meta.mapKey !== undefined ? { mapKey: meta.mapKey } : {}),
      ...(meta.profiles !== undefined ? { profiles: meta.profiles } : {}),
      primary: meta.primary,
      alternative: meta.alternative,
      priority: meta.priority,
      lazy: meta.lazy,
      typed: meta.typed,
      params: []
    });
    return true;
  }

  private parsePropertyMember(
    member: ts.PropertyDeclaration,
    memberName: string,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>,
    memberInjections: ParsedMemberInjection[],
    producers: ParsedProducerMember[],
    methodInterceptors: ParsedMethodInterceptor[]
  ): boolean {
    const hasInjectDecorator = this.annotations.hasInjectAnnotation(member, sf, imports);
    const prodMeta = this.annotations.extractProducerMeta(member, sf, imports, scope, localDeclarations);
    this.annotations.extractNonMethodInterceptors(
      member,
      memberName,
      'field',
      prodMeta.isProduces,
      sf,
      imports,
      scope,
      localDeclarations,
      methodInterceptors
    );
    if (prodMeta.isProduces) {
      const producedType =
        member.type !== undefined && member.type.kind !== this.tsModule.SyntaxKind.VoidKeyword
          ? this.typeParser.parseTypeExpr(member.type, sf, imports, scope, localDeclarations)
          : undefined;
      producers.push({
        memberName,
        memberKind: 'field',
        isAsync: false,
        producedType,
        hasOmittedType: member.type === undefined,
        hasConflictingLifecycleDecorator: hasInjectDecorator,
        explicitScope: prodMeta.explicitScope,
        explicitScopeProxy: prodMeta.explicitScopeProxy,
        explicitScopeParent: prodMeta.explicitScopeParent,
        customDecorators: prodMeta.customDecorators,
        customDecoratorSpans: prodMeta.customDecoratorSpans,
        startup: prodMeta.startup,
        span: this.nodeSpan(member.name, sf),
        qualifier: prodMeta.qualifier,
        qualifiers: prodMeta.qualifiers,
        explicitDefault: prodMeta.explicitDefault,
        ...(prodMeta.mapKey !== undefined ? { mapKey: prodMeta.mapKey } : {}),
        ...(prodMeta.profiles !== undefined ? { profiles: prodMeta.profiles } : {}),
        primary: prodMeta.primary,
        alternative: prodMeta.alternative,
        priority: prodMeta.priority,
        lazy: prodMeta.lazy,
        typed: prodMeta.typed,
        params: []
      });
      return true;
    }

    const init = member.initializer;
    const initCallee =
      init !== undefined && this.tsModule.isCallExpression(init)
        ? this.syntax.exprToDottedIdent(init.expression)
        : undefined;
    const isInjectCall =
      init !== undefined &&
      this.tsModule.isCallExpression(init) &&
      initCallee !== undefined &&
      this.syntax.resolveBuiltinName(initCallee, imports) === 'inject';

    if (isInjectCall) {
      const memberQualMeta = this.annotations.extractMemberInjectionQualifiers(
        member,
        sf,
        imports,
        scope,
        localDeclarations
      );
      const firstArg = init.arguments[0];
      const rawTokenIdent =
        firstArg !== undefined && !this.tsModule.isObjectLiteralExpression(firstArg)
          ? this.syntax.exprToDottedIdent(firstArg)
          : undefined;
      const qualifiedTokenIdent =
        rawTokenIdent !== undefined
          ? this.syntax.qualifyLexicalName(rawTokenIdent, scope, localDeclarations)
          : undefined;
      const optionsArg = rawTokenIdent !== undefined ? init.arguments[1] : firstArg;
      const { callOptional, callQualifiers } = this.extractInjectCallOptions(optionsArg);
      const typeNode = member.type ?? init.typeArguments?.[0];
      if (typeNode !== undefined) {
        const unwrapped = this.typeParser.unwrapTypeNode(typeNode, sf, imports, scope, localDeclarations);
        const mergedQuals = [
          ...new Set([...(unwrapped.qualifiers ?? []), ...(callQualifiers ?? []), ...memberQualMeta.qualifiers])
        ].sort();
        const mergedAttrs = Object.assign({}, unwrapped.qualifierAttributes, memberQualMeta.qualifierAttributes);
        memberInjections.push({
          memberName,
          bindingMode: 'initializer',
          kind: unwrapped.kind,
          target: unwrapped.target,
          qualifier: formatQualifierSetKey(mergedQuals),
          ...(mergedQuals.length > 0 ? { qualifiers: mergedQuals } : {}),
          ...(Object.keys(mergedAttrs).length > 0 ? { qualifierAttributes: mergedAttrs } : {}),
          optional: member.questionToken !== undefined || callOptional || unwrapped.outerOptional,
          innerOptional: unwrapped.innerOptional,
          ...(unwrapped.isLazyProxy === true || memberQualMeta.isLazyProxy === true ? { isLazyProxy: true } : {}),
          ...(unwrapped.mapKeyType !== undefined ? { mapKeyType: unwrapped.mapKeyType } : {}),
          ...(unwrapped.mapValueMode !== undefined ? { mapValueMode: unwrapped.mapValueMode } : {}),
          ...(unwrapped.hasUnresolvedQualifierAlias === true ? { hasUnresolvedQualifierAlias: true } : {}),
          ...(qualifiedTokenIdent !== undefined ? { contractTokenIdent: qualifiedTokenIdent } : {}),
          customDecorators: memberQualMeta.customDecorators,
          span: this.nodeSpan(member, sf)
        });
      } else if (qualifiedTokenIdent !== undefined) {
        const mergedQuals = [...new Set([...(callQualifiers ?? []), ...memberQualMeta.qualifiers])].sort();
        memberInjections.push({
          memberName,
          bindingMode: 'initializer',
          kind: 'single',
          target: { kind: 'ref', name: qualifiedTokenIdent, typeArgs: [] },
          qualifier: formatQualifierSetKey(mergedQuals),
          ...(mergedQuals.length > 0 ? { qualifiers: mergedQuals } : {}),
          qualifierAttributes: memberQualMeta.qualifierAttributes,
          optional: member.questionToken !== undefined || callOptional,
          innerOptional: false,
          ...(memberQualMeta.isLazyProxy === true ? { isLazyProxy: true } : {}),
          contractTokenIdent: qualifiedTokenIdent,
          fromTokenOnly: true,
          customDecorators: memberQualMeta.customDecorators,
          span: this.nodeSpan(member, sf)
        });
      }
      return hasInjectDecorator;
    }

    if (hasInjectDecorator && member.type !== undefined) {
      const memberQualMeta = this.annotations.extractMemberInjectionQualifiers(
        member,
        sf,
        imports,
        scope,
        localDeclarations
      );
      const unwrapped = this.typeParser.unwrapTypeNode(member.type, sf, imports, scope, localDeclarations);
      const mergedQuals = [...new Set([...(unwrapped.qualifiers ?? []), ...memberQualMeta.qualifiers])].sort();
      const mergedAttrs = Object.assign({}, unwrapped.qualifierAttributes, memberQualMeta.qualifierAttributes);
      memberInjections.push({
        memberName,
        bindingMode: 'property',
        kind: unwrapped.kind,
        target: unwrapped.target,
        qualifier: formatQualifierSetKey(mergedQuals),
        ...(mergedQuals.length > 0 ? { qualifiers: mergedQuals } : {}),
        ...(Object.keys(mergedAttrs).length > 0 ? { qualifierAttributes: mergedAttrs } : {}),
        optional: member.questionToken !== undefined || unwrapped.outerOptional,
        innerOptional: unwrapped.innerOptional,
        ...(unwrapped.isLazyProxy === true || memberQualMeta.isLazyProxy === true ? { isLazyProxy: true } : {}),
        ...(unwrapped.mapKeyType !== undefined ? { mapKeyType: unwrapped.mapKeyType } : {}),
        ...(unwrapped.mapValueMode !== undefined ? { mapValueMode: unwrapped.mapValueMode } : {}),
        ...(unwrapped.hasUnresolvedQualifierAlias === true ? { hasUnresolvedQualifierAlias: true } : {}),
        customDecorators: memberQualMeta.customDecorators,
        span: this.nodeSpan(member, sf)
      });
    }

    return hasInjectDecorator;
  }

  private extractInjectCallOptions(optionsArg: ts.Expression | undefined): {
    readonly callOptional: boolean;
    readonly callQualifiers?: readonly string[];
  } {
    if (optionsArg === undefined || !this.tsModule.isObjectLiteralExpression(optionsArg)) {
      return { callOptional: false };
    }
    let callOptional = false;
    let callQualifiers: readonly string[] | undefined;
    for (const prop of optionsArg.properties) {
      if (!(this.tsModule.isPropertyAssignment(prop) && this.tsModule.isIdentifier(prop.name))) {
        continue;
      }
      if (prop.name.text === 'optional' && prop.initializer.kind === this.tsModule.SyntaxKind.TrueKeyword) {
        callOptional = true;
      } else if (prop.name.text === 'qualifier') {
        callQualifiers = this.syntax.extractQualifierFilterExpression(prop.initializer);
      }
    }
    return { callOptional, ...(callQualifiers !== undefined ? { callQualifiers } : {}) };
  }

  private parseParameterList(
    parameters: readonly ts.ParameterDeclaration[],
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): readonly ParsedConstructorParam[] {
    const params: ParsedConstructorParam[] = [];
    for (const param of parameters) {
      const paramName = this.tsModule.isIdentifier(param.name) ? param.name.text : 'dep';
      const paramDecMeta = this.extractParameterDecorators(param, imports);
      const questionOrDefault =
        param.questionToken !== undefined || param.initializer !== undefined || paramDecMeta.isOptional;
      if (param.type === undefined) {
        if (param.initializer === undefined) {
          continue;
        }
        const mergedUntypedQuals = [...new Set(paramDecMeta.qualifiers)].sort();
        params.push({
          paramName,
          kind: 'single',
          target: this.inferDefaultInitializerType(param.initializer, sf, imports, scope, localDeclarations),
          qualifier: formatQualifierSetKey(mergedUntypedQuals),
          ...(mergedUntypedQuals.length > 0 ? { qualifiers: mergedUntypedQuals } : {}),
          optional: true,
          innerOptional: false,
          span: this.nodeSpan(param, sf)
        });
        continue;
      }
      const unwrapped = this.typeParser.unwrapTypeNode(param.type, sf, imports, scope, localDeclarations);
      const mergedQuals = [...new Set([...(unwrapped.qualifiers ?? []), ...paramDecMeta.qualifiers])].sort();
      params.push({
        paramName,
        kind: unwrapped.kind,
        target: unwrapped.target,
        qualifier: formatQualifierSetKey(mergedQuals),
        ...(mergedQuals.length > 0 ? { qualifiers: mergedQuals } : {}),
        ...(unwrapped.qualifierAttributes !== undefined ? { qualifierAttributes: unwrapped.qualifierAttributes } : {}),
        optional: questionOrDefault || unwrapped.outerOptional,
        innerOptional: unwrapped.innerOptional,
        ...(unwrapped.assisted === true ? { assisted: true } : {}),
        ...(unwrapped.isLazyProxy === true || paramDecMeta.isLazyProxy ? { isLazyProxy: true } : {}),
        ...(unwrapped.mapKeyType !== undefined ? { mapKeyType: unwrapped.mapKeyType } : {}),
        ...(unwrapped.mapValueMode !== undefined ? { mapValueMode: unwrapped.mapValueMode } : {}),
        ...(unwrapped.hasUnresolvedQualifierAlias === true ? { hasUnresolvedQualifierAlias: true } : {}),
        span: this.nodeSpan(param, sf)
      });
    }
    return params;
  }

  private extractParameterDecorators(
    param: ts.ParameterDeclaration,
    imports: ReadonlyMap<string, ParsedImportBinding>
  ): { readonly qualifiers: readonly string[]; readonly isOptional: boolean; readonly isLazyProxy: boolean } {
    const qualifiers: string[] = [];
    let isOptional = false;
    let isLazyProxy = false;
    for (const dec of this.tsModule.getDecorators(param) ?? []) {
      const expr = dec.expression;
      const callExpr = this.tsModule.isCallExpression(expr) ? expr : undefined;
      const rawIdent = this.syntax.exprToDottedIdent(callExpr !== undefined ? callExpr.expression : expr);
      if (rawIdent === undefined) {
        continue;
      }
      const canonical = this.syntax.resolveBuiltinName(rawIdent, imports);
      const arg0 = callExpr?.arguments[0];
      const qualRecord = canonical === 'Qualifier' ? this.syntax.extractQualifierObjectLiteral(arg0) : undefined;
      if (canonical === 'Named' && arg0 !== undefined && this.tsModule.isStringLiteral(arg0)) {
        qualifiers.push(arg0.text);
      } else if (qualRecord !== undefined) {
        qualifiers.push(formatQualifierRecord(qualRecord));
      } else if (canonical === 'Optional') {
        isOptional = true;
      } else if (canonical === 'Lazy') {
        isLazyProxy = true;
      }
    }
    return { qualifiers, isOptional, isLazyProxy };
  }

  private inferDefaultInitializerType(
    init: ts.Expression,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): ParsedTypeExpr {
    if (this.syntax.extractNumericLiteral(init) !== undefined) {
      return { kind: 'primitive', name: 'number' };
    }
    if (this.tsModule.isBigIntLiteral(init)) {
      return { kind: 'primitive', name: 'bigint' };
    }
    if (this.tsModule.isStringLiteralLike(init)) {
      return { kind: 'primitive', name: 'string' };
    }
    if (init.kind === this.tsModule.SyntaxKind.TrueKeyword || init.kind === this.tsModule.SyntaxKind.FalseKeyword) {
      return { kind: 'primitive', name: 'boolean' };
    }
    const newIdent = this.tsModule.isNewExpression(init) ? this.syntax.exprToDottedIdent(init.expression) : undefined;
    if (newIdent !== undefined) {
      return this.typeParser.parseHeritageExpr(
        newIdent,
        (init as ts.NewExpression).typeArguments,
        sf,
        imports,
        scope,
        localDeclarations
      );
    }
    return { kind: 'primitive', name: 'undefined' };
  }

  public parseInterfaceFactoryMethods(
    node: ts.InterfaceDeclaration,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): readonly ParsedAssistedFactoryMethod[] {
    const methods: ParsedAssistedFactoryMethod[] = [];
    for (const member of node.members) {
      if (this.tsModule.isMethodSignature(member) && this.tsModule.isIdentifier(member.name)) {
        methods.push(
          this.parseAssistedFactoryMethodSignature(
            member.name.text,
            member.parameters,
            member.type,
            member,
            sf,
            imports,
            scope,
            localDeclarations
          )
        );
      }
    }
    return methods;
  }

  private parseAssistedFactoryMethodSignature(
    methodName: string,
    parameters: readonly ts.ParameterDeclaration[],
    returnTypeNode: ts.TypeNode | undefined,
    anchorNode: ts.Node,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): ParsedAssistedFactoryMethod {
    const returnType =
      returnTypeNode !== undefined && returnTypeNode.kind !== this.tsModule.SyntaxKind.VoidKeyword
        ? this.typeParser.parseTypeExpr(returnTypeNode, sf, imports, scope, localDeclarations)
        : undefined;
    return {
      methodName,
      params: this.parseParameterList(parameters, sf, imports, scope, localDeclarations),
      returnType,
      span: this.nodeSpan(anchorNode, sf)
    };
  }

  private nodeSpan(node: ts.Node, sf: ts.SourceFile): AstSourceSpan {
    const start = node.getStart(sf);
    return { start, length: node.getEnd() - start };
  }

  private parseImplementationConstructor(
    node: ts.ClassDeclaration,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>
  ): {
    readonly hasExplicitConstructor: boolean;
    readonly params: readonly ParsedConstructorParam[];
    readonly defaultConstructorParams: readonly string[];
  } {
    let implCtor: ts.ConstructorDeclaration | undefined;
    for (const member of node.members) {
      if (this.tsModule.isConstructorDeclaration(member) && member.body !== undefined) {
        implCtor = member;
        break;
      }
    }
    if (implCtor === undefined) {
      return { hasExplicitConstructor: false, params: [], defaultConstructorParams: [] };
    }
    const defaultConstructorParams: string[] = [];
    for (const param of implCtor.parameters) {
      if (param.initializer !== undefined) {
        defaultConstructorParams.push(this.tsModule.isIdentifier(param.name) ? param.name.text : 'dep');
      }
    }
    return {
      hasExplicitConstructor: true,
      params: this.parseParameterList(implCtor.parameters, sf, imports, scope, localDeclarations),
      defaultConstructorParams
    };
  }

  private parseMethodMember(
    member: ts.MethodDeclaration,
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    scope: LexicalScope,
    localDeclarations: ReadonlySet<string>,
    initializerMethods: ParsedInitializerMethod[],
    interceptableMethods: string[],
    postConstructMethods: string[],
    asyncPostConstructMethods: string[],
    preDestroyMethods: string[],
    observerMethods: ParsedObserverMethod[],
    producers: ParsedProducerMember[],
    disposers: ParsedDisposerMethod[],
    methodInterceptors: ParsedMethodInterceptor[]
  ): boolean {
    const isPrivateNamed = this.tsModule.isPrivateIdentifier(member.name);
    const methodName = this.tsModule.isIdentifier(member.name) || isPrivateNamed ? member.name.text : undefined;
    if (methodName === undefined) {
      return false;
    }
    const isStatic = this.syntax.hasModifier(member, this.tsModule.SyntaxKind.StaticKeyword);
    const nonInterceptable = isPrivateNamed || this.syntax.hasModifier(member, this.tsModule.SyntaxKind.PrivateKeyword);
    const invalidTargetReason: 'static' | 'private' | undefined = isStatic
      ? 'static'
      : nonInterceptable
        ? 'private'
        : undefined;

    const prodMeta = this.annotations.extractProducerMeta(member, sf, imports, scope, localDeclarations);
    const methodAnn = this.annotations.extractMethodAnnotations(
      member,
      methodName,
      nonInterceptable,
      invalidTargetReason,
      prodMeta.isProduces,
      sf,
      imports,
      scope,
      localDeclarations,
      postConstructMethods,
      asyncPostConstructMethods,
      preDestroyMethods,
      methodInterceptors
    );

    if (methodAnn.hasInject) {
      const span = methodAnn.injectSpan as AstSourceSpan;
      if (prodMeta.isProduces || methodAnn.hasDisposes || methodAnn.observerSpec !== undefined) {
        const conflictingAnnotation = prodMeta.isProduces
          ? '@Produces()'
          : methodAnn.hasDisposes
            ? '@Disposes()'
            : (methodAnn.observerSpec as { readonly asyncOnly: boolean }).asyncOnly
              ? '@ObservesAsync()'
              : '@Observes()';
        initializerMethods.push({
          methodName,
          params: [],
          conflictingAnnotation,
          span
        });
        return true;
      }
      initializerMethods.push({
        methodName,
        params: this.parseParameterList(member.parameters, sf, imports, scope, localDeclarations),
        span
      });
      return true;
    }

    if (methodAnn.observerSpec !== undefined) {
      const firstParam = member.parameters[0];
      if (firstParam?.type !== undefined) {
        const unwrappedFirst = this.typeParser.unwrapTypeNode(firstParam.type, sf, imports, scope, localDeclarations);
        observerMethods.push({
          methodName,
          eventType: unwrappedFirst.target,
          qualifier: unwrappedFirst.qualifier,
          qualifiers: unwrappedFirst.qualifiers,
          hasUnresolvedQualifierAlias: unwrappedFirst.hasUnresolvedQualifierAlias,
          reception: methodAnn.observerSpec.reception,
          asyncOnly: methodAnn.observerSpec.asyncOnly,
          priority: methodAnn.methodPriority,
          extraParams: this.parseParameterList(member.parameters.slice(1), sf, imports, scope, localDeclarations)
        });
      }
    }

    if (prodMeta.isProduces) {
      const isAsync = this.syntax.hasModifier(member, this.tsModule.SyntaxKind.AsyncKeyword);
      const producedType = this.typeParser.extractProducedReturnType(
        member.type,
        isAsync,
        sf,
        imports,
        scope,
        localDeclarations
      );
      const hasConflict =
        methodAnn.hasPostConstruct ||
        methodAnn.hasPreDestroy ||
        methodAnn.observerSpec !== undefined ||
        methodAnn.hasDisposes;
      producers.push({
        memberName: methodName,
        memberKind: 'method',
        isAsync,
        producedType,
        hasOmittedType: member.type === undefined,
        hasConflictingLifecycleDecorator: hasConflict,
        explicitScope: prodMeta.explicitScope,
        explicitScopeProxy: prodMeta.explicitScopeProxy,
        explicitScopeParent: prodMeta.explicitScopeParent,
        customDecorators: prodMeta.customDecorators,
        customDecoratorSpans: prodMeta.customDecoratorSpans,
        startup: prodMeta.startup,
        span: this.nodeSpan(member.name, sf),
        qualifier: prodMeta.qualifier,
        qualifiers: prodMeta.qualifiers,
        explicitDefault: prodMeta.explicitDefault,
        ...(prodMeta.mapKey !== undefined ? { mapKey: prodMeta.mapKey } : {}),
        ...(prodMeta.profiles !== undefined ? { profiles: prodMeta.profiles } : {}),
        primary: prodMeta.primary,
        alternative: prodMeta.alternative,
        priority: prodMeta.priority,
        lazy: prodMeta.lazy,
        typed: prodMeta.typed,
        params: this.parseParameterList(member.parameters, sf, imports, scope, localDeclarations)
      });
    }

    if (methodAnn.hasDisposes) {
      const firstParam = member.parameters[0];
      const unwrappedFirst =
        firstParam?.type !== undefined
          ? this.typeParser.unwrapTypeNode(firstParam.type, sf, imports, scope, localDeclarations)
          : undefined;
      const hasConflict =
        prodMeta.isProduces ||
        methodAnn.hasPostConstruct ||
        methodAnn.hasPreDestroy ||
        methodAnn.observerSpec !== undefined;
      disposers.push({
        methodName,
        disposedType: unwrappedFirst?.target,
        qualifier: unwrappedFirst?.qualifier,
        qualifiers: unwrappedFirst?.qualifiers,
        hasUnresolvedQualifierAlias: unwrappedFirst?.hasUnresolvedQualifierAlias,
        hasConflictingLifecycleDecorator: hasConflict,
        extraParams: this.parseParameterList(member.parameters.slice(1), sf, imports, scope, localDeclarations)
      });
    }

    const isCdiSpecialMethod =
      methodAnn.hasPostConstruct ||
      methodAnn.hasPreDestroy ||
      methodAnn.observerSpec !== undefined ||
      prodMeta.isProduces ||
      methodAnn.hasDisposes;
    if (!(isStatic || nonInterceptable || isCdiSpecialMethod)) {
      interceptableMethods.push(methodName);
    }

    return prodMeta.isProduces || methodAnn.hasDisposes || methodAnn.observerSpec !== undefined;
  }
}
