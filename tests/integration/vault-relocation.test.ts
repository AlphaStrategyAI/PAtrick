import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Json } from '@patrick/contracts';
import { settingsControlSchema, settingsReceiptSchema, settingsValidationSchema, vaultInitResultSchema } from '@patrick/contracts/resources';
import { createBlobStore, openDatabase, type SqliteDatabase } from '@patrick/storage';
import { afterEach, expect, test, vi } from 'vitest';
import { admitLocalRecoveryGate } from '../../apps/service/src/local-bootstrap.js';
import { startLocalServer } from '../../apps/service/src/server.js';
import { ApiClient } from '../../apps/web/src/api/client.js';
import { connectVault, pinVaultLocation, requireVault } from '../../packages/integrations/vault/connection.js';
import { INDEX_PATH, indexSeedProof, readIndexFile, SEED_PROOF_PATH } from '../../packages/integrations/vault/index-proof.js';
import { PROJECTION_BATCH_FILES, projectVault } from '../../packages/integrations/vault/projector.js';
import { readVault } from '../../packages/integrations/vault/reader.js';
import { reconcileConnectedVaults } from '../../packages/integrations/vault/reconciliation.js';

const probes = vi.hoisted(() => ({
  afterAccess: undefined as ((path: string) => void) | undefined,
  beforeLstat: undefined as ((path: string) => Promise<void>) | undefined,
  beforeLink: undefined as ((destination: string) => Promise<void>) | undefined,
}));
vi.mock('node:fs/promises', async (load) => {
  const fs = await load<typeof import('node:fs/promises')>();
  return { ...fs,
    async access(path: Parameters<typeof fs.access>[0], mode?: number) {
      await fs.access(path, mode);
      if (typeof path === 'string') probes.afterAccess?.(path);
    },
    async lstat(...args: Parameters<typeof fs.lstat>) {
      if (typeof args[0] === 'string') await probes.beforeLstat?.(args[0]);
      return fs.lstat(...args);
    },
    async link(...args: Parameters<typeof fs.link>) {
      if (typeof args[1] === 'string') await probes.beforeLink?.(args[1]);
      return fs.link(...args);
    },
  };
});

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  probes.afterAccess = undefined;
  probes.beforeLstat = undefined;
  probes.beforeLink = undefined;
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const device = 'registered-desktop';
const domain = 'personal';
const originalNote = '知识笔记/原稿.md';
const replacementNote = '知识笔记/新原稿.md';

function command(payload: Json, expected_revision: number) {
  return { payload, expected_revision, client_request_id: crypto.randomUUID() };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function prepareChange(api: ApiClient, draft: Json, revision: number) {
  const proof = settingsValidationSchema.parse((await api.submit('validateSettings', {}, command(draft, revision)) as { data: unknown }).data);
  expect(proof.valid).toBe(true);
  const { challenge_id } = await api.write('createAuthChallenge', {}, { rp_id: '127.0.0.1' }) as { challenge_id: string };
  const { data } = await api.submit('prepareSettingsControl', {}, command({ draft, validation_id: proof.validation_id, challenge_id }, revision)) as { data: unknown };
  const staged = settingsControlSchema.parse(data);
  const control = await api.command('confirmControlProposal', { id: staged.proposal_id }, command({
    proposal_hash: staged.proposal_hash, challenge_id,
  }, staged.base_revision));
  const { control_receipt_id } = (await api.read('getCommand', { id: control.command_id })).data as { control_receipt_id: string };
  const request = command({ draft, validation_id: proof.validation_id, control_receipt_id }, revision);
  return async () => {
    const applied = await api.command('applySettingsChanges', {}, request);
    return settingsReceiptSchema.parse((await api.read('getSettingsChange', { id: applied.command_id })).data);
  };
}

async function desk({ kit = false, worker = false } = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'patrick-vault-relocation-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const original = join(root, 'original-volume', 'vault');
  const replacement = join(root, 'replacement');
  const dataDir = join(root, 'data');
  for (const folder of [original, replacement]) mkdirSync(join(folder, '知识笔记'), { recursive: true });
  let time = Date.now();
  const now = () => new Date(time);
  const server = await startLocalServer({ port: 0, dataDir, webDistDir: null, feishu: false, env: {}, now,
    ...(worker ? {} : { appOptions: { vaultReconciliation: undefined } }) });
  cleanup.push(() => server.close());
  const db = openDatabase(server.databasePath);
  cleanup.push(() => { db.close(); });
  expect(admitLocalRecoveryGate(db, domain)).toBe(true);
  let cookie = '';
  const api = new ApiClient(async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('origin', server.origin);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(new URL(String(input), server.url), { ...init, headers });
    cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    return response;
  });
  await api.enterLocalSession();
  api.authorize((await api.read('getSession')).scope);
  await api.confirmLocalSession();
  const init = await api.write('initVault', {}, { root_path: original, device_id: device, initialize_kit: kit }) as { data: unknown };
  const { vault_id: id, config_revision: revision, kit_initialized } = vaultInitResultSchema.parse(init.data);
  expect(kit_initialized).toBe(kit);
  const confirm = await prepareChange(api, { operation: 'connect_vault', domain, target: id, input: { device_id: device } }, revision);
  expect(await confirm()).toMatchObject({ verified: true, applied_revision: revision });
  const saved = requireVault(db, id);
  return {
    api, db, now, root, original, replacement, saved, id, revision,
    advance(ms: number) { time += ms; },
    draft(rootPath = replacement, deviceId = device) {
      return { operation: 'change_vault', domain, target: id, input: { root_path: rootPath, device_id: deviceId } };
    },
    blobs: createBlobStore(join(dataDir, 'blobs')),
  };
}

