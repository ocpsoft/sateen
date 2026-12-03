/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import { formatQualifierSetKey } from '../runtime/qualifier-utils';
import { resolveJsTypeScriptApi } from './compiler/ts-runtime-loader';
import type {
  ConsumerInjectionFnKind,
  ParsedBoundInterceptorFactory,
  ParsedBoundQualifierFactory,
  ParsedBoundStartupFactory,
  ParsedClassInfo,
  ParsedConsumerInjection,
  ParsedContractToken,
  ParsedExternalProperty,
  ParsedImportBinding,
  ParsedInterfaceInfo,
  ParsedReExport,
  ParsedSourceFile,
  ParsedStereotypeDefinition,
  ParsedTypeExpr,
  SourceParser
} from './models';
import { type AnnotationExtractor, AstAnnotationExtractor } from './parser/annotation-extractor';
import { AstClassMetadataExtractor, type ClassMetadataExtractor } from './parser/class-metadata-extractor';
import { ContractSurfaceExtractor } from './parser/contract-surface-extractor';
import { DecoratorSyntaxReader } from './parser/decorator-syntax-reader';
import {
  AstFactoryAndExternalsExtractor,
  type FactoryAndExternalsExtractor
} from './parser/factory-declaration-extractor';
import { AstSyntaxHelpers, type LexicalScope } from './parser/lexical-utils';
import { AstTypeExpressionParser, type TypeExpressionParser } from './parser/type-expression-parser';

const NESTED_DECLARATION_KEYWORD_PATTERN = /\b(?:class|interface|type|namespace)\b/;

/**
 * Syntax-only TypeScript AST parser using `ts.createSourceFile` without invoking `TypeChecker` or `ts-patch`.
 */
export class TsAstSourceParser implements SourceParser {
  private readonly tsModule: typeof ts;
  private readonly syntax: AstSyntaxHelpers;
  private readonly typeParser: TypeExpressionParser;
  private readonly factoryExtractor: FactoryAndExternalsExtractor;
  private readonly annotations: AnnotationExtractor;
  private readonly classExtractor: ClassMetadataExtractor;
  private readonly surfaceExtractor: ContractSurfaceExtractor;

  /**
   * Creates a syntax-only TypeScript AST parser.
   *
   * @param tsModule - Optional TypeScript compiler API object (lazily resolved via {@link resolveJsTypeScriptApi} when omitted).
   */
  public constructor(tsModule?: typeof ts) {
    this.tsModule = resolveJsTypeScriptApi(tsModule);
    this.syntax = new AstSyntaxHelpers(this.tsModule);
    this.typeParser = new AstTypeExpressionParser(this.syntax, this.tsModule);
    const reader = new DecoratorSyntaxReader(this.syntax, this.typeParser, this.tsModule);
    this.factoryExtractor = new AstFactoryAndExternalsExtractor(this.syntax, this.typeParser, this.tsModule);
    this.annotations = new AstAnnotationExtractor(this.syntax, reader, this.tsModule);
    this.classExtractor = new AstClassMetadataExtractor(this.syntax, this.typeParser, this.annotations, this.tsModule);
    this.surfaceExtractor = new ContractSurfaceExtractor(this.syntax, this.tsModule);
  }

  /**
   * Parses raw TypeScript `sourceText` into a {@link ParsedSourceFile} summary.
   *
   * @param filePath - Canonical file path associated with `sourceText`.
   * @param sourceText - UTF-16 TypeScript source text.
   */
  public parseFile(filePath: string, sourceText: string): ParsedSourceFile {
    const sf = this.tsModule.createSourceFile(
      filePath,
      sourceText,
      this.tsModule.ScriptTarget.Latest,
      true,
      this.tsModule.ScriptKind.TS
    );
    return this.parseSourceFile(filePath, sf);
  }

