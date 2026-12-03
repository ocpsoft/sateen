/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type BeanRuntimeMetadata,
  type BeanScope,
  CdiDeploymentError,
  type CdiInstanceCandidate,
  type ConcreteConstructor,
  type ContainerScope,
  createCdiInstance,
  createContainerScope,
  createInterceptedInterfaceProxy,
  createLazyBeanProxy,
  createNormalScopeProxy,
  createStartupCoordinator,
  formatQualifierSetKey,
  getBeanMetadata,
  type InjectableToken,
  type InjectOptions,
  type Instance,
  type InterceptedInterfaceStep,
  type MethodInterceptor,
  normalizeQualifierFilter,
  type QualifierFilter,
  qualifierSetMatches,
  readContractMetadata,
  resolveMultiBinding,
  resolveStoredQualifiers,
  type ScopeOptions,
  type StartupCoordinator,
  type StartupErrorHandler,
  type StartupExecutionMode,
  type StartupPhaseHandler,
  type StartupRegistrationDescriptor,
  type StaticMultiBindingCandidate,
  withTokenInjectionContext
} from '../index';

/**
 * Runtime dependency modifier descriptor produced by `dep.optional`, `dep.provider`, `dep.lazy`, `dep.all`, and `dep.qualified`.
 */
export type RuntimeDepDescriptor = {
  /**
   * Dependency resolution modifier kind (`'optional'`, `'provider'`, `'lazy'`, `'all'`, or `'qualified'`).
   */
  readonly __cdiDepKind: 'optional' | 'provider' | 'lazy' | 'all' | 'qualified';

  /**
   * Underlying contract or class token targeted by this modifier.
   */
  readonly token: InjectableToken<unknown>;

  /**
   * Optional `@Named` string, structured `@Qualifier` attribute record, or array of stacked qualifiers associated with `dep.qualified` or `dep.lazy`.
   */
  readonly qualifier?: QualifierFilter;

  /**
   * Optional explicit public async method names forwarded by `dep.lazy(token, { methods })`.
   */
  readonly methods?: readonly string[];
};

/**
 * Runtime dependency slot accepted in zero-codegen `CdiBuilder` dependency arrays.
 */
export type RuntimeDepInput = InjectableToken<unknown> | RuntimeDepDescriptor;

/**
 * Common binding metadata overrides accepted by `CdiBuilder.bind`, `bindClass`, `bindFactory`, and `bindValue`.
 */
export type ZeroCodegenBindOptions = {
  /**
   * Explicit lifecycle scope override (`'singleton'`, `'dependent'`, or custom contextual scope name).
   */
  readonly scope?: BeanScope;

  /**
   * Optional `@Named` string, structured `@Qualifier` attribute object, or array of stacked qualifiers distinguishing this binding.
   */
  readonly qualifier?: QualifierFilter;

  /**
   * Marks this binding as the `@Primary()` default disambiguation winner.
   */
  readonly primary?: boolean;

  /**
   * Marks this binding as an active `@Alternative()` override ranked by `priority`.
   */
  readonly alternative?: boolean;

  /**
   * Numeric `@Priority` ordering rank (higher wins in `@Alternative` selection, multi-bindings, and outer `@Decorator` order).
   */
  readonly priority?: number;

  /**
   * When `true`, defers singleton instantiation during `CdiBuilder.boot()` until first resolution or `dep.lazy(...)` invocation.
   */
  readonly lazy?: boolean;
};

/**
 * Options accepted by `CdiBuilder.bindFactory` extending {@link ZeroCodegenBindOptions} with a teardown hook.
 */
export type ZeroCodegenFactoryOptions<BeanType = unknown> = ZeroCodegenBindOptions & {
  /**
   * Optional disposal callback invoked in reverse instantiation order when the owning scope is disposed.
   */
  readonly dispose?: (instance: BeanType) => Promise<void> | void;
};

type BindingRecord = {
  readonly slotSymbol: symbol;
  readonly kind: 'class' | 'factory' | 'value';
  readonly typeName: string;
  readonly beanName: string;
  readonly qualifier?: string;
  readonly qualifiers: readonly string[];
  readonly explicitDefault: boolean;
  readonly nonbindingKeys?: readonly string[];
  readonly scope: BeanScope;
  readonly primary: boolean;
  readonly alternative: boolean;
  readonly priority: number;
  readonly lazy: boolean;
  readonly deps: readonly RuntimeDepInput[];
  readonly implCtor?: ConcreteConstructor<object>;
  readonly classMeta?: BeanRuntimeMetadata;
  readonly factoryFn?: (...args: unknown[]) => unknown;
  readonly constantValue?: unknown;
  readonly dispose?: (instance: unknown) => Promise<void> | void;
};

type DecoratorRecord = {
  readonly typeName: string;
  readonly qualifiers: readonly string[];
  readonly decoratorCtor: ConcreteConstructor<object>;
  readonly priority: number;
  readonly deps: readonly RuntimeDepInput[];
};

