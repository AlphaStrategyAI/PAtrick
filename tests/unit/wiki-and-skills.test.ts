import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { extractMarkdownLinks, lintWiki, parseYamlFrontmatter } from '../../scripts/lint-wiki.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('AGENTS.md, wiki/, and project skills governance', () => {
  test('lintWiki passes cleanly on live PAtrick repository with rich interlinked wiki pages', () => {
    const result = lintWiki({ repoRoot: REPO_ROOT });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.pageCount).toBeGreaterThanOrEqual(14);
    expect(result.skillFileCount).toBeGreaterThanOrEqual(2);
  });

  test('AGENTS.md explains architecture principles, points to wiki/, and mandates PAtrick-commit on every commit', () => {
    const agents = readFileSync(join(REPO_ROOT, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('wiki/index.md');
    expect(agents).toContain('wiki/overview.md');
    expect(agents).toContain('skills/PAtrick-commit/SKILL.md');
    expect(agents).toContain('skills/llmwiki/SKILL.md');
    expect(agents).toContain('git commit');
    expect(agents).toContain('npm run lint:wiki');
    expect(agents).toContain('node:sqlite');
    expect(agents).toContain('erasableSyntaxOnly');

    const llmwiki = parseYamlFrontmatter(readFileSync(join(REPO_ROOT, 'skills/llmwiki/SKILL.md'), 'utf8'));
    expect(llmwiki?.name).toBe('llmwiki');

    const commitSkill = parseYamlFrontmatter(readFileSync(join(REPO_ROOT, 'skills/PAtrick-commit/SKILL.md'), 'utf8'));
    expect(commitSkill?.name).toBe('PAtrick-commit');
  });

  test('extractMarkdownLinks ignores fenced code blocks and inline code spans', () => {
    const sample = [
      '# Sample',
      'Valid [link](./other.md#sec).',
      'Inline `[ignored](./nope.md)` should be skipped.',
      '```markdown',
      '[also-ignored](./missing.md)',
      '```',
    ].join('\n');
    expect(extractMarkdownLinks(sample)).toEqual([
      { isImage: false, label: 'link', href: './other.md#sec' },
    ]);
  });

  test('lintWiki catches broken sources, broken relative links, unindexed pages, and orphan pages', () => {
    const sandbox = makeTempDir('patrick-wiki-lint-');
    mkdirSync(join(sandbox, 'wiki/concepts'), { recursive: true });
    mkdirSync(join(sandbox, 'skills/llmwiki'), { recursive: true });
    mkdirSync(join(sandbox, 'skills/PAtrick-commit'), { recursive: true });
    writeFileSync(join(sandbox, 'README.md'), '# ok\n');
    writeFileSync(join(sandbox, 'skills/llmwiki/SKILL.md'), '---\nname: llmwiki\ndescription: x\n---\n');
    writeFileSync(join(sandbox, 'skills/PAtrick-commit/SKILL.md'), '---\nname: PAtrick-commit\ndescription: x\n---\n');
    writeFileSync(join(sandbox, 'AGENTS.md'), 'See wiki/index.md, skills/PAtrick-commit/SKILL.md, skills/llmwiki/SKILL.md\n');
    writeFileSync(join(sandbox, 'wiki/index.md'), '# Index\n- [Overview](./overview.md)\n');
    writeFileSync(join(sandbox, 'wiki/log.md'), '# Log\n## [2026-12-07] init | Init\n');
    writeFileSync(
      join(sandbox, 'wiki/overview.md'),
      '---\ntitle: Overview\ncategory: overview\nupdated: 2026-12-07\nsources:\n  - README.md\ntags: [ok]\n---\n[Broken](./does-not-exist.md)\n',
    );
    writeFileSync(
      join(sandbox, 'wiki/concepts/orphan.md'),
      '---\ntitle: Orphan\ncategory: concepts\nupdated: 2026-12-07\nsources:\n  - nonexistent-source.ts\ntags: [bad]\n---\nOrphan body\n',
    );

    const res = lintWiki({ repoRoot: sandbox });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes('BROKEN_MARKDOWN_LINK'))).toBe(true);
    expect(res.errors.some((e) => e.includes('BROKEN_FRONTMATTER_SOURCE'))).toBe(true);
    expect(res.errors.some((e) => e.includes('UNINDEXED_WIKI_PAGE'))).toBe(true);
    expect(res.errors.some((e) => e.includes('ORPHAN_WIKI_PAGE'))).toBe(true);
  });
});
