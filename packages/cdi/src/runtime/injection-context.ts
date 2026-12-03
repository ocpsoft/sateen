/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError } from '../errors';
import type { InjectableToken, InjectOptions } from '../types';

/**
 * Callback invoked by zero-codegen `CdiBuilder` frames to resolve a runtime token from the active `ContainerScope`.
 */
export type TokenInjectionResolver = <BeanType>(token: InjectableToken<BeanType>, options?: InjectOptions) => BeanType;

type InjectionFrame =
  | {
      readonly kind: 'slots';
      readonly slots: readonly (() => unknown)[];
      cursor: number;
    }
  | {
      readonly kind: 'tokenResolver';
      readonly resolveToken: TokenInjectionResolver;
    };

/**
 * Coordinates active constructor-less field initializer frames during bean instantiation.
 */
export interface InjectionContextCoordinator {
  /**
   * Pushes a frame of lazy dependency thunks onto the active context stack for the duration of `factory`.
   *
   * @param slots - Ordered field initializer dependency thunks.
   * @param factory - Synchronous bean instantiation callback.
   */
  runWithSlots<ResultType>(slots: readonly (() => unknown)[], factory: () => ResultType): ResultType;

  /**
   * Pushes a dynamic token-resolver frame onto the active context stack for zero-codegen instantiation.
   *
   * @param resolveToken - Token resolution callback invoked for `inject(Token, options?)` calls.
   * @param factory - Synchronous bean instantiation callback (`() => new TargetBean(...)`).
   */
  runWithTokenResolver<ResultType>(resolveToken: TokenInjectionResolver, factory: () => ResultType): ResultType;

  /**
   * Pushes a dynamic token-resolver frame onto the active context stack and returns an idempotent disposer that removes that frame.
   *
   * @param resolveToken - Token resolution callback invoked for `inject(Token, options?)` calls while active.
   */
  pushTokenResolver(resolveToken: TokenInjectionResolver): () => void;

  /**
   * Consumes and evaluates the next field dependency from the innermost active frame.
   *
   * Positional `slots` frames take precedence regardless of whether a `token` was passed, preserving
   * `withInjectedMembers` and generated `.gen.ts` slot parity.
   *
   * @param token - Optional runtime class or `CdiContract` token supplied to `inject(Token, options?)`.
   * @param options - Optional injection modifiers (`{ optional: true }` resolves to `undefined` outside an active frame).
   */
  consumeNext<BeanType>(token?: InjectableToken<BeanType>, options?: InjectOptions): BeanType;
}

class DefaultInjectionContextCoordinator implements InjectionContextCoordinator {
  private readonly frameStack: InjectionFrame[] = [];

  public runWithSlots<ResultType>(slots: readonly (() => unknown)[], factory: () => ResultType): ResultType {
    this.frameStack.push({ kind: 'slots', slots, cursor: 0 });
    try {
      return factory();
    } finally {
      this.frameStack.pop();
    }
  }

  public runWithTokenResolver<ResultType>(resolveToken: TokenInjectionResolver, factory: () => ResultType): ResultType {
    this.frameStack.push({ kind: 'tokenResolver', resolveToken });
    try {
      return factory();
    } finally {
      this.frameStack.pop();
    }
  }

  public pushTokenResolver(resolveToken: TokenInjectionResolver): () => void {
    const frame: InjectionFrame = { kind: 'tokenResolver', resolveToken };
    this.frameStack.push(frame);
    let active = true;
    return () => {
      if (!active) {
        return;
      }
      active = false;
      this.frameStack.splice(this.frameStack.lastIndexOf(frame), 1);
    };
  }

  public consumeNext<BeanType>(token?: InjectableToken<BeanType>, options?: InjectOptions): BeanType {
    const activeFrame = this.frameStack[this.frameStack.length - 1];
    if (activeFrame === undefined) {
      if (options?.optional === true) {
        return undefined as BeanType;
      }
      throw new CdiDeploymentError(
        'CONFIGURATION_ERROR',
        'inject() can only be called inside a CDI-managed field initializer or withInjectedMembers(...) context.'
      );
    }
    if (activeFrame.kind === 'slots') {
      if (activeFrame.cursor >= activeFrame.slots.length) {
        throw new CdiDeploymentError(
          'CONFIGURATION_ERROR',
          'inject() can only be called inside a CDI-managed field initializer or withInjectedMembers(...) context.'
        );
      }
      const thunk = activeFrame.slots[activeFrame.cursor];
      activeFrame.cursor += 1;
      return thunk() as BeanType;
    }
    if (token === undefined) {
      throw new CdiDeploymentError(
        'CONFIGURATION_ERROR',
        'Zero-codegen CdiBuilder requires a runtime class or CdiContract token in inject(Token, options?). Either pass a token or compile with sateen generate.'
      );
    }
    return activeFrame.resolveToken(token, options);
  }
}

