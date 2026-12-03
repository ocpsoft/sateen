/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Alternative,
  type AsyncProvider,
  type CdiContract,
  Decorator,
  type Delegate,
  Dependent,
  Disposes,
  defineContract,
  defineQualifier,
  defineStereotype,
  type EventEmitter,
  Inject,
  type InjectionPoint,
  type Instance,
  type InvocationContext,
  inject,
  Lazy,
  MapKey,
  type MethodInterceptor,
  Named,
  Observes,
  Primary,
  Priority,
  Produces,
  Profile,
  type Provider,
  type Qualified,
  Qualifier,
  RequestScoped,
  Singleton,
  UseInterceptor
} from '@sateen/cdi';

export interface TckPaymentChannel {
  readonly code: string;
  charge(amountCents: number): string;
}

export const TckPaymentChannel: CdiContract<TckPaymentChannel> = defineContract<TckPaymentChannel>('TckPaymentChannel');

export interface TckStatusResponder {
  format(detail: string): string;
}

export interface TckFeatureToggle {
  evaluate(): string;
}

export type TckRegionSpec = {
  readonly region: 'eu' | 'us';
  readonly tier?: number;
};

export const TckRegion = defineQualifier<TckRegionSpec>({ tier: 1 });

export const TckDefaultEnv = defineQualifier<{ readonly env?: string }>({ env: 'local' });

export const TckEuTierOneChannel: CdiContract<TckPaymentChannel> = defineContract<TckPaymentChannel>(
  'TckPaymentChannel',
  {
    qualifier: { tier: 1, region: 'eu' }
  }
);

@Singleton()
@MapKey('stripe')
export class TckStripeChannel implements TckPaymentChannel {
  public readonly code = 'stripe';

  public charge(amountCents: number): string {
    return `stripe:${amountCents}`;
  }
}

@Dependent()
@MapKey('wire')
export class TckWireDependentChannel implements TckPaymentChannel {
  public readonly code: string;

  public constructor(ip: InjectionPoint) {
    this.code = `wire@${ip.beanClassName}.${ip.memberName}`;
  }

  public charge(amountCents: number): string {
    return `${this.code}:${amountCents}`;
  }
}

@Lazy()
@Singleton()
@MapKey('crypto')
export class TckLazyCryptoChannel implements TckPaymentChannel {
  public readonly code = 'crypto';

  public charge(amountCents: number): string {
    return `crypto:${amountCents}`;
  }
}

@Singleton()
export class TckChannelProducerModule {
  public readonly disposedCodes: string[] = [];

  @Produces()
  @Singleton()
  @MapKey('ach')
  public createAchChannel(): TckPaymentChannel {
    return {
      code: 'ach',
      charge(amountCents: number): string {
        return `ach:${amountCents}`;
      }
    };
  }

  @Disposes()
  public closeChannel(channel: TckPaymentChannel, toggles: ReadonlyMap<boolean, TckFeatureToggle>): void {
    this.disposedCodes.push(`${channel.code}:${toggles.get(true)?.evaluate() ?? 'none'}`);
  }

  @Produces()
  @MapKey(200)
  public readonly okResponder: TckStatusResponder = {
    format(detail: string): string {
      return `200:${detail}`;
    }
  };

  @Produces()
  @MapKey(-1)
  public get fallbackResponder(): TckStatusResponder {
    return {
      format(detail: string): string {
        return `-1:${detail}`;
      }
    };
  }

  @Produces()
  @MapKey(true)
  public readonly enabledToggle: TckFeatureToggle = {
    evaluate(): string {
      return 'on';
    }
  };

  @Produces()
  @MapKey(false)
  public readonly disabledToggle: TckFeatureToggle = {
    evaluate(): string {
      return 'off';
    }
  };
}

@Decorator()
@Priority(10)
export class TckPrefixChannelDecorator implements TckPaymentChannel {
  public constructor(private readonly delegate: Delegate<TckPaymentChannel>) {}

  public get code(): string {
    return this.delegate.code;
  }

  public charge(amountCents: number): string {
    return `[dec]${this.delegate.charge(amountCents)}`;
  }
}

@Singleton()
export class TckEagerMapCheckout {
  @Inject()
  public readonly responders!: ReadonlyMap<number, TckStatusResponder>;

  public readonly toggles = inject<ReadonlyMap<boolean, Provider<TckFeatureToggle>>>();

  public constructor(
    public readonly channels: ReadonlyMap<string, Provider<TckPaymentChannel>>,
    public readonly asyncChannels: ReadonlyMap<string, () => Promise<TckPaymentChannel>>
  ) {}
}

@Singleton()
export class TckAsyncMapOrchestrator {
  public constructor(
    public readonly syncChannels: ReadonlyMap<string, Provider<TckPaymentChannel>>,
    public readonly lazyChannels: ReadonlyMap<string, AsyncProvider<TckPaymentChannel>>,
    public readonly responders: ReadonlyMap<number, TckStatusResponder>,
    public readonly toggles: ReadonlyMap<boolean, Provider<TckFeatureToggle>>
  ) {}
}

@Singleton()
@MapKey('stripe')
export class TckCollidingStripeChannel implements TckPaymentChannel {
  public readonly code = 'stripe-duplicate';

  public charge(amountCents: number): string {
    return `dup:${amountCents}`;
  }
}

@Singleton()
export class TckEagerLazyMapConsumer {
  public constructor(public readonly channels: ReadonlyMap<string, TckPaymentChannel>) {}
}

@RequestScoped()
@MapKey('req')
export class TckRequestMapChannel implements TckPaymentChannel {
  public readonly code = 'req';

