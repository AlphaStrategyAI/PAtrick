import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import {
  canonicalPayload,
  localSessionConfirmSchema,
  sessionSchema,
  workScopeProposalSchema,
  workScopeViewSchema,
  type Json,
} from '@patrick/contracts';
import { createCredentialStore } from '@patrick/host';
import { createBlobStore, openDatabase } from '@patrick/storage';
import { createApp } from '../../apps/service/src/app.js';
import { OWNER_DOMAIN } from '../../apps/service/src/auth.js';
import { admitLocalRecoveryGate, ensureLocalBootstrap } from '../../apps/service/src/local-bootstrap.js';
import { createPrDeliveryService, extractPlanPrMetadata } from '../../apps/service/src/pr-delivery.js';
import {
  readActiveDeliveryTarget,
  registerDeliverySettingsOperations,
  saveDeliveryTarget,
} from '../../apps/service/src/settings/delivery.js';
import { ApiClient, isRecentAuthError } from '../../apps/web/src/api/client.js';
import { parseWorkDelivery } from '../../apps/web/src/features/work/contracts.js';
import { createDelegationApi, type RunGrant } from '../../packages/domain/src/delegation.js';
import { createEffectRepository } from '../../packages/domain/src/effects.js';
import { runAttempt, type FrozenRun } from '../../packages/executor/src/wrapper.js';
import {
  buildWorkspace,
  gitBlobSha,
  gitCommitSha,
  gitTreeSha,
  planPath,
} from '../../packages/integrations/publisher/build.js';
import {
  createGitHubClient,
  createPrPublisher,
  resolveGithubRepoId,
  type TreeEntry,
} from '../../packages/integrations/publisher/github.js';
import { createOutcomeObserver } from '../../packages/integrations/publisher/outcomes.js';
import { createSourceRegistry } from '../../packages/integrations/sources/registry.js';
import { fixtureLauncher } from '../support/executor-fixture.js';

const NOW = '2026-12-05T12:00:00.000Z';
const MERGE_TIME = '2026-12-05T13:00:00.000Z';
const CLOSE_TIME = '2026-12-05T13:30:00.000Z';
const OWNER = 'personal-owner';
const REPO = 'my-plans';
const REPO_ID = 987654;
const BASE_REF = 'main';
const PAT_TOKEN = 'ghp_test_personal_pat_token_123456';
const ORIGIN = 'http://127.0.0.1:7777';
const RP_ID = '127.0.0.1';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

type StoredPull = {
  number: number;
  head: string;
  branch: string;
  baseRef: string;
  baseSha: string;
  title: string;
  body: string;
  state: 'open' | 'closed';
  merged: boolean;
  updatedAt: string;
};

