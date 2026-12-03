---
title: Producers & Disposers (@Produces & @Disposes)
group: Core CDI
description: Expose third-party clients, configuration values, and async resources as CDI beans with @Produces() and clean them up deterministically with @Disposes().
---

# Producers & Disposers (`@Produces()` & `@Disposes()`)

Third-party SDK clients, connection pools, configuration primitives, and asynchronously opened resources are not classes you own and annotate directly. `@Produces()` exposes methods, getters, or fields as first-class CDI beans, and `@Disposes()` tears them down in reverse dependency order when the owning scope disposes (JSR-365 §3.2–§3.4).

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../../packages/cdi/README.md) &nbsp;·&nbsp; [Docs Hub](../README.md) &nbsp;·&nbsp; [Plugins Hub](../plugins.md)

---

## Quickstart

Expose a third-party `CacheClient` with `@Produces()`, pair it with `@Disposes()` on the same host class, and boot/dispose the container with `await using`:

```ts
// src/cache-module.ts
import { Disposes, Named, Produces, Singleton } from '@sateen/cdi';

export interface CacheClient {
  get(key: string): string | undefined;
  close(): Promise<void>;
}

@Singleton()
export class CacheProducer {
  @Produces()
  @Named('cacheTimeoutMs')
  public readonly cacheTimeoutMs: number = 5_000;

  @Produces()
  @Singleton()
  public openCache(timeoutMs: Named<number, 'cacheTimeoutMs'>): CacheClient {
    return {
      get: key => `cached(${timeoutMs}):${key}`,
      close: async () => {}
    };
  }

  @Disposes()
  public async closeCache(client: CacheClient): Promise<void> {
    await client.close();
  }
}
```

```ts
// src/main.ts
import { bootstrapAppContainer } from './.cdi/index.gen';

await using app = await bootstrapAppContainer();
console.log(app.cacheClient.get('orders:42'));
// Leaving the block invokes CacheProducer.closeCache(client) automatically.
```

---

## Core Patterns

### 1. Producer Methods, Getters & Fields

Annotate any method, getter, or field on a managed bean with `@Produces()` (or `/** @produces */` under `--erasableSyntaxOnly`). Un-scoped producers default to `'dependent'` scope per JSR-365 §3.2.2; stack `@Singleton()`, `@RequestScoped()`, `@Named`, `@Qualifier`, `@Primary`, `@Alternative`, `@Priority`, `@MapKey`, `@Profile`, `@Typed`, `@Lazy`, or `@Startup` directly on the member.

```ts
@Singleton()
export class BillingModule {
  @Produces() @Named('currency')
  public readonly defaultCurrency: string = 'USD';

  @Produces() @Singleton()
  public createGateway(currency: Named<string, 'currency'>): PaymentGateway {
    return buildStripeGateway({ currency });
  }
}
```

### 2. Paired `@Disposes()` Teardown with Extra DI Parameters

Decorate a method on the **same host class** with `@Disposes()` to clean up produced resources when the owning `ContainerScope` disposes (or when `Instance.destroy(bean)` is called for `@Dependent` instances). The first parameter matches the produced type and qualifier; any additional parameters are DI-injected from the active scope.

```ts
@Disposes()
public async closePrimaryPool(
  pool: Named<DbPool, 'primary'>,
  audit: AuditLogger
): Promise<void> {
  audit.record('closing primary pool');
  await pool.close();
}
```

<details>
<summary>Full runnable example (qualified producer + disposer with extra DI dependency)</summary>

```ts
import { Disposes, Named, Produces, Singleton } from '@sateen/cdi';

export interface DbPool {
  query(sql: string): readonly string[];
  close(): Promise<void>;
}

@Singleton()
export class AuditLogger {
  public readonly entries: string[] = [];
  public record(message: string): void {
    this.entries.push(message);
  }
}

@Singleton()
export class DatabaseModule {
  @Produces()
  @Singleton()
  @Named('primary')
  public openPrimaryPool(): DbPool {
    return {
      query: sql => [`result:${sql}`],
      close: async () => {}
    };
  }

  @Disposes()
  public async closePrimaryPool(
    pool: Named<DbPool, 'primary'>,
    audit: AuditLogger
  ): Promise<void> {
    audit.record('closing primary pool');
    await pool.close();
  }
}
```

</details>

### 3. Asynchronous Producers (`async @Produces()`)

When a `@Produces()` method is `async` and returns `Promise<BeanType>`, Sateen unwraps `BeanType` as the exposed bean type and marks the binding lazy/async-only. Consumers inject `AsyncProvider<BeanType>` (`() => Promise<BeanType>`), keeping asynchronous setup out of synchronous constructors.

```ts
@Singleton()
export class CryptoKeyProducer {
  @Produces() @Singleton()
  public async loadSigningKey(): Promise<CryptoKey> {
    return crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  }
}

// Consumer: private readonly signingKey = inject<AsyncProvider<CryptoKey>>();
// Usage:    const key = await this.signingKey();
```

