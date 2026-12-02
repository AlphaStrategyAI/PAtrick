import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { Hono } from 'hono';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { workScopeProposalSchema, workScopeViewSchema } from '@patrick/contracts';
import { createCredentialStore } from '@patrick/host';
import { createBlobStore, openDatabase } from '@patrick/storage';
import { mountAuthRoutes, ORIGIN, OWNER_DOMAIN, RP_ID, runWithAuth, WEB_CALLER } from '../../apps/service/src/auth.js';
import { mountControlRoutes } from '../../apps/service/src/control.js';
import { mountWorkScopeApprovalRoutes } from '../../apps/service/src/routes/work-scope.js';
import { ApiClient } from '../../apps/web/src/api/client.js';
import { WorkDetail } from '../../apps/web/src/features/work/WorkDetail.js';
import { ScopeApprovalSignIn, stageScopeApproval } from '../../apps/web/src/features/work/WorkScopeApproval.js';
import { LocaleProvider } from '../../apps/web/src/i18n/LocaleProvider.js';
import { createDelegationApi } from '../../packages/domain/src/delegation.js';
import { createEffectRepository } from '../../packages/domain/src/effects.js';
import { createStandardsApi } from '../../packages/domain/src/standards.js';
import { createSourceRegistry } from '../../packages/integrations/sources/registry.js';

const fixture = vi.hoisted(() => ({ state: 'awaiting_approval' }));
vi.mock('../../apps/web/src/features/work/WorkControls.js', () => ({ WorkControls: () => null }));
vi.mock('../../apps/web/src/api/query.js', () => ({
  useService: () => ({ scopeOperations: ['owner'] }),
  useScopedSnapshot: (operation: string) => ({ data: { freshness: 'fresh', data: operation === 'getWork' ? {
    work_id: 'work-1', generation: 1, attempt_ids: [], state: 'verifying',
  } : operation === 'getWorkTimeline' ? { items: [] } : {
    state: fixture.state, result: null, reason: fixture.state === 'blocked' ? 'capability_insufficient' : null,
    review: fixture.state === 'awaiting_approval' ? {
      work_id: 'work-1', generation: 1, work_revision: 2, preview_hash: 'a'.repeat(64),
      action: 'publish_pr', project_id: 'github:123', data_domain: 'product', source_target: '/projects/proposals', source_revision: 'rev_2',
      target: { owner: 'approved', repo: 'plans', repo_id: '123', base_ref: 'main', branch: 'patrick/review' },
      base_revision: 'base-a', head_revision: 'head-b', tree_revision: 'tree-b', path: 'proposals/plan.md',
      before: null, after: 'blob-b', content_hash: 'b'.repeat(64), title: 'Plan for review', body: 'Proposal for approval',
      content: '# Exact proposed plan', authorization_expires_at: '2026-11-16T13:00:00.000Z', additional_budget_micros: 0,
    } : null,
  } } }),
}));

function localizedMarkup(language: string, children: ReturnType<typeof createElement>) {
  vi.stubGlobal('navigator', { languages: [language] });
  try {
    return renderToStaticMarkup(createElement(MemoryRouter, null,
      createElement(LocaleProvider, { account: null, children })));
  } finally {
    vi.unstubAllGlobals();
  }
}

function workbench(language: string) {
  return localizedMarkup(language, createElement(WorkDetail, { workId: 'work-1' }));
}

