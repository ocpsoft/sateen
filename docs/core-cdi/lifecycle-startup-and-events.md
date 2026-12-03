---
title: Lifecycle Hooks, @Startup & Typed Events
group: Core CDI
description: Orchestrate topological @PostConstruct, reverse @PreDestroy, phased @Startup() and defineStartup() tasks, AsyncDisposable teardown, and typed @Observes / @ObservesAsync events.
---

# Lifecycle Hooks, `@Startup()`, `AsyncDisposable` & Typed Events

Sateen manages asynchronous initialization (`@PostConstruct`), reverse-order shutdown (`@PreDestroy` + `await using`), phased startup activation (`@Startup` + `defineStartup`), and strongly-typed in-process event buses (`EventEmitter<T>`, `@Observes`, `@ObservesAsync`, `EventMetadata`) with zero runtime overhead when unused.

[Quickstart](#quickstart) &nbsp;·&nbsp; [Core Patterns](#core-patterns) &nbsp;·&nbsp; [API & Options](#configuration--api-surface) &nbsp;·&nbsp; [Testing](#testing) &nbsp;·&nbsp; [Diagnostics](#diagnostics--common-pitfalls) &nbsp;·&nbsp; [Under the Hood](#under-the-hood)

[Package README](../../packages/cdi/README.md) &nbsp;·&nbsp; [Docs Hub](../README.md) &nbsp;·&nbsp; [Plugins Hub](../plugins.md)

---

## Quickstart

Combine `@PostConstruct()`, `@PreDestroy()`, and `@Startup()` with `await using app = await bootstrapAppContainer()` so startup hooks run in topological/`@Priority` order and teardown runs in strict reverse order automatically:

```ts
// src/database.ts
import { PostConstruct, PreDestroy, Priority, Singleton, Startup } from '@sateen/cdi';

@Singleton()
@Priority(200)
@Startup()
export class DatabasePool {
  public connected = false;

  @PostConstruct()
  public async connect(): Promise<void> {
    // Runs before bootstrapAppContainer() resolves and before dependent beans initialize
    this.connected = true;
  }

  @PreDestroy()
  public async close(): Promise<void> {
    // Runs in reverse dependency order when the container disposes
    this.connected = false;
  }
}
```

```ts
// src/main.ts
import { bootstrapAppContainer } from './.cdi/index.gen';

await using app = await bootstrapAppContainer();
console.log('Pool ready:', app.databasePool.connected);
// Exiting `await using` awaits app.dispose() even if an exception is thrown.
```

---

## Core Patterns

```text
Scope Hierarchy (parent -> child)         Container Lifecycle & @Startup()
---------------------------------         --------------------------------
+--------------------------------+        1. bootstrapAppContainer()
| App / Singleton                |             |
|  @Singleton @ApplicationScoped |             v
+---------------+----------------+        2. 'blocking' @Startup() phase
                |                            (awaited: @Priority desc +
                v                             topological @PostConstruct)
+--------------------------------+             |
| Session / Route                |             v  [container ready]
|  @SessionScoped @RouteScoped   |        3. Deferred @Lazy() phases
+---------------+----------------+           - 'background' / 'idle'
                |                            - onEvent / defineStartup()
                v                              |
+--------------------------------+             v  [dispose() / await using]
| Request / Component            |        4. Teardown (abortSignal cancels
|  @RequestScoped                |           pending tasks) -> reverse-order
|  @ComponentScoped              |           @PreDestroy() & @Disposes()
+--------------------------------+
  (@Dependent lives with owner)
```

### 1. Topological `@PostConstruct()`, Reverse `@PreDestroy()` & `AsyncDisposable`

Both generated `AppContainer` and `ContainerScope` implement TC39 `AsyncDisposable` (`[Symbol.asyncDispose]()`). Resolving from an already-disposed scope fails immediately with `UNKNOWN_SCOPE` (`96515`), and concurrent `getOrCreateAsync` calls isolate `@PostConstruct()` queues per activation—automatically rolling back and running `@PreDestroy()` if `dispose()` begins mid-`await`.

```ts
{
  await using app = await bootstrapAppContainer(externals);
  await app.orderService.processPending();
} // <- app.dispose() runs every @PreDestroy() & @Disposes() in reverse creation order
```

### 2. Built-In `@Startup()` Phases (`'blocking'`, `'background'`, `'idle'`) & `onEvent`

While `@PostConstruct()` initializes a bean *when first resolved*, `@Startup(options?)` controls *when* the container proactively activates a managed class or `@Produces()` member. Use `@Priority(n)` (higher runs earlier) to order tasks, and pair non-blocking phases (`'background'`, `'idle'`, `delayMs`, or `onEvent`) with `@Lazy()` so deferred warmups stay in separate code-split chunks.

```ts
@Singleton() @Priority(200) @Startup()
export class SchemaMigrator { /* 'blocking' (default): awaited during bootstrapAppContainer() */ }

@Singleton() @Lazy() @Priority(100) @Startup({ phase: 'idle', delayMs: 50, timeoutMs: 500 })
export class SearchIndexWarmup { /* requestIdleCallback with timer fallback, cancelled on dispose */ }

@Singleton() @Lazy() @Startup({ phase: 'background', onEvent: OrderPlaced })
export class TelemetryExporter { /* lazily loaded & activated on first OrderPlaced event */ }
```

<details>
<summary>Full runnable example (built-in phases, child-scope @Startup &amp; startupMode control)</summary>

```ts
import {
  Lazy,
  PostConstruct,
  Priority,
  SessionScoped,
  Singleton,
  Startup
} from '@sateen/cdi';

export class OrderPlaced {
  public constructor(public readonly orderId: string) {}
}

@Singleton()
@Priority(200)
@Startup()
export class DatabaseMigrationRunner {
  @PostConstruct()
  public async migrate(): Promise<void> {}
}

@Singleton()
@Lazy()
@Priority(100)
@Startup({ phase: 'idle', delayMs: 50, timeoutMs: 500 })
export class SearchIndexWarmup {
  @PostConstruct()
  public async hydrateIndex(): Promise<void> {}
}

@Singleton()
@Lazy()
@Startup({ phase: 'background', onEvent: OrderPlaced })
export class TelemetryExporter {
  @PostConstruct()
  public async connectSink(): Promise<void> {}
}

// Child-scope @Startup(): scheduled automatically when a 'session' scope is created
@SessionScoped()
@Lazy()
@Startup({ phase: 'background', delayMs: 25 })
export class SessionPreferencesWarmup {
  @PostConstruct()
  public async loadPreferences(): Promise<void> {}
}
```

```ts
// Control startup execution policy at bootstrap and flush specific phases on demand:
import { bootstrapAppContainer } from './.cdi/index.gen';

await using app = await bootstrapAppContainer(undefined, undefined, { startupMode: 'blocking' });
// 'blocking' tasks completed; 'idle' / 'background' tasks are deferred until flushed:
await app.runStartupTasks({ phase: 'idle' });
await app.runStartupTasks({ beanName: 'TelemetryExporter' });
```

</details>

### 3. Custom Typed Startup Phases (`defineStartup` & `StartupPhaseHandler`)

Extend startup orchestration without editing container internals by declaring a typed decorator factory with `defineStartup<Spec>(phase, options?)` and binding a `@MapKey(phase)` `StartupPhaseHandler<Spec>` bean. Bind an optional `StartupErrorHandler` bean to capture non-blocking startup failures centrally.

```ts
export const BudgetedWarmup = defineStartup<{ readonly budgetMs: number }>('budgeted');

@Singleton() @MapKey('budgeted')
export class BudgetedPhaseHandler implements StartupPhaseHandler<{ readonly budgetMs: number }> {
  public async schedule(tasks: readonly StartupTask<{ readonly budgetMs: number }>[], ctx: StartupPhaseContext) {
    for (const task of tasks) { if (!ctx.signal.aborted) await task.activate(); }
  }
}
```

<details>
<summary>Full runnable example (defineStartup with defaults, StartupPhaseHandler &amp; StartupErrorHandler)</summary>

```ts
import {
  defineStartup,
  Lazy,
  MapKey,
  Singleton,
  type StartupErrorHandler,
  type StartupPhaseContext,
  type StartupPhaseHandler,
  type StartupTask
} from '@sateen/cdi';

export type BudgetedWarmupSpec = {
  readonly budgetMs: number;
  readonly critical?: boolean;
};

export const BudgetedWarmup = defineStartup<BudgetedWarmupSpec>('budgeted', {
  defaults: { critical: false }
});

@Singleton()
@MapKey('budgeted')
export class BudgetedWarmupPhaseHandler implements StartupPhaseHandler<BudgetedWarmupSpec> {
  public async schedule(
    tasks: readonly StartupTask<BudgetedWarmupSpec>[],
    context: StartupPhaseContext
  ): Promise<void> {
    for (const task of tasks) {
      if (context.signal.aborted) {
        return;
      }
      try {
        await task.activate();
      } catch (error) {
        context.reportError(task, error);
      }
    }
  }
}

@Singleton()
export class AuditStartupErrorHandler implements StartupErrorHandler {
  public handleStartupError(error: unknown, task: StartupTask): void {
    console.error(`[startup:${task.phase}] ${task.beanName} failed`, error);
  }
}

@Singleton()
@Lazy()
@BudgetedWarmup({ budgetMs: 120 })
export class InvoiceTemplateWarmup {}
```

</details>

### 4. Strongly-Typed Events (`EventEmitter<T>`, `@Observes`, `@ObservesAsync` & `EventMetadata`)

Inject `EventEmitter<EventType>` to broadcast typed payloads without untyped string event names. `fire()` notifies **exclusively** synchronous `@Observes()` methods, while `await fireAsync()` notifies **exclusively** asynchronous `@ObservesAsync()` methods in descending `@Priority(n)` order (higher runs earlier; method-level `@Priority` overrides class-level `@Priority`), aggregating multiple async rejections into a standard `AggregateError`.

```ts
@Singleton()
export class OrderService {
  public constructor(private readonly events: EventEmitter<OrderPlaced>) {}
  public async place(orderId: string): Promise<void> {
    this.events.fire({ orderId });
    await this.events.select('public').fireAsync({ orderId });
  }
}
```

<details>
<summary>Full runnable example (@Observes IF_EXISTS, @ObservesAsync, EventMetadata &amp; extra DI parameters)</summary>

```ts
import {
  type EventEmitter,
  type EventMetadata,
  type Named,
  Observes,
  ObservesAsync,
  Priority,
  Singleton
} from '@sateen/cdi';

export type OrderPlaced = {
  readonly orderId: string;
  readonly accountId: string;
};

@Singleton()
export class MetricsClient {
  public async increment(metric: string): Promise<void> {
    void metric;
  }
}

@Singleton()
export class OrderSearchIndexer {
  // Runs ONLY on fire() and ONLY if OrderSearchIndexer already exists in scope (scope.hasInstance)
  @Observes({ reception: 'IF_EXISTS' })
  @Priority(200)
  public onWarmRefresh(event: OrderPlaced, meta: EventMetadata): void {
    void [event.orderId, meta.channel, meta.qualifiers];
  }

  // Runs ONLY on fireAsync(); extra parameters after the payload (including EventMetadata) are DI-injected
  @ObservesAsync()
  @Priority(100)
  public async onPublicOrderAsync(
    event: Named<OrderPlaced, 'public'>,
    meta: EventMetadata,
    metrics: MetricsClient
  ): Promise<void> {
    await metrics.increment(`event.${meta.channel}`);
    void event.orderId;
  }
}

@Singleton()
export class OrderPublishService {
  public constructor(private readonly events: EventEmitter<OrderPlaced>) {}

  public async publish(orderId: string, accountId: string): Promise<void> {
    this.events.fire({ orderId, accountId });
    await this.events.select('public').fireAsync({ orderId, accountId });
  }
}
```

**JSR-365 Chapter 10 highlights:**
- `emitter.select(...)` accepts event subclass constructors, `CdiContract` tokens, `@Named` strings, or structured `QualifierRecord` objects (e.g., `this.events.select(PriorityOrderEvent, { region: 'eu' })`).
- `EventMetadata` exposes `{ channel, qualifiers, injectionPoint? }`.
- Firing a concrete event class notifies observers of that class and all its base classes and implemented interfaces whose qualifiers are a subset of the fired qualifiers.

</details>

---

## Configuration & API Surface

### Lifecycle & `@Startup` Contracts (`@sateen/cdi`)

| Symbol / Option | Type / Signature | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `@PostConstruct()` | Method decorator | — | Runs sync/async initialization in topological dependency order. |
| `@PreDestroy()` | Method decorator | — | Runs sync/async cleanup in strict reverse instantiation order on `dispose()`. |
| `@Startup(options?)` | `StartupOptions`: `{ phase?, delayMs?, timeoutMs?, onEvent?, eagerBundle? }` | `phase: 'blocking'` | Proactively activates a scoped bean or `@Produces()` member (`@Priority(n)` controls descending order). |
| `defineStartup<Spec>(phase, options?)` | `{ defaults?, eagerBundle? }` | — | Creates a strongly-typed custom startup decorator bound to a `@MapKey(phase)` `StartupPhaseHandler<Spec>`. |
| `StartupExecutionMode` | `'all' \| 'blocking' \| 'none'` | `'all'` (`'blocking'` in `TestDeployment`) | Controls which phases auto-run on `bootstrapAppContainer(..., { startupMode })` / `CdiBuilder.boot({ startupMode })`. |
| `StartupPhaseHandler<OptionsType>` | `schedule(tasks: readonly StartupTask<OptionsType>[], context: StartupPhaseContext)` | — | Custom scheduler bound via `@MapKey(phase)` honoring `context.signal` (`scope.abortSignal`) and `context.reportError`. |
| `StartupErrorHandler` | `handleStartupError(error: unknown, task: StartupTask): void` | — | Optional managed bean invoked when a non-blocking startup task fails. |
| `app.runStartupTasks(filter?)` / `runScopeStartupTasks(scope, filter?)` | `StartupRunFilter`: `{ phase?: string; beanName?: string }` | — | Deterministically executes and awaits matching startup tasks on a root or child scope. |
| `createStartupCoordinator(config)` | `StartupCoordinatorConfig`: `{ tasks, phaseHandlers?, resolveErrorHandler?, onUnhandledError?, maxBackgroundConcurrency? }` | `maxBackgroundConcurrency: 2` | Low-level tree-shakable coordinator used by generated `register<Prefix>Startup`. |

### Typed Event Contracts (`@sateen/cdi`)

| Symbol | Signature / Members | Purpose |
| :--- | :--- | :--- |
| `EventEmitter<PayloadType>` | `fire(event)`, `fireAsync(event)`, `select(...subtypesOrQualifiers)` | Strongly-typed event broadcaster with runtime subtype & qualifier narrowing. |
| `@Observes(options?)` | `ObserveOptions`: `{ reception?: 'ALWAYS' \| 'IF_EXISTS'; event?: InjectableToken \| string }` | Synchronous observer invoked on `fire()` (ordered by descending `@Priority(n)`). |
| `@ObservesAsync(options?)` | `ObserveOptions`: `{ reception?: 'ALWAYS' \| 'IF_EXISTS'; event?: InjectableToken \| string }` | Asynchronous observer invoked on `fireAsync()` (ordered by descending `@Priority(n)`). |
| `EventMetadata` | `{ readonly channel: string; readonly qualifiers: readonly string[]; readonly injectionPoint?: InjectionPoint }` | Contextual event metadata injectable into `@Observes()` / `@ObservesAsync()` methods. |

---

## Testing

`TestDeployment` defaults `startupMode` to `'blocking'` so unit tests deterministically await blocking startup without leaking background timers, and lets you flush deferred phases or fire events on demand:

```ts
import { TestDeployment } from '@sateen/test-harness';
import { expect, it } from 'vitest';
import { DatabasePool } from './database';
import { SearchIndexWarmup } from './warmup';

it('runs blocking startup on boot and flushes deferred phases deterministically', async () => {
  await using app = await TestDeployment.create({ startupMode: 'blocking' })
    .addClasses(DatabasePool, SearchIndexWarmup)
    .boot();

  expect(app.get(DatabasePool).connected).toBe(true);
  await app.runStartupTasks({ phase: 'idle' });
});
```

---

## Diagnostics & Common Pitfalls

| Code | Error Constant | Cause & Fix |
| :--- | :--- | :--- |
| `96525` | `DEFERRED_STARTUP_REQUIRES_LAZY` | Non-blocking `@Startup()` (`phase !== 'blocking'`, `delayMs`, or `onEvent`) or `defineStartup` bean is missing `@Lazy()`. Add `@Lazy()` (**1-click IDE Quick Fix available**) or pass `{ eagerBundle: true }` if synchronous bundling is intentional. |
| `96526` | `INVALID_STARTUP_CONFIGURATION` | Applying `@Startup()` to a `@Dependent`, `@Decorator`, or `@AssistedFactory` bean, or passing an empty `phase` / negative `delayMs` or `timeoutMs`. Use `@Singleton()` or a contextual scope with valid non-negative timings. |
| `96501` | `MISSING_BINDING` | Custom `@Startup({ phase: 'myPhase' })` / `defineStartup('myPhase')` has no matching `@MapKey('myPhase')` `StartupPhaseHandler` bean in the graph. Bind a handler class. |
| `96514` | `INVALID_OBSERVER` | Declaring `{ reception: 'IF_EXISTS' }` on a `@Dependent` bean (which has no shared contextual instance). Use `'ALWAYS'` or a contextual scope. |
| `96515` | `UNKNOWN_SCOPE` | Attempting to resolve a bean from an already-disposed scope or container. Ensure work finishes before `await using` exits. |

---

## Under the Hood

<details>
<summary>How generated containers emit registerAppStartup, registerAppObservers, and zero-byte tree-shaking</summary>

1. **Zero-Byte Omission:** When a container or `@ContainerRoot` slice declares `0` `@Startup()` beans, `StartupSurfaceEmitter` emits nothing (`createStartupCoordinator` is never imported — 0 bytes). Likewise, when `0` `@Observes` / `@ObservesAsync` methods exist, `register<Prefix>Observers` and `HierarchicalScopedEventBus` are omitted completely.
2. **Generated Bootstrap Sequence:** `bootstrapAppContainer(externals?, overrides?, startupOptions?)` creates the scope, registers observers (if any), instantiates non-lazy non-startup singletons, awaits `registerAppStartup(container.scope, startupOptions?.startupMode)` (which attaches child-scope listeners, registers `onEvent` triggers, awaits `'blocking'` tasks, runs `init()`, and schedules `'background'`/`'idle'`/custom phases), and resolves `await container.init()`.
3. **Cancellation Safety:** `ContainerScope.abortSignal` aborts the instant `dispose()` starts—cancelling pending `delayMs` timers, `cancelIdleCallback` handles, and signaling custom `StartupPhaseHandler` loops via `context.signal`.

</details>

---

## Related Guides

- [Lazy Beans, Code-Splitting & Scoped Entrypoint Slices](./lazy-and-code-splitting.md)
- [Scopes, Externals, Assisted Injection & `beans.json`](./scopes-and-externals.md)
- [In-Container Testing with `TestDeployment`](../testing/test-deployment.md)
- [IDE Diagnostics, `tsserver` Plugin & `@sateen/lsp`](../tooling/ide-and-lsp.md)
