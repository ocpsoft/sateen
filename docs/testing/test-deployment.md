---
title: Testing with TestDeployment
group: Testing
description: Boot surgical, real-DI micro-deployments in Vitest, Jest, or node:test using @sateen/test-harness without mocks or pre-test codegen.
---

# Testing with `TestDeployment`

Boot real, isolated `@sateen/cdi` dependency slices directly inside **Vitest**, **Jest**, or **`node:test`**—without mocking frameworks and without running `sateen generate` before tests. Declare only the real classes under test, swap external I/O boundaries with plain stateful fakes, and let `await using` tear down every `@PreDestroy` hook automatically.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../../packages/test-harness/README.md) &nbsp;·&nbsp; [Docs Hub](../README.md) &nbsp;·&nbsp; [Plugins Hub](../plugins.md)

---

## Quickstart

Add the real collaborators under test, register a plain stateful fake via `.addAlternatives(...)`, bind any required externals, and boot the micro-deployment with `await using`:

```ts
import { defineContract } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { describe, expect, it } from 'vitest';
import { CheckoutService, LoyaltyDiscountRule } from '../src/billing';

export interface PaymentGateway {
  charge(orderId: string, cents: number): string;
}
export const PaymentGateway = defineContract<PaymentGateway>('PaymentGateway');

describe('CheckoutService', () => {
  it('applies loyalty discounts and charges the payment gateway', async () => {
    class FakePaymentGateway implements PaymentGateway {
      public readonly charges: Array<{ orderId: string; cents: number }> = [];

      public charge(orderId: string, cents: number): string {
        this.charges.push({ orderId, cents });
        return `fake:${orderId}`;
      }
    }

    await using deployment = await TestDeployment.create()
      .addClasses(CheckoutService, LoyaltyDiscountRule)
      .addAlternatives(FakePaymentGateway)
      .bindExternal('taxBasisPoints', 800)
      .boot();

    const receipt = deployment.get(CheckoutService).chargeOrder('ord-1', 2500);
    expect(receipt.reference).toBe('fake:ord-1');
    expect(deployment.get(PaymentGateway)).toBeInstanceOf(FakePaymentGateway);
    expect(deployment.get(FakePaymentGateway).charges).toHaveLength(1);
  });
});
```

## Core Patterns

### 1. Reusable Domain Slices (`TestDeploymentSlice`)

Package cohesive collaborator groups into `TestDeploymentSlice` functions so test suites never repeat long `.addClasses(...)` lists. Compose multiple slices in order with `.apply(...slices)`.

```ts
const billingSlice: TestDeploymentSlice = builder =>
  builder.addClasses(LoyaltyDiscountRule, TaxCalculator);

await using deployment = await TestDeployment.create()
  .apply(billingSlice)
  .addClasses(CheckoutService)
  .addAlternatives(FakePaymentGateway)
  .boot();
```

<details>
<summary>Full runnable example (composing multiple domain slices)</summary>

```ts
import { TestDeployment, type TestDeploymentSlice } from '@sateen/test-harness';
import {
  CheckoutService,
  IdempotentPaymentDecorator,
  InMemoryIdempotencyCache,
  LoyaltyDiscountRule,
  RegionalTaxCalculator
} from '../src/billing';
import { FakePaymentGateway } from './fakes/fake-payment-gateway';

export const pricingSlice: TestDeploymentSlice = builder =>
  builder.addClasses(LoyaltyDiscountRule, RegionalTaxCalculator);

export const idempotencySlice: TestDeploymentSlice = builder =>
  builder.addClasses(IdempotentPaymentDecorator, InMemoryIdempotencyCache);

await using deployment = await TestDeployment.create()
  .apply(pricingSlice, idempotencySlice)
  .addClasses(CheckoutService)
  .addAlternatives(FakePaymentGateway)
  .bindExternals({ taxBasisPoints: 800, currency: 'USD' })
  .boot();

const receipt = deployment.get(CheckoutService).chargeOrder('ord-42', 4200);
expect(receipt.status).toBe('settled');
```

</details>

### 2. Declarative `TestDeployment.setup(...)`, Layered Nesting & Ambient `inject(...)`