function publishedBatchPath(root: string) {
  const index = readFileSync(join(root, INDEX_PATH), 'utf8');
  const batchName = /系统视图\/批次\/([^\n]+)/u.exec(index)?.[1];
  if (!batchName) throw new Error('MISSING_GENERATED_INDEX');
  return join(root, '系统视图/批次', batchName);
}

function publishedBatch(root: string) {
  const batch = publishedBatchPath(root);
  return PROJECTION_BATCH_FILES.map((path) => readFileSync(join(batch, path), 'utf8'));
}

async function reconcile(f: Awaited<ReturnType<typeof desk>>) {
  const onError = vi.fn();
  await reconcileConnectedVaults(f.db, f.blobs, { accountId: f.saved.account_id, domains: [domain], captureHost: hostname() },
    f.now().toISOString(), new AbortController().signal, onError);
  expect(onError).not.toHaveBeenCalled();
}

function pointer(db: SqliteDatabase) {
  return db.prepare("SELECT projection_revision FROM projection_pointers WHERE data_domain='personal' AND view_kind='standards'")
    .pluck().get();
}

test('a local Vault with the kit can change location and republishes an unchanged view at the new root', async () => {
  const f = await desk({ kit: true, worker: true });
  const settings = (await f.api.read('getSettings', { domain })).data as {
    groups: Array<{ id: string; operations: unknown[] }>;
  };
  expect(settings.groups.find((group) => group.id === 'materials')?.operations)
    .toContainEqual(expect.objectContaining({ operation: 'change_vault', registered: true }));

  writeFileSync(join(f.original, originalNote), '# Original work material\n');
  await vi.waitFor(() => expect(pointer(f.db)).toBe(1), { timeout: 8000 });
  const oldIndex = readFileSync(join(f.original, INDEX_PATH), 'utf8');
  const oldBatch = publishedBatch(f.original);
  writeFileSync(join(f.replacement, replacementNote), '---\nkind: standard\n---\n# Replacement work material\n');
  const alias = join(f.root, 'replacement-alias');
  symlinkSync(f.replacement, alias, 'dir');
  const apply = await prepareChange(f.api, f.draft(alias), f.revision);
  expect(requireVault(f.db, f.id)).toEqual(f.saved);
  expect(existsSync(join(f.replacement, INDEX_PATH))).toBe(false);

  const receipt = await apply();
  expect(receipt).toMatchObject({ phase: 'observed', applied_revision: f.revision + 1, verified: true });
  expect(await apply()).toEqual(receipt);
  const current = requireVault(f.db, f.id);
  expect(current).toMatchObject({ vault_id: f.id, source_id: f.saved.source_id, root_path: f.replacement,
    physical_root: f.replacement, status: 'connected', config_revision: f.revision + 1,
    connection_epoch: f.saved.connection_epoch + 1 });
  expect(current.root_identity).not.toBe(f.saved.root_identity);
  await vi.waitFor(() => expect(pointer(f.db)).toBe(2), { timeout: 8000 });
  expect((await f.api.read('getVaultConnection', { id: f.id })).data).toMatchObject({
    source_id: f.saved.source_id, root_identity: current.root_identity, config_revision: current.config_revision,
    status: 'connected', collection_status: 'ready', projection_status: 'ready',
  });
  expect(f.db.prepare('SELECT body_text FROM vault_documents WHERE vault_id=? AND relative_path=?')
    .get(f.id, replacementNote)).toEqual({ body_text: '# Replacement work material\n' });
  expect(publishedBatch(f.replacement)).toEqual(oldBatch);
  expect(publishedBatch(f.original)).toEqual(oldBatch);
  expect(readFileSync(join(f.original, INDEX_PATH), 'utf8')).toBe(oldIndex);
  expect(readFileSync(join(f.original, originalNote), 'utf8')).toBe('# Original work material\n');
  expect(existsSync(join(f.replacement, originalNote))).toBe(false);
}, 25_000);

