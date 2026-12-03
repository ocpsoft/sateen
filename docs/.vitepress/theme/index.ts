/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import 'overlayscrollbars/overlayscrollbars.css';
import DefaultTheme from 'vitepress/theme';
import ContributorsGrid from './ContributorsGrid.vue';
import './custom.css';
import SateenLayout from './SateenLayout.vue';

export default {
  extends: DefaultTheme,
  Layout: SateenLayout,
  enhanceApp({ app }: { app: { component: (name: string, component: unknown) => void } }) {
    app.component('ContributorsGrid', ContributorsGrid);
  }
};
