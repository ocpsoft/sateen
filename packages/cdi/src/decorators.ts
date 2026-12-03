/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from './errors';
import { readContractMetadata } from './runtime/contract-token';
import {
  ensureMetadataSymbol,
  forLegacyMetadata,
  forProducerMemberMetadata,
  forStage3Metadata,
  type MutableClassMetadataRecord,
  type MutableProducerRecord,
  readBeanMetadata
} from './runtime/metadata-registry';
import {
  formatQualifierRecord,
  formatQualifierSetKey,
  isCustomStructuredQualifier,
  resolveObserverChannelKey,
  resolveStoredQualifiers
} from './runtime/qualifier-utils';
import type {
  Any as AnyBrandType,
  BeanRuntimeMetadata,
  ClassInterceptorMetadata,
  Constructable,
  Default as DefaultBrandType,
  DefineQualifierOptions,
  DefineStartupOptions,
  Lazy as LazyBrandType,
  MapKeyValue,
  MethodInterceptor,
  Named as NamedType,
  ObserveOptions,
  Qualified as QualifiedType,
  QualifierRecord,
  QualifierSpecShape,
  QualifierTypeSpec,
  ScopeOptions,
  StartupCustomSpecShape,
  StartupMetadataRecord,
  StartupOptions,
  StartupOptionValue,
  StartupRequiredKeys,
  StereotypeOptions,
  UniversalBeanDecorator,
  UniversalClassDecorator,
  UniversalFieldDecorator,
  UniversalInterceptorDecorator,
  UniversalLazyDecorator,
  UniversalMethodDecorator,
  UniversalProducesDecorator
} from './types';

export { ensureMetadataSymbol };

/**
 * Erased compile-time qualifier brand paired with the `@Named('...')` decorator via declaration merging.
 */
export type Named<BeanType, Name extends string> = NamedType<BeanType, Name>;

/**
 * Erased compile-time structured or multi-qualifier brand paired with `@Qualifier({ ... })` and {@link defineQualifier}.
 */
export type Qualified<BeanType, Spec extends QualifierTypeSpec = QualifierRecord> = QualifiedType<BeanType, Spec>;

/**
 * Erased compile-time JSR-365 `@Any` built-in qualifier brand paired with the {@link Any} decorator via declaration merging.
 */
export type Any<BeanType> = AnyBrandType<BeanType>;

/**
 * Erased compile-time JSR-365 `@Default` built-in qualifier brand paired with the {@link Default} decorator via declaration merging.
 */
export type Default<BeanType> = DefaultBrandType<BeanType>;

/**
 * Erased compile-time lazy client proxy brand paired with the {@link Lazy} decorator via declaration merging.
 */
export type Lazy<TargetType> = LazyBrandType<TargetType>;

function isStage3Context(
  arg: unknown
): arg is { readonly kind: string; readonly name?: string | symbol; readonly metadata?: DecoratorMetadataObject } {
  return typeof arg === 'object' && arg !== null && 'kind' in arg;
}

function appendUniqueMember(targetList: string[] | undefined, memberName: string): string[] {
  const list = targetList ?? [];
  if (!list.includes(memberName)) {
    list.push(memberName);
  }
  return list;
}

function validateNonEmptyIdentifier(label: string, value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new CdiDeploymentError('CONFIGURATION_ERROR', `${label} must be a non-empty string.`);
  }
  return trimmed;
}

function decapitalizeIdentifier(name: string): string {
  return `${name.charAt(0).toLowerCase()}${name.slice(1)}`;
}

function createUniversalDecorator<DecoratorType>(
  onClass: (meta: MutableClassMetadataRecord, className: string) => void,
  onMember: (meta: MutableClassMetadataRecord, memberName: string) => void
): DecoratorType {
  const decorator = (first: unknown, second?: unknown): void => {
    if (isStage3Context(second)) {
      if (second.kind === 'class') {
        onClass(forStage3Metadata(second.metadata as object), String(second.name));
        return;
      }
      if (second.metadata !== undefined) {
        onMember(forStage3Metadata(second.metadata), String(second.name));
      }
      return;
    }
    if (second === undefined) {
      const ctor = first as Constructable;
      onClass(forLegacyMetadata(ctor), ctor.name);
      return;
    }
    const proto = first as { constructor: Constructable };
    onMember(forLegacyMetadata(proto.constructor), String(second));
  };
  return decorator as DecoratorType;
}

function createClassDecorator(
  mutator: (meta: MutableClassMetadataRecord, className: string) => void
): UniversalClassDecorator {
  return <TargetType extends Constructable>(value: TargetType, context?: ClassDecoratorContext<TargetType>): void => {
    if (context !== undefined && typeof context === 'object' && context.metadata !== undefined) {
      mutator(forStage3Metadata(context.metadata), String(context.name));
      return;
    }
    mutator(forLegacyMetadata(value), value.name);
  };
}

