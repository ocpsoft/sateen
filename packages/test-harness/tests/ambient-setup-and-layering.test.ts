/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdiDeploymentError, inject, Singleton } from '@sateen/cdi';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TestDeployment as CoreTestDeployment, type TestDeploymentSlice } from '../src/index';
import { TestDeployment } from '../src/vitest';
import {
  DecliningInvoiceGateway,
  EuVatCalculator,
  FakeClock,
  Greeter,
  HelloApp,
  InMemoryRepository,
  InvoiceProcessor,
  LazyExportService,
  RealClock,
  StripeInvoiceGateway
} from './ambient-fixtures';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

@Singleton()
class LocalTestGreeter extends Greeter {
  public readonly greetings: string[] = [];

  public override greet(name: string): string {
    const message = `Hi, ${name}!`;
    this.greetings.push(message);
    return message;
  }
}

describe('TestDeployment.setup, TestDeployment.boot & ambient inject()', () => {
  describe('suite-level TestDeployment.setup with Vitest hooks', () => {
    const env = TestDeployment.setup({
      rootDir: PACKAGE_ROOT,
      scanDirs: ['tests'],
      classes: [HelloApp, Greeter],
      alternatives: [LocalTestGreeter]
    });

    it('boots automatically, runs @Startup(), and resolves beans via inject()', () => {
      const greeter = inject(LocalTestGreeter);
      const app = inject(HelloApp);
      expect(greeter.greetings).toEqual(['Hi, World!']);
      expect(app.lastGreeting).toBe('Hi, World!');
      expect(TestDeployment.current()).toBe(env.deployment);
      expect(env.deployment.get(LocalTestGreeter)).toBe(greeter);
    });

    it('isolates each test case with fresh singleton instances', () => {
      expect(inject(LocalTestGreeter).greetings).toEqual(['Hi, World!']);
    });

    it('supports optional inject(Token, { optional: true }) and rethrows non-MISSING_BINDING errors', async () => {
      expect(inject(EuVatCalculator, { optional: true })).toBeUndefined();
      expect(inject(LocalTestGreeter, {})).toBe(inject(LocalTestGreeter));

      await using _lazyDeployment = await TestDeployment.boot({
        rootDir: PACKAGE_ROOT,
        scanDirs: ['tests'],
        classes: [LazyExportService]
      });

      expect(() => inject(LazyExportService, { optional: true })).toThrowError(CdiDeploymentError);
    });

    it('allows per-test TestDeployment.boot(...) to shadow and restore the suite deployment', async () => {
      const suiteGreeter = inject(LocalTestGreeter);

      await using singleTestDeployment = await TestDeployment.boot({
        rootDir: PACKAGE_ROOT,
        scanDirs: ['tests'],
        classes: [HelloApp, Greeter]
      });

      expect(TestDeployment.current()).toBe(singleTestDeployment);
      expect(inject(HelloApp).lastGreeting).toBe('Hello, World!');

      await singleTestDeployment.dispose();
      // Idempotent second dispose is a safe no-op
      await singleTestDeployment.dispose();

      expect(TestDeployment.current()).toBe(env.deployment);
      expect(inject(LocalTestGreeter)).toBe(suiteGreeter);
    });
  });

  describe('hierarchical nested describe() layering', () => {
    const billingSlice: TestDeploymentSlice = builder => {
      builder.addClasses(InvoiceProcessor, RealClock, InMemoryRepository);
    };

    TestDeployment.setup({
      rootDir: PACKAGE_ROOT,
      scanDirs: ['tests'],
      slices: [billingSlice],
      alternatives: [FakeClock, StripeInvoiceGateway],
      externals: { tenantRegion: 'us-east' }
    });

    it('uses outer alternatives and externals by default', () => {
      const processor = inject(InvoiceProcessor);
      expect(processor.process('inv-1', { id: 'cust-1' })).toBe('us-east@1700000000000:stripe:inv-1');
    });

    describe('when inner describe overrides alternatives, externals, and profiles', () => {
      TestDeployment.setup({
        rootDir: PACKAGE_ROOT,
        scanDirs: ['tests'],
        classes: [EuVatCalculator],
        alternatives: [DecliningInvoiceGateway],
        externals: { tenantRegion: 'eu-west' },
        profiles: ['eu']
      });

      it('inherits outer classes and FakeClock while inner DecliningInvoiceGateway outranks StripeInvoiceGateway', () => {
        const processor = inject(InvoiceProcessor);
        expect(inject(FakeClock).now()).toBe(1_700_000_000_000);
        expect(inject(EuVatCalculator).rate()).toBe(0.2);
        expect(() => processor.process('inv-2', { id: 'cust-2' })).toThrow('declined:inv-2');
      });
    });

    describe('when inner describe opts into { isolate: true }', () => {
      TestDeployment.setup(
        {
          rootDir: PACKAGE_ROOT,
          scanDirs: ['tests'],
          classes: [HelloApp, Greeter]
        },
        { isolate: true }
      );

      it('boots an independent deployment without inheriting outer bindings', () => {
        expect(inject(HelloApp).lastGreeting).toBe('Hello, World!');
        expect(inject(InvoiceProcessor, { optional: true })).toBeUndefined();
      });
    });
  });

  describe('reusable templates, builder.extend(), builder.setup(), and factories', () => {
    const baseTemplate = TestDeployment.create({
      rootDir: PACKAGE_ROOT,
      scanDirs: ['tests'],
      classes: [InvoiceProcessor, RealClock, InMemoryRepository],
      alternatives: [FakeClock, StripeInvoiceGateway]
    });

    describe('extending a template with declarative config', () => {
      baseTemplate.extend({ alternatives: [DecliningInvoiceGateway] }).setup();

      it('layers declarative overrides without mutating the base template', () => {
        const processor = inject(InvoiceProcessor);
        expect(() => processor.process('inv-3', { id: 'cust-3' })).toThrow('declined:inv-3');
      });
    });

    describe('extending a template with a slice function', () => {
      const euSlice: TestDeploymentSlice = builder => {
        builder.addClasses(EuVatCalculator).withProfiles('eu');
      };
      baseTemplate.extend(euSlice).setup();

      it('keeps original StripeInvoiceGateway on baseTemplate untouched and applies slice', () => {
        expect(inject(InvoiceProcessor).process('inv-4', { id: 'cust-4' })).toBe('us@1700000000000:stripe:inv-4');
        expect(inject(EuVatCalculator).rate()).toBe(0.2);
      });
    });

    describe('passing a builder directly to TestDeployment.setup(builder)', () => {
      TestDeployment.setup(baseTemplate.extend({ alternatives: [DecliningInvoiceGateway] }));

      it('clones and boots the supplied builder cleanly', () => {
        expect(() => inject(InvoiceProcessor).process('inv-5', { id: 'cust-5' })).toThrow('declined:inv-5');
      });
    });

    describe('factory input returning a builder or booted deployment', () => {
      TestDeployment.setup(() =>
        TestDeployment.create({
          rootDir: PACKAGE_ROOT,
          scanDirs: ['tests'],
          classes: [HelloApp, Greeter],
          roots: [HelloApp]
        })
      );

      it('supports builder factory callbacks', () => {
        expect(inject(HelloApp).lastGreeting).toBe('Hello, World!');
      });

      describe('factory returning an already-booted TestDeployment', () => {
        TestDeployment.setup(
          () =>
            TestDeployment.boot(
              TestDeployment.create({
                rootDir: PACKAGE_ROOT,
                scanDirs: ['tests'],
                classes: [HelloApp, Greeter],
                alternatives: [LocalTestGreeter]
              })
            ),
          { isolate: true }
        );

        it('manages lifecycle for pre-booted factory deployments', () => {
          expect(inject(LocalTestGreeter).greetings).toEqual(['Hi, World!']);
        });
      });
    });
  });

  describe('runner-agnostic CoreTestDeployment.setup & error guards', () => {
    CoreTestDeployment.setup(
      {
        rootDir: PACKAGE_ROOT,
        scanDirs: ['tests'],
        classes: [HelloApp, Greeter],
        alternatives: [LocalTestGreeter],
        spiPackages: [],
        serviceProviders: [],
        extensions: []
      },
      { hooks: { beforeEach, afterEach } }
    );

    it('works with explicit runner lifecycle hooks from @sateen/test-harness', () => {
      expect(inject(LocalTestGreeter).greetings).toEqual(['Hi, World!']);
      expect(CoreTestDeployment.current().get(HelloApp).lastGreeting).toBe('Hi, World!');
    });

    it('supports CoreTestDeployment.boot with both declarative config and builder instances', async () => {
      expect(TestDeployment.create()).toBeDefined();
      expect(CoreTestDeployment.create()).toBeDefined();
      await using fromConfig = await CoreTestDeployment.boot({
        rootDir: PACKAGE_ROOT,
        scanDirs: ['tests'],
        classes: [HelloApp, Greeter]
      });
      expect(fromConfig.get(HelloApp).lastGreeting).toBe('Hello, World!');

      const builder = CoreTestDeployment.create({
        rootDir: PACKAGE_ROOT,
        scanDirs: ['tests'],
        classes: [HelloApp, Greeter],
        alternatives: [LocalTestGreeter]
      });
      await using fromBuilder = await CoreTestDeployment.boot(builder);
      expect(fromBuilder.get(LocalTestGreeter).greetings).toEqual(['Hi, World!']);
    });
  });

  describe('error handling outside active test lifecycle', () => {
    it('throws CONFIGURATION_ERROR when TestDeployment.current() is called with no active deployment', () => {
      expect(() => TestDeployment.current()).toThrowError(CdiDeploymentError);
      expect(() => CoreTestDeployment.current()).toThrowError(CdiDeploymentError);
    });

    it('throws CONFIGURATION_ERROR when accessing setup handle.deployment outside a test case', () => {
      const capturedBefore: Array<() => Promise<void> | void> = [];
      const capturedAfter: Array<() => Promise<void> | void> = [];
      const handle = CoreTestDeployment.setup(
        { rootDir: PACKAGE_ROOT, scanDirs: ['tests'], classes: [HelloApp, Greeter] },
        {
          hooks: {
            beforeEach: fn => {
              capturedBefore.push(fn);
            },
            afterEach: fn => {
              capturedAfter.push(fn);
            }
          }
        }
      );

      expect(capturedBefore).toHaveLength(1);
      expect(capturedAfter).toHaveLength(1);
      expect(() => handle.deployment).toThrowError(CdiDeploymentError);
    });

    it('throws CONFIGURATION_ERROR when global beforeEach/afterEach hooks are absent and supports global hooks when present', () => {
      const globalRecord = globalThis as Record<string, unknown>;
      const prevBefore = globalRecord.beforeEach;
      const prevAfter = globalRecord.afterEach;
      delete globalRecord.beforeEach;
      delete globalRecord.afterEach;

      try {
        expect(() =>
          CoreTestDeployment.setup({ rootDir: PACKAGE_ROOT, scanDirs: ['tests'], classes: [HelloApp, Greeter] })
        ).toThrowError(CdiDeploymentError);

        let registeredBefore = 0;
        let registeredAfter = 0;
        globalRecord.beforeEach = () => {
          registeredBefore += 1;
        };
        globalRecord.afterEach = () => {
          registeredAfter += 1;
        };
        CoreTestDeployment.setup({ rootDir: PACKAGE_ROOT, scanDirs: ['tests'], classes: [HelloApp, Greeter] });
        expect(registeredBefore).toBe(1);
        expect(registeredAfter).toBe(1);
      } finally {
        if (prevBefore === undefined) {
          delete globalRecord.beforeEach;
        } else {
          globalRecord.beforeEach = prevBefore;
        }
        if (prevAfter === undefined) {
          delete globalRecord.afterEach;
        } else {
          globalRecord.afterEach = prevAfter;
        }
      }
    });
  });
});
