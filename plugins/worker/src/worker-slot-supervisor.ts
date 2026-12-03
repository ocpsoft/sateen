/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Subscriber } from 'rxjs';
import type { WorkerKeepAlivePolicy } from './decorators';
import { WorkerCrashedError } from './errors';
import {
  adaptWorkerEndpoint,
  type NormalizedWorkerEndpoint,
  type WorkerEndpointLike,
  type WorkerWireFrame
} from './protocol';
import { decodeWirePayload } from './serialization';

/**
 * Injectable timer clock used by `@RemoteWorker` `keepAlive: { idleTimeoutMs }` supervision.
 */
export interface WorkerClock {
  /**
   * Schedules `callback` to execute after `delayMs` milliseconds and returns an opaque timer handle.
   *
   * @param callback - Eviction callback.
   * @param delayMs - Idle timeout duration in milliseconds.
   */
  setTimeout(callback: () => void, delayMs: number): unknown;

  /**
   * Cancels a previously scheduled timer handle.
   *
   * @param handle - Timer handle returned by `setTimeout`.
   */
  clearTimeout(handle: unknown): void;
}

export const systemWorkerClock: WorkerClock = {
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>)
};

type PendingUnaryCall = {
  readonly kind: 'unary';
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: unknown) => void;
};

type PendingStreamCall = {
  readonly kind: 'stream';
  readonly subscriber: Subscriber<unknown>;
};

type PendingChannelEntry = PendingUnaryCall | PendingStreamCall;

/**
 * Supervises a single worker endpoint slot, multiplexing concurrent unary RPC and RxJS `Observable` channels,
 * propagating `WorkerCrashedError` on failure, and enforcing `'per-call'` or `{ idleTimeoutMs }` eviction.
 */
export class WorkerSlotSupervisor {
  public readonly endpoint: NormalizedWorkerEndpoint;
  private readonly channels = new Map<number, PendingChannelEntry>();
  private readonly offFrame: () => void;
  private readonly offFailure: () => void;
  private idleTimerHandle: unknown;
  private nextChannelCursor = 0;
  public activeSessions = 0;
  public dead = false;

  public constructor(
    private readonly targetName: string,
    rawEndpoint: WorkerEndpointLike,
    private readonly keepAlive: WorkerKeepAlivePolicy,
    private readonly clock: WorkerClock,
    private readonly onEvict: (slot: WorkerSlotSupervisor) => void
  ) {
    this.endpoint = adaptWorkerEndpoint(rawEndpoint);
    this.offFrame = this.endpoint.onFrame(frame => this.handleIncomingFrame(frame));
    this.offFailure = this.endpoint.onFailure(reason => this.handleCrash(reason));
  }

  public get inFlightCount(): number {
    return this.channels.size;
  }

  public allocateChannelId(): number {
    this.nextChannelCursor = (this.nextChannelCursor % 0x7fffffff) + 1;
    return this.nextChannelCursor;
  }

  public clearIdleTimer(): void {
    if (this.idleTimerHandle !== undefined) {
      this.clock.clearTimeout(this.idleTimerHandle);
      this.idleTimerHandle = undefined;
    }
  }

  public sendUnaryRequest(
    buildFrame: (channelId: number) => WorkerWireFrame,
    transferables?: readonly Transferable[]
  ): Promise<unknown> {
    this.clearIdleTimer();
    const channelId = this.allocateChannelId();
    return new Promise<unknown>((resolve, reject) => {
      this.channels.set(channelId, { kind: 'unary', resolve, reject });
      this.endpoint.send(buildFrame(channelId), transferables);
    });
  }

  public openStreamChannel(
    subscriber: Subscriber<unknown>,
    buildFrame: (channelId: number) => WorkerWireFrame,
    transferables?: readonly Transferable[]
  ): {
    readonly channelId: number;
    readonly cancelFromClient: () => void;
  } {
    this.clearIdleTimer();
    const channelId = this.allocateChannelId();
    this.channels.set(channelId, { kind: 'stream', subscriber });
    this.endpoint.send(buildFrame(channelId), transferables);

    return {
      channelId,
      cancelFromClient: () => {
        if (this.channels.delete(channelId) && !this.dead) {
          this.endpoint.send({ type: 'STREAM_CANCEL', channelId });
          this.checkIdlePolicyAfterCompletion();
        }
      }
    };
  }

  public terminateNow(): void {
    this.dead = true;
    this.clearIdleTimer();
    this.offFrame();
    this.offFailure();
    this.channels.clear();
    this.endpoint.terminate();
  }

  public checkIdlePolicyAfterCompletion(): void {
    if (this.dead || this.channels.size > 0 || this.activeSessions > 0) {
      return;
    }
    if (this.keepAlive === 'per-call') {
      this.onEvict(this);
      this.terminateNow();
      return;
    }
    if (typeof this.keepAlive === 'object') {
      this.clearIdleTimer();
      this.idleTimerHandle = this.clock.setTimeout(() => {
        this.idleTimerHandle = undefined;
        if (!this.dead && this.channels.size === 0 && this.activeSessions === 0) {
          this.onEvict(this);
          this.terminateNow();
        }
      }, this.keepAlive.idleTimeoutMs);
    }
  }

  private handleIncomingFrame(frame: WorkerWireFrame): void {
    const entry = this.channels.get(frame.channelId);
    if (entry === undefined) {
      return;
    }

    if (frame.type === 'OUTPUT_NEXT' && entry.kind === 'stream') {
      entry.subscriber.next(decodeWirePayload(frame.value));
      return;
    }

    if (frame.type === 'OUTPUT_ERROR') {
      this.channels.delete(frame.channelId);
      const decodedErr = decodeWirePayload(frame.error);
      if (entry.kind === 'unary') {
        entry.reject(decodedErr);
      } else {
        entry.subscriber.error(decodedErr);
      }
      this.checkIdlePolicyAfterCompletion();
      return;
    }

    if (frame.type === 'OUTPUT_COMPLETE') {
      this.channels.delete(frame.channelId);
      if (entry.kind === 'unary') {
        entry.resolve(frame.hasValue === true ? decodeWirePayload(frame.value) : undefined);
      } else {
        entry.subscriber.complete();
      }
      this.checkIdlePolicyAfterCompletion();
    }
  }

  private handleCrash(reason: unknown): void {
    if (this.dead) {
      return;
    }
    this.dead = true;
    this.clearIdleTimer();
    this.offFrame();
    this.offFailure();
    this.onEvict(this);

    const detail = reason instanceof Error ? reason.message : 'Worker terminated unexpectedly';
    const crashError = new WorkerCrashedError(this.targetName, detail, reason);
    const pendingEntries = [...this.channels.values()];
    this.channels.clear();
    this.endpoint.terminate();

    for (const pending of pendingEntries) {
      if (pending.kind === 'unary') {
        pending.reject(crashError);
      } else {
        pending.subscriber.error(crashError);
      }
    }
  }
}
