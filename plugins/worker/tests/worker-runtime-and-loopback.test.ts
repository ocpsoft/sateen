/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { MessageChannel } from 'node:worker_threads';
import { CdiDeploymentError } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { firstValueFrom, from, Observable, Subject, throwError, toArray } from 'rxjs';
import { describe, expect, it } from 'vitest';
import {
  adaptWorkerEndpoint,
  attachWorkerHost,
  BinaryArena,
  BinaryArenaReader,
  Broadcast,
  createRemoteSessionFactory,
  createRemoteWorkerClient,
  createWorkerBuffer,
  decodeWirePayload,
  deriveWorkerSliceName,
  encodeWirePayload,
  extractTransferables,
  getAllBroadcastReducers,
  getMethodBroadcastReducer,
  getRemoteWorkerMetadata,
  getSerializableBeanTypeId,
  getZeroCopyMethods,
  hasZeroCopyMethod,
  isWorkerWireFrame,
  RemoteWorker,
  registerValueCodec,
  SerializableBean,
  StringTable,
  transfer,
  type WorkerClock,
  WorkerCrashedError,
  type WorkerEndpointLike,
  WorkerSessionLimitError,
  WorkerUnavailableError,
  ZeroCopy
} from '../src/index';
import { createWorkerLoopbackBridge } from '../src/testing';
import {
  ComputeQuotaValue,
  computeQuotaValueCodec,
  DocumentSearchCatalog,
  DocumentSearchWorkerBean,
  DocumentSearchWorkerPort,
  EditorWorkspaceSessionBean,
  type EditorWorkspaceSessionPort,
  SessionAuditLedger,
  ShardedSearchWorkerBean,
  type ShardedSearchWorkerPort,
  UnboundedNoteSessionBean,
  type UnboundedNoteSessionPort,
  WorkerAuditCounter,
  WorkerAuditInterceptor,
  WorkerDomainError,
  WorkspaceAnalysisReport,
  WorkspaceSnapshot
} from './fixtures/worker-fixtures';

class ManualWorkerClock implements WorkerClock {
  private nextHandle = 1;
  private readonly timers = new Map<number, { readonly callback: () => void; readonly delayMs: number }>();

  public setTimeout(callback: () => void, delayMs: number): unknown {
    const id = this.nextHandle++;
    this.timers.set(id, { callback, delayMs });
    return id;
  }

  public clearTimeout(handle: unknown): void {
    if (typeof handle === 'number') {
      this.timers.delete(handle);
    }
  }

  public get activeTimerCount(): number {
    return this.timers.size;
  }

  public flushAll(): void {
    const entries = [...this.timers.entries()];
    this.timers.clear();
    for (const [, timer] of entries) {
      timer.callback();
    }
  }
}

