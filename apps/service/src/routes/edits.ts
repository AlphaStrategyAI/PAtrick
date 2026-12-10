import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, realpathSync, type Stats } from 'node:fs';
import { mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Context, Hono } from 'hono';
import { routes, saveEditDraftRequestSchema, type Json } from '@patrick/contracts';
import { commandFingerprint, recordCommand, withImmediateTransaction, type SqliteDatabase } from '@patrick/storage';
import { assertVaultWriteAllowed, requireVault } from '@patrick/integrations/vault/connection';
import { withVaultDraftPublication } from '@patrick/integrations/vault/create-file';
import type { EditIntentRequest, createVaultApi } from '@patrick/integrations/vault/drafts';
import { pinVaultRoot } from '../../../../packages/integrations/vault/root-identity.js';
import { assertDomainPermission, domainsWithPermission, snapshot, type Principal } from '../auth.js';
import { assertBusinessWrite } from '../recovery-runtime.js';
import { ApiError } from '../errors.js';
import { domainPrincipal, learningDomain, queryParameter, vaultRelativePath } from './learning-scope.js';
import { assertPayloadHash, assertWriteOrigin, handle, readJson, requirePermission, routeId } from './http.js';

type VaultApi = ReturnType<typeof createVaultApi>;
type Ready = () => { db: SqliteDatabase; api: VaultApi; now: () => Date };
type Envelope<T> = { client_request_id: string; expected_revision: number | null; payload_hash: string; payload: T };

const createRequest = routeRequest('createEdit');
const retryRequest = routeRequest('retryEditProjection');
const checkRequest = routeRequest('checkEdit');
const DRAFT_ROOT_DIRS = new Set(['知识笔记', '判断案例', '标准修订']);
const MAX_DRAFT_BYTES = 4 * 1024 * 1024;

export function mountEditRoutes(app: Hono, ready: Ready): void {
  app.post('/api/v1/edits', (c) => handle(c, () => create(c, ready)));
  app.get('/api/v1/edits/:id', (c) => handle(c, () => readEdit(c, ready)));
  app.get('/api/v1/edits/:id/destination', (c) => handle(c, () => readDestination(c, ready)));
  app.get('/api/v1/edits/:id/draft', (c) => handle(c, () => readDraft(c, ready)));
  app.put('/api/v1/edits/:id/draft', (c) => handle(c, () => saveDraft(c, ready)));
  app.post('/api/v1/edits/:id/checks', (c) => handle(c, () => check(c, ready)));
  app.post('/api/v1/edits/:id/projection-retries', (c) => handle(c, () => retry(c, ready)));
}

async function create(c: Context, ready: Ready): Promise<Response> {
  assertWriteOrigin(c.req.raw);
  const principal = await requirePermission(c.req.raw, 'edits.write');
  const parsed = createRequest.safeParse(await readJson(c.req.raw));
  if (!parsed.success) throw new ApiError(422, 'UNPROCESSABLE', { reason: 'schema' });
  const body = parsed.data as Envelope<EditIntentRequest>;
  if (body.expected_revision !== null) throw new ApiError(422, 'UNPROCESSABLE', { reason: 'expected_revision' });
  assertPayloadHash(body.payload as unknown as Json, body.payload_hash);
  const { db, api, now } = ready();
  const vault = connectedVault(db, principal, body.payload.vault_id);
  const commandId = existingCommand(db, principal, body.client_request_id, fingerprint(body, vault));
  if (commandId) return c.json(accepted(commandId, commandEditId(db, commandId)), 202);
  let seededNewKnowledgeId: string | undefined;
  if (body.payload.operation === 'supplement_knowledge' && body.payload.expected_knowledge_revision === 0) {
    seededNewKnowledgeId = seedNewKnowledgeStub(db, principal.account_id, vault.data_domain, body.payload.knowledge_id, now().toISOString());
  }
  let edit: Awaited<ReturnType<VaultApi['createEdit']>>;
  try {
    edit = await api.createEdit(domainPrincipal(db, principal, vault.data_domain), { ...body.payload, vault_id: vault.vault_id });
  } catch (error) {
    if (seededNewKnowledgeId) {
      cleanupNewKnowledgeStub(db, principal.account_id, vault.data_domain, seededNewKnowledgeId);
    }
    throw error;
  }
  const created = storeCommand(db, principal, {
    operation: 'createEdit',
    resourceId: edit.edit_id,
    dataDomain: vault.data_domain,
    clientRequestId: body.client_request_id,
    expectedRevision: null,
    payloadHash: body.payload_hash,
    permission: 'edits.write',
    fingerprint: fingerprint(body, vault),
  });
  return c.json(accepted(created, edit.edit_id), 202);
}

