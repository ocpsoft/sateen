/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { createRequire } from 'node:module';
import { CdiDeploymentError, type ContainerScope, createContainerScope } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { act, Component, type ReactNode, StrictMode, Suspense, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CdiChildScope,
  CdiScopeProvider,
  ContainerScopeReactBridge,
  evictLazyBeanCache,
  type ReactCdiBindingEntry,
  useBean,
  useCdiScope,
  useLazyBean
} from '../src/index';
import { createTestDeploymentWrapper } from '../src/testing';
import {
  DiscountVipPricingGateway,
  LazyInvoiceAnalytics,
  type PanelScopeExternals,
  PanelSessionState,
  PricingGateway,
  StandardPricingGateway,
  TestPricingGateway,
  VipPricingGateway
} from './fixtures/react-fixtures';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type ErrorBoundaryProps = {
  readonly fallback: (error: Error, reset: () => void) => ReactNode;
  readonly children?: ReactNode;
};

type ErrorBoundaryState = {
  readonly error: Error | undefined;
};

class TestErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  public override state: ErrorBoundaryState = { error: undefined };

  public static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  private readonly reset = (): void => {
    this.setState({ error: undefined });
  };

  public override render(): ReactNode {
    if (this.state.error !== undefined) {
      return this.props.fallback(this.state.error, this.reset);
    }
    return this.props.children;
  }
}