Register isolated per-test container setup once at the **file top-level** or inside any **`describe(...)`** block with `TestDeployment.setup(...)`, then inject beans directly inside plain `it(...)` blocks with `inject(...)` from `@sateen/cdi`. Nested `describe(...)` calls **inherit and layer** on top of outer setups by default (inner `alternatives` cleanly outrank outer alternatives while preserving sibling fakes; opt out with `{ isolate: true }`), and single-test overrides can call `await using _deployment = await TestDeployment.boot({ ... })`.

```ts
import { inject } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness/vitest';

describe('CheckoutService', () => {
  TestDeployment.setup({
    classes: [CheckoutService, LoyaltyDiscountRule],
    alternatives: [FakeClock, FakePaymentGateway],
    externals: { taxBasisPoints: 800 }
  });

  it('charges order through FakePaymentGateway', () => {
    const receipt = inject(CheckoutService).chargeOrder('ord-1', 2500);
    expect(receipt.reference).toBe('fake:ord-1');
    expect(inject(FakePaymentGateway).charges).toHaveLength(1);
  });

  describe('when payment is declined', () => {
    // Inherits CheckoutService, LoyaltyDiscountRule, FakeClock, and externals;
    // DecliningPaymentGateway cleanly outranks FakePaymentGateway
    TestDeployment.setup({
      alternatives: [DecliningPaymentGateway]
    });

    it('surfaces PaymentDeclinedError', () => {
      expect(() => inject(CheckoutService).chargeOrder('ord-2', 2500)).toThrow();
    });
  });
});
```

#### Optional Pure-Interface `inject<Interface>()` in Tests (`@sateen/test-harness/vite` & `/jest`)

Without any build plugin, `inject(ConcreteClass)` and `inject(ContractToken)` work in every runner. Add the optional 1-line Vite/Vitest plugin (`sateenTestPlugin()` from `@sateen/test-harness/vite`) or `ts-jest` transformer (`@sateen/test-harness/jest`) to inject **pure TypeScript interfaces and parameterized generics with zero `defineContract` tokens**:

::: code-group

```ts [vitest.config.ts]
import { sateenTestPlugin } from '@sateen/test-harness/vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [sateenTestPlugin()]
});
```

```ts [jest.config.ts]
export default {
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { astTransformers: { before: ['@sateen/test-harness/jest'] } }]
  }
};
```

```ts [checkout.test.ts]
import { inject } from '@sateen/cdi';
import type { PaymentGateway, Repository, User } from '../src/billing';

it('injects pure interfaces and parameterized generics with zero tokens', () => {
  const gateway = inject<PaymentGateway>();
  const users = inject<Repository<User>>();
  expect(gateway).toBeDefined();
  expect(users).toBeDefined();
});
```

:::

<details>
<summary>Full runnable examples (Vitest createCdiTest, runner-agnostic deployment.resolve &amp; TestDeployment.boot)</summary>

```ts
// Single-test ambient override (Vitest, Jest, or node:test)
await using _deployment = await TestDeployment.boot({
  classes: [CheckoutService, LoyaltyDiscountRule],
  alternatives: [FakePaymentGateway],
  externals: { taxBasisPoints: 800 }
});
expect(inject(CheckoutService).chargeOrder('ord-9', 1200).reference).toBe('fake:ord-9');

// Vitest fixture enrichment (@sateen/test-harness/vitest) for concurrent tests
import { TestDeployment } from '@sateen/test-harness';
import { createCdiTest } from '@sateen/test-harness/vitest';
import { expect } from 'vitest';
import { CheckoutService, LoyaltyDiscountRule, PaymentGateway } from '../src/billing';
import { FakePaymentGateway } from './fakes/fake-payment-gateway';

const billingTest = createCdiTest(
  () =>
    TestDeployment.create()
      .addClasses(CheckoutService, LoyaltyDiscountRule)
      .addAlternatives(FakePaymentGateway)
      .bindExternal('taxBasisPoints', 800)
      .boot(),
  { checkout: CheckoutService, gateway: PaymentGateway, fakeGateway: FakePaymentGateway }
);

billingTest('isolates deployment per test and exposes deployment + typed fixtures', ({ checkout, fakeGateway }) => {
  const receipt = checkout.chargeOrder('ord-10', 3000);
  expect(receipt.reference).toBe('fake:ord-10');
  expect(fakeGateway.charges).toHaveLength(1);
});

// Runner-agnostic destructuring (Vitest, Jest, or node:test)
await using deployment = await TestDeployment.create()
  .addClasses(CheckoutService, LoyaltyDiscountRule)
  .addAlternatives(FakePaymentGateway)
  .bindExternal('taxBasisPoints', 800)
  .boot();

const { checkout, fakeGateway } = deployment.resolve({
  checkout: CheckoutService,
  fakeGateway: FakePaymentGateway
});
expect(checkout.chargeOrder('ord-11', 1500).reference).toBe('fake:ord-11');
expect(fakeGateway.charges).toHaveLength(1);
```

