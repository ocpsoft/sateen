/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  type CdiContract,
  type CdiInstanceCandidate,
  type Constructable,
  type ContainerScope,
  type EventEmitter,
  type EventEmitterOptions,
  type EventMetadata,
  type HostInstantiationWrapper,
  type ObserverRegistrationOptions,
  type PluginContract,
  type QualifierInput,
  type RuntimePluginRegistration,
  runInScope
} from '@sateen/cdi';
import type {
  CdiMcpRuntimeMode,
  RuntimeBeanResolutionMetric,
  RuntimeContainerSnapshot,
  RuntimeEventTraceEntry,
  RuntimeProbeOptions,
  RuntimeScopeSnapshot
} from '../models';
import { resolveSafeSocketPath } from '../security/path-guard';
import { BoundedRingBuffer } from './bounded-ring-buffer';

const DEFAULT_BUFFER_CAPACITY = 100;
const DEFAULT_LONG_LIVED_CHILD_THRESHOLD_MS = 30_000;
const MAX_IPC_SNAPSHOT_BYTES = 4 * 1024 * 1024;

/**
 * Extended runtime probe options including leak-detection clock and threshold controls.
 */
export type RuntimeProbeOptionsWithThreshold = RuntimeProbeOptions & {
  /**
   * Duration threshold in milliseconds after which an open child scope is flagged in `leakReport.longLivedChildScopes` (defaults to `30000`).
   */
  readonly longLivedChildScopeThresholdMs?: number;

  /**
   * Monotonic millisecond clock function used for deterministic latency and age measurement.
   */
  readonly now?: () => number;
};

/**
 * Disposable handle wrapping an instrumented `ContainerScope` and optional local IPC snapshot channel.
 */
export interface RuntimeProbeHandle<
  ExternalsType extends object = Record<string, never>,
  OverridesType extends object = Record<string, never>
> extends AsyncDisposable {
  /**
   * Instrumented `ContainerScope` (or original unwrapped scope when `mode === 'disabled'`).
   */
  readonly scope: ContainerScope<ExternalsType, OverridesType>;

  /**
   * Active telemetry operating mode.
   */
  readonly mode: CdiMcpRuntimeMode;

  /**
   * Active local IPC channel path when cross-process inspection is enabled.
   */
  readonly socketPath?: string;

  /**
   * Captures a read-only point-in-time snapshot of scopes, cold/warm resolutions, events, and leak metrics.
   */
  snapshot(): RuntimeContainerSnapshot;

  /**
   * Closes and removes any open local IPC snapshot channel without disposing the underlying application container scope.
   */
  close(): Promise<void>;
}

type MutableBeanMetric = {
  readonly tokenLabel: string;
  readonly targetScope: string;
  readonly async: boolean;
  coldCount: number;
  warmHitCount: number;
  lastColdDurationMs: number;
};

type ScopeTelemetryRecord = {
  readonly scopeId: string;
  readonly scopeName: string;
  readonly parentScopeId?: string;
  readonly parentRecord?: ScopeTelemetryRecord;
  readonly createdAtMs: number;
  readonly createdAtIso: string;
  readonly externalKeys: readonly string[];
  readonly warmBeans: BoundedRingBuffer<string>;
  readonly warmBeanSeen: Set<string>;
  readonly registeredPlugins: BoundedRingBuffer<string>;
  disposed: boolean;
  disposedAtMs?: number;
  liveDependentCount: number;
  initDurationMs: number;
};

class ProbeTelemetryCoordinator {
  private nextScopeSeq = 1;
  private readonly activeScopes = new Map<string, ScopeTelemetryRecord>();
  private readonly recentlyDisposedScopes: BoundedRingBuffer<ScopeTelemetryRecord>;
  private readonly beanMetrics = new Map<string, MutableBeanMetric>();
  private readonly recentEvents: BoundedRingBuffer<RuntimeEventTraceEntry>;
  private readonly dependentOwners = new WeakMap<object, ScopeTelemetryRecord>();
  private readonly maxBufferEntries: number;
  private readonly longLivedThresholdMs: number;
  private readonly nowFn: () => number;
  private onMutation: (() => void) | undefined;

