import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { recoveryWriteAllowed, withImmediateTransaction, type SqliteDatabase } from '@patrick/storage';
import { createDelegationApi, issueWorkGrant, type AdmissionPrincipal, type ExecutionGrant } from '../../domain/src/delegation.js';
import { createStandardsApi } from '../../domain/src/standards.js';
import { claimContinuation, type ResumeKey } from '../../domain/src/work-continuation.js';
import { assertRunAdmission, type ExecutorRuntime } from '../../executor/src/admission.js';
import {
  HUB_SOURCE, NATIVE_WORK_WORKER, RESUME_RULE, SOURCE_CHANGE_RULE, toHubEventBody, type HubClient, type HubJob, type PublishableHubEvent,
} from './client.js';

const HEARTBEAT_MS = 30_000;
const HUB_TIMEOUT_MS = 5000;
const CHANGED = 'NATIVE_WORK_ADMISSION_CHANGED';

export type NativeWorkTarget = {
  accountId: string;
  dataDomain: string;
  workId: string;
  generation: number;
  nextAction: string;
  basisHash: string;
  evidenceWatermark: number;
  resumePhase: ResumeKey['phase'] | null;
};

export type NativeWorkAdmission = 'ready' | 'changed' | 'unavailable';
export type NativeWorkOutcome = 'started' | 'blocked' | 'failed';

export type NativeWorkClaimOptions = {
  hub: Pick<HubClient, 'claim' | 'heartbeat' | 'result'>;
  scope: Readonly<{ accountId: string; domains: readonly string[] }>;
  assertCurrent?: () => void;
  signal?: AbortSignal;
  intervalMs?: number;
  onError?: (error: unknown) => void;
  inspect(target: NativeWorkTarget, signal: AbortSignal): Promise<NativeWorkAdmission>;
  reconcile?(target: NativeWorkTarget, attemptId: string): NativeWorkOutcome | undefined;
  launch(
    runtime: ExecutorRuntime,
    target: NativeWorkTarget,
    grant: ExecutionGrant,
    signal: AbortSignal,
    assertCurrent: () => void,
  ): Promise<NativeWorkOutcome | undefined>;
};

type WorkLocation = {
  account_id: string; data_domain: string; auth_epoch: number; phase: string; next_action: string; awaiting_answer: number;
  control_state: string; attempt_closed: number; process_tree_stopped: number; effects_reconciled: number;
  current_attempt_id: string | null; expires_at: string; basis_hash: string; evidence_watermark: number;
};

type Resume = ResumeKey & { state: 'ready' | 'claimed'; attempt_id: string | null; next_action: string };
type Resolution = { status: 'wait' } | { status: 'blocked' } | {
  status: 'ready';
  target: NativeWorkTarget;
  principal: AdmissionPrincipal;
  attemptId: string;
  sourceVersion: string | null;
  work: WorkLocation;
  resume: Resume | null;
};
type Ready = Extract<Resolution, { status: 'ready' }>;

export function createManualNativeWorkWorker(db: SqliteDatabase, now: () => Date, options: NativeWorkClaimOptions) {
  const stop = new AbortController();
  const signal = options.signal ? AbortSignal.any([stop.signal, options.signal]) : stop.signal;
  let inFlight: Promise<void> | undefined;
  const errors: Array<{ code: string }> = [];

  function report(error: unknown) {
    if (signal.aborted) return;
    if (errors.length < 16) errors.push({ code: 'ASYNC_TASK_FAILED' });
    if (options.onError) {
      try { options.onError(error); } catch { /* Reporting cannot reject the next claim. */ }
    }
  }

  function tick() {
    if (inFlight) return inFlight;
    if (signal.aborted) return Promise.resolve();
    inFlight = claimOnce(db, now, { ...options, signal }).catch(report).finally(() => { inFlight = undefined; });
    return inFlight;
  }

  return {
    tick,
    stop() { stop.abort(); },
    join: () => inFlight ?? Promise.resolve(),
    errors,
    get active() { return inFlight ? 1 : 0; },
  };
}

