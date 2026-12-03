/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { ServiceProviderDescriptor } from '@sateen/cdi/codegen';
import type {
  DiscoveredInterfaceRecord,
  RemoteWorkerAstRecord,
  ScannedWorkspaceWorkerMetadata,
  SerializableBeanAstRecord
} from './worker-codegen-models';

export function formatRelativeWorkerImport(fromDir: string, targetFilePath: string, extSuffix: string): string {
  const withoutTs = targetFilePath.replace(/\.ts$/u, '');
  let rel = path.relative(fromDir, withoutTs).split(path.sep).join('/');
  if (!rel.startsWith('../')) {
    rel = `./${rel}`;
  }
  return `${rel}${extSuffix}`;
}

function resolveStubIdentity(
  rw: RemoteWorkerAstRecord,
  scan: ScannedWorkspaceWorkerMetadata
): {
  readonly primaryPortType: string;
  readonly stubClassName: string;
  readonly factories: readonly DiscoveredInterfaceRecord[];
} {
  const firstInterface = rw.implementedInterfaces[0];
  const primaryPortType = firstInterface ?? 'Record<string, never>';
  const sanitizedSlice = rw.sliceName.replace(/[^a-zA-Z0-9]/gu, '');
  if (rw.mode === 'stateful') {
    const factories = firstInterface !== undefined ? (scan.sessionFactoriesByPort.get(firstInterface) ?? []) : [];
    const base = factories[0]?.interfaceName ?? `${firstInterface ?? sanitizedSlice}SessionFactory`;
    return { primaryPortType, stubClassName: `${base}ClientStub`, factories };
  }
  return {
    primaryPortType,
    stubClassName: `${firstInterface ?? sanitizedSlice}ClientStub`,
    factories: []
  };
}

function renderWorkerSpawnProperties(workerModuleSpec: string, moduleFormat: 'esm' | 'cjs'): string {
  if (moduleFormat === 'cjs') {
    return [
      '    requiresGlobalWorker: true,',
      `    resolveScriptUrl: () => resolveWorkerScriptUrl('${workerModuleSpec}', { cjsFilename: typeof __filename === 'string' ? __filename : undefined }),`,
      `    workerFactory: () => new Worker(resolveWorkerScriptUrl('${workerModuleSpec}', { cjsFilename: typeof __filename === 'string' ? __filename : undefined }), { type: 'module' })`
    ].join('\n');
  }

  return [
    '    requiresGlobalWorker: true,',
    `    resolveScriptUrl: () => resolveWorkerScriptUrl('${workerModuleSpec}', import.meta.url, { cjsFilename: typeof __filename === 'string' ? __filename : undefined }),`,
    `    workerFactory: () => isDirectWorkerBaseUrl(import.meta.url) ? new Worker(new URL('${workerModuleSpec}', import.meta.url), { type: 'module' }) : new Worker(resolveWorkerScriptUrl('${workerModuleSpec}', import.meta.url, { cjsFilename: typeof __filename === 'string' ? __filename : undefined }), { type: 'module' })`
  ].join('\n');
}

/**
 * Synthesizes an isolated `cdi-<slice>.worker.gen.ts` host entrypoint wrapping `baseContainerCode` with `attachWorkerHost`.
 */
export function composeWorkerEntrypointSource(
  baseContainerCode: string,
  options: {
    readonly outputDir: string;
    readonly extSuffix: string;
    readonly sliceWorkers: readonly RemoteWorkerAstRecord[];
    readonly serializableBeans: readonly SerializableBeanAstRecord[];
  }
): string {
  const { outputDir, extSuffix, sliceWorkers, serializableBeans } = options;
  const extraImports: string[] = [
    "import { attachWorkerHost, type WorkerEndpointLike, type WorkerHostSubscription } from '@sateen/plugin-worker';"
  ];

  const dtoByFile = new Map<string, string[]>();
  for (const dto of serializableBeans) {
    let list = dtoByFile.get(dto.filePath);
    if (list === undefined) {
      list = [];
      dtoByFile.set(dto.filePath, list);
    }
    list.push(dto.className);
  }
  const dtoClassIdentifiers: string[] = [];
  for (const [dtoFile, names] of dtoByFile.entries()) {
    const spec = formatRelativeWorkerImport(outputDir, dtoFile, extSuffix);
    const uniqueNames = [...new Set(names)].sort();
    dtoClassIdentifiers.push(...uniqueNames);
    extraImports.push(`import { ${uniqueNames.join(', ')} } from '${spec}';`);
  }

  const bindingEntries = sliceWorkers.map(rw => {
    const zeroCopyList = rw.zeroCopyMethods.map(m => `'${m}'`).join(', ');
    if (rw.mode === 'stateful') {
      const maxProp =
        rw.maxConcurrentSessions !== undefined ? `\n      maxConcurrentSessions: ${rw.maxConcurrentSessions},` : '';
      return `    {
      targetName: '${rw.sliceName}',
      mode: 'stateful',${maxProp}
      zeroCopyMethods: [${zeroCopyList}],
      resolveSession: async sessionScope => {
        const typedScope = sessionScope as WorkerSliceScope;
        const instance = resolve${rw.className}(typedScope);
        await typedScope.init();
        return instance;
      }
    }`;
    }
    return `    {
      targetName: '${rw.sliceName}',
      mode: '${rw.mode}',
      zeroCopyMethods: [${zeroCopyList}],
      resolveSingleton: () => resolve${rw.className}(container.scope)
    }`;
  });

  const dtoKeepAliveLine = dtoClassIdentifiers.length > 0 ? `\nvoid [${dtoClassIdentifiers.join(', ')}];\n` : '\n';

  const hostFooter = `${dtoKeepAliveLine}
export async function bootWorkerHostOnEndpoint(endpoint: WorkerEndpointLike): Promise<WorkerHostSubscription> {
  const container = await bootstrapWorkerSliceContainer();
  const subscription = attachWorkerHost(container, endpoint, [
${bindingEntries.join(',\n')}
  ]);
  return {
    async dispose(): Promise<void> {
      await subscription.dispose();
      await container.dispose();
    }
  };
}

const maybeDedicatedWorkerGlobal = globalThis as {
  readonly DedicatedWorkerGlobalScope?: abstract new () => unknown;
};
if (
  typeof maybeDedicatedWorkerGlobal.DedicatedWorkerGlobalScope === 'function' &&
  globalThis instanceof maybeDedicatedWorkerGlobal.DedicatedWorkerGlobalScope
) {
  void bootWorkerHostOnEndpoint(globalThis as unknown as WorkerEndpointLike);
}
`;

  return `${extraImports.join('\n')}\n${baseContainerCode.trimEnd()}\n${hostFooter}`;
}

