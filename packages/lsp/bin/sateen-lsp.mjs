#!/usr/bin/env node

/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLspCli } from '../dist/cli.js';

process.exit(await runLspCli(process.argv.slice(2)));