  /**
   * Parses an already constructed syntax `ts.SourceFile` into a {@link ParsedSourceFile} summary without re-tokenizing `sf.text`.
   *
   * @param filePath - Canonical file path associated with `sf`.
   * @param sf - Pre-parsed TypeScript `SourceFile` AST node.
   */
  public parseSourceFile(filePath: string, sf: ts.SourceFile): ParsedSourceFile {
    const sourceText = sf.text;

    const imports = new Map<string, ParsedImportBinding>();
    const localDeclarations = new Set<string>();
    const valueDeclarations = new Set<string>();
    const localExports = new Set<string>();
    const localExportAliases = new Map<string, string>();
    const typeOnlyDeclarations = new Set<string>();
    const nonTrivialTypeAliases = new Set<string>();
    const interfaces = new Map<string, ParsedInterfaceInfo>();
    const interfaceSupertypes = new Map<string, readonly ParsedTypeExpr[]>();
    const reExports: ParsedReExport[] = [];
    const classes: ParsedClassInfo[] = [];
    const externals: ParsedExternalProperty[] = [];
    const externalsInterfaces: string[] = [];
    const boundInterceptorFactories = new Map<string, ParsedBoundInterceptorFactory>();
    const boundQualifierFactories = new Map<string, ParsedBoundQualifierFactory>();
    const qualifierTypeNonbinding = new Map<string, readonly string[]>();
    const boundScopeFactories = new Map<string, string>();
    const proxiedScopes = new Set<string>();
    const scopeParents = new Map<string, string>();
    const stereotypes = new Map<string, ParsedStereotypeDefinition>();
    const contractTokens = new Map<string, ParsedContractToken>();
    const boundStartupFactories = new Map<string, ParsedBoundStartupFactory>();

    for (const stmt of sf.statements) {
      if (this.tsModule.isImportDeclaration(stmt) && this.tsModule.isStringLiteral(stmt.moduleSpecifier)) {
        this.collectImportDeclaration(stmt, stmt.moduleSpecifier.text, imports);
      } else if (this.tsModule.isExportDeclaration(stmt)) {
        this.collectExportDeclaration(stmt, localDeclarations, localExports, localExportAliases, reExports);
      }
    }

    const collectDeclarations = (
      stmts: readonly ts.Statement[],
      nsSegments: readonly string[],
      enclosingExported: boolean
    ): void => {
      for (const stmt of stmts) {
        if (
          this.tsModule.isModuleDeclaration(stmt) &&
          this.tsModule.isIdentifier(stmt.name) &&
          !this.syntax.hasModifier(stmt, this.tsModule.SyntaxKind.DeclareKeyword) &&
          stmt.body !== undefined
        ) {
          const isExportedNs =
            enclosingExported && this.syntax.hasModifier(stmt, this.tsModule.SyntaxKind.ExportKeyword);
          const nextSegments = [...nsSegments, stmt.name.text];
          let body: ts.ModuleBody | undefined = stmt.body;
          while (body !== undefined && this.tsModule.isModuleDeclaration(body)) {
            const intermediateName = nextSegments.join('.');
            localDeclarations.add(intermediateName);
            valueDeclarations.add(intermediateName);
            if (isExportedNs) {
              localExports.add(intermediateName);
            }
            nextSegments.push(body.name.text);
            body = body.body;
          }
          const fullNsName = nextSegments.join('.');
          localDeclarations.add(fullNsName);
          valueDeclarations.add(fullNsName);
          if (isExportedNs) {
            localExports.add(fullNsName);
          }
          if (body !== undefined && this.tsModule.isModuleBlock(body)) {
            collectDeclarations(body.statements, nextSegments, isExportedNs);
          }
        } else if (this.tsModule.isVariableStatement(stmt)) {
          const isExported = enclosingExported && this.syntax.hasModifier(stmt, this.tsModule.SyntaxKind.ExportKeyword);
          for (const decl of stmt.declarationList.declarations) {
            if (this.tsModule.isIdentifier(decl.name)) {
              const fullName = this.syntax.qualifyWithNamespace(nsSegments, decl.name.text);
              localDeclarations.add(fullName);
              valueDeclarations.add(fullName);
              if (isExported) {
                localExports.add(fullName);
              }
            }
          }
        } else if (
          (this.tsModule.isFunctionDeclaration(stmt) ||
            this.tsModule.isClassDeclaration(stmt) ||
            this.tsModule.isEnumDeclaration(stmt)) &&
          stmt.name !== undefined
        ) {
          const fullName = this.syntax.qualifyWithNamespace(nsSegments, stmt.name.text);
          localDeclarations.add(fullName);
          valueDeclarations.add(fullName);
          if (enclosingExported && this.syntax.hasModifier(stmt, this.tsModule.SyntaxKind.ExportKeyword)) {
            localExports.add(fullName);
          }
        } else if (this.tsModule.isInterfaceDeclaration(stmt) || this.tsModule.isTypeAliasDeclaration(stmt)) {
          const fullName = this.syntax.qualifyWithNamespace(nsSegments, stmt.name.text);
          localDeclarations.add(fullName);
          typeOnlyDeclarations.add(fullName);
          if (enclosingExported && this.syntax.hasModifier(stmt, this.tsModule.SyntaxKind.ExportKeyword)) {
            localExports.add(fullName);
          }
        }
      }
    };

    collectDeclarations(sf.statements, [], true);

    const visitNode = (
      node: ts.Node,
      nsSegments: readonly string[],
      enclosingExported: boolean,
      directContainerStatement: boolean
    ): void => {
      if (
        this.tsModule.isImportDeclaration(node) ||
        this.tsModule.isExportDeclaration(node) ||
        this.tsModule.isEnumDeclaration(node)
      ) {
        return;
      }
      if (
        this.tsModule.isBlock(node) &&
        !NESTED_DECLARATION_KEYWORD_PATTERN.test(sourceText.slice(node.pos, node.end))
      ) {
        return;
      }
      if (
        this.tsModule.isModuleDeclaration(node) &&
        this.tsModule.isIdentifier(node.name) &&
        !this.syntax.hasModifier(node, this.tsModule.SyntaxKind.DeclareKeyword) &&
        node.body !== undefined
      ) {
        const isExportedNs =
          directContainerStatement &&
          enclosingExported &&
          this.syntax.hasModifier(node, this.tsModule.SyntaxKind.ExportKeyword);
        const nextSegments = [...nsSegments, node.name.text];
        let body: ts.ModuleBody | undefined = node.body;
        while (body !== undefined && this.tsModule.isModuleDeclaration(body)) {
          nextSegments.push(body.name.text);
          body = body.body;
        }
        if (body !== undefined && this.tsModule.isModuleBlock(body)) {
          for (const innerStmt of body.statements) {
            visitNode(innerStmt, nextSegments, isExportedNs, true);
          }
        }
        return;
      }

      if (directContainerStatement && this.tsModule.isVariableStatement(node)) {
        const isExported = enclosingExported && this.syntax.hasModifier(node, this.tsModule.SyntaxKind.ExportKeyword);
        this.factoryExtractor.collectVariableFactories(
          node,
          sf,
          isExported,
          nsSegments,
          imports,
          localDeclarations,
          localExports,
          boundInterceptorFactories,
          boundQualifierFactories,
          boundScopeFactories,
          proxiedScopes,
          scopeParents,
          stereotypes,
          contractTokens,
          boundStartupFactories
        );
      } else if (this.tsModule.isInterfaceDeclaration(node)) {
        const ifaceName = directContainerStatement
          ? this.syntax.qualifyWithNamespace(nsSegments, node.name.text)
          : node.name.text;
        localDeclarations.add(ifaceName);
        if (
          directContainerStatement &&
          enclosingExported &&
          this.syntax.hasModifier(node, this.tsModule.SyntaxKind.ExportKeyword)
        ) {
          localExports.add(ifaceName);
        }
        typeOnlyDeclarations.add(ifaceName);
        const typeParameters = (node.typeParameters ?? []).map(tp => tp.name.text);
        const ifaceScope: LexicalScope = {
          nsSegments: directContainerStatement ? nsSegments : [],
          typeParams: new Set(typeParameters)
        };
        const parents: ParsedTypeExpr[] = [];
        for (const clause of node.heritageClauses ?? []) {
          for (const expr of clause.types) {
            const rawParent = this.syntax.exprToDottedIdent(expr.expression);
            if (rawParent !== undefined) {
              parents.push(
                this.typeParser.parseHeritageExpr(
                  rawParent,
                  expr.typeArguments,
                  sf,
                  imports,
                  ifaceScope,
                  localDeclarations
                )
              );
            }
          }
        }
        const isAssistedFactory = this.annotations.hasInterfaceAssistedFactory(node);
        const extractedMethods = Array.from(
          new Set(
            node.members
              .filter(
                (member): member is (ts.MethodSignature | ts.PropertySignature) & { readonly name: ts.Identifier } =>
                  (this.tsModule.isMethodSignature(member) ||
                    (this.tsModule.isPropertySignature(member) &&
                      member.type !== undefined &&
                      this.tsModule.isFunctionTypeNode(member.type))) &&
                  this.tsModule.isIdentifier(member.name)
              )
              .map(member => member.name.text)
          )
        );
        const start = node.name.getStart(sf);
        interfaces.set(ifaceName, {
          name: ifaceName,
          typeParameters,
          supertypes: parents,
          containerRoots: this.annotations.extractInterfaceContainerRoots(node),
          ...(extractedMethods.length > 0 ? { methodNames: extractedMethods } : {}),
          surfaceSummary: this.surfaceExtractor.extractInterfaceSurface(node),
          ...(isAssistedFactory
            ? {
                assistedFactory: true,
                assistedFactoryMethods: this.classExtractor.parseInterfaceFactoryMethods(
                  node,
                  sf,
                  imports,
                  ifaceScope,
                  localDeclarations
                )
              }
            : {}),
          nameSpan: { start, length: node.name.getEnd() - start }
        });
        if (parents.length > 0) {
          interfaceSupertypes.set(ifaceName, parents);
        }
        const ifaceNonbinding = this.syntax.extractTypeMembersNonbindingKeys(node.members);
        if (ifaceNonbinding.length > 0) {
          qualifierTypeNonbinding.set(ifaceName, ifaceNonbinding);
        }
        if (
          directContainerStatement &&
          (nsSegments.length === 0 || this.syntax.hasModifier(node, this.tsModule.SyntaxKind.ExportKeyword))
        ) {
          this.factoryExtractor.collectExternalsInterface(
            node,
            ifaceName,
            sf,
            imports,
            ifaceScope,
            localDeclarations,
            externals,
            externalsInterfaces
          );
        }
        return;
      } else if (this.tsModule.isTypeAliasDeclaration(node)) {
        const aliasName = directContainerStatement
          ? this.syntax.qualifyWithNamespace(nsSegments, node.name.text)
          : node.name.text;
        localDeclarations.add(aliasName);
        if (
          directContainerStatement &&
          enclosingExported &&
          this.syntax.hasModifier(node, this.tsModule.SyntaxKind.ExportKeyword)
        ) {
          localExports.add(aliasName);
        }
        typeOnlyDeclarations.add(aliasName);
        if (node.typeParameters !== undefined || !this.tsModule.isTypeLiteralNode(node.type)) {
          nonTrivialTypeAliases.add(aliasName);
        }
        if (this.tsModule.isTypeLiteralNode(node.type)) {
          const aliasNonbinding = this.syntax.extractTypeMembersNonbindingKeys(node.type.members);
          if (aliasNonbinding.length > 0) {
            qualifierTypeNonbinding.set(aliasName, aliasNonbinding);
          }
        }
        return;
      } else if (this.tsModule.isClassDeclaration(node) && node.name !== undefined) {
        const clsName = directContainerStatement
          ? this.syntax.qualifyWithNamespace(nsSegments, node.name.text)
          : node.name.text;
        localDeclarations.add(clsName);
        const exported =
          directContainerStatement &&
          enclosingExported &&
          this.syntax.hasModifier(node, this.tsModule.SyntaxKind.ExportKeyword);
        if (exported) {
          localExports.add(clsName);
        }
        classes.push(
          this.classExtractor.parseClassDeclaration(
            node,
            clsName,
            filePath,
            exported,
            sf,
            imports,
            directContainerStatement ? nsSegments : [],
            localDeclarations
          )
        );
      }
      this.tsModule.forEachChild(node, child => visitNode(child, nsSegments, false, false));
    };

    for (const stmt of sf.statements) {
      visitNode(stmt, [], true, true);
    }

    for (const [ifaceName, ifaceInfo] of interfaces.entries()) {
      const companion = contractTokens.get(ifaceName);
      const hasContractToken = companion?.exported === true && companion.qualifier === undefined;
      interfaces.set(ifaceName, {
        ...ifaceInfo,
        hasContractToken,
        hasValueDeclaration: valueDeclarations.has(ifaceName)
      });
    }

    const consumerInjections = this.collectConsumerInjections(sf, imports, localDeclarations);

    return {
      filePath,
      imports,
      localDeclarations,
      localExports,
      localExportAliases,
      typeOnlyDeclarations,
      nonTrivialTypeAliases,
      interfaces,
      interfaceSupertypes,
      reExports,
      classes,
      externals,
      externalsInterfaces,
      boundInterceptorFactories,
      boundQualifierFactories,
      ...(qualifierTypeNonbinding.size > 0 ? { qualifierTypeNonbinding } : {}),
      boundScopeFactories,
      proxiedScopes,
      scopeParents,
      stereotypes,
      contractTokens,
      ...(boundStartupFactories.size > 0 ? { boundStartupFactories } : {}),
      ...(consumerInjections.length > 0 ? { consumerInjections } : {})
    };
  }

