/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CdiDiagnosticLocation } from '@sateen/cdi';
import type { RemoteWorkerMode, WorkerFallbackMode, WorkerKeepAlivePolicy } from '../decorators';

/**
 * Target JavaScript module format used when emitting `cdi-container.worker-client.gen.ts` worker URL expressions.
 *
 * - `'auto'`: Inspects `tsconfig.json` `compilerOptions.module` (`'cjs'` when `CommonJS`, otherwise `'esm'`).
 * - `'esm'`: Emits bundler-compatible `new Worker(new URL('...', import.meta.url), { type: 'module' })` guarded by `isDirectWorkerBaseUrl` with `resolveWorkerScriptUrl` fallback.
 * - `'cjs'`: Omits `import.meta` completely (`tsc --module commonjs` safe), resolving via `resolveWorkerScriptUrl` and `__filename`.
 */
export type WorkerModuleFormat = 'auto' | 'esm' | 'cjs';

/**
 * Compile-time configuration block under `CdiConfig.plugins.worker`.
 */
export type CdiWorkerPluginConfig = {
  /**
   * Enables `@RemoteWorker` single-pass client/host code generation and `NON_SERIALIZABLE_WORKER_BEAN` validation (defaults to `true`).
   */
  readonly enabled?: boolean;

  /**
   * Controls whether generated worker client stubs emit ESM `import.meta.url` with CJS fallback (`'esm'`),
   * pure CommonJS `__filename` resolution (`'cjs'`), or auto-detect from `tsconfig.json` (`'auto'`, default).
   */
  readonly moduleFormat?: WorkerModuleFormat;
};

declare module '@sateen/cdi/codegen' {
  interface CdiPluginConfigs {
    /**
     * Optional `@sateen/plugin-worker` compile-time extension configuration.
     */
    readonly worker?: CdiWorkerPluginConfig;
  }
}

/**
 * Options accepted by `WorkerCdiExtension` and `createWorkerCdiExtension`.
 */
export type WorkerCdiExtensionOptions = {
  /**
   * Whether the extension is enabled (defaults to `true`).
   */
  readonly enabled?: boolean;

  /**
   * Optional explicit project root directory override.
   */
  readonly rootDir?: string;

  /**
   * Optional `.gen.ts` output path override.
   */
  readonly outputPath?: string;

  /**
   * Optional read-only flag skipping `.gen.ts` disk writes (automatically set during `sateen check` and `ts-plugin`).
   */
  readonly readOnlyCheck?: boolean;

  /**
   * Optional module format override (`'auto'` by default).
   */
  readonly moduleFormat?: WorkerModuleFormat;
};

export type SerializableCtorParamRecord = {
  readonly paramName: string;
  readonly rawTypeName: string;
  readonly hasDiDecorator: boolean;
  readonly span: CdiDiagnosticLocation;
};

export type SerializableBeanAstRecord = {
  readonly className: string;
  readonly filePath: string;
  readonly classSpan: CdiDiagnosticLocation;
  readonly forbiddenClassDecorators: readonly string[];
  readonly forbiddenMemberDescriptions: readonly {
    readonly description: string;
    readonly span: CdiDiagnosticLocation;
  }[];
  readonly constructorParams: readonly SerializableCtorParamRecord[];
};

export type BroadcastMethodAstRecord = {
  readonly methodName: string;
  readonly reducerExprText: string;
};

export type RemoteWorkerAstRecord = {
  readonly className: string;
  readonly filePath: string;
  readonly sliceName: string;
  readonly mode: RemoteWorkerMode;
  readonly poolSize?: number;
  readonly maxConcurrentSessions?: number;
  readonly keepAlive?: WorkerKeepAlivePolicy;
  readonly fallback?: WorkerFallbackMode;
  readonly implementedInterfaces: readonly string[];
  readonly zeroCopyMethods: readonly string[];
  readonly observableMethods: readonly string[];
  readonly broadcastMethods: readonly BroadcastMethodAstRecord[];
};

export type InterfaceMethodRecord = {
  readonly name: string;
  readonly returnsObservable: boolean;
};

export type DiscoveredInterfaceRecord = {
  readonly interfaceName: string;
  readonly filePath: string;
  readonly methods: readonly InterfaceMethodRecord[];
  readonly statefulTargetPort?: string;
};

export type ScannedWorkspaceWorkerMetadata = {
  readonly sourceFiles: ReadonlyMap<string, string>;
  readonly serializableBeans: readonly SerializableBeanAstRecord[];
  readonly remoteWorkers: readonly RemoteWorkerAstRecord[];
  readonly interfacesByName: ReadonlyMap<string, DiscoveredInterfaceRecord>;
  readonly sessionFactoriesByPort: ReadonlyMap<string, readonly DiscoveredInterfaceRecord[]>;
};
