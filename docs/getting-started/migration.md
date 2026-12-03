---
title: Migrating to Sateen
group: Getting Started
description: Incrementally migrate TypeScript apps from InversifyJS, TSyringe, NestJS, or Angular InjectionToken to @sateen/cdi without a big-bang rewrite.
---

# Migrating to Sateen

Move an existing TypeScript codebase from InversifyJS, TSyringe, NestJS, or Angular `InjectionToken` to Sateen one slice at a time—with zero `reflect-metadata`, zero string or symbol tokens for interfaces, and green tests after every step. You never need a big-bang rewrite: bridge your existing container or SDKs at the perimeter via `CdiExternals`, migrate feature modules incrementally, and delete legacy wiring once each seam is covered by `TestDeployment`.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../../packages/cdi/README.md) &nbsp;·&nbsp; [Docs Hub](../README.md) &nbsp;·&nbsp; [Comparison](../../COMPARISON.md)

---

## Quickstart

Start with a **strangler-fig** boundary: expose your existing legacy services (an old Inversify container, NestJS client, or raw database pool) to Sateen via `CdiExternals`, write new or refactored beans against plain TypeScript interfaces, and boot Sateen alongside your existing app.

### 1. Install Sateen alongside your existing DI library

```bash
pnpm add @sateen/cdi
pnpm add -D @sateen/test-harness
```

### 2. Bridge legacy services with `CdiExternals` and add your first Sateen bean

```ts
// src/billing/checkout.ts
import { ApplicationScoped, type CdiExternals, PreDestroy } from '@sateen/cdi';

export interface LegacyOrderRepository {
  save(orderId: string, amountCents: number): Promise<void>;
}

export interface PaymentGateway {
  charge(amountCents: number): Promise<string>;
}

// Pass already-constructed legacy services into Sateen at boot time
export interface LegacyBridgeExternals extends CdiExternals {
  readonly orderRepo: LegacyOrderRepository;
}

@ApplicationScoped()
export class StripePaymentGateway implements PaymentGateway {
  public async charge(amountCents: number): Promise<string> {
    return `stripe_tx_${amountCents}`;
  }

  @PreDestroy()
  public disconnect(): void {
    // Runs automatically when the container disposes
  }
}

@ApplicationScoped()
export class CheckoutService {
  public constructor(
    private readonly gateway: PaymentGateway,
    private readonly orderRepo: LegacyOrderRepository
  ) {}

  public async checkout(orderId: string, amountCents: number): Promise<string> {
    const txId = await this.gateway.charge(amountCents);
    await this.orderRepo.save(orderId, amountCents);
    return txId;
  }
}
```

### 3. Generate, boot & dispose

Run `npx sateen generate` to emit `src/.cdi/index.gen.ts`, then pass your existing legacy instances into `bootstrapAppContainer(...)`:

```ts
// src/main.ts
import { bootstrapAppContainer } from './.cdi/index.gen';

// Obtain your existing repository from Inversify, TSyringe, NestJS, or manual setup
const legacyOrderRepo = {
  async save(orderId: string, amountCents: number): Promise<void> {
    console.log(`saved ${orderId}: ${amountCents}`);
  }
};

await using app = await bootstrapAppContainer({ orderRepo: legacyOrderRepo });
const txId = await app.checkoutService.checkout('ord-101', 4900);
console.log(txId);
// Exiting the block awaits app.dispose() and runs @PreDestroy hooks in reverse order.
```

Once `LegacyOrderRepository` is ready to move into Sateen, implement it as an `@ApplicationScoped()` class and remove the property from `LegacyBridgeExternals`—none of its consumers change.

---

## Core Patterns

### 1. Migrating from InversifyJS or TSyringe

InversifyJS and TSyringe rely on `reflect-metadata`, `"emitDecoratorMetadata": true`, and manual `Symbol` or string tokens (`@inject(TYPES.PaymentGateway)`). Replace `@injectable()` / `@singleton()` with `@ApplicationScoped()` (or `@Singleton()`), delete `@inject(...)` parameter tokens, and inject plain TypeScript interfaces directly.

