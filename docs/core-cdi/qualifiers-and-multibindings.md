---
title: Qualifiers, Alternatives, Providers & Multi-Bindings
group: Core CDI
description: Disambiguate implementations with @Named, structured @Qualifier / defineQualifier, @Any / @Default, @Primary, @Alternative, Provider<T>, arrays, and @MapKey maps.
---

# Qualifiers, Alternatives, Providers & Multi-Bindings

Sateen implements JSR-365 typesafe resolution using erased TypeScript types (`Named<T, Q>`, `Qualified<T, Spec>`, `Provider<T>`) that compile to zero runtime wrappers. Select implementations by name or structured coordinates, override defaults with `@Alternative()`, break cycles with `Provider<T>`, and inject ordered arrays or O(1) keyed maps.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../../packages/cdi/README.md) &nbsp;·&nbsp; [Docs Hub](../README.md) &nbsp;·&nbsp; [Plugins Hub](../plugins.md)

---

## Quickstart

Distinguish two `CacheClient` implementations with `@Named` and `Named<T, Q>`, then boot and dispose the container with `await using`:

```ts
// src/cache.ts
import { Named, Singleton } from '@sateen/cdi';

export interface CacheClient {
  get(key: string): string | undefined;
}

@Singleton()
@Named('redis')
export class RedisCacheClient implements CacheClient {
  public get(key: string): string | undefined {
    return `redis:${key}`;
  }
}

@Singleton()
@Named('memory')
export class MemoryCacheClient implements CacheClient {
  public get(key: string): string | undefined {
    return `mem:${key}`;
  }
}

@Singleton()
export class SessionService {
  // Single `Named` import works as both decorator and erased type alias via declaration merging
  public constructor(
    private readonly fastCache: Named<CacheClient, 'memory'>,
    private readonly sharedCache: Named<CacheClient, 'redis'>
  ) {}

  public lookup(sessionId: string): string | undefined {
    return this.fastCache.get(sessionId) ?? this.sharedCache.get(sessionId);
  }
}
```

```ts
// src/main.ts
import { bootstrapAppContainer } from './.cdi/index.gen';

await using app = await bootstrapAppContainer();
console.log(app.sessionService.lookup('sess-1'));
```

---

## Core Patterns

### 1. Structured Qualifiers, Conjunctions & `@Nonbinding` (`defineQualifier`)

Go beyond string names with strongly-typed attribute records using `@Qualifier({ ... })` or reusable `defineQualifier<Spec>(options?)` factories. Stack multiple qualifiers on one bean and match them with `Qualified<T, Spec>`, while excluding descriptive attributes from candidate matching via `nonbinding` (preserved on `InjectionPoint.qualifierAttributes`).

```ts
export type RegionSpec = { readonly region: 'us' | 'eu'; readonly tier: 'hot' | 'cold'; readonly note?: string };
export const StorageTarget = defineQualifier<RegionSpec>({ nonbinding: ['note'] });

@Singleton()
@StorageTarget({ region: 'eu', tier: 'hot', note: 'Frankfurt primary' })
export class EuHotCache implements CacheClient { /* ... */ }
```

<details>
<summary>Full runnable example (multi-qualifier conjunctions, @Default &amp; @Any)</summary>

```ts
import { Any, Default, defineQualifier, type Qualified, Singleton } from '@sateen/cdi';

export interface BlobStore {
  put(key: string, data: Uint8Array): void;
}

export type StorageSpec = {
  readonly region: 'us-east' | 'eu-west';
  readonly tier: 'hot' | 'cold';
  readonly description?: string;
};

export type EncryptionSpec = { readonly kms: 'aws' | 'gcp' };

export const StorageTarget = defineQualifier<StorageSpec>({ nonbinding: ['description'] });
export const EncryptedWith = defineQualifier<EncryptionSpec>();

@Singleton()
@Default() // Remains eligible for unqualified `BlobStore` injection too
@StorageTarget({ region: 'eu-west', tier: 'hot', description: 'Frankfurt cluster' })
@EncryptedWith({ kms: 'aws' })
export class EuHotBlobStore implements BlobStore {
  public put(): void {}
}

@Singleton()
export class ReplicationService {
  public constructor(
    // Multi-qualifier conjunction: matches beans carrying BOTH qualifiers (ignoring `nonbinding` keys)
    private readonly primary: Qualified<
      BlobStore,
      readonly [{ readonly region: 'eu-west'; readonly tier: 'hot' }, { readonly kms: 'aws' }]
    >,
    // @Any collects every BlobStore implementation regardless of custom qualifiers
    private readonly everyStore: readonly Any<BlobStore>[]
  ) {}

  public countStores(): number {
    void this.primary;
    return this.everyStore.length;
  }
}
```

