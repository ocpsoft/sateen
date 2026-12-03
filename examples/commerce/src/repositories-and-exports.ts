/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { type AsyncProvider, inject, Lazy, Singleton } from '@sateen/cdi';
import type { CheckoutReceipt, EntityCache, EntityRepository, ReceiptPdfExporter } from './contracts';

/**
 * Open generic singleton cache automatically specialized per requested `EntityType`.
 *
 * @typeParam EntityType - Domain entity type cached in memory.
 */
@Singleton()
export class MemoryEntityCache<EntityType> implements EntityCache<EntityType> {
  private readonly entries = new Map<string, EntityType>();

  public get(key: string): EntityType | undefined {
    return this.entries.get(key);
  }

  public put(key: string, value: EntityType): void {
    this.entries.set(key, value);
  }
}

/**
 * Closed parameterized repository storing {@link CheckoutReceipt} records via constructor-less `inject()`.
 */
@Singleton()
export class ReceiptRepository implements EntityRepository<CheckoutReceipt> {
  private readonly cache: EntityCache<CheckoutReceipt> = inject();

  public save(id: string, entity: CheckoutReceipt): void {
    this.cache.put(id, entity);
  }

  public findById(id: string): CheckoutReceipt | undefined {
    return this.cache.get(id);
  }
}

/**
 * Lazy heavy PDF exporter loaded on demand via dynamic `import()` when `AsyncProvider<ReceiptPdfExporter>` is invoked.
 */
@Lazy()
@Singleton()
export class LazyReceiptPdfExporter implements ReceiptPdfExporter {
  public static loadedInstances = 0;

  public readonly chunkSignature = 'LAZY_PDF_RECEIPT_EXPORTER_CHUNK';
  private readonly receiptRepository = inject<EntityRepository<CheckoutReceipt>>();

  public constructor() {
    LazyReceiptPdfExporter.loadedInstances += 1;
  }

  public exportPdf(orderId: string): string {
    const receipt = this.receiptRepository.findById(orderId);
    if (receipt === undefined) {
      return `${this.chunkSignature}:MISSING[${orderId}]`;
    }
    return `${this.chunkSignature}:PDF[${receipt.orderId}]:total=${receipt.totalCents}`;
  }
}

/**
 * Constructor-less query and export facade combining parameterized `EntityRepository<CheckoutReceipt>`
 * with asynchronous `AsyncProvider<ReceiptPdfExporter>` without `!` definite-assignment assertions.
 */
@Singleton()
export class OrderHistoryFacade {
  private readonly receiptRepository: EntityRepository<CheckoutReceipt> = inject();
  private readonly pdfExporter = inject<AsyncProvider<ReceiptPdfExporter>>();

  /**
   * Looks up a previously settled {@link CheckoutReceipt} by `orderId`.
   */
  public findReceipt(orderId: string): CheckoutReceipt | undefined {
    return this.receiptRepository.findById(orderId);
  }

  /**
   * Lazily loads {@link LazyReceiptPdfExporter} on first call and renders the receipt PDF.
   */
  public async exportReceiptPdf(orderId: string): Promise<string> {
    const exporter = await this.pdfExporter();
    return exporter.exportPdf(orderId);
  }
}
