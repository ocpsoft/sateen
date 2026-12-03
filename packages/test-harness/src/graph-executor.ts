/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CdiContract,
  CdiDeploymentError,
  type ConcreteConstructor,
  type Constructable,
  type ContainerScope,
  createCdiInstance,
  createLazyBeanProxy,
  createNormalScopeProxy,
  type EventMetadata,
  type InjectionPoint,
  invokeAroundConstruct,
  type MethodInterceptor,
  requireActiveScope,
  resolveMultiBinding,
  withInjectionContext
} from '@sateen/cdi';
import type { ResolvedBeanNode, ResolvedConstructorDep, SymbolId, ValidatedBeanGraph } from '@sateen/cdi/codegen';
import { type BeanInstanceEngine, DeploymentLookupFacade } from './deployment-lookup';
import type { ErasedGenericRuntimeToken, TestDeployment } from './index';
import type { InterceptorSubclassFactory } from './interceptor-proxy-factory';
import type { RuntimeBeanLoader } from './module-loader';

/**
 * Executes a {@link ValidatedBeanGraph} in memory for `TestDeployment` integration tests without emitting `.gen.ts` files.
 */
export class InMemoryGraphExecutor implements BeanInstanceEngine {
  private readonly tokensByBeanId = new Map<SymbolId, symbol>();
  private readonly lookupFacade: DeploymentLookupFacade;

  public constructor(
    public readonly graph: ValidatedBeanGraph,
    public readonly ctorByBaseSymbolId: Map<SymbolId, ConcreteConstructor>,
    private readonly rootDir: string,
    private readonly spiPackageDirs: ReadonlyMap<string, string>,
    private readonly loader: RuntimeBeanLoader,
    private readonly interceptorFactory: InterceptorSubclassFactory,
    public readonly runtimeTokens: readonly (Constructable<unknown> | CdiContract<unknown>)[],
    public readonly defaultScopedExternals: ReadonlyMap<string, Readonly<Record<string, unknown>>> = new Map(),
    public readonly erasedGenericTokens: readonly ErasedGenericRuntimeToken[] = []
  ) {
    for (const id of graph.beans.keys()) {
      this.tokensByBeanId.set(id, Symbol(id));
    }
    this.lookupFacade = new DeploymentLookupFacade(this);
  }

  /**
   * Registers all synchronous and asynchronous `@Observes` / `@ObservesAsync` listeners on `scope`.
   */
  public registerObservers(scope: ContainerScope<Record<string, unknown>, Record<string, never>>): void {
    for (const beanId of this.graph.topologicalOrder) {
      const bean = this.graph.beans.get(beanId) as ResolvedBeanNode;
      if (bean.asyncOnly) {
        continue;
      }
      for (const obs of bean.observers) {
        scope.registerObserver(
          obs.channelKey,
          (event, firingScope, eventMetadata) => {
            const activeScope = firingScope as ContainerScope<Record<string, unknown>, Record<string, never>>;
            if (obs.reception === 'IF_EXISTS') {
              const token = this.tokensByBeanId.get(beanId) as symbol;
              if (!activeScope.hasInstance(token, bean.scope)) {
                return;
              }
            }
            const extraArgs = obs.extraDependencies.map(dep =>
              this.evaluateDep(dep, activeScope, undefined, undefined, eventMetadata)
            );
            const target = this.resolveBean(beanId, activeScope) as Record<
              string,
              (payload: unknown, ...rest: unknown[]) => Promise<void> | void
            >;
            return target[obs.methodName].call(target, event, ...extraArgs);
          },
          obs.priority,
          obs.asyncOnly ? { asyncOnly: true } : undefined
        );
      }
    }
  }