</details>

### 3. Deterministic Event Recording (`deployment.recordEvents(...)`)

Attach a disposable `EventRecorder` with `deployment.recordEvents(EventClassOrName)` to capture both synchronous and asynchronous CDI events—whether fired via `deployment.fireEvent*` or emitted internally by beans injecting `EventEmitter<T>`. Inspect `events`, `last`, and `count`, reset with `clear()`, or await asynchronous deliveries with `waitForNext({ timeoutMs?, predicate? })`; recorders stop automatically on `[Symbol.dispose]()` or `deployment.dispose()`.

```ts
using placed = deployment.recordEvents(OrderPlaced);

const nextEventPromise = placed.waitForNext({ predicate: evt => evt.orderId === 'ord-7', timeoutMs: 2000 });
await deployment.get(CheckoutService).placeOrderAsync('ord-7', 1900);
const nextEvent = await nextEventPromise;

expect(placed.count).toBe(1);
expect(placed.last).toEqual(nextEvent);
```

<details>
<summary>Full runnable example (capturing bean EventEmitter + async waitForNext + auto-cleanup)</summary>

```ts
import { type EventEmitter, Inject, Singleton } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { expect } from 'vitest';

export class OrderPlaced {
  public constructor(
    public readonly orderId: string,
    public readonly amountCents: number
  ) {}
}

@Singleton()
export class OrderPublisher {
  @Inject()
  private readonly orderEvents!: EventEmitter<OrderPlaced>;

  public async publishAsync(orderId: string, amountCents: number): Promise<void> {
    await this.orderEvents.fireAsync(new OrderPlaced(orderId, amountCents));
  }
}

await using deployment = await TestDeployment.create().addClasses(OrderPublisher).boot();
using recorder = deployment.recordEvents(OrderPlaced);

const awaiting = recorder.waitForNext({
  predicate: evt => evt.orderId === 'ord-2',
  timeoutMs: 5000
});

await deployment.get(OrderPublisher).publishAsync('ord-1', 500);
await deployment.get(OrderPublisher).publishAsync('ord-2', 1200);

const matched = await awaiting;
expect(matched.amountCents).toBe(1200);
expect(recorder.events.map(evt => evt.orderId)).toEqual(['ord-1', 'ord-2']);
expect(recorder.last).toEqual(matched);

recorder.clear();
expect(recorder.count).toBe(0);
```

</details>

### 4. Negative Deployment Assertions (`.expectFailure(...)`)

Test invalid dependency graphs directly on the builder chain with `.expectFailure(expected)` using a `CdiDeploymentErrorCode` string (`'MISSING_BINDING'`), a numeric `CDI_DIAGNOSTIC_CODES` value (`96501`), or an array of either. It returns the matched `CdiDeploymentError`, automatically disposes and throws if boot unexpectedly succeeds, and tells `@sateen/cdi/ts-plugin` and `@sateen/lsp` to suppress only the expected diagnostic code(s) on that chain while still surfacing unmatched errors.

```ts
const error = await TestDeployment.create()
  .addClasses(CheckoutService)
  .expectFailure('MISSING_BINDING');

expect(error.code).toBe('MISSING_BINDING');
```

<details>
<summary>Full runnable example (matching symbolic, numeric, and array diagnostic codes)</summary>

