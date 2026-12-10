import { createHash } from 'node:crypto';
import { access, realpath, stat } from 'node:fs/promises';
import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { canonicalPayload, vaultConnectionSchema, type Json } from '@patrick/contracts';
import { appendDomainEvent, assertRecoveryWriteAllowed, withImmediateTransaction, type SqliteDatabase } from '@patrick/storage';
import { vaultDraftPublicationInFlight } from './create-file.js';
import { invalidateVaultFileEdits } from './edit-relocation.js';
import { INDEX_PATH, indexSampleIsCurrent, readIndexFile, readOwnedIndexSeed, SEED_PROOF_PATH } from './index-proof.js';
import { currentVaultBatches, historicalVaultIndexMatches, type IndexSnapshot, vaultBatchIsPublished, vaultPublicationInFlight } from './projection-publication.js';
import { pinVaultRoot } from './root-identity.js';

export type VaultConnection = {
  status: 'not_connected' | 'checking' | 'needs_install' | 'needs_permission' | 'awaiting_confirmation' | 'connected' | 'degraded';
  vault_id: string;
  source_id: string;
  config_revision: number;
  scope_hash: string;
  root_identity: string;
  capture_host: string;
  client_mapping_revision: number;
  editor_status: 'ready' | 'missing' | 'stopped' | 'unknown';
  collection_status: 'ready' | 'missing' | 'stopped' | 'unknown';
  projection_status: 'ready' | 'missing' | 'stopped' | 'unknown';
};

export type VaultRecord = {
  vault_id: string;
  source_id: string;
  account_id: string;
  data_domain: string;
  capture_host: string;
  root_path: string;
  isolation_root: string;
  root_identity: string;
  physical_root: string;
  scope_hash: string;
  config_revision: number;
  connection_epoch: number;
  status: VaultConnection['status'];
};

const VAULT_COLUMNS = `vault_id, source_id, account_id, data_domain, capture_host, root_path, isolation_root,
  root_identity, physical_root, scope_hash, config_revision, connection_epoch, status`;

export async function connectVault(db: SqliteDatabase, input: {
  accountId: string;
  deviceId: string;
  vaultId: string;
  root: string;
  domain: string;
  captureHost: string;
  now: string;
}): Promise<void> {
  assertRecoveryWriteAllowed(db, input.domain);
  const physicalRoot = await realpath(input.root);
  const root = pinVaultRoot(physicalRoot, physicalRoot);
  if (!root) throw new Error('UNPROCESSABLE');
  const scopeHash = createHash('sha256').update(canonicalPayload({
    domain: input.domain,
    paths: ['知识笔记', '判断案例', '标准修订', '附件', '模板', '系统视图'],
  } satisfies Json)).digest('hex');
  const sourceId = `src_${input.vaultId}`;
  withImmediateTransaction(db, () => {
    assertRecoveryWriteAllowed(db, input.domain);
    if (!root.isCurrent()) throw new Error('UNPROCESSABLE');
    if (sourceRootTaken(db, physicalRoot) || vaultRootTaken(db, physicalRoot)) throw new Error('VAULT_ROOT_TAKEN');
    db.prepare(`INSERT INTO vaults (
      vault_id, source_id, account_id, data_domain, capture_host, root_path, isolation_root, root_identity,
      physical_root, scope_hash, config_revision, connection_epoch, status, schema_version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 'awaiting_confirmation', '1.0', ?, ?)`).run(
      input.vaultId,
      sourceId,
      input.accountId,
      input.domain,
      input.captureHost,
      physicalRoot,
      join(dirname(input.root), 'isolation'),
      root.identity,
      physicalRoot,
      scopeHash,
      input.now,
      input.now,
    );
    db.prepare(`INSERT INTO vault_clients (
      device_id, vault_id, mapping_revision, app_status, editor_status, observed_at
    ) VALUES (?, ?, 1, 'missing', 'missing', ?)`).run(input.deviceId, input.vaultId, input.now);
    db.prepare(`INSERT INTO authority_facts (account_id, data_domain, active_version, evaluation_threshold, delegation)
      VALUES (?, ?, NULL, 'frozen', 'owner')`).run(input.accountId, input.domain);
    appendDomainEvent(db, {
      eventId: `vault.connection:${input.vaultId}:1`,
      aggregateId: input.vaultId,
      aggregateVersion: 1,
      accountId: input.accountId,
      dataDomain: input.domain,
      payload: { type: 'vault.connection.changed', vault_id: input.vaultId, status: 'awaiting_confirmation' },
      destination: 'vault',
    });
  });
}

