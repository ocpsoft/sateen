---
title: ServiceLoader, Cross-Package SPI & Build-Compatible Extensions
group: Architecture & Reference
description: Publish cross-package cdi-spi.json manifests, wire unannotated third-party SDKs with cdi.services.json, and extend compilation with Jakarta CDI 4.0-style CdiExtension hooks.
---

# ServiceLoader, Cross-Package SPI & Build-Compatible Extensions

Expose reusable library beans across packages, bind unannotated third-party SDK classes without wrapper boilerplate, and enforce custom compile-time architectural rules—all at build time with zero runtime reflection and full tree-shaking.

[Cross-Package SPI](#1-cross-package-spi-manifests-sateen-build-spi--cdi-spijson) &nbsp;·&nbsp; [Multi-Subpath Exports](#2-multi-subpath-domain-libraries-packagejson-exports) &nbsp;·&nbsp; [ServiceLoader](#3-declarative-serviceloader-cdiservicesjson) &nbsp;·&nbsp; [Build Extensions](#4-build-compatible-extensions-cdiextension) &nbsp;·&nbsp; [Testing in TestDeployment](#5-testing-spi--extensions-in-testdeployment)

[Docs Hub](../README.md) &nbsp;·&nbsp; [Plugins Hub](../plugins.md) &nbsp;·&nbsp; [Incremental Codegen](./incremental-codegen.md)

---

## 1. Cross-Package SPI Manifests (`sateen build-spi` & `cdi-spi.json`)

Library and plugin packages pre-compile an AST summary of their exported beans, interfaces, `@Decorator` wrappers, `MethodInterceptor` bindings, `@Produces`/`@Disposes` factories, custom scopes, stereotypes, qualifiers, and `CdiExternals` into `cdi-spi.json`:

```bash
npx sateen build-spi --output dist/cdi-spi.json
```

Reference the generated manifest in `package.json` (or ship a `beans.json` Bean Archive marker):

```json
{
  "name": "@acme/stripe-cdi-plugin",
  "cdi": "./dist/cdi-spi.json",
  "files": ["dist", "src"]
}
```

When a consuming app installs the package in `dependencies` or `peerDependencies` (or in `devDependencies` for `@sateen/plugin-*`, `sateen-plugin-*`, or `@scope/sateen-plugin-*` packages) and runs `sateen generate`, `ExtensionPipelineRunner` auto-discovers `cdi-spi.json` in `node_modules` and emits clean package-level `import` (and dynamic `await import(...)` for `@Lazy()`) statements. Set `autoDiscoverPackages: false` and pass explicit `spiPackages` in `sateen.config.ts` when strict allow-listing is preferred.

<details>
<summary>Programmatic SPI compilation (generateSpiManifest)</summary>

```ts
import { generateSpiManifest } from '@sateen/cdi/codegen';

const result = generateSpiManifest({
  rootDir: process.cwd(),
  scan: ['src'],
  output: 'dist/cdi-spi.json'
});
console.log(result.packageName, result.classCount, result.interfaceCount);
```

</details>

## 2. Multi-Subpath Domain Libraries (`package.json` `"exports"`)

Shared monorepo libraries often expose multiple clean subpaths (`@acme/commerce/billing`, `@acme/commerce/payment`) instead of one monolithic barrel. When `sateen build-spi` runs, `PackageExportsMapper` inspects every `"exports"` entry and records per-subpath AST summaries (`subpathSummaries`) inside `cdi-spi.json`:

```json
{
  "name": "@acme/commerce",
  "cdi": "./dist/cdi-spi.json",
  "exports": {
    ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" },
    "./billing": { "types": "./dist/billing/index.d.ts", "import": "./dist/billing/index.js" },
    "./payment": { "types": "./dist/payment/index.d.ts", "import": "./dist/payment/index.js" }
  }
}
```

Consumers import naturally from any subpath while all subpaths participate in the same unified `ContainerScope`, and generated `.cdi/chunks/*.gen.ts` modules emit clean subpath imports (`from '@acme/commerce/billing'`) without ever reaching into `dist/`.

## 3. Declarative ServiceLoader (`cdi.services.json`)

Wire third-party npm SDK classes (or unannotated local legacy classes) without modifying their source by declaring `cdi.services.json` at the project root or passing `services` in `CdiConfig`:

```json
{
  "services": [
    {
      "implementation": "LegacySmtpClient",
      "from": "@vendor/legacy-mailer",
      "provides": [{ "typeName": "EmailSender", "from": "./src/contracts" }],
      "scope": "singleton",
      "dependencies": [{ "paramName": "smtpHost", "typeName": "string", "qualifier": "smtpHost" }]
    }
  ]
}
```

### `ServiceProviderDescriptor` Reference

| Field | Type | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `implementation` | `string` | *(required)* | Exported class name (supports dotted namespaces like `'VendorNs.SmtpClient'`). |
| `from` | `string` | *(required)* | Package specifier (`'@vendor/sdk'`) or relative module path (`'./src/legacy'`). |
| `provides` | `readonly (string \| { typeName, from? })[]` | — | Interfaces or base classes satisfied by this provider. |
| `scope` | `BeanScope` | `'singleton'` | Target CDI scope (`'singleton'`, `'dependent'`, or custom scope). |
| `qualifier` | `QualifierFilter` | — | Optional `@Named` string, structured `QualifierRecord`, or stacked qualifier array. |
| `mapKey` | `MapKeyValue` | — | Optional `@MapKey` primitive key for `ReadonlyMap<K, V>` multi-bindings. |
| `primary` / `alternative` / `priority` | `boolean` / `boolean` / `number` | `false` / `false` / `0` | Standard JSR-365 disambiguation metadata. |
| `lazy` | `boolean` | `false` | Marks the provider `@Lazy()` for dynamic `await import(...)` code-splitting. |
| `dependencies` | `readonly ServiceProviderDependencyDescriptor[]` | — | Explicit constructor parameters (`paramName?`, `typeName`, `from?`, `qualifier?`, `optional?`, `kind`: `'single' \| 'provider' \| 'asyncProvider' \| 'collection' \| 'event' \| 'instance'`). |

## 4. Build-Compatible Extensions (`CdiExtension`)

Modeled on Jakarta CDI 4.0 `BuildCompatibleExtension`, `CdiExtension` runs purely at compile and `TestDeployment` assembly time across three phases (`discovery`, `enhancement`, `validation`) with zero runtime overhead. Packages declaring `"cdiExtension": "./dist/codegen.cjs"` in `package.json` and exporting `createAutoDiscoveredCdiExtension(context)` are discovered automatically alongside explicit `extensions` in `sateen.config.ts`.

```ts
import { type CdiExtension, defineConfig } from '@sateen/cdi/codegen';

const billingAuditExtension: CdiExtension = {
  name: 'billing-audit-pointcut',
  enhancement(ctx) {
    for (const bean of ctx.findBeans(b => b.filePath.includes('/billing/'))) {
      bean.addMethodInterceptor(/^(charge|refund)/, 'BillingAuditInterceptor');
    }
  }
};

export default defineConfig({ extensions: [billingAuditExtension] });
```

<details>
<summary>Full runnable example (all 3 CdiExtension phases: discovery, enhancement & validation)</summary>

```ts
import { type CdiExtension, defineConfig } from '@sateen/cdi/codegen';

const platformPolicyExtension: CdiExtension = {
  name: 'acme-platform-policy',

  // Phase 1: Register SPI packages, externals, or third-party service providers
  discovery(ctx) {
    ctx.registerExternal({ name: 'regionCode', typeName: 'string', qualifier: 'regionCode' });
    ctx.registerServiceProvider({
      implementation: 'CloudMetricsExporter',
      from: '@acme/cloud-telemetry',
      scope: 'singleton',
      lazy: true
    });
  },

  // Phase 2: Inspect and mutate discovered bean metadata before graph resolution
  enhancement(ctx) {
    for (const bean of ctx.findBeans(b => b.className.endsWith('LegacyRepository'))) {
      bean.veto();
    }
    for (const bean of ctx.findBeans(b => b.className.endsWith('CanaryGateway'))) {
      bean.setScope('singleton');
      bean.markAlternative(500);
    }
    for (const bean of ctx.findBeans(b => b.filePath.includes('/billing/'))) {
      bean.addMethodInterceptor(/^(charge|refund)/, 'BillingAuditInterceptor', {
        from: './src/telemetry/billing-audit-interceptor',
        optionsExpression: "{ channel: 'pci' }"
      });
    }
  },

  // Phase 3: Inspect the resolved ValidatedBeanGraph and report span-aware IDE errors
  validation(ctx) {
    for (const bean of ctx.graph.beans.values()) {
      if (bean.readableName.includes('DebugOnly')) {
        ctx.addDeploymentError(`Bean '${bean.readableName}' must not be deployed in production.`, {
          code: 'CONFIGURATION_ERROR'
        });
      }
    }
  }
};

export default defineConfig({
  extensions: [platformPolicyExtension]
});
```

</details>

### `CdiExtension` Phase Contracts

| Phase | Context Methods & Properties | Notes |
| :--- | :--- | :--- |
| `discovery(ctx)` | `registerServiceProvider`, `registerExternal`, `loadSpiPackage`, `rootDir`, `outputPath`, `plugins`, `readOnlyCheck`, `fileOverlays` | Runs before SPI loading and bean graph indexing. |
| `enhancement(ctx)` | `getBeans()`, `findBeans(predicate)` -> `MutableBeanMetadata` (`veto`, `setScope`, `setQualifier`, `setMapKey`, `markPrimary`, `markAlternative`, `setPriority`, `markLazy`, `addInterceptor`, `addMethodInterceptor`) | Mutates parsed bean metadata cleanly without editing source files on disk. |
| `validation(ctx)` | `graph`, `addDeploymentError(msg, { code?, location?, relatedLocations? })`, `rootDir`, `outputPath`, `containerPrefix`, `importExtension`, `prefersJsExtension`, `plugins`, `readOnlyCheck`, `fileOverlays`, `parsedFiles`, `resolver` | Enforces architectural invariants and emits companion files (skipping disk writes when `readOnlyCheck === true`). |

## 5. Testing SPI & Extensions in `TestDeployment`

Test SPI manifests, service providers, and custom `CdiExtension` rules directly in memory via `.addSpiPackages(...)`, `.addServiceProviders(...)`, and `.addExtensions(...)`:

```ts
import { TestDeployment } from '@sateen/test-harness';
import { InvoiceCalculator } from '../src/invoice-calculator';

await using deployment = await TestDeployment.create()
  .addClasses(InvoiceCalculator)
  .addSpiPackages('@acme/tax-spi')
  .addServiceProviders({
    implementation: 'EuroFormatter',
    from: '@vendor/currency-fmt',
    provides: ['CurrencyFormatter'],
    scope: 'singleton'
  })
  .addExtensions({
    name: 'verify-topology',
    validation(ctx) {
      if (ctx.graph.beans.size < 3) {
        ctx.addDeploymentError('Expected tax and currency providers in slice.');
      }
    }
  })
  .boot();

expect(deployment.get(InvoiceCalculator).total(100, 'DE')).toBe('EUR 119.00');
```

## Related Guides

- [Official Plugins & Custom Plugin Authoring](../plugins.md)
- [Scopes, Externals, Assisted Injection & `beans.json`](../core-cdi/scopes-and-externals.md)
- [Incremental Codegen, HMR & Monorepo Scale](./incremental-codegen.md)
- [In-Container Testing with `TestDeployment`](../testing/test-deployment.md)