```ts
import { CDI_DIAGNOSTIC_CODES } from '@sateen/cdi/ts-plugin';
import { TestDeployment } from '@sateen/test-harness';
import { expect } from 'vitest';
import { CheckoutService, PayPalGateway, StripeGateway } from '../src/billing';

// Match by symbolic CdiDeploymentErrorCode string:
const missingErr = await TestDeployment.create()
  .addClasses(CheckoutService)
  .expectFailure('MISSING_BINDING');
expect(missingErr.code).toBe('MISSING_BINDING');

// Match by numeric CDI_DIAGNOSTIC_CODES constant or array of acceptable codes:
const ambiguousErr = await TestDeployment.create()
  .addClasses(CheckoutService, StripeGateway, PayPalGateway)
  .expectFailure([CDI_DIAGNOSTIC_CODES.AMBIGUOUS_BINDING, 'MISSING_BINDING'] as const);
expect(ambiguousErr.code).toBe('AMBIGUOUS_BINDING');
```

</details>

### 5. Testing Custom Contextual Scopes (`beginScope` & `runScope`)

Test `'request'`, `'session'`, or `'tenant'` scoped beans and scoped externals without booting an HTTP server. Use `beginScope(...)` with `await using` for manual multi-scope isolation, or `runScope(...)` to bind the ambient scope automatically for `{ proxy: true }` normal scopes.

```ts
await using req1 = deployment.beginScope('request', { requestId: 'req-a' });
await using req2 = deployment.beginScope('request', { requestId: 'req-b' });

expect(req1.get(RequestContext).requestId).toBe('req-a');
expect(req2.get(RequestContext).requestId).toBe('req-b');
```

<details>
<summary>Full runnable example (ambient scope execution with runScope)</summary>

```ts
import { TestDeployment } from '@sateen/test-harness';
import { CheckoutRequestHandler, CheckoutService, RequestContext } from '../src/http';

await using deployment = await TestDeployment.create()
  .addClasses(CheckoutRequestHandler, CheckoutService, RequestContext)
  .boot();

const result = await deployment.runScope('request', { correlationId: 'req-99' }, async scope => {
  const handler = scope.get(CheckoutRequestHandler);
  return await handler.handleOrder('ord-99');
});

expect(result.correlationId).toBe('req-99');
```

</details>

### 6. Deterministic `@Startup()` Testing & `.addRoots(...)`

By default `TestDeployment` boots with `startupMode: 'blocking'`, awaiting `'blocking'` `@Startup()` tasks and wiring `onEvent` observers while leaving `'background'`, `'idle'`, and custom `@MapKey` phase tasks quiescent. Call `deployment.runStartupTasks(filter?)` (or `scopedCtx.runStartupTasks(filter?)`) to flush deferred tasks deterministically with zero fake timers, and use `.addRoots(...)` to eagerly instantiate unreferenced root beans.

```ts
await using deployment = await TestDeployment.create()
  .addClasses(AuditLogger, DatabaseMigrationRunner, SearchIndexWarmup)
  .boot(); // runs 'blocking' tasks only

await deployment.runStartupTasks({ phase: 'idle' });
expect(deployment.get(AuditLogger).events).toEqual(['migrated', 'index-warmed']);
```

<details>
<summary>Full runnable example (blocking + deferred @Startup beans with runStartupTasks)</summary>

```ts
import { Lazy, PostConstruct, Singleton, Startup } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { expect } from 'vitest';

@Singleton()
export class AuditLogger {
  public readonly events: string[] = [];
}

@Singleton()
@Startup()
export class DatabaseMigrationRunner {
  public constructor(private readonly audit: AuditLogger) {}

  @PostConstruct()
  public migrate(): void {
    this.audit.events.push('migrated');
  }
}

@Singleton()
@Lazy()
@Startup({ phase: 'idle', delayMs: 100 })
export class SearchIndexWarmup {
  public constructor(private readonly audit: AuditLogger) {}

  @PostConstruct()
  public async hydrate(): Promise<void> {
    this.audit.events.push('index-warmed');
  }
}

await using deployment = await TestDeployment.create()
  .addClasses(AuditLogger, DatabaseMigrationRunner, SearchIndexWarmup)
  .boot();

expect(deployment.get(AuditLogger).events).toEqual(['migrated']);

// Flush 'idle' tasks deterministically without fake timers:
await deployment.runStartupTasks({ phase: 'idle' });
expect(deployment.get(AuditLogger).events).toEqual(['migrated', 'index-warmed']);

// Or skip all startup tasks on boot with .withStartupMode('none'):
await using manual = await TestDeployment.create({ startupMode: 'none' })
  .addRoots(AuditLogger)
  .addClasses(DatabaseMigrationRunner)
  .boot();

expect(manual.get(AuditLogger).events).toEqual([]);
await manual.runStartupTasks({ phase: 'blocking' });
expect(manual.get(AuditLogger).events).toEqual(['migrated']);
```