describe('@sateen/plugin-react', () => {
  let hostElement: HTMLDivElement;
  let activeRoot: Root | undefined;

  beforeEach(() => {
    hostElement = document.createElement('div');
    document.body.appendChild(hostElement);
    PanelSessionState.resetForTest();
    LazyInvoiceAnalytics.loadCount = 0;
  });

  afterEach(async () => {
    if (activeRoot !== undefined) {
      const rootToUnmount = activeRoot;
      activeRoot = undefined;
      await act(async () => {
        rootToUnmount.unmount();
      });
    }
    hostElement.remove();
  });

  async function renderIntoHost(element: ReactNode): Promise<Root> {
    const root = activeRoot ?? createRoot(hostElement);
    activeRoot = root;
    await act(async () => {
      root.render(element);
    });
    return root;
  }

  describe('CdiScopeProvider, useCdiScope, and synchronous useBean resolution', () => {
    it('resolves beans via resolver functions, CdiContract tokens, class constructors, string names, and qualifiers', async () => {
      const rootScope = createContainerScope<{ readonly currency: string }>({ currency: 'USD' });
      const stdToken = Symbol('StandardPricingGateway');
      const vipToken = Symbol('VipPricingGateway');

      const resolveStdGateway = (scope: ContainerScope<{ readonly currency: string }>): PricingGateway =>
        scope.getOrCreate(stdToken, () => new StandardPricingGateway());

      const resolveVipGateway = (scope: ContainerScope<{ readonly currency: string }>): PricingGateway =>
        scope.getOrCreate(vipToken, () => new DiscountVipPricingGateway());

      const bindings: readonly ReactCdiBindingEntry<ContainerScope<{ readonly currency: string }>>[] = [
        {
          token: PricingGateway,
          name: 'PricingGateway',
          resolve: resolveStdGateway
        },
        {
          token: StandardPricingGateway,
          name: 'StandardPricingGateway',
          resolve: scope => resolveStdGateway(scope) as StandardPricingGateway
        },
        {
          token: DiscountVipPricingGateway,
          name: 'PricingGateway',
          qualifier: 'vip',
          resolve: resolveVipGateway
        }
      ];

      function PriceSummary(): ReactNode {
        const currentScope = useCdiScope<{ readonly currency: string }>();
        const viaResolver = useBean(resolveStdGateway);
        const viaContract = useBean(PricingGateway);
        const viaQualifiedContract = useBean(PricingGateway, 'vip');
        const viaDefaultQualifiedContract = useBean(VipPricingGateway);
        const viaClass = useBean(StandardPricingGateway);
        const viaString = useBean<PricingGateway>('PricingGateway');

        return (
          <div data-testid="summary">
            {[
              currentScope.externals.currency,
              viaResolver.quote('lotus'),
              viaContract.quote('mox'),
              viaQualifiedContract.quote('ring'),
              viaDefaultQualifiedContract.quote('crypt'),
              viaClass.quote('vault'),
              viaString.quote('orb')
            ].join('|')}
          </div>
        );
      }

      const containerFacade = { scope: rootScope };
      await renderIntoHost(
        <CdiScopeProvider scope={containerFacade} bindings={bindings}>
          <PriceSummary />
        </CdiScopeProvider>
      );

      expect(hostElement.textContent).toBe(
        'USD|std:lotus:100|std:mox:100|vip:ring:80|vip:crypt:80|std:vault:100|std:orb:100'
      );
    });

    it('accepts direct ContainerScope, pre-built ReactCdiBridge, and optional disposeOnUnmount cleanup', async () => {
      let rootDisposed = 0;
      const rootScope = createContainerScope();
      rootScope.registerDisposable(() => {
        rootDisposed += 1;
      });

      const explicitBridge = new ContainerScopeReactBridge(rootScope, []);

      function ScopeLabel(): ReactNode {
        const scope = useCdiScope();
        return <span>{scope.scopeName}</span>;
      }

      await renderIntoHost(
        <CdiScopeProvider scope={explicitBridge}>
          <ScopeLabel />
        </CdiScopeProvider>
      );
      expect(hostElement.textContent).toBe('singleton');

      await renderIntoHost(
        <CdiScopeProvider scope={rootScope} disposeOnUnmount={true}>
          <ScopeLabel />
        </CdiScopeProvider>
      );
      expect(rootDisposed).toBe(0);

      if (activeRoot !== undefined) {
        const current = activeRoot;
        activeRoot = undefined;
        await act(async () => {
          current.unmount();
        });
      }
      expect(rootDisposed).toBe(1);
    });

    it('throws descriptive CdiDeploymentError diagnostics for missing providers, missing bindings, and async-only beans', async () => {
      let latestError: Error | undefined;

      function UnwrappedConsumer(): ReactNode {
        const bean = useBean(PricingGateway);
        return <span>{bean.quote('x')}</span>;
      }

      await renderIntoHost(
        <TestErrorBoundary
          key="unwrapped-bean"
          fallback={err => {
            latestError = err;
            return <span>caught:{err.name}</span>;
          }}
        >
          <UnwrappedConsumer />
        </TestErrorBoundary>
      );
      expect(latestError).toBeInstanceOf(CdiDeploymentError);
      expect((latestError as CdiDeploymentError).code).toBe('SCOPE_NOT_ACTIVE');

      function UnwrappedScopeReader(): ReactNode {
        const scope = useCdiScope();
        return <span>{scope.scopeName}</span>;
      }

      await renderIntoHost(
        <TestErrorBoundary
          key="unwrapped-scope"
          fallback={err => {
            latestError = err;
            return <span>caught-scope:{err.name}</span>;
          }}
        >
          <UnwrappedScopeReader />
        </TestErrorBoundary>
      );
      expect((latestError as CdiDeploymentError).code).toBe('SCOPE_NOT_ACTIVE');

      function UnwrappedChildScope(): ReactNode {
        return (
          <CdiChildScope name="panel">
            <span>inside</span>
          </CdiChildScope>
        );
      }

      await renderIntoHost(
        <TestErrorBoundary
          key="unwrapped-child"
          fallback={err => {
            latestError = err;
            return <span>caught-child:{err.name}</span>;
          }}
        >
          <UnwrappedChildScope />
        </TestErrorBoundary>
      );
      expect((latestError as CdiDeploymentError).code).toBe('SCOPE_NOT_ACTIVE');

      const rootScope = createContainerScope();
      const asyncOnlyBindings: readonly ReactCdiBindingEntry<ContainerScope>[] = [
        {
          token: LazyInvoiceAnalytics,
          name: 'LazyInvoiceAnalytics',
          resolveAsync: async () => new LazyInvoiceAnalytics()
        }
      ];

      function MissingContractConsumer(): ReactNode {
        const gateway = useBean(VipPricingGateway);
        return <span>{gateway.quote('x')}</span>;
      }

      await renderIntoHost(
        <CdiScopeProvider scope={rootScope} bindings={asyncOnlyBindings}>
          <TestErrorBoundary
            key="missing-contract"
            fallback={err => {
              latestError = err;
              return <span>missing-contract</span>;
            }}
          >
            <MissingContractConsumer />
          </TestErrorBoundary>
        </CdiScopeProvider>
      );
      expect((latestError as CdiDeploymentError).code).toBe('MISSING_BINDING');

      function MissingClassConsumer(): ReactNode {
        const gateway = useBean(StandardPricingGateway);
        return <span>{gateway.quote('x')}</span>;
      }

      await renderIntoHost(
        <CdiScopeProvider scope={rootScope} bindings={asyncOnlyBindings}>
          <TestErrorBoundary
            key="missing-class"
            fallback={err => {
              latestError = err;
              return <span>missing-class</span>;
            }}
          >
            <MissingClassConsumer />
          </TestErrorBoundary>
        </CdiScopeProvider>
      );
      expect((latestError as CdiDeploymentError).code).toBe('MISSING_BINDING');

      function MissingStringConsumer(): ReactNode {
        const gateway = useBean<PricingGateway>('NonExistentGateway', 'eu');
        return <span>{gateway.quote('x')}</span>;
      }

      await renderIntoHost(
        <CdiScopeProvider scope={rootScope} bindings={asyncOnlyBindings}>
          <TestErrorBoundary
            key="missing-string"
            fallback={err => {
              latestError = err;
              return <span>missing-string</span>;
            }}
          >
            <MissingStringConsumer />
          </TestErrorBoundary>
        </CdiScopeProvider>
      );
      expect((latestError as CdiDeploymentError).code).toBe('MISSING_BINDING');

      function SyncOnLazyConsumer(): ReactNode {
        const analytics = useBean(LazyInvoiceAnalytics);
        return <span>{analytics.summary()}</span>;
      }

      await renderIntoHost(
        <CdiScopeProvider scope={rootScope} bindings={asyncOnlyBindings}>
          <TestErrorBoundary
            key="sync-on-lazy"
            fallback={err => {
              latestError = err;
              return <span>async-only</span>;
            }}
          >
            <SyncOnLazyConsumer />
          </TestErrorBoundary>
        </CdiScopeProvider>
      );
      expect((latestError as CdiDeploymentError).code).toBe('CONFIGURATION_ERROR');

      await expect(renderIntoHost(<CdiScopeProvider scope={{ scope: undefined }} />)).rejects.toThrow(
        CdiDeploymentError
      );
    });
  });

  describe('CdiChildScope lifecycle, inline externals stability, and StrictMode resilience', () => {
    const PANEL_TOKEN = Symbol('PanelSessionState');

    function resolvePanelState(scope: ContainerScope<PanelScopeExternals>): PanelSessionState {
      return scope.getOrCreate(
        PANEL_TOKEN,
        currentScope => {
          const state = new PanelSessionState();
          currentScope.registerInit(() => state.onInit());
          currentScope.registerDisposable(() => state.onDestroy());
          return state;
        },
        'panel'
      );
    }

    it('preserves child scope across shallow-equal inline externals, recreates when externals or name change, and disposes on unmount', async () => {
      const rootScope = createContainerScope();
      let triggerParentRerender: (() => void) | undefined;
      let changePanelId: ((id: string | undefined) => void) | undefined;
      let toggleVisible: ((visible: boolean) => void) | undefined;

      function PanelBody(): ReactNode {
        const scope = useCdiScope<PanelScopeExternals>();
        const panelState = useBean(resolvePanelState);
        return (
          <div data-testid="panel">
            {`${scope.externals.panelId ?? 'no-ext'}#${panelState.instanceId}:init=${String(panelState.initialized)}`}
          </div>
        );
      }

      function HostApp(): ReactNode {
        const [tick, setTick] = useState(0);
        const [panelId, setPanelId] = useState<string | undefined>('invoice-editor');
        const [showPanel, setShowPanel] = useState(true);

        triggerParentRerender = () => setTick(n => n + 1);
        changePanelId = id => setPanelId(id);
        toggleVisible = visible => setShowPanel(visible);

        return (
          <CdiScopeProvider scope={rootScope}>
            <span data-tick={tick} />
            {showPanel ? (
              <CdiChildScope name="panel" externals={panelId !== undefined ? { panelId } : undefined}>
                <PanelBody />
              </CdiChildScope>
            ) : (
              <span>closed</span>
            )}
          </CdiScopeProvider>
        );
      }

      await renderIntoHost(<HostApp />);
      expect(hostElement.textContent).toBe('invoice-editor#1:init=true');
      expect(PanelSessionState.disposedPanels).toEqual([]);

      await act(async () => {
        triggerParentRerender?.();
      });
      expect(hostElement.textContent).toBe('invoice-editor#1:init=true');
      expect(PanelSessionState.createdPanels).toEqual(['panel#1']);
      expect(PanelSessionState.disposedPanels).toEqual([]);

      await act(async () => {
        changePanelId?.('billing-summary');
      });
      expect(hostElement.textContent).toBe('billing-summary#2:init=true');
      expect(PanelSessionState.disposedPanels).toEqual(['panel#1']);

      await act(async () => {
        changePanelId?.(undefined);
      });
      expect(hostElement.textContent).toBe('no-ext#3:init=true');
      expect(PanelSessionState.disposedPanels).toEqual(['panel#1', 'panel#2']);

      await act(async () => {
        toggleVisible?.(false);
      });
      expect(hostElement.textContent).toBe('closed');
      expect(PanelSessionState.disposedPanels).toEqual(['panel#1', 'panel#2', 'panel#3']);
    });

    it('recreates a live child scope when externals keys change and keeps active scopes alive across React StrictMode double-effect cycles', async () => {
      const rootScope = createContainerScope();
      let setMode: ((mode: 'initial' | 'renamed-key' | 'extra-key') => void) | undefined;

      function InteractivePanel(): ReactNode {
        const panelState = useBean(resolvePanelState);
        const [, setCount] = useState(0);
        return (
          <button
            type="button"
            onClick={() => {
              panelState.increment();
              setCount(c => c + 1);
            }}
          >
            {`instance=${panelState.instanceId};clicks=${panelState.clicks};disposed=${String(panelState.disposed)}`}
          </button>
        );
      }

      function StrictHost(): ReactNode {
        const [mode, setCurrentMode] = useState<'initial' | 'renamed-key' | 'extra-key'>('initial');
        setMode = setCurrentMode;
        const externals: Record<string, unknown> =
          mode === 'initial'
            ? { panelId: 'strict-1' }
            : mode === 'renamed-key'
              ? { alternateKey: 'strict-1' }
              : { panelId: 'strict-1', mode: 'advanced' };

        return (
          <CdiScopeProvider scope={rootScope} disposeOnUnmount={true}>
            <CdiChildScope name="panel" externals={externals}>
              <InteractivePanel />
            </CdiChildScope>
          </CdiScopeProvider>
        );
      }

      await renderIntoHost(
        <StrictMode>
          <StrictHost />
        </StrictMode>
      );

      const button = hostElement.querySelector('button');
      expect(button).not.toBeNull();
      expect(button?.textContent).toBe('instance=1;clicks=0;disposed=false');
      expect(PanelSessionState.disposedPanels).toEqual([]);

      await act(async () => {
        button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(button?.textContent).toBe('instance=1;clicks=1;disposed=false');

      await act(async () => {
        setMode?.('renamed-key');
      });
      expect(hostElement.querySelector('button')?.textContent).toBe('instance=2;clicks=0;disposed=false');
      expect(PanelSessionState.disposedPanels).toEqual(['panel#1']);

      await act(async () => {
        setMode?.('extra-key');
      });
      expect(hostElement.querySelector('button')?.textContent).toBe('instance=3;clicks=0;disposed=false');
      expect(PanelSessionState.disposedPanels).toEqual(['panel#1', 'panel#2']);
    });
  });

  describe('Suspense-integrated useLazyBean and per-(scope, token) promise caching', () => {
    it('suspends while pending, caches fulfilled promises across re-renders per scope, and handles ErrorBoundary retries via evictLazyBeanCache', async () => {
      const rootScope = createContainerScope();
      let resolverInvocations = 0;
      let shouldFailLoad = false;

      const resolveChartAsync = async (scope: ContainerScope): Promise<{ readonly label: string }> => {
        resolverInvocations += 1;
        await Promise.resolve();
        if (shouldFailLoad) {
          throw new Error('lazy chunk network error');
        }
        return { label: `${scope.scopeName}:chart#${resolverInvocations}` };
      };

      let forceRerender: (() => void) | undefined;

      function LazyChartView(): ReactNode {
        const [, setTick] = useState(0);
        forceRerender = () => setTick(n => n + 1);
        const chart = useLazyBean(resolveChartAsync);
        return <div>{chart.label}</div>;
      }

      await renderIntoHost(
        <CdiScopeProvider scope={rootScope}>
          <Suspense fallback={<span>loading-chart</span>}>
            <LazyChartView />
          </Suspense>
        </CdiScopeProvider>
      );

      expect(hostElement.textContent).toBe('singleton:chart#1');
      expect(resolverInvocations).toBe(1);

      await act(async () => {
        forceRerender?.();
      });
      expect(hostElement.textContent).toBe('singleton:chart#1');
      expect(resolverInvocations).toBe(1);

      await renderIntoHost(
        <CdiScopeProvider scope={rootScope}>
          <CdiChildScope name="panel">
            <Suspense fallback={<span>loading-panel-chart</span>}>
              <LazyChartView />
            </Suspense>
          </CdiChildScope>
        </CdiScopeProvider>
      );
      expect(hostElement.textContent).toBe('panel:chart#2');
      expect(resolverInvocations).toBe(2);

      evictLazyBeanCache(rootScope, resolveChartAsync);
      evictLazyBeanCache(rootScope, resolveChartAsync, 'unused-qualifier');
      evictLazyBeanCache(createContainerScope());
      shouldFailLoad = true;

      let retryBoundary: (() => void) | undefined;

      await renderIntoHost(
        <CdiScopeProvider scope={rootScope}>
          <TestErrorBoundary
            fallback={(err, reset) => {
              retryBoundary = () => {
                shouldFailLoad = false;
                evictLazyBeanCache(rootScope);
                reset();
              };
              return <span>{`error:${err.message}`}</span>;
            }}
          >
            <Suspense fallback={<span>reloading</span>}>
              <LazyChartView />
            </Suspense>
          </TestErrorBoundary>
        </CdiScopeProvider>
      );

      expect(hostElement.textContent).toBe('error:lazy chunk network error');

      await act(async () => {
        retryBoundary?.();
      });
      expect(hostElement.textContent).toBe('singleton:chart#4');

      const bindings: readonly ReactCdiBindingEntry<ContainerScope>[] = [
        {
          token: PricingGateway,
          name: 'PricingGateway',
          resolve: () => new StandardPricingGateway()
        },
        {
          token: DiscountVipPricingGateway,
          name: 'PricingGateway',
          qualifier: 'vip',
          resolveAsync: async () => new DiscountVipPricingGateway()
        }
      ];

      function ContractLazyView(): ReactNode {
        const std = useLazyBean(PricingGateway);
        const vip = useLazyBean<PricingGateway>('PricingGateway', 'vip');
        return <span>{`${std.quote('sol')}|${vip.quote('mana')}`}</span>;
      }

      const contractScope = createContainerScope();
      await renderIntoHost(
        <CdiScopeProvider scope={contractScope} bindings={bindings}>
          <Suspense fallback={<span>loading-contracts</span>}>
            <ContractLazyView />
          </Suspense>
        </CdiScopeProvider>
      );
      expect(hostElement.textContent).toBe('std:sol:100|vip:mana:80');
      evictLazyBeanCache({ scope: contractScope }, 'PricingGateway', 'vip');
      evictLazyBeanCache({ scope: undefined }, 'PricingGateway', 'vip');

      function MissingAsyncBindingView(): ReactNode {
        const missing = useLazyBean<PricingGateway>('UnknownAsyncContract');
        return <span>{missing.quote('x')}</span>;
      }

      await renderIntoHost(
        <CdiScopeProvider scope={contractScope} bindings={bindings}>
          <TestErrorBoundary fallback={err => <span>{`missing-async:${(err as CdiDeploymentError).code}`}</span>}>
            <Suspense fallback={<span>loading</span>}>
              <MissingAsyncBindingView />
            </Suspense>
          </TestErrorBoundary>
        </CdiScopeProvider>
      );
      expect(hostElement.textContent).toBe('missing-async:MISSING_BINDING');
    });
  });

  describe('@sateen/plugin-react/testing createTestDeploymentWrapper', () => {
    it('wires TestDeployment archives, @Alternative fakes, @Lazy beans, and nested CdiChildScope subtrees with zero mocks', async () => {
      await using deployment = await TestDeployment.create()
        .addClasses(
          PricingGateway,
          StandardPricingGateway,
          DiscountVipPricingGateway,
          PanelSessionState,
          LazyInvoiceAnalytics
        )
        .addAlternatives(TestPricingGateway)
        .boot();

      const Wrapper = createTestDeploymentWrapper(deployment);
      expect(Wrapper.displayName).toBe('CdiTestDeploymentWrapper');

      const syncResolver = (scope: ContainerScope): string => scope.scopeName;
      const asyncResolver = async (scope: ContainerScope): Promise<string> => `async-${scope.scopeName}`;

      function TestDeploymentDashboard(): ReactNode {
        const gateway = useBean(PricingGateway);
        const vip = useBean(PricingGateway, 'vip');
        const byName = useBean<PricingGateway>('PricingGateway');
        const resolvedScopeName = useBean(syncResolver);
        const panel = useBean(PanelSessionState);
        const analytics = useLazyBean(LazyInvoiceAnalytics);
        const analyticsByName = useLazyBean<LazyInvoiceAnalytics>('LazyInvoiceAnalytics');
        const asyncScopeLabel = useLazyBean(asyncResolver);

        return (
          <div>
            {[
              gateway.quote('tundra'),
              vip.quote('taiga'),
              byName.quote('bayou'),
              resolvedScopeName,
              `panel#${panel.instanceId}:${String(panel.initialized)}`,
              analytics.summary(),
              analyticsByName.summary(),
              asyncScopeLabel
            ].join('|')}
          </div>
        );
      }

      await renderIntoHost(
        <Wrapper>
          <CdiChildScope name="panel" externals={{ panelId: 'sw-1' }}>
            <Suspense fallback={<span>loading-sw</span>}>
              <TestDeploymentDashboard />
            </Suspense>
          </CdiChildScope>
        </Wrapper>
      );

      expect(hostElement.textContent).toBe(
        'fake:tundra:42|vip:taiga:80|fake:bayou:42|panel|panel#1:true|analytics-v1|analytics-v1|async-panel'
      );

      const ScopedWrapper = createTestDeploymentWrapper(deployment, {
        scopeName: 'panel',
        externals: { panelId: 'pre-scoped' }
      });

      function DirectPanelConsumer(): ReactNode {
        const panel = useBean(PanelSessionState);
        return <span>{`direct-panel#${panel.instanceId}`}</span>;
      }

      await renderIntoHost(
        <ScopedWrapper>
          <DirectPanelConsumer />
        </ScopedWrapper>
      );
      expect(hostElement.textContent).toBe('direct-panel#2');
      expect(PanelSessionState.disposedPanels).toContain('panel#1');
    });
  });

  describe('CommonJS dual-package smoke compatibility', () => {
    it('loads built CommonJS entrypoints cleanly when present', async () => {
      const fs = await import('node:fs');
      const path = await import('node:path');
      const indexCjs = path.resolve(import.meta.dirname, '../dist/index.cjs');
      const testingCjs = path.resolve(import.meta.dirname, '../dist/testing.cjs');
      if (fs.existsSync(indexCjs) && fs.existsSync(testingCjs)) {
        const cjsRequire = createRequire(import.meta.url);
        const loadedMain = cjsRequire(indexCjs) as typeof import('../src/index');
        const loadedTesting = cjsRequire(testingCjs) as typeof import('../src/testing');
        expect(typeof loadedMain.CdiScopeProvider).toBe('function');
        expect(typeof loadedMain.useBean).toBe('function');
        expect(typeof loadedMain.useLazyBean).toBe('function');
        expect(typeof loadedTesting.createTestDeploymentWrapper).toBe('function');
      }
    });
  });
});
