import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { startLocalServer, type LocalServerHandle } from '../../apps/service/src/server.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cookieHeader(response: Response): string {
  const match = response.headers.get('set-cookie')?.match(/patrick_session=([^;]+)/);
  if (!match?.[1]) throw new Error('SESSION_COOKIE_MISSING');
  return `patrick_session=${match[1]}`;
}

test('HTTP /api/v1/workspace/* routes enforce auth/origin, CRUD, optimistic conflict 409, FTS5 search, 3-way diff, and sync', async () => {
  const dataDir = tempDir('patrick-ws-api-');
  const workspaceDir = join(dataDir, 'workspace');
  const server: LocalServerHandle = await startLocalServer({
    port: 0,
    dataDir,
    workspaceDir,
    webDistDir: null,
    hub: 'disabled',
    feishu: false,
  });
  cleanups.push(() => server.close());

  const unauth = await fetch(`${server.url}/api/v1/workspace/docs`);
  expect(unauth.status).toBe(401);

  const sessionRes = await fetch(`${server.url}/api/v1/session/local`, {
    method: 'POST',
    headers: { origin: server.origin, 'content-type': 'application/json' },
    body: '{}',
  });
  expect(sessionRes.status).toBe(200);
  const cookie = cookieHeader(sessionRes);
  const confirmRes = await fetch(`${server.url}/api/v1/session/local/confirm`, {
    method: 'POST',
    headers: { origin: server.origin, cookie, 'content-type': 'application/json' },
    body: '{}',
  });
  expect(confirmRes.status).toBe(200);

  const authHeaders = { origin: server.origin, cookie, 'content-type': 'application/json' };

  const put1 = await fetch(`${server.url}/api/v1/workspace/doc`, {
    method: 'PUT',
    headers: authHeaders,
    body: JSON.stringify({
      path: 'standards/api-design.md',
      content: '---\ntitle: API 设计规范\ntags: [http, zod]\n---\n\n# API 设计规范\n\n所有写请求校验 Origin 与幂等键。\n',
      expected_sha256: null,
    }),
  });
  expect(put1.status).toBe(200);
  const saved1 = await put1.json() as { path: string; sha256: string; kind: string; title: string };
  expect(saved1).toMatchObject({
    path: 'standards/api-design.md',
    kind: 'standard',
    title: 'API 设计规范',
  });

  const listRes = await fetch(`${server.url}/api/v1/workspace/docs?kind=standard`, {
    headers: { cookie },
  });
  expect(listRes.status).toBe(200);
  const listed = await listRes.json() as { workspace_dir: string; docs: Array<{ path: string }> };
  expect(listed.docs.map((d) => d.path)).toEqual(['standards/api-design.md']);

  const readRes = await fetch(`${server.url}/api/v1/workspace/doc?path=standards/api-design.md`, {
    headers: { cookie },
  });
  expect(readRes.status).toBe(200);
  expect((await readRes.json() as { content: string }).content).toContain('幂等键');

  const conflictRes = await fetch(`${server.url}/api/v1/workspace/doc`, {
    method: 'PUT',
    headers: authHeaders,
    body: JSON.stringify({
      path: 'standards/api-design.md',
      content: '# stale',
      expected_sha256: 'deadbeef'.repeat(8),
    }),
  });
  expect(conflictRes.status).toBe(409);
  expect((await conflictRes.json() as { code: string }).code).toBe('WORKSPACE_DOC_CONFLICT');

  const searchRes = await fetch(`${server.url}/api/v1/workspace/search?q=${encodeURIComponent('幂等键')}`, {
    headers: { cookie },
  });
  expect(searchRes.status).toBe(200);
  const searchJson = await searchRes.json() as { results: Array<{ path: string }> };
  expect(searchJson.results.map((r) => r.path)).toEqual(['standards/api-design.md']);

  const diffRes = await fetch(`${server.url}/api/v1/workspace/diff`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      base: '---\ntitle: API 设计规范\n---\n\nline a\nline b\n',
      current: '---\ntitle: API 设计规范 (本地)\n---\n\nline a\nline b\n',
      incoming: '---\ntitle: API 设计规范\n---\n\nline a\nline b (候选更新)\n',
    }),
  });
  expect(diffRes.status).toBe(200);
  const diffJson = await diffRes.json() as { has_conflicts: boolean; merged: string };
  expect(diffJson.has_conflicts).toBe(false);
  expect(diffJson.merged).toContain('(本地)');
  expect(diffJson.merged).toContain('(候选更新)');

  writeFileSync(join(workspaceDir, 'knowledge', 'external.md'), '# External Disk Note\n\nCreated directly on disk.\n');
  const syncRes = await fetch(`${server.url}/api/v1/workspace/sync`, {
    method: 'POST',
    headers: authHeaders,
    body: '{}',
  });
  expect(syncRes.status).toBe(200);
  expect((await syncRes.json() as { synced: number }).synced).toBeGreaterThanOrEqual(1);

  const delRes = await fetch(
    `${server.url}/api/v1/workspace/doc?path=${encodeURIComponent('standards/api-design.md')}&expected_sha256=${saved1.sha256}`,
    { method: 'DELETE', headers: { origin: server.origin, cookie } },
  );
  expect(delRes.status).toBe(200);

  const afterDel = await fetch(`${server.url}/api/v1/workspace/doc?path=standards/api-design.md`, {
    headers: { cookie },
  });
  expect(afterDel.status).toBe(404);
});
