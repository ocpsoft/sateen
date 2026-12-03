/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  escapeRegExp,
  extractNamedSateenImportsFromCodeBlock,
  extractSateenImportsFromCodeBlock,
  isRelativeLink,
  safeDecodeUri,
  toPosix
} from './markdown-parser.mjs';

const PLUGIN_RULE_MAX_LINES = 40;
const CORE_RULE_MAX_LINES = 55;
const CODE_BLOCK_LANGUAGES = new Set(['ts', 'typescript', 'tsx', 'js', 'javascript', 'mjs', 'mts', 'cjs', 'cts']);
const VALID_AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const ASCII_PRINTABLE_PATTERN = /^[\x20-\x7E]+$/;
const FORBIDDEN_LOWERCASE_WORDS_PATTERN = /\b(and|or|for|of|in)\b/;
const CRITICAL_CONSTRAINTS_MARKER = '**CRITICAL NEGATIVE CONSTRAINTS:**';

const REPO_DOC_PATH_PATTERN =
  /(?<![A-Za-z0-9_./:-])((?:docs|plugins|packages|scripts|examples|\.agents)\/[A-Za-z0-9_./<>*{}-]+\.(?:md|txt|json|mjs|cjs|js|ts|tsx)(?:#[A-Za-z0-9_.-]+)?)(?![A-Za-z0-9_./-])/g;

const RELATIVE_MD_PATH_PATTERN =
  /(?<![A-Za-z0-9_./:-])((?:\.\.?\/|references\/)[A-Za-z0-9_./<>*{}-]+\.md(?:#[A-Za-z0-9_.-]+)?)(?![A-Za-z0-9_./-])/g;

export function isAgentAssetFile(relPath) {
  return (
    relPath.startsWith('packages/agent-kit/rules/') ||
    relPath.startsWith('packages/agent-kit/skills/') ||
    /^plugins\/[^/]+\/agent\/.+\.md$/.test(relPath) ||
    relPath.startsWith('.agents/')
  );
}

function isSkillFile(relPath) {
  return /^(?:packages\/agent-kit|\.agents)\/skills\/.+\/SKILL\.md$/.test(relPath);
}

function matchesExportSubpath(exportsKeys, subpath) {
  return exportsKeys.some(key =>
    key.includes('*') ? new RegExp(`^${key.split('*').map(escapeRegExp).join('.+')}$`).test(subpath) : key === subpath
  );
}

function resolvePluginFileWithinBoundary(pluginDirAbs, relTarget) {
  if (typeof relTarget !== 'string' || relTarget.trim().length === 0) {
    return { ok: false, reason: 'must be a non-empty relative path' };
  }
  if (path.isAbsolute(relTarget)) {
    return { ok: false, reason: `must be a relative path inside the plugin directory (got \`${relTarget}\`)` };
  }
  const candidateAbs = path.resolve(pluginDirAbs, relTarget);
  const lexicalRel = path.relative(pluginDirAbs, candidateAbs);
  if (lexicalRel.length === 0 || lexicalRel.startsWith('..') || path.isAbsolute(lexicalRel)) {
    return { ok: false, reason: `escapes plugin directory boundary (\`${relTarget}\`)` };
  }
  if (!(fs.existsSync(candidateAbs) && fs.statSync(candidateAbs).isFile())) {
    return { ok: false, reason: `target file does not exist on disk (\`${relTarget}\`)` };
  }
  const realPluginDir = fs.realpathSync(pluginDirAbs);
  const realCandidate = fs.realpathSync(candidateAbs);
  const realRel = path.relative(realPluginDir, realCandidate);
  if (realRel.length === 0 || realRel.startsWith('..') || path.isAbsolute(realRel)) {
    return { ok: false, reason: `symlink target escapes plugin directory boundary (\`${relTarget}\`)` };
  }
  return { ok: true, resolvedAbs: candidateAbs };
}

function hasAgentFilesEntry(pkgFiles) {
  if (!Array.isArray(pkgFiles)) {
    return false;
  }
  return pkgFiles.some(
    entry => typeof entry === 'string' && (entry === 'agent' || entry === 'agent/' || entry === './agent')
  );
}

function checkPluginAgentManifests(repoRoot, packages, addError) {
  const publishablePlugins = packages.filter(pkg => pkg.dirRel.startsWith('plugins/'));
  const manifestRuleFiles = new Set();
  const seenAgentIds = new Map();

  if (publishablePlugins.length === 0) {
    addError('11/agent-plugin-manifest', 'plugins/', 'no publishable plugins found under plugins/');
    return { pluginCount: 0, manifestRuleFiles };
  }

  for (const pkg of publishablePlugins) {
    const pkgJsonRel = `${pkg.dirRel}/package.json`;
    const pluginDirAbs = path.join(repoRoot, pkg.dirRel);
    const pkgJson = pkg.pkgJson ?? JSON.parse(fs.readFileSync(path.join(repoRoot, pkgJsonRel), 'utf8'));
    const sateenAgent = pkgJson.sateenAgent;

    if (!sateenAgent || typeof sateenAgent !== 'object' || Array.isArray(sateenAgent)) {
      addError('11/agent-plugin-manifest', pkgJsonRel, 'missing required `"sateenAgent"` manifest object');
      continue;
    }

    if (typeof sateenAgent.id !== 'string' || !VALID_AGENT_ID_PATTERN.test(sateenAgent.id)) {
      addError(
        '11/agent-plugin-manifest',
        pkgJsonRel,
        `\`"sateenAgent.id"\` must be a lowercase kebab-case identifier (got \`${String(sateenAgent.id ?? '')}\`)`
      );
    } else if (seenAgentIds.has(sateenAgent.id)) {
      addError(
        '11/agent-plugin-manifest',
        pkgJsonRel,
        `duplicate \`"sateenAgent.id"\` \`${sateenAgent.id}\` (already declared by \`${seenAgentIds.get(sateenAgent.id)}\`)`
      );
    } else {
      seenAgentIds.set(sateenAgent.id, pkgJsonRel);
    }

    const ruleCheck = resolvePluginFileWithinBoundary(pluginDirAbs, sateenAgent.rule);
    if (!ruleCheck.ok) {
      addError('11/agent-plugin-manifest', pkgJsonRel, `invalid \`"sateenAgent.rule"\`: ${ruleCheck.reason}`);
    } else {
      manifestRuleFiles.add(toPosix(path.relative(repoRoot, ruleCheck.resolvedAbs)));
    }

    const migrateCheck = resolvePluginFileWithinBoundary(pluginDirAbs, sateenAgent.migrate);
    if (!migrateCheck.ok) {
      addError('11/agent-plugin-manifest', pkgJsonRel, `invalid \`"sateenAgent.migrate"\`: ${migrateCheck.reason}`);
    }

    if (!hasAgentFilesEntry(pkgJson.files)) {
      addError('11/agent-plugin-manifest', pkgJsonRel, '`"files"` array must include `"agent"`');
    }
  }

  return { pluginCount: publishablePlugins.length, manifestRuleFiles };
}

function checkRuleLineCaps(allMdFiles, manifestRuleFiles, getParsed, addError) {
  const pluginRuleFiles = new Set([
    ...allMdFiles.filter(rel => /^plugins\/[^/]+\/agent\/rule\.md$/.test(rel)),
    ...manifestRuleFiles
  ]);
  const coreRuleFiles = allMdFiles.filter(rel => /^packages\/agent-kit\/rules\/[^/]+\.md$/.test(rel));

  if (coreRuleFiles.length === 0) {
    addError('12/agent-rule-line-caps', 'packages/agent-kit/rules/', 'no core rule files found');
  }

  for (const ruleRel of [...pluginRuleFiles].sort()) {
    const parsed = getParsed(ruleRel);
    if (parsed.lineCount > PLUGIN_RULE_MAX_LINES) {
      addError(
        '12/agent-rule-line-caps',
        ruleRel,
        `plugin rule exceeds ${PLUGIN_RULE_MAX_LINES}-line cap (${parsed.lineCount} lines)`
      );
    }
  }

  for (const ruleRel of coreRuleFiles) {
    const parsed = getParsed(ruleRel);
    if (parsed.lineCount > CORE_RULE_MAX_LINES) {
      addError(
        '12/agent-rule-line-caps',
        ruleRel,
        `core rule exceeds ${CORE_RULE_MAX_LINES}-line cap (${parsed.lineCount} lines)`
      );
    }
  }

  return {
    pluginRuleCount: pluginRuleFiles.size,
    coreRuleCount: coreRuleFiles.length
  };
}

function findFirstLowercaseWord(name) {
  const tokens = name.split(/[\s-]+/);
  for (const rawToken of tokens) {
    const cleaned = rawToken.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
    if (cleaned.length > 0 && /^[a-z]/.test(cleaned)) {
      return cleaned;
    }
  }
  return null;
}

function hasCriticalNegativeConstraintsBlock(parsed) {
  const startLine = parsed.frontmatter ? parsed.frontmatter.endLine + 1 : 0;
  let activeFence = null;
  let markerLineIndex = -1;

  for (let i = startLine; i < parsed.lines.length; i += 1) {
    const line = parsed.lines[i];
    if (activeFence !== null) {
      const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1][0] === activeFence.char && closeMatch[1].length >= activeFence.length) {
        activeFence = null;
      }
      continue;
    }
    const openMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (openMatch && !(openMatch[1][0] === '`' && openMatch[2].includes('`'))) {
      activeFence = { char: openMatch[1][0], length: openMatch[1].length };
      continue;
    }
    if (markerLineIndex === -1) {
      if (line.includes(CRITICAL_CONSTRAINTS_MARKER)) {
        markerLineIndex = i;
      }
      continue;
    }
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (/^#{1,6}\s/.test(trimmed) || /^---\s*$/.test(trimmed)) {
      return false;
    }
    return /^[-*+]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed);
  }

  return false;
}

function checkSkillsStructure(allMdFiles, getParsed, addError) {
  const skillFiles = allMdFiles.filter(isSkillFile);
  const agentKitSkills = skillFiles.filter(rel => rel.startsWith('packages/agent-kit/skills/'));
  const repoSkills = skillFiles.filter(rel => rel.startsWith('.agents/skills/'));

  if (agentKitSkills.length === 0) {
    addError('13/agent-skill-structure', 'packages/agent-kit/skills/', 'no SKILL.md files found');
  }
  if (repoSkills.length === 0) {
    addError('13/agent-skill-structure', '.agents/skills/', 'no SKILL.md files found');
  }

  for (const skillRel of skillFiles) {
    const parsed = getParsed(skillRel);
    if (!parsed.frontmatter) {
      addError('13/agent-skill-structure', skillRel, 'missing YAML frontmatter (`name` and `description` required)');
      continue;
    }
    const name = parsed.frontmatter.fields.get('name') ?? '';
    const description = parsed.frontmatter.fields.get('description') ?? '';
    if (name.length === 0) {
      addError('13/agent-skill-structure', skillRel, 'YAML frontmatter is missing non-empty `name`');
    }
    if (description.length === 0) {
      addError('13/agent-skill-structure', skillRel, 'YAML frontmatter is missing non-empty `description`');
    }
    if (name.length > 0) {
      if (!ASCII_PRINTABLE_PATTERN.test(name)) {
        addError(
          '13/agent-skill-structure',
          skillRel,
          `frontmatter \`name\` must contain only ASCII characters (got \`${name}\`)`
        );
      }
      const forbiddenMatch = name.match(FORBIDDEN_LOWERCASE_WORDS_PATTERN);
      if (forbiddenMatch) {
        addError(
          '13/agent-skill-structure',
          skillRel,
          `frontmatter \`name\` must not contain lowercase standalone word \`${forbiddenMatch[1]}\` (got \`${name}\`)`
        );
      } else {
        const lowercaseWord = findFirstLowercaseWord(name);
        if (lowercaseWord) {
          addError(
            '13/agent-skill-structure',
            skillRel,
            `frontmatter \`name\` must use Title Case (found lowercase word \`${lowercaseWord}\` in \`${name}\`)`
          );
        }
      }
      const firstH1 = parsed.headings.find(h => h.level === 1);
      if (!firstH1) {
        addError(
          '13/agent-skill-structure',
          skillRel,
          `missing H1 heading \`# ${name}\` matching frontmatter \`name\``
        );
      } else {
        const h1Text = firstH1.headingLine.slice(2).trim();
        if (h1Text !== name) {
          addError(
            '13/agent-skill-structure',
            skillRel,
            `H1 heading \`${h1Text}\` does not match frontmatter \`name\` \`${name}\``
          );
        }
      }
    }
    if (!hasCriticalNegativeConstraintsBlock(parsed)) {
      addError(
        '13/agent-skill-structure',
        skillRel,
        `missing \`${CRITICAL_CONSTRAINTS_MARKER}\` block with at least one constraint bullet`
      );
    }
  }

  return { skillCount: skillFiles.length };
}

function isPlaceholderOrGeneratedPath(rawPath) {
  if (rawPath.includes('<') || rawPath.includes('>') || rawPath.includes('*')) {
    return true;
  }
  if (rawPath.includes('{') || rawPath.includes('}') || rawPath.includes('...')) {
    return true;
  }
  if (rawPath === 'docs/site' || rawPath.startsWith('docs/site/')) {
    return true;
  }
  if (rawPath.includes('/dist/') || rawPath.includes('/node_modules/')) {
    return true;
  }
  return false;
}

function stripMarkdownLinkTargets(line) {
  return line.replace(/\]\([^)]+\)/g, ']()');
}

