/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';

const EXTERNAL_SCHEMES = ['http:', 'https:', 'mailto:', 'tel:', 'data:', 'javascript:', 'vscode:', 'file:'];

export function toPosix(filePath) {
  return filePath.split(path.sep).join('/');
}

export function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function safeDecodeUri(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function countLines(content) {
  if (content.length === 0) {
    return 0;
  }
  const normalized = content.replace(/\r\n/g, '\n');
  return (normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized).split('\n').length;
}

export function isRelativeLink(target) {
  if (!target || target.startsWith('//')) {
    return false;
  }
  const lower = target.toLowerCase();
  return !EXTERNAL_SCHEMES.some(scheme => lower.startsWith(scheme));
}

function unquoteYamlScalar(raw) {
  const value = raw.trim();
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1).trim();
  }
  return value;
}

function findInlineCodeSpanEnd(text, startIndex) {
  let tickCount = 0;
  while (startIndex + tickCount < text.length && text[startIndex + tickCount] === '`') {
    tickCount += 1;
  }
  const closeIndex = text.indexOf('`'.repeat(tickCount), startIndex + tickCount);
  return closeIndex === -1 ? null : { tickCount, closeIndex, nextIndex: closeIndex + tickCount };
}

function stripInlineCodeSpans(line) {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] === '`') {
      const span = findInlineCodeSpanEnd(line, i);
      if (span) {
        out += ' '.repeat(span.nextIndex - i);
        i = span.nextIndex;
        continue;
      }
    }
    out += line[i];
    i += 1;
  }
  return out;
}

function normalizeHeadingText(rawHeading) {
  const trimmed = rawHeading.trim().replace(/\s+#+\s*$/, '');
  let out = '';
  let i = 0;
  while (i < trimmed.length) {
    if (trimmed[i] === '`') {
      const span = findInlineCodeSpanEnd(trimmed, i);
      if (span) {
        out += trimmed.slice(i + span.tickCount, span.closeIndex);
        i = span.nextIndex;
        continue;
      }
    }
    const nextTick = trimmed.indexOf('`', i);
    const end = nextTick === -1 ? trimmed.length : nextTick;
    let segment = trimmed.slice(i, end);
    segment = segment.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');
    segment = segment.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\*([^*]+)\*/g, '$1');
    segment = segment.replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^>]*)?>/g, '');
    out += segment;
    i = end;
  }
  return out.trim();
}

