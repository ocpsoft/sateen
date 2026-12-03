/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Command-line runner for the `sateen-lsp` Language Server Protocol stdio binary.
 *
 * @packageDocumentation
 */

import type { Readable, Writable } from 'node:stream';
import type { LspDiagnosticsBackend, LspDiagnosticsBackendFactory } from './models/lsp-backend-models';
import { createCdiLspServer } from './server/cdi-lsp-server';

const CLI_VERSION = '0.1.0';
const CLI_USAGE = `sateen-lsp v${CLI_VERSION}
Language Server Protocol (LSP 3.17) companion server for @sateen live diagnostics & Quick Fixes.

Usage:
  sateen-lsp [--stdio] [--root <projectDir> | --root=<projectDir>]
  sateen-lsp --help | --version
`;

/**
 * Injectable stdio stream, working-directory, and backend options passed to {@link runLspCli}.
 */
export type LspCliOptions = {
  /**
   * Readable stream carrying `Content-Length`-framed LSP client messages (defaults to `process.stdin`).
   */
  readonly stdin?: Readable;

  /**
   * Writable stream receiving `Content-Length`-framed LSP server messages (defaults to `process.stdout`).
   */
  readonly stdout?: Writable;

  /**
   * Diagnostic error stream used strictly for CLI flag errors (defaults to `process.stderr`).
   */
  readonly stderr?: Writable;

  /**
   * Fallback working directory when `--root` is omitted.
   */
  readonly cwd?: string;

  /**
   * Optional injected {@link LspDiagnosticsBackend} collaborator.
   */
  readonly backend?: LspDiagnosticsBackend;

  /**
   * Optional custom {@link LspDiagnosticsBackendFactory}.
   */
  readonly backendFactory?: LspDiagnosticsBackendFactory;

  /**
   * Optional diagnostic debounce window in milliseconds.
   */
  readonly debounceMs?: number;
};

/**
 * Executes the `sateen-lsp` Language Server Protocol stdio server CLI.
 *
 * @param argv - Command-line arguments after `node sateen-lsp`.
 * @param options - Optional injectable stdio streams, working directory, and backend overrides.
 */
export async function runLspCli(argv: readonly string[], options: LspCliOptions = {}): Promise<number> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  let explicitRoot: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      stdout.write(`${CLI_USAGE}\n`);
      return 0;
    }
    if (arg === '--version' || arg === '-v') {
      stdout.write(`${CLI_VERSION}\n`);
      return 0;
    }
    if (arg === '--stdio') {
      continue;
    }
    if (arg === '--root') {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('-')) {
        stderr.write('Missing directory argument after --root.\n');
        return 1;
      }
      explicitRoot = next;
      index += 1;
      continue;
    }
    if (arg.startsWith('--root=')) {
      const rootValue = arg.slice('--root='.length);
      if (rootValue.length === 0) {
        stderr.write('Missing directory argument after --root=.\n');
        return 1;
      }
      explicitRoot = rootValue;
      continue;
    }
    stderr.write(`Unknown option '${arg}'. Pass --help for usage.\n`);
    return 1;
  }

  const resolvedRoot = explicitRoot ?? options.cwd;

  return await new Promise<number>(resolve => {
    const onStreamEnd = (): void => {
      finish(0);
    };

    const finish = (exitCode: number): void => {
      stdin.off('end', onStreamEnd);
      stdin.off('close', onStreamEnd);
      handle.close();
      stdin.pause();
      resolve(exitCode);
    };

    const server = createCdiLspServer({
      ...(resolvedRoot !== undefined ? { rootDir: resolvedRoot } : {}),
      backend: options.backend,
      backendFactory: options.backendFactory,
      debounceMs: options.debounceMs,
      onExit: exitCode => finish(exitCode)
    });

    const handle = server.connectStreams(stdin, stdout);
    stdin.once('end', onStreamEnd);
    stdin.once('close', onStreamEnd);
  });
}