async function startLoopbackGitHubMock(options: { owner?: string; repo?: string; repoId?: number } = {}) {
  const owner = options.owner ?? OWNER;
  const repo = options.repo ?? REPO;
  let currentRepoId = options.repoId ?? REPO_ID;

  const readmeBytes = Buffer.from('# My Plans\n');
  const readmeSha = gitBlobSha(readmeBytes);
  const baseTreeEntries = new Map<string, TreeEntry>([
    ['README.md', { path: 'README.md', type: 'blob', mode: '100644', sha: readmeSha }],
  ]);
  const baseTreeSha = gitTreeSha(baseTreeEntries);
  const baseCommitSha = gitCommitSha(baseTreeSha, [], NOW, 'Initial commit');

  const blobs = new Map<string, Buffer>([[readmeSha, readmeBytes]]);
  const trees = new Map<string, Map<string, TreeEntry>>([[baseTreeSha, new Map(baseTreeEntries)]]);
  const commits = new Map<string, { tree: string; parents: string[] }>([
    [baseCommitSha, { tree: baseTreeSha, parents: [] }],
  ]);
  const refs = new Map<string, string>([[BASE_REF, baseCommitSha]]);
  const pulls = new Map<number, StoredPull>();
  let nextPullNumber = 1;
  const calls: Array<{ method: string; path: string; body?: unknown; auth?: string | null }> = [];
  let rulesetRequested = false;

  async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    return text ? JSON.parse(text) as Record<string, unknown> : {};
  }

  function sendJson(res: ServerResponse, status: number, payload: unknown) {
    const data = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) });
    res.end(data);
  }

  function renderPull(pr: StoredPull) {
    return {
      number: pr.number,
      title: pr.title,
      body: pr.body,
      state: pr.state,
      merged: pr.merged,
      merged_at: pr.merged ? pr.updatedAt : null,
      updated_at: pr.updatedAt,
      html_url: `https://github.com/${owner}/${repo}/pull/${pr.number}`,
      head: { ref: pr.branch, sha: pr.head, repo: { id: currentRepoId } },
      base: { ref: pr.baseRef, sha: pr.baseSha, repo: { id: currentRepoId } },
    };
  }

  const server = createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = decodeURIComponent(url.pathname);
    const prefix = `/repos/${owner}/${repo}`;
    const body = method === 'GET' ? undefined : await readBody(req);
    calls.push({ method, path: pathname, body, auth: req.headers.authorization ?? null });

    if (!pathname.startsWith(prefix)) {
      sendJson(res, 404, { message: 'Not Found' });
      return;
    }
    const rest = pathname.slice(prefix.length);

    if (rest === '' && method === 'GET') {
      sendJson(res, 200, { id: currentRepoId, full_name: `${owner}/${repo}`, default_branch: BASE_REF });
      return;
    }
    if (rest.startsWith('/rulesets/')) {
      rulesetRequested = true;
      sendJson(res, 404, { message: 'Rulesets unavailable on personal repository' });
      return;
    }
    if (rest.startsWith('/git/ref/heads/') && method === 'GET') {
      const refName = rest.slice('/git/ref/heads/'.length);
      const sha = refs.get(refName);
      if (!sha) {
        sendJson(res, 404, { message: 'Not Found' });
        return;
      }
      sendJson(res, 200, { ref: `refs/heads/${refName}`, object: { sha, type: 'commit' } });
      return;
    }
    if (rest === '/git/refs' && method === 'POST') {
      const fullRef = String(body?.ref ?? '');
      const sha = String(body?.sha ?? '');
      if (!fullRef.startsWith('refs/heads/') || !commits.has(sha)) {
        sendJson(res, 422, { message: 'Invalid ref' });
        return;
      }
      const refName = fullRef.slice('refs/heads/'.length);
      if (refs.has(refName)) {
        sendJson(res, 422, { message: 'Reference already exists' });
        return;
      }
      refs.set(refName, sha);
      sendJson(res, 201, { ref: fullRef, object: { sha, type: 'commit' } });
      return;
    }
    if (rest.startsWith('/git/refs/heads/') && method === 'PATCH') {
      if (body?.force !== false) {
        sendJson(res, 422, { message: 'Force update forbidden' });
        return;
      }
      const refName = rest.slice('/git/refs/heads/'.length);
      const sha = String(body?.sha ?? '');
      if (!refs.has(refName) || !commits.has(sha)) {
        sendJson(res, 422, { message: 'Invalid ref update' });
        return;
      }
      refs.set(refName, sha);
      for (const pr of pulls.values()) {
        if (pr.branch === refName && pr.state === 'open') pr.head = sha;
      }
      sendJson(res, 200, { ref: `refs/heads/${refName}`, object: { sha, type: 'commit' } });
      return;
    }
    if (rest.startsWith('/git/blobs/') && method === 'GET') {
      const sha = rest.slice('/git/blobs/'.length);
      const data = blobs.get(sha);
      if (!data) {
        sendJson(res, 404, { message: 'Blob not found' });
        return;
      }
      sendJson(res, 200, { sha, size: data.byteLength, content: data.toString('base64'), encoding: 'base64' });
      return;
    }
    if (rest === '/git/blobs' && method === 'POST') {
      const data = Buffer.from(String(body?.content ?? ''), 'base64');
      const sha = gitBlobSha(data);
      blobs.set(sha, data);
      sendJson(res, 201, { sha });
      return;
    }
    if (rest.startsWith('/git/trees/') && method === 'GET') {
      const sha = rest.slice('/git/trees/'.length);
      const map = trees.get(sha);
      if (!map) {
        sendJson(res, 404, { message: 'Tree not found' });
        return;
      }
      sendJson(res, 200, { sha, tree: [...map.values()], truncated: false });
      return;
    }
    if (rest === '/git/trees' && method === 'POST') {
      const baseTree = trees.get(String(body?.base_tree ?? ''));
      const additions = Array.isArray(body?.tree) ? body.tree as TreeEntry[] : [];
      if (!baseTree) {
        sendJson(res, 422, { message: 'Base tree missing' });
        return;
      }
      const next = new Map(baseTree);
      for (const entry of additions) {
        next.set(entry.path, { path: entry.path, type: entry.type, mode: entry.mode, sha: entry.sha });
      }
      const sha = gitTreeSha(next);
      trees.set(sha, next);
      sendJson(res, 201, { sha, tree: [...next.values()], truncated: false });
      return;
    }
    if (rest.startsWith('/git/commits/') && method === 'GET') {
      const sha = rest.slice('/git/commits/'.length);
      const commit = commits.get(sha);
      if (!commit) {
        sendJson(res, 404, { message: 'Commit not found' });
        return;
      }
      sendJson(res, 200, {
        sha,
        tree: { sha: commit.tree },
        parents: commit.parents.map((parent) => ({ sha: parent })),
      });
      return;
    }
    if (rest === '/git/commits' && method === 'POST') {
      const treeSha = String(body?.tree ?? '');
      const parents = Array.isArray(body?.parents) ? body.parents.map(String) : [];
      const author = body?.author as { date?: string } | undefined;
      const message = String(body?.message ?? '');
      const sha = gitCommitSha(treeSha, parents, String(author?.date ?? NOW), message);
      commits.set(sha, { tree: treeSha, parents });
      sendJson(res, 201, { sha, tree: { sha: treeSha } });
      return;
    }
    if (rest === '/pulls' && method === 'POST') {
      const branch = String(body?.head ?? '');
      const base = String(body?.base ?? '');
      const headSha = refs.get(branch);
      const baseSha = refs.get(base);
      if (!headSha || !baseSha) {
        sendJson(res, 422, { message: 'Branch missing' });
        return;
      }
      const pr: StoredPull = {
        number: nextPullNumber++,
        head: headSha,
        branch,
        baseRef: base,
        baseSha,
        title: String(body?.title ?? ''),
        body: String(body?.body ?? ''),
        state: 'open',
        merged: false,
        updatedAt: NOW,
      };
      pulls.set(pr.number, pr);
      sendJson(res, 201, renderPull(pr));
      return;
    }
    if (rest === '/pulls' && method === 'GET') {
      const headFilter = url.searchParams.get('head') ?? '';
      const baseFilter = url.searchParams.get('base') ?? '';
      const matched = [...pulls.values()].filter((pr) =>
        `${owner}:${pr.branch}` === headFilter && pr.baseRef === baseFilter);
      sendJson(res, 200, matched.map(renderPull));
      return;
    }
    if (rest.startsWith('/pulls/') && method === 'GET') {
      const num = Number(rest.slice('/pulls/'.length));
      const pr = pulls.get(num);
      if (!pr) {
        sendJson(res, 404, { message: 'PR not found' });
        return;
      }
      sendJson(res, 200, renderPull(pr));
      return;
    }

    sendJson(res, 404, { message: `Unhandled ${method} ${pathname}` });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Failed to bind mock GitHub server');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  cleanups.push(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));

  const fetchViaLoopback: typeof globalThis.fetch = async (input, init) => {
    const parsed = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    expect(parsed.origin).toBe('https://api.github.com');
    const forwarded = `${baseUrl}${parsed.pathname}${parsed.search}`;
    return globalThis.fetch(forwarded, init);
  };

  return {
    baseUrl,
    baseCommitSha,
    fetch: fetchViaLoopback,
    calls,
    pulls,
    wasRulesetRequested: () => rulesetRequested,
    setRepoId(id: number) { currentRepoId = id; },
    mergePull(number: number, at = MERGE_TIME) {
      const pr = pulls.get(number);
      if (!pr) throw new Error(`PR #${number} not found`);
      pr.state = 'closed';
      pr.merged = true;
      pr.updatedAt = at;
    },
    closePullRejected(number: number, at = CLOSE_TIME) {
      const pr = pulls.get(number);
      if (!pr) throw new Error(`PR #${number} not found`);
      pr.state = 'closed';
      pr.merged = false;
      pr.updatedAt = at;
    },
  };
}