type InterceptorRegistrationRecord = {
  readonly slotSymbol: symbol;
  readonly interceptorCtor: ConcreteConstructor<MethodInterceptor<unknown>>;
  readonly beanName: string;
  readonly scope: BeanScope;
  readonly deps: readonly RuntimeDepInput[];
  readonly classMeta?: BeanRuntimeMetadata;
};

type ProgrammaticInterceptorRule = {
  readonly interceptorCtor: ConcreteConstructor<MethodInterceptor<unknown>>;
  readonly targetTypeNames: ReadonlySet<string>;
  readonly methods?: readonly string[];
  readonly options: unknown;
};

function isDepDescriptor(item: RuntimeDepInput): item is RuntimeDepDescriptor {
  return typeof item === 'object';
}

function extractTokenCoords(token: InjectableToken<unknown>): {
  readonly typeName: string;
  readonly qualifiers: readonly string[];
} {
  const contractMeta = readContractMetadata(token);
  if (contractMeta !== undefined) {
    return {
      typeName: contractMeta.contractName,
      qualifiers: resolveStoredQualifiers(contractMeta.qualifiers, contractMeta.qualifier)
    };
  }
  return { typeName: token.name, qualifiers: [] };
}

function resolveTokenAndQualifier(
  token: InjectableToken<unknown>,
  qualifierOverride?: QualifierFilter
): {
  readonly typeName: string;
  readonly qualifiers: readonly string[];
} {
  const coords = extractTokenCoords(token);
  const qualifiers = qualifierOverride !== undefined ? normalizeQualifierFilter(qualifierOverride) : coords.qualifiers;
  return {
    typeName: coords.typeName,
    qualifiers
  };
}

function parseDepCoords(item: RuntimeDepInput): {
  readonly kind: 'single' | 'optional' | 'provider' | 'lazy' | 'all' | 'qualified';
  readonly token: InjectableToken<unknown>;
  readonly typeName: string;
  readonly qualifiers: readonly string[];
  readonly methods?: readonly string[];
} {
  if (isDepDescriptor(item)) {
    const resolved = resolveTokenAndQualifier(item.token, item.qualifier);
    return {
      kind: item.__cdiDepKind,
      token: item.token,
      typeName: resolved.typeName,
      qualifiers: resolved.qualifiers,
      ...(item.methods !== undefined ? { methods: item.methods } : {})
    };
  }
  const base = extractTokenCoords(item);
  return {
    kind: 'single',
    token: item,
    typeName: base.typeName,
    qualifiers: base.qualifiers
  };
}

/**
 * Browser-safe zero-codegen runtime registry validating bindings, captive scopes, cycles, decorators,
 * interceptors, and observers directly over `@sateen/cdi` scope primitives.
 */
export class ZeroCodegenRegistry {
  private readonly defaultScope: BeanScope;
  private readonly proxiedScopes = new Set<string>();
  private readonly scopeParents = new Map<string, string>();
  private readonly bindings: BindingRecord[] = [];
  private readonly decorators: DecoratorRecord[] = [];
  private readonly interceptors = new Map<
    ConcreteConstructor<MethodInterceptor<unknown>>,
    InterceptorRegistrationRecord
  >();
  private readonly programmaticInterceptors: ProgrammaticInterceptorRule[] = [];

  public constructor(
    defaultScope: BeanScope = 'singleton',
    scopes?: Readonly<Record<string, ScopeOptions>>,
    private readonly defaultStartupMode: StartupExecutionMode = 'all'
  ) {
    this.defaultScope = defaultScope;
    if (scopes !== undefined) {
      for (const [scopeName, cfg] of Object.entries(scopes)) {
        if (cfg.proxy === true) {
          this.proxiedScopes.add(scopeName);
        }
        if (cfg.parent !== undefined) {
          this.scopeParents.set(scopeName, cfg.parent);
        }
      }
    }
  }

  public bindClassImpl(
    token: InjectableToken<unknown>,
    impl: ConcreteConstructor<object>,
    deps: readonly RuntimeDepInput[],
    options?: ZeroCodegenBindOptions
  ): void {
    const coords = extractTokenCoords(token);
    const classMeta = getBeanMetadata(impl);
    this.absorbClassScopeMetadata(classMeta);
    const scope = options?.scope ?? classMeta?.scope ?? this.defaultScope;
    const qualifiers =
      options?.qualifier !== undefined
        ? normalizeQualifierFilter(options.qualifier)
        : coords.qualifiers.length > 0
          ? coords.qualifiers
          : resolveStoredQualifiers(classMeta?.qualifiers, classMeta?.qualifier);
    const qualifier = formatQualifierSetKey(qualifiers);
    this.bindings.push({
      slotSymbol: Symbol(impl.name),
      kind: 'class',
      typeName: coords.typeName,
      beanName: impl.name,
      ...(qualifier !== undefined ? { qualifier } : {}),
      qualifiers,
      explicitDefault: classMeta?.explicitDefault === true,
      ...(classMeta?.nonbindingKeys !== undefined ? { nonbindingKeys: classMeta.nonbindingKeys } : {}),
      scope,
      primary: options?.primary ?? classMeta?.primary ?? false,
      alternative: options?.alternative ?? classMeta?.alternative ?? false,
      priority: options?.priority ?? classMeta?.priority ?? 0,
      lazy: options?.lazy ?? classMeta?.lazy ?? false,
      deps,
      implCtor: impl,
      ...(classMeta !== undefined ? { classMeta } : {})
    });
  }

