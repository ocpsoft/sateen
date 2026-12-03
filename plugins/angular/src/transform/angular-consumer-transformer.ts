/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { TsAstSourceParser } from '@sateen/cdi/codegen';
import ts from 'typescript';
import {
  type AngularTransformCatalog,
  type AngularTransformCatalogOptions,
  createAngularTransformCatalog
} from './angular-transform-catalog';
import { AngularComponentPointcutWeaver } from './component-pointcut-weaver';
import { ConsumerImportHygienePass, SourceFileImportSession } from './consumer-import-hygiene';
import { AngularDecoratedMemberRewriter } from './decorated-member-rewriter';
import { AngularInjectCallRewriter } from './inject-call-rewriter';

/**
 * Configuration options accepted by {@link createAngularPreErasureTransformer} and {@link AngularConsumerTransformer}.
 */
export type AngularPreErasureTransformerOptions = AngularTransformCatalogOptions & {
  /**
   * Optional pre-built {@link AngularTransformCatalog} shared across multiple files in a build or test session.
   */
  readonly catalog?: AngularTransformCatalog;

  /**
   * Optional active TypeScript `ts.Program` (provided by `ngtsc` and `ts-jest`) enabling semantic `TypeChecker` fallback classification.
   */
  readonly program?: ts.Program;
};

/**
 * Options accepted by {@link transformAngularConsumerSource} for string-to-string bundler and test-runner loaders (`esbuild`, Vite, Webpack).
 */
export type TransformAngularConsumerSourceOptions = AngularPreErasureTransformerOptions & {
  /**
   * Source file path of `sourceText` (defaults to `'__cdi_angular_consumer__.ts'`).
   */
  readonly filePath?: string;
};

/**
 * Output returned by {@link transformAngularConsumerSource}.
 */
export type TransformAngularConsumerResult = {
  /**
   * Transformed TypeScript source code (identical to input `sourceText` when `changed` is `false`).
   */
  readonly code: string;

  /**
   * True when at least one CDI injection call site, synthetic value import, or `@Component` pointcut was rewritten.
   */
  readonly changed: boolean;
};

/**
 * Stateful pre-erasure TypeScript AST and source-text transformer for Angular consumer components, directives, pipes, and services.
 */
export class AngularConsumerTransformer {
  /**
   * Active {@link AngularTransformCatalog} backing this transformer.
   */
  public readonly catalog: AngularTransformCatalog;
  private readonly parser = new TsAstSourceParser();
  private readonly callRewriter: AngularInjectCallRewriter;
  private readonly memberRewriter: AngularDecoratedMemberRewriter;
  private readonly pointcutWeaver: AngularComponentPointcutWeaver;
  private readonly importHygiene = new ConsumerImportHygienePass();

  /**
   * Creates an {@link AngularConsumerTransformer} instance.
   *
   * @param options - Optional workspace, catalog, program, and pointcut configuration.
   */
  public constructor(private readonly options: AngularPreErasureTransformerOptions = {}) {
    this.catalog = options.catalog ?? createAngularTransformCatalog(options);
    this.callRewriter = new AngularInjectCallRewriter(this.catalog);
    this.memberRewriter = new AngularDecoratedMemberRewriter(this.catalog);
    this.pointcutWeaver = new AngularComponentPointcutWeaver(this.catalog);
  }

