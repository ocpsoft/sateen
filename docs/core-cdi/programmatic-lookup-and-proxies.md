---
title: Programmatic Lookup, Normal-Scope Proxies & Dynamic Plugins
group: Core CDI
description: Resolve beans dynamically with Instance<T>, inspect callers via InjectionPoint, bridge request/tenant scopes with normal-scope client proxies, and register runtime plugins.
---

# Programmatic Lookup (`Instance<T>`), Normal-Scope Proxies & Dynamic Plugins

When static constructor injection isn't enough—selecting an exporter at runtime, destroying `@Dependent` buffers early, inspecting caller metadata, forwarding `@Singleton` calls into concurrent request/tenant scopes, or hot-loading post-compile plugins—Sateen provides JSR-365 `Instance<T>`, `InjectionPoint`, ambient normal-scope proxies, and `registerPlugin`.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../../packages/cdi/README.md) &nbsp;·&nbsp; [Docs Hub](../README.md) &nbsp;·&nbsp; [Plugins Hub](../plugins.md)

---

## Quickstart

Inject `Instance<DataExporter>` to dynamically choose implementations by qualifier at runtime, then boot and dispose the container with `await using`:

```ts
// src/export-controller.ts
import { inject, type Instance, Named, Singleton } from '@sateen/cdi';

export interface DataExporter {
  readonly format: string;
  render(rows: readonly string[]): string;
}

@Singleton()
@Named('csv')
export class CsvExporter implements DataExporter {
  public readonly format = 'csv';
  public render(rows: readonly string[]): string {
    return rows.join(',');
  }
}

@Singleton()
export class ReportExportController {
  private readonly exporters: Instance<DataExporter> = inject();

  public exportByFormat(format: string, rows: readonly string[]): string {
    const selected = this.exporters.select(format);
    if (selected.isUnsatisfied()) {
      throw new Error(`Unsupported format: ${format}`);
    }
    return selected.get().render(rows);
  }
}
```

```ts
// src/main.ts
import { bootstrapAppContainer } from './.cdi/index.gen';

await using app = await bootstrapAppContainer();
console.log(app.reportExportController.exportByFormat('csv', ['a', 'b']));
```

---

## Core Patterns

### 1. Programmatic Lookup, Async Streaming & Early Destruction (`Instance<T>`)

`Instance<BeanType>` (JSR-365 §5.6) probes zero, one, or many candidates without failing deployment when unsatisfied, chains `.select(SubType, ...qualifiers)` narrowing, loads `@Lazy()` beans on demand via `getAsync()` / `toArrayAsync()` / `for await`, and releases `@Dependent` instances (and their transitive `@Dependent` children) early via `await instance.destroy(bean)`.

```ts
const scratch = this.buffers.get();
try {
  scratch.write(payload);
} finally {
  // Runs @PreDestroy / @Disposes immediately and unregisters from the owning scope
  await this.buffers.destroy(scratch);
}
```

<details>
<summary>Full runnable example (Instance iteration, getAsync, select narrowing &amp; destroy)</summary>

```ts
import { Dependent, inject, type Instance, PreDestroy, Singleton } from '@sateen/cdi';
import type { DataExporter } from './export-controller';

@Dependent()
export class TempScratchBuffer {
  @PreDestroy()
  public release(): void {
    // Invoked immediately by buffers.destroy(scratch)
  }
}

@Singleton()
export class BatchExportService {
  private readonly exporters: Instance<DataExporter> = inject();
  private readonly buffers: Instance<TempScratchBuffer> = inject();

  public listSyncFormats(): readonly string[] {
    // Iterates all matching synchronous candidates in descending @Priority(n) order
    return [...this.exporters].map(e => e.format);
  }

  public async listAllFormatsIncludingLazy(): Promise<readonly string[]> {
    const formats: string[] = [];
    for await (const exporter of this.exporters) {
      formats.push(exporter.format);
    }
    return formats;
  }

  public async runWithScratch(): Promise<void> {
    const scratch = this.buffers.get();
    try {
      void scratch;
    } finally {
      await this.buffers.destroy(scratch);
    }
  }
}
```

