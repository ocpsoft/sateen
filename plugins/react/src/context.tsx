/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError, type ContainerScope } from '@sateen/cdi';
import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef } from 'react';
import { type ReactCdiBindingEntry, type ReactCdiBridge, type ReactScopeInput, toReactCdiBridge } from './bridge';

/**
 * Props accepted by {@link CdiScopeProvider}.
 */
export type CdiScopeProviderProps<
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>,
  ScopeType extends ContainerScope<ExternalsType, OverridesType> = ContainerScope<ExternalsType, OverridesType>
> = {
  /**
   * Root or parent `ContainerScope`, generated container facade (`{ scope }`), or {@link ReactCdiBridge}.
   */
  readonly scope: ReactScopeInput<ExternalsType, OverridesType, ScopeType>;

  /**
   * Optional static contract/class binding table enabling token-based `useBean(Contract)` / `useLazyBean(Contract)` lookups.
   */
  readonly bindings?: readonly ReactCdiBindingEntry<ScopeType>[];

  /**
   * When `true`, disposes `scope` when `<CdiScopeProvider>` permanently unmounts (defaults to `false` for externally owned root containers).
   */
  readonly disposeOnUnmount?: boolean;

  /**
   * Descendant React elements with access to the provided CDI scope.
   */
  readonly children?: ReactNode;
};

/**
 * Props accepted by {@link CdiChildScope}.
 */
export type CdiChildScopeProps<
  ExternalsType extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>
> = {
  /**
   * Contextual child scope name (for example `'panel'`, `'modal'`, or `'tab'`, matching `@Scoped(name)` and `CdiScopeExternals<name>`).
   */
  readonly name: string;

  /**
   * Optional contextual external values merged into the child scope (`CdiScopeExternals`). Compared via shallow own-property equality so inline JSX object literals do not recreate the scope on unrelated parent re-renders.
   */
  readonly externals?: ExternalsType;

  /**
   * Descendant React subtree rendered inside the child CDI scope.
   */
  readonly children?: ReactNode;
};

const ReactCdiContext = createContext<ReactCdiBridge | undefined>(undefined);

/**
 * Reads the active {@link ReactCdiBridge} from React context or throws `CdiDeploymentError('SCOPE_NOT_ACTIVE', ...)` when outside `<CdiScopeProvider>`.
 */
export function requireReactCdiBridge(): ReactCdiBridge {
  const bridge = useContext(ReactCdiContext);
  if (bridge === undefined) {
    throw new CdiDeploymentError(
      'SCOPE_NOT_ACTIVE',
      'No active <CdiScopeProvider> found in the React component tree. Wrap your component tree in <CdiScopeProvider scope={...}> or createTestDeploymentWrapper(deployment).'
    );
  }
  return bridge;
}

/**
 * Performs shallow `Object.is` property comparison across optional child-scope `externals` records so inline JSX literals (`externals={{ panelId }}`) keep a stable child scope until a value actually changes.
 *
 * @param left - Previous externals record.
 * @param right - Next externals record.
 */
export function shallowEqualExternals(
  left: Readonly<Record<string, unknown>> | undefined,
  right: Readonly<Record<string, unknown>> | undefined
): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (left === undefined || right === undefined) {
    return false;
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  for (const key of leftKeys) {
    if (!(Object.hasOwn(right, key) && Object.is(left[key], right[key]))) {
      return false;
    }
  }
  return true;
}

/**
 * Provides a root or parent CDI `ContainerScope` (or generated container facade) to descendant React components.
 */
export function CdiScopeProvider<
  ExternalsType extends object = Record<string, unknown>,
  OverridesType extends object = Record<string, never>,
  ScopeType extends ContainerScope<ExternalsType, OverridesType> = ContainerScope<ExternalsType, OverridesType>
>(props: CdiScopeProviderProps<ExternalsType, OverridesType, ScopeType>): ReactNode {
  const { scope, bindings, disposeOnUnmount = false, children } = props;
  const bridge = useMemo(() => toReactCdiBridge(scope, bindings), [scope, bindings]);
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (disposeOnUnmount) {
        queueMicrotask(() => {
          if (!mountedRef.current) {
            void bridge.dispose();
          }
        });
      }
    };
  }, [bridge, disposeOnUnmount]);

  return <ReactCdiContext.Provider value={bridge}>{children}</ReactCdiContext.Provider>;
}

type ChildScopeCell = {
  readonly parentBridge: ReactCdiBridge;
  readonly name: string;
  readonly externals: Readonly<Record<string, unknown>> | undefined;
  readonly bridge: ReactCdiBridge;
  mounted: boolean;
};

/**
 * Creates an isolated component-subtree child CDI scope (`parentScope.createChildScope(name, externals)`) and deterministically
 * runs `@PreDestroy` / `@Disposes` teardown (`dispose()`) on unmount while handling React `<StrictMode>` simulated remount cycles cleanly.
 */
export function CdiChildScope<
  ExternalsType extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>
>(props: CdiChildScopeProps<ExternalsType>): ReactNode {
  const { name, externals, children } = props;
  const parentBridge = requireReactCdiBridge();
  const cellRef = useRef<ChildScopeCell | undefined>(undefined);

  let currentCell = cellRef.current;
  if (
    currentCell === undefined ||
    currentCell.parentBridge !== parentBridge ||
    currentCell.name !== name ||
    !shallowEqualExternals(currentCell.externals, externals)
  ) {
    currentCell = {
      parentBridge,
      name,
      externals,
      bridge: parentBridge.createChildBridge(name, externals),
      mounted: false
    };
    cellRef.current = currentCell;
  }

  const activeCell = currentCell;

  useEffect(() => {
    activeCell.mounted = true;
    return () => {
      activeCell.mounted = false;
      queueMicrotask(() => {
        if (!activeCell.mounted) {
          void activeCell.bridge.dispose();
        }
      });
    };
  }, [activeCell]);

  return <ReactCdiContext.Provider value={activeCell.bridge}>{children}</ReactCdiContext.Provider>;
}