  public bindFactoryImpl(
    token: InjectableToken<unknown>,
    deps: readonly RuntimeDepInput[],
    factoryFn: (...args: unknown[]) => unknown,
    options?: ZeroCodegenFactoryOptions<unknown>
  ): void {
    const coords = resolveTokenAndQualifier(token, options?.qualifier);
    const qualifier = formatQualifierSetKey(coords.qualifiers);
    this.bindings.push({
      slotSymbol: Symbol(coords.typeName),
      kind: 'factory',
      typeName: coords.typeName,
      beanName: coords.typeName,
      ...(qualifier !== undefined ? { qualifier } : {}),
      qualifiers: coords.qualifiers,
      explicitDefault: false,
      scope: options?.scope ?? this.defaultScope,
      primary: options?.primary ?? false,
      alternative: options?.alternative ?? false,
      priority: options?.priority ?? 0,
      lazy: options?.lazy ?? false,
      deps,
      factoryFn,
      ...(options?.dispose !== undefined ? { dispose: options.dispose } : {})
    });
  }

  public bindValueImpl(token: InjectableToken<unknown>, value: unknown, options?: ZeroCodegenBindOptions): void {
    const coords = resolveTokenAndQualifier(token, options?.qualifier);
    const qualifier = formatQualifierSetKey(coords.qualifiers);
    this.bindings.push({
      slotSymbol: Symbol(coords.typeName),
      kind: 'value',
      typeName: coords.typeName,
      beanName: coords.typeName,
      ...(qualifier !== undefined ? { qualifier } : {}),
      qualifiers: coords.qualifiers,
      explicitDefault: false,
      scope: 'singleton',
      primary: options?.primary ?? false,
      alternative: options?.alternative ?? false,
      priority: options?.priority ?? 0,
      lazy: options?.lazy ?? false,
      deps: [],
      constantValue: value
    });
  }

  public addDecoratorImpl(
    contract: InjectableToken<unknown>,
    decoratorCtor: ConcreteConstructor<object>,
    deps: readonly RuntimeDepInput[],
    priorityOverride?: number
  ): void {
    const coords = extractTokenCoords(contract);
    const classMeta = getBeanMetadata(decoratorCtor);
    this.decorators.push({
      typeName: coords.typeName,
      qualifiers: coords.qualifiers,
      decoratorCtor,
      priority: priorityOverride ?? classMeta?.priority ?? 0,
      deps
    });
  }

  public addInterceptorImpl(
    interceptorCtor: ConcreteConstructor<MethodInterceptor<unknown>>,
    deps: readonly RuntimeDepInput[],
    targets?: readonly InjectableToken<unknown>[],
    methods?: readonly string[],
    options?: unknown
  ): void {
    const classMeta = getBeanMetadata(interceptorCtor);
    this.absorbClassScopeMetadata(classMeta);
    this.interceptors.set(interceptorCtor, {
      slotSymbol: Symbol(interceptorCtor.name),
      interceptorCtor,
      beanName: interceptorCtor.name,
      scope: classMeta?.scope ?? this.defaultScope,
      deps,
      ...(classMeta !== undefined ? { classMeta } : {})
    });
    if (targets !== undefined && targets.length > 0) {
      const targetTypeNames = new Set<string>();
      for (const target of targets) {
        targetTypeNames.add(extractTokenCoords(target).typeName);
      }
      this.programmaticInterceptors.push({
        interceptorCtor,
        targetTypeNames,
        ...(methods !== undefined ? { methods } : {}),
        options
      });
    }
  }

  public createRootScope(options?: {
    readonly passiveStartup?: boolean;
  }): ContainerScope<Record<string, unknown>, Record<string, never>> {
    this.validateGraph();
    const rootScope = createContainerScope<Record<string, unknown>, Record<string, never>>();
    this.registerObservers(rootScope);
    if (options?.passiveStartup === true) {
      const coordinator = this.buildStartupCoordinator();
      if (coordinator !== undefined) {
        void coordinator.attachToScope(rootScope, { mode: 'none' });
      }
    }
    return rootScope;
  }