test('a missing root, overlapping roots and a user index refuse validation with the original config saved', async () => {
  const f = await desk();
  const validate = async (path: string) => {
    const response = await f.api.submit('validateSettings', {}, command(f.draft(path), f.revision)) as { data: unknown };
    return settingsValidationSchema.parse(response.data);
  };
  await expect(f.api.submit('validateSettings', {}, command(f.draft(), f.revision + 1))).rejects.toMatchObject({ code: 'VALIDATION_STALE' });
  await expect(validate('relative')).rejects.toMatchObject({ code: 'UNPROCESSABLE', reason: 'settings_input' });
  expect((await validate(join(f.root, 'missing'))).valid).toBe(false);
  mkdirSync(join(f.replacement, '系统视图'));
  const index = join(f.replacement, INDEX_PATH);
  writeFileSync(index, '# Owner-maintained index\n');
  expect((await validate(f.replacement)).valid).toBe(false);
  expect(readFileSync(index, 'utf8')).toBe('# Owner-maintained index\n');

  const otherVault = join(f.root, 'other-vault');
  const nested = join(otherVault, 'nested');
  mkdirSync(nested, { recursive: true });
  await connectVault(f.db, { accountId: 'different-owner', deviceId: 'other', vaultId: 'foreign-vault', root: otherVault,
    domain, captureHost: hostname(), now: f.now().toISOString() });
  const alias = join(f.root, 'nested-alias');
  symlinkSync(nested, alias, 'dir');
  expect((await validate(alias)).valid).toBe(false);

  const clean = join(f.root, 'clean');
  mkdirSync(clean);
  // A stale registration on the saved root must also prevent relocation.
  f.db.prepare(`INSERT INTO source_configs VALUES ('foreign-source','different-owner','other','directory',?,?,'{}','[]',
    NULL,'manual','none',0,0,'paused',1,'1.0',?,?)`).run(f.original, f.original, f.now().toISOString(), f.now().toISOString());
  expect((await validate(clean)).valid).toBe(false);
  expect(requireVault(f.db, f.id)).toEqual(f.saved);
  await expect(f.api.submit('validateSettings', {}, command(f.draft(clean, 'unregistered'), f.revision)))
    .rejects.toMatchObject({ code: 'FORBIDDEN', reason: 'settings_target' });
});

test('replacing the confirmed physical directory invalidates the saved scope proof', async () => {
  const f = await desk();
  const apply = await prepareChange(f.api, f.draft(), f.revision);
  renameSync(f.replacement, join(f.root, 'displaced'));
  mkdirSync(f.replacement);
  await expect(apply()).rejects.toMatchObject({ code: 'VALIDATION_STALE' });
  expect(requireVault(f.db, f.id)).toEqual(f.saved);
});

test('an apply-time disk outage preserves the old configuration and allows a fresh confirmed retry', async () => {
  const f = await desk();
  const apply = await prepareChange(f.api, f.draft(), f.revision);
  probes.afterAccess = (path) => {
    if (path !== f.replacement) return;
    throw Object.assign(new Error('temporary disk failure'), { code: 'EIO' });
  };
  expect(await apply()).toMatchObject({ phase: 'observed', verified: false, applied_revision: null,
    issues: ['root_unavailable'], effects: [expect.objectContaining({ outcome: 'blocked' })] });
  expect(requireVault(f.db, f.id)).toEqual(f.saved);
  probes.afterAccess = undefined;
  const retry = await prepareChange(f.api, f.draft(), f.revision);
  expect(await retry()).toMatchObject({ phase: 'observed', verified: true, applied_revision: f.revision + 1 });
});