```ts
// Before (InversifyJS / TSyringe): @injectable() + @inject(TYPES.PaymentGateway)
// After (Sateen): plain TypeScript interface, zero tokens, zero reflect-metadata
@ApplicationScoped()
export class OrderService {
  public constructor(
    private readonly gateway: PaymentGateway,
    private readonly mailer: EmailSender
  ) {}
}
```

<details>
<summary>Full runnable example (replacing Symbol tokens &amp; optional zero-codegen CdiBuilder bridge)</summary>

**Before (InversifyJS / TSyringe):**

```ts
// Legacy token registry + metadata decorators
import 'reflect-metadata';
import { Container, inject, injectable } from 'inversify';

const TYPES = {
  PaymentGateway: Symbol.for('PaymentGateway'),
  EmailSender: Symbol.for('EmailSender')
};

@injectable()
class OrderService {
  public constructor(
    @inject(TYPES.PaymentGateway) private readonly gateway: PaymentGateway,
    @inject(TYPES.EmailSender) private readonly mailer: EmailSender
  ) {}
}

const container = new Container();
container.bind<PaymentGateway>(TYPES.PaymentGateway).to(StripePaymentGateway).inSingletonScope();
container.bind<EmailSender>(TYPES.EmailSender).to(SmtpEmailSender).inSingletonScope();
container.bind(OrderService).toSelf().inSingletonScope();
```

**After (AOT Sateen — zero tokens, compile-time verified):**

```ts
import { ApplicationScoped } from '@sateen/cdi';

export interface PaymentGateway {
  charge(amountCents: number): Promise<string>;
}

export interface EmailSender {
  send(recipient: string, subject: string): Promise<void>;
}

@ApplicationScoped()
export class StripePaymentGateway implements PaymentGateway {
  public async charge(amountCents: number): Promise<string> {
    return `stripe_${amountCents}`;
  }
}

@ApplicationScoped()
export class SmtpEmailSender implements EmailSender {
  public async send(recipient: string, subject: string): Promise<void> {
    void recipient;
    void subject;
  }
}

@ApplicationScoped()
export class OrderService {
  public constructor(
    private readonly gateway: PaymentGateway,
    private readonly mailer: EmailSender
  ) {}
}
```

**Want to drop `reflect-metadata` before adding a codegen step?** Swap `Symbol.for(...)` tokens for `defineContract<T>` and wire with zero-codegen `CdiBuilder` (`@sateen/cdi/builder`). Your beans stay identical when you switch to `sateen generate` later:

```ts
import { ApplicationScoped, defineContract, inject } from '@sateen/cdi';
import { CdiBuilder } from '@sateen/cdi/builder';

export interface CacheClient {
  get(key: string): string | undefined;
}
export const CacheClient = defineContract<CacheClient>('CacheClient');

@ApplicationScoped()
export class MemoryCacheClient implements CacheClient {
  public get(key: string): string | undefined {
    return key;
  }
}

@ApplicationScoped()
export class CatalogService {
  private readonly cache = inject(CacheClient);

  public lookup(sku: string): string | undefined {
    return this.cache.get(sku);
  }
}

await using app = await CdiBuilder.create()
  .bind(CacheClient, MemoryCacheClient)
  .bindClass(CatalogService)
  .boot();

console.log(app.get(CatalogService).lookup('sku-1'));
```

Once all modules in a package are migrated, remove `import 'reflect-metadata'`, `"experimentalDecorators"`, and `"emitDecoratorMetadata"` from `tsconfig.json`.

</details>

### 2. Migrating from NestJS

NestJS bundles HTTP routing with runtime DI (`@Module`, `@Injectable()`, `@Inject(TOKEN)`), and its `Scope.REQUEST` bubbles upward into every singleton consumer. Extract your domain services into pure TypeScript Sateen beans (`@ApplicationScoped()`, `@RequestScoped()`), keep Express/Fastify/Hono routing at the edge with `@sateen/plugin-http`, and avoid upward request-scope bubbling via compile-time `CAPTIVE_DEPENDENCY` (`96504`) checks.

```ts
// Pure domain bean — zero @nestjs/common imports, zero module provider arrays
@RequestScoped()
export class InvoiceController {
  public constructor(
    private readonly orders: OrderRepository,
    private readonly requestId: Named<string, 'requestId'>
  ) {}
}
```