  /**
   * Parses a standalone TypeScript type expression string (`'PaymentGateway'`, `'Repository<User>'`, `'string'`) into a {@link ParsedTypeExpr}.
   *
   * @param typeText - Raw TypeScript type annotation text.
   */
  public parseTypeExpressionText(typeText: string): ParsedTypeExpr {
    return this.typeParser.parseTypeExpressionText(typeText);
  }

  private collectConsumerInjections(
    sf: ts.SourceFile,
    imports: ReadonlyMap<string, ParsedImportBinding>,
    localDeclarations: ReadonlySet<string>
  ): readonly ParsedConsumerInjection[] {
    const directFns = new Map<string, ConsumerInjectionFnKind>();
    const namespaceModules = new Map<string, string>();
    for (const binding of imports.values()) {
      if (binding.typeOnly === true) {
        continue;
      }
      if (binding.importedName === '*') {
        if (binding.moduleSpecifier === '@angular/core' || binding.moduleSpecifier === '@sateen/plugin-angular') {
          namespaceModules.set(binding.localName, binding.moduleSpecifier);
        }
      } else if (binding.moduleSpecifier === '@angular/core' && binding.importedName === 'inject') {
        directFns.set(binding.localName, 'inject');
      } else if (
        binding.moduleSpecifier === '@sateen/plugin-angular' &&
        (binding.importedName === 'injectLazy' || binding.importedName === 'injectLazySignal')
      ) {
        directFns.set(binding.localName, binding.importedName);
      }
    }
    if (directFns.size === 0 && namespaceModules.size === 0) {
      return [];
    }

    const resolveFnKind = (callee: string): ConsumerInjectionFnKind | undefined => {
      const direct = directFns.get(callee);
      if (direct !== undefined) {
        return direct;
      }
      const dotIdx = callee.indexOf('.');
      if (dotIdx !== -1) {
        const nsMod = namespaceModules.get(callee.slice(0, dotIdx));
        const member = callee.slice(dotIdx + 1);
        if (nsMod === '@angular/core' && member === 'inject') {
          return 'inject';
        }
        if (nsMod === '@sateen/plugin-angular' && (member === 'injectLazy' || member === 'injectLazySignal')) {
          return member;
        }
      }
      return undefined;
    };

    const parseCallOptionsArg = (
      arg: ts.Expression | undefined
    ): { readonly optional: boolean; readonly qualifiers: readonly string[] } => {
      if (arg === undefined) {
        return { optional: false, qualifiers: [] };
      }
      if (this.tsModule.isStringLiteral(arg)) {
        return { optional: false, qualifiers: [arg.text] };
      }
      if (!this.tsModule.isObjectLiteralExpression(arg)) {
        return { optional: false, qualifiers: [] };
      }
      let optional = false;
      let qualifiers: readonly string[] = [];
      for (const prop of arg.properties) {
        if (this.tsModule.isPropertyAssignment(prop) && this.tsModule.isIdentifier(prop.name)) {
          if (prop.name.text === 'optional' && prop.initializer.kind === this.tsModule.SyntaxKind.TrueKeyword) {
            optional = true;
          } else if (prop.name.text === 'qualifier') {
            qualifiers = this.syntax.extractQualifierFilterExpression(prop.initializer) ?? [];
          }
        }
      }
      return { optional, qualifiers };
    };

    const collected: ParsedConsumerInjection[] = [];
    const emptyScope: LexicalScope = { nsSegments: [], typeParams: new Set() };

    const walk = (node: ts.Node, scope: LexicalScope): void => {
      let nextScope = scope;
      if (
        (this.tsModule.isClassDeclaration(node) ||
          this.tsModule.isFunctionDeclaration(node) ||
          this.tsModule.isMethodDeclaration(node)) &&
        node.typeParameters !== undefined
      ) {
        nextScope = {
          nsSegments: scope.nsSegments,
          typeParams: new Set([...scope.typeParams, ...node.typeParameters.map(tp => tp.name.text)])
        };
      }

      if (this.tsModule.isCallExpression(node)) {
        const callee = this.syntax.exprToDottedIdent(node.expression);
        const fnKind = callee !== undefined ? resolveFnKind(callee) : undefined;
        if (fnKind !== undefined) {
          const start = node.getStart(sf);
          const span = { start, length: node.getEnd() - start };
          const firstArg = node.arguments[0];

          if (firstArg !== undefined && this.tsModule.isExpressionWithTypeArguments(firstArg)) {
            const rawIdent = this.syntax.exprToDottedIdent(firstArg.expression);
            if (rawIdent !== undefined) {
              const target = this.typeParser.parseHeritageExpr(
                rawIdent,
                firstArg.typeArguments,
                sf,
                imports,
                nextScope,
                localDeclarations
              );
              const valueTokenIdent = this.syntax.qualifyLexicalName(rawIdent, nextScope, localDeclarations);
              const { optional, qualifiers } = parseCallOptionsArg(node.arguments[1]);
              collected.push({
                fnKind,
                target,
                valueTokenIdent,
                qualifier: formatQualifierSetKey(qualifiers),
                ...(qualifiers.length > 0 ? { qualifiers } : {}),
                ...(optional ? { optional: true } : {}),
                span
              });
            }
          } else if (
            firstArg !== undefined &&
            !this.tsModule.isObjectLiteralExpression(firstArg) &&
            !this.tsModule.isStringLiteral(firstArg)
          ) {
            const rawIdent = this.syntax.exprToDottedIdent(firstArg);
            if (rawIdent !== undefined) {
              const valueTokenIdent = this.syntax.qualifyLexicalName(rawIdent, nextScope, localDeclarations);
              const { optional, qualifiers } = parseCallOptionsArg(node.arguments[1]);
              collected.push({
                fnKind,
                target: { kind: 'ref', name: valueTokenIdent, typeArgs: [] },
                valueTokenIdent,
                qualifier: formatQualifierSetKey(qualifiers),
                ...(qualifiers.length > 0 ? { qualifiers } : {}),
                ...(optional ? { optional: true } : {}),
                span
              });
            }
          } else if (node.typeArguments?.[0] !== undefined) {
            const unwrapped = this.typeParser.unwrapTypeNode(
              node.typeArguments[0],
              sf,
              imports,
              nextScope,
              localDeclarations
            );
            const { optional, qualifiers: optQuals } = parseCallOptionsArg(firstArg);
            const mergedQuals = [...new Set([...(unwrapped.qualifiers ?? []), ...optQuals])].sort();
            const isOptional = optional || unwrapped.outerOptional;
            collected.push({
              fnKind,
              target: unwrapped.target,
              qualifier: formatQualifierSetKey(mergedQuals),
              ...(mergedQuals.length > 0 ? { qualifiers: mergedQuals } : {}),
              ...(isOptional ? { optional: true } : {}),
              ...(unwrapped.kind === 'asyncProvider' ? { isAsyncProvider: true } : {}),
              ...(unwrapped.isLazyProxy === true ? { isLazyProxy: true } : {}),
              span
            });
          }
        }
      }

      this.tsModule.forEachChild(node, child => walk(child, nextScope));
    };

    walk(sf, emptyScope);
    return collected;
  }