describe.each([
  {
    language: 'en-US',
    heading: 'Approval for this action',
    review: ['PR publication is waiting for approval.', 'Data domain', 'Repository and base branch',
      'Delegate for this project', 'Project delegation expires', 'One-time approval expires', 'Reject action'],
    once: 'Approve once',
    blocked: 'Current capability does not cover this action.',
    rejected: 'This action was rejected.',
    expired: 'Approval expired.',
    signInAgain: 'Sign in again to continue this approval.',
    passkey: 'Sign in with a passkey',
  },
  {
    language: 'zh-CN',
    heading: '审批此操作',
    review: ['发布拉取请求正在等待审批。', '资料域', '仓库及目标分支',
      '授予此项目委托', '项目委托有效期', '一次许可有效期', '拒绝操作'],
    once: '仅批准本次',
    blocked: '当前能力未覆盖此操作。',
    rejected: '此操作已拒绝。',
    expired: '审批已过期。',
    signInAgain: '请重新登录以继续本次审批。',
    passkey: '使用通行密钥登录',
  },
] as const)('T08 workbench approval in $language', (copy) => {
  test('shows localized approval choices with the exact requested write', () => {
    fixture.state = 'awaiting_approval';
    const html = workbench(copy.language);
    for (const text of [copy.heading, copy.once, ...copy.review, 'datetime-local',
      'approved/plans', '/projects/proposals', 'product', 'rev_2', 'base-a', 'head-b', '# Exact proposed plan']) {
      expect(html).toContain(text);
    }
  });

  test('shows the capability blocker and keeps approval prompts off already authorized work', () => {
    fixture.state = 'blocked';
    const blocked = workbench(copy.language);
    expect(blocked).toContain(copy.blocked);
    expect(blocked).not.toContain(copy.once);
    fixture.state = 'authorized';
    expect(workbench(copy.language)).not.toContain(copy.heading);
  });

  test.each(['rejected', 'expired'] as const)('shows the %s state without a decision form when no exact review is available', (state) => {
    fixture.state = state;
    const html = workbench(copy.language);
    expect(html).toContain(copy[state]);
    expect(html).not.toContain(copy.once);
  });

  test('presents an explicit localized passkey action for continuing the approval', () => {
    const html = localizedMarkup(copy.language, createElement(ScopeApprovalSignIn, {
      busy: false, onSignIn() {}, onCancel() {},
    }));
    expect(html).toContain(copy.signInAgain);
    expect(html).toContain(copy.passkey);
  });
});

