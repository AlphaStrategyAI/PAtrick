import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { withImmediateTransaction, type SqliteDatabase } from './database.js';

export type WorkspaceDocKind = 'knowledge' | 'standard' | 'candidate' | 'case' | 'other';

export type WorkspaceFrontmatterValue = string | number | boolean | string[];
export type WorkspaceDocFrontmatter = Record<string, WorkspaceFrontmatterValue>;

export type WorkspaceDocMeta = {
  path: string;
  kind: WorkspaceDocKind;
  title: string;
  summary: string;
  tags: string[];
  frontmatter: WorkspaceDocFrontmatter;
  sha256: string;
  mtimeMs: number;
  sizeBytes: number;
  updatedAt: string;
};

export type WorkspaceDoc = WorkspaceDocMeta & {
  content: string;
  body: string;
};

export type WorkspaceSearchHit = {
  path: string;
  kind: WorkspaceDocKind;
  title: string;
  summary: string;
  tags: string[];
  snippet: string;
  score: number;
};

export type ThreeWayDiffHunkKind = 'unchanged' | 'incoming_only' | 'local_only' | 'conflict';

export type ThreeWayDiffHunk = {
  kind: ThreeWayDiffHunkKind;
  base: string[];
  current: string[];
  incoming: string[];
};

export type ThreeWayDiffResult = {
  hasConflicts: boolean;
  merged: string | null;
  hunks: ThreeWayDiffHunk[];
  stats: {
    unchanged: number;
    incomingOnly: number;
    localOnly: number;
    conflicts: number;
  };
};

export class WorkspaceDocConflictError extends Error {
  readonly code = 'WORKSPACE_DOC_CONFLICT' as const;
  readonly path: string;
  readonly expectedSha256: string | null;
  readonly currentSha256: string | null;

  constructor(path: string, expectedSha256: string | null, currentSha256: string | null) {
    super(`Workspace document conflict for '${path}': expected sha256=${expectedSha256 ?? 'missing'}, actual=${currentSha256 ?? 'missing'}`);
    this.name = 'WorkspaceDocConflictError';
    this.path = path;
    this.expectedSha256 = expectedSha256;
    this.currentSha256 = currentSha256;
  }
}

export class WorkspaceDocPathError extends Error {
  readonly code = 'WORKSPACE_DOC_INVALID_PATH' as const;
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceDocPathError';
  }
}

export class WorkspaceDocNotFoundError extends Error {
  readonly code = 'WORKSPACE_DOC_NOT_FOUND' as const;
  readonly path: string;
  constructor(path: string) {
    super(`Workspace document not found: ${path}`);
    this.name = 'WorkspaceDocNotFoundError';
    this.path = path;
  }
}

export class WorkspaceDirectoryUnavailableError extends Error {
  readonly code = 'WORKSPACE_DIRECTORY_UNAVAILABLE' as const;

  constructor() {
    super('Markdown workspace directory is unavailable');
    this.name = 'WorkspaceDirectoryUnavailableError';
  }
}

class WorkspaceDirectoryChangedError extends Error {
  readonly code = 'WORKSPACE_DIRECTORY_CHANGED' as const;

  constructor() {
    super('Markdown workspace directory changed');
    this.name = 'WorkspaceDirectoryChangedError';
  }
}

export const WORKSPACE_STANDARD_DIRS = [
  'knowledge',
  'standards',
  'standards/candidates',
  'cases',
] as const;

export type MarkdownWorkspaceStoreOptions = {
  db: SqliteDatabase;
  workspaceDir: string;
  /** Pin an externally managed root, including when it is absent. */
  workspaceRealDir?: string;
  now?: () => Date;
};

export type WorkspaceSyncSummary = {
  synced: number;
  removed: number;
  total: number;
};

type WorkspaceWatchOptions = {
  debounceMs?: number;
  onSync?: (summary: WorkspaceSyncSummary) => void;
  onError?: (error: unknown) => void;
};

export type MarkdownWorkspaceStore = {
  readonly workspaceDir: string;
  /** Opaque identity of the active directory. Throws while the directory is unavailable. */
  readonly workspaceIdentity: string;
  readonly workspaceRevision: number;
  readonly available: boolean;
  switchDirectory(directory: string, options?: { realDirectory?: string; persist?: () => void }): void;
  ensureStructure(): void;
  syncAll(): WorkspaceSyncSummary;
  syncPath(relPath: string): WorkspaceDoc | null;
  listDocs(options?: { kind?: WorkspaceDocKind; prefix?: string }): WorkspaceDocMeta[];
  readDoc(relPath: string, expectedIdentity?: string): WorkspaceDoc;
  writeDoc(input: { path: string; content: string; expectedSha256?: string | null; expectedIdentity?: string }): WorkspaceDoc;
  deleteDoc(input: { path: string; expectedSha256?: string | null; expectedIdentity?: string }): { deleted: boolean; path: string };
  searchDocs(options: { query: string; kind?: WorkspaceDocKind; limit?: number }): WorkspaceSearchHit[];
  startWatcher(options?: WorkspaceWatchOptions): { close(): void };
};

