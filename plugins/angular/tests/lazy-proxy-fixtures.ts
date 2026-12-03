/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { Component, inject } from '@angular/core';
import {
  Alternative,
  type AsyncProvider,
  Dependent,
  defineContract,
  Lazy,
  Named,
  Priority,
  Singleton
} from '@sateen/cdi';
import { defineAngularContract, defineAsyncContract, defineLazyContract } from '../src/index';

export interface AsyncPdfExporter {
  renderPdf(docId: string): Promise<string>;
}

export const ASYNC_PDF_CONTRACT = defineContract<AsyncPdfExporter>('AsyncPdfExporter');

export abstract class AbstractAsyncMailer {
  public abstract sendReceipt(recipient: string): Promise<string>;
}

export interface AsyncReportCounter {
  nextId(): Promise<number>;
}

export const lazyInstantiationTracker = {
  pdfCreated: 0,
  fastPdfCreated: 0,
  altPdfCreated: 0,
  mailerCreated: 0,
  dependentCreated: 0,
  eagerEmailerCreated: 0,
  syncHeavyCreated: 0,
  reset(): void {
    this.pdfCreated = 0;
    this.fastPdfCreated = 0;
    this.altPdfCreated = 0;
    this.mailerCreated = 0;
    this.dependentCreated = 0;
    this.eagerEmailerCreated = 0;
    this.syncHeavyCreated = 0;
  }
};

@Lazy()
@Singleton()
export class HeavyAsyncPdfExporter implements AsyncPdfExporter {
  public constructor() {
    lazyInstantiationTracker.pdfCreated += 1;
  }

  public async renderPdf(docId: string): Promise<string> {
    return `pdf:${docId}`;
  }
}

@Lazy()
@Singleton()
@Named('fast')
export class FastAsyncPdfExporter implements AsyncPdfExporter {
  public constructor() {
    lazyInstantiationTracker.fastPdfCreated += 1;
  }

  public async renderPdf(docId: string): Promise<string> {
    return `fast-pdf:${docId}`;
  }
}

@Alternative()
@Priority(500)
@Lazy()
@Singleton()
export class FakeAsyncPdfExporter implements AsyncPdfExporter {
  public constructor() {
    lazyInstantiationTracker.altPdfCreated += 1;
  }

  public async renderPdf(docId: string): Promise<string> {
    return `fake-pdf:${docId}`;
  }
}

@Lazy()
@Singleton()
export class LazySmtpAsyncMailer extends AbstractAsyncMailer {
  public constructor() {
    super();
    lazyInstantiationTracker.mailerCreated += 1;
  }

  public async sendReceipt(recipient: string): Promise<string> {
    return `sent:${recipient}`;
  }
}

@Lazy()
@Dependent()
export class DependentAsyncReportCounter implements AsyncReportCounter {
  private readonly instanceNum: number;

  public constructor() {
    lazyInstantiationTracker.dependentCreated += 1;
    this.instanceNum = lazyInstantiationTracker.dependentCreated;
  }

  public async nextId(): Promise<number> {
    return this.instanceNum;
  }
}

@Singleton()
export class EagerAsyncNotificationClient {
  public constructor() {
    lazyInstantiationTracker.eagerEmailerCreated += 1;
  }

  public async notify(channel: string): Promise<string> {
    return `notified:${channel}`;
  }
}

@Lazy()
@Singleton()
export class SyncHeavySpreadsheetExporter {
  public readonly format = 'xlsx';

  public constructor() {
    lazyInstantiationTracker.syncHeavyCreated += 1;
  }

  public exportSync(rows: number): string {
    return `xlsx:${rows}`;
  }
}

export const LAZY_PDF_INJECTION_TOKEN = defineLazyContract<AsyncPdfExporter>('AsyncPdfExporter');
export const LAZY_FAST_PDF_TOKEN = defineLazyContract<AsyncPdfExporter>('AsyncPdfExporter', { qualifier: 'fast' });
export const LAZY_OPTIONAL_MISSING_TOKEN = defineLazyContract<AsyncPdfExporter>('UnboundLazyContract', {
  optional: true
});
export const ASYNC_SPREADSHEET_TOKEN =
  defineAsyncContract<SyncHeavySpreadsheetExporter>('SyncHeavySpreadsheetExporter');
export const ASYNC_OPTIONAL_MISSING_TOKEN = defineAsyncContract<SyncHeavySpreadsheetExporter>('UnboundAsyncContract', {
  optional: true
});
export const SYNC_OPTIONAL_MISSING_TOKEN = defineAngularContract<AsyncPdfExporter>('UnboundSyncContract', {
  optional: true
});

@Component({
  standalone: true,
  selector: 'sateen-testbed-lazy-host',
  template: `<p class="result">{{ status }}</p>`
})
export class TestBedLazyHostComponent {
  public readonly transparentPdf = inject(ASYNC_PDF_CONTRACT);
  public readonly transparentMailer = inject(AbstractAsyncMailer);
  public readonly missingOptionalSync = inject(SYNC_OPTIONAL_MISSING_TOKEN);
  public readonly missingOptionalLazy = inject(LAZY_OPTIONAL_MISSING_TOKEN);
  public readonly missingOptionalAsync = inject(ASYNC_OPTIONAL_MISSING_TOKEN);
  public readonly ctorLazyPdf: AsyncPdfExporter = inject(LAZY_PDF_INJECTION_TOKEN);
  public readonly ctorFastPdf: AsyncPdfExporter = inject(LAZY_FAST_PDF_TOKEN);
  public readonly loadSpreadsheet: AsyncProvider<SyncHeavySpreadsheetExporter> = inject(ASYNC_SPREADSHEET_TOKEN);
  public status = 'idle';
}
