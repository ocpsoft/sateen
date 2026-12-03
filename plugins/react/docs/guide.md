---
title: React Integration Guide
group: Official Plugins
description: Connect framework-free @sateen/cdi containers to React 18/19 with <StrictMode>-safe scopes, synchronous useBean, <Suspense>-integrated useLazyBean, and TestDeployment testing.
---

# React Integration (`@sateen/plugin-react`)

Connect framework-free `@sateen/cdi` containers to React 18/19 component trees without coupling your domain services to React context or custom provider boilerplate. `@sateen/plugin-react` provides `<StrictMode>`-safe root and child scope components, tree-shakable `useBean(...)`, `<Suspense>`-integrated `useLazyBean(...)`, and a runner-agnostic `TestDeployment` test wrapper.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../README.md) &nbsp;·&nbsp; [Plugins Hub](../../../docs/plugins.md) &nbsp;·&nbsp; [Docs Hub](../../../docs/README.md)

---

## Quickstart

Install `@sateen/plugin-react` alongside `@sateen/cdi`:

```bash
pnpm add @sateen/cdi @sateen/plugin-react
pnpm add -D @sateen/test-harness typescript
```

Boot a generated container scope, provide it to your tree with `<CdiScopeProvider>` (`disposeOnUnmount` invokes `@PreDestroy()` / `@Disposes()` cleanup when the root unmounts), isolate subtree state with `<CdiChildScope>`, and resolve beans with `useBean` and `useLazyBean`:

```tsx
import { CdiChildScope, CdiScopeProvider, useBean, useLazyBean } from '@sateen/plugin-react';
import { Suspense, useMemo } from 'react';
import { createAppScope, resolveOrderRepository, resolvePdfExporterAsync } from './.cdi/index.gen';

export function App() {
  const scope = useMemo(() => createAppScope({ apiOrigin: 'https://api.example.com' }), []);

  return (
    <CdiScopeProvider scope={scope} disposeOnUnmount>
      <CdiChildScope name="panel" externals={{ panelId: 'orders' }}>
        <OrderPanel />
      </CdiChildScope>
    </CdiScopeProvider>
  );
}

function OrderPanel() {
  const orders = useBean(resolveOrderRepository);

  return (
    <section>
      <h2>{orders.count()} orders</h2>
      <Suspense fallback={<p>Loading PDF exporter...</p>}>
        <ExportButton />
      </Suspense>
    </section>
  );
}

function ExportButton() {
  const exporter = useLazyBean(resolvePdfExporterAsync);
  return (
    <button type="button" onClick={() => exporter.render('ord-1')}>
      Export PDF
    </button>
  );
}
```

---

## Core Patterns

### 1. Root and Subtree Scopes

Wrap your app root in `<CdiScopeProvider scope={...}>`—it accepts a generated `ContainerScope`, a container facade (`{ scope }`), or a custom `ReactCdiBridge`. Nest `<CdiChildScope name="..." externals={...}>` around tabs, modals, or routes to create isolated contextual scopes whose `@PreDestroy()` and `@Disposes()` hooks run deterministically on unmount or when `externals` shallow-change.

```tsx
<CdiScopeProvider scope={rootScope} disposeOnUnmount>
  <CdiChildScope name="panel" externals={{ panelId }}>
    <OrderPanel />
  </CdiChildScope>
</CdiScopeProvider>
```

<details>
<summary>Full runnable example (StrictMode-safe child scope with externals change and external disposal)</summary>

