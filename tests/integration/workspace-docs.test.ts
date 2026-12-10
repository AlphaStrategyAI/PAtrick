import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { openDatabase } from '@patrick/storage';
import { afterEach, expect, test } from 'vitest';
import { startLocalServer, type LocalServerHandle, type LocalServerOptions } from '../../apps/service/src/server.js';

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

async function startWorkspaceServer(dataDir: string, options: LocalServerOptions = {}) {
  const server = await startLocalServer({
    port: 0, dataDir, webDistDir: null, hub: 'disabled', feishu: false, env: {}, ...options,
  });
  cleanups.push(() => server.close());
  return server;
}

async function workspaceClient(server: LocalServerHandle) {
  const session = await fetch(`${server.url}/api/v1/session/local`, {
    method: 'POST', headers: { origin: server.origin },
  });
  expect(session.status).toBe(200);
  const headers = { cookie: cookieHeader(session), origin: server.origin, 'content-type': 'application/json' };
  const request = (path: string, init?: RequestInit) => fetch(`${server.url}/api/v1/${path}`, { headers, ...init });
  const put = (path: string, body: unknown) => request(path, { method: 'PUT', body: JSON.stringify(body) });
  return { request, put, headers };
}

async function expectWorkspaceError(response: Response, status: number, code: string, reason?: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ code, ...(reason && { params: { reason } }) });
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
    env: {},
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
  // The watcher may have indexed the file before the manual request.
  expect(await syncRes.json()).toMatchObject({ total: 2, removed: 0 });
  const externalSearch = await fetch(`${server.url}/api/v1/workspace/search?q=directly`, { headers: { cookie } });
  expect(externalSearch.status).toBe(200);
  expect(await externalSearch.json()).toMatchObject({ results: [{ path: 'knowledge/external.md' }] });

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

test('switches and persists the active directory, rejects stale document requests, and restores the original files', async () => {
  const dataDir = tempDir('patrick-ws-setting-');
  const root = tempDir('patrick-ws-custom-');
  const directory = join(realpathSync(root), 'Markdown notes');
  const alias = join(root, 'alias');
  mkdirSync(directory);
  symlinkSync(directory, alias, 'dir');
  const docPath = 'shared.md';
  writeFileSync(join(directory, docPath), '# Custom original');

  const server = await startWorkspaceServer(dataDir, { env: { PATRICK_WORKSPACE_DIR: '' } });
  const client = await workspaceClient(server);
  const defaultDirectory = join(dataDir, 'workspace');
  const defaultSetting = { directory: defaultDirectory, configured_directory: null, editable: true, available: true };
  const before = await client.request('setup/workspace');
  expect(before.status).toBe(200);
  expect(await before.json()).toEqual(defaultSetting);
  const initial = await client.put('workspace/doc', { path: docPath, content: '# Default original', expected_sha256: null });
  expect(initial.status).toBe(200);
  const { sha256 } = await initial.json() as { sha256: string };

  const selected = await client.put('setup/workspace', { directory: alias });
  const customSetting = { directory, configured_directory: directory, editable: true, available: true };
  expect(selected.status).toBe(200);
  expect(await selected.json()).toEqual(customSetting);
  const docs = await client.request('workspace/docs');
  expect(await docs.json()).toMatchObject({ workspace_dir: directory, docs: [{ path: docPath, title: 'Custom original' }] });
  const search = await client.request('workspace/search?q=Custom');
  expect(await search.json()).toMatchObject({ results: [{ path: docPath }] });

  const staleQuery = new URLSearchParams({ path: docPath, workspace_dir: defaultDirectory });
  await expectWorkspaceError(await client.request(`workspace/doc?${staleQuery}`), 409, 'WORKSPACE_DIRECTORY_CHANGED');
  await expectWorkspaceError(await client.request(`workspace/doc?${staleQuery}`, { method: 'DELETE' }), 409, 'WORKSPACE_DIRECTORY_CHANGED');
  await expectWorkspaceError(await client.put('workspace/doc', {
    path: docPath, workspace_dir: defaultDirectory, content: '# Stale edit', expected_sha256: sha256,
  }), 409, 'WORKSPACE_DIRECTORY_CHANGED');
  await expectWorkspaceError(await client.put('workspace/doc', {
    path: 'new.md', workspace_dir: defaultDirectory, content: '# Stale draft', expected_sha256: null,
  }), 409, 'WORKSPACE_DIRECTORY_CHANGED');
  expect(existsSync(join(directory, 'new.md'))).toBe(false);
  expect(readFileSync(join(directory, docPath), 'utf8')).toBe('# Custom original');
  expect(readFileSync(join(defaultDirectory, docPath), 'utf8')).toBe('# Default original');

  await server.close();
  const restarted = await workspaceClient(await startWorkspaceServer(dataDir));
  expect(await (await restarted.request('setup/workspace')).json()).toEqual(customSetting);
  const updated = await restarted.put('workspace/doc', { path: docPath, workspace_dir: directory, content: '# Custom edit' });
  expect(updated.status).toBe(200);
  const restored = await restarted.put('setup/workspace', { directory: null });
  expect(restored.status).toBe(200);
  expect(await restored.json()).toEqual(defaultSetting);
  expect(await (await restarted.request('workspace/doc?path=shared.md')).json()).toMatchObject({ content: '# Default original' });
  expect(readFileSync(join(directory, docPath), 'utf8')).toBe('# Custom edit');
});

