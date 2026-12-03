---
title: Injection & Member Fields (inject() & @Inject())
group: Core CDI
description: Wire dependencies via constructor parameters, constructor-less inject() field initializers, @Inject() fields and initializer methods, and plural arrays.
---

# Injection & Member Fields (`inject()` & `@Inject()`)

Sateen wires constructor parameters in any order and also supports constructor-less member injection via `= inject()` field initializers, `@Inject()` properties, and JSR-365 §3.9 `@Inject()` initializer methods—without requiring TypeScript's `!` definite-assignment assertion.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../../packages/cdi/README.md) &nbsp;·&nbsp; [Docs Hub](../README.md) &nbsp;·&nbsp; [Plugins Hub](../plugins.md)

---

## Quickstart

Inject interfaces, qualifiers, and optional dependencies directly on class fields—no constructor boilerplate and no `!` assertions—then boot and dispose the generated container with `await using`:

```ts
// src/orders.ts
import { type AsyncProvider, inject, type Named, Singleton } from '@sateen/cdi';

export interface PaymentGateway {
  readonly providerName: string;
  charge(orderId: string, cents: number): string;
}

export interface CacheClient {
  get(key: string): string | undefined;
}

export interface PdfExporter {
  render(orderId: string): string;
}

@Singleton()
export class OrderService {
  private readonly gateway: PaymentGateway = inject();
  readonly #receipts = inject<Named<CacheClient, 'receipts'>>();
  private readonly pdfExporter = inject<AsyncProvider<PdfExporter>>();
  private readonly label = `gateway:${this.gateway.providerName}`;

  public async checkout(orderId: string, cents: number): Promise<string> {
    const receipt = this.gateway.charge(orderId, cents);
    const pdf = await (await this.pdfExporter()).render(orderId);
    return `${this.label}:${receipt}:${pdf}:${this.#receipts.get(orderId) ?? 'new'}`;
  }
}
```

```ts
// src/main.ts
import { bootstrapAppContainer } from './.cdi/index.gen';

await using app = await bootstrapAppContainer();
console.log(await app.orderService.checkout('ord-7', 4200));
```

---

## Core Patterns

### 1. Four Supported Member Injection Forms

Choose between contextual `= inject()`, explicit `= inject<T>()`, token-based `= inject(Contract)` (works identically in zero-codegen `CdiBuilder`), or classic `@Inject()` fields depending on whether you need `#private` fields, derived initializers, or `--erasableSyntaxOnly` compatibility. Any of these forms also supports consumer-side lazy proxies via `Lazy<T>` or `@Inject() @Lazy()` on 100%-async contracts, and universal `AsyncProvider<T>` on any contract ([Lazy Beans & Code-Splitting](./lazy-and-code-splitting.md)).

```ts
@Singleton()
export class OrderService {
  private readonly gateway: PaymentGateway = inject();            // Contextual, no `!`
  readonly #cache = inject<Named<CacheClient, 'orders'>>();       // `#private`, no `!`
  private readonly pdf: Lazy<PdfExporter> = inject();             // Tier 2 lazy proxy (100%-async)
  @Inject() @Lazy() private readonly archiver!: ArchiveExporter;  // Widened `@Lazy()` on `@Inject()` field
  @Inject() private readonly taxCalculator!: TaxCalculator;       // Classic `@Inject()`
}
```

<details>
<summary>Full runnable example (choosing the right form &amp; derived field initializers)</summary>

| Form | Requires `!` under `strict: true`? | Supports `readonly` & `#private`? | Readable in later field initializers? | `--erasableSyntaxOnly` |
| :--- | :--- | :--- | :--- | :--- |
| `field: Service = inject()` | **No** | Yes (`readonly` & `#private`) | **Yes** | Yes |
| `field = inject<Service>()` | **No** | Yes (`readonly` & `#private`) | **Yes** | Yes |
| `field = inject(ServiceToken)` | **No** | Yes (`readonly` & `#private`) | **Yes** | Yes |
| `@Inject() field: Service = inject()` | **No** | Yes | **Yes** | Omit `@Inject()` |
| `@Inject() field!: Service` / `/** @inject */` | `!` under `strictPropertyInitialization` (not needed if optional `?`) | Assigned via `Reflect.set` after `new` | Available in `@PostConstruct()` & methods | Yes (`/** @inject */`) |

```ts
import { inject, Singleton } from '@sateen/cdi';

@Singleton()
export class PaymentStatusBanner {
  private readonly gateway: PaymentGateway = inject();
  // Earlier `= inject()` fields are already populated during construction:
  public readonly summary = `Active gateway: ${this.gateway.providerName}`;
}
```

