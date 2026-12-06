import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  computeThreeWayDiff,
  createMarkdownWorkspaceStore,
  openDatabase,
  parseMarkdownDocument,
  serializeMarkdownDocument,
  WorkspaceDocConflictError,
  WorkspaceDocNotFoundError,
  WorkspaceDocPathError,
} from '@patrick/storage';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempSetup() {
  const dir = mkdtempSync(join(tmpdir(), 'patrick-md-store-'));
  dirs.push(dir);
  const db = openDatabase(join(dir, 'patrick.db'));
  const workspaceDir = join(dir, 'workspace');
  const store = createMarkdownWorkspaceStore({ db, workspaceDir });
  return { dir, db, workspaceDir, store };
}

test('parses SKILL.md-compatible YAML frontmatter and serializes roundtrip cleanly', () => {
  const raw = [
    '---',
    'name: release-checklist',
    'description: "Ensure zero native addons & passing matrix"',
    'kind: standard',
    'tags: [ci, release, "node:sqlite"]',
    'updated_at: 2026-12-06T12:00:00Z',
    '---',
    '',
    '# Release Checklist',
    '',
    'Run lint, typecheck, and all unit/integration tests before merging.',
  ].join('\n');

  const parsed = parseMarkdownDocument(raw, 'standards/release.md');
  expect(parsed.title).toBe('release-checklist');
  expect(parsed.kind).toBe('standard');
  expect(parsed.summary).toBe('Ensure zero native addons & passing matrix');
  expect(parsed.tags).toEqual(['ci', 'release', 'node:sqlite']);

  const roundtrip = serializeMarkdownDocument(parsed.frontmatter, parsed.body);
  const reparsed = parseMarkdownDocument(roundtrip, 'standards/release.md');
  expect(reparsed.title).toBe('release-checklist');
  expect(reparsed.tags).toEqual(['ci', 'release', 'node:sqlite']);
  expect(reparsed.body.trim()).toBe(parsed.body.trim());
});

test('falls back to H1 heading and multiline dash tags when summary/title absent', () => {
  const raw = [
    '---',
    'tags:',
    '  - 复盘',
    '  - 架构规范',
    '---',
    '',
    '# 多端同步经验沉淀',
    '',
    '使用单一 SQLite 数据库并结合 trigram 全文检索实现毫秒级检索。',
  ].join('\n');

  const parsed = parseMarkdownDocument(raw, 'knowledge/sync.md');
  expect(parsed.kind).toBe('knowledge');
  expect(parsed.title).toBe('多端同步经验沉淀');
  expect(parsed.tags).toEqual(['复盘', '架构规范']);
  expect(parsed.summary).toContain('SQLite');
});

test('enforces strict path bounds and rejects symlink escape', () => {
  const { dir, db, workspaceDir, store } = tempSetup();
  store.ensureStructure();
  const outsideFile = join(dir, 'secret.md');
  writeFileSync(outsideFile, '# Secret\nDo not leak\n');
  const symlinkPath = join(workspaceDir, 'knowledge', 'escape.md');
  symlinkSync(outsideFile, symlinkPath);

  try {
    expect(() => store.readDoc('/abs/path.md')).toThrow(WorkspaceDocPathError);
    expect(() => store.readDoc('../secret.md')).toThrow(WorkspaceDocPathError);
    expect(() => store.readDoc('knowledge/../../secret.md')).toThrow(WorkspaceDocPathError);
    expect(() => store.readDoc('knowledge/note.txt')).toThrow(WorkspaceDocPathError);
    expect(() => store.writeDoc({ path: 'knowledge\\bad.md', content: '# bad' })).toThrow(WorkspaceDocPathError);
    expect(() => store.readDoc('knowledge/escape.md')).toThrow(WorkspaceDocPathError);
    expect(() => store.readDoc('knowledge/missing.md')).toThrow(WorkspaceDocNotFoundError);
  } finally {
    db.close();
  }
});

