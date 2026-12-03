/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inject } from '@sateen/cdi';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { resolveTestTypeContract, TestDeployment } from '../src/index';
import { createTestJestTransformer, factory, name as jestName, version as jestVersion } from '../src/jest';
import { isTransformableTestFile, sateenTestPlugin, transformTestInjectSource } from '../src/vite';
import {
  type CustomerRecord,
  FakeClock,
  InMemoryRepository,
  type InvoiceGateway,
  InvoiceProcessor,
  RealClock,
  type Repository,
  StripeInvoiceGateway
} from './ambient-fixtures';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('@sateen/test-harness/vite & /jest pre-erasure inject<Interface>() transforms', () => {
  it('filters test files by default and honors custom include predicates', () => {
    expect(isTransformableTestFile('/workspace/src/billing.test.ts')).toBe(true);
    expect(isTransformableTestFile('/workspace/src/billing.spec.tsx?v=1')).toBe(true);
    expect(isTransformableTestFile('/workspace/src/billing.ts')).toBe(false);
    expect(isTransformableTestFile('/workspace/custom/suite.ts', { include: p => p.includes('/custom/') })).toBe(true);
  });

  it('rewrites zero-token interface, parameterized generic, options, and aliased inject<T>() calls in Vite plugin', () => {
    const plugin = sateenTestPlugin();
    expect(plugin.name).toBe('sateen-test-harness');
    expect(plugin.enforce).toBe('pre');
    expect(plugin.transform('const x = 1;', '/workspace/src/service.ts')).toBeNull();
    expect(plugin.transform('const x = 1;', '/workspace/src/service.test.ts')).toBeNull();

    const noInjectImport = `
      import { Singleton, type inject as TypeOnlyInject } from '@sateen/cdi';
      import type { inject } from '@sateen/cdi';
      import * as cdi from '@sateen/cdi';
      const value = 42;
    `;
    expect(plugin.transform(noInjectImport, '/workspace/src/no-inject.test.ts')).toBeNull();

    const source = `
      import { inject, inject as cdiInject } from '@sateen/cdi';
      import type { InvoiceGateway, Repository, CustomerRecord } from './ambient-fixtures';

      class LocalBean {
        private readonly gatewayField: InvoiceGateway = inject<InvoiceGateway>();
        public helper(): InvoiceGateway {
          return inject<InvoiceGateway>();
        }
      }

      it('injects pure interfaces and generics', () => {
        const gw = inject<InvoiceGateway>();
        const repo = cdiInject<Repository<CustomerRecord>>();
        const qualified = inject<InvoiceGateway>({ qualifier: 'stripe' });
        const primitiveSkip = inject<string>();
        const tokenSkip = inject<InvoiceGateway>(SomeToken);
        const multiArgSkip = inject<InvoiceGateway>(SomeToken, { optional: true });
        const arrayArg = inject<Repository<string[]>>();
        expect(gw).toBeDefined();
        expect(repo).toBeDefined();
        expect(qualified).toBeDefined();
        expect(primitiveSkip).toBeDefined();
        expect(tokenSkip).toBeDefined();
        expect(multiArgSkip).toBeDefined();
        expect(arrayArg).toBeDefined();
      });
    `;

    const result = plugin.transform(source, '/workspace/src/billing.test.tsx?import');
    expect(result).not.toBeNull();
    expect(result?.map).toBeNull();
    const rewritten = result?.code ?? '';

    expect(rewritten).toContain(
      "import { resolveTestTypeContract as __sateenTestContract } from '@sateen/test-harness';"
    );
    // Class property initializer must remain untouched
    expect(rewritten).toContain('private readonly gatewayField: InvoiceGateway = inject<InvoiceGateway>();');
    // Method body, test body, aliased inject, options, and nested generic type args are rewritten
    expect(rewritten).toContain('return inject<InvoiceGateway>(__sateenTestContract("InvoiceGateway"));');
    expect(rewritten).toContain('const gw = inject<InvoiceGateway>(__sateenTestContract("InvoiceGateway"));');
    expect(rewritten).toContain(
      'const repo = cdiInject<Repository<CustomerRecord>>(__sateenTestContract("Repository<CustomerRecord>"));'
    );
    expect(rewritten).toContain(
      'const qualified = inject<InvoiceGateway>(__sateenTestContract("InvoiceGateway"), { qualifier: \'stripe\' });'
    );
    expect(rewritten).toContain(
      'const arrayArg = inject<Repository<string[]>>(__sateenTestContract("Repository<string[]>"));'
    );
    // Non-reference / explicit-token / 2-arg calls remain untouched
    expect(rewritten).toContain('const primitiveSkip = inject<string>();');
    expect(rewritten).toContain('const tokenSkip = inject<InvoiceGateway>(SomeToken);');
    expect(rewritten).toContain('const multiArgSkip = inject<InvoiceGateway>(SomeToken, { optional: true });');
  });

  it('returns null from transformTestInjectSource when inject is imported but no zero-token generic calls exist', () => {
    const code = `
      import { inject } from '@sateen/cdi';
      const x = inject(RealClock);
    `;
    expect(transformTestInjectSource(code, '/workspace/src/plain.test.ts')).toBeNull();
  });

  it('transforms TypeScript AST via @sateen/test-harness/jest before type erasure', () => {
    const descriptor = createTestJestTransformer();
    expect(descriptor.name).toBe(jestName);
    expect(descriptor.version).toBe(jestVersion);
    expect(descriptor.factory).toBe(factory);

    const nonTest = ts.transpileModule(`import { inject } from '@sateen/cdi'; const a = inject<InvoiceGateway>();`, {
      fileName: '/workspace/src/app.ts',
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      transformers: { before: [factory()] }
    });
    expect(nonTest.outputText).not.toContain('__sateenTestContract');

    const noInjectTest = ts.transpileModule('const x = 1;', {
      fileName: '/workspace/src/empty.test.ts',
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      transformers: { before: [factory()] }
    });
    expect(noInjectTest.outputText).not.toContain('__sateenTestContract');

    const untouchedInjectTest = ts.transpileModule(
      `import { inject } from '@sateen/cdi'; const x = inject(RealClock);`,
      {
        fileName: '/workspace/src/untouched.test.ts',
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        transformers: { before: [factory()] }
      }
    );
    expect(untouchedInjectTest.outputText).not.toContain('__sateenTestContract');

    const transformed = ts.transpileModule(
      `
      import { inject } from '@sateen/cdi';
      const gw = inject<InvoiceGateway>();
      const repo = inject<Repository<CustomerRecord>>({ optional: true });
      `,
      {
        fileName: '/workspace/src/billing.test.ts',
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        transformers: { before: [factory()] }
      }
    );
    expect(transformed.outputText).toContain('resolveTestTypeContract as __sateenTestContract');
    expect(transformed.outputText).toContain('inject(__sateenTestContract("InvoiceGateway"))');
    expect(transformed.outputText).toContain(
      'inject(__sateenTestContract("Repository<CustomerRecord>"), { optional: true })'
    );
  });

  it('resolves rewritten interface and parameterized generic contracts against a live booted TestDeployment', async () => {
    await using _deployment = await TestDeployment.boot({
      rootDir: PACKAGE_ROOT,
      scanDirs: ['tests'],
      classes: [InvoiceProcessor, RealClock, InMemoryRepository],
      alternatives: [FakeClock, StripeInvoiceGateway]
    });

    const gatewayContract = resolveTestTypeContract<InvoiceGateway>('InvoiceGateway');
    expect(TestDeployment.resolveTypeContract<InvoiceGateway>('InvoiceGateway')).toBe(gatewayContract);

    const gateway = inject(gatewayContract);
    const repo = inject(resolveTestTypeContract<Repository<CustomerRecord>>('Repository<CustomerRecord>'));
    const processor = inject(InvoiceProcessor);

    expect(processor.process('inv-99', { id: 'cust-99' })).toBe('us@1700000000000:stripe:inv-99');
    expect((gateway as StripeInvoiceGateway).submitted).toEqual(['inv-99']);
    expect(repo.list()).toEqual([{ id: 'cust-99' }]);
  });
});
