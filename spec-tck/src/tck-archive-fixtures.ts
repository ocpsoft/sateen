/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Alternative,
  type CdiExternals,
  Decorator,
  type Delegate,
  defineContract,
  defineScope,
  type EventEmitter,
  type InvocationContext,
  Lazy,
  type MethodInterceptor,
  Named,
  Observes,
  ObservesAsync,
  PostConstruct,
  PreDestroy,
  Primary,
  Priority,
  type Provider,
  Scoped,
  Singleton,
  UseInterceptor
} from '@sateen/cdi';

export interface TckPluginPort {
  runPlugin(): string;
}

export interface TckArchiveExternals extends CdiExternals {
  readonly endpoint: Named<string, 'endpoint'>;
  readonly unusedFlag: Named<boolean, 'unusedFlag'>;
}

@Singleton()
@Priority(20)
export class HighPlugin implements TckPluginPort {
  public runPlugin(): string {
    return 'high';
  }
}

@Singleton()
@Primary()
@Priority(5)
export class DefaultLowPlugin implements TckPluginPort {
  public runPlugin(): string {
    return 'low';
  }
}

@Decorator()
@Priority(10)
export class WrappingPluginDecorator implements TckPluginPort {
  public constructor(private readonly delegate: Delegate<TckPluginPort>) {}
  public runPlugin(): string {
    return `wrap(${this.delegate.runPlugin()})`;
  }
}

@Singleton()
export class JsonOptInterceptor implements MethodInterceptor<{ retries: number }> {
  public seenRetries = 0;
  public intercept(ctx: InvocationContext<{ retries: number }>): unknown {
    this.seenRetries = ctx.options.retries;
    return ctx.proceed();
  }
}

export type TckPingEvent = { readonly seq: number };

@Singleton()
export class TckPingConsumer {
  public readonly pings: number[] = [];

  public constructor(
    public readonly lazyEndpoint: Provider<Named<string, 'endpoint'>>,
    public readonly allPlugins: readonly TckPluginPort[],
    public readonly optionalDep?: { readonly absent: true }
  ) {}

  @Observes()
  public onPing(ev: TckPingEvent): void {
    this.pings.push(ev.seq);
  }

  @ObservesAsync()
  public async onPingAsync(ev: TckPingEvent): Promise<void> {
    await Promise.resolve();
    this.pings.push(ev.seq);
  }

  @UseInterceptor(JsonOptInterceptor, { retries: 4 })
  public check(): string {
    return `${this.lazyEndpoint()}|${this.allPlugins.map(p => p.runPlugin()).join(',')}|${String(this.optionalDep)}`;
  }
}

export interface ArchivePort {
  runPort(): string;
}

export interface SecondaryPort {
  ping(): string;
}

@Singleton()
@Named('alpha')
export class AlphaPortBean implements ArchivePort {
  public runPort(): string {
    return 'alpha';
  }
}

@Singleton()
@Named('beta')
export class BetaPortBean implements ArchivePort {
  public runPort(): string {
    return 'beta';
  }
}

@Decorator()
@Priority(5)
export class ArchivePortDecorator implements ArchivePort {
  public constructor(private readonly inner: Delegate<ArchivePort>) {}
  public runPort(): string {
    return `dec:${this.inner.runPort()}`;
  }
}

@Singleton()
export class AmbiguousPortOne implements SecondaryPort {
  public ping(): string {
    return '1';
  }
}

@Singleton()
export class AmbiguousPortTwo implements SecondaryPort {
  public ping(): string {
    return '2';
  }
}

@Singleton()
@Primary()
export class PrimarySecondaryPort implements SecondaryPort {
  public ping(): string {
    return 'primary';
  }
}

@Alternative()
@Priority(100)
export class TiedAltOne implements SecondaryPort {
  public ping(): string {
    return 'alt1';
  }
}

@Alternative()
@Priority(100)
export class TiedAltTwo implements SecondaryPort {
  public ping(): string {
    return 'alt2';
  }
}

const ArchiveReqScope = defineScope('archive-req');

@ArchiveReqScope()
export class ScopedArchiveBean {
  public readonly lifecycle: string[] = [];

  @PostConstruct()
  public init(): void {
    this.lifecycle.push('init');
  }

  @PreDestroy()
  public destroy(): void {
    this.lifecycle.push('destroy');
  }
}