function createBeanDecorator(
  onClass: (meta: MutableClassMetadataRecord, className: string) => void,
  onProducer: (producer: MutableProducerRecord, memberName: string) => void
): UniversalBeanDecorator {
  return createUniversalDecorator<UniversalBeanDecorator>(onClass, (meta, memberName) => {
    onProducer(forProducerMemberMetadata(meta, memberName), memberName);
  });
}

function createMemberOnlyDecorator<DecoratorType>(
  mutator: (meta: MutableClassMetadataRecord, memberName: string, isMethod: boolean) => void
): DecoratorType {
  const decorator = (first: unknown, second: unknown, third?: PropertyDescriptor): void => {
    if (isStage3Context(second)) {
      if (second.metadata !== undefined) {
        mutator(forStage3Metadata(second.metadata), String(second.name), second.kind === 'method');
      }
      return;
    }
    const proto = first as { constructor: Constructable };
    mutator(forLegacyMetadata(proto.constructor), String(second), third !== undefined);
  };
  return decorator as DecoratorType;
}

function createMethodDecorator<MethodType = (...args: never[]) => unknown>(
  mutator: (meta: MutableClassMetadataRecord, methodName: string) => void
): UniversalMethodDecorator<MethodType> {
  return createMemberOnlyDecorator<UniversalMethodDecorator<MethodType>>(mutator);
}

/**
 * Marks a class or `@Produces()` member as a container-wide singleton bean (`'singleton'` scope).
 */
export function Singleton(): UniversalBeanDecorator {
  return createBeanDecorator(
    meta => {
      meta.scope = 'singleton';
      meta.hasExplicitScope = true;
    },
    producer => {
      producer.scope = 'singleton';
      producer.hasExplicitScope = true;
    }
  );
}

/**
 * Alias for {@link Singleton} matching JSR-365 `@ApplicationScoped` naming.
 */
export function ApplicationScoped(): UniversalBeanDecorator {
  return Singleton();
}

/**
 * Marks a class or `@Produces()` member with JSR-365 `@Dependent` pseudo-scope (creates a dedicated instance per injection point).
 */
export function Dependent(): UniversalBeanDecorator {
  return createBeanDecorator(
    meta => {
      meta.scope = 'dependent';
      meta.hasExplicitScope = true;
    },
    producer => {
      producer.scope = 'dependent';
      producer.hasExplicitScope = true;
    }
  );
}

/**
 * Marks a class or `@Produces()` member with a custom user-defined contextual scope name (for example `'request'` or `'tenant'`).
 *
 * @param scopeName - Non-empty custom scope identifier.
 */
export function Scoped(scopeName: string): UniversalBeanDecorator {
  const validScope = validateNonEmptyIdentifier('Scope name', scopeName);
  return createBeanDecorator(
    meta => {
      meta.scope = validScope;
      meta.hasExplicitScope = true;
    },
    producer => {
      producer.scope = validScope;
      producer.hasExplicitScope = true;
    }
  );
}

/**
 * Creates a reusable user-level scope decorator factory for a custom contextual scope (such as `RequestScoped`).
 *
 * When `{ proxy: true }` is passed, `@Singleton()` and wider-scoped beans can inject beans in this scope directly
 * via an ambient normal-scope client proxy backed by `runInScope` / `container.runScope`.
 *
 * @param scopeName - Unique custom scope identifier.
 * @param options - Optional normal-scope client proxy settings.
 * @returns Zero-argument decorator factory applying `@Scoped(scopeName)`.
 */
export function defineScope(
  scopeName: string,
  options?: ScopeOptions
): (overrideOptions?: ScopeOptions) => UniversalBeanDecorator {
  const validScope = validateNonEmptyIdentifier('Scope name', scopeName);
  const defaultProxy = options?.proxy === true;
  const defaultParent =
    options?.parent !== undefined ? validateNonEmptyIdentifier('Parent scope name', options.parent) : undefined;
  return (overrideOptions?: ScopeOptions) => {
    const proxyEnabled = overrideOptions?.proxy !== undefined ? overrideOptions.proxy === true : defaultProxy;
    const validParent =
      overrideOptions?.parent !== undefined
        ? validateNonEmptyIdentifier('Parent scope name', overrideOptions.parent)
        : defaultParent;
    return createBeanDecorator(
      meta => {
        meta.scope = validScope;
        meta.scopeProxy = proxyEnabled;
        if (validParent !== undefined) {
          meta.scopeParent = validParent;
        }
        meta.hasExplicitScope = true;
      },
      producer => {
        producer.scope = validScope;
        producer.scopeProxy = proxyEnabled;
        if (validParent !== undefined) {
          producer.scopeParent = validParent;
        }
        producer.hasExplicitScope = true;
      }
    );
  };
}

/**
 * Marks a class or `@Produces()` member with standard JSR-365 `@RequestScoped` contextual scope (`'request'`).
 *
 * @param options - Optional normal-scope `{ proxy: true }` and parent scope hierarchy settings.
 */