  public constructor(
    public readonly containerName: string,
    public readonly mode: 'dev' | 'production',
    options: RuntimeProbeOptionsWithThreshold
  ) {
    this.maxBufferEntries = Math.max(1, options.maxBufferEntries ?? DEFAULT_BUFFER_CAPACITY);
    this.longLivedThresholdMs = options.longLivedChildScopeThresholdMs ?? DEFAULT_LONG_LIVED_CHILD_THRESHOLD_MS;
    this.nowFn = options.now ?? (() => Date.now());
    this.recentlyDisposedScopes = new BoundedRingBuffer<ScopeTelemetryRecord>(this.maxBufferEntries);
    this.recentEvents = new BoundedRingBuffer<RuntimeEventTraceEntry>(this.maxBufferEntries);
  }

  public setMutationListener(listener: (() => void) | undefined): void {
    this.onMutation = listener;
  }

  public notifyMutated(): void {
    this.onMutation?.();
  }

  public now(): number {
    return this.nowFn();
  }

  public createScopeRecord(
    scopeName: string,
    externals: object,
    parentRecord?: ScopeTelemetryRecord
  ): ScopeTelemetryRecord {
    const scopeId = `scope-${this.nextScopeSeq}`;
    this.nextScopeSeq += 1;
    const nowMs = this.nowFn();
    const record: ScopeTelemetryRecord = {
      scopeId,
      scopeName,
      parentScopeId: parentRecord?.scopeId,
      parentRecord,
      createdAtMs: nowMs,
      createdAtIso: new Date(nowMs).toISOString(),
      externalKeys: Object.keys(externals).sort(),
      warmBeans: new BoundedRingBuffer<string>(this.maxBufferEntries),
      warmBeanSeen: new Set<string>(),
      registeredPlugins: new BoundedRingBuffer<string>(this.maxBufferEntries),
      disposed: false,
      liveDependentCount: 0,
      initDurationMs: 0
    };
    this.activeScopes.set(scopeId, record);
    this.notifyMutated();
    return record;
  }

  public findOwnerRecord(current: ScopeTelemetryRecord, targetScope: string): ScopeTelemetryRecord {
    let cursor: ScopeTelemetryRecord | undefined = current;
    while (cursor !== undefined && cursor.scopeName !== targetScope) {
      cursor = cursor.parentRecord;
    }
    return cursor ?? current;
  }

  public recordResolution(
    owner: ScopeTelemetryRecord,
    token: symbol | string,
    targetScope: string,
    isAsync: boolean,
    wasWarm: boolean,
    durationMs: number
  ): void {
    const tokenLabel = String(token);
    if (!owner.warmBeanSeen.has(tokenLabel)) {
      owner.warmBeanSeen.add(tokenLabel);
      owner.warmBeans.push(tokenLabel);
    }
    const metricKey = `${targetScope}:${isAsync ? 'async' : 'sync'}:${tokenLabel}`;
    let metric = this.beanMetrics.get(metricKey);
    if (metric === undefined) {
      if (this.beanMetrics.size >= this.maxBufferEntries * 4) {
        return;
      }
      metric = {
        tokenLabel,
        targetScope,
        async: isAsync,
        coldCount: 0,
        warmHitCount: 0,
        lastColdDurationMs: 0
      };
      this.beanMetrics.set(metricKey, metric);
    }
    if (wasWarm) {
      metric.warmHitCount += 1;
    } else {
      metric.coldCount += 1;
      metric.lastColdDurationMs = durationMs;
    }
    this.notifyMutated();
  }

  public trackDependent<BeanType>(record: ScopeTelemetryRecord, value: BeanType): void {
    if (typeof value === 'object' && value !== null && !this.dependentOwners.has(value)) {
      this.dependentOwners.set(value, record);
      record.liveDependentCount += 1;
      this.notifyMutated();
    }
  }

  public untrackDependent<BeanType>(value: BeanType): void {
    if (typeof value === 'object' && value !== null) {
      const owner = this.dependentOwners.get(value);
      if (owner !== undefined) {
        this.dependentOwners.delete(value);
        owner.liveDependentCount = Math.max(0, owner.liveDependentCount - 1);
        this.notifyMutated();
      }
    }
  }

  public recordEvent(
    channels: readonly string[],
    dispatchMode: 'sync' | 'async',
    firingScope: string,
    durationMs: number
  ): void {
    const nowMs = this.nowFn();
    this.recentEvents.push({
      channels,
      dispatchMode,
      firingScope,
      durationMs,
      timestampIso: new Date(nowMs).toISOString()
    });
    this.notifyMutated();
  }

