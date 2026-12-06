import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { canonicalPayload, sourcePreviewSchema, type Json } from '@patrick/contracts';
import { openDatabase } from '@patrick/storage';
import { verifyPinnedAutoloopSource } from '../../apps/service/src/local-hub-launcher.js';
import { startLocalServer, type LocalServerHandle } from '../../apps/service/src/server.js';
import { closeGitHubMocks, startLoopbackGitHubMock } from '../support/github-loopback-mock.js';

const OWNER = 'personal-owner';
const REPO = 'my-plans';
const PAT = 'ghp_golden_path_personal_token';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await closeGitHubMocks();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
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

function cookieHeader(response: Response): string {
  const match = response.headers.get('set-cookie')?.match(/patrick_session=([^;]+)/);
  if (!match?.[1]) throw new Error('SESSION_COOKIE_MISSING');
  return `patrick_session=${match[1]}`;
}

function findCachedAutoloopSource(): string | undefined {
  if (process.env.PATRICK_AUTOLOOP_SRC) return process.env.PATRICK_AUTOLOOP_SRC;
  if (existsSync('/tmp/agent-autoloop/host/http.ts')) return '/tmp/agent-autoloop';
  try {
    for (const entry of readdirSync(tmpdir())) {
      if (!entry.startsWith('agent-autoloop-')) continue;
      const candidate = join(tmpdir(), entry);
      if (!existsSync(join(candidate, 'host/http.ts'))) continue;
      try {
        verifyPinnedAutoloopSource(candidate);
        return candidate;
      } catch {
        // Ignore unverified temp directories.
      }
    }
  } catch {
    // Fall back to the default resolver.
  }
  return undefined;
}