</details>

### 7. 3-Tier `@Lazy()` Proxies, Generics, Events & Runtime Plugins

`TestDeployment` executes all 3 lazy tiers identically to generated code: transparent `@Lazy()` proxies (Tier 1), consumer-side `Lazy<T>` / `@Inject() @Lazy()` sites (Tier 2 — deferring instantiation and `@PostConstruct()` until first async method call without warming on boot), and universal `AsyncProvider<T>` (Tier 3). `@Alternative()` overrides, `deployment.resolve(...)`, `createCdiTest`, `deployment.recordEvents(...)`, `getAsync` / `getByNameAsync`, and `.expectFailure(96505)` all work out of the box—alongside closed generic lookups (`getByName` / `getAllByName`), `fireEventAsync`, and `registerPlugin`.

```ts
// Transparent @Lazy() and consumer Lazy<T> proxies stay uninstantiated until first method call:
expect(await deployment.get(OrderExportService).downloadPdf('ord-1')).toBe('PDF:ord-1');
const pdfExporter = await deployment.getAsync(PdfExporter);
const userRepo = deployment.getByName<Repository<User>>('Repository<User>');
const validators = deployment.getAllByName<Validator<Order>>('Validator<Order>');
await deployment.fireEventAsync('OrderPlaced', { orderId: 'ord-1' });
```

<details>
<summary>Full runnable example (testing consumer Lazy&lt;T&gt;, event recording on first call, and .expectFailure(96505))</summary>

```ts
import { type EventEmitter, Lazy, PostConstruct, Singleton } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { expect } from 'vitest';

export class PdfRendered {
  public constructor(public readonly orderId: string) {}
}

export interface PdfExporter {
  exportPdf(orderId: string): Promise<string>;
}

@Singleton()
export class HeavyPdfExporter implements PdfExporter {
  public initialized = false;
  public constructor(private readonly events: EventEmitter<PdfRendered>) {}

  @PostConstruct()
  public init(): void {
    this.initialized = true;
  }

  public async exportPdf(orderId: string): Promise<string> {
    await this.events.fireAsync(new PdfRendered(orderId));
    return `PDF:${orderId}`;
  }
}

@Singleton()
export class OrderExportService {
  public constructor(private readonly pdf: Lazy<PdfExporter>) {}
  public downloadPdf(orderId: string): Promise<string> {
    return this.pdf.exportPdf(orderId);
  }
}

await using deployment = await TestDeployment.create()
  .addClasses(OrderExportService, HeavyPdfExporter)
  .boot();
using rendered = deployment.recordEvents(PdfRendered);

// First method call lazily initializes HeavyPdfExporter and fires PdfRendered:
expect(await deployment.get(OrderExportService).downloadPdf('ord-7')).toBe('PDF:ord-7');
expect(rendered.count).toBe(1);

// Assert invalid non-async lazy proxy contracts fail fast with 96505:
const err = await TestDeployment.create()
  .addClasses(InvalidSyncLazyConsumer, SyncCsvExporter)
  .expectFailure(96505);
expect(err.code).toBe('EAGER_DEPENDENCY_ON_LAZY_BEAN');
```

</details>

### 8. Testing SPI Packages, Profiles & Build-Compatible Extensions

Include published `cdi-spi.json` manifests (`.addSpiPackages`), third-party unannotated classes (`.addServiceProviders`), build-compatible `CdiExtension`s (`.addExtensions`), and `@Profile(...)` filters (`.withProfiles`) directly inside any deployment. Call `.validate()` to assert invalid dependency graphs fail fast without instantiating beans.

```ts
expect(() =>
  TestDeployment.create().addClasses(CheckoutService).validate()
).toThrow(CdiDeploymentError);
```

<details>
<summary>Full runnable example (SPI packages, service providers, and CdiExtension validation)</summary>

