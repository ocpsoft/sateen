/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type ts from 'typescript';
import type { BeanScope, DiscoveryMode, MapKeyValue, UnannotatedScope } from '../../types';
import type { CanonicalTypeExpr } from '../generic-types';
import type {
  AstSourceSpan,
  CdiAlternativesConfig,
  ExternalDependencyConfig,
  ParsedAssistedFactoryMethod,
  ParsedClassInfo,
  ParsedDisposerMethod,
  ParsedProducerMember,
  SymbolId
} from '../models';
import type { ResolvedBeanNode, ResolvedExternalSlot, ResolvedStartupTask } from './graph-node-types';

/**
 * Public interface binding exposed as a named `resolve<InterfaceName>` (or `resolve<InterfaceName>Async`) function in generated containers.
 */
export type ExposedInterfaceBinding = {
  /**
   * Canonical {@link SymbolId} of the exported interface.
   */
  readonly interfaceSymbolId: SymbolId;

  /**
   * Exported TypeScript interface identifier.
   */
  readonly interfaceName: string;

  /**
   * Canonical file path declaring the exported interface.
   */
  readonly filePath: string;

  /**
   * Winning target bean {@link SymbolId} backing unqualified resolution of this interface.
   */
  readonly targetBeanId: SymbolId;

  /**
   * Ordered `@Decorator` bean IDs wrapping unqualified resolution of this interface.
   */
  readonly decoratorChainIds: readonly SymbolId[];

  /**
   * Whether the target bean backing this interface is asynchronous-only (`@Lazy()` or `async` `@Produces()`).
   */
  readonly asyncOnly: boolean;

  /**
   * When `asyncOnly === true`, whether this exposed interface contract is 100%-async proxyable.
   */
  readonly lazyProxyable?: boolean;

  /**
   * Public async method names on this exposed interface contract when `lazyProxyable === true`.
   */
  readonly lazyProxyMethods?: readonly string[];

  /**
   * Whether the declaring module also exports a runtime `defineContract<Interface>('Interface')` companion value token.
   */
  readonly hasContractToken?: boolean;

  /**
   * Whether the declaring module already defines a runtime value binding with the same identifier as this interface.
   */
  readonly hasValueDeclaration?: boolean;
};

/**
 * Exported generic TypeScript `interface` declaration (`export interface Repository<EntityType>`) exposed for module augmentation.
 */
export type ExposedGenericInterfaceDeclaration = {
  /**
   * Canonical base {@link SymbolId} of the exported generic interface.
   */
  readonly interfaceSymbolId: SymbolId;

  /**
   * Exported TypeScript interface identifier.
   */
  readonly interfaceName: string;

  /**
   * Canonical file path or `pkg://` specifier declaring the interface.
   */
  readonly filePath: string;

  /**
   * Ordered generic type parameter names declared on the interface (`['EntityType']`).
   */
  readonly typeParameters: readonly string[];

  /**
   * Whether an exported unqualified `defineContract` companion value exists alongside the interface.
   */
  readonly hasContractToken?: boolean;

  /**
   * Whether the declaring module defines any runtime value binding with the same identifier as this interface.
   */
  readonly hasValueDeclaration?: boolean;
};

/**
 * Concrete parameterized interface/abstract-class specialization (`'Repository<Order>'`) or qualified contract binding exposed to framework bridges.
 */
export type ExposedContractSpecialization = {
  /**
   * Canonical parameterized or base {@link SymbolId} of the contract.
   */
  readonly contractSymbolId: SymbolId;

  /**
   * Human-readable TypeScript contract key (`'Repository<Order>'` or `'PaymentGateway'`).
   */
  readonly contractName: string;

  /**
   * Canonical base {@link SymbolId} of the unparameterized interface or abstract class.
   */
  readonly baseSymbolId: SymbolId;

  /**
   * Optional `@Named` or canonical structured qualifier string when this binding is qualified.
   */
  readonly qualifier?: string;

  /**
   * Winning target bean {@link SymbolId} backing this binding.
   */
  readonly targetBeanId: SymbolId;

  /**
   * Ordered `@Decorator` bean IDs wrapping this interface specialization (`[]` when undecorated).
   */
  readonly decoratorChainIds: readonly SymbolId[];

  /**
   * Exported wrapper suffix (`'Repository_Card'`) emitted in `.gen.ts` when `decoratorChainIds` is non-empty on an unqualified generic specialization.
   */
  readonly resolverIdentifier?: string;

  /**
   * Whether the target bean backing this specialization is asynchronous-only (`@Lazy()` or `async` `@Produces()`).
   */
  readonly asyncOnly: boolean;

  /**
   * When `asyncOnly === true`, whether this exposed contract specialization is 100%-async proxyable.
   */
  readonly lazyProxyable?: boolean;

  /**
   * Public async method names on this exposed contract specialization when `lazyProxyable === true`.
   */
  readonly lazyProxyMethods?: readonly string[];
};

