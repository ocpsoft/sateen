/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createContainerScope, createStartupCoordinator } from '@sateen/cdi';
import { type CdiExtension, generateContainer, type ResolvedStartupTask } from '@sateen/cdi/codegen';
import { afterEach, describe, expect, it } from 'vitest';
import {
  attachMcpRuntimeProbeSync,
  CdiGraphQueryService,
  type CdiLlmMetadataManifest,
  createCdiMcpServer,
  createMcpMetadataExtension,
  DEFAULT_MCP_METADATA_RELATIVE_PATH
} from '../src/index';

type TempWorkspace = {
  readonly rootDir: string;
  write(relPath: string, content: string): string;
};

const activeTempDirs: string[] = [];

function createTempWorkspace(): TempWorkspace {
  const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sateen-mcp-startup-'));
  const rootDir = fs.realpathSync(rawDir);
  activeTempDirs.push(rootDir);
  fs.writeFileSync(
    path.join(rootDir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true
        },
        include: ['src']
      },
      null,
      2
    ),
    'utf8'
  );
  return {
    rootDir,
    write(relPath: string, content: string): string {
      const fullPath = path.join(rootDir, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, 'utf8');
      return fullPath;
    }
  };
}

function seedStartupArchitectureWorkspace(ws: TempWorkspace): CdiExtension {
  ws.write(
    'src/startup-beans.ts',
    `
import { ContainerRoot, Lazy, Priority, SessionScoped, Singleton, Startup } from '@sateen/cdi';

export class OrderPlacedEvent {
  public constructor(public readonly orderId: string) {}
}

@Singleton()
export class AuditLogger {
  public readonly entries: string[] = [];
}

@Singleton()
@Priority(200)
@Startup()
@ContainerRoot('EdgeCheckout')
export class DatabaseMigrationRunner {
  public constructor(public readonly audit: AuditLogger) {}
}

@Singleton()
@Priority(100)
@Lazy()
@Startup({ phase: 'idle', delayMs: 50, timeoutMs: 250 })
@ContainerRoot('EdgeCheckout')
export class SearchIndexWarmup {
  public constructor(public readonly audit: AuditLogger) {}
}

@Singleton()
@Priority(100)
@Lazy()
@Startup({ phase: 'background', onEvent: OrderPlacedEvent })
export class TelemetryExporter {
  public constructor(public readonly audit: AuditLogger) {}
}

@SessionScoped()
@Priority(50)
@Lazy()
@Startup({ phase: 'background', delayMs: 15 })
export class SessionPreferencesWarmup {
  public constructor(public readonly audit: AuditLogger) {}
}

@Singleton()
@Lazy()
export class UnscheduledReportJob {
  public run(): string {
    return 'unused';
  }
}
`
  );

  const startupSeedByClass: Readonly<Record<string, Omit<ResolvedStartupTask, 'beanId'>>> = {
    DatabaseMigrationRunner: {
      beanName: 'DatabaseMigrationRunner',
      scope: 'singleton',
      phase: 'blocking',
      priority: 200,
      lazy: false,
      asyncOnly: false
    },
    SearchIndexWarmup: {
      beanName: 'SearchIndexWarmup',
      scope: 'singleton',
      phase: 'idle',
      priority: 100,
      lazy: true,
      asyncOnly: true,
      delayMs: 50,
      timeoutMs: 250
    },
    TelemetryExporter: {
      beanName: 'TelemetryExporter',
      scope: 'singleton',
      phase: 'background',
      priority: 100,
      lazy: true,
      asyncOnly: true,
      onEventChannelKey: 'OrderPlacedEvent'
    },
    SessionPreferencesWarmup: {
      beanName: 'SessionPreferencesWarmup',
      scope: 'session',
      phase: 'background',
      priority: 50,
      lazy: true,
      asyncOnly: true,
      delayMs: 15
    }
  };

  return {
    name: 'startup-metadata-seed',
    validation(ctx): void {
      for (const [beanId, bean] of ctx.graph.beans.entries()) {
        const seed = startupSeedByClass[bean.className];
        if (seed !== undefined && bean.startup === undefined) {
          (bean as { startup?: ResolvedStartupTask }).startup = {
            beanId,
            ...seed
          };
        }
      }
    }
  };
}

