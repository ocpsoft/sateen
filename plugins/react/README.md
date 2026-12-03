# @sateen/plugin-react

Connect framework-free `@sateen/cdi` dependency graphs to React 18/19 component trees with `<StrictMode>`-safe contextual scopes, synchronous `useBean(...)`, `<Suspense>`-integrated `useLazyBean(...)`, and runner-agnostic `TestDeployment` testing.

[Full Guide](./docs/guide.md) &nbsp;·&nbsp; [Plugins Hub](../../docs/plugins.md) &nbsp;·&nbsp; [Docs Hub](../../docs/README.md) &nbsp;·&nbsp; [Apache-2.0](./LICENSE)

---

## Install

```bash
pnpm add @sateen/cdi @sateen/plugin-react
pnpm add -D @sateen/test-harness typescript
```

Peer dependencies: `react >=18.0.0`, `@sateen/cdi` (plus optional `@sateen/test-harness` for `createTestDeploymentWrapper`).

## Quickstart

Boot a generated container scope, provide it with `<CdiScopeProvider>` (`disposeOnUnmount` tears down `@PreDestroy` / `@Disposes` hooks cleanly), isolate subtree state with `<CdiChildScope>`, and resolve eager or `@Lazy()` beans with `useBean` and `useLazyBean`:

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
  return <button type="button" onClick={() => exporter.render('ord-1')}>Export PDF</button>;
}
```

## What's Included

- **Root & `<StrictMode>`-safe child scopes** — provide a `ContainerScope`, container facade, or custom `ReactCdiBridge` with `<CdiScopeProvider>`, and create per-tab, per-modal, or per-route subtrees with `<CdiChildScope>` ([Root & Subtree Scopes](./docs/guide.md#1-root-and-subtree-scopes)).
- **Tree-shakable `useBean` & contract lookups** — resolve generated `(scope) => T` functions directly for optimal bundle shaking, or bind `defineContract<T>` / class tokens via `bindings` ([Synchronous Resolution](./docs/guide.md#2-synchronous-resolution-with-usebean)).
- **Native `<Suspense>` & Error Boundary retries** — load `@Lazy()` dynamic chunks with `useLazyBean(...)` and retry failed chunk loads with `evictLazyBeanCache(...)` ([Lazy Loading & Suspense](./docs/guide.md#3-lazy-code-splitting-with-suspense-and-error-boundaries)).
- **Direct scope access (`useCdiScope`)** — read the active `ContainerScope` in event handlers or custom hooks ([Direct Scope Access](./docs/guide.md#4-direct-scope-access-with-usecdiscope)).
- **Runner-agnostic `TestDeployment` testing** — wrap components under test with `createTestDeploymentWrapper(deployment, options?)` in Vitest or Jest with zero `vi.mock()` / `jest.mock()` calls ([Testing](./docs/guide.md#testing)).

## Exported Subpaths

| Subpath | Purpose |
| :--- | :--- |
| `@sateen/plugin-react` | React context providers (`CdiScopeProvider`, `CdiChildScope`), hooks (`useBean`, `useLazyBean`, `useCdiScope`), cache eviction (`evictLazyBeanCache`), and bridge primitives (`ContainerScopeReactBridge`, `toReactCdiBridge`, `requireReactCdiBridge`, `shallowEqualExternals`, `isPlainBeanResolverFunction`). |
| `@sateen/plugin-react/testing` | Runner-agnostic `TestDeployment` wrapper (`createTestDeploymentWrapper`, `TestDeploymentReactBridge`) for React Testing Library across Vitest and Jest. |

## Documentation

- [React Integration Guide](./docs/guide.md)
- [Official Plugins Hub](../../docs/plugins.md)
- [Documentation Hub](../../docs/README.md)
- [Apache-2.0 License](./LICENSE)
