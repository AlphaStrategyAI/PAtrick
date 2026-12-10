import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import {
  canonicalPayload,
  sourceCollectResultSchema,
  sourceEntrySchema,
  sourcePreviewSchema,
  type Json,
} from '@patrick/contracts';
import {
  createConnectorCredentialStore,
  GITHUB_ENV_CREDENTIAL_REF,
  isDurableCredentialReference,
} from '@patrick/host';
import { createSourceRegistry, type HttpReadPort } from '@patrick/integrations/sources/registry';
import { createBlobStore, openDatabase } from '@patrick/storage';
import { createApp } from '../../apps/service/src/app.js';
import { createDirectoryWatcher } from '../../apps/service/src/directory-watcher.js';
import { admitLocalRecoveryGate, ensureLocalBootstrap } from '../../apps/service/src/local-bootstrap.js';
import { verifyPinnedAutoloopSource } from '../../apps/service/src/local-hub-launcher.js';
import { startLocalServer } from '../../apps/service/src/server.js';
import { createLocalHttpSourcePolicy } from '../../apps/service/src/settings/sources.js';
import { createSourceCollectionWorker } from '../../apps/service/src/source-collection.js';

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

function cookieHeader(response: Response): string {
  const header = response.headers.get('set-cookie');
  const match = header?.match(/patrick_session=([^;]+)/);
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
    // Fall back to default resolver.
  }
  return undefined;
}

async function pollUntil<T>(fn: () => Promise<T>, predicate: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await fn();
  while (!predicate(last) && Date.now() < deadline) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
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
  const valRes = await request('/api/v1/settings/validations', {
    method: 'POST',
    headers,
    body: JSON.stringify(envelope(`val-${tag}`, expectedRevision, draft)),
  });
  expect(valRes.status).toBe(200);
  const { data: validation } = (await valRes.json()) as {
    data: { validation_id: string; base_revision: number; valid: boolean };
  };
  expect(validation.valid).toBe(true);

  const chRes = await request('/api/v1/auth/challenge', {
    method: 'POST',
    headers,
    body: JSON.stringify({ rp_id: rpId }),
  });
  expect(chRes.status).toBe(200);
  const { challenge_id } = (await chRes.json()) as { challenge_id: string };

  const prepRes = await request('/api/v1/settings/control-proposals', {
    method: 'POST',
    headers,
    body: JSON.stringify(envelope(`prep-${tag}`, validation.base_revision, {
      draft,
      validation_id: validation.validation_id,
      challenge_id,
    })),
  });
  expect(prepRes.status).toBe(200);
  const { data: proposal } = (await prepRes.json()) as {
    data: { proposal_id: string; proposal_hash: string; base_revision: number; object_revision: number };
  };

  const confirmRes = await request(`/api/v1/control-proposals/${proposal.proposal_id}/confirm`, {
    method: 'POST',
    headers,
    body: JSON.stringify(envelope(`confirm-${tag}`, proposal.base_revision, {
      proposal_hash: proposal.proposal_hash,
      challenge_id,
    })),
  });
  expect(confirmRes.status).toBe(202);
  const confirmCmd = (await confirmRes.json()) as { command_id: string };
  const cmdRes = await request(`/api/v1/commands/${confirmCmd.command_id}`, { headers: { cookie } });
  expect(cmdRes.status).toBe(200);
  const { data: controlReceipt } = (await cmdRes.json()) as { data: { control_receipt_id: string } };

  const applyRes = await request('/api/v1/settings/changes', {
    method: 'POST',
    headers,
    body: JSON.stringify(envelope(`apply-${tag}`, proposal.object_revision, {
      draft,
      validation_id: validation.validation_id,
      control_receipt_id: controlReceipt.control_receipt_id,
    })),
  });
  expect(applyRes.status).toBe(202);
  const accepted = (await applyRes.json()) as { receipt_url: string };
  const receiptRes = await request(accepted.receipt_url, { headers: { cookie } });
  expect(receiptRes.status).toBe(200);
  return ((await receiptRes.json()) as {
    data: { verified: boolean; applied_revision: number; effects: Array<{ item: string; outcome: string }> };
  }).data;
}