async function pollUntil<T>(fn: () => Promise<T> | T, predicate: (value: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await fn();
  while (!predicate(last) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    last = await fn();
  }
  return last;
}

type Requester = (path: string, init?: RequestInit) => Promise<Response>;

async function applySettingsChange(
  request: Requester,
  origin: string,
  rpId: string,
  cookie: string,
  draft: { operation: string; domain: string; target: string; input: Json },
  expectedRevision: number | null,
  tag: string,
) {
  const headers = { origin, cookie, 'content-type': 'application/json' };
  const validated = await request('/api/v1/settings/validations', {
    method: 'POST', headers, body: JSON.stringify(envelope(`val-${tag}`, expectedRevision, draft)),
  });
  expect(validated.status).toBe(200);
  const { data: validation } = await validated.json() as { data: { validation_id: string; base_revision: number; valid: boolean } };
  expect(validation.valid).toBe(true);
  const challengeResponse = await request('/api/v1/auth/challenge', { method: 'POST', headers, body: JSON.stringify({ rp_id: rpId }) });
  const { challenge_id } = await challengeResponse.json() as { challenge_id: string };
  const prepared = await request('/api/v1/settings/control-proposals', {
    method: 'POST', headers,
    body: JSON.stringify(envelope(`prep-${tag}`, validation.base_revision, {
      draft, validation_id: validation.validation_id, challenge_id,
    })),
  });
  expect(prepared.status).toBe(200);
  const { data: proposal } = await prepared.json() as {
    data: { proposal_id: string; proposal_hash: string; base_revision: number; object_revision: number };
  };
  const confirmed = await request(`/api/v1/control-proposals/${proposal.proposal_id}/confirm`, {
    method: 'POST', headers,
    body: JSON.stringify(envelope(`confirm-${tag}`, proposal.base_revision, { proposal_hash: proposal.proposal_hash, challenge_id })),
  });
  expect(confirmed.status).toBe(202);
  const command = await confirmed.json() as { command_id: string };
  const commandResponse = await request(`/api/v1/commands/${command.command_id}`, { headers: { cookie } });
  const { data: controlReceipt } = await commandResponse.json() as { data: { control_receipt_id: string } };
  const applied = await request('/api/v1/settings/changes', {
    method: 'POST', headers,
    body: JSON.stringify(envelope(`apply-${tag}`, proposal.object_revision, {
      draft, validation_id: validation.validation_id, control_receipt_id: controlReceipt.control_receipt_id,
    })),
  });
  expect(applied.status).toBe(202);
  const accepted = await applied.json() as { receipt_url: string };
  const receipt = await request(accepted.receipt_url, { headers: { cookie } });
  return (await receipt.json() as { data: { verified: boolean; applied_revision: number } }).data;
}

/** OpenAI-compatible double: the first call is the judgment, later calls draft the plan. */
async function startMockModel(onJudge?: (res: ServerResponse) => boolean) {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { messages?: Array<{ content: string | null }> };
      const text = (body.messages ?? []).map((message) => message.content ?? '').join('\n');
      calls.push(text);
      const judging = text.includes('decision_needed');
      if (judging && onJudge?.(res)) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      if (judging) {
        res.end(JSON.stringify({
          id: 'chat-judge',
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
            decision_needed: true,
            title: 'Ship the checkout guardrails',
            summary: 'The spec asks for **rate limiting** on checkout.',
            recommendation: 'Draft the delivery PR directly.',
            basis_summary: 'Matches the active standard.',
            options: [
              {
                option_id: 'A', label: 'Draft the plan PR', action: 'publish_pr', basis: 'Scope is clear.',
                pros: ['Fast'], cons: ['Needs review'], risk: 'Low', disposition: 'proceed', next_action: 'publish_pr',
              },
              {
                option_id: 'B', label: 'Defer until telemetry is ready', action: 'defer', basis: 'Wait for baseline.',
                pros: ['Lower risk'], cons: ['Slower'], risk: 'Low', disposition: 'deferred', next_action: 'defer',
              },
            ],
          }) } }],
          usage: { prompt_tokens: 100, completion_tokens: 80 },
        }));
        return;
      }
      const revision = /Source revision:\s*(rev_[A-Za-z0-9_-]+)/u.exec(text)?.[1] ?? 'rev_unknown';
      res.end(JSON.stringify({
        id: 'chat-plan',
        choices: [{ finish_reason: 'stop', message: {
          content: `# Checkout Guardrails Plan\n\nSource revision: ${revision}\n\nAdds deterministic checkout rate limiting.\n\n## Steps\n- Add limiter.\n- Add audit receipts.\n`,
        } }],
        usage: { prompt_tokens: 120, completion_tokens: 60 },
      }));
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('model double failed to listen');
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, calls };
}

async function startDesk(options: { model: { baseUrl: string }; githubFetch: typeof fetch; workDir: string }) {
  const dataDir = tempDir('patrick-golden-data-');
  const server: LocalServerHandle = await startLocalServer({
    port: 0,
    dataDir,
    webDistDir: null,
    hub: { autoloopSource: findCachedAutoloopSource() },
    env: {
      ...process.env,
      PATRICK_MODEL_BASE_URL: options.model.baseUrl,
      PATRICK_MODEL_ID: 'mock-model',
      PATRICK_MODEL_TOKEN: 'sk-golden-path',
      PATRICK_BACKEND: 'http-llm',
      GITHUB_TOKEN: PAT,
      PATRICK_GITHUB_DELIVERY_REPO: `${OWNER}/${REPO}`,
      PATRICK_GITHUB_DELIVERY_BASE: 'main',
    },
    githubFetch: options.githubFetch,
    feishu: false,
    pollMs: { sources: 200, work: 200, dispatch: 200, delivery: 250, consultation: 500, responder: 500 },
  });
  cleanups.push(() => server.close());
  const request: Requester = (path, init) => fetch(`${server.url}${path}`, init);
  const entered = await request('/api/v1/session/local', {
    method: 'POST', headers: { origin: server.origin, 'content-type': 'application/json' }, body: '{}',
  });
  expect(entered.status).toBe(200);
  const cookie = cookieHeader(entered);
  const confirmed = await request('/api/v1/session/local/confirm', {
    method: 'POST', headers: { origin: server.origin, cookie, 'content-type': 'application/json' }, body: '{}',
  });
  expect(confirmed.status).toBe(200);

  const scope = { account_id: 'owner', caller_id: 'web', data_domain: 'personal', permission_epoch: 1 };
  const detected = await request('/api/v1/sources/detect', {
    method: 'POST', headers: { origin: server.origin, cookie, 'content-type': 'application/json' },
    body: JSON.stringify(envelope('detect-golden', null, { type: 'directory', target: options.workDir, request_scope: scope })),
  });
  expect(detected.status).toBe(200);
  const preview = sourcePreviewSchema.parse(((await detected.json()) as { data: unknown }).data);
  const enabled = await applySettingsChange(request, server.origin, server.browserAuthority.rpId, cookie, {
    operation: 'enable_work_directory', domain: 'personal', target: preview.preview_id,
    input: { frequency: 'poll', has_trigger_rule: true },
  }, 0, 'enable-golden');
  expect(enabled.verified).toBe(true);
  const db = openDatabase(server.databasePath);
  cleanups.push(() => { if (db.open) db.close(); });
  return { server, request, cookie, db, dataDir };
}