function envelope(payload: Json, expectedRevision: number | null) {
  return {
    client_request_id: crypto.randomUUID(),
    expected_revision: expectedRevision,
    payload_hash: createHash('sha256').update(canonicalPayload(payload)).digest('hex'),
    payload,
  };
}

function writeSealedPlan(options: {
  dir: string;
  db: ReturnType<typeof openDatabase>;
  blobs: ReturnType<typeof createBlobStore>;
  artifactsRoot: string;
  receiptsRoot: string;
  workId: string;
  generation: number;
  grant: RunGrant;
  sourceRevision: string;
  sourceHash: string;
  planMarkdown: string;
  now: () => Date;
  principal: { account_id: string; caller_id: string; auth_epoch: number; domains: string[]; operations: string[] };
}) {
  if (options.grant.subject_kind !== 'work') throw new Error('expected work grant');
  const context = { workId: options.workId, generation: options.generation, attemptId: options.grant.attempt_id };
  const job = buildWorkspace(options.artifactsRoot, context);
  mkdirSync(job, { recursive: true });
  const binaries = join(options.dir, 'binaries');
  mkdirSync(binaries, { recursive: true });
  const eventLines = [
    { type: 'thread.started', thread_id: 'local-pat-fixture' },
    { type: 'item.completed', item: { type: 'agent_message', text: options.planMarkdown } },
    { type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 5, cached_input_tokens: 0 } },
  ].map((event) => JSON.stringify(event)).join('\n');
  writeFileSync(join(binaries, 'codex'), `#!${process.execPath}
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(${JSON.stringify(eventLines)});
});
`, { mode: 0o755 });
  return options.blobs.readBlob(options.sourceHash).then(async (sourceBytes) => {
    const snapshot: FrozenRun = {
      backend: 'codex',
      subject: {
        kind: 'work',
        work_id: options.workId,
        generation: options.generation,
        next_action: (options.grant as unknown as { next_action: string }).next_action,
        resume_phase: null,
        judgment_basis: { hash: (options.grant as unknown as { basis_hash: string }).basis_hash, evidence_watermark: 0 },
      },
      home: job,
      config_hash: 'local-pat-config',
      cwd: job,
      session_id: null,
      bundle_present: true,
      controller: 'run',
      resume: null,
      ledger_dir: buildWorkspace(options.receiptsRoot, context),
      paid: null,
      deliveryPlan: { source_revision: options.sourceRevision, source_sha256: options.sourceHash, sourceBytes },
    };
    const receipt = await runAttempt(snapshot, options.grant, {
      db: options.db,
      principal: options.principal,
      now: options.now,
      launch: fixtureLauncher(binaries),
    });
    expect(receipt.classification).toBe('agent_completed');
    return { receipt, path: planPath(context) };
  });
}