test.each(['expired', 'remapped', 'unmapped', 'overlap', 'user-index'] as const)('a late %s blocks relocation before saving', async (change) => {
  const f = await desk();
  const apply = await prepareChange(f.api, f.draft(), f.revision);
  probes.afterAccess = (path) => {
    if (path !== f.replacement) return;
    probes.afterAccess = undefined;
    if (change === 'expired') f.advance(120_001);
    if (change === 'remapped') f.db.prepare('UPDATE vault_clients SET mapping_revision=mapping_revision+1 WHERE vault_id=?').run(f.id);
    if (change === 'unmapped') f.db.prepare('DELETE FROM vault_clients WHERE vault_id=? AND device_id=?').run(f.id, device);
    if (change === 'overlap') f.db.prepare(`INSERT INTO source_configs VALUES ('racing-source','different-owner','other','directory',?,?,'{}','[]',
      NULL,'manual','none',0,0,'paused',1,'1.0',?,?)`).run(f.replacement, f.replacement, f.now().toISOString(), f.now().toISOString());
    if (change === 'user-index') {
      mkdirSync(join(f.replacement, '系统视图'));
      writeFileSync(join(f.replacement, INDEX_PATH), '# Index created during confirmation\n');
    }
  };
  expect(await apply()).toMatchObject({ phase: 'observed', verified: false, applied_revision: null,
    effects: [expect.objectContaining({ outcome: 'blocked' })] });
  expect(requireVault(f.db, f.id)).toEqual(f.saved);
  if (change === 'user-index') expect(readFileSync(join(f.replacement, INDEX_PATH), 'utf8')).toBe('# Index created during confirmation\n');
});

test('readback reports the saved revision when the newly saved directory goes offline', async () => {
  const f = await desk();
  const apply = await prepareChange(f.api, f.draft(), f.revision);
  probes.afterAccess = (path) => {
    if (path !== f.replacement || requireVault(f.db, f.id).config_revision === f.revision) return;
    probes.afterAccess = undefined;
    renameSync(f.replacement, join(f.root, 'offline'));
  };
  expect(await apply()).toMatchObject({ phase: 'observed', applied_revision: f.revision + 1, verified: false,
    effects: [expect.objectContaining({ outcome: 'applied' })] });
  expect(requireVault(f.db, f.id)).toMatchObject({ root_path: f.replacement, config_revision: f.revision + 1 });
  expect((await f.api.read('getVaultConnection', { id: f.id })).data).toMatchObject({
    status: 'degraded', collection_status: 'stopped', projection_status: 'missing',
  });
});

test.skipIf(process.geteuid?.() === 0).each(['', '系统视图', '知识笔记'])(
  'readback requires write permission at the newly saved root or output directory %j', async (relative) => {
    const f = await desk();
    mkdirSync(join(f.replacement, '系统视图'));
    const directory = join(f.replacement, relative);
    const apply = await prepareChange(f.api, f.draft(), f.revision);
    probes.afterAccess = (path) => {
      if (path !== f.replacement || requireVault(f.db, f.id).config_revision === f.revision) return;
      probes.afterAccess = undefined;
      chmodSync(directory, 0o500);
    };
    try {
      expect(await apply()).toMatchObject({ phase: 'observed', applied_revision: f.revision + 1, verified: false,
        effects: [expect.objectContaining({ outcome: 'applied' })] });
      expect(requireVault(f.db, f.id)).toMatchObject({ root_path: f.replacement, config_revision: f.revision + 1 });
    } finally { chmodSync(directory, 0o700); }
  },
);

test.each(['kit seed', 'published view'] as const)('a directory renamed by the owner keeps its attested %s eligible for relocation', async (kind) => {
  const f = await desk({ kit: kind === 'kit seed' });
  writeFileSync(join(f.original, originalNote), '# Saved original\n');
  if (kind === 'published view') {
    await reconcile(f);
    expect(pointer(f.db)).toBe(1);
  }
  const moved = join(f.root, 'owner-renamed-vault');
  renameSync(f.original, moved);
  const savedIndex = readFileSync(join(moved, INDEX_PATH), 'utf8');
  const apply = await prepareChange(f.api, f.draft(moved), f.revision);
  expect(await apply()).toMatchObject({ verified: true, applied_revision: f.revision + 1 });
  expect(requireVault(f.db, f.id)).toMatchObject({ root_path: moved, root_identity: f.saved.root_identity, source_id: f.saved.source_id });
  expect(readFileSync(join(moved, INDEX_PATH), 'utf8')).toBe(savedIndex);
  await reconcile(f);
  expect(pointer(f.db)).toBe(kind === 'published view' ? 2 : 1);
  expect(readFileSync(join(moved, originalNote), 'utf8')).toBe('# Saved original\n');
  expect((await f.api.read('getVaultConnection', { id: f.id })).data).toMatchObject({ projection_status: 'ready' });
});

