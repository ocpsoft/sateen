/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HEADER = ['/*', ' * Copyright 2026 Lincoln Baxter, III', ' * SPDX-License-Identifier: Apache-2.0', ' */'].join(
  '\n'
);

const EXPECTED_MARKER = 'SPDX-License-Identifier: Apache-2.0';
const LEGACY_COPYRIGHT = 'Copyright 2026 Lincoln Baxter, III (OCPsoft)';
const CANONICAL_COPYRIGHT = 'Copyright 2026 Lincoln Baxter, III';
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'coverage',
  '.turbo',
  '.git',
  '.cdi',
  'site',
  '.local-artifacts-backup'
]);
const INCLUDE_EXTENSIONS = new Set(['.ts', '.tsx', '.mjs']);

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const writeMode = process.argv.includes('--write');

function collectTargetFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'cache' && path.basename(dir) === '.vitepress') {
        continue;
      }
      collectTargetFiles(fullPath, out);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    const ext = path.extname(entry.name);
    if (!INCLUDE_EXTENSIONS.has(ext)) {
      continue;
    }
    if (entry.name.endsWith('.gen.ts') || entry.name.endsWith('.d.ts')) {
      continue;
    }
    out.push(fullPath);
  }
  return out;
}

const LEADING_HEADER_REGEX = /^(?:#![^\r\n]*\r?\n\s*)?\/\*[\s\S]*?\*\//;

function hasValidHeader(content) {
  const match = LEADING_HEADER_REGEX.exec(content);
  if (!match) {
    return false;
  }
  const block = match[0];
  return block.includes(EXPECTED_MARKER) && !block.includes(LEGACY_COPYRIGHT);
}

function normalizeHeader(content) {
  const match = LEADING_HEADER_REGEX.exec(content);
  if (match?.[0].includes(EXPECTED_MARKER) && match[0].includes(LEGACY_COPYRIGHT)) {
    const updatedBlock = match[0].replace(LEGACY_COPYRIGHT, CANONICAL_COPYRIGHT);
    return `${updatedBlock}${content.slice(match[0].length)}`;
  }
  if (content.startsWith('#!')) {
    const newlineIdx = content.indexOf('\n');
    if (newlineIdx === -1) {
      return `${content}\n\n${HEADER}\n`;
    }
    const shebang = content.slice(0, newlineIdx + 1);
    const rest = content.slice(newlineIdx + 1).replace(/^\r?\n/, '');
    return `${shebang}\n${HEADER}\n\n${rest}`;
  }
  const trimmed = content.replace(/^\r?\n/, '');
  return `${HEADER}\n\n${trimmed}`;
}

const files = collectTargetFiles(repoRoot).sort();
const missing = [];
let updated = 0;

for (const file of files) {
  const content = fs.readFileSync(file, 'utf8');
  if (hasValidHeader(content)) {
    continue;
  }
  const rel = path.relative(repoRoot, file);
  if (writeMode) {
    fs.writeFileSync(file, normalizeHeader(content), 'utf8');
    updated += 1;
  } else {
    missing.push(rel);
  }
}

if (writeMode) {
  console.log(`[license] Verified ${files.length} source files; added Apache-2.0 header to ${updated} file(s).`);
  process.exit(0);
}

if (missing.length > 0) {
  console.error(`[license] Missing Apache-2.0 SPDX header in ${missing.length} file(s):`);
  for (const rel of missing) {
    console.error(`  - ${rel}`);
  }
  console.error('Run `pnpm run license:fix` (or `pnpm run check:fix`) to add headers automatically.');
  process.exit(1);
}

console.log(`[license] All ${files.length} source files carry valid Apache-2.0 SPDX headers.`);
