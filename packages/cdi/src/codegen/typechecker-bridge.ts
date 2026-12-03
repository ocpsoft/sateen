/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type ts from 'typescript';
import {
  ANY_QUALIFIER,
  DEFAULT_QUALIFIER,
  formatQualifierRecord,
  formatQualifierSetKey
} from '../runtime/qualifier-utils';
import type { MapKeyValue, QualifierRecord } from '../types';
import { resolveJsTypeScriptApi } from './compiler/ts-runtime-loader';
import {
  type AstSourceSpan,
  isAnalyzableFileOrigin,
  type ModuleResolver,
  type ParsedClassInfo,
  type ParsedConstructorParam,
  type ParsedDependencyKind,
  type ParsedDisposerMethod,
  type ParsedExternalProperty,
  type ParsedImportBinding,
  type ParsedMapValueMode,
  type ParsedMemberInjection,
  type ParsedObserverMethod,
  type ParsedProducerMember,
  type ParsedSourceFile,
  type ParsedTypeExpr,
  type SymbolId,
  type TypeResolutionMode
} from './models';
import { resolveEffectiveTsConfigPath, type WorkspaceModuleResolver } from './module-resolver';
import { canonicalizeWorkspacePath } from './security-paths';

const BRIDGE_DIR = path.dirname(fileURLToPath(import.meta.url));
const SELF_CONTAINER_TYPE_CANDIDATES = [
  path.resolve(BRIDGE_DIR, 'index.d.ts'),
  path.resolve(BRIDGE_DIR, '../index.ts')
];

const SIMPLE_PRIMITIVE_NAMES = new Set([
  'string',
  'number',
  'boolean',
  'bigint',
  'symbol',
  'undefined',
  'void',
  'InjectionPoint'
]);

const TS_UTILITY_TYPE_NAMES = new Set([
  'ReturnType',
  'Awaited',
  'NonNullable',
  'Pick',
  'Omit',
  'Partial',
  'Required',
  'Readonly',
  'Extract',
  'Exclude',
  'InstanceType',
  'Parameters',
  'Record'
]);

const CDI_WRAPPER_NAMES = new Set([
  'Assisted',
  'Lazy',
  'Named',
  'Qualified',
  'Any',
  'Default',
  'Provider',
  'AsyncProvider',
  'Instance',
  'Delegate',
  'EventEmitter',
  'InjectionPoint',
  'Array',
  'ReadonlyArray',
  'Readonly',
  'Map',
  'ReadonlyMap'
]);

/**
 * Input options for {@link TypeCheckerFallbackResolver.resolveIfNeeded}.
 */
export type TypeCheckerFallbackOptions = {
  /**
   * Canonical workspace root directory.
   */
  readonly rootDir: string;

  /**
   * Optional `tsconfig.json` path relative to `rootDir`.
   */
  readonly tsconfigPath?: string;

  /**
   * Active type resolution policy (`'syntactic'`, `'hybrid'`, or `'typechecker'`).
   */
  readonly mode: TypeResolutionMode;

  /**
   * Optional subset of `<filePath>#<ClassName>` symbols to inspect and enrich (used by `TestDeployment` micro-deployments).
   */
  readonly relevantClassIds?: ReadonlySet<SymbolId>;

  /**
   * Optional in-memory source text overlays keyed by canonical file path (used by editor/language-service integrations).
   */
  readonly fileOverlays?: ReadonlyMap<string, string>;

  /**
   * Optional active `ts.Program` to reuse directly without constructing a duplicate `CompilerHost` or `Program`.
   */
  readonly existingProgram?: ts.Program;
};

/**
 * Result returned by {@link TypeCheckerFallbackResolver.resolveIfNeeded}.
 */
export type TypeCheckerFallbackResult = {
  /**
   * Enriched (or untouched fast-path) parsed source files.
   */
  readonly files: readonly ParsedSourceFile[];

  /**
   * Whether a `ts.Program` + `ts.TypeChecker` pass was executed.
   */
  readonly typeCheckerUsed: boolean;
};

type UnwrappedSemanticDep = {
  readonly kind: ParsedDependencyKind;
  readonly target: ParsedTypeExpr;
  readonly qualifier?: string;
  readonly qualifiers?: readonly string[];
  readonly qualifierAttributes?: QualifierRecord;
  readonly outerOptional: boolean;
  readonly innerOptional: boolean;
  readonly assisted?: boolean;
  readonly isLazyProxy?: boolean;
  readonly mapKeyType?: ParsedTypeExpr;
  readonly mapValueMode?: ParsedMapValueMode;
};

function renderTypeExprText(expr: ParsedTypeExpr): string {
  if (expr.kind === 'ref') {
    return expr.typeArgs.length === 0 ? expr.name : `${expr.name}<${expr.typeArgs.map(renderTypeExprText).join(', ')}>`;
  }
  if (expr.kind === 'array') {
    const inner = renderTypeExprText(expr.elementType);
    return `${expr.readonly ? 'readonly ' : ''}${inner}[]`;
  }
  if (expr.kind === 'tuple') {
    return `${expr.readonly ? 'readonly ' : ''}[${expr.elements.map(renderTypeExprText).join(', ')}]`;
  }
  if (expr.kind === 'union') {
    return expr.types.map(renderTypeExprText).join(' | ');
  }
  if (expr.kind === 'literal') {
    return expr.literalText;
  }
  return expr.name;
}

/**
 * Hybrid semantic type-resolution bridge that keeps single-file AST parsing on the primary path
 * and lazily queries a cached `ts.Program` + `ts.TypeChecker` when complex TypeScript types or omitted `@Produces()` annotations are encountered.
 */
export class TypeCheckerFallbackResolver {
  private lastProgram: ts.Program | undefined;

  /**
   * Creates a hybrid semantic type-resolution bridge.
   *
   * @param explicitTsModule - Optional TypeScript compiler API object (lazily resolved via {@link resolveJsTypeScriptApi} on first semantic pass when omitted).
   */
  public constructor(private readonly explicitTsModule?: typeof ts) {}

  private get tsModule(): typeof ts {
    return resolveJsTypeScriptApi(this.explicitTsModule);
  }

  private resolveSubstNode(node: ts.TypeNode, subst: ReadonlyMap<string, ts.TypeNode>): ts.TypeNode {
    if (
      this.tsModule.isTypeReferenceNode(node) &&
      node.typeArguments === undefined &&
      this.tsModule.isIdentifier(node.typeName)
    ) {
      return subst.get(node.typeName.text) ?? node;
    }
    return node;
  }

  private isInvalidProducedType(type: ts.Type): boolean {
    const flags = this.tsModule.TypeFlags;
    return (type.flags & (flags.Void | flags.Undefined | flags.Any | flags.Never)) !== 0;
  }

  private getQualifiedDeclarationName(decl: ts.Declaration, fallbackName: string): string {
    const segments: string[] = [fallbackName];
    let current: ts.Node | undefined = decl.parent;
    while (current !== undefined && !this.tsModule.isSourceFile(current)) {
      if (this.tsModule.isModuleDeclaration(current) && this.tsModule.isIdentifier(current.name)) {
        segments.unshift(current.name.text);
      }
      current = current.parent;
    }
    return segments.join('.');
  }