```ts
import { TestDeployment } from '@sateen/test-harness';
import { InvoiceCalculator } from '../src/invoice-calculator';

await using deployment = await TestDeployment.create()
  .addClasses(InvoiceCalculator)
  .addSpiPackages('@acme/tax-spi')
  .addServiceProviders({
    implementation: 'EuroFormatter',
    from: '@vendor/currency-fmt',
    provides: ['CurrencyFormatter'],
    scope: 'singleton'
  })
  .addExtensions({
    name: 'verify-topology',
    validation(ctx) {
      if (ctx.graph.beans.size < 3) {
        ctx.addDeploymentError('Expected tax and currency providers in slice.');
      }
    }
  })
  .withProfiles('eu')
  .boot();

expect(deployment.get(InvoiceCalculator).total(100, 'DE')).toBe('EUR 119.00');
```

</details>

## Configuration & API Surface

### `TestDeployment.create(options?: TestDeploymentOptions)`

| Option | Type | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `rootDir` | `string` | Nearest `tsconfig.json` / `package.json` root | Security boundary and base directory for source resolution. |
| `callerFile` | `string` | Auto-detected from call stack | Test file path used to seed demand-driven import crawling. |
| `scanDirs` | `readonly string[]` | `['src']` | Additional source directories scanned during fallback or `'eager'` indexing. |
| `tsconfig` | `string` | `'tsconfig.json'` if present | Path to `tsconfig.json` for `paths` aliases and `TypeChecker` fallback. |
| `indexStrategy` | `'demand' \| 'eager'` | `'demand'` | `'demand'` crawls only imports reachable from added classes; `'eager'` scans `scanDirs` upfront. |
| `loader` | `RuntimeBeanLoader` | `NodeRuntimeBeanLoader` | Custom module loader for unpassed or `@Lazy()` beans across ESM/CJS VMs. |
| `discoveryMode` | `DiscoveryMode` | `'all'` | Bean discovery policy (`'all'` lets unannotated test doubles satisfy interfaces without decorators). |
| `defaultUnannotatedScope` | `UnannotatedScope` | `'dependent'` | Default scope for unannotated classes (`.addAlternatives(...)` defaults fakes to `'singleton'`). |
| `typeResolution` | `'syntactic' \| 'hybrid' \| 'typechecker'` | `'hybrid'` | Controls lazy `ts.TypeChecker` fallback for aliases, utility types, and omitted `@Produces()` return types. |
| `startupMode` | `'all' \| 'blocking' \| 'none'` | `'blocking'` | Which `@Startup()` phases run automatically during `.boot()`. |
| `warnUnusedBindings` | `boolean` | `true` | Controls live IDE `[CDI:UNUSED_TEST_DEPLOYMENT_BINDING]` (`96527`) warnings (also disabled via `.allowUnusedBindings()`). |

### `TestDeploymentBuilder` & `TestDeployment` Methods

| Surface | Methods |
| :--- | :--- |
| **Deployment Assembly (`TestDeploymentBuilder`)** | `apply(...slices)`, `addClasses(...items)`, `addRoots(...items)`, `addAlternatives(...classes)`, `addSpiPackages(...specs)`, `addServiceProviders(...descriptors)`, `addExtensions(...extensions)`, `bindExternal(key, value, options?)`, `bindExternals(values)` |
| **Deployment Policies (`TestDeploymentBuilder`)** | `withProfiles(...profiles)`, `withDiscoveryMode(mode)`, `withDefaultUnannotatedScope(scope)`, `withTypeResolution(mode)`, `withStartupMode(mode)`, `allowUnusedBindings()` |
| **Execution (`TestDeploymentBuilder`)** | `validate(): ValidatedBeanGraph`, `boot(): Promise<TestDeployment>`, `expectFailure(expected: ExpectedDeploymentFailure): Promise<CdiDeploymentError>` |
| **Live Deployment (`TestDeployment`)** | `get`, `resolve`, `getAsync`, `getByName`, `getByNameAsync`, `getAllByName`, `registerPlugin`, `getPlugins`, `beginScope`, `runScope`, `fireEvent`, `fireEventAsync`, `recordEvents`, `runStartupTasks`, `dispose`, `Symbol.asyncDispose` |
| **Child Scope (`ScopedTestContext`)** | `get`, `resolve`, `getAsync`, `getByName`, `getByNameAsync`, `registerPlugin`, `getPlugins`, `beginScope`, `runScope`, `runStartupTasks`, `dispose`, `Symbol.asyncDispose` |