  private collectImportDeclaration(
    stmt: ts.ImportDeclaration,
    moduleSpecifier: string,
    imports: Map<string, ParsedImportBinding>
  ): void {
    const clause = stmt.importClause;
    if (clause === undefined) {
      return;
    }
    const stmtTypeOnly = clause.isTypeOnly;
    if (clause.name !== undefined) {
      imports.set(clause.name.text, {
        localName: clause.name.text,
        importedName: 'default',
        moduleSpecifier,
        ...(stmtTypeOnly ? { typeOnly: true } : {})
      });
    }
    const bindings = clause.namedBindings;
    if (bindings === undefined) {
      return;
    }
    if (this.tsModule.isNamespaceImport(bindings)) {
      imports.set(bindings.name.text, {
        localName: bindings.name.text,
        importedName: '*',
        moduleSpecifier,
        ...(stmtTypeOnly ? { typeOnly: true } : {})
      });
      return;
    }
    for (const element of bindings.elements) {
      const localName = element.name.text;
      const importedName = element.propertyName !== undefined ? element.propertyName.text : localName;
      const elemTypeOnly = stmtTypeOnly || element.isTypeOnly;
      imports.set(localName, {
        localName,
        importedName,
        moduleSpecifier,
        ...(elemTypeOnly ? { typeOnly: true } : {})
      });
    }
  }

