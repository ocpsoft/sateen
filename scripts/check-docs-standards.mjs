/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAgentAssetFile, runAgentStandardsChecks } from './docs-check/agent-standards-checker.mjs';
import { createExportSymbolResolver } from './docs-check/export-symbol-resolver.mjs';
import {
  escapeRegExp,
  extractH2Section,
  extractNamedSateenImportsFromCodeBlock,
  extractSateenImportsFromCodeBlock,
  hasAboveTheFoldNavStrip,
  isRelativeLink,
  parseMarkdown,
  safeDecodeUri,
  toPosix
} from './docs-check/markdown-parser.mjs';

const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.turbo', '.git', '.cdi', '.local-artifacts-backup']);
const PACKAGE_ROOTS = ['packages', 'plugins'];
const README_MAX_LINES = 180;
const REQUIRED_README_HEADINGS = ['## Install', '## Quickstart', '## Exported Subpaths'];
const CODE_BLOCK_LANGUAGES = new Set(['ts', 'typescript', 'tsx', 'js', 'javascript', 'mjs', 'mts', 'cjs', 'cts']);
const DIAGNOSTICS_SOURCE_REL = 'packages/cdi/src/codegen/ts-plugin/ide-diagnostics-session.ts';
const VITEPRESS_CONFIG_REL = 'docs/.vitepress/config.mts';
const LLMS_TXT_REL = 'docs/llms.txt';
const DOCS_HUB_REL = 'docs/README.md';
const PLUGINS_HUB_REL = 'docs/plugins.md';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function collectMarkdownFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    const relPath = toPosix(path.relative(repoRoot, fullPath));
    if (
      relPath === 'docs/site' ||
      relPath.startsWith('docs/site/') ||
      relPath === 'docs/.vitepress' ||
      relPath.startsWith('docs/.vitepress/') ||
      relPath === 'docs/index.md'
    ) {
      continue;
    }
    if (entry.isDirectory()) {
      collectMarkdownFiles(fullPath, out);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(relPath);
    }
  }
  return out.sort();
}

function discoverPublishablePackages() {
  const packages = [];
  for (const parentDir of PACKAGE_ROOTS) {
    const absParent = path.join(repoRoot, parentDir);
    if (!fs.existsSync(absParent)) {
      continue;
    }
    for (const entry of fs.readdirSync(absParent, { withFileTypes: true })) {
      const pkgJsonPath = path.join(absParent, entry.name, 'package.json');
      if (!(entry.isDirectory() && fs.existsSync(pkgJsonPath))) {
        continue;
      }
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
      if (pkg.private === true || typeof pkg.name !== 'string') {
        continue;
      }
      const exportsObj = pkg.exports && typeof pkg.exports === 'object' ? pkg.exports : { '.': true };
      const exportsKeys = Object.keys(exportsObj);
      // Skip Node's standard ./package.json metadata passthrough from required README tables.
      const publicExportsKeys = exportsKeys.filter(key => key !== './package.json');
      const dirRel = toPosix(path.join(parentDir, entry.name));
      packages.push({
        name: pkg.name,
        dirRel,
        readmeRel: `${dirRel}/README.md`,
        pkgJson: pkg,
        exportsObj,
        exportsKeys,
        publicExportsKeys
      });
    }
  }
  return packages.sort((a, b) => a.dirRel.localeCompare(b.dirRel));
}

function isGuideFile(relPath) {
  return relPath.startsWith('docs/') || /^plugins\/[^/]+\/docs\/.+\.md$/.test(relPath);
}