test('drafts stay bound to the original directory when a replacement takes its path', async () => {
  const dataDir = tempDir('patrick-ws-identity-');
  const directory = join(realpathSync(dataDir), 'active');
  const original = join(dataDir, 'original');
  const replacement = join(dataDir, 'replacement');
  const path = 'shared.md';
  const content = '# Same original content';
  for (const dir of [directory, replacement]) {
    mkdirSync(dir);
    writeFileSync(join(dir, path), content);
  }
  expect(statSync(directory, { bigint: true }).ino).not.toBe(statSync(replacement, { bigint: true }).ino);

  const { request, put } = await workspaceClient(await startWorkspaceServer(dataDir, { workspaceDir: directory }));
  const initial = await request('workspace/docs');
  expect(initial.status).toBe(200);
  const listed = await initial.json() as { workspace_dir: string; workspace_identity: string; docs: Array<{ sha256: string }> };
  const binding = { workspace_dir: listed.workspace_dir, workspace_identity: listed.workspace_identity };
  const expected_sha256 = listed.docs[0]!.sha256;
  const docUrl = `workspace/doc?${new URLSearchParams({ path, ...binding, expected_sha256 })}`;

  renameSync(directory, original);
  await expectWorkspaceError(await request(docUrl), 503, 'WORKSPACE_DIRECTORY_UNAVAILABLE');
  renameSync(replacement, directory);

  await expectWorkspaceError(await request(docUrl), 409, 'WORKSPACE_DIRECTORY_CHANGED');
  await expectWorkspaceError(await put('workspace/doc', {
    path, ...binding, content: '# Edited draft', expected_sha256,
  }), 409, 'WORKSPACE_DIRECTORY_CHANGED');
  await expectWorkspaceError(await request(docUrl, { method: 'DELETE' }), 409, 'WORKSPACE_DIRECTORY_CHANGED');
  await expectWorkspaceError(await put('workspace/doc', {
    path: 'new.md', ...binding, content: '# New draft', expected_sha256: null,
  }), 409, 'WORKSPACE_DIRECTORY_CHANGED');
  expect(readFileSync(join(directory, path), 'utf8')).toBe(content);
  expect(existsSync(join(directory, 'new.md'))).toBe(false);

  expect(binding.workspace_identity).toEqual(expect.any(String));
  const next = await (await request('workspace/docs')).json() as typeof listed;
  expect(next).toMatchObject({ workspace_dir: directory, workspace_identity: expect.any(String), docs: [{ sha256: expected_sha256 }] });
  expect(next.workspace_identity).not.toBe(binding.workspace_identity);
  const legacyUrl = `workspace/doc?${new URLSearchParams({ path, workspace_dir: directory })}`;
  expect(await (await request(legacyUrl)).json()).toMatchObject({ content });

  renameSync(directory, replacement);
  renameSync(original, directory);
  expect(await (await request('workspace/docs')).json()).toMatchObject(binding);
  const saved = await put('workspace/doc', { path, ...binding, content: '# Recovered draft', expected_sha256 });
  expect(saved.status).toBe(200);
  expect(readFileSync(join(directory, path), 'utf8')).toBe('# Recovered draft');
  expect(readFileSync(join(replacement, path), 'utf8')).toBe(content);
});