### Enrichment, Event Recording & Negative Assertion APIs

| Symbol / Subpath | Signature / Members | Defaults & Behavior |
| :--- | :--- | :--- |
| `createCdiTest` (`@sateen/test-harness/vitest`) | `(deploymentFactory: CdiDeploymentFactory, fixtures?: FixturesType) => CdiTestAPI<FixturesType>` | Boots a fresh `TestDeployment` per Vitest test, injects `{ deployment, ...fixtures }`, disposes in `finally`, and rejects overriding the reserved `'deployment'` key. Requires optional peer dependency `vitest >= 1.0.0`. |
| `deployment.resolve(tokens)` / `scopedCtx.resolve(tokens)` | `<MapType extends TokenMap>(tokens: MapType) => ResolvedTokenMap<MapType>` | Runner-agnostic batch lookup mapping concrete classes, abstract classes, and `CdiContract<T>` tokens to strongly typed instances. |
| `EventRecorder<PayloadType>` (`@sateen/test-harness`) | `events`, `last`, `count`, `clear()`, `waitForNext(options?: EventWaitOptions<PayloadType>)`, `stop()`, `[Symbol.dispose]()` | Captures sync + async events on the deployment scope; `waitForNext` defaults `timeoutMs` to `5000`; auto-stops and clears timers on `deployment.dispose()`. |
| `ExpectedDeploymentFailure` (`@sateen/test-harness`) | `CdiDeploymentErrorCode \| number \| readonly (CdiDeploymentErrorCode \| number)[]` | Passed to `.expectFailure(...)`; disposes and throws if boot succeeds, or throws if an unexpected error or non-matching diagnostic code occurs. |

## Testing

`TestDeployment` runs identically across **Vitest**, **Jest** (CommonJS and ESM), and **`node:test`**, and integrates directly with UI, HTTP, and Web Worker test hosts:

```ts
// Angular TestBed (@sateen/plugin-angular/testing):
TestBed.configureTestingModule({ providers: [provideTestDeployment(deployment)] });

// React Testing Library (@sateen/plugin-react/testing):
const wrapper = createTestDeploymentWrapper(deployment);

// HTTP Fetch / Fastify / Express (@sateen/plugin-http/testing):
await using client = await createFetchTestClient(deployment, async reqScope => Response.json({ ok: true }));
```

