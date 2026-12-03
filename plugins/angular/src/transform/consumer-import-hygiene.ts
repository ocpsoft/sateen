/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ConsumerInjectionFnKind } from '@sateen/cdi/codegen';
import ts from 'typescript';
import type { RequiredPointcutImport } from './component-pointcut-weaver';
import type { AngularConsumerImportBindings } from './inject-call-rewriter';

type RequestedValueSpecifier = {
  readonly exportedName: string;
  readonly localName: string;
};

type ExistingValueBindingRecord = {
  readonly localName: string;
  readonly specifierNameNode: ts.Identifier;
};

const ANGULAR_CLASS_DECORATOR_EXPORTS = new Set<string>(['Component', 'Directive', 'Pipe', 'Injectable']);

/**
 * Per-file import tracker and collision-safe identifier allocator implementing {@link AngularConsumerImportBindings}.
 */
export class SourceFileImportSession implements AngularConsumerImportBindings {
  /**
   * Direct imported injection function map (`localIdent -> 'inject' | 'injectLazy' | 'injectLazySignal'`).
   */
  public readonly directFns = new Map<string, ConsumerInjectionFnKind>();

  /**
   * Namespace import map (`localNamespaceIdent -> '@angular/core' | '@sateen/plugin-angular'`).
   */
  public readonly namespaceModules = new Map<string, string>();

  /**
   * True when the file imports an Angular class decorator (`Component`, `Directive`, `Pipe`, or `Injectable`) from `@angular/core`.
   */
  public readonly hasAngularClassDecorators: boolean = false;

  /**
   * Value import specifiers requested during call-site rewriting or pointcut weaving, keyed by module specifier.
   */
  public readonly addedValueImports = new Map<string, RequestedValueSpecifier[]>();

  private readonly occupiedIdents = new Set<string>();
  private readonly existingValueByModAndExport = new Map<string, ExistingValueBindingRecord>();
  private readonly existingTypeByModAndExport = new Map<string, string>();
  private readonly allocatedByModAndExport = new Map<string, string>();
  private readonly namespaceIdentNodes = new Map<string, ts.Identifier>();
  private existingNgInjectFactory: (() => ts.Expression) | undefined;
  private existingBridgeFactory: (() => ts.Expression) | undefined;