  /**
   * Evaluates whether semantic resolution is required under `options.mode` and, when triggered, enriches affected {@link ParsedSourceFile} records.
   *
   * @param parsedFiles - Syntactically parsed workspace files.
   * @param resolver - Active workspace module symbol resolver.
   * @param options - Resolution mode, workspace root, optional `tsconfig`, class filter, in-memory overlays, and optional `existingProgram`.
   */
  public resolveIfNeeded(
    parsedFiles: readonly ParsedSourceFile[],
    resolver: WorkspaceModuleResolver,
    options: TypeCheckerFallbackOptions
  ): TypeCheckerFallbackResult {
    if (options.mode === 'syntactic') {
      return { files: parsedFiles, typeCheckerUsed: false };
    }

    const analyzableFiles = parsedFiles.filter(file => isAnalyzableFileOrigin(file.filePath));
    if (options.mode === 'hybrid' && !this.hasHybridTrigger(analyzableFiles, resolver, options.relevantClassIds)) {
      return { files: parsedFiles, typeCheckerUsed: false };
    }

    const program =
      options.existingProgram ??
      this.createOrReuseProgram(this.selectProgramRootFiles(analyzableFiles, options.relevantClassIds), options);
    const checker = program.getTypeChecker();

    const updatedByPath = new Map<string, ParsedSourceFile>();
    for (const file of analyzableFiles) {
      if (
        options.relevantClassIds !== undefined &&
        !file.classes.some(cls => options.relevantClassIds?.has(`${file.filePath}#${cls.name}`) === true) &&
        file.externals.length === 0
      ) {
        continue;
      }
      const sf = program.getSourceFile(file.filePath);
      if (sf === undefined) {
        continue;
      }
      const enriched = this.enrichParsedFile(file, sf, program, checker, resolver, options);
      if (enriched !== file) {
        updatedByPath.set(file.filePath, enriched);
        resolver.registerParsedFile(enriched);
      }
    }

    if (updatedByPath.size === 0) {
      return { files: parsedFiles, typeCheckerUsed: true };
    }

    return {
      files: parsedFiles.map(file => updatedByPath.get(file.filePath) ?? file),
      typeCheckerUsed: true
    };
  }

  /**
   * Returns an active `ts.Program` covering analyzable workspace files (reusing the cached program when available)
   * for on-demand semantic inspection such as {@link AsyncContractInspector}.
   *
   * @param parsedFiles - Workspace parsed source files.
   * @param options - Workspace root, optional `tsconfig`, overlays, or pre-existing `Program`.
   */
  public getOrCreateProgram(
    parsedFiles: readonly ParsedSourceFile[],
    options: Omit<TypeCheckerFallbackOptions, 'mode'>
  ): ts.Program | undefined {
    if (options.existingProgram !== undefined) {
      return options.existingProgram;
    }
    const analyzableFiles = parsedFiles.filter(file => isAnalyzableFileOrigin(file.filePath));
    const roots = this.selectProgramRootFiles(analyzableFiles, options.relevantClassIds);
    if (roots.length === 0) {
      return undefined;
    }
    return this.createOrReuseProgram(roots, { ...options, mode: 'typechecker' });
  }

  private hasHybridTrigger(
    files: readonly ParsedSourceFile[],
    resolver: ModuleResolver,
    relevantClassIds?: ReadonlySet<SymbolId>
  ): boolean {
    const checkAliases = files.some(f => f.nonTrivialTypeAliases.size > 0);
    for (const file of files) {
      for (const cls of file.classes) {
        if (relevantClassIds !== undefined && !relevantClassIds.has(`${file.filePath}#${cls.name}`)) {
          continue;
        }
        if (this.classNeedsTypeChecker(cls, resolver, checkAliases)) {
          return true;
        }
      }
      if (
        relevantClassIds === undefined &&
        file.externals.some(ext => this.exprNeedsTypeChecker(ext.target, file.filePath, resolver, checkAliases))
      ) {
        return true;
      }
    }
    return false;
  }

  private classNeedsTypeChecker(cls: ParsedClassInfo, resolver: ModuleResolver, checkAliases: boolean): boolean {
    const fp = cls.filePath;
    const paramNeedsChecker = (param: ParsedConstructorParam): boolean =>
      param.hasUnresolvedQualifierAlias === true ||
      this.exprNeedsTypeChecker(param.target, fp, resolver, checkAliases) ||
      (param.mapKeyType !== undefined && this.exprNeedsTypeChecker(param.mapKeyType, fp, resolver, checkAliases));

    if (
      cls.producers.some(
        prod =>
          prod.hasOmittedType === true ||
          (prod.producedType !== undefined &&
            this.exprNeedsTypeChecker(prod.producedType, fp, resolver, checkAliases)) ||
          prod.params.some(paramNeedsChecker)
      )
    ) {
      return true;
    }
    if (cls.constructorParams.some(paramNeedsChecker)) {
      return true;
    }
    if (cls.initializerMethods.some(im => im.params.some(paramNeedsChecker))) {
      return true;
    }
    if (
      cls.memberInjections.some(
        member =>
          member.hasUnresolvedQualifierAlias === true ||
          this.exprNeedsTypeChecker(member.target, fp, resolver, checkAliases) ||
          (member.mapKeyType !== undefined && this.exprNeedsTypeChecker(member.mapKeyType, fp, resolver, checkAliases))
      )
    ) {
      return true;
    }
    if (
      cls.disposers.some(
        disp =>
          disp.hasUnresolvedQualifierAlias === true ||
          (disp.disposedType !== undefined &&
            this.exprNeedsTypeChecker(disp.disposedType, fp, resolver, checkAliases)) ||
          disp.extraParams.some(paramNeedsChecker)
      )
    ) {
      return true;
    }
    return cls.observerMethods.some(
      obs =>
        obs.hasUnresolvedQualifierAlias === true ||
        this.exprNeedsTypeChecker(obs.eventType, fp, resolver, checkAliases) ||
        obs.extraParams.some(paramNeedsChecker)
    );
  }

  private exprNeedsTypeChecker(
    expr: ParsedTypeExpr,
    fromFilePath: string,
    resolver: ModuleResolver,
    checkAliases = true
  ): boolean {
    if (expr.kind === 'primitive') {
      return !SIMPLE_PRIMITIVE_NAMES.has(expr.name);
    }
    if (expr.kind === 'ref') {
      if (TS_UTILITY_TYPE_NAMES.has(expr.name)) {
        return true;
      }
      if (checkAliases) {
        const symId = resolver.resolveSymbol(fromFilePath, expr.name);
        const hashIdx = symId.indexOf('#');
        const filePart = symId.slice(0, hashIdx);
        const symPart = symId.slice(hashIdx + 1);
        if (isAnalyzableFileOrigin(filePart)) {
          const targetFile = resolver.getParsedFile(filePart);
          if (targetFile?.nonTrivialTypeAliases.has(symPart) === true) {
            return true;
          }
        }
      }
      return expr.typeArgs.some(arg => this.exprNeedsTypeChecker(arg, fromFilePath, resolver, checkAliases));
    }
    if (expr.kind === 'array') {
      return this.exprNeedsTypeChecker(expr.elementType, fromFilePath, resolver, checkAliases);
    }
    if (expr.kind === 'tuple') {
      return expr.elements.some(el => this.exprNeedsTypeChecker(el, fromFilePath, resolver, checkAliases));
    }
    if (expr.kind === 'union') {
      return expr.types.some(part => this.exprNeedsTypeChecker(part, fromFilePath, resolver, checkAliases));
    }
    return false;
  }

  private selectProgramRootFiles(
    analyzableFiles: readonly ParsedSourceFile[],
    relevantClassIds?: ReadonlySet<SymbolId>
  ): readonly string[] {
    if (relevantClassIds === undefined) {
      return analyzableFiles.map(f => f.filePath);
    }
    const roots = new Set<string>();
    for (const id of relevantClassIds) {
      const filePart = id.slice(0, id.indexOf('#'));
      if (isAnalyzableFileOrigin(filePart)) {
        roots.add(filePart);
      }
    }
    return [...roots];
  }