<details>
<summary>Full runnable example (replacing NestJS @Module + Scope.REQUEST with @sateen/plugin-http)</summary>

```ts
// src/invoice-handler.ts
import {
  ApplicationScoped,
  type CdiExternals,
  type CdiScopeExternals,
  Disposes,
  type Named,
  Produces,
  RequestScoped
} from '@sateen/cdi';
import {
  createExpressScopeMiddleware,
  registerGracefulShutdown,
  requireRequestScope
} from '@sateen/plugin-http';
import express from 'express';
import { bootstrapAppContainer, resolveInvoiceHandler } from './.cdi/index.gen';

export interface AppConfigExternals extends CdiExternals {
  readonly dbUrl: Named<string, 'dbUrl'>;
}

export interface HttpRequestInputs extends CdiScopeExternals<'request'> {
  readonly requestId: Named<string, 'requestId'>;
}

export interface OrderRepository {
  findTotal(orderId: string): number;
}

// Wrap a third-party client once with @Produces + @Disposes instead of NestJS useFactory
@ApplicationScoped()
export class RepositoryProducer {
  @Produces()
  @ApplicationScoped()
  public createOrderRepository(dbUrl: Named<string, 'dbUrl'>): OrderRepository {
    void dbUrl;
    return { findTotal: () => 4900 };
  }

  @Disposes()
  public closeOrderRepository(repo: OrderRepository): void {
    void repo;
  }
}

@RequestScoped()
export class InvoiceHandler {
  public constructor(
    private readonly orders: OrderRepository,
    private readonly requestId: Named<string, 'requestId'>
  ) {}

  public summary(orderId: string) {
    return { requestId: this.requestId, totalCents: this.orders.findTotal(orderId) };
  }
}

// Composition root: mount Sateen request scopes onto Express (or Fastify / Hono)
const container = await bootstrapAppContainer({ dbUrl: 'postgres://localhost/shop' });
registerGracefulShutdown(container);

const app = express();
app.use(
  createExpressScopeMiddleware(container, {
    extractExternals: req => ({ requestId: req.header('x-request-id') ?? 'local' })
  })
);

app.get('/invoices/:id', (req, res) => {
  const reqScope = requireRequestScope(req);
  res.json(resolveInvoiceHandler(reqScope).summary(req.params.id));
});
```

Unannotated third-party classes can also be wired declaratively in `cdi.services.json` without writing a producer class (see [ServiceLoader, Cross-Package SPI & Extensions](../architecture/spi-and-extensions.md)).

</details>

### 3. Migrating from Angular `InjectionToken` and `@Injectable()`

With `@sateen/plugin-angular`, Angular and Sateen cooperate via **two-way DI**: Angular components inject pure Sateen interfaces and generics (`inject(PaymentGateway)`, `inject(Repository<Order>)`), while Sateen beans consume existing Angular services (`HttpClient`, `Router`, legacy `@Injectable()` classes) declared on `CdiExternals`. Generated `provideAppCdi()` auto-wires Angular externals using Angular's `inject(...)` so you can move business logic out of `@angular/core` incrementally.

```ts
// Expose existing Angular services to Sateen beans with zero manual wiring
export interface AngularExternals extends CdiExternals {
  readonly http: HttpClient;
  readonly router: Router;
}

// Angular component injects pure TypeScript interface (no InjectionToken needed)
export class CheckoutComponent {
  private readonly gateway = inject(PaymentGateway);
}
```

<details>
<summary>Full runnable example (two-way Angular DI + provideAppCdi + lazy Signal loading)</summary>

```ts
// src/domain/checkout.ts — 100% framework-free domain code
import type { HttpClient } from '@angular/common/http';
import type { Router } from '@angular/router';
import { ApplicationScoped, type CdiExternals, Lazy } from '@sateen/cdi';

export interface AngularHostExternals extends CdiExternals {
  readonly http: HttpClient;
  readonly router: Router;
}

export interface PaymentGateway {
  charge(amountCents: number): string;
}

@ApplicationScoped()
export class HttpPaymentGateway implements PaymentGateway {
  public constructor(private readonly http: HttpClient) {}

  public charge(amountCents: number): string {
    void this.http;
    return `charged:${amountCents}`;
  }
}

@Lazy()
@ApplicationScoped()
export class PdfExporter {
  public exportReceipt(txId: string): string {
    return `pdf:${txId}`;
  }
}
```

