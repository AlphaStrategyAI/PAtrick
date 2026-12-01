import { lstatSync, mkdirSync, renameSync, type BigIntStats, type PathLike, type StatOptions, type Stats } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { createVaultKitInstaller } from '../../deploy/obsidian/install.mjs';
import { bindVaultRoot } from '../../packages/host/src/recovery/vaults.js';
import { confirmVault, connectVault, inspectVault, requireVault } from '../../packages/integrations/vault/connection.js';
import { createVaultApi } from '../../packages/integrations/vault/drafts.js';
import { INDEX_PATH, indexSeedMatches, readIndexFile, SEED_PROOF_PATH } from '../../packages/integrations/vault/index-proof.js';
import { PROJECTION_BATCH_FILES } from '../../packages/integrations/vault/projector.js';
import { pinVaultRoot } from '../../packages/integrations/vault/root-identity.js';
import { createBlobStore } from '../../packages/storage/src/blob-store.js';
import { openDatabase } from '../../packages/storage/src/database.js';

const readVolumeUuid = vi.hoisted(() => vi.fn());
const io = vi.hoisted(() => ({ rootInode: 0n, indexInode: 0n, deviceDelta: 0n, interruptPath: '' }));

function renumber<T extends Stats | BigIntStats | undefined>(sample: T): T {
  if (!sample) return sample;
  const inode = BigInt(sample.ino);
  if (inode === io.rootInode || inode === io.indexInode) {
    if (typeof sample.dev === 'bigint') sample.dev += io.deviceDelta;
    else sample.dev += Number(io.deviceDelta);
  }
  return sample;
}

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    lstatSync: (path: PathLike, options?: StatOptions) => renumber(fs.lstatSync(path, options)),
    fstatSync: (descriptor: number, options?: StatOptions) => renumber(fs.fstatSync(descriptor, options)),
  };
});
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    lstat: async (...args: Parameters<typeof fs.lstat>) => renumber(await fs.lstat(...args)),
    async open(...args: Parameters<typeof fs.open>) {
      const file = await fs.open(...args);
      const stat = file.stat.bind(file);
      file.stat = (async (options: Parameters<typeof stat>[0]) => renumber(await stat(options))) as typeof file.stat;
      return file;
    },
    async rename(...args: Parameters<typeof fs.rename>) {
      await fs.rename(...args);
      if (args[1] === io.interruptPath) throw new Error('PROJECTION_INTERRUPTED');
    },
  };
});
vi.mock('../../deploy/lib/installed-volume.mjs', async importOriginal => ({
  ...await importOriginal<typeof import('../../deploy/lib/installed-volume.mjs')>(),
  readRegisteredApfsVolumeUuid: readVolumeUuid,
}));

