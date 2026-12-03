# @sateen/cdi

Compile-time JSR-365 / Jakarta CDI dependency injection container, AST validator, tree-shakable code generator, CLI, and bundler plugins for TypeScript. Wire plain interfaces and classes with zero reflection, zero `InjectionToken` boilerplate, and zero runtime dependencies.

[Quickstart Guide](../../docs/getting-started/quickstart.md) &nbsp;·&nbsp; [Feature Cookbook](../../docs/getting-started/feature-cookbook.md) &nbsp;·&nbsp; [Docs Hub](../../docs/README.md) &nbsp;·&nbsp; [Plugins Hub](../../docs/plugins.md) &nbsp;·&nbsp; [Apache-2.0](./LICENSE)

---

## Install

```bash
pnpm add @sateen/cdi
pnpm add -D @sateen/test-harness typescript
```

Bundled apps and libraries (Vite, Angular, React, Next.js, esbuild, tsup, Webpack) can install `@sateen/cdi` in `devDependencies` — your bundler inlines and tree-shakes the ~1 KB scope helper with zero runtime dependencies. For TypeScript 7.0 (`tsgo`), pair with `@sateen/lsp` and `@typescript/typescript6`.

## Quickstart

Declare a plain interface and implementation, run `npx sateen generate`, and boot the generated container with `await using`:

```ts
// src/payments.ts
import { PostConstruct, PreDestroy, Singleton } from '@sateen/cdi';

export interface PaymentGateway {
  charge(orderId: string, cents: number): string;
}

@Singleton()
export class StripeGateway implements PaymentGateway {
  public charge(orderId: string, cents: number): string {
    return `charged:${orderId}:${cents}`;
  }
}

@Singleton()
export class OrderService {
  public constructor(private readonly gateway: PaymentGateway) {}

  @PostConstruct()
  public init(): void {}

  @PreDestroy()
  public close(): void {}

  public checkout(orderId: string, cents: number): string {
    return this.gateway.charge(orderId, cents);
  }
}
```

```ts
// src/main.ts
import { bootstrapAppContainer } from './.cdi/index.gen';

await using app = await bootstrapAppContainer();
console.log(app.orderService.checkout('ord-42', 1999));
// Disposed automatically in reverse dependency order on block exit
```

## What's Included

- **Zero-Token Injection & Member Fields** — constructor parameters, `= inject()` initializers, `@Inject()` fields/methods, and plural arrays ([Injection Guide](../../docs/core-cdi/injection.md)).
- **Scopes, Externals & Assisted Factories** — `@Singleton`, `@ApplicationScoped`, `@Dependent`, `@RequestScoped`, `@SessionScoped`, `defineScope`, `CdiExternals`, `CdiScopeExternals`, `Assisted<T>`, and zero-XML `beans.json` ([Scopes Guide](../../docs/core-cdi/scopes-and-externals.md)).
- **Qualifiers, Alternatives & Multi-Bindings** — `@Named`, `@Qualifier`, `defineQualifier` (`@Nonbinding`), `@Any`, `@Default`, `@Primary`, `@Alternative`, `@Priority`, `@MapKey`, and `Provider<T>` ([Qualifiers Guide](../../docs/core-cdi/qualifiers-and-multibindings.md)).
- **Producers, Interceptors & Decorators** — `@Produces`, `@Disposes`, zero-proxy `MethodInterceptor` (`intercept` + `aroundConstruct`), `bindInterceptor`, and `@Decorator` + `Delegate<T>` ([Producers](../../docs/core-cdi/producers-and-disposers.md) · [AOP](../../docs/core-cdi/interceptors-and-decorators.md)).
- **Lifecycle, `@Startup` & Typed Events** — topological `@PostConstruct`, reverse `@PreDestroy`, phased `@Startup` / `defineStartup`, `EventEmitter<T>`, `@Observes`, `@ObservesAsync`, and `EventMetadata` ([Lifecycle & Events](../../docs/core-cdi/lifecycle-startup-and-events.md)).
- **Generics, 3-Tier `@Lazy` Code-Splitting & Programmatic Lookup** — open/closed generic specialization, `@Stereotype`, `@Specializes`, `@Typed`, `@Vetoed`, transparent `@Lazy()` proxies, consumer `Lazy<T>`, `AsyncProvider<T>`, `@ContainerRoot` slices, `Instance<T>`, `InjectionPoint`, normal-scope proxies, and dynamic runtime plugins ([Generics](../../docs/core-cdi/generics-and-bean-types.md) · [Lazy](../../docs/core-cdi/lazy-and-code-splitting.md) · [Lookup](../../docs/core-cdi/programmatic-lookup-and-proxies.md)).
- **Zero-Codegen Builder** — fluent `<2 KB` `CdiBuilder` with compile-time phantom `Missing` dependency checking and zero build step ([Builder Guide](../../docs/getting-started/zero-codegen-builder.md)).

## Exported Subpaths

| Subpath | Environment | Purpose |
| :--- | :--- | :--- |
| `@sateen/cdi` | Browser, Edge, Worker, Node (`"sideEffects": false`) | Core CDI decorators (scopes, qualifiers, lifecycle, `@Startup`, events, AOP, widened `@Lazy`), `define*` factories, `createLazyBeanProxy`, runtime scope helpers, and erased type contracts (`Lazy<T>`, `AsyncProvider<T>`) — see the [Docs Hub](../../docs/README.md). |
| `@sateen/cdi/builder` | Browser, Edge, Node (`"sideEffects": false`) | Zero-codegen fluent `CdiBuilder`, `BuiltScope`, `BuiltContainer`, and `dep` modifiers (`optional`, `provider`, `lazy`, `all`, `qualified`). |
| `@sateen/cdi/codegen` | Node / Build Tooling | Programmatic codegen (`generateContainer`, `checkContainerFreshness`, `watchContainer`), `defineConfig`, incremental compiler, SPI builder, and `CdiExtension` APIs. |
| `@sateen/cdi/bundler` | Vite, Rollup, esbuild, tsup, Webpack 5 | `sateenPlugin`, `sateenEsbuildPlugin`, and `sateenWebpackPlugin`. |
| `@sateen/cdi/cli` | Node CLI (`sateen` binary) | `runCli` powering `sateen generate`, `sateen check`, `sateen watch`, and `sateen build-spi`. |
| `@sateen/cdi/ts-plugin` | `tsserver` & `@sateen/lsp` | `createSateenLanguageServicePlugin`, `CdiIdeDiagnosticsSession`, `CDI_DIAGNOSTIC_CODES`, and `CDI_SUPPORTED_CODE_FIX_CODES`. |
| `@sateen/cdi/beans.schema.json` | JSON Editors & IDEs | JSON Schema for `beans.json` deployment descriptors (`"$schema": "@sateen/cdi/beans.schema.json"`). |

## Documentation

- [Getting Started & Zero-Config Setup](../../docs/getting-started/quickstart.md)
- [Documentation Hub](../../docs/README.md) · [Plugins Hub](../../docs/plugins.md)
- [License](./LICENSE)
