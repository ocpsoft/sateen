/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Zero-dependency Web Standards Fetch, Fastify, and Express `TestDeployment` HTTP test adapters for `@sateen/plugin-http`.
 *
 * @module @sateen/plugin-http/testing
 */

export type { HttpTestDeploymentSource, HttpTestFetch } from './testing/ephemeral-server';
export type {
  ExpressTestAppLike,
  ExpressTestServer,
  ExpressTestServerOptions
} from './testing/express-test-server';
export { createExpressTestServer } from './testing/express-test-server';
export type {
  FastifyInjectOptions,
  FastifyListenOptions,
  FastifyTestInstanceLike,
  FastifyTestServer,
  FastifyTestServerOptions
} from './testing/fastify-test-server';
export { createFastifyTestServer } from './testing/fastify-test-server';
export type { FetchTestClient, FetchTestClientOptions } from './testing/fetch-test-client';
export { createFetchTestClient } from './testing/fetch-test-client';
