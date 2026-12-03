/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type {
  CdiAngularComponentPointcut,
  CdiAngularHostDirectiveConfig,
  ImportExtensionMode,
  ParsedSourceFile
} from '@sateen/cdi/codegen';
import ts from 'typescript';
import type { AngularTransformCatalog } from './angular-transform-catalog';
import { ComponentMethodInterceptorEmitter } from './component-method-interceptor-emitter';
import type { AngularConsumerImportBindings } from './inject-call-rewriter';

/**
 * Value import requirement recorded while weaving `@Component` `hostDirectives`.
 */
export type RequiredPointcutImport = {
  /**
   * Resolved module specifier (`'@acme/telemetry'` or `'../../telemetry/tracking.directive'`).
   */
  readonly moduleSpecifier: string;

  /**
   * Exported symbol name in `moduleSpecifier`.
   */
  readonly exportedName: string;
};

/**
 * Allocated local identifier and bound AST node returned for a {@link RequiredPointcutImport}.
 */
export type AllocatedPointcutImport = {
  /**
   * Collision-safe local identifier name in the consumer file.
   */
  readonly localName: string;

  /**
   * AST `Identifier` node bound to the value import declaration.
   */
  readonly identifier: ts.Identifier;
};

/**
 * Contextual options passed to {@link AngularComponentPointcutWeaver.weaveComponentClass}.
 */
export type WeaveComponentClassOptions = {
  /**
   * Original `ts.SourceFile` containing the class declaration.
   */
  readonly sourceFile: ts.SourceFile;

  /**
   * Consumer `.ts` file path.
   */
  readonly filePath: string;

  /**
   * Parsed syntax summary of the consumer `.ts` file.
   */
  readonly parsedFile: ParsedSourceFile;

  /**
   * Active `@Component` pointcut rules to evaluate.
   */
  readonly pointcuts: readonly CdiAngularComponentPointcut[];

  /**
   * Active import bindings and allocators for `@angular/core` and `@sateen/plugin-angular`.
   */
  readonly bindings: AngularConsumerImportBindings;

  /**
   * Allocates or reuses a collision-safe local identifier (plus bound AST `Identifier`) for a value import required by a pointcut.
   */
  readonly allocateValueImport: (request: RequiredPointcutImport) => AllocatedPointcutImport;

  /**
   * Optional import extension override for relative pointcut module specifiers.
   */
  readonly importExtension?: ImportExtensionMode;
};

/**
 * Outcome returned by {@link AngularComponentPointcutWeaver.weaveComponentClass}.
 */
export type WeaveComponentClassResult = {
  /**
   * Updated (or original) `ts.ClassDeclaration`.
   */
  readonly classNode: ts.ClassDeclaration;

  /**
   * True when at least one `hostDirective` or method interceptor wrapper was woven onto `classNode`.
   */
  readonly changed: boolean;
};

function normalizeToArray<ItemType>(value: ItemType | readonly ItemType[] | undefined): readonly ItemType[] {
  if (value === undefined) {
    return [];
  }
  return Array.isArray(value) ? (value as readonly ItemType[]) : [value as ItemType];
}

function compileGlobRegex(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  const escaped = normalized
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/^\*\*\//, '__LEADING_GLOBSTAR__')
    .replace(/\/\*\*$/g, '__TRAILING_GLOBSTAR__')
    .replace(/\/\*\*\//g, '__MID_GLOBSTAR__')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/__LEADING_GLOBSTAR__/g, '(?:.*/)?')
    .replace(/__TRAILING_GLOBSTAR__/g, '(?:/.*)?')
    .replace(/__MID_GLOBSTAR__/g, '/(?:.*/)?');
  return new RegExp(`^${escaped}$`);
}

function extractDecoratorName(decorator: ts.Decorator): string | undefined {
  const target = ts.isCallExpression(decorator.expression) ? decorator.expression.expression : decorator.expression;
  if (ts.isIdentifier(target)) {
    return target.text;
  }
  if (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression) && ts.isIdentifier(target.name)) {
    return `${target.expression.text}.${target.name.text}`;
  }
  return undefined;
}

function isAngularComponentDecorator(
  decorator: ts.Decorator,
  parsedFile: ParsedSourceFile
): decorator is ts.Decorator & { readonly expression: ts.CallExpression } {
  if (!ts.isCallExpression(decorator.expression)) {
    return false;
  }
  const callee = decorator.expression.expression;
  if (ts.isIdentifier(callee)) {
    const binding = parsedFile.imports.get(callee.text);
    return (
      binding?.moduleSpecifier === '@angular/core' && binding.importedName === 'Component' && binding.typeOnly !== true
    );
  }
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.name.text === 'Component') {
    const nsBinding = parsedFile.imports.get(callee.expression.text);
    return (
      nsBinding?.moduleSpecifier === '@angular/core' && nsBinding.importedName === '*' && nsBinding.typeOnly !== true
    );
  }
  return false;
}