  public resolveBean(
    beanId: SymbolId,
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>,
    injectionPoint?: InjectionPoint
  ): object {
    const bean = this.graph.beans.get(beanId) as ResolvedBeanNode;
    if (bean.asyncOnly) {
      throw new CdiDeploymentError(
        'EAGER_DEPENDENCY_ON_LAZY_BEAN',
        `Cannot synchronously resolve @Lazy / async bean '${bean.readableName}'. Use getAsync(...) or getByNameAsync(...) instead.`
      );
    }
    if (bean.scope === 'dependent') {
      const effectiveIp = injectionPoint ?? this.defaultInjectionPoint(bean);
      const created = bean.needsDependentTracking
        ? scope.trackDependentInstance(() => this.instantiateBean(bean, scope, undefined, effectiveIp))
        : this.instantiateBean(bean, scope, undefined, effectiveIp);
      scope.flushSyncInits();
      return created;
    }

    const token = this.tokensByBeanId.get(beanId) as symbol;
    return scope.getOrCreate(token, currentScope => this.instantiateBean(bean, currentScope), bean.scope);
  }

  public async resolveBeanAsync(
    beanId: SymbolId,
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>,
    injectionPoint?: InjectionPoint
  ): Promise<object> {
    const bean = this.graph.beans.get(beanId) as ResolvedBeanNode;
    if (bean.scope === 'dependent') {
      const effectiveIp = injectionPoint ?? this.defaultInjectionPoint(bean);
      const createDependentAsync = async (): Promise<object> => {
        const instance = await this.instantiateBeanAsync(bean, scope, effectiveIp);
        if (bean.postConstructMethods.length > 0) {
          await scope.init();
        }
        return instance;
      };
      return bean.needsDependentTracking
        ? scope.trackDependentInstanceAsync(createDependentAsync)
        : createDependentAsync();
    }

    const token = this.tokensByBeanId.get(beanId) as symbol;
    return scope.getOrCreateAsync(token, currentScope => this.instantiateBeanAsync(bean, currentScope), bean.scope);
  }

  public applyDecorators(
    baseInstance: object,
    decoratorChainIds: readonly SymbolId[],
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>
  ): unknown {
    let wrapped: unknown = baseInstance;
    for (const decId of decoratorChainIds) {
      const decBean = this.graph.beans.get(decId) as ResolvedBeanNode;
      wrapped = this.instantiateBean(decBean, scope, wrapped);
    }
    return wrapped;
  }

  /**
   * Builds the {@link TestDeployment} facade bound to `rootScope`.
   */
  public createDeploymentHandle(
    rootScope: ContainerScope<Record<string, unknown>, Record<string, never>>
  ): TestDeployment {
    return this.lookupFacade.createDeploymentHandle(rootScope);
  }

  private defaultInjectionPoint(bean: ResolvedBeanNode): InjectionPoint {
    return {
      beanClassName: '<root>',
      memberName: '<root>',
      memberKind: 'constructor',
      declaredType: bean.readableName,
      optional: false
    };
  }

  private async ensureBaseConstructor(bean: ResolvedBeanNode): Promise<ConcreteConstructor> {
    const existing = this.ctorByBaseSymbolId.get(bean.baseSymbolId);
    if (existing !== undefined) {
      return existing;
    }
    const loaded = await this.loader.loadBeanConstructor(bean, this.rootDir, this.spiPackageDirs);
    this.ctorByBaseSymbolId.set(bean.baseSymbolId, loaded);
    return loaded;
  }

  private registerProducerDisposer(
    bean: ResolvedBeanNode,
    host: Record<string, unknown>,
    produced: unknown,
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>
  ): void {
    if (bean.disposer === undefined) {
      return;
    }
    const disp = bean.disposer;
    scope.registerDisposable(() => {
      const extraArgs = disp.extraDependencies.map(dep => this.evaluateDep(dep, scope));
      return (host[disp.methodName] as (val: unknown, ...rest: unknown[]) => Promise<void> | void).call(
        host,
        produced,
        ...extraArgs
      );
    });
  }

  private finalizeProducedInstance(
    bean: ResolvedBeanNode,
    hostBeanId: SymbolId,
    host: Record<string, unknown>,
    produced: unknown,
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>
  ): object {
    this.registerProducerDisposer(bean, host, produced, scope);
    if (bean.interceptors.length === 0) {
      return produced as object;
    }
    const HostCtor = this.ctorByBaseSymbolId.get(hostBeanId) as ConcreteConstructor;
    return this.interceptorFactory.wrapProducedInterfaceInstance(
      produced as object,
      bean,
      HostCtor,
      scope,
      this.ctorByBaseSymbolId,
      (intId, activeScope) => this.resolveBean(intId, activeScope) as MethodInterceptor<unknown>
    );
  }