  private createOrReuseProgram(rootFileNames: readonly string[], options: TypeCheckerFallbackOptions): ts.Program {
    const compilerOptions = this.loadCompilerOptions(options.rootDir, options.tsconfigPath);
    const defaultHost = this.tsModule.createCompilerHost(compilerOptions, true);
    const overlays = options.fileOverlays;

    if (overlays !== undefined && overlays.size > 0) {
      const overlayDirs = new Set<string>();
      for (const overlayFile of overlays.keys()) {
        let dir = path.dirname(overlayFile);
        while (!overlayDirs.has(dir)) {
          overlayDirs.add(dir);
          const parent = path.dirname(dir);
          if (parent === dir) {
            break;
          }
          dir = parent;
        }
      }

      const origGetSourceFile = defaultHost.getSourceFile.bind(defaultHost);
      const origFileExists = defaultHost.fileExists.bind(defaultHost);
      const origReadFile = defaultHost.readFile.bind(defaultHost);

      defaultHost.directoryExists = (dirName: string): boolean =>
        overlayDirs.has(path.resolve(dirName)) || this.tsModule.sys.directoryExists(dirName);
      defaultHost.fileExists = (fileName: string): boolean =>
        overlays.has(path.resolve(fileName)) || origFileExists(fileName);
      defaultHost.readFile = (fileName: string): string | undefined =>
        overlays.get(path.resolve(fileName)) ?? origReadFile(fileName);
      defaultHost.getSourceFile = (
        fileName: string,
        languageVersionOrOptions: ts.ScriptTarget | ts.CreateSourceFileOptions
      ): ts.SourceFile | undefined => {
        const overlayContent = overlays.get(path.resolve(fileName));
        if (overlayContent !== undefined) {
          return this.tsModule.createSourceFile(fileName, overlayContent, languageVersionOrOptions, true);
        }
        return origGetSourceFile(fileName, languageVersionOrOptions);
      };
    }

    const program = this.tsModule.createProgram({
      rootNames: rootFileNames,
      options: compilerOptions,
      host: defaultHost,
      oldProgram: this.lastProgram
    });
    this.lastProgram = program;
    return program;
  }

  private loadCompilerOptions(rootDir: string, tsconfigPath?: string): ts.CompilerOptions {
    const cfgCandidate =
      tsconfigPath !== undefined ? path.resolve(rootDir, tsconfigPath) : path.join(rootDir, 'tsconfig.json');
    let parsedOptions: ts.CompilerOptions = {};
    if (fs.existsSync(cfgCandidate)) {
      const effectiveConfigPath = resolveEffectiveTsConfigPath(cfgCandidate);
      const readResult = this.tsModule.readConfigFile(effectiveConfigPath, filePath =>
        fs.readFileSync(filePath, 'utf8')
      );
      const parsed = this.tsModule.parseJsonConfigFileContent(
        readResult.config,
        this.tsModule.sys,
        path.dirname(effectiveConfigPath)
      );
      parsedOptions = parsed.options;
    }

    const effectiveBaseUrl = parsedOptions.baseUrl ?? rootDir;
    const relCandidates = SELF_CONTAINER_TYPE_CANDIDATES.map(candidate => path.relative(effectiveBaseUrl, candidate));
    const existingContainerPaths = parsedOptions.paths?.['@sateen/cdi'] ?? [];

    return {
      target: this.tsModule.ScriptTarget.ES2022,
      module: this.tsModule.ModuleKind.ESNext,
      moduleResolution: this.tsModule.ModuleResolutionKind.Bundler,
      strict: true,
      ...parsedOptions,
      noEmit: true,
      skipLibCheck: true,
      baseUrl: effectiveBaseUrl,
      paths: {
        ...parsedOptions.paths,
        '@sateen/cdi': [...existingContainerPaths, ...relCandidates]
      }
    };
  }

  private enrichParsedFile(
    file: ParsedSourceFile,
    sf: ts.SourceFile,
    program: ts.Program,
    checker: ts.TypeChecker,
    resolver: WorkspaceModuleResolver,
    options: TypeCheckerFallbackOptions
  ): ParsedSourceFile {
    const classDecls = new Map<number, ts.ClassDeclaration>();
    const externalsPropNodes = new Map<string, ts.PropertySignature>();
    const extIfaceSet = new Set(file.externalsInterfaces);

    const collectAstNodes = (node: ts.Node, nsPrefix: readonly string[], directContainer: boolean): void => {
      if (this.tsModule.isModuleDeclaration(node) && this.tsModule.isIdentifier(node.name) && node.body !== undefined) {
        const nextNs = [...nsPrefix, node.name.text];
        let body: ts.ModuleBody | undefined = node.body;
        while (body !== undefined && this.tsModule.isModuleDeclaration(body)) {
          nextNs.push(body.name.text);
          body = body.body;
        }
        if (body !== undefined && this.tsModule.isModuleBlock(body)) {
          for (const stmt of body.statements) {
            collectAstNodes(stmt, nextNs, true);
          }
        }
        return;
      }
      if (this.tsModule.isClassDeclaration(node) && node.name !== undefined) {
        classDecls.set(node.name.getStart(sf), node);
      } else if (this.tsModule.isInterfaceDeclaration(node)) {
        const qualified =
          directContainer && nsPrefix.length > 0 ? `${nsPrefix.join('.')}.${node.name.text}` : node.name.text;
        if (extIfaceSet.has(qualified)) {
          for (const member of node.members) {
            if (this.tsModule.isPropertySignature(member) && this.tsModule.isIdentifier(member.name)) {
              externalsPropNodes.set(member.name.text, member);
            }
          }
        }
        return;
      }
      this.tsModule.forEachChild(node, child => collectAstNodes(child, nsPrefix, false));
    };

    for (const stmt of sf.statements) {
      collectAstNodes(stmt, [], true);
    }

    const syntheticImports = new Map<string, ParsedImportBinding>(file.imports);
    let mutated = false;

    const nextClasses = file.classes.map(cls => {
      if (options.relevantClassIds !== undefined && !options.relevantClassIds.has(`${file.filePath}#${cls.name}`)) {
        return cls;
      }
      const classNode = classDecls.get((cls.nameSpan as AstSourceSpan).start) as ts.ClassDeclaration;
      const enrichedCls = this.enrichClass(
        cls,
        classNode,
        program,
        checker,
        file,
        resolver,
        options.mode,
        syntheticImports
      );
      if (enrichedCls !== cls) {
        mutated = true;
      }
      return enrichedCls;
    });

    const nextExternals: ParsedExternalProperty[] =
      options.relevantClassIds !== undefined
        ? [...file.externals]
        : file.externals.map(ext => {
            const propSig = externalsPropNodes.get(ext.propertyName);
            if (
              propSig?.type === undefined ||
              (options.mode === 'hybrid' && !this.exprNeedsTypeChecker(ext.target, file.filePath, resolver))
            ) {
              return ext;
            }
            const resolved = this.unwrapTypeNodeWithChecker(
              propSig.type,
              program,
              checker,
              file,
              resolver,
              syntheticImports
            );
            mutated = true;
            const mergedExtQuals = [...new Set([...(ext.qualifiers ?? []), ...(resolved.qualifiers ?? [])])].sort();
            return {
              ...ext,
              target: resolved.target,
              qualifier: formatQualifierSetKey(mergedExtQuals) ?? ext.qualifier,
              ...(mergedExtQuals.length > 0 ? { qualifiers: mergedExtQuals } : {}),
              rawTypeText: renderTypeExprText(resolved.target)
            };
          });

    if (!mutated && syntheticImports.size === file.imports.size) {
      return file;
    }

    return {
      ...file,
      imports: syntheticImports,
      classes: nextClasses,
      externals: nextExternals
    };
  }