### 4. Caller-Aware `@Dependent` Producers (`InjectionPoint`)

Because un-scoped `@Produces()` methods default to `'dependent'` scope, they can inject `InjectionPoint` to tailor the produced object (such as a category-tagged logger) to the exact consuming class and member name with zero runtime stack walking.

```ts
@Singleton()
export class LoggerProducer {
  @Produces()
  public createLogger(point: InjectionPoint): AuditLogger {
    return new TaggedAuditLogger(`${point.beanClassName}.${point.memberName}`);
  }
}
```

---

## Configuration & API Surface

| Symbol | Target | Default / Notes |
| :--- | :--- | :--- |
| `@Produces()` | Method, getter, or field (`/** @produces */`) | Defaults to `'dependent'` scope; supports all bean decorators (`@Singleton`, `@Named`, `@Qualifier`, `@Primary`, `@Alternative`, `@Priority`, `@MapKey`, `@Profile`, `@Typed`, `@Lazy`, `@Startup`). |
| `@Disposes()` | Method on the same host class | First parameter matches produced type + qualifier; extra parameters are DI-injected at disposal time. |
| `@UseInterceptor` on `@Produces()` | Public/protected `@Produces()` method returning an `interface` | Wraps the produced interface via `createInterceptedInterfaceProxy`; rejected with `INVALID_INTERCEPTOR_TARGET` (`96507`) on non-interface or field/getter producers. |
| `typeResolution` (`CdiConfig`) | `'hybrid'` (default) \| `'syntactic'` \| `'typechecker'` | `'hybrid'` resolves omitted `@Produces()` return types via `ts.TypeChecker`; `'syntactic'` requires explicit annotations. |

---

## Testing

Verify `@Produces()` creation and `@Disposes()` cleanup in-container with `TestDeployment`:

```ts
import { TestDeployment } from '@sateen/test-harness';
import { expect, it } from 'vitest';
import { AuditLogger, DatabaseModule } from './database-module';

it('runs @Disposes with injected collaborators on scope disposal', async () => {
  const app = await TestDeployment.create()
    .addClasses(DatabaseModule, AuditLogger)
    .boot();

  const pool = app.getByName('DbPool', 'primary');
  expect(pool).toBeDefined();

  const audit = app.get(AuditLogger);
  await app.dispose();
  expect(audit.entries).toContain('closing primary pool');
});
```

---

## Diagnostics & Common Pitfalls

| Code | Error Constant | Cause & Fix |
| :--- | :--- | :--- |
| `96509` | `INVALID_PRODUCER` | `@Produces()` returns `void` / `Promise<void>`, lacks a resolvable type, or combines `@Produces()` with `@Inject`, `@Disposes`, `@Observes`, `@ObservesAsync`, `@PostConstruct`, or `@PreDestroy`. Return a concrete/interface type and separate lifecycle methods. |
| `96510` | `INVALID_DISPOSER` | `@Disposes()` has zero parameters, is placed on a parameter instead of the method, matches zero `@Produces()` members on the host class, or multiple `@Disposes()` methods match the same producer. Match exact produced type + qualifier on one method. |
| `96505` | `EAGER_DEPENDENCY_ON_LAZY_BEAN` | Synchronously injecting an `async @Produces()` or `@Lazy() @Produces()` binding without `AsyncProvider<T>`. Inject `AsyncProvider<T>`. |
| `96507` | `INVALID_INTERCEPTOR_TARGET` | Applying a method interceptor to a `@Produces()` field/getter or a method not returning an interface. Return an exported `interface` from a public/protected `@Produces()` method. |

---

## Under the Hood

<details>
<summary>How generated resolvers wire producers, disposers, and async deduplication</summary>

1. **Host Resolution First:** Generated resolvers resolve the host bean (`resolveCacheProducer(scope)`), invoke the producer method/getter/field with resolved DI arguments, and cache the result in `scope.getOrCreate(...)` (or `scope.getOrCreateAsync(...)` for `async` / `@Lazy` producers) when scoped.
2. **Reverse-Order Teardown:** Immediately after creation, the resolver calls `scope.registerDisposable(() => host.closeCache(instance, ...extraDeps))` so disposal runs in strict reverse dependency order—or immediately on `Instance.destroy(instance)` for tracked `@Dependent` producers.
3. **Tree-Shaking:** Unreferenced `@Produces()` members on a host class are dropped by bundlers when only standalone `resolve*` functions are imported.

</details>

---

## Related Guides

- [Scopes, Externals, Assisted Injection & `beans.json`](./scopes-and-externals.md)
- [Qualifiers, Alternatives, Providers & Multi-Bindings](./qualifiers-and-multibindings.md)
- [Programmatic Lookup (`Instance<T>`), Normal-Scope Proxies & Dynamic Plugins](./programmatic-lookup-and-proxies.md)
- [Lazy Beans, Code-Splitting & Scoped Entrypoint Slices](./lazy-and-code-splitting.md)