</details>

### 2. `@Inject()` Multi-Parameter Initializer Methods (JSR-365 §3.9)

When a class inherits a fixed constructor signature or prefers grouped setup, annotate one or more instance methods with `@Inject()` (or `/** @inject */`). Sateen resolves every parameter from the active `ContainerScope` in any order and invokes initializer methods after field injection and **before** `@PostConstruct()`.

```ts
@Singleton()
export class BillingReconciler {
  private gateway!: PaymentGateway;
  private logger!: AuditLogger;

  @Inject()
  public configure(gateway: PaymentGateway, logger: AuditLogger): void {
    this.gateway = gateway;
    this.logger = logger;
  }
}
```

### 3. Plural Collections & Stacked Field Qualifiers (`T[]`)

Both `= inject()` and `@Inject()` support plural multi-bindings (`T[]`, `readonly T[]`, `Array<T>`, `ReadonlyArray<T>`, `Readonly<T[]>`) ordered by descending `@Priority()`. Stack `@Named`, `@Qualifier`, `@Any`, `@Default`, or `defineQualifier(...)` directly on `@Inject()` fields to filter matching implementations.

```ts
@Singleton()
export class OrderValidationPipeline {
  private readonly rules: readonly ValidationRule[] = inject();
  @Inject() @Named('vip') private readonly vipRules!: readonly ValidationRule[];
  @Inject() @Qualifier({ region: 'eu' }) private readonly euRules!: ReadonlyArray<ValidationRule>;
  @Inject() @Any() private readonly allRules!: ValidationRule[];
}
```

<details>
<summary>Full runnable example (empty collections &amp; smart self-exclusion rules)</summary>

```ts
import { Any, Inject, inject, Named, Priority, Qualifier, Singleton } from '@sateen/cdi';

export interface ValidationRule {
  validate(orderId: string): boolean;
}

@Singleton()
@Priority(100)
export class StockRule implements ValidationRule {
  public validate(): boolean { return true; }
}

@Singleton()
@Named('vip')
@Priority(50)
export class VipCreditRule implements ValidationRule {
  public validate(): boolean { return true; }
}

@Singleton()
export class OrderValidator {
  // Receives [StockRule]; zero matches resolve cleanly to [] (never throws MISSING_BINDING)
  private readonly defaultRules: Readonly<ValidationRule[]> = inject();

  // Receives [StockRule, VipCreditRule] across all qualifiers
  @Inject() @Any() private readonly everyRule!: readonly ValidationRule[];

  public check(orderId: string): boolean {
    return this.defaultRules.every(r => r.validate(orderId)) && this.everyRule.length > 0;
  }
}
```

In default `discoveryMode: 'smart'`, `@Inject() workers!: TaskWorker[]` automatically discovers an unannotated concrete `TaskWorker` class when no pre-indexed subtypes exist, while excluding self-referential cycles (`peers!: SelfService[]` resolves to `[]` unless another subtype exists).

</details>

### 4. Inheritance Execution Order

When a bean extends a base class, Sateen walks the inheritance hierarchy from base class to derived subclass deterministically:

1. Base-class `= inject()` field initializers run during `super()` in declaration order.
2. Derived-class `= inject()` field initializers run immediately after `super()` in declaration order (with access to constructor parameters and earlier injected fields).
3. `@Inject()` properties and `@Inject()` initializer methods execute base-to-derived (honoring method overrides per JSR-365 §3.9.2) right before `@PostConstruct()`.

```ts
export abstract class BaseOrderHandler {
  protected readonly audit: AuditLogger = inject();
}

@Singleton()
export class RefundOrderHandler extends BaseOrderHandler {
  private readonly gateway: PaymentGateway = inject();
}
```

---

## Configuration & API Surface