/**
 * Exported open generic bean class metadata (`@Singleton() export class MongoRepository<EntityType>`) used for runtime generic-erasure guards.
 */
export type OpenGenericClassInfo = {
  /**
   * Canonical base {@link SymbolId} of the open generic class.
   */
  readonly baseSymbolId: SymbolId;

  /**
   * Declared class identifier (`'MongoRepository'`).
   */
  readonly className: string;

  /**
   * Canonical declaring file path or `pkg://` specifier.
   */
  readonly filePath: string;

  /**
   * Whether the class is exported from its declaring module.
   */
  readonly exported: boolean;

  /**
   * Ordered generic type parameter names declared on the class (`['EntityType']`).
   */
  readonly typeParameters: readonly string[];
};

/**
 * Public `abstract class` binding exposed as an unambiguously resolvable runtime constructor contract in generated bridges and `TestDeployment`.
 */
export type ExposedAbstractClassBinding = {
  /**
   * Canonical {@link SymbolId} of the exported `abstract class`.
   */
  readonly classSymbolId: SymbolId;

  /**
   * Exported TypeScript `abstract class` identifier.
   */
  readonly className: string;

  /**
   * Canonical file path declaring the exported `abstract class`.
   */
  readonly filePath: string;

  /**
   * Winning target bean {@link SymbolId} backing unqualified resolution of this `abstract class`.
   */
  readonly targetBeanId: SymbolId;

  /**
   * Whether the target bean backing this `abstract class` is asynchronous-only (`@Lazy()` or `async` `@Produces()`).
   */
  readonly asyncOnly: boolean;

  /**
   * When `asyncOnly === true`, whether this exposed `abstract class` contract is 100%-async proxyable.
   */
  readonly lazyProxyable?: boolean;

  /**
   * Public async method names on this exposed `abstract class` contract when `lazyProxyable === true`.
   */
  readonly lazyProxyMethods?: readonly string[];
};

/**
 * Exported workspace type reference required by generated `.gen.ts` `import type` declarations.
 */
export type ReferencedWorkspaceTypeImport = {
  /**
   * Canonical source file path exporting `exportedName`.
   */
  readonly filePath: string;

  /**
   * Exported TypeScript type/interface/class identifier.
   */
  readonly exportedName: string;
};

/**
 * Validated Dagger `@Component`-style subgraph slice rooted at `@ContainerRoot` annotations or `CdiConfig.entrypoints`.
 */
export type ValidatedEntrypointSlice = {
  /**
   * PascalCase prefix used for `create<Name>Scope`, `create<Name>Container`, and `bootstrap<Name>Container`.
   */
  readonly name: string;

  /**
   * Topologically ordered bean IDs reachable within this slice's subgraph.
   */
  readonly beanIds: readonly SymbolId[];

  /**
   * Subset of `graph.externals` transitively required by beans in this slice.
   */
  readonly externals: readonly ResolvedExternalSlot[];

  /**
   * Child-scope external slots transitively required by beans in this slice, keyed by scope name.
   */
  readonly scopedExternals: ReadonlyMap<string, readonly ResolvedExternalSlot[]>;

  /**
   * Subset of `graph.exposedInterfaces` backed by beans in this slice.
   */
  readonly exposedInterfaces: readonly ExposedInterfaceBinding[];

  /**
   * Subset of `graph.exposedAbstractClasses` backed by beans in this slice.
   */
  readonly exposedAbstractClasses?: readonly ExposedAbstractClassBinding[];

  /**
   * Subset of `graph.exposedGenericInterfaces` backed by beans in this slice.
   */
  readonly exposedGenericInterfaces?: readonly ExposedGenericInterfaceDeclaration[];

  /**
   * Subset of `graph.exposedSpecializations` backed by beans in this slice.
   */
  readonly exposedSpecializations?: readonly ExposedContractSpecialization[];

  /**
   * Subset of `graph.augmentableInterfaces` backed by beans in this slice.
   */
  readonly augmentableInterfaces?: readonly ExposedInterfaceBinding[];

  /**
   * Whether any eager singleton bean (or its synchronous instantiation closure) in this slice has an asynchronous `@PostConstruct` hook.
   */
  readonly hasEagerAsyncLifecycle: boolean;

  /** Resolved `@Startup` tasks active within this slice in execution priority order. */
  readonly startupTasks?: readonly ResolvedStartupTask[];

  /** Resolved `@MapKey(phase)` `StartupPhaseHandler` bean IDs active within this slice, keyed by phase name. */
  readonly startupPhaseHandlers?: ReadonlyMap<string, SymbolId>;

  /** Optional resolved `StartupErrorHandler` bean ID active within this slice. */
  readonly startupErrorHandlerBeanId?: SymbolId;
};