export function RequestScoped(options?: ScopeOptions): UniversalBeanDecorator {
  return defineScope('request', options)();
}

/**
 * Marks a class or `@Produces()` member with standard JSR-365 `@SessionScoped` contextual scope (`'session'`).
 *
 * @param options - Optional normal-scope `{ proxy: true }` and parent scope hierarchy settings.
 */
export function SessionScoped(options?: ScopeOptions): UniversalBeanDecorator {
  return defineScope('session', options)();
}

/**
 * Marks an `abstract class` as an `@AssistedFactory()` contract whose abstract creation method(s) construct beans
 * declaring `Assisted<T>` constructor parameters while wiring remaining dependencies from the active `ContainerScope`.
 */
export function AssistedFactory(): UniversalClassDecorator {
  return createClassDecorator(meta => {
    meta.assistedFactory = true;
  });
}

function attachBeanQualifier(
  target: { qualifier?: string; qualifiers?: string[]; nonbindingKeys?: string[] },
  canonical: string,
  nonbindingKeys?: readonly string[]
): void {
  target.qualifiers = appendUniqueMember(target.qualifiers, canonical);
  target.qualifiers.sort();
  target.qualifier = formatQualifierSetKey(target.qualifiers);
  if (nonbindingKeys !== undefined) {
    for (const key of nonbindingKeys) {
      target.nonbindingKeys = appendUniqueMember(target.nonbindingKeys, key);
    }
  }
}

function hasExplicitNamedQualifier(qualifiers: readonly string[] | undefined): boolean {
  return qualifiers?.some(q => !isCustomStructuredQualifier(q)) === true;
}

function isDefineQualifierOptionsObject<Spec extends QualifierSpecShape<Spec>>(
  value: DefineQualifierOptions<Spec> | Partial<Spec> | undefined
): value is DefineQualifierOptions<Spec> {
  if (value === undefined) {
    return false;
  }
  const keys = Object.keys(value);
  if (keys.length === 0 || !keys.every(key => key === 'defaults' || key === 'nonbinding')) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  const hasDefaultsObject =
    'defaults' in candidate &&
    typeof candidate.defaults === 'object' &&
    candidate.defaults !== null &&
    !Array.isArray(candidate.defaults);
  const hasNonbindingList = 'nonbinding' in candidate && Array.isArray(candidate.nonbinding);
  return hasDefaultsObject || hasNonbindingList;
}

/**
 * Creates a reusable JSR-365 `@Stereotype` decorator factory bundling default scope, alternative status,
 * priority, `@Lazy()`, default `@Named`, and class-level `MethodInterceptor` bindings.
 *
 * Explicit annotations placed directly on the target bean override stereotype defaults per JSR-365 §2.7.2.
 *
 * @param options - Stereotype default configuration.
 */
export function defineStereotype(options: StereotypeOptions): () => UniversalBeanDecorator {
  const validScope = options.scope !== undefined ? validateNonEmptyIdentifier('Scope name', options.scope) : undefined;
  return () =>
    createBeanDecorator(
      (meta, className) => {
        if (validScope !== undefined && !meta.hasExplicitScope) {
          meta.scope = validScope;
        }
        if (options.alternative === true) {
          meta.alternative = true;
        }
        if (options.priority !== undefined && !meta.hasExplicitPriority) {
          meta.priority = options.priority;
        }
        if (options.lazy === true) {
          meta.lazy = true;
        }
        if (options.named === true && !hasExplicitNamedQualifier(meta.qualifiers)) {
          attachBeanQualifier(meta, decapitalizeIdentifier(className));
        }
        if (options.interceptors !== undefined) {
          const stereotypeChain: ClassInterceptorMetadata[] = options.interceptors.map(interceptor => ({
            interceptor,
            options: undefined
          }));
          meta.classInterceptors ??= [];
          meta.classInterceptors.unshift(...stereotypeChain);
        }
      },
      (producer, memberName) => {
        if (validScope !== undefined && !producer.hasExplicitScope) {
          producer.scope = validScope;
        }
        if (options.alternative === true) {
          producer.alternative = true;
        }
        if (options.priority !== undefined && !producer.hasExplicitPriority) {
          producer.priority = options.priority;
        }
        if (options.lazy === true) {
          producer.lazy = true;
        }
        if (options.named === true && !hasExplicitNamedQualifier(producer.qualifiers)) {
          attachBeanQualifier(producer, decapitalizeIdentifier(memberName));
        }
      }
    );
}

/**
 * Attaches a string qualifier name to a bean class or `@Produces()` member so consumers can select it via `Named<Interface, 'name'>`
 * or stack it alongside structured `@Qualifier({ ... })` decorators.
 *
 * @param qualifier - Qualifier string identifier.
 */
export function Named(qualifier: string): UniversalBeanDecorator {
  const validQualifier = validateNonEmptyIdentifier('Qualifier name', qualifier);
  return createBeanDecorator(
    meta => {
      attachBeanQualifier(meta, validQualifier);
    },
    producer => {
      attachBeanQualifier(producer, validQualifier);
    }
  );
}

