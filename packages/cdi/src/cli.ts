/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CdiConfig,
  type ContainerWatchHandle,
  checkContainerFreshness,
  type GenerateContainerResult,
  generateContainer,
  generateSpiManifest,
  loadProjectConfig,
  type WatchDirectoryAdapter,
  watchContainer
} from './codegen';

export type { ContainerWatchHandle, WatchDirectoryAdapter };

/**
 * Output logger sink consumed by {@link runCli}.
 */
export interface CliLogger {
  /**
   * Logs an informational status message.
   *
   * @param msg - Status line to emit.
   */
  info(msg: string): void;

  /**
   * Logs an error diagnostic message.
   *
   * @param msg - Diagnostic error line to emit.
   */
  error(msg: string): void;
}

/**
 * Optional execution hooks for {@link runCli}.
 */
export interface RunCliOptions {
  /**
   * Optional directory watch adapter used when running `sateen watch`.
   */
  readonly watchAdapter?: WatchDirectoryAdapter;

  /**
   * Optional callback receiving the active watcher handle when `sateen watch` starts.
   */
  readonly onWatchReady?: (handle: ContainerWatchHandle) => void;
}

/**
 * Executes the `sateen` CLI (`generate`, `check`, `watch`, `build-spi`) for the supplied argument vector.
 *
 * `sateen watch` (and `sateen watch --initial`) always performs an initial incremental compilation pass before
 * registering directory watchers and emits a deterministic `[sateen] Ready and watching (...)` status line so
 * `.gitignore`-friendly fresh clones and `concurrently` / `ng serve` / `ionic serve` dev pipelines synchronize cleanly.
 *
 * @param argv - CLI arguments following `node sateen` (for example `['watch', '--initial']`).
 * @param cwd - Working directory (defaults to `process.cwd()`).
 * @param logger - Optional output sink for status and error reporting.
 * @param options - Optional watch adapter and lifecycle hooks.
 * @returns Exit status code (`0` on success, `1` on error or stale check).
 */
export async function runCli(
  argv: readonly string[],
  cwd: string = process.cwd(),
  logger: CliLogger = console,
  options?: RunCliOptions
): Promise<number> {
  const command = argv[0] ?? 'generate';
  let outputOverride: string | undefined;
  for (let idx = 1; idx < argv.length; idx += 1) {
    const arg = argv[idx] as string;
    if (arg === '--initial') {
      continue;
    }
    if (arg === '--output') {
      const next = argv[idx + 1];
      if (next === undefined || next.startsWith('-')) {
        logger.error("[sateen] Missing path argument for '--output'.");
        return 1;
      }
      outputOverride = next;
      idx += 1;
    } else if (arg.startsWith('--output=')) {
      const val = arg.slice('--output='.length).trim();
      if (val.length === 0) {
        logger.error("[sateen] Missing path argument for '--output'.");
        return 1;
      }
      outputOverride = val;
    } else if (arg.startsWith('-')) {
      logger.error(`[sateen] Unknown option '${arg}'.`);
      return 1;
    }
  }
  try {
    const cliOverrides: CdiConfig = outputOverride !== undefined ? { output: outputOverride } : {};
    const config = loadProjectConfig(cwd, cliOverrides);
    if (command === 'generate') {
      const result = generateContainer(config);
      logger.info(`[sateen] Generated ${result.outputPath} (${result.beanCount} beans).`);
      return 0;
    }
    if (command === 'check') {
      const fresh = checkContainerFreshness(config);
      if (!fresh) {
        logger.error('[sateen] Container file is missing or out of date. Run `sateen generate`.');
        return 1;
      }
      logger.info('[sateen] Container file is up to date.');
      return 0;
    }
    if (command === 'build-spi') {
      const spiResult = generateSpiManifest({
        rootDir: cwd,
        output: outputOverride,
        scan: config.scan,
        tsconfig: config.tsconfig
      });
      logger.info(
        `[sateen] Generated ${spiResult.outputPath} for '${spiResult.packageName}' (${spiResult.classCount} classes, ${spiResult.interfaceCount} interfaces).`
      );
      return 0;
    }
    if (command === 'watch') {
      let isInitialPass = true;
      const handle = watchContainer(
        config,
        (err, res) => {
          if (err !== undefined) {
            logger.error(`[sateen] ${err.message}`);
            return;
          }
          const compileResult = res as GenerateContainerResult;
          if (compileResult.written) {
            logger.info(`[sateen] Updated ${compileResult.outputPath}`);
          }
          if (isInitialPass) {
            isInitialPass = false;
            const stateLabel = compileResult.written ? 'generated' : 'up to date';
            logger.info(
              `[sateen] Ready and watching (${stateLabel}: ${compileResult.outputPath}, ${compileResult.beanCount} beans).`
            );
          }
        },
        options?.watchAdapter
      );
      options?.onWatchReady?.(handle);
      return 0;
    }
    logger.error(`[sateen] Unknown command '${command}'. Expected 'generate', 'check', 'watch', or 'build-spi'.`);
    return 1;
  } catch (err) {
    logger.error(`[sateen] ${(err as Error).message}`);
    return 1;
  }
}