export class VaultConfirmationBlocked extends Error {
  readonly reason: 'root_unavailable' | 'binding_changed';
  constructor(reason: 'root_unavailable' | 'binding_changed') {
    super(reason);
    this.reason = reason;
  }
}

async function pinVaultConfirmation(vault: VaultRecord) {
  if (vault.status !== 'awaiting_confirmation' || vault.root_path !== vault.physical_root) return null;
  try {
    const root = pinVaultRoot(vault.root_path, vault.physical_root, vault.root_identity);
    if (!root) return null;
    await access(vault.root_path, constants.R_OK | constants.W_OK);
    return root.isCurrent() ? root : null;
  } catch (error) {
    if (knownRootFailure(error)) return null;
    throw error;
  }
}

export async function probeVaultConfirmation(vault: VaultRecord): Promise<boolean> {
  return Boolean(await pinVaultConfirmation(vault));
}

export async function confirmVault(
  db: SqliteDatabase, deviceId: string, vaultId: string, now: string,
  options?: { beforeWrite: () => string },
): Promise<void> {
  const vault = requireVault(db, vaultId);
  assertVaultWriteAllowed(db, vault);
  const mapping = db.prepare('SELECT mapping_revision FROM vault_clients WHERE device_id=? AND vault_id=?');
  const currentMapping = mapping.get(deviceId, vaultId) as { mapping_revision: number } | undefined;
  if (!currentMapping || vault.status !== 'awaiting_confirmation') throw new VaultConfirmationBlocked('binding_changed');
  const root = await pinVaultConfirmation(vault);
  if (!root) throw new VaultConfirmationBlocked('root_unavailable');
  withImmediateTransaction(db, () => {
    const stamped = options?.beforeWrite() ?? now;
    const current = mapping.get(deviceId, vaultId) as { mapping_revision: number } | undefined;
    if (current?.mapping_revision !== currentMapping.mapping_revision) throw new VaultConfirmationBlocked('binding_changed');
    try {
      accessSync(vault.root_path, constants.R_OK | constants.W_OK);
      if (!root.isCurrent()) throw new VaultConfirmationBlocked('root_unavailable');
    } catch (error) {
      if (knownRootFailure(error)) throw new VaultConfirmationBlocked('root_unavailable');
      throw error;
    }
    assertVaultWriteAllowed(db, vault);
    const changed = db.prepare(`UPDATE vaults
      SET status='connected',connection_epoch=connection_epoch+1,updated_at=?
      WHERE vault_id=? AND account_id=? AND data_domain=? AND capture_host=? AND root_path=? AND physical_root=?
        AND root_identity=? AND scope_hash=? AND config_revision=? AND connection_epoch=? AND status='awaiting_confirmation'`)
      .run(stamped, vaultId, vault.account_id, vault.data_domain, vault.capture_host, vault.root_path, vault.physical_root,
        vault.root_identity, vault.scope_hash, vault.config_revision, vault.connection_epoch);
    if (changed.changes !== 1) throw new VaultConfirmationBlocked('binding_changed');
    db.prepare('UPDATE vault_clients SET observed_at=? WHERE device_id=? AND vault_id=?').run(stamped, deviceId, vaultId);
    appendDomainEvent(db, {
      eventId: `vault.connection:${vaultId}:confirmed`,
      aggregateId: vaultId,
      aggregateVersion: vault.config_revision + 1,
      accountId: vault.account_id,
      dataDomain: vault.data_domain,
      payload: { type: 'vault.connection.changed', vault_id: vaultId, status: 'connected' },
      destination: 'vault',
    });
  });
}

type VaultLocation = NonNullable<ReturnType<typeof pinVaultRoot>> & { path: string };
type RelocationIssue = 'root_unavailable' | 'vault_root_taken' | 'vault_index_unmanaged' | 'binding_changed' |
  'vault_projection_busy' | 'vault_draft_busy';
type ReplacementIndex = { index: IndexSnapshot; seed: IndexSnapshot };
const directoryAccess = constants.R_OK | constants.W_OK | constants.X_OK;
const relocationIsolation = '.patrick-staging/isolation';