/**
 * Synthesizes `cdi-container.worker-client.gen.ts` main-thread `@Singleton` proxy stubs with ESM, CommonJS/Jest, and Capacitor URL support.
 */
export function synthesizeClientStubModule(
  scan: ScannedWorkspaceWorkerMetadata,
  options: {
    readonly outputDir: string;
    readonly extSuffix: string;
    readonly moduleFormat: 'esm' | 'cjs';
  }
): string {
  const { outputDir, extSuffix, moduleFormat } = options;
  const needsSessionFactory = scan.remoteWorkers.some(w => w.mode === 'stateful');
  const needsStandardClient = scan.remoteWorkers.some(w => w.mode !== 'stateful');

  const pluginImports: string[] = [];
  if (needsSessionFactory) {
    pluginImports.push('createRemoteSessionFactory');
  }
  if (needsStandardClient) {
    pluginImports.push('createRemoteWorkerClient');
  }
  if (moduleFormat === 'esm') {
    pluginImports.push('isDirectWorkerBaseUrl');
  }
  pluginImports.push('resolveWorkerScriptUrl');

  const lines: string[] = [
    "import { PreDestroy, Singleton } from '@sateen/cdi';",
    `import { ${pluginImports.join(', ')} } from '@sateen/plugin-worker';`
  ];

  const typeImportsByFile = new Map<string, Set<string>>();
  const addTypeImport = (filePath: string, symbolName: string): void => {
    let set = typeImportsByFile.get(filePath);
    if (set === undefined) {
      set = new Set();
      typeImportsByFile.set(filePath, set);
    }
    set.add(symbolName);
  };

  for (const rw of scan.remoteWorkers) {
    for (const ifaceName of rw.implementedInterfaces) {
      const ifaceRec = scan.interfacesByName.get(ifaceName);
      if (ifaceRec !== undefined) {
        addTypeImport(ifaceRec.filePath, ifaceRec.interfaceName);
      }
      if (rw.mode === 'stateful') {
        for (const facRec of scan.sessionFactoriesByPort.get(ifaceName) ?? []) {
          addTypeImport(facRec.filePath, facRec.interfaceName);
        }
      }
    }
  }

  for (const [filePath, names] of [...typeImportsByFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const spec = formatRelativeWorkerImport(outputDir, filePath, extSuffix);
    lines.push(`import type { ${[...names].sort().join(', ')} } from '${spec}';`);
  }

  const dtoByFile = new Map<string, Set<string>>();
  for (const dto of scan.serializableBeans) {
    let set = dtoByFile.get(dto.filePath);
    if (set === undefined) {
      set = new Set();
      dtoByFile.set(dto.filePath, set);
    }
    set.add(dto.className);
  }
  const dtoNames: string[] = [];
  for (const [dtoFile, names] of [...dtoByFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const spec = formatRelativeWorkerImport(outputDir, dtoFile, extSuffix);
    const sorted = [...names].sort();
    dtoNames.push(...sorted);
    lines.push(`import { ${sorted.join(', ')} } from '${spec}';`);
  }

  lines.push('');
  lines.push('declare const __filename: string | undefined;');
  lines.push('');
  if (dtoNames.length > 0) {
    lines.push(`void [${dtoNames.join(', ')}];`);
    lines.push('');
  }

  for (const rw of scan.remoteWorkers) {
    const workerModuleSpec = `./cdi-${rw.sliceName}.worker.gen${extSuffix}`;
    const { primaryPortType, stubClassName, factories } = resolveStubIdentity(rw, scan);
    const ifaceMeta = scan.interfacesByName.get(primaryPortType);

    const obsSet = new Set<string>(rw.observableMethods);
    for (const m of ifaceMeta?.methods ?? []) {
      if (m.returnsObservable) {
        obsSet.add(m.name);
      }
    }
    const obsLiteral = [...obsSet].map(m => `'${m}'`).join(', ');
    const zcLiteral = rw.zeroCopyMethods.map(m => `'${m}'`).join(', ');
    const spawnBlock = renderWorkerSpawnProperties(workerModuleSpec, moduleFormat);

    if (rw.mode === 'stateful') {
      const implementsClause =
        factories.length > 0 ? ` implements ${factories.map(f => f.interfaceName).join(', ')}` : '';
      lines.push('@Singleton()');
      lines.push(`export class ${stubClassName}${implementsClause} {`);
      lines.push(`  private readonly sessionFactory = createRemoteSessionFactory<${primaryPortType}>({`);
      lines.push(`    targetName: '${rw.sliceName}',`);
      lines.push(`    observableMethods: [${obsLiteral}],`);
      lines.push(`    zeroCopyMethods: [${zcLiteral}],`);
      lines.push(spawnBlock);
      lines.push('  });');
      lines.push('');
      lines.push('  public openSession() {');
      lines.push('    return this.sessionFactory.openSession();');
      lines.push('  }');
      lines.push('');
      lines.push('  @PreDestroy()');
      lines.push('  public async disposeWorkerSessions(): Promise<void> {');
      lines.push('    await this.sessionFactory.dispose();');
      lines.push('  }');
      lines.push('}');
      lines.push('');
      continue;
    }

    const implementsClause =
      rw.implementedInterfaces.length > 0 ? ` implements ${rw.implementedInterfaces.join(', ')}` : '';
    const poolLine = rw.poolSize !== undefined ? `\n    poolSize: ${rw.poolSize},` : '';
    const keepAliveLine =
      rw.keepAlive !== undefined
        ? `\n    keepAlive: ${typeof rw.keepAlive === 'string' ? `'${rw.keepAlive}'` : `{ idleTimeoutMs: ${rw.keepAlive.idleTimeoutMs} }`},`
        : '';
    const fallbackLine = rw.fallback !== undefined ? `\n    fallback: '${rw.fallback}',` : '';
    const broadcastLine =
      rw.broadcastMethods.length > 0
        ? `\n    broadcastReducers: { ${rw.broadcastMethods.map(b => `${b.methodName}: ${b.reducerExprText}`).join(', ')} },`
        : '';

    lines.push('@Singleton()');
    lines.push(`export class ${stubClassName}${implementsClause} {`);
    lines.push(`  private readonly client = createRemoteWorkerClient<${primaryPortType}>({`);
    lines.push(
      `    targetName: '${rw.sliceName}',\n    mode: '${rw.mode}',${poolLine}${keepAliveLine}${fallbackLine}${broadcastLine}`
    );
    lines.push(`    observableMethods: [${obsLiteral}],`);
    lines.push(`    zeroCopyMethods: [${zcLiteral}],`);
    lines.push(spawnBlock);
    lines.push('  });');

    for (const method of ifaceMeta?.methods ?? []) {
      lines.push('');
      lines.push(
        `  public ${method.name}(...args: Parameters<${primaryPortType}['${method.name}']>): ReturnType<${primaryPortType}['${method.name}']> {`
      );
      lines.push(`    return this.client.proxy.${method.name}(...args);`);
      lines.push('  }');
    }

    lines.push('');
    lines.push('  @PreDestroy()');
    lines.push('  public async disposeWorkerClient(): Promise<void> {');
    lines.push('    await this.client.dispose();');
    lines.push('  }');
    lines.push('}');
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * Builds `ServiceProviderDescriptor` bindings registering generated worker client stubs in the main-thread CDI graph.
 */
export function buildClientServiceDescriptors(
  scan: ScannedWorkspaceWorkerMetadata,
  options: {
    readonly rootDir: string;
    readonly clientFromRoot: string;
  }
): readonly ServiceProviderDescriptor[] {
  const { rootDir, clientFromRoot } = options;
  const out: ServiceProviderDescriptor[] = [];

  for (const rw of scan.remoteWorkers) {
    const { stubClassName, factories } = resolveStubIdentity(rw, scan);
    if (rw.mode === 'stateful') {
      out.push({
        implementation: stubClassName,
        from: clientFromRoot,
        scope: 'singleton',
        provides: factories.map(fac => ({
          typeName: fac.interfaceName,
          from: formatRelativeWorkerImport(rootDir, fac.filePath, '')
        }))
      });
      continue;
    }

    out.push({
      implementation: stubClassName,
      from: clientFromRoot,
      scope: 'singleton',
      provides: rw.implementedInterfaces.map(ifaceName => {
        const ifaceRec = scan.interfacesByName.get(ifaceName);
        return ifaceRec !== undefined
          ? { typeName: ifaceName, from: formatRelativeWorkerImport(rootDir, ifaceRec.filePath, '') }
          : ifaceName;
      })
    });
  }

  return out;
}
