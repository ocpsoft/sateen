/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  defineContract,
  type InvocationContext,
  type MethodInterceptor,
  PostConstruct,
  PreDestroy,
  Singleton,
  UseInterceptor
} from '@sateen/cdi';
import { Observable } from 'rxjs';
import {
  Broadcast,
  type RemoteSessionFactory,
  RemoteWorker,
  registerValueCodec,
  SerializableBean,
  type ValueCodec,
  WorkerSessionScoped,
  ZeroCopy
} from '../../src/index';

@SerializableBean('WorkspaceSnapshot')
export class WorkspaceSnapshot {
  public constructor(
    public readonly workspaceId: string,
    public readonly loadWeights: Uint8Array,
    public readonly tags: ReadonlySet<string>
  ) {}

  public averageLoadWeight(): number {
    if (this.loadWeights.length === 0) {
      return 0;
    }
    let total = 0;
    for (const weight of this.loadWeights) {
      total += weight;
    }
    return total / this.loadWeights.length;
  }
}

@SerializableBean('WorkspaceAnalysisReport')
export class WorkspaceAnalysisReport {
  public constructor(
    public readonly workspaceId: string,
    public readonly averageLoad: number,
    public readonly totalAvailableQuota: number,
    public readonly matchedDocuments: readonly string[],
    public readonly workerInstanceId: number,
    public readonly interceptedCalls: number
  ) {}

  public summaryLabel(): string {
    return `${this.workspaceId}:${this.matchedDocuments.length}:${this.totalAvailableQuota}`;
  }
}

@SerializableBean('WorkerDomainError')
export class WorkerDomainError extends Error {
  public readonly errorCode: string;

  public constructor(message: string, errorCode: string) {
    super(message);
    this.name = 'WorkerDomainError';
    this.errorCode = errorCode;
  }
}

export class ComputeQuotaValue {
  public constructor(
    public readonly reserved: number,
    public readonly burst: number
  ) {}

  public total(): number {
    return this.reserved + this.burst;
  }
}

export const computeQuotaValueCodec: ValueCodec<ComputeQuotaValue, readonly [number, number]> = {
  typeId: 'ComputeQuotaValue',
  target: ComputeQuotaValue,
  toWire(value: ComputeQuotaValue): readonly [number, number] {
    return [value.reserved, value.burst];
  },
  fromWire(wire: readonly [number, number]): ComputeQuotaValue {
    return new ComputeQuotaValue(wire[0], wire[1]);
  }
};

registerValueCodec(computeQuotaValueCodec);

@Singleton()
export class WorkerAuditCounter {
  public count = 0;
}

@Singleton()
export class WorkerAuditInterceptor implements MethodInterceptor<void> {
  public constructor(private readonly counter: WorkerAuditCounter) {}

  public intercept(ctx: InvocationContext<void>): unknown {
    this.counter.count += 1;
    return ctx.proceed();
  }
}

@Singleton()
export class DocumentSearchCatalog {
  private static nextInstanceSeq = 1;
  public readonly instanceId = DocumentSearchCatalog.nextInstanceSeq++;
  public activeStreamSubscriptions = 0;
  public cancelledStreamCount = 0;
  public readonly documents: readonly string[] = [
    'Alpha Cluster',
    'Alpha Replica',
    'Alpha Gateway',
    'Beta Node',
    'Gamma Vault'
  ];
}

export interface DocumentSearchWorkerPort {
  analyzeWorkspace(
    snapshot: WorkspaceSnapshot,
    bonusQuota: ComputeQuotaValue,
    simulatedDelayMs?: number
  ): Promise<WorkspaceAnalysisReport>;
  scoreSlab(weights: Float32Array): Promise<Float32Array>;
  streamPrefixMatches(prefix: string): Observable<WorkspaceSnapshot>;
  transformQueries(queries$: Observable<string>, suffix: string): Observable<string>;
  failWithDomainError(reason: string): Promise<never>;
}
export const DocumentSearchWorkerPort = defineContract<DocumentSearchWorkerPort>('DocumentSearchWorkerPort');

@RemoteWorker({ name: 'document-search', mode: 'singleton' })
@UseInterceptor(WorkerAuditInterceptor)
export class DocumentSearchWorkerBean implements DocumentSearchWorkerPort {
  public constructor(
    private readonly catalog: DocumentSearchCatalog,
    private readonly auditCounter: WorkerAuditCounter
  ) {}

  public async analyzeWorkspace(
    snapshot: WorkspaceSnapshot,
    bonusQuota: ComputeQuotaValue,
    simulatedDelayMs = 0
  ): Promise<WorkspaceAnalysisReport> {
    if (simulatedDelayMs > 0) {
      await new Promise<void>(resolve => {
        setTimeout(resolve, simulatedDelayMs);
      });
    }
    const matched = this.catalog.documents.filter(doc =>
      [...snapshot.tags].some(tag => doc.toLowerCase().includes(tag.toLowerCase()))
    );
    return new WorkspaceAnalysisReport(
      snapshot.workspaceId,
      snapshot.averageLoadWeight(),
      bonusQuota.total(),
      matched,
      this.catalog.instanceId,
      this.auditCounter.count
    );
  }