async function readEdit(c: Context, ready: Ready): Promise<Response> {
  const principal = await requirePermission(c.req.raw, 'edits.read');
  const { db, now } = ready();
  const editId = routeId(c.req.param('id'));
  const intent = db.prepare('SELECT account_id, data_domain FROM edit_intents WHERE edit_id = ?').get(editId) as {
    account_id: string;
    data_domain: string;
  } | undefined;
  const domain = learningDomain(db, principal, 'edits.read', queryParameter(c, 'domain'));
  if (!intent || intent.account_id !== principal.account_id || intent.data_domain !== domain) {
    throw new ApiError(403, 'FORBIDDEN', { reason: 'scope' });
  }
  const row = db.prepare(`SELECT edit_id, receipt_revision, file_state, file_proof_ref, business_state, candidate_id,
      result_ref, projection_state, projection_intent_id, projection_revision, superseded_by
    FROM edit_receipts WHERE edit_id = ? ORDER BY receipt_revision DESC LIMIT 1`).get(editId) as {
    edit_id: string;
    receipt_revision: number;
    file_state: 'preparing' | 'awaiting_save' | 'collected' | 'invalid' | 'conflict';
    file_proof_ref: string | null;
    business_state: 'not_started' | 'pending' | 'verifying' | 'evaluating' | 'adopted' | 'not_adopted' | 'stale';
    candidate_id: string | null;
    result_ref: string | null;
    projection_state: 'not_due' | 'pending' | 'current' | 'failed' | 'cleanup_pending' | 'superseded';
    projection_intent_id: string | null;
    projection_revision: number | null;
    superseded_by: string | null;
  } | undefined;
  if (!row) throw new ApiError(403, 'FORBIDDEN', { reason: 'scope' });
  return c.json(snapshot({ ...principal, domains: [domain] }, {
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
  }, now(), db));
}

async function readDestination(c: Context, ready: Ready): Promise<Response> {
  const principal = await requirePermission(c.req.raw, 'edits.read');
  const { db, api, now } = ready();
  const editId = routeId(c.req.param('id'));
  const domain = learningDomain(db, principal, 'edits.read', queryParameter(c, 'domain'));
  const target = db.prepare(`SELECT e.vault_id,e.relative_path,e.document_id,v.root_path,
    COALESCE(d.observed_seq,CASE WHEN e.operation='edit_original' THEN e.base_version ELSE 0 END) AS observed_seq
    FROM edit_intents e JOIN vaults v ON v.vault_id=e.vault_id AND v.account_id=e.account_id AND v.data_domain=e.data_domain
    LEFT JOIN vault_documents d ON d.document_id=e.document_id AND d.account_id=e.account_id
      AND d.data_domain=e.data_domain AND d.vault_id=e.vault_id
    WHERE e.edit_id=? AND e.account_id=? AND e.data_domain=? AND v.status='connected'`)
    .get(editId, principal.account_id, domain) as {
      vault_id: string; relative_path: string | null; document_id: string | null; root_path: string; observed_seq: number;
    } | undefined;
  if (!target?.document_id || !target.relative_path || !vaultRelativePath(target.relative_path)) {
    throw new ApiError(403, 'FORBIDDEN', { reason: 'scope' });
  }
  const vaultName = basename(target.root_path);
  let obsidianUri: string | undefined;
  if (!target.relative_path.includes('#') && vaultName && !/[/\\:\p{Cc}]/u.test(vaultName)) {
    try {
      obsidianUri = api.fileUri(editId);
    } catch {
      obsidianUri = undefined;
    }
  }
  return c.json(snapshot({ ...principal, domains: [domain] }, {
    vault_id: target.vault_id,
    document_id: target.document_id,
    observed_seq: target.observed_seq,
    relative_path: target.relative_path,
    ...(obsidianUri ? { obsidian_uri: obsidianUri } : {}),
  }, now(), db));
}

