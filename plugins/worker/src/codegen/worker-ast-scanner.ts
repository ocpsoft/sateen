/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type { CdiDiagnosticLocation } from '@sateen/cdi';
import { WorkspaceFileScanner } from '@sateen/cdi/codegen';
import ts from 'typescript';
import {
  deriveWorkerSliceName,
  type RemoteWorkerMode,
  type WorkerFallbackMode,
  type WorkerKeepAlivePolicy
} from '../decorators';
import type {
  BroadcastMethodAstRecord,
  DiscoveredInterfaceRecord,
  InterfaceMethodRecord,
  RemoteWorkerAstRecord,
  ScannedWorkspaceWorkerMetadata,
  SerializableBeanAstRecord,
  SerializableCtorParamRecord,
  WorkerModuleFormat
} from './worker-codegen-models';

const FORBIDDEN_DTO_CLASS_DECORATORS = new Set<string>([
  'Singleton',
  'ApplicationScoped',
  'Dependent',
  'RequestScoped',
  'SessionScoped',
  'Scoped',
  'WorkerSessionScoped',
  'RemoteWorker',
  'Decorator',
  'Alternative',
  'Specializes'
]);

const FORBIDDEN_DTO_MEMBER_DECORATORS = new Set<string>([
  'Inject',
  'PostConstruct',
  'PreDestroy',
  'Produces',
  'Disposes',
  'Observes',
  'ObservesAsync'
]);

const FORBIDDEN_DTO_PARAM_DECORATORS = new Set<string>(['Inject', 'Named', 'Qualifier', 'Optional']);
export const FORBIDDEN_DTO_WRAPPER_TYPES = new Set<string>([
  'Provider',
  'AsyncProvider',
  'Event',
  'EventEmitter',
  'Instance'
]);

function createAstSpan(node: ts.Node, sf: ts.SourceFile): CdiDiagnosticLocation {
  const start = node.getStart(sf);
  return {
    filePath: sf.fileName,
    start,
    length: node.getEnd() - start
  };
}

function getDecoratorCallOrIdentName(
  dec: ts.Decorator
): { readonly name: string; readonly args: readonly ts.Expression[] } | undefined {
  const expr = dec.expression;
  if (ts.isIdentifier(expr)) {
    return { name: expr.text, args: [] };
  }
  if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)) {
    return { name: expr.expression.text, args: expr.arguments };
  }
  return undefined;
}

function typeNodeReferencesObservable(typeNode: ts.TypeNode | undefined): boolean {
  if (typeNode === undefined) {
    return false;
  }
  if (ts.isTypeReferenceNode(typeNode)) {
    const refName = ts.isIdentifier(typeNode.typeName) ? typeNode.typeName.text : typeNode.typeName.right.text;
    return refName === 'Observable';
  }
  return false;
}

function extractRootTypeIdentifier(typeNode: ts.TypeNode | undefined): string {
  if (typeNode === undefined) {
    return 'unknown';
  }
  if (ts.isTypeReferenceNode(typeNode)) {
    return ts.isIdentifier(typeNode.typeName) ? typeNode.typeName.text : typeNode.typeName.right.text;
  }
  return typeNode.getText().trim();
}

function parseRemoteWorkerOptionsObject(
  className: string,
  args: readonly ts.Expression[]
): {
  readonly sliceName: string;
  readonly mode: RemoteWorkerMode;
  readonly poolSize?: number;
  readonly maxConcurrentSessions?: number;
  readonly keepAlive?: WorkerKeepAlivePolicy;
  readonly fallback?: WorkerFallbackMode;
} {
  let sliceName = deriveWorkerSliceName(className);
  let mode: RemoteWorkerMode = 'singleton';
  let poolSize: number | undefined;
  let maxConcurrentSessions: number | undefined;
  let keepAlive: WorkerKeepAlivePolicy | undefined;
  let fallback: WorkerFallbackMode | undefined;

  const firstArg = args[0];
  if (firstArg !== undefined && ts.isObjectLiteralExpression(firstArg)) {
    for (const prop of firstArg.properties) {
      if (!(ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name))) {
        continue;
      }
      const key = prop.name.text;
      const val = prop.initializer;
      if (key === 'name' && ts.isStringLiteralLike(val)) {
        sliceName = deriveWorkerSliceName(val.text);
      } else if (key === 'mode' && ts.isStringLiteralLike(val)) {
        if (val.text === 'singleton' || val.text === 'pool' || val.text === 'stateful') {
          mode = val.text;
        }
      } else if (key === 'poolSize' && ts.isNumericLiteral(val)) {
        poolSize = Number(val.text);
      } else if (key === 'maxConcurrentSessions' && ts.isNumericLiteral(val)) {
        maxConcurrentSessions = Number(val.text);
      } else if (key === 'fallback' && ts.isStringLiteralLike(val)) {
        if (val.text === 'inline' || val.text === 'error') {
          fallback = val.text;
        }
      } else if (key === 'keepAlive') {
        if (ts.isStringLiteralLike(val) && (val.text === 'permanent' || val.text === 'per-call')) {
          keepAlive = val.text;
        } else if (ts.isObjectLiteralExpression(val)) {
          for (const nested of val.properties) {
            if (
              ts.isPropertyAssignment(nested) &&
              ts.isIdentifier(nested.name) &&
              nested.name.text === 'idleTimeoutMs' &&
              ts.isNumericLiteral(nested.initializer)
            ) {
              keepAlive = { idleTimeoutMs: Number(nested.initializer.text) };
            }
          }
        }
      }
    }
  }

  return {
    sliceName,
    mode,
    ...(poolSize !== undefined ? { poolSize } : {}),
    ...(maxConcurrentSessions !== undefined ? { maxConcurrentSessions } : {}),
    ...(keepAlive !== undefined ? { keepAlive } : {}),
    ...(fallback !== undefined ? { fallback } : {})
  };
}

