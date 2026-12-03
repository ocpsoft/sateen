/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import {
  type AmbientScopeStorage,
  CdiDeploymentError,
  type ContextualScopeHandle,
  configureAmbientScopeStorage,
  createContainerScope,
  createDefaultAmbientScopeStorage,
  createNormalScopeProxy,
  defineScope,
  getActiveScope,
  getAmbientScopeStorage,
  getBeanMetadata,
  LexicalScopeStorage,
  Produces,
  runInScope,
  Singleton
} from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import esbuild from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AsyncWarmupRequestBean,
  DependentAuditFormatter,
  InvalidCaptiveSingleton,
  MutableRequestTrace,
  RequestCorrelationProducer,
  SingletonOrderFacade,
  StrictTenantLedger
} from './fixtures/normal-scope-proxy-fixtures';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('Ambient Normal-Scope Client Proxies (defineScope proxy: true and ScopeContextHolder)', () => {
  const workspaces: TempCdiWorkspace[] = [];

  function createWorkspace(): TempCdiWorkspace {
    const ws = new TempCdiWorkspace('sateen-tck-proxy-scope-');
    workspaces.push(ws);
    return ws;
  }

  afterEach(() => {
    configureAmbientScopeStorage(undefined);
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('decorator metadata and validation', () => {
    it('records scopeProxy metadata when defineScope is configured with proxy: true', () => {
      const proxiedMeta = getBeanMetadata(MutableRequestTrace);
      expect(proxiedMeta?.scope).toBe('request');
      expect(proxiedMeta?.scopeProxy).toBe(true);

      const unproxiedMeta = getBeanMetadata(StrictTenantLedger);
      expect(unproxiedMeta?.scope).toBe('tenant');
      expect(unproxiedMeta?.scopeProxy).toBe(false);

      const producerMeta = getBeanMetadata(RequestCorrelationProducer);
      expect(producerMeta?.producerMembers[0]?.scope).toBe('request');
      expect(producerMeta?.producerMembers[0]?.scopeProxy).toBe(true);
    });

    it('continues rejecting captive dependencies on scopes defined without proxy: true', () => {
      expect(() =>
        TestDeployment.create().addClasses(StrictTenantLedger, InvalidCaptiveSingleton).validate()
      ).toThrowError(CdiDeploymentError);

      try {
        TestDeployment.create().addClasses(StrictTenantLedger, InvalidCaptiveSingleton).validate();
      } catch (err) {
        expect(err).toBeInstanceOf(CdiDeploymentError);
        expect((err as CdiDeploymentError).code).toBe('CAPTIVE_DEPENDENCY');
      }
    });
  });

  describe('TestDeployment in-memory normal-scope client proxies and concurrent async isolation', () => {
    it('forwards property, method, private-field, and instanceof operations to the active request scope and throws SCOPE_NOT_ACTIVE outside one', async () => {
      const disposedActors: string[] = [];

      await using deployment = await TestDeployment.create()
        .addClasses(
          MutableRequestTrace,
          DependentAuditFormatter,
          RequestCorrelationProducer,
          AsyncWarmupRequestBean,
          SingletonOrderFacade
        )
        .bindExternal('requestActorId', 'bootstrap-unused', { typeName: 'string' })
        .boot();

      const facade = deployment.get(SingletonOrderFacade);

      // instanceof works on concrete proxied classes even outside an active scope
      expect(facade.concreteTrace instanceof MutableRequestTrace).toBe(true);

      // Accessing properties, methods, `in`, or `Object.keys` outside an active scope throws SCOPE_NOT_ACTIVE
      expect(() => facade.principal.actorId).toThrowError(CdiDeploymentError);
      try {
        void facade.concreteTrace.describeActor();
      } catch (err) {
        expect(err).toBeInstanceOf(CdiDeploymentError);
        expect((err as CdiDeploymentError).code).toBe('SCOPE_NOT_ACTIVE');
      }
      expect(() => 'actorId' in facade.concreteTrace).toThrowError(CdiDeploymentError);
      expect(() => Object.keys(facade.concreteTrace)).toThrowError(CdiDeploymentError);
      expect(() => {
        facade.concreteTrace.tenantId = 'blocked';
      }).toThrowError(CdiDeploymentError);

      // Concurrent async scopes remain completely isolated across await boundaries
      const [resAlpha, resBeta] = await Promise.all([
        deployment.runScope('request', { requestActorId: 'alice' }, async reqScope => {
          expect(getActiveScope('request')).toBeDefined();
          expect(facade.principal instanceof MutableRequestTrace).toBe(true);
          facade.concreteTrace.tenantId = 'acme-alpha';
          expect('actorId' in facade.concreteTrace).toBe(true);
          expect(Object.keys(facade.concreteTrace)).toContain('tenantId');
          const descriptor = Object.getOwnPropertyDescriptor(facade.concreteTrace, 'tenantId');
          expect(descriptor?.value).toBe('acme-alpha');

          await new Promise<void>(resolve => setTimeout(resolve, 15));
          const directTrace = reqScope.get(MutableRequestTrace);
          expect(directTrace.initialized).toBe(true);
          const output = facade.placeOrder('SKU-1');
          reqScope.get(MutableRequestTrace);
          disposedActors.push(`before-dispose:${directTrace.destroyed}`);
          return { output, traceRef: directTrace };
        }),
        deployment.runScope('request', { requestActorId: 'bob' }, async reqScope => {
          facade.concreteTrace.tenantId = 'globex-beta';
          await new Promise<void>(resolve => setTimeout(resolve, 5));
          const directTrace = reqScope.get(MutableRequestTrace);
          const output = facade.placeOrder('SKU-2');
          return { output, traceRef: directTrace };
        })
      ]);

      expect(resAlpha.output).toBe(
        'SKU-1->acme-alpha/alice#1[stamp:alice]|ORDER@acme-alpha/alice#2[stamp:alice]|corr:alice'
      );
      expect(resBeta.output).toBe('SKU-2->globex-beta/bob#1[stamp:bob]|ORDER@globex-beta/bob#2[stamp:bob]|corr:bob');
      expect(disposedActors).toContain('before-dispose:false');
      expect(resAlpha.traceRef.destroyed).toBe(true);
      expect(resBeta.traceRef.destroyed).toBe(true);

      // 2-arg deployment.runScope + async @PostConstruct inside contextual scope
      let warmedBean: AsyncWarmupRequestBean | undefined;
      const inheritedOut = await deployment.runScope('request', reqScope => {
        warmedBean = reqScope.get(AsyncWarmupRequestBean);
        return facade.correlationTag.tag;
      });
      expect(inheritedOut).toBe('corr:bootstrap-unused');
      expect(warmedBean?.warmedUp).toBe(true);

      // Direct beginScope fallback resolution without runInScope
      await using manualScope = deployment.beginScope('request', { requestActorId: 'manual-user' });
      const manualFormatter = manualScope.get(DependentAuditFormatter);
      expect(manualFormatter.trace instanceof MutableRequestTrace).toBe(true);
      expect(manualFormatter.formatAction('CHECK')).toBe('CHECK@default-tenant/manual-user#1[stamp:manual-user]');

      // Back outside scope: throws SCOPE_NOT_ACTIVE again
      expect(getActiveScope()).toBeUndefined();
      expect(() => facade.concreteTrace.actorId).toThrowError(CdiDeploymentError);
    });
  });

  describe('generated .gen.ts normal-scope proxies, nested scopes, and custom AmbientScopeStorage', () => {
    it('emits tree-shakable normal-scope proxies with container.runScope and runInScope support', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/request-beans.ts',
        `
        import {
          type CdiExternals,
          Decorator,
          type Delegate,
          defineScope,
          PostConstruct,
          PreDestroy,
          Singleton
        } from '@sateen/cdi';

        export interface RequestExternals extends CdiExternals {
          readonly requestId: string;
        }

        export const RequestScoped = defineScope('request', { proxy: true });

        export interface AuditSink {
          record(entry: string): string;
        }

        @RequestScoped()
        export class RequestAuditBuffer implements AuditSink {
          public readonly entries: string[] = [];
          public ready = false;
          public closed = false;

          public constructor(public readonly requestId: string) {}

          @PostConstruct()
          public setup(): void {
            this.ready = true;
          }

          @PreDestroy()
          public cleanup(): void {
            this.closed = true;
          }

          public record(entry: string): string {
            const formatted = \`[\${this.requestId}]:\${entry}\`;
            this.entries.push(formatted);
            return formatted;
          }
        }

        @Decorator()
        export class PrefixedAuditDecorator implements AuditSink {
          public constructor(private readonly inner: Delegate<AuditSink>) {}

          public record(entry: string): string {
            return \`DEC(\${this.inner.record(entry)})\`;
          }
        }

        @RequestScoped()
        export class PeerRequestService {
          // Same-scope injection resolves directly without an extra proxy wrapper
          public constructor(public readonly buffer: RequestAuditBuffer) {}
        }

        @Singleton()
        export class CheckoutService {
          public constructor(
            public readonly sink: AuditSink,
            public readonly rawBuffer: RequestAuditBuffer
          ) {}

          public checkout(item: string): string {
            return this.sink.record(item);
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        bootstrapAppContainer(externals: { readonly requestId: string }): Promise<{
          readonly checkoutService: {
            readonly sink: { record(entry: string): string };
            readonly rawBuffer: {
              readonly entries: readonly string[];
              readonly ready: boolean;
              readonly closed: boolean;
            };
            checkout(item: string): string;
          };
          beginScope(
            scopeName: string,
            externals?: { readonly requestId: string }
          ): ReturnType<typeof createContainerScope>;
          runScope<ResultType>(
            scopeName: string,
            callback: (scope: ReturnType<typeof createContainerScope>) => Promise<ResultType> | ResultType
          ): Promise<ResultType>;
          runScope<ChildExt extends object, ResultType>(
            scopeName: string,
            externals: ChildExt | undefined,
            callback: (scope: ReturnType<typeof createContainerScope>) => Promise<ResultType> | ResultType
          ): Promise<ResultType>;
          dispose(): Promise<void>;
        }>;
        resolvePeerRequestService(scope: unknown): {
          readonly buffer: { readonly requestId: string; readonly closed: boolean };
        };
      }>();

      ws.assertTypechecksCleanly();

      const container = await mod.bootstrapAppContainer({ requestId: 'default-req' });

      expect(() => container.checkoutService.checkout('apple')).toThrowError(/SCOPE_NOT_ACTIVE/);

      // 2-argument container.runScope overload (inherits parent externals)
      const defaultResult = await container.runScope('request', scope => {
        const peer = mod.resolvePeerRequestService(scope);
        expect(peer.buffer.requestId).toBe('default-req');
        expect(container.checkoutService.rawBuffer.ready).toBe(true);
        return container.checkoutService.checkout('book');
      });
      expect(defaultResult).toBe('DEC([default-req]:book)');

      // 3-argument container.runScope overload + nested child scope inheriting active request scope
      let capturedBuffer: { readonly closed: boolean } | undefined;
      const customResult = await container.runScope('request', { requestId: 'req-99' }, async reqScope => {
        capturedBuffer = mod.resolvePeerRequestService(reqScope).buffer;
        const nestedSubScope = reqScope.createChildScope('substep');
        return runInScope(nestedSubScope, () => container.checkoutService.checkout('laptop'));
      });
      expect(customResult).toBe('DEC([req-99]:laptop)');
      expect(capturedBuffer?.closed).toBe(true);
      expect(() => container.checkoutService.rawBuffer.closed).toThrowError(/SCOPE_NOT_ACTIVE/);

      await container.dispose();
    });

    it('supports lexical fallback storage, custom AmbientScopeStorage adapters, and non-configured property descriptors cleanly', async () => {
      // Exercise platform auto-detection fallbacks and LexicalScopeStorage directly
      expect(createDefaultAmbientScopeStorage()).toBeDefined();
      expect(createDefaultAmbientScopeStorage({})).toBeInstanceOf(LexicalScopeStorage);
      expect(createDefaultAmbientScopeStorage({ process: {} })).toBeInstanceOf(LexicalScopeStorage);
      const lexical = createDefaultAmbientScopeStorage({
        process: { getBuiltinModule: () => undefined }
      });
      expect(lexical).toBeInstanceOf(LexicalScopeStorage);
      configureAmbientScopeStorage(lexical);

      const lexRoot = createContainerScope();
      const lexReq = lexRoot.createChildScope('request');
      expect(runInScope(lexReq, () => getActiveScope('request'))).toBe(lexReq);
      expect(
        await runInScope(lexReq, async () => {
          await Promise.resolve();
          return getActiveScope('request');
        })
      ).toBe(lexReq);
      expect(() =>
        runInScope(lexReq, () => {
          throw new Error('lexical-err');
        })
      ).toThrowError('lexical-err');
      expect(getActiveScope()).toBeUndefined();

      // Exercise custom AmbientScopeStorage adapter
      const stackHolder: Array<readonly ContextualScopeHandle[]> = [];
      const customAdapter: AmbientScopeStorage = {
        getStore() {
          return stackHolder[stackHolder.length - 1];
        },
        run(nextStack, fn) {
          stackHolder.push(nextStack);
          const finalize = (): void => {
            stackHolder.pop();
          };
          try {
            const out = fn();
            if (out instanceof Promise) {
              return out.finally(finalize) as ReturnType<typeof fn>;
            }
            finalize();
            return out;
          } catch (err) {
            finalize();
            throw err;
          }
        }
      };

      configureAmbientScopeStorage(customAdapter);

      const root = createContainerScope();
      const req = root.createChildScope('request');
      const targetObj = { label: 'browser-safe' };
      Object.defineProperty(targetObj, 'fixedCode', {
        value: 42,
        writable: false,
        enumerable: true,
        configurable: false
      });

      const proxy = createNormalScopeProxy('request', 'TargetObj', () => targetObj);

      // Non-thenable outside active scope so Promise.resolve(proxy) never triggers SCOPE_NOT_ACTIVE
      const unwrapped = await Promise.resolve(proxy);
      expect(unwrapped).toBe(proxy);
      expect(Object.getPrototypeOf(proxy)).toBe(Object.prototype);

      const syncVal = runInScope(req, () => {
        expect(getActiveScope()).toBe(req);
        expect(getActiveScope('nonexistent')).toBeUndefined();
        const fixedDesc = Object.getOwnPropertyDescriptor(proxy, 'fixedCode');
        expect(fixedDesc?.value).toBe(42);
        expect(fixedDesc?.configurable).toBe(true);
        expect(Object.getOwnPropertyDescriptor(proxy, 'missingProp')).toBeUndefined();
        return proxy.label;
      });
      expect(syncVal).toBe('browser-safe');

      const asyncVal = await runInScope(req, async () => {
        await Promise.resolve();
        return proxy.label;
      });
      expect(asyncVal).toBe('browser-safe');

      expect(() =>
        runInScope(req, () => {
          throw new Error('boom');
        })
      ).toThrowError('boom');
      expect(getActiveScope()).toBeUndefined();

      const restoredPrev = configureAmbientScopeStorage(lexical);
      expect(restoredPrev).toBe(customAdapter);
      expect(getAmbientScopeStorage()).toBe(lexical);
      expect(configureAmbientScopeStorage(undefined)).toBe(lexical);
      expect(getAmbientScopeStorage()).toBeDefined();
    });

    it('supports call-site ScopeOptions overrides on defineScope decorators across runtime metadata and AST codegen', async () => {
      const RouteScoped = defineScope('route', { parent: 'session' });

      @RouteScoped({ proxy: true })
      class ProxiedRouteCart {
        public items = 0;
      }

      @RouteScoped({ proxy: false, parent: 'customSession' })
      class ExplicitRouteDetail {}

      @Singleton()
      class RouteProducerHost {
        @Produces()
        @RouteScoped({ proxy: true, parent: 'customSession' })
        public createToken(): { readonly tag: string } {
          return { tag: 'prod' };
        }
      }

      expect(getBeanMetadata(ProxiedRouteCart)).toMatchObject({
        scope: 'route',
        scopeProxy: true,
        scopeParent: 'session'
      });
      expect(getBeanMetadata(ExplicitRouteDetail)).toMatchObject({
        scope: 'route',
        scopeProxy: false,
        scopeParent: 'customSession'
      });
      expect(getBeanMetadata(RouteProducerHost)?.producerMembers[0]).toMatchObject({
        memberName: 'createToken',
        scope: 'route',
        scopeProxy: true,
        scopeParent: 'customSession'
      });

      const ws = createWorkspace();
      ws.writeFile(
        'src/scopes.ts',
        `
        import { defineScope } from '@sateen/cdi';
        export const RouteScoped = defineScope('route', { parent: 'session' });
      `
      );
      ws.writeFile(
        'src/beans.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import { RouteScoped } from './scopes';

        @RouteScoped({ proxy: true, parent: 'session' })
        export class RouteState {
          public step = 'shipping';
        }

        @Singleton()
        export class CheckoutHeader {
          public constructor(private readonly state: RouteState) {}
          public currentStep(): string {
            return this.state.step;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        bootstrapAppContainer(): Promise<{
          readonly checkoutHeader: { currentStep(): string };
          runScope<ResultType>(scopeName: string, fn: () => ResultType): Promise<ResultType>;
          dispose(): Promise<void>;
        }>;
      }>();
      const container = await mod.bootstrapAppContainer();
      const step = await container.runScope('route', () => container.checkoutHeader.currentStep());
      expect(step).toBe('shipping');
      await container.dispose();
    });

    it('bundles @sateen/cdi cleanly for browser targets with zero Node built-in imports', async () => {
      const containerEntry = path.resolve(import.meta.dirname, '../../packages/cdi/src/index.ts');
      const bundle = await esbuild.build({
        entryPoints: [containerEntry],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'browser',
        treeShaking: true
      });
      expect(bundle.errors).toHaveLength(0);
      expect(bundle.outputFiles).toHaveLength(1);
      const outputText = bundle.outputFiles[0].text;
      expect(outputText).not.toMatch(/(?:from|require\s*\()\s*['"]node:/);
      expect(outputText).not.toContain('node:fs');
      expect(outputText).not.toContain('node:path');
    });
  });
});