```ts
// src/app/app.config.ts — generated provideAppCdi() auto-wires HttpClient and Router
import type { ApplicationConfig } from '@angular/core';
import { provideAppCdi } from '../.cdi/angular.ng.gen';

export const appConfig: ApplicationConfig = {
  providers: [provideAppCdi()]
};
```

```ts
// src/app/checkout.component.ts — replaces InjectionToken<PaymentGateway>
import { Component, inject } from '@angular/core';
import { injectLazySignal } from '@sateen/plugin-angular';
import { PaymentGateway, PdfExporter } from '../domain/checkout';

@Component({
  standalone: true,
  selector: 'app-checkout',
  template: `<button (click)="pay()">Pay</button>`
})
export class CheckoutComponent {
  private readonly gateway = inject(PaymentGateway);
  protected readonly pdf = injectLazySignal(PdfExporter);

  public pay(): string {
    return this.gateway.charge(2500);
  }
}
```

See the [Angular Integration Guide](../../plugins/angular/docs/guide.md) for `@RouteScoped()`, `@ComponentScoped()`, Angular CLI/Nx builders, and Jest/Vitest transforms.

</details>

### 4. Phased Cut-Points with `beans.json` & AI Agent Tooling

Use `beans.json` to control bean discovery scope (`"discoveryMode": "annotated"` while legacy unannotated classes still coexist, or `"exclude"` globs for directories not yet migrated). For larger repositories, install Sateen's canonical migration skill and MCP graph analyzer so you—or your coding agent—map cut-points and simulate `@Lazy()` splits before editing code.

```json
// beans.json — restrict discovery while migrating directory by directory
{
  "$schema": "@sateen/cdi/beans.schema.json",
  "discoveryMode": "annotated",
  "exclude": ["src/legacy/**"]
}
```

<details>
<summary>Full runnable example (installing sateen-phased-refactoring skill &amp; @sateen/mcp graph analysis)</summary>

```bash
# Install canonical SOLID rules, TestDeployment TDD skill, and sateen-phased-refactoring skill
pnpm add -D @sateen/agent-kit @sateen/mcp
npx sateen-agents init

# Check installed rules/skills in CI
npx sateen-agents check
```

With `@sateen/mcp` installed, `npx sateen generate` automatically writes `node_modules/.cache/sateen/cdi-meta.json`. The bundled [`sateen-phased-refactoring`](../../packages/agent-kit/skills/sateen-phased-refactoring/SKILL.md) skill walks through:
1. Analyzing macro cut-points and high-fan-out classes (`cdi_analyze_cut_points`, `cdi_audit_solid_and_health`).
2. Wrapping legacy boundaries via `CdiExternals`, `cdi.services.json`, or `@Produces()` / `@Disposes()`.
3. Simulating `@Lazy()` and `@ContainerRoot()` bundle slices (`cdi_simulate_refactoring`) before moving code.
4. Locking each seam with `TestDeployment` behavioral tests before removing old DI wiring.

</details>

---

## Configuration & API Surface

### Concept Translation Matrix

| Legacy Pattern | InversifyJS / TSyringe | NestJS | Angular DI | Sateen (`@sateen/cdi`) |
| :--- | :--- | :--- | :--- | :--- |
| **Singleton service** | `@injectable()` + `.inSingletonScope()` / `@singleton()` | `@Injectable()` (default) | `@Injectable({ providedIn: 'root' })` | `@ApplicationScoped()` or `@Singleton()` |
| **Transient / per-injection** | `.inTransientScope()` / default | `@Injectable({ scope: Scope.TRANSIENT })` | Component `providers: [...]` | `@Dependent()` (or unannotated class in `'smart'` mode) |
| **Interface token** | `Symbol.for('...')` + `@inject(ID)` | String/symbol token + `@Inject(ID)` | `new InjectionToken<T>('...')` | Plain `interface` (AOT) or `defineContract<T>('...')` (`CdiBuilder`) |
| **Request / route scope** | Child `Container` | `Scope.REQUEST` (bubbles upward) | Route `providers` / `DestroyRef` | `@RequestScoped()`, `@RouteScoped()`, `@ComponentScoped()`, `defineScope(...)` |
| **Factory + cleanup** | `toDynamicValue` + `onDeactivation` | `{ provide, useFactory }` + `OnModuleDestroy` | `{ provide, useFactory }` + `DestroyRef` | `@Produces()` + `@Disposes()` or `@PreDestroy()` |
| **Legacy / external instance** | `bind(ID).toConstantValue(val)` | `{ provide, useValue }` | `{ provide, useValue }` | `extends CdiExternals` / `CdiScopeExternals<Scope>` |
| **Test overrides** | `container.rebind(ID)` / mocks | `Test.createTestingModule().overrideProvider()` | `TestBed.configureTestingModule({ providers })` | `TestDeployment.create().addAlternatives(Fake)` / `provideTestDeployment(...)` |

