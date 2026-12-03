---
title: Method Interceptors & Interface Decorators
group: Core CDI
description: Apply cross-cutting MethodInterceptor (intercept and aroundConstruct) subclasses and domain-aware @Decorator() + Delegate<T> chains with zero Proxy overhead.
---

# Method Interceptors & Interface Decorators

Sateen separates cross-cutting technical concerns (**method & constructor interceptors** via `MethodInterceptor<OptionsType>`) from business-contract wrapping (**interface decorators** via `@Decorator()` + `Delegate<T>`). Intercepted classes compile to static generated subclasses—preserving `instanceof`, `#private` fields, and zero-overhead execution.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../../packages/cdi/README.md) &nbsp;·&nbsp; [Docs Hub](../README.md) &nbsp;·&nbsp; [Plugins Hub](../plugins.md)

---

## Quickstart

Implement `MethodInterceptor<Options>`, create a reusable decorator with `bindInterceptor`, apply it to a bean, and boot/dispose the container with `await using`:

```ts
// src/retry.ts
import {
  bindInterceptor,
  type InvocationContext,
  type MethodInterceptor,
  Singleton
} from '@sateen/cdi';

export type RetryOptions = { readonly attempts: number };

@Singleton()
export class RetryInterceptor implements MethodInterceptor<RetryOptions> {
  public async intercept(ctx: InvocationContext<RetryOptions>): Promise<unknown> {
    let lastError: unknown;
    for (let i = 1; i <= ctx.options.attempts; i++) {
      try {
        return await ctx.proceed();
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  }
}

export const Retried = bindInterceptor(RetryInterceptor, { attempts: 3 });

@Singleton()
export class InventoryClient {
  @Retried({ attempts: 5 })
  public async fetchStock(sku: string): Promise<number> {
    return sku.length * 10;
  }
}
```

```ts
// src/main.ts
import { bootstrapAppContainer } from './.cdi/index.gen';

await using app = await bootstrapAppContainer();
console.log(await app.inventoryClient.fetchStock('SKU-100'));
```

---

## Core Patterns

### 1. Method & Class-Level Interceptors (`@UseInterceptor` & `bindInterceptor`)

Interceptors are full CDI-managed beans—they can inject loggers, metrics, or caches via their own constructors. Apply `@UseInterceptor(MyInterceptor, options)` or a `bindInterceptor(...)` decorator to individual public/protected methods, entire classes, or reusable `defineStereotype({ interceptors: [...] })` presets.

```ts
@Audited({ action: 'billing' }) // Wraps all public business methods
@Singleton()
export class BillingService {
  @Retried({ attempts: 3 })     // Runs inside class-level @Audited
  public chargeInvoice(invoiceId: string): string {
    return `paid:${invoiceId}`;
  }
}
```

Execution order is outermost-to-innermost: stereotype interceptors -> class-level interceptors (declaration order) -> method-level interceptors (declaration order) -> target method body (or explicit `beans.json` `"interceptors": [...]` order when configured). Class-level interceptors skip constructors, `private`/`protected`/`#private` helpers, getters/setters, and CDI lifecycle/producer/observer methods.

### 2. Constructor Interception (`MethodInterceptor.aroundConstruct`)

Modeled after Jakarta Interceptors 1.2 `@AroundConstruct`, any `MethodInterceptor<OptionsType>` bound at the class or stereotype level can implement `aroundConstruct(ctx: ConstructInvocationContext<OptionsType>)` to inspect or mutate constructor `parameters`, share per-construction `contextData`, or wrap the constructed instance before `@Inject()` and `@PostConstruct()` run.

```ts
@Singleton()
export class AllocationAuditInterceptor implements MethodInterceptor<{ readonly tag: string }> {
  public aroundConstruct(ctx: ConstructInvocationContext<{ readonly tag: string }>): unknown {
    ctx.contextData.tag = ctx.options.tag;
    return ctx.proceed();
  }
}
```

<details>
<summary>Full runnable example (combining aroundConstruct + bindInterceptor + class binding)</summary>

