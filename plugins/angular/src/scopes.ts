/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { defineScope } from '@sateen/cdi';

/**
 * Marks a CDI bean class or `@Produces()` member as contextual to an Angular route branch (`'route'`, child of `'session'`).
 *
 * Pair with generated `provideRouteScope()` (or {@link provideCdiRouteScope}) on `Route.providers`.
 * Contextual instances are created lazily after route guards succeed and disposed automatically when the route branch deactivates.
 */
export const RouteScoped = defineScope('route', { parent: 'session' });

/**
 * Marks a CDI bean class or `@Produces()` member as contextual to an Angular `@Component` instance (`'component'`, child of `'route'`).
 *
 * Pair with generated `provideComponentScope()` (or `provideCdiChildScope('component')`) on `@Component({ providers })`.
 */
export const ComponentScoped = defineScope('component', { parent: 'route' });