/**
 * Complete, cycle-free, scope-verified CDI dependency graph consumed by both `.gen.ts` emission and `TestDeployment`.
 */
export type ValidatedBeanGraph = {
  /**
   * All validated managed beans, `@Produces()` beans, and `@Decorator` nodes keyed by {@link SymbolId}.
   */
  readonly beans: ReadonlyMap<SymbolId, ResolvedBeanNode>;

  /**
   * Deterministic topological instantiation order (dependencies before dependents).
   */
  readonly topologicalOrder: readonly SymbolId[];

  /**
   * Resolved external runtime input slots required by the container.
   */
  readonly externals: readonly ResolvedExternalSlot[];

  /**
   * Child-scope external runtime input slots declared via `CdiScopeExternals<ScopeName>`, keyed by scope name.
   */
  readonly scopedExternals: ReadonlyMap<string, readonly ResolvedExternalSlot[]>;

  /**
   * Source `extends CdiExternals` interfaces discovered during scanning.
   */
  readonly externalsSourceInterfaces: readonly {
    /**
     * File path declaring the `CdiExternals` sub-interface.
     */
    readonly filePath: string;

    /**
     * Declared TypeScript interface name.
     */
    readonly interfaceName: string;
  }[];

  /**
   * Unambiguously resolvable exported 0-type-parameter interfaces exposed on generated containers.
   */
  readonly exposedInterfaces: readonly ExposedInterfaceBinding[];

  /**
   * Unambiguously resolvable exported 0-type-parameter `abstract class` supertypes exposed as contract tokens.
   */
  readonly exposedAbstractClasses?: readonly ExposedAbstractClassBinding[];

  /**
   * Exported generic TypeScript `interface` declarations (`Repository<EntityType>`) implemented by templates or beans in the graph.
   */
  readonly exposedGenericInterfaces?: readonly ExposedGenericInterfaceDeclaration[];

  /**
   * Parameterized interface/abstract-class specializations (`Repository<Order>`) and qualified interface bindings exposed to framework bridges.
   */
  readonly exposedSpecializations?: readonly ExposedContractSpecialization[];

  /**
   * All exported 0-type-parameter interfaces implemented by at least one resolved bean in the graph (including interfaces with only qualified implementations).
   */
  readonly augmentableInterfaces?: readonly ExposedInterfaceBinding[];

  /**
   * Open generic bean classes discovered in the graph, used to register runtime `GENERIC_TOKEN_ERASED` sentinels.
   */
  readonly openGenericClasses?: readonly OpenGenericClassInfo[];

  /**
   * Sorted list of custom contextual scope names (`'request'`, `'tenant'`, etc.) referenced in the graph.
   */
  readonly customScopes: readonly string[];

  /**
   * Additional workspace `import type` bindings required for generic type arguments, externals, producers, events, and decorators.
   */
  readonly referencedTypeImports: readonly ReferencedWorkspaceTypeImport[];

  /**
   * Whether any eager singleton bean (or its synchronous instantiation closure) in the root container has an asynchronous `@PostConstruct` hook.
   */
  readonly hasEagerAsyncLifecycle: boolean;

  /**
   * Validated scoped entrypoint slices declared via `@ContainerRoot` or `CdiConfig.entrypoints`, sorted by slice name.
   */
  readonly slices: readonly ValidatedEntrypointSlice[];

  /** Resolved `@Startup` tasks active in the root container graph in execution priority order. */
  readonly startupTasks?: readonly ResolvedStartupTask[];

  /** Resolved `@MapKey(phase)` `StartupPhaseHandler` bean IDs keyed by custom phase name. */
  readonly startupPhaseHandlers?: ReadonlyMap<string, SymbolId>;

  /** Optional resolved `StartupErrorHandler` bean ID in the container graph. */
  readonly startupErrorHandlerBeanId?: SymbolId;
};