export class VaultRelocationBlocked extends Error {
  readonly reason: RelocationIssue;
  constructor(reason: RelocationIssue) {
    super(reason);
    this.reason = reason;
  }
}

/** Resolve aliases before binding the proposal to the directory on disk. */
export function pinVaultLocation(requestedPath: string): VaultLocation | null {
  try {
    const path = realpathSync.native(requestedPath);
    const root = pinVaultRoot(path, path);
    return root && { ...root, path, isCurrent: () => realpathSync.native(requestedPath) === path && root.isCurrent() };
  } catch (error) {
    if (knownRootFailure(error)) return null;
    throw error;
  }
}

function vaultRelocationIssue(db: SqliteDatabase, vault: VaultRecord, replacement: VaultLocation): RelocationIssue | null {
  try {
    if (!replacement.isCurrent()) return 'root_unavailable';
    const { path } = replacement;
    const roots = new Set([vault.root_path, vault.physical_root, path]);
    if (vault.status !== 'connected') return 'binding_changed';
    if (rootsConflict(vault.physical_root, path) || [...roots].some((root) =>
      sourceRootTaken(db, root) || vaultRootTaken(db, root, vault.vault_id))) return 'vault_root_taken';

    return canUseVaultLocation(replacement) ? null : 'root_unavailable';
  } catch (error) {
    if (knownRootFailure(error)) return 'root_unavailable';
    throw error;
  }
}

export function canUseVaultLocation(location: VaultLocation): boolean {
  try {
    if (!location.isCurrent()) return false;
    accessSync(location.path, directoryAccess);
    // Existing directories must support the reader, draft writer and projector that will use them.
    for (const relative of ['知识笔记', '判断案例', '标准修订', '附件', '系统视图', '系统视图/批次', '.patrick-staging', relocationIsolation]) {
      const directory = join(location.path, relative);
      const info = lstatSync(directory, { throwIfNoEntry: false });
      if (!info) continue;
      if (!info.isDirectory() || realpathSync.native(directory).normalize('NFC') !== directory.normalize('NFC')) return false;
      accessSync(directory, relative === '附件' ? constants.R_OK | constants.X_OK : directoryAccess);
    }
    return location.isCurrent();
  } catch (error) {
    if (knownRootFailure(error)) return false;
    throw error;
  }
}

async function probeVaultRelocation(db: SqliteDatabase, vault: VaultRecord, replacement: VaultLocation): Promise<RelocationIssue | ReplacementIndex> {
  try {
    await access(replacement.path, directoryAccess);
    const issue = vaultRelocationIssue(db, vault, replacement);
    if (issue) return issue;
    const proposed = { ...vault, root_identity: replacement.identity };
    const index = await readIndexFile(join(replacement.path, INDEX_PATH), replacement.identity);
    if (!index || historicalVaultIndexMatches(db, proposed, index)) return { index, seed: null };
    const seed = await readOwnedIndexSeed(replacement.path, proposed, index);
    if (!seed) return 'vault_index_unmanaged';
    const currentRoot = replacement.identity === vault.root_identity && seed.revision === vault.config_revision;
    return currentRoot || vaultPreviouslyUsedRoot(db, vault, replacement.identity, seed.revision)
      ? { index, seed: seed.sample } : 'vault_index_unmanaged';
  } catch (error) {
    if (knownRootFailure(error)) return 'root_unavailable';
    if (error instanceof Error && error.message === 'PROJECTION_INDEX_UNSAFE') return 'vault_index_unmanaged';
    throw error;
  }
}

export async function validateVaultRelocation(db: SqliteDatabase, vault: VaultRecord, replacement: VaultLocation | null): Promise<boolean> {
  return replacement !== null && typeof (await probeVaultRelocation(db, vault, replacement)) !== 'string';
}