  public async warmSingletons(
    rootScope: ContainerScope<Record<string, unknown>, Record<string, never>>,
    startupMode?: StartupExecutionMode
  ): Promise<void> {
    for (const binding of this.bindings) {
      if (
        binding.scope === 'singleton' &&
        binding.classMeta?.startup === undefined &&
        !binding.lazy &&
        (binding.classMeta?.postConstructMethods.length ?? 0) > 0
      ) {
        this.resolveBindingInScope(rootScope, binding, new Set());
      }
    }
    await rootScope.init();
    const coordinator = this.buildStartupCoordinator();
    if (coordinator !== undefined) {
      await coordinator.attachToScope(rootScope, { mode: startupMode ?? this.defaultStartupMode });
    }
  }

  public getFromScope<BeanType>(
    scope: ContainerScope<object, object>,
    token: InjectableToken<BeanType>,
    options?: InjectOptions
  ): BeanType {
    const coords = resolveTokenAndQualifier(token, options?.qualifier);
    const binding = this.selectSingleBinding(coords.typeName, coords.qualifiers, options?.optional === true);
    if (binding === undefined) {
      return undefined as BeanType;
    }
    return this.resolveBindingInScope(scope, binding, new Set()) as BeanType;
  }

  public getAllFromScope<BeanType>(
    scope: ContainerScope<object, object>,
    token: InjectableToken<BeanType>,
    qualifier?: QualifierFilter
  ): readonly BeanType[] {
    const coords = resolveTokenAndQualifier(token, qualifier);
    const matching = this.bindings.filter(
      b =>
        b.typeName === coords.typeName &&
        qualifierSetMatches(b.qualifiers, coords.qualifiers, b.explicitDefault, b.nonbindingKeys)
    );
    matching.sort((left, right) =>
      right.priority !== left.priority ? right.priority - left.priority : left.beanName.localeCompare(right.beanName)
    );
    const staticCandidates: StaticMultiBindingCandidate<BeanType>[] = matching.map(b => ({
      name: b.beanName,
      priority: b.priority,
      resolve: () => this.resolveBindingInScope(scope, b, new Set()) as BeanType
    }));
    return resolveMultiBinding(
      scope,
      coords.typeName,
      staticCandidates,
      coords.qualifiers.length > 0 ? coords.qualifiers : undefined
    );
  }

  public selectFromScope<BeanType>(
    scope: ContainerScope<object, object>,
    token: InjectableToken<BeanType>,
    qualifier?: QualifierFilter
  ): Instance<BeanType> {
    const coords = resolveTokenAndQualifier(token, qualifier);
    const candidates: CdiInstanceCandidate<BeanType>[] = this.bindings
      .filter(b => b.typeName === coords.typeName)
      .map(b => ({
        name: b.beanName,
        qualifier: b.qualifier,
        qualifiers: b.qualifiers,
        ...(b.explicitDefault ? { explicitDefault: true } : {}),
        ...(b.nonbindingKeys !== undefined ? { nonbindingKeys: b.nonbindingKeys } : {}),
        primary: b.primary,
        alternative: b.alternative,
        priority: b.priority,
        isOpenSpecialization: false,
        resolve: () => this.resolveBindingInScope(scope, b, new Set()) as BeanType
      }));
    return createCdiInstance(
      candidates,
      scope,
      coords.typeName,
      coords.qualifiers.length > 0 ? coords.qualifiers : undefined
    );
  }

  private absorbClassScopeMetadata(classMeta: BeanRuntimeMetadata | undefined): void {
    if (classMeta?.scope !== undefined) {
      if (classMeta.scopeProxy === true) {
        this.proxiedScopes.add(classMeta.scope);
      }
      if (classMeta.scopeParent !== undefined && !this.scopeParents.has(classMeta.scope)) {
        this.scopeParents.set(classMeta.scope, classMeta.scopeParent);
      }
    }
  }

  private isPhaseHandlerBinding(binding: BindingRecord): boolean {
    if (typeof binding.classMeta?.mapKey !== 'string') {
      return false;
    }
    return (
      binding.typeName === 'StartupPhaseHandler' ||
      typeof ((binding.implCtor as ConcreteConstructor<unknown>).prototype as Record<string, unknown>).schedule ===
        'function'
    );
  }

  private isErrorHandlerBinding(binding: BindingRecord): boolean {
    if (binding.typeName === 'StartupErrorHandler') {
      return true;
    }
    return (
      binding.implCtor !== undefined &&
      typeof (binding.implCtor.prototype as Record<string, unknown>).handleStartupError === 'function'
    );
  }

