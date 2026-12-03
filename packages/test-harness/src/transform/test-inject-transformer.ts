/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import ts from 'typescript';

const HELPER_LOCAL_NAME = '__sateenTestContract';
const TEST_HARNESS_MODULE = '@sateen/test-harness';
const CDI_MODULE = '@sateen/cdi';
const DEFAULT_TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?tsx?$/;

/**
 * Configuration options accepted by {@link transformTestInjectSource} and {@link sateenTestPlugin}.
 */
export type TestInjectTransformOptions = {
  /**
   * Optional predicate selecting which file paths are transformed (defaults to `*.test.ts`, `*.test.tsx`, `*.spec.ts`, and `*.spec.tsx`).
   */
  readonly include?: (filePath: string) => boolean;
};

/**
 * Determines whether `filePath` is eligible for pre-erasure `inject<Interface>()` test rewriting.
 *
 * @param filePath - Normalized or raw module identifier (query strings stripped automatically).
 * @param options - Optional custom inclusion predicate.
 */
export function isTransformableTestFile(filePath: string, options?: TestInjectTransformOptions): boolean {
  const cleanPath = filePath.split('?')[0];
  if (options?.include !== undefined) {
    return options.include(cleanPath);
  }
  return DEFAULT_TEST_FILE_PATTERN.test(cleanPath);
}

function collectCdiInjectLocalNames(sourceFile: ts.SourceFile): ReadonlySet<string> {
  const names = new Set<string>();
  for (const stmt of sourceFile.statements) {
    if (!(ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier))) {
      continue;
    }
    if (stmt.moduleSpecifier.text !== CDI_MODULE) {
      continue;
    }
    if (stmt.importClause?.isTypeOnly === true) {
      continue;
    }
    const bindings = stmt.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) {
      continue;
    }
    for (const element of bindings.elements) {
      if (element.isTypeOnly) {
        continue;
      }
      const imported = element.propertyName?.text ?? element.name.text;
      if (imported === 'inject') {
        names.add(element.name.text);
      }
    }
  }
  return names;
}

function isInsideClassPropertyInitializer(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent;
  while (current !== undefined) {
    if (ts.isPropertyDeclaration(current)) {
      return true;
    }
    if (ts.isFunctionLike(current) || ts.isBlock(current)) {
      return false;
    }
    current = current.parent;
  }
  return false;
}

function formatCanonicalTypeNode(typeNode: ts.TypeNode, sourceFile: ts.SourceFile): string | undefined {
  if (!ts.isTypeReferenceNode(typeNode)) {
    return undefined;
  }
  const typeNameText = typeNode.typeName.getText(sourceFile).trim();
  if (typeNode.typeArguments === undefined || typeNode.typeArguments.length === 0) {
    return typeNameText;
  }
  const formattedArgs: string[] = [];
  for (const arg of typeNode.typeArguments) {
    const formatted = formatCanonicalTypeNode(arg, sourceFile);
    formattedArgs.push(formatted ?? arg.getText(sourceFile).trim());
  }
  return `${typeNameText}<${formattedArgs.join(', ')}>`;
}

type SourceReplacement = {
  readonly start: number;
  readonly end: number;
  readonly text: string;
};

function findRewritableInjectCall(
  node: ts.Node,
  injectNames: ReadonlySet<string>,
  sourceFile: ts.SourceFile
): { readonly call: ts.CallExpression; readonly typeKey: string; readonly typeArgsEnd: number } | undefined {
  if (!(ts.isCallExpression(node) && ts.isIdentifier(node.expression) && injectNames.has(node.expression.text))) {
    return undefined;
  }
  if (node.typeArguments === undefined || node.typeArguments.length !== 1) {
    return undefined;
  }
  if (node.arguments.length > 1) {
    return undefined;
  }
  if (node.arguments.length === 1 && !ts.isObjectLiteralExpression(node.arguments[0])) {
    return undefined;
  }
  if (isInsideClassPropertyInitializer(node)) {
    return undefined;
  }
  const typeKey = formatCanonicalTypeNode(node.typeArguments[0], sourceFile);
  if (typeKey === undefined) {
    return undefined;
  }
  return { call: node, typeKey, typeArgsEnd: node.typeArguments.end };
}

