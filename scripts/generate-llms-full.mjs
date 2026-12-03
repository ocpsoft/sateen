/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const llmsTxtAbs = path.join(repoRoot, 'docs', 'llms.txt');
const siteDirAbs = path.join(repoRoot, 'docs', 'site');
const siteLlmsTxtAbs = path.join(siteDirAbs, 'llms.txt');
const siteLlmsFullAbs = path.join(siteDirAbs, 'llms-full.txt');

function stripFrontmatter(markdown) {
  const normalized = markdown.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return normalized.trim();
  }
  const endMarker = normalized.indexOf('\n---\n', 4);
  if (endMarker === -1) {
    return normalized.trim();
  }
  return normalized.slice(endMarker + '\n---\n'.length).trim();
}

function extractRegisteredGuidePaths(llmsContent) {
  const lines = llmsContent.replace(/\r\n/g, '\n').split('\n');
  const headingIndex = lines.findIndex(line => /^##\s+Registered Documentation Guides\b/.test(line.trim()));
  if (headingIndex === -1) {
    throw new Error('Unable to locate `## Registered Documentation Guides` section in docs/llms.txt');
  }

  const paths = [];
  for (let i = headingIndex + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (/^##\s+/.test(trimmed)) {
      break;
    }
    if (!trimmed.startsWith('- ')) {
      continue;
    }
    const item = trimmed.slice(2).trim();
    const linkMatch = item.match(/^\[[^\]]+\]\(([^)]+\.md)\)/);
    const bareMatch = item.match(/^([^\s]+\.md)\b/);
    const rawPath = linkMatch?.[1] ?? bareMatch?.[1];
    if (rawPath) {
      paths.push(rawPath.replace(/^\.\//, ''));
    }
  }
  return paths;
}

function generateLlmsArtifacts() {
  if (!fs.existsSync(llmsTxtAbs)) {
    throw new Error('docs/llms.txt does not exist');
  }
  const llmsContent = fs.readFileSync(llmsTxtAbs, 'utf8').replace(/\r\n/g, '\n').trim();
  const guidePaths = extractRegisteredGuidePaths(llmsContent);
  if (guidePaths.length === 0) {
    throw new Error('Found 0 registered guide paths in docs/llms.txt');
  }

  const sections = [llmsContent];
  for (const guideRel of guidePaths) {
    const guideAbs = path.resolve(repoRoot, guideRel);
    if (!fs.existsSync(guideAbs)) {
      throw new Error(`Registered guide listed in docs/llms.txt does not exist: ${guideRel}`);
    }
    const body = stripFrontmatter(fs.readFileSync(guideAbs, 'utf8'));
    sections.push(`---\n\n<!-- Source: ${guideRel} -->\n\n${body}`);
  }

  fs.mkdirSync(siteDirAbs, { recursive: true });
  fs.mkdirSync(path.join(siteDirAbs, 'docs'), { recursive: true });
  fs.writeFileSync(siteLlmsTxtAbs, `${llmsContent}\n`, 'utf8');
  fs.writeFileSync(path.join(siteDirAbs, 'docs', 'llms.txt'), `${llmsContent}\n`, 'utf8');
  const fullContent = `${sections.join('\n\n')}\n`;
  fs.writeFileSync(siteLlmsFullAbs, fullContent, 'utf8');

  const sizeKb = (Buffer.byteLength(fullContent, 'utf8') / 1024).toFixed(1);
  console.log(
    `[llms-full] Generated docs/site/llms.txt and docs/site/llms-full.txt (${guidePaths.length} guides, ${sizeKb} KB).`
  );
}

generateLlmsArtifacts();