  private buildStartupCoordinator(): StartupCoordinator | undefined {
    const tasks: StartupRegistrationDescriptor[] = [];
    const phaseHandlers: Record<
      string,
      (scope: ContainerScope<object, object>) => StartupPhaseHandler<never> | Promise<StartupPhaseHandler<never>>
    > = {};
    let errorHandlerBinding: BindingRecord | undefined;

    for (const binding of this.bindings) {
      if (this.isPhaseHandlerBinding(binding)) {
        const phaseKey = binding.classMeta?.mapKey as string;
        phaseHandlers[phaseKey] = scope =>
          this.resolveBindingInScope(scope, binding, new Set()) as StartupPhaseHandler<never>;
      }
      if (errorHandlerBinding === undefined && this.isErrorHandlerBinding(binding)) {
        errorHandlerBinding = binding;
      }
      const startup = binding.classMeta?.startup;
      if (startup !== undefined) {
        tasks.push({
          beanName: binding.beanName,
          scopeName: binding.scope,
          phase: startup.phase,
          priority: binding.priority,
          lazy: binding.classMeta?.lazy === true,
          ...(startup.delayMs !== undefined ? { delayMs: startup.delayMs } : {}),
          ...(startup.timeoutMs !== undefined ? { timeoutMs: startup.timeoutMs } : {}),
          ...(startup.onEventChannelKey !== undefined ? { onEventChannelKey: startup.onEventChannelKey } : {}),
          options: startup.options,
          activate: scope => this.resolveBindingInScope(scope, binding, new Set())
        });
      }
    }

    if (tasks.length === 0) {
      return undefined;
    }
    const errBinding = errorHandlerBinding;
    return createStartupCoordinator({
      tasks,
      phaseHandlers,
      ...(errBinding !== undefined
        ? {
            resolveErrorHandler: scope =>
              this.resolveBindingInScope(scope, errBinding, new Set()) as StartupErrorHandler
          }
        : {})
    });
  }

  private validateGraph(): void {
    const registeredPhaseKeys = new Set<string>();
    for (const binding of this.bindings) {
      if (this.isPhaseHandlerBinding(binding)) {
        registeredPhaseKeys.add(binding.classMeta?.mapKey as string);
      }
    }

    for (const binding of this.bindings) {
      const startup = binding.classMeta?.startup;
      if (startup !== undefined) {
        if (binding.scope === 'dependent') {
          throw new CdiDeploymentError(
            'INVALID_STARTUP_CONFIGURATION',
            `Bean '${binding.beanName}' cannot combine @Startup() with @Dependent() scope.`
          );
        }
        if (
          startup.onEventChannelKey === undefined &&
          startup.phase !== 'blocking' &&
          startup.phase !== 'background' &&
          startup.phase !== 'idle' &&
          !registeredPhaseKeys.has(startup.phase)
        ) {
          throw new CdiDeploymentError(
            'MISSING_BINDING',
            `No @MapKey('${startup.phase}') StartupPhaseHandler registered for custom startup phase '${startup.phase}' on '${binding.beanName}'.`
          );
        }
      }
      if (binding.implCtor !== undefined) {
        const proto = binding.implCtor.prototype as Record<string, unknown>;
        for (const methodMeta of binding.classMeta?.interceptors ?? []) {
          if (typeof proto[methodMeta.methodName] !== 'function') {
            throw new CdiDeploymentError(
              'INVALID_INTERCEPTOR_TARGET',
              `Cannot intercept '${binding.beanName}.${methodMeta.methodName}': target must be a prototype method rather than an arrow-function field or private member.`
            );
          }
        }
        for (const rule of this.programmaticInterceptors) {
          if (rule.targetTypeNames.has(binding.typeName) && rule.methods !== undefined) {
            for (const methodName of rule.methods) {
              if (typeof proto[methodName] !== 'function') {
                throw new CdiDeploymentError(
                  'INVALID_INTERCEPTOR_TARGET',
                  `Cannot intercept '${binding.beanName}.${methodName}': method does not exist on '${binding.beanName}.prototype'.`
                );
              }
            }
          }
        }
      }
      this.validateDepArray(binding.beanName, binding.scope, binding.deps);
    }

    for (const dec of this.decorators) {
      this.validateDepArray(dec.decoratorCtor.name, 'dependent', dec.deps);
    }
    for (const ic of this.interceptors.values()) {
      this.validateDepArray(ic.beanName, ic.scope, ic.deps);
    }

    const visiting = new Set<symbol>();
    const visited = new Set<symbol>();
    const visitBinding = (binding: BindingRecord): void => {
      visiting.add(binding.slotSymbol);
      for (const depItem of binding.deps) {
        const parsed = parseDepCoords(depItem);
        if (parsed.kind !== 'provider' && parsed.kind !== 'all' && parsed.kind !== 'lazy') {
          const next = this.selectSingleBinding(parsed.typeName, parsed.qualifiers, parsed.kind === 'optional');
          if (next !== undefined) {
            if (visiting.has(next.slotSymbol)) {
              throw new CdiDeploymentError(
                'CIRCULAR_DEPENDENCY',
                `Circular dependency detected involving '${binding.beanName}' -> '${next.beanName}'. Inject dep.provider(${next.typeName}) to break the cycle.`
              );
            }
            if (!visited.has(next.slotSymbol)) {
              visitBinding(next);
            }
          }
        }
      }
      visiting.delete(binding.slotSymbol);
      visited.add(binding.slotSymbol);
    };

    for (const binding of this.bindings) {
      if (!visited.has(binding.slotSymbol)) {
        visitBinding(binding);
      }
    }
  }

