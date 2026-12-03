/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { stripJsCommentsPreservingLines } from './markdown-parser.mjs';

const IDENT_START = /[A-Za-z_$]/;
const IDENT_CHAR = /[A-Za-z0-9_$]/;

function isWordBoundaryBefore(source, index) {
  if (index <= 0) {
    return true;
  }
  const prev = source[index - 1];
  return !(IDENT_CHAR.test(prev) || prev === '.');
}

function isWordAt(source, index, word) {
  if (!source.startsWith(word, index)) {
    return false;
  }
  if (!isWordBoundaryBefore(source, index)) {
    return false;
  }
  const after = source[index + word.length];
  return !(after && IDENT_CHAR.test(after));
}

function skipWhitespace(source, startIndex) {
  let i = startIndex;
  while (i < source.length && /\s/.test(source[i])) {
    i += 1;
  }
  return i;
}

function readIdentifier(source, startIndex) {
  const i = skipWhitespace(source, startIndex);
  if (i >= source.length || !IDENT_START.test(source[i])) {
    return null;
  }
  let end = i + 1;
  while (end < source.length && IDENT_CHAR.test(source[end])) {
    end += 1;
  }
  return { name: source.slice(i, end), nextIndex: end };
}

function readStringLiteral(source, startIndex) {
  const i = skipWhitespace(source, startIndex);
  const quote = source[i];
  if (quote !== "'" && quote !== '"') {
    return null;
  }
  let j = i + 1;
  while (j < source.length) {
    if (source[j] === '\\') {
      j += 2;
      continue;
    }
    if (source[j] === quote) {
      return { value: source.slice(i + 1, j), nextIndex: j + 1 };
    }
    j += 1;
  }
  return null;
}

function parseExportList(bracedBody, targetSet) {
  for (const rawPart of bracedBody.split(',')) {
    const trimmed = rawPart.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const withoutType = trimmed.replace(/^type\s+/, '').trim();
    const asMatch = withoutType.match(/\bas\s+(?:['"]([^'"]+)['"]|([A-Za-z_$][A-Za-z0-9_$]*))$/);
    if (asMatch) {
      targetSet.add(asMatch[1] ?? asMatch[2]);
      continue;
    }
    const identMatch = withoutType.match(/^(?:['"]([^'"]+)['"]|([A-Za-z_$][A-Za-z0-9_$]*))$/);
    if (identMatch) {
      targetSet.add(identMatch[1] ?? identMatch[2]);
    }
  }
}

function parseDestructuredNames(patternBody, targetSet) {
  for (const rawPart of patternBody.split(',')) {
    const trimmed = rawPart
      .trim()
      .replace(/^\.\.\./, '')
      .trim();
    if (trimmed.length === 0) {
      continue;
    }
    const beforeDefault = trimmed.split('=')[0].trim();
    const colonParts = beforeDefault.split(':');
    const candidate = colonParts[colonParts.length - 1].trim();
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(candidate)) {
      targetSet.add(candidate);
    }
  }
}