  private enrichClass(
    cls: ParsedClassInfo,
    classNode: ts.ClassDeclaration,
    program: ts.Program,
    checker: ts.TypeChecker,
    file: ParsedSourceFile,
    resolver: WorkspaceModuleResolver,
    mode: TypeResolutionMode,
    syntheticImports: Map<string, ParsedImportBinding>
  ): ParsedClassInfo {
    const shouldResolveExpr = (expr: ParsedTypeExpr): boolean =>
      mode === 'typechecker' || this.exprNeedsTypeChecker(expr, file.filePath, resolver);

    let clsMutated = false;

    const resolveParamList = (
      parsedParams: readonly ParsedConstructorParam[],
      astParams: readonly ts.ParameterDeclaration[]
    ): readonly ParsedConstructorParam[] => {
      const typedAstParams = astParams.filter(p => p.type !== undefined);
      return parsedParams.map((param, idx) => {
        const astParam = typedAstParams[idx];
        const needsResolve =
          param.hasUnresolvedQualifierAlias === true ||
          shouldResolveExpr(param.target) ||
          (param.mapKeyType !== undefined && shouldResolveExpr(param.mapKeyType));
        if (astParam?.type === undefined || !needsResolve) {
          return param;
        }
        const resolved = this.unwrapTypeNodeWithChecker(
          astParam.type,
          program,
          checker,
          file,
          resolver,
          syntheticImports
        );
        clsMutated = true;
        const mergedQuals = [...new Set([...(param.qualifiers ?? []), ...(resolved.qualifiers ?? [])])].sort();
        const mergedAttrs =
          param.qualifierAttributes !== undefined || resolved.qualifierAttributes !== undefined
            ? { ...param.qualifierAttributes, ...resolved.qualifierAttributes }
            : undefined;
        return {
          ...param,
          kind: resolved.kind,
          target: resolved.target,
          qualifier: formatQualifierSetKey(mergedQuals) ?? param.qualifier,
          ...(mergedQuals.length > 0 ? { qualifiers: mergedQuals } : {}),
          ...(mergedAttrs !== undefined ? { qualifierAttributes: mergedAttrs } : {}),
          optional: param.optional || resolved.outerOptional,
          innerOptional: param.innerOptional || resolved.innerOptional,
          ...(resolved.assisted === true || param.assisted === true ? { assisted: true } : {}),
          ...(resolved.isLazyProxy === true || param.isLazyProxy === true ? { isLazyProxy: true } : {}),
          ...(resolved.mapKeyType !== undefined ? { mapKeyType: resolved.mapKeyType } : {}),
          ...(resolved.mapValueMode !== undefined ? { mapValueMode: resolved.mapValueMode } : {}),
          hasUnresolvedQualifierAlias: false
        };
      });
    };

    let implCtor: ts.ConstructorDeclaration | undefined;
    const propByName = new Map<string, ts.PropertyDeclaration>();
    const getterByName = new Map<string, ts.GetAccessorDeclaration>();
    const methodByName = new Map<string, ts.MethodDeclaration>();

    for (const member of classNode.members) {
      if (this.tsModule.isConstructorDeclaration(member)) {
        implCtor = member;
      } else if (this.tsModule.isPropertyDeclaration(member) && this.tsModule.isIdentifier(member.name)) {
        propByName.set(member.name.text, member);
      } else if (this.tsModule.isGetAccessorDeclaration(member) && this.tsModule.isIdentifier(member.name)) {
        getterByName.set(member.name.text, member);
      } else if (
        this.tsModule.isMethodDeclaration(member) &&
        member.body !== undefined &&
        this.tsModule.isIdentifier(member.name)
      ) {
        methodByName.set(member.name.text, member);
      }
    }

    const nextCtorParams =
      implCtor !== undefined ? resolveParamList(cls.constructorParams, implCtor.parameters) : cls.constructorParams;

    const nextMembers: readonly ParsedMemberInjection[] = cls.memberInjections.map(memberInj => {
      const needsResolve =
        memberInj.hasUnresolvedQualifierAlias === true ||
        shouldResolveExpr(memberInj.target) ||
        (memberInj.mapKeyType !== undefined && shouldResolveExpr(memberInj.mapKeyType));
      if (!needsResolve) {
        return memberInj;
      }
      const propDecl = propByName.get(memberInj.memberName) as ts.PropertyDeclaration;
      const initCall =
        propDecl.initializer !== undefined && this.tsModule.isCallExpression(propDecl.initializer)
          ? propDecl.initializer
          : undefined;
      const typeNode = (propDecl.type ?? initCall?.typeArguments?.[0]) as ts.TypeNode;
      const resolved = this.unwrapTypeNodeWithChecker(typeNode, program, checker, file, resolver, syntheticImports);
      clsMutated = true;
      const mergedQuals = [...new Set([...(memberInj.qualifiers ?? []), ...(resolved.qualifiers ?? [])])].sort();
      const mergedAttrs =
        memberInj.qualifierAttributes !== undefined || resolved.qualifierAttributes !== undefined
          ? { ...memberInj.qualifierAttributes, ...resolved.qualifierAttributes }
          : undefined;
      return {
        ...memberInj,
        kind: resolved.kind,
        target: resolved.target,
        qualifier: formatQualifierSetKey(mergedQuals) ?? memberInj.qualifier,
        ...(mergedQuals.length > 0 ? { qualifiers: mergedQuals } : {}),
        ...(mergedAttrs !== undefined ? { qualifierAttributes: mergedAttrs } : {}),
        optional: memberInj.optional || resolved.outerOptional,
        innerOptional: memberInj.innerOptional || resolved.innerOptional,
        ...(resolved.isLazyProxy === true || memberInj.isLazyProxy === true ? { isLazyProxy: true } : {}),
        ...(resolved.mapKeyType !== undefined ? { mapKeyType: resolved.mapKeyType } : {}),
        ...(resolved.mapValueMode !== undefined ? { mapValueMode: resolved.mapValueMode } : {}),
        hasUnresolvedQualifierAlias: false
      };
    });

    const nextProducers: readonly ParsedProducerMember[] = cls.producers.map(prod => {
      const methodDecl = prod.memberKind === 'method' ? methodByName.get(prod.memberName) : undefined;
      const getterDecl = prod.memberKind === 'getter' ? getterByName.get(prod.memberName) : undefined;
      const propDecl = prod.memberKind === 'field' ? propByName.get(prod.memberName) : undefined;
      const anchorDecl = (methodDecl ?? getterDecl ?? propDecl) as
        | ts.MethodDeclaration
        | ts.GetAccessorDeclaration
        | ts.PropertyDeclaration;

      const resolvedParams =
        methodDecl !== undefined ? resolveParamList(prod.params, methodDecl.parameters) : prod.params;

      let nextProducedType = prod.producedType;
      if (prod.hasOmittedType === true) {
        let inferredTsType: ts.Type;
        if (methodDecl !== undefined) {
          const sig = checker.getSignatureFromDeclaration(methodDecl) as ts.Signature;
          const rawRet = checker.getReturnTypeOfSignature(sig);
          inferredTsType = prod.isAsync ? (checker.getAwaitedType(rawRet) as ts.Type) : rawRet;
        } else {
          inferredTsType = checker.getTypeAtLocation(anchorDecl);
        }
        const widened = checker.getBaseTypeOfLiteralType(inferredTsType);
        if (!this.isInvalidProducedType(widened)) {
          nextProducedType = this.tsTypeToParsedExpr(
            widened,
            anchorDecl,
            program,
            checker,
            file,
            resolver,
            syntheticImports
          );
          clsMutated = true;
        }
      } else if (
        anchorDecl.type !== undefined &&
        prod.producedType !== undefined &&
        shouldResolveExpr(prod.producedType)
      ) {
        const targetNode =
          prod.isAsync &&
          this.tsModule.isTypeReferenceNode(anchorDecl.type) &&
          anchorDecl.type.typeArguments?.[0] !== undefined
            ? anchorDecl.type.typeArguments[0]
            : anchorDecl.type;
        const resolvedTsType = checker.getTypeFromTypeNode(targetNode);
        if (!this.isInvalidProducedType(resolvedTsType)) {
          nextProducedType = this.tsTypeToParsedExpr(
            resolvedTsType,
            targetNode,
            program,
            checker,
            file,
            resolver,
            syntheticImports
          );
          clsMutated = true;
        }
      }

      return {
        ...prod,
        producedType: nextProducedType,
        params: resolvedParams
      };
    });

    const nextDisposers: readonly ParsedDisposerMethod[] = cls.disposers.map(disp => {
      const methodDecl = methodByName.get(disp.methodName) as ts.MethodDeclaration;
      const nextExtra = resolveParamList(disp.extraParams, methodDecl.parameters.slice(1));
      const firstParam = methodDecl.parameters[0];
      if (
        firstParam.type === undefined ||
        disp.disposedType === undefined ||
        !(disp.hasUnresolvedQualifierAlias === true || shouldResolveExpr(disp.disposedType))
      ) {
        return { ...disp, extraParams: nextExtra };
      }
      const unwrapped = this.unwrapTypeNodeWithChecker(
        firstParam.type,
        program,
        checker,
        file,
        resolver,
        syntheticImports
      );
      clsMutated = true;
      const mergedDispQuals = [...new Set([...(disp.qualifiers ?? []), ...(unwrapped.qualifiers ?? [])])].sort();
      return {
        ...disp,
        disposedType: unwrapped.target,
        qualifier: formatQualifierSetKey(mergedDispQuals) ?? disp.qualifier,
        ...(mergedDispQuals.length > 0 ? { qualifiers: mergedDispQuals } : {}),
        hasUnresolvedQualifierAlias: false,
        extraParams: nextExtra
      };
    });

    const nextObservers: readonly ParsedObserverMethod[] = cls.observerMethods.map(obs => {
      const methodDecl = methodByName.get(obs.methodName) as ts.MethodDeclaration;
      const nextExtra = resolveParamList(obs.extraParams, methodDecl.parameters.slice(1));
      const firstParam = methodDecl.parameters[0] as ts.ParameterDeclaration & { readonly type: ts.TypeNode };
      if (!(obs.hasUnresolvedQualifierAlias === true || shouldResolveExpr(obs.eventType))) {
        return { ...obs, extraParams: nextExtra };
      }
      const unwrapped = this.unwrapTypeNodeWithChecker(
        firstParam.type,
        program,
        checker,
        file,
        resolver,
        syntheticImports
      );
      clsMutated = true;
      const mergedObsQuals = [...new Set([...(obs.qualifiers ?? []), ...(unwrapped.qualifiers ?? [])])].sort();
      return {
        ...obs,
        eventType: unwrapped.target,
        qualifier: formatQualifierSetKey(mergedObsQuals) ?? obs.qualifier,
        ...(mergedObsQuals.length > 0 ? { qualifiers: mergedObsQuals } : {}),
        hasUnresolvedQualifierAlias: false,
        extraParams: nextExtra
      };
    });

    const nextInitializerMethods = cls.initializerMethods.map(im => {
      const methodDecl = methodByName.get(im.methodName) as ts.MethodDeclaration;
      return {
        ...im,
        params: resolveParamList(im.params, methodDecl.parameters)
      };
    });

    if (!clsMutated) {
      return cls;
    }

    return {
      ...cls,
      constructorParams: nextCtorParams,
      memberInjections: nextMembers,
      initializerMethods: nextInitializerMethods,
      producers: nextProducers,
      disposers: nextDisposers,
      observerMethods: nextObservers
    };
  }