/**
 * Resolves whether generated worker client stubs should target `'esm'` (`import.meta.url` + CJS fallback) or pure `'cjs'`.
 */
export function detectEffectiveWorkerModuleFormat(
  rootDir: string,
  configuredFormat: WorkerModuleFormat | undefined
): 'esm' | 'cjs' {
  if (configuredFormat === 'cjs' || configuredFormat === 'esm') {
    return configuredFormat;
  }
  const tsconfigPath = path.join(rootDir, 'tsconfig.json');
  if (!fs.existsSync(tsconfigPath)) {
    return 'esm';
  }
  const readResult = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(readResult.config, ts.sys, rootDir);
  return parsed.options.module === ts.ModuleKind.CommonJS ? 'cjs' : 'esm';
}

/**
 * Scans workspace source files and optional IDE unsaved file overlays for `@SerializableBean`, `@RemoteWorker`,
 * `@Broadcast`, `@ZeroCopy`, and `RemoteSessionFactory` contract declarations.
 */
export function scanWorkspaceWorkerAsts(
  rootDir: string,
  outputPath: string,
  options?: { readonly fileOverlays?: ReadonlyMap<string, string> }
): ScannedWorkspaceWorkerMetadata {
  const fileOverlays = options?.fileOverlays;
  const scanner = new WorkspaceFileScanner();
  const srcDir = path.join(rootDir, 'src');
  const diskPaths = fs.existsSync(srcDir) ? scanner.scanFiles([srcDir], { excludedFilePath: outputPath, rootDir }) : [];

  const allPathsSet = new Set<string>(diskPaths);
  if (fileOverlays !== undefined) {
    for (const overlayPath of fileOverlays.keys()) {
      if (!scanner.isExcludedSourceFile(overlayPath, { excludedFilePath: outputPath, rootDir })) {
        allPathsSet.add(overlayPath);
      }
    }
  }

  const sourceFiles = new Map<string, string>();
  const serializableBeans: SerializableBeanAstRecord[] = [];
  const remoteWorkers: RemoteWorkerAstRecord[] = [];
  const interfacesByName = new Map<string, DiscoveredInterfaceRecord>();
  const sessionFactoriesByPort = new Map<string, DiscoveredInterfaceRecord[]>();

  for (const filePath of [...allPathsSet].sort()) {
    const text = fileOverlays?.get(filePath) ?? fs.readFileSync(filePath, 'utf8');
    sourceFiles.set(filePath, text);
    const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);

    for (const stmt of sf.statements) {
      if (ts.isInterfaceDeclaration(stmt)) {
        const ifaceName = stmt.name.text;
        const methods: InterfaceMethodRecord[] = [];
        for (const member of stmt.members) {
          if (ts.isMethodSignature(member) && ts.isIdentifier(member.name)) {
            const firstParamIsObs =
              member.parameters.length > 0 && typeNodeReferencesObservable(member.parameters[0]?.type);
            methods.push({
              name: member.name.text,
              returnsObservable: firstParamIsObs || typeNodeReferencesObservable(member.type)
            });
          }
        }

        let statefulTargetPort: string | undefined;
        for (const clause of stmt.heritageClauses ?? []) {
          if (clause.token === ts.SyntaxKind.ExtendsKeyword) {
            for (const exprType of clause.types) {
              if (
                ts.isIdentifier(exprType.expression) &&
                exprType.expression.text === 'RemoteSessionFactory' &&
                exprType.typeArguments !== undefined &&
                exprType.typeArguments.length === 1
              ) {
                statefulTargetPort = extractRootTypeIdentifier(exprType.typeArguments[0]);
              }
            }
          }
        }

        const record: DiscoveredInterfaceRecord = {
          interfaceName: ifaceName,
          filePath,
          methods,
          ...(statefulTargetPort !== undefined ? { statefulTargetPort } : {})
        };
        interfacesByName.set(ifaceName, record);
        if (statefulTargetPort !== undefined) {
          let list = sessionFactoriesByPort.get(statefulTargetPort);
          if (list === undefined) {
            list = [];
            sessionFactoriesByPort.set(statefulTargetPort, list);
          }
          list.push(record);
        }
        continue;
      }

      if (!ts.isClassDeclaration(stmt) || stmt.name === undefined) {
        continue;
      }

      const className = stmt.name.text;
      const decorators = ts.getDecorators(stmt) ?? [];
      let isSerializable = false;
      let remoteWorkerDecArgs: readonly ts.Expression[] | undefined;
      const forbiddenClassDecorators: string[] = [];

      for (const dec of decorators) {
        const parsed = getDecoratorCallOrIdentName(dec);
        if (parsed === undefined) {
          continue;
        }
        if (parsed.name === 'SerializableBean') {
          isSerializable = true;
        } else if (parsed.name === 'RemoteWorker') {
          remoteWorkerDecArgs = parsed.args;
          forbiddenClassDecorators.push(parsed.name);
        } else if (FORBIDDEN_DTO_CLASS_DECORATORS.has(parsed.name)) {
          forbiddenClassDecorators.push(parsed.name);
        }
      }

      if (isSerializable) {
        const forbiddenMembers: Array<{ readonly description: string; readonly span: CdiDiagnosticLocation }> = [];
        const ctorParams: SerializableCtorParamRecord[] = [];

        for (const member of stmt.members) {
          const memberDecs = ts.canHaveDecorators(member) ? (ts.getDecorators(member) ?? []) : [];
          for (const mDec of memberDecs) {
            const parsed = getDecoratorCallOrIdentName(mDec);
            if (parsed !== undefined && FORBIDDEN_DTO_MEMBER_DECORATORS.has(parsed.name)) {
              forbiddenMembers.push({
                description: `@${parsed.name}() member`,
                span: createAstSpan(mDec, sf)
              });
            }
          }
          if (
            ts.isPropertyDeclaration(member) &&
            member.initializer !== undefined &&
            ts.isCallExpression(member.initializer) &&
            ts.isIdentifier(member.initializer.expression) &&
            member.initializer.expression.text === 'inject'
          ) {
            forbiddenMembers.push({
              description: 'inject() initializer',
              span: createAstSpan(member.initializer, sf)
            });
          }
          if (ts.isConstructorDeclaration(member)) {
            for (const param of member.parameters) {
              const paramDecs = ts.getDecorators(param) ?? [];
              const hasDiDecorator = paramDecs.some(d => {
                const p = getDecoratorCallOrIdentName(d);
                return p !== undefined && FORBIDDEN_DTO_PARAM_DECORATORS.has(p.name);
              });
              ctorParams.push({
                paramName: ts.isIdentifier(param.name) ? param.name.text : 'param',
                rawTypeName: extractRootTypeIdentifier(param.type),
                hasDiDecorator,
                span: createAstSpan(param, sf)
              });
            }
          }
        }

        serializableBeans.push({
          className,
          filePath,
          classSpan: createAstSpan(stmt.name, sf),
          forbiddenClassDecorators,
          forbiddenMemberDescriptions: forbiddenMembers,
          constructorParams: ctorParams
        });
      }

      if (remoteWorkerDecArgs !== undefined) {
        const workerOpts = parseRemoteWorkerOptionsObject(className, remoteWorkerDecArgs);
        const implementedInterfaces: string[] = [];
        for (const clause of stmt.heritageClauses ?? []) {
          if (clause.token === ts.SyntaxKind.ImplementsKeyword) {
            for (const exprType of clause.types) {
              if (ts.isIdentifier(exprType.expression)) {
                implementedInterfaces.push(exprType.expression.text);
              }
            }
          }
        }

        const zeroCopyMethods: string[] = [];
        const observableMethods: string[] = [];
        const broadcastMethods: BroadcastMethodAstRecord[] = [];

        for (const member of stmt.members) {
          if (!(ts.isMethodDeclaration(member) && ts.isIdentifier(member.name))) {
            continue;
          }
          const methodName = member.name.text;
          const firstParamObs =
            member.parameters.length > 0 && typeNodeReferencesObservable(member.parameters[0]?.type);
          if (firstParamObs || typeNodeReferencesObservable(member.type)) {
            observableMethods.push(methodName);
          }

          for (const mDec of ts.getDecorators(member) ?? []) {
            const parsed = getDecoratorCallOrIdentName(mDec);
            if (parsed === undefined) {
              continue;
            }
            if (parsed.name === 'ZeroCopy') {
              zeroCopyMethods.push(methodName);
            } else if (parsed.name === 'Broadcast' && parsed.args[0] !== undefined) {
              broadcastMethods.push({
                methodName,
                reducerExprText: parsed.args[0].getText(sf)
              });
            }
          }
        }

        remoteWorkers.push({
          className,
          filePath,
          ...workerOpts,
          implementedInterfaces,
          zeroCopyMethods,
          observableMethods,
          broadcastMethods
        });
      }
    }
  }

  return {
    sourceFiles,
    serializableBeans,
    remoteWorkers,
    interfacesByName,
    sessionFactoriesByPort
  };
}
