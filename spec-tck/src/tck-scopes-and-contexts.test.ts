/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError, createContainerScope } from '@sateen/cdi';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('CDI Scopes, Custom User-Level Contexts, and ContainerScope Runtime', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-scopes-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('@Singleton, @ApplicationScoped, @Dependent, @Scoped, and cross-file defineScope', () => {
    it('shares @Singleton/@ApplicationScoped across child scopes, isolates custom scopes per child context, and creates @Dependent per injection', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/scopes.ts',
        `
        import { defineScope } from '@sateen/cdi';
        export const RequestScoped = defineScope('request');
      `
      );
      ws.writeFile(
        'src/services.ts',
        `
        import { ApplicationScoped, Dependent, PreDestroy, Scoped, Singleton } from '@sateen/cdi';
        import { RequestScoped } from './scopes';

        @ApplicationScoped()
        export class GlobalCounter {
          public count = 0;
          public next(): number {
            this.count += 1;
            return this.count;
          }
        }

        @Dependent()
        export class EphemeralStamp {
          public readonly stamp: number;
          public constructor(counter: GlobalCounter) {
            this.stamp = counter.next();
          }
        }

        @RequestScoped()
        export class RequestContextBean {
          public readonly requestNumber: number;
          public destroyed = false;

          public constructor(
            counter: GlobalCounter,
            public readonly stampA: EphemeralStamp,
            public readonly stampB: EphemeralStamp
          ) {
            this.requestNumber = counter.next();
          }

          @PreDestroy()
          public onClose(): void {
            this.destroyed = true;
          }
        }

        @Scoped('job')
        export class JobWorkerBean {
          public constructor(public readonly counter: GlobalCounter) {}
        }

        @Singleton()
        export class RootCoordinator {
          public constructor(
            public readonly counter: GlobalCounter,
            public readonly rootStamp: EphemeralStamp
          ) {}
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          globalCounter: { count: number };
          rootCoordinator: { rootStamp: { stamp: number } };
          beginScope(
            name: string,
            ext?: Record<string, unknown>
          ): {
            externals: Record<string, unknown>;
            dispose(): Promise<void>;
            [Symbol.asyncDispose](): Promise<void>;
          };
          dispose(): Promise<void>;
        };
        resolveRequestContextBean: (scope: unknown) => {
          requestNumber: number;
          destroyed: boolean;
          stampA: { stamp: number };
          stampB: { stamp: number };
        };
        resolveJobWorkerBean: (scope: unknown) => { counter: { count: number } };
      }>();

      const container = mod.createAppContainer();
      expect(container.rootCoordinator.rootStamp.stamp).toBe(1);

      let capturedReq1: { destroyed: boolean; requestNumber: number } | undefined;
      {
        await using req1 = container.beginScope('request', { requestId: 'r-1' });
        expect(req1.externals.requestId).toBe('r-1');
        const bean1 = mod.resolveRequestContextBean(req1);
        const bean1Again = mod.resolveRequestContextBean(req1);
        expect(bean1).toBe(bean1Again);
        expect(bean1.stampA.stamp).not.toBe(bean1.stampB.stamp);
        capturedReq1 = bean1;

        await using req2 = container.beginScope('request');
        const bean2 = mod.resolveRequestContextBean(req2);
        expect(bean2).not.toBe(bean1);
      }

      expect(capturedReq1?.destroyed).toBe(true);

      const jobScope = container.beginScope('job');
      const jobWorker = mod.resolveJobWorkerBean(jobScope);
      expect(jobWorker.counter).toBe(container.globalCounter);
      await jobScope.dispose();
      // Idempotent second dispose call
      await jobScope.dispose();
      await container.dispose();
    });
  });

  describe('ContainerScope runtime error guards', () => {
    it('throws UNKNOWN_SCOPE when resolving a custom scope that is not active in the hierarchy', () => {
      const rootScope = createContainerScope();
      expect(() => rootScope.getOrCreate('tok', () => ({}), 'nonexistent-scope')).toThrowError(CdiDeploymentError);
      try {
        rootScope.getOrCreate('tok', () => ({}), 'nonexistent-scope');
      } catch (err) {
        expect((err as CdiDeploymentError).code).toBe('UNKNOWN_SCOPE');
      }
    });

    it('throws CIRCULAR_DEPENDENCY when a factory re-enters getOrCreate for the same token at runtime', () => {
      const rootScope = createContainerScope();
      const cycleToken = Symbol('cycle');
      expect(() =>
        rootScope.getOrCreate(cycleToken, s => s.getOrCreate(cycleToken, () => ({ ok: true })))
      ).toThrowError(CdiDeploymentError);
      try {
        rootScope.getOrCreate(cycleToken, s => s.getOrCreate(cycleToken, () => ({ ok: true })));
      } catch (err) {
        expect((err as CdiDeploymentError).code).toBe('CIRCULAR_DEPENDENCY');
      }
    });

    it('propagates scope-owned host instantiation wrappers across sync, dependent, and @Lazy async boundaries and flushes sync inits on demand', async () => {
      const hostLog: string[] = [];
      let activeHostLabel = 'none';

      const rootScope = createContainerScope();
      rootScope.setHostInstantiationWrapper(fn => {
        const prev = activeHostLabel;
        activeHostLabel = 'root-host';
        try {
          return fn();
        } finally {
          activeHostLabel = prev;
        }
      });

      const childScope = rootScope.createChildScope('component');
      // Inherits parent host wrapper before child overrides it
      expect(childScope.runInHostContext(() => activeHostLabel)).toBe('root-host');

      childScope.setHostInstantiationWrapper(fn => {
        const prev = activeHostLabel;
        activeHostLabel = 'component-host';
        try {
          return fn();
        } finally {
          activeHostLabel = prev;
        }
      });

      // Singleton resolved from childScope still executes inside rootScope's host wrapper and delegates flushSyncInits
      const rootWrapper = <ResultType>(fn: () => ResultType): ResultType => {
        const prev = activeHostLabel;
        activeHostLabel = 'root-host';
        try {
          return fn();
        } finally {
          activeHostLabel = prev;
        }
      };
      const singletonVal = childScope.getOrCreate(
        'root-bean',
        s => {
          s.setHostInstantiationWrapper(rootWrapper);
          s.registerInit(() => {
            hostLog.push(`sync-init:${activeHostLabel}`);
          });
          s.registerInit(async () => {
            await Promise.resolve();
            hostLog.push('async-init:settled');
          });
          s.flushSyncInits();
          return { host: activeHostLabel };
        },
        'singleton'
      );
      expect(singletonVal.host).toBe('root-host');
      expect(hostLog).toEqual(['sync-init:root-host']);
      await rootScope.init();
      expect(hostLog).toEqual(['sync-init:root-host', 'async-init:settled']);

      // Dependent tracked instance resolved on childScope uses childScope's host wrapper
      const depVal = childScope.trackDependentInstance(() => ({ host: activeHostLabel }));
      expect(depVal.host).toBe('component-host');

      // Clearing wrapper falls back to direct execution
      const plainScope = createContainerScope();
      plainScope.setHostInstantiationWrapper(undefined);
      expect(plainScope.runInHostContext(() => activeHostLabel)).toBe('none');

      // Generated @Lazy() bean preserves host instantiation context across dynamic await import(...)
      const ws = createWorkspace();
      ws.writeFile(
        'src/lazy-host-check.ts',
        `
        import { Lazy, Singleton } from '@sateen/cdi';

        export let currentAmbientHost = 'unwrapped';
        export function setAmbientHost(next: string): void {
          currentAmbientHost = next;
        }

        @Singleton()
        @Lazy()
        export class LazyHostAwareBean {
          public readonly capturedHost = currentAmbientHost;
        }
      `
      );
      const { mod } = await ws.generateAndImport<{
        createAppScope(): ReturnType<typeof createContainerScope>;
        resolveLazyHostAwareBeanAsync(scope: unknown): Promise<{ readonly capturedHost: string }>;
      }>();
      const lazyMod = (await import(`${ws.rootDir}/src/lazy-host-check.ts`)) as {
        setAmbientHost(next: string): void;
      };
      const genScope = mod.createAppScope();
      genScope.setHostInstantiationWrapper(fn => {
        lazyMod.setAmbientHost('angular-node-injector');
        try {
          return fn();
        } finally {
          lazyMod.setAmbientHost('unwrapped');
        }
      });
      const lazyBean = await mod.resolveLazyHostAwareBeanAsync(genScope);
      expect(lazyBean.capturedHost).toBe('angular-node-injector');
      await genScope.dispose();
    });
  });
});
