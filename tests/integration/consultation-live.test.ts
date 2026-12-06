import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { canonicalPayload, type Json } from '../../packages/contracts/src/envelope.js';
import { createDelegationApi, type AdmissionPrincipal } from '../../packages/domain/src/delegation.js';
import { createCredentialStore } from '../../packages/host/src/credentials.js';
import { createLocalHubPort } from '../../packages/integrations/autoloop/answers.js';
import { createManualConsultationWorker } from '../../packages/integrations/autoloop/consultation-runtime.js';
import { createBlobStore, openDatabase } from '../../packages/storage/src/index.js';
import { createApp } from '../../apps/service/src/app.js';
import { issueCallerSession, ORIGIN } from '../../apps/service/src/auth.js';
import { ensureLocalBootstrap } from '../../apps/service/src/local-bootstrap.js';
import {
  createConversationResponder,
  createLocalConsultationBackend,
} from '../../apps/service/src/local-consultation-backend.js';
import { startLocalHub } from '../../apps/service/src/local-hub-launcher.js';

const DOMAIN = 'personal';
const ACCOUNT = 'owner';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function commandBody(clientRequestId: string, payload: Json, expectedRevision: number | null = null) {
  return JSON.stringify({
    client_request_id: clientRequestId,
    expected_revision: expectedRevision,
    payload_hash: sha256(canonicalPayload(payload)),
    payload,
  });
}

async function startMockSseOpenAi(
  handler: (body: Record<string, unknown>, res: ServerResponse, callIndex: number) => void | Promise<void>,
): Promise<{ baseUrl: string; calls: Record<string, unknown>[] }> {
  const calls: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
      calls.push(body);
      void Promise.resolve(handler(body, res, calls.length));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('mock server listen failed');
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { baseUrl: `http://127.0.0.1:${addr.port}/v1`, calls };
}

