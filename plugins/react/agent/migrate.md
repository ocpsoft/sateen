# Strangler-Fig Migration Playbook: `@sateen/plugin-react`

Adopt `@sateen/cdi` and `@sateen/plugin-react` incrementally inside an existing React 18/19 app—strangling module-global singletons and prop-drilled service contexts without rewriting React UI state.

## Leave Untouched

Do **not** move the following into Sateen beans:
- Local component state (`useState`, `useReducer`, `useRef`, `useMemo`), controlled form inputs, modals' open/closed flags, and DOM refs.
- Pure presentational components, design-system primitives, and stateless formatting helpers.
- Routing state and server-state cache hooks (such as TanStack Query / SWR) that already manage UI fetching cleanly—inject Sateen API clients underneath those hooks instead of replacing them.

## Phase 1: Mount `<CdiScopeProvider>` at the App Root

1. Create a single initial domain bean module and run `npx sateen generate`.
2. Boot the root scope once and wrap the application tree in `<CdiScopeProvider scope={scope} disposeOnUnmount>` alongside existing React Context providers:

```tsx
import { CdiScopeProvider } from '@sateen/plugin-react';
import { type ReactNode, useMemo } from 'react';
import { createAppScope } from './.cdi/index.gen';

export function AppRoot({ children }: { readonly children: ReactNode }) {
  const scope = useMemo(() => createAppScope({ apiOrigin: 'https://api.example.com' }), []);
  return (
    <CdiScopeProvider scope={scope} disposeOnUnmount>
      {children}
    </CdiScopeProvider>
  );
}
```

## Phase 2: Strangle Module Singletons & Service Contexts Slice by Slice

1. Pick one ad-hoc module singleton (`export const orderApi = new OrderApi()`) or service-carrying React Context and move it into a `@Singleton()` Sateen bean behind a narrow interface when a test or implementation seam is needed.
2. Replace direct singleton imports in components with tree-shakable `useBean(resolveOrderRepository)` (or `useBean(PaymentGateway)` with `defineContract<T>` + `bindings`).
3. Lock each migrated component in React Testing Library with `createTestDeploymentWrapper(deployment)` and stateful `@Alternative()` fakes—removing `vi.mock()` / `jest.mock()` module mocks as you go:

```tsx
import { createTestDeploymentWrapper } from '@sateen/plugin-react/testing';
import { TestDeployment } from '@sateen/test-harness';
import { render } from '@testing-library/react';

await using deployment = await TestDeployment.create()
  .addClasses(OrderRepository)
  .addAlternatives(FakePaymentGateway)
  .boot();

render(<OrderPanel />, {
  wrapper: createTestDeploymentWrapper(deployment, { scopeName: 'panel', externals: { panelId: 'orders' } })
});
```

## Phase 3: Subtree Lifecycles & `<Suspense>` Lazy Chunks

1. Replace manual `useEffect` setup/teardown stores for tabs, editors, or drawers with `<CdiChildScope name="panel" externals={{ panelId }}>` paired with `@Scoped('panel')` beans and `@PreDestroy()` cleanup.
2. Mark heavy browser-side services (PDF/CSV exporters, parsers) `@Lazy()`, resolve them inside `<Suspense>` with `useLazyBean(resolvePdfExporterAsync)`, and wire an Error Boundary calling `evictLazyBeanCache(scope, resolvePdfExporterAsync)` on retry.

## Verification Gate

- Verify components pass under React `<StrictMode>` without premature scope disposal, zero `96516` / `96517` errors, and green React Testing Library suites.
- Reference: [Package README](../README.md) · [React Integration Guide](../docs/guide.md)