test('supports atomic write, optimistic expectedSha256 lock, FTS5 trigram and 1-2 char search, and watcher sync', async () => {
  const { db, workspaceDir, store } = tempSetup();
  try {
    const initial = store.writeDoc({
      path: 'knowledge/architecture-notes.md',
      content: '---\ntitle: PAtrick 轻量化架构笔记\ntags: [v2-lite, sqlite]\n---\n\n使用内置 node:sqlite 驱动和 trigram 全文检索。\n',
      expectedSha256: null,
    });
    expect(existsSync(join(workspaceDir, 'knowledge/architecture-notes.md'))).toBe(true);
    expect(initial.kind).toBe('knowledge');

    expect(() => store.writeDoc({
      path: 'knowledge/architecture-notes.md',
      content: '# stale overwrite',
      expectedSha256: '0'.repeat(64),
    })).toThrow(WorkspaceDocConflictError);

    const updated = store.writeDoc({
      path: 'knowledge/architecture-notes.md',
      content: '---\ntitle: PAtrick 轻量化架构笔记\ntags: [v2-lite, sqlite]\n---\n\n使用内置 node:sqlite 驱动，彻底告别 C++ 编译和 Obsidian。\n',
      expectedSha256: initial.sha256,
    });
    expect(updated.sha256).not.toBe(initial.sha256);

    const chineseTrigramHits = store.searchDocs({ query: '轻量化架构' });
    expect(chineseTrigramHits.map((h) => h.path)).toContain('knowledge/architecture-notes.md');

    const englishHits = store.searchDocs({ query: 'trigram' });
    expect(englishHits.map((h) => h.path)).toEqual([]);

    const obsidianHits = store.searchDocs({ query: 'Obsidian' });
    expect(obsidianHits.map((h) => h.path)).toContain('knowledge/architecture-notes.md');

    const twoCharHits = store.searchDocs({ query: '架构' });
    expect(twoCharHits.map((h) => h.path)).toContain('knowledge/architecture-notes.md');

    const oneCharHits = store.searchDocs({ query: '轻' });
    expect(oneCharHits.map((h) => h.path)).toContain('knowledge/architecture-notes.md');

    let syncEvents = 0;
    const watcher = store.startWatcher({
      debounceMs: 40,
      onSync: () => { syncEvents += 1; },
    });
    try {
      mkdirSync(join(workspaceDir, 'standards/candidates'), { recursive: true });
      writeFileSync(
        join(workspaceDir, 'standards/candidates/pr-review.md'),
        '# Candidate Review Rule\n\nAlways attach 3-way diff evidence.\n',
      );
      await expect.poll(() => syncEvents, { timeout: 3000 }).toBeGreaterThanOrEqual(1);
      const docs = store.listDocs({ kind: 'candidate' });
      expect(docs.map((d) => d.path)).toEqual(['standards/candidates/pr-review.md']);
      expect(readFileSync(join(workspaceDir, 'standards/candidates/pr-review.md'), 'utf8')).toContain('3-way diff');
    } finally {
      watcher.close();
    }

    expect(() => store.deleteDoc({ path: 'knowledge/architecture-notes.md', expectedSha256: initial.sha256 })).toThrow(WorkspaceDocConflictError);
    expect(store.deleteDoc({ path: 'knowledge/architecture-notes.md', expectedSha256: updated.sha256 })).toEqual({
      deleted: true,
      path: 'knowledge/architecture-notes.md',
    });
    expect(store.searchDocs({ query: '轻量化架构' })).toEqual([]);
  } finally {
    db.close();
  }
});

test('computeThreeWayDiff cleanly merges disjoint edits and flags overlapping conflicts', () => {
  const base = ['line 1', 'line 2', 'line 3', 'line 4'].join('\n') + '\n';
  const current = ['line 1 (local)', 'line 2', 'line 3', 'line 4'].join('\n') + '\n';
  const incoming = ['line 1', 'line 2', 'line 3', 'line 4 (candidate)'].join('\n') + '\n';

  const clean = computeThreeWayDiff({ base, current, incoming });
  expect(clean.hasConflicts).toBe(false);
  expect(clean.stats.localOnly).toBe(1);
  expect(clean.stats.incomingOnly).toBe(1);
  expect(clean.merged).toBe(['line 1 (local)', 'line 2', 'line 3', 'line 4 (candidate)'].join('\n') + '\n');

  const conflictingIncoming = ['line 1 (incoming conflict)', 'line 2', 'line 3', 'line 4'].join('\n') + '\n';
  const conflicted = computeThreeWayDiff({ base, current, incoming: conflictingIncoming });
  expect(conflicted.hasConflicts).toBe(true);
  expect(conflicted.merged).toBeNull();
  expect(conflicted.stats.conflicts).toBe(1);
  expect(conflicted.hunks.find((h) => h.kind === 'conflict')).toEqual({
    kind: 'conflict',
    base: ['line 1'],
    current: ['line 1 (local)'],
    incoming: ['line 1 (incoming conflict)'],
  });
});
