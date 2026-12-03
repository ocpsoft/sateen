/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unary RPC invocation frame sent from main-thread client to worker host.
 */
export type WorkerCallFrame = {
  /**
   * Frame discriminant (`'CALL'`).
   */
  readonly type: 'CALL';

  /**
   * Multiplexed unsigned 32-bit request channel ID.
   */
  readonly channelId: number;

  /**
   * Logical `@RemoteWorker` slice/bean target name.
   */
  readonly targetName: string;

  /**
   * Invoked method identifier.
   */
  readonly method: string;

  /**
   * Wire-encoded method arguments.
   */
  readonly args: readonly unknown[];

  /**
   * Optional pinned `@Stateful` session identifier.
   */
  readonly sessionId?: number;
};

/**
 * RxJS `Observable` stream initialization frame sent from main-thread client to worker host.
 */
export type WorkerStreamOpenFrame = {
  /**
   * Frame discriminant (`'STREAM_OPEN'`).
   */
  readonly type: 'STREAM_OPEN';

  /**
   * Multiplexed unsigned 32-bit stream channel ID.
   */
  readonly channelId: number;

  /**
   * Logical `@RemoteWorker` slice/bean target name.
   */
  readonly targetName: string;

  /**
   * Invoked streaming method identifier.
   */
  readonly method: string;

  /**
   * Wire-encoded non-stream arguments (`args.slice(1)` when `hasInputStream` is `true`, otherwise all `args`).
   */
  readonly args: readonly unknown[];

  /**
   * True when the first parameter of `method` is an upstream `Observable<In>` (`INPUT_*` frames will follow).
   */
  readonly hasInputStream: boolean;

  /**
   * Optional pinned `@Stateful` session identifier.
   */
  readonly sessionId?: number;
};

/**
 * Upstream `Observable` item frame sent from main-thread client to worker host.
 */
export type WorkerInputNextFrame = {
  /**
   * Frame discriminant (`'INPUT_NEXT'`).
   */
  readonly type: 'INPUT_NEXT';

  /**
   * Active stream channel ID.
   */
  readonly channelId: number;

  /**
   * Wire-encoded upstream emission.
   */
  readonly value: unknown;
};

/**
 * Upstream `Observable` error frame sent from main-thread client to worker host.
 */
export type WorkerInputErrorFrame = {
  /**
   * Frame discriminant (`'INPUT_ERROR'`).
   */
  readonly type: 'INPUT_ERROR';

  /**
   * Active stream channel ID.
   */
  readonly channelId: number;

  /**
   * Wire-encoded upstream error.
   */
  readonly error: unknown;
};

/**
 * Upstream half-close completion frame sent when the caller's input `Observable` completes while downstream stays subscribed.
 */
export type WorkerInputCompleteFrame = {
  /**
   * Frame discriminant (`'INPUT_COMPLETE'`).
   */
  readonly type: 'INPUT_COMPLETE';

  /**
   * Active stream channel ID.
   */
  readonly channelId: number;
};

/**
 * Downstream `Observable` chunk emission frame sent from worker host to main-thread client.
 */
export type WorkerOutputNextFrame = {
  /**
   * Frame discriminant (`'OUTPUT_NEXT'`).
   */
  readonly type: 'OUTPUT_NEXT';

  /**
   * Active stream channel ID.
   */
  readonly channelId: number;

  /**
   * Wire-encoded downstream chunk.
   */
  readonly value: unknown;
};

/**
 * Downstream failure frame sent from worker host to main-thread client for RPC, stream, or session errors.
 */
export type WorkerOutputErrorFrame = {
  /**
   * Frame discriminant (`'OUTPUT_ERROR'`).
   */
  readonly type: 'OUTPUT_ERROR';

  /**
   * Active request or stream channel ID.
   */
  readonly channelId: number;

  /**
   * Wire-encoded error payload.
   */
  readonly error: unknown;
};

/**
 * Downstream completion frame sent from worker host to main-thread client when an RPC resolves or a stream completes.
 */
