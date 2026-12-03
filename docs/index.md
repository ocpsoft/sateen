---
layout: home
title: Sateen — Compile-Time Dependency Injection (JSR-365 CDI) for TypeScript
titleTemplate: false
description: Compile-time, type-safe Contexts & Dependency Injection (JSR-365 / Jakarta CDI) for TypeScript—zero reflect-metadata, zero string tokens, mock-free TestDeployment testing, and 100% tree-shakable output across TypeScript 5, 6, and tsgo.

hero:
  name: Sateen
  text: Compile-Time CDI for TypeScript
  tagline: Zero reflect-metadata. Zero string tokens. 100% tree-shakable JSR-365 Dependency Injection across TypeScript 5, 6, and tsgo.
  image:
    src: /brand/sateen-mark.svg
    alt: Sateen
  actions:
    - theme: brand
      text: Get Started →
      link: /docs/getting-started/quickstart
    - theme: alt
      text: Documentation Hub
      link: /docs/
    - theme: alt
      text: API Reference
      link: /api/
      target: _self
    - theme: alt
      text: GitHub
      link: https://github.com/ocpsoft/sateen

features:
  - icon: 🧩
    title: Zero-Token Interface Injection
    details: Inject plain TypeScript interfaces and open generics (<code>Repository&lt;User&gt;</code>) directly by type—no <code>reflect-metadata</code>, no Symbol tokens, no <code>ts-patch</code>.
    link: /docs/core-cdi/injection
    linkText: Dependency Injection
  - icon: 🌿
    title: 100% Tree-Shakable & @Lazy() Splitting
    details: Modular <code>.cdi/</code> chunks marked <code>/* @__NO_SIDE_EFFECTS__ */</code> with automatic dynamic <code>import()</code> chunk splitting for <code>@Lazy()</code> beans and <code>@ContainerRoot</code> slices.
    link: /docs/core-cdi/lazy-and-code-splitting
    linkText: Lazy Loading & Splitting
  - icon: 🧪
    title: Mock-Free TestDeployment
    details: Boot surgical, real-DI micro-deployments with stateful <code>@Alternative()</code> fakes across Vitest, Jest, and <code>node:test</code>—verified at 100% V8 branch coverage.
    link: /docs/testing/test-deployment
    linkText: Testing with TestDeployment
  - icon: ⚡
    title: Live TS 5/6 & tsgo Diagnostics
    details: Unsaved-buffer bean-graph diagnostics and 1-click Quick Fixes in <code>@sateen/cdi/ts-plugin</code> and our zero-dependency <code>@sateen/lsp</code> server.
    link: /docs/tooling/ide-and-lsp
    linkText: IDE & Language Server
  - icon: 🤖
    title: First-Class AI Agent & MCP Tooling
    details: Auto-emitted <code>cdi-meta.json</code>, a built-in <code>sateen-mcp</code> server, bounded runtime probes, and proportionality-gated SOLID rules via <code>@sateen/agent-kit</code>.
    link: /docs/tooling/ai-and-mcp
    linkText: AI Agents & MCP
  - icon: 🔌
    title: Official Framework Plugins
    details: First-class integrations for Angular, React, HTTP/Edge (Fetch, Hono, Fastify, Express), Resilience, OpenTelemetry, and Web Workers + RxJS.
    link: /docs/plugins
    linkText: Official Plugins
---

<div class="sateen-home-section">