test('directory settings require a session, owner permission and write Origin, and reject invalid roots without switching', async () => {
  const dataDir = tempDir('patrick-ws-policy-');
  const directory = tempDir('patrick-ws-candidate-');
  const server = await startWorkspaceServer(dataDir);
  const client = await workspaceClient(server);
  const { request, put, headers } = client;
  const current = await (await request('setup/workspace')).json();
  await expectWorkspaceError(await request('setup/workspace', { headers: {} }), 401, 'UNAUTHENTICATED');
  await expectWorkspaceError(await request('setup/workspace', {
    method: 'PUT', headers: { ...headers, origin: 'https://other.example' }, body: JSON.stringify({ directory }),
  }), 403, 'FORBIDDEN', 'origin');

  const outsideStandard = tempDir('patrick-ws-outside-');
  symlinkSync(outsideStandard, join(directory, 'standards'), 'dir');
  const protectedAlias = join(directory, 'credentials-link');
  symlinkSync(join(dataDir, 'credentials'), protectedAlias, 'dir');
  const invalidCases = [
    { directory: 'relative', reason: 'directory_not_absolute' },
    { directory: parse(dataDir).root, reason: 'directory_protected' },
    { directory: dirname(dataDir), reason: 'directory_protected' },
    { directory: dataDir, reason: 'directory_protected' },
    { directory: protectedAlias, reason: 'directory_protected' },
    { directory: join(dataDir, 'patrick.db'), reason: 'directory_protected' },
    { directory: join(directory, 'missing'), reason: 'directory_unavailable' },
    { directory, reason: 'directory_unavailable' },
  ];
  await expectWorkspaceError(await put('setup/workspace', {}), 422, 'UNPROCESSABLE', 'directory');
  for (const invalid of invalidCases) {
    await expectWorkspaceError(await put('setup/workspace', { directory: invalid.directory }), 422, 'UNPROCESSABLE', invalid.reason);
  }
  expect(await (await request('setup/workspace')).json()).toEqual(current);
  expect(existsSync(join(outsideStandard, 'candidates'))).toBe(false);
  expect(existsSync(join(directory, 'missing'))).toBe(false);
  const db = openDatabase(server.databasePath);
  try {
    expect(db.prepare("SELECT 1 FROM local_runtime_settings WHERE setting_key = 'markdown_workspace_directory'").get()).toBeUndefined();
    db.prepare("UPDATE caller_scopes SET revoked_at = ? WHERE caller_id = 'web' AND permission = 'owner'").run(new Date().toISOString());
  } finally {
    db.close();
  }
  expect(await (await request('setup/workspace')).json()).toMatchObject({ editable: false });
  await expectWorkspaceError(await put('setup/workspace', { directory: null }), 403, 'FORBIDDEN', 'permission');
});