/**
 * Options controlling `BeanGraphBuilder.build`.
 */
export type BuildGraphOptions = {
  /**
   * Bean discovery mode (`'all'`, `'smart'`, or `'annotated'`).
   */
  readonly discoveryMode?: DiscoveryMode;

  /**
   * Default scope assigned to unannotated concrete classes (`'dependent'` or `'singleton'`).
   */
  readonly defaultUnannotatedScope?: UnannotatedScope;

  /**
   * Programmatically registered external dependency slots.
   */
  readonly programmaticExternals?: readonly ExternalDependencyConfig[];

  /**
   * Declarative entrypoint slice map (`SliceName -> readonly RootSymbolName[]`) merged with `@ContainerRoot` annotations.
   */
  readonly entrypoints?: Readonly<Record<string, readonly string[]>>;

  /**
   * Root container prefix (defaults to `'App'`), validated against slice prefixes to prevent symbol collisions.
   */
  readonly containerPrefix?: string;

  /**
   * Set of class {@link SymbolId}s promoted to high-priority `@Alternative` status (used by `TestDeployment.addAlternatives`).
   */
  readonly forcedAlternatives?: ReadonlySet<SymbolId>;

  /**
   * Optional priority overrides for {@link forcedAlternatives} entries when layered test deployments rank inner alternatives above outer ones.
   */
  readonly forcedAlternativePriorities?: ReadonlyMap<SymbolId, number>;

  /**
   * Optional allowlist of root class {@link SymbolId}s restricting deployment membership (used by `TestDeployment.addClasses`).
   */
  readonly allowedClasses?: ReadonlySet<SymbolId>;

  /**
   * Active environment profile names evaluated against `@Profile(...)` annotations.
   */
  readonly profiles?: readonly string[];

  /**
   * Declarative `@Alternative` enablement list (class names or `{ classes, stereotypes }` from `beans.json`).
   */
  readonly alternatives?: CdiAlternativesConfig;

  /**
   * Explicit enabled `MethodInterceptor` class names and outermost-to-innermost execution order from `beans.json`.
   */
  readonly interceptors?: readonly string[];

  /**
   * Explicit enabled `@Decorator` class names and outermost-to-innermost execution order from `beans.json`.
   */
  readonly decorators?: readonly string[];

  /**
   * Explicitly registered `ServiceProviderDescriptor`, `cdi-spi.json`, and cross-package `beans.json` symbol IDs retained even when `discoveryMode === 'none'`.
   */
  readonly injectedSymbolIds?: ReadonlySet<SymbolId>;

  /**
   * Explicit root bean class, specialized contract, or interface names anchoring transitive root-reachability pruning.
   */
  readonly roots?: readonly string[];

  /**
   * Whether unreachable beans outside `roots` and `@ContainerRoot` / `entrypoints` slices are pruned from the validated graph.
   */
  readonly pruneUnreachable?: boolean;

  /**
   * Optional lazy TypeScript `Program` provider used by `AsyncContractInspector` when inspecting type aliases,
   * utility types (`Pick`/`Omit`/`Readonly`), generics, or inferred class method return types on lazy proxy edges.
   */
  readonly resolveTypeProgram?: () => ts.Program | undefined;
};

/**
 * Internal resolved effects of `defineScope`, `defineStereotype`, `defineQualifier`, and `bindInterceptor` decorators.
 */
export type ResolvedCustomDecoratorEffects = {
  readonly matchedAnyCdiDecorator: boolean;
  readonly resolvedScope?: BeanScope;
  readonly resolvedScopeProxied: boolean;
  readonly resolvedScopeParent?: string;
  readonly effectiveQualifier?: string;
  readonly effectiveQualifiers: readonly string[];
  readonly effectiveNonbindingKeys: readonly string[];
  readonly effectiveAlternative: boolean;
  readonly effectivePriority: number;
  readonly effectiveLazy: boolean;
  readonly appliedStereotypes: readonly string[];
  readonly stereotypeInterceptors: readonly { readonly originFile: string; readonly interceptorIdent: string }[];
  readonly boundClassInterceptors: readonly {
    readonly originFile: string;
    readonly interceptorIdent: string;
    readonly factoryExport: string;
    readonly optionsExpression?: string;
  }[];
};

/**
 * Internal `@Produces` / `@Disposes` source record attached to a producer candidate.
 */
export type ProducerRecordSource = {
  readonly hostRecord: CandidateClassRecord;
  readonly member: ParsedProducerMember;
  readonly producedExpr: CanonicalTypeExpr;
  readonly producedTypeText: string;
  matchedDisposer?: ParsedDisposerMethod;
};