/**
 * Attaches a structured multi-attribute qualifier record (`@Qualifier({ region: 'eu', tier: 1 })`) to a bean class or `@Produces()` member,
 * matching consumers requesting `Qualified<Interface, { region: 'eu'; tier: 1 }>` regardless of property key order.
 *
 * Multiple `@Qualifier(...)`, `@Named(...)`, and {@link defineQualifier} decorators may be stacked on the same bean.
 *
 * @param spec - Non-empty primitive attribute map describing this bean's qualifier coordinates.
 */
export function Qualifier<Spec extends QualifierSpecShape<Spec>>(spec: Spec): UniversalBeanDecorator {
  const canonical = formatQualifierRecord(spec as QualifierRecord);
  return createBeanDecorator(
    meta => {
      attachBeanQualifier(meta, canonical);
    },
    producer => {
      attachBeanQualifier(producer, canonical);
    }
  );
}

/**
 * Explicitly attaches the JSR-365 `@Default` built-in qualifier to a bean class or `@Produces()` member so a bean carrying
 * custom `@Qualifier(...)` annotations also remains eligible for unqualified (`@Default`) injection points.
 */
export function Default(): UniversalBeanDecorator {
  return createBeanDecorator(
    meta => {
      meta.explicitDefault = true;
    },
    producer => {
      producer.explicitDefault = true;
    }
  );
}

/**
 * Explicitly attaches the JSR-365 `@Any` built-in qualifier to a bean class or `@Produces()` member
 * (implicitly present on every active bean per JSR-365 §2.3.1).
 */
export function Any(): UniversalBeanDecorator {
  return createBeanDecorator(
    () => undefined,
    () => undefined
  );
}

/**
 * Creates a reusable, strongly-typed structured qualifier decorator factory without default attribute values.
 *
 * @typeParam Spec - Structured qualifier attribute shape required at decoration sites.
 */
export function defineQualifier<Spec extends QualifierSpecShape<Spec>>(): (spec: Spec) => UniversalBeanDecorator;

/**
 * Creates a reusable, strongly-typed structured qualifier decorator factory configured with optional `defaults`
 * and JSR-365 §5.2.5 `@Nonbinding` attribute keys (`{ defaults, nonbinding }`).
 *
 * @typeParam Spec - Complete structured qualifier attribute shape.
 * @param options - Optional default attribute values and `@Nonbinding` attribute keys.
 */
export function defineQualifier<Spec extends QualifierSpecShape<Spec>>(
  options: DefineQualifierOptions<Spec> & { readonly defaults: Partial<Spec> }
): (spec?: Partial<Spec>) => UniversalBeanDecorator;

/**
 * Creates a reusable, strongly-typed structured qualifier decorator factory configured with `@Nonbinding` attribute keys.
 *
 * @typeParam Spec - Complete structured qualifier attribute shape.
 * @param options - Options specifying `@Nonbinding` attribute keys.
 */
export function defineQualifier<Spec extends QualifierSpecShape<Spec>>(
  options: DefineQualifierOptions<Spec>
): (spec: Spec) => UniversalBeanDecorator;

/**
 * Creates a reusable, strongly-typed structured qualifier decorator factory pre-populated with default attribute values.
 *
 * @typeParam Spec - Complete structured qualifier attribute shape.
 * @param defaults - Default attribute values merged underneath call-site attributes.
 */
export function defineQualifier<Spec extends QualifierSpecShape<Spec>>(
  defaults: Partial<Spec>
): (spec?: Partial<Spec>) => UniversalBeanDecorator;

export function defineQualifier<Spec extends QualifierSpecShape<Spec>>(
  optionsOrDefaults?: DefineQualifierOptions<Spec> | Partial<Spec>
): (spec?: Partial<Spec>) => UniversalBeanDecorator {
  const isOptions = isDefineQualifierOptionsObject(optionsOrDefaults);
  const defaults = isOptions ? optionsOrDefaults.defaults : optionsOrDefaults;
  const nonbinding = isOptions ? optionsOrDefaults.nonbinding : undefined;
  return (spec?: Partial<Spec>): UniversalBeanDecorator => {
    const merged = { ...(defaults ?? {}), ...(spec ?? {}) } as QualifierRecord;
    const canonical = formatQualifierRecord(merged, nonbinding);
    return createBeanDecorator(
      meta => {
        attachBeanQualifier(meta, canonical, nonbinding);
      },
      producer => {
        attachBeanQualifier(producer, canonical, nonbinding);
      }
    );
  };
}

/**
 * Associates a primitive key literal (`string | number | boolean`) with a bean class or `@Produces()` member
 * so consumers can inject keyed multi-binding registries via `ReadonlyMap<KeyType, Interface>` (or `Provider` / `AsyncProvider` values).
 *
 * @param key - Finite numeric, boolean, or string key literal.
 */