export function startNativeWorkWorker(db: SqliteDatabase, now: () => Date, options: NativeWorkClaimOptions) {
  const worker = createManualNativeWorkWorker(db, now, options);
  const interval = options.intervalMs ?? 1000;
  if (!Number.isSafeInteger(interval) || interval < 1 || interval > 60_000) throw new Error('NATIVE_WORK_INTERVAL_INVALID');
  let timer: NodeJS.Timeout | undefined;
  let stopped = options.signal?.aborted === true;
  function poll(wait: number) {
    if (stopped) return;
    timer = setTimeout(() => {
      void worker.tick().finally(() => poll(interval));
    }, wait);
    timer.unref();
  }
  options.signal?.addEventListener('abort', () => { stopped = true; clearTimeout(timer); worker.stop(); }, { once: true });
  return {
    start() { poll(0); },
    stop() { stopped = true; clearTimeout(timer); worker.stop(); },
    join: worker.join,
    errors: worker.errors,
    get active() { return worker.active; },
  };
}

async function claimOnce(db: SqliteDatabase, now: () => Date, options: NativeWorkClaimOptions): Promise<void> {
  const signal = options.signal;
  if (signal?.aborted) return;
  options.assertCurrent?.();
  const job = await options.hub.claim(NATIVE_WORK_WORKER, hubDeadline(signal));
  if (!job || signal?.aborted) return;
  if (job.rule.name !== SOURCE_CHANGE_RULE && job.rule.name !== RESUME_RULE) throw new Error('NATIVE_WORK_KEY_SCOPE');
  const settle = async (body: Parameters<HubClient['result']>[2]) => {
    options.assertCurrent?.();
    const result = await options.hub.result(job.run, job.token, body, hubDeadline(signal));
    if (result.rejected.length > 0) throw new Error('NATIVE_WORK_RESULT_REJECTED');
  };
  const cancelled = { outcome: 'cancelled', summary: 'native work cancelled' } as const;
  if (job.cancelled) return settle(cancelled);
  const decision = resolveClaim(db, options.scope, job);
  if (decision.status === 'wait') return;
  const noop = { outcome: 'nothing', summary: 'native work admission changed' } as const;
  if (decision.status !== 'ready') return settle(noop);

  const current = (): Ready => {
    signal?.throwIfAborted();
    options.assertCurrent?.();
    const fresh = resolveClaim(db, options.scope, job);
    if (fresh.status !== 'ready' || fresh.attemptId !== decision.attemptId || fresh.sourceVersion !== decision.sourceVersion
      || JSON.stringify(fresh.target) !== JSON.stringify(decision.target)) throw new Error(CHANGED);
    return fresh;
  };
  const settleWork = (outcome: NativeWorkOutcome) => settle(outcome === 'started'
    ? { outcome: 'done', summary: 'native work finished' }
    : outcome === 'failed' ? { outcome: 'nothing', summary: 'native work did not finish' } : noop);
  if (decision.work.current_attempt_id === decision.attemptId) {
    const replay = options.reconcile?.(decision.target, decision.attemptId);
    if (replay) return settleWork(replay);
  }

  const admission = await options.inspect(decision.target, hubDeadline(signal));
  if (signal?.aborted) return;
  if (admission === 'unavailable') return;
  if (admission !== 'ready') return settle(noop);

  let launched: NativeWorkOutcome | 'cancelled' | undefined;
  try {
    const claim = await authorizeClaim(db, now, current);
    if (!claim) return;
    const runtime = { db, principal: decision.principal, now };
    const assertCurrent = () => {
      const fresh = current();
      if (fresh.work.current_attempt_id !== claim.attempt_id ||
        assertRunAdmission(runtime, claim) !== decision.target.dataDomain) throw new Error(CHANGED);
    };
    assertCurrent();
    launched = await withLease(options, job, (child) =>
      options.launch(runtime, decision.target, claim, child, assertCurrent));
  } catch (error) {
    if (signal?.aborted) return;
    if (!(error instanceof Error) || ![CHANGED, 'EXECUTOR_ADMISSION_DENIED'].includes(error.message)) throw error;
    launched = 'blocked';
  }
  if (signal?.aborted) return;
  if (launched === 'cancelled') return settle(cancelled);
  if (launched) await settleWork(launched);
}