export type WorkerOutputCompleteFrame = {
  /**
   * Frame discriminant (`'OUTPUT_COMPLETE'`).
   */
  readonly type: 'OUTPUT_COMPLETE';

  /**
   * Active request or stream channel ID.
   */
  readonly channelId: number;

  /**
   * Optional resolved unary RPC or `SESSION_OPEN` result value.
   */
  readonly value?: unknown;

  /**
   * True when `value` carries a unary RPC response payload.
   */
  readonly hasValue?: boolean;
};

/**
 * Downstream cancellation frame sent from main-thread client when a subscriber unsubscribes early.
 */
export type WorkerStreamCancelFrame = {
  /**
   * Frame discriminant (`'STREAM_CANCEL'`).
   */
  readonly type: 'STREAM_CANCEL';

  /**
   * Cancelled stream channel ID.
   */
  readonly channelId: number;
};

/**
 * Stateful session allocation frame sent from main-thread client to worker host.
 */
export type WorkerSessionOpenFrame = {
  /**
   * Frame discriminant (`'SESSION_OPEN'`).
   */
  readonly type: 'SESSION_OPEN';

  /**
   * Request channel ID.
   */
  readonly channelId: number;

  /**
   * Target `@Stateful` `@RemoteWorker` slice identifier.
   */
  readonly targetName: string;
};

/**
 * Stateful session teardown frame sent from main-thread client to dispose the `worker-session` child scope.
 */
export type WorkerSessionDisposeFrame = {
  /**
   * Frame discriminant (`'SESSION_DISPOSE'`).
   */
  readonly type: 'SESSION_DISPOSE';

  /**
   * Request channel ID.
   */
  readonly channelId: number;

  /**
   * Session identifier previously returned by `SESSION_OPEN`.
   */
  readonly sessionId: number;
};

/**
 * Complete discriminated union of multiplexed wire frames exchanged between `@sateen/plugin-worker` clients and hosts.
 */
export type WorkerWireFrame =
  | WorkerCallFrame
  | WorkerStreamOpenFrame
  | WorkerInputNextFrame
  | WorkerInputErrorFrame
  | WorkerInputCompleteFrame
  | WorkerOutputNextFrame
  | WorkerOutputErrorFrame
  | WorkerOutputCompleteFrame
  | WorkerStreamCancelFrame
  | WorkerSessionOpenFrame
  | WorkerSessionDisposeFrame;

/**
 * Structural cross-runtime endpoint matching Web `Worker`, `MessagePort`, `DedicatedWorkerGlobalScope`,
 * and Node `node:worker_threads` `Worker` / `MessagePort`.
 */
export interface WorkerEndpointLike {
  /**
   * Sends a structured-clone message with optional zero-copy `Transferable` ownership transfer.
   *
   * @param message - Wire frame payload.
   * @param transfer - Optional transferable buffers/ports.
   */
  postMessage(message: unknown, transfer?: readonly Transferable[]): void;

  /**
   * Standard DOM `EventTarget` listener registration (Web `Worker` / `MessagePort`).
   */
  addEventListener?(type: string, listener: (event: unknown) => void): void;

  /**
   * Standard DOM `EventTarget` listener removal (Web `Worker` / `MessagePort`).
   */
  removeEventListener?(type: string, listener: (event: unknown) => void): void;

  /**
   * Node `EventEmitter` listener registration (`node:worker_threads`).
   */
  on?(event: string, listener: (...args: unknown[]) => void): unknown;

  /**
   * Node `EventEmitter` listener removal (`node:worker_threads`).
   */
  off?(event: string, listener: (...args: unknown[]) => void): unknown;

  /**
   * Starts message delivery on a `MessagePort` when required.
   */
  start?(): void;

  /**
   * Terminates a `Worker` instance.
   */
  terminate?(): unknown;

  /**
   * Closes a `MessagePort` endpoint.
   */
  close?(): void;
}

/**
 * Normalized transport adapter wrapping any {@link WorkerEndpointLike}.
 */
export interface NormalizedWorkerEndpoint {
  /**
   * Sends a wire frame with optional zero-copy transferables.
   *
   * @param frame - Protocol frame to transmit.
   * @param transferables - Optional transferable buffers.
   */
  send(frame: WorkerWireFrame, transferables?: readonly Transferable[]): void;