### Key Migration Building Blocks

| API / File | Package / Location | Purpose |
| :--- | :--- | :--- |
| `CdiExternals` / `CdiScopeExternals<Scope>` | `@sateen/cdi` | Typed boundary passing existing legacy services, env config, or framework handles into Sateen. |
| `defineContract<T>` + `inject(Contract)` | `@sateen/cdi` | Dual-mode contract token that works identically in zero-codegen `CdiBuilder` and AOT `sateen generate`. |
| `CdiBuilder` | `@sateen/cdi/builder` | `<2 KB` zero-codegen fluent container for gradual adoption without a build step. |
| `beans.json` | Project root | Controls `discoveryMode` (`'annotated'` / `'smart'`), `exclude` globs, `profiles`, and `alternatives`. |
| `cdi.services.json` | Project root | Declaratively binds unannotated third-party or legacy classes without modifying their source. |
| `provideAppCdi()` | `./.cdi/angular.ng.gen` | Bridges Sateen into Angular `ApplicationConfig`, auto-wiring Angular `CdiExternals`. |
| `TestDeployment` | `@sateen/test-harness` | Runner-agnostic in-container test harness replacing mocks and framework test modules. |
| `npx sateen-agents init` | `@sateen/agent-kit` | Installs rules and the `sateen-phased-refactoring` skill for phased migration workflows. |

---

## Testing

Lock every migrated seam with a real `TestDeployment` micro-deployment before deleting legacy DI bindings—replace ad-hoc mocks with plain stateful fakes via `.addAlternatives(...)`:

```ts
import { TestDeployment } from '@sateen/test-harness';
import { expect, it } from 'vitest';
import { CheckoutService, type PaymentGateway } from '../src/billing/checkout';

class FakePaymentGateway implements PaymentGateway {
  public readonly charges: number[] = [];
  public async charge(amountCents: number): Promise<string> {
    this.charges.push(amountCents);
    return `fake_tx_${amountCents}`;
  }
}

it('charges the gateway and persists via the legacy repository bridge', async () => {
  const saved: string[] = [];
  await using app = await TestDeployment.create()
    .addClasses(CheckoutService)
    .addAlternatives(FakePaymentGateway)
    .bindExternal('orderRepo', {
      save: async (id: string, cents: number) => { saved.push(`${id}:${cents}`); }
    })
    .boot();

  expect(await app.get(CheckoutService).checkout('ord-7', 1900)).toBe('fake_tx_1900');
  expect(saved).toEqual(['ord-7:1900']);
});
```

<details>
<summary>Full runnable example (migrating Angular TestBed tests with provideTestDeployment)</summary>

```ts
import { TestBed } from '@angular/core/testing';
import { provideTestDeployment } from '@sateen/plugin-angular/testing';
import { TestDeployment } from '@sateen/test-harness';
import { expect, it } from 'vitest';
import { CheckoutComponent } from '../src/app/checkout.component';
import { type PaymentGateway, PdfExporter } from '../src/domain/checkout';

class FakePaymentGateway implements PaymentGateway {
  public charge(amountCents: number): string {
    return `fake:${amountCents}`;
  }
}

it('wires CheckoutComponent against a TestDeployment in TestBed', async () => {
  await using deployment = await TestDeployment.create()
    .addClasses(PdfExporter)
    .addAlternatives(FakePaymentGateway)
    .boot();

  TestBed.configureTestingModule({
    imports: [CheckoutComponent],
    providers: [provideTestDeployment(deployment)]
  });

  const fixture = TestBed.createComponent(CheckoutComponent);
  expect(fixture.componentInstance.pay()).toBe('fake:2500');
});
```