function verifyTargetFileAndAnchor(targetAbs, options) {
  const { repoRoot, fileRel, lineNumber, rawDisplay, fragment, getParsed, addError } = options;
  if (!fs.existsSync(targetAbs)) {
    addError('14/agent-assets-integrity', `${fileRel}:${lineNumber}`, `broken path reference \`${rawDisplay}\``);
    return;
  }
  if (fragment.length > 0 && targetAbs.endsWith('.md')) {
    const targetRel = toPosix(path.relative(repoRoot, targetAbs));
    if (!(targetRel.startsWith('..') || getParsed(targetRel).anchors.has(fragment))) {
      addError(
        '14/agent-assets-integrity',
        `${fileRel}:${lineNumber}`,
        `broken anchor \`#${fragment}\` in target \`${targetRel}\``
      );
    }
  }
}

function resolveRepoOrPluginLocalTarget(repoRoot, fileRel, pathPart) {
  const repoTargetAbs = path.join(repoRoot, pathPart);
  if (fs.existsSync(repoTargetAbs)) {
    return repoTargetAbs;
  }
  const pluginMatch = fileRel.match(/^(plugins\/[^/]+)\//);
  if (pluginMatch && pathPart.startsWith('docs/')) {
    return path.join(repoRoot, pluginMatch[1], pathPart);
  }
  return repoTargetAbs;
}

function checkAgentAssetLinksAndPaths(repoRoot, fileRel, parsed, getParsed, addError) {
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
        addError('14/agent-assets-integrity', `${fileRel}:${link.lineNumber}`, `broken anchor \`#${rawFragment}\``);
      }
      continue;
    }
    if (isPlaceholderOrGeneratedPath(pathPart)) {
      continue;
    }
    const targetAbs = path.resolve(fileDirAbs, pathPart);
    verifyTargetFileAndAnchor(targetAbs, {
      repoRoot,
      fileRel,
      lineNumber: link.lineNumber,
      rawDisplay: link.target,
      fragment,
      getParsed,
      addError
    });
  }

  const startLine = parsed.frontmatter ? parsed.frontmatter.endLine + 1 : 0;
  let activeFence = null;

  for (let i = startLine; i < parsed.lines.length; i += 1) {
    const line = parsed.lines[i];
    const lineNumber = i + 1;
    if (activeFence !== null) {
      const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1][0] === activeFence.char && closeMatch[1].length >= activeFence.length) {
        activeFence = null;
      }
      continue;
    }
    const openMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (openMatch && !(openMatch[1][0] === '`' && openMatch[2].includes('`'))) {
      activeFence = { char: openMatch[1][0], length: openMatch[1].length };
      continue;
    }

    const scanLine = stripMarkdownLinkTargets(line);

    for (const match of scanLine.matchAll(REPO_DOC_PATH_PATTERN)) {
      const rawRef = match[1];
      const hashIndex = rawRef.indexOf('#');
      const pathPart = hashIndex === -1 ? rawRef : rawRef.slice(0, hashIndex);
      const fragment = hashIndex === -1 ? '' : rawRef.slice(hashIndex + 1).toLowerCase();

      if (isPlaceholderOrGeneratedPath(pathPart)) {
        continue;
      }
      // Consumer-facing agent-kit and plugin rules reference target-repo `.agents/` paths, not Sateen's own `.agents/`.
      if (pathPart.startsWith('.agents/') && !fileRel.startsWith('.agents/')) {
        continue;
      }
      const targetAbs = resolveRepoOrPluginLocalTarget(repoRoot, fileRel, pathPart);
      verifyTargetFileAndAnchor(targetAbs, {
        repoRoot,
        fileRel,
        lineNumber,
        rawDisplay: rawRef,
        fragment,
        getParsed,
        addError
      });
    }

    for (const match of scanLine.matchAll(RELATIVE_MD_PATH_PATTERN)) {
      const rawRef = match[1];
      const hashIndex = rawRef.indexOf('#');
      const pathPart = hashIndex === -1 ? rawRef : rawRef.slice(0, hashIndex);
      const fragment = hashIndex === -1 ? '' : rawRef.slice(hashIndex + 1).toLowerCase();

      if (isPlaceholderOrGeneratedPath(pathPart)) {
        continue;
      }
      const targetAbs = path.resolve(fileDirAbs, pathPart);
      verifyTargetFileAndAnchor(targetAbs, {
        repoRoot,
        fileRel,
        lineNumber,
        rawDisplay: rawRef,
        fragment,
        getParsed,
        addError
      });
    }
  }
}