let defaultInjectionCoordinator: InjectionContextCoordinator | undefined;

function getInjectionCoordinator(): InjectionContextCoordinator {
  if (defaultInjectionCoordinator === undefined) {
    defaultInjectionCoordinator = new DefaultInjectionContextCoordinator();
  }
  return defaultInjectionCoordinator;
}

/**
 * Executes `factory` with ordered lazy slot thunks bound for constructor-less {@link inject} field initializers.
 *
 * @param slots - Ordered dependency evaluation thunks matching the class hierarchy's `inject()` field order.
 * @param factory - Synchronous instantiation callback (`() => new TargetBean(...)`).
 */
export function withInjectionContext<ResultType>(
  slots: readonly (() => unknown)[],
  factory: () => ResultType
): ResultType {
  return getInjectionCoordinator().runWithSlots(slots, factory);
}

/**
 * Executes `factory` with a dynamic token resolver bound for zero-codegen `inject(Token, options?)` field initializers.
 *
 * @param resolveToken - Callback resolving a runtime class or `CdiContract` token from the active `ContainerScope`.
 * @param factory - Synchronous instantiation callback (`() => new TargetBean(...)`).
 */
export function withTokenInjectionContext<ResultType>(
  resolveToken: TokenInjectionResolver,
  factory: () => ResultType
): ResultType {
  return getInjectionCoordinator().runWithTokenResolver(resolveToken, factory);
}

/**
 * Activates a dynamic token-resolver frame for {@link inject} across synchronous or asynchronous test/host scopes
 * and returns an idempotent cleanup callback that removes the pushed frame from the LIFO stack.
 *
 * @param resolveToken - Callback resolving a runtime class or `CdiContract` token while this frame is active.
 */
/* @__NO_SIDE_EFFECTS__ */
export function enterTokenInjectionContext(resolveToken: TokenInjectionResolver): () => void {
  return getInjectionCoordinator().pushTokenResolver(resolveToken);
}

/**
 * Instantiates a constructor-less bean in plain unit tests by supplying ordered field values for {@link inject} calls.
 *
 * @param members - Ordered values injected into each `inject()` field initializer on the target class.
 * @param factory - Instantiation callback (`() => new MyService()`).
 */
export function withInjectedMembers<ResultType>(members: readonly unknown[], factory: () => ResultType): ResultType {
  return withInjectionContext(
    members.map(value => () => value),
    factory
  );
}

/**
 * Injects an optional managed dependency by runtime class or `CdiContract` token, resolving to `undefined` when unsatisfied.
 *
 * @param token - Runtime class constructor or `defineContract<T>(...)` token.
 * @param options - Injection modifiers with `{ optional: true }`.
 */
export function inject<BeanType>(
  token: InjectableToken<BeanType>,
  options: InjectOptions & { readonly optional: true }
): BeanType | undefined;

/**
 * Injects a managed dependency by runtime class or `CdiContract` token (`private readonly repo = inject(UserRepo)`),
 * working seamlessly across zero-codegen `CdiBuilder`, `withInjectedMembers`, `TestDeployment`, and `sateen generate`.
 *
 * @param token - Runtime class constructor or `defineContract<T>(...)` token.
 * @param options - Optional injection modifiers (such as `{ optional: true }` or `{ qualifier: '...' }`).
 */
export function inject<BeanType>(token: InjectableToken<BeanType>, options?: InjectOptions): BeanType;

/**
 * Injects a managed dependency into a class field initializer without requiring a constructor or `!` assertion.
 *
 * TypeScript infers `BeanType` contextually from a property annotation (`private readonly repo: UserRepo = inject()`)
 * or explicitly via a type argument (`private readonly repo = inject<UserRepo>()`).
 * When `{ optional: true }` is passed, resolves to `undefined` if the bean is manually instantiated outside a container or `withInjectedMembers` context.
 *
 * @param options - Optional injection modifiers (such as `{ optional: true }`).
 */
export function inject<BeanType>(options?: InjectOptions): BeanType;

export function inject<BeanType>(
  tokenOrOptions?: InjectableToken<BeanType> | InjectOptions,
  maybeOptions?: InjectOptions
): BeanType | undefined {
  if (typeof tokenOrOptions === 'function') {
    return getInjectionCoordinator().consumeNext<BeanType>(tokenOrOptions, maybeOptions);
  }
  return getInjectionCoordinator().consumeNext<BeanType>(undefined, tokenOrOptions);
}