  private unwrapTypeNodeWithChecker(
    initialTypeNode: ts.TypeNode,
    program: ts.Program,
    checker: ts.TypeChecker,
    file: ParsedSourceFile,
    resolver: WorkspaceModuleResolver,
    syntheticImports: Map<string, ParsedImportBinding>
  ): UnwrappedSemanticDep {
    const state: {
      kind: ParsedDependencyKind;
      qualifiers: string[];
      qualifierAttributes: Record<string, MapKeyValue>;
      hasAttributes: boolean;
      outerOptional: boolean;
      innerOptional: boolean;
      assisted: boolean;
      isLazyProxy: boolean;
      mapKeyType?: ParsedTypeExpr;
      mapValueMode?: ParsedMapValueMode;
      effectiveTargetNode: ts.TypeNode;
    } = {
      kind: 'single',
      qualifiers: [],
      qualifierAttributes: {},
      hasAttributes: false,
      outerOptional: false,
      innerOptional: false,
      assisted: false,
      isLazyProxy: false,
      effectiveTargetNode: initialTypeNode
    };

    const extractSpecFromNode = (specNode: ts.TypeNode, subst: ReadonlyMap<string, ts.TypeNode>): void => {
      const resolvedNode = this.resolveSubstNode(specNode, subst);
      if (this.tsModule.isParenthesizedTypeNode(resolvedNode)) {
        extractSpecFromNode(resolvedNode.type, subst);
        return;
      }
      if (
        this.tsModule.isTypeOperatorNode(resolvedNode) &&
        resolvedNode.operator === this.tsModule.SyntaxKind.ReadonlyKeyword
      ) {
        extractSpecFromNode(resolvedNode.type, subst);
        return;
      }
      if (this.tsModule.isTupleTypeNode(resolvedNode)) {
        for (const el of resolvedNode.elements) {
          extractSpecFromNode(el, subst);
        }
        return;
      }
      if (this.tsModule.isIntersectionTypeNode(resolvedNode)) {
        for (const branch of resolvedNode.types) {
          extractSpecFromNode(branch, subst);
        }
        return;
      }
      const specType = checker.getTypeFromTypeNode(resolvedNode);
      this.extractQualifiersFromCheckerType(specType, resolvedNode, checker, state);
    };

    const tryPeelQualifierRef = (
      node: ts.TypeReferenceNode,
      info: { readonly wrapperName?: string },
      subst: ReadonlyMap<string, ts.TypeNode>
    ): ts.TypeNode | undefined => {
      if (info.wrapperName === 'Named' && node.typeArguments?.length === 2) {
        const qualNode = this.resolveSubstNode(node.typeArguments[1], subst);
        const qualType = checker.getTypeFromTypeNode(qualNode);
        if (qualType.isStringLiteral()) {
          state.qualifiers.push(qualType.value);
          return node.typeArguments[0];
        }
      } else if (info.wrapperName === 'Qualified' && node.typeArguments?.length === 2) {
        extractSpecFromNode(node.typeArguments[1], subst);
        return node.typeArguments[0];
      } else if ((info.wrapperName === 'Any' || info.wrapperName === 'Default') && node.typeArguments?.length === 1) {
        state.qualifiers.push(info.wrapperName === 'Any' ? ANY_QUALIFIER : DEFAULT_QUALIFIER);
        return node.typeArguments[0];
      } else if (info.wrapperName === 'Lazy' && node.typeArguments?.length === 1) {
        state.isLazyProxy = true;
        return node.typeArguments[0];
      }
      return undefined;
    };

    const peelNamedOnly = (node: ts.TypeNode, subst: ReadonlyMap<string, ts.TypeNode>): void => {
      if (this.tsModule.isTypeReferenceNode(node)) {
        const info = this.classifyTypeReference(node, program, checker);
        const innerTarget = tryPeelQualifierRef(node, info, subst);
        if (innerTarget !== undefined) {
          state.effectiveTargetNode = this.resolveSubstNode(innerTarget, subst);
          peelNamedOnly(innerTarget, subst);
        } else if (info.userAliasDecl !== undefined) {
          const nextSubst = this.bindAliasTypeArgs(info.userAliasDecl, node.typeArguments, subst);
          peelNamedOnly(info.userAliasDecl.type, nextSubst);
        }
      }
    };

    const peelWrapper = (node: ts.TypeNode, subst: ReadonlyMap<string, ts.TypeNode>, insideProvider: boolean): void => {
      if (this.tsModule.isParenthesizedTypeNode(node)) {
        peelWrapper(node.type, subst, insideProvider);
        return;
      }

      if (this.tsModule.isUnionTypeNode(node)) {
        const nonUndefined = node.types.filter(part => part.kind !== this.tsModule.SyntaxKind.UndefinedKeyword);
        if (nonUndefined.length === 1 && nonUndefined.length < node.types.length) {
          if (insideProvider) {
            state.innerOptional = true;
          } else {
            state.outerOptional = true;
          }
          state.effectiveTargetNode = this.resolveSubstNode(nonUndefined[0], subst);
          peelWrapper(nonUndefined[0], subst, insideProvider);
        }
        return;
      }

      if (
        !insideProvider &&
        this.tsModule.isTypeOperatorNode(node) &&
        node.operator === this.tsModule.SyntaxKind.ReadonlyKeyword
      ) {
        state.effectiveTargetNode = this.resolveSubstNode(node.type, subst);
        peelWrapper(node.type, subst, false);
        return;
      }

      if (!insideProvider && this.tsModule.isArrayTypeNode(node)) {
        state.kind = 'collection';
        state.effectiveTargetNode = this.resolveSubstNode(node.elementType, subst);
        peelNamedOnly(node.elementType, subst);
        return;
      }

      if (!insideProvider && this.tsModule.isFunctionTypeNode(node) && node.parameters.length === 0) {
        const ret = node.type;
        const isPromiseRet =
          this.tsModule.isTypeReferenceNode(ret) &&
          this.tsModule.isIdentifier(ret.typeName) &&
          ret.typeName.text === 'Promise' &&
          ret.typeArguments?.[0] !== undefined;
        state.kind = isPromiseRet ? 'asyncProvider' : 'provider';
        const innerArg = isPromiseRet ? (ret.typeArguments as ts.NodeArray<ts.TypeNode>)[0] : ret;
        state.effectiveTargetNode = this.resolveSubstNode(innerArg, subst);
        peelWrapper(innerArg, subst, true);
        return;
      }

      if (
        this.tsModule.isIndexedAccessTypeNode(node) &&
        this.tsModule.isLiteralTypeNode(node.indexType) &&
        this.tsModule.isStringLiteral(node.indexType.literal)
      ) {
        const objType = checker.getTypeFromTypeNode(this.resolveSubstNode(node.objectType, subst));
        const propSym = objType.getProperty(node.indexType.literal.text);
        const propDecl = propSym?.declarations?.[0];
        if (
          propDecl !== undefined &&
          (this.tsModule.isPropertySignature(propDecl) || this.tsModule.isPropertyDeclaration(propDecl)) &&
          propDecl.type !== undefined
        ) {
          peelWrapper(propDecl.type, new Map(), insideProvider);
        }
        return;
      }

      if (this.tsModule.isTypeReferenceNode(node)) {
        if (
          node.typeArguments === undefined &&
          this.tsModule.isIdentifier(node.typeName) &&
          subst.has(node.typeName.text)
        ) {
          peelWrapper(subst.get(node.typeName.text) as ts.TypeNode, new Map(), insideProvider);
          return;
        }

        const info = this.classifyTypeReference(node, program, checker);
        const innerQualTarget = tryPeelQualifierRef(node, info, subst);
        if (innerQualTarget !== undefined) {
          state.effectiveTargetNode = this.resolveSubstNode(innerQualTarget, subst);
          peelWrapper(innerQualTarget, subst, insideProvider);
          return;
        }

        if (!insideProvider) {
          if (info.wrapperName === 'InjectionPoint' && node.typeArguments === undefined) {
            state.kind = 'injectionPoint';
            return;
          }
          if (
            (info.wrapperName === 'ReadonlyMap' || info.wrapperName === 'Map') &&
            node.typeArguments?.length === 2 &&
            node.typeArguments[0] !== undefined &&
            node.typeArguments[1] !== undefined
          ) {
            state.kind = 'map';
            const keyNode = this.resolveSubstNode(node.typeArguments[0], subst);
            state.mapKeyType = this.tsTypeToParsedExpr(
              checker.getTypeFromTypeNode(keyNode),
              keyNode,
              program,
              checker,
              file,
              resolver,
              syntheticImports
            );
            const valNode = this.resolveSubstNode(node.typeArguments[1], subst);
            let mapValueMode: ParsedMapValueMode = 'eager';
            let targetValNode = valNode;
            if (this.tsModule.isFunctionTypeNode(valNode) && valNode.parameters.length === 0) {
              const ret = valNode.type;
              const isPromise =
                this.tsModule.isTypeReferenceNode(ret) &&
                this.tsModule.isIdentifier(ret.typeName) &&
                ret.typeName.text === 'Promise' &&
                ret.typeArguments?.[0] !== undefined;
              mapValueMode = isPromise ? 'asyncProvider' : 'provider';
              targetValNode = this.resolveSubstNode(
                isPromise ? (ret.typeArguments as ts.NodeArray<ts.TypeNode>)[0] : ret,
                subst
              );
            } else if (this.tsModule.isTypeReferenceNode(valNode) && valNode.typeArguments?.[0] !== undefined) {
              const valInfo = this.classifyTypeReference(valNode, program, checker);
              if (valInfo.wrapperName === 'Provider' || valInfo.wrapperName === 'AsyncProvider') {
                mapValueMode = valInfo.wrapperName === 'AsyncProvider' ? 'asyncProvider' : 'provider';
                targetValNode = this.resolveSubstNode(valNode.typeArguments[0], subst);
              }
            }
            state.mapValueMode = mapValueMode;
            state.effectiveTargetNode = targetValNode;
            peelNamedOnly(targetValNode, subst);
            return;
          }
          const firstArg = node.typeArguments?.[0];
          if (firstArg !== undefined) {
            if (info.wrapperName === 'Readonly') {
              state.effectiveTargetNode = this.resolveSubstNode(firstArg, subst);
              peelWrapper(firstArg, subst, insideProvider);
              return;
            }
            if (info.wrapperName === 'Assisted') {
              state.assisted = true;
              state.effectiveTargetNode = this.resolveSubstNode(firstArg, subst);
              peelWrapper(firstArg, subst, false);
              return;
            }
            if (info.wrapperName === 'Provider' || info.wrapperName === 'AsyncProvider') {
              state.kind = info.wrapperName === 'AsyncProvider' ? 'asyncProvider' : 'provider';
              state.effectiveTargetNode = this.resolveSubstNode(firstArg, subst);
              peelWrapper(firstArg, subst, true);
              return;
            }
            if (
              info.wrapperName === 'Instance' ||
              info.wrapperName === 'Delegate' ||
              info.wrapperName === 'EventEmitter' ||
              info.wrapperName === 'Array' ||
              info.wrapperName === 'ReadonlyArray'
            ) {
              state.kind =
                info.wrapperName === 'Instance'
                  ? 'instance'
                  : info.wrapperName === 'Delegate'
                    ? 'delegate'
                    : info.wrapperName === 'EventEmitter'
                      ? 'event'
                      : 'collection';
              state.effectiveTargetNode = this.resolveSubstNode(firstArg, subst);
              peelNamedOnly(firstArg, subst);
              return;
            }
          }
        }

        if (info.userAliasDecl !== undefined) {
          const nextSubst = this.bindAliasTypeArgs(info.userAliasDecl, node.typeArguments, subst);
          peelWrapper(info.userAliasDecl.type, nextSubst, insideProvider);
        }
      }
    };

    peelWrapper(initialTypeNode, new Map(), false);

    const sortedQuals = [...new Set(state.qualifiers)].sort();
    const joinedQual = formatQualifierSetKey(sortedQuals);

    if (state.kind === 'injectionPoint') {
      return {
        kind: 'injectionPoint',
        target: { kind: 'primitive', name: 'InjectionPoint' },
        qualifier: undefined,
        outerOptional: state.outerOptional,
        innerOptional: false
      };
    }

    let tsType = checker.getTypeFromTypeNode(state.effectiveTargetNode);
    if (tsType.isUnion()) {
      const withoutUndefined = tsType.types.filter(part => (part.flags & this.tsModule.TypeFlags.Undefined) === 0);
      if (withoutUndefined.length === 1 && withoutUndefined.length < tsType.types.length) {
        if (state.kind === 'provider' || state.kind === 'asyncProvider') {
          state.innerOptional = true;
        } else {
          state.outerOptional = true;
        }
        tsType = withoutUndefined[0];
      }
    }

    return {
      kind: state.kind,
      target: this.tsTypeToParsedExpr(
        tsType,
        state.effectiveTargetNode,
        program,
        checker,
        file,
        resolver,
        syntheticImports
      ),
      qualifier: joinedQual,
      ...(sortedQuals.length > 0 ? { qualifiers: sortedQuals } : {}),
      ...(state.hasAttributes ? { qualifierAttributes: state.qualifierAttributes } : {}),
      outerOptional: state.outerOptional,
      innerOptional: state.innerOptional,
      ...(state.assisted ? { assisted: true } : {}),
      ...(state.isLazyProxy ? { isLazyProxy: true } : {}),
      ...(state.mapKeyType !== undefined ? { mapKeyType: state.mapKeyType } : {}),
      ...(state.mapValueMode !== undefined ? { mapValueMode: state.mapValueMode } : {})
    };
  }

