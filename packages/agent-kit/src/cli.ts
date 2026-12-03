/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import {
  checkAgentKitFreshness,
  getAgentKitPluginManifestPath,
  type InstallAgentKitOptions,
  installAgentKit
} from './agent-kit-installer';

/**
 * Output logger sink consumed by {@link runAgentKitCli}.
 */
export interface AgentKitCliLogger {
  /**
   * Writes an informational status line.
   */
  info(message: string): void;

  /**
   * Writes an error diagnostic line.
   */
  error(message: string): void;
}

const USAGE_TEXT = [
  'Usage: sateen-agents [init|check|print-plugin-path] [options]',
  '',
  'Commands:',
  '  init                Install or update .agents/rules, .agents/skills, and installed sateenAgent plugin packs (default)',
  '  check               Verify installed rules, skills, plugin packs, and fenced sections are current',
  '  print-plugin-path   Print the package directory containing plugin.json for .agents/plugins.json',
  '',
  'Options:',
  '  --check             Run non-mutating freshness verification (same as `check`)',
  '  --with-angular      Force inclusion of @sateen/plugin-angular rules (or Angular fallback)',
  '  --no-angular        Omit @sateen/plugin-angular rules even if Angular is installed',
  '  --agents-md         Insert or update a fenced <!-- sateen:begin --> section in AGENTS.md',
  '  --claude-md         Insert or update a fenced <!-- sateen:begin --> section in CLAUDE.md',
  '  --root <dir>        Target workspace root directory (defaults to process.cwd())',
  '  -h, --help          Show this help message'
].join('\n');

type CliCommandMode = 'init' | 'check' | 'print-plugin-path' | 'help';

function formatDiscoveredPluginsSuffix(discoveredPlugins: readonly string[]): string {
  return discoveredPlugins.length > 0 ? ` (plugins: ${discoveredPlugins.join(', ')})` : '';
}

/**
 * Executes the `sateen-agents` CLI for the supplied argument vector.
 *
 * @param argv - CLI arguments following `sateen-agents`.
 * @param cwd - Working directory used when `--root` is omitted (defaults to `process.cwd()`).
 * @param logger - Output sink for informational and error messages (defaults to `console`).
 * @returns Exit status code (`0` on success, `1` on invalid arguments, error, or stale `--check`).
 */
export function runAgentKitCli(
  argv: readonly string[],
  cwd: string = process.cwd(),
  logger: AgentKitCliLogger = console
): number {
  let mode: CliCommandMode = 'init';
  let startIndex = 0;

  const first = argv[0];
  if (first !== undefined && !first.startsWith('-')) {
    if (first === 'init' || first === 'check' || first === 'print-plugin-path' || first === 'help') {
      mode = first;
      startIndex = 1;
    } else {
      logger.error(
        `[sateen-agents] Unknown command '${first}'. Expected 'init', 'check', 'print-plugin-path', or 'help'.`
      );
      return 1;
    }
  }

  let rootDir = cwd;
  let withAngular = false;
  let noAngular = false;
  let agentsMdEnabled = false;
  let claudeMdEnabled = false;

  for (let index = startIndex; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      mode = 'help';
    } else if (arg === '--check') {
      mode = 'check';
    } else if (arg === '--with-angular') {
      withAngular = true;
    } else if (arg === '--no-angular') {
      noAngular = true;
    } else if (arg === '--agents-md') {
      agentsMdEnabled = true;
    } else if (arg === '--claude-md') {
      claudeMdEnabled = true;
    } else if (arg === '--root') {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('-')) {
        logger.error("[sateen-agents] Missing path argument for '--root'.");
        return 1;
      }
      rootDir = path.resolve(cwd, next);
      index += 1;
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length).trim();
      if (value.length === 0) {
        logger.error("[sateen-agents] Missing path argument for '--root'.");
        return 1;
      }
      rootDir = path.resolve(cwd, value);
    } else {
      logger.error(`[sateen-agents] Unknown option '${arg}'. Run 'sateen-agents --help' for usage.`);
      return 1;
    }
  }

  if (mode === 'help') {
    logger.info(USAGE_TEXT);
    return 0;
  }

  if (withAngular && noAngular) {
    logger.error("[sateen-agents] Cannot combine '--with-angular' and '--no-angular'.");
    return 1;
  }

  if (mode === 'print-plugin-path') {
    logger.info(path.dirname(getAgentKitPluginManifestPath()));
    return 0;
  }

  const options: InstallAgentKitOptions = {
    rootDir,
    angularEnabled: withAngular ? true : noAngular ? false : undefined,
    agentsMdEnabled,
    claudeMdEnabled
  };

  try {
    if (mode === 'check') {
      const result = checkAgentKitFreshness(options);
      if (!result.fresh) {
        logger.error(
          `[sateen-agents] Agent rules/skills are missing or out of date (${result.staleFiles.join(', ')}). Run \`npx sateen-agents init\`.`
        );
        return 1;
      }
      logger.info(
        `[sateen-agents] All ${result.verifiedFiles.length} @sateen agent file(s) are up to date${formatDiscoveredPluginsSuffix(result.discoveredPlugins)}.`
      );
      return 0;
    }

    const result = installAgentKit(options);
    const pluginSuffix = formatDiscoveredPluginsSuffix(result.discoveredPlugins);
    if (result.writtenFiles.length === 0) {
      logger.info(
        `[sateen-agents] All ${result.unchangedFiles.length} @sateen agent file(s) are already up to date${pluginSuffix}.`
      );
    } else {
      logger.info(
        `[sateen-agents] Updated ${result.writtenFiles.length} file(s) in ${result.rootDir}${pluginSuffix}: ${result.writtenFiles.join(', ')}`
      );
    }
    return 0;
  } catch (err) {
    logger.error(`[sateen-agents] ${(err as Error).message}`);
    return 1;
  }
}
