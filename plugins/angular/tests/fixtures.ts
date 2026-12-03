/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { InjectionToken } from '@angular/core';
import {
  type ContainerScope,
  createContainerScope,
  defineContract,
  defineScope,
  Lazy,
  PostConstruct,
  PreDestroy,
  Singleton
} from '@sateen/cdi';

export const EXTERNAL_API_ORIGIN = new InjectionToken<string>('EXTERNAL_API_ORIGIN');

export const RequestScoped = defineScope('request');

export interface BillingLedger {
  record(entry: string): string;
}
export const BillingLedger = defineContract<BillingLedger>('BillingLedger');

export interface PlainLegacyPort {
  describe(): string;
}

export interface QualifiedAuditSink {
  write(line: string): void;
}
export const PrimaryAuditSink = defineContract<QualifiedAuditSink>('QualifiedAuditSink', {
  qualifier: 'primary'
});

export abstract class AbstractPaymentGateway {
  public abstract charge(cents: number): string;
}

export abstract class AbstractReportExporter {
  public abstract exportCsv(rows: readonly string[]): string;
}

export interface RuntimeFixtureExternals {
  readonly apiOrigin: string;
}

export interface RuntimeFixtureOverrides {
  readonly billingLedger?: BillingLedger;
}

export type RuntimeFixtureScope = ContainerScope<RuntimeFixtureExternals, RuntimeFixtureOverrides>;

const TOKEN_LEDGER = Symbol('DefaultBillingLedger');
const TOKEN_GATEWAY = Symbol('StripePaymentGateway');
const TOKEN_ORCHESTRATOR = Symbol('CheckoutOrchestrator');
const TOKEN_LEGACY_PORT = Symbol('PlainLegacyPort');
const TOKEN_AUDIT_SINK = Symbol('QualifiedAuditSink');
const TOKEN_REQUEST_TRACE = Symbol('RequestTraceContext');
const TOKEN_HEAVY_EXPORTER = Symbol('LazyCsvReportExporter');

@Singleton()
export class DefaultBillingLedger implements BillingLedger {
  public initialized = false;
  public readonly entries: string[] = [];

  public constructor(
    private readonly apiOrigin: string,
    private readonly teardownLog: string[]
  ) {}

  @PostConstruct()
  public async warmUp(): Promise<void> {
    await Promise.resolve();
    this.initialized = true;
  }

  @PreDestroy()
  public close(): void {
    this.teardownLog.push('ledger:closed');
  }

  public record(entry: string): string {
    const formatted = `${this.apiOrigin}:${entry}`;
    this.entries.push(formatted);
    return formatted;
  }
}

@Singleton()
export class StripePaymentGateway extends AbstractPaymentGateway {
  public constructor(
    private readonly ledger: BillingLedger,
    private readonly teardownLog: string[]
  ) {
    super();
  }

  @PreDestroy()
  public shutdown(): void {
    this.teardownLog.push('gateway:shutdown');
  }

  public charge(cents: number): string {
    return this.ledger.record(`charge:${cents}`);
  }
}

@Singleton()
export class CheckoutOrchestrator {
  public constructor(
    public readonly gateway: AbstractPaymentGateway,
    public readonly ledger: BillingLedger
  ) {}

  public checkout(cents: number): string {
    return this.gateway.charge(cents);
  }
}

@RequestScoped()
export class RequestTraceContext {
  public disposed = false;

  public constructor(public readonly requestId: string) {}

  @PreDestroy()
  public cleanup(): void {
    this.disposed = true;
  }
}

@Lazy()
@Singleton()
export class LazyCsvReportExporter extends AbstractReportExporter {
  public static loadCount = 0;

  public constructor() {
    super();
    LazyCsvReportExporter.loadCount += 1;
  }

  public exportCsv(rows: readonly string[]): string {
    return rows.join(',');
  }
}

