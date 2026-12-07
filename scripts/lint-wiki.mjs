#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function toPosixRel(rootDir, targetPath) {
  return relative(rootDir, targetPath).split(sep).join('/');
}

function collectMarkdownFiles(dirPath) {
  if (!existsSync(dirPath)) return [];
  const files = [];
  const walk = (current) => {
    const entries = readdirSync(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = resolve(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        files.push(full);
      }
    }
  };
  walk(dirPath);
  return files;
}

function unquoteScalar(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
    || (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function stripInlineComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

export function parseYamlFrontmatter(markdown) {
  const normalized = markdown.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return null;
  const endMarker = normalized.indexOf('\n---\n', 4);
  const altEnd = normalized.endsWith('\n---') ? normalized.length - 4 : -1;
  const closeIdx = endMarker >= 0 ? endMarker : altEnd;
  if (closeIdx < 0) return null;

  const block = normalized.slice(4, closeIdx);
  const data = {};
  let activeListKey = '';
  for (const rawLine of block.split('\n')) {
    const cleanLine = stripInlineComment(rawLine);
    if (!cleanLine.trim()) continue;
    const listItem = /^\s+-\s+(.+)$/.exec(cleanLine);
    if (listItem && activeListKey) {
      if (!Array.isArray(data[activeListKey])) data[activeListKey] = [];
      data[activeListKey].push(unquoteScalar(listItem[1]));
      continue;
    }
    activeListKey = '';
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(cleanLine);
    if (!kv) continue;
    const [, key, rawVal] = kv;
    const val = rawVal.trim();
    if (!val) {
      data[key] = [];
      activeListKey = key;
    } else if (val.startsWith('[') && val.endsWith(']')) {
      const inner = val.slice(1, -1).trim();
      data[key] = inner ? inner.split(',').map((item) => unquoteScalar(item)).filter(Boolean) : [];
    } else {
      data[key] = unquoteScalar(val);
    }
  }
  return data;
}

function stripCodeBlocksAndSpans(markdown) {
  const withoutFences = markdown.replace(/^```[\s\S]*?^```/gm, '');
  return withoutFences.replace(/`[^`\n]+`/g, '');
}

export function extractMarkdownLinks(markdown) {
  const clean = stripCodeBlocksAndSpans(markdown);
  const links = [];
  const regex = /(!?)\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let match = regex.exec(clean);
  while (match !== null) {
    links.push({
      isImage: match[1] === '!',
      label: match[2],
      href: match[3],
    });
    match = regex.exec(clean);
  }
  return links;
}

function resolveRelativeLink(repoRoot, fromFile, rawHref) {
  if (
    !rawHref
    || rawHref.startsWith('#')
    || rawHref.startsWith('http://')
    || rawHref.startsWith('https://')
    || rawHref.startsWith('mailto:')
  ) {
    return { external: true, resolved: null, insideRepo: true };
  }
  const cleanHref = decodeURIComponent(rawHref.split('#')[0].split('?')[0]);
  if (!cleanHref) return { external: true, resolved: null, insideRepo: true };
  const candidate = resolve(dirname(fromFile), cleanHref);
  const rel = relative(repoRoot, candidate);
  const insideRepo = rel === '' || (!rel.startsWith('..') && rel !== '..');
  return { external: false, resolved: candidate, insideRepo };
}

export function lintWiki(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
  const wikiDir = resolve(options.wikiDir ?? resolve(repoRoot, 'wiki'));
  const skillsDir = resolve(options.skillsDir ?? resolve(repoRoot, 'skills'));
  const agentsPath = resolve(options.agentsPath ?? resolve(repoRoot, 'AGENTS.md'));
  const errors = [];

  const requiredFiles = [
    resolve(wikiDir, 'index.md'),
    resolve(wikiDir, 'log.md'),
    resolve(wikiDir, 'overview.md'),
    agentsPath,
    resolve(skillsDir, 'llmwiki', 'SKILL.md'),
    resolve(skillsDir, 'PAtrick-commit', 'SKILL.md'),
  ];

  for (const req of requiredFiles) {
    if (!existsSync(req)) {
      errors.push(`MISSING_REQUIRED_FILE: ${toPosixRel(repoRoot, req)}`);
    }
  }

  const wikiFiles = collectMarkdownFiles(wikiDir);
  const skillFiles = collectMarkdownFiles(skillsDir);
  const contentPages = wikiFiles.filter((filePath) => {
    const relFromWiki = toPosixRel(wikiDir, filePath);
    return relFromWiki !== 'index.md' && relFromWiki !== 'log.md';
  });

  const inboundNonSelf = new Map();
  const indexedTargets = new Set();
  const wikiIndexFile = resolve(wikiDir, 'index.md');
  const wikiLogFile = resolve(wikiDir, 'log.md');

  for (const page of contentPages) {
    const relPage = toPosixRel(repoRoot, page);
    inboundNonSelf.set(relPage, 0);
    const content = readFileSync(page, 'utf8');
    const fm = parseYamlFrontmatter(content);
    if (!fm) {
      errors.push(`MISSING_FRONTMATTER: ${relPage}`);
      continue;
    }
    if (typeof fm.title !== 'string' || !fm.title.trim()) {
      errors.push(`INVALID_FRONTMATTER_TITLE: ${relPage}`);
    }
    if (typeof fm.category !== 'string' || !fm.category.trim()) {
      errors.push(`INVALID_FRONTMATTER_CATEGORY: ${relPage}`);
    }
    if (typeof fm.updated !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(fm.updated.trim())) {
      errors.push(`INVALID_FRONTMATTER_UPDATED: ${relPage}`);
    }
    if (!Array.isArray(fm.tags) || fm.tags.length === 0) {
      errors.push(`MISSING_FRONTMATTER_TAGS: ${relPage}`);
    }
    if (!Array.isArray(fm.sources) || fm.sources.length === 0) {
      errors.push(`MISSING_FRONTMATTER_SOURCES: ${relPage}`);
    } else {
      for (const srcRel of fm.sources) {
        const srcFull = resolve(repoRoot, srcRel);
        const relCheck = relative(repoRoot, srcFull);
        if (relCheck.startsWith('..') || !existsSync(srcFull)) {
          errors.push(`BROKEN_FRONTMATTER_SOURCE: ${relPage} -> ${srcRel}`);
        }
      }
    }
  }

  const filesToCheckLinks = [
    ...wikiFiles,
    ...skillFiles,
    ...(existsSync(agentsPath) ? [agentsPath] : []),
  ];

  for (const filePath of filesToCheckLinks) {
    const raw = readFileSync(filePath, 'utf8');
    const fromRel = toPosixRel(repoRoot, filePath);
    for (const link of extractMarkdownLinks(raw)) {
      const check = resolveRelativeLink(repoRoot, filePath, link.href);
      if (check.external) continue;
      if (!check.insideRepo || !check.resolved || !existsSync(check.resolved)) {
        errors.push(`BROKEN_MARKDOWN_LINK: ${fromRel} -> ${link.href}`);
        continue;
      }
      const targetRel = toPosixRel(repoRoot, check.resolved);
      if (filePath === wikiIndexFile && inboundNonSelf.has(targetRel)) {
        indexedTargets.add(targetRel);
      }
      if (
        toPosixRel(repoRoot, filePath).startsWith(`${toPosixRel(repoRoot, wikiDir)}/`)
        && filePath !== check.resolved
        && inboundNonSelf.has(targetRel)
      ) {
        inboundNonSelf.set(targetRel, (inboundNonSelf.get(targetRel) ?? 0) + 1);
      }
    }
  }

  for (const page of contentPages) {
    const relPage = toPosixRel(repoRoot, page);
    if (existsSync(wikiIndexFile) && !indexedTargets.has(relPage)) {
      errors.push(`UNINDEXED_WIKI_PAGE: ${relPage} is not linked from wiki/index.md`);
    }
    if ((inboundNonSelf.get(relPage) ?? 0) < 1) {
      errors.push(`ORPHAN_WIKI_PAGE: ${relPage} has no inbound links within wiki/`);
    }
  }

  if (existsSync(wikiLogFile)) {
    const logRaw = readFileSync(wikiLogFile, 'utf8');
    if (!/^## \[\d{4}-\d{2}-\d{2}\] [a-z0-9-]+ \| .+/m.test(logRaw)) {
      errors.push('INVALID_WIKI_LOG_FORMAT: wiki/log.md must contain at least one "## [YYYY-MM-DD] <op> | <title>" entry');
    }
  }

  if (existsSync(agentsPath)) {
    const agentsRaw = readFileSync(agentsPath, 'utf8');
    for (const needle of ['wiki/index.md', 'skills/PAtrick-commit/SKILL.md', 'skills/llmwiki/SKILL.md']) {
      if (!agentsRaw.includes(needle)) {
        errors.push(`AGENTS_MD_MISSING_REFERENCE: AGENTS.md must reference ${needle}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    pageCount: contentPages.length,
    wikiFileCount: wikiFiles.length,
    skillFileCount: skillFiles.length,
    errors,
  };
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  const jsonFlag = process.argv.includes('--json');
  const result = lintWiki();
  if (jsonFlag) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.ok) {
    process.stdout.write(`Wiki lint OK: ${result.pageCount} content pages (${result.wikiFileCount} wiki files, ${result.skillFileCount} skill docs)\n`);
  } else {
    for (const err of result.errors) {
      process.stderr.write(`ERROR: ${err}\n`);
    }
  }
  if (!result.ok) process.exitCode = 1;
}