  public markDisposed(record: ScopeTelemetryRecord): void {
    if (record.disposed) {
      return;
    }
    record.disposed = true;
    record.disposedAtMs = this.nowFn();
    record.liveDependentCount = 0;
    this.activeScopes.delete(record.scopeId);
    this.recentlyDisposedScopes.push(record);
    this.notifyMutated();
  }

  public snapshot(): RuntimeContainerSnapshot {
    const nowMs = this.nowFn();
    const redact = this.mode === 'production';

    const toScopeSnapshot = (rec: ScopeTelemetryRecord): RuntimeScopeSnapshot => {
      const endMs = rec.disposedAtMs ?? nowMs;
      return {
        scopeId: rec.scopeId,
        scopeName: rec.scopeName,
        parentScopeId: rec.parentScopeId,
        disposed: rec.disposed,
        createdAtIso: rec.createdAtIso,
        ageMs: Math.max(0, endMs - rec.createdAtMs),
        warmBeans: rec.warmBeans.toArray(),
        liveDependentInstances: rec.liveDependentCount,
        initDurationMs: rec.initDurationMs,
        registeredPlugins: rec.registeredPlugins.toArray(),
        externalKeys: redact ? undefined : rec.externalKeys
      };
    };

    const activeScopes = [...this.activeScopes.values()].map(toScopeSnapshot);
    const recentlyDisposedScopes = this.recentlyDisposedScopes.toArray().map(toScopeSnapshot);
    const beanMetrics: RuntimeBeanResolutionMetric[] = [...this.beanMetrics.values()]
      .map(m => ({ ...m }))
      .sort((left, right) => right.lastColdDurationMs - left.lastColdDurationMs);

    const longLivedChildScopes: {
      readonly scopeId: string;
      readonly scopeName: string;
      readonly ageMs: number;
    }[] = [];
    let totalLiveDependentInstances = 0;

    for (const snap of activeScopes) {
      totalLiveDependentInstances += snap.liveDependentInstances;
      if (snap.parentScopeId !== undefined && snap.ageMs >= this.longLivedThresholdMs) {
        longLivedChildScopes.push({
          scopeId: snap.scopeId,
          scopeName: snap.scopeName,
          ageMs: snap.ageMs
        });
      }
    }

    return {
      containerName: this.containerName,
      mode: this.mode,
      externalsRedacted: redact,
      activeScopes,
      recentlyDisposedScopes,
      beanMetrics,
      recentEvents: this.recentEvents.toArray(),
      leakReport: {
        longLivedChildScopes,
        totalLiveDependentInstances
      }
    };
  }
}

class InstrumentedContainerScope<
  ExternalsType extends object = Record<string, never>,
  OverridesType extends object = Record<string, never>