async function readDraft(c: Context, ready: Ready): Promise<Response> {
  const principal = await requirePermission(c.req.raw, 'edits.read');
  const { db, now } = ready();
  const editId = routeId(c.req.param('id'));
  const domain = learningDomain(db, principal, 'edits.read', queryParameter(c, 'domain'));
  const intent = loadScopedEditIntent(db, editId, principal.account_id, domain);
  const relativePath = assertSafeDraftRelativePath(intent.relative_path);
  const vault = requireVault(db, intent.vault_id);
  if (vault.account_id !== principal.account_id || vault.data_domain !== domain || vault.status !== 'connected') {
    throw new ApiError(403, 'FORBIDDEN', { reason: 'scope' });
  }
  const pin = pinVaultRoot(vault.root_path, vault.physical_root, vault.root_identity);
  if (!pin) throw new ApiError(409, 'CONFLICT', { reason: 'vault_root' });
  const destination = resolveInsideVault(vault.root_path, relativePath);
  assertPhysicalAncestors(vault.root_path, dirname(destination), () => {
    if (!pin.isCurrent()) throw new ApiError(409, 'CONFLICT', { reason: 'vault_root' });
  });
  const read = await readRegularDraftFile(destination, () => {
    if (!pin.isCurrent()) throw new ApiError(409, 'CONFLICT', { reason: 'vault_root' });
  });
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(read.bytes);
  } catch {
    throw new ApiError(422, 'UNPROCESSABLE', { reason: 'utf8' });
  }
  return c.json(snapshot({ ...principal, domains: [domain] }, {
    edit_id: intent.edit_id,
    vault_id: intent.vault_id,
    relative_path: relativePath,
    content,
    content_hash: sha256(read.bytes),
    updated_at: new Date(read.stat.mtimeMs).toISOString(),
  }, now(), db));
}