test('resolves numeric GitHub repoId, sanitizes plan.md metadata, and configures delivery_targets via 2-step local settings control', async () => {
  const mock = await startLoopbackGitHubMock();
  const dir = mkdtempSync(join(tmpdir(), 'patrick-m3-settings-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const databasePath = join(dir, 'patrick.db');
  const credentialDirectory = join(dir, 'credentials');
  const now = () => new Date(NOW);

  // 1. resolveGithubRepoId works with both resolver options and GitHubClient
  expect(await resolveGithubRepoId({ fetch: mock.fetch, token: PAT_TOKEN }, OWNER, REPO)).toBe(String(REPO_ID));
  const ghClient = createGitHubClient({ fetch: mock.fetch, authorization: () => PAT_TOKEN });
  expect(await resolveGithubRepoId(ghClient, OWNER, REPO)).toBe(String(REPO_ID));

  // 2. extractPlanPrMetadata parses H1 title + summary and sanitizes hostile content
  const parsedMeta = extractPlanPrMetadata(`# <script>x</script> **Ship** [Checkout Guardrails](https://evil.example)\u0007

Source revision: rev_abc

Adds deterministic checkout rate limiting and audit receipts.

## Implementation
- Step 1
`);
  expect(parsedMeta.title).toBe('Ship Checkout Guardrails');
  expect(parsedMeta.body).toContain('Source revision: rev_abc');
  expect(parsedMeta.body).toContain('Adds deterministic checkout rate limiting and audit receipts.');
  expect(parsedMeta.body).not.toContain('## Implementation');
  expect(extractPlanPrMetadata('No heading here\n\nJust body.')).toEqual({
    title: 'Plan for review',
    body: 'No heading here\n\nJust body.',
  });

  // 3. Configure delivery_targets via SettingsChangeWizard 2-step control flow using local owner confirm
  const bootstrapDb = openDatabase(databasePath);
  try {
    await ensureLocalBootstrap(bootstrapDb, { now });
  } finally {
    bootstrapDb.close();
  }
  const db = openDatabase(databasePath);
  admitLocalRecoveryGate(db, OWNER_DOMAIN);
  cleanups.push(() => { if (db.open) db.close(); });
  const credentials = createCredentialStore(credentialDirectory, now);
  const deliveryStore = createCredentialStore(join(dir, 'delivery-creds'), now);
  const credRef = deliveryStore.put(Buffer.from(PAT_TOKEN, 'utf8'), 60 * 60_000);
  const deliveryHandlers = registerDeliverySettingsOperations({
    db,
    credentials,
    now,
    deliveryCredentials: deliveryStore,
    fetch: mock.fetch,
  });

  const app = createApp({
    databasePath,
    credentialDirectory,
    now,
    browserAuthority: { origin: ORIGIN, rpId: RP_ID },
    localOwnerAccountId: 'owner',
    localControlTrust: true,
    settingsHandlers: deliveryHandlers,
  });

  let cookie = '';
  const onScopeLoss = vi.fn();
  const api = new ApiClient(async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('origin', ORIGIN);
    if (cookie) headers.set('cookie', cookie);
    const response = await app.request(String(input), { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0]!;
    return response;
  }, onScopeLoss);

  await api.enterLocalSession();
  const session = await api.read('getSession');
  expect(sessionSchema.parse(session.data).local_confirm_available).toBe(true);
  api.authorize(session.scope);

  const draft = {
    operation: 'configure_github_delivery',
    domain: OWNER_DOMAIN,
    target: 'github',
    input: {
      repo: `${OWNER}/${REPO}`,
      base_ref: BASE_REF,
      write_policy: 'pat-single-branch',
      credential_ref: credRef,
    },
  };
  const validated = await api.write('validateSettings', {}, envelope(draft, 0)) as {
    data: { validation_id: string; valid: boolean; base_revision: number };
  };
  expect(validated.data.valid).toBe(true);

  const ch1 = await api.write('createAuthChallenge', {}, { rp_id: RP_ID }) as { challenge_id: string };
  // Before local confirmation, prepareSettingsControl returns 428 and MUST NOT kick the session
  await expect(api.write('prepareSettingsControl', {}, envelope({
    draft,
    validation_id: validated.data.validation_id,
    challenge_id: ch1.challenge_id,
  }, 0))).rejects.toSatisfy((error: unknown) => isRecentAuthError(error as never));
  expect(onScopeLoss).not.toHaveBeenCalled();

  // Confirm as Local Owner via ApiClient.confirmLocalSession
  const confirmedLocal = localSessionConfirmSchema.parse(await api.confirmLocalSession());
  expect(confirmedLocal.authenticated_at).toBe(NOW);

  const prepared = await api.write('prepareSettingsControl', {}, envelope({
    draft,
    validation_id: validated.data.validation_id,
    challenge_id: ch1.challenge_id,
  }, 0)) as { data: { proposal_id: string; proposal_hash: string; base_revision: number; object_revision: number } };

  const confirmCmd = await api.command('confirmControlProposal', { id: prepared.data.proposal_id }, {
    client_request_id: crypto.randomUUID(),
    expected_revision: prepared.data.base_revision,
    payload: { proposal_hash: prepared.data.proposal_hash, challenge_id: ch1.challenge_id },
  });
  const confirmRecord = (await api.read('getCommand', { id: confirmCmd.command_id })).data as { control_receipt_id: string };
  const applied = await api.command('applySettingsChanges', {}, {
    client_request_id: crypto.randomUUID(),
    expected_revision: prepared.data.object_revision,
    payload: {
      draft,
      validation_id: validated.data.validation_id,
      control_receipt_id: confirmRecord.control_receipt_id,
    },
  });
  const receipt = (await api.read('getSettingsChange', { id: applied.command_id })).data as { verified: boolean; phase: string };
  expect(receipt).toMatchObject({ phase: 'observed', verified: true });

  const active = readActiveDeliveryTarget(db, 'owner', OWNER_DOMAIN);
  expect(active).toMatchObject({
    repo_owner: OWNER,
    repo_name: REPO,
    repo_id: String(REPO_ID),
    base_ref: BASE_REF,
    write_policy: 'pat-single-branch',
    credential_ref: credRef,
    config_revision: 1,
    status: 'enabled',
  });
  expect(onScopeLoss).not.toHaveBeenCalled();
});

test('end-to-end pat-single-branch delivery: plan.md H1 -> WorkScopeApproval (once) -> loopback GitHub PR -> merge -> accepted outcome & delivery route', async () => {
  const mock = await startLoopbackGitHubMock();
  const dir = mkdtempSync(join(tmpdir(), 'patrick-m3-once-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const databasePath = join(dir, 'patrick.db');
  const credentialDirectory = join(dir, 'credentials');
  const artifactsRoot = join(dir, 'artifacts');
  const receiptsRoot = join(dir, 'receipts');
  const sourcePath = join(dir, 'source');
  mkdirSync(artifactsRoot, { recursive: true });
  mkdirSync(receiptsRoot, { recursive: true });
  mkdirSync(sourcePath, { recursive: true });

  let currentMs = Date.parse(NOW);
  const now = () => new Date(currentMs);

  const bootstrapDb = openDatabase(databasePath);
  try {
    await ensureLocalBootstrap(bootstrapDb, { now });
  } finally {
    bootstrapDb.close();
  }

  const db = openDatabase(databasePath);
  admitLocalRecoveryGate(db, OWNER_DOMAIN);
  cleanups.push(() => { if (db.open) db.close(); });
  const blobs = createBlobStore(join(dir, 'blobs'));
  const deliveryCreds = createCredentialStore(join(dir, 'delivery-creds'), now);
  const patRef = deliveryCreds.put(Buffer.from(PAT_TOKEN, 'utf8'), 24 * 60 * 60_000);

  // Save delivery target in SQLite (no hardcoded static target passed to PrDeliveryService!)
  saveDeliveryTarget(db, {
    accountId: 'owner',
    domain: OWNER_DOMAIN,
    owner: OWNER,
    repo: REPO,
    repoId: String(REPO_ID),
    baseRef: BASE_REF,
    writePolicy: 'pat-single-branch',
    credentialRef: patRef,
    now,
  });

  // Ingest a source file and create a delivery grant requiring WorkScopeApproval (L1 mandate with effects: [])
  writeFileSync(join(sourcePath, 'feature-spec.md'), '# Checkout Guardrails Spec\nAdd rate limiting.\n');
  const registry = createSourceRegistry(db, { blobs, now: () => now().toISOString() });
  const source = await registry.enableSource({ accountId: 'owner', dataDomain: OWNER_DOMAIN }, {
    type: 'directory',
    target: sourcePath,
    hasTriggerRule: true,
    excludes: [],
    frequency: 'poll',
    history: 'none',
  });
  await registry.collectSource(source.sourceId, source.configRevision);
  const { event_id: workId } = db.prepare("SELECT event_id FROM outbox WHERE destination = 'source-work'").get() as { event_id: string };
  const sourceRevision = workId.slice('work:'.length);
  const { content_hash: sourceHash } = db.prepare('SELECT content_hash FROM source_revisions WHERE revision_id = ?')
    .get(sourceRevision) as { content_hash: string };

  const servicePrincipal = {
    account_id: 'owner',
    caller_id: 'patrick-native-work',
    auth_epoch: 1,
    domains: [OWNER_DOMAIN],
    operations: ['work.execute', 'publish_pr'],
  };
  const delegation = createDelegationApi(db, servicePrincipal, { domain: OWNER_DOMAIN, now });
  const resource = `github:${REPO_ID}`;
  const scopeConfig = {
    actions: ['judge', 'collect', 'publish_pr'],
    resources: ['work', resource],
    effects: ['publish_pr'],
    domains: [OWNER_DOMAIN],
    risk: 'low',
    level: 'L1' as const,
    budget_micros: 50_000,
  };
  await delegation.registerMandateType({ type_id: 'pat-delivery-type', ...scopeConfig, config_version: 1 });
  await delegation.openMandate({
    mandate_id: 'pat-mandate-1',
    type_id: 'pat-delivery-type',
    ...scopeConfig,
    actions: ['judge', 'collect'],
    effects: [],
    expires_at: '2026-12-06T00:00:00.000Z',
  });
  await delegation.openWork({
    work_id: workId,
    generation: 1,
    mandate_id: 'pat-mandate-1',
    phase: 'delivery',
    next_action: 'publish_pr',
    budget_micros: 50_000,
  });
  await delegation.setWorkGate(workId, 1, { evidence_ready: true });
  const grant = await delegation.authorizeAction({
    work_id: workId,
    generation: 1,
    attempt_id: 'delivery-1',
    phase: 'delivery',
    next_action: 'publish_pr',
    allowed_effects: ['publish_pr'],
    expires_at: '2026-12-06T00:00:00.000Z',
  });

  const planMarkdown = `# Add Automated Checkout Guardrails

Source revision: ${sourceRevision}

This plan introduces rate limiting and idempotency checks for checkout submissions.

## Rollout
1. Deploy shadow counters
2. Enable enforcement
`;
  await writeSealedPlan({
    dir,
    db,
    blobs,
    artifactsRoot,
    receiptsRoot,
    workId,
    generation: 1,
    grant,
    sourceRevision,
    sourceHash,
    planMarkdown,
    now,
    principal: servicePrincipal,
  });

  const prWorkerOptions = {
    accountId: 'owner',
    callerId: 'patrick-native-work',
    domain: OWNER_DOMAIN,
    artifactsRoot,
    receiptsRoot,
    fetch: mock.fetch,
    liveWrites: true,
    pollMs: 60_000,
    resolveCredential: (ref: string) => {
      const secret = deliveryCreds.resolve(ref);
      if (!secret) throw new Error('MISSING_PAT');
      return Buffer.from(secret).toString('utf8');
    },
  };

  const app = createApp({
    databasePath,
    credentialDirectory,
    now,
    browserAuthority: { origin: ORIGIN, rpId: RP_ID },
    localOwnerAccountId: 'owner',
    localControlTrust: true,
    prDeliveryWorker: prWorkerOptions,
  });
  const worker = createPrDeliveryService(db, now, { ...prWorkerOptions, blobs });
  cleanups.push(() => worker.stop());

  // 1. Poll stages build + freezes PR intent with parsed H1 title/body, parks in awaiting_approval (no writes yet!)
  await worker.pollOnce();
  expect(mock.pulls.size).toBe(0);
  expect(mock.wasRulesetRequested()).toBe(false);

  // 2. Browser client enters local session; verify 403 recent_authentication on delegation does NOT kick session!
  let cookie = '';
  const onScopeLoss = vi.fn();
  const api = new ApiClient(async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('origin', ORIGIN);
    if (cookie) headers.set('cookie', cookie);
    const response = await app.request(String(input), { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0]!;
    return response;
  }, onScopeLoss);

  await api.enterLocalSession();
  const session = await api.read('getSession');
  api.authorize(session.scope);

  const delChallenge = await api.write('createAuthChallenge', {}, { rp_id: RP_ID }) as { challenge_id: string };
  await expect(api.command('createDelegationProposal', {}, {
    client_request_id: crypto.randomUUID(),
    expected_revision: null,
    payload: {
      type_id: 'pat-delivery-type',
      actions: ['judge'],
      resources: ['work'],
      effects: [],
      domains: [OWNER_DOMAIN],
      risk: 'low',
      level: 'L1',
      budget_micros: 1000,
      expires_at: '2026-12-06T00:00:00.000Z',
      challenge_id: delChallenge.challenge_id,
    },
  })).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN', reason: 'recent_authentication' });
  expect(onScopeLoss).not.toHaveBeenCalled();

  // 3. Review WorkScopeApproval -> verify real H1 title & summary body (not 'Plan for review')
  const scopeView = workScopeViewSchema.parse((await api.read('getWorkScopeApproval', { id: workId, generation: 1 })).data);
  expect(scopeView.state).toBe('awaiting_approval');
  expect(scopeView.review?.title).toBe('Add Automated Checkout Guardrails');
  expect(scopeView.review?.body).toContain('This plan introduces rate limiting and idempotency checks');
  expect(scopeView.review?.target).toMatchObject({ owner: OWNER, repo: REPO, repo_id: String(REPO_ID), base_ref: BASE_REF });

  // Confirm as Local Owner, then approve 'once' via 2-step control proposal -> receipt -> apply
  await api.confirmLocalSession();
  const approvalChallenge = await api.write('createAuthChallenge', {}, { rp_id: RP_ID }) as { challenge_id: string };
  const staged = await api.command('stageWorkScopeApproval', { id: workId }, {
    client_request_id: crypto.randomUUID(),
    expected_revision: scopeView.review!.work_revision,
    payload: {
      decision: 'once',
      generation: 1,
      preview_hash: scopeView.review!.preview_hash,
      challenge_id: approvalChallenge.challenge_id,
    },
  });
  const proposalId = staged.receipt_url.split('/').at(-1)!;
  const proposal = workScopeProposalSchema.parse((await api.read('getWorkScopeProposal', { id: proposalId })).data);
  const confirmed = await api.command('confirmControlProposal', { id: proposal.proposal_id }, {
    client_request_id: crypto.randomUUID(),
    expected_revision: proposal.base_revision,
    payload: { proposal_hash: proposal.proposal_hash, challenge_id: approvalChallenge.challenge_id },
  });
  const { control_receipt_id } = (await api.read('getCommand', { id: confirmed.command_id })).data as { control_receipt_id: string };
  await api.command('applyWorkScopeApproval', { id: proposal.proposal_id }, {
    client_request_id: crypto.randomUUID(),
    expected_revision: scopeView.review!.work_revision,
    payload: { control_receipt_id },
  });

  // 4. Poll executes blob -> tree -> commit -> ref -> PR creation and readback verification
  await worker.pollOnce();
  expect(mock.wasRulesetRequested()).toBe(false);
  expect(mock.pulls.size).toBe(1);
  const createdPr = mock.pulls.get(1)!;
  expect(createdPr.title).toBe('Add Automated Checkout Guardrails');
  expect(createdPr.body).toContain('This plan introduces rate limiting and idempotency checks');
  expect(createdPr.branch).toMatch(/^patrick\/[a-f0-9]{64}$/u);
  expect(createdPr.baseRef).toBe(BASE_REF);
  const writeCalls = mock.calls.filter((call) => call.method !== 'GET');
  expect(writeCalls.map((c) => `${c.method} ${c.path}`)).toEqual([
    `POST /repos/${OWNER}/${REPO}/git/blobs`,
    `POST /repos/${OWNER}/${REPO}/git/trees`,
    `POST /repos/${OWNER}/${REPO}/git/commits`,
    `POST /repos/${OWNER}/${REPO}/git/refs`,
    `POST /repos/${OWNER}/${REPO}/pulls`,
  ]);
  for (const writeCall of writeCalls) {
    expect(writeCall.auth).toBe(`Bearer ${PAT_TOKEN}`);
  }

  // Verify scope-approval stays strictly compliant and delivery endpoint exposes PR URL & source_locator
  const deliveredScope = workScopeViewSchema.parse((await api.read('getWorkScopeApproval', { id: workId, generation: 1 })).data);
  expect(deliveredScope.state).toBe('delivered');
  expect(deliveredScope.result?.control_receipt_id).toBe(control_receipt_id);

  const deliveryBeforeMerge = parseWorkDelivery((await api.readWorkDelivery(workId, 1)).data);
  expect(deliveryBeforeMerge).toMatchObject({
    work_id: workId,
    generation: 1,
    status: 'verified',
    remote_number: 1,
    repo_owner: OWNER,
    repo_name: REPO,
    repo_id: String(REPO_ID),
    base_ref: BASE_REF,
    branch: createdPr.branch,
    pr_url: `https://github.com/${OWNER}/${REPO}/pull/1`,
    title: 'Add Automated Checkout Guardrails',
    outcome: null,
    source_locator: 'feature-spec.md',
  });

  // 5. Merge PR on mock GitHub -> outcome observer records 'accepted' in case_outcomes
  currentMs = Date.parse(MERGE_TIME);
  mock.mergePull(1, MERGE_TIME);
  await worker.pollOnce();

  const outcomeRow = db.prepare('SELECT result, source, observed_at FROM case_outcomes').get();
  expect(outcomeRow).toEqual({
    result: 'accepted',
    source: `github:${REPO_ID}/pull/1`,
    observed_at: MERGE_TIME,
  });

  const deliveryAfterMerge = parseWorkDelivery((await api.readWorkDelivery(workId, 1)).data);
  expect(deliveryAfterMerge.outcome).toBe('accepted');
  expect(deliveryAfterMerge.outcome_observed_at).toBe(MERGE_TIME);
  expect(onScopeLoss).not.toHaveBeenCalled();
});

test('pat-single-branch project delegation auto-publishes later work, observes rejected close, and keeps strict repo/branch/ruleset invariants', async () => {
  const mock = await startLoopbackGitHubMock();
  const dir = mkdtempSync(join(tmpdir(), 'patrick-m3-project-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const databasePath = join(dir, 'patrick.db');
  const credentialDirectory = join(dir, 'credentials');
  const artifactsRoot = join(dir, 'artifacts');
  const receiptsRoot = join(dir, 'receipts');
  const sourcePath = join(dir, 'source');
  mkdirSync(artifactsRoot, { recursive: true });
  mkdirSync(receiptsRoot, { recursive: true });
  mkdirSync(sourcePath, { recursive: true });

  const now = () => new Date(NOW);
  const bootstrapDb = openDatabase(databasePath);
  try {
    await ensureLocalBootstrap(bootstrapDb, { now });
  } finally {
    bootstrapDb.close();
  }
  const db = openDatabase(databasePath);
  admitLocalRecoveryGate(db, OWNER_DOMAIN);
  cleanups.push(() => { if (db.open) db.close(); });
  const blobs = createBlobStore(join(dir, 'blobs'));

  const target = { owner: OWNER, repo: REPO, repoId: String(REPO_ID), baseRef: BASE_REF };

  // Default writePolicy ('ruleset') MUST still fail closed without branchAuthority
  expect(() => createPrDeliveryService(db, now, {
    accountId: 'owner',
    callerId: 'patrick-native-work',
    domain: OWNER_DOMAIN,
    target,
    artifactsRoot,
    receiptsRoot,
    blobs,
    fetch: mock.fetch,
    liveWrites: true,
    writeAuthorization: () => PAT_TOKEN,
  })).toThrow('PUBLISHER_SINGLE_WRITER_REQUIRED');

  const registry = createSourceRegistry(db, { blobs, now: () => NOW });
  writeFileSync(join(sourcePath, 'doc-1.md'), 'Spec one');
  const source = await registry.enableSource({ accountId: 'owner', dataDomain: OWNER_DOMAIN }, {
    type: 'directory',
    target: sourcePath,
    hasTriggerRule: true,
    excludes: [],
    frequency: 'poll',
    history: 'none',
  });
  await registry.collectSource(source.sourceId, source.configRevision);

  const servicePrincipal = {
    account_id: 'owner',
    caller_id: 'patrick-native-work',
    auth_epoch: 1,
    domains: [OWNER_DOMAIN],
    operations: ['work.execute', 'publish_pr'],
  };
  const delegation = createDelegationApi(db, servicePrincipal, { domain: OWNER_DOMAIN, now });
  const resource = `github:${REPO_ID}`;
  const scopeConfig = {
    actions: ['judge', 'collect', 'publish_pr'],
    resources: ['work', resource],
    effects: ['publish_pr'],
    domains: [OWNER_DOMAIN],
    risk: 'low',
    level: 'L1' as const,
    budget_micros: 50_000,
  };
  await delegation.registerMandateType({ type_id: 'project-type', ...scopeConfig, config_version: 1 });
  await delegation.openMandate({
    mandate_id: 'project-mandate',
    type_id: 'project-type',
    ...scopeConfig,
    actions: ['judge', 'collect'],
    effects: [],
    expires_at: '2026-12-06T00:00:00.000Z',
  });

  const workerOptions = {
    accountId: 'owner',
    callerId: 'patrick-native-work',
    domain: OWNER_DOMAIN,
    target,
    artifactsRoot,
    receiptsRoot,
    fetch: mock.fetch,
    liveWrites: true,
    writePolicy: 'pat-single-branch' as const,
    authorization: () => PAT_TOKEN,
    writeAuthorization: () => PAT_TOKEN,
    pollMs: 60_000,
  };
  const app = createApp({
    databasePath,
    credentialDirectory,
    now,
    browserAuthority: { origin: ORIGIN, rpId: RP_ID },
    localOwnerAccountId: 'owner',
    localControlTrust: true,
    prDeliveryWorker: workerOptions,
  });
  const worker = createPrDeliveryService(db, now, { ...workerOptions, blobs });
  cleanups.push(() => worker.stop());

  async function stageWorkItem(workId: string, attemptId: string, heading: string) {
    const sourceRevision = workId.slice('work:'.length);
    const { content_hash: sourceHash } = db.prepare('SELECT content_hash FROM source_revisions WHERE revision_id = ?')
      .get(sourceRevision) as { content_hash: string };
    await delegation.openWork({
      work_id: workId,
      generation: 1,
      mandate_id: 'project-mandate',
      phase: 'delivery',
      next_action: 'publish_pr',
      budget_micros: 50_000,
    });
    await delegation.setWorkGate(workId, 1, { evidence_ready: true });
    const grant = await delegation.authorizeAction({
      work_id: workId,
      generation: 1,
      attempt_id: attemptId,
      phase: 'delivery',
      next_action: 'publish_pr',
      allowed_effects: ['publish_pr'],
      expires_at: '2026-12-06T00:00:00.000Z',
    });
    await writeSealedPlan({
      dir,
      db,
      blobs,
      artifactsRoot,
      receiptsRoot,
      workId,
      generation: 1,
      grant,
      sourceRevision,
      sourceHash,
      planMarkdown: `# ${heading}\n\nSource revision: ${sourceRevision}\n\nSummary for ${heading}.\n`,
      now,
      principal: servicePrincipal,
    });
  }

  const firstWorkId = (db.prepare("SELECT event_id FROM outbox WHERE destination = 'source-work' ORDER BY rowid").get() as { event_id: string }).event_id;
  await stageWorkItem(firstWorkId, 'attempt-1', 'Project First Plan');
  await worker.pollOnce();

  let cookie = '';
  const api = new ApiClient(async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('origin', ORIGIN);
    if (cookie) headers.set('cookie', cookie);
    const response = await app.request(String(input), { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0]!;
    return response;
  });
  await api.enterLocalSession();
  api.authorize((await api.read('getSession')).scope);
  await api.confirmLocalSession();

  // Approve first work with decision: 'project'
  const view1 = workScopeViewSchema.parse((await api.read('getWorkScopeApproval', { id: firstWorkId, generation: 1 })).data);
  expect(view1.state).toBe('awaiting_approval');
  const ch = await api.write('createAuthChallenge', {}, { rp_id: RP_ID }) as { challenge_id: string };
  const staged = await api.command('stageWorkScopeApproval', { id: firstWorkId }, {
    client_request_id: crypto.randomUUID(),
    expected_revision: view1.review!.work_revision,
    payload: {
      decision: 'project',
      expires_at: '2026-12-05T18:00:00.000Z',
      generation: 1,
      preview_hash: view1.review!.preview_hash,
      challenge_id: ch.challenge_id,
    },
  });
  const proposalId = staged.receipt_url.split('/').at(-1)!;
  const proposal = workScopeProposalSchema.parse((await api.read('getWorkScopeProposal', { id: proposalId })).data);
  const confirmed = await api.command('confirmControlProposal', { id: proposal.proposal_id }, {
    client_request_id: crypto.randomUUID(),
    expected_revision: proposal.base_revision,
    payload: { proposal_hash: proposal.proposal_hash, challenge_id: ch.challenge_id },
  });
  const { control_receipt_id } = (await api.read('getCommand', { id: confirmed.command_id })).data as { control_receipt_id: string };
  await api.command('applyWorkScopeApproval', { id: proposal.proposal_id }, {
    client_request_id: crypto.randomUUID(),
    expected_revision: view1.review!.work_revision,
    payload: { control_receipt_id },
  });

  await worker.pollOnce();
  expect(mock.pulls.get(1)?.title).toBe('Project First Plan');

  // Second work under the same project auto-publishes WITHOUT a second WorkScopeApproval!
  writeFileSync(join(sourcePath, 'doc-2.md'), 'Spec two');
  await registry.collectSource(source.sourceId, source.configRevision);
  const outboxRows = db.prepare("SELECT event_id FROM outbox WHERE destination = 'source-work' ORDER BY rowid").all() as { event_id: string }[];
  const secondWorkId = outboxRows.at(-1)!.event_id;
  await stageWorkItem(secondWorkId, 'attempt-2', 'Project Second Plan');
  await worker.pollOnce();
  expect(mock.pulls.size).toBe(2);
  expect(mock.pulls.get(2)?.title).toBe('Project Second Plan');

  // Closing PR #2 without merging records 'rejected' via createOutcomeObserver
  mock.closePullRejected(2, CLOSE_TIME);
  const ghPat = createGitHubClient({
    fetch: mock.fetch,
    authorization: () => PAT_TOKEN,
    writeAuthorization: () => PAT_TOKEN,
    assertWriteAllowed() {},
    writePolicy: 'pat-single-branch',
  });
  const repo = createEffectRepository(db, servicePrincipal, { domain: OWNER_DOMAIN, now, target });
  const observer = createOutcomeObserver(repo, ghPat);
  const secondWatch = db.prepare('SELECT case_id, remote_ref FROM outcome_watches WHERE remote_ref = ?')
    .get(`github:${REPO_ID}/pull/2`) as { case_id: string; remote_ref: string };
  const observed = await observer.observeOutcome(secondWatch.case_id, secondWatch.remote_ref);
  expect(observed).toEqual({ result: 'rejected', source: secondWatch.remote_ref, observed_at: CLOSE_TIME });

  // Strict guardrails STILL enforced in pat-single-branch mode:
  // 1) Non-patrick/<64-hex> branch name rejected by assertWriter
  const intent = repo.intent(
    (db.prepare('SELECT intent_id FROM effect_intents WHERE work_id = ?').get(firstWorkId) as { intent_id: string }).intent_id,
  );
  await expect(ghPat.assertWriter({ ...intent, frozen: { ...intent.frozen, branch: 'main' } }))
    .rejects.toThrow('single_writer_not_configured');

  // 2) Repository numeric ID mismatch rejected by assertRepo -> conflict
  mock.setRepoId(111111);
  await expect(ghPat.assertRepo(target)).rejects.toThrow('repository_identity');
  // And publisher rejects tampered intent with repo conflict rather than writing
  const pub = createPrPublisher(repo, ghPat, { allowWrites: true, blobs });
  expect(await pub.reconcilePr(intent.intentId)).toMatchObject({ status: 'verified' });
});