  public charge(amountCents: number): string {
    return `req:${amountCents}`;
  }
}

@Singleton()
export class TckCaptiveMapConsumer {
  public constructor(public readonly channels: ReadonlyMap<string, TckPaymentChannel>) {}
}

@Singleton()
@Qualifier({ tier: 1, region: 'eu' })
export class TckEuTierOneAdapter implements TckPaymentChannel {
  public readonly code = 'eu-1';

  public charge(amountCents: number): string {
    return `eu1:${amountCents}`;
  }
}

@Singleton()
@TckRegion({ region: 'us', tier: 2 })
export class TckUsTierTwoAdapter implements TckPaymentChannel {
  public readonly code = 'us-2';

  public charge(amountCents: number): string {
    return `us2:${amountCents}`;
  }
}

@Singleton()
@TckRegion({ region: 'us' })
export class TckUsDefaultTierAdapter implements TckPaymentChannel {
  public readonly code = 'us-default-1';

  public charge(amountCents: number): string {
    return `us1:${amountCents}`;
  }
}

@Singleton()
@TckDefaultEnv()
export class TckLocalEnvAdapter implements TckPaymentChannel {
  public readonly code = 'env-local';

  public charge(amountCents: number): string {
    return `local:${amountCents}`;
  }
}

export type TckSettlementEvent = {
  readonly orderId: string;
};

@Singleton()
export class TckStructuredQualifierCoordinator {
  public readonly observedEuOrders: string[] = [];

  public constructor(
    public readonly euChannel: Qualified<TckPaymentChannel, { readonly region: 'eu'; readonly tier: 1 }>,
    public readonly usDefaultChannel: Qualified<TckPaymentChannel, { readonly tier: 1; readonly region: 'us' }>,
    public readonly usTierTwo: Qualified<TckPaymentChannel, { readonly region: 'us'; readonly tier: 2 }>,
    public readonly localChannel: Qualified<TckPaymentChannel, { readonly env: 'local' }>,
    public readonly channelLookup: Instance<TckPaymentChannel>,
    public readonly euEventEmitter: EventEmitter<Qualified<TckSettlementEvent, { readonly region: 'eu' }>>
  ) {}

  @Observes()
  public onEuSettlement(
    event: Qualified<TckSettlementEvent, { readonly region: 'eu' }>,
    responders: ReadonlyMap<number, TckStatusResponder>
  ): void {
    this.observedEuOrders.push(`${event.orderId}:${responders.get(200)?.format('settled') ?? 'missing'}`);
  }
}

@Singleton()
@Qualifier({ region: 'eu', tier: 1 })
export class TckDuplicateEuAdapter implements TckPaymentChannel {
  public readonly code = 'eu-dup';

  public charge(amountCents: number): string {
    return `dup:${amountCents}`;
  }
}

export interface TckEnvironmentClock {
  nowIso(): string;
}

export const TckEnvironmentClock: CdiContract<TckEnvironmentClock> =
  defineContract<TckEnvironmentClock>('TckEnvironmentClock');

@Singleton()
@Profile('dev', 'test')
export class TckDevClock implements TckEnvironmentClock {
  public nowIso(): string {
    return '2026-01-01T00:00:00.000Z';
  }
}

@Singleton()
@Profile('prod')
export class TckProdClock implements TckEnvironmentClock {
  public nowIso(): string {
    return '2026-12-31T23:59:59.000Z';
  }
}

@Singleton()
@Profile('!prod')
@Named('nonProdBanner')
export class TckNonProdBanner {
  public readonly label = 'non-production';
}

export const TckMockStereotype = defineStereotype({
  scope: 'singleton',
  alternative: true
});

@Primary()
@Singleton()
export class TckDefaultGateway implements TckPaymentChannel {
  public readonly code = 'default';

  public charge(amountCents: number): string {
    return `default:${amountCents}`;
  }
}

@Alternative()
@Singleton()
export class TckUnlistedAltGateway implements TckPaymentChannel {
  public readonly code = 'unlisted-alt';

  public charge(amountCents: number): string {
    return `unlisted:${amountCents}`;
  }
}

@TckMockStereotype()
export class TckStereotypeAltGateway implements TckPaymentChannel {
  public readonly code = 'stereotype-alt';

  public charge(amountCents: number): string {
    return `stereotype:${amountCents}`;
  }
}

@Singleton()
export class TckOrderTraceSink {
  public readonly steps: string[] = [];
}

@Singleton()
export class TckAlphaInterceptor implements MethodInterceptor<void> {
  public constructor(private readonly sink: TckOrderTraceSink) {}

  public intercept(ctx: InvocationContext<void>): unknown {
    this.sink.steps.push('int:alpha:before');
    const out = ctx.proceed();
    this.sink.steps.push('int:alpha:after');
    return out;
  }
}

@Singleton()
export class TckBetaInterceptor implements MethodInterceptor<void> {
  public constructor(private readonly sink: TckOrderTraceSink) {}

  public intercept(ctx: InvocationContext<void>): unknown {
    this.sink.steps.push('int:beta:before');
    const out = ctx.proceed();
    this.sink.steps.push('int:beta:after');
    return out;
  }
}

@UseInterceptor(TckAlphaInterceptor)
@UseInterceptor(TckBetaInterceptor)
@Singleton()
export class TckInterceptedPaymentRunner implements TckPaymentChannel {
  public readonly code = 'runner';

  public constructor(private readonly sink: TckOrderTraceSink) {}

  public charge(amountCents: number): string {
    this.sink.steps.push(`impl:${amountCents}`);
    return `ok:${amountCents}`;
  }
}