</details>

### 2. Static Caller Introspection (`InjectionPoint`)

`@Dependent` beans and `@Dependent` `@Produces()` methods can inject `InjectionPoint` (JSR-365 §5.5.7) to read static compile-time metadata about their exact consumer (`beanClassName`, `memberName`, `memberKind`, `declaredType`, `qualifier`, `qualifiers`, `qualifierAttributes`, `optional`) with zero runtime stack walking.

```ts
@Singleton()
export class LoggerProducer {
  @Produces() // Defaults to @Dependent — receives a tailored InjectionPoint per caller
  public createLogger(point: InjectionPoint): AuditLogger {
    return new TaggedLogger(`${point.beanClassName}.${point.memberName}`);
  }
}
```

Injecting `InjectionPoint` into a shared scoped bean (`@Singleton()`, `@RequestScoped()`, etc.) fails at compile time with `INVALID_INJECTION_POINT_METADATA` (`96513`) because shared instances do not belong to a single caller.

### 3. Ambient Normal-Scope Client Proxies (`defineScope(..., { proxy: true })`)

Passing `{ proxy: true }` to `defineScope`, `@RequestScoped`, or `@SessionScoped` turns a contextual scope into a JSR-365 **Normal Scope**. `@Singleton()` beans can then inject contextual beans directly without `Provider<T>`, forwarding property access, method calls (preserving `this` and `#private` fields), and `instanceof` checks to whichever scope is active in `container.runScope(...)` or `runInScope(...)`.

```ts
export const TenantScoped = defineScope('tenant', { proxy: true });

@TenantScoped()
export class ActiveTenantContext {
  public tenantId = 'unassigned';
}

@Singleton()
export class InvoiceService {
  public constructor(private readonly tenant: ActiveTenantContext) {}
  public header(orderId: string): string { return `[${this.tenant.tenantId}] ${orderId}`; }
}
```

<details>
<summary>Full runnable example (concurrent async isolation with container.runScope)</summary>

```ts
import { bootstrapAppContainer, resolveActiveTenantContext } from './.cdi/index.gen';

await using app = await bootstrapAppContainer();

const [euHeader, usHeader] = await Promise.all([
  app.runScope('tenant', async tenantScope => {
    resolveActiveTenantContext(tenantScope).tenantId = 'acme-eu';
    await Promise.resolve(); // Ambient scope propagates across awaits automatically
    return app.invoiceService.header('ord-1');
  }),
  app.runScope('tenant', async tenantScope => {
    resolveActiveTenantContext(tenantScope).tenantId = 'globex-us';
    return app.invoiceService.header('ord-2');
  })
]);
// euHeader -> "[acme-eu] ord-1"
// usHeader -> "[globex-us] ord-2"
```

Accessing a proxied bean outside an active `runScope` / `runInScope` block fails immediately with `SCOPE_NOT_ACTIVE` (`96516`) instead of silently reading stale state.

</details>

### 4. Dynamic Runtime Plugin Bridge (`definePluginContract` & `registerPlugin`)

When extensible apps (CLI plugin loaders, tenant packs, dynamic `await import(pluginPath)` connectors) load implementations **after** compilation, define a typed `PluginContract<T>` matching the target interface name and register plugins on any `ContainerScope`, generated container, or `TestDeployment`. Registered plugins merge seamlessly into `Instance<T>` and `readonly T[]` multi-bindings in descending `@Priority(n)` order.

```ts
export const PricingRuleContract = definePluginContract<PricingRule>('PricingRule');

await app.registerPlugin(PricingRuleContract, {
  useClass: FlashSalePricingPlugin,
  priority: 30,
  onDestroy: plugin => plugin.cleanup()
});
```

<details>
<summary>Full runnable example (useClass, factory &amp; instance registrations + lifecycle)</summary>