  /**
   * Scans `sourceFile` for occupied identifiers and `@angular/core` / `@sateen/plugin-angular` imports.
   *
   * @param sourceFile - Consumer TypeScript AST.
   */
  public constructor(sourceFile: ts.SourceFile) {
    const collectIdents = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) {
        this.occupiedIdents.add(node.text);
      }
      ts.forEachChild(node, collectIdents);
    };
    collectIdents(sourceFile);

    for (const stmt of sourceFile.statements) {
      if (
        !(ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && stmt.importClause !== undefined)
      ) {
        continue;
      }
      const modSpec = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      const clauseTypeOnly = clause.isTypeOnly;
      const bindings = clause.namedBindings;
      if (bindings === undefined) {
        continue;
      }
      if (ts.isNamespaceImport(bindings)) {
        if (!clauseTypeOnly && (modSpec === '@angular/core' || modSpec === '@sateen/plugin-angular')) {
          const nsNameNode = bindings.name;
          this.namespaceModules.set(nsNameNode.text, modSpec);
          this.namespaceIdentNodes.set(nsNameNode.text, nsNameNode);
          if (modSpec === '@angular/core' && this.existingNgInjectFactory === undefined) {
            this.existingNgInjectFactory = () => {
              const nsIdent = ts.setOriginalNode(ts.factory.createIdentifier(nsNameNode.text), nsNameNode);
              return ts.factory.createPropertyAccessExpression(nsIdent, 'inject');
            };
          }
          if (modSpec === '@sateen/plugin-angular' && this.existingBridgeFactory === undefined) {
            this.existingBridgeFactory = () => {
              const nsIdent = ts.setOriginalNode(ts.factory.createIdentifier(nsNameNode.text), nsNameNode);
              return ts.factory.createPropertyAccessExpression(nsIdent, 'CDI_CONTAINER_BRIDGE');
            };
          }
        }
        continue;
      }

      for (const elem of bindings.elements) {
        const localName = elem.name.text;
        const exportedName = elem.propertyName !== undefined ? elem.propertyName.text : localName;
        const isTypeOnly = clauseTypeOnly || elem.isTypeOnly;
        const mapKey = `${modSpec}#${exportedName}`;

        if (isTypeOnly) {
          this.existingTypeByModAndExport.set(mapKey, localName);
          continue;
        }

        const specNameNode = elem.name;
        this.existingValueByModAndExport.set(mapKey, { localName, specifierNameNode: specNameNode });
        if (modSpec === '@angular/core' && exportedName === 'inject') {
          this.directFns.set(localName, 'inject');
          this.existingNgInjectFactory = () => ts.setOriginalNode(ts.factory.createIdentifier(localName), specNameNode);
        } else if (modSpec === '@angular/core' && ANGULAR_CLASS_DECORATOR_EXPORTS.has(exportedName)) {
          this.hasAngularClassDecorators = true;
        } else if (modSpec === '@sateen/plugin-angular') {
          if (exportedName === 'injectLazy' || exportedName === 'injectLazySignal') {
            this.directFns.set(localName, exportedName);
          } else if (exportedName === 'CDI_CONTAINER_BRIDGE') {
            this.existingBridgeFactory = () => ts.setOriginalNode(ts.factory.createIdentifier(localName), specNameNode);
          }
        }
      }
    }
  }

  /**
   * Returns a valid runtime AST expression referencing `@angular/core`'s `inject` function (allocating an import if needed).
   */
  public ensureNgInjectExpr(): ts.Expression {
    if (this.existingNgInjectFactory !== undefined) {
      return this.existingNgInjectFactory();
    }
    const local = this.allocateValueImport({ moduleSpecifier: '@angular/core', exportedName: 'inject' });
    this.existingNgInjectFactory = () => ts.factory.createIdentifier(local);
    return this.existingNgInjectFactory();
  }

  /**
   * Returns a valid runtime AST expression referencing `CDI_CONTAINER_BRIDGE` from `@sateen/plugin-angular` (allocating an import if needed).
   */
  public ensureBridgeTokenExpr(): ts.Expression {
    if (this.existingBridgeFactory !== undefined) {
      return this.existingBridgeFactory();
    }
    const local = this.allocateValueImport({
      moduleSpecifier: '@sateen/plugin-angular',
      exportedName: 'CDI_CONTAINER_BRIDGE'
    });
    this.existingBridgeFactory = () => ts.factory.createIdentifier(local);
    return this.existingBridgeFactory();
  }

  /**
   * Creates an `Identifier` linked via `ts.setOriginalNode` when `localName` came from an existing value `ImportSpecifier`.
   *
   * @param localName - Allocated local identifier name.
   * @param options - Module specifier and exported symbol name.
   */
  public createBoundValueIdentifier(localName: string, options: RequiredPointcutImport): ts.Identifier {
    const existing = this.existingValueByModAndExport.get(`${options.moduleSpecifier}#${options.exportedName}`);
    const ident = ts.factory.createIdentifier(localName);
    return existing !== undefined ? ts.setOriginalNode(ident, existing.specifierNameNode) : ident;
  }

  /**
   * Allocates or reuses a collision-safe local identifier for `request` (promoting an existing `import type` specifier when present).
   *
   * @param request - Module specifier and exported symbol name.
   */
  public allocateValueImport(request: RequiredPointcutImport): string {
    const key = `${request.moduleSpecifier}#${request.exportedName}`;
    const existingVal = this.existingValueByModAndExport.get(key);
    if (existingVal !== undefined) {
      return existingVal.localName;
    }
    const alreadyAllocated = this.allocatedByModAndExport.get(key);
    if (alreadyAllocated !== undefined) {
      return alreadyAllocated;
    }
    const promotedFromType = this.existingTypeByModAndExport.get(key);
    if (promotedFromType !== undefined) {
      this.allocatedByModAndExport.set(key, promotedFromType);
      this.recordAddedSpecifier(request.moduleSpecifier, {
        exportedName: request.exportedName,
        localName: promotedFromType
      });
      return promotedFromType;
    }

    const localName = this.reserveUniqueIdentifier(request.exportedName);
    this.allocatedByModAndExport.set(key, localName);
    this.recordAddedSpecifier(request.moduleSpecifier, { exportedName: request.exportedName, localName });
    return localName;
  }

  /**
   * Allocates a collision-safe synthetic identifier not present anywhere in the consumer file.
   *
   * @param baseName - Desired base identifier prefix.
   */
  public reserveUniqueIdentifier(baseName: string): string {
    let candidate = baseName;
    let suffix = 1;
    while (this.occupiedIdents.has(candidate)) {
      candidate = `${baseName}_${suffix++}`;
    }
    this.occupiedIdents.add(candidate);
    return candidate;
  }

  private recordAddedSpecifier(moduleSpecifier: string, spec: RequestedValueSpecifier): void {
    const existingBucket = this.addedValueImports.get(moduleSpecifier);
    if (existingBucket !== undefined) {
      existingBucket.push(spec);
      return;
    }
    this.addedValueImports.set(moduleSpecifier, [spec]);
  }
}