afterEach(() => {
  while (activeTempDirs.length > 0) {
    const dir = activeTempDirs.pop();
    if (dir !== undefined && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('ContainerRuntimeProbe startup scope forwarding', () => {
  describe('abortSignal and onChildScopeCreated delegation on InstrumentedContainerScope', () => {
    it('forwards abortSignal cancellation and child scope creation hooks to StartupCoordinator', async () => {
      const rawRoot = createContainerScope({ serviceName: 'billing-api' });
      const probe = attachMcpRuntimeProbeSync(rawRoot, {
        mode: 'dev',
        containerName: 'BillingContainer'
      });

      expect(probe.scope.abortSignal.aborted).toBe(false);

      const observedChildScopes: string[] = [];
      const unsubscribe = probe.scope.onChildScopeCreated(childScope => {
        observedChildScopes.push(childScope.scopeName);
      });

      const activatedTasks: string[] = [];
      const coordinator = createStartupCoordinator({
        tasks: [
          {
            beanName: 'DatabaseMigrationRunner',
            scopeName: 'singleton',
            phase: 'blocking',
            priority: 200,
            lazy: false,
            activate: scope =>
              scope.getOrCreate('DatabaseMigrationRunner', () => {
                activatedTasks.push('DatabaseMigrationRunner');
                return { migrated: true };
              })
          },
          {
            beanName: 'SessionPreferencesWarmup',
            scopeName: 'session',
            phase: 'blocking',
            priority: 50,
            lazy: true,
            activate: scope =>
              scope.getOrCreateAsync(
                'SessionPreferencesWarmup',
                async () => {
                  activatedTasks.push(`SessionPreferencesWarmup:${scope.scopeName}`);
                  return { hydrated: true };
                },
                'session'
              )
          }
        ]
      });

      await coordinator.attachToScope(probe.scope, { mode: 'all' });
      expect(activatedTasks).toEqual(['DatabaseMigrationRunner']);

      const sessionChild = probe.scope.createChildScope('session');
      await coordinator.runStartupTasks(sessionChild);
      expect(observedChildScopes).toEqual(['session']);
      expect(activatedTasks).toContain('SessionPreferencesWarmup:session');
      expect(sessionChild.abortSignal.aborted).toBe(false);

      await sessionChild.dispose();
      expect(sessionChild.abortSignal.aborted).toBe(true);

      unsubscribe();
      const postUnsubscribeChild = probe.scope.createChildScope('request');
      expect(observedChildScopes).toEqual(['session']);
      await postUnsubscribeChild.dispose();

      let rootAbortedNotificationCount = 0;
      probe.scope.abortSignal.addEventListener('abort', () => {
        rootAbortedNotificationCount += 1;
      });
      await probe.scope.dispose();

      expect(probe.scope.abortSignal.aborted).toBe(true);
      expect(rootAbortedNotificationCount).toBe(1);
      expect(probe.snapshot().beanMetrics.map(metric => metric.tokenLabel)).toContain('DatabaseMigrationRunner');
    });
  });
});

describe('MetadataManifestBuilder and CdiGraphQueryService startup metadata', () => {
  describe('startup projection in cdi-meta.json, overview summaries, listBeans, and inspectBean', () => {
    it('projects startup phase, delayMs, timeoutMs, and onEvent fields and filters startup beans without false leaked-lazy alerts', async () => {
      const ws = createTempWorkspace();
      const seedExtension = seedStartupArchitectureWorkspace(ws);
      const mcpExtension = createMcpMetadataExtension({ rootDir: ws.rootDir });

      generateContainer({
        rootDir: ws.rootDir,
        extensions: [seedExtension, mcpExtension]
      });

      const manifestPath = path.join(ws.rootDir, DEFAULT_MCP_METADATA_RELATIVE_PATH);
      const persistedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as CdiLlmMetadataManifest;
      expect(persistedManifest.summary.startupBeanCount).toBe(4);

      const queryService = new CdiGraphQueryService(ws.rootDir, {
        extensions: [seedExtension]
      });

      const auditBean = queryService.inspectBean('AuditLogger');
      expect(auditBean?.startup).toBeUndefined();
      expect(queryService.inspectBean('MissingStartupBean')).toBeUndefined();

      const migrationBean = queryService.inspectBean('DatabaseMigrationRunner');
      expect(migrationBean?.startup).toStrictEqual({
        phase: 'blocking'
      });

      const searchWarmupBean = queryService.inspectBean('SearchIndexWarmup');
      expect(searchWarmupBean?.startup).toStrictEqual({
        phase: 'idle',
        delayMs: 50,
        timeoutMs: 250
      });

      const telemetryBean = queryService.inspectBean('TelemetryExporter');
      expect(telemetryBean?.startup).toStrictEqual({
        phase: 'background',
        onEvent: 'OrderPlacedEvent'
      });

      const allBeans = queryService.listBeans();
      expect(allBeans.length).toBe(6);

      const startupOnlyBeans = queryService.listBeans({ startupOnly: true });
      expect(startupOnlyBeans.map(bean => bean.name)).toEqual([
        'DatabaseMigrationRunner',
        'SearchIndexWarmup',
        'SessionPreferencesWarmup',
        'TelemetryExporter'
      ]);

      const sessionStartupBeans = queryService.listBeans({
        scope: 'session',
        startupOnly: true,
        startupPhase: 'background'
      });
      expect(sessionStartupBeans.map(bean => bean.name)).toEqual(['SessionPreferencesWarmup']);

      const idleBeans = queryService.listBeans({ startupPhase: 'idle' });
      expect(idleBeans.map(bean => bean.name)).toEqual(['SearchIndexWarmup']);

      // @Lazy() @Startup(...) beans are intentionally loaded by the startup coordinator and must not be flagged as leaked lazy beans
      const cutPoints = queryService.analyzeCutPoints();
      expect(cutPoints.leakedLazyBeans.map(entry => entry.bean)).toEqual(['UnscheduledReportJob']);

      const fullOverview = queryService.getOverview();
      expect(fullOverview.summary.startupBeanCount).toBe(4);
      expect(fullOverview.startupBeans.map(entry => entry.bean)).toEqual([
        'DatabaseMigrationRunner',
        'SearchIndexWarmup',
        'TelemetryExporter',
        'SessionPreferencesWarmup'
      ]);

      const sliceOverview = queryService.getOverview('EdgeCheckout');
      expect(sliceOverview.startupBeans.map(entry => entry.bean)).toEqual([
        'DatabaseMigrationRunner',
        'SearchIndexWarmup'
      ]);

      const server = createCdiMcpServer({
        rootDir: ws.rootDir,
        config: { extensions: [seedExtension] }
      });
      const overviewRes = await server.handleRequest({
        jsonrpc: '2.0',
        id: 'ov-1',
        method: 'tools/call',
        params: { name: 'cdi_get_overview', arguments: {} }
      });
      expect(JSON.stringify(overviewRes?.result)).toContain('SearchIndexWarmup');

      const explainRes = await server.handleRequest({
        jsonrpc: '2.0',
        id: 'exp-1',
        method: 'tools/call',
        params: { name: 'cdi_explain_binding', arguments: { target: 'TelemetryExporter' } }
      });
      expect(JSON.stringify(explainRes?.result)).toContain('OrderPlacedEvent');
    });
  });
});