/**
 * Evaluates declarative {@link CdiAngularComponentPointcut} rules against `@Component` classes to weave `hostDirectives`
 * and delegate matched methods to {@link ComponentMethodInterceptorEmitter}.
 */
export class AngularComponentPointcutWeaver {
  private readonly methodEmitter = new ComponentMethodInterceptorEmitter();

  /**
   * Creates an {@link AngularComponentPointcutWeaver}.
   *
   * @param catalog - Active transform catalog used to resolve relative pointcut module specifiers.
   */
  public constructor(private readonly catalog: AngularTransformCatalog) {}

  /**
   * Evaluates `options.pointcuts` on `classNode` and weaves any matching `hostDirectives` and method interceptors.
   *
   * @param classNode - Visited `ts.ClassDeclaration`.
   * @param options - File context, active pointcut rules, and import allocators.
   */
  public weaveComponentClass(
    classNode: ts.ClassDeclaration,
    options: WeaveComponentClassOptions
  ): WeaveComponentClassResult {
    if (options.pointcuts.length === 0 || classNode.name === undefined) {
      return { classNode, changed: false };
    }

    const modifiers = ts.getModifiers(classNode) ?? [];
    const decorators = ts.getDecorators(classNode) ?? [];
    const compDecorator = decorators.find(dec => isAngularComponentDecorator(dec, options.parsedFile));
    if (compDecorator === undefined) {
      return { classNode, changed: false };
    }
    const compMetaArg = compDecorator.expression.arguments[0];
    if (compMetaArg === undefined || !ts.isObjectLiteralExpression(compMetaArg)) {
      return { classNode, changed: false };
    }

    const matchedRules = options.pointcuts.filter(rule =>
      this.matchesPointcutRule(rule, classNode, decorators, options)
    );
    if (matchedRules.length === 0) {
      return { classNode, changed: false };
    }

    const hostDirectiveConfigs = matchedRules.flatMap(rule => rule.hostDirectives ?? []);
    const interceptorConfigs = matchedRules.flatMap(rule => rule.interceptors ?? []);

    let updatedCompDecorator: ts.Decorator = compDecorator;
    let hostDirectivesChanged = false;
    if (hostDirectiveConfigs.length > 0) {
      const wovenMeta = this.weaveHostDirectives(compMetaArg, hostDirectiveConfigs, options);
      if (wovenMeta.changed) {
        hostDirectivesChanged = true;
        updatedCompDecorator = ts.factory.updateDecorator(
          compDecorator,
          ts.factory.updateCallExpression(
            compDecorator.expression,
            compDecorator.expression.expression,
            compDecorator.expression.typeArguments,
            [wovenMeta.objectLiteral, ...compDecorator.expression.arguments.slice(1)]
          )
        );
      }
    }

    let updatedMembers: readonly ts.ClassElement[] = classNode.members;
    let methodsChanged = false;
    if (interceptorConfigs.length > 0) {
      const wovenMethods = this.methodEmitter.weaveClassMethods(classNode, {
        configs: interceptorConfigs,
        bindings: options.bindings
      });
      if (wovenMethods.changed) {
        methodsChanged = true;
        updatedMembers = wovenMethods.members;
      }
    }

    if (!(hostDirectivesChanged || methodsChanged)) {
      return { classNode, changed: false };
    }

    const nextDecorators = decorators.map(dec => (dec === compDecorator ? updatedCompDecorator : dec));
    const updatedClass = ts.factory.updateClassDeclaration(
      classNode,
      [...nextDecorators, ...modifiers],
      classNode.name,
      classNode.typeParameters,
      classNode.heritageClauses,
      updatedMembers
    );
    return { classNode: updatedClass, changed: true };
  }

  private matchesPointcutRule(
    rule: CdiAngularComponentPointcut,
    classNode: ts.ClassDeclaration,
    decorators: readonly ts.Decorator[],
    options: WeaveComponentClassOptions
  ): boolean {
    const posixFull = options.filePath.split(path.sep).join('/');
    const posixRel =
      this.catalog.options.rootDir !== undefined
        ? path.relative(this.catalog.options.rootDir, options.filePath).split(path.sep).join('/')
        : posixFull;

    for (const excludeGlob of normalizeToArray(rule.excludeFiles)) {
      const regex = compileGlobRegex(excludeGlob);
      if (regex.test(posixRel) || regex.test(posixFull)) {
        return false;
      }
    }

    const includeGlobs = normalizeToArray(rule.files);
    if (includeGlobs.length > 0) {
      const matchedFile = includeGlobs.some(glob => {
        const regex = compileGlobRegex(glob);
        return regex.test(posixRel) || regex.test(posixFull);
      });
      if (!matchedFile) {
        return false;
      }
    }

    const requiredDecorators = normalizeToArray(rule.decorators).map(d => (d.startsWith('@') ? d.slice(1) : d));
    if (requiredDecorators.length > 0) {
      const presentDecorators = new Set<string>();
      for (const dec of decorators) {
        const decName = extractDecoratorName(dec);
        if (decName !== undefined) {
          presentDecorators.add(decName);
          const dotIdx = decName.lastIndexOf('.');
          if (dotIdx !== -1) {
            presentDecorators.add(decName.slice(dotIdx + 1));
          }
        }
      }
      if (!requiredDecorators.some(req => presentDecorators.has(req))) {
        return false;
      }
    }

    const requiredSupertypes = normalizeToArray(rule.supertypes);
    if (requiredSupertypes.length > 0) {
      const presentSupertypes = new Set<string>();
      for (const clause of classNode.heritageClauses ?? []) {
        for (const heritageType of clause.types) {
          const baseText = heritageType.expression.getText(options.sourceFile).trim();
          presentSupertypes.add(baseText);
          const imported = options.parsedFile.imports.get(baseText);
          if (imported !== undefined) {
            presentSupertypes.add(imported.importedName);
          }
          presentSupertypes.add(heritageType.getText(options.sourceFile).trim());
        }
      }
      if (!requiredSupertypes.some(req => presentSupertypes.has(req))) {
        return false;
      }
    }

    return true;
  }

