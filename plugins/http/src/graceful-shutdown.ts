/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DisposableContainer } from './types';

/**
 * Supported POSIX termination signals wired by {@link registerGracefulShutdown}.
 */
export type ShutdownSignal = 'SIGTERM' | 'SIGINT';

/**
 * Minimal structural Node `process` signal emitter contract so shutdown hooks can be tested deterministically without terminating the test runner.
 */
export interface SignalProcessLike {
  /**
   * Registers a signal listener on the process object.
   */
  on(event: ShutdownSignal, listener: (signal: ShutdownSignal) => void): unknown;

  /**
   * Removes a previously registered signal listener when supported (`EventEmitter.prototype.off`).
   */
  off?(event: ShutdownSignal, listener: (signal: ShutdownSignal) => void): unknown;

  /**
   * Removes a previously registered signal listener on legacy `EventEmitter` implementations.
   */
  removeListener?(event: ShutdownSignal, listener: (signal: ShutdownSignal) => void): unknown;
}

/**
 * Detailed configuration options for {@link registerGracefulShutdown}.
 */
export type GracefulShutdownOptions = {
  /**
   * Signals to intercept once (defaults to `['SIGTERM', 'SIGINT']`).
   */
  readonly signals?: readonly ShutdownSignal[];

  /**
   * Target process signal emitter (defaults to `globalThis.process`).
   */
  readonly process?: SignalProcessLike;

  /**
   * Optional callback invoked after `container.dispose()` completes without error.
   */
  readonly onDisposed?: (signal: ShutdownSignal) => void;

  /**
   * Optional callback invoked if `container.dispose()` rejects.
   */
  readonly onError?: (error: unknown, signal: ShutdownSignal) => void;
};

/**
 * Handle returned by {@link registerGracefulShutdown} for manual listener detachment and awaiting in-flight container disposal.
 */
export interface GracefulShutdownHandle {
  /**
   * Detaches registered signal listeners from the process (idempotent).
   */
  unregister(): void;

  /**
   * Active or settled `container.dispose()` promise once a shutdown signal has fired, or `undefined` before shutdown begins.
   */
  readonly disposal: Promise<void> | undefined;
}

const DEFAULT_SIGNALS: readonly ShutdownSignal[] = ['SIGTERM', 'SIGINT'];

function isSignalProcessLike(
  optionsOrProcess: SignalProcessLike | GracefulShutdownOptions
): optionsOrProcess is SignalProcessLike {
  return 'on' in optionsOrProcess && typeof optionsOrProcess.on === 'function';
}

function detachSignalListener(
  targetProcess: SignalProcessLike,
  signal: ShutdownSignal,
  listener: (received: ShutdownSignal) => void
): void {
  if (targetProcess.off !== undefined) {
    targetProcess.off(signal, listener);
    return;
  }
  targetProcess.removeListener?.(signal, listener);
}

/**
 * Wires `SIGTERM` and `SIGINT` once on `process` (or a provided {@link SignalProcessLike} / {@link GracefulShutdownOptions})
 * to `await container.dispose()`, coalescing duplicate signals so container teardown runs at most once.
 *
 * @param container - Generated CDI container, `ContainerScope`, or `TestDeployment` implementing `dispose()`.
 * @param optionsOrProcess - Optional `process` emitter or structured {@link GracefulShutdownOptions}.
 */
export function registerGracefulShutdown(
  container: DisposableContainer,
  optionsOrProcess?: SignalProcessLike | GracefulShutdownOptions
): GracefulShutdownHandle {
  const resolvedOptions: GracefulShutdownOptions =
    optionsOrProcess === undefined
      ? {}
      : isSignalProcessLike(optionsOrProcess)
        ? { process: optionsOrProcess }
        : optionsOrProcess;

  const targetProcess = resolvedOptions.process ?? (globalThis.process as SignalProcessLike);
  const signals = resolvedOptions.signals ?? DEFAULT_SIGNALS;
  let detached = false;
  let disposalPromise: Promise<void> | undefined;

  const listener = (signal: ShutdownSignal): void => {
    unregister();
    if (disposalPromise !== undefined) {
      return;
    }
    disposalPromise = Promise.resolve()
      .then(() => container.dispose())
      .then(
        () => {
          resolvedOptions.onDisposed?.(signal);
        },
        (error: unknown) => {
          resolvedOptions.onError?.(error, signal);
        }
      );
  };

  const unregister = (): void => {
    if (detached) {
      return;
    }
    detached = true;
    for (const signal of signals) {
      detachSignalListener(targetProcess, signal, listener);
    }
  };

  for (const signal of signals) {
    targetProcess.on(signal, listener);
  }

  return {
    unregister,
    get disposal(): Promise<void> | undefined {
      return disposalPromise;
    }
  };
}