```tsx
import { type CdiScopeExternals, PreDestroy, Scoped } from '@sateen/cdi';
import { CdiChildScope, CdiScopeProvider, useBean } from '@sateen/plugin-react';
import { StrictMode, useState } from 'react';
import { createAppScope, resolvePanelDraftStore } from './.cdi/index.gen';

export interface PanelScopeExternals extends CdiScopeExternals<'panel'> {
  readonly panelId: string;
}

@Scoped('panel')
export class PanelDraftStore {
  public constructor(public readonly panelId: string) {}

  @PreDestroy()
  public close(): void {
    // Disposes automatically when <CdiChildScope> unmounts or panelId changes
  }
}

const appScope = createAppScope({ apiOrigin: 'https://api.example.com' });

export function WorkspaceShell() {
  const [panelId, setPanelId] = useState('orders');

  return (
    <StrictMode>
      <CdiScopeProvider scope={appScope}>
        <button type="button" onClick={() => setPanelId('invoices')}>
          Switch Panel
        </button>
        <CdiChildScope name="panel" externals={{ panelId }}>
          <PanelHeader />
        </CdiChildScope>
      </CdiScopeProvider>
    </StrictMode>
  );
}

function PanelHeader() {
  const store = useBean(resolvePanelDraftStore);
  return <h2>Active panel: {store.panelId}</h2>;
}

// When managing root lifecycle outside React (disposeOnUnmount defaults to false):
// await appScope.dispose();
```

Both `<CdiScopeProvider disposeOnUnmount>` and `<CdiChildScope>` defer disposal through a microtask mount check, so React 18/19 `<StrictMode>` simulated unmount/remount cycles never prematurely dispose live scopes. `<CdiChildScope>` compares `externals` with `shallowEqualExternals` (`Object.is` per own key), so inline JSX object literals (`externals={{ panelId }}`) remain stable across unrelated parent re-renders.

</details>

### 2. Synchronous Resolution with `useBean`

Pass a tree-shakable generated resolver `(scope) => T` directly to `useBean(...)` for optimal dead-code elimination, or supply a `bindings` table on `<CdiScopeProvider>` to resolve `defineContract<T>` tokens, class constructors, or canonical contract names with optional qualifiers. Synchronous `@PostConstruct()` initializers flush automatically before `useBean` returns.

```tsx
// Tree-shakable generated resolver (zero bindings table needed):
const orders = useBean(resolveOrderRepository);

// Token / contract lookup with optional qualifier (via <CdiScopeProvider bindings={...}> or TestDeployment):
const gateway = useBean(PaymentGateway);
const sandboxGateway = useBean(PaymentGateway, 'sandbox');
```

<details>
<summary>Full runnable example (static bindings table with defineContract and qualifiers)</summary>

```tsx
import { defineContract } from '@sateen/cdi';
import { CdiScopeProvider, type ReactCdiBindingEntry, useBean } from '@sateen/plugin-react';
import {
  type AppScope,
  createAppScope,
  resolvePaymentGateway,
  resolveSandboxPaymentGateway
} from './.cdi/index.gen';

export interface PaymentGateway {
  charge(accountId: string, amountCents: number): string;
}
export const PaymentGateway = defineContract<PaymentGateway>('PaymentGateway');

const bindings: readonly ReactCdiBindingEntry<AppScope>[] = [
  { token: PaymentGateway, name: 'PaymentGateway', resolve: resolvePaymentGateway },
  {
    token: PaymentGateway,
    name: 'PaymentGateway',
    qualifier: 'sandbox',
    resolve: resolveSandboxPaymentGateway
  }
];

const appScope = createAppScope({ apiOrigin: 'https://api.example.com' });

export function BillingRoot() {
  return (
    <CdiScopeProvider scope={appScope} bindings={bindings} disposeOnUnmount>
      <ChargeButton />
    </CdiScopeProvider>
  );
}

function ChargeButton() {
  const gateway = useBean(PaymentGateway);
  const sandbox = useBean(PaymentGateway, 'sandbox');
  return (
    <div>
      <button type="button" onClick={() => gateway.charge('acct-1', 2500)}>Pay</button>
      <button type="button" onClick={() => sandbox.charge('acct-1', 2500)}>Test Pay</button>
    </div>
  );
}
```

</details>

### 3. Lazy Code Splitting with Suspense and Error Boundaries