  private instantiateAssistedTarget(
    beanId: SymbolId,
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>,
    assistedArgs: readonly unknown[]
  ): object {
    const bean = this.graph.beans.get(beanId) as ResolvedBeanNode;
    const runCreate = (): object => {
      const args = bean.dependencies.map(dep =>
        dep.kind === 'assisted' ? assistedArgs[dep.paramIndex] : this.evaluateDep(dep, scope)
      );
      return this.constructManagedClassInstance(bean, scope, args, undefined, undefined, true);
    };

    return bean.needsDependentTracking ? scope.trackDependentInstance(runCreate) : runCreate();
  }

  private instantiateBean(
    bean: ResolvedBeanNode,
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>,
    delegateValue?: unknown,
    injectionPoint?: InjectionPoint
  ): object {
    if (bean.assistedFactory !== undefined) {
      const factoryMeta = bean.assistedFactory;
      if (factoryMeta.kind === 'interface') {
        const synthesized: Record<string, (...callArgs: unknown[]) => object> = {};
        for (const method of factoryMeta.methods) {
          synthesized[method.methodName] = (...callArgs: unknown[]): object =>
            this.instantiateAssistedTarget(method.targetBeanId, scope, callArgs);
        }
        return synthesized;
      }

      const AbstractBase = this.ctorByBaseSymbolId.get(bean.baseSymbolId) as unknown as abstract new () => Record<
        string,
        unknown
      >;
      class SynthesizedAssistedFactory extends AbstractBase {}
      for (const method of factoryMeta.methods) {
        Reflect.set(SynthesizedAssistedFactory.prototype, method.methodName, (...callArgs: unknown[]): object =>
          this.instantiateAssistedTarget(method.targetBeanId, scope, callArgs)
        );
      }
      return new SynthesizedAssistedFactory();
    }

    if (bean.producer !== undefined) {
      const prod = bean.producer;
      const host = this.resolveBean(prod.hostBeanId, scope) as Record<string, unknown>;
      const prodArgs = bean.dependencies.map(dep => this.evaluateDep(dep, scope, undefined, injectionPoint));
      const produced =
        prod.memberKind === 'method'
          ? (host[prod.memberName] as (...fnArgs: unknown[]) => unknown).apply(host, prodArgs)
          : host[prod.memberName];
      return this.finalizeProducedInstance(bean, prod.hostBeanId, host, produced, scope);
    }

    const rawArgs = bean.dependencies.map(dep => this.evaluateDep(dep, scope, delegateValue, injectionPoint));
    const args = this.trimTrailingDefaultArgs(bean.dependencies, rawArgs);
    return this.constructManagedClassInstance(bean, scope, args, delegateValue, injectionPoint, false);
  }

  private executeClassConstruction(
    BaseCtor: ConcreteConstructor,
    bean: ResolvedBeanNode,
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>,
    args: readonly unknown[],
    initMemberThunks: readonly (() => unknown)[]
  ): Record<string, () => Promise<void> | void> {
    const interceptorCache = new Map<SymbolId, MethodInterceptor<unknown>>();
    const resolveInterceptor = (
      intId: SymbolId,
      activeScope: ContainerScope<Record<string, unknown>, Record<string, never>>
    ): MethodInterceptor<unknown> => {
      const cached = interceptorCache.get(intId);
      if (cached !== undefined) {
        return cached;
      }
      const resolved = this.resolveBean(intId, activeScope) as MethodInterceptor<unknown>;
      interceptorCache.set(intId, resolved);
      return resolved;
    };

    const EffectiveCtor =
      bean.interceptors.length > 0
        ? this.interceptorFactory.buildInterceptedSubclass(
            BaseCtor,
            bean,
            scope,
            this.ctorByBaseSymbolId,
            resolveInterceptor
          )
        : BaseCtor;

    const constructRaw = (ctorParams: readonly unknown[]): object =>
      initMemberThunks.length > 0
        ? withInjectionContext(initMemberThunks, () => Reflect.construct(EffectiveCtor, ctorParams))
        : Reflect.construct(EffectiveCtor, ctorParams);

    if (bean.constructInterceptors.length > 0) {
      const constructSteps = this.interceptorFactory.buildConstructInterceptorSteps(
        BaseCtor,
        bean,
        scope,
        this.ctorByBaseSymbolId,
        resolveInterceptor
      );
      return scope.runInHostContext(() =>
        invokeAroundConstruct(BaseCtor, args, constructSteps, constructRaw)
      ) as Record<string, () => Promise<void> | void>;
    }

    return scope.runInHostContext(() => constructRaw(args)) as Record<string, () => Promise<void> | void>;
  }

