/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { ModuleResolver, ParsedSourceFile, SymbolId, WorkspaceModuleResolver } from '@sateen/cdi/codegen';
import ts from 'typescript';
import type { ClassifiedCdiToken } from './angular-transform-catalog';

function isInsideStringModuleAugmentation(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent;
  while (current !== undefined) {
    if (ts.isModuleDeclaration(current) && ts.isStringLiteral(current.name)) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

function findMatchingNodeAtSpan(
  sourceFile: ts.SourceFile,
  span: { readonly start: number; readonly end: number }
): ts.Node | undefined {
  let matched: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    const nodeStart = node.getStart(sourceFile);
    const nodeEnd = node.getEnd();
    if (nodeStart <= span.start && nodeEnd >= span.end) {
      if (
        nodeStart === span.start &&
        nodeEnd === span.end &&
        (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node))
      ) {
        matched = node;
      }
      ts.forEachChild(node, visit);
    }
  };
  visit(sourceFile);
  return matched;
}

/**
 * Overlays an in-flight consumer {@link ParsedSourceFile} (and optional in-memory file overlays) atop an optional {@link WorkspaceModuleResolver}.
 */
export class ConsumerOverlayModuleResolver implements ModuleResolver {
  /**
   * Creates a {@link ConsumerOverlayModuleResolver}.
   *
   * @param consumerParsed - Parsed consumer file summary being transformed.
   * @param options - Optional workspace module resolver and in-memory file overlays.
   */
  public constructor(
    private readonly consumerParsed: ParsedSourceFile,
    private readonly options: {
      readonly backingResolver?: WorkspaceModuleResolver;
      readonly memoryOverlays?: ReadonlyMap<string, ParsedSourceFile>;
    } = {}
  ) {}

  /**
   * Retrieves a parsed source summary from the active consumer file, memory overlays, or workspace resolver.
   *
   * @param filePath - Canonical or virtual file path.
   */
  public getParsedFile(filePath: string): ParsedSourceFile | undefined {
    if (filePath === this.consumerParsed.filePath) {
      return this.consumerParsed;
    }
    return this.options.memoryOverlays?.get(filePath) ?? this.options.backingResolver?.getParsedFile(filePath);
  }

  /**
   * Resolves `localName` referenced in `fromFilePath` to its canonical `<origin>#<ExportedSymbol>` {@link SymbolId}.
   *
   * @param fromFilePath - Originating source file path.
   * @param localName - Local identifier or dotted namespace access.
   */
  public resolveSymbol(fromFilePath: string, localName: string): SymbolId {
    const backing = this.options.backingResolver;
    const binding = this.consumerParsed.imports.get(localName);
    if (binding !== undefined) {
      if (backing !== undefined) {
        backing.registerParsedFile(this.consumerParsed);
        return backing.resolveSymbol(fromFilePath, localName);
      }
      const resolvedOverlayPath = this.resolveOverlayModule(binding.moduleSpecifier, { fromFilePath });
      if (resolvedOverlayPath !== undefined) {
        return `${resolvedOverlayPath}#${binding.importedName}`;
      }
      return `${binding.moduleSpecifier}#${binding.importedName}`;
    }
    if (this.consumerParsed.localDeclarations.has(localName)) {
      return `${fromFilePath}#${localName}`;
    }
    const dotIdx = localName.indexOf('.');
    if (dotIdx !== -1) {
      const prefix = localName.slice(0, dotIdx);
      const member = localName.slice(dotIdx + 1);
      const nsBinding = this.consumerParsed.imports.get(prefix);
      if (nsBinding !== undefined) {
        if (backing !== undefined) {
          backing.registerParsedFile(this.consumerParsed);
          return backing.resolveSymbol(fromFilePath, localName);
        }
        const exported = nsBinding.importedName === '*' ? member : `${nsBinding.importedName}.${member}`;
        return `${nsBinding.moduleSpecifier}#${exported}`;
      }
    }
    return `global#${localName}`;
  }

  private resolveOverlayModule(specifier: string, options: { readonly fromFilePath: string }): string | undefined {
    if (!(specifier.startsWith('.') && this.options.memoryOverlays !== undefined)) {
      return undefined;
    }
    const candidate = `${path.resolve(path.dirname(options.fromFilePath), specifier.replace(/\.(?:js|ts)$/, ''))}.ts`;
    return this.options.memoryOverlays.has(candidate) ? candidate : undefined;
  }
}

/**
 * Contextual options passed to {@link TypeCheckerInterfaceClassifier.classifySymbol}.
 */
export type TypeCheckerClassifyOptions = {
  /**
   * Active consumer `ts.SourceFile` owning `expressionNode`.
   */
  readonly sourceFile: ts.SourceFile;

  /**
   * Consumer source file path.
   */
  readonly fromFilePath: string;

  /**
   * Token identifier or property-access expression node in the consumer AST.
   */
  readonly expressionNode: ts.Expression;

  /**
   * Whether an explicit CDI `{ qualifier: ... }` option was passed at the call site.
   */
  readonly hasExplicitQualifier: boolean;

  /**
   * Active TypeScript `ts.Program`.
   */
  readonly program: ts.Program;
};

/**
 * Semantic `ts.TypeChecker` fallback classifier distinguishing pure `declare module`-augmented CDI interfaces
 * from concrete classes, `defineContract` value tokens, and Angular `InjectionToken`s.
 */
export class TypeCheckerInterfaceClassifier {
  /**
   * Inspects `options.expressionNode` inside `options.program` and returns a {@link ClassifiedCdiToken} when it resolves to a pure CDI interface or qualified token.
   *
   * @param lookupName - Pre-formatted canonical CDI lookup name.
   * @param options - Consumer `SourceFile`, file path, AST expression node, qualifier flag, and `ts.Program`.
   */
  public classifySymbol(lookupName: string, options: TypeCheckerClassifyOptions): ClassifiedCdiToken | undefined {
    const checker = options.program.getTypeChecker();
    const programSf = options.program.getSourceFile(options.fromFilePath);
    const targetNode =
      programSf !== undefined && options.sourceFile !== programSf
        ? findMatchingNodeAtSpan(programSf, {
            start: options.expressionNode.getStart(options.sourceFile),
            end: options.expressionNode.getEnd()
          })
        : options.expressionNode;
    if (targetNode === undefined) {
      return undefined;
    }
    let sym = checker.getSymbolAtLocation(targetNode);
    if (sym === undefined) {
      return undefined;
    }
    if ((sym.flags & ts.SymbolFlags.Alias) !== 0) {
      sym = checker.getAliasedSymbol(sym);
    }
    const decls = sym.getDeclarations();
    if (decls === undefined) {
      return undefined;
    }
    const hasInterfaceDecl = decls.some(ts.isInterfaceDeclaration);
    const hasRealValueDecl = decls.some(
      decl =>
        (ts.isVariableDeclaration(decl) ||
          ts.isClassDeclaration(decl) ||
          ts.isFunctionDeclaration(decl) ||
          ts.isEnumDeclaration(decl)) &&
        !isInsideStringModuleAugmentation(decl)
    );
    if (hasInterfaceDecl && !hasRealValueDecl) {
      return { lookupName, syntheticValueImport: true };
    }
    if (options.hasExplicitQualifier) {
      return { lookupName, syntheticValueImport: false };
    }
    return undefined;
  }
}