/**
 * Rewrites zero-token `inject<Interface>()` and `inject<Repository<User>>()` calls inside TypeScript test source text
 * into `inject(__sateenTestContract('...'))` prior to type erasure, returning `null` when no rewrites are needed.
 *
 * @param code - Raw TypeScript source text of the test module.
 * @param filePath - File path used to determine JSX parsing mode.
 */
export function transformTestInjectSource(code: string, filePath: string): string | null {
  if (!code.includes(CDI_MODULE)) {
    return null;
  }
  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(filePath, code, ts.ScriptTarget.Latest, true, scriptKind);
  const injectNames = collectCdiInjectLocalNames(sourceFile);
  if (injectNames.size === 0) {
    return null;
  }

  const replacements: SourceReplacement[] = [];
  const visit = (node: ts.Node): void => {
    const match = findRewritableInjectCall(node, injectNames, sourceFile);
    if (match !== undefined) {
      const { call, typeKey, typeArgsEnd } = match;
      const contractExpr = `${HELPER_LOCAL_NAME}(${JSON.stringify(typeKey)})`;
      if (call.arguments.length === 0) {
        const openParenPos = code.indexOf('(', typeArgsEnd);
        replacements.push({
          start: openParenPos + 1,
          end: call.getEnd() - 1,
          text: contractExpr
        });
      } else {
        const firstArgStart = call.arguments[0].getStart(sourceFile);
        replacements.push({
          start: firstArgStart,
          end: firstArgStart,
          text: `${contractExpr}, `
        });
      }
      return;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);

  if (replacements.length === 0) {
    return null;
  }

  let output = code;
  const sorted = [...replacements].sort((a, b) => b.start - a.start);
  for (const edit of sorted) {
    output = `${output.slice(0, edit.start)}${edit.text}${output.slice(edit.end)}`;
  }

  return `import { resolveTestTypeContract as ${HELPER_LOCAL_NAME} } from '${TEST_HARNESS_MODULE}';\n${output}`;
}

/**
 * Creates a TypeScript `before` `TransformerFactory` for `ts-jest` that rewrites zero-token `inject<Interface>()`
 * calls in test files into `inject(__sateenTestContract('...'))` prior to TypeScript type erasure.
 *
 * @param options - Optional file path inclusion predicate.
 */
export function createTestInjectTsTransformer(
  options?: TestInjectTransformOptions
): ts.TransformerFactory<ts.SourceFile> {
  return context => sourceFile => {
    if (!isTransformableTestFile(sourceFile.fileName, options)) {
      return sourceFile;
    }
    const injectNames = collectCdiInjectLocalNames(sourceFile);
    if (injectNames.size === 0) {
      return sourceFile;
    }

    const factory = context.factory;
    let mutated = false;

    const visit: ts.Visitor = node => {
      const match = findRewritableInjectCall(node, injectNames, sourceFile);
      if (match !== undefined) {
        mutated = true;
        const { call, typeKey } = match;
        const contractCall = factory.createCallExpression(factory.createIdentifier(HELPER_LOCAL_NAME), undefined, [
          factory.createStringLiteral(typeKey)
        ]);
        const updatedArgs: ts.Expression[] = [contractCall, ...call.arguments];
        return factory.updateCallExpression(call, call.expression, call.typeArguments, updatedArgs);
      }
      return ts.visitEachChild(node, visit, context);
    };

    const updatedSourceFile = ts.visitNode(sourceFile, visit) as ts.SourceFile;
    if (!mutated) {
      return sourceFile;
    }

    const helperImport = factory.createImportDeclaration(
      undefined,
      factory.createImportClause(
        false,
        undefined,
        factory.createNamedImports([
          factory.createImportSpecifier(
            false,
            factory.createIdentifier('resolveTestTypeContract'),
            factory.createIdentifier(HELPER_LOCAL_NAME)
          )
        ])
      ),
      factory.createStringLiteral(TEST_HARNESS_MODULE)
    );

    return factory.updateSourceFile(updatedSourceFile, [helperImport, ...updatedSourceFile.statements]);
  };
}