  private extractQualifiersFromCheckerType(
    specType: ts.Type,
    anchorNode: ts.Node,
    checker: ts.TypeChecker,
    state: {
      qualifiers: string[];
      qualifierAttributes: Record<string, MapKeyValue>;
      hasAttributes: boolean;
    }
  ): void {
    if (specType.isStringLiteral()) {
      state.qualifiers.push(specType.value);
      return;
    }
    if (checker.isTupleType(specType)) {
      for (const elemType of checker.getTypeArguments(specType as ts.TypeReference)) {
        this.extractQualifiersFromCheckerType(elemType, anchorNode, checker, state);
      }
      return;
    }
    if (specType.isIntersection()) {
      for (const branch of specType.types) {
        this.extractQualifiersFromCheckerType(branch, anchorNode, checker, state);
      }
      return;
    }
    const out: Record<string, MapKeyValue> = {};
    const nonbindingKeys: string[] = [];
    for (const prop of specType.getProperties()) {
      const propName = prop.getName();
      const propType = checker.getTypeOfSymbolAtLocation(prop, anchorNode);
      if (propType.isStringLiteral()) {
        out[propName] = propType.value;
      } else if (propType.isNumberLiteral()) {
        out[propName] = propType.value;
      } else if ((propType.flags & this.tsModule.TypeFlags.BooleanLiteral) !== 0) {
        out[propName] = checker.typeToString(propType) === 'true';
      }
      const isNonbinding = prop.getJsDocTags(checker).some(t => t.name.toLowerCase() === 'nonbinding');
      if (isNonbinding) {
        nonbindingKeys.push(propName);
      }
    }
    Object.assign(state.qualifierAttributes, out);
    state.hasAttributes = true;
    state.qualifiers.push(formatQualifierRecord(out, nonbindingKeys));
  }