function collectRuntimeAndAllIdentifierReferences(statements: readonly ts.Statement[]): {
  readonly runtimeIdents: ReadonlySet<string>;
  readonly allNonImportIdents: ReadonlySet<string>;
} {
  const runtimeIdents = new Set<string>();
  const allNonImportIdents = new Set<string>();

  const walkAll = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      allNonImportIdents.add(node.text);
    }
    ts.forEachChild(node, walkAll);
  };

  const walkRuntime = (node: ts.Node): void => {
    if (
      ts.isTypeNode(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isTypeParameterDeclaration(node)
    ) {
      return;
    }
    if (
      (ts.isClassDeclaration(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isVariableStatement(node) ||
        ts.isModuleDeclaration(node)) &&
      (ts.getModifiers(node) ?? []).some(mod => mod.kind === ts.SyntaxKind.DeclareKeyword)
    ) {
      return;
    }
    if (ts.isHeritageClause(node) && node.token === ts.SyntaxKind.ImplementsKeyword) {
      return;
    }
    if (
      ts.isPropertyDeclaration(node) &&
      (ts.getModifiers(node) ?? []).some(mod => mod.kind === ts.SyntaxKind.DeclareKeyword)
    ) {
      return;
    }
    if (ts.isPropertyAccessExpression(node)) {
      walkRuntime(node.expression);
      return;
    }
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)) {
      walkRuntime(node.initializer);
      return;
    }
    if (ts.isIdentifier(node)) {
      runtimeIdents.add(node.text);
      return;
    }
    ts.forEachChild(node, walkRuntime);
  };

  for (const stmt of statements) {
    if (ts.isImportDeclaration(stmt)) {
      continue;
    }
    walkAll(stmt);
    walkRuntime(stmt);
  }

  return { runtimeIdents, allNonImportIdents };
}

/**
 * Contextual options passed to {@link ConsumerImportHygienePass.apply}.
 */
export type ApplyImportHygieneOptions = {
  /**
   * Active file-level import session.
   */
  readonly session: SourceFileImportSession;

  /**
   * Local pure-interface or generic value identifiers eligible for `import type` demotion when unused at runtime.
   */
  readonly demotableIdents: ReadonlySet<string>;

  /**
   * Eliminated `injectLazy`, `Named`, or `Qualified` local identifiers eligible for unused-specifier pruning.
   */
  readonly prunableIdents: ReadonlySet<string>;

  /**
   * True when running inside a CommonJS `before` AST transformer (`ts.ModuleKind.CommonJS`).
   */
  readonly commonJsEmit: boolean;
};