```ts
import { definePluginContract, PostConstruct, PreDestroy, Priority } from '@sateen/cdi';
import { bootstrapAppContainer } from './.cdi/index.gen';

export interface PricingRule {
  apply(cents: number): number;
}

export const PricingRuleContract = definePluginContract<PricingRule>('PricingRule');

@Priority(30)
class FlashSaleRule implements PricingRule {
  @PostConstruct()
  public async warmup(): Promise<void> {}

  @PreDestroy()
  public async teardown(): Promise<void> {}

  public apply(cents: number): number {
    return Math.max(0, cents - 250);
  }
}

await using app = await bootstrapAppContainer();

// 1. Zero-arg class (honors @Named, @Priority, @Primary, @Alternative, @PostConstruct, @PreDestroy)
await app.registerPlugin(PricingRuleContract, { useClass: FlashSaleRule });

// 2. Async/sync factory receiving the owning ContainerScope
await app.registerPlugin(PricingRuleContract, {
  name: 'loyalty-rule',
  priority: 10,
  factory: async () => ({ apply: cents => Math.round(cents * 0.95) }),
  onDestroy: async () => {}
});

const dynamicRules = app.getPlugins(PricingRuleContract);
void dynamicRules;
```

`await scope.registerPlugin(...)` instantiates or builds the plugin immediately, awaits its `@PostConstruct()` methods, and registers its `@PreDestroy()` methods and optional `onDestroy` callback on `scope.dispose()`.

</details>

---

## Configuration & API Surface

### `Instance<BeanType>` & `InjectionPoint` (`@sateen/cdi`)

| Symbol / Method | Signature / Shape | Purpose |
| :--- | :--- | :--- |
| `Instance.get()` / `getAsync()` | `BeanType` / `Promise<BeanType>` | Resolves the single unambiguous candidate synchronously or asynchronously (supporting `@Lazy()` & `async @PostConstruct()`). |
| `Instance.select(...)` | `select(SubType?, ...qualifiers)` | Narrows candidates by class/`CdiContract` subtype and/or `@Named` strings or structured `QualifierRecord` objects (accumulating across chained calls). |
| `Instance.toArray()` / `toArrayAsync()` | `readonly BeanType[]` / `Promise<readonly BeanType[]>` | Materializes all matching candidates sorted by descending `@Priority(n)` (also supports `for..of` and `for await..of`). |
| `Instance.isUnsatisfied()` / `isAmbiguous()` / `isResolvable()` | `boolean` | Probes candidate resolution state before calling `get()` / `getAsync()`. |
| `Instance.destroy(instance)` | `Promise<void>` | Runs `@PreDestroy` / `@Disposes` immediately for a tracked `@Dependent` instance and its transitive `@Dependent` children. |
| `InjectionPoint` | `{ beanClassName, memberName, memberKind, declaredType, qualifier?, qualifiers?, qualifierAttributes?, optional }` | Static caller metadata (`memberKind`: `'constructor' \| 'field' \| 'method' \| 'producer' \| 'disposer' \| 'observer'`; `qualifierAttributes` retains `@Nonbinding` values). |

### Ambient Scope Context & Runtime Plugins (`@sateen/cdi`)

| Symbol | Signature | Purpose |
| :--- | :--- | :--- |
| `runInScope(scope, fn)` | `(scope: ContextualScopeHandle, fn: () => R) => R` | Binds `scope` as the active ambient context for normal-scope proxies. |
| `getActiveScope(scopeName?)` / `requireActiveScope(scopeName, label)` | `ContextualScopeHandle \| undefined` / `ContextualScopeHandle` | Reads the innermost active ambient scope (or throws `SCOPE_NOT_ACTIVE`). |
| `configureAmbientScopeStorage(storage?)` / `LexicalScopeStorage` | `(storage?: AmbientScopeStorage)` | Plugs in a custom storage adapter (such as Zone.js) or restores the platform default (`createDefaultAmbientScopeStorage`). |
| `createNormalScopeProxy(...)` | `(scopeName, beanLabel, resolver, fallbackScope?, proto?) => BeanType` | Creates a transparent client proxy forwarding member access and `instanceof`. |
| `definePluginContract<T>(typeName)` | `PluginContract<T>` | Declares a typed runtime plugin channel matching `Instance<T>` and `readonly T[]`. |
| `scope.registerPlugin(contract, registration)` / `getPlugins(contract, qualifier?)` | `RuntimePluginRegistration`: `useClass \| factory \| instance` + `{ name?, qualifier?, priority?, primary?, alternative?, onDestroy? }` | Registers and queries post-compile plugins tied to `scope.dispose()`. |

