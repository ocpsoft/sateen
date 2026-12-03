/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { type CdiConfig, normalizeRootPath } from '@sateen/cdi/codegen';
import { CdiGraphQueryService } from '../analysis/graph-query-service';
import type {
  CdiMcpConfig,
  JsonObject,
  JsonRpcRequest,
  JsonRpcResponse,
  JsonValue,
  McpCallToolResult,
  McpPluginConfigManifest,
  McpPluginConfigOptions,
  McpServerProcessEntry,
  McpToolDefinition,
  RuntimeContainerSnapshot
} from '../models';
import { queryRuntimeProbeSocket } from '../runtime/runtime-probe';
import {
  parseOptionalStringArrayArgument,
  requireSafeStringArgument,
  resolveSafeWorkspacePath
} from '../security/path-guard';
import { CDI_MCP_TOOL_DEFINITIONS } from './mcp-tool-definitions';

const MCP_PROTOCOL_VERSION = '2024-11-05';
const SERVER_NAME = '@sateen/mcp';
const SERVER_VERSION = '0.1.0';
const MAX_JSON_RPC_LINE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_CACHED_WORKSPACES = 8;

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Configuration options for {@link CdiMcpServer}.
 */
export type CdiMcpServerOptions = {
  /**
   * Project root directory analyzed by static graph and simulation tools (defaults to `process.cwd()`).
   */
  readonly rootDir?: string;

  /**
   * Optional explicit `@sateen` configuration overrides.
   */
  readonly config?: CdiConfig;

  /**
   * Optional `@sateen/mcp` threshold and output settings.
   */
  readonly mcpConfig?: CdiMcpConfig;

  /**
   * Optional in-process {@link RuntimeContainerSnapshot} provider for live container inspection.
   */
  readonly runtimeProbe?: {
    /**
     * Captures a read-only telemetry snapshot of the active container hierarchy.
     */
    snapshot(): RuntimeContainerSnapshot;
  };

  /**
   * Optional default local IPC socket path queried by `cdi_runtime_inspect` when no `socketPath` tool argument is passed.
   */
  readonly defaultSocketPath?: string;

  /**
   * Optional maximum JSON-RPC line frame byte limit on stream transports (defaults to 2 MiB).
   */
  readonly maxFrameBytes?: number;

  /**
   * When `true` (`--allow-workspace-roots`), allows tool calls to pass an active workspace root in `projectDir` outside `rootDir` (intended for IDE-level `.plugin` `mcp_config.json` bundles). Defaults to `false`, confining `projectDir` strictly within `rootDir`.
   */
  readonly allowWorkspaceRoots?: boolean;

  /**
   * Maximum number of secondary `projectDir` query services cached in memory before clearing older entries (defaults to `8`).
   */
  readonly maxCachedWorkspaces?: number;
};

/**
 * Zero-dependency Model Context Protocol (MCP) JSON-RPC 2.0 server exposing `@sateen` buildgen and runtime diagnostics.
 */
export class CdiMcpServer {
  private readonly rootDir: string;
  private readonly queryService: CdiGraphQueryService;
  private readonly workspaceQueryCache = new Map<string, CdiGraphQueryService>();

  public constructor(private readonly options: CdiMcpServerOptions = {}) {
    this.rootDir = normalizeRootPath(options.rootDir ?? process.cwd());
    this.queryService = new CdiGraphQueryService(this.rootDir, options.config, options.mcpConfig);
  }

  /**
   * Returns all MCP tool definitions registered on this server.
   */
  public listTools(): readonly McpToolDefinition[] {
    return CDI_MCP_TOOL_DEFINITIONS;
  }