export async function relocateVault(db: SqliteDatabase, vault: VaultRecord, client: { device_id: string; mapping_revision: number },
  replacement: VaultLocation | null, beforeWrite: () => string): Promise<number> {
  if (!replacement) throw new VaultRelocationBlocked('root_unavailable');
  const checked = await probeVaultRelocation(db, vault, replacement);
  if (typeof checked === 'string') throw new VaultRelocationBlocked(checked);
  return withImmediateTransaction(db, () => {
    const currentIssue = vaultRelocationIssue(db, vault, replacement);
    if (currentIssue) throw new VaultRelocationBlocked(currentIssue);
    if (vaultPublicationInFlight(vault)) throw new VaultRelocationBlocked('vault_projection_busy');
    if (vaultDraftPublicationInFlight(vault)) throw new VaultRelocationBlocked('vault_draft_busy');
    const at = beforeWrite();
    assertRecoveryWriteAllowed(db, vault.data_domain);
    try {
      if (!replacement.isCurrent()) throw new VaultRelocationBlocked('root_unavailable');
      if (!indexSampleIsCurrent(join(replacement.path, INDEX_PATH), checked.index) ||
        (checked.seed && !indexSampleIsCurrent(join(replacement.path, SEED_PROOF_PATH), checked.seed))) {
        throw new VaultRelocationBlocked('vault_index_unmanaged');
      }
    } catch (error) {
      if (knownRootFailure(error)) throw new VaultRelocationBlocked('root_unavailable');
      throw error;
    }
    const revision = vault.config_revision + 1;
    const changed = db.prepare(`UPDATE vaults SET root_path=?, physical_root=?, root_identity=?, isolation_root=?, config_revision=?,
      connection_epoch=connection_epoch+1, updated_at=?
      WHERE vault_id=? AND source_id=? AND account_id=? AND data_domain=? AND capture_host=? AND root_path=?
        AND physical_root=? AND root_identity=? AND scope_hash=? AND config_revision=? AND connection_epoch=? AND status='connected'
        AND EXISTS (SELECT 1 FROM vault_clients WHERE vault_id=vaults.vault_id AND device_id=? AND mapping_revision=?)`)
      .run(replacement.path, replacement.path, replacement.identity, join(replacement.path, relocationIsolation), revision, at,
        vault.vault_id, vault.source_id, vault.account_id, vault.data_domain, vault.capture_host, vault.root_path, vault.physical_root,
        vault.root_identity, vault.scope_hash, vault.config_revision, vault.connection_epoch, client.device_id, client.mapping_revision);
    if (changed.changes !== 1) throw new VaultRelocationBlocked('binding_changed');
    invalidateVaultFileEdits(db, vault, at);
    db.prepare('UPDATE vault_clients SET mapping_revision=mapping_revision+1, observed_at=? WHERE vault_id=? AND device_id=?')
      .run(at, vault.vault_id, client.device_id);
    appendDomainEvent(db, {
      eventId: `vault.connection:${vault.vault_id}:relocated:${revision}`,
      aggregateId: vault.vault_id,
      aggregateVersion: revision + 1,
      accountId: vault.account_id,
      dataDomain: vault.data_domain,
      payload: { type: 'vault.connection.changed', vault_id: vault.vault_id, status: 'connected',
        previous_root_identity: vault.root_identity, previous_config_revision: vault.config_revision },
      destination: 'vault',
    });
    return revision;
  });
}

