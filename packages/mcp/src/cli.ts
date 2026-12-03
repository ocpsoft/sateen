/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Readable, Writable } from 'node:stream';
import { createCdiMcpServer, createMcpPluginConfig } from './server/mcp-server';

const CLI_VERSION = '0.1.0';
const CLI_USAGE = `sateen-mcp v${CLI_VERSION}
Model Context Protocol (MCP) server for @sateen buildgen metadata & runtime diagnostics.

Usage:
  sateen-mcp [--root <projectDir>] [--socket <socketPath>] [--allow-workspace-roots]
  sateen-mcp --print-mcp-config [--allow-workspace-roots] [--root <projectDir>] [--socket <socketPath>]
  sateen-mcp --help | --version
`;

/**
 * Standard stream and working-directory host passed to {@link runMcpCli}.
 */
export type McpCliIo = {
  /**
   * Input stream carrying newline-delimited JSON-RPC 2.0 MCP requests.
   */
  readonly stdin: Readable;

  /**
   * Output stream receiving newline-delimited JSON-RPC 2.0 MCP responses.
   */
  readonly stdout: Writable;

  /**
   * Diagnostic error stream (never used for JSON-RPC frames).
   */
  readonly stderr: Writable;

  /**
   * Default working directory when `--root` is omitted.
   */
  readonly cwd: string;
};

/**
 * Executes the `sateen-mcp` Model Context Protocol stdio server CLI.
 *
 * @param argv - Command-line arguments after `node sateen-mcp`.
 * @param io - Optional injectable stdio streams and working directory for testing.
 */
export async function runMcpCli(argv: readonly string[], io?: Partial<McpCliIo>): Promise<number> {
  const stdin = io?.stdin ?? process.stdin;
  const stdout = io?.stdout ?? process.stdout;
  const stderr = io?.stderr ?? process.stderr;
  const defaultCwd = io?.cwd ?? process.cwd();
  let explicitRoot: string | undefined;
  let defaultSocketPath: string | undefined;
  let allowWorkspaceRoots = false;
  let printMcpConfig = false;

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
    if (arg === '--allow-workspace-roots') {
      allowWorkspaceRoots = true;
      continue;
    }
    if (arg === '--print-mcp-config') {
      printMcpConfig = true;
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
    if (arg === '--socket') {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('-')) {
        stderr.write('Missing path argument after --socket.\n');
        return 1;
      }
      defaultSocketPath = next;
      index += 1;
      continue;
    }
    stderr.write(`Unknown option '${arg}'. Pass --help for usage.\n`);
    return 1;
  }

  if (printMcpConfig) {
    const manifest = createMcpPluginConfig({
      allowWorkspaceRoots,
      rootDir: explicitRoot,
      socketPath: defaultSocketPath
    });
    stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
    return 0;
  }

  const server = createCdiMcpServer({
    rootDir: explicitRoot ?? defaultCwd,
    defaultSocketPath,
    allowWorkspaceRoots
  });

  const handle = server.connectStreams(stdin, stdout);
  await new Promise<void>(resolve => {
    const onDone = (): void => {
      handle.close();
      resolve();
    };
    stdin.once('end', onDone);
    stdin.once('close', onDone);
  });
  return 0;
}