export function normalizeWorkspaceRelPath(rawPath: string): string {
  if (typeof rawPath !== 'string') {
    throw new WorkspaceDocPathError('Workspace document path must be a string');
  }
  const input = rawPath.trim();
  if (!input || input.includes('\0') || input.includes('\\')) {
    throw new WorkspaceDocPathError('Workspace document path contains invalid characters');
  }
  if (input.startsWith('/') || /^[A-Za-z]:/.test(input)) {
    throw new WorkspaceDocPathError('Workspace document path must be relative');
  }
  const parts = input.split('/').filter((segment) => segment.length > 0);
  if (parts.length === 0) {
    throw new WorkspaceDocPathError('Workspace document path must not be empty');
  }
  for (const part of parts) {
    if (part === '.' || part === '..') {
      throw new WorkspaceDocPathError('Workspace document path cannot contain traversal segments');
    }
  }
  const normalized = parts.join('/');
  if (!normalized.endsWith('.md')) {
    throw new WorkspaceDocPathError('Workspace documents must end with .md');
  }
  return normalized;
}

function isInsideWorkspaceRoot(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

function assertInsideWorkspaceRoot(root: string, path: string): void {
  if (!isInsideWorkspaceRoot(root, path)) {
    throw new WorkspaceDocPathError('Workspace path escapes root directory');
  }
}

function requireWorkspaceDirectory(root: string, directory: string): string {
  try {
    const stat = lstatSync(root, { bigint: true });
    if (stat.isDirectory() && realpathSync.native(root) === root
      && (directory === root || realpathSync.native(directory) === root)) {
      accessSync(root, constants.R_OK | constants.W_OK | constants.X_OK);
      return sha256Text(`${stat.dev}:${stat.ino}:${stat.birthtimeNs}`);
    }
  } catch { /* missing or inaccessible */ }
  throw new WorkspaceDirectoryUnavailableError();
}

function resolveWorkspaceLink(path: string): string | undefined {
  try { return realpathSync.native(path); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return undefined;
    throw error;
  }
}

function ensureWorkspaceSubdirectory(root: string, path: string): void {
  const parent = realpathSync.native(dirname(path));
  assertInsideWorkspaceRoot(root, parent);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) {
    // A filesystem outage must never cause mkdir to recreate the workspace root.
    mkdirSync(path, { mode: 0o700 });
    return;
  }
  if (stat.isDirectory()) return;
  const target = stat.isSymbolicLink() ? resolveWorkspaceLink(path) : undefined;
  if (target) {
    assertInsideWorkspaceRoot(root, target);
    if (lstatSync(target).isDirectory()) return;
  }
  throw new WorkspaceDocPathError('Workspace subdirectory is invalid');
}

function resolveSafeWorkspaceFilePath(root: string, relPath: string) {
  const normalized = normalizeWorkspaceRelPath(relPath);
  const segments = normalized.split('/');
  let current = root;
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]!);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (i < segments.length - 1 && stat.isDirectory()) continue;
    const realPath = resolveWorkspaceLink(current);
    if (!realPath) throw new WorkspaceDocPathError('Workspace path no longer resolves');
    assertInsideWorkspaceRoot(root, realPath);
    if (i < segments.length - 1) {
      throw new WorkspaceDocPathError(`Parent segment is not a directory: ${segments[i]!}`);
    }
    return { normalized, absolutePath: current, realPath, stat };
  }
  return { normalized, absolutePath: join(root, normalized), realPath: undefined, stat: undefined };
}

function readRegularWorkspaceFile(path: string): string {
  if (!lstatSync(path).isFile()) throw new WorkspaceDocPathError('Workspace document is not a regular file');
  return readFileSync(path, 'utf8');
}

function stripOptionalBom(content: string): string {
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
}

