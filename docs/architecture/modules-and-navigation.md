---
title: ES Modules, Namespaces, instanceof & IDE Navigation
group: Architecture & Reference
description: How Sateen resolves ES module barrels and TypeScript namespaces, preserves instanceof semantics across interceptors and decorators, and supports direct F12 Go-to-Definition.
---

# ES Modules, Namespaces, `instanceof` & IDE Navigation

`@sateen/cdi` traces symbols cleanly across ES module barrels (`export *`, `export * as`), nested TypeScript `namespace` declarations, and aliased imports while preserving predictable `instanceof` behavior and one-click IDE "Go to Definition" (`F12` / `Cmd+Click`) into real `.ts` sources.

[ESM Barrels](#1-es-module-namespace-imports--barrel-re-exports) &nbsp;·&nbsp; [TypeScript Namespaces](#2-typescript-namespace-declarations) &nbsp;·&nbsp; [`instanceof` Semantics](#3-decorator-vs-useinterceptor-and-instanceof-behavior) &nbsp;·&nbsp; [IDE Navigation](#4-source-maps--ide-go-to-definition-f12)

[Docs Hub](../README.md) &nbsp;·&nbsp; [Interceptors & Decorators](../core-cdi/interceptors-and-decorators.md) &nbsp;·&nbsp; [IDE & LSP](../tooling/ide-and-lsp.md)

---

## 1. ES Module Namespace Imports & Barrel Re-Exports

`WorkspaceModuleResolver` and `TsAstSourceParser` follow arbitrary chains of named imports, aliased re-exports (`export { A as B }`), wildcard barrels (`export * from './sub'`), and namespace barrels (`export * as Billing from './billing'`). Every `@sateen/cdi` decorator, helper, and erased type works identically whether imported directly or via `import * as cdi from '@sateen/cdi'`.

```ts
import * as cdi from '@sateen/cdi';
import * as Domain from './domain'; // re-exports `export * as Billing from './billing'`

@cdi.Singleton()
@cdi.UseInterceptor(Domain.Billing.AuditInterceptor, { tag: 'STRIPE' })
export class StripeGateway extends Domain.Billing.BaseGateway<Domain.Billing.Invoice> {
  private readonly prefix = cdi.inject<string>();
  public override charge(invoice: Domain.Billing.Invoice): string {
    return `${this.prefix}:${invoice.id}`;
  }
}
```

## 2. TypeScript `namespace` Declarations

Both nested (`export namespace Commerce { export namespace Eu { ... } }`) and dotted (`export namespace Billing.Tax { ... }`) TypeScript namespaces are supported end-to-end in `sateen generate` and `TestDeployment`.

```ts
export namespace Commerce {
  export interface PricingRule { apply(cents: number): number; }

  export namespace Eu {
    @Singleton()
    export class VatPricingRule implements PricingRule {
      public apply(cents: number): number { return Math.round(cents * 1.2); }
    }
  }
}
```

<details>
<summary>Full runnable example (nested namespaces with @Decorator, @Lazy & TestDeployment)</summary>

```ts
import { Decorator, type Delegate, Lazy, Singleton } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';

export namespace Commerce {
  export interface PricingRule {
    apply(cents: number): number;
  }

  export namespace Eu {
    @Singleton()
    export class VatPricingRule implements PricingRule {
      public apply(cents: number): number {
        return Math.round(cents * 1.2);
      }
    }

    @Lazy()
    @Singleton()
    export class LazyCustomsTariff {
      public dutyFor(cents: number): number {
        return Math.round(cents * 0.05);
      }
    }
  }

  @Decorator()
  export class RoundingPricingDecorator implements PricingRule {
    public constructor(private readonly inner: Delegate<PricingRule>) {}

    public apply(cents: number): number {
      return this.inner.apply(cents) + 1;
    }
  }
}

await using deployment = await TestDeployment.create()
  .addClasses(Commerce.Eu.VatPricingRule, Commerce.RoundingPricingDecorator)
  .boot();

const rule = deployment.getByName<Commerce.PricingRule>('Commerce.PricingRule');
console.log(rule.apply(100)); // 121
```

- **Lexical Inner Resolution:** Inside `namespace Commerce`, sibling symbols (`PricingRule`, `Eu.VatPricingRule`) resolve without repeating the outer `Commerce.` prefix.
- **Root-Namespace Imports:** Generated `.gen.ts` modules import the top-level namespace (`import { Commerce } from './commerce'`) and reference nested constructors (`new Commerce.Eu.VatPricingRule()`) or lazy chunks (`(await import('./commerce')).Commerce.Eu.LazyCustomsTariff`).

</details>

## 3. `@Decorator()` vs. `@UseInterceptor()` and `instanceof` Behavior

| Mechanism | Runtime Strategy | `instanceof ConcreteImpl` |
| :--- | :--- | :--- |
| **`@UseInterceptor` / `bindInterceptor`** | Emits a synthetic subclass (`class StripeGateway$Intercepted extends StripeGateway`) | **`true`** — prototype chain inherits directly from `StripeGateway`. |
| **`@Decorator()` + `Delegate<Interface>`** | Wraps interface / supertype injection points (`new RetryDecorator(delegate)`) per JSR-365 §8.1 | **`false`** when injected by `Interface` (outer object is `RetryDecorator`); **`true`** when injected directly by `ConcreteImpl`. |

Follow JSR-365 best practices by coding consumers against interfaces (`PaymentGateway`) rather than `instanceof ConcreteImpl`, and use `@UseInterceptor` whenever cross-cutting behavior must preserve concrete `instanceof` identity.

## 4. Source Maps & IDE Go-to-Definition (`F12`)

- **Declaration Maps (`.d.ts.map`) & Source Maps (`.js.map`):** Publishable `@sateen/*` packages ship `declarationMap: true`, `sourceMap: true`, and `src/` so jumping to definition on `@Singleton`, `inject`, `TestDeployment`, or `CdiExtension` opens the real TypeScript implementation.
- **`@see {@link ...}` Links in Generated Containers:** Generated container properties (`readonly checkoutService: CheckoutService`) and `resolve<Bean>(scope)` / `resolve<Bean>Async(scope)` functions include `/** @see {@link TargetSymbol} */` tags so hovering or pressing `F12` jumps straight to your domain declaration.

## Related Guides

- [Method Interceptors & Interface Decorators](../core-cdi/interceptors-and-decorators.md)
- [Incremental Codegen, HMR & Monorepo Scale](./incremental-codegen.md)
- [ServiceLoader, Cross-Package SPI & Build-Compatible Extensions](./spi-and-extensions.md)