function resolveRelativeModuleFile(fromFileAbs, specifier) {
  const dir = path.dirname(fromFileAbs);
  const exact = path.resolve(dir, specifier);
  if (fs.existsSync(exact) && fs.statSync(exact).isFile()) {
    return exact;
  }
  const stripped = specifier.replace(/\.(?:[cm]?js|[cm]?ts|tsx|jsx)$/, '');
  const base = path.resolve(dir, stripped);
  const isDts = fromFileAbs.endsWith('.d.ts');
  const candidates = isDts
    ? [
        `${base}.d.ts`,
        path.join(base, 'index.d.ts'),
        `${base}.ts`,
        `${base}.tsx`,
        path.join(base, 'index.ts'),
        path.join(base, 'index.tsx')
      ]
    : [
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.d.ts`,
        path.join(base, 'index.ts'),
        path.join(base, 'index.tsx'),
        path.join(base, 'index.d.ts'),
        `${base}.js`,
        `${base}.mjs`
      ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function resolvePackageEntryFile(pkgDirAbs, exportTarget) {
  if (typeof exportTarget === 'string') {
    const resolved = path.resolve(pkgDirAbs, exportTarget);
    return fs.existsSync(resolved) ? resolved : null;
  }
  if (!exportTarget || typeof exportTarget !== 'object') {
    return null;
  }
  if (typeof exportTarget.types === 'string') {
    const dtsPath = path.resolve(pkgDirAbs, exportTarget.types);
    if (fs.existsSync(dtsPath) && fs.statSync(dtsPath).isFile()) {
      return dtsPath;
    }
    const distMatch = exportTarget.types.match(/^\.\/dist\/(.+)\.d\.[cm]?ts$/);
    if (distMatch) {
      const stem = distMatch[1];
      for (const candidateRel of [
        `./src/${stem}.ts`,
        `./src/${stem}.tsx`,
        `./src/${stem}/index.ts`,
        `./src/${stem}/index.tsx`
      ]) {
        const candidateAbs = path.resolve(pkgDirAbs, candidateRel);
        if (fs.existsSync(candidateAbs) && fs.statSync(candidateAbs).isFile()) {
          return candidateAbs;
        }
      }
    }
  }
  for (const field of ['import', 'default', 'require']) {
    if (typeof exportTarget[field] !== 'string') {
      continue;
    }
    const runtimePath = path.resolve(pkgDirAbs, exportTarget[field]);
    if (fs.existsSync(runtimePath) && fs.statSync(runtimePath).isFile()) {
      return runtimePath;
    }
    const distMatch = exportTarget[field].match(/^\.\/dist\/(.+)\.[cm]?js$/);
    if (distMatch) {
      const stem = distMatch[1];
      for (const candidateRel of [`./src/${stem}.ts`, `./src/${stem}.tsx`, `./src/${stem}/index.ts`]) {
        const candidateAbs = path.resolve(pkgDirAbs, candidateRel);
        if (fs.existsSync(candidateAbs) && fs.statSync(candidateAbs).isFile()) {
          return candidateAbs;
        }
      }
    }
  }
  return null;
}

export function createExportSymbolResolver(repoRoot, packageByName) {
  const fileExportsCache = new Map();
  const subpathExportsCache = new Map();

  function collectExportsFromFile(fileAbs, visiting = new Set()) {
    const cached = fileExportsCache.get(fileAbs);
    if (cached) {
      return cached;
    }
    if (visiting.has(fileAbs)) {
      return new Set();
    }
    visiting.add(fileAbs);

    const exported = new Set();
    if (fileAbs.endsWith('.json')) {
      try {
        const parsed = JSON.parse(fs.readFileSync(fileAbs, 'utf8'));
        exported.add('default');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const key of Object.keys(parsed)) {
            exported.add(key);
          }
        }
      } catch {
        exported.add('default');
      }
      visiting.delete(fileAbs);
      fileExportsCache.set(fileAbs, exported);
      return exported;
    }

    const source = stripJsCommentsPreservingLines(fs.readFileSync(fileAbs, 'utf8'));
    const starReExports = [];

    let braceDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let i = 0;
    const templateBraceStack = [];

    while (i < source.length) {
      const ch = source[i];
      if (ch === "'" || ch === '"') {
        const quote = ch;
        i += 1;
        while (i < source.length) {
          if (source[i] === '\\') {
            i += 2;
            continue;
          }
          if (source[i] === quote) {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === '`') {
        i += 1;
        while (i < source.length) {
          if (source[i] === '\\') {
            i += 2;
            continue;
          }
          if (source[i] === '$' && source[i + 1] === '{') {
            templateBraceStack.push(braceDepth);
            braceDepth += 1;
            i += 2;
            break;
          }
          if (source[i] === '`') {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === '{') {
        braceDepth += 1;
        i += 1;
        continue;
      }
      if (ch === '}') {
        if (braceDepth > 0) {
          braceDepth -= 1;
        }
        if (templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === braceDepth) {
          templateBraceStack.pop();
          i += 1;
          while (i < source.length) {
            if (source[i] === '\\') {
              i += 2;
              continue;
            }
            if (source[i] === '$' && source[i + 1] === '{') {
              templateBraceStack.push(braceDepth);
              braceDepth += 1;
              i += 2;
              break;
            }
            if (source[i] === '`') {
              i += 1;
              break;
            }
            i += 1;
          }
          continue;
        }
        i += 1;
        continue;
      }
      if (ch === '(') {
        parenDepth += 1;
        i += 1;
        continue;
      }
      if (ch === ')') {
        if (parenDepth > 0) {
          parenDepth -= 1;
        }
        i += 1;
        continue;
      }
      if (ch === '[') {
        bracketDepth += 1;
        i += 1;
        continue;
      }
      if (ch === ']') {
        if (bracketDepth > 0) {
          bracketDepth -= 1;
        }
        i += 1;
        continue;
      }

      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && isWordAt(source, i, 'export')) {
        let cursor = skipWhitespace(source, i + 'export'.length);

        if (isWordAt(source, cursor, 'default')) {
          exported.add('default');
          i = cursor + 'default'.length;
          continue;
        }

        if (isWordAt(source, cursor, 'type')) {
          const afterType = skipWhitespace(source, cursor + 'type'.length);
          if (source[afterType] === '{' || source[afterType] === '*') {
            cursor = afterType;
          } else {
            const typeName = readIdentifier(source, afterType);
            if (typeName) {
              exported.add(typeName.name);
              i = typeName.nextIndex;
              continue;
            }
          }
        }

        if (source[cursor] === '{') {
          const closeBrace = source.indexOf('}', cursor + 1);
          if (closeBrace !== -1) {
            parseExportList(source.slice(cursor + 1, closeBrace), exported);
            i = closeBrace + 1;
            continue;
          }
        }

        if (source[cursor] === '*') {
          let starCursor = skipWhitespace(source, cursor + 1);
          if (isWordAt(source, starCursor, 'as')) {
            const nsIdent = readIdentifier(source, starCursor + 'as'.length);
            if (nsIdent) {
              exported.add(nsIdent.name);
              i = nsIdent.nextIndex;
              continue;
            }
          }
          if (isWordAt(source, starCursor, 'from')) {
            starCursor = skipWhitespace(source, starCursor + 'from'.length);
            const targetLit = readStringLiteral(source, starCursor);
            if (targetLit) {
              starReExports.push(targetLit.value);
              i = targetLit.nextIndex;
              continue;
            }
          }
        }

        if (isWordAt(source, cursor, 'declare')) {
          cursor = skipWhitespace(source, cursor + 'declare'.length);
        }
        if (isWordAt(source, cursor, 'abstract')) {
          cursor = skipWhitespace(source, cursor + 'abstract'.length);
        }
        if (isWordAt(source, cursor, 'async')) {
          cursor = skipWhitespace(source, cursor + 'async'.length);
        }

        if (
          isWordAt(source, cursor, 'class') ||
          isWordAt(source, cursor, 'interface') ||
          isWordAt(source, cursor, 'type') ||
          isWordAt(source, cursor, 'enum') ||
          isWordAt(source, cursor, 'namespace') ||
          isWordAt(source, cursor, 'module') ||
          isWordAt(source, cursor, 'import')
        ) {
          const kwMatch = source.slice(cursor).match(/^(class|interface|type|enum|namespace|module|import)\b/);
          const nextPos = cursor + (kwMatch ? kwMatch[1].length : 0);
          const ident = readIdentifier(source, nextPos);
          if (ident) {
            exported.add(ident.name);
            i = ident.nextIndex;
            continue;
          }
        } else if (isWordAt(source, cursor, 'function')) {
          let fnCursor = skipWhitespace(source, cursor + 'function'.length);
          if (source[fnCursor] === '*') {
            fnCursor += 1;
          }
          const ident = readIdentifier(source, fnCursor);
          if (ident) {
            exported.add(ident.name);
            i = ident.nextIndex;
            continue;
          }
        } else if (
          isWordAt(source, cursor, 'const') ||
          isWordAt(source, cursor, 'let') ||
          isWordAt(source, cursor, 'var')
        ) {
          const kwMatch = source.slice(cursor).match(/^(const|let|var)\b/);
          const afterKw = skipWhitespace(source, cursor + (kwMatch ? kwMatch[1].length : 0));
          if (isWordAt(source, afterKw, 'enum')) {
            const enumIdent = readIdentifier(source, afterKw + 'enum'.length);
            if (enumIdent) {
              exported.add(enumIdent.name);
              i = enumIdent.nextIndex;
              continue;
            }
          }
          if (source[afterKw] === '{' || source[afterKw] === '[') {
            const closeChar = source[afterKw] === '{' ? '}' : ']';
            const closePos = source.indexOf(closeChar, afterKw + 1);
            if (closePos !== -1) {
              parseDestructuredNames(source.slice(afterKw + 1, closePos), exported);
              i = closePos + 1;
              continue;
            }
          }
          const ident = readIdentifier(source, afterKw);
          if (ident) {
            exported.add(ident.name);
            i = ident.nextIndex;
            continue;
          }
        }

        i += 'export'.length;
        continue;
      }

      i += 1;
    }

    for (const specifier of starReExports) {
      let targetExports = null;
      if (specifier.startsWith('.')) {
        const targetFile = resolveRelativeModuleFile(fileAbs, specifier);
        if (targetFile) {
          targetExports = collectExportsFromFile(targetFile, visiting);
        }
      } else if (specifier.startsWith('@sateen/')) {
        const parts = specifier.split('/');
        const pkgName = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : '';
        const subpath = parts.length > 2 ? `./${parts.slice(2).join('/')}` : '.';
        targetExports = getExportedSymbols(pkgName, subpath, visiting);
      }
      if (targetExports) {
        for (const sym of targetExports) {
          if (sym !== 'default') {
            exported.add(sym);
          }
        }
      }
    }

    visiting.delete(fileAbs);
    fileExportsCache.set(fileAbs, exported);
    return exported;
  }

  function getExportedSymbols(pkgName, subpath, visiting = new Set()) {
    const cacheKey = `${pkgName}\0${subpath}`;
    if (subpathExportsCache.has(cacheKey)) {
      return subpathExportsCache.get(cacheKey);
    }
    const pkg = packageByName.get(pkgName);
    if (!pkg) {
      return null;
    }
    const exportTarget = pkg.exportsObj[subpath];
    if (exportTarget === undefined) {
      return null;
    }
    const pkgDirAbs = path.join(repoRoot, pkg.dirRel);
    const entryFileAbs = resolvePackageEntryFile(pkgDirAbs, exportTarget);
    if (!entryFileAbs) {
      return null;
    }
    const symbols = collectExportsFromFile(entryFileAbs, visiting);
    subpathExportsCache.set(cacheKey, symbols);
    return symbols;
  }

  return { getExportedSymbols };
}