/**
 * Reconciled statement list returned by {@link ConsumerImportHygienePass.apply}.
 */
export type ApplyImportHygieneResult = {
  /**
   * Updated top-level `ts.Statement` array.
   */
  readonly statements: readonly ts.Statement[];

  /**
   * True when at least one import declaration was added, demoted, promoted, or pruned.
   */
  readonly importsMutated: boolean;
};

/**
 * Post-rewrite import hygiene pass demoting synthetic `declare module` value imports to `import type` / inline `type` specifiers,
 * pruning eliminated `injectLazy` / `Named` / `Qualified` specifiers, and inserting newly required value imports.
 */
export class ConsumerImportHygienePass {
  /**
   * Reconciles top-level `ImportDeclaration`s on `statements` after call-site and pointcut AST rewrites.
   *
   * @param statements - Post-visit `SourceFile` statements.
   * @param options - Import session, demotable pure-interface/generic value identifiers, prunable eliminated identifiers, and CommonJS emit flag.
   */
  public apply(statements: readonly ts.Statement[], options: ApplyImportHygieneOptions): ApplyImportHygieneResult {
    const f = ts.factory;
    const { runtimeIdents, allNonImportIdents } = collectRuntimeAndAllIdentifierReferences(statements);
    const pendingByModule = new Map<string, RequestedValueSpecifier[]>();
    if (!options.commonJsEmit) {
      for (const [mod, specs] of options.session.addedValueImports.entries()) {
        pendingByModule.set(mod, [...specs]);
      }
    }

    let importsMutated = false;
    const nextStatements: ts.Statement[] = [];

    for (const stmt of statements) {
      if (
        !(ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && stmt.importClause !== undefined)
      ) {
        nextStatements.push(stmt);
        continue;
      }

      const modSpec = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      const bindings = clause.namedBindings;

      if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
        const nsIdent = bindings.name.text;
        if (!clause.isTypeOnly && options.demotableIdents.has(nsIdent) && !runtimeIdents.has(nsIdent)) {
          importsMutated = true;
          nextStatements.push(
            f.updateImportDeclaration(
              stmt,
              stmt.modifiers,
              f.updateImportClause(clause, true, clause.name, clause.namedBindings),
              stmt.moduleSpecifier,
              stmt.attributes
            )
          );
          continue;
        }
        nextStatements.push(stmt);
        continue;
      }

      if (bindings === undefined || !ts.isNamedImports(bindings)) {
        nextStatements.push(stmt);
        continue;
      }

      const additions = pendingByModule.get(modSpec);
      if (additions !== undefined) {
        pendingByModule.delete(modSpec);
      }
      const promotedLocals = new Set((additions ?? []).map(a => a.localName));
      let declChanged = (additions?.length ?? 0) > 0;
      const nextSpecs: ts.ImportSpecifier[] = [];

      for (const elem of bindings.elements) {
        const localName = elem.name.text;
        if (options.prunableIdents.has(localName) && !allNonImportIdents.has(localName)) {
          declChanged = true;
          continue;
        }
        if (promotedLocals.has(localName)) {
          declChanged = true;
          nextSpecs.push(f.updateImportSpecifier(elem, false, elem.propertyName, elem.name));
          continue;
        }
        const effectiveElemTypeOnly = clause.isTypeOnly || elem.isTypeOnly;
        if (!effectiveElemTypeOnly && options.demotableIdents.has(localName) && !runtimeIdents.has(localName)) {
          declChanged = true;
          nextSpecs.push(f.updateImportSpecifier(elem, true, elem.propertyName, elem.name));
          continue;
        }
        if (clause.isTypeOnly && (additions?.length ?? 0) > 0 && !elem.isTypeOnly) {
          nextSpecs.push(f.updateImportSpecifier(elem, true, elem.propertyName, elem.name));
          continue;
        }
        nextSpecs.push(elem);
      }

      for (const added of additions ?? []) {
        if (nextSpecs.some(s => s.name.text === added.localName)) {
          continue;
        }
        const propIdent = added.exportedName !== added.localName ? f.createIdentifier(added.exportedName) : undefined;
        nextSpecs.push(f.createImportSpecifier(false, propIdent, f.createIdentifier(added.localName)));
      }

      if (!declChanged) {
        nextStatements.push(stmt);
        continue;
      }

      importsMutated = true;
      if (nextSpecs.length === 0 && clause.name === undefined) {
        continue;
      }

      const allSpecsTypeOnly =
        clause.name === undefined &&
        nextSpecs.length > 0 &&
        nextSpecs.every(spec => spec.isTypeOnly || (clause.isTypeOnly && !promotedLocals.has(spec.name.text)));

      if (allSpecsTypeOnly) {
        if (options.commonJsEmit) {
          continue;
        }
        const cleanTypeSpecs = nextSpecs.map(spec =>
          spec.isTypeOnly ? f.updateImportSpecifier(spec, false, spec.propertyName, spec.name) : spec
        );
        nextStatements.push(
          f.updateImportDeclaration(
            stmt,
            stmt.modifiers,
            f.updateImportClause(clause, true, undefined, f.createNamedImports(cleanTypeSpecs)),
            stmt.moduleSpecifier,
            stmt.attributes
          )
        );
      } else {
        nextStatements.push(
          f.updateImportDeclaration(
            stmt,
            stmt.modifiers,
            f.updateImportClause(clause, false, clause.name, f.createNamedImports(nextSpecs)),
            stmt.moduleSpecifier,
            stmt.attributes
          )
        );
      }
    }

