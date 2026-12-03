/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CdiExternals,
  Inject,
  Lazy,
  type Named,
  PostConstruct,
  PreDestroy,
  Profile,
  Singleton,
  Startup
} from '@sateen/cdi';

export interface SystemClock {
  now(): number;
}

@Singleton()
export class RealClock implements SystemClock {
  public now(): number {
    return Date.now();
  }
}

@Singleton()
export class FakeClock implements SystemClock {
  public fixedTime = 1_700_000_000_000;

  public now(): number {
    return this.fixedTime;
  }
}

export interface InvoiceGateway {
  submit(invoiceId: string): string;
}

@Singleton()
export class StripeInvoiceGateway implements InvoiceGateway {
  public readonly submitted: string[] = [];

  public submit(invoiceId: string): string {
    this.submitted.push(invoiceId);
    return `stripe:${invoiceId}`;
  }
}

@Singleton()
export class DecliningInvoiceGateway implements InvoiceGateway {
  public submit(invoiceId: string): string {
    throw new Error(`declined:${invoiceId}`);
  }
}

export interface Repository<EntityType> {
  save(entity: EntityType): void;
  list(): readonly EntityType[];
}

export interface CustomerRecord {
  readonly id: string;
}

@Singleton()
export class InMemoryRepository<EntityType> implements Repository<EntityType> {
  private readonly items: EntityType[] = [];

  public save(entity: EntityType): void {
    this.items.push(entity);
  }

  public list(): readonly EntityType[] {
    return this.items;
  }
}

export interface BillingExternals extends CdiExternals {
  readonly tenantRegion?: Named<string, 'tenantRegion'>;
}

@Singleton()
export class InvoiceProcessor {
  public readonly events: string[] = [];

  public constructor(
    private readonly clock: SystemClock,
    private readonly gateway: InvoiceGateway,
    private readonly customers: Repository<CustomerRecord>,
    private readonly tenantRegion?: Named<string, 'tenantRegion'>
  ) {}

  @PostConstruct()
  public onStart(): void {
    this.events.push('init');
  }

  @PreDestroy()
  public onStop(): void {
    this.events.push('destroy');
  }

  public process(invoiceId: string, customer: CustomerRecord): string {
    this.customers.save(customer);
    const region = this.tenantRegion ?? 'us';
    return `${region}@${this.clock.now()}:${this.gateway.submit(invoiceId)}`;
  }
}

@Singleton()
@Profile('eu')
export class EuVatCalculator {
  public rate(): number {
    return 0.2;
  }
}

@Singleton()
@Lazy()
export class LazyExportService {
  public async exportCsv(): Promise<string> {
    return 'id,total';
  }
}

export class Greeter {
  public greet(name: string): string {
    return `Hello, ${name}!`;
  }
}

@Singleton()
@Startup()
export class HelloApp {
  @Inject()
  private readonly greeter!: Greeter;

  public lastGreeting = '';

  @PostConstruct()
  public sayHello(): void {
    this.lastGreeting = this.greeter.greet('World');
  }
}