  private bindAliasTypeArgs(
    aliasDecl: ts.TypeAliasDeclaration,
    typeArguments: ts.NodeArray<ts.TypeNode> | undefined,
    parentSubst: ReadonlyMap<string, ts.TypeNode>
  ): ReadonlyMap<string, ts.TypeNode> {
    const nextSubst = new Map<string, ts.TypeNode>();
    const params = aliasDecl.typeParameters ?? [];
    for (let index = 0; index < params.length; index++) {
      const argNode = typeArguments?.[index] ?? params[index].default;
      if (argNode !== undefined) {
        nextSubst.set(params[index].name.text, this.resolveSubstNode(argNode, parentSubst));
      }
    }
    return nextSubst;
  }

  private classifyTypeReference(
    node: ts.TypeReferenceNode,
    program: ts.Program,
    checker: ts.TypeChecker
  ): {
    readonly wrapperName?: string;
    readonly userAliasDecl?: ts.TypeAliasDeclaration;
  } {
    let sym = checker.getSymbolAtLocation(node.typeName) as ts.Symbol;
    if ((sym.flags & this.tsModule.SymbolFlags.Alias) !== 0) {
      sym = checker.getAliasedSymbol(sym);
    }
    const symName = sym.getName();
    const decl = sym.declarations?.[0];
    const declSf = decl?.getSourceFile();

    if (CDI_WRAPPER_NAMES.has(symName)) {
      const isBuiltInOrContainer =
        declSf === undefined ||
        program.isSourceFileDefaultLibrary(declSf) ||
        declSf.isDeclarationFile ||
        declSf.fileName.includes('/cdi/src/');
      if (isBuiltInOrContainer) {
        return { wrapperName: symName };
      }
    }

    if (
      decl !== undefined &&
      declSf !== undefined &&
      this.tsModule.isTypeAliasDeclaration(decl) &&
      !program.isSourceFileDefaultLibrary(declSf)
    ) {
      return { userAliasDecl: decl };
    }

    return {};
  }

