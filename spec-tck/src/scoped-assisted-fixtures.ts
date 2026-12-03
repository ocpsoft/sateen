/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Assisted,
  AssistedFactory,
  type CdiExternals,
  type CdiScopeExternals,
  Disposes,
  defineContract,
  Inject,
  type InvocationContext,
  type MethodInterceptor,
  type Named,
  PostConstruct,
  PreDestroy,
  Produces,
  RequestScoped,
  SessionScoped,
  Singleton,
  Specializes,
  UseInterceptor
} from '@sateen/cdi';
import { TestDeployment, type TestDeploymentBuilder } from '@sateen/test-harness';

/**
 * Root application externals fixture for TestDeployment scoped-externals tests.
 */
export interface TckRootAppExternals extends CdiExternals {
  readonly appEnv: Named<string, 'appEnv'>;
}

/**
 * Request child-scope externals fixture for TestDeployment scoped-externals tests.
 */
export interface TckRequestScopeInputs extends CdiScopeExternals<'request'> {
  readonly requestId: Named<string, 'requestId'>;
  readonly optionalTraceHeader?: Named<string, 'optionalTraceHeader'>;
}

/**
 * Unused child-scope externals fixture verifying TestDeployment ignores unreferenced scoped external slots.
 */
export interface TckUnusedDialogScopeInputs extends CdiScopeExternals<'dialog'> {
  readonly dialogTitle: Named<string, 'dialogTitle'>;
}

export interface TckGatewayPool {
  readonly poolName: string;
}

@Singleton()
export class TckRootGateway {
  public disposedConnections = 0;

  public constructor(public readonly appEnv: Named<string, 'appEnv'>) {}

  @Produces()
  @Singleton()
  public openGatewayPool(): TckGatewayPool {
    return { poolName: `${this.appEnv}-pool` };
  }

  @Disposes()
  public closeGatewayPool(_pool: TckGatewayPool): void {
    this.disposedConnections += 1;
  }
}

@RequestScoped()
export class TckRequestAuditContext {
  public disposed = false;

  public constructor(
    public readonly gateway: TckRootGateway,
    public readonly requestId: Named<string, 'requestId'>,
    public readonly optionalTraceHeader?: Named<string, 'optionalTraceHeader'>
  ) {}

  @PreDestroy()
  public close(): void {
    this.disposed = true;
  }
}

@SessionScoped()
export class TckSessionCart {
  public readonly items: string[] = [];

  public addItem(sku: string): void {
    this.items.push(sku);
  }
}

@Singleton()
export class TckAssistedInterceptLog implements MethodInterceptor<{ readonly tag: string }> {
  public readonly calls: string[] = [];

  public intercept(context: InvocationContext<{ readonly tag: string }>): unknown {
    this.calls.push(`${context.options.tag}:${context.methodName}`);
    return context.proceed();
  }
}

@Singleton()
export class TckAssistedAuditSink {
  public readonly events: string[] = [];
}

export class TckAssistedPaymentOrder {
  @Inject()
  public auditSink!: TckAssistedAuditSink;

  public initialized = false;
  public destroyed = false;

  public constructor(
    public readonly gateway: TckRootGateway,
    public readonly transactionId: Assisted<string>,
    public readonly amountCents: Assisted<number>
  ) {}

  @PostConstruct()
  public onReady(): void {
    this.initialized = true;
    this.auditSink.events.push(`init:${this.transactionId}:${this.amountCents}`);
  }

  @PreDestroy()
  public onTeardown(): void {
    this.destroyed = true;
    this.auditSink.events.push(`destroy:${this.transactionId}`);
  }

  @UseInterceptor(TckAssistedInterceptLog, { tag: 'order' })
  public summarize(): string {
    return `${this.gateway.appEnv}:${this.transactionId}:${this.amountCents}`;
  }
}

/** @assistedFactory */
export interface TckPaymentOrderFactory {
  create(transactionId: string, amountCents: number): TckAssistedPaymentOrder;
}
export const TckPaymentOrderFactory = defineContract<TckPaymentOrderFactory>('TckPaymentOrderFactory');

@Singleton()
export class TckOrderOrchestrator {
  public constructor(public readonly orderFactory: TckPaymentOrderFactory) {}
}

export class TckAssistedShipmentTask {
  public constructor(
    public readonly requestAudit: TckRequestAuditContext,
    public readonly trackingCode: Assisted<string>
  ) {}

  public describeShipment(): string {
    return `${this.requestAudit.requestId}:${this.trackingCode}`;
  }
}

@AssistedFactory()
export abstract class TckShipmentTaskFactory {
  public abstract createTask(trackingCode: string): TckAssistedShipmentTask;
}

@Specializes()
export class TckSpecializedShipmentTaskFactory extends TckShipmentTaskFactory {
  public constructor(private readonly audit: TckRequestAuditContext) {
    super();
  }

  public override createTask(trackingCode: string): TckAssistedShipmentTask {
    return new TckAssistedShipmentTask(this.audit, `SPEC-${trackingCode}`);
  }
}

export function createFixtureScopedArchive(): TestDeploymentBuilder {
  return TestDeployment.create();
}