  /**
   * Subscribes to incoming `WorkerWireFrame` messages and returns an unsubscribe callback.
   *
   * @param handler - Callback invoked for each valid protocol frame.
   */
  onFrame(handler: (frame: WorkerWireFrame) => void): () => void;

  /**
   * Subscribes to worker crash, structured-clone `messageerror`, or unexpected disconnect events.
   *
   * @param handler - Callback invoked when the endpoint fails or closes.
   */
  onFailure(handler: (reason: unknown) => void): () => void;

  /**
   * Terminates or closes the underlying worker/port.
   */
  terminate(): void;
}

const VALID_FRAME_TYPES = new Set<string>([
  'CALL',
  'STREAM_OPEN',
  'INPUT_NEXT',
  'INPUT_ERROR',
  'INPUT_COMPLETE',
  'OUTPUT_NEXT',
  'OUTPUT_ERROR',
  'OUTPUT_COMPLETE',
  'STREAM_CANCEL',
  'SESSION_OPEN',
  'SESSION_DISPOSE'
]);

/**
 * Type guard verifying whether `candidate` is a valid {@link WorkerWireFrame}.
 *
 * @param candidate - Deserialized message payload.
 */
export function isWorkerWireFrame(candidate: unknown): candidate is WorkerWireFrame {
  if (candidate === null || typeof candidate !== 'object') {
    return false;
  }
  const record = candidate as { readonly type?: unknown; readonly channelId?: unknown };
  return typeof record.type === 'string' && VALID_FRAME_TYPES.has(record.type) && typeof record.channelId === 'number';
}

/**
 * Wraps a Web `Worker`, `MessagePort`, or Node `worker_threads` endpoint in a uniform {@link NormalizedWorkerEndpoint}.
 *
 * @param raw - Underlying worker or message port endpoint.
 */
export function adaptWorkerEndpoint(raw: WorkerEndpointLike): NormalizedWorkerEndpoint {
  const usesNodeEmitter = typeof raw.on === 'function' && typeof raw.off === 'function';

  return {
    send(frame: WorkerWireFrame, transferables?: readonly Transferable[]): void {
      if (transferables !== undefined && transferables.length > 0) {
        raw.postMessage(frame, transferables);
      } else {
        raw.postMessage(frame);
      }
    },

    onFrame(handler: (frame: WorkerWireFrame) => void): () => void {
      if (usesNodeEmitter) {
        const listener = (data: unknown): void => {
          if (isWorkerWireFrame(data)) {
            handler(data);
          }
        };
        raw.on?.('message', listener);
        return () => {
          raw.off?.('message', listener);
        };
      }

      const domListener = (event: unknown): void => {
        const payload = (event as { readonly data?: unknown }).data;
        if (isWorkerWireFrame(payload)) {
          handler(payload);
        }
      };
      raw.addEventListener?.('message', domListener);
      raw.start?.();
      return () => {
        raw.removeEventListener?.('message', domListener);
      };
    },

    onFailure(handler: (reason: unknown) => void): () => void {
      if (usesNodeEmitter) {
        const onErr = (err: unknown): void => handler(err);
        const onMsgErr = (err: unknown): void => handler(err);
        const onExit = (code: unknown): void => {
          if (typeof code === 'number' && code !== 0) {
            handler(new Error(`Worker exited with non-zero code ${code}`));
          }
        };
        const onClose = (): void => {
          handler(new Error('Worker transport closed'));
        };
        raw.on?.('error', onErr);
        raw.on?.('messageerror', onMsgErr);
        raw.on?.('exit', onExit);
        raw.on?.('close', onClose);
        return () => {
          raw.off?.('error', onErr);
          raw.off?.('messageerror', onMsgErr);
          raw.off?.('exit', onExit);
          raw.off?.('close', onClose);
        };
      }

      const domErr = (event: unknown): void => handler(event);
      raw.addEventListener?.('error', domErr);
      raw.addEventListener?.('messageerror', domErr);
      return () => {
        raw.removeEventListener?.('error', domErr);
        raw.removeEventListener?.('messageerror', domErr);
      };
    },

    terminate(): void {
      if (typeof raw.terminate === 'function') {
        void raw.terminate();
      } else {
        raw.close?.();
      }
    }
  };
}