  private validateDepArray(consumerName: string, consumerScope: BeanScope, deps: readonly RuntimeDepInput[]): void {
    for (const depItem of deps) {
      const parsed = parseDepCoords(depItem);
      if (parsed.kind !== 'all') {
        const target = this.selectSingleBinding(parsed.typeName, parsed.qualifiers, parsed.kind === 'optional');
        if (target !== undefined && parsed.kind !== 'provider') {
          this.assertNotCaptive(consumerName, consumerScope, target);
        }
      }
    }
  }

  private selectSingleBinding(
    typeName: string,
    requestedQualifiers: readonly string[],
    optional: boolean
  ): BindingRecord | undefined {
    const matching = this.bindings.filter(
      b =>
        b.typeName === typeName &&
        qualifierSetMatches(b.qualifiers, requestedQualifiers, b.explicitDefault, b.nonbindingKeys)
    );
    if (matching.length === 0) {
      if (optional) {
        return undefined;
      }
      const qualKey = formatQualifierSetKey(requestedQualifiers);
      const qualDesc = qualKey !== undefined ? ` (qualifier '${qualKey}')` : '';
      throw new CdiDeploymentError('MISSING_BINDING', `No binding registered for '${typeName}'${qualDesc}.`);
    }
    const alternatives = matching.filter(b => b.alternative);
    let narrowed: readonly BindingRecord[] = matching;
    if (alternatives.length > 0) {
      const maxPriority = Math.max(...alternatives.map(alt => alt.priority));
      narrowed = alternatives.filter(alt => alt.priority === maxPriority);
    } else {
      const primaries = matching.filter(b => b.primary);
      if (primaries.length > 0) {
        narrowed = primaries;
      }
    }
    if (narrowed.length > 1) {
      throw new CdiDeploymentError(
        'AMBIGUOUS_BINDING',
        `Ambiguous bindings for '${typeName}': [${narrowed.map(b => b.beanName).join(', ')}].`
      );
    }
    return narrowed[0];
  }

  private isBroaderScope(consumerScope: string, targetScope: string): boolean {
    if (consumerScope === 'dependent' || consumerScope === targetScope) {
      return false;
    }
    if (consumerScope === 'singleton') {
      return true;
    }
    let cursor = this.scopeParents.get(targetScope);
    while (cursor !== undefined) {
      if (cursor === consumerScope) {
        return true;
      }
      cursor = this.scopeParents.get(cursor);
    }
    return false;
  }

  private assertNotCaptive(consumerName: string, consumerScope: string, target: BindingRecord): void {
    if (
      target.scope !== 'singleton' &&
      target.scope !== 'dependent' &&
      !this.proxiedScopes.has(target.scope) &&
      this.isBroaderScope(consumerScope, target.scope)
    ) {
      throw new CdiDeploymentError(
        'CAPTIVE_DEPENDENCY',
        `Bean '${consumerName}' in scope '${consumerScope}' cannot directly inject narrower '${target.beanName}' in scope '${target.scope}'.`
      );
    }
  }

  private resolveDependencyValue(
    scope: ContainerScope<object, object>,
    target: BindingRecord,
    consumerScope: BeanScope,
    activeStack: Set<symbol>
  ): unknown {
    if (target.scope !== consumerScope && this.proxiedScopes.has(target.scope)) {
      return createNormalScopeProxy(
        target.scope,
        target.beanName,
        activeScope =>
          this.resolveBindingInScope(activeScope as ContainerScope<object, object>, target, new Set()) as object,
        scope,
        target.implCtor
      );
    }
    return this.resolveBindingInScope(scope, target, activeStack);
  }

  private resolveDepList(
    scope: ContainerScope<object, object>,
    consumerScope: BeanScope,
    deps: readonly RuntimeDepInput[],
    activeStack: Set<symbol>
  ): unknown[] {
    const resolved: unknown[] = [];
    for (const depItem of deps) {
      const parsed = parseDepCoords(depItem);
      if (parsed.kind === 'all') {
        resolved.push(
          this.getAllFromScope(scope, parsed.token, parsed.qualifiers.length > 0 ? parsed.qualifiers : undefined)
        );
      } else if (parsed.kind === 'provider') {
        const target = this.selectSingleBinding(parsed.typeName, parsed.qualifiers, false) as BindingRecord;
        resolved.push(() => this.resolveBindingInScope(scope, target, new Set()));
      } else if (parsed.kind === 'lazy') {
        const target = this.selectSingleBinding(parsed.typeName, parsed.qualifiers, false) as BindingRecord;
        resolved.push(
          createLazyBeanProxy(
            () => Promise.resolve(this.resolveDependencyValue(scope, target, consumerScope, new Set())),
            parsed.methods,
            target.scope === 'dependent' ? { memoize: true } : undefined
          )
        );
      } else {
        const target = this.selectSingleBinding(parsed.typeName, parsed.qualifiers, parsed.kind === 'optional');
        resolved.push(
          target !== undefined ? this.resolveDependencyValue(scope, target, consumerScope, activeStack) : undefined
        );
      }
    }
    return resolved;
  }

