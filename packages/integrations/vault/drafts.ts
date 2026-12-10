import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, readFileSync, realpathSync, type Stats } from 'node:fs';
import { access, mkdir, open, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { z } from 'zod';
import { canonicalPayload, editIntentRequestSchema, editReceiptSchema, type Json } from '@patrick/contracts';
import { appendDomainEvent, withImmediateTransaction, type BlobStore, type SqliteDatabase } from '@patrick/storage';
import { queryEvidence, withdrawEvidence, type EvidencePack, type EvidenceQuery } from '../../domain/src/evidence.js';
import { publishCreateOnly, withVaultDraftPublication } from './create-file.js';
import { assertVaultWriteAllowed, confirmVault, connectVault, inspectVault, requireVault, type VaultConnection, type VaultRecord } from './connection.js';
import { resolveVaultKit } from './kit-path.js';
import { readVault, readVaultEdit, type VaultReadResult } from './reader.js';
import { projectPendingAdoption, publishAdoptionProjection, retryAdoptionProjection } from './adoption-projection.js';
import { projectVault, type ProjectionRequest, type ProjectionResult } from './projector.js';
import { pinVaultRoot } from './root-identity.js';
import { editKey, obsidianFileUri } from './uri.js';

export type EditIntentRequest = z.infer<typeof editIntentRequestSchema>;
export type EditReceipt = z.infer<typeof editReceiptSchema>;

export type VaultPrincipal = {
  account_id: string;
  caller_id: string;
  auth_epoch: number;
  authenticated_at: string;
  domains: string[];
  operations: string[];
};

export type VaultApiOptions = {
  blobs: BlobStore;
  now?: () => Date;
  captureHost?: string;
  beforeDraftWrite?: (editId: string) => void;
  afterDraftWrite?: (editId: string) => void;
  failProjection?: (revision: number) => boolean;
  onProjectionLock?: (domain: string, viewKind: string) => void;
};

type ReceiptRow = {
  edit_id: string;
  receipt_revision: number;
  file_state: EditReceipt['file']['state'];
  file_proof_ref: string | null;
  business_state: EditReceipt['business']['state'];
  candidate_id: string | null;
  result_ref: string | null;
  projection_state: EditReceipt['projection']['state'];
  projection_intent_id: string | null;
  projection_revision: number | null;
  superseded_by: string | null;
};

type IntentRow = {
  edit_id: string;
  account_id: string;
  data_domain: string;
  vault_id: string;
  operation: EditIntentRequest['operation'];
  active_key: string;
  draft_key: string | null;
  target_id: string | null;
  base_version: number | null;
  document_id: string | null;
  relative_path: string | null;
};

const releaseKit = resolveVaultKit(import.meta.url, '../../../assets/vault-kit/');
const TEMPLATE_PATH = join(releaseKit, '知识笔记.md');
const STANDARD_TEMPLATE_PATH = join(releaseKit, '标准修订.md');
const MAX_DRAFT_READ_BYTES = 8 * 1024 * 1024;

export function createVaultApi(db: SqliteDatabase, options: VaultApiOptions) {
  const now = () => (options.now ?? (() => new Date()))().toISOString();
  const captureHost = options.captureHost ?? hostname();

  return {
    connectVault(input: { accountId: string; deviceId: string; vaultId: string; root: string; domain: string }) {
      return connectVault(db, { ...input, captureHost, now: now() });
    },
    confirmVault(deviceId: string, vaultId: string) {
      return confirmVault(db, deviceId, vaultId, now());
    },
    inspectVault(deviceId: string, vaultId: string): Promise<VaultConnection> {
      return inspectVault(db, deviceId, vaultId);
    },
    readVault(vaultId: string): Promise<VaultReadResult> {
      return readVault(db, options.blobs, vaultId, now());
    },
    createEdit(principal: VaultPrincipal, input: EditIntentRequest): Promise<EditReceipt> {
      return createEdit(db, options, principal, input, now);
    },
    retryProjection(editId: string, expectedRevision: number): Promise<EditReceipt> {
      return retryProjection(db, editId, expectedRevision, now);
    },
    async checkEdit(editId: string, expectedRevision: number, authorize: () => void): Promise<EditReceipt> {
      const target = db.prepare('SELECT vault_id,relative_path FROM edit_intents WHERE edit_id=? AND closed_at IS NULL').get(editId) as {
        vault_id: string; relative_path: string | null;
      } | undefined;
      if (!target?.relative_path || receipt(db, editId).receipt_revision !== expectedRevision) throw new Error('CONFLICT');
      await readVaultEdit(db, options.blobs, target.vault_id, target.relative_path, now(), () => {
        authorize();
        if (receipt(db, editId).receipt_revision !== expectedRevision) throw new Error('CONFLICT');
      });
      return receipt(db, editId);
    },
    async retryAdoptedProjection(editId: string, expected: { receiptRevision: number; intentId: string; projectionRevision: number },
      authorize: () => void) {
      await retryAdoptionProjection(db, options.blobs, editId, expected, {
        now: now(), failProjection: options.failProjection, onProjectionLock: options.onProjectionLock,
      }, () => {
        authorize();
        const current = receipt(db, editId);
        const replay = ['current', 'superseded'].includes(current.projection.state) &&
          current.receipt_revision > expected.receiptRevision && current.projection.intent_id === expected.intentId &&
          current.projection.projection_revision === expected.projectionRevision && db.prepare(`SELECT 1 FROM edit_receipts
            WHERE edit_id=? AND receipt_revision=? AND business_state='adopted' AND projection_state='failed'
              AND projection_intent_id=? AND projection_revision=? AND candidate_id=? AND result_ref=?`)
            .get(editId, expected.receiptRevision, expected.intentId, expected.projectionRevision,
              current.business.candidate_id, current.business.result_ref);
        if (!replay) assertEditWriteAllowed(db, editId);
      });
      return receipt(db, editId);
    },
    projectPendingStandardAdoption(candidateId: string, reportId: string, authorize: () => void) {
      return projectPendingAdoption(db, options.blobs, candidateId, reportId, {
        now: now(), failProjection: options.failProjection, onProjectionLock: options.onProjectionLock, authorize: () => {
          authorize();
          const target = db.prepare('SELECT edit_id FROM standard_candidates WHERE candidate_id=?').get(candidateId) as { edit_id: string } | undefined;
          if (target) assertEditWriteAllowed(db, target.edit_id);
        },
      });
    },
    queryEvidence(query: EvidenceQuery, principal: VaultPrincipal): Promise<EvidencePack> {
      return queryEvidence(db, query, principal);
    },
    withdrawEvidence(input: { domain: string; evidenceId: string; reason: string }) {
      return Promise.resolve(withdrawEvidence(db, { ...input, now: now() }));
    },
    project(input: ProjectionRequest): Promise<ProjectionResult> {
      const projector = { now: now(), failProjection: options.failProjection, onProjectionLock: options.onProjectionLock,
        authorize: () => {
          if (input.editId) assertEditWriteAllowed(db, input.editId);
          else assertVaultWriteAllowed(db, requireVault(db, input.vaultId));
        } };
      return input.viewKind === 'standards' && input.editId
        ? publishAdoptionProjection(db, options.blobs, input, projector)
        : projectVault(db, input, projector);
    },
    fileUri(editId: string): string {
      const intent = db.prepare('SELECT relative_path, vault_id, closed_at FROM edit_intents WHERE edit_id = ?').get(editId) as {
        relative_path: string | null;
        vault_id: string;
        closed_at: string | null;
      } | undefined;
      if (!intent?.relative_path) throw new Error('NOT_FOUND');
      if (intent.closed_at !== null) throw new Error('CONFLICT');
      const vault = requireVault(db, intent.vault_id);
      if (intent.relative_path.includes('#')) throw new Error('OBSIDIAN_URI_UNSUPPORTED_PATH');
      return obsidianFileUri(basename(vault.root_path), intent.relative_path);
    },
  };
}

function assertEditWriteAllowed(db: SqliteDatabase, editId: string): void {
  const intent = db.prepare('SELECT vault_id,account_id,data_domain FROM edit_intents WHERE edit_id=?').get(editId) as {
    vault_id: string; account_id: string; data_domain: string;
  } | undefined;
  if (!intent) throw new Error('NOT_FOUND');
  const vault = assertVaultWriteAllowed(db, requireVault(db, intent.vault_id));
  if (vault.account_id !== intent.account_id || vault.data_domain !== intent.data_domain || vault.status !== 'connected') {
    throw new Error('CONFLICT');
  }
}

async function createEdit(
  db: SqliteDatabase,
  options: VaultApiOptions,
  principal: VaultPrincipal,
  input: EditIntentRequest,
  now: () => string,
): Promise<EditReceipt> {
  if (!principal.operations.includes('owner') && !principal.operations.includes('edits.write')) throw new Error('FORBIDDEN');
  const vault = connectedVault(db, principal, input.vault_id);
  try {
    await access(vault.root_path, constants.W_OK);
  } catch {
    throw new Error('FORBIDDEN');
  }
  const active = activeKey(input);
  const existing = openIntent(db, vault, active);
  if (existing) return reopen(db, vault, existing, now);
  assertVaultWriteAllowed(db, vault);
  const plan = planEdit(db, vault, input);
  const editId = randomUUID();
  const stamped = now();
  withImmediateTransaction(db, () => {
    assertVaultWriteAllowed(db, vault);
    db.prepare(`INSERT INTO edit_intents (
      edit_id, account_id, data_domain, vault_id, operation, active_key, draft_key, target_id, base_version,
      document_id, relative_path, request_hash, closed_at, schema_version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '1.0', ?, ?)`).run(
      editId,
      principal.account_id,
      vault.data_domain,
      vault.vault_id,
      input.operation,
      active,
      'draft_key' in input ? input.draft_key : null,
      plan.targetId,
      plan.baseVersion,
      plan.documentId,
      plan.relativePath,
      requestHash(input),
      stamped,
      stamped,
    );
    if (plan.writes) {
      db.prepare(`INSERT INTO draft_intents (
        edit_id, vault_id, relative_path, document_id, template_hash, proof_hash, proof_identity, write_state, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, NULL, NULL, 'pending', ?, ?)`).run(
        editId,
        vault.vault_id,
        plan.relativePath,
        plan.documentId,
        plan.bytes ? sha256(plan.bytes) : null,
        stamped,
        stamped,
      );
    }
    insertReceipt(db, {
      editId,
      revision: 0,
      fileState: plan.writes ? 'preparing' : 'awaiting_save',
      proof: null,
      business: plan.business,
      projection: 'not_due',
      intentId: null,
      projectionRevision: null,
      supersededBy: null,
      now: stamped,
    });
    appendDomainEvent(db, {
      eventId: `edit.receipt:${editId}:0`,
      aggregateId: editId,
      aggregateVersion: 0,
      accountId: principal.account_id,
      dataDomain: vault.data_domain,
      payload: { type: 'edit.receipt.changed', edit_id: editId, operation: input.operation },
      destination: 'vault',
    });
  });
  const { bytes } = plan;
  if (!plan.writes || !bytes) return receipt(db, editId);
  return withVaultDraftPublication(vault, async () => {
    options.beforeDraftWrite?.(editId);
    const outcome = await placeDraft(vault.root_path, plan.relativePath, bytes, bindDraftDirectories(vault),
      () => assertVaultWriteAllowed(db, vault));
    if (outcome === 'created') options.afterDraftWrite?.(editId);
    const observed = now();
    withImmediateTransaction(db, () => {
      assertVaultWriteAllowed(db, vault);
      const proof = outcome === 'created' ? sha256(bytes) : null;
      const fileState = outcome === 'created' ? 'awaiting_save' : 'conflict';
      insertReceipt(db, {
        editId,
        revision: 1,
        fileState,
        proof,
        business: plan.business,
        projection: 'not_due',
        intentId: null,
        projectionRevision: null,
        supersededBy: null,
        now: observed,
      });
      db.prepare(`UPDATE draft_intents SET write_state = ?, proof_hash = ?, updated_at = ? WHERE edit_id = ?`).run(
        outcome === 'created' ? 'written' : 'conflict',
        proof,
        observed,
        editId,
      );
      appendDomainEvent(db, {
        eventId: `edit.receipt:${editId}:1`,
        aggregateId: editId,
        aggregateVersion: 1,
        accountId: principal.account_id,
        dataDomain: vault.data_domain,
        payload: { type: 'edit.receipt.changed', edit_id: editId, file_state: fileState },
        destination: 'vault',
      });
    });
    return receipt(db, editId);
  });
}

async function reopen(db: SqliteDatabase, vault: VaultRecord, intent: IntentRow, now: () => string): Promise<EditReceipt> {
  const current = receipt(db, intent.edit_id);
  const relativePath = intent.relative_path;
  if (!relativePath || intent.operation === 'edit_original' || current.file.state !== 'preparing') return current;
  return withVaultDraftPublication(vault, async () => {
    assertVaultWriteAllowed(db, vault);
    const destination = resolveInside(vault.root_path, relativePath);
    const assertDirectories = bindDraftDirectories(vault);
    let observed = await readDraftProof(destination, assertDirectories);
    if (!observed) {
      const draft = db.prepare('SELECT write_state FROM draft_intents WHERE edit_id = ?').get(intent.edit_id) as { write_state: string } | undefined;
      if (draft && draft.write_state !== 'pending') return current;
      const bytes = plannedBytes(intent);
      if (!bytes) return current;
      const outcome = await placeDraft(vault.root_path, relativePath, bytes, assertDirectories,
        () => assertVaultWriteAllowed(db, vault));
      if (outcome === 'created') {
        const proof = sha256(bytes);
        const stamped = now();
        withImmediateTransaction(db, () => {
          assertVaultWriteAllowed(db, vault);
          assertDirectories(dirname(destination));
          insertReceipt(db, {
            editId: intent.edit_id,
            revision: current.receipt_revision + 1,
            fileState: 'awaiting_save',
            proof,
            business: current.business.state,
            projection: current.projection.state,
            intentId: current.projection.intent_id,
            projectionRevision: current.projection.projection_revision,
            supersededBy: current.projection.superseded_by,
            now: stamped,
          });
          db.prepare(`UPDATE draft_intents SET write_state = 'written', proof_hash = ?, template_hash = COALESCE(template_hash, ?), updated_at = ? WHERE edit_id = ?`).run(
            proof,
            proof,
            stamped,
            intent.edit_id,
          );
        });
        return receipt(db, intent.edit_id);
      }
      observed = await readDraftProof(destination, assertDirectories);
      if (!observed) return current;
    }
    const { hash, sample } = observed;
    const stamped = now();
    withImmediateTransaction(db, () => {
      assertVaultWriteAllowed(db, vault);
      assertDirectories(dirname(destination));
      const live = lstatSync(destination, { throwIfNoEntry: false });
      if (!live || !sameDraftFile(sample, live)) throw new Error('CONFLICT');
      insertReceipt(db, {
        editId: intent.edit_id,
        revision: current.receipt_revision + 1,
        fileState: 'awaiting_save',
        proof: hash,
        business: current.business.state,
        projection: current.projection.state,
        intentId: current.projection.intent_id,
        projectionRevision: current.projection.projection_revision,
        supersededBy: current.projection.superseded_by,
        now: stamped,
      });
      db.prepare(`UPDATE draft_intents SET write_state = 'written', proof_hash = ?, updated_at = ? WHERE edit_id = ?`).run(hash, stamped, intent.edit_id);
    });
    return receipt(db, intent.edit_id);
  });
}

function planEdit(db: SqliteDatabase, vault: VaultRecord, input: EditIntentRequest): {
  targetId: string | null;
  baseVersion: number | null;
  documentId: string;
  relativePath: string;
  writes: boolean;
  bytes?: Buffer;
  business: EditReceipt['business']['state'];
} {
  if (input.operation === 'edit_original') {
    const document = db.prepare(`SELECT document_id, relative_path, observed_seq, knowledge_id FROM vault_documents
      WHERE vault_id = ? AND document_id = ? AND tombstone = 0`).get(vault.vault_id, input.document_id) as {
      document_id: string;
      relative_path: string;
      observed_seq: number;
      knowledge_id: string | null;
    } | undefined;
    if (!document || document.knowledge_id !== input.knowledge_id || document.observed_seq !== input.expected_source_revision) {
      throw new Error('CONFLICT');
    }
    return {
      targetId: document.document_id,
      baseVersion: input.expected_source_revision,
      documentId: document.document_id,
      relativePath: document.relative_path,
      writes: false,
      business: 'not_started',
    };
  }
  if (input.operation === 'supplement_knowledge') {
    const knowledge = db.prepare(`SELECT revision FROM knowledge_records
      WHERE knowledge_id = ? AND account_id = ? AND data_domain = ?`).get(input.knowledge_id, vault.account_id, vault.data_domain) as {
      revision: number;
    } | undefined;
    if (!knowledge || knowledge.revision !== input.expected_knowledge_revision) throw new Error('CONFLICT');
    const documentId = `doc_${sha256(`${vault.vault_id}\0supplement\0${input.knowledge_id}`).slice(0, 24)}`;
    const relativePath = `知识笔记/补充/${safeSegment(input.knowledge_id)}.md`;
    return {
      targetId: input.knowledge_id,
      baseVersion: input.expected_knowledge_revision,
      documentId,
      relativePath,
      writes: true,
      bytes: supplementBytes(documentId, input.knowledge_id),
      business: 'not_started',
    };
  }
  if (input.operation === 'create_standard') {
    if (input.expected_active_version !== null) throw new Error('UNPROCESSABLE');
    const authority = db.prepare('SELECT active_version FROM authority_facts WHERE account_id = ? AND data_domain = ?').get(vault.account_id, vault.data_domain) as {
      active_version: number | null;
    } | undefined;
    if (authority && authority.active_version !== null) throw new Error('CONFLICT');
    const standardId = `std_${sha256(`${vault.account_id}\0${vault.data_domain}\0${input.draft_key}`).slice(0, 24)}`;
    const documentId = `doc_${sha256(`${vault.vault_id}\0standard\0${input.draft_key}`).slice(0, 24)}`;
    return {
      targetId: standardId,
      baseVersion: null,
      documentId,
      relativePath: `标准修订/${safeSegment(input.draft_key)}.md`,
      writes: true,
      bytes: Buffer.from(standardDraft({ patrickId: documentId, standardId, baseVersion: null }), 'utf8'),
      business: 'not_started',
    };
  }
  const known = db.prepare(`SELECT target_id FROM edit_intents
    WHERE vault_id = ? AND operation = 'create_standard' AND target_id = ?`).get(vault.vault_id, input.standard_id) as { target_id: string } | undefined;
  const standard = db.prepare('SELECT active_version FROM standards WHERE standard_id = ? AND data_domain = ?').get(input.standard_id, vault.data_domain) as {
    active_version: number | null;
  } | undefined;
  if (!known && !standard) throw new Error('CONFLICT');
  const authority = db.prepare('SELECT active_version FROM authority_facts WHERE account_id = ? AND data_domain = ?').get(vault.account_id, vault.data_domain) as {
    active_version: number | null;
  } | undefined;
  const active = standard ? standard.active_version : authority?.active_version ?? null;
  const documentId = `doc_${sha256(`${vault.vault_id}\0revise\0${input.standard_id}\0${input.base_version}`).slice(0, 24)}`;
  return {
    targetId: input.standard_id,
    baseVersion: input.base_version,
    documentId,
    relativePath: `标准修订/修订-${safeSegment(input.standard_id)}-v${input.base_version}.md`,
    writes: true,
    bytes: Buffer.from(standardDraft({ patrickId: documentId, standardId: input.standard_id, baseVersion: input.base_version }), 'utf8'),
    business: active === input.base_version ? 'pending' : 'stale',
  };
}

function retryProjection(db: SqliteDatabase, editId: string, expectedRevision: number, now: () => string): Promise<EditReceipt> {
  const intent = db.prepare('SELECT edit_id, account_id, data_domain, vault_id FROM edit_intents WHERE edit_id = ?').get(editId) as {
    edit_id: string;
    account_id: string;
    data_domain: string;
    vault_id: string;
  } | undefined;
  if (!intent) throw new Error('NOT_FOUND');
  const pointer = db.prepare(`SELECT projection_revision, intent_id FROM projection_pointers
    WHERE data_domain = ? AND view_kind = 'knowledge'`).get(intent.data_domain) as {
    projection_revision: number;
    intent_id: string;
  } | undefined;
  const current = receipt(db, editId);
  if (!pointer || expectedRevision >= pointer.projection_revision || current.projection.projection_revision === pointer.projection_revision) {
    return Promise.resolve(current);
  }
  const vault = requireVault(db, intent.vault_id);
  const stamped = now();
  withImmediateTransaction(db, () => {
    assertVaultWriteAllowed(db, vault);
    assertEditWriteAllowed(db, editId);
    const sameIntent = db.prepare(`SELECT 1 FROM edit_intents
      WHERE edit_id=? AND account_id=? AND data_domain=? AND vault_id=?`)
      .get(editId, intent.account_id, intent.data_domain, intent.vault_id);
    const samePointer = db.prepare(`SELECT 1 FROM projection_pointers
      WHERE data_domain=? AND view_kind='knowledge' AND projection_revision=? AND intent_id=?`)
      .get(intent.data_domain, pointer.projection_revision, pointer.intent_id);
    if (!sameIntent || !samePointer) throw new Error('CONFLICT');
    insertReceipt(db, {
      editId,
      revision: current.receipt_revision + 1,
      fileState: current.file.state,
      proof: current.file.proof_ref,
      business: current.business.state,
      projection: 'superseded',
      intentId: pointer.intent_id,
      projectionRevision: pointer.projection_revision,
      supersededBy: pointer.intent_id,
      now: stamped,
    });
    appendDomainEvent(db, {
      eventId: `edit.receipt:${editId}:retry:${expectedRevision}`,
      aggregateId: editId,
      aggregateVersion: current.receipt_revision + 1,
      accountId: intent.account_id,
      dataDomain: intent.data_domain,
      payload: { type: 'edit.receipt.changed', edit_id: editId, projection_revision: pointer.projection_revision },
      destination: 'vault',
    });
  });
  return Promise.resolve(receipt(db, editId));
}

function connectedVault(db: SqliteDatabase, principal: VaultPrincipal, vaultId?: string): VaultRecord {
  const rows = db.prepare(`SELECT vault_id, data_domain FROM vaults WHERE account_id=? AND status='connected' AND (? IS NULL OR vault_id=?)`).all(principal.account_id, vaultId ?? null, vaultId ?? null) as {
    vault_id: string;
    data_domain: string;
  }[];
  const visible = rows.filter((row) => principal.domains.includes(row.data_domain));
  const chosen = visible[0];
  if (!chosen || visible.length !== 1) throw new Error(visible.length === 0 ? 'FORBIDDEN' : 'UNPROCESSABLE');
  return requireVault(db, chosen.vault_id);
}

function openIntent(db: SqliteDatabase, vault: VaultRecord, active: string): IntentRow | undefined {
  return db.prepare(`SELECT edit_id, account_id, data_domain, vault_id, operation, active_key, draft_key, target_id,
      base_version, document_id, relative_path
    FROM edit_intents
    WHERE account_id = ? AND data_domain = ? AND active_key = ? AND closed_at IS NULL`).get(
    vault.account_id,
    vault.data_domain,
    active,
  ) as IntentRow | undefined;
}

function activeKey(input: EditIntentRequest): string {
  if (input.operation === 'edit_original') return editKey(input.operation, input.document_id, input.expected_source_revision, '');
  if (input.operation === 'supplement_knowledge') return editKey(input.operation, input.knowledge_id, input.expected_knowledge_revision, input.draft_key);
  if (input.operation === 'create_standard') return editKey(input.operation, null, null, input.draft_key);
  return editKey(input.operation, input.standard_id, input.base_version, input.draft_key);
}

function insertReceipt(db: SqliteDatabase, input: {
  editId: string;
  revision: number;
  fileState: EditReceipt['file']['state'];
  proof: string | null;
  business: EditReceipt['business']['state'];
  projection: EditReceipt['projection']['state'];
  intentId: string | null;
  projectionRevision: number | null;
  supersededBy: string | null;
  now: string;
}): void {
  db.prepare(`INSERT INTO edit_receipts (
    edit_id, receipt_revision, file_state, file_proof_ref, business_state, candidate_id, result_ref,
    projection_state, projection_intent_id, projection_revision, superseded_by, created_at
  ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`).run(
    input.editId,
    input.revision,
    input.fileState,
    input.proof,
    input.business,
    input.projection,
    input.intentId,
    input.projectionRevision,
    input.supersededBy,
    input.now,
  );
}

function receipt(db: SqliteDatabase, editId: string): EditReceipt {
  const row = db.prepare(`SELECT edit_id, receipt_revision, file_state, file_proof_ref, business_state, candidate_id,
      result_ref, projection_state, projection_intent_id, projection_revision, superseded_by
    FROM edit_receipts WHERE edit_id = ? ORDER BY receipt_revision DESC LIMIT 1`).get(editId) as ReceiptRow | undefined;
  if (!row) throw new Error('NOT_FOUND');
  return {
    edit_id: row.edit_id,
    receipt_revision: row.receipt_revision,
    file: { state: row.file_state, proof_ref: row.file_proof_ref },
    business: { state: row.business_state, candidate_id: row.candidate_id, result_ref: row.result_ref },
    projection: {
      state: row.projection_state,
      intent_id: row.projection_intent_id,
      projection_revision: row.projection_revision,
      superseded_by: row.superseded_by,
    },
  };
}

async function placeDraft(root: string, relativePath: string, bytes: Buffer,
  assertDirectories: (...directories: string[]) => void, authorize: () => void): Promise<'created' | 'exists'> {
  const destination = resolveInside(root, relativePath);
  const stageDirectory = join(root, '.patrick-staging');
  const publishStageDirectory = join(dirname(destination), '.patrick-staging');
  const assertPlacement = () => {
    authorize();
    assertDirectories(publishStageDirectory, stageDirectory);
  };
  assertPlacement();
  await mkdir(stageDirectory, { recursive: true });
  assertPlacement();
  const staged = join(stageDirectory, `${randomUUID()}.md`);
  const handle = await open(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    return await publishCreateOnly(staged, destination, assertPlacement);
  } finally {
    assertDirectories(stageDirectory);
    await rm(staged, { force: true });
  }
}

function bindDraftDirectories(vault: VaultRecord) {
  const root = vault.root_path;
  const pin = lstatSync(root, { throwIfNoEntry: false }) && pinVaultRoot(root, vault.physical_root, vault.root_identity);
  if (!pin) throw new Error('CONFLICT');
  return (...directories: string[]) => {
    if (!lstatSync(root, { throwIfNoEntry: false }) || !pin.isCurrent()) throw new Error('CONFLICT');
    for (const directory of directories) {
      let path = root;
      for (const part of relative(root, directory).split(sep)) {
        if (!part) continue;
        path = join(path, part);
        const info = lstatSync(path, { throwIfNoEntry: false });
        if (!info) break;
        if (!info.isDirectory() || realpathSync(path).normalize('NFC') !== path.normalize('NFC')) throw new Error('CONFLICT');
      }
    }
  };
}

function resolveInside(root: string, relativePath: string): string {
  const target = resolve(root, ...relativePath.split('/'));
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (target === root || !target.startsWith(prefix)) throw new Error('UNPROCESSABLE');
  return target;
}

function safeSegment(value: string): string {
  if (!value || value.includes('/') || value.includes('\\') || value.includes('..') || value.includes('\0')) throw new Error('UNPROCESSABLE');
  return value;
}

function plannedBytes(intent: IntentRow): Buffer | undefined {
  if (!intent.document_id || !intent.target_id) return undefined;
  if (intent.operation === 'supplement_knowledge') return supplementBytes(intent.document_id, intent.target_id);
  if (intent.operation === 'create_standard') {
    return Buffer.from(standardDraft({ patrickId: intent.document_id, standardId: intent.target_id, baseVersion: null }), 'utf8');
  }
  if (intent.operation === 'revise_standard') {
    return Buffer.from(standardDraft({
      patrickId: intent.document_id,
      standardId: intent.target_id,
      baseVersion: intent.base_version,
    }), 'utf8');
  }
  return undefined;
}

function supplementBytes(documentId: string, knowledgeId: string): Buffer {
  const template = readTemplate();
  return Buffer.from(template.replace('patrick_id:', `patrick_id: ${documentId}`).replace('knowledge_id:', `knowledge_id: ${knowledgeId}`), 'utf8');
}

function standardDraft(input: { patrickId: string; standardId: string; baseVersion: number | null }): string {
  const base = input.baseVersion === null ? '' : String(input.baseVersion);
  return readFileSync(STANDARD_TEMPLATE_PATH, 'utf8')
    .replace('patrick_id:', `patrick_id: ${input.patrickId}`)
    .replace('standard_id:', `standard_id: ${input.standardId}`)
    .replace('base_version:', `base_version: ${base}`);
}

function readTemplate(): string {
  return readFileSync(TEMPLATE_PATH, 'utf8');
}

function requestHash(input: EditIntentRequest): string {
  return sha256(Buffer.from(canonicalPayload(input as unknown as Json)));
}

function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function readDraftProof(path: string, assertDirectories: (...directories: string[]) => void)
  : Promise<{ hash: string; sample: Stats } | undefined> {
  assertDirectories(dirname(path));
  const named = lstatSync(path, { throwIfNoEntry: false });
  if (!named) return;
  if (!named.isFile() || named.size > MAX_DRAFT_READ_BYTES) throw new Error('CONFLICT');

  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error: NodeJS.ErrnoException) => {
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code ?? '')) throw new Error('CONFLICT', { cause: error });
      throw error;
    });
  try {
    const before = await file.stat();
    if (!sameDraftFile(named, before)) throw new Error('CONFLICT');
    const bytes = Buffer.alloc(before.size);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const after = await file.stat();
    if (bytesRead !== before.size || !sameDraftFile(before, after)) throw new Error('CONFLICT');
    return { hash: sha256(bytes), sample: after };
  } finally {
    await file.close();
  }
}

function sameDraftFile(expected: Stats, actual: Stats): boolean {
  return actual.isFile() && actual.dev === expected.dev && actual.ino === expected.ino &&
    actual.size === expected.size && actual.mtimeMs === expected.mtimeMs && actual.ctimeMs === expected.ctimeMs;
}