export function MapKey(key: MapKeyValue): UniversalBeanDecorator {
  if (typeof key === 'number' && !Number.isFinite(key)) {
    throw new CdiDeploymentError('CONFIGURATION_ERROR', '@MapKey numeric literal must be a finite number.');
  }
  return createBeanDecorator(
    meta => {
      meta.mapKey = key;
    },
    producer => {
      producer.mapKey = key;
    }
  );
}

/**
 * Restricts a bean class or `@Produces()` member to activate only when the active deployment profiles satisfy `profiles`
 * (supporting both positive profile names like `'dev'` and negated rules like `'!prod'`).
 *
 * @param profiles - One or more profile expressions (`'dev'`, `'staging'`, `'!prod'`).
 */
export function Profile(...profiles: readonly string[]): UniversalBeanDecorator {
  const normalized = profiles.map(entry => validateNonEmptyIdentifier('Profile name', entry));
  if (normalized.length === 0) {
    throw new CdiDeploymentError('CONFIGURATION_ERROR', '@Profile(...) requires at least one profile name.');
  }
  return createBeanDecorator(
    meta => {
      for (const item of normalized) {
        meta.profiles = appendUniqueMember(meta.profiles, item);
      }
    },
    producer => {
      for (const item of normalized) {
        producer.profiles = appendUniqueMember(producer.profiles, item);
      }
    }
  );
}

/**
 * Marks a bean class or `@Produces()` member as the preferred default candidate when multiple beans implement the same interface.
 */
export function Primary(): UniversalBeanDecorator {
  return createBeanDecorator(
    meta => {
      meta.primary = true;
    },
    producer => {
      producer.primary = true;
    }
  );
}

/**
 * Marks a bean class or `@Produces()` member as a JSR-365 `@Alternative` override selected over standard beans according to `@Priority`.
 */
export function Alternative(): UniversalBeanDecorator {
  return createBeanDecorator(
    meta => {
      meta.alternative = true;
    },
    producer => {
      producer.alternative = true;
    }
  );
}

/**
 * Assigns deterministic selection, multi-binding, decorator, or observer ordering priority (higher runs/wins first).
 *
 * Usable on bean classes, `@Produces()` members, and `@Observes()` / `@ObservesAsync()` methods.
 *
 * @param value - Numeric priority value.
 */
export function Priority(value: number): UniversalBeanDecorator {
  return createBeanDecorator(
    meta => {
      meta.priority = value;
      meta.hasExplicitPriority = true;
    },
    producer => {
      producer.priority = value;
      producer.hasExplicitPriority = true;
    }
  );
}

/**
 * Marks a bean class as an entrypoint root for a dedicated Dagger `@Component`-style container slice (`create<Slice>Scope`, `bootstrap<Slice>Container`).
 *
 * Multiple `@ContainerRoot(...)` decorators may be stacked on the same class, or multiple classes/interfaces may share the same `sliceName`.
 * When `sliceName` is omitted, defaults to the decorated class name.
 *
 * @param sliceName - Optional PascalCase slice prefix (defaults to the class identifier).
 */
export function ContainerRoot(sliceName?: string): UniversalClassDecorator {
  const explicitSlice =
    sliceName !== undefined ? validateNonEmptyIdentifier('ContainerRoot slice name', sliceName) : undefined;
  return createClassDecorator((meta, className) => {
    const resolved = explicitSlice ?? className;
    meta.containerRoots ??= [];
    if (!meta.containerRoots.includes(resolved)) {
      meta.containerRoots.unshift(resolved);
    }
  });
}

/**
 * Marks a class as a JSR-365 `@Decorator` wrapper around an interface injected via `Delegate<T>`.
 */
export function Decorator(): UniversalClassDecorator {
  return createClassDecorator(meta => {
    meta.decorator = true;
  });
}

/**
 * Marks a bean class or `@Produces()` member as lazy-loaded (code-split into an on-demand async chunk),
 * or annotates an `@Inject()` field or constructor parameter to request a lazy client proxy for a 100%-async contract.
 */
/* @__NO_SIDE_EFFECTS__ */
export function Lazy(): UniversalLazyDecorator {
  const beanDecorator = createBeanDecorator(
    meta => {
      meta.lazy = true;
    },
    producer => {
      producer.lazy = true;
    }
  );
  const decorator = (first: unknown, second?: unknown, third?: unknown): void => {
    if (typeof third === 'number') {
      return;
    }
    (beanDecorator as (a: unknown, b?: unknown, c?: unknown) => void)(first, second, third);
  };
  return decorator as UniversalLazyDecorator;
}

const EMPTY_STARTUP_OPTIONS: Readonly<Record<string, unknown>> = /* @__PURE__ */ Object.freeze({});

function assertNonNegativeFiniteMillis(label: string, value: number | undefined): void {
  if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
    throw new CdiDeploymentError('INVALID_STARTUP_CONFIGURATION', `${label} must be a non-negative finite number.`);
  }
}

