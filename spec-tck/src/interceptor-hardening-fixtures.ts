/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  bindInterceptor,
  type CdiContract,
  defineContract,
  type InvocationContext,
  type MethodInterceptor,
  Produces,
  Singleton,
  UseInterceptor
} from '@sateen/cdi';

export type TckAuditTagOptions = {
  readonly tag: string;
};

@Singleton()
export class TckHardeningTraceLog {
  public readonly events: string[] = [];
}

@Singleton()
export class TckOuterTraceInterceptor implements MethodInterceptor<TckAuditTagOptions> {
  public constructor(private readonly log: TckHardeningTraceLog) {}

  public intercept(ctx: InvocationContext<TckAuditTagOptions>): unknown {
    this.log.events.push(`outer:${ctx.options.tag}:${ctx.className}.${ctx.methodName}:enter`);
    const result = ctx.proceed();
    if (result instanceof Promise) {
      return result.then(resolved => {
        this.log.events.push(`outer:${ctx.options.tag}:${ctx.className}.${ctx.methodName}:exit`);
        return resolved;
      });
    }
    this.log.events.push(`outer:${ctx.options.tag}:${ctx.className}.${ctx.methodName}:exit`);
    return result;
  }
}

@Singleton()
export class TckInnerTraceInterceptor implements MethodInterceptor<void> {
  public constructor(private readonly log: TckHardeningTraceLog) {}

  public intercept(ctx: InvocationContext<void>): unknown {
    this.log.events.push(`inner:${ctx.className}.${ctx.methodName}(${ctx.args.join(',')})`);
    return ctx.proceed();
  }
}

export const TckBoundAudit = bindInterceptor(TckOuterTraceInterceptor, { tag: 'default-bound' });

export interface TckProducedLedgerPort {
  readonly ledgerId: string;
  recordEntry(sku: string, quantity: number): string;
  fetchBalanceAsync(accountId: string): Promise<number>;
}

export const TckProducedLedgerPort: CdiContract<TckProducedLedgerPort> =
  defineContract<TckProducedLedgerPort>('TckProducedLedgerPort');

@Singleton()
export class TckProducedLedgerModule {
  public readonly closedIds: string[] = [];

  public constructor(private readonly log: TckHardeningTraceLog) {}

  @Produces()
  @Singleton()
  @TckBoundAudit({ tag: 'ledger' })
  @UseInterceptor(TckInnerTraceInterceptor)
  public createLedger(): TckProducedLedgerPort {
    let internalCounter = 100;
    const logRef = this.log;
    return {
      ledgerId: 'main-ledger',
      recordEntry(sku: string, quantity: number): string {
        internalCounter += quantity;
        logRef.events.push(`body:${this.ledgerId}:${sku}:${internalCounter}`);
        return `${this.ledgerId}:${sku}:${internalCounter}`;
      },
      async fetchBalanceAsync(accountId: string): Promise<number> {
        logRef.events.push(`async-body:${accountId}`);
        return internalCounter;
      }
    };
  }
}

/** @singleton */
export class TckJsDocProducedLedgerModule {
  public constructor(private readonly log: TckHardeningTraceLog) {}

  /**
   * @produces
   * @singleton
   * @useInterceptor TckInnerTraceInterceptor
   */
  public createJsDocLedger(): TckProducedLedgerPort {
    const logRef = this.log;
    return {
      ledgerId: 'jsdoc-ledger',
      recordEntry(sku: string, quantity: number): string {
        logRef.events.push(`jsdoc-body:${sku}:${quantity}`);
        return `jsdoc:${sku}:${quantity}`;
      },
      async fetchBalanceAsync(accountId: string): Promise<number> {
        logRef.events.push(`jsdoc-async:${accountId}`);
        return 7;
      }
    };
  }
}

@Singleton()
export class TckInvalidArrowFieldBean {
  @UseInterceptor(TckInnerTraceInterceptor)
  public readonly execute = (value: string): string => value;
}

@Singleton()
export class TckInvalidBoundFieldBean {
  @TckBoundAudit()
  public readonly compute = (): number => 42;
}

@Singleton()
export class TckInvalidStaticMethodBean {
  public readonly label = 'bean';

  @UseInterceptor(TckInnerTraceInterceptor)
  public static runStatic(): string {
    return 'static';
  }
}

@Singleton()
export class TckInvalidPrivateMethodBean {
  @TckBoundAudit()
  private runSecret(): string {
    return 'secret';
  }

  public publicEntry(): string {
    return this.runSecret();
  }
}

@Singleton()
export class TckInvalidPrimitiveProducerInterceptorModule {
  @Produces()
  @UseInterceptor(TckInnerTraceInterceptor)
  public createEndpointUrl(): string {
    return 'https://api.example.test';
  }
}