  private constructManagedClassInstance(
    bean: ResolvedBeanNode,
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>,
    args: readonly unknown[],
    delegateValue: unknown,
    injectionPoint: InjectionPoint | undefined,
    immediatePostConstruct: boolean
  ): object {
    const BaseCtor = this.ctorByBaseSymbolId.get(bean.baseSymbolId) as ConcreteConstructor;
    const initMemberThunks = bean.memberDependencies
      .filter(m => m.bindingMode === 'initializer')
      .map(m => () => this.evaluateDep(m.dependency, scope, delegateValue, injectionPoint));
    const propMembers = bean.memberDependencies.filter(m => m.bindingMode === 'property');

    const instance = this.executeClassConstruction(BaseCtor, bean, scope, args, initMemberThunks);

    for (const pm of propMembers) {
      Reflect.set(instance, pm.memberName, this.evaluateDep(pm.dependency, scope, delegateValue, injectionPoint));
    }
    for (const im of bean.initializerMethods) {
      const imArgs = im.dependencies.map(dep => this.evaluateDep(dep, scope, delegateValue, injectionPoint));
      Reflect.apply(
        Reflect.get(instance, im.methodName, instance) as (...fnArgs: unknown[]) => unknown,
        instance,
        imArgs
      );
    }
    for (const method of bean.postConstructMethods) {
      if (immediatePostConstruct) {
        instance[method].call(instance);
      } else {
        scope.registerInit(() => instance[method].call(instance));
      }
    }
    for (const method of bean.preDestroyMethods) {
      scope.registerDisposable(() => instance[method].call(instance));
    }
    return instance;
  }

  private async instantiateBeanAsync(
    bean: ResolvedBeanNode,
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>,
    injectionPoint?: InjectionPoint
  ): Promise<object> {
    const evaluateAsyncOrSync = async (dep: ResolvedConstructorDep): Promise<unknown> => {
      if (dep.kind === 'bean' && !dep.lazyProvider && !dep.asyncProvider && dep.lazyProxy !== true) {
        const targetNode = this.graph.beans.get(dep.beanId) as ResolvedBeanNode;
        if (targetNode.asyncOnly) {
          const base = await this.resolveBeanAsync(dep.beanId, scope, dep.injectionPointMeta);
          return this.applyDecorators(base, dep.decoratorChainIds, scope);
        }
      }
      return this.evaluateDep(dep, scope, undefined, injectionPoint);
    };

    if (bean.producer !== undefined) {
      const prod = bean.producer;
      const hostNode = this.graph.beans.get(prod.hostBeanId) as ResolvedBeanNode;
      const host = (
        hostNode.asyncOnly
          ? await this.resolveBeanAsync(prod.hostBeanId, scope)
          : this.resolveBean(prod.hostBeanId, scope)
      ) as Record<string, unknown>;
      const prodArgs = await Promise.all(bean.dependencies.map(evaluateAsyncOrSync));
      const rawResult =
        prod.memberKind === 'method'
          ? (host[prod.memberName] as (...fnArgs: unknown[]) => unknown).apply(host, prodArgs)
          : host[prod.memberName];
      const produced = prod.isAsync ? await rawResult : rawResult;
      return this.finalizeProducedInstance(bean, prod.hostBeanId, host, produced, scope);
    }

    const BaseCtor = await this.ensureBaseConstructor(bean);
    const args = this.trimTrailingDefaultArgs(
      bean.dependencies,
      await Promise.all(bean.dependencies.map(evaluateAsyncOrSync))
    );
    const initMembers = bean.memberDependencies.filter(m => m.bindingMode === 'initializer');
    const propMembers = bean.memberDependencies.filter(m => m.bindingMode === 'property');
    const resolvedInitValues = await Promise.all(initMembers.map(m => evaluateAsyncOrSync(m.dependency)));

    const instance = this.executeClassConstruction(
      BaseCtor,
      bean,
      scope,
      args,
      resolvedInitValues.map(v => () => v)
    );

    const resolvedPropValues = await Promise.all(propMembers.map(m => evaluateAsyncOrSync(m.dependency)));
    for (let i = 0; i < propMembers.length; i++) {
      Reflect.set(instance, propMembers[i].memberName, resolvedPropValues[i]);
    }
    for (const im of bean.initializerMethods) {
      const imArgs = await Promise.all(im.dependencies.map(evaluateAsyncOrSync));
      Reflect.apply(
        Reflect.get(instance, im.methodName, instance) as (...fnArgs: unknown[]) => unknown,
        instance,
        imArgs
      );
    }
    for (const method of bean.postConstructMethods) {
      scope.registerInit(() => instance[method].call(instance));
    }
    for (const method of bean.preDestroyMethods) {
      scope.registerDisposable(() => instance[method].call(instance));
    }
    return instance;
  }