@Singleton()
export class StandaloneLookupBean {
  public readonly value = 'standalone';
}

export type ArchiveNotice = {
  readonly code: string;
};

@Singleton()
@Priority(10)
@Named('ranked')
export class HighPriorityPortBean implements ArchivePort {
  public runPort(): string {
    return 'high';
  }
}

@Singleton()
@Priority(1)
@Named('ranked')
@Primary()
export class PrimaryRankedPortBean implements ArchivePort {
  public runPort(): string {
    return 'primary-ranked';
  }
}

@Alternative()
@Priority(50)
@Named('alt-only')
export class SingleAltQualifiedPortBean implements ArchivePort {
  public runPort(): string {
    return 'single-alt';
  }
}

/** @singleton */
export class JsdocArchiveInterceptor implements MethodInterceptor<undefined> {
  public intercept(ctx: InvocationContext<undefined>): unknown {
    return `jsdoc:${String(ctx.proceed())}`;
  }
}

/** @singleton */
export class JsdocInterceptedArchiveBean {
  /** @useInterceptor JsdocArchiveInterceptor */
  public check(): string {
    return 'raw';
  }
}

@Singleton()
export class ArchiveNoticeObserverBean {
  public readonly received: string[] = [];

  @Observes()
  public onNotice(notice: ArchiveNotice): void {
    this.received.push(notice.code);
  }
}

@Singleton()
export class ArchiveEventAndProviderBean {
  public constructor(
    private readonly emitter: EventEmitter<ArchiveNotice>,
    private readonly lazyStandalone: Provider<StandaloneLookupBean>
  ) {}

  public trigger(code: string): string {
    this.emitter.fire({ code });
    return this.lazyStandalone().value;
  }
}

export interface InvoiceGateway {
  issue(orderId: string, cents: number): string;
}
export const InvoiceGateway = defineContract<InvoiceGateway>('InvoiceGateway');
export const SandboxInvoiceGateway = defineContract<InvoiceGateway>('InvoiceGateway', { qualifier: 'sandbox' });

export interface AsyncExportEngine {
  renderCsv(rows: readonly string[]): Promise<string>;
}
export const AsyncExportEngine = defineContract<AsyncExportEngine>('AsyncExportEngine');

@Singleton()
export class ProductionInvoiceGateway implements InvoiceGateway {
  public issue(orderId: string, cents: number): string {
    return `prod:${orderId}:${cents}`;
  }
}

@Singleton()
@Named('sandbox')
export class SandboxGatewayBean implements InvoiceGateway {
  public issue(orderId: string, cents: number): string {
    return `sandbox:${orderId}:${cents}`;
  }
}

@Decorator()
export class AuditedInvoiceDecorator implements InvoiceGateway {
  public constructor(private readonly inner: Delegate<InvoiceGateway>) {}

  public issue(orderId: string, cents: number): string {
    return `audit(${this.inner.issue(orderId, cents)})`;
  }
}

@Lazy()
@Singleton()
export class LazyCsvExportEngine implements AsyncExportEngine {
  public async renderCsv(rows: readonly string[]): Promise<string> {
    return rows.join(',');
  }
}

@Scoped('checkout-session')
export class SessionCartTracker implements InvoiceGateway {
  public readonly issued: string[] = [];

  public issue(orderId: string, cents: number): string {
    const entry = `session:${orderId}:${cents}`;
    this.issued.push(entry);
    return entry;
  }
}

@Lazy()
@Scoped('checkout-session')
@Named('lazy-session')
export class LazySessionCartExporter implements AsyncExportEngine {
  public async renderCsv(rows: readonly string[]): Promise<string> {
    return `session-csv:${rows.join('|')}`;
  }
}

@Singleton()
export class CheckoutCoordinator {
  public constructor(private readonly gateway: InvoiceGateway) {}

  public completeOrder(orderId: string, cents: number): string {
    return this.gateway.issue(orderId, cents);
  }
}

export abstract class BaseOrderValidator {
  public abstract isValid(cents: number): boolean;
}

@Singleton()
export class DefaultOrderValidator extends BaseOrderValidator {
  public isValid(cents: number): boolean {
    return cents > 0;
  }
}

export abstract class BaseLazyReport {
  public abstract title(): string;
}

@Lazy()
@Singleton()
export class LazyReportBean extends BaseLazyReport {
  public title(): string {
    return 'lazy-report';
  }
}
