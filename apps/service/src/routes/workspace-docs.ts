import type { Hono } from 'hono';
import {
  computeThreeWayDiff,
  type MarkdownWorkspaceStore,
  type WorkspaceDoc,
  type WorkspaceDocKind,
  type WorkspaceDocMeta,
  WorkspaceDirectoryUnavailableError,
  WorkspaceDocConflictError,
  WorkspaceDocNotFoundError,
  WorkspaceDocPathError,
} from '@patrick/storage';
import { requireSession } from '../auth.js';
import { ApiError } from '../errors.js';
import { assertWriteOrigin, handle, readJson } from './http.js';

const VALID_KINDS = new Set<WorkspaceDocKind>(['knowledge', 'standard', 'candidate', 'case', 'other']);

function parseOptionalKind(raw: string | undefined): WorkspaceDocKind | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (VALID_KINDS.has(raw as WorkspaceDocKind)) return raw as WorkspaceDocKind;
  throw new ApiError(422, 'UNPROCESSABLE', { reason: 'kind' });
}

function parseOptionalLimit(raw: string | undefined, fallback = 20): number {
  if (raw === undefined || raw === '') return fallback;
  if (!/^[1-9][0-9]{0,2}$/.test(raw)) throw new ApiError(422, 'UNPROCESSABLE', { reason: 'limit' });
  const parsed = Number(raw);
  if (parsed < 1 || parsed > 100) throw new ApiError(422, 'UNPROCESSABLE', { reason: 'limit' });
  return parsed;
}

function serializeMeta(doc: WorkspaceDocMeta) {
  return {
    path: doc.path,
    kind: doc.kind,
    title: doc.title,
    summary: doc.summary,
    tags: doc.tags,
    frontmatter: doc.frontmatter,
    sha256: doc.sha256,
    mtime_ms: doc.mtimeMs,
    size_bytes: doc.sizeBytes,
    updated_at: doc.updatedAt,
  };
}

function serializeDoc(doc: WorkspaceDoc) {
  return {
    ...serializeMeta(doc),
    content: doc.content,
    body: doc.body,
  };
}

function mapWorkspaceError(error: unknown): never {
  if (error instanceof Error && 'code' in error && error.code === 'WORKSPACE_DIRECTORY_CHANGED') {
    throw new ApiError(409, error.code);
  }
  if (error instanceof WorkspaceDirectoryUnavailableError) {
    throw new ApiError(503, error.code, {}, true);
  }
  if (error instanceof WorkspaceDocConflictError) {
    throw new ApiError(409, 'WORKSPACE_DOC_CONFLICT', {
      path: error.path,
      expected_sha256: error.expectedSha256,
      current_sha256: error.currentSha256,
    });
  }
  if (error instanceof WorkspaceDocNotFoundError) {
    throw new ApiError(404, 'NOT_FOUND', { path: error.path });
  }
  if (error instanceof WorkspaceDocPathError) {
    throw new ApiError(422, 'UNPROCESSABLE', { reason: 'path', detail: error.message });
  }
  throw error;
}

function assertExpectedDirectory(workspace: MarkdownWorkspaceStore, expected: string | null | undefined): void {
  if (expected !== undefined && expected !== null && expected !== workspace.workspaceDir) {
    throw new ApiError(409, 'WORKSPACE_DIRECTORY_CHANGED');
  }
}

