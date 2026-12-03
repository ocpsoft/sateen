# `@sateen/example`

Reference sample application demonstrating `@sateen/cdi` and `@sateen/test-harness` on a multi-module commerce checkout domain.

[Docs Hub](../../docs/README.md) &nbsp;·&nbsp; [Quickstart](../../docs/getting-started/quickstart.md) &nbsp;·&nbsp; [Migration Guide](../../docs/getting-started/migration.md) &nbsp;·&nbsp; [Project README](../../README.md)

---

## Features Demonstrated

- **Interface & Multi-Binding Injection** (`src/contracts.ts`, `src/checkout-service.ts`): `PaymentGateway` (`@Primary` + `@Named('sandbox')`) and `readonly PricingRule[]` ordered by `@Priority`.
- **Unannotated Concrete Class Injection** (`src/pricing-and-tax.ts`): `TaxCalculator` has zero decorators and is automatically injected into `CheckoutService` as `@Dependent` along with its own `Named<number, 'taxBasisPoints'>` external input.
- **Custom User-Defined Scope** (`src/scopes.ts`): `export const RequestScoped = defineScope('request')` isolating `RequestContext` and `CheckoutRequestHandler` per request via `await using req = container.beginScope('request')`.
- **Method Interceptors & Interface Decorators** (`src/interceptors.ts`, `src/gateways-and-cache.ts`): `@Audited({ action: 'checkout.submit' })` backed by `AuditMethodInterceptor` (with constructor-injected `AuditLogStore`) and `IdempotentPaymentDecorator` wrapping `Delegate<PaymentGateway>`.
- **Lifecycle & Events**: `@PostConstruct` / `@PreDestroy` + `await using` (`Symbol.asyncDispose`) on `StripePaymentGateway`, and `EventEmitter<OrderCompletedEvent>` → `@Observes()` on `OrderAnalyticsObserver`.
- **Parameterized & Open Generic Injection** (`src/contracts.ts`, `src/repositories-and-exports.ts`): Closed `ReceiptRepository implements EntityRepository<CheckoutReceipt>` backed by open generic `MemoryEntityCache<EntityType> implements EntityCache<EntityType>`.
- **Constructor-less Member Injection (`= inject()`)** (`src/repositories-and-exports.ts`): `OrderHistoryFacade` and `ReceiptRepository` wire collaborators via `= inject()` without constructors or `!` assertions, unit-tested without a container via `withInjectedMembers`.
- **Declarative Third-Party ServiceLoader** (`cdi.services.json`, `src/legacy-compliance-sdk.ts`): Wires unannotated `LegacyTradeSanctionsScreener` into `InternationalCompliance.CustomsScreener` without modifying its source.
- **Lazy Beans & Bundler Code-Splitting (`@Lazy()` + `AsyncProvider<T>`)** (`src/repositories-and-exports.ts`, `tests/example.integration.test.ts`): `LazyReceiptPdfExporter` is marked `@Lazy()` and loaded dynamically on demand via `AsyncProvider<ReceiptPdfExporter>`, verified with `esbuild` `splitting: true` to emit into a separate async chunk.
- **`TestDeployment` Slice Tests & Tree-Shaking** (`tests/example.integration.test.ts`): Replaces `StripePaymentGateway` with an inline unannotated `FakePaymentGateway` in `TestDeployment`, and proves `esbuild` drops `UnusedBackofficeReportBean` and `StripePaymentGateway` when bundling `resolveTaxCalculator`.

## Commands

```bash
pnpm codegen        # Emit modular container chunks under src/.cdi/ (index.gen.ts, chunks/, slices/)
pnpm codegen:check  # Verify generated src/.cdi/ artifacts are up to date
pnpm test           # Run integration, TestDeployment, and esbuild tree-shaking tests
pnpm verify         # Run codegen, Biome check, tsc --noEmit (app + spec), Vitest, and tsup build
```
