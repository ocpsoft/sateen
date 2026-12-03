/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { createRequire } from 'node:module';
import { CdiDeploymentError, createContainerScope } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { describe, expect, it } from 'vitest';
import { requireRequestScope } from '../src/index';
import { createFetchTestClient } from '../src/testing';
import { OrderCatalogService, RequestAuditTracker } from './fixtures/http-testing-fixtures';

describe('@sateen/plugin-http/testing — createFetchTestClient', () => {
  it('runs requests in-process with isolated request scopes, extractExternals, and automatic deployment disposal', async () => {
    RequestAuditTracker.disposedTraceIds = [];
    const deployment = await TestDeployment.create().addClasses(OrderCatalogService, RequestAuditTracker).boot();
    const catalog = deployment.get(OrderCatalogService);
    expect(catalog.initialized).toBe(true);
    expect(catalog.disposed).toBe(false);

    {
      await using client = await createFetchTestClient(
        deployment,
        async (reqScope, request) => {
          expect(requireRequestScope(request)).toBe(reqScope);
          const tracker = reqScope.getOrCreate(
            'audit-tracker',
            scope => {
              const created = new RequestAuditTracker();
              created.traceId = reqScope.externals.traceId;
              scope.registerInit(() => created.initialize());
              scope.registerDisposable(() => created.cleanup());
              return created;
            },
            'request'
          );
          expect(tracker.ready).toBe(true);
          tracker.record(request.method);
          await new Promise<void>(resolve => setTimeout(resolve, request.headers.get('x-slow') === 'true' ? 15 : 2));
          const orderCode = catalog.nextOrderCode(reqScope.externals.tenantId);
          tracker.record(orderCode);
          return new Response(
            JSON.stringify({
              url: request.url,
              orderCode,
              events: tracker.events
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        },
        {
          baseUrl: 'http://orders.internal',
          extractExternals: (request: Request) => ({
            traceId: request.headers.get('x-trace-id') ?? 'anon',
            tenantId: request.headers.get('x-tenant-id') ?? 'default'
          })
        }
      );

      expect(client.baseUrl).toBe('http://orders.internal');
      expect(client.server).toBeUndefined();

      const [slowRes, fastRes, urlRes, reqObjRes, reqWithInitRes] = await Promise.all([
        client.fetch('/orders', {
          headers: { 'x-trace-id': 'tr-slow', 'x-tenant-id': 'acme', 'x-slow': 'true' }
        }),
        client.fetch('/orders', {
          headers: { 'x-trace-id': 'tr-fast', 'x-tenant-id': 'beta' }
        }),
        client.fetch(new URL('/orders/url', 'http://orders.internal'), {
          headers: { 'x-trace-id': 'tr-url', 'x-tenant-id': 'gamma' }
        }),
        client.fetch(
          new Request('http://orders.internal/orders/raw', {
            headers: { 'x-trace-id': 'tr-raw', 'x-tenant-id': 'delta' }
          })
        ),
        client.fetch(new Request('http://orders.internal/orders/override'), {
          method: 'POST',
          headers: { 'x-trace-id': 'tr-override', 'x-tenant-id': 'epsilon' }
        })
      ]);

      const slowBody = (await slowRes.json()) as {
        readonly url: string;
        readonly orderCode: string;
        readonly events: readonly string[];
      };
      const fastBody = (await fastRes.json()) as {
        readonly url: string;
        readonly orderCode: string;
        readonly events: readonly string[];
      };
      const urlBody = (await urlRes.json()) as { readonly url: string };
      const rawBody = (await reqObjRes.json()) as { readonly url: string };
      const overrideBody = (await reqWithInitRes.json()) as { readonly events: readonly string[] };

      expect(slowBody.url).toBe('http://orders.internal/orders');
      expect(slowBody.events[0]).toBe('tr-slow:GET');
      expect(fastBody.events[0]).toBe('tr-fast:GET');
      expect(urlBody.url).toBe('http://orders.internal/orders/url');
      expect(rawBody.url).toBe('http://orders.internal/orders/raw');
      expect(overrideBody.events[0]).toBe('tr-override:POST');
      expect(RequestAuditTracker.disposedTraceIds).toHaveLength(5);
      expect(RequestAuditTracker.disposedTraceIds).toContain('tr-slow');
      expect(RequestAuditTracker.disposedTraceIds).toContain('tr-fast');
    }

    expect(catalog.disposed).toBe(true);
  });

  it('respects disposeDeployment: false, idempotent dispose(), default baseUrl, and propagates handler errors', async () => {
    const deployment = await TestDeployment.create().addClasses(OrderCatalogService).boot();
    const catalog = deployment.get(OrderCatalogService);
    let cleanedUpOnError = false;

    const client = await createFetchTestClient(
      deployment,
      (reqScope, request) => {
        reqScope.registerDisposable(() => {
          cleanedUpOnError = true;
        });
        if (new URL(request.url).pathname === '/explode') {
          throw new Error('fetch handler exploded');
        }
        return new Response(`ok:${request.url}`, { status: 200 });
      },
      { disposeDeployment: false }
    );

    expect(client.baseUrl).toBe('http://test.local');
    const okRes = await client.fetch('/health');
    expect(await okRes.text()).toBe('ok:http://test.local/health');

    await expect(client.fetch('/explode')).rejects.toThrow('fetch handler exploded');
    expect(cleanedUpOnError).toBe(true);

    await client.dispose();
    await client.dispose();
    expect(catalog.disposed).toBe(false);

    await deployment.dispose();
    expect(catalog.disposed).toBe(true);
  });

  it('binds an ephemeral node:http loopback server when listen: true and handles methods, bodies, cookies, errors, and teardown', async () => {
    RequestAuditTracker.disposedTraceIds = [];
    const deployment = await TestDeployment.create().addClasses(OrderCatalogService, RequestAuditTracker).boot();
    const catalog = deployment.get(OrderCatalogService);
    let boundServerListeningDuringTest = false;
    let capturedServer: { readonly listening: boolean } | undefined;

    {
      await using client = await createFetchTestClient(
        deployment,
        async (reqScope, request) => {
          const tracker = reqScope.getOrCreate(
            'audit-tracker',
            scope => {
              const created = new RequestAuditTracker();
              created.traceId = reqScope.externals.traceId;
              scope.registerInit(() => created.initialize());
              scope.registerDisposable(() => created.cleanup());
              return created;
            },
            'request'
          );
          const pathname = new URL(request.url).pathname;

          if (pathname === '/throw-error') {
            throw new Error('loopback failure');
          }
          if (pathname === '/throw-string') {
            throw 'non-error failure';
          }
          if (pathname === '/cookies') {
            const headers = new Headers({ 'x-trace-id': tracker.traceId });
            headers.append('set-cookie', 'session=abc; Path=/');
            headers.append('set-cookie', 'theme=dark; Path=/');
            return new Response('cookie-set', { status: 200, headers });
          }
          if (request.method === 'HEAD') {
            return new Response(null, { status: 204, headers: { 'x-method': 'HEAD' } });
          }

          const rawBody = request.method === 'POST' ? await request.text() : '';
          return new Response(
            JSON.stringify({
              method: request.method,
              pathname,
              body: rawBody,
              traceId: tracker.traceId,
              orderCode: catalog.nextOrderCode('loopback')
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        },
        {
          listen: true,
          extractExternals: (req: Request) => ({
            traceId: req.headers.get('x-trace-id') ?? 'loopback-anon'
          })
        }
      );

      expect(client.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(client.server).toBeDefined();
      capturedServer = client.server;
      boundServerListeningDuringTest = client.server?.listening ?? false;

      const getRes = await client.fetch('/items', { headers: { 'x-trace-id': 'lb-get' } });
      const getJson = (await getRes.json()) as {
        readonly method: string;
        readonly pathname: string;
        readonly traceId: string;
      };
      expect(getJson.method).toBe('GET');
      expect(getJson.pathname).toBe('/items');
      expect(getJson.traceId).toBe('lb-get');

      const headRes = await client.fetch('/items', { method: 'HEAD', headers: { 'x-trace-id': 'lb-head' } });
      expect(headRes.status).toBe(204);
      expect(headRes.headers.get('x-method')).toBe('HEAD');

      const emptyPostRes = await client.fetch('/empty', { method: 'POST', headers: { 'x-trace-id': 'lb-empty' } });
      const emptyPostJson = (await emptyPostRes.json()) as { readonly body: string };
      expect(emptyPostJson.body).toBe('');

      const jsonPostRes = await client.fetch(new URL('/submit', client.baseUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-trace-id': 'lb-post' },
        body: JSON.stringify({ amount: 99 })
      });
      const jsonPostBody = (await jsonPostRes.json()) as { readonly body: string; readonly traceId: string };
      expect(JSON.parse(jsonPostBody.body)).toEqual({ amount: 99 });
      expect(jsonPostBody.traceId).toBe('lb-post');

      const reqObjRes = await client.fetch(
        new Request(`${client.baseUrl}/cookies`, { headers: { 'x-trace-id': 'lb-cookie' } })
      );
      expect(await reqObjRes.text()).toBe('cookie-set');
      expect(reqObjRes.headers.getSetCookie()).toEqual(['session=abc; Path=/', 'theme=dark; Path=/']);

      const errRes = await client.fetch('/throw-error', { headers: { 'x-trace-id': 'lb-err' } });
      expect(errRes.status).toBe(500);
      expect(await errRes.text()).toBe('loopback failure');

      const strErrRes = await client.fetch('/throw-string', { headers: { 'x-trace-id': 'lb-str-err' } });
      expect(strErrRes.status).toBe(500);
      expect(await strErrRes.text()).toBe('non-error failure');

      expect(RequestAuditTracker.disposedTraceIds).toContain('lb-get');
      expect(RequestAuditTracker.disposedTraceIds).toContain('lb-err');
      expect(RequestAuditTracker.disposedTraceIds).toContain('lb-str-err');
    }

    expect(boundServerListeningDuringTest).toBe(true);
    expect(capturedServer?.listening).toBe(false);
    expect(catalog.disposed).toBe(true);
  });

  it('rejects invalid listen hosts, handles close errors safely alongside deployment disposal, and validates root scope', async () => {
    const emptyDeployment = {
      scope: undefined,
      dispose: async () => undefined
    };
    await expect(createFetchTestClient(emptyDeployment, () => new Response('ok'))).rejects.toThrowError(
      CdiDeploymentError
    );

    const rootScope = createContainerScope();
    await expect(
      createFetchTestClient(rootScope, () => new Response('ok'), {
        listen: true,
        host: '999.999.999.999'
      })
    ).rejects.toThrow();

    let deploymentDisposedOnServerCloseError = false;
    const flakyDeployment = {
      scope: createContainerScope(),
      async dispose(): Promise<void> {
        deploymentDisposedOnServerCloseError = true;
      }
    };
    const client = await createFetchTestClient(flakyDeployment, () => new Response('ok'), { listen: true });
    await new Promise<void>(resolve => {
      client.server?.close(() => resolve());
    });
    await expect(client.dispose()).rejects.toThrow();
    expect(deploymentDisposedOnServerCloseError).toBe(true);
  });

  it('exports testing subpath cleanly in CJS and keeps node:http out of the root entrypoint bundle', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const testingCjsPath = path.resolve(import.meta.dirname, '../dist/testing.cjs');
    if (fs.existsSync(testingCjsPath)) {
      const cjsRequire = createRequire(import.meta.url);
      const loaded = cjsRequire(testingCjsPath) as typeof import('../src/testing');
      expect(typeof loaded.createFetchTestClient).toBe('function');
      expect(typeof loaded.createFastifyTestServer).toBe('function');
      expect(typeof loaded.createExpressTestServer).toBe('function');
    }

    const indexEsmPath = path.resolve(import.meta.dirname, '../dist/index.js');
    if (fs.existsSync(indexEsmPath)) {
      const indexSource = fs.readFileSync(indexEsmPath, 'utf8');
      expect(indexSource).not.toContain('node:http');
      expect(indexSource).not.toContain('node:net');
    }
  });
});