test('desk starts with env config: folder file -> judgment -> owner answer -> sealed plan -> GitHub PR, with live inspections', async () => {
  const workDir = tempDir('patrick-golden-dir-');
  writeFileSync(join(workDir, 'README.md'), '# Existing note\n');
  const model = await startMockModel();
  const github = await startLoopbackGitHubMock({ owner: OWNER, repo: REPO });
  const desk = await startDesk({ model, githubFetch: github.fetch, workDir });
  const { server, request, cookie, db } = desk;

  // The delivery repository came from env alone: no Settings clicks, token stayed in env.
  const target = db.prepare('SELECT repo_owner, repo_name, repo_id, write_policy, credential_ref, status FROM delivery_targets').get();
  expect(target).toEqual({
    repo_owner: OWNER, repo_name: REPO, repo_id: '987654', write_policy: 'pat-single-branch',
    credential_ref: 'env:GITHUB_TOKEN', status: 'enabled',
  });

  // Drop a spec into the watched folder. The service-owned directory watcher ingests it.
  writeFileSync(join(workDir, 'spec.md'), '# Checkout spec\n\nRate limit checkout calls and keep audit receipts.\n');
  const binding = await pollUntil(
    () => db.prepare(`SELECT q.question_id, q.question_version, q.work_id, q.generation, q.proposal_revision, q.options_hash
      FROM question_bindings q
      JOIN question_context c ON c.question_id = q.question_id AND c.question_version = q.question_version
      WHERE q.status = 'open' AND c.source_locator = 'spec.md'`).get() as {
      question_id: string; question_version: number; work_id: string; generation: number; proposal_revision: number; options_hash: string;
    } | undefined,
    (row) => Boolean(row),
    30_000,
  );
  expect(binding, 'judgment must open a question without any manual worker tick').toBeDefined();
  const question = await request(`/api/v1/questions/${binding!.question_id}`, { headers: { cookie } });
  expect(question.status).toBe(200);
  expect(((await question.json()) as { data: Record<string, unknown> }).data).toMatchObject({
    title: 'Ship the checkout guardrails',
    source_locator: 'spec.md',
  });

  // The owner answers over HTTP. The answer continues the same work item.
  const payload = {
    work_id: binding!.work_id,
    generation: binding!.generation,
    question_id: binding!.question_id,
    question_version: binding!.question_version,
    proposal_revision: binding!.proposal_revision,
    options_hash: binding!.options_hash,
    answer: { kind: 'option' as const, option_id: 'A' },
  };
  const answered = await request(`/api/v1/questions/${binding!.question_id}/answers`, {
    method: 'POST',
    headers: { origin: server.origin, cookie, 'content-type': 'application/json' },
    body: JSON.stringify(envelope('answer-golden', binding!.proposal_revision, payload as unknown as Json)),
  });
  expect(answered.status).toBe(202);

  // Delivery drafts plan.md, freezes the PR intent and waits for owner scope approval (L1 starter mandate).
  const scopeHeaders = { origin: server.origin, cookie, 'content-type': 'application/json' };
  const scopeViewRes = await pollUntil(
    async () => {
      const res = await request(`/api/v1/work/${binding!.work_id}/scope-approval?generation=${binding!.generation}`, { headers: { cookie } });
      if (res.status !== 200) return { state: 'loading' as const };
      return ((await res.json()) as {
        data: {
          state: string;
          review?: {
            work_revision: number;
            preview_hash: string;
            title: string;
            target: { owner: string; repo: string; base_ref: string };
          };
        };
      }).data;
    },
    (view) => view.state === 'awaiting_approval',
    30_000,
  );
  expect(scopeViewRes.state).toBe('awaiting_approval');
  expect(scopeViewRes.review).toMatchObject({
    title: 'Checkout Guardrails Plan',
    target: { owner: OWNER, repo: REPO, base_ref: 'main' },
  });

  const challengeRes = await request('/api/v1/auth/challenge', {
    method: 'POST', headers: scopeHeaders, body: JSON.stringify({ rp_id: server.browserAuthority.rpId }),
  });
  expect(challengeRes.status).toBe(200);
  const { challenge_id: scopeChallengeId } = await challengeRes.json() as { challenge_id: string };
  const stagedScopeRes = await request(`/api/v1/work/${binding!.work_id}/scope-approval`, {
    method: 'POST', headers: scopeHeaders,
    body: JSON.stringify(envelope('stage-scope-golden', scopeViewRes.review!.work_revision, {
      decision: 'once',
      generation: binding!.generation,
      preview_hash: scopeViewRes.review!.preview_hash,
      challenge_id: scopeChallengeId,
    })),
  });
  expect(stagedScopeRes.status).toBe(202);
  const { receipt_url: scopeReceiptUrl } = await stagedScopeRes.json() as { receipt_url: string };
  const scopeProposalId = scopeReceiptUrl.split('/').at(-1)!;
  const scopeProposalRes = await request(`/api/v1/work-scope-proposals/${scopeProposalId}`, { headers: { cookie } });
  expect(scopeProposalRes.status).toBe(200);
  const { data: scopeProposal } = await scopeProposalRes.json() as {
    data: { proposal_id: string; proposal_hash: string; base_revision: number };
  };
  const confirmedScopeRes = await request(`/api/v1/control-proposals/${scopeProposal.proposal_id}/confirm`, {
    method: 'POST', headers: scopeHeaders,
    body: JSON.stringify(envelope('confirm-scope-golden', scopeProposal.base_revision, {
      proposal_hash: scopeProposal.proposal_hash,
      challenge_id: scopeChallengeId,
    })),
  });
  expect(confirmedScopeRes.status).toBe(202);
  const { command_id: scopeConfirmCmd } = await confirmedScopeRes.json() as { command_id: string };
  const scopeCmdRes = await request(`/api/v1/commands/${scopeConfirmCmd}`, { headers: { cookie } });
  expect(scopeCmdRes.status).toBe(200);
  const { data: { control_receipt_id: scopeControlReceiptId } } = await scopeCmdRes.json() as { data: { control_receipt_id: string } };
  const appliedScopeRes = await request(`/api/v1/work-scope-proposals/${scopeProposal.proposal_id}/apply`, {
    method: 'POST', headers: scopeHeaders,
    body: JSON.stringify(envelope('apply-scope-golden', scopeViewRes.review!.work_revision, {
      control_receipt_id: scopeControlReceiptId,
    })),
  });
  expect(appliedScopeRes.status).toBe(202);

  // Delivery publishes through the PAT policy once scope approval lands.
  const pull = await pollUntil(() => [...github.pulls.values()][0], (value) => Boolean(value), 40_000);
  expect(pull, 'a pull request must reach GitHub').toBeDefined();
  expect(pull!.title).toBe('Checkout Guardrails Plan');
  expect(pull!.baseRef).toBe('main');
  const receipt = await pollUntil(
    () => db.prepare(`SELECT r.status, r.remote_number FROM effect_receipts r JOIN effect_intents i USING(intent_id)
      WHERE i.work_id = ?`).get(binding!.work_id) as { status: string; remote_number: number | null } | undefined,
    (row) => row?.status === 'verified',
    20_000,
  );
  expect(receipt).toEqual({ status: 'verified', remote_number: pull!.number });
  expect(github.calls.some((call) => call.auth === `Bearer ${PAT}` || call.auth === `token ${PAT}`)).toBe(true);

  // Live inspections report the desk's own dependencies.
  const inspected = await request('/api/v1/settings/inspections?domain=personal', {
    method: 'POST',
    headers: { origin: server.origin, cookie, 'content-type': 'application/json' },
    body: JSON.stringify(envelope('inspect-golden', null, {})),
  });
  expect(inspected.status).toBe(200);
  const records = ((await inspected.json()) as { data: { records: Array<{ target: string; observed: string }> } }).data.records;
  const byTarget = new Map(records.map((record) => [record.target, record.observed]));
  expect(byTarget.get('hub')).toMatch(/^pinned hub [0-9a-f]{12} reachable/u);
  expect(byTarget.get('delivery')).toContain(`enabled github:${OWNER}/${REPO}@main (pat-single-branch)`);
  expect(byTarget.get('delivery:github')).toContain(`github:${OWNER}/${REPO} reachable (repo 987654)`);
  expect(byTarget.get('model')).toContain('http-llm');
  expect(byTarget.get('sources')).toContain('enabled 1');
  expect(JSON.stringify(records)).not.toContain(PAT);
}, 120_000);