test('a missing configured directory stays selected across restarts and returns 503 until its index is rebuilt', async () => {
  const dataDir = tempDir('patrick-ws-offline-');
  const parent = realpathSync(tempDir('patrick-ws-volume-'));
  const directory = join(parent, 'active');
  const offline = join(parent, 'offline');
  const substitute = join(parent, 'substitute');
  mkdirSync(directory);
  mkdirSync(substitute);
  const server = await startWorkspaceServer(dataDir);
  const client = await workspaceClient(server);
  expect((await client.put('setup/workspace', { directory })).status).toBe(200);
  expect((await client.put('workspace/doc', { path: 'old.md', content: '# Old cached original' })).status).toBe(200);

  renameSync(directory, offline);
  symlinkSync(substitute, directory, 'dir');
  await expectWorkspaceError(await client.put('workspace/doc', {
    path: 'new.md', content: '# Must stay unsaved', workspace_dir: directory,
  }), 503, 'WORKSPACE_DIRECTORY_UNAVAILABLE');
  expect(existsSync(join(substitute, 'new.md'))).toBe(false);
  rmSync(directory);
  const unavailable = { directory, configured_directory: directory, editable: true, available: false };
  expect(await (await client.request('setup/workspace')).json()).toEqual(unavailable);
  await expectWorkspaceError(await client.request('workspace/docs'), 503, 'WORKSPACE_DIRECTORY_UNAVAILABLE');
  await expectWorkspaceError(await client.request('workspace/search?q=cached'), 503, 'WORKSPACE_DIRECTORY_UNAVAILABLE');
  await expectWorkspaceError(await client.request('workspace/doc?path=old.md'), 503, 'WORKSPACE_DIRECTORY_UNAVAILABLE');
  await expectWorkspaceError(await client.request('workspace/doc?path=old.md', { method: 'DELETE' }), 503, 'WORKSPACE_DIRECTORY_UNAVAILABLE');
  await expectWorkspaceError(await client.request('workspace/sync', { method: 'POST' }), 503, 'WORKSPACE_DIRECTORY_UNAVAILABLE');
  expect(existsSync(directory)).toBe(false);
  expect(existsSync(join(dataDir, 'workspace', 'new.md'))).toBe(false);
  expect(readFileSync(join(offline, 'old.md'), 'utf8')).toBe('# Old cached original');

  await server.close();
  const restarted = await workspaceClient(await startWorkspaceServer(dataDir));
  expect(await (await restarted.request('setup/workspace')).json()).toEqual(unavailable);
  await expectWorkspaceError(await restarted.request('workspace/docs'), 503, 'WORKSPACE_DIRECTORY_UNAVAILABLE');
  expect(existsSync(directory)).toBe(false);

  rmSync(join(offline, 'old.md'));
  writeFileSync(join(offline, 'restored.md'), '# Recovered directory');
  renameSync(offline, directory);
  expect(await (await restarted.request('setup/workspace')).json()).toEqual({ ...unavailable, available: true });
  expect(await (await restarted.request('workspace/docs')).json()).toMatchObject({
    workspace_dir: directory, docs: [{ path: 'restored.md' }],
  });
  expect(await (await restarted.request('workspace/search?q=cached')).json()).toMatchObject({ results: [] });
});

test('startup directory arguments override environment and saved settings, and hardened servers omit the settings route', async () => {
  const dataDir = tempDir('patrick-ws-override-');
  const configuredDirectory = realpathSync(tempDir('patrick-ws-saved-'));
  const envDirectory = join(realpathSync(tempDir('patrick-ws-env-')), 'new', 'workspace');
  const explicitDirectory = join(realpathSync(tempDir('patrick-ws-explicit-')), 'new', 'workspace');
  const server = await startWorkspaceServer(dataDir);
  expect((await (await workspaceClient(server)).put('setup/workspace', { directory: configuredDirectory })).status).toBe(200);
  await server.close();

  const env = { PATRICK_WORKSPACE_DIR: envDirectory };
  const envServer = await startWorkspaceServer(dataDir, { env });
  const envClient = await workspaceClient(envServer);
  expect(await (await envClient.request('setup/workspace')).json()).toEqual({
    directory: envDirectory, configured_directory: configuredDirectory, editable: false, available: true,
  });
  await expectWorkspaceError(await envClient.put('setup/workspace', { directory: null }), 409, 'CONFLICT', 'directory_managed_by_startup');
  await envServer.close();

  const explicitServer = await startWorkspaceServer(dataDir, { env, workspaceDir: explicitDirectory });
  const explicitClient = await workspaceClient(explicitServer);
  expect(await (await explicitClient.request('setup/workspace')).json()).toEqual({
    directory: explicitDirectory, configured_directory: configuredDirectory, editable: false, available: true,
  });
  await explicitServer.close();

  const hardened = await startWorkspaceServer(dataDir, { profile: 'hardened', origin: 'https://patrick.example.test' });
  const hidden = await fetch(`${hardened.url}/api/v1/setup/workspace`);
  expect(hidden.status).toBe(404);
});