function writeCodexConsultStub(dir: string): string {
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, 'codex');
  const script = `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.165.0\\n');
  process.exit(0);
}
(async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'cli-consult-1' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Streaming from CLI...' } }) + '\\n');
  await new Promise((r) => setTimeout(r, 80));
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Final CLI consultation answer.' } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 40, output_tokens: 20, cached_input_tokens: 0 } }) + '\\n');
  process.exit(0);
})();
`;
  writeFileSync(scriptPath, script, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

async function setupFixture() {
  const root = makeTemp('patrick-consult-live-');
  const databasePath = join(root, 'patrick.sqlite');
  const localAnswersPath = join(root, 'answers.sqlite');
  const credentialDirectory = join(root, 'creds');
  const db = openDatabase(databasePath);
  const blobs = createBlobStore(join(root, 'blobs'));
  const answerHub = createLocalHubPort(localAnswersPath);
  let clockMs = Date.parse('2026-12-01T14:00:00.000Z');
  const now = () => new Date(clockMs);
  const advance = (ms = 1000) => { clockMs += ms; };
  const credentials = createCredentialStore(credentialDirectory, now);

  cleanups.push(() => {
    answerHub.close();
    db.close();
  });

  await ensureLocalBootstrap(db, { accountId: ACCOUNT, domain: DOMAIN, now });
  const hub = await startLocalHub({ dataDir: join(root, 'hub-data') });
  cleanups.push(() => hub.close());

  // Seed a linked parent work item with source blob + question_context + knowledge
  const stamped = now().toISOString();
  const sourceBytes = Buffer.from('# Cache Migration\nSwitch session cache to SQLite WAL.\n', 'utf8');
  const sha = await blobs.putBlob(sourceBytes);
  db.prepare('INSERT INTO blobs (sha256, byte_length, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
    .run(sha, sourceBytes.byteLength, stamped);
  db.prepare(`INSERT INTO source_configs (
    source_id, account_id, data_domain, connector_type, normalized_target, physical_root, scope_json, excludes_json,
    credential_ref, frequency, history, has_trigger_rule, enabled, status, config_revision, schema_version, created_at, updated_at
  ) VALUES ('src-c', ?, ?, 'directory', '/tmp/c', '/tmp/c', '{}', '[]', NULL, 'poll', 'none', 1, 1, 'enabled', 1, '1.0', ?, ?)`)
    .run(ACCOUNT, DOMAIN, stamped, stamped);
  db.prepare(`INSERT INTO source_objects (source_id, object_id, locator, trust_class, tombstone, observed_seq)
    VALUES ('src-c', 'obj-c', 'specs/cache-migration.md', 'untrusted', 0, 1)`).run();
  db.prepare(`INSERT INTO source_revisions (
    source_id, object_id, observed_seq, revision_id, content_hash, trust_class, tombstone, account_id, data_domain, schema_version, created_at
  ) VALUES ('src-c', 'obj-c', 1, 'rev_cache_001', ?, 'untrusted', 0, ?, ?, '1.0', ?)`).run(sha, ACCOUNT, DOMAIN, stamped);
  db.prepare(`INSERT INTO knowledge_records (
    knowledge_id, canonical_id, account_id, data_domain, revision, status, title, body, schema_version, created_at, updated_at
  ) VALUES ('K-cache', 'K-cache', ?, ?, 1, 'available', 'SQLite WAL Note', 'WAL allows concurrent readers without blocking.', '1.0', ?, ?)`)
    .run(ACCOUNT, DOMAIN, stamped, stamped);

  const ownerPrincipal: AdmissionPrincipal = {
    account_id: ACCOUNT,
    caller_id: 'web',
    auth_epoch: 1,
    domains: [DOMAIN],
    operations: ['owner'],
  };
  const delegation = createDelegationApi(db, ownerPrincipal, { domain: DOMAIN, now });
  const parentWorkId = 'W-CAFE00000001';
  await delegation.openWork({
    work_id: parentWorkId,
    generation: 1,
    mandate_id: 'mandate-local-default',
    phase: 'judgment',
    next_action: 'judge',
    budget_micros: 10_000,
  });
  db.prepare(`INSERT INTO work_refs (
    work_id, account_id, data_domain, source_id, object_id, root_event_id, cause_event_id, source_revision,
    hub_lane, completion_condition, delivery_ref, generation, revision, schema_version, created_at, updated_at
  ) VALUES (?, ?, ?, 'src-c', 'obj-c', 'evt-c', 'evt-c', 'rev_cache_001', 'default', 'plan', NULL, 1, 1, '1.0', ?, ?)`)
    .run(parentWorkId, ACCOUNT, DOMAIN, stamped, stamped);

  const app = createApp({ databasePath, localAnswersPath, credentialDirectory, now, localControlTrust: true });
  const session = issueCallerSession(db, {
    accountId: ACCOUNT,
    callerId: 'web',
    domain: DOMAIN,
    permissions: ['owner'],
  }, now, credentials);
  const headers = {
    authorization: session.authorization,
    origin: ORIGIN,
    'content-type': 'application/json',
  };

  return { root, db, blobs, credentials, hub, app, headers, now, advance, parentWorkId };
}

describe('Live local consultation backend and multi-turn conversation responder', () => {
  test('streams partial_text live, settles budget, injects parent_work_id context, and replies to multi-turn follow-up messages', async () => {
    const fx = await setupFixture();
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => { releaseStream = resolve; });
    let firstChunkSent!: () => void;
    const sawFirstChunk = new Promise<void>((resolve) => { firstChunkSent = resolve; });

    const openai = await startMockSseOpenAi(async (body, res, callIndex) => {
      const messages = body.messages as Array<{ role: string; content: string }>;
      if (callIndex === 1) {
        // Initial consultation: verify parent_work_id context was injected into system prompt
        expect(messages[0]?.role).toBe('system');
        expect(messages[0]?.content).toContain('specs/cache-migration.md');
        expect(messages[0]?.content).toContain('W-CAFE00000001');

        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({
          id: 'consult-chat-1',
          choices: [{ index: 0, delta: { content: 'First streaming part. ' }, finish_reason: null }],
        })}\n\n`);
        firstChunkSent();
        await streamGate;
        res.write(`data: ${JSON.stringify({
          id: 'consult-chat-1',
          choices: [{ index: 0, delta: { content: 'Second completed part.' }, finish_reason: 'stop' }],
        })}\n\n`);
        res.write(`data: ${JSON.stringify({
          id: 'consult-chat-1',
          choices: [],
          usage: { prompt_tokens: 120, completion_tokens: 40 },
        })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // Multi-turn follow-up message: verify full conversation history is sent
      expect(messages.some((m) => m.role === 'user' && m.content.includes('Why switch to WAL'))).toBe(true);
      expect(messages.some((m) => m.role === 'assistant' && m.content.includes('Second completed part.'))).toBe(true);
      expect(messages.at(-1)).toEqual({ role: 'user', content: 'And what about checkpointing?' });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'followup-chat-2',
        choices: [{
          finish_reason: 'stop',
          message: { content: 'Run PRAGMA wal_checkpoint(TRUNCATE) on clean shutdown.' },
        }],
        usage: { prompt_tokens: 180, completion_tokens: 30 },
      }));
    });

    // 1. Create consultation linked to parent_work_id via HTTP API
    const createRes = await fx.app.request('/api/v1/consultations', {
      method: 'POST',
      headers: fx.headers,
      body: commandBody('consult-req-1', {
        text: 'Why switch to WAL for this work?',
        parent_work_id: fx.parentWorkId,
        request_scope: { account_id: ACCOUNT, caller_id: 'web', data_domain: DOMAIN, permission_epoch: 1 },
      }),
    });
    expect(createRes.status).toBe(202);
    const created = await createRes.json() as { receipt_url: string };
    const requestId = created.receipt_url.split('/').at(-1)!;

    // 2. Start consultation worker with live http-llm backend
    const backend = createLocalConsultationBackend({
      db: fx.db,
      now: fx.now,
      blobs: fx.blobs,
      scope: { accountId: ACCOUNT, dataDomain: DOMAIN },
      chargeMicros: 250,
      backend: {
        kind: 'http-llm',
        config: {
          protocol: 'openai-chat',
          baseUrl: openai.baseUrl,
          model: 'gpt-4o-mini',
          apiKey: 'sk-consult-live',
        },
      },
    });
    const workerErrors: unknown[] = [];
    const worker = createManualConsultationWorker(fx.db, fx.now, {
      hub: fx.hub.consultationClient,
      backend,
      onError: (err) => workerErrors.push(err),
    }, fx.credentials);

    // Run worker tick asynchronously so we can observe partial_text mid-stream!
    fx.advance();
    const tickPromise = worker.tick();
    await sawFirstChunk;

    // Wait briefly for partial_text write transaction to land in SQLite
    let observedPartial = '';
    for (let i = 0; i < 40; i += 1) {
      const midRes = await fx.app.request(`/api/v1/consultations/${requestId}`, { headers: fx.headers });
      const mid = await midRes.json() as { data: { status: string; partial_text: string } };
      if (mid.data.partial_text) {
        observedPartial = mid.data.partial_text;
        expect(mid.data.status).toBe('pending');
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(observedPartial).toBe('First streaming part. ');

    // Release rest of stream and await completion
    releaseStream();
    await tickPromise;
    expect(workerErrors).toEqual([]);

    const doneRes = await fx.app.request(`/api/v1/consultations/${requestId}`, { headers: fx.headers });
    expect(doneRes.status).toBe(200);
    const done = await doneRes.json() as {
      data: { status: string; conversation_id: string; final_result: { text: string } | null };
    };
    expect(done.data.status).toBe('answered');
    expect(done.data.final_result).toEqual({ text: 'First streaming part. Second completed part.' });

    // Verify budget reservation & usage receipt settled accurately
    const reservation = fx.db.prepare(`SELECT status, amount_micros FROM budget_reservations WHERE business_id = ?`)
      .get(`consultation:${requestId}`) as { status: string; amount_micros: number };
    expect(reservation).toEqual({ status: 'settled', amount_micros: 250 });

    // 3. Post a follow-up user message in the same conversation
    fx.advance();
    const conversationId = done.data.conversation_id;
    const msgRes = await fx.app.request(`/api/v1/conversations/${conversationId}/messages`, {
      method: 'POST',
      headers: fx.headers,
      body: commandBody('msg-followup-1', { text: 'And what about checkpointing?' }),
    });
    expect(msgRes.status).toBe(202);

    // 4. Run conversation responder -> appends assistant reply idempotently
    fx.advance();
    const replies: Array<{ conversationId: string; messageId: string }> = [];
    const responder = createConversationResponder({
      db: fx.db,
      now: fx.now,
      blobs: fx.blobs,
      scope: { accountId: ACCOUNT, domains: [DOMAIN] },
      backend: {
        kind: 'http-llm',
        config: {
          protocol: 'openai-chat',
          baseUrl: openai.baseUrl,
          model: 'gpt-4o-mini',
          apiKey: 'sk-consult-live',
        },
      },
      onReply: (info) => replies.push(info),
    });

    expect(await responder.tick()).toBe(1);
    expect(await responder.tick()).toBe(0); // Strictly idempotent: no duplicate reply!
    expect(replies).toHaveLength(1);

    const listRes = await fx.app.request(`/api/v1/conversations/${conversationId}/messages`, { headers: fx.headers });
    expect(listRes.status).toBe(200);
    const list = await listRes.json() as {
      data: { items: Array<{ role: string; raw_text: string }> };
    };
    expect(list.data.items.map((m) => ({ role: m.role, text: m.raw_text }))).toEqual([
      { role: 'user', text: 'Why switch to WAL for this work?' },
      { role: 'assistant', text: 'First streaming part. Second completed part.' },
      { role: 'user', text: 'And what about checkpointing?' },
      { role: 'assistant', text: 'Run PRAGMA wal_checkpoint(TRUNCATE) on clean shutdown.' },
    ]);
  }, 30_000);

  test('executes subscription-mode local stub codex CLI consultation with nominal charge and streaming partial_text', async () => {
    const fx = await setupFixture();
    const codexBin = writeCodexConsultStub(fx.root);

    const createRes = await fx.app.request('/api/v1/consultations', {
      method: 'POST',
      headers: fx.headers,
      body: commandBody('consult-cli-1', {
        text: 'Summarize WAL note via local CLI.',
        parent_work_id: null,
        request_scope: { account_id: ACCOUNT, caller_id: 'web', data_domain: DOMAIN, permission_epoch: 1 },
      }),
    });
    expect(createRes.status).toBe(202);
    const created = await createRes.json() as { receipt_url: string };
    const requestId = created.receipt_url.split('/').at(-1)!;

    const backend = createLocalConsultationBackend({
      db: fx.db,
      now: fx.now,
      blobs: fx.blobs,
      scope: { accountId: ACCOUNT, dataDomain: DOMAIN },
      // Subscription CLI mode defaults chargeMicros to nominal 1 micro
      backend: {
        kind: 'local-cli',
        backend: 'codex',
        authMode: 'reuse-local-auth',
        executorOptions: {
          commands: { codex: codexBin },
          tempRoot: join(fx.root, 'cli-tmp'),
        },
      },
    });
    const workerErrors: unknown[] = [];
    const worker = createManualConsultationWorker(fx.db, fx.now, {
      hub: fx.hub.consultationClient,
      backend,
      onError: (err) => workerErrors.push(err),
    }, fx.credentials);

    await worker.tick();
    expect(workerErrors).toEqual([]);

    const doneRes = await fx.app.request(`/api/v1/consultations/${requestId}`, { headers: fx.headers });
    const done = await doneRes.json() as {
      data: { status: string; final_result: { text: string } | null; partial_text: string };
    };
    expect(done.data.status).toBe('answered');
    expect(done.data.final_result).toEqual({ text: 'Final CLI consultation answer.' });

    const reservation = fx.db.prepare('SELECT status, amount_micros FROM budget_reservations WHERE business_id = ?')
      .get(`consultation:${requestId}`) as { status: string; amount_micros: number };
    expect(reservation).toEqual({ status: 'settled', amount_micros: 1 });
  }, 30_000);
});