test('APFS Vault and seed proofs survive device renumbering and reject another volume or directory', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'patrick-vault-apfs-'));
  const root = join(directory, 'Vault');
  const databasePath = join(directory, 'service.sqlite');
  const stamp = '2026-12-01T00:00:00.000Z';
  const uuid = 'be821089-3c52-4b97-98bf-7728d3ccbbce';
  const serviceUid = process.geteuid!();
  let database = openDatabase(databasePath);
  try {
    await mkdir(root);
    readVolumeUuid.mockReturnValue(uuid);
    await connectVault(database, {
      accountId: 'owner', deviceId: 'mac', vaultId: 'vault', root,
      domain: 'personal', captureHost: 'mac', now: stamp,
    });
    readVolumeUuid.mockClear();
    readVolumeUuid.mockImplementation(() => {
      expect(database.inTransaction).toBe(false);
      return uuid;
    });
    const movedRoot = join(directory, 'awaiting-vault');
    await expect(confirmVault(database, 'mac', 'vault', stamp, { beforeWrite() {
      renameSync(root, movedRoot);
      mkdirSync(root);
      return stamp;
    } })).rejects.toThrow('root_unavailable');
    expect(requireVault(database, 'vault').status).toBe('awaiting_confirmation');
    await rm(root, { recursive: true });
    await rename(movedRoot, root);
    await confirmVault(database, 'mac', 'vault', stamp);
    expect(readVolumeUuid).toHaveBeenCalledTimes(2);
    readVolumeUuid.mockReturnValue(uuid);
    const registered = requireVault(database, 'vault');
    const observed = await lstat(root, { bigint: true });
    expect(registered.root_identity).toBe(`apfs:${uuid}:${observed.ino}:${observed.birthtimeNs}`);
    const installer = createVaultKitInstaller({
      deviceId: 'mac', captureHost: 'mac', serviceUid, editorUid: serviceUid, stageParent: directory,
      loadVault: vaultId => requireVault(database, vaultId),
      inspectVault: (deviceId, vaultId) => inspectVault(database, deviceId, vaultId),
    });
    await installer.installVaultKit('vault');
    const proof = JSON.parse(await readFile(join(root, SEED_PROOF_PATH), 'utf8'));
    expect(proof.format).toBe(2);
    expect(Object.hasOwn(proof, 'dev')).toBe(false);
    expect(pinVaultRoot(root, root, `${observed.dev}:${observed.ino}`)).not.toBeNull();
    expect(pinVaultRoot(root, root, `${observed.dev + 1n}:${observed.ino}`)).toBeNull();
    expect(pinVaultRoot(root, root, 'recovery:receipt:vault')).toBeNull();

    database.close();
    Object.assign(io, { rootInode: observed.ino, deviceDelta: 1n });
    database = openDatabase(databasePath);
    expect(lstatSync(root, { bigint: true }).dev).toBe(observed.dev + 1n);
    expect(pinVaultRoot(root, root, `${observed.dev}:${observed.ino}`)).toBeNull();
    const reopened = requireVault(database, 'vault');
    const index = await readIndexFile(join(root, INDEX_PATH), reopened.root_identity);
    expect(index).not.toBeNull();
    expect(await indexSeedMatches(root, reopened, { ...index!, dev: Number(observed.dev) + 1 })).toBe(true);
    await expect(inspectVault(database, 'mac', 'vault')).resolves.toMatchObject({ status: 'connected' });
    const binding = { canonicalRoot: root, rootIdentity: reopened.root_identity };
    expect(() => bindVaultRoot(root, binding)).not.toThrow();
    expect((await installer.installVaultKit('vault')).files.every(file => file.state === 'preserved')).toBe(true);
    const vaultApi = () => createVaultApi(database, {
      blobs: createBlobStore(join(directory, 'blobs')), captureHost: 'mac', now: () => new Date(stamp),
      afterDraftWrite() { throw new Error('DRAFT_INTERRUPTED'); },
    });
    const api = vaultApi();
    const owner = { account_id: 'owner', caller_id: 'mac', auth_epoch: 1,
      authenticated_at: stamp, domains: ['personal'], operations: ['owner', 'edits.write'] };
    const draft = { operation: 'create_standard' as const, draft_key: 'renumbered', expected_active_version: null };
    await expect(api.createEdit(owner, draft)).rejects.toThrow('DRAFT_INTERRUPTED');
    const preparing = database.prepare('SELECT edit_id, file_state FROM edit_receipts').get() as { edit_id: string };
    expect(preparing).toMatchObject({ file_state: 'preparing' });
    readVolumeUuid.mockImplementation(() => {
      expect(database.inTransaction).toBe(false);
      return uuid;
    });
    await expect(api.createEdit(owner, draft)).resolves.toMatchObject({
      edit_id: preparing.edit_id, file: { state: 'awaiting_save' },
    });
    readVolumeUuid.mockReturnValue(uuid);
    await expect(api.readVault('vault')).resolves.toMatchObject({ state: 'ready', collected: 1 });
    const files = Object.fromEntries(PROJECTION_BATCH_FILES.map(path => [path, `test batch: ${path}`]));
    const request = { vaultId: 'vault', viewKind: 'standards', revision: 1, files };
    const indexPath = join(root, INDEX_PATH);
    io.interruptPath = indexPath;
    await expect(api.project(request)).rejects.toThrow('PROJECTION_INTERRUPTED');
    io.interruptPath = '';
    const pending = database.prepare('SELECT manifest_json, applied FROM projection_batches').get() as {
      manifest_json: string; applied: number;
    };
    expect(pending.applied).toBe(0);
    expect(database.prepare('SELECT projection_revision FROM projection_pointers').all()).toEqual([]);
    const published = (await readIndexFile(indexPath, reopened.root_identity))!;
    expect(JSON.parse(pending.manifest_json).publishedIndex).toEqual({
      apfsIdentity: published.apfsIdentity, sha256: published.sha256, mtimeMs: published.mtimeMs,
    });

    io.indexInode = (await lstat(indexPath, { bigint: true })).ino;
    database.close();
    io.deviceDelta += 1n;
    database = openDatabase(databasePath);
    const changedDevice = await readIndexFile(indexPath, reopened.root_identity);
    expect(changedDevice).toMatchObject({ dev: published.dev + Number(io.deviceDelta), apfsIdentity: published.apfsIdentity });
    await expect(vaultApi().project(request))
      .resolves.toMatchObject({ state: 'current', pointer: 1 });
    expect(await readIndexFile(indexPath, reopened.root_identity)).toEqual(changedDevice);

    readVolumeUuid.mockReturnValue(undefined);
    await expect(inspectVault(database, 'mac', 'vault')).resolves.toMatchObject({ status: 'degraded' });
    readVolumeUuid.mockReturnValue('09a54d58-3f67-4278-88b7-d4a8a9108eb9');
    await expect(inspectVault(database, 'mac', 'vault')).resolves.toMatchObject({ status: 'degraded' });
    expect(() => bindVaultRoot(root, binding)).toThrow('RECOVERY_VAULT_PHYSICAL_IDENTITY_MISMATCH');
    await expect(installer.installVaultKit('vault')).rejects.toThrow('VAULT_ROOT_CHANGED');

    readVolumeUuid.mockReturnValue(uuid);
    await rename(root, join(directory, 'prior-vault'));
    await mkdir(root);
    await expect(inspectVault(database, 'mac', 'vault')).resolves.toMatchObject({ status: 'degraded' });
    expect(() => bindVaultRoot(root, binding)).toThrow('RECOVERY_VAULT_PHYSICAL_IDENTITY_MISMATCH');
  } finally {
    Object.assign(io, { rootInode: 0n, indexInode: 0n, deviceDelta: 0n, interruptPath: '' });
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
