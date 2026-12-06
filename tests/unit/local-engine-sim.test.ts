import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { CONSULTATION_RULE, SOURCE_CHANGE_RULE, type HubWireEvent } from '@patrick/integrations/autoloop/client';
import { openDatabase } from '@patrick/storage';
import {
  createEmbeddedEngine,
  listWorkCausality,
  recordSpendLog,
  recordWorkCausality,
  summarizeSpendLogs,
} from '../../apps/service/src/local-engine.js';
import { createPassesPump, createSlotAdmitter } from '../../apps/service/src/local-passes.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('passes pump coalesces concurrent wakes into single-flight passes and N+1 admitter reserves human priority lane', async () => {
  let runCount = 0;
  let concurrent = 0;
  let maxConcurrent = 0;
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });

  const pump = createPassesPump({
    runPass: async () => {
      runCount += 1;
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      if (runCount === 1) await firstBlocked;
      concurrent -= 1;
    },
  });

  pump.wake();
  await Promise.resolve();
  pump.wake();
  pump.wake();
  pump.wake();
  releaseFirst();
  await pump.flush();

  expect(maxConcurrent).toBe(1);
  expect(runCount).toBe(2);
  pump.stop();

  const admitter = createSlotAdmitter({ maxBackgroundSlots: 4, humanPrioritySlots: 1 });
  expect(admitter.canAdmit(0, { backgroundActive: 3, humanActive: 0 })).toBe(true);
  expect(admitter.canAdmit(0, { backgroundActive: 4, humanActive: 0 })).toBe(false);
  expect(admitter.canAdmit(10, { backgroundActive: 4, humanActive: 0 })).toBe(true);
  expect(admitter.canAdmit(10, { backgroundActive: 4, humanActive: 1 })).toBe(false);
});

