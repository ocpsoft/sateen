/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type ts from 'typescript';
import type { CdiDeploymentErrorCode } from '../../errors';
import type { CdiIdeCodeFix, CdiIdeDiagnostic, CdiIdeTextEdit, ParsedSourceFile } from '../models';
import type { WorkspaceModuleResolver } from '../module-resolver';

/**
 * Execution inputs passed to {@link StartupAndTestDeploymentCodeFixProvider.getCodeFixes}.
 */
export type ComputeStartupAndTestDeploymentFixesOptions = {
  readonly targetSf: ts.SourceFile;
  readonly canonicalFilePath: string;
  readonly start: number;
  readonly end: number;
  readonly errorCodes: readonly number[];
  readonly diagnosticCodes: Readonly<Record<CdiDeploymentErrorCode, number>>;
  readonly activeDiagnostics: readonly CdiIdeDiagnostic[];
  readonly resolver: WorkspaceModuleResolver;
  readonly parseCached: (canonicalPath: string, sourceText: string) => ParsedSourceFile;
  readonly resolveSourceFile: (canonicalPath: string) => ts.SourceFile | undefined;
};

function makeEdit(filePath: string, start: number, length: number, newText: string): CdiIdeTextEdit {
  return { filePath, start, length, newText };
}

function makeFix(fixName: string, description: string, edits: readonly CdiIdeTextEdit[]): CdiIdeCodeFix {
  return { fixName, description, edits };
}

function makeRemoveFix(name: string, edit: CdiIdeTextEdit): CdiIdeCodeFix {
  return makeFix('cdiRemoveUnusedTestDeploymentBinding', `Remove unused '${name}' from TestDeployment call`, [edit]);
}

/**
 * Computes 1-click protocol-neutral {@link CdiIdeCodeFix} actions for `DEFERRED_STARTUP_REQUIRES_LAZY` (`96525`)
 * and `UNUSED_TEST_DEPLOYMENT_BINDING` (`96527`) IDE diagnostics.
 */
export class StartupAndTestDeploymentCodeFixProvider {
  public constructor(private readonly tsModule: typeof ts) {}

  public getCodeFixes(options: ComputeStartupAndTestDeploymentFixesOptions): readonly CdiIdeCodeFix[] {
    const { errorCodes, diagnosticCodes, activeDiagnostics, start, end } = options;
    const findActive = (code: number): CdiIdeDiagnostic | undefined =>
      errorCodes.includes(code)
        ? activeDiagnostics.find(d => d.code === code && start <= d.start + d.length && end >= d.start)
        : undefined;
    const fixes: CdiIdeCodeFix[] = [];
    const startupDiag = findActive(diagnosticCodes.DEFERRED_STARTUP_REQUIRES_LAZY);
    if (startupDiag !== undefined) {
      fixes.push(this.lazyFix(options, startupDiag));
    }
    const unusedDiag = findActive(diagnosticCodes.UNUSED_TEST_DEPLOYMENT_BINDING);
    if (unusedDiag !== undefined) {
      fixes.push(...this.unusedFixes(options, unusedDiag));
    }
    return fixes;
  }

  private lazyFix(opts: ComputeStartupAndTestDeploymentFixesOptions, diag: CdiIdeDiagnostic): CdiIdeCodeFix {
    const { targetSf, canonicalFilePath: filePath } = opts;
    const dEnd = diag.start + diag.length;
    const tsMod = this.tsModule;
    let matchedTarget: ts.Node | undefined;
    const visit = (node: ts.Node): void => {
      const isBeanDecl =
        tsMod.isClassDeclaration(node) ||
        tsMod.isMethodDeclaration(node) ||
        tsMod.isGetAccessorDeclaration(node) ||
        tsMod.isPropertyDeclaration(node);
      if (isBeanDecl && diag.start <= node.getEnd() && dEnd >= node.getFullStart()) {
        matchedTarget = node;
      }
      tsMod.forEachChild(node, visit);
    };
    tsMod.forEachChild(targetSf, visit);
    const target = matchedTarget as ts.Node;
    const { calleeText, importEdit } = this.resolveOrInsertImport(targetSf, filePath, '@sateen/cdi', 'Lazy');
    const declStart = target.getStart(targetSf);
    const lineStart = targetSf.text.lastIndexOf('\n', declStart - 1) + 1;
    const indent = (/^[ \t]*/.exec(targetSf.text.slice(lineStart, declStart)) as RegExpExecArray)[0];
    const decEdit = makeEdit(filePath, declStart, 0, `@${calleeText}()\n${indent}`);
    return makeFix(
      'cdiAddLazyToDeferredStartup',
      'Add @Lazy() to keep deferred @Startup bean out of initial bundle',
      importEdit !== undefined ? [importEdit, decEdit] : [decEdit]
    );
  }

