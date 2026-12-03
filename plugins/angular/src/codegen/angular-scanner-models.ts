/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BeanScope, CdiDiagnosticLocation } from '@sateen/cdi';

/**
 * Runtime value import reference required to expose a contract, external Angular DI token, or bean constructor in `.ng.gen.ts`.
 */
export type ScannedTokenImport = {
  /**
   * Canonical workspace file path or `pkg://` subpath specifier exporting `exportName`.
   */
  readonly filePath: string;

  /**
   * Top-level exported symbol name (`'PaymentGateway'`, `'HttpClient'`, `'ChangeDetectorRef'`, or namespace root).
   */
  readonly exportName: string;

  /**
   * Optional dotted namespace member suffix (`'.StripeGateway'`) when declared inside an exported `namespace`.
   */
  readonly memberSuffix: string;
};

/**
 * Classified external property slot on `CdiExternals` or `CdiScopeExternals<Scope>` inspected for Angular `inject(...)` auto-wiring.
 */
export type ScannedExternalSlot = {
  /**
   * Property name on the generated externals interface.
   */
  readonly propertyName: string;

  /**
   * Whether the external property is optional (`prop?: T` or `T | undefined`).
   */
  readonly optional: boolean;

  /**
   * Runtime Angular/workspace value token import when this slot can be auto-wired via `inject(Token)`.
   */
  readonly autoTokenImport?: ScannedTokenImport;
};

/**
 * Classified zero-boilerplate named child scope provider (`provideRouteScope`, `provideComponentScope`, `provide<Custom>Scope`).
 */
export type ScannedNamedScopeProvider = {
  /**
   * CDI contextual scope identifier (`'route'`, `'component'`, `'routeSession'`, etc.).
   */
  readonly scopeName: string;

  /**
   * PascalCase scope identifier (`'Route'`, `'Component'`, `'RouteSession'`).
   */
  readonly scopePascalName: string;

  /**
   * Generated scoped externals interface name from `cdi-container.gen.ts` when `CdiScopeExternals<Scope>` is declared.
   */
  readonly externalsTypeName?: string;

  /**
   * Classified external slots belonging to `scopeName`.
   */
  readonly externalSlots: readonly ScannedExternalSlot[];

  /**
   * True when at least one non-optional external slot cannot be auto-wired via `inject(Token)` and must be supplied by the caller.
   */
  readonly requiresManualExternals: boolean;

  /**
   * True when at least one external slot can be auto-wired via `inject(Token)`.
   */
  readonly hasAutoExternals: boolean;

  /**
   * Optional Angular `Router` class token import (`pkg://@angular/router#Router`) when `scopeName === 'route'` and `@angular/router` is installed.
   */
  readonly routerTokenImport?: ScannedTokenImport;

  /**
   * Synchronous runtime tokens scoped to `scopeName` (or `@Dependent` beans transitively consuming `scopeName`).
   */
  readonly tokenImports: readonly ScannedTokenImport[];
};

/**
 * Classified Angular DI binding descriptor extracted from a `ValidatedBeanGraph` surface.
 */
export type ScannedAngularBinding = {
  /**
   * Runtime token import when directly injectable via `inject(Token)` (omitted for plain interfaces without `defineContract` and `@Lazy()` classes).
   */
  readonly tokenImport?: ScannedTokenImport;

  /**
   * Canonical TypeScript interface, abstract class, or concrete bean name.
   */
  readonly name: string;

  /**
   * Optional `@Named` qualifier string.
   */
  readonly qualifier?: string;

  /**
   * Effective CDI scope of the backing bean.
   */
  readonly scope: BeanScope;

  /**
   * True when this binding should run during Angular `APP_INITIALIZER` bootstrap.
   */
  readonly eagerSingleton: boolean;

  /**
   * Synchronous resolver function exported from `cdi-container.gen.ts`.
   */
  readonly resolverFnName?: string;

  /**
   * Asynchronous resolver function exported from `cdi-container.gen.ts` for `@Lazy()` beans/contracts.
   */
  readonly asyncResolverFnName?: string;

  /**
   * Sorted public async method names when this binding's contract is 100%-async and eligible for a transparent `@Lazy()` client proxy.
   */
  readonly lazyProxyMethods?: readonly string[];

  /**
   * Generic type parameter names declared on an open generic bean class (`['EntityType']`), used to emit runtime `GENERIC_TOKEN_ERASED` sentinels.
   */
  readonly erasedGenericParams?: readonly string[];
};

/**
 * Pure TypeScript `interface` (0-arg or generic) requiring a `declare module` value/constructor augmentation in `.ng.gen.ts`.
 */
export type ScannedInterfaceAugmentation = {
  /**
   * Canonical declaring file path or `pkg://` subpath specifier.
   */
  readonly filePath: string;

  /**
   * Exported TypeScript interface identifier (`'PaymentGateway'`, `'Repository'`).
   */
  readonly interfaceName: string;

  /**
   * Ordered generic type parameter names (`[]` for plain 0-arg interfaces, `['EntityType']` for generic interfaces).
   */
  readonly typeParameters: readonly string[];
};

/**
 * Consumer value-import violation raised when an interface is imported through an `export type` barrel that masks CDI `declare module` value merging.
 */
export type BarrelExportTypeViolation = {
  /**
   * Human-readable actionable diagnostic message.
   */
  readonly message: string;

  /**
   * Offending consumer file and `inject(...)` AST span.
   */
  readonly location: CdiDiagnosticLocation;
};