test('local directory preview -> enable with trigger -> fs.watch spec.md -> dispatchSourceWork -> pinned Hub -> GET /api/v1/work', async () => {
  const dataDir = tempDir('patrick-m1-e2e-data-');
  const workDir = tempDir('patrick-m1-e2e-dir-');
  writeFileSync(join(workDir, 'README.md'), '# Existing directory note\n');

  const server = await startLocalServer({
    port: 0,
    dataDir,
    webDistDir: null,
    hub: { autoloopSource: findCachedAutoloopSource() },
    pollMs: { sources: 60_000 },
  });

  const watcherDb = openDatabase(server.databasePath);
  admitLocalRecoveryGate(watcherDb, 'personal');
  const watcherRegistry = createSourceRegistry(watcherDb, {
    blobs: createBlobStore(join(dataDir, 'blobs')),
  });
  const readinessLink = '.watch-ready';
  let nativeWatcherReady = false;
  const collectedEvents: Array<{ sourceId: string; relativePath?: string }> = [];
  const watcher = createDirectoryWatcher({
    db: watcherDb,
    registry: watcherRegistry,
    debounceMs: 120,
    settleMs: 60,
    resyncMs: 250,
    watchFn: (...args: unknown[]) => {
      const handle: ReturnType<typeof watch> = Reflect.apply(watch, undefined, args);
      handle.on('change', (_event, filename) => {
        if (filename?.toString() === readinessLink) nativeWatcherReady = true;
      });
      return handle;
    },
    onCollected(event) {
      collectedEvents.push({ sourceId: event.sourceId, relativePath: event.relativePath });
    },
  });
  watcher.start();

  try {
    expect(watcher.watchedSourceIds()).toEqual([]);
    const request: Requester = (path, init) => fetch(`${server.url}${path}`, init);

    const entered = await request('/api/v1/session/local', {
      method: 'POST',
      headers: { origin: server.origin, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(entered.status).toBe(200);
    const cookie = cookieHeader(entered);

    const confirmed = await request('/api/v1/session/local/confirm', {
      method: 'POST',
      headers: { origin: server.origin, cookie, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(confirmed.status).toBe(200);

    // Wait for pinned hub observer so GET /api/v1/work serves fresh projections
    const health = await pollUntil(
      async () => (await (await request('/api/v1/system/health', { headers: { cookie } })).json()) as {
        data: { freshness: string; service: string };
      },
      (body) => body.data.freshness === 'fresh' && body.data.service === 'running',
    );
    expect(health.data).toMatchObject({ freshness: 'fresh', service: 'running' });

    const scope = { account_id: 'owner', caller_id: 'web', data_domain: 'personal', permission_epoch: 1 };
    const detectRes = await request('/api/v1/sources/detect', {
      method: 'POST',
      headers: { origin: server.origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(envelope('detect-dir-1', null, {
        type: 'directory',
        target: workDir,
        request_scope: scope,
      })),
    });
    expect(detectRes.status).toBe(200);
    const preview = sourcePreviewSchema.parse(((await detectRes.json()) as { data: unknown }).data);
    expect(preview.type).toBe('directory');
    expect(preview.allowed_urls).toEqual([]);
    expect(preview.samples.some((sample) => sample.locator === 'README.md')).toBe(true);

    // Enable with has_trigger_rule: true
    const enableReceipt = await applySettingsChange(
      request,
      server.origin,
      server.browserAuthority.rpId,
      cookie,
      {
        operation: 'enable_work_directory',
        domain: 'personal',
        target: preview.preview_id,
        input: { frequency: 'poll', has_trigger_rule: true },
      },
      0,
      'enable-dir',
    );
    expect(enableReceipt).toMatchObject({
      verified: true,
      applied_revision: 1,
      effects: [{ item: 'source_enable', outcome: 'applied' }],
    });

    // GET /api/v1/sources exposes real has_trigger_rule: true
    const listRes = await request('/api/v1/sources?domain=personal', { headers: { cookie } });
    expect(listRes.status).toBe(200);
    const listed = ((await listRes.json()) as { data: { items: unknown[] } }).data.items.map((item) => sourceEntrySchema.parse(item));
    expect(listed).toHaveLength(1);
    const source = listed[0]!;
    expect(source.connector_type).toBe('directory');
    expect(source.has_trigger_rule).toBe(true);

    // Discover the newly enabled source, then wait for native event delivery.
    watcher.sync();
    expect(watcher.watchedSourceIds()).toEqual([source.source_id]);
    expect(watcher.isFallbackActive(source.source_id)).toBe(false);

    // macOS can return a watch handle before the event stream is ready. Retrying
    // a symlink gives it fresh events while keeping the probe out of collection.
    const readinessPath = join(workDir, readinessLink);
    await expect.poll(() => {
      if (nativeWatcherReady) return true;
      rmSync(readinessPath, { force: true });
      symlinkSync('README.md', readinessPath);
      return false;
    }, { timeout: 5_000, message: 'native watcher delivers the readiness link event' }).toBe(true);

    const specBody = '# Product Spec\n\nShip real-time directory collection and work dispatch.\n';
    writeFileSync(join(workDir, 'spec.md'), specBody);

    // Watcher ingests spec.md within ~1-2s -> blob + source_revisions + outbox('source-work')
    const revision = await pollUntil(
      async () => watcherDb.prepare(`SELECT r.revision_id, r.content_hash, o.locator
        FROM source_revisions r
        JOIN source_objects o ON o.source_id = r.source_id AND o.object_id = r.object_id
        WHERE r.source_id = ? AND o.locator = 'spec.md' AND r.tombstone = 0`)
        .get(source.source_id) as { revision_id: string; content_hash: string; locator: string } | undefined,
      (row) =>
        Boolean(row)
        && collectedEvents.some(
          (event) => event.sourceId === source.source_id && (event.relativePath === 'spec.md' || event.relativePath === undefined),
        ),
      5_000,
    );
    expect(revision).toBeDefined();
    expect(revision!.locator).toBe('spec.md');
    expect(watcher.isFallbackActive(source.source_id)).toBe(false);
    expect(
      collectedEvents.some(
        (event) => event.sourceId === source.source_id && (event.relativePath === 'spec.md' || event.relativePath === undefined),
      ),
    ).toBe(true);
    const storedBlob = await createBlobStore(join(dataDir, 'blobs')).readBlob(revision!.content_hash);
    expect(Buffer.from(storedBlob).toString('utf8')).toBe(specBody);

    // sourceWorkDispatch creates work_refs + work_generations + judgment_bases and pushes work.requested to real pinned Hub
    const workRef = await pollUntil(
      async () => watcherDb.prepare(`SELECT work_id, generation, source_revision
        FROM work_refs WHERE source_id = ? AND source_revision = ?`)
        .get(source.source_id, revision!.revision_id) as { work_id: string; generation: number; source_revision: string } | undefined,
      (row) => Boolean(row),
      8_000,
    );
    expect(workRef).toBeDefined();
    expect(workRef!.generation).toBe(1);

    const generationRow = watcherDb.prepare('SELECT phase, next_action, control_state FROM work_generations WHERE work_id = ? AND generation = 1')
      .get(workRef!.work_id);
    expect(generationRow).toEqual({ phase: 'judgment', next_action: 'judge', control_state: 'running' });

    const basisRow = watcherDb.prepare('SELECT basis_hash FROM judgment_bases WHERE work_id = ? AND generation = 1')
      .get(workRef!.work_id) as { basis_hash: string } | undefined;
    expect(basisRow?.basis_hash).toMatch(/^[a-f0-9]{64}$/u);

    const ackedOutbox = await pollUntil(
      async () => watcherDb.prepare(`SELECT result FROM outbox
        WHERE destination = 'source-work' AND event_id = ?`).get(`work:${revision!.revision_id}`) as { result: string | null } | undefined,
      (row) => row?.result === 'accepted',
      8_000,
    );
    expect(ackedOutbox).toEqual({ result: 'accepted' });

    // GET /api/v1/work returns the dispatched work item in researching state!
    const workList = await pollUntil(
      async () => {
        const res = await request('/api/v1/work?domain=personal&state=all', { headers: { cookie } });
        expect(res.status).toBe(200);
        return (await res.json()) as { data: { items: Array<{ work_id: string; state: string; generation: number }> } };
      },
      (body) => body.data.items.some((item) => item.work_id === workRef!.work_id),
      8_000,
    );
    expect(workList.data.items.find((item) => item.work_id === workRef!.work_id)).toMatchObject({
      work_id: workRef!.work_id,
      generation: 1,
      state: 'researching',
    });

    // Modifying has_trigger_rule to false and pausing detaches the watcher cleanly
    const modReceipt = await applySettingsChange(
      request,
      server.origin,
      server.browserAuthority.rpId,
      cookie,
      {
        operation: 'change_work_directory',
        domain: 'personal',
        target: source.source_id,
        input: { action: 'modify', frequency: '30m', has_trigger_rule: false },
      },
      1,
      'mod-dir',
    );
    expect(modReceipt).toMatchObject({ verified: true, applied_revision: 2 });

    const updatedSource = sourceEntrySchema.parse(
      ((await (await request(`/api/v1/sources/${source.source_id}?domain=personal`, { headers: { cookie } })).json()) as { data: unknown }).data,
    );
    expect(updatedSource.frequency).toBe('30m');
    expect(updatedSource.has_trigger_rule).toBe(false);

    const pauseReceipt = await applySettingsChange(
      request,
      server.origin,
      server.browserAuthority.rpId,
      cookie,
      {
        operation: 'change_work_directory',
        domain: 'personal',
        target: source.source_id,
        input: { action: 'pause' },
      },
      2,
      'pause-dir',
    );
    expect(pauseReceipt).toMatchObject({ verified: true, applied_revision: 3 });

    watcher.sync();
    expect(watcher.watchedSourceIds()).toEqual([]);
  } finally {
    await watcher.close();
    watcherDb.close();
    await server.close();
  }
}, 30_000);

test('GitHub preview contract (allowed_urls: []), persistent 0600 credentials across expiry/restart, change_github_source, and POST /sources/:id/collect', async () => {
  const dir = tempDir('patrick-m1-github-');
  const databasePath = join(dir, 'patrick.db');
  const credentialDirectory = join(dir, 'credentials');
  const sourceCredDir = join(dir, 'credentials', 'sources');
  let clockMs = Date.parse('2026-12-05T10:00:00.000Z');
  const now = () => new Date(clockMs);
  const origin = 'http://127.0.0.1:7781';
  const rpId = '127.0.0.1';
  const rawToken = 'ghp_liveSecretTokenValueForM1TestOnly123456';

  const bootDb = openDatabase(databasePath);
  try {
    await ensureLocalBootstrap(bootDb, { now });
  } finally {
    bootDb.close();
  }

  const blobContent = '# Guide v1\nInitial GitHub documentation.\n';
  const seenTokens: string[] = [];
  const githubApi = {
    async listTree(input: { repo: string; branch: string; token: string }) {
      seenTokens.push(input.token);
      if (input.token !== rawToken && input.token !== 'env-fallback-token') {
        throw new Error('GITHUB_API_STATUS_401');
      }
      return [
        { path: 'docs', type: 'tree' as const, sha: 'tree-1', size: 0 },
        { path: 'docs/guide.md', type: 'blob' as const, sha: 'blob-guide', size: Buffer.byteLength(blobContent) },
      ];
    },
    async readBlob(input: { repo: string; sha: string; token: string }) {
      seenTokens.push(input.token);
      return new TextEncoder().encode(blobContent);
    },
  };

  const connectorStore = createConnectorCredentialStore(sourceCredDir, {
    now,
    env: { GITHUB_TOKEN: 'env-fallback-token' },
  });

  // Verify env fallback works directly via GITHUB_ENV_CREDENTIAL_REF without writing secret to disk
  expect(Buffer.from(connectorStore.resolve(GITHUB_ENV_CREDENTIAL_REF)!).toString('utf8')).toBe('env-fallback-token');

  const app = createApp({
    databasePath,
    credentialDirectory,
    now,
    browserAuthority: { origin, rpId },
    localOwnerAccountId: 'owner',
    localControlTrust: true,
    githubApi,
    sourceCredentialStore: connectorStore,
  });

  const req: Requester = (path, init) => Promise.resolve(app.request(path, init));
  const entered = await req('/api/v1/session/local', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: '{}',
  });
  const cookie = cookieHeader(entered);
  expect((await req('/api/v1/session/local/confirm', {
    method: 'POST',
    headers: { origin, cookie, 'content-type': 'application/json' },
    body: '{}',
  })).status).toBe(200);

  // Stage temporary 10-minute token
  const stagedRes = await req('/api/v1/sources/credentials', {
    method: 'POST',
    headers: { origin, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ token: rawToken }),
  });
  expect(stagedRes.status).toBe(200);
  const { credential_ref: stagedRef } = (await stagedRes.json()) as { credential_ref: string };
  expect(stagedRef.startsWith('cred_')).toBe(true);

  // Preview GitHub source with synthesized github:// target & empty allowed_urls
  const scope = { account_id: 'owner', caller_id: 'web', data_domain: 'personal', permission_epoch: 1 };
  const detectRes = await req('/api/v1/sources/detect', {
    method: 'POST',
    headers: { origin, cookie, 'content-type': 'application/json' },
    body: JSON.stringify(envelope('detect-gh-1', null, {
      type: 'github',
      target: 'github://acme/handbook@main/docs',
      repo: 'acme/handbook',
      branch: 'main',
      path: 'docs',
      credential_ref: stagedRef,
      request_scope: scope,
    })),
  });
  expect(detectRes.status).toBe(200);
  const preview = sourcePreviewSchema.parse(((await detectRes.json()) as { data: unknown }).data);
  expect(preview.type).toBe('github');
  expect(preview.target).toBe('github://acme/handbook@main/docs');
  expect(preview.allowed_urls).toEqual([]);
  expect(preview.samples).toEqual([{ locator: 'docs/guide.md', byteLength: Buffer.byteLength(blobContent) }]);

  // Enable GitHub source -> seals staged token into persistent 0600 conn_* store
  const enableReceipt = await applySettingsChange(
    req,
    origin,
    rpId,
    cookie,
    {
      operation: 'enable_github_source',
      domain: 'personal',
      target: preview.target,
      input: {
        credential_ref: stagedRef,
        repo: 'acme/handbook',
        branch: 'main',
        path: 'docs',
        frequency: '1h',
        has_trigger_rule: true,
      },
    },
    0,
    'enable-gh',
  );
  expect(enableReceipt).toMatchObject({ verified: true, applied_revision: 1 });

  const inspectDb = openDatabase(databasePath);
  let sourceId: string;
  let sealedRef: string;
  try {
    const row = inspectDb.prepare('SELECT source_id, credential_ref, frequency, has_trigger_rule FROM source_configs')
      .get() as { source_id: string; credential_ref: string; frequency: string; has_trigger_rule: number };
    sourceId = row.source_id;
    sealedRef = row.credential_ref;
    expect(isDurableCredentialReference(sealedRef)).toBe(true);
    expect(sealedRef).not.toBe(stagedRef);
    expect(row.frequency).toBe('1h');
    expect(row.has_trigger_rule).toBe(1);

    // Durable credential file has strict 0600 permissions outside SQLite
    const sealedPath = join(sourceCredDir, sealedRef);
    expect(existsSync(sealedPath)).toBe(true);
    expect(statSync(sealedPath).mode & 0o777).toBe(0o600);

    // Zero plaintext secret anywhere in SQLite tables
    for (const table of ['source_configs', 'source_versions', 'collection_receipts', 'domain_events', 'settings_changes', 'control_receipts']) {
      const dump = JSON.stringify(inspectDb.prepare(`SELECT * FROM ${table}`).all());
      expect(dump).not.toContain(rawToken);
    }
  } finally {
    inspectDb.close();
  }

  // Advance clock by 2 hours (staged 10m token expired) and restart with a fresh store + app
  clockMs += 2 * 60 * 60 * 1000;
  const restartedStore = createConnectorCredentialStore(sourceCredDir, { now, allowEnvFallback: false });
  expect(restartedStore.resolve(stagedRef)).toBeNull();
  expect(Buffer.from(restartedStore.resolve(sealedRef)!).toString('utf8')).toBe(rawToken);

  const restartedApp = createApp({
    databasePath,
    credentialDirectory,
    now,
    browserAuthority: { origin, rpId },
    localOwnerAccountId: 'owner',
    localControlTrust: true,
    githubApi,
    sourceCredentialStore: restartedStore,
  });
  const req2: Requester = (path, init) => Promise.resolve(restartedApp.request(path, init));
  const entered2 = await req2('/api/v1/session/local', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: '{}',
  });
  const cookie2 = cookieHeader(entered2);
  expect((await req2('/api/v1/session/local/confirm', {
    method: 'POST',
    headers: { origin, cookie: cookie2, 'content-type': 'application/json' },
    body: '{}',
  })).status).toBe(200);

  // Immediate collect via POST /api/v1/sources/:id/collect works after restart using persisted conn_* token
  expect((await req2(`/api/v1/sources/${sourceId}/collect`, {
    method: 'POST',
    headers: { origin: 'https://evil.invalid', cookie: cookie2, 'content-type': 'application/json' },
    body: '{}',
  })).status).toBe(403);
  expect((await req2('/api/v1/sources/src_missing/collect', {
    method: 'POST',
    headers: { origin, cookie: cookie2, 'content-type': 'application/json' },
    body: '{}',
  })).status).toBe(404);

  const collectRes = await req2(`/api/v1/sources/${sourceId}/collect`, {
    method: 'POST',
    headers: { origin, cookie: cookie2, 'content-type': 'application/json' },
    body: JSON.stringify({ domain: 'personal' }),
  });
  expect(collectRes.status).toBe(200);
  const collected = sourceCollectResultSchema.parse(((await collectRes.json()) as { data: unknown }).data);
  expect(collected).toMatchObject({
    source_id: sourceId,
    collected: true,
    object_count: 1,
    status: 'enabled',
    reason: null,
  });
  expect(collected.event_id).toBeTruthy();

  // Modify, pause, resume, and disconnect GitHub source via change_github_source
  expect((await applySettingsChange(
    req2,
    origin,
    rpId,
    cookie2,
    {
      operation: 'change_github_source',
      domain: 'personal',
      target: sourceId,
      input: { action: 'modify', frequency: '6h', has_trigger_rule: false },
    },
    1,
    'gh-modify',
  )).verified).toBe(true);

  expect((await applySettingsChange(
    req2,
    origin,
    rpId,
    cookie2,
    { operation: 'change_github_source', domain: 'personal', target: sourceId, input: { action: 'pause' } },
    2,
    'gh-pause',
  )).verified).toBe(true);

  expect((await applySettingsChange(
    req2,
    origin,
    rpId,
    cookie2,
    { operation: 'change_github_source', domain: 'personal', target: sourceId, input: { action: 'resume' } },
    3,
    'gh-resume',
  )).verified).toBe(true);

  expect((await applySettingsChange(
    req2,
    origin,
    rpId,
    cookie2,
    { operation: 'change_github_source', domain: 'personal', target: sourceId, input: { action: 'disconnect' } },
    4,
    'gh-disconnect',
  )).verified).toBe(true);

  // Disconnecting cleans up the unreferenced durable credential file
  expect(restartedStore.resolve(sealedRef)).toBeNull();
  expect(restartedStore.delete(sealedRef)).toBe(false);
  expect(seenTokens).toContain(rawToken);
});

test('local mode approves public RSS/Webpage URLs, rejects SSRF/private/credential URLs, and supports POST /sources/:id/collect', async () => {
  const dir = tempDir('patrick-m1-http-');
  const databasePath = join(dir, 'patrick.db');
  const credentialDirectory = join(dir, 'credentials');
  const now = () => new Date('2026-12-05T11:00:00.000Z');
  const origin = 'http://127.0.0.1:7782';
  const rpId = '127.0.0.1';

  const bootDb = openDatabase(databasePath);
  try {
    await ensureLocalBootstrap(bootDb, { now });
  } finally {
    bootDb.close();
  }

  let rssXml = '<rss><channel><item><guid>item-1</guid><title>Initial post</title></item></channel></rss>';
  const pageHtml = '<html><head><title>Spec</title></head><body><main><p>Public article body.</p></main></body></html>';
  const requestedUrls: string[] = [];

  const port: HttpReadPort = {
    async resolve(host) {
      if (host === 'public.example.test') return [{ address: '93.184.216.34', family: 4 }];
      if (host === 'ssrf-loopback.example.test') return [{ address: '127.0.0.1', family: 4 }];
      if (host === 'ssrf-meta.example.test') return [{ address: '169.254.169.254', family: 4 }];
      return [{ address: '10.0.0.5', family: 4 }];
    },
    async request(url) {
      requestedUrls.push(url.href);
      if (url.pathname.endsWith('.xml')) {
        return { status: 200, location: null, contentType: 'application/rss+xml', bytes: new TextEncoder().encode(rssXml) };
      }
      return { status: 200, location: null, contentType: 'text/html', bytes: new TextEncoder().encode(pageHtml) };
    },
  };

  const policyDb = openDatabase(databasePath);
  try {
    const app = createApp({
      databasePath,
      credentialDirectory,
      now,
      browserAuthority: { origin, rpId },
      localOwnerAccountId: 'owner',
      localControlTrust: true,
      httpSources: createLocalHttpSourcePolicy(policyDb, { port }),
    });
    const req: Requester = (path, init) => Promise.resolve(app.request(path, init));
    const entered = await req('/api/v1/session/local', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: '{}',
    });
    const cookie = cookieHeader(entered);
    expect((await req('/api/v1/session/local/confirm', {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: '{}',
    })).status).toBe(200);

    const scope = { account_id: 'owner', caller_id: 'web', data_domain: 'personal', permission_epoch: 1 };
    const detect = (id: string, type: 'rss' | 'webpage', target: string) =>
      req('/api/v1/sources/detect', {
        method: 'POST',
        headers: { origin, cookie, 'content-type': 'application/json' },
        body: JSON.stringify(envelope(id, null, { type, target, request_scope: scope })),
      });

    // Reject private IPs, loopback hostnames, embedded credentials, credential query params, and DNS-rebinding SSRF hosts
    for (const [idx, badUrl] of [
      'http://127.0.0.1/feed.xml',
      'http://localhost/feed.xml',
      'http://169.254.169.254/latest/meta-data',
      'https://alice:secret@public.example.test/feed.xml',
      'https://public.example.test/feed.xml?api_key=secret123',
      'https://ssrf-loopback.example.test/feed.xml',
      'https://ssrf-meta.example.test/feed.xml',
    ].entries()) {
      const res = await detect(`ssrf-${idx}`, 'rss', badUrl);
      expect(res.status).toBe(422);
    }
    expect(requestedUrls).toEqual([]);
    expect(policyDb.prepare('SELECT COUNT(*) AS n FROM approved_http_targets').get()).toEqual({ n: 0 });

    // Public RSS preview + enable (with has_trigger_rule: true)
    const rssUrl = 'https://public.example.test/feed.xml';
    const rssPreviewRes = await detect('rss-ok', 'rss', rssUrl);
    expect(rssPreviewRes.status).toBe(200);
    const rssPreview = sourcePreviewSchema.parse(((await rssPreviewRes.json()) as { data: unknown }).data);
    expect(rssPreview.allowed_urls).toEqual([rssUrl]);

    const rssEnable = await applySettingsChange(
      req,
      origin,
      rpId,
      cookie,
      {
        operation: 'enable_http_source',
        domain: 'personal',
        target: rssPreview.preview_id,
        input: { frequency: '1h', has_trigger_rule: true },
      },
      0,
      'enable-rss',
    );
    expect(rssEnable).toMatchObject({ verified: true, applied_revision: 1 });

    // Public Webpage preview + enable
    const pageUrl = 'https://public.example.test/article';
    const pagePreviewRes = await detect('web-ok', 'webpage', pageUrl);
    expect(pagePreviewRes.status).toBe(200);
    const pagePreview = sourcePreviewSchema.parse(((await pagePreviewRes.json()) as { data: unknown }).data);
    expect(pagePreview.allowed_urls).toEqual([pageUrl]);

    const pageEnable = await applySettingsChange(
      req,
      origin,
      rpId,
      cookie,
      {
        operation: 'enable_http_source',
        domain: 'personal',
        target: pagePreview.preview_id,
        input: { frequency: '6h', has_trigger_rule: false },
      },
      0,
      'enable-web',
    );
    expect(pageEnable).toMatchObject({ verified: true, applied_revision: 1 });

    expect(policyDb.prepare('SELECT connector_type, normalized_url FROM approved_http_targets ORDER BY connector_type').all())
      .toEqual([
        { connector_type: 'rss', normalized_url: rssUrl },
        { connector_type: 'webpage', normalized_url: pageUrl },
      ]);

    const rssSource = policyDb.prepare("SELECT source_id FROM source_configs WHERE connector_type = 'rss'")
      .get() as { source_id: string };

    // Update feed and call POST /api/v1/sources/:id/collect -> immediate ingestion + outbox('source-work')
    rssXml = '<rss><channel><item><guid>item-1</guid><title>Initial post</title></item><item><guid>item-2</guid><title>Breaking update</title></item></channel></rss>';
    const collectRes = await req(`/api/v1/sources/${rssSource.source_id}/collect`, {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(collectRes.status).toBe(200);
    const collectResult = sourceCollectResultSchema.parse(((await collectRes.json()) as { data: unknown }).data);
    expect(collectResult).toMatchObject({
      source_id: rssSource.source_id,
      collected: true,
      object_count: 1,
      status: 'enabled',
    });
    expect(policyDb.prepare("SELECT COUNT(*) AS n FROM outbox WHERE destination = 'source-work'").get()).toEqual({ n: 1 });
  } finally {
    policyDb.close();
  }
});

test('createSourceCollectionWorker polls all 4 connectors in source_schedule and DirectoryWatcher falls back cleanly when recursive watch fails', async () => {
  const dir = tempDir('patrick-m1-worker-');
  const workDir = join(dir, 'work');
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, 'alpha.md'), '# Alpha\n');

  let clockMs = Date.parse('2026-12-05T12:00:00.000Z');
  const now = () => new Date(clockMs);
  const db = openDatabase(join(dir, 'patrick.db'));
  const blobs = createBlobStore(join(dir, 'blobs'));
  const principal = { accountId: 'owner', dataDomain: 'personal' };
  const rssUrl = 'https://feed.example.test/all.xml';
  const pageUrl = 'https://site.example.test/page';

  const registry = createSourceRegistry(db, {
    blobs,
    now: () => now().toISOString(),
    githubApi: {
      async listTree() {
        return [{ path: 'docs/notes.md', type: 'blob' as const, sha: 'sha-notes', size: 8 }];
      },
      async readBlob() {
        return new TextEncoder().encode('# Notes\n');
      },
    },
    credentials: { resolve: (ref) => ref === 'conn_gh' ? new TextEncoder().encode('tok') : null },
    http: {
      approvedUrls: (_actor, target) => (target === rssUrl || target === pageUrl ? [target] : null),
      port: {
        resolve: async () => [{ address: '93.184.216.34', family: 4 }],
        request: async (url) => ({
          status: 200,
          location: null,
          contentType: url.href === rssUrl ? 'application/rss+xml' : 'text/html',
          bytes: new TextEncoder().encode(
            url.href === rssUrl
              ? '<rss><channel><item><guid>g1</guid><title>RSS</title></item></channel></rss>'
              : '<html><body><p>Hello page</p></body></html>',
          ),
        }),
      },
    },
  });

  const controller = new AbortController();
  const worker = createSourceCollectionWorker({
    db,
    registry,
    now,
    signal: controller.signal,
    pollMs: 100,
  });

  const fallbackWatcher = createDirectoryWatcher({
    db,
    registry,
    debounceMs: 50,
    settleMs: 25,
    resyncMs: 200,
    fallbackScanMs: 100,
    watchFn: (() => {
      const error = new Error('recursive watch unsupported') as NodeJS.ErrnoException;
      error.code = 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM';
      throw error;
    }) as unknown as typeof import('node:fs').watch,
  });

  try {
    const dirSource = await registry.enableSource(principal, { type: 'directory', target: workDir, frequency: 'poll', hasTriggerRule: true });
    const ghSource = await registry.enableSource(principal, {
      type: 'github',
      target: 'github://org/repo@main/docs',
      repo: 'org/repo',
      branch: 'main',
      path: 'docs',
      credentialRef: 'conn_gh',
      frequency: 'poll',
      hasTriggerRule: true,
    });
    const rssSource = await registry.enableSource(principal, { type: 'rss', target: rssUrl, frequency: '1h', hasTriggerRule: false });
    const pageSource = await registry.enableSource(principal, { type: 'webpage', target: pageUrl, frequency: 'poll', hasTriggerRule: false });

    // Poll all 4 due sources one by one via unified worker
    expect(await worker.tick()).toBe(true);
    expect(await worker.tick()).toBe(true);
    expect(await worker.tick()).toBe(true);
    expect(await worker.tick()).toBe(true);
    expect(await worker.tick()).toBe(false);

    const schedules = db.prepare('SELECT source_id, connector_type, next_at, lease_token FROM source_schedule ORDER BY source_id')
      .all() as Array<{ source_id: string; connector_type: string; next_at: string; lease_token: string | null }>;
    expect(schedules).toHaveLength(4);
    for (const row of schedules) expect(row.lease_token).toBeNull();

    const byId = new Map(schedules.map((row) => [row.source_id, row]));
    // Directory 'poll' uses 30s; remote 'poll' (github, webpage) uses 15m; explicit '1h' uses 60m
    expect(byId.get(dirSource.sourceId)?.next_at).toBe(new Date(clockMs + 30_000).toISOString());
    expect(byId.get(ghSource.sourceId)?.next_at).toBe(new Date(clockMs + 15 * 60_000).toISOString());
    expect(byId.get(pageSource.sourceId)?.next_at).toBe(new Date(clockMs + 15 * 60_000).toISOString());
    expect(byId.get(rssSource.sourceId)?.next_at).toBe(new Date(clockMs + 60 * 60_000).toISOString());

    // Advancing 30s makes ONLY the directory source due again
    clockMs += 30_000;
    writeFileSync(join(workDir, 'beta.md'), '# Beta\n');
    expect(await worker.tick()).toBe(true);
    expect(await worker.tick()).toBe(false);
    const locators = (db.prepare('SELECT locator FROM source_objects WHERE source_id = ? ORDER BY locator')
      .all(dirSource.sourceId) as Array<{ locator: string }>).map((row) => row.locator);
    expect(locators).toEqual(['alpha.md', 'beta.md']);

    // Verify fallback polling watcher catches a newly dropped file even when fs.watch throws
    fallbackWatcher.start();
    expect(fallbackWatcher.isFallbackActive(dirSource.sourceId)).toBe(true);
    writeFileSync(join(workDir, 'gamma.md'), '# Gamma\n');

    await vi.waitFor(() => {
      const found = db.prepare("SELECT 1 AS ok FROM source_objects WHERE source_id = ? AND locator = 'gamma.md'")
        .get(dirSource.sourceId);
      expect(found).toEqual({ ok: 1 });
    }, { timeout: 3_000 });
  } finally {
    await fallbackWatcher.close();
    controller.abort();
    await worker.join();
    db.close();
  }
});