function parseYamlScalar(raw: string): string | number | boolean {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
    || (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)) {
    const inner = trimmed.slice(1, -1);
    if (trimmed.startsWith('"')) {
      return inner.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    return inner.replace(/''/g, "'");
  }
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

function parseInlineYamlArray(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let token = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (quote) {
      if (ch === quote && inner[i - 1] !== '\\') {
        quote = null;
      } else {
        token += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ',') {
      const cleaned = token.trim();
      if (cleaned) items.push(cleaned);
      token = '';
      continue;
    }
    token += ch;
  }
  const last = token.trim();
  if (last) items.push(last);
  return items;
}

export function parseMarkdownDocument(
  rawContent: string,
  fallbackPath?: string,
): {
  frontmatter: WorkspaceDocFrontmatter;
  body: string;
  kind: WorkspaceDocKind;
  title: string;
  summary: string;
  tags: string[];
} {
  const content = stripOptionalBom(rawContent).replace(/\r\n/g, '\n');
  const frontmatter: WorkspaceDocFrontmatter = {};
  let body = content;

  if (content.startsWith('---\n')) {
    const closeIdx = content.indexOf('\n---', 3);
    if (closeIdx >= 0) {
      const afterClose = closeIdx + 4;
      const tail = content.slice(afterClose);
      if (tail === '' || tail.startsWith('\n')) {
        const yamlBlock = content.slice(4, closeIdx);
        body = tail.startsWith('\n') ? tail.slice(1) : tail;
        const lines = yamlBlock.split('\n');
        let idx = 0;
        while (idx < lines.length) {
          const line = lines[idx]!;
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) {
            idx += 1;
            continue;
          }
          const colonIdx = line.indexOf(':');
          if (colonIdx <= 0) {
            idx += 1;
            continue;
          }
          const key = line.slice(0, colonIdx).trim();
          const rest = line.slice(colonIdx + 1).trim();
          if (!key) {
            idx += 1;
            continue;
          }
          if (rest === '|' || rest === '>') {
            const blockLines: string[] = [];
            idx += 1;
            while (idx < lines.length && (/^\s+/.test(lines[idx]!) || lines[idx]!.trim() === '')) {
              blockLines.push(lines[idx]!.replace(/^\s{1,2}/, ''));
              idx += 1;
            }
            frontmatter[key] = (rest === '>' ? blockLines.join(' ') : blockLines.join('\n')).trim();
            continue;
          }
          if (rest === '') {
            const listItems: string[] = [];
            let scan = idx + 1;
            while (scan < lines.length) {
              const nextLine = lines[scan]!;
              const itemMatch = /^\s*-\s+(.*)$/.exec(nextLine);
              if (!itemMatch) break;
              listItems.push(String(parseYamlScalar(itemMatch[1]!)));
              scan += 1;
            }
            if (listItems.length > 0) {
              frontmatter[key] = listItems;
              idx = scan;
              continue;
            }
            frontmatter[key] = '';
            idx += 1;
            continue;
          }
          if (rest.startsWith('[') && rest.endsWith(']')) {
            frontmatter[key] = parseInlineYamlArray(rest);
          } else {
            frontmatter[key] = parseYamlScalar(rest);
          }
          idx += 1;
        }
      }
    }
  }

  const kind = inferDocKind(fallbackPath ?? '', typeof frontmatter.kind === 'string' ? frontmatter.kind : undefined);
  const headingMatch = /^#\s+(.+)$/m.exec(body);
  const fmTitle = typeof frontmatter.title === 'string' && frontmatter.title.trim()
    ? frontmatter.title.trim()
    : typeof frontmatter.name === 'string' && frontmatter.name.trim()
      ? frontmatter.name.trim()
      : '';
  const fallbackTitle = fallbackPath ? basename(fallbackPath, '.md') : 'Untitled';
  const title = fmTitle || (headingMatch?.[1]?.trim() ?? '') || fallbackTitle;

  const fmSummary = typeof frontmatter.summary === 'string' && frontmatter.summary.trim()
    ? frontmatter.summary.trim()
    : typeof frontmatter.description === 'string' && frontmatter.description.trim()
      ? frontmatter.description.trim()
      : '';
  const summary = fmSummary || extractFirstParagraphSummary(body);

  const tags: string[] = Array.isArray(frontmatter.tags)
    ? frontmatter.tags.map((t) => String(t).trim()).filter(Boolean)
    : typeof frontmatter.tags === 'string'
      ? frontmatter.tags.split(',').map((t) => t.trim()).filter(Boolean)
      : [];

  return { frontmatter, body, kind, title, summary, tags };
}

function formatYamlScalar(value: string | number | boolean): string {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === '' || /[:#[\]{}&*!|>'",@`]/.test(value) || /^\s|\s$|\n/.test(value)) {
    return JSON.stringify(value);
  }
  return value;
}

export function serializeMarkdownDocument(
  frontmatter: WorkspaceDocFrontmatter,
  body: string,
): string {
  const entries = Object.entries(frontmatter).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return body;
  const yamlLines = ['---'];
  for (const [key, value] of entries) {
    if (Array.isArray(value)) {
      if (value.length === 0) {
        yamlLines.push(`${key}: []`);
      } else {
        yamlLines.push(`${key}: [${value.map((item) => formatYamlScalar(item)).join(', ')}]`);
      }
    } else {
      yamlLines.push(`${key}: ${formatYamlScalar(value)}`);
    }
  }
  yamlLines.push('---');
  const trimmedBody = body.replace(/^\n+/, '');
  return trimmedBody ? `${yamlLines.join('\n')}\n\n${trimmedBody}` : `${yamlLines.join('\n')}\n`;
}

function extractFirstParagraphSummary(body: string): string {
  const lines = body.split('\n');
  const collected: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      if (collected.length > 0) break;
      continue;
    }
    if (line.startsWith('#') || line.startsWith('```') || line.startsWith('---')) {
      continue;
    }
    collected.push(line);
    if (collected.join(' ').length >= 160) break;
  }
  const merged = collected.join(' ').trim();
  return merged.length > 180 ? `${merged.slice(0, 177)}...` : merged;
}

export function inferDocKind(relPath: string, fmKind?: string): WorkspaceDocKind {
  if (fmKind) {
    const normalized = fmKind.trim().toLowerCase();
    if (normalized === 'knowledge') return 'knowledge';
    if (normalized === 'standard' || normalized === 'standards') return 'standard';
    if (normalized === 'candidate' || normalized === 'candidates') return 'candidate';
    if (normalized === 'case' || normalized === 'cases') return 'case';
    if (normalized === 'other') return 'other';
  }
  if (relPath.startsWith('standards/candidates/')) return 'candidate';
  if (relPath.startsWith('standards/')) return 'standard';
  if (relPath.startsWith('knowledge/')) return 'knowledge';
  if (relPath.startsWith('cases/')) return 'case';
  return 'other';
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function collectMarkdownFiles(root: string): Set<string> {
  const visited = new Set<string>();
  const results = new Set<string>();

  function walk(currentDir: string): void {
    const realDir = realpathSync.native(currentDir);
    if (visited.has(realDir) || !isInsideWorkspaceRoot(root, realDir)) return;
    visited.add(realDir);
    const entries = readdirSync(realDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = join(realDir, entry.name);
      if (entry.isSymbolicLink()) {
        const resolved = resolveWorkspaceLink(full);
        if (!resolved || !isInsideWorkspaceRoot(root, resolved)) continue;
        const stat = lstatSync(resolved, { throwIfNoEntry: false });
        if (stat?.isDirectory()) walk(resolved);
        else if (stat?.isFile() && entry.name.endsWith('.md') && resolved.endsWith('.md')) {
          results.add(relative(root, resolved).split(sep).join('/'));
        }
        continue;
      }
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        results.add(relative(root, full).split(sep).join('/'));
      }
    }
  }

  walk(root);
  return results;
}

