---
title: Documentation Hub
group: Getting Started
description: Central Diátaxis documentation hub for Sateen (@sateen/cdi)—covering Getting Started, Core JSR-365 CDI, TestDeployment Testing, Official Plugins, Tooling/LSP/MCP, and Architecture.
---

# Sateen Documentation Hub

**Sateen** (`@sateen/cdi`) is an OCPsoft open-source, compile-time **JSR-365 / Jakarta CDI** dependency injection container, `TestDeployment` test harness, LSP server, MCP server, and plugin ecosystem for TypeScript.

[Learning Paths](#choose-your-learning-path) &nbsp;·&nbsp; [Getting Started](#1-getting-started) &nbsp;·&nbsp; [Core CDI](#2-core-cdi-jsr-365) &nbsp;·&nbsp; [Testing](#3-testing) &nbsp;·&nbsp; [Plugins](#4-official-plugins--authoring-extensions) &nbsp;·&nbsp; [Tooling & AI](#5-tooling-ide--ai) &nbsp;·&nbsp; [Architecture](#6-architecture--reference)

[Project README](../README.md) &nbsp;·&nbsp; [Plugins Hub](./plugins.md) &nbsp;·&nbsp; [`llms.txt`](./llms.txt)

---

## Choose Your Learning Path

| If you are... | Start here |
| :--- | :--- |
| **New to Sateen** | [Quickstart](./getting-started/quickstart.md) → [Feature Cookbook](./getting-started/feature-cookbook.md) → [Commerce Reference App](../examples/commerce/README.md) → [TestDeployment Testing](./testing/test-deployment.md) |
| **Migrating from Inversify, TSyringe, NestJS, or Angular** | [Migration Guide](./getting-started/migration.md) → [Framework Comparison](../COMPARISON.md) → [TestDeployment Testing](./testing/test-deployment.md) |
| **Wanting zero-codegen runtime DI (<2 KB)** | [Zero-Codegen `CdiBuilder`](./getting-started/zero-codegen-builder.md) |
| **Coming from Jakarta CDI / Quarkus / Spring** | [Feature Cookbook](./getting-started/feature-cookbook.md) → [Framework Comparison](../COMPARISON.md) → [SPI & Extensions](./architecture/spi-and-extensions.md) |
| **Using Angular, React, HTTP, Resilience, OTel, or Workers** | [Official Plugins Hub](./plugins.md) |
| **Setting up AI Agents (Antigravity, Claude Code, Cursor)** | [AI Agents, MCP & Agent Kit](./tooling/ai-and-mcp.md) &nbsp;·&nbsp; [`llms.txt`](./llms.txt) |

## Documentation Map

### 1. Getting Started

- [Quickstart & Zero-Config Setup](./getting-started/quickstart.md)
- [Feature Quickstart Cookbook](./getting-started/feature-cookbook.md) — crisp 10–15 line copy-paste patterns for every capability
- [Zero-Codegen `CdiBuilder` (`@sateen/cdi/builder`)](./getting-started/zero-codegen-builder.md)
- [Migrating to Sateen (InversifyJS, TSyringe, NestJS, Angular)](./getting-started/migration.md) — incremental strangler-fig migration without a big-bang rewrite
- [Runnable Commerce Reference App (`examples/commerce`)](../examples/commerce/README.md) — end-to-end sample covering scopes, AOP, generics, `@Lazy()`, and `TestDeployment`

### 2. Core CDI (JSR-365)

- [Injection & Member Fields (`@Inject`, `inject()`, Arrays)](./core-cdi/injection.md)
- [Scopes, Externals, Assisted Injection & `beans.json`](./core-cdi/scopes-and-externals.md)
- [Qualifiers, Alternatives, Providers & Multi-Bindings](./core-cdi/qualifiers-and-multibindings.md)
- [Producers & Disposers (`@Produces`, `@Disposes`)](./core-cdi/producers-and-disposers.md)
- [Method Interceptors & Interface Decorators](./core-cdi/interceptors-and-decorators.md)
- [Lifecycle Hooks, `@Startup()`, `AsyncDisposable` & Typed Events](./core-cdi/lifecycle-startup-and-events.md)
- [Generics, Stereotypes, Specialization, `@Typed` & `@Vetoed`](./core-cdi/generics-and-bean-types.md)
- [Lazy Beans, Code-Splitting & Scoped Entrypoint Slices](./core-cdi/lazy-and-code-splitting.md)
- [Programmatic Lookup (`Instance<T>`), Normal-Scope Proxies & Dynamic Plugins](./core-cdi/programmatic-lookup-and-proxies.md)

### 3. Testing

- [In-Container Testing with `TestDeployment` (`@sateen/test-harness`)](./testing/test-deployment.md) — `TestDeployment`, `createCdiTest` fixtures, `.resolve()`, `recordEvents()`, `.expectFailure()`, and HTTP/UI/Worker test harnesses

### 4. Official Plugins & Authoring Extensions

- [Official Plugins Hub & 5-Seam Authoring Guide](./plugins.md)
  - Angular (`@sateen/plugin-angular`): [README](../plugins/angular/README.md) &nbsp;·&nbsp; [Full Guide](../plugins/angular/docs/guide.md)
  - React (`@sateen/plugin-react`): [README](../plugins/react/README.md) &nbsp;·&nbsp; [Full Guide](../plugins/react/docs/guide.md)
  - HTTP (`@sateen/plugin-http`): [README](../plugins/http/README.md) &nbsp;·&nbsp; [Full Guide](../plugins/http/docs/guide.md)
  - Resilience (`@sateen/plugin-resilience`): [README](../plugins/resilience/README.md) &nbsp;·&nbsp; [Full Guide](../plugins/resilience/docs/guide.md)
  - OpenTelemetry (`@sateen/plugin-otel`): [README](../plugins/otel/README.md) &nbsp;·&nbsp; [Full Guide](../plugins/otel/docs/guide.md)
  - Web Workers (`@sateen/plugin-worker`): [README](../plugins/worker/README.md) &nbsp;·&nbsp; [Full Guide](../plugins/worker/docs/guide.md)

### 5. Tooling, IDE & AI

- [CLI, Bundlers & TypeScript 5/6/7 (`tsgo`) Compatibility](./tooling/cli-and-bundlers.md)
- [IDE Diagnostics (`96501`–`96527`), `tsserver` Plugin & `@sateen/lsp`](./tooling/ide-and-lsp.md)
- [AI Agents, MCP Server (`@sateen/mcp`) & Agent Kit (`@sateen/agent-kit`)](./tooling/ai-and-mcp.md)

### 6. Architecture & Reference

- [Incremental Codegen, HMR & Monorepo Scale](./architecture/incremental-codegen.md)
- [ServiceLoader, Cross-Package SPI (`cdi-spi.json`) & Extensions](./architecture/spi-and-extensions.md)
- [ES Modules, Namespaces, `instanceof` & IDE Navigation](./architecture/modules-and-navigation.md)
- [Framework Comparison (Inversify, TSyringe, NestJS, Angular DI, Effect)](../COMPARISON.md)

### 7. Package READMEs

- [`@sateen/cdi`](../packages/cdi/README.md) &nbsp;·&nbsp; [`@sateen/test-harness`](../packages/test-harness/README.md) &nbsp;·&nbsp; [`@sateen/lsp`](../packages/lsp/README.md) &nbsp;·&nbsp; [`@sateen/mcp`](../packages/mcp/README.md) &nbsp;·&nbsp; [`@sateen/agent-kit`](../packages/agent-kit/README.md)