function sectionDocumentsSubpath(sectionText, pkgName, subpathKey) {
  if (subpathKey === '.') {
    return (
      new RegExp(`(?<![A-Za-z0-9_/-])${escapeRegExp(pkgName)}(?![A-Za-z0-9_./-])`).test(sectionText) ||
      /`\.`/.test(sectionText)
    );
  }
  const fullSpec = `${pkgName}/${subpathKey.startsWith('./') ? subpathKey.slice(2) : subpathKey}`;
  return (
    new RegExp(`(?<![A-Za-z0-9_/-])${escapeRegExp(fullSpec)}(?![A-Za-z0-9_./-])`).test(sectionText) ||
    new RegExp(`(?<![A-Za-z0-9_/-])${escapeRegExp(subpathKey)}(?![A-Za-z0-9_./-])`).test(sectionText)
  );
}

function matchesExportSubpath(exportsKeys, subpath) {
  return exportsKeys.some(key =>
    key.includes('*') ? new RegExp(`^${key.split('*').map(escapeRegExp).join('.+')}$`).test(subpath) : key === subpath
  );
}

function parseDiagnosticCodes() {
  const content = fs.readFileSync(path.join(repoRoot, DIAGNOSTICS_SOURCE_REL), 'utf8');
  const blockMatch = content.match(/export\s+const\s+CDI_DIAGNOSTIC_CODES[\s\S]*?=\s*\{([\s\S]*?)\};/);
  if (!blockMatch) {
    throw new Error(`Unable to locate CDI_DIAGNOSTIC_CODES in ${DIAGNOSTICS_SOURCE_REL}`);
  }
  const codes = [...blockMatch[1].matchAll(/([A-Z0-9_]+)\s*:\s*(\d+)/g)].map(m => ({ name: m[1], code: m[2] }));
  if (codes.length === 0) {
    throw new Error(`Parsed 0 diagnostic codes from ${DIAGNOSTICS_SOURCE_REL}`);
  }
  return codes;
}

function parseVitePressRewrites(configSource) {
  let rewritesBody = configSource.match(/rewrites\s*:\s*\{([\s\S]*?)\}/)?.[1];
  if (!rewritesBody) {
    const refName = configSource.match(/rewrites\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*)/)?.[1];
    if (refName) {
      rewritesBody = configSource.match(
        new RegExp(`const\\s+${escapeRegExp(refName)}[^=]*=\\s*\\{([\\s\\S]*?)\\}`)
      )?.[1];
    }
  }
  if (!rewritesBody) {
    return [];
  }
  const entries = [];
  for (const match of rewritesBody.matchAll(/['"]([^'"]+)['"]\s*:\s*['"]([^'"]+)['"]/g)) {
    entries.push({ source: match[1], target: match[2] });
  }
  return entries;
}

function resolveSidebarLinkToRepoRel(link, rewrites) {
  const trimmed = link.replace(/^\/+/, '').replace(/\/+$/, '');
  const targetCandidates =
    trimmed.length === 0 ? ['index.md'] : [`${trimmed}.md`, `${trimmed}/index.md`, `${trimmed}/README.md`];

  for (const candidate of targetCandidates) {
    for (const rule of rewrites) {
      if (rule.target === candidate) {
        return rule.source;
      }
      if (rule.target.includes(':')) {
        const paramNames = [];
        const pattern = `^${rule.target
          .split(/(:[A-Za-z0-9_]+)/)
          .map(part => {
            if (part.startsWith(':')) {
              paramNames.push(part.slice(1));
              return '([^/]+)';
            }
            return escapeRegExp(part);
          })
          .join('')}$`;
        const match = candidate.match(new RegExp(pattern));
        if (match) {
          let resolvedSource = rule.source;
          for (let i = 0; i < paramNames.length; i += 1) {
            resolvedSource = resolvedSource.replace(`:${paramNames[i]}`, match[i + 1]);
          }
          return resolvedSource;
        }
      }
    }
  }

  const rewrittenSources = new Set(rewrites.filter(rule => !rule.source.includes(':')).map(rule => rule.source));
  for (const candidate of targetCandidates) {
    if (!rewrittenSources.has(candidate) && fs.existsSync(path.join(repoRoot, candidate))) {
      return candidate;
    }
  }
  return targetCandidates[0];
}

