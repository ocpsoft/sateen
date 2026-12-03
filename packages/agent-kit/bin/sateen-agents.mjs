#!/usr/bin/env node

/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { runAgentKitCli } from '../dist/cli.js';

process.exitCode = runAgentKitCli(process.argv.slice(2));