    if (options.commonJsEmit && options.session.addedValueImports.size > 0) {
      importsMutated = true;
      const cjsPrologue: ts.Statement[] = [];
      for (const [modSpec, specs] of options.session.addedValueImports.entries()) {
        const nsIdentName = options.session.reserveUniqueIdentifier('__cdiMod');
        const nsIdent = f.createIdentifier(nsIdentName);
        cjsPrologue.push(
          f.createImportDeclaration(
            undefined,
            f.createImportClause(false, undefined, f.createNamespaceImport(nsIdent)),
            f.createStringLiteral(modSpec),
            undefined
          )
        );
        const bindingsList = specs.map(spec =>
          f.createBindingElement(
            undefined,
            spec.exportedName !== spec.localName ? f.createIdentifier(spec.exportedName) : undefined,
            f.createIdentifier(spec.localName)
          )
        );
        cjsPrologue.push(
          f.createVariableStatement(
            undefined,
            f.createVariableDeclarationList(
              [f.createVariableDeclaration(f.createObjectBindingPattern(bindingsList), undefined, undefined, nsIdent)],
              ts.NodeFlags.Const
            )
          )
        );
      }
      return {
        statements: [...cjsPrologue, ...nextStatements],
        importsMutated
      };
    }

    if (pendingByModule.size > 0) {
      importsMutated = true;
      const synthesizedDecls: ts.ImportDeclaration[] = [];
      for (const [modSpec, specs] of pendingByModule.entries()) {
        const importSpecs = specs.map(spec =>
          f.createImportSpecifier(
            false,
            spec.exportedName !== spec.localName ? f.createIdentifier(spec.exportedName) : undefined,
            f.createIdentifier(spec.localName)
          )
        );
        synthesizedDecls.push(
          f.createImportDeclaration(
            undefined,
            f.createImportClause(false, undefined, f.createNamedImports(importSpecs)),
            f.createStringLiteral(modSpec),
            undefined
          )
        );
      }
      return {
        statements: [...synthesizedDecls, ...nextStatements],
        importsMutated
      };
    }

    return { statements: nextStatements, importsMutated };
  }
}
