/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLISHABLE_PACKAGES = [
  'packages/cdi',
  'packages/test-harness',
  'packages/lsp',
  'packages/mcp',
  'packages/agent-kit',
  'plugins/angular',
  'plugins/http',
  'plugins/otel',
  'plugins/react',
  'plugins/resilience',
  'plugins/worker'
];

const LEGAL_FILES = ['LICENSE', 'NOTICE'];

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checkOnly = process.argv.includes('--check');

const drifted = [];
let synced = 0;

for (const fileName of LEGAL_FILES) {
  const rootContent = fs.readFileSync(path.join(repoRoot, fileName), 'utf8');
  for (const pkgDir of PUBLISHABLE_PACKAGES) {
    const targetPath = path.join(repoRoot, pkgDir, fileName);
    const current = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, 'utf8') : undefined;
    if (current === rootContent) {
      continue;
    }
    if (checkOnly) {
      drifted.push(path.relative(repoRoot, targetPath));
    } else {
      fs.writeFileSync(targetPath, rootContent, 'utf8');
      synced += 1;
    }
  }
}

if (checkOnly) {
  if (drifted.length > 0) {
    console.error(`[license-sync] Out-of-date LICENSE/NOTICE in ${drifted.length} package path(s):`);
    for (const rel of drifted) {
      console.error(`  - ${rel}`);
    }
    console.error('Run `pnpm run license:sync` (or `pnpm run check:fix`) to synchronize.');
    process.exit(1);
  }
  console.log(
    `[license-sync] All ${PUBLISHABLE_PACKAGES.length} publishable packages have synchronized LICENSE and NOTICE files.`
  );
  process.exit(0);
}

console.log(
  `[license-sync] Synchronized ${synced} LICENSE/NOTICE file(s) across ${PUBLISHABLE_PACKAGES.length} publishable packages.`
);