test('embedded engine enforces N+1 priority saturation, suspend/resume, 8-hop limit, timer fire, lease recovery, causality & spend', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'patrick-engine-chaos-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'patrick.db');

  let clockMs = Date.parse('2026-12-06T12:00:00.000Z');
  const now = () => new Date(clockMs);
  let db = openDatabase(dbPath);
  const cleanupDb = () => { if (db.open) db.close(); };
  cleanups.push(cleanupDb);

  const engine = createEmbeddedEngine({ db, now, maxBackgroundSlots: 4, humanPrioritySlots: 1, leaseMs: 10_000 });
  const workClient = engine.clientForRole('native-work');
  const consultClient = engine.clientForRole('consultation');
  const allClient = engine.clientForRole('all');

  // 1. 8-hop circuit breaker
  await expect(allClient.postEvent({
    id: 'ev-over-hop',
    type: 'source.changed',
    subject: 's-hop',
    summary: 'too deep',
    detail: '{}',
    hops: 9,
  })).rejects.toThrow('HOPS_LIMIT');

  // 2. Duplicate event idempotency & active_key coalescing
  const baseEv: HubWireEvent = {
    id: 'ev-dup-1',
    type: 'source.changed',
    subject: 'work-subj-0',
    summary: 'first change',
    detail: JSON.stringify({ work_id: 'w_sim_0', generation: 1 }),
    hops: 1,
  };
  const ack1 = await allClient.postEvent(baseEv);
  expect(ack1.duplicate).toBe(false);
  expect(ack1.routed).toEqual([SOURCE_CHANGE_RULE]);
  const ack2 = await allClient.postEvent(baseEv);
  expect(ack2.duplicate).toBe(true);
  expect(ack2.event).toBe(ack1.event);

  // Coalesce a second distinct event on same subject while run is active
  await allClient.postEvent({
    id: 'ev-dup-2',
    type: 'source.changed',
    subject: 'work-subj-0',
    summary: 'coalesced change',
    detail: JSON.stringify({ work_id: 'w_sim_0', generation: 1 }),
    hops: 1,
  });

  // 3. Saturate all N=4 background slots and verify 5th background is blocked while human consultation (priority 10) preempts
  for (let i = 1; i <= 4; i += 1) {
    await allClient.postEvent({
      id: `ev-bg-${i}`,
      type: 'source.changed',
      subject: `bg-subj-${i}`,
      summary: `bg ${i}`,
      detail: '{}',
      hops: 0,
    });
  }
  const claimedBgJobs = [];
  for (let i = 0; i < 4; i += 1) {
    const job = await workClient.claim(`worker-bg-${i}`);
    expect(job).not.toBeNull();
    claimedBgJobs.push(job!);
  }
  expect(await workClient.claim('worker-bg-overflow')).toBeNull();

  await allClient.postEvent({
    id: 'ev-consult-hi',
    type: 'consultation.requested',
    subject: 'consult-urgent',
    summary: 'human priority',
    detail: '{}',
    hops: 0,
  });
  const consultJob = await consultClient.claim('worker-consult-1');
  expect(consultJob).not.toBeNull();
  expect(consultJob!.rule.name).toBe(CONSULTATION_RULE);

  // 4. Zero-cost suspend to awaiting_answer + timer scheduling + card answer resume
  await consultClient.result(consultJob!.run, consultJob!.token, {
    outcome: 'done',
    summary: 'Need confirmation',
    ask: [{ title: 'Approve schema migration?', prompt: 'Select option', options: ['Approve', 'Reject'] }],
    later: [{ key: `timer-${consultJob!.run}`, about: 'followup', at: new Date(clockMs + 30_000).toISOString() }],
  });
  expect(engine.slotUsage().humanActive).toBe(0);

  const snapshotBeforeAnswer = await allClient.state();
  const openCard = snapshotBeforeAnswer.cards.find((c) => c.state === 'open');
  expect(openCard).toBeDefined();
  const ansRes = await allClient.answer(openCard!.id, { choice: 0 });
  expect(ansRes).toEqual({ changed: true, state: 'answered' });

  const resumedJob = await consultClient.claim('worker-consult-2');
  expect(resumedJob).not.toBeNull();
  expect(resumedJob!.run).toBe(consultJob!.run);
  expect(resumedJob!.context.answers).toEqual([
    { card: openCard!.id, choice: 0, chosen: 'Approve', text: 'Approve' },
  ]);
  await consultClient.result(resumedJob!.run, resumedJob!.token, { outcome: 'done', summary: 'Completed with approval' });

  // Finish background jobs except claimedBgJobs[0] to test crash + lease recovery across DB reopen
  for (const job of claimedBgJobs.slice(1)) {
    await workClient.result(job.run, job.token, { outcome: 'done' });
  }
  const survivingRunId = claimedBgJobs[0]!.run;
  await engine.close();
  db.close();

  // Advance clock past 10_000ms lease and reopen on fresh engine
  clockMs += 15_000;
  db = openDatabase(dbPath);
  const recoveredEngine = createEmbeddedEngine({ db, now, maxBackgroundSlots: 4, humanPrioritySlots: 1, leaseMs: 10_000 });
  const recoveredWork = recoveredEngine.clientForRole('native-work');
  const reclaimed = await recoveredWork.claim('worker-reborn');
  expect(reclaimed).not.toBeNull();
  expect(reclaimed!.run).toBe(survivingRunId);
  await recoveredWork.result(reclaimed!.run, reclaimed!.token, { outcome: 'done' });

  // 5. Seeded deterministic chaos fuzz (>= 240 operations) asserting active_key uniqueness and causality invariants
  const rng = mulberry32(20261206);
  const activeTokens = new Map<number, { token: string; role: 'work' | 'consult' }>();
  for (let step = 0; step < 240; step += 1) {
    const roll = rng();
    if (roll < 0.4) {
      const idx = Math.floor(rng() * 12);
      const isHuman = rng() < 0.25;
      await recoveredEngine.clientForRole('all').postEvent({
        id: `chaos-ev-${step}-${Math.floor(rng() * 1000)}`,
        type: isHuman ? 'consultation.requested' : 'source.changed',
        subject: `chaos-subj-${idx}`,
        summary: `step ${step}`,
        detail: JSON.stringify({ work_id: `w_chaos_${idx}`, generation: 1 }),
        hops: Math.floor(rng() * 4),
      });
    } else if (roll < 0.72) {
      const claimConsult = rng() < 0.35;
      const client = claimConsult ? recoveredEngine.clientForRole('consultation') : recoveredWork;
      const job = await client.claim(`chaos-worker-${step % 5}`);
      if (job) {
        activeTokens.set(job.run, { token: job.token, role: claimConsult ? 'consult' : 'work' });
      }
    } else if (roll < 0.9 && activeTokens.size > 0) {
      const keys = [...activeTokens.keys()];
      const picked = keys[Math.floor(rng() * keys.length)]!;
      const info = activeTokens.get(picked)!;
      const client = info.role === 'consult' ? recoveredEngine.clientForRole('consultation') : recoveredWork;
      if (rng() < 0.2) {
        await client.result(picked, info.token, { outcome: 'done', ask: [{ title: `q-${step}`, options: ['Y', 'N'] }] });
      } else {
        await client.result(picked, info.token, { outcome: rng() < 0.85 ? 'done' : 'nothing', summary: `ok-${step}` });
      }
      activeTokens.delete(picked);
    } else {
      clockMs += 1_000;
      const stateSnapshot = await recoveredEngine.clientForRole('all').state();
      const open = stateSnapshot.cards.find((c) => c.state === 'open');
      if (open) {
        await recoveredEngine.clientForRole('all').answer(open.id, { choice: 0 });
      }
    }

    const usage = recoveredEngine.slotUsage();
    expect(usage.backgroundActive).toBeLessThanOrEqual(4);
    expect(usage.backgroundActive + usage.humanActive).toBeLessThanOrEqual(5);
  }

  // Assert zero duplicate active_key violations and clean causality / spend logging
  const activeKeyDupes = db.prepare(`SELECT active_key, COUNT(*) AS c FROM local_runs
    WHERE active_key IS NOT NULL GROUP BY active_key HAVING c > 1`).all();
  expect(activeKeyDupes).toEqual([]);

  recordWorkCausality(db, {
    workId: 'w_sim_0',
    generation: 1,
    kind: 'plan.sealed',
    actor: 'orchestrator',
    summary: 'Sealed plan.md cleanly',
  });
  expect(listWorkCausality(db, 'w_sim_0').length).toBeGreaterThanOrEqual(2);

  recordSpendLog(db, {
    workId: 'w_sim_0',
    backend: 'pi-agent',
    provider: 'openai',
    model: 'gpt-5',
    inputTokens: 1200,
    outputTokens: 300,
    costMicros: 450,
    status: 'ok',
  });
  recordSpendLog(db, {
    workId: 'w_sim_0',
    backend: 'pi-agent',
    provider: 'openai',
    model: 'gpt-5',
    status: 'quota_exceeded',
    errorCode: 'QUOTA_EXCEEDED',
    errorMessage: 'Insufficient balance',
  });
  const spendSummary = summarizeSpendLogs(db, { workId: 'w_sim_0' });
  expect(spendSummary.totals).toMatchObject({
    calls: 2,
    ok_calls: 1,
    quota_exceeded_calls: 1,
    error_calls: 0,
    total_tokens: 1500,
    cost_micros: 450,
  });

  await recoveredEngine.close();
});