function resolveStartupEventChannel(onEvent: NonNullable<StartupOptions['onEvent']>): string {
  if (typeof onEvent === 'string') {
    return validateNonEmptyIdentifier('Startup onEvent channel', onEvent);
  }
  const contractMeta = readContractMetadata(onEvent);
  if (contractMeta !== undefined) {
    return resolveObserverChannelKey(
      contractMeta.contractName,
      resolveStoredQualifiers(contractMeta.qualifiers, contractMeta.qualifier)
    );
  }
  return onEvent.name;
}

function attachStartupRecord(record: StartupMetadataRecord): UniversalBeanDecorator {
  return createBeanDecorator(
    meta => {
      meta.startup = record;
    },
    producer => {
      producer.startup = record;
    }
  );
}

/**
 * Marks a managed bean class or `@Produces()` member for orchestrated startup activation (`'blocking'` by default,
 * or `'background'`, `'idle'`, `onEvent`, or a custom `@MapKey` phase).
 *
 * Pair non-blocking phases with `@Lazy()` so deferred startup beans split cleanly out of the initial synchronous bundle.
 *
 * @param options - Optional execution phase, delay, idle timeout, event trigger, or bundle opt-in configuration.
 * @returns Dual-mode class and `@Produces()` member decorator.
 */
/* @__NO_SIDE_EFFECTS__ */
export function Startup(options?: StartupOptions): UniversalBeanDecorator {
  const phase = options?.phase !== undefined ? validateNonEmptyIdentifier('Startup phase', options.phase) : 'blocking';
  assertNonNegativeFiniteMillis('@Startup delayMs', options?.delayMs);
  assertNonNegativeFiniteMillis('@Startup timeoutMs', options?.timeoutMs);
  const onEventChannelKey = options?.onEvent !== undefined ? resolveStartupEventChannel(options.onEvent) : undefined;
  const record: StartupMetadataRecord = Object.freeze({
    phase,
    ...(options?.delayMs !== undefined ? { delayMs: options.delayMs } : {}),
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options?.onEvent !== undefined ? { onEvent: options.onEvent, onEventChannelKey } : {}),
    ...(options?.eagerBundle !== undefined ? { eagerBundle: options.eagerBundle } : {}),
    options: EMPTY_STARTUP_OPTIONS
  });
  return attachStartupRecord(record);
}

/**
 * Creates a reusable, strongly-typed custom startup decorator factory bound to a `@MapKey(phase)` `StartupPhaseHandler`
 * with `defaults` covering all required attributes of `Spec` (making call-site `spec` optional).
 *
 * @typeParam Spec - Structured custom startup options shape.
 * @param phase - Non-empty custom startup phase identifier matched against `@MapKey(phase)` `StartupPhaseHandler<Spec>`.
 * @param options - Default attribute values covering required keys of `Spec` and optional bundle flags.
 * @returns Decorator factory accepting optional partial `Spec` overrides.
 */
export function defineStartup<
  Spec extends StartupCustomSpecShape<Spec> = Readonly<Record<string, StartupOptionValue | undefined>>
>(
  phase: string,
  options: DefineStartupOptions<Spec> & {
    readonly defaults: Pick<Spec, StartupRequiredKeys<Spec>> & Partial<Spec>;
  }
): (spec?: Partial<Spec>) => UniversalBeanDecorator;

/**
 * Creates a reusable, strongly-typed custom startup decorator factory bound to a `@MapKey(phase)` `StartupPhaseHandler`.
 *
 * @typeParam Spec - Structured custom startup options shape.
 * @param phase - Non-empty custom startup phase identifier matched against `@MapKey(phase)` `StartupPhaseHandler<Spec>`.
 * @param options - Optional partial default attributes and bundle flags.
 * @returns Decorator factory typed according to required keys of `Spec`.
 */
export function defineStartup<
  Spec extends StartupCustomSpecShape<Spec> = Readonly<Record<string, StartupOptionValue | undefined>>
>(
  phase: string,
  options?: DefineStartupOptions<Spec>
): [StartupRequiredKeys<Spec>] extends [never]
  ? (spec?: Partial<Spec>) => UniversalBeanDecorator
  : (spec: Spec) => UniversalBeanDecorator;

/* @__NO_SIDE_EFFECTS__ */
export function defineStartup<
  Spec extends StartupCustomSpecShape<Spec> = Readonly<Record<string, StartupOptionValue | undefined>>
>(phase: string, options?: DefineStartupOptions<Spec>): (spec?: Partial<Spec>) => UniversalBeanDecorator {
  const validPhase = validateNonEmptyIdentifier('Startup phase', phase);
  const defaults = options?.defaults;
  const eagerBundle = options?.eagerBundle;
  return (spec?: Partial<Spec>): UniversalBeanDecorator => {
    const mergedOptions: Readonly<Record<string, unknown>> =
      defaults === undefined && spec === undefined ? EMPTY_STARTUP_OPTIONS : Object.freeze({ ...defaults, ...spec });
    const record: StartupMetadataRecord = Object.freeze({
      phase: validPhase,
      ...(eagerBundle !== undefined ? { eagerBundle } : {}),
      options: mergedOptions
    });
    return attachStartupRecord(record);
  };
}

