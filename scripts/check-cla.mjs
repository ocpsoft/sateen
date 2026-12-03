/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIGNATURES_BRANCH = 'cla-signatures';
const SIGNATURES_PATH = 'signatures/cla.json';
const STATUS_CONTEXT = 'cla/signature';
const COMMENT_MARKER = '<!-- sateen-cla-prompt -->';
const SIGNING_PHRASE = 'I have read the CLA Document and I hereby sign the CLA';
const SIGNING_PHRASE_NORMALIZED = SIGNING_PHRASE.toLowerCase();

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function computeClaSha256() {
  const claContent = fs.readFileSync(path.join(repoRoot, 'CLA.md'), 'utf8');
  return crypto.createHash('sha256').update(claContent, 'utf8').digest('hex');
}

function parseAllowlist(rawValue) {
  return new Set(
    (rawValue ?? '')
      .split(',')
      .map(entry => entry.trim().toLowerCase())
      .filter(entry => entry.length > 0)
  );
}

function matchesSigningPhrase(commentBody) {
  const normalized = commentBody.trim().replace(/\.+$/, '').replace(/\s+/g, ' ').toLowerCase();
  return normalized === SIGNING_PHRASE_NORMALIZED;
}

function buildApiHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'User-Agent': 'sateen-cla-check',
    'X-GitHub-Api-Version': '2022-11-28'
  };
}