export function computeHeadingSlug(rawHeading, usedSlugs) {
  const base = normalizeHeadingText(rawHeading)
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .replace(/ /g, '-');
  let candidate = base;
  let suffix = 1;
  while (usedSlugs.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  usedSlugs.add(candidate);
  return candidate;
}

export function extractInlineLinks(line, lineNumber) {
  const cleaned = stripInlineCodeSpans(line);
  const links = [];
  let i = 0;
  while (i < cleaned.length) {
    if (cleaned[i] === '\\') {
      i += 2;
      continue;
    }
    if (cleaned[i] !== '[') {
      i += 1;
      continue;
    }
    const labelStart = i + 1;
    let depth = 1;
    let j = labelStart;
    while (j < cleaned.length && depth > 0) {
      if (cleaned[j] === '\\') {
        j += 2;
        continue;
      }
      if (cleaned[j] === '[') {
        depth += 1;
      } else if (cleaned[j] === ']') {
        depth -= 1;
      }
      j += 1;
    }
    if (depth !== 0 || cleaned[j] !== '(') {
      i += 1;
      continue;
    }
    const label = cleaned.slice(labelStart, j - 1);
    let k = j + 1;
    while (k < cleaned.length && cleaned[k] === ' ') {
      k += 1;
    }
    let rawTarget = '';
    if (cleaned[k] === '<') {
      const closeAngle = cleaned.indexOf('>', k + 1);
      const closeParen = closeAngle === -1 ? -1 : cleaned.indexOf(')', closeAngle + 1);
      if (closeParen === -1) {
        i = j + 1;
        continue;
      }
      rawTarget = cleaned.slice(k + 1, closeAngle).trim();
      i = closeParen + 1;
    } else {
      let parenDepth = 1;
      const targetStart = k;
      while (k < cleaned.length && parenDepth > 0) {
        if (cleaned[k] === '\\') {
          k += 2;
          continue;
        }
        if (cleaned[k] === '(') {
          parenDepth += 1;
        } else if (cleaned[k] === ')') {
          parenDepth -= 1;
        }
        k += 1;
      }
      if (parenDepth !== 0) {
        i = j + 1;
        continue;
      }
      rawTarget = cleaned.slice(targetStart, k - 1).trim();
      const titleSplit = rawTarget.match(/^(\S+)(?:\s+["'(].*)?$/);
      if (titleSplit) {
        rawTarget = titleSplit[1];
      }
      i = k;
    }
    links.push({ text: label, target: rawTarget, lineNumber });
  }
  return links;
}

export function parseFrontmatter(lines) {
  if (lines.length === 0 || lines[0].trim() !== '---') {
    return null;
  }
  let endLine = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      endLine = i;
      break;
    }
  }
  if (endLine === -1) {
    return null;
  }
  const fields = new Map();
  const children = [];
  let inChildrenBlock = false;
  for (let i = 1; i < endLine; i += 1) {
    const rawLine = lines[i];
    if (inChildrenBlock) {
      if (/^\s+/.test(rawLine)) {
        const listMatch = rawLine.match(/^\s+-\s+(.+)$/);
        if (listMatch) {
          children.push(unquoteYamlScalar(listMatch[1]));
          continue;
        }
        const mapMatch = rawLine.match(/^\s+[^:#][^:]*:\s+(.+)$/);
        if (mapMatch) {
          children.push(unquoteYamlScalar(mapMatch[1]));
          continue;
        }
        continue;
      }
      if (rawLine.trim().length > 0) {
        inChildrenBlock = false;
      }
    }
    const match = rawLine.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!match) {
      continue;
    }
    const key = match[1];
    const value = unquoteYamlScalar(match[2]);
    fields.set(key, value);
    if (key === 'children' && value.length === 0) {
      inChildrenBlock = true;
    }
  }
  return { fields, children, endLine };
}

export function parseMarkdown(content) {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const frontmatter = parseFrontmatter(lines);
  const bodyStartLine = frontmatter ? frontmatter.endLine + 1 : 0;

  const headings = [];
  const anchors = new Set();
  const usedSlugs = new Set();
  const links = [];
  const codeBlocks = [];
  const bodyLinesBeforeDivider = [];
  let firstDividerLine = -1;
  let activeFence = null;

  for (let i = bodyStartLine; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNumber = i + 1;

    if (activeFence !== null) {
      const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1][0] === activeFence.char && closeMatch[1].length >= activeFence.length) {
        codeBlocks.push({ lang: activeFence.lang, startLine: activeFence.startLine, lines: activeFence.lines });
        activeFence = null;
      } else {
        activeFence.lines.push(line);
      }
      continue;
    }

    const openMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (openMatch && !(openMatch[1][0] === '`' && openMatch[2].includes('`'))) {
      activeFence = {
        char: openMatch[1][0],
        length: openMatch[1].length,
        lang: openMatch[2].trim().split(/\s+/)[0]?.toLowerCase() ?? '',
        startLine: lineNumber + 1,
        lines: []
      };
      continue;
    }

    if (firstDividerLine === -1) {
      if (/^\s*---\s*$/.test(line)) {
        firstDividerLine = i;
      } else {
        bodyLinesBeforeDivider.push({ line, lineNumber });
      }
    }

    const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (headingMatch) {
      const slug = computeHeadingSlug(headingMatch[2], usedSlugs);
      headings.push({
        level: headingMatch[1].length,
        headingLine: `${headingMatch[1]} ${headingMatch[2].trim()}`,
        slug,
        lineNumber
      });
      anchors.add(slug);
    }

    const cleanedForAnchors = stripInlineCodeSpans(line);
    for (const anchorMatch of cleanedForAnchors.matchAll(/<a\s+[^>]*\b(?:id|name)=["']([^"']+)["'][^>]*>/gi)) {
      anchors.add(anchorMatch[1].toLowerCase());
    }
    links.push(...extractInlineLinks(line, lineNumber));
  }

  return {
    lines,
    lineCount: countLines(content),
    frontmatter,
    firstDividerLine,
    bodyLinesBeforeDivider,
    headings,
    anchors,
    links,
    codeBlocks
  };
}

export function stripJsCommentsPreservingLines(source) {
  let out = '';
  let i = 0;
  let state = 'code';
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === 'code') {
      if (ch === "'" || ch === '"' || ch === '`') {
        state = ch;
        out += ch;
        i += 1;
      } else if (ch === '/' && (next === '/' || next === '*')) {
        state = next === '/' ? 'line' : 'block';
        out += '  ';
        i += 2;
      } else {
        out += ch;
        i += 1;
      }
    } else if (state === 'line') {
      state = ch === '\n' ? 'code' : 'line';
      out += ch === '\n' ? '\n' : ' ';
      i += 1;
    } else if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code';
        out += '  ';
        i += 2;
      } else {
        out += ch === '\n' ? '\n' : ' ';
        i += 1;
      }
    } else if (ch === '\\' && i + 1 < source.length) {
      out += ch + next;
      i += 2;
    } else {
      if (ch === state) {
        state = 'code';
      }
      out += ch;
      i += 1;
    }
  }
  return out;
}