/**
 * Classified `@Startup()` or `defineStartup()` task descriptor emitted into `.ng.gen.ts`.
 */
export type ScannedAngularStartupTask = {
  /**
   * Human-readable target bean identifier (`'SearchIndexWarmup'`).
   */
  readonly beanName: string;

  /**
   * Owning lifecycle scope identifier (`'singleton'`, `'session'`, `'route'`, etc.).
   */
  readonly scopeName: BeanScope;

  /**
   * Target startup phase (`'blocking'`, `'background'`, `'idle'`, or custom `@MapKey` phase name).
   */
  readonly phase: string;

  /**
   * Effective `@Priority` rank (higher executes earlier).
   */
  readonly priority: number;

  /**
   * Whether the underlying bean is marked `@Lazy()`.
   */
  readonly lazy: boolean;

  /**
   * Whether `.ng.gen.ts` activates this task via `resolve<Bean>Async(scope)` rather than `resolve<Bean>(scope)`.
   */
  readonly asyncOnly: boolean;

  /**
   * Exported resolver function identifier in `cdi-container.gen.ts`.
   */
  readonly resolverFnName: string;

  /**
   * Optional activation delay in milliseconds.
   */
  readonly delayMs?: number;

  /**
   * Optional maximum idle callback timeout in milliseconds when `phase === 'idle'`.
   */
  readonly timeoutMs?: number;

  /**
   * Optional canonical CDI event bus channel key triggering lazy activation on first matching event.
   */
  readonly onEventChannelKey?: string;

  /**
   * Optional serialized JSON object literal representing custom `defineStartup` options.
   */
  readonly optionsLiteralJson?: string;
};

/**
 * Classified `@MapKey(phase)` `StartupPhaseHandler` resolver entry emitted into `.ng.gen.ts`.
 */
export type ScannedAngularStartupPhaseHandler = {
  /**
   * Custom startup phase identifier (`@MapKey` value).
   */
  readonly phase: string;

  /**
   * Exported resolver function identifier in `cdi-container.gen.ts`.
   */
  readonly resolverFnName: string;
};

/**
 * Classified `StartupErrorHandler` resolver entry emitted into `.ng.gen.ts`.
 */
export type ScannedAngularStartupErrorHandler = {
  /**
   * Exported resolver function identifier in `cdi-container.gen.ts`.
   */
  readonly resolverFnName: string;
};

/**
 * Classified `@Startup()` orchestration metadata for a root or slice Angular surface.
 */
export type ScannedAngularStartupConfig = {
  /**
   * Ordered startup task descriptors active on this surface.
   */
  readonly tasks: readonly ScannedAngularStartupTask[];

  /**
   * Custom `@MapKey(phase)` `StartupPhaseHandler` entries active on this surface.
   */
  readonly phaseHandlers: readonly ScannedAngularStartupPhaseHandler[];

  /**
   * Optional `StartupErrorHandler` bean resolver active on this surface.
   */
  readonly errorHandler?: ScannedAngularStartupErrorHandler;
};

/**
 * Classified root or `@ContainerRoot` slice surface ready for TypeScript code emission.
 */
export type ScannedAngularSurface = {
  /**
   * Surface PascalCase prefix (`'App'`, `'Storefront'`, `'Admin'`).
   */
  readonly prefix: string;

  /**
   * Root container PascalCase prefix (`'App'`).
   */
  readonly rootPrefix: string;

  /**
   * Whether at least one bean in this surface declares an `@Observes` or `@ObservesAsync` event observer method.
   */
  readonly hasObservers: boolean;

  /**
   * Optional `@Startup()` coordinator configuration emitted when at least one startup task is active on this surface.
   */
  readonly startup?: ScannedAngularStartupConfig;

  /**
   * Whether at least one manual (non-auto-injectable) required external slot must be provided by the caller.
   */
  readonly requiresExternals: boolean;

  /**
   * Whether at least one root/slice external slot is auto-wired via Angular `inject(Token)`.
   */
  readonly hasAutoExternals: boolean;

  /**
   * Classified root/slice external slots.
   */
  readonly externalSlots: readonly ScannedExternalSlot[];

  /**
   * Classified Angular bindings belonging to this surface.
   */
  readonly bindings: readonly ScannedAngularBinding[];

  /**
   * Subset of synchronous runtime token imports bound to custom child scopes (`'request'`, `'routeSession'`, etc.).
   */
  readonly childScopeTokenImports: readonly ScannedTokenImport[];

  /**
   * Named child-scope provider descriptors (`provideRouteScope`, `provideComponentScope`, `provide<Custom>Scope`).
   */
  readonly namedScopeProviders: readonly ScannedNamedScopeProvider[];

  /**
   * Pure TypeScript interfaces (0-arg and generic) requiring `declare module` augmentations in `.ng.gen.ts`.
   */
  readonly moduleAugmentations: readonly ScannedInterfaceAugmentation[];
};

/**
 * Result returned by `AngularContractScanner.scanGraph` containing the root Angular surface and any `@ContainerRoot` slice surfaces.
 */
export type ScannedAngularGraphResult = {
  /**
   * Root Angular bridge surface (`provide<Prefix>Cdi`).
   */
  readonly root: ScannedAngularSurface;

  /**
   * Scoped `@ContainerRoot` slice Angular bridge surfaces (`provide<Slice>Cdi`).
   */
  readonly slices: readonly ScannedAngularSurface[];
};