function collectRegisteredSidebarDocuments(addError) {
  const configAbs = path.join(repoRoot, VITEPRESS_CONFIG_REL);
  if (!fs.existsSync(configAbs)) {
    addError('4/no-orphans', VITEPRESS_CONFIG_REL, 'VitePress config file does not exist');
    return new Set();
  }
  const configSource = fs.readFileSync(configAbs, 'utf8');
  const rewrites = parseVitePressRewrites(configSource);
  const sidebarMatch = configSource.match(/sidebar\s*:\s*\[([\s\S]*?)\n\s{4}\],/);
  if (!sidebarMatch) {
    addError('4/no-orphans', VITEPRESS_CONFIG_REL, 'unable to locate `sidebar` definition');
    return new Set();
  }

  const registered = new Set();
  for (const match of sidebarMatch[1].matchAll(/link\s*:\s*['"]([^'"]+)['"]/g)) {
    const link = match[1];
    if (link.startsWith('http://') || link.startsWith('https://') || link.startsWith('/api')) {
      continue;
    }
    const repoRel = resolveSidebarLinkToRepoRel(link, rewrites);
    if (!fs.existsSync(path.join(repoRoot, repoRel))) {
      addError(
        '4/no-orphans',
        VITEPRESS_CONFIG_REL,
        `sidebar link \`${link}\` resolved to missing file \`${repoRel}\``
      );
      continue;
    }
    registered.add(repoRel);
  }

  return registered;
}

