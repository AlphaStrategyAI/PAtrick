import { createHash, randomUUID } from 'node:crypto';
import { canonicalPayload, HTTP_ERROR_STATUS, workScopeApplyRequest, workScopeStageRequest } from '@patrick/contracts';
import { commandFingerprint, recordCommand, withDeferredTransaction, withImmediateTransaction, type SqliteDatabase } from '@patrick/storage';
import type { Hono } from 'hono';
import { applyPreparedMandateChange, prepareMandateChange, type MandateChange } from '../../../../packages/domain/src/delegation.js';
import { scopeResult, type ScopeProposal } from '../../../../packages/domain/src/work-scope.js';
import { assertDomainPermission, authContext, browserAuthority, canConfirm, snapshot, type Principal } from '../auth.js';
import { stageControlProposal } from '../control.js';
import { ApiError } from '../errors.js';
import type { createPrDeliveryService } from '../pr-delivery.js';
import { assertPayloadHash, assertWriteOrigin, handle, readJson, requirePermission, routeId } from './http.js';
import { domainPrincipal, queryParameter } from './learning-scope.js';

export type WorkDeliveryDetails = {
  work_id: string;
  generation: number;
  status: 'none' | 'pending' | 'blocked' | 'uncertain' | 'conflict' | 'verified';
  remote_number: number | null;
  repo_owner: string | null;
  repo_name: string | null;
  repo_id: string | null;
  base_ref: string | null;
  branch: string | null;
  pr_url: string | null;
  title: string | null;
  outcome: 'accepted' | 'rejected' | 'rework' | 'failure' | 'unknown' | null;
  outcome_observed_at: string | null;
  source_locator: string | null;
};

type ScopeAccess = ReturnType<typeof createPrDeliveryService>['scopeRepository'];
type Envelope = { client_request_id: string; expected_revision: number | null; payload_hash: string };
type Proposal = ScopeProposal & { work_id: string; generation: number; data_domain: string; target: string; action: string;
  proposal_hash: string; base_revision: number; expires_at: string; scope: string };
const proposalPath = '/api/v1/work-scope-proposals/';
const reviewPath = '/api/v1/work/:id/scope-approval';
const deliveryPath = '/api/v1/work/:id/delivery';

const SAFE_OWNER = /^[A-Za-z0-9-]+$/u;
const SAFE_REPO = /^[A-Za-z0-9_.-]+$/u;

export function readWorkDeliveryDetails(
  db: SqliteDatabase,
  accountId: string,
  domain: string,
  workId: string,
  generation: number,
): WorkDeliveryDetails {
  const intentRow = db.prepare(`SELECT
      i.repo_owner, i.repo_name, i.repo_id, i.base_ref, i.branch, i.title,
      i.dataset_id, i.case_id,
      r.status, r.remote_number
    FROM effect_intents i
    JOIN effect_receipts r ON r.intent_id = i.intent_id
    WHERE i.work_id = ? AND i.generation = ? AND i.account_id = ? AND i.data_domain = ? AND i.action = 'publish_pr'
    LIMIT 1`).get(workId, generation, accountId, domain) as {
    repo_owner: string;
    repo_name: string;
    repo_id: string;
    base_ref: string;
    branch: string;
    title: string;
    dataset_id: string;
    case_id: string;
    status: 'pending' | 'blocked' | 'uncertain' | 'conflict' | 'verified';
    remote_number: number | null;
  } | undefined;

  const refSource = db.prepare(`SELECT o.locator AS source_locator
    FROM work_refs w
    JOIN source_objects o ON o.source_id = w.source_id AND o.object_id = w.object_id
    WHERE w.work_id = ? AND w.account_id = ? AND w.data_domain = ?
    LIMIT 1`).get(workId, accountId, domain) as { source_locator: string } | undefined;

  const buildSource = refSource ? undefined : db.prepare(`SELECT o.locator AS source_locator
    FROM work_pr_builds b
    JOIN source_revisions sr ON sr.revision_id = b.source_revision_id
    JOIN source_objects o ON o.source_id = sr.source_id AND o.object_id = sr.object_id
    WHERE b.work_id = ? AND b.generation = ?
    LIMIT 1`).get(workId, generation) as { source_locator: string } | undefined;

  const sourceLocator = refSource?.source_locator ?? buildSource?.source_locator ?? null;

  if (!intentRow) {
    return {
      work_id: workId,
      generation,
      status: 'none',
      remote_number: null,
      repo_owner: null,
      repo_name: null,
      repo_id: null,
      base_ref: null,
      branch: null,
      pr_url: null,
      title: null,
      outcome: null,
      outcome_observed_at: null,
      source_locator: sourceLocator,
    };
  }

  const validSlug = SAFE_OWNER.test(intentRow.repo_owner)
    && SAFE_REPO.test(intentRow.repo_name)
    && intentRow.repo_name !== '.'
    && intentRow.repo_name !== '..';
  const prUrl = intentRow.remote_number !== null && Number.isSafeInteger(intentRow.remote_number)
    && intentRow.remote_number > 0 && validSlug
    ? `https://github.com/${encodeURIComponent(intentRow.repo_owner)}/${encodeURIComponent(intentRow.repo_name)}/pull/${intentRow.remote_number}`
    : null;

  let outcome: WorkDeliveryDetails['outcome'] = null;
  let outcomeObservedAt: string | null = null;
  if (intentRow.remote_number !== null && intentRow.repo_id) {
    const remoteRef = `github:${intentRow.repo_id}/pull/${intentRow.remote_number}`;
    const observed = db.prepare(`SELECT result, observed_at
      FROM case_outcomes
      WHERE dataset_id = ? AND case_id = ? AND source = ?
      ORDER BY observed_at DESC, created_at DESC, rowid DESC
      LIMIT 1`).get(intentRow.dataset_id, intentRow.case_id, remoteRef) as {
      result: 'accepted' | 'rejected' | 'rework' | 'failure' | 'unknown';
      observed_at: string;
    } | undefined;
    if (observed) {
      outcome = observed.result;
      outcomeObservedAt = observed.observed_at;
    }
  }

  return {
    work_id: workId,
    generation,
    status: intentRow.status,
    remote_number: intentRow.remote_number,
    repo_owner: intentRow.repo_owner,
    repo_name: intentRow.repo_name,
    repo_id: intentRow.repo_id,
    base_ref: intentRow.base_ref,
    branch: intentRow.branch,
    pr_url: prUrl,
    title: intentRow.title,
    outcome,
    outcome_observed_at: outcomeObservedAt,
    source_locator: sourceLocator,
  };
}

