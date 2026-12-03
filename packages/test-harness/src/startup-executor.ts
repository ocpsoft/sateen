/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type BeanScope,
  type CdiContract,
  CdiDeploymentError,
  type ConcreteConstructor,
  type Constructable,
  type ContainerScope,
  createStartupCoordinator,
  getBeanMetadata,
  readContractMetadata,
  type StartupCoordinator,
  type StartupErrorHandler,
  type StartupMetadataRecord,
  type StartupPhaseHandler,
  type StartupRegistrationDescriptor
} from '@sateen/cdi';
import type { ResolvedBeanNode, SymbolId } from '@sateen/cdi/codegen';
import type { BeanInstanceEngine } from './deployment-lookup';
import type { TestDeployment } from './index';

type RootScope = ContainerScope<Record<string, unknown>, Record<string, never>>;

/**
 * Resolved `@Startup()` coordinator and startup-managed bean IDs wired for a `TestDeployment`.
 */
export type TestDeploymentStartupWiring = {
  /**
   * Bean `SymbolId`s managed by the startup coordinator (excluded from unconditional eager singleton instantiation).
   */
  readonly startupBeanIds: ReadonlySet<SymbolId>;

  /**
   * Configured {@link StartupCoordinator} when at least one `@Startup` task exists in the deployment.
   */
  readonly coordinator?: StartupCoordinator;
};

async function activateBeanById<ResultType>(
  engine: BeanInstanceEngine,
  beanId: SymbolId,
  scope: ContainerScope<object, object>
): Promise<ResultType> {
  const bean = engine.graph.beans.get(beanId) as ResolvedBeanNode;
  const rootScope = scope as RootScope;
  if (bean.asyncOnly) {
    return (await engine.resolveBeanAsync(beanId, rootScope)) as ResultType;
  }
  const instance = engine.resolveBean(beanId, rootScope) as ResultType;
  scope.flushSyncInits();
  await scope.init();
  return instance;
}

function hasPrototypeMethod(ctor: ConcreteConstructor | undefined, methodName: string): boolean {
  return ctor !== undefined && typeof (ctor.prototype as Readonly<Record<string, unknown>>)[methodName] === 'function';
}

function readRuntimeStartup(engine: BeanInstanceEngine, bean: ResolvedBeanNode): StartupMetadataRecord | undefined {
  const baseSymbolId =
    bean.producer !== undefined
      ? (engine.graph.beans.get(bean.producer.hostBeanId) as ResolvedBeanNode).baseSymbolId
      : bean.baseSymbolId;
  const ctor = engine.ctorByBaseSymbolId.get(baseSymbolId);
  if (ctor === undefined) {
    return undefined;
  }
  const meta = getBeanMetadata(ctor);
  if (meta === undefined) {
    return undefined;
  }
  if (bean.producer !== undefined) {
    const producerName = bean.producer.memberName;
    return meta.producerMembers.find(member => member.memberName === producerName)?.startup;
  }
  return meta.startup;
}

type NormalizedStartupInput = {
  readonly beanId: SymbolId;
  readonly beanName: string;
  readonly scopeName: BeanScope;
  readonly phase: string;
  readonly priority: number;
  readonly lazy: boolean;
  readonly delayMs?: number;
  readonly timeoutMs?: number;
  readonly onEventChannelKey?: string;
  readonly options?: Readonly<Record<string, unknown>>;
};

function createRegistrationDescriptor(
  engine: BeanInstanceEngine,
  input: NormalizedStartupInput
): StartupRegistrationDescriptor {
  return {
    beanName: input.beanName,
    scopeName: input.scopeName,
    phase: input.phase,
    priority: input.priority,
    lazy: input.lazy,
    ...(input.delayMs !== undefined ? { delayMs: input.delayMs } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.onEventChannelKey !== undefined ? { onEventChannelKey: input.onEventChannelKey } : {}),
    ...(input.options !== undefined ? { options: input.options } : {}),
    activate: scope => activateBeanById(engine, input.beanId, scope)
  };
}

/**
 * Builds the {@link TestDeploymentStartupWiring} for `engine`, honoring both compile-time `ValidatedBeanGraph.startupTasks`
 * descriptors and runtime `@Startup()` / `defineStartup()` metadata.
 *
 * @param engine - Active in-memory bean execution engine.
 */
