---
title: Scopes, Externals, Assisted Injection & beans.json
group: Core CDI
description: Configure built-in and custom contextual scopes, root and child-scope externals, @AssistedFactory() parameters, @Profile() filtering, and zero-XML beans.json.
---

# Scopes, Externals, Assisted Injection & `beans.json`

Sateen models bean lifetimes after JSR-365 normal and pseudo-scopes, enforces compile-time captive-dependency protection, and binds external runtime inputs (`CdiExternals`, `CdiScopeExternals`), caller-supplied `Assisted<T>` arguments, and zero-XML `beans.json` deployment descriptors.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../../packages/cdi/README.md) &nbsp;·&nbsp; [Docs Hub](../README.md) &nbsp;·&nbsp; [Plugins Hub](../plugins.md)

---

## Quickstart

Declare root `CdiExternals`, per-request `CdiScopeExternals<'request'>`, and a `@RequestScoped()` handler, then boot the root container and run isolated request scopes with `await using`:

```ts
// src/request-audit.ts
import {
  type CdiExternals,
  type CdiScopeExternals,
  type Named,
  PreDestroy,
  RequestScoped,
  Singleton
} from '@sateen/cdi';

export interface AppExternals extends CdiExternals {
  readonly serviceName: Named<string, 'serviceName'>;
}

export interface RequestInputs extends CdiScopeExternals<'request'> {
  readonly requestId: Named<string, 'requestId'>;
}

@Singleton()
export class AuditConfig {
  public constructor(public readonly serviceName: Named<string, 'serviceName'>) {}
}

@RequestScoped()
export class RequestAuditLogger {
  public constructor(
    private readonly config: AuditConfig,
    private readonly requestId: Named<string, 'requestId'>
  ) {}

  public format(message: string): string {
    return `[${this.config.serviceName}:${this.requestId}] ${message}`;
  }

  @PreDestroy()
  public flush(): void {
    // Runs automatically when the 'request' child scope disposes
  }
}
```

```ts
// src/main.ts
import { bootstrapAppContainer, resolveRequestAuditLogger } from './.cdi/index.gen';

await using app = await bootstrapAppContainer({ serviceName: 'billing-api' });

await app.runScope('request', { requestId: 'req-42' }, async reqScope => {
  console.log(resolveRequestAuditLogger(reqScope).format('Order created'));
});
// Exiting runScope() disposes all 'request'-scoped beans; exiting `await using` disposes root singletons.
```

---

## Core Patterns

### 1. Built-In Scopes & Unannotated Concrete Classes

Sateen provides `@Singleton()` (aliased as `@ApplicationScoped()`), `@Dependent()`, `@RequestScoped(options?)`, and `@SessionScoped(options?)`. In default `discoveryMode: 'smart'`, unannotated concrete classes are auto-wired on demand as `@Dependent` whenever injected directly by concrete class type—unused unannotated classes are never emitted.

```ts
// No decorator needed in default discoveryMode: 'smart' (defaults to @Dependent)
export class PriceRoundingPolicy {
  public roundCents(value: number): number { return Math.round(value); }
}

@Singleton()
export class OrderService {
  public constructor(private readonly rounding: PriceRoundingPolicy) {}
}
```

Set `defaultUnannotatedScope: 'singleton'` to share unannotated concrete classes, `discoveryMode: 'all'` to match unannotated classes against interfaces too, or `discoveryMode: 'annotated'` to require explicit annotations on every bean.

### 2. Custom Contextual Scopes (`defineScope`) & Hierarchy

Define reusable application scopes (`@TenantScoped`, `@JobScoped`, `@RouteScoped`) with `defineScope(scopeName, options?)`. Pass `{ parent: 'session' }` to model nested scope hierarchies so `CaptiveScopeValidationPass` rejects ancestor scopes directly injecting descendant beans, or `{ proxy: true }` to enable JSR-365 ambient client proxies.

```ts
import { defineScope } from '@sateen/cdi';

export const TenantScoped = defineScope('tenant');
export const JobScoped = defineScope('job', { parent: 'tenant' });
export const LiveRequestScoped = defineScope('request', { proxy: true });
```

<details>
<summary>Full runnable example (opening child scopes with beginScope &amp; captive-scope protection)</summary>

```ts
import { defineScope, PreDestroy, type Provider, Singleton } from '@sateen/cdi';

export const TenantScoped = defineScope('tenant');

@TenantScoped()
export class TenantTraceContext {
  public readonly traceId = crypto.randomUUID();

  @PreDestroy()
  public flushSpans(): void {}
}

@Singleton()
export class BillingFacade {
  // Directly injecting TenantTraceContext here would fail at build time with CAPTIVE_DEPENDENCY (96504).
  // Injecting Provider<T> or declaring { proxy: true } bridges the scope boundary safely:
  public constructor(private readonly traceProvider: Provider<TenantTraceContext>) {}
}
```

```ts
// Open an explicit AsyncDisposable child scope:
await using app = await bootstrapAppContainer({ serviceName: 'billing-api' });
await using tenantScope = app.beginScope('tenant');
const trace = resolveTenantTraceContext(tenantScope);
void trace;
```