describe('@sateen/plugin-worker runtime, memory, serialization, and loopback harness', () => {
  describe('SerializableBean, ValueCodec, and structured Error wire hydration', () => {
    it('rehydrates @SerializableBean prototypes, custom ValueCodecs, and Error subclasses across structuredClone while leaving untagged TypedArrays untouched', () => {
      // HMR-idempotent re-registration of the same class constructor and codec
      SerializableBean('WorkspaceSnapshot')(WorkspaceSnapshot);
      registerValueCodec(computeQuotaValueCodec);
      expect(getSerializableBeanTypeId(WorkspaceSnapshot)).toBe('WorkspaceSnapshot');

      // Collision rejection when a distinct constructor claims an existing typeId
      class CollidingWorkspaceSnapshot {}
      expect(() => SerializableBean('WorkspaceSnapshot')(CollidingWorkspaceSnapshot)).toThrow(CdiDeploymentError);
      expect(() =>
        registerValueCodec({
          typeId: 'ComputeQuotaValue',
          target: CollidingWorkspaceSnapshot,
          toWire: () => [0, 0] as const,
          fromWire: () => new CollidingWorkspaceSnapshot()
        })
      ).toThrow(CdiDeploymentError);

      // Default class-name typeId registration when explicit typeId is omitted
      @SerializableBean()
      class ImplicitlyNamedValue {
        public constructor(public readonly count: number) {}
        public doubled(): number {
          return this.count * 2;
        }
      }
      expect(getSerializableBeanTypeId(ImplicitlyNamedValue)).toBe('ImplicitlyNamedValue');

      const rawTypedArray = new Float32Array([1.5, 2.5, 3.5]);
      expect(encodeWirePayload(rawTypedArray)).toBe(rawTypedArray);
      expect(decodeWirePayload(rawTypedArray)).toBe(rawTypedArray);

      const originalPayload = {
        snapshot: new WorkspaceSnapshot('Workspace-1', new Uint8Array([2, 4, 6]), new Set(['alpha', 'cluster'])),
        quota: new ComputeQuotaValue(3, 5),
        implicit: new ImplicitlyNamedValue(7),
        lookup: new Map<string, ImplicitlyNamedValue>([['primary', new ImplicitlyNamedValue(11)]]),
        nestedList: [new ImplicitlyNamedValue(9)],
        domainErr: new WorkerDomainError('Invalid manifest', 'MANIFEST_LIMIT'),
        plainErr: Object.assign(new TypeError('Bad token'), { detailCode: 42 }),
        createdAt: new Date('2026-05-01T00:00:00.000Z')
      };

      const clonedWire = structuredClone(encodeWirePayload(originalPayload));
      const hydrated = decodeWirePayload(clonedWire) as typeof originalPayload;

      expect(hydrated.snapshot).toBeInstanceOf(WorkspaceSnapshot);
      expect(hydrated.snapshot.averageLoadWeight()).toBe(4);
      expect(hydrated.snapshot.tags.has('alpha')).toBe(true);
      expect(hydrated.quota).toBeInstanceOf(ComputeQuotaValue);
      expect(hydrated.quota.total()).toBe(8);
      expect(hydrated.implicit).toBeInstanceOf(ImplicitlyNamedValue);
      expect(hydrated.implicit.doubled()).toBe(14);
      expect(hydrated.lookup.get('primary')?.doubled()).toBe(22);
      expect(hydrated.nestedList[0]?.doubled()).toBe(18);
      expect(hydrated.domainErr).toBeInstanceOf(WorkerDomainError);
      expect(hydrated.domainErr.errorCode).toBe('MANIFEST_LIMIT');
      expect(hydrated.plainErr).toBeInstanceOf(Error);
      expect((hydrated.plainErr as Error & { detailCode?: number }).detailCode).toBe(42);
      expect(hydrated.createdAt).toBeInstanceOf(Date);
    });
  });

  describe('Zero-copy Transferable extraction, createWorkerBuffer, BinaryArena, and StringTable', () => {
    it('deduplicates shared ArrayBuffer slabs across multiple TypedArray views and skips SharedArrayBuffer and detached buffers', async () => {
      const sharedBackingSlab = new ArrayBuffer(64);
      const headerView = new Uint32Array(sharedBackingSlab, 0, 4);
      const floatView = new Float32Array(sharedBackingSlab, 16, 8);
      const dataView = new DataView(sharedBackingSlab, 48, 16);

      const sharedMem = new SharedArrayBuffer(32);
      const sharedMemView = new Uint8Array(sharedMem);

      const toDetach = new ArrayBuffer(16);
      const channel = new MessageChannel();
      channel.port1.postMessage(toDetach, [toDetach]);
      channel.port1.close();
      channel.port2.close();
      expect(toDetach.byteLength).toBe(0);

      const payload = transfer({
        headerView,
        floatView,
        dataView,
        sharedMemView,
        detached: toDetach
      });

      const transferList = extractTransferables(payload);
      expect(transferList).toHaveLength(1);
      expect(transferList[0]).toBe(sharedBackingSlab);

      const liveEmptyBuf = new ArrayBuffer(0);
      expect(extractTransferables(transfer({ empty: liveEmptyBuf }))).toEqual([liveEmptyBuf]);

      const explicitBuf = new ArrayBuffer(8);
      const explicitPayload = transfer({ label: 'manual' }, [explicitBuf]);
      expect(extractTransferables(explicitPayload)).toEqual([explicitBuf]);
      expect(extractTransferables('primitive-string', { autoScan: true })).toEqual([]);
    });

    it('allocates SharedArrayBuffer when cross-origin isolated and falls back to ArrayBuffer when disabled or non-isolated', () => {
      const sharedAlloc = createWorkerBuffer(128, { crossOriginIsolated: true });
      expect(sharedAlloc.shared).toBe(true);
      expect(sharedAlloc.buffer).toBeInstanceOf(SharedArrayBuffer);
      expect(sharedAlloc.bytes.byteLength).toBe(128);

      const fallbackAlloc = createWorkerBuffer(128, { crossOriginIsolated: false });
      expect(fallbackAlloc.shared).toBe(false);
      expect(fallbackAlloc.buffer).toBeInstanceOf(ArrayBuffer);
      expect(fallbackAlloc.bytes.byteLength).toBe(128);

      const forcedUnshared = createWorkerBuffer(64, { preferShared: false });
      expect(forcedUnshared.shared).toBe(false);
      expect(forcedUnshared.buffer).toBeInstanceOf(ArrayBuffer);
    });

    it('packs columnar binary records and interned UTF-8 strings via BinaryArena and StringTable', () => {
      const strings = new StringTable();
      const alphaId = strings.intern('Alpha Cluster');
      const betaId = strings.intern('Beta Node');
      expect(strings.intern('Alpha Cluster')).toBe(alphaId);
      expect(strings.size).toBe(2);
      expect(strings.get(betaId)).toBe('Beta Node');
      expect(() => strings.get(99)).toThrow(RangeError);

      const encodedStrings = strings.encode();
      const decodedStrings = StringTable.decode(encodedStrings);
      expect(decodedStrings.size).toBe(2);
      expect(decodedStrings.get(alphaId)).toBe('Alpha Cluster');
      expect(decodedStrings.get(betaId)).toBe('Beta Node');

      const arena = new BinaryArena(16);
      const flagOffset = arena.writeU8(7);
      const idOffset = arena.writeU32(alphaId);
      const priceOffset = arena.writeF64(19999.5);
      const strSlice = arena.writeBytes(encodedStrings);
      expect(arena.byteLength).toBeGreaterThan(16);

      const transferableSlab = arena.toTransferableBuffer();
      const reader = new BinaryArenaReader(new Uint8Array(transferableSlab));
      expect(reader.readU8(flagOffset)).toBe(7);
      expect(reader.readU32(idOffset)).toBe(alphaId);
      expect(reader.readF64(priceOffset)).toBe(19999.5);
      const embeddedTable = StringTable.decode(reader.readBytes(strSlice.offset, strSlice.length));
      expect(embeddedTable.get(betaId)).toBe('Beta Node');
    });
  });

  describe('Multiplexed Promise RPC, zero-copy detachment, and RxJS Observable streaming via createWorkerLoopbackBridge', () => {
    it('multiplexes concurrent Promise RPCs out-of-order, detaches @ZeroCopy ArrayBuffers, and rehydrates @SerializableBean responses and Errors', async () => {
      expect(getRemoteWorkerMetadata(DocumentSearchWorkerBean)?.name).toBe('document-search');
      expect(hasZeroCopyMethod(DocumentSearchWorkerBean, 'scoreSlab')).toBe(true);
      expect(typeof getMethodBroadcastReducer(ShardedSearchWorkerBean, 'warmupCatalog')).toBe('function');

      await using workerDeployment = await TestDeployment.create()
        .addClasses(DocumentSearchWorkerBean, DocumentSearchCatalog, WorkerAuditInterceptor, WorkerAuditCounter)
        .boot();

      await using bridge = createWorkerLoopbackBridge(workerDeployment);
      const client = bridge.createClient<DocumentSearchWorkerPort>(DocumentSearchWorkerBean);

      const slowWorkspace = new WorkspaceSnapshot('SlowWorkspace', new Uint8Array([3, 5]), new Set(['alpha']));
      const fastWorkspace = new WorkspaceSnapshot('FastWorkspace', new Uint8Array([1, 1]), new Set(['beta']));

      const completionOrder: string[] = [];
      const [slowReport, fastReport] = await Promise.all([
        client.analyzeWorkspace(slowWorkspace, new ComputeQuotaValue(2, 3), 35).then(res => {
          completionOrder.push(res.workspaceId);
          return res;
        }),
        client.analyzeWorkspace(fastWorkspace, new ComputeQuotaValue(1, 0), 0).then(res => {
          completionOrder.push(res.workspaceId);
          return res;
        })
      ]);

      expect(completionOrder).toEqual(['FastWorkspace', 'SlowWorkspace']);
      expect(slowReport).toBeInstanceOf(WorkspaceAnalysisReport);
      expect(slowReport.summaryLabel()).toBe('SlowWorkspace:3:5');
      expect(fastReport.summaryLabel()).toBe('FastWorkspace:1:1');
      expect(slowReport.workerInstanceId).toBe(fastReport.workerInstanceId);
      expect(slowReport.interceptedCalls).toBeGreaterThanOrEqual(1);

      // Genuine ArrayBuffer detachment across MessageChannel via @ZeroCopy()
      const weights = new Float32Array([10, 20, 30]);
      const rawWeightsBuffer = weights.buffer;
      expect(rawWeightsBuffer.byteLength).toBe(12);
      const doubled = await client.scoreSlab(weights);
      expect(rawWeightsBuffer.byteLength).toBe(0);
      expect([...doubled]).toEqual([20, 40, 60]);

      // Structured WorkerDomainError propagation
      await expect(client.failWithDomainError('Illegal workspace quota')).rejects.toThrow(WorkerDomainError);
      try {
        await client.failWithDomainError('Illegal workspace quota');
      } catch (err) {
        expect(err).toBeInstanceOf(WorkerDomainError);
        expect((err as WorkerDomainError).errorCode).toBe('DOMAIN_FAILURE');
      }
    });

    it('separates upstream INPUT_COMPLETE half-close from downstream STREAM_CANCEL teardown on RxJS Observable streams', async () => {
      await using workerDeployment = await TestDeployment.create()
        .addClasses(DocumentSearchWorkerBean, DocumentSearchCatalog, WorkerAuditInterceptor, WorkerAuditCounter)
        .boot();
      const catalog = workerDeployment.get(DocumentSearchCatalog);

      await using bridge = createWorkerLoopbackBridge(workerDeployment);
      const client = bridge.createClient<DocumentSearchWorkerPort>(DocumentSearchWorkerBean);

      // 1. Full-duplex Observable: from(...) completes upstream (INPUT_COMPLETE) while worker appends final SUMMARY item
      const duplexItems = await firstValueFrom(
        client.transformQueries(from([' alpha ', ' beta ']), 'prod').pipe(toArray())
      );
      expect(duplexItems).toEqual([' ALPHA :prod', ' BETA :prod', 'SUMMARY:2:prod']);

      // 2. Upstream INPUT_ERROR propagates cleanly through worker back to subscriber
      const upstreamErrorSubject = new Subject<string>();
      const upstreamErrorPromise = firstValueFrom(client.transformQueries(upstreamErrorSubject, 'legacy'));
      upstreamErrorSubject.error(new WorkerDomainError('Upstream channel failure', 'UPSTREAM_ABORT'));
      await expect(upstreamErrorPromise).rejects.toThrow(WorkerDomainError);

      // 3. Downstream worker OUTPUT_ERROR propagates hydrated WorkerDomainError
      await expect(
        firstValueFrom(client.transformQueries(from(['ok', 'TRIGGER_WORKER_ERROR']), 'staging').pipe(toArray()))
      ).rejects.toThrow(WorkerDomainError);

      // 4. Server-streaming complete flow with @SerializableBean chunk hydration
      const fullMatches = await firstValueFrom(client.streamPrefixMatches('Alpha').pipe(toArray()));
      expect(fullMatches).toHaveLength(3);
      expect(fullMatches[0]).toBeInstanceOf(WorkspaceSnapshot);
      expect(fullMatches[0]?.averageLoadWeight()).toBe(1.5);

      // 5. Downstream unsubscribe() immediately sends STREAM_CANCEL and tears down inner worker Observable
      const firstChunkReceived = new Promise<WorkspaceSnapshot>((resolve, reject) => {
        const sub = client.streamPrefixMatches('Alpha').subscribe({
          next: chunk => {
            sub.unsubscribe();
            resolve(chunk);
          },
          error: reject
        });
      });
      const firstChunk = await firstChunkReceived;
      expect(firstChunk).toBeInstanceOf(WorkspaceSnapshot);

      await new Promise<void>(resolve => {
        setTimeout(resolve, 20);
      });
      expect(catalog.activeStreamSubscriptions).toBe(0);
      expect(catalog.cancelledStreamCount).toBe(1);
    });
  });

  describe('Pool dispatch, @Broadcast fan-out, and @Stateful worker sessions', () => {
    it('dispatches across worker pool shards by least-in-flight load and reduces @Broadcast fan-out results', async () => {
      await using bridge = createWorkerLoopbackBridge(() =>
        TestDeployment.create().addClasses(ShardedSearchWorkerBean).boot()
      );
      const poolClient = bridge.createClient<ShardedSearchWorkerPort>(ShardedSearchWorkerBean);

      const shardIds = await Promise.all([
        poolClient.identifyShard(20),
        poolClient.identifyShard(20),
        poolClient.identifyShard(20)
      ]);
      expect(new Set(shardIds).size).toBe(3);

      const totalWarmCount = await poolClient.warmupCatalog(100);
      expect(totalWarmCount).toBe(300);
    });

    it('isolates @Stateful worker sessions, runs @PreDestroy on asyncDispose and port disconnect, and enforces opt-in maxConcurrentSessions', async () => {
      await using workerDeployment = await TestDeployment.create()
        .addClasses(EditorWorkspaceSessionBean, UnboundedNoteSessionBean, SessionAuditLedger)
        .boot();
      const ledger = workerDeployment.get(SessionAuditLedger);

      await using bridge = createWorkerLoopbackBridge(workerDeployment);
      const sessionFactory = bridge.createSessionFactory<EditorWorkspaceSessionPort>(EditorWorkspaceSessionBean);

      {
        await using firstSession = await sessionFactory.openSession();
        const secondSession = await sessionFactory.openSession();

        expect(ledger.openedSessions).toBe(2);
        await expect(sessionFactory.openSession()).rejects.toThrow(WorkerSessionLimitError);

        expect(await firstSession.selectItem('Alpha Cluster')).toEqual(['Alpha Cluster']);
        expect(await secondSession.selectItem('Beta Node')).toEqual(['Beta Node']);
        expect(await firstValueFrom(firstSession.watchSelections().pipe(toArray()))).toEqual(['Alpha Cluster']);

        await secondSession.disposeSession();
        expect(ledger.destroyedSessions).toBe(1);
      }

      expect(ledger.destroyedSessions).toBe(2);

      // Verify automatic @PreDestroy cleanup when transport disconnects while a session is open
      const disconnectBridge = createWorkerLoopbackBridge(workerDeployment);
      const disconnectFactory =
        disconnectBridge.createSessionFactory<EditorWorkspaceSessionPort>(EditorWorkspaceSessionBean);
      const leakedSession = await disconnectFactory.openSession();
      await leakedSession.selectItem('Gamma Vault');
      expect(ledger.openedSessions).toBe(3);
      expect(ledger.destroyedSessions).toBe(2);

      await disconnectBridge.simulateTransportDisconnect();
      expect(ledger.destroyedSessions).toBe(3);

      // Verify unbounded sessions by default when maxConcurrentSessions is omitted
      const unboundedFactory = bridge.createSessionFactory<UnboundedNoteSessionPort>(UnboundedNoteSessionBean);
      const openUnbounded = await Promise.all([
        unboundedFactory.openSession(),
        unboundedFactory.openSession(),
        unboundedFactory.openSession(),
        unboundedFactory.openSession()
      ]);
      expect(await openUnbounded[3].appendNote('fourth-concurrent-session')).toBe(1);
      for (const session of openUnbounded) {
        await session.disposeSession();
      }
    });
  });

  describe('Crash supervision, keepAlive eviction policies, Web EventTarget endpoints, and inline fallback', () => {
    it('evicts crashed workers, rejects in-flight RPCs/streams with WorkerCrashedError, and lazily respawns on subsequent calls', async () => {
      await using bridge = createWorkerLoopbackBridge(() =>
        TestDeployment.create()
          .addClasses(DocumentSearchWorkerBean, DocumentSearchCatalog, WorkerAuditInterceptor, WorkerAuditCounter)
          .boot()
      );
      const client = bridge.createClient<DocumentSearchWorkerPort>(DocumentSearchWorkerBean);

      const snapshot = new WorkspaceSnapshot('CrashWorkspace', new Uint8Array([2]), new Set(['alpha']));
      const firstInstanceReport = await client.analyzeWorkspace(snapshot, new ComputeQuotaValue(1, 1), 0);

      const inFlightPromise = client.analyzeWorkspace(snapshot, new ComputeQuotaValue(1, 1), 80);
      const inFlightStreamPromise = firstValueFrom(client.streamPrefixMatches('Alpha').pipe(toArray()));

      await new Promise<void>(resolve => {
        setTimeout(resolve, 10);
      });
      bridge.crashActiveWorkers('Simulated worker OOM');

      await expect(inFlightPromise).rejects.toThrow(WorkerCrashedError);
      await expect(inFlightStreamPromise).rejects.toThrow(WorkerCrashedError);

      // Next call lazily spawns a brand-new worker instance cleanly
      const respawnedReport = await client.analyzeWorkspace(snapshot, new ComputeQuotaValue(2, 2), 0);
      expect(respawnedReport.workerInstanceId).toBeGreaterThan(firstInstanceReport.workerInstanceId);
      expect(respawnedReport.totalAvailableQuota).toBe(4);
    });

    it('supports per-call and idleTimeoutMs keepAlive eviction, EventTarget Web Worker endpoints, and inline/error fallback modes', async () => {
      let spawnedCount = 0;
      let terminatedCount = 0;
      const clock = new ManualWorkerClock();

      await using workerDeployment = await TestDeployment.create()
        .addClasses(DocumentSearchWorkerBean, DocumentSearchCatalog, WorkerAuditInterceptor, WorkerAuditCounter)
        .boot();

      // Web EventTarget-only endpoint wrapper (no Node .on/.off methods)
      const createDomStyleWorkerPair = (): { readonly clientEndpoint: WorkerEndpointLike } => {
        spawnedCount += 1;
        const channel = new MessageChannel();
        const hostCleanup = attachWorkerHost(workerDeployment, channel.port2, [
          {
            targetName: 'document-search',
            mode: 'singleton',
            resolveSingleton: () => workerDeployment.get(DocumentSearchWorkerPort),
            zeroCopyMethods: ['scoreSlab']
          }
        ]);

        const listenerMap = new Map<string, Set<(ev: unknown) => void>>();
        channel.port1.on('message', data => {
          for (const handler of listenerMap.get('message') ?? []) {
            handler({ data });
          }
        });

        const domEndpoint: WorkerEndpointLike = {
          postMessage(message: unknown, transferList?: readonly Transferable[]): void {
            channel.port1.postMessage(message, transferList as never);
          },
          addEventListener(type: string, listener: (event: unknown) => void): void {
            let bucket = listenerMap.get(type);
            if (bucket === undefined) {
              bucket = new Set();
              listenerMap.set(type, bucket);
            }
            bucket.add(listener);
          },
          removeEventListener(type: string, listener: (event: unknown) => void): void {
            listenerMap.get(type)?.delete(listener);
          },
          start(): void {
            channel.port1.start();
          },
          terminate(): void {
            terminatedCount += 1;
            hostCleanup.dispose();
            channel.port1.close();
            channel.port2.close();
          }
        };
        return { clientEndpoint: domEndpoint };
      };

      // 1. keepAlive: { idleTimeoutMs: 500 }
      const idleClient = createRemoteWorkerClient<DocumentSearchWorkerPort>({
        targetName: 'document-search',
        mode: 'singleton',
        keepAlive: { idleTimeoutMs: 500 },
        clock,
        zeroCopyMethods: ['scoreSlab'],
        workerFactory: () => createDomStyleWorkerPair().clientEndpoint
      });

      const snapshot = new WorkspaceSnapshot('IdleWorkspace', new Uint8Array([4]), new Set(['beta']));
      const r1 = await idleClient.proxy.analyzeWorkspace(snapshot, new ComputeQuotaValue(1, 0));
      expect(r1.matchedDocuments).toEqual(['Beta Node']);
      expect(spawnedCount).toBe(1);
      expect(terminatedCount).toBe(0);
      expect(clock.activeTimerCount).toBe(1);

      // Reuse before idle expiry cancels and reschedules timer without respawning
      await idleClient.proxy.analyzeWorkspace(snapshot, new ComputeQuotaValue(2, 0));
      expect(spawnedCount).toBe(1);
      expect(terminatedCount).toBe(0);

      // Flush idle timer -> evicts worker
      clock.flushAll();
      expect(terminatedCount).toBe(1);

      // Subsequent call respawns
      await idleClient.proxy.analyzeWorkspace(snapshot, new ComputeQuotaValue(3, 0));
      expect(spawnedCount).toBe(2);
      await idleClient.dispose();
      expect(terminatedCount).toBe(2);

      // 2. keepAlive: 'per-call'
      const perCallClient = createRemoteWorkerClient<DocumentSearchWorkerPort>({
        targetName: 'document-search',
        mode: 'singleton',
        keepAlive: 'per-call',
        workerFactory: () => createDomStyleWorkerPair().clientEndpoint
      });
      await perCallClient.proxy.analyzeWorkspace(snapshot, new ComputeQuotaValue(1, 1));
      expect(spawnedCount).toBe(3);
      expect(terminatedCount).toBe(3);
      await perCallClient.dispose();

      // 3. fallback: 'error' when Worker is unavailable
      const unavailableClient = createRemoteWorkerClient<DocumentSearchWorkerPort>({
        targetName: 'document-search',
        mode: 'singleton',
        fallback: 'error',
        workerAvailable: false
      });
      await expect(unavailableClient.proxy.analyzeWorkspace(snapshot, new ComputeQuotaValue(0, 0))).rejects.toThrow(
        WorkerUnavailableError
      );
      await expect(firstValueFrom(unavailableClient.proxy.streamPrefixMatches('Alpha'))).rejects.toThrow(
        WorkerUnavailableError
      );

      // 4. fallback: 'inline' executes against main-thread fallback factory when Worker is unavailable
      const inlineClient = createRemoteWorkerClient<DocumentSearchWorkerPort>({
        targetName: 'document-search',
        mode: 'singleton',
        fallback: 'inline',
        workerAvailable: false,
        inlineFactory: () => workerDeployment.get(DocumentSearchWorkerPort)
      });
      const inlineReport = await inlineClient.proxy.analyzeWorkspace(snapshot, new ComputeQuotaValue(4, 1));
      expect(inlineReport.totalAvailableQuota).toBe(5);
      const inlineStream = await firstValueFrom(inlineClient.proxy.streamPrefixMatches('Beta').pipe(toArray()));
      expect(inlineStream).toHaveLength(1);
      expect(inlineStream[0]?.workspaceId).toBe('Beta Node');
      await inlineClient.dispose();
    });

    it('supports legacy prototype decorators, cyclic/non-ArrayBuffer transfer markers, wire fallback envelopes, and protocol endpoint edge cases', () => {
      expect(deriveWorkerSliceName('Worker')).toBe('worker');

      @RemoteWorker()
      class DefaultOptionsSearchWorkerBean {}
      const defaultMeta = getRemoteWorkerMetadata(DefaultOptionsSearchWorkerBean);
      expect(defaultMeta?.name).toBe('default-options-search');
      expect(defaultMeta?.mode).toBe('singleton');

      // Legacy prototype-style decorator invocation alongside multi-method Stage-3 metadata
      class LegacyDecoratedWorker {
        public shardOne(): Promise<number> {
          return Promise.resolve(1);
        }
        public shardTwo(): Promise<number> {
          return Promise.resolve(2);
        }
      }
      const sumReducer = (items: readonly number[]) => items.reduce((acc, v) => acc + v, 0);
      const legacyBroadcast = Broadcast(sumReducer) as unknown as (proto: object, key: string) => void;
      legacyBroadcast(LegacyDecoratedWorker.prototype, 'shardOne');
      legacyBroadcast(LegacyDecoratedWorker.prototype, 'shardTwo');

      const legacyZeroCopy = ZeroCopy() as unknown as (proto: object, key: string) => void;
      legacyZeroCopy(LegacyDecoratedWorker.prototype, 'shardOne');
      legacyZeroCopy(LegacyDecoratedWorker.prototype, 'shardTwo');

      expect(getAllBroadcastReducers(LegacyDecoratedWorker).size).toBe(2);
      expect(getMethodBroadcastReducer(LegacyDecoratedWorker, 'shardTwo')?.([3, 4])).toBe(7);
      expect(getZeroCopyMethods(LegacyDecoratedWorker).size).toBe(2);
      expect(hasZeroCopyMethod(LegacyDecoratedWorker, 'shardOne')).toBe(true);

      @RemoteWorker({ mode: 'pool' })
      class MultiStage3Worker {
        @Broadcast(sumReducer)
        @ZeroCopy()
        public alpha(): Promise<number> {
          return Promise.resolve(1);
        }

        @Broadcast(sumReducer)
        @ZeroCopy()
        public beta(): Promise<number> {
          return Promise.resolve(2);
        }
      }
      expect(getAllBroadcastReducers(MultiStage3Worker).size).toBe(2);
      expect(getZeroCopyMethods(MultiStage3Worker).size).toBe(2);

      // Cyclic object graph, Map/Set/Date/RegExp, direct SharedArrayBuffer, and explicit MessagePort transfer marker
      const sab = new SharedArrayBuffer(8);
      expect(extractTransferables(sab, { autoScan: true })).toHaveLength(0);

      const slabInMap = new Uint8Array([10, 20]);
      const slabInSet = new Uint8Array([30, 40]);
      const cyclic: Record<string, unknown> = {
        when: new Date(),
        pattern: /alpha/iu,
        mapEntries: new Map<string, unknown>([['m', slabInMap]]),
        setEntries: new Set<unknown>([slabInSet])
      };
      cyclic.self = cyclic;
      const cyclicTransfers = extractTransferables(cyclic, { autoScan: true });
      expect(cyclicTransfers).toHaveLength(2);

      const portPair = new MessageChannel();
      const portEnvelope = transfer({ tag: 'handoff' }, [portPair.port1 as unknown as Transferable]);
      const explicitExtracted = extractTransferables(portEnvelope);
      expect(explicitExtracted).toHaveLength(1);
      portPair.port1.close();
      portPair.port2.close();

      // Wire encoding passthrough for plain objects/arrays & unregistered receiver codec/bean/error envelopes
      const plainUnchanged = { label: 'untouched', nums: [1, 2, 3] };
      expect(encodeWirePayload(plainUnchanged)).toBe(plainUnchanged);
      expect(decodeWirePayload(plainUnchanged)).toBe(plainUnchanged);

      const limitErr = new WorkerSessionLimitError('draft', 3);
      limitErr.stack = undefined;
      const hydratedLimit = decodeWirePayload(structuredClone(encodeWirePayload(limitErr))) as WorkerSessionLimitError;
      expect(hydratedLimit).toBeInstanceOf(WorkerSessionLimitError);
      expect(hydratedLimit.maxConcurrentSessions).toBe(3);

      const malformedLimit = decodeWirePayload({
        __sateenError: 'WorkerSessionLimitError',
        name: 'WorkerSessionLimitError',
        message: 'limit',
        extra: {}
      }) as WorkerSessionLimitError;
      expect(malformedLimit.targetName).toBe('worker');
      expect(malformedLimit.maxConcurrentSessions).toBe(0);

      const stacklessPlainErr = new Error('no stack');
      stacklessPlainErr.stack = undefined;
      const hydratedStackless = decodeWirePayload({
        ...(encodeWirePayload(stacklessPlainErr) as Record<string, unknown>),
        beanTypeId: 'UnknownErrorBeanType'
      }) as Error;
      expect(hydratedStackless.message).toBe('no stack');

      expect(decodeWirePayload({ __sateenCodec: 'UnknownCodecId', wire: { raw: 99 } })).toEqual({ raw: 99 });
      expect(decodeWirePayload({ __sateenBean: 'UnknownBeanType', state: { v: 5 } })).toEqual({ v: 5 });

      // BinaryArena multi-doubling growth when exceeding initial capacity
      const tinyArena = new BinaryArena(4);
      const sliceA = tinyArena.writeBytes(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
      expect(sliceA.offset).toBe(0);
      expect(sliceA.length).toBe(10);
      const reader = new BinaryArenaReader(new Uint8Array(tinyArena.toTransferableBuffer()));
      expect(Array.from(reader.readBytes(0, 3))).toEqual([1, 2, 3]);

      const table = new StringTable();
      expect(() => StringTable.decode(table.encode()).get(-1)).toThrow(RangeError);

      // Protocol frame guard & endpoint adapters (Node messageerror/exit + DOM error/close)
      expect(isWorkerWireFrame(null)).toBe(false);
      expect(isWorkerWireFrame('frame')).toBe(false);
      expect(isWorkerWireFrame({ type: 'UNKNOWN', channelId: 1 })).toBe(false);

      const nodeListeners = new Map<string, (...args: unknown[]) => void>();
      let nodeClosed = false;
      const fakeNodeEndpoint: WorkerEndpointLike = {
        postMessage: () => undefined,
        on: (ev, cb) => {
          nodeListeners.set(ev, cb);
        },
        off: ev => {
          nodeListeners.delete(ev);
        },
        close: () => {
          nodeClosed = true;
        }
      };
      const adaptedNode = adaptWorkerEndpoint(fakeNodeEndpoint);
      const seenFrames: unknown[] = [];
      const seenFailures: unknown[] = [];
      const offNodeFrame = adaptedNode.onFrame(f => seenFrames.push(f));
      const offNodeFail = adaptedNode.onFailure(r => seenFailures.push(r));

      nodeListeners.get('message')?.('ignored-non-frame');
      nodeListeners.get('messageerror')?.(new Error('clone failed'));
      nodeListeners.get('exit')?.(0);
      nodeListeners.get('exit')?.(2);
      expect(seenFrames).toHaveLength(0);
      expect(seenFailures).toHaveLength(2);
      adaptedNode.terminate();
      expect(nodeClosed).toBe(true);
      offNodeFrame();
      offNodeFail();

      const domListeners = new Map<string, (ev: unknown) => void>();
      let domClosed = false;
      const fakeDomPort: WorkerEndpointLike = {
        postMessage: () => undefined,
        addEventListener: (ev, cb) => {
          domListeners.set(ev, cb);
        },
        removeEventListener: ev => {
          domListeners.delete(ev);
        },
        close: () => {
          domClosed = true;
        }
      };
      const adaptedDom = adaptWorkerEndpoint(fakeDomPort);
      const domFailures: unknown[] = [];
      const offDomFrame = adaptedDom.onFrame(f => seenFrames.push(f));
      const offDomFail = adaptedDom.onFailure(r => domFailures.push(r));
      domListeners.get('message')?.({ data: 'not-a-frame' });
      domListeners.get('error')?.({ type: 'error' });
      expect(domFailures).toHaveLength(1);
      adaptedDom.terminate();
      expect(domClosed).toBe(true);
      offDomFrame();
      offDomFail();
    });

    it('handles host error boundaries, upstream stream errors, early cancellation, async inline fallback, and async loopback deployment', async () => {
      await using baseDeployment = await TestDeployment.create()
        .addClasses(
          DocumentSearchCatalog,
          WorkerAuditCounter,
          WorkerAuditInterceptor,
          DocumentSearchWorkerBean,
          SessionAuditLedger,
          UnboundedNoteSessionBean
        )
        .boot();

      // 1. Direct host error paths: unknown target, missing methods, inactive session, failing session init & dispose, non-Error throw
      const rawChannel = new MessageChannel();
      let failSessionInit = false;
      let failSessionDispose = false;
      let resolveSlowTarget: (() => void) | undefined;

      const customHost = attachWorkerHost(
        {
          beginScope: () => ({
            dispose: async () => {
              if (failSessionDispose) {
                throw new Error('Session dispose failed');
              }
            }
          })
        },
        rawChannel.port2,
        [
          {
            targetName: 'custom-singleton',
            mode: 'singleton',
            resolveSingleton: async () => {
              if (resolveSlowTarget !== undefined) {
                await new Promise<void>(r => {
                  resolveSlowTarget = r;
                });
              }
              return {
                throwString(): never {
                  throw 'non-error-string-failure';
                },
                echoDuplex(in$: Observable<string>): Observable<string> {
                  return in$;
                }
              };
            }
          },
          {
            targetName: 'flaky-session',
            mode: 'stateful',
            resolveSession: async () => {
              if (failSessionInit) {
                throw new Error('Session @PostConstruct failed');
              }
              return {
                ping: async () => 'pong'
              };
            }
          }
        ]
      );

      // Ignore extraneous output frame sent to host
      rawChannel.port1.postMessage({ type: 'OUTPUT_COMPLETE', channelId: 9999 });

      const customClient = createRemoteWorkerClient<{
        throwString(): Promise<string>;
        missingMethod(): Promise<void>;
        missingStream(): Observable<string>;
        echoDuplex(in$: Observable<string>): Observable<string>;
      }>({
        targetName: 'custom-singleton',
        observableMethods: ['missingStream', 'echoDuplex'],
        workerFactory: () => rawChannel.port1
      });

      expect((customClient.proxy as unknown as Record<symbol, unknown>)[Symbol.toStringTag]).toBeUndefined();
      expect((customClient.proxy as unknown as { then?: unknown }).then).toBeUndefined();

      await expect(customClient.proxy.throwString()).rejects.toThrow('non-error-string-failure');
      await expect(customClient.proxy.missingMethod()).rejects.toThrow("Method 'missingMethod' was not found");
      await expect(firstValueFrom(customClient.proxy.missingStream())).rejects.toThrow(
        "Streaming method 'missingStream' was not found"
      );

      // Upstream Observable emitting Error and non-Error string over INPUT_ERROR
      await expect(
        firstValueFrom(customClient.proxy.echoDuplex(throwError(() => new Error('upstream-boom'))))
      ).rejects.toThrow('upstream-boom');
      await expect(
        firstValueFrom(customClient.proxy.echoDuplex(throwError(() => 'raw-upstream-string')))
      ).rejects.toThrow('raw-upstream-string');

      // Unknown singleton target & inactive sessionId
      const missingTargetChannel = new MessageChannel();
      const missingTargetHost = attachWorkerHost(baseDeployment, missingTargetChannel.port2, []);
      const missingTargetClient = createRemoteWorkerClient<{ run(): Promise<void> }>({
        targetName: 'unregistered-worker',
        workerFactory: () => missingTargetChannel.port1
      });
      await expect(missingTargetClient.proxy.run()).rejects.toThrow('No singleton @RemoteWorker binding registered');

      const missingStatefulFactory = createRemoteSessionFactory<{ run(): Promise<void> }>({
        targetName: 'unregistered-stateful',
        workerFactory: () => missingTargetChannel.port1
      });
      await expect(missingStatefulFactory.openSession()).rejects.toThrow(
        'No stateful @RemoteWorker session binding registered'
      );
      await missingTargetHost.dispose();
      await missingTargetHost.dispose(); // idempotent second dispose
      missingTargetChannel.port1.close();
      missingTargetChannel.port2.close();

      // Cancel stream while host is still awaiting slow target resolution
      const slowChannel = new MessageChannel();
      let releaseSlowSingleton!: () => void;
      const slowGate = new Promise<void>(r => {
        releaseSlowSingleton = r;
      });
      const slowHost = attachWorkerHost(baseDeployment, slowChannel.port2, [
        {
          targetName: 'slow-worker',
          mode: 'singleton',
          resolveSingleton: async () => {
            await slowGate;
            return {
              watch: () => new Observable<string>(sub => sub.next('late'))
            };
          }
        }
      ]);
      const slowClient = createRemoteWorkerClient<{ watch(): Observable<string> }>({
        targetName: 'slow-worker',
        observableMethods: ['watch'],
        workerFactory: () => slowChannel.port1
      });
      const earlySub = slowClient.proxy.watch().subscribe();
      await new Promise<void>(r => setTimeout(r, 10));
      earlySub.unsubscribe();
      await new Promise<void>(r => setTimeout(r, 10));
      releaseSlowSingleton();
      await new Promise<void>(r => setTimeout(r, 10));
      await slowHost.dispose();
      await slowClient.dispose();

      // Failing session init rollback + failing session dispose + calling pinned session after worker crash
      const sessChannel = new MessageChannel();
      const sessHost = attachWorkerHost(
        {
          beginScope: () => ({
            dispose: async () => {
              if (failSessionDispose) {
                throw new Error('Session @PreDestroy boom');
              }
            }
          })
        },
        sessChannel.port2,
        [
          {
            targetName: 'flaky-session',
            mode: 'stateful',
            resolveSession: async () => {
              if (failSessionInit) {
                throw new Error('Session init boom');
              }
              return {
                ping: async () => 'pong',
                events: () => new Observable<string>(sub => sub.next('tick'))
              };
            }
          }
        ]
      );
      await using sessFactory = createRemoteSessionFactory<{
        ping(): Promise<string>;
        events(): Observable<string>;
      }>({
        targetName: 'flaky-session',
        observableMethods: ['events'],
        workerFactory: () => sessChannel.port1
      });

      failSessionInit = true;
      await expect(sessFactory.openSession()).rejects.toThrow('Session init boom');
      failSessionInit = false;

      const s1 = await sessFactory.openSession();
      expect((s1 as unknown as Record<symbol, unknown>)[Symbol.iterator]).toBeUndefined();
      expect(await s1.ping()).toBe('pong');

      // Duplicate SESSION_DISPOSE for unknown sessionId on host
      sessChannel.port1.postMessage({ type: 'SESSION_DISPOSE', channelId: 7777, sessionId: 99999 });
      // Unknown sessionId on CALL
      sessChannel.port1.postMessage({
        type: 'CALL',
        channelId: 7778,
        targetName: 'flaky-session',
        method: 'ping',
        args: [],
        sessionId: 99999
      });
      await new Promise<void>(r => setTimeout(r, 10));

      failSessionDispose = true;
      await expect(s1.disposeSession()).rejects.toThrow('Session @PreDestroy boom');
      await s1.disposeSession(); // second call is idempotent no-op
      failSessionDispose = false;

      const s2 = await sessFactory.openSession();
      // Trigger non-Error crash on client port -> marks slot dead
      sessChannel.port1.emit('error', 'raw-crash-event');
      await expect(s2.ping()).rejects.toThrow(WorkerCrashedError);
      await expect(firstValueFrom(s2.events())).rejects.toThrow(WorkerCrashedError);
      await s2.disposeSession(); // safe when slot is already dead
      await sessHost.dispose();

      // Self-shaken worker container without custom contextual scopes (no beginScope) rejects SESSION_OPEN cleanly
      const scopelessChannel = new MessageChannel();
      const scopelessHost = attachWorkerHost({}, scopelessChannel.port2, [
        {
          targetName: 'scopeless-session',
          mode: 'stateful',
          resolveSession: () => ({ ping: () => 'ok' })
        }
      ]);
      await using scopelessFactory = createRemoteSessionFactory<{ ping(): Promise<string> }>({
        targetName: 'scopeless-session',
        workerFactory: () => scopelessChannel.port1
      });
      await expect(scopelessFactory.openSession()).rejects.toThrow(
        "Worker host container for 'scopeless-session' does not expose beginScope('worker-session')."
      );
      await scopelessHost.dispose();

      // Host cleanup while stream is actively open + system default clock idle eviction
      const sysClockChannel = new MessageChannel();
      const sysHost = attachWorkerHost(baseDeployment, sysClockChannel.port2, [
        {
          targetName: 'document-search',
          mode: 'singleton',
          resolveSingleton: () => baseDeployment.getAsync(DocumentSearchWorkerBean)
        }
      ]);
      await using sysClient = createRemoteWorkerClient<DocumentSearchWorkerPort>({
        targetName: 'document-search',
        keepAlive: { idleTimeoutMs: 15 },
        observableMethods: ['streamPrefixMatches'],
        workerFactory: () => sysClockChannel.port1
      });
      const liveSub = sysClient.proxy.streamPrefixMatches('Alpha').subscribe();
      await new Promise<void>(r => setTimeout(r, 5));
      await sysHost.dispose(); // disposes while active stream is registered on host
      liveSub.unsubscribe();
      await customHost.dispose();
      await customClient.dispose();

      // System clock idle timeout reschedules (clearTimeout) on rapid calls and fires naturally when idle
      const idleNatChannel = new MessageChannel();
      let rejectDelayedCall!: (err: Error) => void;
      const idleNatHost = attachWorkerHost(baseDeployment, idleNatChannel.port2, [
        {
          targetName: 'document-search',
          mode: 'singleton',
          resolveSingleton: async () => {
            const bean = await baseDeployment.getAsync(DocumentSearchWorkerBean);
            return {
              analyzeWorkspace: bean.analyzeWorkspace.bind(bean),
              transformQueries: bean.transformQueries.bind(bean),
              delayedReject: () =>
                new Promise<never>((_, rej) => {
                  rejectDelayedCall = rej;
                })
            };
          }
        }
      ]);
      const idleNatClient = createRemoteWorkerClient<DocumentSearchWorkerPort & { delayedReject(): Promise<never> }>({
        targetName: 'document-search',
        keepAlive: { idleTimeoutMs: 40 },
        workerFactory: () => idleNatChannel.port1
      });
      await idleNatClient.proxy.analyzeWorkspace(
        new WorkspaceSnapshot('Nat1', new Uint8Array([1]), new Set(['beta'])),
        new ComputeQuotaValue(1, 0)
      );
      // Second call before 40ms cancels prior system timer via systemWorkerClock.clearTimeout
      await idleNatClient.proxy.analyzeWorkspace(
        new WorkspaceSnapshot('Nat2', new Uint8Array([1]), new Set(['beta'])),
        new ComputeQuotaValue(1, 0)
      );
      await new Promise<void>(r => setTimeout(r, 60));
      await idleNatClient.dispose();
      await idleNatHost.dispose();

      // Duplex stream cancellation, host disposal while duplex stream is open, and delayed error after host disposal
      const dupEdgeChannel = new MessageChannel();
      const dupEdgeHost = attachWorkerHost(baseDeployment, dupEdgeChannel.port2, [
        {
          targetName: 'dup-edge',
          mode: 'singleton',
          resolveSingleton: async () => ({
            duplexEcho: (in$: Observable<string>) => in$,
            slowFail: () =>
              new Promise<never>((_, rej) => {
                rejectDelayedCall = rej;
              })
          })
        }
      ]);
      const dupEdgeClient = createRemoteWorkerClient<{
        duplexEcho(in$: Observable<string>): Observable<string>;
        slowFail(): Promise<string>;
      }>({
        targetName: 'dup-edge',
        mode: 'pool', // omits poolSize -> exercises default poolSize 4
        workerFactory: () => dupEdgeChannel.port1
      });
      const dupFeedA = new Subject<string>();
      const dupSubA = dupEdgeClient.proxy.duplexEcho(dupFeedA.asObservable()).subscribe();
      await new Promise<void>(r => setTimeout(r, 8));
      dupSubA.unsubscribe(); // exercises STREAM_CANCEL with active inputSubject
      await new Promise<void>(r => setTimeout(r, 8));

      const dupFeedB = new Subject<string>();
      const dupSubB = dupEdgeClient.proxy.duplexEcho(dupFeedB.asObservable()).subscribe();
      const danglingFailPromise = dupEdgeClient.proxy.slowFail();
      void danglingFailPromise.catch(() => undefined);
      await new Promise<void>(r => setTimeout(r, 8));
      await dupEdgeHost.dispose(); // exercises cleanupAllState with active duplex inputSubject
      rejectDelayedCall(new Error('rejected-after-host-disposed')); // exercises sendError when disposed === true
      await new Promise<void>(r => setTimeout(r, 8));
      dupSubB.unsubscribe();
      await dupEdgeClient.dispose();

      // Duplicate crash notification on an endpoint whose removeEventListener does not detach
      const stickyFailCallbacks: Array<(reason: unknown) => void> = [];
      const stickyClient = createRemoteWorkerClient<{ ping(): Promise<string> }>({
        targetName: 'sticky-crash',
        workerFactory: () => ({
          postMessage: () => undefined,
          addEventListener: (ev, cb) => {
            if (ev === 'error') {
              stickyFailCallbacks.push(cb);
            }
          },
          removeEventListener: () => undefined
        })
      });
      const pendingCrashCall = stickyClient.proxy.ping();
      for (const cb of stickyFailCallbacks) {
        cb(new Error('first-crash'));
        cb(new Error('duplicate-crash'));
      }
      await expect(pendingCrashCall).rejects.toThrow(WorkerCrashedError);
      await stickyClient.dispose();

      // 2. Unavailable observableMethods, non-function property read on dual handle, + async inlineFactory
      const unavailDualClient = createRemoteWorkerClient<{
        compute(): Promise<number>;
      }>({
        targetName: 'dual-check'
      });
      const dualHandle = unavailDualClient.proxy.compute() as unknown as { source?: unknown };
      expect(dualHandle.source).toBeUndefined();

      const unavailObsClient = createRemoteWorkerClient<DocumentSearchWorkerPort>({
        targetName: 'document-search',
        observableMethods: ['streamPrefixMatches']
      });
      await expect(firstValueFrom(unavailObsClient.proxy.streamPrefixMatches('Alpha'))).rejects.toThrow(
        WorkerUnavailableError
      );

      const asyncInlineClient = createRemoteWorkerClient<{
        compute(x: number): Promise<number>;
        failSync(): Promise<number>;
        streamItems(): Observable<number>;
        neverEnding(): Observable<number>;
      }>({
        targetName: 'async-inline',
        fallback: 'inline',
        observableMethods: ['streamItems', 'neverEnding'],
        inlineFactory: async () => {
          await new Promise<void>(r => setTimeout(r, 12));
          return {
            compute: async (x: number) => x * 3,
            failSync: () => {
              throw new Error('sync-inline-failure');
            },
            streamItems: () => from([10, 20]),
            neverEnding: () => new Observable<number>(() => undefined)
          };
        }
      });

      const earlyAsyncCompute = asyncInlineClient.proxy.compute(4);

      const cancelledBeforeResolveSub = asyncInlineClient.proxy.streamItems().subscribe();
      cancelledBeforeResolveSub.unsubscribe();

      const cancelledAfterResolveSub = asyncInlineClient.proxy.neverEnding().subscribe();
      await new Promise<void>(r => setTimeout(r, 20));
      cancelledAfterResolveSub.unsubscribe();

      expect(await earlyAsyncCompute).toBe(12);
      expect(await asyncInlineClient.proxy.compute(5)).toBe(15);
      expect(await firstValueFrom(asyncInlineClient.proxy.streamItems().pipe(toArray()))).toEqual([10, 20]);
      await expect(asyncInlineClient.proxy.failSync()).rejects.toThrow('sync-inline-failure');

      const rejectingInlineClient = createRemoteWorkerClient<{ streamItems(): Observable<number> }>({
        targetName: 'reject-inline',
        fallback: 'inline',
        observableMethods: ['streamItems'],
        inlineFactory: async () => {
          throw new Error('inline-factory-failed');
        }
      });
      await expect(firstValueFrom(rejectingInlineClient.proxy.streamItems())).rejects.toThrow('inline-factory-failed');

      // 3. Async deployment factory in createWorkerLoopbackBridge + undecorated class fallback
      class UndecoratedPlainWorker {
        public async doubleValue(v: number): Promise<number> {
          return v * 2;
        }
      }
      await using plainLoopbackDep = await TestDeployment.create().addClasses(UndecoratedPlainWorker).boot();
      await using plainBridge = createWorkerLoopbackBridge(plainLoopbackDep);
      const plainWorkerProxy = plainBridge.createClient<UndecoratedPlainWorker>(UndecoratedPlainWorker);
      expect(await plainWorkerProxy.doubleValue(9)).toBe(18);

      await using asyncBridge = createWorkerLoopbackBridge(async () => {
        await new Promise<void>(r => setTimeout(r, 15));
        return TestDeployment.create()
          .addClasses(DocumentSearchCatalog, WorkerAuditCounter, WorkerAuditInterceptor, DocumentSearchWorkerBean)
          .boot();
      });

      const bufferedProxy = asyncBridge.createClient<DocumentSearchWorkerPort>(DocumentSearchWorkerBean);
      const bufferedRes = await bufferedProxy.analyzeWorkspace(
        new WorkspaceSnapshot('Buffered', new Uint8Array([2]), new Set(['alpha'])),
        new ComputeQuotaValue(2, 1)
      );
      expect(bufferedRes.totalAvailableQuota).toBe(3);

      // Early termination while a fresh async deployment peer is still booting (wait past boot delay so peer.disposed branch executes)
      await using ephemeralBridge = createWorkerLoopbackBridge(async () => {
        await new Promise<void>(r => setTimeout(r, 15));
        return TestDeployment.create()
          .addClasses(DocumentSearchCatalog, WorkerAuditCounter, WorkerAuditInterceptor, DocumentSearchWorkerBean)
          .boot();
      });
      const ephProxy = ephemeralBridge.createClient<DocumentSearchWorkerPort>(DocumentSearchWorkerBean, {
        keepAlive: 'per-call'
      });
      const ignoredSub = ephProxy.streamPrefixMatches('Alpha').subscribe();
      ignoredSub.unsubscribe();
      await new Promise<void>(r => setTimeout(r, 30));
      await ephemeralBridge.dispose();
    });
  });
});
