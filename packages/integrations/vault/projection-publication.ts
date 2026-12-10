import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { canonicalPayload, type Json } from '@patrick/contracts';
import type { SqliteDatabase } from '@patrick/storage';
import type { VaultRecord } from './connection.js';
import { INDEX_PATH, type IndexBinding, indexSampleIsCurrent, readIndexFile } from './index-proof.js';
import { batchPath, projectionBatchMatches } from './projection-batch.js';
import type { ProjectionRequest } from './projector.js';

export type IndexSnapshot = Awaited<ReturnType<typeof readIndexFile>>;
const format = 'patrick.vault-index-publication.v1';
const publishingRoots = new Set<string>();

/** Relocation and asynchronous filesystem publication share the local single-writer runtime. */
export function vaultPublicationInFlight(vault: VaultRecord): boolean {
  return publishingRoots.has(vault.physical_root);
}

export async function publishVaultFiles(vault: VaultRecord, publish: () => Promise<void>): Promise<void> {
  if (vaultPublicationInFlight(vault)) throw new Error('PROJECTION_LOCKED');
  publishingRoots.add(vault.physical_root);
  try { await publish(); }
  finally { publishingRoots.delete(vault.physical_root); }
}

export function sha256(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function bindIndex(index: NonNullable<IndexSnapshot>): IndexBinding {
  const { apfsIdentity, dev, ino, mtimeMs, sha256 } = index;
  return { ...(apfsIdentity ? { apfsIdentity } : { dev, ino }), mtimeMs, sha256 };
}

export function sameIndex(left: IndexSnapshot, right: IndexBinding | null): boolean {
  return left && right ? left.apfsIdentity === right.apfsIdentity &&
    (Boolean(left.apfsIdentity) || (left.dev === right.dev && left.ino === right.ino)) &&
    left.mtimeMs === right.mtimeMs && left.sha256 === right.sha256 : left === null && right === null;
}

export function publicationScope(vault: VaultRecord, input: ProjectionRequest, precedingPointer: number | null,
  manifest: Json, indexBody: string) {
  return {
    vaultId: vault.vault_id,
    sourceId: vault.source_id,
    account: vault.account_id,
    domain: vault.data_domain,
    root: vault.root_path,
    physicalRoot: vault.physical_root,
    rootIdentity: vault.root_identity,
    captureHost: vault.capture_host,
    configRevision: vault.config_revision,
    connectionEpoch: vault.connection_epoch,
    scopeHash: vault.scope_hash,
    intentId: projectionIntentId(vault, input),
    editId: input.editId ?? null,
    view: input.viewKind,
    revision: input.revision,
    precedingPointer,
    manifest,
    indexSha256: sha256(indexBody),
    ...(input.adoptionRender ? { adoptionRender: input.adoptionRender } : {}),
    ...(input.reconciliationRender ? { reconciliationRender: input.reconciliationRender } : {}),
  };
}

export function projectionIntentId(vault: Pick<VaultRecord, 'data_domain' | 'vault_id'>, input: ProjectionRequest): string {
  if (input.reconciliationRender) return `vault-sync-${sha256(vault.vault_id).slice(0, 24)}-${input.revision}`;
  return input.adoptionRender?.intentId ?? `projection:${vault.data_domain}:${input.viewKind}:${input.revision}`;
}

type Scope = ReturnType<typeof publicationScope>;
type Publication = { format: typeof format; scope: Scope; precedingIndex: IndexBinding | null; publishedIndex: IndexBinding };
type StoredManifest = { manifest_json: string; manifest_hash: string };
type StoredBatch = StoredManifest & { intent_id: string; projection_revision: number; view_kind: string };

export function currentVaultBatches(db: SqliteDatabase, vault: VaultRecord): StoredBatch[] {
  return db.prepare(`SELECT b.manifest_json,b.manifest_hash,b.intent_id,b.projection_revision,b.view_kind
    FROM projection_pointers p JOIN projection_batches b USING (data_domain,view_kind,projection_revision,intent_id)
    WHERE b.vault_id=? AND b.data_domain=? AND b.applied=1`).all(vault.vault_id, vault.data_domain) as StoredBatch[];
}

function readStoredBatch(batch: StoredManifest): { proof: Publication | null; manifest: Json } {
  if (batch.manifest_hash !== sha256(batch.manifest_json)) throw new Error('PROJECTION_RECEIPT_INVALID');
  const data = JSON.parse(batch.manifest_json) as Publication | { format?: string; manifest?: Json } | Json[] | null;
  if (data && !Array.isArray(data) && data.format === format) {
    const proof = data as Publication;
    return { proof, manifest: proof.scope.manifest };
  }
  return { proof: null, manifest: Array.isArray(data) ? data : (data as { manifest?: Json } | null)?.manifest ?? null };
}

export function storedProjectionManifest(batch: StoredManifest): Json {
  return readStoredBatch(batch).manifest;
}

function scopeOwnsIndex(scope: Scope, vault: VaultRecord): boolean {
  return scope.vaultId === vault.vault_id && scope.sourceId === vault.source_id && scope.account === vault.account_id &&
    scope.domain === vault.data_domain && scope.rootIdentity === vault.root_identity && scope.captureHost === vault.capture_host &&
    scope.scopeHash === vault.scope_hash;
}

function scopeMatchesVault(scope: Scope, vault: VaultRecord): boolean {
  return scopeOwnsIndex(scope, vault) && scope.root === vault.root_path && scope.physicalRoot === vault.physical_root &&
    scope.configRevision === vault.config_revision && scope.connectionEpoch === vault.connection_epoch;
}

export function historicalVaultIndexMatches(db: SqliteDatabase, vault: VaultRecord, index: NonNullable<IndexSnapshot>): boolean {
  const candidates = db.prepare(`SELECT manifest_json,manifest_hash,intent_id,projection_revision,view_kind FROM projection_batches
    WHERE vault_id=? AND data_domain=? AND applied=1 AND json_valid(manifest_json)
      AND json_extract(manifest_json,'$.format')=? AND json_extract(manifest_json,'$.scope.rootIdentity')=?
      AND json_extract(manifest_json,'$.publishedIndex.sha256')=?`)
    .all(vault.vault_id, vault.data_domain, format, vault.root_identity, index.sha256) as StoredBatch[];
  return candidates.some((batch) => {
    const { proof } = readStoredBatch(batch);
    return proof !== null && scopeOwnsIndex(proof.scope, vault) && proof.scope.configRevision <= vault.config_revision &&
      proof.scope.connectionEpoch <= vault.connection_epoch && proof.scope.intentId === batch.intent_id &&
      proof.scope.revision === batch.projection_revision && proof.scope.view === batch.view_kind && sameIndex(index, proof.publishedIndex);
  });
}

export function batchAtCurrentVault(batch: StoredManifest, vault: VaultRecord): boolean {
  const { proof } = readStoredBatch(batch);
  // Earlier applied batches omitted the publication proof. They belong to the original location only.
  return proof ? scopeMatchesVault(proof.scope, vault) : vault.config_revision === 1;
}

export function currentVaultIndexMatches(db: SqliteDatabase, vault: VaultRecord, index: NonNullable<IndexSnapshot>): boolean {
  return currentVaultBatches(db, vault).some((batch) => matchingIndex(vault, batch, readStoredBatch(batch).proof, index));
}

function matchingIndex(vault: VaultRecord, batch: StoredBatch, proof: Publication | null, index: NonNullable<IndexSnapshot>): boolean {
  return proof ? scopeMatchesVault(proof.scope, vault) && sameIndex(index, proof.publishedIndex) :
    vault.config_revision === 1 && index.sha256 === sha256(indexBody(batch.projection_revision, batchName(batch.projection_revision, batch.intent_id)));
}

export async function vaultBatchIsPublished(vault: VaultRecord, batch: StoredBatch, observed?: IndexSnapshot): Promise<boolean> {
  const path = join(vault.root_path, INDEX_PATH);
  const index = observed === undefined ? await readIndexFile(path, vault.root_identity) : observed;
  const { proof, manifest } = readStoredBatch(batch);
  if (!index || !matchingIndex(vault, batch, proof, index)) return false;
  const batchDirectory = batchPath(vault.root_path, batchName(batch.projection_revision, batch.intent_id));
  return await projectionBatchMatches(batchDirectory, manifest) && indexSampleIsCurrent(path, index);
}

export function batchName(revision: number, intent?: string): string {
  if (intent && /^vault-sync-[0-9a-f]{24}-[0-9]+$/.test(intent)) return intent;
  return intent && /^intent_fact_[0-9a-f]{24}$/.test(intent) ? `standards-${intent}-${revision}` : String(revision);
}

export function indexBody(revision: number, batch = batchName(revision)): string {
  return `---\nkind: projection-index\nprojection_revision: ${revision}\n---\n\n当前批次：系统视图/批次/${batch}\n`;
}

export function writePublicationProof(scope: Scope, precedingIndex: IndexSnapshot, stagedIndex: NonNullable<IndexSnapshot>): string {
  const proof: Publication = {
    format, scope, precedingIndex: precedingIndex && bindIndex(precedingIndex),
    publishedIndex: bindIndex(stagedIndex),
  };
  return canonicalPayload(proof);
}

export function loadPublicationProof(db: SqliteDatabase, scope: Scope): Publication | 'conflict' | null {
  const row = db.prepare(`SELECT vault_id, intent_id, manifest_json, manifest_hash FROM projection_batches
    WHERE data_domain = ? AND view_kind = ? AND projection_revision = ? AND cleanup_state = 'pending' AND applied = 0`)
    .get(scope.domain, scope.view, scope.revision) as {
      vault_id: string; intent_id: string; manifest_json: string; manifest_hash: string;
    } | undefined;
  if (!row) return null;
  if (row.vault_id !== scope.vaultId || row.manifest_hash !== sha256(row.manifest_json)) return 'conflict';
  const proof = JSON.parse(row.manifest_json) as Publication | null;
  // T07 may have reserved this projection row; it has no filesystem publication proof yet.
  if (proof?.format !== format) return null;
  if (row.intent_id !== scope.intentId || !proof.scope || canonicalPayload(proof.scope) !== canonicalPayload(scope) ||
      proof.publishedIndex?.sha256 !== scope.indexSha256) return 'conflict';
  return proof;
}