```ts
import {
  bindInterceptor,
  type ConstructInvocationContext,
  type MethodInterceptor,
  Singleton
} from '@sateen/cdi';

export type AllocationTag = { readonly tag: string };

@Singleton()
export class AuditLog {
  public readonly constructed: string[] = [];
}

@Singleton()
export class AllocationAuditInterceptor implements MethodInterceptor<AllocationTag> {
  public constructor(private readonly audit: AuditLog) {}

  public aroundConstruct(ctx: ConstructInvocationContext<AllocationTag>): unknown {
    this.audit.constructed.push(`${ctx.options.tag}:${ctx.targetConstructor.name}`);
    return ctx.proceed();
  }
}

export const TrackAllocation = bindInterceptor(AllocationAuditInterceptor, { tag: 'default' });

@TrackAllocation({ tag: 'checkout' })
@Singleton()
export class OrderEngine {}
```

</details>

### 3. Interface Decorators (`@Decorator()` + `Delegate<T>`)

Use `@Decorator()` when wrapping a **specific TypeScript interface** with domain-aware behavior (caching, idempotency, dual-write migration, audit logging). Every `@Decorator()` class implements the target interface and receives the next layer via `Delegate<InterfaceType>`.

```ts
@Decorator()
@Priority(20) // Higher @Priority wraps outermost (20 wraps 10 wraps target bean)
export class CachingPaymentDecorator implements PaymentGateway {
  public constructor(private readonly delegate: Delegate<PaymentGateway>) {}
  public charge(orderId: string, cents: number): string {
    return this.delegate.charge(orderId, cents);
  }
}
```

<details>
<summary>Full runnable example (layered @Priority decorators &amp; scope caching)</summary>

```ts
import { Decorator, type Delegate, Priority, Singleton } from '@sateen/cdi';

export interface PaymentGateway {
  charge(orderId: string, cents: number): string;
}

@Singleton()
export class StripeGateway implements PaymentGateway {
  public charge(orderId: string, cents: number): string {
    return `stripe:${orderId}:${cents}`;
  }
}

@Decorator()
@Priority(10)
export class LoggingPaymentDecorator implements PaymentGateway {
  public constructor(private readonly delegate: Delegate<PaymentGateway>) {}

  public charge(orderId: string, cents: number): string {
    return `[log] ${this.delegate.charge(orderId, cents)}`;
  }
}

@Decorator()
@Priority(20) // Outermost: executes first, delegates to Priority(10), which delegates to StripeGateway
export class AuditPaymentDecorator implements PaymentGateway {
  public constructor(private readonly delegate: Delegate<PaymentGateway>) {}

  public charge(orderId: string, cents: number): string {
    return `[audit] ${this.delegate.charge(orderId, cents)}`;
  }
}
```

When decorating a `'singleton'` or custom-scoped bean, the wrapped chain is cached inside that scope (`app.paymentGateway === app.paymentGateway`), preserving object identity and running `@PreDestroy` hooks at most once. When `beans.json` sets `"decorators": ["AuditPaymentDecorator", "LoggingPaymentDecorator"]`, the array lists decorators outermost-to-innermost.

</details>

### 4. Declarative Pointcuts (`CdiExtension.enhancement` & Angular `@Component`)

Weave interceptors across matching classes without scattering decorators by using `MutableBeanMetadata.addInterceptor` / `addMethodInterceptor` inside a build-compatible `CdiExtension.enhancement` hook (or `plugins.angular.componentPointcuts` for Angular `@Component` methods).

```ts
export const billingAuditExtension: CdiExtension = {
  name: 'billing-audit-pointcut',
  enhancement(ctx) {
    for (const bean of ctx.findBeans(b => b.filePath.includes('/billing/'))) {
      bean.addMethodInterceptor(/^charge/, 'RetryInterceptor', { optionsExpression: '{ attempts: 3 }' });
    }
  }
};
```

---

## Configuration & API Surface

