---
title: Generics, Stereotypes, Specialization, @Typed & @Vetoed
group: Core CDI
description: Wire closed and open generic beans without string tokens, package conventions with defineStereotype, specialize superclasses, and control discovery with @Typed and @Vetoed.
---

# Generics, Stereotypes, Specialization, `@Typed` & `@Vetoed`

Because TypeScript erases generic type arguments at runtime, reflection-based DI containers collapse `Repository<User>` and `Repository<Order>` onto one token. Sateen resolves full recursive generic type expressions at compile time across module boundaries—alongside JSR-365 stereotypes (`defineStereotype`), `@Specializes()`, `@Typed()`, and `@Vetoed()`.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../../packages/cdi/README.md) &nbsp;·&nbsp; [Docs Hub](../README.md) &nbsp;·&nbsp; [Plugins Hub](../plugins.md)

---

## Quickstart

Implement distinct closed specializations of a generic `Repository<EntityType>` interface and inject each cleanly without string tokens, then boot and dispose the container with `await using`:

```ts
// src/repositories.ts
import { inject, Singleton } from '@sateen/cdi';

export type User = { readonly id: string; readonly email: string };
export type Order = { readonly id: string; readonly totalCents: number };

export interface Repository<EntityType> {
  findById(id: string): EntityType | undefined;
}

@Singleton()
export class UserRepository implements Repository<User> {
  public findById(id: string): User | undefined {
    return { id, email: `${id}@example.com` };
  }
}

@Singleton()
export class OrderRepository implements Repository<Order> {
  public findById(id: string): Order | undefined {
    return { id, totalCents: 4200 };
  }
}

@Singleton()
export class AccountOverviewService {
  private readonly users: Repository<User> = inject();
  private readonly orders: Repository<Order> = inject();

  public summarize(userId: string, orderId: string): string {
    return `${this.users.findById(userId)?.email}:${this.orders.findById(orderId)?.totalCents}`;
  }
}
```

```ts
// src/main.ts
import { bootstrapAppContainer } from './.cdi/index.gen';

await using app = await bootstrapAppContainer();
console.log(app.accountOverviewService.summarize('u-1', 'ord-9'));
```

---

## Core Patterns

### 1. Open Generic Beans (`class MemoryCache<ItemType>`)

Declare a generic bean class once, and Sateen materializes strongly-typed specializations on demand for each closed injection point (`Cache<User>`, `Cache<Order>`), giving each specialization its own isolated scope token so state never leaks across entity types. Closed implementations automatically win over open templates for the same type argument unless overridden by `@Primary()` or `@Alternative()`.

```ts
export interface Cache<ItemType> {
  get(key: string): ItemType | undefined;
  set(key: string, value: ItemType): void;
}

@Singleton()
export class MemoryCache<ItemType> implements Cache<ItemType> {
  private readonly store = new Map<string, ItemType>();
  public get(key: string): ItemType | undefined { return this.store.get(key); }
  public set(key: string, value: ItemType): void { this.store.set(key, value); }
}
```

<details>
<summary>Full runnable example (generic decorators, multi-bindings, externals &amp; events)</summary>

```ts
import { Decorator, type Delegate, type EventEmitter, Observes, Singleton } from '@sateen/cdi';
import type { Order, Repository, User } from './repositories';

// Open generic @Decorator wraps every Repository<T> specialization:
@Decorator()
export class LoggingRepoDecorator<T> implements Repository<T> {
  public constructor(private readonly delegate: Delegate<Repository<T>>) {}

  public findById(id: string): T | undefined {
    return this.delegate.findById(id);
  }
}

// Closed @Decorator wraps ONLY Repository<User>:
@Decorator()
export class UserCachingDecorator implements Repository<User> {
  public constructor(private readonly delegate: Delegate<Repository<User>>) {}

  public findById(id: string): User | undefined {
    return this.delegate.findById(id);
  }
}

// Parameterized events isolate EntitySaved<User> from EntitySaved<Order>:
export type EntitySaved<T> = { readonly entity: T };

@Singleton()
export class UserAuditService {
  public constructor(private readonly events: EventEmitter<EntitySaved<User>>) {}

  public notifySaved(user: User): void {
    this.events.fire({ entity: user });
  }

  @Observes()
  public onUserSaved(ev: EntitySaved<User>): void {
    void ev.entity.email;
  }
}
```

Type canonicalization also supports transitive generic base classes (`extends BaseMongoRepository<Order>`), nested generics (`Map<string, Result<Order>>`), tuples, sorted unions (`User | Guest` matches `Guest | User`), and parameterized `CdiExternals` and `readonly Validator<Order>[]` multi-bindings.

</details>

### 2. Architectural Stereotypes (`defineStereotype`)

Bundle default scope, `@Alternative` status, `@Priority`, `@Lazy`, default `@Named` derivation (`named: true` -> decapitalized class or member name), and class-level `MethodInterceptor` bindings into one domain-meaningful decorator (JSR-365 §2.7). Explicit annotations placed directly on a bean always override stereotype defaults.

```ts
export const TransactionalService = defineStereotype({
  scope: 'singleton',
  interceptors: [AuditInterceptor, TransactionInterceptor]
});

@TransactionalService()
export class OrderFulfillmentService {
  public fulfill(orderId: string): void { /* @Singleton + Audit -> Transaction */ }
}
```

### 3. Bean Specialization (`@Specializes()`)

`@Specializes()` (JSR-365 §4.3) lets a subclass completely replace its direct superclass bean across all injection points, interfaces, `Instance<T>`, and multi-bindings—inheriting the superclass's scope, qualifiers, and `@MapKey` when omitted, and suppressing standalone instantiation, `@Produces()`, and `@Observes()` on the superclass.

