/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import DefaultTheme from 'vitepress/theme';
import ContributorsGrid from './ContributorsGrid.vue';
import './custom.css';

export default {
  extends: DefaultTheme,
  enhanceApp({ app }: { app: { component: (name: string, component: unknown) => void } }) {
    app.component('ContributorsGrid', ContributorsGrid);
  }
};