  private unusedFixes(
    opts: ComputeStartupAndTestDeploymentFixesOptions,
    diag: CdiIdeDiagnostic
  ): readonly CdiIdeCodeFix[] {
    const { targetSf, canonicalFilePath: filePath } = opts;
    const start = diag.start;
    const end = diag.start + diag.length;
    const tsMod = this.tsModule;
    const fixes: CdiIdeCodeFix[] = [];
    const visit = (node: ts.Node): void => {
      if (fixes.length > 0) {
        return;
      }
      if (tsMod.isCallExpression(node) && tsMod.isPropertyAccessExpression(node.expression)) {
        const methodName = node.expression.name.text;
        const receiver = node.expression.expression;
        const arg0 = node.arguments[0];
        const dropCall = (): CdiIdeTextEdit =>
          makeEdit(filePath, receiver.getEnd(), node.getEnd() - receiver.getEnd(), '');
        if (methodName === 'addClasses' || methodName === 'addAlternatives') {
          for (let idx = 0; idx < node.arguments.length; idx += 1) {
            const arg = node.arguments[idx];
            if (tsMod.isIdentifier(arg) && start <= arg.getEnd() && end >= arg.getStart(targetSf)) {
              const remEdit =
                node.arguments.length === 1 ? dropCall() : this.removeItemEdit(targetSf, filePath, node.arguments, idx);
              fixes.push(makeRemoveFix(arg.text, remEdit));
              if (methodName === 'addClasses') {
                const mStart = node.expression.name.getStart(targetSf);
                const moveEdits =
                  node.arguments.length === 1
                    ? [makeEdit(filePath, mStart, node.expression.name.getEnd() - mStart, 'addRoots')]
                    : [remEdit, makeEdit(filePath, node.getEnd(), 0, `.addRoots(${arg.text})`)];
                fixes.push(
                  makeFix(
                    'cdiMoveTestDeploymentBindingToRoots',
                    `Move '${arg.text}' to .addRoots(${arg.text})`,
                    moveEdits
                  )
                );
              }
              const implFix = this.addImplFix(arg, diag.message, opts);
              if (implFix !== undefined) {
                fixes.push(implFix);
              }
              return;
            }
          }
        } else if (methodName === 'bindExternal' && arg0 !== undefined && tsMod.isStringLiteral(arg0)) {
          if (start <= arg0.getEnd() && end >= arg0.getStart(targetSf)) {
            fixes.push(makeRemoveFix(arg0.text, dropCall()));
            return;
          }
        } else if (methodName === 'bindExternals' && arg0 !== undefined && tsMod.isObjectLiteralExpression(arg0)) {
          const props = arg0.properties;
          for (let idx = 0; idx < props.length; idx += 1) {
            const prop = props[idx];
            if (tsMod.isPropertyAssignment(prop) && tsMod.isIdentifier(prop.name)) {
              if (start <= prop.getEnd() && end >= prop.name.getStart(targetSf)) {
                const edit = props.length === 1 ? dropCall() : this.removeItemEdit(targetSf, filePath, props, idx);
                fixes.push(makeRemoveFix(prop.name.text, edit));
                return;
              }
            }
          }
        }
      }
      tsMod.forEachChild(node, visit);
    };
    tsMod.forEachChild(targetSf, visit);
    return fixes;
  }