function collectDirectories(root: string): string[] {
  const dirs = [root];
  function walk(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory()) {
        const sub = join(dir, entry.name);
        dirs.push(sub);
        walk(sub);
      }
    }
  }
  walk(root);
  return dirs;
}

function rowToDocMeta(row: {
  path: string;
  kind: string;
  title: string;
  summary: string;
  tags_json: string;
  frontmatter_json: string;
  sha256: string;
  mtime_ms: number;
  size_bytes: number;
  updated_at: string;
}): WorkspaceDocMeta {
  let tags: string[] = [];
  let frontmatter: WorkspaceDocFrontmatter = {};
  try {
    const parsedTags = JSON.parse(row.tags_json) as unknown;
    if (Array.isArray(parsedTags)) tags = parsedTags.map(String);
  } catch { /* fallback empty */ }
  try {
    const parsedFm = JSON.parse(row.frontmatter_json) as unknown;
    if (parsedFm && typeof parsedFm === 'object' && !Array.isArray(parsedFm)) {
      frontmatter = parsedFm as WorkspaceDocFrontmatter;
    }
  } catch { /* fallback empty */ }
  return {
    path: row.path,
    kind: inferDocKind(row.path, row.kind),
    title: row.title,
    summary: row.summary,
    tags,
    frontmatter,
    sha256: row.sha256,
    mtimeMs: row.mtime_ms,
    sizeBytes: row.size_bytes,
    updatedAt: row.updated_at,
  };
}

function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, '\\$&');
}