  private trimTrailingDefaultArgs(
    deps: readonly ResolvedConstructorDep[],
    args: readonly unknown[]
  ): readonly unknown[] {
    let end = args.length;
    while (end > 0 && args[end - 1] === undefined) {
      const dep = deps[end - 1];
      if (dep.kind !== 'optionalMissing' || dep.hasDefaultValue !== true) {
        break;
      }
      end -= 1;
    }
    return end === args.length ? args : args.slice(0, end);
  }

  private evaluateDep(
    dep: ResolvedConstructorDep,
    scope: ContainerScope<Record<string, unknown>, Record<string, never>>,
    delegateValue?: unknown,
    injectionPoint?: InjectionPoint,
    eventMetadata?: EventMetadata
  ): unknown {
    if (dep.kind === 'delegate' || dep.kind === 'assisted') {
      return delegateValue;
    }
    if (dep.kind === 'injectionPoint' || dep.kind === 'eventMetadata') {
      return dep.kind === 'injectionPoint' ? injectionPoint : eventMetadata;
    }
    if (dep.kind === 'optionalMissing') {
      return dep.undefinedProviderMode === 'async'
        ? async () => undefined
        : dep.undefinedProviderMode === 'sync'
          ? () => undefined
          : undefined;
    }
    if (dep.kind === 'external') {
      if (dep.asyncProvider) {
        return async () => scope.externals[dep.externalProperty];
      }
      return dep.lazyProvider ? () => scope.externals[dep.externalProperty] : scope.externals[dep.externalProperty];
    }
    if (dep.kind === 'event') {
      return scope.getEventEmitter(dep.channelKeys, {
        injectionPoint: dep.injectionPointMeta,
        subtypeSupertypes: dep.subtypeSupertypes
      });
    }
    if (dep.kind === 'instance') {
      return createCdiInstance(
        dep.candidates.map(cand => {
          const candBean = this.graph.beans.get(cand.beanId) as ResolvedBeanNode;
          const trackDecorated = cand.decoratorChainIds.length > 0 && candBean.needsDependentTracking;
          const resolveSync = (): unknown =>
            this.applyDecorators(
              this.resolveBean(cand.beanId, scope, dep.injectionPointMeta),
              cand.decoratorChainIds,
              scope
            );
          const resolveAsync = async (): Promise<unknown> =>
            this.applyDecorators(
              await this.resolveBeanAsync(cand.beanId, scope, dep.injectionPointMeta),
              cand.decoratorChainIds,
              scope
            );
          return {
            name: cand.name,
            exposedTypes: cand.exposedTypes,
            qualifier: cand.qualifier,
            qualifiers: cand.qualifiers,
            explicitDefault: cand.explicitDefault,
            nonbindingKeys: cand.nonbindingKeys,
            primary: cand.primary,
            alternative: cand.alternative,
            priority: cand.priority,
            isOpenSpecialization: cand.isOpenSpecialization,
            resolve: candBean.lazy
              ? undefined
              : () => (trackDecorated ? scope.trackDependentInstance(resolveSync) : resolveSync()),
            resolveAsync: () => (trackDecorated ? scope.trackDependentInstanceAsync(resolveAsync) : resolveAsync())
          };
        }),
        scope,
        dep.label,
        dep.qualifiers
      );
    }
    if (dep.kind === 'collection') {
      return resolveMultiBinding(
        scope,
        dep.label,
        dep.itemBeans.map(item => ({
          name: item.name,
          priority: item.priority,
          resolve: () =>
            this.applyDecorators(
              this.resolveBean(item.beanId, scope, item.injectionPointMeta),
              item.decoratorChainIds,
              scope
            )
        })),
        dep.qualifiers
      );
    }
    if (dep.kind === 'map') {
      return new Map(
        dep.entries.map(entry => {
          if (dep.valueMode === 'asyncProvider') {
            return [
              entry.mapKey,
              async () =>
                this.applyDecorators(
                  await this.resolveBeanAsync(entry.beanId, scope, entry.injectionPointMeta),
                  entry.decoratorChainIds,
                  scope
                )
            ] as const;
          }
          const resolveSync = (): unknown =>
            this.applyDecorators(
              this.resolveBean(entry.beanId, scope, entry.injectionPointMeta),
              entry.decoratorChainIds,
              scope
            );
          return [entry.mapKey, dep.valueMode === 'provider' ? resolveSync : resolveSync()] as const;
        })
      );
    }
    if (dep.asyncProvider) {
      return async () =>
        this.applyDecorators(
          await this.resolveBeanAsync(dep.beanId, scope, dep.injectionPointMeta),
          dep.decoratorChainIds,
          scope
        );
    }
    if (dep.lazyProxy === true) {
      const targetBean = this.graph.beans.get(dep.beanId) as ResolvedBeanNode;
      const load = async (): Promise<object> => {
        const activeScope =
          dep.ambientProxyScope !== undefined
            ? (requireActiveScope(dep.ambientProxyScope, targetBean.readableName, scope) as ContainerScope<
                Record<string, unknown>,
                Record<string, never>
              >)
            : scope;
        const resolveWrapped = async (): Promise<object> =>
          this.applyDecorators(
            await this.resolveBeanAsync(dep.beanId, activeScope, dep.injectionPointMeta),
            dep.decoratorChainIds,
            activeScope
          ) as object;
        return dep.decoratorChainIds.length > 0 && targetBean.needsDependentTracking
          ? activeScope.trackDependentInstanceAsync(resolveWrapped)
          : resolveWrapped();
      };
      return createLazyBeanProxy(
        load,
        dep.lazyProxyMethods,
        targetBean.scope === 'dependent' ? { memoize: true } : undefined
      );
    }
    if (dep.ambientProxyScope !== undefined) {
      const targetBean = this.graph.beans.get(dep.beanId) as ResolvedBeanNode;
      const protoCtor =
        dep.decoratorChainIds.length === 0 && targetBean.producer === undefined
          ? this.ctorByBaseSymbolId.get(targetBean.baseSymbolId)
          : undefined;
      return createNormalScopeProxy(
        dep.ambientProxyScope,
        targetBean.readableName,
        activeScope =>
          this.applyDecorators(
            this.resolveBean(dep.beanId, activeScope, dep.injectionPointMeta),
            dep.decoratorChainIds,
            activeScope
          ) as object,
        scope,
        protoCtor
      );
    }
    const resolveNow = (): unknown =>
      this.applyDecorators(this.resolveBean(dep.beanId, scope, dep.injectionPointMeta), dep.decoratorChainIds, scope);
    return dep.lazyProvider ? resolveNow : resolveNow();
  }
}
