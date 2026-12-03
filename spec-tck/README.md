# `@sateen/spec-tck`

JSR-365-style **Specification Technology Compatibility Kit (TCK)** for `@sateen`.

Enforces a hard **100% statement, 100% branch, 100% function, and 100% line coverage threshold** across `@sateen/cdi` and `@sateen/test-harness` using `@vitest/coverage-v8` without mocks, spies, or coverage-ignore comments.

## Specification Suites

1. `tck-managed-beans.test.ts` — Unordered constructor injection of interfaces, concrete classes, unannotated concrete classes, transitive supertypes, optional dependencies, and barrel re-exports.
2. `tck-scopes-and-contexts.test.ts` — `@Singleton`, `@ApplicationScoped`, `@Dependent`, user-defined `defineScope(...)` / `@Scoped(...)` child contexts, overrides, and post-dispose guards.
3. `tck-typesafe-resolution.test.ts` — `Named<T, Q>` / `@Named(Q)`, `@Primary`, `@Alternative` + `@Priority`, `Provider<T>` cycle breaking, `readonly T[]` multi-bindings, and `CdiExternals`.
4. `tck-interceptors-and-decorators.test.ts` — `@AroundInvoke`-style `MethodInterceptor<Opts>`, `bindInterceptor` overloads, `@UseInterceptor`, DI inside interceptors, bottom-to-top stacking, and `@Decorator` + `Delegate<T>` chains.
5. `tck-lifecycle-and-events.test.ts` — Topological `@PostConstruct`, reverse-order `@PreDestroy` + `Symbol.asyncDispose` (`await using`), and `@Observes` + `EventEmitter<T>` sync/async delivery.
6. `tck-deployment-validation.test.ts` — All compile-time `CdiDeploymentError` failure codes (`MISSING_BINDING`, `AMBIGUOUS_BINDING`, `DUPLICATE_QUALIFIER`, `CIRCULAR_DEPENDENCY`, `CAPTIVE_DEPENDENCY`, `INVALID_DECORATOR`, `INVALID_INTERCEPTOR_TARGET`, `SECURITY_BOUNDARY_VIOLATION`, `UNKNOWN_SCOPE`).
7. `tck-compiler-and-treeshaking.test.ts` — TC39 Stage 3 decorators, `experimentalDecorators: true`, `--erasableSyntaxOnly` JSDoc tags, `verbatimModuleSyntax: true`, `noImplicitOverride: true`, `node16` `.js` extensions, CLI, Vite/esbuild plugins, and `esbuild` bundle tree-shaking verification.
8. `tck-syntax-archive-and-watch.test.ts` — AST syntax breadth, circular barrels, path security boundaries, deterministic file-watcher rebuilds, and exhaustive `TestDeployment` builder behaviors.

## Running the TCK

```bash
pnpm verify
```