```ts
@Singleton() @Named('euTax')
export class StandardEuTaxEngine implements TaxEngine {
  public compute(cents: number): number { return Math.round(cents * 0.2); }
}

@Specializes()
export class HolidayEuTaxEngine extends StandardEuTaxEngine {
  public override compute(cents: number): number { return Math.round(cents * 0.1); }
}
```

### 4. Restricting Exposed Types (`@Typed()`) & Excluding Classes (`@Vetoed()`)

By default, a bean exposes itself and every supertype in its `extends` and `implements` hierarchy. Use `@Typed<AllowedInterface>()` (or `@Typed(BaseClass)`) to narrow exposed bean types to an explicit subset, and `@Vetoed()` (`/** @vetoed */`) to exclude a class and its `@Produces()` members from discovery across all `discoveryMode` values (`'smart'`, `'all'`, `'annotated'`, `'none'`).

```ts
@Singleton()
@Typed<ReadOnlyLedger>() // Exposes ONLY ReadOnlyLedger (not AdminLedger or FullLedgerImpl)
export class FullLedgerImpl implements ReadOnlyLedger, AdminLedger { /* ... */ }

@Vetoed() // Never discovered as a bean; non-vetoed subclasses remain eligible
export abstract class BaseTemplateHelper {}
```

---

## Configuration & API Surface

| Symbol | Signature / Options | Purpose |
| :--- | :--- | :--- |
| `defineStereotype(options)` | `StereotypeOptions`: `{ scope?, alternative?, priority?, lazy?, named?, interceptors? }` | Creates a reusable JSR-365 `@Stereotype` decorator usable on classes and `@Produces()` members. |
| `@Specializes()` | Class decorator | Replaces the direct superclass bean everywhere, inheriting scope/qualifiers/`@MapKey` when omitted. |
| `@Typed<AllowedTypes>(...ctors)` | Bean decorator (`/** @typed ... */`) | Restricts exposed bean types to the specified erased interface(s)/union and/or runtime base class constructors. |
| `@Vetoed()` | Class decorator (`/** @vetoed */`) | Excludes the class and any `@Produces()` members on it from CDI discovery across all `discoveryMode` policies. |

---

## Testing

Resolve closed or materialized open generic bindings, parameterized multi-bindings, and parameterized events directly in `TestDeployment`:

```ts
import { TestDeployment } from '@sateen/test-harness';
import { expect, it } from 'vitest';
import { AccountOverviewService, OrderRepository, type Repository, type User, UserRepository } from './repositories';

it('wires distinct generic specializations cleanly', async () => {
  await using app = await TestDeployment.create()
    .addClasses(AccountOverviewService, UserRepository, OrderRepository)
    .boot();

  const userRepo = app.getByName<Repository<User>>('Repository<User>');
  expect(userRepo.findById('u-1')?.email).toBe('u-1@example.com');
  expect(app.get(AccountOverviewService).summarize('u-1', 'ord-9')).toBe('u-1@example.com:4200');
});
```

---

## Diagnostics & Common Pitfalls

| Code | Error Constant | Cause & Fix |
| :--- | :--- | :--- |
| `96511` | `INVALID_TYPED_RESTRICTION` | `@Typed(...)` lists a type not in the bean's `extends`/`implements` hierarchy. Restrict only to valid supertypes or the bean itself. |
| `96512` | `INVALID_SPECIALIZATION` | `@Specializes()` applied to a class with no `extends`, extending a `@Vetoed()`/non-managed class, or two beans specializing the same superclass. |
| `96517` | `CONFIGURATION_ERROR` | Stacking two stereotypes with conflicting default `scope` values without an explicit scope annotation on the bean. Declare an explicit scope on the bean. |
| `96521` / `96522` | `GENERIC_TOKEN_ERASED` / `GENERIC_TOKEN_ERASURE` | Passing an erased open-generic class token at runtime (e.g., Angular `inject(Repo<User>)` without the Angular AST transform). Enable the plugin transform or declare a closed token. |

---

## Under the Hood

<details>
<summary>How canonical generic unification and open specialization work at compile time</summary>

1. **Canonical Type Algebra:** `canonicalizeTypeExpr` resolves import aliases and re-exports into canonical `filePath#SymbolName<Arg1, Arg2>` trees, sorting unions deterministically so `A | B` and `B | A` share one key.
2. **On-Demand Materialization:** Open generic classes (`MemoryCache<ItemType>`) are indexed as `OpenGenericTemplate`s. Whenever a consumer requests `Cache<User>`, `unifyTypeExpr` binds `ItemType -> User`, substitutes transitive generic dependencies (`Serializer<User>`), and materializes a dedicated resolved bean node with its own unique `TOKEN_MEMORY_CACHE_USER` scope symbol.
3. **Zero Runtime Generics Reflection:** Emitted `.gen.ts` code constructs `new MemoryCache<User>(...)` directly with full TypeScript type safety and zero string-token lookups.

</details>

---

## Related Guides

- [Qualifiers, Alternatives, Providers & Multi-Bindings](./qualifiers-and-multibindings.md)
- [Interceptors & Decorators](./interceptors-and-decorators.md)
- [Programmatic Lookup (`Instance<T>`), Normal-Scope Proxies & Dynamic Plugins](./programmatic-lookup-and-proxies.md)
- [ES Modules, Namespaces, `instanceof` & IDE Navigation](../architecture/modules-and-navigation.md)