</details>

---

## Diagnostics & Common Pitfalls

Sateen surfaces migration mistakes immediately at build time and as live red squiggles in your IDE (`@sateen/cdi/ts-plugin` or `@sateen/lsp`):

| Code | Error Constant | Common Migration Cause & Fix |
| :--- | :--- | :--- |
| `96501` | `MISSING_BINDING` | A migrated bean injects a legacy service not yet registered. Declare it on `extends CdiExternals`, add a `cdi.services.json` entry, or mark the parameter optional (`?`). |
| `96502` | `AMBIGUOUS_BINDING` | Both a legacy adapter and a new implementation implement the same interface. Mark the default `@Primary()`, gate the new one with `@Alternative()` + `@Priority(n)` / `@Profile(...)`, or `@Vetoed()` the retired class. |
| `96503` | `CIRCULAR_DEPENDENCY` | Legacy code relied on NestJS `forwardRef()` or TSyringe `delay()`. Break the cycle cleanly with `Provider<T>` (`() => T`). |
| `96504` | `CAPTIVE_DEPENDENCY` | A `@Singleton()` / `@ApplicationScoped()` bean injects a `@RequestScoped()` or `@RouteScoped()` dependency directly. Inject `Provider<T>` or declare `{ proxy: true }` on the narrower scope. |
| `96523` | `LAZY_SYNC_INJECTION` | An Angular component calls `inject(HeavyBean)` on a `@Lazy()` bean. Apply the 1-click IDE Quick Fix to switch to `injectLazy(...)` or `injectLazySignal(...)`. |
| `96524` | `ANGULAR_CTOR_INTERFACE` | An Angular `@Component` injects a pure interface via its constructor instead of field `inject(...)`. Apply the 1-click IDE Quick Fix to convert to `private readonly field = inject(...)`. |
| `96527` | `UNUSED_TEST_DEPLOYMENT_BINDING` | A test double in `TestDeployment` is missing `implements MyInterface` or isn't reachable from the test root. Apply the 1-click IDE Quick Fix to add `implements` or remove the unused class. |

---

## Under the Hood

<details>
<summary>How Sateen coexists with legacy decorators and eliminates reflect-metadata</summary>

1. **Foreign Decorators Are Ignored Safely:** Sateen's syntax parser (`TsAstSourceParser`) recognizes its own JSR-365 decorators and skips unrelated decorators (`@Injectable()`, `@injectable()`, `@Component()`). During a phased migration, a service can temporarily carry both a legacy decorator and `@ApplicationScoped()` while callers move over.
2. **Legacy Constructor Ergonomics Supported Out of the Box:** Constructor default parameter values, overloaded constructors, and `private readonly` parameter properties work with zero reflection metadata—eliminating `"emitDecoratorMetadata": true` and `reflect-metadata` completely once legacy DI imports are removed.
3. **Zero-Cost Strangler Boundaries:** `CdiExternals` and `CdiScopeExternals<Scope>` are erased TypeScript interfaces at runtime; generated `bootstrapAppContainer(externals)` and `beginScope(name, externals)` functions pass your legacy instances directly into the strongly-typed scope object with zero wrapper allocations.

</details>

---

## Related Guides

- [Getting Started & Zero-Config Setup](./quickstart.md)
- [Zero-Codegen `CdiBuilder` & Dual-Mode `inject()`](./zero-codegen-builder.md)
- [Scopes, Externals, Assisted Injection & `beans.json`](../core-cdi/scopes-and-externals.md)
- [Angular Integration Guide](../../plugins/angular/docs/guide.md)
- [HTTP Server & Edge Integration Guide](../../plugins/http/docs/guide.md)
- [In-Container Testing with `TestDeployment`](../testing/test-deployment.md)
- [Framework Comparison & Architectural Trade-Offs](../../COMPARISON.md)
- [AI Agents, MCP Server & Agent Kit](../tooling/ai-and-mcp.md)