function checkAgentAssetsIntegrity(options) {
  const { repoRoot, agentAssetFiles, packageByName, diagnosticCodes, symbolResolver, getParsed, addError } = options;
  const validDiagnosticCodes = new Set(diagnosticCodes.map(entry => entry.code));
  let checkedImportSymbols = 0;

  for (const fileRel of agentAssetFiles) {
    const parsed = getParsed(fileRel);

    for (const block of parsed.codeBlocks) {
      if (!CODE_BLOCK_LANGUAGES.has(block.lang)) {
        continue;
      }
      for (const imp of extractSateenImportsFromCodeBlock(block)) {
        const parts = imp.specifier.split('/');
        const pkgName = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : '';
        const pkg = packageByName.get(pkgName);
        if (!pkg) {
          addError(
            '14/agent-assets-integrity',
            `${fileRel}:${imp.lineNumber}`,
            `unknown workspace package \`${pkgName || imp.specifier}\` in import \`${imp.specifier}\``
          );
          continue;
        }
        const subpath = parts.length > 2 ? `./${parts.slice(2).join('/')}` : '.';
        if (!matchesExportSubpath(pkg.exportsKeys, subpath)) {
          addError(
            '14/agent-assets-integrity',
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
          addError(
            '14/agent-assets-integrity',
            `${fileRel}:${namedImp.symbols[0]?.lineNumber ?? block.startLine}`,
            `unable to resolve exported symbols for \`${namedImp.specifier}\``
          );
          continue;
        }
        for (const symbol of namedImp.symbols) {
          checkedImportSymbols += 1;
          if (!exportedSymbols.has(symbol.name)) {
            addError(
              '14/agent-assets-integrity',
              `${fileRel}:${symbol.lineNumber}`,
              `symbol \`${symbol.name}\` is not exported by \`${namedImp.specifier}\``
            );
          }
        }
      }
    }

    for (let i = 0; i < parsed.lines.length; i += 1) {
      const line = parsed.lines[i];
      for (const match of line.matchAll(/\b(965\d{2})\b/g)) {
        const code = match[1];
        if (!validDiagnosticCodes.has(code)) {
          addError(
            '14/agent-assets-integrity',
            `${fileRel}:${i + 1}`,
            `unknown CDI diagnostic code \`${code}\` (not defined in CDI_DIAGNOSTIC_CODES)`
          );
        }
      }
    }

    checkAgentAssetLinksAndPaths(repoRoot, fileRel, parsed, getParsed, addError);
  }

  return { agentAssetCount: agentAssetFiles.length, checkedImportSymbols };
}

export function runAgentStandardsChecks(options) {
  const { repoRoot, allMdFiles, packages, packageByName, diagnosticCodes, symbolResolver, getParsed, addError } =
    options;

  const { pluginCount, manifestRuleFiles } = checkPluginAgentManifests(repoRoot, packages, addError);
  const { pluginRuleCount, coreRuleCount } = checkRuleLineCaps(allMdFiles, manifestRuleFiles, getParsed, addError);
  const { skillCount } = checkSkillsStructure(allMdFiles, getParsed, addError);
  const agentAssetFiles = allMdFiles.filter(isAgentAssetFile);
  const { agentAssetCount, checkedImportSymbols } = checkAgentAssetsIntegrity({
    repoRoot,
    agentAssetFiles,
    packageByName,
    diagnosticCodes,
    symbolResolver,
    getParsed,
    addError
  });

  return {
    pluginCount,
    pluginRuleCount,
    coreRuleCount,
    skillCount,
    agentAssetCount,
    checkedImportSymbols
  };
}