- **Angular:** Use `provideTestDeployment(deployment)` with `@sateen/plugin-angular/vite` (Vitest) or `@sateen/plugin-angular/jest` (Jest) for native interface and generic `inject(...)` tests ([Angular Guide](../../plugins/angular/docs/guide.md)).
- **React:** Use `createTestDeploymentWrapper(deployment)` from `@sateen/plugin-react/testing` ([React Guide](../../plugins/react/docs/guide.md)).
- **HTTP (Fetch / Hono / Fastify / Express):** Use `createFetchTestClient`, `createFastifyTestServer`, and `createExpressTestServer` from `@sateen/plugin-http/testing` ([HTTP Guide](../../plugins/http/docs/guide.md#testing)).
- **Web Workers:** Use `createWorkerLoopbackBridge(...)` from `@sateen/plugin-worker/testing` ([Worker Guide](../../plugins/worker/docs/guide.md)).

## Diagnostics & Common Pitfalls

When `@sateen/cdi/ts-plugin` (TS 5/6) or `@sateen/lsp` (TS 7 `tsgo`) is active, your editor validates `TestDeployment.create()...boot()`, `.validate()`, and `.expectFailure(...)` chains live on unsaved test buffers—underlining the exact offending parameter in `.addClasses(...)`, `.addAlternatives(...)`, or `.bindExternal(...)`, suppressing only expected diagnostic code(s) declared in `.expectFailure(...)` (and skipping assertions wrapped in `expect(() => ...).toThrow(...)`), and tracking `deployment.resolve({ ... })` lookups so resolved tokens never trigger false `96527` warnings:

| Code | Name | Cause | Fix & Quick Fix |
| :--- | :--- | :--- | :--- |
| `96501` | `MISSING_BINDING` | A bean in the deployment depends on an interface, class, or required external not added to `TestDeployment`. | Add the collaborator via `.addClasses(...)`, fake it via `.addAlternatives(...)`, or bind the external via `.bindExternal(...)`. |
| `96502` | `AMBIGUOUS_BINDING` | Multiple active beans match the same contract without `@Primary` or `.addAlternatives(...)`. | Pass the test double through `.addAlternatives(...)` or add a `@Qualifier` / `@Primary`. |
| `96504` | `CAPTIVE_DEPENDENCY` | A `@Singleton` injects a shorter-lived scoped bean directly without `Provider<T>` or `{ proxy: true }`. | Inject `Provider<T>` or enable `{ proxy: true }` on `defineScope(...)`. |
| `96505` | `EAGER_DEPENDENCY_ON_LAZY_BEAN` | A consumer injects a non-async `@Lazy()` contract directly or applies `Lazy<T>` / `@Lazy()` to a contract with sync/`void`/property members (message names every offending member). | Switch to `AsyncProvider<T>`, narrow the contract to 100%-async methods, or assert negatively with `.expectFailure(96505)`. |
| `96521` | `GENERIC_TOKEN_ERASED` | An open generic constructor was looked up directly in a host DI bridge after type erasure. | Use a pre-erasure test transform (`@sateen/plugin-angular/vite` or `/jest`) or resolve via `getByName('Repo<User>')`. |
| `96527` | `UNUSED_TEST_DEPLOYMENT_BINDING` | IDE-only dimmed warning (`DiagnosticTag.Unnecessary`; never throws at runtime) for unused `.addClasses`, `.addAlternatives`, or `.bindExternal(s)` entries. | **1-click Quick Fixes:** *Remove unused binding*, *Move to `.addRoots(...)`*, or *Add `implements <Interface>`* (when a fake forgot its `implements` clause). Silence intentionally via `.allowUnusedBindings()` or `warnUnusedBindings: false`. |

## Under the Hood

<details>
<summary>Demand-driven import crawling, dual ESM/CJS loading & in-memory execution</summary>

1. **Demand-Driven Workspace Indexing (`TestWorkspaceIndex` & `ImportGraphCrawler`):** Starting from `callerFile` and the source files declaring classes passed to `.addClasses(...)`, `ImportGraphCrawler` follows only static imports and `tsconfig.json` `paths` aliases—avoiding full-monorepo scans on cold test startup.
2. **Runner-Agnostic Dual Module Loading (`NodeRuntimeBeanLoader`):** When instantiating unpassed transitive dependencies or `@Lazy()` beans, `NodeRuntimeBeanLoader` dynamically delegates to `EsmDynamicImportStrategy` (`import()`) or `CjsRequireImportStrategy` (`require()`), allowing the same test file to run unmodified across Vitest, Jest CJS, Jest ESM, and `node:test`.
3. **Full JSR-365 Execution Parity (`InMemoryGraphExecutor`):** Runs the exact same `BeanGraphBuilder`, `TypeCheckerFallbackResolver`, `AsyncContractInspector`, `prepareSpiAndExtensions`, and `StartupValidationPass` as `sateen generate`, executing real `createLazyBeanProxy` stubs (with `{ memoize: true }` for `@Dependent()` and `requireActiveScope` for normal-scoped targets), `@Decorator` chains, runtime interceptor subclasses, `@Produces` / `@Disposes` lifecycles, scoped child contexts, and reverse-order `@PreDestroy` cleanup in memory.

</details>

## Related Guides

- [Quickstart & Zero-Config Setup](../getting-started/quickstart.md)
- [Lifecycle Hooks, `@Startup()` & Typed Events](../core-cdi/lifecycle-startup-and-events.md)
- [IDE Diagnostics, `tsserver` Plugin & `@sateen/lsp`](../tooling/ide-and-lsp.md)
- [Angular DI Bridge & `TestBed` Integration](../../plugins/angular/docs/guide.md)
- [HTTP Server & Edge Integration](../../plugins/http/docs/guide.md)
- [React Integration Guide](../../plugins/react/docs/guide.md)
- [Web Worker Integration Guide](../../plugins/worker/docs/guide.md)