</details>

### 2. Disambiguation: `@Primary()`, `@Alternative()`, and `@Priority(n)`

When multiple beans implement the same unqualified interface, Sateen applies deterministic JSR-365 precedence: active `@Alternative()` beans supersede standard beans (highest `@Priority(n)` wins), then `@Primary()` selects the default winner. Unresolved ties fail fast at compile time with `AMBIGUOUS_BINDING` (`96502`).

```ts
@Singleton() @Primary()
export class StripeGateway implements PaymentGateway { /* default */ }

@Singleton() @Alternative() @Priority(200)
export class SandboxGateway implements PaymentGateway { /* wins when enabled */ }
```

### 3. Lazy & Cycle-Breaking `Provider<T>`

`Provider<T>` (`() => T`) defers resolution until invoked, avoiding eager startup cost and safely breaking circular constructor dependencies (`A -> B -> A` fails at compile time with `CIRCULAR_DEPENDENCY` `96503`). It composes cleanly with qualifiers such as `Provider<Named<CacheClient, 'redis'>>`.

```ts
@Singleton()
export class OrderOrchestrator {
  public constructor(private readonly billingProvider: Provider<BillingService>) {}
  public submit(orderId: string): void { this.billingProvider().bill(orderId); }
}
```

### 4. Ordered Array Multi-Bindings (`readonly T[]`)

Injecting `readonly T[]`, `T[]`, `Array<T>`, or `ReadonlyArray<T>` collects every matching implementation sorted by descending `@Priority(n)` (with deterministic alphabetical tie-breaking). Combine with `Any<T>` or `Named<T, Q>` to widen or filter the set.

```ts
@Singleton() @Priority(100) export class VipDiscountRule implements PricingRule { /* first */ }
@Singleton() @Priority(10)  export class SeasonalDiscountRule implements PricingRule { /* second */ }

@Singleton()
export class PricingPipeline {
  public constructor(private readonly rules: readonly PricingRule[]) {}
}
```

### 5. Keyed `ReadonlyMap<K, V>` Multi-Bindings (`@MapKey`)

Annotate implementations with `@MapKey(key)` (`string | number | boolean` literal) to inject O(1) lookup maps—eagerly (`ReadonlyMap<K, V>`), lazily (`ReadonlyMap<K, Provider<V>>`), or code-split per key (`ReadonlyMap<K, AsyncProvider<V>>`). Duplicate keys for the same contract fail at compile time with `DUPLICATE_MAP_KEY` (`96518`).

```ts
@Singleton() @MapKey('csv') export class CsvExporter implements DataExporter { /* ... */ }
@Singleton() @Lazy() @MapKey('pdf') export class PdfExporter implements DataExporter { /* ... */ }

@Singleton()
export class ExportDispatcher {
  public constructor(private readonly exporters: ReadonlyMap<string, AsyncProvider<DataExporter>>) {}
}
```

<details>
<summary>Full runnable example (keyed ReadonlyMap with per-key lazy loading)</summary>

```ts
import { type AsyncProvider, Lazy, MapKey, Singleton } from '@sateen/cdi';

export interface DataExporter {
  exportRows(rows: readonly string[]): string;
}

@Singleton()
@MapKey('csv')
export class CsvExporter implements DataExporter {
  public exportRows(rows: readonly string[]): string {
    return rows.join(',');
  }
}

@Singleton()
@Lazy()
@MapKey('pdf')
export class PdfExporter implements DataExporter {
  public exportRows(rows: readonly string[]): string {
    return `PDF(${rows.length})`;
  }
}

@Singleton()
export class ReportDispatcher {
  public constructor(private readonly exporters: ReadonlyMap<string, AsyncProvider<DataExporter>>) {}

  public async exportAs(format: string, rows: readonly string[]): Promise<string> {
    const loader = this.exporters.get(format);
    if (loader === undefined) {
      throw new Error(`Unknown format: ${format}`);
    }
    return (await loader()).exportRows(rows);
  }
}
```

</details>

---

## Configuration & API Surface