export function buildTestDeploymentStartupWiring(engine: BeanInstanceEngine): TestDeploymentStartupWiring {
  const startupBeanIds = new Set<SymbolId>();
  const tasks: StartupRegistrationDescriptor[] = [];

  for (const graphTask of engine.graph.startupTasks ?? []) {
    startupBeanIds.add(graphTask.beanId);
    const parsedOptions =
      graphTask.optionsLiteralJson !== undefined
        ? (JSON.parse(graphTask.optionsLiteralJson) as Readonly<Record<string, unknown>>)
        : undefined;
    tasks.push(
      createRegistrationDescriptor(engine, {
        beanId: graphTask.beanId,
        beanName: graphTask.beanName,
        scopeName: graphTask.scope,
        phase: graphTask.phase,
        priority: graphTask.priority,
        lazy: graphTask.lazy,
        delayMs: graphTask.delayMs,
        timeoutMs: graphTask.timeoutMs,
        onEventChannelKey: graphTask.onEventChannelKey,
        options: parsedOptions
      })
    );
  }

  for (const beanId of engine.graph.topologicalOrder) {
    if (startupBeanIds.has(beanId)) {
      continue;
    }
    const bean = engine.graph.beans.get(beanId) as ResolvedBeanNode;
    const runtimeStartup = readRuntimeStartup(engine, bean);
    if (runtimeStartup === undefined) {
      continue;
    }
    if (bean.scope === 'dependent') {
      throw new CdiDeploymentError(
        'INVALID_STARTUP_CONFIGURATION',
        `Bean '${bean.readableName}' cannot combine @Startup() with @Dependent() scope.`
      );
    }
    startupBeanIds.add(beanId);
    tasks.push(
      createRegistrationDescriptor(engine, {
        beanId,
        beanName: bean.readableName,
        scopeName: bean.scope,
        phase: runtimeStartup.phase,
        priority: bean.priority,
        lazy: bean.lazy,
        delayMs: runtimeStartup.delayMs,
        timeoutMs: runtimeStartup.timeoutMs,
        onEventChannelKey: runtimeStartup.onEventChannelKey,
        options: runtimeStartup.options
      })
    );
  }

  if (tasks.length === 0) {
    return { startupBeanIds };
  }

  const phaseHandlers: Record<
    string,
    (scope: ContainerScope<object, object>) => StartupPhaseHandler<never> | Promise<StartupPhaseHandler<never>>
  > = {};

  for (const [phaseKey, handlerBeanId] of engine.graph.startupPhaseHandlers ?? []) {
    startupBeanIds.add(handlerBeanId);
    phaseHandlers[phaseKey] = scope => activateBeanById<StartupPhaseHandler<never>>(engine, handlerBeanId, scope);
  }

  let resolvedErrorHandlerId = engine.graph.startupErrorHandlerBeanId;
  if (resolvedErrorHandlerId !== undefined) {
    startupBeanIds.add(resolvedErrorHandlerId);
  }

  for (const beanId of engine.graph.topologicalOrder) {
    const bean = engine.graph.beans.get(beanId) as ResolvedBeanNode;
    const ctor = engine.ctorByBaseSymbolId.get(bean.baseSymbolId);
    if (
      typeof bean.mapKey === 'string' &&
      phaseHandlers[bean.mapKey] === undefined &&
      hasPrototypeMethod(ctor, 'schedule')
    ) {
      startupBeanIds.add(beanId);
      phaseHandlers[bean.mapKey] = scope => activateBeanById<StartupPhaseHandler<never>>(engine, beanId, scope);
    }
    if (resolvedErrorHandlerId === undefined && hasPrototypeMethod(ctor, 'handleStartupError')) {
      resolvedErrorHandlerId = beanId;
      startupBeanIds.add(beanId);
    }
  }

  const errorBeanId = resolvedErrorHandlerId;
  return {
    startupBeanIds,
    coordinator: createStartupCoordinator({
      tasks,
      phaseHandlers,
      ...(errorBeanId !== undefined
        ? {
            resolveErrorHandler: scope => activateBeanById<StartupErrorHandler>(engine, errorBeanId, scope)
          }
        : {})
    })
  };
}

/**
 * Instantiates or resolves a single `.addRoots(...)` target against `deployment` during `TestDeploymentBuilder.boot()`.
 *
 * @param engine - Active in-memory bean execution engine.
 * @param deployment - Live root deployment handle.
 * @param target - Root bean constructor or `CdiContract` token.
 */
export async function activateTestDeploymentRoot(
  engine: BeanInstanceEngine,
  deployment: TestDeployment,
  target: Constructable<unknown> | CdiContract<unknown>
): Promise<void> {
  const contractMeta = readContractMetadata(target);
  const rawName = contractMeta !== undefined ? contractMeta.contractName : target.name;
  const targetName = rawName.startsWith('_') ? rawName.slice(1) : rawName;
  const isAsyncTarget = [...engine.graph.beans.values()].some(
    bean => bean.asyncOnly && bean.exposedTypeNames.includes(targetName)
  );
  if (isAsyncTarget) {
    await deployment.getAsync(target);
    return;
  }
  deployment.get(target);
}