/**
 * Internal `@AssistedFactory` source metadata attached to a synthesized factory candidate.
 */
export type AssistedFactoryRecordSource = {
  readonly kind: 'interface' | 'abstractClass';
  readonly factoryName: string;
  readonly filePath: string;
  readonly exported: boolean;
  readonly nameSpan?: AstSourceSpan;
  readonly methods: readonly ParsedAssistedFactoryMethod[];
};

/**
 * Internal candidate bean/decorator record indexed prior to graph edge resolution.
 */
export type CandidateClassRecord = {
  readonly id: SymbolId;
  readonly baseId: SymbolId;
  readonly info: ParsedClassInfo;
  resolvedScope: BeanScope | undefined;
  readonly resolvedScopeProxied: boolean;
  readonly resolvedScopeParent?: string;
  effectiveAnnotated: boolean;
  effectiveQualifier: string | undefined;
  effectiveQualifiers: readonly string[];
  effectiveExplicitDefault: boolean;
  effectiveNonbindingKeys: readonly string[];
  effectiveMapKey: MapKeyValue | undefined;
  readonly appliedStereotypes: readonly string[];
  readonly effectivePrimary: boolean;
  readonly effectiveAlternative: boolean;
  readonly effectivePriority: number;
  readonly effectiveLazy: boolean;
  readonly stereotypeInterceptors: readonly { readonly originFile: string; readonly interceptorIdent: string }[];
  readonly boundClassInterceptors: readonly {
    readonly originFile: string;
    readonly interceptorIdent: string;
    readonly factoryExport: string;
    readonly optionsExpression?: string;
  }[];
  readonly supertypeExprs: readonly CanonicalTypeExpr[];
  readonly supertypeIds: readonly SymbolId[];
  readonly supertypeNames: readonly string[];
  readonly exposedTypeExprs: readonly CanonicalTypeExpr[];
  readonly exposedTypeIds: readonly SymbolId[];
  readonly exposedTypeNames: readonly string[];
  readonly forcedAlternative: boolean;
  readonly forcedAlternativePriority?: number;
  readonly isOpenSpecialization: boolean;
  readonly substitutions: ReadonlyMap<string, CanonicalTypeExpr>;
  readonly specializationArgs: readonly CanonicalTypeExpr[];
  readonly producerSource?: ProducerRecordSource;
  readonly assistedFactorySource?: AssistedFactoryRecordSource;
};

/**
 * Internal open generic class or decorator template (`class MemoryCache<T>`).
 */
export type OpenGenericTemplate = {
  readonly baseId: SymbolId;
  readonly info: ParsedClassInfo;
  readonly customEffects: ResolvedCustomDecoratorEffects;
  readonly forcedAlternative: boolean;
  readonly forcedAlternativePriority?: number;
  readonly selfPattern: CanonicalTypeExpr;
  readonly supertypePatterns: readonly CanonicalTypeExpr[];
  readonly exposedPatterns: readonly CanonicalTypeExpr[];
  readonly delegatePattern?: CanonicalTypeExpr;
};

/**
 * Ancestor-to-leaf frame in a class inheritance chain with propagated generic substitutions.
 */
export type HeritageFrame = {
  readonly cls: ParsedClassInfo;
  readonly filePath: string;
  readonly substitutions: ReadonlyMap<string, CanonicalTypeExpr>;
};

/**
 * Dynamic auto-discovery and open-generic specialization callbacks active during queue resolution.
 */
export interface DynamicDiscoveryHooks {
  enqueueRecord(record: CandidateClassRecord): void;
  tryDiscoverConcreteClass(symbolId: SymbolId): CandidateClassRecord | undefined;
  findOpenBeanSpecializations(
    targetExpr: CanonicalTypeExpr,
    requestedQualifiers: readonly string[]
  ): readonly CandidateClassRecord[];
  resolveDecoratorsForTarget(targetExpr: CanonicalTypeExpr, targetId: SymbolId): readonly SymbolId[];
  isAssistedTargetClass?(symbolId: SymbolId): boolean;
}

/**
 * Behavioral contract for a compile-time CDI graph validation rule.
 */
export interface GraphValidationPass {
  validate(
    beans: ReadonlyMap<SymbolId, ResolvedBeanNode>,
    proxiedScopes: ReadonlySet<string>,
    scopeParents?: ReadonlyMap<string, string>
  ): void;
}