test('relocation back accepts its exact historical index and refuses a hard link of it at a foreign root', async () => {
  const f = await desk();
  writeFileSync(join(f.original, originalNote), '# Saved original\n');
  await reconcile(f);
  const apply = await prepareChange(f.api, f.draft(), f.revision);
  expect(await apply()).toMatchObject({ verified: true, applied_revision: f.revision + 1 });
  await reconcile(f);
  expect(pointer(f.db)).toBe(2);
  const foreign = join(f.root, 'foreign-root');
  mkdirSync(join(foreign, '系统视图'), { recursive: true });
  linkSync(join(f.original, INDEX_PATH), join(foreign, INDEX_PATH));
  const validation = await f.api.submit('validateSettings', {}, command(f.draft(foreign), f.revision + 1)) as { data: unknown };
  expect(settingsValidationSchema.parse(validation.data).valid).toBe(false);
  const restore = await prepareChange(f.api, f.draft(f.original), f.revision + 1);
  const oldIndex = readFileSync(join(f.original, INDEX_PATH), 'utf8');
  expect(await restore()).toMatchObject({ verified: true, applied_revision: f.revision + 2 });
  expect(readFileSync(join(f.original, INDEX_PATH), 'utf8')).toBe(oldIndex);
  await reconcile(f);
  expect(pointer(f.db)).toBe(3);
  expect(readFileSync(join(foreign, INDEX_PATH), 'utf8')).toBe(oldIndex);
  expect(readFileSync(join(f.original, originalNote), 'utf8')).toBe('# Saved original\n');
});

test('only a registered physical Vault can attest a copied kit index for relocation', async () => {
  const f = await desk({ kit: true });
  const foreign = join(f.root, 'foreign-kit-root');
  mkdirSync(join(foreign, '系统视图'), { recursive: true });
  linkSync(join(f.original, INDEX_PATH), join(foreign, INDEX_PATH));
  const pin = pinVaultLocation(foreign)!;
  const copiedIndex = (await readIndexFile(join(foreign, INDEX_PATH), pin.identity))!;
  writeFileSync(join(foreign, SEED_PROOF_PATH), indexSeedProof({ ...f.saved, root_identity: pin.identity }, copiedIndex));
  const validation = await f.api.submit('validateSettings', {}, command(f.draft(foreign), f.revision)) as { data: unknown };
  expect(settingsValidationSchema.parse(validation.data).valid).toBe(false);

  const apply = await prepareChange(f.api, f.draft(), f.revision);
  expect(await apply()).toMatchObject({ verified: true });
  const restore = await prepareChange(f.api, f.draft(f.original), f.revision + 1);
  expect(await restore()).toMatchObject({ verified: true, applied_revision: f.revision + 2 });
  await reconcile(f);
  expect(pointer(f.db)).toBe(1);
  expect(readFileSync(join(foreign, INDEX_PATH), 'utf8')).toBe(copiedIndex.text);
});

test.each(['missing', 'owner-edited'] as const)('a matching index with a %s batch requires a fresh generated projection', async (state) => {
  const f = await desk();
  const apply = await prepareChange(f.api, f.draft(), f.revision);
  expect(await apply()).toMatchObject({ verified: true });
  await reconcile(f);
  const originalView = publishedBatch(f.replacement);
  const detached = publishedBatchPath(f.replacement);
  const edited = join(detached, '知识/当前.md');
  if (state === 'missing') renameSync(detached, join(f.root, 'owner-detached-generated-batch'));
  else writeFileSync(edited, '# Owner edit in an earlier batch\n');
  expect((await f.api.read('getVaultConnection', { id: f.id })).data).toMatchObject({ projection_status: 'missing' });
  await reconcile(f);
  expect(pointer(f.db)).toBe(2);
  expect(publishedBatch(f.replacement)).toEqual(originalView);
  expect((await f.api.read('getVaultConnection', { id: f.id })).data).toMatchObject({ projection_status: 'ready' });
  if (state === 'owner-edited') expect(readFileSync(edited, 'utf8')).toBe('# Owner edit in an earlier batch\n');
});