/**
 * Excludes a class (and any `@Produces()` members declared on it) completely from CDI bean discovery across all discovery modes,
 * matching JSR-365 `@Vetoed`.
 */
export function Vetoed(): UniversalClassDecorator {
  return createClassDecorator(meta => {
    meta.vetoed = true;
  });
}

/**
 * Restricts the unrestricted bean types exposed by a class or `@Produces()` member to ONLY the specified interfaces or base classes,
 * matching JSR-365 `@Typed`.
 *
 * Supports TypeScript type arguments for erased interfaces (`@Typed<PaymentGateway>()`, `@Typed<ReadStore | WriteStore>()`)
 * as well as runtime constructor arguments for base classes (`@Typed(BaseRepository)`).
 *
 * @typeParam _AllowedTypes - Compile-time interface or union/tuple of supertypes to expose.
 * @param types - Optional runtime class constructors to expose.
 */
export function Typed<_AllowedTypes = never>(...types: readonly Constructable[]): UniversalBeanDecorator {
  return createBeanDecorator(
    meta => {
      meta.typed = [...types];
    },
    producer => {
      producer.typed = [...types];
    }
  );
}

/**
 * Marks a subclass as directly replacing its superclass bean in the CDI graph, inheriting the superclass's
 * `@Named` qualifier and explicit scope when omitted, and disabling standalone instantiation/observers of the superclass
 * per JSR-365 `@Specializes`.
 */
export function Specializes(): UniversalClassDecorator {
  return createClassDecorator(meta => {
    meta.specializes = true;
  });
}

/**
 * Marks a method, getter, or field on a managed bean as a JSR-365 `@Produces` factory binding.
 *
 * Un-scoped `@Produces()` members default to `'dependent'` scope; pair with `@Singleton()`, `@Scoped('request')`,
 * `@Named('...')`, `@Primary()`, `@Alternative()`, or `@Typed<...>()` to customize lifecycle and selection.
 */
export function Produces(): UniversalProducesDecorator {
  return createMemberOnlyDecorator<UniversalProducesDecorator>((meta, memberName) => {
    const entry = forProducerMemberMetadata(meta, memberName);
    entry.markedProduces = true;
  });
}

/**
 * Marks a method on the same host class as a `@Produces()` member as its JSR-365 `@Disposes` teardown callback.
 *
 * The first parameter matches the produced type (and optional `Named<T, '...'>` qualifier); any subsequent
 * parameters are injected from the container at disposal time.
 */
export function Disposes(): UniversalMethodDecorator<(...args: never[]) => unknown> {
  return createMethodDecorator((meta, methodName) => {
    meta.disposerMethods = appendUniqueMember(meta.disposerMethods, methodName);
  });
}

/**
 * Marks a class field for constructor-less CDI property injection or an instance method as a JSR-365 §3.9 initializer method.
 */
export function Inject(): UniversalFieldDecorator & UniversalMethodDecorator<(...args: never[]) => unknown> {
  return createMemberOnlyDecorator((meta, name, isMethod) => {
    if (isMethod) {
      meta.injectedMethods = appendUniqueMember(meta.injectedMethods, name);
    } else {
      meta.injectedProperties = appendUniqueMember(meta.injectedProperties, name);
    }
  });
}

/**
 * Marks a method to execute after bean instantiation and dependency injection during container initialization.
 */
export function PostConstruct(): UniversalMethodDecorator {
  return createMethodDecorator((meta, methodName) => {
    meta.postConstructMethods = appendUniqueMember(meta.postConstructMethods, methodName);
  });
}

/**
 * Marks a method to execute in reverse dependency order when the owning scope is disposed.
 */
export function PreDestroy(): UniversalMethodDecorator {
  return createMethodDecorator((meta, methodName) => {
    meta.preDestroyMethods = appendUniqueMember(meta.preDestroyMethods, methodName);
  });
}

function recordObserverBinding(
  meta: MutableClassMetadataRecord,
  methodName: string,
  asyncOnly: boolean,
  options?: ObserveOptions
): void {
  if (asyncOnly) {
    meta.asyncObserverMethods = appendUniqueMember(meta.asyncObserverMethods, methodName);
  } else {
    meta.observerMethods = appendUniqueMember(meta.observerMethods, methodName);
  }
  const event = options?.event;
  if (event !== undefined) {
    const channel = typeof event === 'string' ? event : event.name;
    meta.observerBindings ??= [];
    if (
      !meta.observerBindings.some(
        entry => entry.methodName === methodName && entry.asyncOnly === asyncOnly && entry.channel === channel
      )
    ) {
      meta.observerBindings.push({
        methodName,
        asyncOnly,
        reception: options?.reception ?? 'ALWAYS',
        channel
      });
    }
  }
}

