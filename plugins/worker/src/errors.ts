/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Thrown when an active Web Worker or `worker_threads` endpoint crashes, disconnects unexpectedly,
 * or emits a structured-clone `messageerror` while calls or streams are in flight.
 */
export class WorkerCrashedError extends Error {
  /**
   * Logical target name of the crashed `@RemoteWorker` slice.
   */
  public readonly targetName: string;

  /**
   * Underlying cause event or error reported by the worker runtime, when available.
   */
  public readonly causeReason?: unknown;

  /**
   * Creates a structured worker crash error.
   *
   * @param targetName - Logical worker slice identifier.
   * @param message - Diagnostic summary of the worker failure.
   * @param causeReason - Optional underlying error or event payload.
   */
  public constructor(targetName: string, message: string, causeReason?: unknown) {
    super(`[WorkerCrashedError:${targetName}] ${message}`);
    this.name = 'WorkerCrashedError';
    this.targetName = targetName;
    this.causeReason = causeReason;
  }
}

/**
 * Thrown when opening a new `@Stateful` worker session exceeds the opt-in `maxConcurrentSessions` ceiling.
 */
export class WorkerSessionLimitError extends Error {
  /**
   * Logical target name of the `@RemoteWorker` stateful session bean.
   */
  public readonly targetName: string;

  /**
   * Configured maximum concurrent session count that was reached.
   */
  public readonly maxConcurrentSessions: number;

  /**
   * Creates a session concurrency ceiling error.
   *
   * @param targetName - Logical worker slice identifier.
   * @param maxConcurrentSessions - Configured concurrency cap.
   */
  public constructor(targetName: string, maxConcurrentSessions: number) {
    super(
      `[WorkerSessionLimitError:${targetName}] Maximum concurrent worker sessions (${maxConcurrentSessions}) reached.`
    );
    this.name = 'WorkerSessionLimitError';
    this.targetName = targetName;
    this.maxConcurrentSessions = maxConcurrentSessions;
  }
}

/**
 * Thrown when `Worker` execution is unavailable in the active runtime and `fallback` is `'error'`.
 */
export class WorkerUnavailableError extends Error {
  /**
   * Logical target name of the `@RemoteWorker` bean.
   */
  public readonly targetName: string;

  /**
   * Creates a worker runtime unavailability error.
   *
   * @param targetName - Logical worker slice identifier.
   */
  public constructor(targetName: string) {
    super(
      `[WorkerUnavailableError:${targetName}] Web Worker runtime is unavailable and fallback mode is set to 'error'.`
    );
    this.name = 'WorkerUnavailableError';
    this.targetName = targetName;
  }
}
