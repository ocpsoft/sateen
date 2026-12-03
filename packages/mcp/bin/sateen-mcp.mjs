#!/usr/bin/env node

/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { runMcpCli } from '../dist/cli.js';

process.exitCode = await runMcpCli(process.argv.slice(2));