| Symbol | Kind | Purpose |
| :--- | :--- | :--- |
| `@Named(name)` / `Named<T, Name>` | Decorator + erased type (declaration-merged) | String qualifier matching beans and injection points with zero runtime wrappers. |
| `@Qualifier(spec)` / `Qualified<T, Spec>` | Decorator + erased type | Multi-attribute structured qualifier and multi-qualifier conjunction brand. |
| `defineQualifier<Spec>(options?)` | Factory (`{ defaults?, nonbinding? }`) | Creates a reusable strongly-typed structured qualifier decorator with optional defaults and `@Nonbinding` keys. |
| `@Default()` / `Default<T>` | Decorator + erased type | Explicitly keeps a custom-qualified bean eligible for unqualified `@Default` injection. |
| `@Any()` / `Any<T>` | Decorator + erased type | Built-in qualifier matching all active beans regardless of custom qualifiers. |
| `@Primary()` | Bean decorator | Marks the default candidate when multiple unqualified beans match and no `@Alternative()` is active. |
| `@Alternative()` | Bean decorator | Marks a replacement implementation selected over standard beans (ranked by `@Priority`). |
| `@Priority(value)` | Bean & observer decorator | Numeric ordering rank (higher wins in `@Alternative`, arrays, `@Decorator` outer wrapping, `@Startup`, and `@Observes`). |
| `Provider<T>` | Erased type (`() => T`) | Synchronous lazy/cycle-breaking provider thunk. |
| `@MapKey(key)` | Bean decorator (`string \| number \| boolean`) | Registers a bean into `ReadonlyMap<K, V>`, `ReadonlyMap<K, Provider<V>>`, or `ReadonlyMap<K, AsyncProvider<V>>`. |

---

## Testing

Override qualified or unqualified beans cleanly in `TestDeployment` via `.addAlternatives(...)`:

```ts
import { TestDeployment } from '@sateen/test-harness';
import { expect, it } from 'vitest';
import { MemoryCacheClient, RedisCacheClient, SessionService } from './cache';

it('wires distinct @Named caches without token boilerplate', async () => {
  await using app = await TestDeployment.create()
    .addClasses(SessionService, MemoryCacheClient, RedisCacheClient)
    .boot();

  expect(app.get(SessionService).lookup('s1')).toBe('mem:s1');
});
```

---

## Diagnostics & Common Pitfalls

| Code | Error Constant | Cause & Fix |
| :--- | :--- | :--- |
| `96501` | `MISSING_BINDING` | No active candidate matches the requested type and qualifier set. Verify `@Named` / `@Qualifier` attributes or add `@Default()`. |
| `96502` | `AMBIGUOUS_BINDING` | Two or more candidates tie after `@Alternative` / `@Priority` / `@Primary` filtering. Add `@Primary()`, increase `@Priority(n)`, or qualify the injection point. |
| `96503` | `CIRCULAR_DEPENDENCY` | Direct synchronous dependency cycle (`A -> B -> A`). Wrap one edge in `Provider<T>`. |
| `96506` | `DUPLICATE_QUALIFIER` | Two standard beans share the exact same type + qualifier without disambiguation (`@Primary` / `@Alternative`). Disambiguate or assign unique qualifiers. |
| `96518` | `DUPLICATE_MAP_KEY` | Two active beans for the same contract declare the same `@MapKey(...)` literal. Assign distinct keys or use `@Alternative()`. |

---

## Under the Hood

<details>
<summary>How canonical qualifier keys and multi-binding arrays stay zero-overhead</summary>

1. **Order-Insensitive Canonical Keys:** Structured qualifiers are serialized deterministically with sorted keys (stripping `nonbinding` keys during candidate indexing while preserving raw values on `InjectionPoint.qualifierAttributes`), so `{ region: 'eu', tier: 'hot' }` and `{ tier: 'hot', region: 'eu' }` always match.
2. **Superset Conjunction Matching:** Stacked qualifiers on a bean match any consumer requesting a subset of those qualifiers.
3. **Compile-Time Sorting:** Array multi-bindings and `ReadonlyMap` entries are sorted at code-generation time by descending `@Priority(n)` and emitted directly—merging dynamically only when `scope.getPluginCandidates(...)` has runtime plugins registered.

</details>

---

## Related Guides

- [Scopes, Externals, Assisted Injection & `beans.json`](./scopes-and-externals.md)
- [Injection & Member Fields](./injection.md)
- [Programmatic Lookup (`Instance<T>`), Normal-Scope Proxies & Dynamic Plugins](./programmatic-lookup-and-proxies.md)
- [Lazy Beans, Code-Splitting & Scoped Entrypoint Slices](./lazy-and-code-splitting.md)
