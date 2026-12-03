# `@sateen/plugin-react` Rules

Follow these rules when integrating `@sateen/cdi` with React 18/19 applications and React Testing Library:

1. **Never Move Local Component UI State into CDI (Proportionality Gate)**:
   - Keep local UI state, form inputs, toggles, refs, and derived view values in React hooks (`useState`, `useReducer`, `useRef`, `useMemo`)—only wire shared domain services, I/O clients, caches, and scoped workflows through Sateen beans.

2. **Manage Root & `<StrictMode>`-Safe Subtree Scopes**:
   - Provide the root `ContainerScope` (or `{ scope }` container facade) once via `<CdiScopeProvider scope={scope} disposeOnUnmount>`.
   - Isolate per-tab, per-modal, or per-route state with `<CdiChildScope name="panel" externals={{ panelId }}>` backed by `@Scoped('panel')` beans and `@PreDestroy()` cleanup. Both providers are `<StrictMode>`-safe and shallow-compare `externals`.
   - Never pass `ContainerScope` down through props as a Service Locator; call `useCdiScope()` inside event handlers or custom hooks only when invoking generated resolvers or `evictLazyBeanCache`.

3. **Resolve Eager Beans with `useBean` & `@Lazy()` Chunks with `useLazyBean`**:
   - Prefer generated resolver functions (`useBean(resolveOrderRepository)`) for optimal tree-shaking; pass `bindings` on `<CdiScopeProvider>` only when resolving `defineContract<T>` tokens or class constructors with optional qualifiers.
   - Resolve `@Lazy()` dynamic chunks inside `<Suspense>` via `useLazyBean(resolvePdfExporterAsync)`—calling sync `useBean(...)` on an async-only `@Lazy()` binding throws `CONFIGURATION_ERROR` (`96517`), and calling hooks outside `<CdiScopeProvider>` throws `SCOPE_NOT_ACTIVE` (`96516`).
   - Pair `<Suspense>` with an Error Boundary that calls `evictLazyBeanCache(scope, target?, qualifier?)` on retry.

4. **Test with `createTestDeploymentWrapper` (Zero Mocks)**:
   - Boot a real `TestDeployment` with stateful `@Alternative()` fakes and pass `wrapper: createTestDeploymentWrapper(deployment, { scopeName?, externals? })` from `@sateen/plugin-react/testing` to `render(...)`—never `vi.mock()`, `jest.mock()`, or hand-rolled React Context mocks.

See [Package README](../README.md) and [React Integration Guide](../docs/guide.md) for full examples.