async function authorizeClaim(db: SqliteDatabase, now: () => Date, current: () => Ready): Promise<ExecutionGrant | undefined> {
  const { target, work, resume, principal, attemptId } = current();
  const { workId, generation, dataDomain } = target;
  if (resume?.state === 'claimed' || (!resume && work.current_attempt_id === attemptId)) {
    const delegation = createDelegationApi(db, principal, { now, domain: dataDomain });
    const grant = await delegation.activeWorkGrant(workId, generation);
    if (grant?.attempt_id !== attemptId || grant.next_action !== target.nextAction || grant.basis_hash !== target.basisHash) {
      throw new Error(CHANGED);
    }
    return grant;
  }
  try {
    if (resume) {
      const claim = claimContinuation(db, principal, dataDomain, resume, attemptId, now());
      return claim.status === 'claimed' ? claim.grant : undefined;
    }
    const basis = await createStandardsApi(db, principal, { now, domain: dataDomain }).freezeJudgmentBasis(workId, generation);
    return withImmediateTransaction(db, () => {
      const latest = current();
      if (latest.work.current_attempt_id !== null || basis.hash !== latest.target.basisHash ||
        basis.evidence_watermark !== latest.target.evidenceWatermark) throw new Error(CHANGED);
      const at = now();
      const horizon = new Date(at.getTime() + 86_400_000).toISOString();
      const expiry = latest.work.expires_at < horizon ? latest.work.expires_at : horizon;
      return issueWorkGrant(db, principal, dataDomain, at.toISOString(), {
        work_id: workId, generation, attempt_id: attemptId, phase: 'judgment',
        next_action: target.nextAction, allowed_effects: [], expires_at: expiry,
      }, basis);
    });
  } catch (error) {
    if (error instanceof Error && ['DENIED', 'NOT_FOUND', 'FORBIDDEN', 'RECOVERY_WRITE_BLOCKED'].includes(error.message)) return;
    throw error;
  }
}

function resolveClaim(db: SqliteDatabase, scope: NativeWorkClaimOptions['scope'], job: HubJob): Resolution {
  const [wire] = job.context.events;
  if (job.context.events.length !== 1 || !wire?.id || wire.source !== HUB_SOURCE || wire.id !== wire.subject) {
    return { status: 'blocked' };
  }
  const first = job.rule.name === SOURCE_CHANGE_RULE;
  const event = (first
    ? db.prepare("SELECT * FROM hub_events WHERE event_id=? AND kind='work.requested'").get(wire.id)
    : db.prepare("SELECT * FROM hub_events WHERE stage_key=? AND kind IN ('answer.verified','evidence.ready')").get(wire.id)
  ) as PublishableHubEvent | undefined;
  if (!event) return { status: 'wait' };
  const expected = toHubEventBody(event);
  if (wire.type !== expected.type || wire.subject !== expected.subject || wire.detail !== expected.detail) return { status: 'blocked' };
  const source = first ? sourceForEvent(db, event) : undefined;
  const resume = first ? null : resumeForEvent(db, event);
  const located = source ?? resume;
  if (!located) return { status: 'blocked' };

  const work = db.prepare(`SELECT work.account_id,work.data_domain,account.auth_epoch,work.phase,work.next_action,work.awaiting_answer,
      work.control_state,work.attempt_closed,work.process_tree_stopped,work.effects_reconciled,work.current_attempt_id,
      mandate.expires_at,basis.basis_hash,basis.evidence_watermark
    FROM work_generations work JOIN accounts account USING (account_id)
    JOIN mandates mandate ON mandate.mandate_id=work.mandate_id
    JOIN judgment_bases basis USING (work_id,generation)
    WHERE work.work_id=? AND work.generation=?
      AND work.account_id=? AND work.data_domain IN (SELECT value FROM json_each(?))
      AND basis.account_id=work.account_id AND basis.data_domain=work.data_domain
      AND NOT EXISTS (SELECT 1 FROM work_generations newer WHERE newer.work_id=work.work_id AND newer.generation>work.generation)`)
    .get(located.work_id, event.generation, scope.accountId, JSON.stringify(scope.domains)) as WorkLocation | undefined;
  if (!work) return { status: 'blocked' };
  if (!recoveryWriteAllowed(db, work.data_domain) || work.control_state === 'paused' || work.control_state === 'processing'
    || (work.control_state === 'stopped' && !(work.attempt_closed && work.process_tree_stopped && work.effects_reconciled))) {
    return { status: 'wait' };
  }
  const attemptId = `native-${createHash('sha256')
    .update(JSON.stringify([wire.id, located.work_id, event.generation, work.account_id, work.auth_epoch])).digest('hex')}`;
  if (first && (work.phase !== 'judgment' || work.next_action !== 'judge' ||
    (work.current_attempt_id !== null && work.current_attempt_id !== attemptId))) return { status: 'blocked' };
  if (first && work.awaiting_answer) return { status: 'wait' };
  if (resume?.state === 'claimed' && resume.attempt_id !== attemptId) return { status: 'blocked' };
  return {
    status: 'ready', work, resume, attemptId, sourceVersion: source?.version ?? null,
    target: {
      accountId: work.account_id, dataDomain: work.data_domain, workId: located.work_id, generation: event.generation,
      nextAction: resume?.next_action ?? work.next_action, basisHash: work.basis_hash,
      evidenceWatermark: work.evidence_watermark, resumePhase: resume?.phase ?? null,
    },
    principal: { account_id: work.account_id, caller_id: NATIVE_WORK_WORKER, auth_epoch: work.auth_epoch,
      domains: [work.data_domain], operations: ['work.execute'] },
  };
}