  /**
   * Evaluates a parsed JSON-RPC 2.0 request or notification (`undefined` is returned for notifications without `id`).
   */
  public async handleRequest(request: JsonRpcRequest): Promise<JsonRpcResponse | undefined> {
    if (request.id === undefined) {
      return undefined;
    }

    const id = request.id;

    if (request.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: {}
          },
          serverInfo: {
            name: SERVER_NAME,
            version: SERVER_VERSION
          }
        }
      };
    }

    if (request.method === 'ping') {
      return {
        jsonrpc: '2.0',
        id,
        result: {}
      };
    }

    if (request.method === 'tools/list') {
      const serializedTools: readonly JsonObject[] = this.listTools().map(tool => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema
      }));
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: serializedTools
        }
      };
    }

    if (request.method === 'tools/call') {
      const toolResult = await this.executeToolCall(request.params ?? {});
      const serializedResult: JsonObject = {
        ...(toolResult.isError !== undefined ? { isError: toolResult.isError } : {}),
        content: toolResult.content.map(entry => ({
          type: entry.type,
          text: entry.text
        }))
      };
      return {
        jsonrpc: '2.0',
        id,
        result: serializedResult
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Method not found: '${request.method}'.`
      }
    };
  }

  /**
   * Parses and handles a single raw JSON-RPC 2.0 message frame, returning a serialized JSON response string (or `undefined` for notifications).
   */
  public async handleRawMessage(rawJsonLine: string): Promise<string | undefined> {
    let parsed: JsonValue;
    try {
      parsed = JSON.parse(rawJsonLine) as JsonValue;
    } catch {
      return JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32700,
          message: 'Parse error: invalid JSON payload.'
        }
      });
    }

    if (!isJsonObject(parsed) || parsed.jsonrpc !== '2.0' || typeof parsed.method !== 'string') {
      const maybeId =
        isJsonObject(parsed) && (typeof parsed.id === 'string' || typeof parsed.id === 'number' || parsed.id === null)
          ? parsed.id
          : null;
      return JSON.stringify({
        jsonrpc: '2.0',
        id: maybeId,
        error: {
          code: -32600,
          message: 'Invalid Request: expected a JSON-RPC 2.0 object with string method.'
        }
      });
    }

    const request: JsonRpcRequest = {
      jsonrpc: '2.0',
      id: typeof parsed.id === 'string' || typeof parsed.id === 'number' || parsed.id === null ? parsed.id : undefined,
      method: parsed.method,
      params: isJsonObject(parsed.params) ? parsed.params : undefined
    };

    const response = await this.handleRequest(request);
    return response === undefined ? undefined : JSON.stringify(response);
  }

  /**
   * Connects newline-delimited JSON-RPC 2.0 framing over `input` and `output` streams.
   */
  public connectStreams(
    input: Readable,
    output: Writable
  ): {
    /**
     * Detaches stream listeners and stops emitting further responses.
     */
    close(): void;
  } {
    let buffer = '';
    let closed = false;

    const processLine = async (line: string): Promise<void> => {
      const trimmed = line.trim();
      if (trimmed.length === 0 || closed) {
        return;
      }
      const reply = await this.handleRawMessage(trimmed);
      if (reply !== undefined && !closed) {
        output.write(`${reply}\n`);
      }
    };

    const maxFrameBytes = this.options.maxFrameBytes ?? MAX_JSON_RPC_LINE_BYTES;
    const onData = (chunk: Buffer | string): void => {
      buffer += String(chunk);
      if (Buffer.byteLength(buffer, 'utf8') > maxFrameBytes) {
        buffer = '';
        output.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Frame size limit exceeded.' }
          })}\n`
        );
        return;
      }
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        void processLine(line);
        newlineIdx = buffer.indexOf('\n');
      }
    };

    input.on('data', onData);
    return {
      close(): void {
        closed = true;
        input.off('data', onData);
      }
    };
  }

  private async executeToolCall(params: JsonObject): Promise<McpCallToolResult> {
    try {
      const toolName = requireSafeStringArgument(params.name, 'name');
      const rawArgs = params.arguments;
      const args: JsonObject = isJsonObject(rawArgs) ? rawArgs : {};
      const targetRootDir = this.resolveTargetProjectDir(args.projectDir);

      if (toolName === 'cdi_get_overview') {
        const slice = args.slice !== undefined ? requireSafeStringArgument(args.slice, 'slice') : undefined;
        return this.formatSuccess(this.getQueryService(targetRootDir).getOverview(slice));
      }

      if (toolName === 'cdi_explain_binding') {
        const target = requireSafeStringArgument(args.target, 'target');
        return this.formatSuccess(this.getQueryService(targetRootDir).explainBinding(target));
      }

      if (toolName === 'cdi_trace_path') {
        const from = requireSafeStringArgument(args.from, 'from');
        const to = requireSafeStringArgument(args.to, 'to');
        return this.formatSuccess(this.getQueryService(targetRootDir).traceDependencyPath(from, to));
      }

      if (toolName === 'cdi_analyze_cut_points') {
        return this.formatSuccess(this.getQueryService(targetRootDir).analyzeCutPoints());
      }

      if (toolName === 'cdi_audit_solid_and_health') {
        return this.formatSuccess(this.getQueryService(targetRootDir).auditSolidAndHealth());
      }

      if (toolName === 'cdi_simulate_refactoring') {
        const markLazy = parseOptionalStringArrayArgument(args.markLazy, 'markLazy');
        const vetoBeans = parseOptionalStringArrayArgument(args.vetoBeans, 'vetoBeans');
        const sliceRoots = parseOptionalStringArrayArgument(args.sliceRoots, 'sliceRoots');
        return this.formatSuccess(
          this.getQueryService(targetRootDir).simulateRefactoring({ markLazy, vetoBeans, sliceRoots })
        );
      }

      if (toolName === 'cdi_runtime_inspect') {
        const requestedSocket =
          args.socketPath !== undefined
            ? requireSafeStringArgument(args.socketPath, 'socketPath')
            : this.options.defaultSocketPath;
        if (requestedSocket !== undefined) {
          const snapshot = await queryRuntimeProbeSocket(requestedSocket, targetRootDir);
          return this.formatSuccess(snapshot);
        }
        if (this.options.runtimeProbe !== undefined) {
          return this.formatSuccess(this.options.runtimeProbe.snapshot());
        }
        return this.formatError(
          'No live runtime container probe is attached. Pass socketPath or configure attachMcpRuntimeProbe(...) in your application.'
        );
      }

      return this.formatError(`Unknown tool '${toolName}'.`);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unexpected tool execution failure.';
      return this.formatError(message);
    }
  }

  private resolveTargetProjectDir(rawProjectDir: JsonValue | undefined): string {
    if (rawProjectDir === undefined) {
      return this.rootDir;
    }
    const validated = requireSafeStringArgument(rawProjectDir, 'projectDir');
    const resolved =
      this.options.allowWorkspaceRoots === true
        ? normalizeRootPath(path.resolve(this.rootDir, validated))
        : resolveSafeWorkspacePath(this.rootDir, validated);

    if (!(fs.existsSync(resolved) && fs.statSync(resolved).isDirectory())) {
      throw new Error(`Project directory does not exist: '${validated}'.`);
    }
    return resolved;
  }

  private getQueryService(targetRootDir: string): CdiGraphQueryService {
    if (targetRootDir === this.rootDir) {
      return this.queryService;
    }
    const cached = this.workspaceQueryCache.get(targetRootDir);
    if (cached !== undefined) {
      return cached;
    }
    const maxEntries = Math.max(1, this.options.maxCachedWorkspaces ?? DEFAULT_MAX_CACHED_WORKSPACES);
    if (this.workspaceQueryCache.size >= maxEntries) {
      this.workspaceQueryCache.clear();
    }
    const created = new CdiGraphQueryService(targetRootDir, this.options.config, this.options.mcpConfig);
    this.workspaceQueryCache.set(targetRootDir, created);
    return created;
  }

  private formatSuccess(payload: object): McpCallToolResult {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(payload, null, 2)
        }
      ]
    };
  }

  private formatError(message: string): McpCallToolResult {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: message
        }
      ]
    };
  }
}