test('Stop on /work/:id aborts the in-flight judgment and settles the work as stopped', async () => {
  const workDir = tempDir('patrick-golden-stop-dir-');
  writeFileSync(join(workDir, 'README.md'), '# Existing note\n');
  let heldRequest: ServerResponse | undefined;
  const model = await startMockModel((res) => { heldRequest = res; return true; });
  const github = await startLoopbackGitHubMock({ owner: OWNER, repo: REPO });
  const desk = await startDesk({ model, githubFetch: github.fetch, workDir });
  const { server, request, cookie, db } = desk;

  writeFileSync(join(workDir, 'spec.md'), '# Long spec\n\nThis judgment never answers.\n');
  const work = await pollUntil(
    () => db.prepare(`SELECT work_id, generation, revision FROM work_generations WHERE control_state = 'running'`).get() as
      { work_id: string; generation: number; revision: number } | undefined,
    (row) => Boolean(row) && heldRequest !== undefined,
    30_000,
  );
  expect(work).toBeDefined();
  expect(heldRequest, 'the judgment request must be in flight').toBeDefined();

  const payload = { type: 'stop', generation: work!.generation };
  const stopped = await request(`/api/v1/work/${work!.work_id}/controls`, {
    method: 'POST',
    headers: { origin: server.origin, cookie, 'content-type': 'application/json' },
    body: JSON.stringify(envelope('stop-golden', work!.revision, payload as unknown as Json)),
  });
  expect(stopped.status).toBe(202);

  const settled = await pollUntil(
    () => db.prepare(`SELECT control_state, process_tree_stopped, effects_reconciled FROM work_generations
      WHERE work_id = ? AND generation = ?`).get(work!.work_id, work!.generation) as
      { control_state: string; process_tree_stopped: number; effects_reconciled: number },
    (row) => row.control_state === 'stopped',
    20_000,
  );
  expect(settled).toEqual({ control_state: 'stopped', process_tree_stopped: 1, effects_reconciled: 1 });
  expect(db.prepare(`SELECT state FROM work_control_receipts WHERE work_id = ? AND command_type = 'stop'`).get(work!.work_id))
    .toEqual({ state: 'stopped' });
}, 90_000);