Resolve `@Lazy()` dynamic chunks inside React `<Suspense>` using `useLazyBean(...)`. The hook caches settled promises per `(scope, target, qualifier)` in a scope-keyed `WeakMap` so subsequent re-renders read synchronously without re-suspending; if a chunk fails to load, call `evictLazyBeanCache(scope, target?, qualifier?)` inside an Error Boundary retry handler to clear the rejected entry and re-attempt loading.

```tsx
function ExportButton() {
  const exporter = useLazyBean(resolvePdfExporterAsync);
  return <button type="button" onClick={() => exporter.render('ord-1')}>Export PDF</button>;
}

// Inside an Error Boundary reset handler:
// evictLazyBeanCache(scope, resolvePdfExporterAsync);
```

<details>
<summary>Full runnable example (Suspense + Error Boundary retry with evictLazyBeanCache)</summary>

```tsx
import { evictLazyBeanCache, useCdiScope, useLazyBean } from '@sateen/plugin-react';
import { Component, type ReactNode, Suspense } from 'react';
import { resolvePdfExporterAsync } from './.cdi/index.gen';

class LazyRetryBoundary extends Component<
  { readonly onRetry: () => void; readonly children: ReactNode },
  { readonly failed: boolean }
> {
  public override state = { failed: false };

  public static getDerivedStateFromError(): { readonly failed: boolean } {
    return { failed: true };
  }

  public override render(): ReactNode {
    if (this.state.failed) {
      return (
        <button
          type="button"
          onClick={() => {
            this.props.onRetry();
            this.setState({ failed: false });
          }}
        >
          Retry PDF chunk
        </button>
      );
    }
    return this.props.children;
  }
}

export function PdfExportSection() {
  const scope = useCdiScope();
  return (
    <LazyRetryBoundary onRetry={() => evictLazyBeanCache(scope, resolvePdfExporterAsync)}>
      <Suspense fallback={<p>Loading PDF exporter...</p>}>
        <PdfExportAction />
      </Suspense>
    </LazyRetryBoundary>
  );
}

function PdfExportAction() {
  const exporter = useLazyBean(resolvePdfExporterAsync);
  return (
    <button type="button" onClick={() => exporter.render('ord-1')}>
      Download PDF
    </button>
  );
}
```

</details>

### 4. Direct Scope Access with `useCdiScope`

Call `useCdiScope<ExternalsType, OverridesType>()` when you need the active `ContainerScope` directly—for example, to trigger `evictLazyBeanCache(scope)`, fire scoped events, or invoke generated resolvers inside event handlers without subscribing to component render hooks.

```tsx
function RefreshButton() {
  const scope = useCdiScope();
  const handleExport = async () => {
    const exporter = await resolvePdfExporterAsync(scope);
    exporter.render('ord-1');
  };
  return <button type="button" onClick={() => void handleExport()}>Export on Click</button>;
}
```

---

## Configuration & API Surface

### `@sateen/plugin-react` Exports

