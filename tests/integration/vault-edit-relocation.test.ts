import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createCredentialStore } from '@patrick/host';
import { createBlobStore, openDatabase } from '@patrick/storage';
import { afterEach, expect, test, vi } from 'vitest';
import { createServiceRuntime } from '../../apps/service/src/app.js';
import { issueCallerSession, ORIGIN } from '../../apps/service/src/auth.js';
import { pinVaultLocation, relocateVault, requireVault } from '../../packages/integrations/vault/connection.js';
import { createVaultApi, type EditIntentRequest, type VaultPrincipal } from '../../packages/integrations/vault/drafts.js';

const draftIo = vi.hoisted(() => ({
  beforeLink: undefined as ((destination: string) => Promise<void>) | undefined,
  beforeRemove: undefined as ((path: string) => Promise<void>) | undefined,
  beforeRename: undefined as ((destination: string) => Promise<void>) | undefined,
}));
vi.mock('node:fs/promises', async (load) => {
  const fs = await load<typeof import('node:fs/promises')>();
  return {
    ...fs,
    async link(...args: Parameters<typeof fs.link>) {
      await draftIo.beforeLink?.(String(args[1]));
      return fs.link(...args);
    },
    async rm(...args: Parameters<typeof fs.rm>) {
      await draftIo.beforeRemove?.(String(args[0]));
      return fs.rm(...args);
    },
    async rename(...args: Parameters<typeof fs.rename>) {
      await draftIo.beforeRename?.(String(args[1]));
      return fs.rename(...args);
    },
  };
});