test('keeps an existing safe default symlink and rejects a protected target on retarget or restart', async () => {
  const dataDir = tempDir('patrick-ws-linked-default-');
  const directory = join(dataDir, 'workspace');
  const notes = tempDir('patrick-ws-linked-notes-');
  const custom = tempDir('patrick-ws-linked-custom-');
  symlinkSync(notes, directory, 'dir');
  writeFileSync(join(notes, 'original.md'), '# Linked original');

  const server = await startWorkspaceServer(dataDir);
  const client = await workspaceClient(server);
  const defaultSetting = { directory, configured_directory: null, available: true, editable: true };
  expect(await (await client.request('setup/workspace')).json()).toEqual(defaultSetting);
  expect((await client.put('setup/workspace', { directory: custom })).status).toBe(200);
  expect(await (await client.put('setup/workspace', { directory: null })).json()).toEqual(defaultSetting);
  expect(await (await client.request('workspace/doc?path=original.md')).json()).toMatchObject({ content: '# Linked original' });

  rmSync(directory);
  symlinkSync(join(dataDir, 'credentials'), directory, 'dir');
  const unavailable = { ...defaultSetting, available: false };
  expect(await (await client.request('setup/workspace')).json()).toEqual(unavailable);
  await expectWorkspaceError(await client.put('workspace/doc', {
    path: 'new.md', content: '# Must stay unsaved', workspace_dir: directory,
  }), 503, 'WORKSPACE_DIRECTORY_UNAVAILABLE');
  expect(existsSync(join(notes, 'new.md'))).toBe(false);
  await server.close();

  const restarted = await workspaceClient(await startWorkspaceServer(dataDir));
  expect(await (await restarted.request('setup/workspace')).json()).toEqual(unavailable);
  await expectWorkspaceError(await restarted.request('workspace/docs'), 503, 'WORKSPACE_DIRECTORY_UNAVAILABLE');
  expect(existsSync(join(dataDir, 'credentials', 'knowledge'))).toBe(false);
});

test('restores the current safe default symlink while a custom directory is active', async () => {
  const dataDir = tempDir('patrick-ws-restore-linked-default-');
  const directory = join(dataDir, 'workspace');
  const original = tempDir('patrick-ws-old-default-');
  const replacement = tempDir('patrick-ws-new-default-');
  const custom = tempDir('patrick-ws-selected-');
  symlinkSync(original, directory, 'dir');
  writeFileSync(join(original, 'old.md'), '# Previous default');
  writeFileSync(join(replacement, 'new.md'), '# Current default');

  const server = await startWorkspaceServer(dataDir);
  const client = await workspaceClient(server);
  expect((await client.put('setup/workspace', { directory: custom })).status).toBe(200);
  rmSync(directory);
  symlinkSync(join(dataDir, 'credentials'), directory, 'dir');
  await expectWorkspaceError(await client.put('setup/workspace', { directory: null }), 422, 'UNPROCESSABLE', 'directory_unavailable');
  expect(await (await client.request('setup/workspace')).json()).toMatchObject({ directory: realpathSync(custom) });

  rmSync(directory);
  symlinkSync(replacement, directory, 'dir');
  const restored = await client.put('setup/workspace', { directory: null });
  expect(restored.status).toBe(200);
  expect(await restored.json()).toEqual({ directory, configured_directory: null, available: true, editable: true });
  expect(await (await client.request('workspace/doc?path=new.md')).json()).toMatchObject({ content: '# Current default' });
  expect(readFileSync(join(original, 'old.md'), 'utf8')).toBe('# Previous default');
});