test('the relocated projector protects an unmanaged index and publishes successive views with the former volume offline', async () => {
  const f = await desk();
  const files = Object.fromEntries(PROJECTION_BATCH_FILES.map((path) => [path, '# Generated work material\n']));
  const project = (revision: number) => projectVault(f.db, { vaultId: f.id, viewKind: 'standards', revision, files },
    { now: f.now().toISOString() });
  await expect(project(1)).resolves.toMatchObject({ applied: true });
  const oldIndex = readFileSync(join(f.original, INDEX_PATH), 'utf8');
  const apply = await prepareChange(f.api, f.draft(), f.revision);
  expect(await apply()).toMatchObject({ verified: true, applied_revision: f.revision + 1 });
  expect((await f.api.read('getVaultConnection', { id: f.id })).data).toMatchObject({ projection_status: 'missing' });

  mkdirSync(join(f.replacement, '系统视图'));
  const index = join(f.replacement, INDEX_PATH);
  writeFileSync(index, oldIndex);
  await expect(project(2)).resolves.toMatchObject({ state: 'failed', pointer: 1 });
  expect(readFileSync(index, 'utf8')).toBe(oldIndex);
  expect((await f.api.read('getVaultConnection', { id: f.id })).data).toMatchObject({ projection_status: 'missing' });

  rmSync(index);
  renameSync(join(f.root, 'original-volume'), join(f.root, 'offline-volume'));
  await expect(project(2)).resolves.toMatchObject({ applied: true, pointer: 2 });
  await expect(project(3)).resolves.toMatchObject({ applied: true, pointer: 3 });
  expect(publishedBatch(f.replacement)).toEqual(Object.values(files));
});

test('in-flight collection and projection cannot commit against a relocated root', async () => {
  const f = await desk();
  writeFileSync(join(f.original, originalNote), '# Uncommitted original material\n');
  const readStarted = deferred();
  const projectionStarted = deferred();
  const release = deferred();
  const collecting = readVault(f.db, { ...f.blobs, async putBlob(bytes) {
    readStarted.resolve();
    await release.promise;
    return f.blobs.putBlob(bytes);
  } }, f.id, f.now().toISOString()).catch((error: unknown) => error);
  probes.beforeLstat = async (path) => {
    if (path !== join(f.original, INDEX_PATH)) return;
    projectionStarted.resolve();
    await release.promise;
  };
  const projecting = projectVault(f.db, { vaultId: f.id, viewKind: 'standards', revision: 1,
    files: Object.fromEntries(PROJECTION_BATCH_FILES.map((path) => [path, '# Test projection\n'])) },
  { now: f.now().toISOString() }).catch((error: unknown) => error);
  try {
    await Promise.all([readStarted.promise, projectionStarted.promise]);
    const apply = await prepareChange(f.api, f.draft(), f.revision);
    expect(await apply()).toMatchObject({ verified: true, applied_revision: f.revision + 1 });
  } finally {
    release.resolve();
    await Promise.all([collecting, projecting]);
  }
  expect(await collecting).toMatchObject({ message: 'CONFLICT' });
  expect(await projecting).toMatchObject({ message: 'CONFLICT' });
  expect(f.db.prepare('SELECT 1 FROM vault_revisions WHERE vault_id=?').get(f.id)).toBeUndefined();
  expect(pointer(f.db)).toBeUndefined();
  expect(existsSync(join(f.original, INDEX_PATH))).toBe(false);
});

test('relocation refuses while the old index publication is inside its filesystem commit', async () => {
  const f = await desk();
  const apply = await prepareChange(f.api, f.draft(), f.revision);
  const started = deferred();
  const release = deferred();
  probes.beforeLink = async (destination) => {
    if (destination !== join(f.original, INDEX_PATH)) return;
    started.resolve();
    await release.promise;
  };
  const projection = projectVault(f.db, { vaultId: f.id, viewKind: 'standards', revision: 1,
    files: Object.fromEntries(PROJECTION_BATCH_FILES.map((path) => [path, '# Old volume projection\n'])) },
  { now: f.now().toISOString() });
  try {
    await Promise.race([started.promise, projection.then(() => { throw new Error('PUBLICATION_DID_NOT_PAUSE'); })]);
    expect(await apply()).toMatchObject({ phase: 'observed', applied_revision: null, verified: false, issues: ['vault_projection_busy'] });
    expect(requireVault(f.db, f.id)).toEqual(f.saved);
  } finally {
    release.resolve();
    await projection;
  }
  const retry = await prepareChange(f.api, f.draft(), f.revision);
  expect(await retry()).toMatchObject({ verified: true, applied_revision: f.revision + 1 });
});
