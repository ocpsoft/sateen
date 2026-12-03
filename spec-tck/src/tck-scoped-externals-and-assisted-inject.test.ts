/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CdiDeploymentError,
  defineContract,
  getBeanMetadata,
  Produces,
  RequestScoped,
  SessionScoped
} from '@sateen/cdi';
import { deserializeParsedSourceFile, generateSpiManifest, TsAstSourceParser } from '@sateen/cdi/codegen';
import { TestDeployment } from '@sateen/test-harness';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createFixtureScopedArchive,
  TckAssistedAuditSink,
  TckAssistedInterceptLog,
  TckAssistedPaymentOrder,
  TckAssistedShipmentTask,
  TckOrderOrchestrator,
  TckPaymentOrderFactory,
  TckRequestAuditContext,
  TckRootGateway,
  TckSessionCart,
  TckShipmentTaskFactory,
  TckSpecializedShipmentTaskFactory
} from './scoped-assisted-fixtures';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('Scoped Externals, Built-In Contextual Scopes, Scope Hierarchies, and Assisted Injection', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-scoped-assisted-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  describe('child-scope bound external inputs (CdiScopeExternals)', () => {
    it('excludes CdiScopeExternals from root externals, emits typed ScopeExternalsMap overloads, and enforces compile-time child scope inputs', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/domain.ts',
        `
        import {
          type CdiExternals,
          type CdiScopeExternals,
          ContainerRoot,
          defineScope,
          type Named,
          RequestScoped,
          SessionScoped,
          Singleton
        } from '@sateen/cdi';

        export const AuditScoped = defineScope('audit-log');

        export interface CustomHeaderBag {
          readonly correlationId: string;
        }

        export interface RootExternals extends CdiExternals {
          readonly dbUrl: Named<string, 'dbUrl'>;
          readonly optionalRegion?: Named<string, 'optionalRegion'>;
        }

        export interface RequestExternals extends CdiScopeExternals<'request'> {
          readonly requestId: Named<string, 'requestId'>;
          readonly headers: CustomHeaderBag;
          readonly traceFlag?: Named<boolean, 'traceFlag'>;
        }

        export interface AuditExternals extends CdiScopeExternals<'audit-log'> {
          readonly auditNote?: Named<string, 'auditNote'>;
        }

        @Singleton()
        export class DatabaseClient {
          public constructor(
            public readonly dbUrl: Named<string, 'dbUrl'>,
            public readonly optionalRegion?: Named<string, 'optionalRegion'>
          ) {}
        }

        @SessionScoped()
        export class SessionState {
          public visits = 0;
        }

        @AuditScoped()
        export class AuditTrail {
          public constructor(public readonly auditNote?: Named<string, 'auditNote'>) {}
        }

        @ContainerRoot('RequestWorker')
        @RequestScoped()
        export class RequestHandler {
          public constructor(
            public readonly db: DatabaseClient,
            public readonly requestId: Named<string, 'requestId'>,
            public readonly headers: CustomHeaderBag,
            public readonly traceFlag?: Named<boolean, 'traceFlag'>
          ) {}
        }
      `
      );

      ws.writeFile(
        'src/valid-consumer.ts',
        `
        import { createAppContainer, resolveAuditTrail, resolveRequestHandler, resolveSessionState } from './cdi-container.gen';

        export async function executeValidScopes(): Promise<string> {
          await using container = createAppContainer({ dbUrl: 'postgres://localhost/app' });
          await using sessionScope = container.beginScope('session');
          await using auditScope = container.beginScope('audit-log');
          const trail = resolveAuditTrail(auditScope);
          const auditSummary = await container.runScope('audit-log', innerAudit => String(resolveAuditTrail(innerAudit).auditNote ?? trail.auditNote ?? 'none'));
          const state = resolveSessionState(sessionScope);
          state.visits += 1;

          return container.runScope(
            'request',
            { requestId: 'req-101', headers: { correlationId: 'corr-9' } },
            reqScope => {
              const handler = resolveRequestHandler(reqScope);
              return \`\${handler.db.dbUrl}|\${handler.requestId}|\${handler.headers.correlationId}|\${state.visits}|\${auditSummary}\`;
            }
          );
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: (externals: { readonly dbUrl: string }) => {
          beginScope(
            name: string,
            externals?: Record<string, unknown>
          ): {
            externals: Record<string, unknown>;
            dispose(): Promise<void>;
            [Symbol.asyncDispose](): Promise<void>;
          };
          runScope<ResultType>(
            name: string,
            externals: Record<string, unknown>,
            fn: (scope: unknown) => Promise<ResultType> | ResultType
          ): Promise<ResultType>;
          dispose(): Promise<void>;
        };
        resolveRequestHandler: (scope: unknown) => {
          db: { dbUrl: string };
          requestId: string;
          headers: { correlationId: string };
          traceFlag: boolean | undefined;
        };
        resolveSessionState: (scope: unknown) => { visits: number };
      }>();

      ws.assertTypechecksCleanly();

      const container = mod.createAppContainer({ dbUrl: 'postgres://prod' });
      const sessionScope = container.beginScope('session');
      expect(mod.resolveSessionState(sessionScope).visits).toBe(0);

      const summary = await container.runScope(
        'request',
        { requestId: 'req-42', headers: { correlationId: 'c-42' }, traceFlag: true },
        reqScope => {
          const handler = mod.resolveRequestHandler(reqScope);
          return `${handler.db.dbUrl}:${handler.requestId}:${handler.headers.correlationId}:${String(handler.traceFlag)}`;
        }
      );
      expect(summary).toBe('postgres://prod:req-42:c-42:true');
      await sessionScope.dispose();
      await container.dispose();

      ws.writeFile(
        'src/invalid-missing-scoped-externals.ts',
        `
        import { createAppContainer } from './cdi-container.gen';

        export function brokenCall(): void {
          const container = createAppContainer({ dbUrl: 'postgres://localhost/app' });
          container.beginScope('request');
        }
      `
      );

      expect(() => ws.assertTypechecksCleanly()).toThrowError(/TypeScript diagnostics failed/);
    });

    it('resolves CdiScopeExternals in TestDeployment child scopes and fails when required child-scope externals are omitted', async () => {
      await using deployment = await TestDeployment.create()
        .addClasses(TckRootGateway, TckRequestAuditContext, TckSessionCart)
        .bindExternal('appEnv', 'staging')
        .boot();

      const session1 = deployment.beginScope('session');
      const session2 = deployment.beginScope('session');
      const dialogScope = deployment.beginScope('dialog');
      await dialogScope.dispose();
      session1.get(TckSessionCart).addItem('usb-dock');
      expect(session1.get(TckSessionCart).items).toEqual(['usb-dock']);
      expect(session2.get(TckSessionCart).items).toEqual([]);

      const nestedReq = session1.beginScope('request', { requestId: 'req-nested-begin' });
      expect(nestedReq.get(TckRequestAuditContext).requestId).toBe('req-nested-begin');
      await nestedReq.dispose();

      const nestedRunResult = await session1.runScope(
        'request',
        { requestId: 'req-nested-run' },
        innerReq => innerReq.get(TckRequestAuditContext).requestId
      );
      expect(nestedRunResult).toBe('req-nested-run');
      await session1.dispose();
      await session2.dispose();

      await using preboundDeployment = await TestDeployment.create()
        .addClasses(TckRootGateway, TckRequestAuditContext)
        .bindExternal('appEnv', 'prebound')
        .bindExternal('requestId', 'req-default-1', { scope: 'request' })
        .bindExternal('optionalTraceHeader', 'trace-default-1', { scope: 'request' })
        .boot();

      const preboundResult = await preboundDeployment.runScope('request', reqScope => {
        const audit = reqScope.get(TckRequestAuditContext);
        return `${audit.requestId}:${String(audit.optionalTraceHeader)}`;
      });
      expect(preboundResult).toBe('req-default-1:trace-default-1');

      const MissingContract = defineContract<{ missing(): void }>('NonExistentContractSymbol');
      await expect(TestDeployment.create().addClasses(MissingContract).boot()).rejects.toThrowError(CdiDeploymentError);

      let capturedAudit: TckRequestAuditContext | undefined;
      const result = await deployment.runScope('request', { requestId: 'req-shrink-1' }, reqScope => {
        const audit = reqScope.get(TckRequestAuditContext);
        capturedAudit = audit;
        expect(audit.optionalTraceHeader).toBeUndefined();
        return `${audit.gateway.appEnv}:${audit.requestId}`;
      });
      expect(result).toBe('staging:req-shrink-1');
      expect(capturedAudit?.disposed).toBe(true);

      expect(() => deployment.beginScope('request')).toThrowError(CdiDeploymentError);
      try {
        deployment.beginScope('request');
      } catch (err) {
        expect((err as CdiDeploymentError).code).toBe('MISSING_BINDING');
      }
    });
  });

  describe('built-in @RequestScoped and @SessionScoped contextual scopes', () => {
    it('captures Stage 3, legacy, JSDoc, @Produces, and normal-scope { proxy: true } metadata for @RequestScoped and @SessionScoped', async () => {
      @RequestScoped({ proxy: true, parent: 'session' })
      class Stage3ReqBean {}

      @SessionScoped()
      class Stage3SessionBean {
        @Produces()
        @RequestScoped({ proxy: true, parent: 'session' })
        public produceToken(): string {
          return 'tok';
        }
      }

      class LegacySessionBean {}
      SessionScoped({ proxy: true })(LegacySessionBean);

      const reqMeta = getBeanMetadata(Stage3ReqBean);
      expect(reqMeta?.scope).toBe('request');
      expect(reqMeta?.scopeProxy).toBe(true);
      expect(reqMeta?.scopeParent).toBe('session');

      const sessionMeta = getBeanMetadata(Stage3SessionBean);
      expect(sessionMeta?.scope).toBe('session');
      expect(sessionMeta?.scopeProxy).toBe(false);
      expect(sessionMeta?.producerMembers[0]?.scope).toBe('request');
      expect(sessionMeta?.producerMembers[0]?.scopeProxy).toBe(true);
      expect(sessionMeta?.producerMembers[0]?.scopeParent).toBe('session');

      expect(getBeanMetadata(LegacySessionBean)?.scope).toBe('session');
      expect(getBeanMetadata(LegacySessionBean)?.scopeProxy).toBe(true);

      const parser = new TsAstSourceParser();
      const weirdInterfaceAst = parser.parseFile(
        '/virtual/weird-heritage.ts',
        'declare function dynamicBase(): new () => object; export interface WeirdExternals extends dynamicBase() { readonly ignored: string; }'
      );
      expect(weirdInterfaceAst.externals).toHaveLength(0);

      const ws = createWorkspace();
      ws.writeFile(
        'src/proxied-standard-scopes.ts',
        `
        import { Named as NamedBean, type Named, Produces, RequestScoped, SessionScoped, Singleton } from '@sateen/cdi';

        /** @sessionScoped */
        export class JsDocSessionBean {
          public userId = 'anon';
        }

        @RequestScoped({ parent: 'session' })
        export class ChildOfSessionRequestBean {
          public constructor(public readonly sessionBean: JsDocSessionBean) {}
        }

        @Singleton()
        export class JsDocScopedProducerHost {
          /**
           * @produces
           * @sessionScoped
           * @named sessionBanner
           */
          public buildBanner(): string {
            return 'welcome';
          }

          /**
           * @produces
           * @requestScoped
           * @named reqBannerJsDoc
           */
          public buildReqBanner(): string {
            return 'req-welcome';
          }

          @Produces()
          @RequestScoped()
          @NamedBean('reqDecoratorProd')
          public produceReqDecorator(): string {
            return 'req-dec';
          }

          @Produces()
          @SessionScoped()
          @NamedBean('sessDecoratorProd')
          public produceSessDecorator(): string {
            return 'sess-dec';
          }
        }

        @RequestScoped({ proxy: true })
        export class AmbientRequestTrace {
          public path = '/home';
        }

        @Singleton()
        export class GlobalRouter {
          public constructor(public readonly trace: AmbientRequestTrace) {}

          public currentPath(): string {
            return this.trace.path;
          }
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        createAppContainer: () => {
          globalRouter: { currentPath(): string };
          beginScope(name: string): { dispose(): Promise<void> };
          runScope<T>(name: string, fn: (scope: unknown) => Promise<T> | T): Promise<T>;
          dispose(): Promise<void>;
        };
        resolveAmbientRequestTrace: (scope: unknown) => { path: string };
        resolveJsDocSessionBean: (scope: unknown) => { userId: string };
      }>();

      const container = mod.createAppContainer();
      const observedPath = await container.runScope('request', reqScope => {
        mod.resolveAmbientRequestTrace(reqScope).path = '/checkout';
        return container.globalRouter.currentPath();
      });
      expect(observedPath).toBe('/checkout');

      const sessScope = container.beginScope('session');
      const sessBean = mod.resolveJsDocSessionBean(sessScope);
      expect(sessBean.userId).toBe('anon');
      await sessScope.dispose();
      await container.dispose();
    });
  });

  describe('hierarchical parent-child captive scope validation', () => {
    it('allows narrower scopes to inject broader ancestor scopes while rejecting broader scopes injecting narrower beans or CdiScopeExternals', async () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/hierarchy-valid.ts',
        `
        import { type CdiScopeExternals, Dependent, defineScope, type Named, type Provider, SessionScoped, Singleton } from '@sateen/cdi';

        export const RouteScoped = defineScope('route', { parent: 'session' });
        export const ComponentScoped = defineScope('component', { parent: 'route' });

        export interface RouteInputs extends CdiScopeExternals<'route'> {
          readonly routeParamId: Named<string, 'routeParamId'>;
        }

        export interface ComponentInputs extends CdiScopeExternals<'component'> {
          readonly hostTagName: Named<string, 'hostTagName'>;
        }

        @Singleton()
        export class AppConfig {
          public readonly region = 'us-east';
        }

        @SessionScoped()
        export class UserSession {
          public constructor(
            public readonly config: AppConfig,
            public readonly lazyComponent: Provider<WidgetPresenter>
          ) {}
        }

        @RouteScoped()
        export class RouteState {
          public constructor(
            public readonly session: UserSession,
            public readonly routeParamId: Named<string, 'routeParamId'>
          ) {}
        }

        @Dependent()
        export class DependentFormatter {
          public constructor(public readonly routeState: RouteState) {}
        }

        @ComponentScoped()
        export class WidgetPresenter {
          public constructor(
            public readonly formatter: DependentFormatter,
            public readonly hostTagName: Named<string, 'hostTagName'>
          ) {}
        }
      `
      );

      const { result } = await ws.generateAndImport();
      expect(result.code).toContain('AppRouteScopeExternals');
      expect(result.code).toContain('AppComponentScopeExternals');
      ws.assertTypechecksCleanly();
    });

    it('throws CAPTIVE_DEPENDENCY when a parent scope directly or transitively injects a child-scoped bean without Provider<T> or proxy', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/captive-bean.ts',
        `
        import { Dependent, defineScope, SessionScoped } from '@sateen/cdi';

        export const RouteScoped = defineScope('route', { parent: 'session' });
        export const ComponentScoped = defineScope('component', { parent: 'route' });

        @ComponentScoped()
        export class NarrowComponentBean {}

        @Dependent()
        export class IntermediateHelper {
          public constructor(public readonly narrow: NarrowComponentBean) {}
        }

        @SessionScoped()
        export class BroaderSessionBean {
          public constructor(public readonly helper: IntermediateHelper) {}
        }
      `
      );

      expect(() => ws.generate()).toThrowError(CdiDeploymentError);
      try {
        ws.generate();
      } catch (err) {
        const cdiErr = err as CdiDeploymentError;
        expect(cdiErr.code).toBe('CAPTIVE_DEPENDENCY');
        expect(cdiErr.location).toBeDefined();
      }
    });

    it('throws CAPTIVE_DEPENDENCY when a broader scope directly or transitively injects a narrower CdiScopeExternals slot without Provider<T>', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/captive-external.ts',
        `
        import { type CdiScopeExternals, defineScope, type Named } from '@sateen/cdi';

        export const RouteScoped = defineScope('route', { parent: 'session' });
        export const ComponentScoped = defineScope('component', { parent: 'route' });

        export interface ComponentInputs extends CdiScopeExternals<'component'> {
          readonly elementId: Named<string, 'elementId'>;
        }

        @RouteScoped()
        export class RouteController {
          public constructor(public readonly elementId: Named<string, 'elementId'>) {}
        }
      `
      );

      expect(() => ws.generate()).toThrowError(CdiDeploymentError);
      try {
        ws.generate();
      } catch (err) {
        const cdiErr = err as CdiDeploymentError;
        expect(cdiErr.code).toBe('CAPTIVE_DEPENDENCY');
      }

      const wsTransitive = createWorkspace();
      wsTransitive.writeFile(
        'src/captive-external-transitive.ts',
        `
        import { type CdiScopeExternals, Dependent, defineScope, type Named, SessionScoped } from '@sateen/cdi';

        export const RouteScoped = defineScope('route', { parent: 'session' });
        export const ComponentScoped = defineScope('component', { parent: 'route' });

        export interface ComponentInputs extends CdiScopeExternals<'component'> {
          readonly elementId: Named<string, 'elementId'>;
        }

        @Dependent()
        export class DependentDomHelper {
          public constructor(public readonly elementId: Named<string, 'elementId'>) {}
        }

        @SessionScoped()
        export class SessionController {
          public constructor(public readonly domHelper: DependentDomHelper) {}
        }
      `
      );

      expect(() => wsTransitive.generate()).toThrowError(CdiDeploymentError);
      try {
        wsTransitive.generate();
      } catch (err) {
        const cdiErr = err as CdiDeploymentError;
        expect(cdiErr.code).toBe('CAPTIVE_DEPENDENCY');
      }
    });

    it('throws CONFIGURATION_ERROR when defineScope parent relationships form a cycle', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/cyclic-scopes.ts',
        `
        import { defineScope } from '@sateen/cdi';

        export const ScopeAlpha = defineScope('alpha', { parent: 'beta' });
        export const ScopeBeta = defineScope('beta', { parent: 'alpha' });

        @ScopeAlpha()
        export class AlphaBean {}
      `
      );

      expect(() => ws.generate()).toThrowError(CdiDeploymentError);
      try {
        ws.generate();
      } catch (err) {
        expect((err as CdiDeploymentError).code).toBe('CONFIGURATION_ERROR');
      }
    });
  });

  describe('assisted injection (Assisted<T> and @AssistedFactory)', () => {
    it('synthesizes interface and abstract-class @AssistedFactory bindings in codegen while preserving standalone instantiation', async () => {
      const standaloneGateway = new TckRootGateway('standalone');
      const standaloneOrder = new TckAssistedPaymentOrder(standaloneGateway, 'tx-local', 999);
      standaloneOrder.auditSink = new TckAssistedAuditSink();
      standaloneOrder.onReady();
      expect(standaloneOrder.summarize()).toBe('standalone:tx-local:999');
      expect(getBeanMetadata(TckShipmentTaskFactory)?.assistedFactory).toBe(true);

      const ws = createWorkspace();
      ws.writeFile(
        'src/assisted.ts',
        `
        import {
          type Assisted,
          AssistedFactory,
          Inject,
          type InvocationContext,
          type MethodInterceptor,
          PostConstruct,
          PreDestroy,
          RequestScoped,
          Singleton,
          UseInterceptor,
          Vetoed
        } from '@sateen/cdi';

        interface InternalOrderMeta {
          readonly channel: string;
        }

        type AssistedCustomerCode = Assisted<string>;

        @Singleton()
        export class PricingCatalog {
          public readonly currency = 'USD';
        }

        @Singleton()
        export class LifecycleJournal {
          public readonly entries: string[] = [];
        }

        @Singleton()
        export class CallTracer implements MethodInterceptor<{ readonly prefix: string }> {
          public intercept(ctx: InvocationContext<{ readonly prefix: string }>): unknown {
            return \`[\${ctx.options.prefix}] \${String(ctx.proceed())}\`;
          }
        }

        export class InvoiceCalculation {
          @Inject()
          public journal!: LifecycleJournal;

          public constructor(
            public readonly catalog: PricingCatalog,
            public readonly customerId: AssistedCustomerCode,
            public readonly subtotal: Assisted<number>,
            public readonly note: Assisted<string | undefined>
          ) {}

          @PostConstruct()
          public onCreated(): void {
            this.journal.entries.push(\`created:\${this.customerId}\`);
          }

          @PreDestroy()
          public onDisposed(): void {
            this.journal.entries.push(\`disposed:\${this.customerId}\`);
          }

          @UseInterceptor(CallTracer, { prefix: 'calc' })
          public formatTotal(): string {
            const suffix = this.note !== undefined ? \` (\${this.note})\` : '';
            return \`\${this.customerId}:\${this.subtotal} \${this.catalog.currency}\${suffix}\`;
          }
        }

        /** @assistedFactory */
        export interface InvoiceCalculationFactory {
          create(customerId: string, subtotal: number, note: string | undefined): InvoiceCalculation;
          createExpress(customerId: string, subtotal: number, note: string | undefined): InvoiceCalculation;
        }

        export class InternalTicket {
          public constructor(public readonly meta: Assisted<InternalOrderMeta>) {}
        }

        /** @assistedFactory */
        export abstract class JsDocInternalTicketFactory {
          public abstract buildTicket(meta: InternalOrderMeta): InternalTicket;
        }

        @Vetoed()
        @AssistedFactory()
        export abstract class IgnoredVetoedFactory {
          public abstract ignored(): InternalTicket;
        }

        @RequestScoped()
        export class RequestCorrelation {
          public corrId = 'corr-default';
        }

        export class ScopedDispatchJob {
          public constructor(
            public readonly correlation: RequestCorrelation,
            public readonly destination: Assisted<string>
          ) {}

          public describe(): string {
            return \`\${this.correlation.corrId}->\${this.destination}\`;
          }
        }

        @AssistedFactory()
        export abstract class ScopedDispatchJobFactory {
          public abstract buildJob(destination: string): ScopedDispatchJob;
        }
      `
      );

      const { mod } = await ws.generateAndImport<{
        ScopedDispatchJobFactory?: abstract new () => unknown;
        createAppContainer: () => {
          lifecycleJournal: { entries: string[] };
          invoiceCalculationFactory: {
            create(customerId: string, subtotal: number, note?: string): { formatTotal(): string };
            createExpress(customerId: string, subtotal: number, note?: string): { formatTotal(): string };
          };
          runScope<T>(name: string, fn: (scope: unknown) => Promise<T> | T): Promise<T>;
          dispose(): Promise<void>;
        };
        resolveRequestCorrelation: (scope: unknown) => { corrId: string };
        resolveScopedDispatchJobFactory: (scope: unknown) => {
          buildJob(destination: string): { describe(): string };
        };
        resolveJsDocInternalTicketFactory: (scope: unknown) => {
          buildTicket(meta: { readonly channel: string }): { meta: { readonly channel: string } };
        };
      }>();

      ws.assertTypechecksCleanly();

      const container = mod.createAppContainer();
      const calcA = container.invoiceCalculationFactory.create('cust-1', 250, undefined);
      const calcB = container.invoiceCalculationFactory.createExpress('cust-2', 500, 'rush');
      expect(calcA.formatTotal()).toBe('[calc] cust-1:250 USD');
      expect(calcB.formatTotal()).toBe('[calc] cust-2:500 USD (rush)');
      const journal = container.lifecycleJournal;
      expect(journal.entries).toEqual(['created:cust-1', 'created:cust-2']);

      const dispatchSummary = await container.runScope('request', reqScope => {
        mod.resolveRequestCorrelation(reqScope).corrId = 'corr-77';
        const ticket = mod.resolveJsDocInternalTicketFactory(reqScope).buildTicket({ channel: 'mobile' });
        const jobFactory = mod.resolveScopedDispatchJobFactory(reqScope);
        return `${ticket.meta.channel}:${jobFactory.buildJob('warehouse-west').describe()}`;
      });
      expect(dispatchSummary).toBe('mobile:corr-77->warehouse-west');

      await container.dispose();
      expect(journal.entries).toEqual(['created:cust-1', 'created:cust-2', 'disposed:cust-2', 'disposed:cust-1']);
    });

    it('executes interface CdiContract and abstract-class @AssistedFactory bindings in TestDeployment with interceptors and lifecycle hooks', async () => {
      let sinkRef: TckAssistedAuditSink | undefined;
      {
        await using deployment = await createFixtureScopedArchive()
          .addClasses(
            TckRootGateway,
            TckRequestAuditContext,
            TckAssistedInterceptLog,
            TckAssistedAuditSink,
            TckAssistedPaymentOrder,
            TckPaymentOrderFactory,
            TckAssistedShipmentTask,
            TckShipmentTaskFactory
          )
          .bindExternal('appEnv', 'tck-env')
          .boot();

        sinkRef = deployment.get(TckAssistedAuditSink);
        const orderFactory = deployment.get(TckPaymentOrderFactory);
        const order = orderFactory.create('ord-88', 1599);

        expect(order.initialized).toBe(true);
        expect(order.summarize()).toBe('tck-env:ord-88:1599');
        expect(deployment.get(TckAssistedInterceptLog).calls).toEqual(['order:summarize']);

        const shipmentDesc = await deployment.runScope('request', { requestId: 'req-ship-9' }, reqScope => {
          const taskFactory = reqScope.get(TckShipmentTaskFactory);
          expect(taskFactory).toBeInstanceOf(TckShipmentTaskFactory);
          const task = taskFactory.createTask('TRK-900');
          return task.describeShipment();
        });
        expect(shipmentDesc).toBe('req-ship-9:TRK-900');
      }

      expect(sinkRef?.events).toEqual(['init:ord-88:1599', 'destroy:ord-88']);

      await using autoFactoryDeployment = await TestDeployment.create()
        .addClasses(
          TckRootGateway,
          TckAssistedInterceptLog,
          TckAssistedAuditSink,
          TckAssistedPaymentOrder,
          TckOrderOrchestrator
        )
        .bindExternal('appEnv', 'auto')
        .boot();
      expect(autoFactoryDeployment.get(TckOrderOrchestrator).orderFactory.create('ord-99', 100).summarize()).toBe(
        'auto:ord-99:100'
      );

      await using specializedDeployment = await TestDeployment.create()
        .addClasses(
          TckRootGateway,
          TckRequestAuditContext,
          TckAssistedShipmentTask,
          TckShipmentTaskFactory,
          TckSpecializedShipmentTaskFactory
        )
        .bindExternal('appEnv', 'spec')
        .boot();
      const specDesc = await specializedDeployment.runScope('request', { requestId: 'req-spec' }, reqScope =>
        reqScope.get(TckShipmentTaskFactory).createTask('404').describeShipment()
      );
      expect(specDesc).toBe('req-spec:SPEC-404');
    });

    it('fails validation across invalid @AssistedFactory declarations, mismatched Assisted<T> signatures, and direct injection of assisted beans', () => {
      const invalidCases: readonly { readonly name: string; readonly source: string }[] = [
        {
          name: 'arity-mismatch',
          source: `
            import { type Assisted } from '@sateen/cdi';
            export class ReportJob {
              public constructor(public readonly jobId: Assisted<string>, public readonly retries: Assisted<number>) {}
            }
            /** @assistedFactory */
            export interface ReportJobFactory {
              create(jobId: string): ReportJob;
            }
          `
        },
        {
          name: 'type-mismatch',
          source: `
            import { type Assisted } from '@sateen/cdi';
            export class ReportJob {
              public constructor(public readonly retries: Assisted<number>) {}
            }
            /** @assistedFactory */
            export interface ReportJobFactory {
              create(retries: string): ReportJob;
            }
          `
        },
        {
          name: 'non-abstract-class',
          source: `
            import { AssistedFactory } from '@sateen/cdi';
            @AssistedFactory()
            export class ConcreteBadFactory {}
          `
        },
        {
          name: 'empty-abstract-class',
          source: `
            import { AssistedFactory } from '@sateen/cdi';
            @AssistedFactory()
            export abstract class EmptyAbstractFactory {}
          `
        },
        {
          name: 'generic-interface-factory',
          source: `
            /** @assistedFactory */
            export interface GenericBadFactory<ItemType> {
              create(item: ItemType): object;
            }
          `
        },
        {
          name: 'empty-interface-factory',
          source: `
            /** @assistedFactory */
            export interface EmptyBadFactory {}
          `
        },
        {
          name: 'missing-return-type',
          source: `
            import { AssistedFactory } from '@sateen/cdi';
            @AssistedFactory()
            export abstract class UntypedMethodFactory {
              public abstract create(id: string);
            }
          `
        },
        {
          name: 'void-return-type',
          source: `
            import { AssistedFactory } from '@sateen/cdi';
            @AssistedFactory()
            export abstract class VoidMethodFactory {
              public abstract create(id: string): void;
            }
          `
        },
        {
          name: 'abstract-return-type',
          source: `
            import { AssistedFactory } from '@sateen/cdi';
            export abstract class AbstractProduct {}
            @AssistedFactory()
            export abstract class NonConcreteReturnFactory {
              public abstract create(): AbstractProduct;
            }
          `
        },
        {
          name: 'direct-inject',
          source: `
            import { type Assisted, Singleton } from '@sateen/cdi';
            export class AssistedWorker {
              public constructor(public readonly taskKey: Assisted<string>) {}
            }
            @Singleton()
            export class BadConsumer {
              public constructor(public readonly worker: AssistedWorker) {}
            }
          `
        }
      ];

      for (const testCase of invalidCases) {
        const ws = createWorkspace();
        ws.writeFile(`src/${testCase.name}.ts`, testCase.source);
        expect(() => ws.generate()).toThrowError(CdiDeploymentError);
        try {
          ws.generate();
        } catch (err) {
          expect((err as CdiDeploymentError).code).toBe('CONFIGURATION_ERROR');
        }
      }

      const wsCrossDir = createWorkspace();
      wsCrossDir.writeFile(
        'extra/outside.ts',
        `
        import { type Assisted, defineScope } from '@sateen/cdi';

        export const SubRequestScoped = defineScope('sub-request', { proxy: true, parent: 'request' });

        export class ExternalAssistedBean {
          public constructor(public readonly token: Assisted<string>) {}
        }
      `
      );
      wsCrossDir.writeFile(
        'src/entry.ts',
        `
        import { Singleton } from '@sateen/cdi';
        import { ExternalAssistedBean } from '../extra/outside';

        @Singleton()
        export class CrossDirConsumer {
          public constructor(public readonly invalidTarget: ExternalAssistedBean) {}
        }
      `
      );

      expect(() => wsCrossDir.generate()).toThrowError(CdiDeploymentError);
      try {
        wsCrossDir.generate();
      } catch (err) {
        expect((err as CdiDeploymentError).code).toBe('CONFIGURATION_ERROR');
      }
    });
  });

  describe('SPI manifest round-trip for scope hierarchies and assisted factories', () => {
    it('preserves defineScope parent metadata, CdiScopeExternals, and @AssistedFactory declarations across generateSpiManifest and loadSpiManifestFromDirectory', async () => {
      const libWs = createWorkspace();
      libWs.writeFile(
        'package.json',
        JSON.stringify({
          name: '@acme/scoped-lib',
          version: '1.0.0',
          type: 'module',
          exports: { '.': './src/index.ts' }
        })
      );
      libWs.writeFile(
        'src/index.ts',
        `
        import { type Assisted, AssistedFactory, type CdiScopeExternals, defineScope, type Named } from '@sateen/cdi';

        export const TenantScoped = defineScope('tenant', { parent: 'session' });

        export interface TenantScopeInputs extends CdiScopeExternals<'tenant'> {
          readonly tenantId: Named<string, 'tenantId'>;
        }

        @TenantScoped()
        export class TenantDirectory {
          public constructor(public readonly tenantId: Named<string, 'tenantId'>) {}
        }

        export class TenantReport {
          public constructor(
            public readonly directory: TenantDirectory,
            public readonly reportTitle: Assisted<string>
          ) {}
        }

        @AssistedFactory()
        export abstract class TenantReportFactory {
          public abstract createReport(reportTitle: string): TenantReport;
        }

        /** @assistedFactory */
        export interface TenantReportInterfaceFactory {
          build(reportTitle: string): TenantReport;
          buildUntyped(reportTitle: string);
        }
      `
      );

      const { manifest } = generateSpiManifest({ rootDir: libWs.rootDir });
      const indexParsed = deserializeParsedSourceFile(manifest.moduleSummary);
      expect(indexParsed.scopeParents.get('tenant')).toBe('session');
      expect(indexParsed.externals[0]?.scope).toBe('tenant');
      expect(indexParsed.classes.find(c => c.name === 'TenantReportFactory')?.assistedFactory).toBe(true);
      expect(indexParsed.interfaces.get('TenantReportInterfaceFactory')?.assistedFactory).toBe(true);

      const legacySummary = { ...manifest.moduleSummary };
      delete (legacySummary as { scopeParents?: unknown }).scopeParents;
      expect(deserializeParsedSourceFile(legacySummary).scopeParents.size).toBe(0);
    });
  });
});