async function githubRequest(token, method, apiPath, body) {
  const response = await fetch(`https://api.github.com${apiPath}`, {
    method,
    headers: buildApiHeaders(token),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  const parsed = text.length > 0 ? JSON.parse(text) : null;
  if (!response.ok) {
    const detail = parsed?.message ?? response.statusText;
    const error = new Error(`GitHub API ${method} ${apiPath} failed (${response.status}): ${detail}`);
    error.status = response.status;
    throw error;
  }
  return parsed;
}

async function loadSignatures(token, repository) {
  try {
    const file = await githubRequest(
      token,
      'GET',
      `/repos/${repository}/contents/${SIGNATURES_PATH}?ref=${SIGNATURES_BRANCH}`
    );
    const decoded = Buffer.from(file.content, 'base64').toString('utf8');
    const data = JSON.parse(decoded);
    const signatures = Array.isArray(data.signatures) ? data.signatures : [];
    return { exists: true, sha: file.sha, signatures };
  } catch (error) {
    if (error && error.status === 404) {
      return { exists: false, sha: null, signatures: [] };
    }
    throw error;
  }
}

async function saveSignatures(token, repository, state, newRecord) {
  const nextPayload = `${JSON.stringify({ signatures: [...state.signatures, newRecord] }, null, 2)}\n`;
  const commitMessage = `chore(cla): record CLA signature for @${newRecord.login}`;

  if (state.exists && state.sha) {
    await githubRequest(token, 'PUT', `/repos/${repository}/contents/${SIGNATURES_PATH}`, {
      message: commitMessage,
      content: Buffer.from(nextPayload, 'utf8').toString('base64'),
      sha: state.sha,
      branch: SIGNATURES_BRANCH
    });
    return;
  }

  // Create an orphan cla-signatures branch containing only signatures/cla.json.
  const blob = await githubRequest(token, 'POST', `/repos/${repository}/git/blobs`, {
    content: nextPayload,
    encoding: 'utf-8'
  });
  const tree = await githubRequest(token, 'POST', `/repos/${repository}/git/trees`, {
    tree: [{ path: SIGNATURES_PATH, mode: '100644', type: 'blob', sha: blob.sha }]
  });
  const commit = await githubRequest(token, 'POST', `/repos/${repository}/git/commits`, {
    message: commitMessage,
    tree: tree.sha,
    parents: []
  });
  await githubRequest(token, 'POST', `/repos/${repository}/git/refs`, {
    ref: `refs/heads/${SIGNATURES_BRANCH}`,
    sha: commit.sha
  });
}

async function setCommitStatus(token, repository, sha, state, description) {
  await githubRequest(token, 'POST', `/repos/${repository}/statuses/${sha}`, {
    state,
    context: STATUS_CONTEXT,
    description,
    target_url: `https://github.com/${repository}/blob/main/CLA.md`
  });
}

async function postOrSkipPromptComment(token, repository, prNumber, authorLogin) {
  const comments = await githubRequest(token, 'GET', `/repos/${repository}/issues/${prNumber}/comments?per_page=100`);
  const alreadyPrompted = Array.isArray(comments) && comments.some(item => item.body?.includes(COMMENT_MARKER));
  if (alreadyPrompted) {
    return;
  }
  const body = [
    COMMENT_MARKER,
    `Thank you for your pull request, @${authorLogin}!`,
    '',
    `Before we can merge this PR, please read the [Sateen Contributor License Agreement](https://github.com/${repository}/blob/main/CLA.md) and reply with a comment containing:`,
    '',
    '```text',
    SIGNING_PHRASE,
    '```',
    '',
    'You only need to sign once—all future pull requests will pass automatically.'
  ].join('\n');
  await githubRequest(token, 'POST', `/repos/${repository}/issues/${prNumber}/comments`, { body });
}

function isUserSigned(signatures, login, userId) {
  const normalizedLogin = login.toLowerCase();
  return signatures.some(entry => entry.id === userId || entry.login?.toLowerCase() === normalizedLogin);
}

async function runSelfTest() {
  const sha = computeClaSha256();
  if (sha.length !== 64) {
    throw new Error('Expected 64-character SHA-256 digest for CLA.md.');
  }
  const allowlist = parseAllowlist('lincolnthree, dependabot[bot], renovate[bot]');
  if (!(allowlist.has('lincolnthree') && allowlist.has('dependabot[bot]'))) {
    throw new Error('Allowlist parsing failed.');
  }
  if (!matchesSigningPhrase(`  ${SIGNING_PHRASE}.  `)) {
    throw new Error('Expected canonical signing phrase with whitespace/period to match.');
  }
  if (matchesSigningPhrase('I think I signed it')) {
    throw new Error('Expected unrelated phrase to be rejected.');
  }
  console.log(`[cla] Self-test passed (CLA.md sha256=${sha.slice(0, 12)}...).`);
}

async function main() {
  if (process.argv.includes('--self-test')) {
    await runSelfTest();
    return;
  }

  const token = process.env.GITHUB_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;
  const eventName = process.env.GITHUB_EVENT_NAME;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!(token && repository && eventName && eventPath)) {
    throw new Error('Missing required GitHub Actions environment variables.');
  }

  const allowlist = parseAllowlist(process.env.CLA_ALLOWLIST);
  const payload = JSON.parse(fs.readFileSync(eventPath, 'utf8'));

  let prNumber;
  let prAuthorLogin;
  let prAuthorId;
  let headSha;

  if (eventName === 'pull_request_target') {
    prNumber = payload.pull_request.number;
    prAuthorLogin = payload.pull_request.user.login;
    prAuthorId = payload.pull_request.user.id;
    headSha = payload.pull_request.head.sha;
  } else if (eventName === 'issue_comment') {
    if (!payload.issue?.pull_request) {
      console.log('[cla] Comment is not on a pull request; skipping.');
      return;
    }
    const commenterLogin = payload.comment.user.login;
    const commenterId = payload.comment.user.id;
    if (!matchesSigningPhrase(payload.comment.body ?? '')) {
      console.log('[cla] Comment does not contain CLA signing phrase; skipping.');
      return;
    }
    prNumber = payload.issue.number;
    const pr = await githubRequest(token, 'GET', `/repos/${repository}/pulls/${prNumber}`);
    prAuthorLogin = pr.user.login;
    prAuthorId = pr.user.id;
    headSha = pr.head.sha;

    if (commenterId !== prAuthorId && commenterLogin.toLowerCase() !== prAuthorLogin.toLowerCase()) {
      console.log(`[cla] Ignoring CLA comment from @${commenterLogin} on PR authored by @${prAuthorLogin}.`);
      return;
    }

    const state = await loadSignatures(token, repository);
    if (!isUserSigned(state.signatures, commenterLogin, commenterId)) {
      const record = {
        login: commenterLogin,
        id: commenterId,
        prNumber,
        signedAt: new Date().toISOString(),
        claSha256: computeClaSha256()
      };
      await saveSignatures(token, repository, state, record);
      await githubRequest(token, 'POST', `/repos/${repository}/issues/${prNumber}/comments`, {
        body: `Thank you, @${commenterLogin}! Your CLA signature has been recorded.`
      });
    }
    await setCommitStatus(token, repository, headSha, 'success', `CLA signed by @${prAuthorLogin}`);
    console.log(`[cla] CLA signed and status updated for @${prAuthorLogin} on PR #${prNumber}.`);
    return;
  } else {
    console.log(`[cla] Unsupported event "${eventName}"; skipping.`);
    return;
  }

  if (allowlist.has(prAuthorLogin.toLowerCase())) {
    await setCommitStatus(token, repository, headSha, 'success', `CLA exempt (allowlisted: @${prAuthorLogin})`);
    console.log(`[cla] @${prAuthorLogin} is allowlisted; passing.`);
    return;
  }

  const state = await loadSignatures(token, repository);
  if (isUserSigned(state.signatures, prAuthorLogin, prAuthorId)) {
    await setCommitStatus(token, repository, headSha, 'success', `CLA signed by @${prAuthorLogin}`);
    console.log(`[cla] @${prAuthorLogin} has already signed the CLA; passing.`);
    return;
  }

  await postOrSkipPromptComment(token, repository, prNumber, prAuthorLogin);
  await setCommitStatus(token, repository, headSha, 'failure', `Waiting for @${prAuthorLogin} to sign CLA.md`);
  console.error(`[cla] @${prAuthorLogin} has not signed CLA.md yet.`);
  process.exit(1);
}

main().catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[cla] ${message}`);
  process.exit(1);
});