  /**
   * Creates a `ts.TransformerFactory<ts.SourceFile>` suitable for Angular `ngtsc`, `ts-jest` `astTransformers.before`, and `ts.transpileModule`.
   *
   * @param options - Optional per-factory `ts.Program` override.
   */
  public createTransformerFactory(options?: { readonly program?: ts.Program }): ts.TransformerFactory<ts.SourceFile> {
    const activeProgram = options?.program ?? this.options.program;
    return context => sourceFile => {
      if (sourceFile.isDeclarationFile) {
        return sourceFile;
      }
      const filePath = sourceFile.fileName;
      const parsedFile = this.parser.parseFile(filePath, sourceFile.text);
      const injectionsBySpan = this.callRewriter.indexConsumerInjections(parsedFile);
      const pointcuts = this.catalog.componentPointcuts;
      const session = new SourceFileImportSession(sourceFile);
      const demotableIdents = new Set<string>();
      const prunableIdents = new Set<string>();
      const tokenDeclarations = new Map<
        string,
        { readonly identName: string; readonly statement: ts.VariableStatement }
      >();
      let astChanged = false;

      for (const [localName, binding] of parsedFile.imports.entries()) {
        if (
          binding.typeOnly !== true &&
          binding.importedName !== '*' &&
          binding.importedName !== 'default' &&
          this.catalog.isSyntheticPureInterfaceSymbol(localName, { fromFilePath: filePath, parsedFile })
        ) {
          demotableIdents.add(localName);
        }
      }

      if (
        session.directFns.size === 0 &&
        session.namespaceModules.size === 0 &&
        !session.hasAngularClassDecorators &&
        pointcuts.length === 0 &&
        demotableIdents.size === 0
      ) {
        return sourceFile;
      }

      const visit = (node: ts.Node, typeParamScope: ReadonlySet<string>, enclosingTypeNode?: ts.TypeNode): ts.Node => {
        let nextScope = typeParamScope;
        if (
          (ts.isClassDeclaration(node) ||
            ts.isFunctionDeclaration(node) ||
            ts.isMethodDeclaration(node) ||
            ts.isArrowFunction(node) ||
            ts.isFunctionExpression(node)) &&
          node.typeParameters !== undefined &&
          node.typeParameters.length > 0
        ) {
          nextScope = new Set([...typeParamScope, ...node.typeParameters.map(tp => tp.name.text)]);
        }

        const declTypeForInitializer =
          (ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) && node.initializer !== undefined
            ? { initializer: node.initializer, type: node.type }
            : undefined;
        const visitedChildren = ts.visitEachChild(
          node,
          child =>
            visit(
              child,
              nextScope,
              declTypeForInitializer !== undefined && child === declTypeForInitializer.initializer
                ? declTypeForInitializer.type
                : undefined
            ),
          context
        );

        if (ts.isCallExpression(visitedChildren) && ts.isCallExpression(node)) {
          const rewritten = this.callRewriter.tryRewriteCall(visitedChildren, {
            sourceFile,
            filePath,
            parsedFile,
            injectionsBySpan,
            bindings: session,
            typeParamScope: nextScope,
            originalCall: node,
            program: activeProgram,
            enclosingTypeNode
          });
          if (rewritten !== undefined) {
            astChanged = true;
            if (rewritten.demotableValueIdent !== undefined) {
              demotableIdents.add(rewritten.demotableValueIdent);
            }
            for (const ident of rewritten.prunableImportIdents) {
              prunableIdents.add(ident);
            }
            return rewritten.expression;
          }
        }

        if (ts.isClassDeclaration(visitedChildren)) {
          let classNode = visitedChildren;
          if (session.hasAngularClassDecorators || session.namespaceModules.size > 0) {
            const memberResult = this.memberRewriter.rewriteClass(classNode, {
              sourceFile,
              filePath,
              parsedFile,
              session,
              tokenDeclarations,
              stripRewrittenParamType: context.getCompilerOptions().emitDecoratorMetadata === true
            });
            if (memberResult.changed) {
              astChanged = true;
              classNode = memberResult.classNode;
              for (const ident of memberResult.demotableIdents) {
                demotableIdents.add(ident);
              }
              for (const ident of memberResult.prunableIdents) {
                prunableIdents.add(ident);
              }
            }
          }
          if (pointcuts.length > 0) {
            const woven = this.pointcutWeaver.weaveComponentClass(classNode, {
              sourceFile,
              filePath,
              parsedFile,
              pointcuts,
              bindings: session,
              allocateValueImport: req => {
                const localName = session.allocateValueImport(req);
                return {
                  localName,
                  identifier: session.createBoundValueIdentifier(localName, req)
                };
              },
              importExtension: this.options.importExtension
            });
            if (woven.changed) {
              astChanged = true;
              classNode = woven.classNode;
            }
          }
          return classNode;
        }

        return visitedChildren;
      };

      const visitedSf = ts.visitEachChild(sourceFile, child => visit(child, new Set()), context);
      const statementsWithTokens: ts.Statement[] = [...visitedSf.statements];
      if (tokenDeclarations.size > 0) {
        let insertIdx = 0;
        while (insertIdx < statementsWithTokens.length && ts.isImportDeclaration(statementsWithTokens[insertIdx])) {
          insertIdx += 1;
        }
        statementsWithTokens.splice(insertIdx, 0, ...[...tokenDeclarations.values()].map(entry => entry.statement));
      }
      const commonJsEmit = context.getCompilerOptions().module === ts.ModuleKind.CommonJS;
      const updatedStatements = this.importHygiene.apply(statementsWithTokens, {
        session,
        demotableIdents,
        prunableIdents,
        commonJsEmit
      });

      if (!(astChanged || updatedStatements.importsMutated)) {
        return sourceFile;
      }

      return ts.factory.updateSourceFile(visitedSf, updatedStatements.statements);
    };
  }

  /**
   * Rewrites a single TypeScript consumer source string in memory, returning the original string unchanged when no CDI rewrites apply.
   *
   * @param sourceText - Input TypeScript source text.
   * @param options - Optional file path and `ts.Program` overrides.
   */
  public transformSource(
    sourceText: string,
    options?: { readonly filePath?: string; readonly program?: ts.Program }
  ): TransformAngularConsumerResult {
    const filePath = options?.filePath ?? '__cdi_angular_consumer__.ts';
    const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const result = ts.transform(sf, [this.createTransformerFactory({ program: options?.program })]);
    const transformedSf = result.transformed[0];
    result.dispose();

    if (transformedSf === sf) {
      return { code: sourceText, changed: false };
    }

    const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed, removeComments: false });
    return {
      code: printer.printFile(transformedSf),
      changed: true
    };
  }
}

/**
 * Creates a pre-erasure TypeScript `ts.TransformerFactory<ts.SourceFile>` for Angular `ngtsc`, `ts-jest`, and programmatic TypeScript compilation.
 *
 * @param options - Optional workspace, catalog, `ts.Program`, and `@Component` pointcut configuration.
 */
/* @__NO_SIDE_EFFECTS__ */
export function createAngularPreErasureTransformer(
  options?: AngularPreErasureTransformerOptions
): ts.TransformerFactory<ts.SourceFile> {
  return new AngularConsumerTransformer(options).createTransformerFactory({ program: options?.program });
}

/**
 * Performs pre-erasure CDI call-site rewriting, synthetic `declare module` value-import stripping, and `@Component` pointcut weaving
 * on a TypeScript source string for `esbuild`, Vite, Rollup, and Webpack loaders.
 *
 * @param sourceText - Raw TypeScript source text of the consumer file.
 * @param options - Optional file path, workspace root, catalog, contracts, and `@Component` pointcuts.
 */
/* @__NO_SIDE_EFFECTS__ */
export function transformAngularConsumerSource(
  sourceText: string,
  options?: TransformAngularConsumerSourceOptions
): TransformAngularConsumerResult {
  return new AngularConsumerTransformer(options).transformSource(sourceText, {
    filePath: options?.filePath,
    program: options?.program
  });
}