function buildSnippetAround(text: string, query: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const idx = clean.toLowerCase().indexOf(query.trim().toLowerCase());
  if (idx < 0) return clean.length > 140 ? `${clean.slice(0, 137)}...` : clean;
  const start = Math.max(0, idx - 40);
  const end = Math.min(clean.length, idx + query.length + 60);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < clean.length ? '...' : '';
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

function toFtsTrigramQuery(rawQuery: string): string | null {
  const terms = rawQuery
    .trim()
    .split(/\s+/)
    .map((term) => term.trim())
    .filter((term) => term.length >= 3);
  if (terms.length === 0) return null;
  return terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(' AND ');
}

export function createMarkdownWorkspaceStore(options: MarkdownWorkspaceStoreOptions): MarkdownWorkspaceStore {
  const { db } = options;
  let workspaceDir = resolve(options.workspaceDir);
  if (options.workspaceRealDir === undefined) mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
  let root = options.workspaceRealDir ?? realpathSync.native(workspaceDir);
  let workspaceRevision = 0;
  let observedIdentity: string | undefined;
  let indexedIdentity: string | undefined;
  const restartWatchers = new Set<() => void>();
  const now = options.now ?? (() => new Date());

  function observeIdentity(identity: string, selectionChanged = false): void {
    if (selectionChanged || (observedIdentity !== undefined && observedIdentity !== identity)) workspaceRevision += 1;
    observedIdentity = identity;
  }

  function currentIdentity(expectedIdentity?: string): string {
    let identity: string;
    try { identity = requireWorkspaceDirectory(root, workspaceDir); }
    catch (error) {
      indexedIdentity = undefined;
      throw error;
    }
    observeIdentity(identity);
    if (expectedIdentity !== undefined && expectedIdentity !== identity) throw new WorkspaceDirectoryChangedError();
    return identity;
  }

  function ensureStructureAt(directory: string): void {
    for (const sub of WORKSPACE_STANDARD_DIRS) ensureWorkspaceSubdirectory(directory, join(directory, sub));
  }

  function ensureStructure(): void {
    currentIdentity();
    ensureStructureAt(root);
  }

  function buildDocFromDisk(relPath: string, absolutePath: string, content = readFileSync(absolutePath, 'utf8'), sha256 = sha256Text(content)): WorkspaceDoc {
    const stat = lstatSync(absolutePath);
    const parsed = parseMarkdownDocument(content, relPath);
    const mtimeMs = Math.trunc(stat.mtimeMs);
    const updatedAt = typeof parsed.frontmatter.updated_at === 'string' && parsed.frontmatter.updated_at.trim()
      ? parsed.frontmatter.updated_at.trim()
      : new Date(stat.mtimeMs).toISOString();
    return {
      path: relPath,
      kind: parsed.kind,
      title: parsed.title,
      summary: parsed.summary,
      tags: parsed.tags,
      frontmatter: parsed.frontmatter,
      sha256,
      mtimeMs,
      sizeBytes: Buffer.byteLength(content, 'utf8'),
      updatedAt,
      content,
      body: parsed.body,
    };
  }

  function upsertDocIndex(doc: WorkspaceDoc): void {
    db.prepare(`INSERT INTO workspace_docs
      (path, kind, title, summary, tags_json, frontmatter_json, sha256, mtime_ms, size_bytes, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        kind = excluded.kind,
        title = excluded.title,
        summary = excluded.summary,
        tags_json = excluded.tags_json,
        frontmatter_json = excluded.frontmatter_json,
        sha256 = excluded.sha256,
        mtime_ms = excluded.mtime_ms,
        size_bytes = excluded.size_bytes,
        updated_at = excluded.updated_at`).run(
      doc.path,
      doc.kind,
      doc.title,
      doc.summary,
      JSON.stringify(doc.tags),
      JSON.stringify(doc.frontmatter),
      doc.sha256,
      doc.mtimeMs,
      doc.sizeBytes,
      doc.updatedAt,
    );
    db.prepare('DELETE FROM docs_fts WHERE path = ?').run(doc.path);
    db.prepare('INSERT INTO docs_fts (path, kind, title, summary, body, tags) VALUES (?, ?, ?, ?, ?, ?)').run(
      doc.path,
      doc.kind,
      doc.title,
      doc.summary,
      doc.body,
      doc.tags.join(' '),
    );
  }

  function removeDocIndex(relPath: string): void {
    db.prepare('DELETE FROM workspace_docs WHERE path = ?').run(relPath);
    db.prepare('DELETE FROM docs_fts WHERE path = ?').run(relPath);
  }

  function syncDirectory(directory: string, realDirectory: string, identity: string, rebuild: boolean, persist?: () => void): WorkspaceSyncSummary {
    ensureStructureAt(realDirectory);
    const files = collectMarkdownFiles(realDirectory);
    const existingRows = db.prepare('SELECT path, sha256 FROM workspace_docs').all() as Array<{ path: string; sha256: string }>;
    const indexedByPath = rebuild ? new Map<string, string>() : new Map(existingRows.map((row) => [row.path, row.sha256]));

    const toUpsert: WorkspaceDoc[] = [];
    for (const relPath of files) {
      const { absolutePath, stat } = resolveSafeWorkspaceFilePath(realDirectory, relPath);
      if (!stat?.isFile()) throw new WorkspaceDocPathError('Workspace file changed during scan');
      const raw = readFileSync(absolutePath, 'utf8');
      const digest = sha256Text(raw);
      if (indexedByPath.get(relPath) !== digest) {
        toUpsert.push(buildDocFromDisk(relPath, absolutePath, raw, digest));
      }
    }
    if (requireWorkspaceDirectory(realDirectory, directory) !== identity) throw new WorkspaceDirectoryUnavailableError();
    const toRemove = existingRows.map((row) => row.path).filter((path) => !files.has(path));

    if (rebuild || toUpsert.length > 0 || toRemove.length > 0 || persist) {
      withImmediateTransaction(db, () => {
        if (rebuild) {
          db.prepare('DELETE FROM docs_fts').run();
          db.prepare('DELETE FROM workspace_docs').run();
        } else {
          for (const path of toRemove) removeDocIndex(path);
        }
        for (const doc of toUpsert) upsertDocIndex(doc);
        persist?.();
      });
    }

    return {
      synced: toUpsert.length,
      removed: toRemove.length,
      total: files.size,
    };
  }

  function syncCurrent(identity: string): WorkspaceSyncSummary {
    try {
      const summary = syncDirectory(workspaceDir, root, identity, indexedIdentity !== identity);
      indexedIdentity = identity;
      return summary;
    } catch (error) {
      if (currentIdentity() !== identity) {
        indexedIdentity = undefined;
        throw new WorkspaceDirectoryUnavailableError();
      }
      throw error;
    }
  }

  function syncAll(): WorkspaceSyncSummary {
    return syncCurrent(currentIdentity());
  }

  function ensureIndexed({ syncEmpty = false, expectedIdentity }: { syncEmpty?: boolean; expectedIdentity?: string } = {}): void {
    const identity = currentIdentity(expectedIdentity);
    if (indexedIdentity !== identity || (syncEmpty && !db.prepare('SELECT 1 FROM workspace_docs LIMIT 1').get())) {
      syncCurrent(identity);
    }
  }

  function switchDirectory(directory: string, { realDirectory, persist }: { realDirectory?: string; persist?: () => void } = {}): void {
    // The new root can only become visible after the settings and index transaction commits.
    if (db.inTransaction) throw new Error('WORKSPACE_DIRECTORY_SWITCH_REQUIRES_TOP_LEVEL_TRANSACTION');
    const nextDirectory = resolve(directory);
    const nextRoot = realDirectory ?? realpathSync.native(nextDirectory);
    const identity = requireWorkspaceDirectory(nextRoot, nextDirectory);
    const changed = nextDirectory !== workspaceDir || nextRoot !== root;
    syncDirectory(nextDirectory, nextRoot, identity, changed || indexedIdentity !== identity, persist);
    indexedIdentity = identity;
    observeIdentity(identity, changed);
    if (changed) {
      workspaceDir = nextDirectory;
      root = nextRoot;
      for (const restart of restartWatchers) restart();
    }
  }

  function syncPath(relPath: string): WorkspaceDoc | null {
    ensureIndexed();
    const { normalized, absolutePath, realPath } = resolveSafeWorkspaceFilePath(root, relPath);
    if (realPath === undefined) {
      withImmediateTransaction(db, () => removeDocIndex(normalized));
      return null;
    }
    const doc = buildDocFromDisk(normalized, absolutePath, readRegularWorkspaceFile(realPath));
    withImmediateTransaction(db, () => upsertDocIndex(doc));
    return doc;
  }

  function listDocs(filter: { kind?: WorkspaceDocKind; prefix?: string } = {}): WorkspaceDocMeta[] {
    ensureIndexed({ syncEmpty: true });
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.kind) {
      clauses.push('kind = ?');
      params.push(filter.kind);
    }
    if (filter.prefix) {
      clauses.push("path LIKE ? ESCAPE '\\'");
      params.push(`${escapeLikePattern(filter.prefix)}%`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT path, kind, title, summary, tags_json, frontmatter_json, sha256, mtime_ms, size_bytes, updated_at
      FROM workspace_docs ${where} ORDER BY path ASC`).all(...params) as Array<{
      path: string;
      kind: string;
      title: string;
      summary: string;
      tags_json: string;
      frontmatter_json: string;
      sha256: string;
      mtime_ms: number;
      size_bytes: number;
      updated_at: string;
    }>;
    return rows.map(rowToDocMeta);
  }

  function readDoc(relPath: string, expectedIdentity?: string): WorkspaceDoc {
    ensureIndexed({ expectedIdentity });
    const { normalized, absolutePath, stat } = resolveSafeWorkspaceFilePath(root, relPath);
    if (!stat?.isFile()) {
      throw new WorkspaceDocNotFoundError(normalized);
    }
    const doc = buildDocFromDisk(normalized, absolutePath);
    if (expectedIdentity !== undefined) currentIdentity(expectedIdentity);
    return doc;
  }

  function writeDoc(input: { path: string; content: string; expectedSha256?: string | null; expectedIdentity?: string }): WorkspaceDoc {
    ensureIndexed({ expectedIdentity: input.expectedIdentity });
    const { normalized, absolutePath, realPath } = resolveSafeWorkspaceFilePath(root, input.path);
    const currentSha256 = realPath === undefined ? null : sha256Text(readRegularWorkspaceFile(realPath));
    if (input.expectedSha256 !== undefined && input.expectedSha256 !== currentSha256) {
      throw new WorkspaceDocConflictError(normalized, input.expectedSha256, currentSha256);
    }

    if (input.expectedIdentity !== undefined) currentIdentity(input.expectedIdentity);
    let parentDir = root;
    for (const segment of normalized.split('/').slice(0, -1)) {
      parentDir = join(parentDir, segment);
      ensureWorkspaceSubdirectory(root, parentDir);
    }
    currentIdentity(input.expectedIdentity);
    assertInsideWorkspaceRoot(root, realpathSync.native(parentDir));

    const tmpPath = join(parentDir, `.tmp-${process.pid}-${randomUUID()}.md`);
    writeFileSync(tmpPath, input.content, { encoding: 'utf8', mode: 0o600 });
    try {
      if (input.expectedIdentity !== undefined) currentIdentity(input.expectedIdentity);
      renameSync(tmpPath, absolutePath);
    } catch (error) {
      rmSync(tmpPath, { force: true });
      throw error;
    }

    const doc = buildDocFromDisk(normalized, absolutePath);
    if (!doc.frontmatter.updated_at) {
      doc.updatedAt = now().toISOString();
    }
    withImmediateTransaction(db, () => upsertDocIndex(doc));
    return doc;
  }

  function deleteDoc(input: { path: string; expectedSha256?: string | null; expectedIdentity?: string }): { deleted: boolean; path: string } {
    ensureIndexed({ expectedIdentity: input.expectedIdentity });
    const { normalized, absolutePath, stat } = resolveSafeWorkspaceFilePath(root, input.path);
    if (!stat?.isFile()) {
      throw new WorkspaceDocNotFoundError(normalized);
    }
    const currentSha256 = sha256Text(readFileSync(absolutePath, 'utf8'));
    if (input.expectedSha256 !== undefined && input.expectedSha256 !== null && input.expectedSha256 !== currentSha256) {
      throw new WorkspaceDocConflictError(normalized, input.expectedSha256, currentSha256);
    }
    currentIdentity(input.expectedIdentity);
    assertInsideWorkspaceRoot(root, realpathSync.native(absolutePath));
    unlinkSync(absolutePath);
    withImmediateTransaction(db, () => removeDocIndex(normalized));
    return { deleted: true, path: normalized };
  }

  function searchDocs(input: { query: string; kind?: WorkspaceDocKind; limit?: number }): WorkspaceSearchHit[] {
    ensureIndexed({ syncEmpty: true });
    const query = input.query.trim();
    const limit = Math.max(1, Math.min(input.limit ?? 20, 100));
    if (!query) return [];

    const ftsQuery = toFtsTrigramQuery(query);
    if (ftsQuery) {
      const params: Array<string | number> = [ftsQuery];
      const kindSql = input.kind ? 'AND docs_fts.kind = ?' : '';
      if (input.kind) params.push(input.kind);
      params.push(limit);

      try {
        const rows = db.prepare(`SELECT docs_fts.path, docs_fts.kind, docs_fts.title, docs_fts.summary,
            docs_fts.tags, docs_fts.body,
            snippet(docs_fts, 4, '[', ']', '...', 24) AS snip,
            bm25(docs_fts) AS rank
          FROM docs_fts
          WHERE docs_fts MATCH ? ${kindSql}
          ORDER BY rank ASC
          LIMIT ?`).all(...params) as Array<{
          path: string;
          kind: string;
          title: string;
          summary: string;
          tags: string;
          body: string;
          snip: string | null;
          rank: number;
        }>;
        if (rows.length > 0) {
          return rows.map((row) => ({
            path: row.path,
            kind: inferDocKind(row.path, row.kind),
            title: row.title,
            summary: row.summary,
            tags: row.tags ? row.tags.split(' ').filter(Boolean) : [],
            snippet: row.snip && row.snip.trim() ? row.snip.trim() : buildSnippetAround(`${row.title} ${row.summary} ${row.body}`, query),
            score: Math.abs(row.rank),
          }));
        }
      } catch {
        // Fallback cleanly to LIKE if an unusual FTS phrase hits syntax rules.
      }
    }

    const terms = query.split(/\s+/).filter(Boolean);
    const clauses: string[] = [];
    const likeParams: Array<string | number> = [];
    if (input.kind) {
      clauses.push('kind = ?');
      likeParams.push(input.kind);
    }
    for (const term of terms) {
      const pattern = `%${escapeLikePattern(term)}%`;
      clauses.push("(title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')");
      likeParams.push(pattern, pattern, pattern, pattern);
    }
    likeParams.push(limit);
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT path, kind, title, summary, body, tags
      FROM docs_fts ${where} ORDER BY path ASC LIMIT ?`).all(...likeParams) as Array<{
      path: string;
      kind: string;
      title: string;
      summary: string;
      body: string;
      tags: string;
    }>;

    return rows.map((row, idx) => ({
      path: row.path,
      kind: inferDocKind(row.path, row.kind),
      title: row.title,
      summary: row.summary,
      tags: row.tags ? row.tags.split(' ').filter(Boolean) : [],
      snippet: buildSnippetAround(`${row.title} — ${row.summary} ${row.body}`, terms[0] ?? query),
      score: Math.max(0.1, 1 - idx * 0.05),
    }));
  }

  function watchDirectory(watchOptions: WorkspaceWatchOptions, scanOnStart: boolean): () => void {
    const watchedRoot = root;
    const watchedDirectory = workspaceDir;
    const debounceMs = watchOptions.debounceMs ?? 150;
    const watchers = new Map<string, FSWatcher>();
    let timer: NodeJS.Timeout | undefined;
    let watchedIdentity: string | undefined;
    let closed = false;
    const useRecursiveWatch = process.platform === 'darwin' || process.platform === 'win32';
    const isCurrent = () => !closed && root === watchedRoot && workspaceDir === watchedDirectory;

    function closeWatches(): void {
      clearTimeout(timer);
      for (const handle of watchers.values()) handle.close();
      watchers.clear();
      watchedIdentity = undefined;
    }

    function refreshWatches(identity: string): void {
      if (watchedIdentity !== identity) closeWatches();
      watchedIdentity = identity;
      const targets = new Set(useRecursiveWatch ? [watchedRoot] : collectDirectories(watchedRoot));
      for (const [path, handle] of watchers) {
        if (!targets.has(path)) {
          watchers.delete(path);
          handle.close();
        }
      }
      for (const dir of targets) {
        if (!isCurrent() || watchers.has(dir)) continue;
        try {
          const handle = watch(dir, { persistent: false, recursive: useRecursiveWatch }, () => {
            if (!isCurrent() || watchers.get(dir) !== handle) return;
            clearTimeout(timer);
            timer = setTimeout(() => syncAndWatch(true), debounceMs);
            timer.unref();
          });
          handle.on('error', (error) => {
            if (!isCurrent() || watchers.get(dir) !== handle) return;
            watchers.delete(dir);
            handle.close();
            watchedIdentity = undefined;
            watchOptions.onError?.(error);
          });
          watchers.set(dir, handle);
        } catch (error) {
          watchOptions.onError?.(error);
        }
      }
    }

    function syncAndWatch(fromWatch: boolean): void {
      if (!isCurrent()) return;
      try {
        const identity = currentIdentity();
        const reattached = watchedIdentity !== identity;
        const summary = syncCurrent(identity);
        if (reattached || (fromWatch && !useRecursiveWatch)) refreshWatches(identity);
        if (isCurrent() && (reattached || summary.synced > 0 || summary.removed > 0)) {
          watchOptions.onSync?.(summary);
        }
      } catch (error) {
        if (error instanceof WorkspaceDirectoryUnavailableError) closeWatches();
        else if (isCurrent()) watchOptions.onError?.(error);
      }
    }

    try {
      const identity = currentIdentity();
      if (scanOnStart) syncCurrent(identity);
      refreshWatches(identity);
    } catch (error) {
      if (!(error instanceof WorkspaceDirectoryUnavailableError)) watchOptions.onError?.(error);
    }
    const pollMs = Math.max(200, Math.min(1000, debounceMs * 4));
    const pollTimer = setInterval(() => syncAndWatch(false), pollMs);
    pollTimer.unref();

    return () => {
      closed = true;
      clearInterval(pollTimer);
      closeWatches();
    };
  }

  function startWatcher(watchOptions: WorkspaceWatchOptions = {}): { close(): void } {
    let close = watchDirectory(watchOptions, true);
    const restart = () => {
      close();
      close = watchDirectory(watchOptions, false);
    };
    restartWatchers.add(restart);
    return {
      close() {
        restartWatchers.delete(restart);
        close();
      },
    };
  }

  return {
    get workspaceDir() { return workspaceDir; },
    get workspaceIdentity() { return currentIdentity(); },
    get workspaceRevision() {
      try { currentIdentity(); }
      catch { /* An offline directory can return with the same identity. */ }
      return workspaceRevision;
    },
    get available() {
      try { currentIdentity(); return true; }
      catch { return false; }
    },
    switchDirectory,
    ensureStructure,
    syncAll,
    syncPath,
    listDocs,
    readDoc,
    writeDoc,
    deleteDoc,
    searchDocs,
    startWatcher,
  };
}

type DiffAnchorPair = { baseIdx: number; sideIdx: number };

function computeLcsAnchors(base: readonly string[], side: readonly string[]): DiffAnchorPair[] {
  const n = base.length;
  const m = side.length;
  if (n === 0 || m === 0) return [];
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    const bLine = base[i]!;
    for (let j = m - 1; j >= 0; j -= 1) {
      row[j] = bLine === side[j] ? 1 + nextRow[j + 1]! : Math.max(nextRow[j]!, row[j + 1]!);
    }
  }
  const anchors: DiffAnchorPair[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (base[i] === side[j]) {
      anchors.push({ baseIdx: i, sideIdx: j });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return anchors;
}

function linesEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function splitDiffLines(text: string): { lines: string[]; hadTrailingNewline: boolean } {
  const normalized = text.replace(/\r\n/g, '\n');
  if (normalized === '') return { lines: [], hadTrailingNewline: false };
  const hadTrailingNewline = normalized.endsWith('\n');
  const trimmed = hadTrailingNewline ? normalized.slice(0, -1) : normalized;
  return {
    lines: trimmed === '' ? [] : trimmed.split('\n'),
    hadTrailingNewline,
  };
}

/**
 * Computes a deterministic line-level three-way merge/diff between `base`, `current` (local edits),
 * and `incoming` (candidate / external proposal). When `hasConflicts` is false, `merged` contains
 * the ready-to-save document content.
 */
export function computeThreeWayDiff(input: {
  base: string;
  current: string;
  incoming: string;
}): ThreeWayDiffResult {
  const baseSplit = splitDiffLines(input.base);
  const currentSplit = splitDiffLines(input.current);
  const incomingSplit = splitDiffLines(input.incoming);
  const base = baseSplit.lines;
  const current = currentSplit.lines;
  const incoming = incomingSplit.lines;

  const curAnchors = computeLcsAnchors(base, current);
  const incAnchors = computeLcsAnchors(base, incoming);
  const curMap = new Map<number, number>(curAnchors.map((pair) => [pair.baseIdx, pair.sideIdx]));
  const incMap = new Map<number, number>(incAnchors.map((pair) => [pair.baseIdx, pair.sideIdx]));

  const commonBaseIndices: number[] = [];
  for (let b = 0; b < base.length; b += 1) {
    if (curMap.has(b) && incMap.has(b)) commonBaseIndices.push(b);
  }

  const hunks: ThreeWayDiffHunk[] = [];
  const mergedLines: string[] = [];
  let bCursor = 0;
  let cCursor = 0;
  let iCursor = 0;

  const pushHunk = (kind: ThreeWayDiffHunkKind, baseSlice: string[], curSlice: string[], incSlice: string[]) => {
    if (baseSlice.length === 0 && curSlice.length === 0 && incSlice.length === 0) return;
    const prev = hunks[hunks.length - 1];
    if (prev && prev.kind === kind) {
      prev.base.push(...baseSlice);
      prev.current.push(...curSlice);
      prev.incoming.push(...incSlice);
      return;
    }
    hunks.push({ kind, base: [...baseSlice], current: [...curSlice], incoming: [...incSlice] });
  };

  const emitGap = (bEnd: number, cEnd: number, iEnd: number) => {
    const bSlice = base.slice(bCursor, bEnd);
    const cSlice = current.slice(cCursor, cEnd);
    const iSlice = incoming.slice(iCursor, iEnd);
    const cChanged = !linesEqual(bSlice, cSlice);
    const iChanged = !linesEqual(bSlice, iSlice);

    if (!cChanged && !iChanged) {
      pushHunk('unchanged', bSlice, cSlice, iSlice);
      mergedLines.push(...bSlice);
    } else if (!cChanged && iChanged) {
      pushHunk('incoming_only', bSlice, cSlice, iSlice);
      mergedLines.push(...iSlice);
    } else if (cChanged && !iChanged) {
      pushHunk('local_only', bSlice, cSlice, iSlice);
      mergedLines.push(...cSlice);
    } else if (linesEqual(cSlice, iSlice)) {
      pushHunk('incoming_only', bSlice, cSlice, iSlice);
      mergedLines.push(...iSlice);
    } else {
      pushHunk('conflict', bSlice, cSlice, iSlice);
    }
  };

  for (const bIdx of commonBaseIndices) {
    const cIdx = curMap.get(bIdx)!;
    const iIdx = incMap.get(bIdx)!;
    emitGap(bIdx, cIdx, iIdx);
    const anchorLine = base[bIdx]!;
    pushHunk('unchanged', [anchorLine], [anchorLine], [anchorLine]);
    mergedLines.push(anchorLine);
    bCursor = bIdx + 1;
    cCursor = cIdx + 1;
    iCursor = iIdx + 1;
  }
  emitGap(base.length, current.length, incoming.length);

  const stats = {
    unchanged: 0,
    incomingOnly: 0,
    localOnly: 0,
    conflicts: 0,
  };
  for (const hunk of hunks) {
    if (hunk.kind === 'unchanged') stats.unchanged += 1;
    else if (hunk.kind === 'incoming_only') stats.incomingOnly += 1;
    else if (hunk.kind === 'local_only') stats.localOnly += 1;
    else stats.conflicts += 1;
  }

  const hasConflicts = stats.conflicts > 0;
  const trailingNewline = incomingSplit.hadTrailingNewline || currentSplit.hadTrailingNewline || baseSplit.hadTrailingNewline;
  const merged = hasConflicts
    ? null
    : mergedLines.length === 0
      ? ''
      : `${mergedLines.join('\n')}${trailingNewline ? '\n' : ''}`;

  return { hasConflicts, merged, hunks, stats };
}