export function mountWorkScopeApprovalRoutes(app: Hono, access: ScopeAccess): void {
  app.get(deliveryPath, (c) => handle(c, async () => {
    const principal = await requirePermission(c.req.raw, 'work.read');
    const { db, now } = authContext();
    const workId = routeId(c.req.param('id'));
    const rawGeneration = queryParameter(c, 'generation');
    let generation: number | undefined;
    if (rawGeneration !== undefined) {
      if (!/^(0|[1-9][0-9]*)$/u.test(rawGeneration) || !Number.isSafeInteger(Number(rawGeneration))) invalid('generation');
      generation = Number(rawGeneration);
    }
    const requested = queryParameter(c, 'domain');
    return c.json(withDeferredTransaction(db, () => {
      const work = generation !== undefined
        ? db.prepare('SELECT generation, data_domain FROM work_generations WHERE work_id = ? AND generation = ? AND account_id = ?')
          .get(workId, generation, principal.account_id) as { generation: number; data_domain: string } | undefined
        : db.prepare('SELECT generation, data_domain FROM work_generations WHERE work_id = ? AND account_id = ? ORDER BY generation DESC LIMIT 1')
          .get(workId, principal.account_id) as { generation: number; data_domain: string } | undefined;
      if (!work) forbidden('work');
      if (requested !== undefined && requested !== work.data_domain) forbidden('scope');
      assertDomainPermission(db, principal, work.data_domain, 'work.read');
      const details = readWorkDeliveryDetails(db, principal.account_id, work.data_domain, workId, work.generation);
      return snapshot(domainPrincipal(db, principal, work.data_domain), details, now(), db);
    }));
  }));

  app.get(reviewPath, (c) => handle(c, async () => {
    const principal = await requirePermission(c.req.raw, 'owner');
    const { db, now } = authContext();
    const workId = routeId(c.req.param('id'));
    const value = queryParameter(c, 'generation');
    if (!value || !/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) invalid('generation');
    const generation = Number(value);
    const domain = workDomain(db, principal, workId, generation);
    const requested = queryParameter(c, 'domain');
    if (requested !== undefined && requested !== domain) forbidden('scope');
    const worker = access(principal.account_id, domain);
    const read = () => withDeferredTransaction(db, () => worker?.repository.workScope(workId, generation));
    let state = read();
    let review = null;
    if (worker && state?.binding) {
      const preview = state.binding.review;
      const bytes = await worker.readBlob(preview.content_hash);
      if (createHash('sha256').update(bytes).digest('hex') !== preview.content_hash) {
        throw new ApiError(503, 'UNAVAILABLE', { reason: 'approval_content' });
      }
      assertOwner(db, principal, domain);
      state = read();
      if (state?.binding?.review.preview_hash === preview.preview_hash) {
        review = { ...preview, content: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
      } else if (state?.binding) {
        throw new ApiError(409, 'CONFLICT', { reason: 'approval_changed' });
      }
    }
    return c.json(snapshot(domainPrincipal(db, principal, domain), {
      state: state?.state ?? 'none', reason: state?.reason ?? null, review, result: scopeResult(state?.proposal),
    }, now(), db));
  }));

  app.post(reviewPath, (c) => handle(c, async () => {
    assertWriteOrigin(c.req.raw);
    const principal = await requirePermission(c.req.raw, 'owner');
    const parsed = workScopeStageRequest.safeParse(await readJson(c.req.raw));
    if (!parsed.success || parsed.data.expected_revision === null) invalid('approval');
    const input = parsed.data;
    assertPayloadHash(input.payload, input.payload_hash);
    const { db, now } = authContext();
    const workId = routeId(c.req.param('id'));
    const { generation, decision, challenge_id: challengeId, preview_hash: previewHash } = input.payload;
    return c.json(withImmediateTransaction(db, () => {
      const domain = workDomain(db, principal, workId, generation);
      const policy = assertOwner(db, principal, domain);
      const time = now();
      const stamp = time.toISOString();
      const operation = 'stageWorkScopeApproval';
      const command = record(db, principal, operation, workId, domain, input);
      if (!command.created) {
        const prior = db.prepare('SELECT proposal_id FROM work_scope_proposals WHERE stage_command_id=? AND auth_epoch=?')
          .get(command.command_id, principal.auth_epoch) as { proposal_id: string } | undefined;
        if (!prior) conflict('proposal_binding');
        return accepted(command.command_id, prior.proposal_id);
      }
      assertRecent(principal.authenticated_at, time);
      const current = access(principal.account_id, domain)?.repository.workScope(workId, generation);
      if (!current?.binding || (current.state !== 'awaiting_approval' && current.state !== 'expired')
        || current.binding.review.preview_hash !== previewHash || current.binding.review.work_revision !== input.expected_revision) {
        conflict(current?.reason ?? 'approval_changed');
      }
      const challenge = db.prepare(`SELECT a.expires_at FROM auth_challenges a WHERE a.challenge_id=? AND a.account_id=?
        AND a.purpose='control' AND a.origin=? AND a.rp_id=? AND a.consumed_at IS NULL AND a.expires_at>?
        AND NOT EXISTS(SELECT 1 FROM control_proposals p WHERE p.account_id=a.account_id AND p.challenge_hash=a.challenge_hash)`)
        .get(challengeId, principal.account_id, browserAuthority().origin, browserAuthority().rpId, stamp) as { expires_at: string } | undefined;
      if (!challenge) forbidden('challenge');
      const binding = current.binding;
      const authorizationExpiry = input.payload.decision === 'project' ? new Date(input.payload.expires_at).toISOString()
        : decision === 'once' ? binding.review.authorization_expires_at : null;
      if (authorizationExpiry !== null && authorizationExpiry <= stamp) invalid('expires_at');
      const confirmationExpiry = authorizationExpiry && authorizationExpiry < challenge.expires_at
        ? authorizationExpiry : challenge.expires_at;
      const proposalId = 'wsp_' + randomUUID();
      const row = { proposal_id: proposalId, intent_id: binding.intentId, caller_id: principal.caller_id, auth_epoch: principal.auth_epoch,
        preview_hash: previewHash, project_hash: binding.projectHash, work_revision: binding.review.work_revision,
        decision, authorization_expires_at: authorizationExpiry };
      stageControlProposal(db, { proposalId, accountId: principal.account_id, challengeId,
        proposalHash: proposalHash(principal.account_id, domain, policy, row), baseRevision: policy,
        action: controlAction(decision), target: binding.intentId, scope: domain, expiresAt: confirmationExpiry });
      db.prepare(`INSERT INTO work_scope_proposals (proposal_id,intent_id,caller_id,auth_epoch,preview_hash,project_hash,
        work_revision,decision,authorization_expires_at,stage_command_id) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(proposalId, row.intent_id, row.caller_id, row.auth_epoch, row.preview_hash, row.project_hash, row.work_revision,
          row.decision, row.authorization_expires_at, command.command_id);
      describeCommand(db, principal, command.command_id, operation, proposalId, domain, stamp);
      return accepted(command.command_id, proposalId);
    }), 202);
  }));

  app.get(proposalPath + ':id', (c) => handle(c, async () => {
    const principal = await requirePermission(c.req.raw, 'owner');
    const { db, now } = authContext();
    return c.json(withDeferredTransaction(db, () => {
      const row = requireProposal(db, principal, routeId(c.req.param('id')));
      const requested = queryParameter(c, 'domain');
      if (requested !== undefined && requested !== row.data_domain) forbidden('scope');
      const time = now();
      return snapshot(domainPrincipal(db, principal, row.data_domain), {
        proposal_id: row.proposal_id, proposal_hash: row.proposal_hash, work_id: row.work_id, generation: row.generation,
        preview_hash: row.preview_hash, base_revision: row.base_revision, decision: row.decision, expires_at: row.expires_at,
        authorization_expires_at: row.authorization_expires_at,
        state: row.applied_at ? 'applied' : row.expires_at <= time.toISOString() ? 'expired' : 'staged', result: scopeResult(row),
      }, time, db);
    }));
  }));

  app.post(proposalPath + ':id/apply', (c) => handle(c, async () => {
    assertWriteOrigin(c.req.raw);
    const principal = await requirePermission(c.req.raw, 'owner');
    const parsed = workScopeApplyRequest.safeParse(await readJson(c.req.raw));
    if (!parsed.success || parsed.data.expected_revision === null) invalid('approval');
    const input = parsed.data;
    assertPayloadHash(input.payload, input.payload_hash);
    const { db, credentials, now } = authContext();
    return c.json(withImmediateTransaction(db, () => {
      const row = requireProposal(db, principal, routeId(c.req.param('id')));
      const domain = row.data_domain;
      const operation = 'applyWorkScopeApproval';
      const command = record(db, principal, operation, row.proposal_id, domain, input);
      if (!command.created) {
        if (command.command_id !== row.apply_command_id) conflict('proposal_binding');
        return accepted(command.command_id, row.proposal_id);
      }
      const time = now();
      const stamp = time.toISOString();
      assertRecent(principal.authenticated_at, time);
      const policy = assertOwner(db, principal, domain);
      if (row.applied_at || policy !== row.base_revision || row.expires_at <= stamp || input.expected_revision !== row.work_revision
        || (row.authorization_expires_at && row.authorization_expires_at <= stamp)) conflict('proposal_revision');
      if (row.target !== row.intent_id || row.action !== controlAction(row.decision) || row.scope !== domain
        || row.proposal_hash !== proposalHash(principal.account_id, domain, policy, row)) forbidden('proposal_binding');
      const receiptId = input.payload.control_receipt_id;
      const receipt = db.prepare(`SELECT r.credential_ref,r.authenticated_at FROM control_receipts r
        JOIN control_proposals p ON p.proposal_id=r.proposal_id AND p.account_id=r.account_id
        JOIN auth_challenges c ON c.account_id=r.account_id AND c.challenge_hash=r.challenge_hash AND c.purpose='control'
          AND c.consumed_at IS NOT NULL AND c.origin=@origin AND c.rp_id=@rp
        WHERE r.receipt_id=@receiptId AND r.proposal_id=@proposalId AND r.caller_id=@caller AND r.auth_epoch=@epoch
          AND r.result='confirmed' AND r.proposal_hash=p.proposal_hash AND r.challenge_hash=p.challenge_hash
          AND r.base_revision=p.base_revision AND r.created_at=p.confirmed_at`).get({ receiptId, proposalId: row.proposal_id,
        caller: principal.caller_id, epoch: principal.auth_epoch, origin: browserAuthority().origin, rp: browserAuthority().rpId,
      }) as { credential_ref: string; authenticated_at: string } | undefined;
      if (!receipt || !credentials.resolve(receipt.credential_ref)) forbidden('control_receipt');
      assertRecent(receipt.authenticated_at, time);

      const current = access(principal.account_id, domain)?.repository.workScope(row.work_id, row.generation);
      if (!current?.binding || (current.state !== 'awaiting_approval' && current.state !== 'expired')
        || current.binding.intentId !== row.intent_id || current.binding.review.work_revision !== row.work_revision
        || current.binding.review.preview_hash !== row.preview_hash || current.binding.projectHash !== row.project_hash) {
        conflict(current?.reason ?? 'approval_changed');
      }
      let mandateId = null;
      if (row.decision === 'project') {
        mandateId = 'mandate_' + row.proposal_id;
        const change: MandateChange = { action: 'create', scope: { ...current.binding.projectScope, expires_at: row.authorization_expires_at! } };
        const scoped = domainPrincipal(db, principal, domain);
        const expected = prepareMandateChange(db, scoped, domain, stamp, mandateId, change, null);
        applyPreparedMandateChange(db, scoped, domain, stamp, mandateId, change, null, expected);
      }
      db.prepare(`UPDATE work_scope_proposals SET apply_command_id=?,control_receipt_id=?,mandate_id=?,applied_at=? WHERE proposal_id=?`)
        .run(command.command_id, receiptId, mandateId, stamp, row.proposal_id);
      describeCommand(db, principal, command.command_id, operation, row.proposal_id, domain, stamp);
      return accepted(command.command_id, row.proposal_id);
    }), 202);
  }));
}

function workDomain(db: SqliteDatabase, principal: Principal, workId: string, generation: number): string {
  const work = db.prepare('SELECT data_domain FROM work_generations WHERE work_id=? AND generation=? AND account_id=?')
    .get(workId, generation, principal.account_id) as { data_domain: string } | undefined;
  if (!work) forbidden('work');
  assertOwner(db, principal, work.data_domain);
  return work.data_domain;
}

function requireProposal(db: SqliteDatabase, principal: Principal, id: string): Proposal {
  const row = db.prepare(`SELECT s.*,i.work_id,i.generation,i.data_domain,p.target,p.action,p.scope,p.proposal_hash,p.base_revision,p.expires_at
    FROM work_scope_proposals s JOIN effect_intents i USING(intent_id) JOIN control_proposals p USING(proposal_id)
    WHERE s.proposal_id=? AND p.account_id=? AND i.account_id=p.account_id AND s.caller_id=? AND s.auth_epoch=?`)
    .get(id, principal.account_id, principal.caller_id, principal.auth_epoch) as Proposal | undefined;
  if (!row) forbidden('proposal');
  assertOwner(db, principal, row.data_domain);
  return row;
}

function assertOwner(db: SqliteDatabase, principal: Principal, domain: string): number {
  if (!canConfirm(principal)) forbidden('caller');
  assertDomainPermission(db, principal, domain, 'owner', false);
  const account = db.prepare('SELECT policy_revision FROM accounts WHERE account_id=? AND auth_epoch=?')
    .get(principal.account_id, principal.auth_epoch) as { policy_revision: number } | undefined;
  if (!account) forbidden('scope');
  return account.policy_revision;
}

function assertRecent(value: string | undefined, time: Date): void {
  const age = time.getTime() - Date.parse(value ?? '');
  if (!Number.isFinite(age) || age < 0 || age > 300_000) {
    throw new ApiError(HTTP_ERROR_STATUS.RECENT_AUTHENTICATION_REQUIRED, 'RECENT_AUTHENTICATION_REQUIRED');
  }
}

function controlAction(decision: string) { return 'work.scope.' + decision; }

function proposalHash(account: string, domain: string, policy: number, row: Pick<ScopeProposal,
  'proposal_id' | 'intent_id' | 'caller_id' | 'auth_epoch' | 'preview_hash' | 'project_hash' | 'work_revision' | 'decision' | 'authorization_expires_at'>) {
  return createHash('sha256').update(canonicalPayload({ account, domain, policy, proposal: row.proposal_id, intent: row.intent_id,
    caller: row.caller_id, epoch: row.auth_epoch, preview: row.preview_hash, project: row.project_hash,
    revision: row.work_revision, decision: row.decision, expires_at: row.authorization_expires_at })).digest('hex');
}

function accepted(commandId: string, id: string) {
  return { command_id: commandId, state: 'received' as const, receipt_url: proposalPath + id };
}

function record(db: SqliteDatabase, principal: Principal, operation: string, resource: string, domain: string, input: Envelope) {
  return recordCommand(db, { account_id: principal.account_id, caller_id: principal.caller_id,
    client_request_id: input.client_request_id, command_id: randomUUID(), command_fingerprint: commandFingerprint({
      operation, resource_id: resource, data_domain: domain, expected_revision: input.expected_revision, payload_hash: input.payload_hash,
    }) });
}

function describeCommand(db: SqliteDatabase, principal: Principal, commandId: string, operation: string, id: string, domain: string, now: string) {
  db.prepare(`INSERT INTO command_records (command_id,account_id,caller_id,operation,resource_id,data_domain,permission,created_at)
    VALUES (?,?,?,?,?,?,'owner',?)`).run(commandId, principal.account_id, principal.caller_id, operation, id, domain, now);
}

function forbidden(reason: string): never { throw new ApiError(403, 'FORBIDDEN', { reason }); }
function conflict(reason: string): never { throw new ApiError(409, 'CONFLICT', { reason }); }
function invalid(reason: string): never { throw new ApiError(422, 'UNPROCESSABLE', { reason }); }
