/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createContainerScope } from '@sateen/cdi';
import { generateSpiManifest, IncrementalContainerCompiler } from '@sateen/cdi/codegen';
import { TestDeployment } from '@sateen/test-harness';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type CdiLifecycleSpanEvent,
  InMemoryOtelMeter,
  InMemoryOtelTracer,
  instrumentScopeLifecycle,
  Metered,
  MeteredInterceptor,
  NOOP_OTEL_TRACER,
  OTEL_SPAN_STATUS_CODE,
  OtelClock,
  OtelEventSpanObserver,
  OtelMeter,
  type OtelSpan,
  OtelTracer,
  SystemOtelClock,
  Traced,
  TracedInterceptor
} from '../src/index';
import {
  DeterministicOtelClock,
  InstrumentedCheckoutService,
  OrderConfirmedEvent,
  PaymentCatalogService,
  TestOtelMeter,
  TestOtelTracer
} from './fixtures/otel-fixtures';

describe('@sateen/plugin-otel', () => {
  const tempDirs: string[] = [];

  const createTempProject = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sateen-otel-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  describe('structural OtelTracer, OtelMeter, and OtelClock contracts & in-memory recorders', () => {
    it('records nested spans, attributes, exceptions, counters, histograms, and up-down counters without @opentelemetry/api lock-in', () => {
      const sysClock = new SystemOtelClock();
      expect(sysClock.now()).toBeGreaterThan(0);
      expect(OtelTracer).toBeDefined();
      expect(OtelMeter).toBeDefined();
      expect(OtelClock).toBeDefined();

      const tracer = new InMemoryOtelTracer();
      expect(tracer.activeSpan).toBeUndefined();

      const standalone = tracer.startSpan('standalone.op', {
        kind: 2,
        attributes: { 'http.method': 'GET', tags: ['a', 'b'], retries: [1, 2], flags: [true, false] }
      });
      standalone.setAttribute('http.status_code', 200);
      standalone.setAttributes({ 'cache.hit': true });
      standalone.recordException('minor-warning');
      standalone.setStatus({ code: OTEL_SPAN_STATUS_CODE.OK });
      standalone.end(12345);
      // Subsequent mutations after end() are ignored per OpenTelemetry Span semantics
      standalone.setAttribute('ignored', 'after-end');
      standalone.setAttributes({ ignoredToo: true });
      standalone.recordException(new Error('ignored-err'));
      standalone.setStatus({ code: OTEL_SPAN_STATUS_CODE.ERROR, message: 'ignored' });
      standalone.end();

      expect(tracer.finishedSpans).toHaveLength(1);
      expect(tracer.finishedSpans[0].attributes['http.status_code']).toBe(200);
      expect(tracer.finishedSpans[0].attributes.ignored).toBeUndefined();
      expect(tracer.finishedSpans[0].endTimeMs).toBe(12345);

      // Overloaded startActiveSpan(name, fn) and nested startActiveSpan(name, options, fn)
      const nestedResult = tracer.startActiveSpan('parent.op', parentSpan => {
        expect(tracer.activeSpan).toBe(parentSpan);
        const inner = tracer.startActiveSpan('child.op', { attributes: { step: 1 } }, childSpan => {
          expect(tracer.activeSpan).toBe(childSpan);
          childSpan.end();
          return 'nested-done';
        });
        parentSpan.end();
        return inner;
      });
      expect(nestedResult).toBe('nested-done');
      expect(tracer.activeSpan).toBeUndefined();
      const childRecorded = tracer.finishedSpans.find(s => s.name === 'child.op');
      const parentRecorded = tracer.finishedSpans.find(s => s.name === 'parent.op');
      expect(childRecorded?.parentSpanId).toBe(parentRecorded?.spanId);

      // Async active span restores parent after settlement and rejection
      tracer.clear();
      expect(tracer.finishedSpans).toHaveLength(0);

      const meter = new InMemoryOtelMeter();
      const c1 = meter.createCounter('req.total', { description: 'Total requests', unit: '1' });
      const c2 = meter.createCounter('req.total');
      expect(c1).toBe(c2);
      c1.add(1, { route: '/pay' });
      c1.add(2);

      const h1 = meter.createHistogram('req.duration', { unit: 'ms' });
      const h2 = meter.createHistogram('req.duration');
      expect(h1).toBe(h2);
      h1.record(42, { route: '/pay' });
      h1.record(10);

      const u1 = meter.createUpDownCounter('req.inflight');
      const u2 = meter.createUpDownCounter('req.inflight');
      expect(u1).toBe(u2);
      u1.add(1, { pool: 'main' });
      u1.add(-1);

      expect(meter.getCounterPoints('req.total')).toHaveLength(2);
      expect(meter.getHistogramPoints('req.duration')).toHaveLength(2);
      expect(meter.getUpDownCounterPoints('req.inflight')).toHaveLength(2);
      expect(meter.getCounterPoints('unknown')).toEqual([]);
      expect(meter.getHistogramPoints('unknown')).toEqual([]);
      expect(meter.getUpDownCounterPoints('unknown')).toEqual([]);

      meter.clear();
      expect(meter.getCounterPoints('req.total')).toEqual([]);
    });
  });

  describe('@Traced and @Metered CDI MethodInterceptors and privacy-by-default guarantees', () => {
    it('propagates parent-child active spans, records call/error/duration/in-flight metrics, and never leaks raw method arguments', async () => {
      await using deployment = await TestDeployment.create()
        .addClasses(
          InstrumentedCheckoutService,
          PaymentCatalogService,
          TracedInterceptor,
          MeteredInterceptor,
          OtelEventSpanObserver,
          TestOtelTracer,
          TestOtelMeter,
          DeterministicOtelClock
        )
        .boot();

      const checkout = deployment.get(InstrumentedCheckoutService);
      const tracer = deployment.get(OtelTracer) as TestOtelTracer;
      const meter = deployment.get(OtelMeter) as TestOtelMeter;

      const output = await checkout.placeOrder('ORD-9', 'SKU-PRO', 'sk_live_SUPER_SECRET_PAN');
      expect(output).toBe('ORD-9:4999');

      // Spans: catalog lookup (child of checkout), event.order.confirmed (child of checkout), and checkout.placeOrder (root)
      expect(tracer.finishedSpans).toHaveLength(3);
      const rootSpan = tracer.finishedSpans.find(s => s.name === 'checkout.placeOrder');
      const catalogSpan = tracer.finishedSpans.find(s => s.name === 'PaymentCatalogService.lookupPrice');
      const eventSpan = tracer.finishedSpans.find(s => s.name === 'event.order.confirmed');

      expect(rootSpan?.status?.code).toBe(OTEL_SPAN_STATUS_CODE.OK);
      expect(catalogSpan?.parentSpanId).toBe(rootSpan?.spanId);
      expect(catalogSpan?.attributes['code.function']).toBe('lookupPrice');
      expect(catalogSpan?.attributes['code.namespace']).toBe('PaymentCatalogService');
      expect(catalogSpan?.attributes['service.tier']).toBe('gold');
      expect(eventSpan?.parentSpanId).toBe(rootSpan?.spanId);
      expect(eventSpan?.attributes['order.region']).toBe('us-east');

      // Privacy check: raw arguments ('sk_live_SUPER_SECRET_PAN') are NEVER serialized into span attributes
      const serializedSpans = JSON.stringify(tracer.finishedSpans);
      expect(serializedSpans).not.toContain('sk_live_SUPER_SECRET_PAN');

      // Metrics: checkout.placeOrder (5 + 12 + 8 = 25ms) & PaymentCatalogService.lookupPrice (12ms, +1/-1 active)
      expect(meter.getCounterPoints('checkout.placeOrder.calls')).toHaveLength(1);
      expect(meter.getHistogramPoints('checkout.placeOrder.duration')[0]?.value).toBe(25);
      expect(meter.getHistogramPoints('PaymentCatalogService.lookupPrice.duration')[0]?.value).toBe(12);
      expect(meter.getUpDownCounterPoints('PaymentCatalogService.lookupPrice.active').map(p => p.value)).toEqual([
        1, -1
      ]);

      // Failing nested call records ERROR status, exception, and increments *.errors counters
      await expect(checkout.placeOrder('ORD-ERR', 'INVALID', 'secret')).rejects.toThrow('Unknown SKU');
      expect(meter.getCounterPoints('PaymentCatalogService.lookupPrice.errors')).toHaveLength(1);
      expect(meter.getCounterPoints('checkout.placeOrder.errors')).toHaveLength(1);
      const failedCatalogSpan = tracer.finishedSpans.find(
        s => s.name === 'PaymentCatalogService.lookupPrice' && s.status?.code === OTEL_SPAN_STATUS_CODE.ERROR
      );
      expect(failedCatalogSpan?.exceptions).toHaveLength(1);
    });

    it('supports non-active startSpan fallback, Result error recording, non-Error throws, and zero-op default collaborators', async () => {
      // Zero-collaborator no-op safety (when OtelTracer / OtelMeter are not bound)
      const noopTraced = new TracedInterceptor();
      const noopMetered = new MeteredInterceptor();
      const noopObserver = new OtelEventSpanObserver();

      expect(
        noopTraced.intercept({
          className: 'NoopBean',
          methodName: 'syncOp',
          target: {},
          args: [],
          options: undefined,
          proceed: () => 'ok'
        })
      ).toBe('ok');
      await expect(
        noopTraced.intercept({
          className: 'NoopBean',
          methodName: 'asyncFail',
          target: {},
          args: [],
          options: { useActiveSpan: false },
          proceed: async () => {
            throw 'string-rejection';
          }
        }) as Promise<unknown>
      ).rejects.toBe('string-rejection');

      expect(
        noopMetered.intercept({
          className: 'NoopBean',
          methodName: 'meteredSync',
          target: {},
          args: [],
          options: { trackInFlight: true },
          proceed: () => 42
        })
      ).toBe(42);
      expect(
        noopMetered.intercept({
          className: 'NoopBean',
          methodName: 'meteredDefaultOpts',
          target: {},
          args: [],
          options: undefined,
          proceed: () => 7
        })
      ).toBe(7);
      const noopRes = NOOP_OTEL_TRACER.startActiveSpan?.('noop.active', span => {
        span.setAttribute('k', 'v');
        span.setAttributes({ a: 1 });
        return 'noop-done';
      });
      expect(noopRes).toBe('noop-done');
      noopObserver.onTracedEvent({ spanName: 'noop.event' });

      // Tracer without startActiveSpan (startSpan-only implementation) + Result error branch recording
      const startSpanOnlySpans: string[] = [];
      const minimalTracer: OtelTracer = {
        startSpan(name): OtelSpan {
          startSpanOnlySpans.push(name);
          return {
            setAttribute() {},
            setAttributes() {},
            recordException() {},
            setStatus() {},
            end() {}
          };
        }
      };
      const minimalTraced = new TracedInterceptor(minimalTracer);
      expect(
        minimalTraced.intercept({
          className: 'Minimal',
          methodName: 'run',
          target: {},
          args: [],
          options: 'minimal.span',
          proceed: () => 'done'
        })
      ).toBe('done');
      expect(startSpanOnlySpans).toEqual(['minimal.span']);

      // Result { ok: false, error } handling in TracedInterceptor & MeteredInterceptor + non-Error string throws
      const tracer = new InMemoryOtelTracer();
      const meter = new InMemoryOtelMeter();
      const traced = new TracedInterceptor(tracer);
      const metered = new MeteredInterceptor(meter);

      expect(
        traced.intercept({
          className: 'ResultSvc',
          methodName: 'syncResultErr',
          target: {},
          args: [],
          options: { recordResultError: true, useActiveSpan: false },
          proceed: () => ({ ok: false, error: new Error('domain-err') })
        })
      ).toEqual({ ok: false, error: expect.any(Error) });
      expect(tracer.finishedSpans.at(-1)?.status?.code).toBe(OTEL_SPAN_STATUS_CODE.ERROR);

      await expect(
        traced.intercept({
          className: 'ResultSvc',
          methodName: 'asyncResultErr',
          target: {},
          args: [],
          options: { recordResultError: true },
          proceed: async () => ({ ok: false, error: 'domain-str-err' })
        }) as Promise<unknown>
      ).resolves.toEqual({ ok: false, error: 'domain-str-err' });
      expect(tracer.finishedSpans.at(-1)?.status?.message).toBe('domain-str-err');

      expect(() =>
        traced.intercept({
          className: 'ResultSvc',
          methodName: 'syncNonErrorThrow',
          target: {},
          args: [],
          options: {},
          proceed: () => {
            throw 'raw-sync-throw';
          }
        })
      ).toThrow('raw-sync-throw');
      expect(tracer.finishedSpans.at(-1)?.status?.message).toBe('raw-sync-throw');

      // MeteredInterceptor sync throw, Result error (sync & async), and no-upDownCounter meter fallback
      expect(() =>
        metered.intercept({
          className: 'ResultSvc',
          methodName: 'syncThrow',
          target: {},
          args: [],
          options: { trackInFlight: true, attributes: { env: 'test' } },
          proceed: () => {
            throw 'sync-meter-err';
          }
        })
      ).toThrow('sync-meter-err');
      expect(meter.getCounterPoints('ResultSvc.syncThrow.errors')).toHaveLength(1);
      expect(meter.getUpDownCounterPoints('ResultSvc.syncThrow.active').map(p => p.value)).toEqual([1, -1]);

      expect(
        metered.intercept({
          className: 'ResultSvc',
          methodName: 'syncResult',
          target: {},
          args: [],
          options: { countResultError: true },
          proceed: () => ({ ok: false, error: 'bad' })
        })
      ).toEqual({ ok: false, error: 'bad' });
      expect(meter.getCounterPoints('ResultSvc.syncResult.errors')).toHaveLength(1);

      await expect(
        metered.intercept({
          className: 'ResultSvc',
          methodName: 'asyncResult',
          target: {},
          args: [],
          options: { countResultError: true, trackInFlight: true },
          proceed: async () => ({ ok: false, error: new Error('bad-async') })
        }) as Promise<unknown>
      ).resolves.toEqual({ ok: false, error: expect.any(Error) });
      expect(meter.getCounterPoints('ResultSvc.asyncResult.errors')).toHaveLength(1);

      const minimalMeter: OtelMeter = {
        createCounter: () => ({ add() {} }),
        createHistogram: () => ({ record() {} })
      };
      const minimalMetered = new MeteredInterceptor(minimalMeter);
      expect(
        minimalMetered.intercept({
          className: 'MinimalMeter',
          methodName: 'op',
          target: {},
          args: [],
          options: { trackInFlight: true },
          proceed: () => 1
        })
      ).toBe(1);

      expect(typeof Traced()).toBe('function');
      expect(typeof Metered()).toBe('function');
    });
  });

  describe('lifecycle span bridge (instrumentScopeLifecycle & OtelEventSpanObserver) and cdi-spi.json compilation', () => {
    it('emits cdi.scope.init and cdi.scope.dispose spans, bridges error events, and compiles consumer apps via cdi-spi.json', async () => {
      const tracer = new InMemoryOtelTracer();
      const scope = createContainerScope({});
      const observedLifecycleEvents: CdiLifecycleSpanEvent[] = [];
      scope.registerObserver<CdiLifecycleSpanEvent>(
        'CdiLifecycleSpanEvent',
        event => {
          observedLifecycleEvents.push(event);
        },
        0,
        { asyncOnly: true }
      );

      const observer = new OtelEventSpanObserver(tracer);
      observer.onTracedEvent(
        new OrderConfirmedEvent('ORD-ERR-EVT', {
          attributes: { channel: 'web' },
          error: new Error('webhook-timeout')
        })
      );
      observer.onTracedEvent({
        spanName: 'event.string.err',
        spanError: 'plain-event-error'
      });
      observer.onTracedEventAsync({
        spanName: 'event.async.ok'
      });
      expect(tracer.finishedSpans).toHaveLength(3);
      expect(tracer.finishedSpans[0].status?.code).toBe(OTEL_SPAN_STATUS_CODE.ERROR);
      expect(tracer.finishedSpans[1].status?.message).toBe('plain-event-error');
      expect(tracer.finishedSpans[2].status?.code).toBe(OTEL_SPAN_STATUS_CODE.OK);

      tracer.clear();
      const stepLog: string[] = [];
      scope.registerInit(async () => {
        stepLog.push('bean-init');
      });
      scope.registerDisposable(async () => {
        stepLog.push('bean-dispose');
      });

      instrumentScopeLifecycle(scope, {
        tracer,
        emitEvents: true,
        attributes: { 'service.name': 'billing-worker' }
      });

      await scope.init();
      await scope.dispose();

      expect(stepLog).toEqual(['bean-init', 'bean-dispose']);
      expect(observedLifecycleEvents.map(e => e.stage)).toEqual(['init', 'dispose']);
      expect(tracer.finishedSpans.map(s => s.name)).toEqual(['cdi.scope.init', 'cdi.scope.dispose']);
      expect(tracer.finishedSpans[0].attributes['cdi.scope']).toBe('singleton');
      expect(tracer.finishedSpans[0].attributes['service.name']).toBe('billing-worker');

      // Error during scope init / dispose marks lifecycle span ERROR and rethrows
      const failingInitScope = createContainerScope({});
      failingInitScope.registerInit(() => {
        throw new Error('init-boom');
      });
      instrumentScopeLifecycle(failingInitScope, { tracer });
      await expect(failingInitScope.init()).rejects.toThrow('init-boom');

      const failingDisposeScope = createContainerScope({});
      failingDisposeScope.registerDisposable(() => {
        throw 'dispose-str-boom';
      });
      instrumentScopeLifecycle(failingDisposeScope, { tracer, spanPrefix: 'custom.lifecycle' });
      await failingDisposeScope.init();
      await expect(failingDisposeScope.dispose()).rejects.toBe('dispose-str-boom');
      expect(tracer.finishedSpans.some(s => s.name === 'custom.lifecycle.dispose')).toBe(true);

      // Default no-op tracer path & startSpan-only tracer path in instrumentScopeLifecycle(scope)
      const defaultLifecycleScope = createContainerScope({});
      instrumentScopeLifecycle(defaultLifecycleScope);
      await defaultLifecycleScope.init();
      await defaultLifecycleScope.dispose();

      const nonActivePhases: string[] = [];
      const startSpanOnlyLifecycleScope = createContainerScope({});
      instrumentScopeLifecycle(startSpanOnlyLifecycleScope, {
        tracer: {
          startSpan(name): OtelSpan {
            nonActivePhases.push(name);
            return {
              setAttribute() {},
              setAttributes() {},
              recordException() {},
              setStatus() {},
              end() {}
            };
          }
        }
      });
      await startSpanOnlyLifecycleScope.init();
      await startSpanOnlyLifecycleScope.dispose();
      expect(nonActivePhases).toEqual(['cdi.scope.init', 'cdi.scope.dispose']);

      // Verify consumer compilation against freshly generated dist/cdi-spi.json
      const spiResult = generateSpiManifest({
        rootDir: path.resolve(import.meta.dirname, '..'),
        output: 'dist/cdi-spi.json'
      });
      const rootDir = createTempProject();
      fs.mkdirSync(path.join(rootDir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(rootDir, 'package.json'),
        JSON.stringify({ name: '@acme/otel-consumer', type: 'module' }),
        'utf8'
      );
      fs.writeFileSync(
        path.join(rootDir, 'src/app.ts'),
        `
        import { Singleton } from '@sateen/cdi';
        import { Metered, Traced } from '@sateen/plugin-otel';

        @Singleton()
        export class SampleTracedBean {
          @Traced()
          @Metered()
          public ping(): string {
            return 'pong';
          }
        }
        `,
        'utf8'
      );
      const compiler = new IncrementalContainerCompiler({
        rootDir,
        spiPackages: [spiResult.outputPath]
      });
      const compiled = compiler.compile();
      expect(compiled.written).toBe(true);
      expect(compiled.code).toContain('TracedInterceptor');
      expect(compiled.code).toContain('MeteredInterceptor');
    });
  });
});
