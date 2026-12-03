# `@sateen/plugin-resilience` Rules

Follow these rules when adding fault-tolerance policies and checked error channels to `@sateen/cdi` beans:

1. **Decorate Unreliable External I/O Seams Only (Proportionality Gate)**:
   - Apply `@Retry`, `@Timeout`, `@CircuitBreaker`, `@Fallback`, and `Throws<ReturnType, ErrorUnion>` only at external/unreliable boundaries (HTTP/RPC upstreams, databases, queues, third-party SDKs, storage I/O).
   - Never decorate pure in-memory helpers, deterministic validators, or non-idempotent writes lacking idempotency keys—retrying internal bugs masks defects and amplifies load.

2. **Preserve Outside-In Decorator Stacking & `Result` Parity**:
   - Stack resilience decorators outside-in: `@Fallback` outermost → `@CircuitBreaker` → `@Retry` → `@Timeout` innermost, so each attempt has its own deadline, repeated failures trip the circuit, and final/open-circuit errors degrade cleanly.
   - Model expected domain failures with `Result<V, E>` (`ok`, `err`, `isOk`, `isErr`, `unwrapOr`, `trySync`, `tryAsync`), setting `mode: 'result'` on `@Timeout` / `@CircuitBreaker` when returning `ErrResult` instead of throwing `ResilienceTimeoutError` / `CircuitBreakerOpenError`.
   - Apply resilience decorators only to public methods of CDI-managed beans (`INVALID_INTERCEPTOR_TARGET` `96507`), and always supply a handler or valid sibling `fallbackMethod` on `@Fallback` (`CONFIGURATION_ERROR` `96517`).

3. **Use Opt-In Checked `Throws<R, E>` Where Callers Must Handle Failures**:
   - Brand boundary contracts with erased `Throws<ReturnType, ErrorUnion>` (or `/** @throws {E} */`) and enable compile-time/IDE `UNHANDLED_THROWS` (`96519`) enforcement via `"plugins": { "resilience": { "enabled": true } }` in `beans.json` / `sateen.config.json`.
   - Always `await` async calls inside `try/catch`, chain `.catch(...)`, wrap with `tryAsync(...)`, or guard with `@Fallback(...)` to satisfy `96519`.

4. **Test Policies Instantly with `VirtualResilienceClock` (Zero Sleeps / Zero Mocks)**:
   - Subclass `@Vetoed()` `VirtualResilienceClock` (and `InMemoryCircuitBreakerRegistry` when asserting breaker snapshots) as `@Singleton()` beans in `TestDeployment`—never use real `setTimeout` waits or `vi.mock()`.

See [Package README](../README.md) and [Resilience & Checked `@throws` Guide](../docs/guide.md) for full examples.