/**
 * Marks a method as a typed CDI event observer invoked on both `EventEmitter.fire` and `EventEmitter.fireAsync`.
 *
 * @param options - Optional reception and runtime event channel settings (`{ reception: 'IF_EXISTS', event: OrderPlaced }`).
 */
export function Observes(options?: ObserveOptions): UniversalMethodDecorator<(...args: never[]) => unknown> {
  return createMethodDecorator((meta, methodName) => {
    recordObserverBinding(meta, methodName, false, options);
  });
}

/**
 * Marks a method as an asynchronous-only CDI event observer invoked exclusively on `EventEmitter.fireAsync`
 * (never during synchronous `EventEmitter.fire`), matching JSR-365 `@ObservesAsync`.
 *
 * @param options - Optional reception and runtime event channel settings (`{ reception: 'IF_EXISTS', event: OrderPlaced }`).
 */
export function ObservesAsync(options?: ObserveOptions): UniversalMethodDecorator<(...args: never[]) => unknown> {
  return createMethodDecorator((meta, methodName) => {
    recordObserverBinding(meta, methodName, true, options);
  });
}

/**
 * Binds a `MethodInterceptor` bean directly to a class (intercepting all public business methods) or an individual method.
 *
 * @param interceptor - Interceptor bean constructor.
 * @param options - Optional static configuration forwarded to `InvocationContext.options`.
 */
export function UseInterceptor<OptionsType = void>(
  interceptor: Constructable<MethodInterceptor<OptionsType>>,
  ...options: OptionsType extends void ? [options?: undefined] : [options: OptionsType]
): UniversalInterceptorDecorator<(...args: never[]) => unknown> {
  const configuredOptions = options[0];
  const typedInterceptor = interceptor as Constructable<MethodInterceptor<never>>;
  return createUniversalDecorator<UniversalInterceptorDecorator<(...args: never[]) => unknown>>(
    meta => {
      meta.classInterceptors ??= [];
      meta.classInterceptors.unshift({
        interceptor: typedInterceptor,
        options: configuredOptions
      });
    },
    (meta, methodName) => {
      meta.interceptors ??= [];
      meta.interceptors.unshift({
        methodName,
        interceptor: typedInterceptor,
        options: configuredOptions
      });
    }
  );
}

/**
 * Creates a strongly-typed, reusable zero-argument class/method decorator bound to a void-options {@link MethodInterceptor}.
 *
 * @param interceptor - Interceptor bean constructor taking `void` options.
 */
export function bindInterceptor(
  interceptor: Constructable<MethodInterceptor<void>>
): () => UniversalInterceptorDecorator<(...args: never[]) => unknown>;

/**
 * Creates a strongly-typed, reusable class/method decorator bound to a {@link MethodInterceptor} with default options.
 *
 * @param interceptor - Interceptor bean constructor.
 * @param defaultOptions - Default options used when callers omit options (`@Audited()`).
 */
export function bindInterceptor<OptionsType>(
  interceptor: Constructable<MethodInterceptor<OptionsType>>,
  defaultOptions: OptionsType
): (options?: OptionsType) => UniversalInterceptorDecorator<(...args: never[]) => unknown>;

/**
 * Creates a strongly-typed, reusable class/method decorator bound to a {@link MethodInterceptor} requiring call-site options.
 *
 * @param interceptor - Interceptor bean constructor.
 */
export function bindInterceptor<OptionsType>(
  interceptor: Constructable<MethodInterceptor<OptionsType>>
): (options: OptionsType) => UniversalInterceptorDecorator<(...args: never[]) => unknown>;

export function bindInterceptor<OptionsType = void>(
  interceptor: Constructable<MethodInterceptor<OptionsType>>,
  defaultOptions?: OptionsType
): (options?: OptionsType) => UniversalInterceptorDecorator<(...args: never[]) => unknown> {
  const typedInterceptor = interceptor as Constructable<MethodInterceptor<never>>;
  return (options?: OptionsType) => {
    const resolvedOptions = options ?? defaultOptions;
    return createUniversalDecorator<UniversalInterceptorDecorator<(...args: never[]) => unknown>>(
      meta => {
        meta.classInterceptors ??= [];
        meta.classInterceptors.unshift({
          interceptor: typedInterceptor,
          options: resolvedOptions
        });
      },
      (meta, methodName) => {
        meta.interceptors ??= [];
        meta.interceptors.unshift({
          methodName,
          interceptor: typedInterceptor,
          options: resolvedOptions
        });
      }
    );
  };
}

/**
 * Reads the accumulated CDI decorator metadata for a class constructor, if any.
 *
 * @param target - Class constructor to inspect.
 */
export function getBeanMetadata(target: Constructable): BeanRuntimeMetadata | undefined {
  return readBeanMetadata(target);
}