</details>

### 3. Root & Child-Scope Externals (`CdiExternals` & `CdiScopeExternals`)

Values created outside the container (env vars, database pools, incoming HTTP `Request` objects) are typed via `extends CdiExternals` for root bootstrap or `extends CdiScopeExternals<ScopeName>` for child scopes. Generated `beginScope` and `runScope` overloads require child-scope externals at compile time and exclude them from root `bootstrapAppContainer()`.

```ts
export interface AppExternals extends CdiExternals {
  readonly databaseUrl: Named<string, 'databaseUrl'>;
}

export interface RequestInputs extends CdiScopeExternals<'request'> {
  readonly request: Request;
  readonly tenantId: Named<string, 'tenantId'>;
}
```

### 4. Assisted Injection (`Assisted<T>` & `@AssistedFactory()`)

When a bean needs both DI-managed collaborators and caller-supplied runtime arguments (`orderId`, `amountCents`), mark the caller parameters with erased `Assisted<T>` and declare an `@AssistedFactory()` abstract class or `/** @assistedFactory */` interface. Sateen synthesizes the factory implementation at compile time with zero boilerplate.

```ts
export class PaymentChargeJob {
  public constructor(
    private readonly gateway: PaymentGateway,      // Wired from ContainerScope
    private readonly orderId: Assisted<string>,    // Passed by caller
    private readonly amountCents: Assisted<number> // Passed by caller
  ) {}
}

/** @assistedFactory */
export interface PaymentChargeJobFactory {
  create(orderId: string, amountCents: number): PaymentChargeJob;
}
```

<details>
<summary>Full runnable example (using @AssistedFactory abstract class &amp; consumer service)</summary>

```ts
import { type Assisted, AssistedFactory, Singleton } from '@sateen/cdi';

export interface PaymentGateway {
  charge(orderId: string, amountCents: number): Promise<string>;
}

export class PaymentChargeJob {
  public constructor(
    private readonly gateway: PaymentGateway,
    private readonly orderId: Assisted<string>,
    private readonly amountCents: Assisted<number>
  ) {}

  public execute(): Promise<string> {
    return this.gateway.charge(this.orderId, this.amountCents);
  }
}

@AssistedFactory()
export abstract class PaymentChargeJobFactory {
  public abstract create(orderId: string, amountCents: number): PaymentChargeJob;
}

@Singleton()
export class CheckoutService {
  public constructor(private readonly jobFactory: PaymentChargeJobFactory) {}

  public checkout(orderId: string, amountCents: number): Promise<string> {
    return this.jobFactory.create(orderId, amountCents).execute();
  }
}
```

</details>

### 5. Zero-XML `beans.json`, `@Profile(...)` & Bean Archives

`beans.json` (validated by `"$schema": "@sateen/cdi/beans.schema.json"`) serves both as your root deployment descriptor (`discoveryMode`, `profiles`, `alternatives`, `interceptors`, `decorators`, `exclude`, `roots`, `pruneUnreachable`) and as a cross-package Bean Archive marker for workspace and npm libraries. Pair with `@Profile('production')` or `@Profile('!prod')` to prune inactive beans before graph resolution for 100% tree-shaking.

```json
{
  "$schema": "@sateen/cdi/beans.schema.json",
  "discoveryMode": "smart",
  "profiles": ["production"],
  "alternatives": ["StripePaymentGateway"],
  "exclude": ["src/dev-fixtures/**"]
}
```

<details>
<summary>Full runnable example (@Profile positive/negated rules &amp; open CdiPluginConfigs)</summary>

```ts
import { Profile, Singleton } from '@sateen/cdi';

@Singleton()
@Profile('production')
export class LiveEmailSender implements EmailSender {
  public send(to: string, body: string): string { return `smtp:${to}:${body}`; }
}

@Singleton()
@Profile('!production')
export class ConsoleEmailSender implements EmailSender {
  public send(to: string, body: string): string { return `console:${to}:${body}`; }
}
```

When an installed `workspace:*` or npm package includes a `beans.json` at its root, Sateen automatically discovers its exported beans (or loads pre-parsed `cdi-spi.json` from `sateen build-spi` for decorator-erased `dist/` packages). Official and community plugins augment `CdiConfig['plugins']` via `declare module '@sateen/cdi/codegen' { interface CdiPluginConfigs { ... } }`.

</details>

---

## Configuration & API Surface