  private tsTypeToParsedExpr(
    type: ts.Type,
    anchorNode: ts.Node,
    program: ts.Program,
    checker: ts.TypeChecker,
    file: ParsedSourceFile,
    resolver: WorkspaceModuleResolver,
    syntheticImports: Map<string, ParsedImportBinding>
  ): ParsedTypeExpr {
    if ((type.flags & this.tsModule.TypeFlags.String) !== 0) {
      return { kind: 'primitive', name: 'string' };
    }
    if ((type.flags & this.tsModule.TypeFlags.Number) !== 0) {
      return { kind: 'primitive', name: 'number' };
    }
    if ((type.flags & this.tsModule.TypeFlags.Boolean) !== 0) {
      return { kind: 'primitive', name: 'boolean' };
    }
    if ((type.flags & this.tsModule.TypeFlags.BigInt) !== 0) {
      return { kind: 'primitive', name: 'bigint' };
    }
    if ((type.flags & this.tsModule.TypeFlags.ESSymbolLike) !== 0) {
      return { kind: 'primitive', name: 'symbol' };
    }
    if ((type.flags & this.tsModule.TypeFlags.Undefined) !== 0) {
      return { kind: 'primitive', name: 'undefined' };
    }
    if (type.isStringLiteral()) {
      return { kind: 'literal', literalText: `'${type.value}'` };
    }
    if (type.isNumberLiteral()) {
      return { kind: 'literal', literalText: String(type.value) };
    }
    if ((type.flags & (this.tsModule.TypeFlags.BooleanLiteral | this.tsModule.TypeFlags.BigIntLiteral)) !== 0) {
      return { kind: 'literal', literalText: checker.typeToString(type) };
    }
    if ((type.flags & this.tsModule.TypeFlags.TypeParameter) !== 0) {
      return { kind: 'ref', name: (type.getSymbol() as ts.Symbol).getName(), typeArgs: [] };
    }
    if (type.isUnion()) {
      return {
        kind: 'union',
        types: type.types.map(part =>
          this.tsTypeToParsedExpr(part, anchorNode, program, checker, file, resolver, syntheticImports)
        )
      };
    }
    if (checker.isTupleType(type)) {
      const typeRef = type as ts.TypeReference;
      const args = checker.getTypeArguments(typeRef);
      return {
        kind: 'tuple',
        elements: args.map(el =>
          this.tsTypeToParsedExpr(el, anchorNode, program, checker, file, resolver, syntheticImports)
        ),
        readonly: (typeRef.target as ts.TupleType).readonly
      };
    }
    if (checker.isArrayType(type)) {
      const typeRef = type as ts.TypeReference;
      const elem = checker.getTypeArguments(typeRef)[0];
      return {
        kind: 'array',
        elementType: this.tsTypeToParsedExpr(elem, anchorNode, program, checker, file, resolver, syntheticImports),
        readonly: type.getSymbol()?.getName() === 'ReadonlyArray'
      };
    }

    const objFlags = (type.flags & this.tsModule.TypeFlags.Object) !== 0 ? (type as ts.ObjectType).objectFlags : 0;
    const isClassOrInterface =
      (objFlags & (this.tsModule.ObjectFlags.Class | this.tsModule.ObjectFlags.Interface)) !== 0 ||
      ((objFlags & this.tsModule.ObjectFlags.Reference) !== 0 &&
        ((type as ts.TypeReference).target.objectFlags &
          (this.tsModule.ObjectFlags.Class | this.tsModule.ObjectFlags.Interface)) !==
          0);

    if (isClassOrInterface) {
      const sym = type.getSymbol() as ts.Symbol;
      const rawArgs =
        (objFlags & this.tsModule.ObjectFlags.Reference) !== 0
          ? checker.getTypeArguments(type as ts.TypeReference)
          : [];
      const parsedArgs = rawArgs.map(arg =>
        this.tsTypeToParsedExpr(arg, anchorNode, program, checker, file, resolver, syntheticImports)
      );
      const localRefName = this.ensureLocalSymbolReference(sym, file, resolver, syntheticImports);
      return {
        kind: 'ref',
        name: localRefName,
        typeArgs: parsedArgs
      };
    }

    const aliasSym = type.aliasSymbol;
    const aliasDecl = aliasSym?.declarations?.[0];
    if (
      aliasSym !== undefined &&
      aliasDecl !== undefined &&
      this.tsModule.isTypeAliasDeclaration(aliasDecl) &&
      aliasDecl.typeParameters === undefined &&
      this.tsModule.isTypeLiteralNode(aliasDecl.type)
    ) {
      return {
        kind: 'ref',
        name: this.ensureLocalSymbolReference(aliasSym, file, resolver, syntheticImports),
        typeArgs: []
      };
    }

    const props = type.getProperties().filter(prop => !prop.getName().startsWith('__@'));
    if (props.length > 0 && type.getCallSignatures().length === 0) {
      const sortedProps = [...props].sort((left, right) => left.getName().localeCompare(right.getName()));
      const formattedEntries = sortedProps.map(prop => {
        const propType = checker.getTypeOfSymbolAtLocation(prop, anchorNode);
        const propExpr = this.tsTypeToParsedExpr(
          propType,
          anchorNode,
          program,
          checker,
          file,
          resolver,
          syntheticImports
        );
        return `readonly ${prop.getName()}: ${renderTypeExprText(propExpr)}`;
      });
      return {
        kind: 'primitive',
        name: `{ ${formattedEntries.join('; ')} }`
      };
    }

    return {
      kind: 'primitive',
      name: checker.typeToString(type)
    };
  }

  private ensureLocalSymbolReference(
    sym: ts.Symbol,
    file: ParsedSourceFile,
    resolver: WorkspaceModuleResolver,
    syntheticImports: Map<string, ParsedImportBinding>
  ): string {
    const symName = sym.getName();
    const decl = sym.declarations?.[0];
    const declSf = decl?.getSourceFile();
    if (decl === undefined || declSf === undefined || declSf.isDeclarationFile) {
      return symName;
    }

    const qualifiedSymName = this.getQualifiedDeclarationName(decl, symName);
    const dotIdx = qualifiedSymName.indexOf('.');
    const rootExportName = dotIdx === -1 ? qualifiedSymName : qualifiedSymName.slice(0, dotIdx);
    const memberSuffix = dotIdx === -1 ? '' : qualifiedSymName.slice(dotIdx);

    const declFilePath = canonicalizeWorkspacePath(declSf.fileName);

    if (declFilePath === file.filePath) {
      return qualifiedSymName;
    }

    const targetSymbolId = `${declFilePath}#${qualifiedSymName}`;
    for (const [localName, binding] of syntheticImports.entries()) {
      const targetMod = resolver.resolveModuleFile(file.filePath, binding.moduleSpecifier);
      const matchesVirtualSpi =
        targetMod?.startsWith('pkg://') === true &&
        (resolver.getParsedFile(targetMod) as ParsedSourceFile).localExports.has(rootExportName);
      if ((targetMod === declFilePath || matchesVirtualSpi) && binding.importedName === rootExportName) {
        return `${localName}${memberSuffix}`;
      }
      if (
        file.imports.has(localName) &&
        resolver.resolveSymbol(file.filePath, `${localName}${memberSuffix}`) === targetSymbolId
      ) {
        return `${localName}${memberSuffix}`;
      }
    }

    const withoutTs = declFilePath.replace(/\.ts$/, '');
    let relSpec = path.relative(path.dirname(file.filePath), withoutTs).split(path.sep).join('/');
    if (!relSpec.startsWith('.')) {
      relSpec = `./${relSpec}`;
    }

    let localAlias = rootExportName;
    let counter = 2;
    while (file.localDeclarations.has(localAlias) || syntheticImports.has(localAlias)) {
      localAlias = `${rootExportName}_${counter++}`;
    }

    syntheticImports.set(localAlias, {
      localName: localAlias,
      importedName: rootExportName,
      moduleSpecifier: relSpec
    });
    return `${localAlias}${memberSuffix}`;
  }
}
