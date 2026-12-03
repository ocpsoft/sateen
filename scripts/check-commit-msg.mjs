/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';

const ALLOWED_TYPES = ['feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert'];
const MAX_HEADER_LENGTH = 100;
const SCOPE_PATTERN = '[a-z0-9][a-z0-9-]*(?:,[a-z0-9][a-z0-9-]*)*';
const CONVENTIONAL_HEADER_REGEX = new RegExp(`^(${ALLOWED_TYPES.join('|')})(?:\\((${SCOPE_PATTERN})\\))?(!)?: (.+)$`);
const IGNORED_HEADER_REGEX = /^(?:Merge |Revert "|(?:fixup|squash|amend)! )/;

function readRawMessage(argv) {
  const flag = argv[0];
  if (flag === '--message') {
    if (argv[1] === undefined) {
      throw new Error('Missing value for --message.');
    }
    return argv[1];
  }
  if (flag === '--env') {
    const envName = argv[1];
    if (!envName) {
      throw new Error('Missing environment variable name for --env.');
    }
    const envValue = process.env[envName];
    if (envValue === undefined) {
      throw new Error(`Environment variable "${envName}" is not set.`);
    }
    return envValue;
  }
  if (!flag) {
    throw new Error('Usage: node scripts/check-commit-msg.mjs <file> | --message <text> | --env <VAR>');
  }
  return fs.readFileSync(flag, 'utf8');
}

function extractHeader(rawMessage) {
  for (const line of rawMessage.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }
    return trimmed;
  }
  return '';
}

function validateHeader(header) {
  if (header.length === 0) {
    return 'Commit message header cannot be empty.';
  }
  if (IGNORED_HEADER_REGEX.test(header)) {
    return null;
  }
  if (header.length > MAX_HEADER_LENGTH) {
    return `Commit header exceeds ${MAX_HEADER_LENGTH} characters (${header.length}).`;
  }
  const match = CONVENTIONAL_HEADER_REGEX.exec(header);
  if (!match) {
    return `Header does not match Conventional Commits (<type>(<scope>)?: <description>). Allowed types: ${ALLOWED_TYPES.join(', ')}.`;
  }
  const description = match[4];
  if (description.trim().length === 0) {
    return 'Commit description cannot be blank.';
  }
  if (description.endsWith('.')) {
    return 'Commit description should not end with a trailing period.';
  }
  return null;
}

try {
  const rawMessage = readRawMessage(process.argv.slice(2));
  const header = extractHeader(rawMessage);
  const error = validateHeader(header);
  if (error !== null) {
    console.error(`[commit-msg] Invalid commit/PR header: "${header}"`);
    console.error(`[commit-msg] ${error}`);
    console.error(
      '[commit-msg] Examples: "feat(cdi): support open generic producers", "fix(angular): dispose route scope", "docs: add quickstart"'
    );
    process.exit(1);
  }
  console.log(`[commit-msg] Valid Conventional Commit header: "${header}"`);
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[commit-msg] ${message}`);
  process.exit(1);
}