  private addImplFix(
    arg: ts.Identifier,
    msg: string,
    opts: ComputeStartupAndTestDeploymentFixesOptions
  ): CdiIdeCodeFix | undefined {
    const { targetSf, canonicalFilePath, resolver, parseCached } = opts;
    const hintMatch = /Did you forget 'implements ([^']+)'\?/.exec(msg);
    if (hintMatch === null) {
      return undefined;
    }
    const iface = hintMatch[1];
    const targetParsed = parseCached(canonicalFilePath, targetSf.text);
    const imp = targetParsed.imports.get(arg.text);
    const modFile =
      imp !== undefined
        ? (resolver.resolveModuleFile(canonicalFilePath, imp.moduleSpecifier) as string)
        : canonicalFilePath;
    const clsName = imp !== undefined ? imp.importedName : arg.text;
    const clsSf = (modFile === canonicalFilePath ? targetSf : opts.resolveSourceFile(modFile)) as ts.SourceFile;
    let clsDecl: ts.ClassDeclaration | undefined;
    const findCls = (n: ts.Node): void => {
      if (this.tsModule.isClassDeclaration(n) && n.name?.text === clsName) {
        clsDecl = n;
      }
      this.tsModule.forEachChild(n, findCls);
    };
    this.tsModule.forEachChild(clsSf, findCls);
    const targetCls = clsDecl as ts.ClassDeclaration;
    const edits: CdiIdeTextEdit[] = [];
    const clsParsed = parseCached(modFile, clsSf.text);
    if (!(clsParsed.localDeclarations.has(iface) || clsParsed.imports.has(iface))) {
      for (const testImp of targetParsed.imports.values()) {
        const expMod = resolver.resolveModuleFile(canonicalFilePath, testImp.moduleSpecifier);
        if (expMod !== undefined && resolver.getParsedFile(expMod)?.localExports.has(iface) === true) {
          const rel = path.relative(path.dirname(modFile), expMod.replace(/\.ts$/, '')).split(path.sep).join('/');
          const spec = rel.startsWith('.') ? rel : `./${rel}`;
          edits.push(this.resolveOrInsertImport(clsSf, modFile, spec, `type ${iface}`).importEdit as CdiIdeTextEdit);
          break;
        }
      }
    }
    const implClause = targetCls.heritageClauses?.find(c => c.token === this.tsModule.SyntaxKind.ImplementsKeyword);
    if (implClause !== undefined) {
      edits.push(makeEdit(modFile, implClause.getEnd(), 0, `, ${iface}`));
    } else {
      const extClause = targetCls.heritageClauses?.find(c => c.token === this.tsModule.SyntaxKind.ExtendsKeyword);
      const anchor = extClause !== undefined ? extClause.getEnd() : (targetCls.name as ts.Identifier).getEnd();
      edits.push(makeEdit(modFile, anchor, 0, ` implements ${iface}`));
    }
    return makeFix('cdiAddMissingImplementsClause', `Add 'implements ${iface}' to '${clsName}'`, edits);
  }

  private resolveOrInsertImport(
    sf: ts.SourceFile,
    filePath: string,
    modSpec: string,
    specText: string
  ): { readonly calleeText: string; readonly importEdit?: CdiIdeTextEdit } {
    let lastImport: ts.ImportDeclaration | undefined;
    let existingNamed: ts.NamedImports | undefined;
    for (const stmt of sf.statements) {
      if (this.tsModule.isImportDeclaration(stmt)) {
        lastImport = stmt;
        const clause = stmt.importClause;
        if (
          this.tsModule.isStringLiteral(stmt.moduleSpecifier) &&
          stmt.moduleSpecifier.text === modSpec &&
          clause !== undefined &&
          !clause.isTypeOnly &&
          clause.namedBindings !== undefined
        ) {
          const nb = clause.namedBindings;
          if (this.tsModule.isNamespaceImport(nb)) {
            return { calleeText: `${nb.name.text}.${specText}` };
          }
          for (const el of nb.elements) {
            if (!el.isTypeOnly && (el.propertyName ?? el.name).text === specText) {
              return { calleeText: el.name.text };
            }
          }
          existingNamed = nb;
        }
      }
    }
    if (existingNamed !== undefined) {
      const pos = (existingNamed.elements.at(-1) as ts.ImportSpecifier).getEnd();
      return { calleeText: specText, importEdit: makeEdit(filePath, pos, 0, `, ${specText}`) };
    }
    const ins =
      lastImport !== undefined
        ? `\nimport { ${specText} } from '${modSpec}';`
        : `import { ${specText} } from '${modSpec}';\n`;
    return { calleeText: specText, importEdit: makeEdit(filePath, lastImport?.getEnd() ?? 0, 0, ins) };
  }

  private removeItemEdit(sf: ts.SourceFile, fp: string, items: ts.NodeArray<ts.Node>, idx: number): CdiIdeTextEdit {
    if (idx < items.length - 1) {
      const start = items[idx].getStart(sf);
      return makeEdit(fp, start, items[idx + 1].getStart(sf) - start, '');
    }
    const prevEnd = items[idx - 1].getEnd();
    return makeEdit(fp, prevEnd, items[idx].getEnd() - prevEnd, '');
  }
}
