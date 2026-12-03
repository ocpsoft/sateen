/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  bindInterceptor,
  Decorator,
  type Delegate,
  Dependent,
  defineContract,
  defineScope,
  type EventEmitter,
  type InvocationContext,
  inject,
  type MethodInterceptor,
  Named,
  Observes,
  ObservesAsync,
  PostConstruct,
  PreDestroy,
  Primary,
  Priority,
  RequestScoped,
  SessionScoped,
  Singleton,
  UseInterceptor
} from '@sateen/cdi';

export interface TckBuilderUserRepo {
  findEmail(userId: string): string;
}

export const TckBuilderUserRepo = defineContract<TckBuilderUserRepo>('TckBuilderUserRepo');

export const TckBackupUserRepo = defineContract<TckBuilderUserRepo>('TckBuilderUserRepo', {
  qualifier: 'backup'
});

export const TckRegionUserRepo = defineContract<TckBuilderUserRepo>('TckBuilderUserRepo', {
  qualifier: { region: 'eu', tier: 1 }
});

export interface TckBuilderAuditSink {
  readonly entries: string[];
  record(entry: string): void;
}

export const TckBuilderAuditSink = defineContract<TckBuilderAuditSink>('TckBuilderAuditSink');

export const TckAppEnvironment = defineContract<string>('appEnv', { qualifier: 'appEnv' });

export interface TckPricingRule {
  apply(cents: number): number;
}

export const TckPricingRule = defineContract<TckPricingRule>('TckPricingRule');

export type TckOrderPlacedEvent = {
  readonly orderId: string;
  readonly amountCents: number;
};

export const TckOrderPlacedEvent = defineContract<TckOrderPlacedEvent>('TckOrderPlacedEvent');

export const TckAmbientTenantScoped = defineScope('ambient-tenant', { proxy: true });
export const TckChildPanelScoped = defineScope('panel', { parent: 'session' });

@Singleton()
export class TckInMemoryAuditSink implements TckBuilderAuditSink {
  public readonly entries: string[] = [];
  public initialized = false;
  public destroyed = false;

  @PostConstruct()
  public onInit(): void {
    this.initialized = true;
    this.entries.push('init:audit');
  }

  @PreDestroy()
  public onDestroy(): void {
    this.destroyed = true;
    this.entries.push('destroy:audit');
  }

  public record(entry: string): void {
    this.entries.push(entry);
  }
}

@Singleton()
@Primary()
export class TckSqlUserRepo implements TckBuilderUserRepo {
  public constructor(private readonly audit: TckBuilderAuditSink) {}

  public findEmail(userId: string): string {
    this.audit.record(`sql:${userId}`);
    return `${userId}@sql.example`;
  }
}

@Singleton()
@Named('backup')
export class TckFallbackUserRepo implements TckBuilderUserRepo {
  public findEmail(userId: string): string {
    return `${userId}@backup.example`;
  }
}

@Singleton()
export class TckEuUserRepo implements TckBuilderUserRepo {
  public findEmail(userId: string): string {
    return `${userId}@eu.example`;
  }
}

@Decorator()
@Priority(100)
export class TckLowercaseEmailDecorator implements TckBuilderUserRepo {
  public constructor(private readonly inner: Delegate<TckBuilderUserRepo>) {}

  public findEmail(userId: string): string {
    return this.inner.findEmail(userId.trim()).toLowerCase();
  }
}

@Decorator()
@Priority(200)
export class TckAuditingRepoDecorator implements TckBuilderUserRepo {
  public constructor(
    private readonly inner: Delegate<TckBuilderUserRepo>,
    private readonly audit: TckBuilderAuditSink
  ) {}

  public findEmail(userId: string): string {
    this.audit.record(`decorate:outer:${userId}`);
    return `[verified]${this.inner.findEmail(userId)}`;
  }
}

@Singleton()
@Priority(50)
export class TckTraceInterceptor implements MethodInterceptor<{ readonly label: string }> {
  public constructor(private readonly audit: TckBuilderAuditSink) {}

  public intercept(ctx: InvocationContext<{ readonly label: string }>): unknown {
    const label = ctx.options?.label ?? 'default';
    this.audit.record(`intercept:before:${ctx.className}.${ctx.methodName}:${label}`);
    const out = ctx.proceed();
    this.audit.record(`intercept:after:${ctx.className}.${ctx.methodName}:${label}`);
    return out;
  }
}

export const TckTracedCall = bindInterceptor(TckTraceInterceptor, { label: 'bound-default' });

@Singleton()
@TckTracedCall({ label: 'class-level' })
export class TckPortableCheckoutService {
  private readonly primaryRepo = inject(TckBuilderUserRepo);
  private readonly backupRepo = inject(TckBackupUserRepo, { optional: true });
  private readonly audit = inject(TckBuilderAuditSink);
  private readonly env = inject(TckAppEnvironment, { optional: true });

  @UseInterceptor(TckTraceInterceptor, { label: 'checkout-method' })
  public checkout(userId: string, cents: number): string {
    const email = this.primaryRepo.findEmail(userId);
    const backup = this.backupRepo?.findEmail(userId) ?? 'no-backup';
    const envName = this.env ?? 'default-env';
    this.audit.record(`checkout:${email}:${cents}:${envName}`);
    return `${envName}|${email}|${backup}|${cents}`;
  }
}

@Dependent()
export class TckEphemeralReceiptHandle {
  public closed = false;

  @PreDestroy()
  public close(): void {
    this.closed = true;
  }
}

@RequestScoped()
export class TckRequestTraceContext {
  public correlationId = 'unset';
}

@TckAmbientTenantScoped()
export class TckAmbientTenantContext {
  public tenantId = 'anon';
}

@SessionScoped()
export class TckSessionBasket {
  public items: string[] = [];
}

@TckChildPanelScoped()
export class TckPanelPresenter {
  public constructor(public readonly basket: TckSessionBasket) {}
}

@Singleton()
export class TckAsyncWarmupService {
  public ready = false;

  @PostConstruct()
  public async warmup(): Promise<void> {
    await Promise.resolve();
    this.ready = true;
  }
}

@Singleton()
export class TckOrderEventRecorder {
  public readonly syncSeen: string[] = [];
  public readonly asyncSeen: string[] = [];

  @Observes({ event: TckOrderPlacedEvent })
  public onOrderSync(ev: TckOrderPlacedEvent): void {
    this.syncSeen.push(`${ev.orderId}:${ev.amountCents}`);
  }

  @ObservesAsync({ event: TckOrderPlacedEvent })
  public async onOrderAsync(ev: TckOrderPlacedEvent): Promise<void> {
    await Promise.resolve();
    this.asyncSeen.push(`async:${ev.orderId}:${ev.amountCents}`);
  }
}

@Singleton()
export class TckOrderPublisher {
  public constructor(private readonly emitter: EventEmitter<TckOrderPlacedEvent>) {}

  public publishSync(orderId: string, amountCents: number): void {
    this.emitter.fire({ orderId, amountCents });
  }

  public async publishAsync(orderId: string, amountCents: number): Promise<void> {
    await this.emitter.fireAsync({ orderId, amountCents });
  }
}