  private weaveHostDirectives(
    metaLiteral: ts.ObjectLiteralExpression,
    configs: readonly CdiAngularHostDirectiveConfig[],
    options: WeaveComponentClassOptions
  ): { readonly objectLiteral: ts.ObjectLiteralExpression; readonly changed: boolean } {
    const f = ts.factory;
    const existingPropIdx = metaLiteral.properties.findIndex(
      prop => ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === 'hostDirectives'
    );
    const existingProp =
      existingPropIdx !== -1 ? (metaLiteral.properties[existingPropIdx] as ts.PropertyAssignment) : undefined;
    const existingNames = new Set<string>();

    if (existingProp !== undefined && ts.isArrayLiteralExpression(existingProp.initializer)) {
      for (const el of existingProp.initializer.elements) {
        if (ts.isIdentifier(el)) {
          existingNames.add(el.text);
        } else if (ts.isObjectLiteralExpression(el)) {
          for (const sub of el.properties) {
            if (
              ts.isPropertyAssignment(sub) &&
              ts.isIdentifier(sub.name) &&
              sub.name.text === 'directive' &&
              ts.isIdentifier(sub.initializer)
            ) {
              existingNames.add(sub.initializer.text);
            }
          }
        }
      }
    }

    const addedElements: ts.Expression[] = [];
    for (const hd of configs) {
      if (this.catalog.isSamePointcutTargetFile(hd.from, { consumerFilePath: options.filePath })) {
        continue;
      }
      const modSpec = this.catalog.resolvePointcutModuleSpecifier(hd.from, {
        consumerFilePath: options.filePath,
        importExtension: options.importExtension
      });
      const localIdent = options.allocateValueImport({
        moduleSpecifier: modSpec,
        exportedName: hd.directive
      });
      if (existingNames.has(localIdent.localName)) {
        continue;
      }
      existingNames.add(localIdent.localName);

      const hasInputs = hd.inputs !== undefined && hd.inputs.length > 0;
      const hasOutputs = hd.outputs !== undefined && hd.outputs.length > 0;
      if (!(hasInputs || hasOutputs)) {
        addedElements.push(localIdent.identifier);
      } else {
        const objProps: ts.PropertyAssignment[] = [f.createPropertyAssignment('directive', localIdent.identifier)];
        if (hasInputs) {
          objProps.push(
            f.createPropertyAssignment(
              'inputs',
              f.createArrayLiteralExpression(
                (hd.inputs as readonly string[]).map(item => f.createStringLiteral(item)),
                false
              )
            )
          );
        }
        if (hasOutputs) {
          objProps.push(
            f.createPropertyAssignment(
              'outputs',
              f.createArrayLiteralExpression(
                (hd.outputs as readonly string[]).map(item => f.createStringLiteral(item)),
                false
              )
            )
          );
        }
        addedElements.push(f.createObjectLiteralExpression(objProps, false));
      }
    }

    if (addedElements.length === 0) {
      return { objectLiteral: metaLiteral, changed: false };
    }

    if (existingProp === undefined) {
      const hostProp = f.createPropertyAssignment(
        'hostDirectives',
        f.createArrayLiteralExpression(addedElements, false)
      );
      return {
        objectLiteral: f.createObjectLiteralExpression([...metaLiteral.properties, hostProp], true),
        changed: true
      };
    }

    const mergedInitializer = ts.isArrayLiteralExpression(existingProp.initializer)
      ? f.createArrayLiteralExpression([...existingProp.initializer.elements, ...addedElements], false)
      : f.createArrayLiteralExpression([f.createSpreadElement(existingProp.initializer), ...addedElements], false);
    const nextProps = metaLiteral.properties.map((prop, idx) =>
      idx === existingPropIdx ? f.updatePropertyAssignment(existingProp, existingProp.name, mergedInitializer) : prop
    );
    return {
      objectLiteral: f.updateObjectLiteralExpression(metaLiteral, nextProps),
      changed: true
    };
  }
}