> implements ContainerScope<ExternalsType, OverridesType>
{
  public constructor(
    private readonly delegate: ContainerScope<ExternalsType, OverridesType>,
    private readonly coordinator: ProbeTelemetryCoordinator,
    private readonly record: ScopeTelemetryRecord
  ) {}

  public get externals(): ExternalsType {
    return this.delegate.externals;
  }

  public get overrides(): OverridesType | undefined {
    return this.delegate.overrides;
  }

  public get scopeName(): string {
    return this.delegate.scopeName;
  }

  public get abortSignal(): AbortSignal {
    return this.delegate.abortSignal;
  }

  public onChildScopeCreated(listener: (childScope: ContainerScope<object, object>) => void): () => void {
    return this.delegate.onChildScopeCreated(listener);
  }

  public hasScope(targetScope: string): boolean {
    return this.delegate.hasScope(targetScope);
  }

  public hasInstance(token: symbol | string, targetScope = 'singleton'): boolean {
    return this.delegate.hasInstance(token, targetScope);
  }

  public getOrCreate<BeanType>(
    token: symbol | string,
    factory: (scope: ContainerScope<ExternalsType, OverridesType>) => BeanType,
    targetScope = 'singleton'
  ): BeanType {
    const wasWarm = this.delegate.hasInstance(token, targetScope);
    const start = this.coordinator.now();
    const resolved = this.delegate.getOrCreate(token, () => factory(this), targetScope);
    const duration = Math.max(0, this.coordinator.now() - start);
    const owner = this.coordinator.findOwnerRecord(this.record, targetScope);
    this.coordinator.recordResolution(owner, token, targetScope, false, wasWarm, duration);
    return resolved;
  }

  public async getOrCreateAsync<BeanType>(
    token: symbol | string,
    factory: (scope: ContainerScope<ExternalsType, OverridesType>) => Promise<BeanType>,
    targetScope = 'singleton'
  ): Promise<BeanType> {
    const wasWarm = this.delegate.hasInstance(token, targetScope);
    const start = this.coordinator.now();
    const resolved = await this.delegate.getOrCreateAsync(token, () => factory(this), targetScope);
    const duration = Math.max(0, this.coordinator.now() - start);
    const owner = this.coordinator.findOwnerRecord(this.record, targetScope);
    this.coordinator.recordResolution(owner, token, targetScope, true, wasWarm, duration);
    return resolved;
  }

  public trackDependentInstance<BeanType>(factory: () => BeanType): BeanType {
    const instance = this.delegate.trackDependentInstance(factory);
    this.coordinator.trackDependent(this.record, instance);
    return instance;
  }

  public async trackDependentInstanceAsync<BeanType>(factory: () => Promise<BeanType>): Promise<BeanType> {
    const instance = await this.delegate.trackDependentInstanceAsync(factory);
    this.coordinator.trackDependent(this.record, instance);
    return instance;
  }

  public async destroyInstance<BeanType>(instance: BeanType): Promise<void> {
    this.coordinator.untrackDependent(instance);
    await this.delegate.destroyInstance(instance);
  }

  public registerInit(callback: () => Promise<void> | void): void {
    this.delegate.registerInit(() => {
      const start = this.coordinator.now();
      const result = callback();
      if (result !== undefined && typeof (result as PromiseLike<void>).then === 'function') {
        return result.then(() => {
          this.record.initDurationMs += Math.max(0, this.coordinator.now() - start);
          this.coordinator.notifyMutated();
        });
      }
      this.record.initDurationMs += Math.max(0, this.coordinator.now() - start);
      this.coordinator.notifyMutated();
    });
  }

  public registerDisposable(callback: () => Promise<void> | void): void {
    this.delegate.registerDisposable(callback);
  }

  public registerObserver<PayloadType>(
    eventKey: string,
    listener: (
      event: PayloadType,
      firingScope: ContainerScope<ExternalsType, OverridesType>,
      metadata: EventMetadata
    ) => Promise<void> | void,
    priority?: number,
    options?: ObserverRegistrationOptions
  ): void {
    this.delegate.registerObserver(eventKey, listener, priority, options);
  }

  public getEventEmitter<PayloadType>(
    eventKeys: string | readonly string[],
    options?: EventEmitterOptions
  ): EventEmitter<PayloadType> {
    const channels = typeof eventKeys === 'string' ? [eventKeys] : [...eventKeys];
    const wrapEmitter = <CurrentPayload>(target: EventEmitter<CurrentPayload>): EventEmitter<CurrentPayload> => ({
      fire: (event: CurrentPayload): void => {
        const start = this.coordinator.now();
        target.fire(event);
        this.coordinator.recordEvent(channels, 'sync', this.scopeName, Math.max(0, this.coordinator.now() - start));
      },
      fireAsync: async (event: CurrentPayload): Promise<void> => {
        const start = this.coordinator.now();
        await target.fireAsync(event);
        this.coordinator.recordEvent(channels, 'async', this.scopeName, Math.max(0, this.coordinator.now() - start));
      },
      select: (<SubPayload extends CurrentPayload = CurrentPayload>(
        ...args: readonly (QualifierInput | Constructable<SubPayload> | CdiContract<SubPayload>)[]
      ): EventEmitter<SubPayload> =>
        wrapEmitter<SubPayload>(
          (target.select as (...selArgs: readonly unknown[]) => EventEmitter<SubPayload>)(...args)
        )) as EventEmitter<CurrentPayload>['select']
    });
    return wrapEmitter(this.delegate.getEventEmitter<PayloadType>(eventKeys, options));
  }

  public async registerPlugin<PluginType extends object>(
    contract: PluginContract<PluginType> | string,
    registration: RuntimePluginRegistration<PluginType, ContainerScope<ExternalsType, OverridesType>>
  ): Promise<PluginType> {
    const contractName = typeof contract === 'string' ? contract : contract.typeName;
    const label = registration.qualifier !== undefined ? `${contractName}@${registration.qualifier}` : contractName;
    this.record.registeredPlugins.push(label);
    this.coordinator.notifyMutated();
    return this.delegate.registerPlugin(contract, registration);
  }

  public getPlugins<PluginType>(
    contract: PluginContract<PluginType> | string,
    qualifier?: string
  ): readonly PluginType[] {
    return this.delegate.getPlugins(contract, qualifier);
  }

  public getPluginCandidates<PluginType>(typeName: string): readonly CdiInstanceCandidate<PluginType>[] {
    return this.delegate.getPluginCandidates(typeName);
  }

  public createChildScope<ChildExternalsType extends object = ExternalsType>(
    scopeName: string,
    childExternals?: ChildExternalsType
  ): ContainerScope<ChildExternalsType, OverridesType> {
    const childDelegate = this.delegate.createChildScope(scopeName, childExternals);
    const childRecord = this.coordinator.createScopeRecord(scopeName, childDelegate.externals, this.record);
    return new InstrumentedContainerScope<ChildExternalsType, OverridesType>(
      childDelegate,
      this.coordinator,
      childRecord
    );
  }

  public async runScope<ChildExternalsType extends object = ExternalsType, ResultType = void>(
    scopeName: string,
    externalsOrCallback:
      | ChildExternalsType
      | undefined
      | ((scope: ContainerScope<ExternalsType, OverridesType>) => Promise<ResultType> | ResultType),
    maybeCallback?: (scope: ContainerScope<ChildExternalsType, OverridesType>) => Promise<ResultType> | ResultType
  ): Promise<ResultType> {
    const isTwoArg = typeof externalsOrCallback === 'function';
    const childExternals = isTwoArg ? undefined : (externalsOrCallback as ChildExternalsType | undefined);
    const callback = (isTwoArg ? externalsOrCallback : maybeCallback) as (
      scope: ContainerScope<ChildExternalsType, OverridesType>
    ) => Promise<ResultType> | ResultType;
    const childScope = this.createChildScope<ChildExternalsType>(scopeName, childExternals);
    try {
      return await runInScope(childScope, async () => {
        const result = await callback(childScope);
        await childScope.init();
        return result;
      });
    } finally {
      await childScope.dispose();
    }
  }

  public setHostInstantiationWrapper(wrapper: HostInstantiationWrapper | undefined): void {
    this.delegate.setHostInstantiationWrapper(wrapper);
  }

  public runInHostContext<ResultType>(factory: () => ResultType): ResultType {
    return this.delegate.runInHostContext(factory);
  }

  public flushSyncInits(): void {
    this.delegate.flushSyncInits();
  }

  public async init(): Promise<void> {
    await this.delegate.init();
  }

  public async dispose(): Promise<void> {
    await this.delegate.dispose();
    this.coordinator.markDisposed(this.record);
  }

  public async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}