| Symbol | Signature / Members | Purpose |
| :--- | :--- | :--- |
| `MethodInterceptor<OptionsType = void>` | `{ intercept?(ctx: InvocationContext<OptionsType>): unknown; aroundConstruct?(ctx: ConstructInvocationContext<OptionsType>): unknown }` | Behavioral contract for method (`intercept`) and constructor (`aroundConstruct`) interception. |
| `InvocationContext<OptionsType>` | `{ className, methodName, target, args, options, proceed() }` | Context passed to `MethodInterceptor.intercept`. |
| `ConstructInvocationContext<OptionsType>` | `{ targetConstructor, parameters, options, contextData, proceed() }` | Context passed to `MethodInterceptor.aroundConstruct`. |
| `@UseInterceptor(Interceptor, options?)` | Class, method, or interface `@Produces()` decorator | Directly binds a `MethodInterceptor` bean to a class, method, or interface-returning `@Produces()` method. |
| `bindInterceptor(Interceptor, defaultOptions?)` | Factory returning reusable class/method decorator | Creates strongly-typed custom interceptor decorators (`@Retried(...)`). |
| `@Decorator()` | Class decorator | Marks a class as a JSR-365 interface wrapper around `Delegate<T>`. |
| `Delegate<BeanType>` | Erased type alias (`BeanType`) | Identifies the inner delegated contract parameter in a `@Decorator()` constructor. |
| `@Priority(n)` | Class decorator | Controls `@Decorator()` wrapping order (higher wraps outermost) and `@Alternative()` / multi-binding rank. |
| `beans.json` `interceptors` / `decorators` | `readonly string[]` | Optional explicit enablement and outermost-to-innermost ordering lists. |

---

## Testing

Include real interceptors and `@Decorator()` classes in `TestDeployment.create().addClasses(...)` so tests verify real AOP chains without mocks:

```ts
import { TestDeployment } from '@sateen/test-harness';
import { expect, it } from 'vitest';
import { InventoryClient, RetryInterceptor } from './retry';

it('executes real MethodInterceptor chains in-container', async () => {
  await using app = await TestDeployment.create()
    .addClasses(InventoryClient, RetryInterceptor)
    .boot();

  expect(await app.get(InventoryClient).fetchStock('SKU-100')).toBe(70);
});
```

---

## Diagnostics & Common Pitfalls

| Code | Error Constant | Cause & Fix |
| :--- | :--- | :--- |
| `96507` | `INVALID_INTERCEPTOR_TARGET` | Applying a method interceptor to a `private` / `#private` method, `static` method, arrow-function class field, or a `@Produces()` member that does not return an interface. Use a `public` or `protected` prototype method. |
| `96508` | `INVALID_DECORATOR` | `@Decorator()` class declares zero or multiple `Delegate<T>` parameters, or `T` is not an interface implemented by the decorator. Inject exactly one `Delegate<TargetInterface>` matching `implements TargetInterface`. |
| `96501` | `MISSING_BINDING` | Interceptor class referenced by `@UseInterceptor` / `bindInterceptor` cannot be resolved. Export the interceptor class and include it in scanned paths (or `TestDeployment.create().addClasses(...)`). |

---

## Under the Hood

<details>
<summary>How zero-proxy $Intercepted subclasses and aroundConstruct chains are emitted</summary>

1. **Static Subclass Emission:** For every bean with method interceptors, `InterceptorCodeEmitter` generates a small `class InventoryClient$Intercepted extends InventoryClient` overriding only the intercepted methods. Because no `Proxy` wraps the instance, `bean instanceof InventoryClient` stays `true` and native `#private` fields work seamlessly.
2. **Constructor Interception:** When class-level or stereotype interceptors declare `aroundConstruct`, the generated resolver delegates instantiation through `invokeAroundConstruct(TargetClass, ctorArgs, steps)` before running `@Inject()` properties and `@PostConstruct()` hooks.
3. **Produced Interface Proxies:** When a `@Produces()` method returns an interface and carries a method interceptor, generated code wraps the returned object with `createInterceptedInterfaceProxy(...)` on demand.

</details>

---

## Related Guides

- [Producers & Disposers](./producers-and-disposers.md)
- [Generics, Stereotypes, Specialization, `@Typed` & `@Vetoed`](./generics-and-bean-types.md)
- [ServiceLoader, Cross-Package SPI & Build-Compatible Extensions](../architecture/spi-and-extensions.md)
- [Angular DI Bridge & Component Pointcuts](../../plugins/angular/docs/guide.md)