  private collectExportDeclaration(
    stmt: ts.ExportDeclaration,
    localDeclarations: Set<string>,
    localExports: Set<string>,
    localExportAliases: Map<string, string>,
    reExports: ParsedReExport[]
  ): void {
    const specifier =
      stmt.moduleSpecifier !== undefined && this.tsModule.isStringLiteral(stmt.moduleSpecifier)
        ? stmt.moduleSpecifier.text
        : undefined;
    const stmtTypeOnly = stmt.isTypeOnly;

    if (stmt.exportClause === undefined && specifier !== undefined) {
      reExports.push({
        moduleSpecifier: specifier,
        kind: 'wildcard',
        ...(stmtTypeOnly ? { typeOnly: true } : {})
      });
      return;
    }

    if (
      stmt.exportClause !== undefined &&
      this.tsModule.isNamespaceExport(stmt.exportClause) &&
      specifier !== undefined
    ) {
      reExports.push({
        moduleSpecifier: specifier,
        kind: 'namespace',
        namespaceExportName: stmt.exportClause.name.text,
        ...(stmtTypeOnly ? { typeOnly: true } : {})
      });
      return;
    }

    if (stmt.exportClause !== undefined && this.tsModule.isNamedExports(stmt.exportClause)) {
      if (specifier === undefined) {
        for (const el of stmt.exportClause.elements) {
          localDeclarations.add(el.name.text);
          localExports.add(el.name.text);
          if (el.propertyName !== undefined) {
            localExportAliases.set(el.name.text, el.propertyName.text);
          }
        }
        return;
      }
      const mappings = stmt.exportClause.elements.map(el => ({
        exportedName: el.name.text,
        localOrImportedName: el.propertyName !== undefined ? el.propertyName.text : el.name.text,
        ...(stmtTypeOnly || el.isTypeOnly ? { typeOnly: true } : {})
      }));
      reExports.push({
        moduleSpecifier: specifier,
        kind: 'named',
        ...(stmtTypeOnly ? { typeOnly: true } : {}),
        mappings
      });
    }
  }
}
