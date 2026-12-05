import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  canonicalPayload,
  localSessionConfirmSchema,
  questionSchema,
  sessionSchema,
  sourceEntrySchema,
  sourcePreviewSchema,
  type Json,
} from '../../packages/contracts/src/index.js';
import { openDatabase } from '../../packages/storage/src/database.js';
import { createApp } from '../../apps/service/src/app.js';
import {
  LOCAL_ENTRY_AUTHENTICATED_AT,
  issueCallerSession,
  notifySessionEvent,
  validateBrowserAuthority,
} from '../../apps/service/src/auth.js';
import {
  DEFAULT_LOCAL_CAPABILITY_ID,
  DEFAULT_LOCAL_MANDATE_ID,
  DEFAULT_LOCAL_MANDATE_TYPE,
  ensureLocalBootstrap,
} from '../../apps/service/src/local-bootstrap.js';
import { assertSettingsControl } from '../../apps/service/src/settings/authority.js';
import { createCredentialStore } from '../../packages/host/src/credentials.js';

const cleanupPaths: string[] = [];

afterEach(() => {
  for (const dir of cleanupPaths.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupPaths.push(dir);
  return dir;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function envelope(clientRequestId: string, expectedRevision: number | null, payload: Json) {
  return {
    client_request_id: clientRequestId,
    expected_revision: expectedRevision,
    payload_hash: sha256(canonicalPayload(payload)),
    payload,
  };
}

function cookieHeader(setCookie: string | null): string {
  const match = setCookie?.match(/patrick_session=([^;]+)/);
  if (!match?.[1]) throw new Error('SESSION_COOKIE_MISSING');
  return `patrick_session=${match[1]}`;
}

test('ensureLocalBootstrap is idempotent and preserves revoked scopes and blocked recovery gates', async () => {
  const dir = tempDir('patrick-bootstrap-');
  const db = openDatabase(join(dir, 'patrick.db'));
  const now = () => new Date('2026-12-05T10:00:00.000Z');
  try {
    const first = await ensureLocalBootstrap(db, { now });
    expect(first).toEqual({
      accountId: 'owner',
      domain: 'personal',
      seededDataset: true,
      mandateId: DEFAULT_LOCAL_MANDATE_ID,
      capabilityProfileId: DEFAULT_LOCAL_CAPABILITY_ID,
      coverageSynced: true,
    });

    const account = db.prepare('SELECT account_id, auth_epoch, policy_revision FROM accounts WHERE account_id = ?').get('owner');
    expect(account).toEqual({ account_id: 'owner', auth_epoch: 1, policy_revision: 0 });

    const callers = (db.prepare('SELECT DISTINCT caller_id FROM caller_scopes ORDER BY caller_id').all() as { caller_id: string }[])
      .map((row) => row.caller_id);
    expect(callers).toEqual(['patrick-consultation', 'patrick-native-work', 'source-work', 'web']);

    const gate = db.prepare('SELECT status FROM recovery_domain_gates WHERE data_domain = ?').get('personal');
    expect(gate).toEqual({ status: 'open' });

    const policies = db.prepare('SELECT COUNT(*) AS n FROM evaluation_policies WHERE data_domain = ?').get('personal') as { n: number };
    const datasets = db.prepare('SELECT COUNT(*) AS n FROM evaluation_datasets WHERE data_domain = ?').get('personal') as { n: number };
    expect(policies.n).toBeGreaterThan(0);
    expect(datasets.n).toBeGreaterThan(0);

    const cap = db.prepare('SELECT profile_id, level FROM capability_profiles WHERE account_id = ? AND data_domain = ?')
      .get('owner', 'personal');
    expect(cap).toEqual({ profile_id: DEFAULT_LOCAL_CAPABILITY_ID, level: 'L2' });

    const mandate = db.prepare('SELECT mandate_id, type_id, level, effects_json, status FROM mandates WHERE mandate_id = ?')
      .get(DEFAULT_LOCAL_MANDATE_ID) as { mandate_id: string; type_id: string; level: string; effects_json: string; status: string };
    expect(mandate).toEqual({
      mandate_id: DEFAULT_LOCAL_MANDATE_ID,
      type_id: DEFAULT_LOCAL_MANDATE_TYPE,
      level: 'L1',
      effects_json: '[]',
      status: 'active',
    });

    const coverage = db.prepare('SELECT kind, producer, complete_history FROM stats_producer_coverage ORDER BY kind').all();
    expect(coverage).toEqual([
      { kind: 'automatic_decision', producer: 'decision_commit', complete_history: 1 },
      { kind: 'delivered_work', producer: 'pr_delivery', complete_history: 1 },
      { kind: 'owner_decision', producer: 'answer_gate', complete_history: 1 },
    ]);

    // Second run is a no-op
    const second = await ensureLocalBootstrap(db, { now });
    expect(second.seededDataset).toBe(false);
    expect(second.coverageSynced).toBe(false);
    expect(second.mandateId).toBe(DEFAULT_LOCAL_MANDATE_ID);

    // Revoked scopes and blocked recovery gates are never reopened by bootstrap
    db.prepare("UPDATE caller_scopes SET revoked_at = ? WHERE caller_id = 'web' AND permission = 'owner'").run(now().toISOString());
    db.prepare("UPDATE recovery_domain_gates SET status = 'blocked' WHERE data_domain = 'personal'").run();
    await ensureLocalBootstrap(db, { now });
    const revoked = db.prepare("SELECT revoked_at FROM caller_scopes WHERE caller_id = 'web' AND permission = 'owner'")
      .get() as { revoked_at: string | null };
    expect(revoked.revoked_at).toBe(now().toISOString());
    expect(db.prepare('SELECT status FROM recovery_domain_gates WHERE data_domain = ?').get('personal')).toEqual({ status: 'blocked' });
  } finally {
    db.close();
  }
});

test('localControlTrust supports loopback port origins, local confirm, settings changes, and delegation creation with full audit trail', async () => {
  const dir = tempDir('patrick-local-auth-');
  const databasePath = join(dir, 'patrick.db');
  const credentialDirectory = join(dir, 'credentials');
  let currentMs = Date.parse('2026-12-05T10:00:00.000Z');
  const now = () => new Date(currentMs);
  const origin = 'http://127.0.0.1:7777';
  const rpId = '127.0.0.1';

  // Hardened mode still strictly forbids loopback origins with ports
  expect(() => validateBrowserAuthority({ origin, rpId }, true, false)).toThrow('BROWSER_AUTHORITY_INVALID');
  expect(validateBrowserAuthority({ origin, rpId }, true, true)).toEqual({ origin, rpId });
  expect(validateBrowserAuthority({ origin: 'http://localhost:5173', rpId: 'localhost' }, true, true))
    .toEqual({ origin: 'http://localhost:5173', rpId: 'localhost' });
  expect(() => validateBrowserAuthority({ origin: 'http://example.com:7777', rpId: 'example.com' }, true, true))
    .toThrow('BROWSER_AUTHORITY_INVALID');

  const bootstrapDb = openDatabase(databasePath);
  try {
    await ensureLocalBootstrap(bootstrapDb, { now });
  } finally {
    bootstrapDb.close();
  }

  let appliedSettingValue: unknown = null;
  let settingRevision = 0;
  const credentials = createCredentialStore(credentialDirectory, now);
  const db = openDatabase(databasePath);
  try {
    const app = createApp({
      databasePath,
      credentialDirectory,
      now,
      browserAuthority: { origin, rpId },
      localOwnerAccountId: 'owner',
      localControlTrust: true,
      settingsHandlers: {
        update_local_demo: {
          binding: () => ({
            revision: settingRevision,
            deviceId: 'local-host',
            identityId: 'owner',
            scopeHash: sha256('demo-scope'),
          }),
          validate: async () => ({ valid: true }),
          authorize: (principal, draft, proof, receiptId) => assertSettingsControl(
            db,
            credentials,
            principal,
            now(),
            receiptId,
            {
              operation: draft.operation,
              target: draft.target,
              domain: draft.domain,
              draftHash: proof.draft_hash,
              validationId: proof.validation_id,
              objectRevision: proof.base_revision,
            },
          ),
          apply: async (_principal, draft) => {
            appliedSettingValue = draft.input;
            settingRevision += 1;
            return { revision: settingRevision, effects: [{ item: 'demo', outcome: 'applied', revision: settingRevision }] };
          },
          recheck: async () => ({ verified: true }),
        },
      },
    });

    // Hardened default app refuses /api/v1/session/local/confirm even with valid local entry session
    const hardenedDbPath = join(dir, 'hardened.db');
    const hardenedApp = createApp({ databasePath: hardenedDbPath, credentialDirectory, now, localOwnerAccountId: 'owner' });
    const hardenedEnter = await hardenedApp.request('/api/v1/session/local', {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(hardenedEnter.status).toBe(200);
    const hardenedCookie = cookieHeader(hardenedEnter.headers.get('set-cookie'));
    const hardenedConfirm = await hardenedApp.request('/api/v1/session/local/confirm', {
      method: 'POST',
      headers: { origin: 'http://localhost', cookie: hardenedCookie, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(hardenedConfirm.status).toBe(403);

    // Local mode entry with port origin
    const entered = await app.request('/api/v1/session/local', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(entered.status).toBe(200);
    const cookie = cookieHeader(entered.headers.get('set-cookie'));

    const sessionRes = await app.request('/api/v1/session', { headers: { cookie } });
    expect(sessionRes.status).toBe(200);
    const sessionJson = (await sessionRes.json()) as { data: unknown };
    const parsedSession = sessionSchema.parse(sessionJson.data);
    expect(parsedSession.local_confirm_available).toBe(true);

    // Security checks on /api/v1/session/local/confirm
    expect((await app.request('/api/v1/session/local/confirm', {
      method: 'POST',
      headers: { origin: 'https://evil.invalid', cookie, 'content-type': 'application/json' },
      body: '{}',
    })).status).toBe(403);
    expect((await app.request('/api/v1/session/local/confirm', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: '{}',
    })).status).toBe(401);
    const bearer = issueCallerSession(db, {
      accountId: 'owner',
      callerId: 'web',
      domain: 'personal',
      permissions: ['owner'],
    }, now, credentials);
    expect((await app.request('/api/v1/session/local/confirm', {
      method: 'POST',
      headers: { origin, authorization: bearer.authorization, 'content-type': 'application/json' },
      body: '{}',
    })).status).toBe(401);

    // Before local confirmation, sessions.authenticated_at is still epoch 1970
    const staleDraft = { operation: 'update_local_demo', domain: 'personal', target: 'demo', input: { enabled: true } };
    const validated = await app.request('/api/v1/settings/validations', {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(envelope('req-val-1', 0, staleDraft)),
    });
    expect(validated.status).toBe(200);
    const validation = ((await validated.json()) as { data: { validation_id: string; base_revision: number } }).data;

    const challengeBefore = await app.request('/api/v1/auth/challenge', {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ rp_id: rpId }),
    });
    expect(challengeBefore.status).toBe(200);
    const { challenge_id: chBefore } = (await challengeBefore.json()) as { challenge_id: string };

    const prepareBlocked = await app.request('/api/v1/settings/control-proposals', {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(envelope('req-prep-stale', 0, {
        draft: staleDraft,
        validation_id: validation.validation_id,
        challenge_id: chBefore,
      })),
    });
    expect(prepareBlocked.status).toBe(428);

    // Confirm as Local Owner -> refreshes sessions.authenticated_at
    const confirmedLocal = await app.request('/api/v1/session/local/confirm', {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(confirmedLocal.status).toBe(200);
    const confirmBody = localSessionConfirmSchema.parse(await confirmedLocal.json());
    expect(confirmBody.authenticated_at).toBe(now().toISOString());
    expect(confirmBody.authenticated_at).not.toBe(LOCAL_ENTRY_AUTHENTICATED_AT);

    // Complete full Settings change via control_proposals -> control_receipts
    const preparedRes = await app.request('/api/v1/settings/control-proposals', {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(envelope('req-prep-ok', 0, {
        draft: staleDraft,
        validation_id: validation.validation_id,
        challenge_id: chBefore,
      })),
    });
    expect(preparedRes.status).toBe(200);
    const proposal = ((await preparedRes.json()) as {
      data: { proposal_id: string; proposal_hash: string; base_revision: number; object_revision: number };
    }).data;

    const confirmProp = await app.request(`/api/v1/control-proposals/${proposal.proposal_id}/confirm`, {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(envelope('req-confirm-settings', proposal.base_revision, {
        proposal_hash: proposal.proposal_hash,
        challenge_id: chBefore,
      })),
    });
    expect(confirmProp.status).toBe(202);
    const confirmCmd = (await confirmProp.json()) as { command_id: string };
    const cmdDetail = await app.request(`/api/v1/commands/${confirmCmd.command_id}`, { headers: { cookie } });
    expect(cmdDetail.status).toBe(200);
    const controlReceiptId = ((await cmdDetail.json()) as { data: { control_receipt_id: string } }).data.control_receipt_id;
    expect(controlReceiptId).toBeTruthy();

    const applySettings = await app.request('/api/v1/settings/changes', {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(envelope('req-apply-settings', proposal.object_revision, {
        draft: staleDraft,
        validation_id: validation.validation_id,
        control_receipt_id: controlReceiptId,
      })),
    });
    expect(applySettings.status).toBe(202);
    const appliedCmd = (await applySettings.json()) as { command_id: string };
    const changeReceipt = await app.request(`/api/v1/settings/changes/${appliedCmd.command_id}`, { headers: { cookie } });
    expect(changeReceipt.status).toBe(200);
    expect(((await changeReceipt.json()) as { data: { phase: string; verified: boolean } }).data).toMatchObject({
      phase: 'observed',
      verified: true,
    });
    expect(appliedSettingValue).toEqual({ enabled: true });

    // Complete full Delegation creation via control_proposals -> control_receipts
    const delChallengeRes = await app.request('/api/v1/auth/challenge', {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ rp_id: rpId }),
    });
    expect(delChallengeRes.status).toBe(200);
    const { challenge_id: delChallengeId } = (await delChallengeRes.json()) as { challenge_id: string };

    const stageDel = await app.request('/api/v1/delegation-proposals', {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(envelope('req-stage-del', null, {
        type_id: DEFAULT_LOCAL_MANDATE_TYPE,
        actions: ['judge', 'collect', 'publish_pr'],
        resources: ['*'],
        effects: ['publish_pr'],
        domains: ['personal'],
        risk: 'low',
        level: 'L2',
        budget_micros: 10_000_000,
        expires_at: '2027-01-01T00:00:00.000Z',
        challenge_id: delChallengeId,
      })),
    });
    expect(stageDel.status).toBe(202);
    const stageDelBody = (await stageDel.json()) as { receipt_url: string };
    const delProposalRes = await app.request(stageDelBody.receipt_url, { headers: { cookie } });
    expect(delProposalRes.status).toBe(200);
    const delProposal = ((await delProposalRes.json()) as {
      data: { proposal_id: string; proposal_hash: string; base_revision: number; mandate_id: string };
    }).data;

    const confirmDel = await app.request(`/api/v1/control-proposals/${delProposal.proposal_id}/confirm`, {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(envelope('req-confirm-del', delProposal.base_revision, {
        proposal_hash: delProposal.proposal_hash,
        challenge_id: delChallengeId,
      })),
    });
    expect(confirmDel.status).toBe(202);
    const delConfirmCmd = (await confirmDel.json()) as { command_id: string };
    const delCmdRes = await app.request(`/api/v1/commands/${delConfirmCmd.command_id}`, { headers: { cookie } });
    const delReceiptId = ((await delCmdRes.json()) as { data: { control_receipt_id: string } }).data.control_receipt_id;

    const applyDel = await app.request(`/api/v1/delegation-proposals/${delProposal.proposal_id}/apply`, {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(envelope('req-apply-del', null, { control_receipt_id: delReceiptId })),
    });
    expect(applyDel.status).toBe(202);

    const listDel = await app.request('/api/v1/delegations', { headers: { cookie } });
    expect(listDel.status).toBe(200);
    const items = ((await listDel.json()) as { data: { items: Array<{ mandate_id: string; level: string }> } }).data.items;
    expect(items.some((item) => item.mandate_id === delProposal.mandate_id && item.level === 'L2')).toBe(true);

    // Verify full audit chain persisted in control_proposals & control_receipts
    const receipts = db.prepare('SELECT COUNT(*) AS n FROM control_receipts WHERE result = ?').get('confirmed') as { n: number };
    expect(receipts.n).toBe(2);

    // Advancing clock beyond 5 minutes expires recent confirmation window
    currentMs += 301_000;
    const expiredChallengeRes = await app.request('/api/v1/auth/challenge', {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ rp_id: rpId }),
    });
    const { challenge_id: expiredChallengeId } = (await expiredChallengeRes.json()) as { challenge_id: string };
    const expiredDel = await app.request('/api/v1/delegation-proposals', {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(envelope('req-stage-del-expired', null, {
        type_id: DEFAULT_LOCAL_MANDATE_TYPE,
        actions: ['judge'],
        resources: ['*'],
        effects: [],
        domains: ['personal'],
        risk: 'low',
        level: 'L1',
        budget_micros: 1_000_000,
        expires_at: '2027-01-01T00:00:00.000Z',
        challenge_id: expiredChallengeId,
      })),
    });
    expect(expiredDel.status).toBe(403);
  } finally {
    db.close();
  }
});

test('session/stream pushes projection.updated via notifySessionEvent and closes immediately on auth_epoch_changed', async () => {
  const dir = tempDir('patrick-stream-');
  const databasePath = join(dir, 'patrick.db');
  const credentialDirectory = join(dir, 'credentials');
  const now = () => new Date('2026-12-05T10:00:00.000Z');
  const origin = 'http://127.0.0.1:7778';
  const app = createApp({
    databasePath,
    credentialDirectory,
    now,
    browserAuthority: { origin, rpId: '127.0.0.1' },
    localOwnerAccountId: 'owner',
    localControlTrust: true,
    sessionStreamPollMs: 60_000,
  });
  const db = openDatabase(databasePath);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const entered = await app.request('/api/v1/session/local', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: '{}',
    });
    const cookie = cookieHeader(entered.headers.get('set-cookie'));
    const streamRes = await app.request('/api/v1/session/stream', { headers: { cookie, origin } });
    expect(streamRes.status).toBe(200);
    reader = streamRes.body?.getReader();
    if (!reader) throw new Error('STREAM_BODY_MISSING');
    const decoder = new TextDecoder();

    const opened = await reader.read();
    expect(opened.done).toBe(false);
    expect(decoder.decode(opened.value)).toContain('event: open');

    notifySessionEvent({ type: 'projection.updated', account_id: 'owner', domain: 'personal' });
    const pushed = await reader.read();
    expect(pushed.done).toBe(false);
    const frame = decoder.decode(pushed.value);
    expect(frame).toContain('event: projection.updated');
    expect(frame).toContain('"domain":"personal"');

    // Even with a 60s fallback poll, notifySessionEvent closes the stream immediately
    db.prepare('UPDATE accounts SET auth_epoch = auth_epoch + 1 WHERE account_id = ?').run('owner');
    notifySessionEvent({ type: 'auth_epoch_changed', account_id: 'owner' });
    const ended = await reader.read();
    expect(ended.done).toBe(true);
  } finally {
    await reader?.cancel().catch(() => undefined);
    db.close();
  }
});

test('contract updates allow github previews with empty allowed_urls, optional has_trigger_rule, and rich question context', () => {
  const basePreview = {
    preview_id: 'prev-1',
    target: 'github://owner/repo@main/docs',
    duplicate_source_id: null,
    draft_hash: 'a'.repeat(64),
    allowed_urls: [],
    samples: [{ locator: 'docs/spec.md', byteLength: 120 }],
    expires_at: '2026-12-06T00:00:00.000Z',
  };
  expect(sourcePreviewSchema.safeParse({ ...basePreview, type: 'github' }).success).toBe(true);
  expect(sourcePreviewSchema.safeParse({ ...basePreview, type: 'directory' }).success).toBe(true);
  expect(sourcePreviewSchema.safeParse({ ...basePreview, type: 'rss' }).success).toBe(false);
  expect(sourcePreviewSchema.safeParse({ ...basePreview, type: 'webpage' }).success).toBe(false);

  const baseSource = {
    source_id: 'src-1',
    connector_type: 'directory' as const,
    normalized_target: '/tmp/work',
    frequency: 'poll',
    config_revision: 1,
    status: 'enabled',
    updated_at: '2026-12-05T10:00:00.000Z',
  };
  expect(sourceEntrySchema.safeParse(baseSource).success).toBe(true);
  expect(sourceEntrySchema.safeParse({ ...baseSource, has_trigger_rule: true }).success).toBe(true);

  const parsedQuestion = questionSchema.parse({
    question_id: 'Q-001',
    question_version: 1,
    work_id: 'W-001',
    generation: 1,
    proposal_revision: 1,
    options_hash: 'b'.repeat(64),
    status: 'open',
    successor_question_id: null,
    options: [
      { option_id: 'opt-1', index: 0, label: 'Proceed', next_action: 'publish_pr', difference: null, missing: [] },
    ],
    custom_allowed: true,
    title: 'Approve architecture choice',
    summary: 'Compare option A vs B',
    recommendation: 'Proceed with option A',
    basis_summary: 'Grounded in standard v1',
    source_locator: 'docs/spec.md',
  });
  expect(parsedQuestion.title).toBe('Approve architecture choice');
  expect(parsedQuestion.source_locator).toBe('docs/spec.md');
});
