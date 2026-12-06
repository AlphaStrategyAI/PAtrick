import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { openDatabase } from '@patrick/storage';
import { recordSpendLog, recordWorkCausality } from '../../apps/service/src/local-engine.js';
import { startLocalServer, type LocalServerHandle } from '../../apps/service/src/server.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cookieHeader(response: Response): string {
  const match = response.headers.get('set-cookie')?.match(/patrick_session=([^;]+)/);
  if (!match?.[1]) throw new Error('SESSION_COOKIE_MISSING');
  return `patrick_session=${match[1]}`;
}

test('startLocalServer defaults to zero-process embedded engine and serves /work/:id/why and /spend', async () => {
  const dataDir = tempDir('patrick-embedded-srv-');
  const server: LocalServerHandle = await startLocalServer({
    port: 0,
    dataDir,
    webDistDir: null,
    feishu: false,
  });
  cleanups.push(() => server.close());

  expect(server.hub).not.toBeNull();
  expect(server.hub!.mode).toBe('embedded');
  expect(server.hub!.baseUrl).toBe('embedded://patrick.db');

  const sessionRes = await fetch(`${server.url}/api/v1/session/local`, {
    method: 'POST',
    headers: { origin: server.origin, 'content-type': 'application/json' },
    body: '{}',
  });
  expect(sessionRes.status).toBe(200);
  const cookie = cookieHeader(sessionRes);
  const confirmRes = await fetch(`${server.url}/api/v1/session/local/confirm`, {
    method: 'POST',
    headers: { origin: server.origin, cookie, 'content-type': 'application/json' },
    body: '{}',
  });
  expect(confirmRes.status).toBe(200);

  const healthRes = await fetch(`${server.url}/api/v1/system/health`, { headers: { cookie } });
  expect(healthRes.status).toBe(200);

  // Exercise embedded Hub client end-to-end over unified patrick.db
  const ack = await server.hub!.client.postEvent({
    id: 'ev-emb-1',
    type: 'consultation.requested',
    subject: 'consult_emb_1',
    summary: 'Question',
    detail: JSON.stringify({ root: 'w_emb_1', work_id: 'w_emb_1', generation: 1 }),
    hops: 0,
  });
  expect(ack.duplicate).toBe(false);
  const job = await server.hub!.consultationClient.claim('emb-worker');
  expect(job).not.toBeNull();
  await server.hub!.consultationClient.result(job!.run, job!.token, {
    outcome: 'done',
    ask: [{ title: 'Need input', options: ['Yes', 'No'] }],
  });
  const snap = await server.hub!.client.state();
  const card = snap.cards.find((c) => c.state === 'open');
  expect(card).toBeDefined();
  await server.hub!.client.answer(card!.id, { text: 'Yes' });
  const resumed = await server.hub!.consultationClient.claim('emb-worker');
  expect(resumed?.context.answers[0]?.text).toBe('Yes');
  await server.hub!.consultationClient.result(resumed!.run, resumed!.token, {
    outcome: 'done',
    summary: 'Resolved via embedded hub',
  });

  // Seed work visibility and record causality + spend logs
  const db = openDatabase(server.databasePath);
  cleanups.push(() => { if (db.open) db.close(); });
  const caller = db.prepare('SELECT account_id, data_domain FROM caller_scopes WHERE revoked_at IS NULL LIMIT 1')
    .get() as { account_id: string; data_domain: string };
  db.prepare(`INSERT OR IGNORE INTO mandate_types
    (type_id, account_id, data_domain, actions_json, resources_json, effects_json, domains_json, risk, level, budget_micros, config_version, schema_version, created_at)
    VALUES ('mtype_emb', ?, ?, '[]', '[]', '[]', ?, 'low', 'L1', 1000, 1, '1.0', '2026-12-06T00:00:00Z')`)
    .run(caller.account_id, caller.data_domain, JSON.stringify([caller.data_domain]));
  db.prepare(`INSERT OR IGNORE INTO mandates
    (mandate_id, type_id, account_id, data_domain, status, actions_json, resources_json, effects_json, domains_json, risk, level, budget_micros, expires_at, revision, scope_hash, config_version, schema_version, created_at, updated_at)
    VALUES ('mandate_emb', 'mtype_emb', ?, ?, 'active', '[]', '[]', '[]', ?, 'low', 'L1', 1000, '2027-12-06T00:00:00Z', 1, ?, 1, '1.0', '2026-12-06T00:00:00Z', '2026-12-06T00:00:00Z')`)
    .run(caller.account_id, caller.data_domain, JSON.stringify([caller.data_domain]), '0'.repeat(64));
  db.prepare(`INSERT INTO work_generations
    (work_id, generation, account_id, data_domain, root_id, mandate_id, phase, next_action, awaiting_answer, evidence_ready, collection_id, control_state, process_tree_stopped, effects_reconciled, attempt_closed, current_attempt_id, revision, schema_version, created_at, updated_at)
    VALUES ('w_emb_1', 1, ?, ?, 'w_emb_1', 'mandate_emb', 'delivery', 'publish_pr', 0, 1, NULL, 'running', 1, 0, 0, NULL, 1, '1.0', '2026-12-06T00:00:00Z', '2026-12-06T00:00:00Z')`)
    .run(caller.account_id, caller.data_domain);
  recordWorkCausality(db, {
    workId: 'w_emb_1',
    generation: 1,
    kind: 'backend.quota',
    actor: 'pi-agent',
    summary: 'Upstream credit depleted -> QUOTA_EXCEEDED',
    detail: { code: 'QUOTA_EXCEEDED' },
  });
  recordSpendLog(db, {
    workId: 'w_emb_1',
    backend: 'pi-agent',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    inputTokens: 900,
    outputTokens: 250,
    costMicros: 320,
    status: 'ok',
  });
  recordSpendLog(db, {
    workId: 'w_emb_1',
    backend: 'pi-agent',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    status: 'quota_exceeded',
    errorCode: 'QUOTA_EXCEEDED',
    errorMessage: 'credit balance is too low',
  });

  const whyRes = await fetch(`${server.url}/api/v1/work/w_emb_1/why`, { headers: { cookie } });
  expect(whyRes.status).toBe(200);
  const whyJson = await whyRes.json() as {
    work_id: string;
    entries: Array<{ kind: string; summary: string }>;
    spend: { totals: { quota_exceeded_calls: number; cost_micros: number } };
  };
  expect(whyJson.work_id).toBe('w_emb_1');
  expect(whyJson.entries.some((e) => e.kind === 'backend.quota')).toBe(true);
  expect(whyJson.spend.totals).toMatchObject({ quota_exceeded_calls: 1, cost_micros: 320 });

  const forbiddenWhy = await fetch(`${server.url}/api/v1/work/w_not_owned/why`, { headers: { cookie } });
  expect(forbiddenWhy.status).toBe(403);

  const spendRes = await fetch(`${server.url}/api/v1/spend?limit=10`, { headers: { cookie } });
  expect(spendRes.status).toBe(200);
  const spendJson = await spendRes.json() as {
    totals: { calls: number; total_tokens: number; quota_exceeded_calls: number };
    recent: Array<{ work_id: string }>;
  };
  expect(spendJson.totals).toMatchObject({ calls: 2, total_tokens: 1150, quota_exceeded_calls: 1 });
  expect(spendJson.recent[0]?.work_id).toBe('w_emb_1');
});