  @ZeroCopy()
  public async scoreSlab(weights: Float32Array): Promise<Float32Array> {
    const out = new Float32Array(weights.length);
    for (let index = 0; index < weights.length; index++) {
      out[index] = weights[index] * 2;
    }
    return out;
  }

  public streamPrefixMatches(prefix: string): Observable<WorkspaceSnapshot> {
    return new Observable<WorkspaceSnapshot>(subscriber => {
      this.catalog.activeStreamSubscriptions += 1;
      const matches = this.catalog.documents.filter(doc => doc.toLowerCase().includes(prefix.toLowerCase()));
      let index = 0;
      const timer = setInterval(() => {
        if (index >= matches.length) {
          clearInterval(timer);
          subscriber.complete();
          return;
        }
        const matchName = matches[index];
        index += 1;
        subscriber.next(new WorkspaceSnapshot(matchName, new Uint8Array([index, index + 1]), new Set([prefix])));
      }, 5);

      return () => {
        clearInterval(timer);
        this.catalog.activeStreamSubscriptions -= 1;
        if (index < matches.length) {
          this.catalog.cancelledStreamCount += 1;
        }
      };
    });
  }

  public transformQueries(queries$: Observable<string>, suffix: string): Observable<string> {
    return new Observable<string>(subscriber => {
      let seenCount = 0;
      const upstreamSub = queries$.subscribe({
        next: item => {
          if (item === 'TRIGGER_WORKER_ERROR') {
            subscriber.error(new WorkerDomainError('Worker stream rejected item', 'STREAM_BAD_ITEM'));
            return;
          }
          seenCount += 1;
          subscriber.next(`${item.toUpperCase()}:${suffix}`);
        },
        error: err => {
          subscriber.error(err);
        },
        complete: () => {
          subscriber.next(`SUMMARY:${seenCount}:${suffix}`);
          subscriber.complete();
        }
      });

      return () => {
        upstreamSub.unsubscribe();
      };
    });
  }

  public async failWithDomainError(reason: string): Promise<never> {
    throw new WorkerDomainError(reason, 'DOMAIN_FAILURE');
  }
}

export interface ShardedSearchWorkerPort {
  identifyShard(simulatedDelayMs?: number): Promise<number>;
  warmupCatalog(seedCount: number): Promise<number>;
}
export const ShardedSearchWorkerPort = defineContract<ShardedSearchWorkerPort>('ShardedSearchWorkerPort');

@RemoteWorker({ name: 'shard-search', mode: 'pool', poolSize: 3 })
export class ShardedSearchWorkerBean implements ShardedSearchWorkerPort {
  private static nextShardSeq = 100;
  private readonly shardId = ++ShardedSearchWorkerBean.nextShardSeq;
  private warmedItems = 0;

  public async identifyShard(simulatedDelayMs = 0): Promise<number> {
    if (simulatedDelayMs > 0) {
      await new Promise<void>(resolve => {
        setTimeout(resolve, simulatedDelayMs);
      });
    }
    return this.shardId;
  }

  @Broadcast((counts: readonly number[]) => counts.reduce((acc, value) => acc + value, 0))
  public async warmupCatalog(seedCount: number): Promise<number> {
    this.warmedItems += seedCount;
    return this.warmedItems;
  }
}

@Singleton()
export class SessionAuditLedger {
  public openedSessions = 0;
  public destroyedSessions = 0;
  public readonly selectedHistory: string[] = [];
}

export interface EditorWorkspaceSessionPort {
  selectItem(itemName: string): Promise<readonly string[]>;
  watchSelections(): Observable<string>;
}
export const EditorWorkspaceSessionPort = defineContract<EditorWorkspaceSessionPort>('EditorWorkspaceSessionPort');

export interface EditorWorkspaceSessionFactory extends RemoteSessionFactory<EditorWorkspaceSessionPort> {}

@WorkerSessionScoped()
@RemoteWorker({ name: 'editor-session', mode: 'stateful', maxConcurrentSessions: 2 })
export class EditorWorkspaceSessionBean implements EditorWorkspaceSessionPort {
  private readonly selections: string[] = [];

  public constructor(private readonly ledger: SessionAuditLedger) {}

  @PostConstruct()
  public onOpen(): void {
    this.ledger.openedSessions += 1;
  }

  @PreDestroy()
  public onClose(): void {
    this.ledger.destroyedSessions += 1;
  }

  public async selectItem(itemName: string): Promise<readonly string[]> {
    this.selections.push(itemName);
    this.ledger.selectedHistory.push(itemName);
    return [...this.selections];
  }

  public watchSelections(): Observable<string> {
    return new Observable<string>(subscriber => {
      for (const item of this.selections) {
        subscriber.next(item);
      }
      subscriber.complete();
    });
  }
}

export interface UnboundedNoteSessionPort {
  appendNote(note: string): Promise<number>;
}
export const UnboundedNoteSessionPort = defineContract<UnboundedNoteSessionPort>('UnboundedNoteSessionPort');

@WorkerSessionScoped()
@RemoteWorker({ name: 'unbounded-note-session', mode: 'stateful' })
export class UnboundedNoteSessionBean implements UnboundedNoteSessionPort {
  private readonly notes: string[] = [];

  public async appendNote(note: string): Promise<number> {
    this.notes.push(note);
    return this.notes.length;
  }
}