function resolveEffectiveMode(explicitMode?: CdiMcpRuntimeMode): CdiMcpRuntimeMode {
  if (explicitMode !== undefined) {
    return explicitMode;
  }
  return process.env.NODE_ENV === 'production' ? 'disabled' : 'dev';
}

type BuiltInternalProbe<ExternalsType extends object, OverridesType extends object> = {
  readonly handle: RuntimeProbeHandle<ExternalsType, OverridesType>;
  readonly coordinator?: ProbeTelemetryCoordinator;
};

function buildInternalProbe<ExternalsType extends object, OverridesType extends object>(
  scope: ContainerScope<ExternalsType, OverridesType>,
  options: Omit<RuntimeProbeOptionsWithThreshold, 'socketPath'>
): BuiltInternalProbe<ExternalsType, OverridesType> {
  const mode = resolveEffectiveMode(options.mode);
  const containerName = options.containerName ?? 'AppContainer';
  const noopClose = async (): Promise<void> => {};

  if (mode === 'disabled') {
    return {
      handle: {
        scope,
        mode: 'disabled',
        snapshot(): RuntimeContainerSnapshot {
          return {
            containerName,
            mode: 'disabled',
            externalsRedacted: true,
            activeScopes: [],
            recentlyDisposedScopes: [],
            beanMetrics: [],
            recentEvents: [],
            leakReport: {
              longLivedChildScopes: [],
              totalLiveDependentInstances: 0
            }
          };
        },
        close: noopClose,
        [Symbol.asyncDispose]: noopClose
      }
    };
  }

  const coordinator = new ProbeTelemetryCoordinator(containerName, mode, options);
  const rootRecord = coordinator.createScopeRecord(scope.scopeName, scope.externals);
  const wrapped: ContainerScope<ExternalsType, OverridesType> = new InstrumentedContainerScope(
    scope,
    coordinator,
    rootRecord
  );

  return {
    coordinator,
    handle: {
      scope: wrapped,
      mode,
      snapshot: () => coordinator.snapshot(),
      close: noopClose,
      [Symbol.asyncDispose]: noopClose
    }
  };
}