---

## Testing

Test `Instance<T>`, normal-scope proxies, and dynamic runtime plugins directly in `TestDeployment`:

```ts
import { TestDeployment } from '@sateen/test-harness';
import { expect, it } from 'vitest';
import { CsvExporter, ReportExportController } from './export-controller';
import { PricingRuleContract } from './pricing';

it('selects candidates via Instance<T> and registers runtime plugins', async () => {
  await using app = await TestDeployment.create()
    .addClasses(ReportExportController, CsvExporter)
    .boot();

  expect(app.get(ReportExportController).exportByFormat('csv', ['x', 'y'])).toBe('x,y');

  await app.registerPlugin(PricingRuleContract, {
    instance: { apply: cents => cents - 100 },
    priority: 50
  });
  expect(app.getPlugins(PricingRuleContract)).toHaveLength(1);
});
```

---

## Diagnostics & Common Pitfalls

| Code | Error Constant | Cause & Fix |
| :--- | :--- | :--- |
| `96501` | `MISSING_BINDING` | Calling `instance.get()` / `getAsync()` when `isUnsatisfied()` is `true`. Check `isResolvable()` first or register a candidate. |
| `96502` | `AMBIGUOUS_BINDING` | Calling `instance.get()` / `getAsync()` when `isAmbiguous()` is `true`. Narrow with `.select(...)` or add `@Primary()` / `@Alternative()`. |
| `96505` | `EAGER_DEPENDENCY_ON_LAZY_BEAN` | Calling synchronous `instance.get()` or `toArray()` on a `@Lazy()` or async candidate. Use `await instance.getAsync()` or `await instance.toArrayAsync()`. |
| `96513` | `INVALID_INJECTION_POINT_METADATA` | Injecting `InjectionPoint` into a shared scoped bean (`@Singleton`, `@RequestScoped`, etc.). Use `@Dependent` scope (or an un-scoped `@Produces()` method). |
| `96516` | `SCOPE_NOT_ACTIVE` | Accessing a `{ proxy: true }` normal-scoped bean outside an active `container.runScope` / `runInScope` block. Wrap execution inside `runScope(scopeName, fn)`. |

---

## Under the Hood

<details>
<summary>How zero-Node-import ambient storage, proxies, and plugin merging work</summary>

1. **Zero `node:*` Static Imports:** `createDefaultAmbientScopeStorage()` checks `globalThis.process?.getBuiltinModule?.('node:async_hooks')?.AsyncLocalStorage` dynamically on Node.js, Bun, and Deno for full concurrent `async`/`await` isolation, falling back to `LexicalScopeStorage` in browsers/edge workers with zero bundler polyfills.
2. **Prototype-Safe Proxies:** `createNormalScopeProxy` binds methods to the resolved contextual target (preserving `#private` fields), guards `.then` lookup when inactive (preventing accidental Promise assimilation), and forwards `getPrototypeOf` to `prototypeSource` so `proxy instanceof MyClass` stays `true` even before a scope is entered.
3. **Zero-Cost Plugin Merging:** `resolveMultiBinding` fast-paths straight to static candidates when `scope.getPluginCandidates(typeName)` is empty, and merges + sorts dynamic plugins by descending `@Priority(n)` only when runtime plugins are registered.

</details>

---

## Related Guides

- [Scopes, Externals, Assisted Injection & `beans.json`](./scopes-and-externals.md)
- [Qualifiers, Alternatives, Providers & Multi-Bindings](./qualifiers-and-multibindings.md)
- [Producers & Disposers](./producers-and-disposers.md)
- [Lazy Beans, Code-Splitting & Scoped Entrypoint Slices](./lazy-and-code-splitting.md)