export function extractSateenImportsFromCodeBlock(block) {
  const source = stripJsCommentsPreservingLines(block.lines.join('\n'));
  const patterns = [
    /\bfrom\s+['"](@sateen\/[^'"]+)['"]/g,
    /\bimport\s+['"](@sateen\/[^'"]+)['"]/g,
    /\bimport\s*\(\s*['"](@sateen\/[^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"](@sateen\/[^'"]+)['"]\s*\)/g,
    /\bdeclare\s+module\s+['"](@sateen\/[^'"]+)['"]/g
  ];
  const found = [];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const lineOffset = source.slice(0, match.index ?? 0).split('\n').length - 1;
      found.push({ specifier: match[1], lineNumber: block.startLine + lineOffset });
    }
  }
  return found;
}

function parseNamedImportSpecifiers(bracedBody, braceStartLine) {
  const symbols = [];
  let searchOffset = 0;
  for (const rawPart of bracedBody.split(',')) {
    const trimmed = rawPart.trim();
    if (trimmed.length > 0) {
      const withoutType = trimmed.replace(/^type\s+/, '').trim();
      const aliasMatch = withoutType.match(/^(?:['"]([^'"]+)['"]|([A-Za-z_$][A-Za-z0-9_$]*))(?:\s+as\s+.+)?$/);
      if (aliasMatch) {
        const name = aliasMatch[1] ?? aliasMatch[2];
        const relativeIdx = bracedBody.indexOf(rawPart, searchOffset);
        const tokenOffset = relativeIdx === -1 ? 0 : relativeIdx + rawPart.indexOf(trimmed);
        const symbolLineOffset = bracedBody.slice(0, tokenOffset).split('\n').length - 1;
        symbols.push({ name, lineNumber: braceStartLine + symbolLineOffset });
      }
    }
    searchOffset += rawPart.length + 1;
  }
  return symbols;
}

export function extractNamedSateenImportsFromCodeBlock(block) {
  const source = stripJsCommentsPreservingLines(block.lines.join('\n'));
  const pattern =
    /\bimport\s+(?:type\s+)?(?:[A-Za-z_$][A-Za-z0-9_$]*\s*,\s*)?\{([^{}]*)\}\s*from\s+['"](@sateen\/[^'"]+)['"]/g;
  const found = [];
  for (const match of source.matchAll(pattern)) {
    const braceIndex = (match.index ?? 0) + match[0].indexOf('{');
    const braceLineOffset = source.slice(0, braceIndex).split('\n').length - 1;
    const symbols = parseNamedImportSpecifiers(match[1], block.startLine + braceLineOffset);
    if (symbols.length > 0) {
      found.push({
        specifier: match[2],
        symbols
      });
    }
  }
  return found;
}

export function extractH2Section(parsed, targetHeading) {
  const startHeading = parsed.headings.find(h => h.headingLine === targetHeading);
  if (!startHeading) {
    return null;
  }
  const nextHeading = parsed.headings.find(h => h.lineNumber > startHeading.lineNumber && h.level <= 2);
  return parsed.lines
    .slice(startHeading.lineNumber, nextHeading ? nextHeading.lineNumber - 1 : parsed.lines.length)
    .join('\n');
}

export function hasAboveTheFoldNavStrip(parsed) {
  if (parsed.firstDividerLine === -1) {
    return { ok: false, reason: 'missing above-the-fold `---` divider' };
  }
  for (const entry of parsed.bodyLinesBeforeDivider) {
    const trimmed = entry.line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (/^#{2,6}\s/.test(trimmed)) {
      break;
    }
    if (trimmed.startsWith('#') || trimmed.startsWith('|') || trimmed.startsWith('>') || /^[-*+]\s/.test(trimmed)) {
      continue;
    }
    const lineLinks = extractInlineLinks(entry.line, entry.lineNumber);
    if (lineLinks.length >= 2 && (trimmed.startsWith('[') || trimmed.includes('·'))) {
      return { ok: true };
    }
  }
  return {
    ok: false,
    reason: 'missing above-the-fold navigation/anchor strip (line with >=2 links before the first `---` divider)'
  };
}