/**
 * Attaches a synchronous in-process telemetry probe to `scope` (without opening a cross-process IPC channel).
 *
 * @param scope - Root `ContainerScope` to instrument.
 * @param options - Operating mode, buffer bounds, and threshold options.
 */
export function attachMcpRuntimeProbeSync<
  ExternalsType extends object = Record<string, never>,
  OverridesType extends object = Record<string, never>
>(
  scope: ContainerScope<ExternalsType, OverridesType>,
  options: Omit<RuntimeProbeOptionsWithThreshold, 'socketPath'> = {}
): RuntimeProbeHandle<ExternalsType, OverridesType> {
  return buildInternalProbe(scope, options).handle;
}

/**
 * Attaches a telemetry probe to `scope` and optionally publishes atomic, owner-only (`0o600`) local IPC snapshots to `socketPath`.
 *
 * @param scope - Root `ContainerScope` to instrument.
 * @param options - Operating mode, buffer bounds, and optional `socketPath`.
 */
export async function attachMcpRuntimeProbe<
  ExternalsType extends object = Record<string, never>,
  OverridesType extends object = Record<string, never>
>(
  scope: ContainerScope<ExternalsType, OverridesType>,
  options: RuntimeProbeOptionsWithThreshold = {}
): Promise<RuntimeProbeHandle<ExternalsType, OverridesType>> {
  const { handle, coordinator } = buildInternalProbe(scope, options);
  if (options.socketPath === undefined || coordinator === undefined) {
    return handle;
  }

  const resolvedChannelPath = resolveSafeSocketPath(options.socketPath, options.rootDir);
  fs.mkdirSync(path.dirname(resolvedChannelPath), { recursive: true });

  let closed = false;
  const syncChannelSnapshot = (): void => {
    const tempPath = `${resolvedChannelPath}.tmp-${process.pid}`;
    const serialized = `${JSON.stringify(coordinator.snapshot())}\n`;
    fs.writeFileSync(tempPath, serialized, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tempPath, resolvedChannelPath);
  };

  coordinator.setMutationListener(syncChannelSnapshot);
  syncChannelSnapshot();

  const closeChannel = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    coordinator.setMutationListener(undefined);
    if (fs.existsSync(resolvedChannelPath)) {
      fs.unlinkSync(resolvedChannelPath);
    }
  };

  return {
    scope: handle.scope,
    mode: handle.mode,
    socketPath: resolvedChannelPath,
    snapshot: () => handle.snapshot(),
    close: closeChannel,
    [Symbol.asyncDispose]: closeChannel
  };
}

/**
 * Reads a running local `ContainerRuntimeProbe` IPC snapshot channel and returns its {@link RuntimeContainerSnapshot}.
 *
 * @param socketPath - Local IPC snapshot file path configured on `attachMcpRuntimeProbe`.
 * @param rootDir - Optional allowed root directory when `socketPath` is relative.
 * @param maxSnapshotBytes - Maximum allowed snapshot file size in bytes (defaults to 4 MiB).
 */
export async function queryRuntimeProbeSocket(
  socketPath: string,
  rootDir?: string,
  maxSnapshotBytes = MAX_IPC_SNAPSHOT_BYTES
): Promise<RuntimeContainerSnapshot> {
  const resolvedChannelPath = resolveSafeSocketPath(socketPath, rootDir);
  if (!fs.existsSync(resolvedChannelPath)) {
    throw new Error(`Runtime probe IPC channel '${resolvedChannelPath}' does not exist or is closed.`);
  }
  const stat = fs.statSync(resolvedChannelPath);
  if (stat.size > maxSnapshotBytes) {
    throw new Error('Runtime probe IPC snapshot exceeded maximum frame size.');
  }
  const raw = fs.readFileSync(resolvedChannelPath, 'utf8');
  return JSON.parse(raw.trim()) as RuntimeContainerSnapshot;
}