const vaultId = 'vault-edit-relocation';
const deviceId = 'registered-device';
const domain = 'personal';
const time = '2026-12-10T00:00:00.000Z';
const owner: VaultPrincipal = {
  account_id: 'owner', caller_id: 'web', auth_epoch: 1, authenticated_at: time, domains: [domain], operations: ['owner'],
};
const cleanup: Array<() => void> = [];
afterEach(() => {
  draftIo.beforeLink = undefined;
  draftIo.beforeRemove = undefined;
  draftIo.beforeRename = undefined;
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function fixture() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'patrick-vault-edit-relocation-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const original = join(dir, 'original');
  const replacement = join(dir, 'replacement');
  for (const path of [original, replacement]) mkdirSync(join(path, '知识笔记'), { recursive: true });
  const db = openDatabase(join(dir, 'patrick.sqlite'));
  cleanup.push(() => { db.close(); });
  const options = { blobs: createBlobStore(join(dir, 'blobs')), now: () => new Date(time), captureHost: 'fixture-host' };
  const api = createVaultApi(db, options);
  await api.connectVault({ accountId: owner.account_id, deviceId, vaultId, root: original, domain });
  await api.confirmVault(deviceId, vaultId);
  const before = requireVault(db, vaultId);
  const move = () => relocateVault(db, before, { device_id: deviceId, mapping_revision: 1 }, pinVaultLocation(replacement), () => time);
  const fileReceipts = (editId: string) => db.prepare(`SELECT receipt_revision,file_state,file_proof_ref FROM edit_receipts
    WHERE edit_id=? ORDER BY receipt_revision`).all(editId);
  return { dir, db, api, options, original, replacement, before, move, fileReceipts };
}

test.each(['initial write', 'preparing draft replay'] as const)('relocation is blocked during the %s until placement and its receipt finish', async (entry) => {
  const f = await fixture();
  const input = { operation: 'create_standard', vault_id: vaultId, draft_key: 'scope', expected_active_version: null } as const;
  if (entry === 'preparing draft replay') {
    const interrupted = createVaultApi(f.db, { ...f.options, beforeDraftWrite() { throw new Error('INTERRUPTED_BEFORE_FILE'); } });
    await expect(interrupted.createEdit(owner, input)).rejects.toThrow('INTERRUPTED_BEFORE_FILE');
  }
  const originalPath = join(f.original, '标准修订', 'scope.md');
  const replacementPath = join(f.replacement, '标准修订', 'scope.md');
  const stagedDirectory = join(f.original, '.patrick-staging');
  const atLink = gate();
  const finishLink = gate();
  const atCleanup = gate();
  const finishCleanup = gate();
  draftIo.beforeLink = async (destination) => {
    if (destination !== originalPath) return;
    atLink.release();
    await finishLink.promise;
  };
  draftIo.beforeRemove = async (path) => {
    if (dirname(path) !== stagedDirectory || !path.endsWith('.md')) return;
    atCleanup.release();
    await finishCleanup.promise;
  };
  const placing = f.api.createEdit(owner, input);
  const settled = Promise.allSettled([placing]);
  const waitForPlacement = (phase: ReturnType<typeof gate>) => Promise.race([
    phase.promise,
    placing.then(() => { throw new Error('Draft finished before the filesystem pause'); }),
  ]);
  try {
    await waitForPlacement(atLink);
    expect(existsSync(originalPath)).toBe(false);
    await expect(f.move()).rejects.toMatchObject({ reason: 'vault_draft_busy' });
    finishLink.release();
    await waitForPlacement(atCleanup);
    expect(existsSync(originalPath)).toBe(true);
    expect(f.db.prepare('SELECT file_state FROM edit_receipts').pluck().get()).toBe('preparing');
    await expect(f.move()).rejects.toMatchObject({ reason: 'vault_draft_busy' });
    expect(requireVault(f.db, vaultId)).toEqual(f.before);
  } finally {
    finishLink.release();
    finishCleanup.release();
    await settled;
  }
  const placed = await placing;
  const bytes = readFileSync(originalPath);
  const proof = createHash('sha256').update(bytes).digest('hex');
  expect(placed.file).toEqual({ state: 'awaiting_save', proof_ref: proof });
  await expect(f.move()).resolves.toBe(2);
  expect(readFileSync(originalPath)).toEqual(bytes);
  expect(existsSync(replacementPath)).toBe(false);
  expect(f.fileReceipts(placed.edit_id)).toEqual([
    { receipt_revision: 0, file_state: 'preparing', file_proof_ref: null },
    { receipt_revision: 1, file_state: 'awaiting_save', file_proof_ref: proof },
    { receipt_revision: 2, file_state: 'conflict', file_proof_ref: null },
  ]);
});

test('the replacement note cannot fulfill an awaiting edit on the previous original', async () => {
  const f = await fixture();
  const path = '知识笔记/weekly.md';
  const note = (id: string, body: string) => `---\nknowledge_id: ${id}\npatrick_id: doc-${id}\n---\n${body}\n`;
  const oldText = note('old-note', '# Previous owner text');
  const newText = note('new-note', '# Different replacement note');
  writeFileSync(join(f.original, path), oldText);
  writeFileSync(join(f.replacement, path), newText);
  await f.api.readVault(vaultId);
  const editInput = () => {
    const document = f.db.prepare(`SELECT document_id,knowledge_id,observed_seq FROM vault_documents WHERE vault_id=? AND relative_path=?`)
      .get(vaultId, path) as { document_id: string; knowledge_id: string; observed_seq: number };
    return { operation: 'edit_original', vault_id: vaultId, document_id: document.document_id,
      knowledge_id: document.knowledge_id, expected_source_revision: document.observed_seq } satisfies EditIntentRequest;
  };
  const awaiting = await f.api.createEdit(owner, editInput());
  expect(awaiting.file.state).toBe('awaiting_save');

  await f.move();
  await f.api.readVault(vaultId);
  expect(f.fileReceipts(awaiting.edit_id)).toEqual([
    { receipt_revision: 0, file_state: 'awaiting_save', file_proof_ref: null },
    { receipt_revision: 1, file_state: 'conflict', file_proof_ref: null },
  ]);
  await expect(f.api.checkEdit(awaiting.edit_id, 1, () => {})).rejects.toThrow('CONFLICT');
  expect(() => f.api.fileUri(awaiting.edit_id)).toThrow('CONFLICT');
  expect(readFileSync(join(f.original, path), 'utf8')).toBe(oldText);
  expect(readFileSync(join(f.replacement, path), 'utf8')).toBe(newText);
  expect(requireVault(f.db, vaultId).source_id).toBe(f.before.source_id);

  const nextInput = editInput();
  expect(nextInput.knowledge_id).toBe('new-note');
  const next = await f.api.createEdit(owner, nextInput);
  expect(next.edit_id).not.toBe(awaiting.edit_id);
  writeFileSync(join(f.replacement, path), note('new-note', '# Updated replacement note'));
  await expect(f.api.checkEdit(next.edit_id, next.receipt_revision, () => {})).resolves.toMatchObject({ file: { state: 'collected' } });
});

test('a browser draft save finishes before the same Vault can move', async () => {
  const f = await fixture();
  f.db.prepare("INSERT INTO accounts VALUES ('owner',1,1,?)").run(time);
  const credentialDirectory = join(f.dir, 'credentials');
  const { now } = f.options;
  const { authorization } = issueCallerSession(f.db, {
    accountId: owner.account_id, callerId: owner.caller_id, domain, permissions: ['owner'],
  }, now, createCredentialStore(credentialDirectory, now));
  const runtime = createServiceRuntime({ databasePath: join(f.dir, 'patrick.sqlite'), credentialDirectory, now });
  const edit = await f.api.createEdit(owner, {
    operation: 'create_standard', vault_id: vaultId, draft_key: 'browser-save', expected_active_version: null,
  });
  const prior = join(f.original, '标准修订', 'browser-save.md');
  const updated = '# Content saved from the browser\n';
  const atRename = gate();
  const finishRename = gate();
  draftIo.beforeRename = async (destination) => {
    if (destination !== prior) return;
    atRename.release();
    await finishRename.promise;
  };
  const saving = Promise.resolve(runtime.app.request(`${ORIGIN}/api/v1/edits/${edit.edit_id}/draft`, {
    method: 'PUT',
    headers: { authorization, origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ content: updated, expected_content_hash: createHash('sha256').update(readFileSync(prior)).digest('hex') }),
  }));
  try {
    await Promise.race([
      atRename.promise,
      saving.then((response) => { throw new Error(`Draft save ended before its rename (HTTP ${response.status})`); }),
    ]);
    await expect(f.move()).rejects.toMatchObject({ reason: 'vault_draft_busy' });
    expect(requireVault(f.db, vaultId)).toEqual(f.before);
    finishRename.release();
    expect((await saving).status).toBe(200);
    await expect(f.move()).resolves.toBe(2);
    expect(readFileSync(prior, 'utf8')).toBe(updated);
    expect(existsSync(join(f.replacement, '标准修订', 'browser-save.md'))).toBe(false);
  } finally {
    finishRename.release();
    await Promise.allSettled([saving]);
    runtime.stop();
    await runtime.drain();
  }
});