| Symbol | Kind | Options / Signature & Defaults | Purpose |
| :--- | :--- | :--- | :--- |
| `CdiScopeProvider` | Component | `scope: ReactScopeInput`, `bindings?: ReactCdiBindingEntry[]`, `disposeOnUnmount?: boolean` (default `false`), `children?` | Provides a root or parent CDI scope to descendant components. |
| `CdiChildScope` | Component | `name: string`, `externals?: Readonly<Record<string, unknown>>`, `children?` | Opens a `<StrictMode>`-safe contextual child scope; recreates and disposes when `name`, parent bridge, or shallow `externals` change. |
| `useBean` | Hook | `useBean(resolver)` or `useBean(token, qualifier?)` | Synchronously resolves a generated resolver, `CdiContract<T>`, class constructor, or contract name and flushes sync `@PostConstruct()` hooks. |
| `useLazyBean` | Hook | `useLazyBean(asyncResolver)` or `useLazyBean(token, qualifier?)` | Resolves a `@Lazy()` bean inside React `<Suspense>`, caching promises per `(scope, target, qualifier)`. |
| `useCdiScope` | Hook | `useCdiScope<ExternalsType, OverridesType>()` | Returns the nearest active `ContainerScope` from React context. |
| `evictLazyBeanCache` | Function | `(scopeOrContainer, target?, qualifier?) => void` | Clears cached `useLazyBean` promises (all entries for the scope, all qualifiers for `target`, or a single `(target, qualifier)` pair). |
| `ContainerScopeReactBridge` | Class | `new ContainerScopeReactBridge(scope, bindings?)` | Default `ReactCdiBridge` implementation over a `ContainerScope` and optional binding table. |
| `toReactCdiBridge` | Function | `(input: ReactScopeInput, bindings?) => ReactCdiBridge` | Normalizes a `ContainerScope`, `{ scope }` container facade, or `ReactCdiBridge`. |
| `requireReactCdiBridge` | Function | `() => ReactCdiBridge` | Reads the active bridge from React context or throws `SCOPE_NOT_ACTIVE`. |
| `shallowEqualExternals` | Function | `(left, right) => boolean` | Shallow `Object.is` own-property comparator used by `<CdiChildScope>`. |
| `isPlainBeanResolverFunction` | Function | `(target) => target is SyncBeanResolver \| AsyncBeanResolver` | Distinguishes plain resolver functions from ES `class` constructors and `CdiContract` tokens. |

### `@sateen/plugin-react/testing` Exports

| Symbol | Kind | Options / Signature & Defaults | Purpose |
| :--- | :--- | :--- | :--- |
| `createTestDeploymentWrapper` | Function | `(deployment: TestDeployment, options?: { scopeName?: string; externals?: Record<string, unknown> }) => FC<TestDeploymentWrapperProps>` | Creates a reusable React Testing Library `wrapper` component backed by a live `TestDeployment` (optionally opening an initial `<CdiChildScope>`). |
| `TestDeploymentReactBridge` | Class | `new TestDeploymentReactBridge(target: TestDeploymentReactLookupTarget)` | `ReactCdiBridge` implementation backed by a `TestDeployment` or child `ScopedTestContext`. |

---

## Testing

Use `createTestDeploymentWrapper(deployment, options?)` from `@sateen/plugin-react/testing` with `@testing-library/react` across Vitest and Jest—no `vi.mock()` or `jest.mock()` stubs required.

```tsx
await using deployment = await TestDeployment.create()
  .addClasses(OrderRepository)
  .addAlternatives(FakePaymentGateway)
  .boot();

render(<OrderPanel />, {
  wrapper: createTestDeploymentWrapper(deployment, { scopeName: 'panel', externals: { panelId: 'orders' } })
});
```

<details>
<summary>Full runnable example (Vitest / Jest component test with FakePaymentGateway and disposal)</summary>

```tsx
import { Alternative, defineContract, PreDestroy, Singleton } from '@sateen/cdi';
import { useBean } from '@sateen/plugin-react';
import { createTestDeploymentWrapper } from '@sateen/plugin-react/testing';
import { TestDeployment } from '@sateen/test-harness';
import { render, screen } from '@testing-library/react';

export interface PaymentGateway {
  status(): string;
}
export const PaymentGateway = defineContract<PaymentGateway>('PaymentGateway');

@Singleton()
@Alternative()
class FakePaymentGateway implements PaymentGateway {
  public disposed = false;

  public status(): string {
    return 'fake-ready';
  }

  @PreDestroy()
  public close(): void {
    this.disposed = true;
  }
}

function StatusBadge() {
  const gateway = useBean(PaymentGateway);
  return <h2>{gateway.status()}</h2>;
}

it('renders StatusBadge using FakePaymentGateway and disposes cleanly', async () => {
  await using deployment = await TestDeployment.create()
    .addAlternatives(FakePaymentGateway)
    .boot();

  render(<StatusBadge />, { wrapper: createTestDeploymentWrapper(deployment) });
  expect(screen.getByRole('heading').textContent).toBe('fake-ready');
});
```

