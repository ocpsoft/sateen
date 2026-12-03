/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { JsonObject, McpToolDefinition } from '../models';

const PROJECT_DIR_PROPERTY: JsonObject = {
  type: 'string',
  description:
    'Optional monorepo package subdirectory (e.g., "packages/checkout") or active workspace path when launched with --allow-workspace-roots.'
};

/**
 * Canonical Model Context Protocol tool definitions exposed by `CdiMcpServer`.
 */
export const CDI_MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: 'cdi_get_overview',
    description:
      'Returns progressive-disclosure @sateen container counts, architectural alerts, @ContainerRoot slice summaries, async @PostConstruct blocker chains, and scope distributions.',
    inputSchema: {
      type: 'object',
      properties: {
        slice: {
          type: 'string',
          description: 'Optional container or @ContainerRoot slice name filter (e.g., "EdgeCheckout").'
        },
        projectDir: PROJECT_DIR_PROPERTY
      },
      additionalProperties: false
    }
  },
  {
    name: 'cdi_explain_binding',
    description:
      'Explains why an interface or bean resolves to a specific implementation, listing @Alternative/@Primary/@Priority precedence, shadowed candidates, @Decorator chains, and interceptors.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Exported interface or bean name (e.g., "PaymentGateway" or "Repository<User>").'
        },
        projectDir: PROJECT_DIR_PROPERTY
      },
      required: ['target'],
      additionalProperties: false
    }
  },
  {
    name: 'cdi_trace_path',
    description:
      'Finds the shortest directed dependency chain between two beans across constructor, field, provider, collection, and Instance<T> edges.',
    inputSchema: {
      type: 'object',
      properties: {
        from: {
          type: 'string',
          description: 'Source consumer bean readable name.'
        },
        to: {
          type: 'string',
          description: 'Target dependency bean readable name.'
        },
        projectDir: PROJECT_DIR_PROPERTY
      },
      required: ['from', 'to'],
      additionalProperties: false
    }
  },
  {
    name: 'cdi_analyze_cut_points',
    description:
      'Analyzes @Lazy() + AsyncProvider<T> async chunk boundaries, flags leaked @Lazy() beans, and ranks high-leverage synchronous cut-point candidates.',
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: PROJECT_DIR_PROPERTY
      },
      additionalProperties: false
    }
  },
  {
    name: 'cdi_audit_solid_and_health',
    description:
      'Runs an in-memory CDI deployment check (reporting MISSING_BINDING, AMBIGUOUS_BINDING, CIRCULAR_DEPENDENCY, CAPTIVE_DEPENDENCY, or EAGER_DEPENDENCY_ON_LAZY_BEAN) and returns SRP/DIP/@Dependent SOLID signals.',
    inputSchema: {
      type: 'object',
      properties: {
        projectDir: PROJECT_DIR_PROPERTY
      },
      additionalProperties: false
    }
  },
  {
    name: 'cdi_simulate_refactoring',
    description:
      'Simulates marking classes @Lazy(), vetoing classes, or extracting a @ContainerRoot slice in memory without modifying any files on disk.',
    inputSchema: {
      type: 'object',
      properties: {
        markLazy: {
          type: 'array',
          items: { type: 'string' },
          description: 'Class names to virtually annotate with @Lazy().'
        },
        vetoBeans: {
          type: 'array',
          items: { type: 'string' },
          description: 'Class names to virtually exclude with @Vetoed().'
        },
        sliceRoots: {
          type: 'array',
          items: { type: 'string' },
          description: 'Hypothetical @ContainerRoot class or interface names to measure slice reachability.'
        },
        projectDir: PROJECT_DIR_PROPERTY
      },
      additionalProperties: false
    }
  },
  {
    name: 'cdi_runtime_inspect',
    description:
      'Queries an attached dev or production @sateen/mcp/runtime probe (in-process or over a local Unix domain socket) for warm beans, cold latencies, child scopes, events, and leak metrics.',
    inputSchema: {
      type: 'object',
      properties: {
        socketPath: {
          type: 'string',
          description: 'Optional local Unix domain socket or Windows named pipe path.'
        },
        projectDir: PROJECT_DIR_PROPERTY
      },
      additionalProperties: false
    }
  }
];