| Symbol | Signature | Purpose |
| :--- | :--- | :--- |
| `inject<T>(options?)` | `inject<T>({ optional?, qualifier? })` | Contextual or explicit generic field initializer (no `!`, supports `#private` and `readonly`). |
| `inject(token, options?)` | `inject(ContractOrClass, { optional?, qualifier? })` | Dual-mode token initializer working identically in `sateen generate`, `TestDeployment`, and `CdiBuilder`. |
| `@Inject()` | Field & method decorator (`/** @inject */` JSDoc equivalent) | Marks a class property for `Reflect.set` injection or a method as a JSR-365 §3.9 initializer method. |
| `@Lazy()` / `Lazy<T>` | Universal decorator (`/** @lazy */`) & erased type brand | Requests a Tier 2 lazy client proxy on an `@Inject()` field, `= inject()` field, or constructor parameter for a 100%-async contract. |
| `AsyncProvider<T>` | Erased type (`() => Promise<T>`) | Universal Tier 3 on-demand async loader for any contract (including sync methods, `void` methods, or properties). |
| `InjectOptions` | `{ readonly optional?: boolean; readonly qualifier?: QualifierFilter }` | Modifiers accepted by `inject(...)` (`{ optional: true }` returns `undefined` if unbound or outside a container). |
| `withInjectedMembers(members, factory)` | `(readonly unknown[], () => R) => R` | Supplies ordered field values to instantiate `= inject()` classes directly in plain unit tests. |
| `withInjectionContext(slots, factory)` | `(readonly (() => unknown)[], () => R) => R` | Low-level slot frame helper used by generated `.gen.ts` resolvers. |
| `withTokenInjectionContext(resolver, factory)` | `(TokenInjectionResolver, () => R) => R` | Low-level dynamic token frame helper used by zero-codegen `CdiBuilder`. |

---

## Testing

Instantiate constructor-less `= inject()` classes directly in unit tests with `withInjectedMembers`, or boot real multi-bean graphs with `TestDeployment`:

```ts
import { withInjectedMembers } from '@sateen/cdi';
import { expect, it } from 'vitest';
import { OrderService } from './orders';

it('runs without booting a container via withInjectedMembers', async () => {
  const service = withInjectedMembers(
    [fakeGateway, fakeReceiptCache, async () => fakePdfExporter],
    () => new OrderService()
  );

  expect(await service.checkout('ord-1', 500)).toContain('ord-1');
});
```

---

## Diagnostics & Common Pitfalls

| Code | Error Constant | Cause & Fix |
| :--- | :--- | :--- |
| `96501` | `MISSING_BINDING` | Field or initializer parameter has no matching bean or external. Bind a provider or use `inject({ optional: true })` / `field?: Service`. |
| `96502` | `AMBIGUOUS_BINDING` | Multiple unqualified beans match a single-value field. Disambiguate with `Named<T, Q>`, `@Named(...)`, `@Primary()`, or `@Alternative()`. |
| `96505` | `EAGER_DEPENDENCY_ON_LAZY_BEAN` | Applying `Lazy<T>` / `@Lazy()` or direct `@Lazy()` injection to a contract with non-async members (diagnostic names exact offending members). Switch to `AsyncProvider<T>` or narrow the contract to 100%-async methods. |
| `96508` | `INVALID_DECORATOR` | Combining `@Inject()` on a method with `@Produces`, `@Disposes`, `@Observes`, `@ObservesAsync`, `@PostConstruct`, or `@PreDestroy`. Split into separate methods. |
| `96517` | `CONFIGURATION_ERROR` | Calling `inject()` outside a CDI-managed instantiation or `withInjectedMembers` frame without `{ optional: true }`. Pass `{ optional: true }` or instantiate via the container / `withInjectedMembers`. |

---

## Under the Hood

<details>
<summary>How generated resolvers wire inject() slots and @Inject() members with zero reflection</summary>

1. **Ordered Slot Frame:** For classes with `= inject()` fields, generated resolvers wrap `new MyBean(...)` inside `withInjectionContext([() => resolveDepA(scope), () => resolveDepB(scope)], () => new MyBean())`. Each `inject()` call pops the next thunk in exact inheritance and declaration order during JS class field initialization.
2. **Post-Construction Member & Initializer Wiring:** Classic `@Inject()` properties are assigned via `Reflect.set(instance, 'fieldName', ...)` immediately after construction, followed by `@Inject()` initializer method calls, followed by `@PostConstruct()` registration.
3. **Zero Runtime Scanning:** All types, qualifiers, and inheritance chains are resolved statically at compile time—no `reflect-metadata` or runtime prototype walks occur.

</details>

---

## Related Guides

- [Getting Started & Zero-Config Setup](../getting-started/quickstart.md)
- [Zero-Codegen `CdiBuilder` & Dual-Mode `inject()`](../getting-started/zero-codegen-builder.md)
- [Lazy Beans, Code-Splitting & Scoped Entrypoint Slices](./lazy-and-code-splitting.md)
- [Qualifiers, Alternatives, Providers & Multi-Bindings](./qualifiers-and-multibindings.md)
- [In-Container Testing with `TestDeployment`](../testing/test-deployment.md)