export function mountWorkspaceDocRoutes(app: Hono, ready: () => { workspace: MarkdownWorkspaceStore }): void {
  app.get('/api/v1/workspace/docs', (c) => handle(c, async () => {
    await requireSession(c.req.raw);
    const { workspace } = ready();
    const query = new URL(c.req.url).searchParams;
    const kind = parseOptionalKind(query.get('kind') ?? undefined);
    const prefix = query.get('prefix') ?? undefined;
    try {
      const identity = workspace.workspaceIdentity;
      const docs = workspace.listDocs({ kind, prefix: prefix || undefined }).map(serializeMeta);
      if (identity !== workspace.workspaceIdentity) throw new ApiError(409, 'WORKSPACE_DIRECTORY_CHANGED');
      return c.json({
        workspace_dir: workspace.workspaceDir,
        workspace_identity: identity,
        docs,
      });
    } catch (error) {
      mapWorkspaceError(error);
    }
  }));

  app.get('/api/v1/workspace/doc', (c) => handle(c, async () => {
    await requireSession(c.req.raw);
    const { workspace } = ready();
    const query = new URL(c.req.url).searchParams;
    const path = query.get('path');
    if (!path) throw new ApiError(422, 'UNPROCESSABLE', { reason: 'path' });
    assertExpectedDirectory(workspace, query.get('workspace_dir'));
    try {
      const doc = workspace.readDoc(path, query.get('workspace_identity') ?? undefined);
      return c.json(serializeDoc(doc));
    } catch (error) {
      mapWorkspaceError(error);
    }
  }));

  app.put('/api/v1/workspace/doc', (c) => handle(c, async () => {
    assertWriteOrigin(c.req.raw);
    await requireSession(c.req.raw);
    const raw = await readJson(c.req.raw);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ApiError(422, 'UNPROCESSABLE', { reason: 'body' });
    }
    const payload = raw as Record<string, unknown>;
    if (typeof payload.path !== 'string' || typeof payload.content !== 'string') {
      throw new ApiError(422, 'UNPROCESSABLE', { reason: 'schema' });
    }
    if (payload.expected_sha256 !== undefined && payload.expected_sha256 !== null && typeof payload.expected_sha256 !== 'string') {
      throw new ApiError(422, 'UNPROCESSABLE', { reason: 'expected_sha256' });
    }
    if (payload.workspace_dir !== undefined && typeof payload.workspace_dir !== 'string') {
      throw new ApiError(422, 'UNPROCESSABLE', { reason: 'workspace_dir' });
    }
    if (payload.workspace_identity !== undefined && typeof payload.workspace_identity !== 'string') {
      throw new ApiError(422, 'UNPROCESSABLE', { reason: 'workspace_identity' });
    }
    const { workspace } = ready();
    assertExpectedDirectory(workspace, payload.workspace_dir);
    try {
      const saved = workspace.writeDoc({
        path: payload.path,
        content: payload.content,
        expectedSha256: payload.expected_sha256 as string | null | undefined,
        expectedIdentity: payload.workspace_identity,
      });
      return c.json(serializeDoc(saved));
    } catch (error) {
      mapWorkspaceError(error);
    }
  }));

  app.delete('/api/v1/workspace/doc', (c) => handle(c, async () => {
    assertWriteOrigin(c.req.raw);
    await requireSession(c.req.raw);
    const { workspace } = ready();
    const query = new URL(c.req.url).searchParams;
    const path = query.get('path');
    if (!path) throw new ApiError(422, 'UNPROCESSABLE', { reason: 'path' });
    const expectedSha256 = query.get('expected_sha256');
    assertExpectedDirectory(workspace, query.get('workspace_dir'));
    try {
      return c.json(workspace.deleteDoc({ path, expectedSha256, expectedIdentity: query.get('workspace_identity') ?? undefined }));
    } catch (error) {
      mapWorkspaceError(error);
    }
  }));

  app.get('/api/v1/workspace/search', (c) => handle(c, async () => {
    await requireSession(c.req.raw);
    const { workspace } = ready();
    const query = new URL(c.req.url).searchParams;
    const q = query.get('q') ?? '';
    const kind = parseOptionalKind(query.get('kind') ?? undefined);
    const limit = parseOptionalLimit(query.get('limit') ?? undefined, 20);
    try {
      const results = workspace.searchDocs({ query: q, kind, limit });
      return c.json({ query: q, results });
    } catch (error) {
      mapWorkspaceError(error);
    }
  }));

  app.post('/api/v1/workspace/diff', (c) => handle(c, async () => {
    assertWriteOrigin(c.req.raw);
    await requireSession(c.req.raw);
    const { workspace } = ready();
    const raw = await readJson(c.req.raw);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ApiError(422, 'UNPROCESSABLE', { reason: 'body' });
    }
    const payload = raw as Record<string, unknown>;
    if (typeof payload.base !== 'string' || typeof payload.incoming !== 'string') {
      throw new ApiError(422, 'UNPROCESSABLE', { reason: 'schema' });
    }
    const path = typeof payload.path === 'string' && payload.path.trim() ? payload.path.trim() : undefined;
    let current = typeof payload.current === 'string' ? payload.current : undefined;
    if (current === undefined) {
      if (!path) throw new ApiError(422, 'UNPROCESSABLE', { reason: 'current_or_path_required' });
      try {
        current = workspace.readDoc(path).content;
      } catch (error) {
        if (error instanceof WorkspaceDocNotFoundError) current = '';
        else mapWorkspaceError(error);
      }
    }
    const diff = computeThreeWayDiff({
      base: payload.base,
      current,
      incoming: payload.incoming,
    });
    return c.json({
      path: path ?? null,
      has_conflicts: diff.hasConflicts,
      merged: diff.merged,
      hunks: diff.hunks,
      stats: {
        unchanged: diff.stats.unchanged,
        incoming_only: diff.stats.incomingOnly,
        local_only: diff.stats.localOnly,
        conflicts: diff.stats.conflicts,
      },
    });
  }));

  app.post('/api/v1/workspace/sync', (c) => handle(c, async () => {
    assertWriteOrigin(c.req.raw);
    await requireSession(c.req.raw);
    const { workspace } = ready();
    try {
      return c.json(workspace.syncAll());
    } catch (error) {
      mapWorkspaceError(error);
    }
  }));
}