  private resolveBindingInScope(
    scope: ContainerScope<object, object>,
    binding: BindingRecord,
    activeStack: Set<symbol>
  ): unknown {
    if (activeStack.has(binding.slotSymbol)) {
      throw new CdiDeploymentError(
        'CIRCULAR_DEPENDENCY',
        `Circular dependency encountered at runtime while resolving '${binding.beanName}'.`
      );
    }
    if (binding.scope === 'dependent') {
      return scope.trackDependentInstance(() => {
        activeStack.add(binding.slotSymbol);
        try {
          return this.instantiateAndWrap(scope, binding, activeStack);
        } finally {
          activeStack.delete(binding.slotSymbol);
        }
      });
    }
    return scope.getOrCreate(
      binding.slotSymbol,
      ownerScope => {
        activeStack.add(binding.slotSymbol);
        try {
          return this.instantiateAndWrap(ownerScope, binding, activeStack);
        } finally {
          activeStack.delete(binding.slotSymbol);
        }
      },
      binding.scope
    );
  }

  private instantiateAndWrap(
    scope: ContainerScope<object, object>,
    binding: BindingRecord,
    activeStack: Set<symbol>
  ): unknown {
    let rawInstance: unknown;
    if (binding.kind === 'value') {
      rawInstance = binding.constantValue;
    } else if (binding.kind === 'factory') {
      const depArgs = this.resolveDepList(scope, binding.scope, binding.deps, activeStack);
      rawInstance = (binding.factoryFn as (...args: unknown[]) => unknown)(...depArgs, scope);
    } else {
      const depArgs = this.resolveDepList(scope, binding.scope, binding.deps, activeStack);
      const implCtor = binding.implCtor as ConcreteConstructor<unknown>;
      rawInstance = withTokenInjectionContext(
        (injToken, injOptions) => {
          const coords = resolveTokenAndQualifier(injToken, injOptions?.qualifier);
          const target = this.selectSingleBinding(coords.typeName, coords.qualifiers, injOptions?.optional === true);
          if (target === undefined) {
            return undefined as never;
          }
          this.assertNotCaptive(binding.beanName, binding.scope, target);
          return this.resolveDependencyValue(scope, target, binding.scope, activeStack) as never;
        },
        () => Reflect.construct(implCtor, depArgs)
      );
    }

    this.attachLifecycleHooks(scope, binding, rawInstance);
    const intercepted = this.wrapWithInterceptors(scope, binding, rawInstance, activeStack);
    return this.wrapWithDecorators(scope, binding, intercepted, activeStack);
  }

  private attachLifecycleHooks(scope: ContainerScope<object, object>, binding: BindingRecord, instance: unknown): void {
    const classMeta = binding.classMeta;
    if (classMeta !== undefined) {
      const methodHost = instance as Record<string, () => Promise<void> | void>;
      for (let idx = classMeta.preDestroyMethods.length - 1; idx >= 0; idx--) {
        const destroyMethod = classMeta.preDestroyMethods[idx];
        scope.registerDisposable(() => methodHost[destroyMethod].call(instance));
      }
      for (const initMethod of classMeta.postConstructMethods) {
        const result = methodHost[initMethod].call(instance);
        if (result instanceof Promise) {
          scope.registerInit(() => result);
        }
      }
    }
    if (binding.dispose !== undefined) {
      const disposeCallback = binding.dispose;
      scope.registerDisposable(() => disposeCallback(instance));
    }
  }

  private resolveInterceptorInstance(
    scope: ContainerScope<object, object>,
    interceptorCtor: ConcreteConstructor<MethodInterceptor<unknown>>,
    activeStack: Set<symbol>
  ): MethodInterceptor<unknown> {
    const reg = this.interceptors.get(interceptorCtor);
    if (reg !== undefined) {
      return scope.getOrCreate(
        reg.slotSymbol,
        ownerScope => {
          const depArgs = this.resolveDepList(ownerScope, reg.scope, reg.deps, activeStack);
          return Reflect.construct(reg.interceptorCtor, depArgs) as MethodInterceptor<unknown>;
        },
        reg.scope
      );
    }
    return this.getFromScope(scope, interceptorCtor) as MethodInterceptor<unknown>;
  }