export function buildRuntimeFixtureWiring(teardownLog: string[]): {
  createScope: (externals: RuntimeFixtureExternals, overrides?: RuntimeFixtureOverrides) => RuntimeFixtureScope;
  resolveLedger: (scope: RuntimeFixtureScope) => BillingLedger;
  resolveGateway: (scope: RuntimeFixtureScope) => StripePaymentGateway;
  resolveOrchestrator: (scope: RuntimeFixtureScope) => CheckoutOrchestrator;
  resolveLegacyPort: (scope: RuntimeFixtureScope) => PlainLegacyPort;
  resolveQualifiedSink: (scope: RuntimeFixtureScope, sinkLines: string[]) => QualifiedAuditSink;
  resolveRequestTrace: (scope: RuntimeFixtureScope) => RequestTraceContext;
  resolveExporterAsync: (scope: RuntimeFixtureScope) => Promise<LazyCsvReportExporter>;
} {
  const createScope = (externals: RuntimeFixtureExternals, overrides?: RuntimeFixtureOverrides): RuntimeFixtureScope =>
    createContainerScope(externals, overrides);

  const resolveLedger = (scope: RuntimeFixtureScope): BillingLedger => {
    if (scope.overrides?.billingLedger !== undefined) {
      return scope.overrides.billingLedger;
    }
    return scope.getOrCreate(
      TOKEN_LEDGER,
      currentScope => {
        const instance = new DefaultBillingLedger(currentScope.externals.apiOrigin, teardownLog);
        currentScope.registerInit(() => instance.warmUp());
        currentScope.registerDisposable(() => instance.close());
        return instance;
      },
      'singleton'
    );
  };

  const resolveGateway = (scope: RuntimeFixtureScope): StripePaymentGateway =>
    scope.getOrCreate(
      TOKEN_GATEWAY,
      currentScope => {
        const instance = new StripePaymentGateway(resolveLedger(currentScope), teardownLog);
        currentScope.registerDisposable(() => instance.shutdown());
        return instance;
      },
      'singleton'
    );

  const resolveOrchestrator = (scope: RuntimeFixtureScope): CheckoutOrchestrator =>
    scope.getOrCreate(
      TOKEN_ORCHESTRATOR,
      currentScope => new CheckoutOrchestrator(resolveGateway(currentScope), resolveLedger(currentScope)),
      'singleton'
    );

  const resolveLegacyPort = (scope: RuntimeFixtureScope): PlainLegacyPort =>
    scope.getOrCreate(
      TOKEN_LEGACY_PORT,
      () => ({
        describe: () => 'plain-legacy-port'
      }),
      'singleton'
    );

  const resolveQualifiedSink = (scope: RuntimeFixtureScope, sinkLines: string[]): QualifiedAuditSink =>
    scope.getOrCreate(
      TOKEN_AUDIT_SINK,
      () => ({
        write: (line: string) => {
          sinkLines.push(line);
        }
      }),
      'singleton'
    );

  const resolveRequestTrace = (scope: RuntimeFixtureScope): RequestTraceContext =>
    scope.getOrCreate(
      TOKEN_REQUEST_TRACE,
      currentScope => {
        const ext = currentScope.externals as unknown as { readonly requestId?: string };
        const instance = new RequestTraceContext(ext.requestId ?? 'anonymous');
        currentScope.registerDisposable(() => instance.cleanup());
        return instance;
      },
      'request'
    );

  const resolveExporterAsync = async (scope: RuntimeFixtureScope): Promise<LazyCsvReportExporter> =>
    scope.getOrCreateAsync(TOKEN_HEAVY_EXPORTER, async () => new LazyCsvReportExporter(), 'singleton');

  return {
    createScope,
    resolveLedger,
    resolveGateway,
    resolveOrchestrator,
    resolveLegacyPort,
    resolveQualifiedSink,
    resolveRequestTrace,
    resolveExporterAsync
  };
}