Because `TestDeploymentReactBridge` delegates token lookups directly to `deployment.get(...)` / `deployment.getAsync(...)` and generated resolver functions directly to `deployment.scope`, components written with either `useBean(Contract)` or `useBean(resolveOrderRepository)` work identically in tests without a manual `bindings` array.

</details>

---

## Diagnostics & Common Pitfalls

| Code | Error Code | Cause | Fix |
| :--- | :--- | :--- | :--- |
| `96516` | `SCOPE_NOT_ACTIVE` | Calling `useBean`, `useLazyBean`, `useCdiScope`, or `<CdiChildScope>` outside any `<CdiScopeProvider>` or `createTestDeploymentWrapper(deployment)`. | Wrap the component tree in `<CdiScopeProvider scope={...}>` (or pass `wrapper: createTestDeploymentWrapper(deployment)` in tests). |
| `96501` | `MISSING_BINDING` | Passing a `CdiContract`, class constructor, or contract name to `useBean` / `useLazyBean` that is not registered in `<CdiScopeProvider bindings={...}>` (or in the `TestDeployment`). | Pass the generated resolver function directly (`useBean(resolveOrderRepository)`), register the entry in `bindings`, or add the bean to `TestDeployment`. |
| `96517` | `CONFIGURATION_ERROR` | Resolving an async-only `@Lazy()` binding with synchronous `useBean(...)`, or passing a `scope` prop to `<CdiScopeProvider>` that does not expose an active `ContainerScope`. | Resolve `@Lazy()` beans inside `<Suspense>` with `useLazyBean(...)`, and pass a valid `ContainerScope`, `{ scope }` facade, or `ReactCdiBridge`. |

---

## Under the Hood

<details>
<summary>How StrictMode-safe disposal, resolver detection, and WeakMap Suspense caching work</summary>

1. **`<StrictMode>`-safe microtask disposal**: React 18/19 `<StrictMode>` mounts, unmounts, and immediately re-mounts effects in development. Both `<CdiScopeProvider disposeOnUnmount>` and `<CdiChildScope>` flip an internal `mounted` flag to `false` in the effect cleanup and schedule `queueMicrotask(() => { if (!mounted) void bridge.dispose(); })`. On a simulated remount, React runs the setup effect synchronously before the microtask executes, leaving the live scope untouched; on a real unmount, `dispose()` runs deterministically in reverse instantiation order.
2. **Zero-copy resolver detection (`isPlainBeanResolverFunction`)**: Per ECMA-262, ES `class` constructors have a non-writable `.prototype` descriptor whereas arrow functions and generated `function resolveX(scope)` resolvers do not. `ContainerScopeReactBridge` and `TestDeploymentReactBridge` use this check (plus `readContractMetadata`) to distinguish generated resolvers from class constructors and `CdiContract` tokens with zero runtime overhead.
3. **Scope-owned `<Suspense>` cache**: `useLazyBean` stores promise records inside a `WeakMap` keyed by `bridge.scope`, then by `target`, then by canonicalized `qualifier`. When a `<CdiChildScope>` unmounts and is garbage-collected, its lazy cache entries are reclaimed automatically without memory leaks.
4. **Shallow `externals` stability**: `<CdiChildScope>` compares `externals` with `shallowEqualExternals` (`Object.is` across own keys) so passing inline object literals (`externals={{ panelId }}`) does not tear down and recreate the child scope when an unrelated parent state changes.

</details>

---

## Related Guides

- [Lazy Beans & Code Splitting](../../../docs/core-cdi/lazy-and-code-splitting.md)
- [Scopes & Externals](../../../docs/core-cdi/scopes-and-externals.md)
- [Testing with `TestDeployment`](../../../docs/testing/test-deployment.md)
- [Official Plugins Hub](../../../docs/plugins.md)
- [Documentation Hub](../../../docs/README.md)