  private wrapWithInterceptors(
    scope: ContainerScope<object, object>,
    binding: BindingRecord,
    rawInstance: unknown,
    activeStack: Set<symbol>
  ): unknown {
    if (typeof rawInstance !== 'object' || rawInstance === null) {
      return rawInstance;
    }
    const matchingRules = this.programmaticInterceptors.filter(r => r.targetTypeNames.has(binding.typeName));
    const classInterceptors = binding.classMeta?.classInterceptors ?? [];
    const methodInterceptors = binding.classMeta?.interceptors ?? [];
    if (matchingRules.length === 0 && classInterceptors.length === 0 && methodInterceptors.length === 0) {
      return rawInstance;
    }

    if (binding.kind !== 'class') {
      const steps: InterceptedInterfaceStep[] = matchingRules.map(rule => ({
        interceptor: this.resolveInterceptorInstance(scope, rule.interceptorCtor, activeStack),
        options: rule.options
      }));
      return createInterceptedInterfaceProxy(rawInstance, binding.beanName, steps);
    }

    const lifecycleExcluded = new Set<string>(['constructor']);
    if (binding.classMeta !== undefined) {
      const meta = binding.classMeta;
      for (const list of [
        meta.postConstructMethods,
        meta.preDestroyMethods,
        meta.observerMethods,
        meta.asyncObserverMethods,
        meta.disposerMethods
      ]) {
        for (const methodName of list) {
          lifecycleExcluded.add(methodName);
        }
      }
    }

    return new Proxy(rawInstance, {
      get: (targetObj: object, prop: string | symbol): unknown => {
        const rawValue = Reflect.get(targetObj, prop, targetObj);
        if (typeof rawValue !== 'function' || typeof prop !== 'string' || lifecycleExcluded.has(prop)) {
          return rawValue;
        }
        const steps: InterceptedInterfaceStep[] = [];
        for (const ci of classInterceptors) {
          steps.push({
            interceptor: this.resolveInterceptorInstance(
              scope,
              ci.interceptor as ConcreteConstructor<MethodInterceptor<unknown>>,
              activeStack
            ),
            options: ci.options
          });
        }
        for (const rule of matchingRules) {
          if (rule.methods === undefined || rule.methods.includes(prop)) {
            steps.push({
              interceptor: this.resolveInterceptorInstance(scope, rule.interceptorCtor, activeStack),
              options: rule.options
            });
          }
        }
        for (const mi of methodInterceptors) {
          if (mi.methodName === prop) {
            steps.push({
              interceptor: this.resolveInterceptorInstance(
                scope,
                mi.interceptor as ConcreteConstructor<MethodInterceptor<unknown>>,
                activeStack
              ),
              options: mi.options
            });
          }
        }
        if (steps.length === 0) {
          return rawValue;
        }
        return (...callArgs: unknown[]): unknown => {
          let nextDispatch = (): unknown => (rawValue as (...fnArgs: unknown[]) => unknown).apply(targetObj, callArgs);
          for (let index = steps.length - 1; index >= 0; index--) {
            const step = steps[index];
            const downstream = nextDispatch;
            nextDispatch = (): unknown =>
              (step.interceptor.intercept as NonNullable<MethodInterceptor<unknown>['intercept']>).call(
                step.interceptor,
                {
                  className: binding.beanName,
                  methodName: prop,
                  target: targetObj,
                  args: [...callArgs],
                  options: step.options as never,
                  proceed: downstream
                }
              );
          }
          return nextDispatch();
        };
      }
    });
  }

  private wrapWithDecorators(
    scope: ContainerScope<object, object>,
    binding: BindingRecord,
    instance: unknown,
    activeStack: Set<symbol>
  ): unknown {
    const matching = this.decorators.filter(
      d =>
        d.typeName === binding.typeName &&
        (d.qualifiers.length === 0 ||
          qualifierSetMatches(binding.qualifiers, d.qualifiers, binding.explicitDefault, binding.nonbindingKeys))
    );
    if (matching.length === 0) {
      return instance;
    }
    matching.sort((left, right) => left.priority - right.priority);
    let current = instance;
    for (const dec of matching) {
      const depArgs = this.resolveDepList(scope, binding.scope, dec.deps, activeStack);
      current = Reflect.construct(dec.decoratorCtor, [current, ...depArgs]);
    }
    return current;
  }

  private registerObservers(rootScope: ContainerScope<Record<string, unknown>, Record<string, never>>): void {
    for (const binding of this.bindings) {
      for (const obs of binding.classMeta?.observerBindings ?? []) {
        rootScope.registerObserver(
          obs.channel,
          (event, firingScope) => {
            if (obs.reception === 'IF_EXISTS' && !firingScope.hasInstance(binding.slotSymbol, binding.scope)) {
              return undefined;
            }
            const target = this.resolveBindingInScope(firingScope, binding, new Set()) as Record<
              string,
              (payload: unknown) => Promise<void> | void
            >;
            return target[obs.methodName].call(target, event);
          },
          binding.priority,
          { asyncOnly: obs.asyncOnly }
        );
      }
    }
  }
}