/** A seed's file receipt must also refer to a physical root previously registered for this Vault. */
export function vaultPreviouslyUsedRoot(db: SqliteDatabase, vault: VaultRecord, identity: string, revision: number): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM domain_events WHERE aggregate_id=? AND account_id=? AND data_domain=?
    AND json_extract(payload,'$.type')='vault.connection.changed' AND json_extract(payload,'$.previous_root_identity')=?
    AND json_extract(payload,'$.previous_config_revision')=? LIMIT 1`).get(vault.vault_id, vault.account_id, vault.data_domain, identity, revision));
}

function knownRootFailure(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM', 'ENAMETOOLONG', 'EROFS', 'EIO', 'ESTALE', 'EBUSY',
    'ETIMEDOUT', 'ENOTCONN', 'ENETDOWN', 'ENETUNREACH', 'EHOSTDOWN', 'EHOSTUNREACH', 'ENXIO'].includes(errorCode(error) ?? '') ||
    (error instanceof Error && error.message === 'INSTALLED_VOLUME_IDENTITY_INVALID');
}

export async function inspectVault(db: SqliteDatabase, deviceId: string, vaultId: string): Promise<VaultConnection> {
  const vault = requireVault(db, vaultId);
  let live = false;
  let same = false;
  try {
    live = (await stat(vault.root_path)).isDirectory();
    if (live && vault.root_path === vault.physical_root) {
      await access(vault.root_path, constants.R_OK | constants.X_OK);
      same = Boolean(pinVaultRoot(vault.root_path, vault.physical_root, vault.root_identity));
    }
  } catch (error) {
    if (!knownRootFailure(error)) throw error;
  }
  let status = vault.status;
  let collection: VaultConnection['collection_status'] = 'unknown';
  if (!live) {
    status = vault.status === 'connected' ? 'degraded' : vault.status;
    collection = 'stopped';
  } else if (!same) {
    status = 'degraded';
    collection = 'stopped';
  } else if (vault.status === 'connected') {
    collection = 'ready';
  }
  const client = db.prepare(`SELECT mapping_revision FROM vault_clients WHERE device_id = ? AND vault_id = ?`).get(deviceId, vaultId) as {
    mapping_revision: number;
  } | undefined;
  const projection = collection === 'ready' && await hasCurrentVaultProjection(db, vault);
  const connection: VaultConnection = {
    status,
    vault_id: vault.vault_id,
    source_id: vault.source_id,
    config_revision: vault.config_revision,
    scope_hash: vault.scope_hash,
    root_identity: vault.root_identity,
    capture_host: vault.capture_host,
    client_mapping_revision: client?.mapping_revision ?? 0,
    editor_status: 'missing',
    collection_status: collection,
    projection_status: projection ? 'ready' : 'missing',
  };
  vaultConnectionSchema.parse(connection);
  return connection;
}

async function hasCurrentVaultProjection(db: SqliteDatabase, vault: VaultRecord): Promise<boolean> {
  try {
    const batches = currentVaultBatches(db, vault);
    if (!batches.length) return false;
    const index = await readIndexFile(join(vault.root_path, INDEX_PATH), vault.root_identity);
    if (!index) return false;
    for (const batch of batches) if (await vaultBatchIsPublished(vault, batch, index)) return true;
    return false;
  } catch (error) {
    if (knownRootFailure(error) || (error instanceof Error && error.message === 'PROJECTION_INDEX_UNSAFE')) return false;
    throw error;
  }
}

export function loadVault(db: SqliteDatabase, vaultId: string): VaultRecord | undefined {
  return db.prepare(`SELECT ${VAULT_COLUMNS} FROM vaults WHERE vault_id = ?`).get(vaultId) as VaultRecord | undefined;
}

export function requireVault(db: SqliteDatabase, vaultId: string): VaultRecord {
  const vault = loadVault(db, vaultId);
  if (!vault) throw new Error('NOT_FOUND');
  return vault;
}

/** Re-read the authoritative binding after callbacks and asynchronous preparation. */
export function assertVaultWriteAllowed(db: SqliteDatabase, expected: VaultRecord): VaultRecord {
  const current = requireVault(db, expected.vault_id);
  assertRecoveryWriteAllowed(db, current.data_domain);
  if (Object.keys(expected).some((key) => current[key as keyof VaultRecord] !== expected[key as keyof VaultRecord])) {
    throw new Error('CONFLICT');
  }
  return current;
}

export function sourceRootTaken(db: SqliteDatabase, physicalRoot: string): boolean {
  const rows = db.prepare('SELECT physical_root FROM source_configs').all() as { physical_root: string }[];
  return rows.some((row) => rootsConflict(row.physical_root, physicalRoot));
}

export function vaultRootTaken(db: SqliteDatabase, physicalRoot: string, exceptVaultId?: string): boolean {
  const rows = db.prepare('SELECT vault_id, physical_root FROM vaults').all() as { vault_id: string; physical_root: string }[];
  return rows.some((row) => row.vault_id !== exceptVaultId && rootsConflict(row.physical_root, physicalRoot));
}

function rootsConflict(left: string, right: string): boolean {
  const overlaps = (a: string, b: string) => a === b || isPathPrefix(a, b) || isPathPrefix(b, a);
  if (overlaps(left.normalize('NFC'), right.normalize('NFC'))) return true;
  if (!isAbsolute(left) || !isAbsolute(right)) return false;
  const canonical = (path: string) => {
    try { return realpathSync.native(path).normalize('NFC'); }
    catch (error) {
      if (knownRootFailure(error)) return path.normalize('NFC');
      throw error;
    }
  };
  return overlaps(canonical(left), canonical(right));
}

function isPathPrefix(parent: string, child: string): boolean {
  const prefix = parent.endsWith(sep) ? parent : parent + sep;
  return child.startsWith(prefix);
}


function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) return String((error as { code: unknown }).code);
  return undefined;
}