| Symbol / Option | Signature / Type | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `@Singleton()` / `@ApplicationScoped()` | Bean decorator | `'singleton'` | One shared instance per root `ContainerScope`, shared across child scopes. |
| `@Dependent()` | Bean decorator | `'dependent'` | Fresh instance per injection point, tied to the owning scope/instance lifecycle. |
| `@RequestScoped(options?)` | `ScopeOptions?: { proxy?: boolean; parent?: string }` | `'request'` | Standard JSR-365 request contextual scope. |
| `@SessionScoped(options?)` | `ScopeOptions?: { proxy?: boolean; parent?: string }` | `'session'` | Standard JSR-365 session contextual scope. |
| `@Scoped(scopeName)` | `(scopeName: string)` | — | Applies an ad-hoc custom contextual scope name. |
| `defineScope(scopeName, options?)` | `(name: string, options?: ScopeOptions)` | `proxy: false` | Creates a reusable scope decorator factory with optional normal-scope proxy and parent hierarchy. |
| `CdiExternals` | Marker base interface | — | Declares root external inputs synthesized onto `<Prefix>GeneratedExternals`. |
| `CdiScopeExternals<Scope>` | Marker base interface | — | Declares child-scope external inputs synthesized onto `<Prefix><Scope>ScopeExternals` and `beginScope`/`runScope`. |
| `Assisted<ParamType>` | Erased type alias (`ParamType`) | — | Marks constructor parameters supplied by an `@AssistedFactory()` caller. |
| `@AssistedFactory()` | Class decorator (`/** @assistedFactory */` on interfaces) | — | Synthesizes a factory binding for beans with `Assisted<T>` constructor parameters. |
| `@Profile(...profiles)` | `(...profiles: readonly string[])` | — | Activates a bean only when deployment profiles match (`'dev'`, `'!prod'`). |
| `beans.json` | `BeansJsonConfig` (`@sateen/cdi/beans.schema.json`) | — | Deployment descriptor & cross-package Bean Archive marker (`discoveryMode`, `profiles`, `alternatives`, `interceptors`, `decorators`, `exclude`, `roots`, `pruneUnreachable`). |

---

## Testing

Bind root or child-scope externals and activate `@Profile(...)` rules directly in `TestDeployment`:

```ts
import { TestDeployment } from '@sateen/test-harness';
import { expect, it } from 'vitest';
import { AuditConfig, RequestAuditLogger } from './request-audit';

it('isolates request-scoped beans and child externals', async () => {
  await using app = await TestDeployment.create()
    .addClasses(AuditConfig, RequestAuditLogger)
    .bindExternal('serviceName', 'billing-test')
    .withProfiles('test')
    .boot();

  const line = await app.runScope('request', { requestId: 'req-99' }, reqScope =>
    reqScope.get(RequestAuditLogger).format('Checked')
  );
  expect(line).toBe('[billing-test:req-99] Checked');
});
```

---

## Diagnostics & Common Pitfalls

| Code | Error Constant | Cause & Fix |
| :--- | :--- | :--- |
| `96504` | `CAPTIVE_DEPENDENCY` | A broader scope (`@Singleton` or parent scope) directly injects a narrower contextual bean or `CdiScopeExternals` slot. Wrap in `Provider<T>`, resolve from the child scope, or enable `{ proxy: true }` on `defineScope`. |
| `96515` | `UNKNOWN_SCOPE` | Resolving a bean from a child scope that is not active in the scope chain, or from an already-disposed scope. Open the matching scope via `beginScope` / `runScope`. |
| `96516` | `SCOPE_NOT_ACTIVE` | Accessing a `{ proxy: true }` normal-scoped bean outside an active `runScope` / `runInScope` block. Wrap execution in `container.runScope(name, fn)`. |
| `96517` | `CONFIGURATION_ERROR` | Empty scope/profile identifier or invalid `beans.json` configuration. Pass non-empty strings. |

---

## Under the Hood

<details>
<summary>How generated scopes, captive-scope checks, and CdiScopeExternals overloads work</summary>

1. **Captive-Scope Validation (`CaptiveScopeValidationPass`):** At compile time, Sateen traces every synchronous dependency edge (including transitively through `@Dependent` intermediaries) against the `scopeParents` hierarchy. Any edge from a broader scope to a narrower scope without `Provider<T>` or `{ proxy: true }` fails before code emission.
2. **Typed Scope Overloads:** When `CdiScopeExternals<'request'>` is detected, `ContainerSurfaceEmitter` omits those properties from root `AppGeneratedExternals`, emits `AppRequestScopeExternals` and `AppScopeExternalsMap`, and generates overloaded `beginScope('request', externals)` / `runScope('request', externals, fn)` signatures on `AppContainer`.
3. **Cache Invalidation:** `IncrementalContainerCompiler` hashes `profiles`, `alternatives`, `interceptors`, `decorators`, `exclude`, and `plugins` into the AST cache stamp so changing `beans.json` or `sateen.config.*` always triggers an accurate rebuild.

</details>

---

## Related Guides

- [Qualifiers, Alternatives, Providers & Multi-Bindings](./qualifiers-and-multibindings.md)
- [Programmatic Lookup (`Instance<T>`), Normal-Scope Proxies & Dynamic Plugins](./programmatic-lookup-and-proxies.md)
- [Lifecycle Hooks, `@Startup()` & Typed Events](./lifecycle-startup-and-events.md)
- [ServiceLoader, Cross-Package SPI & Build-Compatible Extensions](../architecture/spi-and-extensions.md)