function sourceForEvent(db: SqliteDatabase, event: PublishableHubEvent) {
  return db.prepare(`SELECT ref.work_id, json_array(ref.source_revision,source.config_revision) AS version FROM work_refs ref
    JOIN source_configs source USING (source_id,account_id,data_domain)
    WHERE ref.cause_event_id=? AND ref.root_event_id=? AND ref.generation=? AND source.status='enabled'
      AND source.enabled=1 AND source.has_trigger_rule=1`)
    .get(event.event_id, event.root, event.generation) as { work_id: string; version: string } | undefined;
}

function resumeForEvent(db: SqliteDatabase, event: PublishableHubEvent): Resume | null {
  return db.prepare(`SELECT resume.* FROM domain_events fact JOIN resume_intents resume
      ON resume.work_id=json_extract(fact.payload,'$.work_id') AND resume.generation=?
      AND resume.generation=json_extract(fact.payload,'$.generation') AND resume.question_id=fact.aggregate_id
      AND resume.question_id=json_extract(fact.payload,'$.question_id')
      AND resume.answer_event_id=json_extract(fact.payload,'$.answer_event_id') AND resume.phase=?
    JOIN answer_receipts answer ON answer.account_id=fact.account_id AND answer.data_domain=fact.data_domain
      AND answer.work_id=resume.work_id AND answer.generation=resume.generation
      AND answer.question_id=resume.question_id AND answer.hub_answer_event_id=resume.answer_event_id
      AND answer.validity='verified' AND answer.disposition='proceed'
    JOIN work_generations work ON work.work_id=resume.work_id AND work.generation=resume.generation
      AND work.account_id=fact.account_id AND work.data_domain=fact.data_domain
    WHERE fact.event_id=? AND json_extract(fact.payload,'$.type')=?`)
    .get(event.generation, event.kind === 'answer.verified' ? 'answer' : 'evidence_ready', event.event_id, event.kind) as Resume | undefined ?? null;
}

function hubDeadline(signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(HUB_TIMEOUT_MS);
  return signal ? AbortSignal.any([deadline, signal]) : deadline;
}

async function withLease<T>(
  options: NativeWorkClaimOptions, job: HubJob, run: (signal: AbortSignal) => Promise<T>,
): Promise<T | 'cancelled'> {
  const stop = new AbortController();
  const signals = [stop.signal, AbortSignal.timeout(10 * 60_000)];
  if (options.signal) signals.push(options.signal);
  const signal = AbortSignal.any(signals);
  const heartbeat = async () => (await options.hub.heartbeat(NATIVE_WORK_WORKER, job.run, hubDeadline(signal))).includes(job.run);
  if (await heartbeat()) return 'cancelled';
  let cancelled = false;
  let leaseError: unknown;
  const lease = keepLease(signal, heartbeat, () => {
    cancelled = true;
    stop.abort();
  }).catch((error: unknown) => {
    if (signal.aborted) return;
    leaseError = error;
    stop.abort(error);
  });
  try {
    const result = await run(signal);
    if (leaseError) throw leaseError;
    return cancelled ? 'cancelled' : result;
  } catch (error) {
    if (cancelled) return 'cancelled';
    throw leaseError ?? error;
  } finally {
    stop.abort();
    await lease;
  }
}

async function keepLease(signal: AbortSignal, heartbeat: () => Promise<boolean>, cancel: () => void): Promise<void> {
  while (!signal.aborted) {
    await delay(HEARTBEAT_MS, undefined, { signal, ref: false });
    if (await heartbeat()) cancel();
  }
}