function runChecks() {
  const errors = [];
  const addError = (checkId, fileRel, message) => errors.push({ checkId, fileRel, message });

  const allMdFiles = collectMarkdownFiles(repoRoot);
  const agentAssetSet = new Set(allMdFiles.filter(isAgentAssetFile));
  const packages = discoverPublishablePackages();
  const packageByName = new Map(packages.map(pkg => [pkg.name, pkg]));
  const guideFiles = allMdFiles.filter(isGuideFile);
  const packageReadmeFiles = packages.map(pkg => pkg.readmeRel);
  const symbolResolver = createExportSymbolResolver(repoRoot, packageByName);

  const parsedCache = new Map();
  const getParsed = relPath => {
    let parsed = parsedCache.get(relPath);
    if (!parsed) {
      parsed = parseMarkdown(fs.readFileSync(path.join(repoRoot, relPath), 'utf8'));
      parsedCache.set(relPath, parsed);
    }
    return parsed;
  };

  // Check 1: YAML frontmatter (title + description) on all TypeDoc guides.
  for (const guideRel of guideFiles) {
    const parsed = getParsed(guideRel);
    if (!parsed.frontmatter) {
      addError('1/frontmatter', guideRel, 'missing YAML frontmatter (`title` and `description` required)');
      continue;
    }
    if (!(parsed.frontmatter.fields.get('title') ?? '')) {
      addError('1/frontmatter', guideRel, 'YAML frontmatter is missing non-empty `title`');
    }
    if (!(parsed.frontmatter.fields.get('description') ?? '')) {
      addError('1/frontmatter', guideRel, 'YAML frontmatter is missing non-empty `description`');
    }
  }

  // Check 2: Above-the-fold navigation/anchor strip before the first `---` divider.
  for (const targetRel of [...new Set([...packageReadmeFiles, ...guideFiles])].sort()) {
    if (!fs.existsSync(path.join(repoRoot, targetRel))) {
      addError('2/nav-strip', targetRel, 'file does not exist');
      continue;
    }
    const result = hasAboveTheFoldNavStrip(getParsed(targetRel));
    if (!result.ok) {
      addError('2/nav-strip', targetRel, result.reason);
    }
  }

  // Check 3: Package/plugin README line cap (<= 180) and required headings.
  for (const pkg of packages) {
    if (!fs.existsSync(path.join(repoRoot, pkg.readmeRel))) {
      addError('3/readme-template', pkg.readmeRel, `missing README.md for publishable package ${pkg.name}`);
      continue;
    }
    const parsed = getParsed(pkg.readmeRel);
    if (parsed.lineCount > README_MAX_LINES) {
      addError('3/readme-template', pkg.readmeRel, `exceeds ${README_MAX_LINES}-line cap (${parsed.lineCount} lines)`);
    }
    const h2Headings = new Set(parsed.headings.filter(h => h.level === 2).map(h => h.headingLine));
    for (const requiredHeading of REQUIRED_README_HEADINGS) {
      if (!h2Headings.has(requiredHeading)) {
        addError('3/readme-template', pkg.readmeRel, `missing required heading \`${requiredHeading}\``);
      }
    }
  }

  // Check 4: Zero orphan docs (registered in VitePress sidebar and linked from docs/README.md or docs/plugins.md).
  const registeredSidebarDocs = collectRegisteredSidebarDocuments(addError);

  const linkedFromHubs = new Set();
  for (const hubRel of [DOCS_HUB_REL, PLUGINS_HUB_REL]) {
    if (!fs.existsSync(path.join(repoRoot, hubRel))) {
      addError('4/no-orphans', hubRel, 'required hub file does not exist');
      continue;
    }
    const hubDirAbs = path.dirname(path.join(repoRoot, hubRel));
    for (const link of getParsed(hubRel).links) {
      if (!isRelativeLink(link.target) || link.target.startsWith('#')) {
        continue;
      }
      const pathOnly = safeDecodeUri(link.target.split('#')[0].split('?')[0]);
      if (pathOnly) {
        linkedFromHubs.add(toPosix(path.relative(repoRoot, path.resolve(hubDirAbs, pathOnly))));
      }
    }
  }

  for (const guideRel of guideFiles) {
    if (!registeredSidebarDocs.has(guideRel)) {
      addError('4/no-orphans', guideRel, `not registered in ${VITEPRESS_CONFIG_REL} \`sidebar\``);
    }
    if (guideRel !== DOCS_HUB_REL && !linkedFromHubs.has(guideRel)) {
      addError('4/no-orphans', guideRel, `not linked from ${DOCS_HUB_REL} or ${PLUGINS_HUB_REL}`);
    }
  }

  // Check 5: Zero broken relative links and #heading anchors across all non-agent .md files (agent assets verified in Check 14).
  for (const fileRel of allMdFiles) {
    if (agentAssetSet.has(fileRel)) {
      continue;
    }
    const parsed = getParsed(fileRel);
    const fileDirAbs = path.dirname(path.join(repoRoot, fileRel));
    for (const link of parsed.links) {
      if (!isRelativeLink(link.target)) {
        continue;
      }
      const hashIndex = link.target.indexOf('#');
      const rawPathPart = hashIndex === -1 ? link.target : link.target.slice(0, hashIndex);
      const rawFragment = hashIndex === -1 ? '' : link.target.slice(hashIndex + 1);
      const pathPart = safeDecodeUri(rawPathPart.split('?')[0]);
      const fragment = safeDecodeUri(rawFragment).toLowerCase();

      if (pathPart.length === 0) {
        if (fragment.length > 0 && !parsed.anchors.has(fragment)) {
          addError('5/links-anchors', `${fileRel}:${link.lineNumber}`, `broken anchor \`#${rawFragment}\``);
        }
        continue;
      }

      const targetAbs = path.resolve(fileDirAbs, pathPart);
      if (!fs.existsSync(targetAbs)) {
        addError('5/links-anchors', `${fileRel}:${link.lineNumber}`, `broken relative link \`${link.target}\``);
        continue;
      }
      if (fragment.length > 0 && targetAbs.endsWith('.md')) {
        const targetRel = toPosix(path.relative(repoRoot, targetAbs));
        if (!(targetRel.startsWith('..') || getParsed(targetRel).anchors.has(fragment))) {
          addError(
            '5/links-anchors',
            `${fileRel}:${link.lineNumber}`,
            `broken anchor \`#${rawFragment}\` in target \`${targetRel}\``
          );
        }
      }
    }
  }

  // Check 6: 100% coverage of every public "exports" subpath in each publishable README.md.
  for (const pkg of packages) {
    if (!fs.existsSync(path.join(repoRoot, pkg.readmeRel))) {
      continue;
    }
    const sectionText = extractH2Section(getParsed(pkg.readmeRel), '## Exported Subpaths');
    if (sectionText === null) {
      addError(
        '6/exports-coverage',
        pkg.readmeRel,
        `cannot verify ${pkg.publicExportsKeys.length} public export(s) without \`## Exported Subpaths\` section`
      );
      continue;
    }
    for (const subpathKey of pkg.publicExportsKeys) {
      if (!sectionDocumentsSubpath(sectionText, pkg.name, subpathKey)) {
        const displaySpec = subpathKey === '.' ? pkg.name : `${pkg.name}/${subpathKey.slice(2)}`;
        addError(
          '6/exports-coverage',
          pkg.readmeRel,
          `public export \`${displaySpec}\` (key \`${subpathKey}\`) is missing from \`## Exported Subpaths\``
        );
      }
    }
  }

  // Check 7 & Check 10: Every @sateen/* import resolves to a real subpath AND every named symbol is genuinely exported.
  let checkedImportSymbols = 0;
  for (const fileRel of allMdFiles) {
    if (agentAssetSet.has(fileRel)) {
      continue;
    }
    for (const block of getParsed(fileRel).codeBlocks) {
      if (!CODE_BLOCK_LANGUAGES.has(block.lang)) {
        continue;
      }
      for (const imp of extractSateenImportsFromCodeBlock(block)) {
        const parts = imp.specifier.split('/');
        const pkgName = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : '';
        const pkg = packageByName.get(pkgName);
        if (!pkg) {
          addError(
            '7/code-imports',
            `${fileRel}:${imp.lineNumber}`,
            `unknown workspace package \`${pkgName || imp.specifier}\` in import \`${imp.specifier}\``
          );
          continue;
        }
        const subpath = parts.length > 2 ? `./${parts.slice(2).join('/')}` : '.';
        if (!matchesExportSubpath(pkg.exportsKeys, subpath)) {
          addError(
            '7/code-imports',
            `${fileRel}:${imp.lineNumber}`,
            `undeclared export subpath \`${subpath}\` for package \`${pkgName}\` in import \`${imp.specifier}\``
          );
        }
      }

      for (const namedImp of extractNamedSateenImportsFromCodeBlock(block)) {
        const parts = namedImp.specifier.split('/');
        const pkgName = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : '';
        const pkg = packageByName.get(pkgName);
        if (!pkg) {
          continue;
        }
        const subpath = parts.length > 2 ? `./${parts.slice(2).join('/')}` : '.';
        if (!matchesExportSubpath(pkg.exportsKeys, subpath)) {
          continue;
        }
        const exportedSymbols = symbolResolver.getExportedSymbols(pkgName, subpath);
        if (!exportedSymbols) {
          continue;
        }
        for (const symbol of namedImp.symbols) {
          checkedImportSymbols += 1;
          if (!exportedSymbols.has(symbol.name)) {
            addError(
              '10/import-symbols',
              `${fileRel}:${symbol.lineNumber}`,
              `symbol \`${symbol.name}\` is not exported by \`${namedImp.specifier}\``
            );
          }
        }
      }
    }
  }

  // Check 8: Every CDI_DIAGNOSTIC_CODES entry is documented in docs/.
  const diagnosticCodes = parseDiagnosticCodes();
  const combinedDocsContent = allMdFiles
    .filter(rel => rel.startsWith('docs/'))
    .map(rel => fs.readFileSync(path.join(repoRoot, rel), 'utf8'))
    .join('\n');
  for (const entry of diagnosticCodes) {
    const hasNumeric = new RegExp(`\\b${entry.code}\\b`).test(combinedDocsContent);
    const hasName = new RegExp(`\\b${escapeRegExp(entry.name)}\\b`).test(combinedDocsContent);
    if (!(hasNumeric && hasName)) {
      const missingParts = [
        !hasName ? `name \`${entry.name}\`` : '',
        !hasNumeric ? `code \`${entry.code}\`` : ''
      ].filter(Boolean);
      addError(
        '8/diagnostic-codes',
        'docs/',
        `CDI_DIAGNOSTIC_CODES entry ${entry.name} (${entry.code}) missing ${missingParts.join(' and ')} in docs/`
      );
    }
  }

  // Check 9: docs/llms.txt lists all publishable @sateen/* packages and all registered guide paths.
  const llmsFullPath = path.join(repoRoot, LLMS_TXT_REL);
  if (!fs.existsSync(llmsFullPath)) {
    addError('9/llms-txt', LLMS_TXT_REL, 'file does not exist');
  } else {
    const llmsContent = fs.readFileSync(llmsFullPath, 'utf8');
    for (const pkg of packages) {
      if (!new RegExp(`(?<![A-Za-z0-9_/-])${escapeRegExp(pkg.name)}(?![A-Za-z0-9_-])`).test(llmsContent)) {
        addError('9/llms-txt', LLMS_TXT_REL, `missing publishable package \`${pkg.name}\``);
      }
    }
    for (const guideRel of [...registeredSidebarDocs].filter(isGuideFile).sort()) {
      if (!new RegExp(`(?<![A-Za-z0-9_/-])(?:\\.\\/)?${escapeRegExp(guideRel)}(?![A-Za-z0-9_./-])`).test(llmsContent)) {
        addError('9/llms-txt', LLMS_TXT_REL, `missing registered guide path \`${guideRel}\``);
      }
    }
  }

  // Checks 11-14: Plugin sateenAgent manifests, rule line caps, skill structure, and live agent-asset integrity.
  const agentStats = runAgentStandardsChecks({
    repoRoot,
    allMdFiles,
    packages,
    packageByName,
    diagnosticCodes,
    symbolResolver,
    getParsed,
    addError
  });
  checkedImportSymbols += agentStats.checkedImportSymbols;

  return {
    errors,
    stats: {
      markdownFiles: allMdFiles.length,
      publishablePackages: packages.length,
      guideFiles: guideFiles.length,
      diagnosticCodes: diagnosticCodes.length,
      checkedImportSymbols,
      agentSkills: agentStats.skillCount,
      agentAssets: agentStats.agentAssetCount
    }
  };
}

const { errors, stats } = runChecks();

if (errors.length > 0) {
  console.error(
    `[docs-check] Found ${errors.length} documentation/agent standard violation(s) across ${stats.markdownFiles} Markdown file(s):`
  );
  const grouped = new Map();
  for (const err of errors) {
    const list = grouped.get(err.checkId) ?? [];
    list.push(err);
    grouped.set(err.checkId, list);
  }
  for (const [checkId, items] of grouped) {
    console.error(`\n[${checkId}] (${items.length}):`);
    for (const item of items) {
      console.error(`  - ${item.fileRel}: ${item.message}`);
    }
  }
  process.exit(1);
}

console.log(
  `[docs-check] All 14 documentation & agent standards passed (${stats.markdownFiles} Markdown files, ${stats.publishablePackages} packages, ${stats.guideFiles} guides, ${stats.diagnosticCodes} diagnostic codes, ${stats.checkedImportSymbols} imported symbols, ${stats.agentSkills} skills, ${stats.agentAssets} agent assets).`
);