async function saveDraft(c: Context, ready: Ready): Promise<Response> {
  assertWriteOrigin(c.req.raw);
  const principal = await requirePermission(c.req.raw, 'edits.write');
  const parsed = saveEditDraftRequestSchema.safeParse(await readJson(c.req.raw));
  if (!parsed.success) throw new ApiError(422, 'UNPROCESSABLE', { reason: 'schema' });
  const bytes = Buffer.from(parsed.data.content, 'utf8');
  if (bytes.byteLength > MAX_DRAFT_BYTES) throw new ApiError(422, 'UNPROCESSABLE', { reason: 'draft_too_large' });
  const { db, now } = ready();
  const editId = routeId(c.req.param('id'));
  const rawIntent = db.prepare(`SELECT edit_id, account_id, data_domain, vault_id, relative_path, closed_at
    FROM edit_intents WHERE edit_id = ?`).get(editId) as {
    edit_id: string;
    account_id: string;
    data_domain: string;
    vault_id: string;
    relative_path: string | null;
    closed_at: string | null;
  } | undefined;
  if (!rawIntent || rawIntent.account_id !== principal.account_id) {
    throw new ApiError(403, 'FORBIDDEN', { reason: 'scope' });
  }
  if (parsed.data.domain !== undefined && parsed.data.domain !== rawIntent.data_domain) {
    throw new ApiError(403, 'FORBIDDEN', { reason: 'scope' });
  }
  assertDomainPermission(db, principal, rawIntent.data_domain, 'edits.write');
  assertBusinessWrite(db, rawIntent.data_domain);
  if (rawIntent.closed_at !== null) throw new ApiError(409, 'CONFLICT', { reason: 'closed' });
  const relativePath = assertSafeDraftRelativePath(rawIntent.relative_path);
  const vault = requireVault(db, rawIntent.vault_id);
  if (vault.account_id !== principal.account_id || vault.data_domain !== rawIntent.data_domain || vault.status !== 'connected') {
    throw new ApiError(403, 'FORBIDDEN', { reason: 'scope' });
  }
  assertVaultWriteAllowed(db, vault);
  const pin = pinVaultRoot(vault.root_path, vault.physical_root, vault.root_identity);
  if (!pin) throw new ApiError(409, 'CONFLICT', { reason: 'vault_root' });
  const assertLive = () => {
    assertVaultWriteAllowed(db, vault);
    if (!pin.isCurrent()) throw new ApiError(409, 'CONFLICT', { reason: 'vault_root' });
  };
  return withVaultDraftPublication(vault, async () => {
    const destination = resolveInsideVault(vault.root_path, relativePath);
    await ensurePhysicalAncestors(vault.root_path, dirname(destination), assertLive);

    let previousStat: Stats | undefined;
    const existingInfo = lstatSync(destination, { throwIfNoEntry: false });
    if (existingInfo) {
      if (existingInfo.isSymbolicLink() || !existingInfo.isFile()) {
        throw new ApiError(403, 'FORBIDDEN', { reason: 'unsafe_path' });
      }
      const existing = await readRegularDraftFile(destination, assertLive);
      previousStat = existing.stat;
      if (parsed.data.expected_content_hash && sha256(existing.bytes) !== parsed.data.expected_content_hash) {
        throw new ApiError(409, 'CONFLICT', { reason: 'content_hash' });
      }
    } else if (parsed.data.expected_content_hash) {
      throw new ApiError(409, 'CONFLICT', { reason: 'content_hash' });
    }

    const stageDir = join(vault.root_path, '.patrick-staging');
    await ensurePhysicalAncestors(vault.root_path, stageDir, assertLive);
    const staged = join(stageDir, `draft-${randomUUID()}.md`);
    let renamed = false;
    try {
      assertLive();
      const handle = await open(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      assertLive();
      assertPhysicalAncestors(vault.root_path, dirname(destination), assertLive);
      const liveDest = lstatSync(destination, { throwIfNoEntry: false });
      if (liveDest) {
        if (liveDest.isSymbolicLink() || !liveDest.isFile()) {
          throw new ApiError(403, 'FORBIDDEN', { reason: 'unsafe_path' });
        }
        if (previousStat && !sameFileStat(previousStat, liveDest)) {
          throw new ApiError(409, 'CONFLICT', { reason: 'content_hash' });
        }
      } else if (previousStat) {
        throw new ApiError(409, 'CONFLICT', { reason: 'content_hash' });
      }
      await rename(staged, destination);
      renamed = true;
    } finally {
      if (!renamed) {
        try {
          assertPhysicalAncestors(vault.root_path, stageDir, () => {});
          await rm(staged, { force: true });
        } catch {
          // Never follow a modified staging parent during cleanup.
        }
      }
    }

    const verified = await readRegularDraftFile(destination, assertLive);
    return c.json(snapshot({ ...principal, domains: [rawIntent.data_domain] }, {
      edit_id: rawIntent.edit_id,
      vault_id: rawIntent.vault_id,
      relative_path: relativePath,
      content: parsed.data.content,
      content_hash: sha256(verified.bytes),
      updated_at: new Date(verified.stat.mtimeMs).toISOString(),
    }, now(), db));
  });
}

async function check(c: Context, ready: Ready): Promise<Response> {
  assertWriteOrigin(c.req.raw);
  const principal = await requirePermission(c.req.raw, 'edits.write');
  const parsed = checkRequest.safeParse(await readJson(c.req.raw));
  if (!parsed.success) throw new ApiError(422, 'UNPROCESSABLE');
  const body = parsed.data as Envelope<Record<string, never>>;
  if (body.expected_revision === null) throw new ApiError(422, 'UNPROCESSABLE');
  assertPayloadHash(body.payload, body.payload_hash);
  const { db, api } = ready();
  const editId = routeId(c.req.param('id'));
  const row = db.prepare('SELECT account_id,data_domain FROM edit_intents WHERE edit_id=?').get(editId) as {
    account_id: string; data_domain: string;
  } | undefined;
  if (!row || row.account_id !== principal.account_id) throw new ApiError(403, 'FORBIDDEN');
  const authorize = () => authorizeEdit(db, principal, editId);
  assertDomainPermission(db, principal, row.data_domain, 'edits.write');
  const fingerprint = commandFingerprint({ operation: 'checkEdit', resource_id: editId, data_domain: row.data_domain,
    expected_revision: body.expected_revision, payload_hash: body.payload_hash });
  const existing = existingCommand(db, principal, body.client_request_id, fingerprint);
  if (existing) return c.json(accepted(existing, editId), 202);
  await api.checkEdit(editId, body.expected_revision, authorize);
  const commandId = storeCommand(db, principal, { operation: 'checkEdit', resourceId: editId, dataDomain: row.data_domain,
    expectedRevision: body.expected_revision, payloadHash: body.payload_hash, clientRequestId: body.client_request_id,
    permission: 'edits.write', fingerprint });
  return c.json(accepted(commandId, editId), 202);
}

async function retry(c: Context, ready: Ready): Promise<Response> {
  assertWriteOrigin(c.req.raw);
  const principal = await requirePermission(c.req.raw, 'edits.write');
  const parsed = retryRequest.safeParse(await readJson(c.req.raw));
  if (!parsed.success) throw new ApiError(422, 'UNPROCESSABLE', { reason: 'schema' });
  const body = parsed.data as Envelope<{ expected_revision: number; intent_id: string; projection_revision: number }>;
  if (body.expected_revision === null || body.expected_revision !== body.payload.expected_revision) {
    throw new ApiError(409, 'CONFLICT', { reason: 'revision' });
  }
  assertPayloadHash(body.payload as unknown as Json, body.payload_hash);
  const { db, api } = ready();
  const editId = routeId(c.req.param('id'));
  const intent = db.prepare('SELECT account_id, data_domain FROM edit_intents WHERE edit_id = ?').get(editId) as {
    account_id: string;
    data_domain: string;
  } | undefined;
  if (!intent || intent.account_id !== principal.account_id || !principal.domains.includes(intent.data_domain)) {
    throw new ApiError(403, 'FORBIDDEN', { reason: 'scope' });
  }
  assertDomainPermission(db, principal, intent.data_domain, 'edits.write');
  const fingerprint = commandFingerprint({
    operation: 'retryEditProjection', resource_id: editId, data_domain: intent.data_domain,
    expected_revision: body.expected_revision, payload_hash: body.payload_hash,
  });
  const existing = existingCommand(db, principal, body.client_request_id, fingerprint);
  if (existing) return c.json(accepted(existing, editId), 202);
  await api.retryAdoptedProjection(editId, {
    receiptRevision: body.expected_revision, intentId: body.payload.intent_id, projectionRevision: body.payload.projection_revision,
  }, () => authorizeEdit(db, principal, editId));
  const commandId = storeCommand(db, principal, {
    operation: 'retryEditProjection', resourceId: editId, dataDomain: intent.data_domain,
    clientRequestId: body.client_request_id, expectedRevision: body.expected_revision, payloadHash: body.payload_hash,
    permission: 'edits.write', fingerprint,
  });
  return c.json(accepted(commandId, editId), 202);
}

function loadScopedEditIntent(db: SqliteDatabase, editId: string, accountId: string, domain: string) {
  const intent = db.prepare(`SELECT edit_id, account_id, data_domain, vault_id, relative_path
    FROM edit_intents WHERE edit_id = ?`).get(editId) as {
    edit_id: string;
    account_id: string;
    data_domain: string;
    vault_id: string;
    relative_path: string | null;
  } | undefined;
  if (!intent || intent.account_id !== accountId || intent.data_domain !== domain) {
    throw new ApiError(403, 'FORBIDDEN', { reason: 'scope' });
  }
  return intent;
}

function assertSafeDraftRelativePath(relativePath: string | null): string {
  if (!relativePath || !vaultRelativePath(relativePath)) {
    throw new ApiError(403, 'FORBIDDEN', { reason: 'unsafe_path' });
  }
  const parts = relativePath.split('/');
  const rootDir = parts[0];
  if (!rootDir || !DRAFT_ROOT_DIRS.has(rootDir) || parts.length < 2 || !relativePath.toLowerCase().endsWith('.md')) {
    throw new ApiError(403, 'FORBIDDEN', { reason: 'unsafe_path' });
  }
  if (parts.some((part) => !part || part === '.' || part === '..' || part.startsWith('.') || /[:\\\p{Cc}\0]/u.test(part))) {
    throw new ApiError(403, 'FORBIDDEN', { reason: 'unsafe_path' });
  }
  return relativePath;
}

function resolveInsideVault(root: string, relativePath: string): string {
  const target = resolve(root, ...relativePath.split('/'));
  const prefix = root.endsWith(sep) ? root : root + sep;
  if (target === root || !target.startsWith(prefix)) {
    throw new ApiError(403, 'FORBIDDEN', { reason: 'unsafe_path' });
  }
  return target;
}

function assertPhysicalAncestors(root: string, directory: string, assertLive: () => void): void {
  const rel = relative(root, directory);
  if (!rel) return;
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new ApiError(403, 'FORBIDDEN', { reason: 'unsafe_path' });
  }
  let current = root;
  for (const part of rel.split(sep)) {
    if (!part) continue;
    assertLive();
    current = join(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (!info) throw new ApiError(409, 'CONFLICT', { reason: 'missing' });
    if (info.isSymbolicLink() || !info.isDirectory() || realpathSync(current).normalize('NFC') !== current.normalize('NFC')) {
      throw new ApiError(403, 'FORBIDDEN', { reason: 'unsafe_path' });
    }
  }
}

async function ensurePhysicalAncestors(root: string, directory: string, assertLive: () => void): Promise<void> {
  const rel = relative(root, directory);
  if (!rel) return;
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new ApiError(403, 'FORBIDDEN', { reason: 'unsafe_path' });
  }
  let current = root;
  for (const part of rel.split(sep)) {
    if (!part) continue;
    assertLive();
    current = join(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (!info) {
      try {
        await mkdir(current, { mode: 0o755 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    const verified = lstatSync(current, { throwIfNoEntry: false });
    if (!verified || verified.isSymbolicLink() || !verified.isDirectory() ||
        realpathSync(current).normalize('NFC') !== current.normalize('NFC')) {
      throw new ApiError(403, 'FORBIDDEN', { reason: 'unsafe_path' });
    }
  }
}

async function readRegularDraftFile(path: string, assertLive: () => void): Promise<{ bytes: Buffer; stat: Stats }> {
  assertLive();
  const named = lstatSync(path, { throwIfNoEntry: false });
  if (!named) throw new ApiError(409, 'CONFLICT', { reason: 'missing' });
  if (named.isSymbolicLink() || !named.isFile()) {
    throw new ApiError(403, 'FORBIDDEN', { reason: 'unsafe_path' });
  }
  if (named.size > MAX_DRAFT_BYTES) throw new ApiError(422, 'UNPROCESSABLE', { reason: 'draft_too_large' });
  if ((await realpath(path)).normalize('NFC') !== path.normalize('NFC')) {
    throw new ApiError(403, 'FORBIDDEN', { reason: 'unsafe_path' });
  }
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') throw new ApiError(403, 'FORBIDDEN', { reason: 'unsafe_path' });
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new ApiError(409, 'CONFLICT', { reason: 'missing' });
    throw error;
  }
  try {
    const before = await handle.stat();
    if (!sameFileStat(named, before) || before.size > MAX_DRAFT_BYTES) {
      throw new ApiError(409, 'CONFLICT', { reason: 'concurrent_edit' });
    }
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    assertLive();
    if (offset !== before.size || !sameFileStat(before, after)) {
      throw new ApiError(409, 'CONFLICT', { reason: 'concurrent_edit' });
    }
    return { bytes, stat: after };
  } finally {
    await handle.close();
  }
}

function sameFileStat(expected: Stats, actual: Stats): boolean {
  return actual.isFile() && actual.dev === expected.dev && actual.ino === expected.ino &&
    actual.size === expected.size && actual.mtimeMs === expected.mtimeMs && actual.ctimeMs === expected.ctimeMs;
}

function seedNewKnowledgeStub(db: SqliteDatabase, accountId: string, dataDomain: string, knowledgeId: string, stamped: string): string | undefined {
  if (!knowledgeId || knowledgeId.length > 120 || knowledgeId.startsWith('.') ||
      knowledgeId.includes('/') || knowledgeId.includes('\\') || knowledgeId.includes('..') ||
      /[:\p{Cc}\0]/u.test(knowledgeId)) {
    throw new ApiError(422, 'UNPROCESSABLE', { reason: 'knowledge_id' });
  }
  assertBusinessWrite(db, dataDomain);
  return withImmediateTransaction(db, () => {
    const existing = db.prepare('SELECT revision FROM knowledge_records WHERE knowledge_id = ?').get(knowledgeId) as { revision: number } | undefined;
    if (existing) return undefined;
    // Hidden revision-0 stub stays invisible until the owner saves and checks the note, which promotes it to revision 1.
    db.prepare(`INSERT INTO knowledge_records (
      knowledge_id, canonical_id, account_id, data_domain, revision, status, title, body, schema_version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 0, 'withdrawn', ?, '', '1.0', ?, ?)`).run(
      knowledgeId,
      knowledgeId,
      accountId,
      dataDomain,
      knowledgeId,
      stamped,
      stamped,
    );
    return knowledgeId;
  });
}

function cleanupNewKnowledgeStub(db: SqliteDatabase, accountId: string, dataDomain: string, knowledgeId: string): void {
  withImmediateTransaction(db, () => {
    const hasIntent = db.prepare('SELECT 1 FROM edit_intents WHERE target_id = ? AND account_id = ? AND data_domain = ? LIMIT 1')
      .get(knowledgeId, accountId, dataDomain);
    if (hasIntent) return;
    db.prepare(`DELETE FROM knowledge_records
      WHERE knowledge_id = ? AND account_id = ? AND data_domain = ? AND revision = 0 AND status = 'withdrawn'`)
      .run(knowledgeId, accountId, dataDomain);
  });
}

function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function authorizeEdit(db: SqliteDatabase, principal: Principal, editId: string): void {
  const target = db.prepare('SELECT data_domain FROM edit_intents WHERE edit_id=? AND account_id=?')
    .get(editId, principal.account_id) as { data_domain: string } | undefined;
  if (!target) throw new ApiError(403, 'FORBIDDEN', { reason: 'scope' });
  assertDomainPermission(db, principal, target.data_domain, 'edits.write');
  assertBusinessWrite(db, target.data_domain);
}

function accepted(commandId: string, editId: string) {
  return { command_id: commandId, state: 'received' as const, receipt_url: `/api/v1/edits/${editId}` };
}

function fingerprint(body: Envelope<EditIntentRequest>, vault: { vault_id: string; data_domain: string }): string {
  return commandFingerprint({
    operation: 'createEdit',
    resource_id: vault.vault_id,
    data_domain: vault.data_domain,
    expected_revision: body.expected_revision,
    payload_hash: body.payload_hash,
  });
}

function connectedVault(db: SqliteDatabase, principal: Principal, vaultId?: string): { vault_id: string; data_domain: string } {
  const rows = db.prepare(`SELECT vault_id, data_domain FROM vaults WHERE account_id=? AND status='connected' AND (? IS NULL OR vault_id=?)`).all(principal.account_id, vaultId ?? null, vaultId ?? null) as {
    vault_id: string;
    data_domain: string;
  }[];
  const domains = domainsWithPermission(db, principal, 'edits.write');
  const visible = rows.filter((row) => domains.includes(row.data_domain) && (vaultId !== undefined || row.data_domain === principal.domains[0]));
  const chosen = visible[0];
  if (!chosen || visible.length !== 1) throw new ApiError(403, 'FORBIDDEN', { reason: 'vault' });
  return chosen;
}

function existingCommand(db: SqliteDatabase, principal: Principal, clientRequestId: string, expectedFingerprint: string): string | undefined {
  const row = db.prepare(`SELECT command_id, command_fingerprint FROM command_inbox
    WHERE account_id = ? AND caller_id = ? AND client_request_id = ?`).get(principal.account_id, principal.caller_id, clientRequestId) as {
    command_id: string;
    command_fingerprint: string;
  } | undefined;
  if (!row) return undefined;
  if (row.command_fingerprint !== expectedFingerprint) throw new ApiError(409, 'CONFLICT', { reason: 'idempotency' });
  return row.command_id;
}

function commandEditId(db: SqliteDatabase, commandId: string): string {
  const row = db.prepare('SELECT resource_id FROM command_records WHERE command_id = ?').get(commandId) as { resource_id: string } | undefined;
  if (!row) throw new ApiError(409, 'CONFLICT', { reason: 'command' });
  return row.resource_id;
}

function storeCommand(db: SqliteDatabase, principal: Principal, input: {
  operation: string;
  resourceId: string;
  dataDomain: string;
  clientRequestId: string;
  expectedRevision: number | null;
  payloadHash: string;
  permission: string;
  fingerprint: string;
}): string {
  const commandId = randomUUID();
  return withImmediateTransaction(db, () => {
    const receipt = recordCommand(db, {
      account_id: principal.account_id,
      caller_id: principal.caller_id,
      client_request_id: input.clientRequestId,
      command_fingerprint: input.fingerprint,
      command_id: commandId,
    });
    if (receipt.created) {
      const target = db.prepare('SELECT data_domain FROM edit_intents WHERE edit_id=? AND account_id=?')
        .get(input.resourceId, principal.account_id) as { data_domain: string } | undefined;
      if (!target) throw new ApiError(403, 'FORBIDDEN', { reason: 'scope' });
      assertDomainPermission(db, principal, target.data_domain, input.permission);
      assertBusinessWrite(db, target.data_domain);
      if (target.data_domain !== input.dataDomain) throw new ApiError(409, 'CONFLICT', { reason: 'scope' });
      db.prepare(`INSERT INTO command_records (
        command_id, account_id, caller_id, operation, resource_id, data_domain, permission, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        receipt.command_id,
        principal.account_id,
        principal.caller_id,
        input.operation,
        input.resourceId,
        input.dataDomain,
        input.permission,
        new Date().toISOString(),
      );
    }
    return receipt.command_id;
  });
}

function routeRequest(operationId: string) {
  const route = routes.find((item) => item.operationId === operationId);
  if (!route) throw new Error(`ROUTE_MISSING:${operationId}`);
  return route.request;
}