async function approvalSession() {
  const root = mkdtempSync(join(tmpdir(), 'patrick-t08-approval-ui-'));
  const db = openDatabase(join(root, 'service.sqlite'));
  onTestFinished(() => { vi.unstubAllGlobals(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const start = '2026-11-16T12:00:00.000Z';
  let time = Date.parse(start);
  const now = () => new Date(time);
  const domain = OWNER_DOMAIN;
  const accountId = 'owner';
  const credentials = createCredentialStore(join(root, 'credentials'), now);
  db.prepare('INSERT INTO accounts VALUES (?,1,1,?)').run(accountId, start);
  for (const [caller, permission] of [[WEB_CALLER, 'owner'], ['service', 'publish_pr']]) {
    db.prepare('INSERT INTO caller_scopes VALUES (?,?,?,?,NULL)').run(accountId, caller, domain, permission);
  }
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = keys.publicKey.export({ format: 'jwk' });
  const publicKey = isoCBOR.encode(new Map<number, number | Uint8Array>([
    [1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x!, 'base64url')], [-3, Buffer.from(y!, 'base64url')],
  ]));
  const credentialId = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url');
  db.prepare('INSERT INTO passkey_credentials VALUES (?,?,?,0,?)').run(credentialId, accountId, Buffer.from(publicKey), start);
  let counter = 0;
  class FixturePasskey {
    static parseRequestOptionsFromJSON(options: unknown) { return options; }
    constructor(readonly options: { rpId: string; challenge: string }) {}
    toJSON() {
      const authenticatorData = Buffer.alloc(37);
      createHash('sha256').update(this.options.rpId).digest().copy(authenticatorData);
      authenticatorData[32] = 0x05;
      authenticatorData.writeUInt32BE(++counter, 33);
      const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', origin: ORIGIN, challenge: this.options.challenge, crossOrigin: false }));
      const signature = sign('sha256', Buffer.concat([authenticatorData, createHash('sha256').update(clientData).digest()]), keys.privateKey);
      return { id: credentialId, rawId: credentialId, type: 'public-key', clientExtensionResults: {}, response: {
        authenticatorData: authenticatorData.toString('base64url'), clientDataJSON: clientData.toString('base64url'),
        signature: signature.toString('base64url'),
      } };
    }
  }
  const getPasskey = vi.fn(async ({ publicKey: challenge }: { publicKey: { rpId: string; challenge: string } }) => new FixturePasskey(challenge));
  vi.stubGlobal('navigator', { credentials: { get: getPasskey } });
  vi.stubGlobal('location', { hostname: RP_ID });
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('PublicKeyCredential', FixturePasskey);

  const feedUrl = 'https://feed.example.test/approval';
  let title = 'Baseline';
  const blobs = createBlobStore(join(root, 'blobs'));
  const sources = createSourceRegistry(db, { blobs, now: () => now().toISOString(), http: {
    approvedUrls: () => [feedUrl],
    port: {
      resolve: async () => [{ address: '8.8.8.8', family: 4 }],
      request: async () => ({ status: 200, location: null, contentType: 'application/rss+xml',
        bytes: Buffer.from(`<rss><channel><item><guid>request</guid><title>${title}</title></item></channel></rss>`) }),
    },
  } });
  const source = await sources.enableSource({ accountId, dataDomain: domain }, { type: 'rss', target: feedUrl, hasTriggerRule: true });
  await sources.collectSource(source.sourceId, source.configRevision);
  title = 'Request for a plan';
  await sources.collectSource(source.sourceId, source.configRevision);
  const { event_id: workId } = db.prepare("SELECT event_id FROM outbox WHERE destination='source-work'").get() as { event_id: string };
  const principal = { account_id: accountId, caller_id: 'service', auth_epoch: 1, domains: [domain], operations: ['owner'] };
  const delegation = createDelegationApi(db, principal, { domain, now });
  await createStandardsApi(db, principal, { domain, now }).seedProductDataset();
  const scope = { actions: ['judge', 'collect', 'publish_pr'], resources: ['work', 'github:123'],
    effects: ['publish_pr'], domains: [domain], risk: 'low', level: 'L1' as const, budget_micros: 5000 };
  await delegation.registerMandateType({ ...scope, type_id: 'type', config_version: 1 });
  const expiry = '2026-11-16T13:00:00.000Z';
  await delegation.openMandate({ ...scope, actions: ['judge', 'collect'], effects: [],
    mandate_id: 'mandate', type_id: 'type', expires_at: expiry });
  await delegation.setCapability({ profile_id: 'profile', level: 'L2', actions: scope.actions,
    report_id: 'report', report_version: 1, config_version: 1 });
  await delegation.openWork({ work_id: workId, generation: 1, mandate_id: 'mandate', phase: 'delivery',
    next_action: 'publish_pr', budget_micros: 5000 });
  await delegation.setWorkGate(workId, 1, { evidence_ready: true });
  const grant = await delegation.authorizeAction({ work_id: workId, generation: 1, attempt_id: 'delivery',
    phase: 'delivery', next_action: 'publish_pr', allowed_effects: ['publish_pr'], expires_at: expiry });
  const artifact = { baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), treeSha: 'c'.repeat(40), title: 'Plan', body: 'Synthetic plan' };
  const content = Buffer.from('# Exact proposed plan');
  const contentHash = createHash('sha256').update(content).digest('hex');
  const repository = createEffectRepository(db, principal, { domain, now, target: { owner: 'approved', repo: 'plans', repoId: '123', baseRef: 'main' },
    verifyBuild: async () => ({ artifact, patch: { path: 'plan.md', before: null, after: 'd'.repeat(40), digest: 'e'.repeat(64),
      material: { contentHash, length: content.length, baseTree: 'f'.repeat(40), authoredAt: start, message: 'Propose plan' } } }),
  });
  await repository.prepareBuild({ workId, generation: 1, grant, artifact });
  repository.freezePr({ workId, generation: 1, grant });

  const app = new Hono();
  app.use('/api/v1/*', (_context, next) => runWithAuth({ db, credentials, now }, next));
  mountAuthRoutes(app);
  mountControlRoutes(app);
  mountWorkScopeApprovalRoutes(app, (account, requestedDomain) => account === accountId && requestedDomain === domain
    ? { repository, readBlob: (hash) => hash === contentHash ? Promise.resolve(content) : blobs.readBlob(hash) } : null);
  let cookie: string | undefined;
  const onScopeLoss = vi.fn();
  const api = new ApiClient(async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('origin', ORIGIN);
    if (cookie && init?.credentials !== 'omit') headers.set('cookie', cookie);
    const response = await app.request(String(input), { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie && init?.credentials !== 'omit') cookie = setCookie.split(';')[0];
    return response;
  }, onScopeLoss);
  await api.signInWithPasskey();
  api.authorize((await api.read('getSession')).scope);
  const read = async () => workScopeViewSchema.parse((await api.read('getWorkScopeApproval', { id: workId, generation: 1 })).data);
  return { db, api, getPasskey, onScopeLoss, read, workId, advance: (ms: number) => { time += ms; } };
}

test('an idle owner keeps workbench access when the exact approval requires fresh authentication', async () => {
  const { api, db, onScopeLoss, read, workId, advance } = await approvalSession();
  const view = await read();
  expect(view.state).toBe('awaiting_approval');
  advance(300_001);
  const { challenge_id } = await api.write('createAuthChallenge', {}, { rp_id: RP_ID }) as { challenge_id: string };
  await expect(api.command('stageWorkScopeApproval', { id: workId }, {
    client_request_id: 'idle-approval', expected_revision: view.review!.work_revision,
    payload: { decision: 'once', generation: 1, preview_hash: view.review!.preview_hash, challenge_id },
  })).rejects.toMatchObject({ status: 428, code: 'RECENT_AUTHENTICATION_REQUIRED' });
  expect(onScopeLoss).not.toHaveBeenCalled();
  expect(await read()).toEqual(view);
  expect(db.prepare('SELECT proposal_id FROM work_scope_proposals').all()).toEqual([]);
});

async function confirmApproval(api: ApiClient, proposal: ReturnType<typeof workScopeProposalSchema.parse>, challengeId: string) {
  const confirmation = await api.command('confirmControlProposal', { id: proposal.proposal_id }, {
    client_request_id: crypto.randomUUID(), expected_revision: proposal.base_revision,
    payload: { proposal_hash: proposal.proposal_hash, challenge_id: challengeId },
  });
  const { control_receipt_id } = (await api.read('getCommand', { id: confirmation.command_id })).data as { control_receipt_id: string };
  return control_receipt_id;
}

test('after cancelling the passkey prompt an idle owner can sign in and confirm the same project approval', async () => {
  const { api, db, getPasskey, onScopeLoss, read, advance } = await approvalSession();
  const review = (await read()).review!;
  const selection = { decision: 'project', expires_at: '2026-11-16T12:30:00.000Z' } as const;
  const attempt = { selection };
  const { signal } = new AbortController();
  advance(300_001);
  await expect(stageScopeApproval(api, review, attempt, signal)).rejects.toMatchObject({ code: 'RECENT_AUTHENTICATION_REQUIRED' });
  expect(getPasskey).toHaveBeenCalledTimes(1);
  getPasskey.mockRejectedValueOnce(new DOMException('Cancelled', 'NotAllowedError'));
  await expect(api.reauthenticateWithPasskey(WEB_CALLER, { signal })).rejects.toMatchObject({ name: 'NotAllowedError' });
  expect((await read()).review).toEqual(review);
  await api.reauthenticateWithPasskey(WEB_CALLER, { signal });
  const freshAttempt: Parameters<typeof stageScopeApproval>[2] = { selection };
  const freshReview = (await read()).review!;
  expect(freshReview).toEqual(review);
  const proposal = await stageScopeApproval(api, freshReview, freshAttempt, signal);
  expect(proposal).toMatchObject({ state: 'staged', preview_hash: review.preview_hash,
    decision: selection.decision, authorization_expires_at: selection.expires_at, result: null });
  expect(await stageScopeApproval(api, freshReview, freshAttempt, signal)).toEqual(proposal);
  expect(db.prepare('SELECT receipt_id FROM control_receipts').all()).toEqual([]);
  const receipt = await confirmApproval(api, proposal, freshAttempt.challenge!);
  const apply = { client_request_id: crypto.randomUUID(), expected_revision: review.work_revision, payload: { control_receipt_id: receipt } };
  const accepted = await api.command('applyWorkScopeApproval', { id: proposal.proposal_id }, apply);
  expect(await api.command('applyWorkScopeApproval', { id: proposal.proposal_id }, apply)).toEqual(accepted);
  expect(await read()).toMatchObject({ state: 'approved', result: { control_receipt_id: receipt, authorization_expires_at: selection.expires_at } });
  expect(onScopeLoss).not.toHaveBeenCalled();
});

test('reauthentication leaves a stale control receipt unusable and a fresh confirmation can apply', async () => {
  const { api, db, onScopeLoss, read, advance } = await approvalSession();
  const review = (await read()).review!;
  const { signal } = new AbortController();
  const attempt: Parameters<typeof stageScopeApproval>[2] = { selection: { decision: 'once' } };
  advance(299_999);
  const proposal = await stageScopeApproval(api, review, attempt, signal);
  const receipt = await confirmApproval(api, proposal, attempt.challenge!);
  const apply = { client_request_id: crypto.randomUUID(), expected_revision: review.work_revision, payload: { control_receipt_id: receipt } };
  advance(2);
  await expect(api.command('applyWorkScopeApproval', { id: proposal.proposal_id }, apply))
    .rejects.toMatchObject({ status: 428, code: 'RECENT_AUTHENTICATION_REQUIRED' });
  await api.reauthenticateWithPasskey(WEB_CALLER, { signal });
  await expect(api.command('applyWorkScopeApproval', { id: proposal.proposal_id }, apply))
    .rejects.toMatchObject({ status: 428, code: 'RECENT_AUTHENTICATION_REQUIRED' });
  expect(db.prepare('SELECT control_receipt_id FROM work_scope_proposals WHERE applied_at IS NOT NULL').all()).toEqual([]);

  const replacement: Parameters<typeof stageScopeApproval>[2] = { selection: attempt.selection };
  const staged = await stageScopeApproval(api, review, replacement, signal);
  expect(staged.proposal_id).not.toBe(proposal.proposal_id);
  expect(replacement.challenge).not.toBe(attempt.challenge);
  const freshReceipt = await confirmApproval(api, staged, replacement.challenge!);
  await api.command('applyWorkScopeApproval', { id: staged.proposal_id }, {
    client_request_id: crypto.randomUUID(), expected_revision: review.work_revision, payload: { control_receipt_id: freshReceipt },
  });
  expect(await read()).toMatchObject({ state: 'approved', result: { control_receipt_id: freshReceipt } });
  expect(onScopeLoss).not.toHaveBeenCalled();
});

test.each([401, 403])('a genuine %i from an approval write still clears the workbench scope', async (status) => {
  const { api, db, onScopeLoss, read, advance } = await approvalSession();
  const review = (await read()).review!;
  advance(300_001);
  const { challenge_id } = await api.write('createAuthChallenge', {}, { rp_id: RP_ID }) as { challenge_id: string };
  if (status === 401) db.prepare("UPDATE accounts SET auth_epoch=auth_epoch+1 WHERE account_id='owner'").run();
  else db.prepare("UPDATE caller_scopes SET revoked_at='2026-11-16T12:05:00.001Z' WHERE caller_id=? AND permission='owner'").run(WEB_CALLER);
  await expect(api.command('stageWorkScopeApproval', { id: review.work_id }, {
    client_request_id: 'revoked-approval', expected_revision: review.work_revision,
    payload: { decision: 'once', generation: review.generation, preview_hash: review.preview_hash, challenge_id },
  })).rejects.toMatchObject({ status, code: status === 401 ? 'UNAUTHENTICATED' : 'FORBIDDEN' });
  expect(onScopeLoss).toHaveBeenCalledOnce();
  expect(db.prepare('SELECT proposal_id FROM work_scope_proposals').all()).toEqual([]);
});