<div class="sateen-badges">
  <a href="https://github.com/ocpsoft/sateen/actions/workflows/ci.yml" target="_blank" rel="noreferrer">
    <img src="https://github.com/ocpsoft/sateen/actions/workflows/ci.yml/badge.svg" alt="CI Status" />
  </a>
  <a href="https://github.com/ocpsoft/sateen/actions/workflows/docs.yml" target="_blank" rel="noreferrer">
    <img src="https://github.com/ocpsoft/sateen/actions/workflows/docs.yml/badge.svg" alt="Deploy Docs Status" />
  </a>
  <a href="https://github.com/ocpsoft/sateen/blob/main/LICENSE" target="_blank" rel="noreferrer">
    <img src="https://img.shields.io/badge/License-Apache--2.0-4338CA?style=flat" alt="Apache-2.0 License" />
  </a>
  <a href="https://github.com/ocpsoft/sateen" target="_blank" rel="noreferrer">
    <img src="https://img.shields.io/badge/Coverage-100%25%20V8-16A34A?style=flat" alt="100% V8 Coverage" />
  </a>
  <a href="https://github.com/ocpsoft/sateen" target="_blank" rel="noreferrer">
    <img src="https://img.shields.io/badge/TypeScript-5%20%7C%206%20%7C%20tsgo-38BDF8?style=flat&logo=typescript&logoColor=white" alt="TypeScript 5, 6, tsgo" />
  </a>
  <a href="https://github.com/ocpsoft/sateen/pulls" target="_blank" rel="noreferrer">
    <img src="https://img.shields.io/badge/PRs-welcome-7C3AED?style=flat" alt="PRs Welcome" />
  </a>
</div>

<div class="sateen-quickstart-shell">

::: info Pre-release (`0.1.0`)
Sateen is currently in active pre-release dogfooding and has not yet been published to public npm. To try it today, clone [ocpsoft/sateen](https://github.com/ocpsoft/sateen) and run `pnpm install && pnpm run build` (or run a local registry via `pnpm run registry:start`).
:::

</div>

<div class="sateen-section-header" style="margin-top: 3rem;">
  <div class="sateen-eyebrow">60-Second Quickstart</div>
  <h2>Write Plain TypeScript. Boot in One Line.</h2>
  <p>Wire dependencies with <code>@Inject()</code>, run automatically on boot with <code>@Startup()</code>, and test real beans with zero mocks.</p>
</div>

<div class="sateen-quickstart-shell">

::: code-group

```bash [pnpm]
pnpm add @sateen/cdi
pnpm add -D @sateen/test-harness
```

```bash [npm]
npm install @sateen/cdi
npm install -D @sateen/test-harness
```

```bash [yarn]
yarn add @sateen/cdi
yarn add -D @sateen/test-harness
```

:::

::: code-group

```ts [1. Write Your Beans]
// src/hello.ts
import { Inject, PostConstruct, Singleton, Startup } from '@sateen/cdi';

export class Greeter {
  public greet(name: string): string {
    return `Hello, ${name}! Welcome to Sateen.`;
  }
}

@Singleton()
@Startup()
export class HelloApp {
  @Inject()
  private readonly greeter!: Greeter;

  @PostConstruct()
  public sayHello(): void {
    console.log(this.greeter.greet('World'));
  }
}
```

```ts [2. Generate & Boot]
// Run: npx sateen generate
import { bootstrapAppContainer } from './.cdi/index.gen';

await using _app = await bootstrapAppContainer();
// -> "Hello, World! Welcome to Sateen." (HelloApp ran automatically via @Startup())
```

```ts [3. Test Without Mocks]
import { inject, Singleton } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { Greeter, HelloApp } from './hello';

@Singleton()
class TestGreeter extends Greeter {
  public readonly greetings: string[] = [];

  public override greet(name: string): string {
    const message = `Hi, ${name}!`;
    this.greetings.push(message);
    return message;
  }
}

describe('HelloApp', () => {
  TestDeployment.setup({
    classes: [HelloApp, Greeter],
    alternatives: [TestGreeter]
  });

  it('greets on startup with a stateful fake', () => {
    expect(inject(TestGreeter).greetings).toEqual(['Hi, World!']);
  });
});
```

:::

</div>

<div class="sateen-section-header" style="margin-top: 4rem;">
  <div class="sateen-eyebrow">Community &amp; Top Contributors</div>
  <h2>Built in the Open at OCPsoft</h2>
  <p>Maintained with strict 100% V8 coverage, zero-warning TypeDoc, and open Apache-2.0 governance.</p>
</div>

<ContributorsGrid />

<div class="sateen-contributors-cta">
  <a class="sateen-contributors-pill" href="https://github.com/ocpsoft/sateen/graphs/contributors" target="_blank" rel="noreferrer">
    View all GitHub contributors &amp; join the project →
  </a>
</div>

</div>