/**
 * Creates a configured {@link CdiMcpServer} instance.
 *
 * @param options - Server root directory, CDI config, and optional runtime probe connection.
 */
export function createCdiMcpServer(options: CdiMcpServerOptions = {}): CdiMcpServer {
  return new CdiMcpServer(options);
}

/**
 * Generates a standard `mcp_config.json` / `.mcp.json` configuration object for agent `.plugin` bundles, Antigravity, Claude Code, and Cursor.
 *
 * @param options - Optional server key (`'sateen-mcp'`), command, `--allow-workspace-roots`, `--root`, `--socket`, and `env` overrides.
 */
export function createMcpPluginConfig(options: McpPluginConfigOptions = {}): McpPluginConfigManifest {
  const serverName = options.serverName ?? 'sateen-mcp';
  const command = options.command ?? 'npx';
  const args: string[] = command === 'npx' ? ['sateen-mcp'] : [];

  if (options.allowWorkspaceRoots !== false) {
    args.push('--allow-workspace-roots');
  }
  if (options.rootDir !== undefined) {
    args.push('--root', options.rootDir);
  }
  if (options.socketPath !== undefined) {
    args.push('--socket', options.socketPath);
  }

  const entry: McpServerProcessEntry = {
    command,
    args,
    ...(options.env !== undefined ? { env: options.env } : {})
  };

  return {
    mcpServers: {
      [serverName]: entry
    }
  };
}
