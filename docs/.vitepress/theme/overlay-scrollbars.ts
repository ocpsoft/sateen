/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { ClickScrollPlugin, OverlayScrollbars, type PartialOptions } from 'overlayscrollbars';

const SATEEN_THEME = 'os-theme-sateen';

const BODY_SCROLLBAR_OPTIONS: PartialOptions = {
  scrollbars: {
    theme: SATEEN_THEME,
    visibility: 'auto',
    autoHide: 'scroll',
    autoHideDelay: 900,
    clickScroll: true
  }
};

const PANEL_SCROLLBAR_OPTIONS: PartialOptions = {
  overflow: {
    x: 'hidden',
    y: 'scroll'
  },
  scrollbars: {
    theme: SATEEN_THEME,
    visibility: 'auto',
    autoHide: 'leave',
    autoHideDelay: 450,
    clickScroll: true
  }
};

const HORIZONTAL_SCROLLBAR_OPTIONS: PartialOptions = {
  overflow: {
    x: 'scroll',
    y: 'hidden'
  },
  scrollbars: {
    theme: SATEEN_THEME,
    visibility: 'auto',
    autoHide: 'leave',
    autoHideDelay: 550,
    clickScroll: true
  }
};

type ScrollTargetSpec = {
  readonly selector: string;
  readonly options: PartialOptions;
};

const SCROLL_TARGET_SPECS: readonly ScrollTargetSpec[] = [
  { selector: '.VPSidebar', options: PANEL_SCROLLBAR_OPTIONS },
  { selector: '.aside-container', options: PANEL_SCROLLBAR_OPTIONS },
  { selector: '.sateen-table-wrap', options: HORIZONTAL_SCROLLBAR_OPTIONS },
  { selector: '.vp-doc div[class*="language-"] pre', options: HORIZONTAL_SCROLLBAR_OPTIONS }
];

export class SiteOverlayScrollbarsController {
  private readonly managedInstances = new Map<HTMLElement, OverlayScrollbars>();
  private bodyInstance: OverlayScrollbars | undefined;
  private pluginRegistered = false;
  private scheduledFrameId: number | undefined;
  private observer: MutationObserver | undefined;

  public mount(): void {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }

    if (!this.pluginRegistered) {
      OverlayScrollbars.plugin(ClickScrollPlugin);
      this.pluginRegistered = true;
    }

    this.initializeBody();
    this.syncContainers();
    this.observeAppRoot();
  }

  public scheduleSync(): void {
    if (typeof window === 'undefined' || this.scheduledFrameId !== undefined) {
      return;
    }

    this.scheduledFrameId = window.requestAnimationFrame(() => {
      this.scheduledFrameId = undefined;
      this.initializeBody();
      this.syncContainers();
    });
  }

  public destroy(): void {
    if (typeof window !== 'undefined' && this.scheduledFrameId !== undefined) {
      window.cancelAnimationFrame(this.scheduledFrameId);
      this.scheduledFrameId = undefined;
    }

    this.observer?.disconnect();
    this.observer = undefined;

    for (const instance of this.managedInstances.values()) {
      if (OverlayScrollbars.valid(instance)) {
        instance.destroy();
      }
    }
    this.managedInstances.clear();

    if (this.bodyInstance && OverlayScrollbars.valid(this.bodyInstance)) {
      this.bodyInstance.destroy();
      this.bodyInstance = undefined;
    }
  }

  private initializeBody(): void {
    if (this.bodyInstance || !document.body) {
      return;
    }

    document.documentElement.setAttribute('data-overlayscrollbars-initialize', '');
    document.body.setAttribute('data-overlayscrollbars-initialize', '');
    this.bodyInstance = OverlayScrollbars(document.body, BODY_SCROLLBAR_OPTIONS);
  }

  private observeAppRoot(): void {
    if (this.observer) {
      return;
    }

    const appRoot = document.getElementById('app');
    if (!appRoot) {
      return;
    }

    this.observer = new MutationObserver(() => {
      this.scheduleSync();
    });
    this.observer.observe(appRoot, { childList: true, subtree: true });
  }

  private syncContainers(): void {
    for (const [element, instance] of this.managedInstances) {
      if (!element.isConnected) {
        if (OverlayScrollbars.valid(instance)) {
          instance.destroy();
        }
        this.managedInstances.delete(element);
      }
    }

    for (const spec of SCROLL_TARGET_SPECS) {
      const elements = document.querySelectorAll<HTMLElement>(spec.selector);
      for (const element of elements) {
        if (this.managedInstances.has(element) || element.hasAttribute('data-overlayscrollbars')) {
          continue;
        }
        const instance = OverlayScrollbars(element, spec.options);
        this.managedInstances.set(element, instance);
      }
    }
  }
}
