import { setTimeout as delay } from 'node:timers/promises';
import { createDelegationApi, type ActionRequest, type AdmissionPrincipal, type ExecutionGrant } from '../../domain/src/delegation.js';
import { claimContinuation, type ResumeKey } from '../../domain/src/work-continuation.js';
import { type SqliteDatabase } from '@patrick/storage';
import {
  HUB_SOURCE, NATIVE_WORK_WORKER, RESUME_RULE, SOURCE_CHANGE_RULE, type HubClient, type HubJob,
} from './client.js';

const HEARTBEAT_MS = 30_000;
const CLAIM_ID = NATIVE_WORK_WORKER;
const SERVICE_CALLER = 'patrick-native-work';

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

export type NativeWorkClaimOptions = {
  hub: Pick<HubClient, 'claim' | 'heartbeat' | 'result'>;
  scope: Readonly<{ accountId: string; domains: readonly string[] }>;
  assertCurrent?: () => void;
  signal?: AbortSignal;
  intervalMs?: number;
  onError?: (error: unknown) => void;
  inspect(target: NativeWorkTarget, signal: AbortSignal): Promise<NativeWorkAdmission>;
  launch(
    db: SqliteDatabase,
    target: NativeWorkTarget,
    grant: ExecutionGrant,
    principal: AdmissionPrincipal,
    signal: AbortSignal,
  ): Promise<'started' | 'blocked'>;
};

type WorkLocation = {
  accountId: string;
  dataDomain: string;
  workId: string;
  generation: number;
  phase: 'judgment' | 'collect_evidence' | 'delivery';
  nextAction: string;
  awaiting: number;
  control: string;
  attemptClosed: number;
  treeStopped: number;
  effectsReconciled: number;
  collectionId: string | null;
  mandateExpires: string;
  basisHash: string | null;
  watermark: number | null;
};

type Resolution =
  | { status: 'launch'; target: NativeWorkTarget; grant: ExecutionGrant; principal: AdmissionPrincipal }
  | { status: 'wait' }
  | { status: 'blocked' };

export function createManualNativeWorkWorker(db: SqliteDatabase, now: () => Date, options: NativeWorkClaimOptions) {
  const stop = new AbortController();
  const signal = options.signal ? AbortSignal.any([stop.signal, options.signal]) : stop.signal;
  let inFlight: Promise<void> | undefined;
  const errors: Array<{ code: string }> = [];

  function report(error: unknown) {
    if (signal.aborted) return;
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
  let stopped = false;
  function poll(wait: number) {
    if (stopped) return;
    timer = setTimeout(() => {
      void worker.tick()?.finally(() => { if (!stopped) poll(interval); });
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

export async function claimOnce(db: SqliteDatabase, now: () => Date, options: NativeWorkClaimOptions): Promise<void> {
  const signal = options.signal;
  if (signal?.aborted) return;
  options.assertCurrent?.();
  const job = await options.hub.claim(CLAIM_ID, signal);
  if (!job || signal?.aborted) return;
  if (job.rule.name !== SOURCE_CHANGE_RULE && job.rule.name !== RESUME_RULE) throw new Error('NATIVE_WORK_KEY_SCOPE');
  if (job.cancelled) {
    await options.hub.result(job.run, job.token, { outcome: 'cancelled', summary: 'native work cancelled' }, signal);
    return;
  }
  const decision = await resolveClaim(db, now(), options.scope, job);
  if (decision.status === 'wait') return;
  if (decision.status === 'blocked') {
    await options.hub.result(job.run, job.token, { outcome: 'nothing', summary: 'native work admission changed' }, signal);
    return;
  }
  const admission = await options.inspect(decision.target, signal ?? AbortSignal.timeout(5000));
  if (signal?.aborted) return;
  if (admission === 'unavailable') return;
  if (admission !== 'ready') {
    await options.hub.result(job.run, job.token, { outcome: 'nothing', summary: 'native work admission changed' }, signal);
    return;
  }
  const launched = await withLease(options, job, (child) => options.launch(db, decision.target, decision.grant, decision.principal, child));
  if (signal?.aborted) return;
  await options.hub.result(job.run, job.token, {
    outcome: launched === 'started' ? 'done' : 'nothing',
    summary: launched === 'started' ? 'native work finished' : 'native work admission changed',
  }, signal);
}

async function resolveClaim(db: SqliteDatabase, now: Date, scope: NativeWorkClaimOptions['scope'], job: HubJob): Promise<Resolution> {
  const parsed = parseJob(job);
  if (parsed === 'ambiguous') return { status: 'blocked' };
  if (!parsed) return { status: 'wait' };
  const located = parsed.kind === 'source'
    ? locateSource(db, parsed.eventId)
    : locateResume(db, parsed.stageKey, parsed.phase);
  if (!located) return { status: 'wait' };
  if (located.accountId !== scope.accountId || !scope.domains.includes(located.dataDomain)) return { status: 'blocked' };
  if (parsed.generation !== located.generation || newerGeneration(db, located.workId, located.generation)) return { status: 'blocked' };
  if (!located.basisHash || located.watermark === null || located.basisHash.length !== 64) return { status: 'wait' };
  if (waitingForOwner(located)) return { status: 'wait' };
  const epoch = db.prepare('SELECT auth_epoch FROM accounts WHERE account_id=?').pluck().get(located.accountId);
  if (typeof epoch !== 'number') return { status: 'blocked' };
  const target: NativeWorkTarget = {
    accountId: located.accountId, dataDomain: located.dataDomain, workId: located.workId, generation: located.generation,
    nextAction: located.nextAction, basisHash: located.basisHash, evidenceWatermark: located.watermark,
    resumePhase: parsed.kind === 'resume' ? parsed.phase : null,
  };
  if (parsed.kind === 'resume') {
    if (!hasResumeKey(located)) return { status: 'wait' };
    const principal = servicePrincipal(located.accountId, SERVICE_CALLER, epoch, scope.domains);
    const claim = claimContinuation(db, principal, located.dataDomain, located.key, attemptId(located, parsed.phase), now);
    if (claim.status === 'waiting') return { status: 'wait' };
    if (claim.status === 'duplicate') return { status: 'blocked' };
    if (claim.grant.basis_hash !== located.basisHash || claim.grant.generation !== located.generation) return { status: 'blocked' };
    return { status: 'launch', target: { ...target, nextAction: claim.grant.next_action }, grant: claim.grant, principal };
  }
  const principal = servicePrincipal(located.accountId, SERVICE_CALLER, epoch, scope.domains);
  const delegation = createDelegationApi(db, principal, { now: () => now, domain: located.dataDomain });
  const existing = await delegation.activeWorkGrant(located.workId, located.generation);
  if (existing) {
    if (existing.basis_hash !== located.basisHash || existing.generation !== located.generation
      || existing.next_action !== located.nextAction) return { status: 'blocked' };
    const caller = db.prepare('SELECT caller_id FROM execution_grants WHERE grant_id=?').pluck().get(existing.grant_id);
    if (typeof caller !== 'string') return { status: 'blocked' };
    return {
      status: 'launch', target, grant: existing,
      principal: servicePrincipal(located.accountId, caller, epoch, scope.domains),
    };
  }
  const request = actionRequest(located, now);
  if (!request) return { status: 'wait' };
  try {
    const grant = await delegation.authorizeAction(request);
    if (grant.basis_hash !== located.basisHash || grant.generation !== located.generation) return { status: 'blocked' };
    return { status: 'launch', target: { ...target, nextAction: grant.next_action }, grant, principal };
  } catch (error) {
    if (error instanceof Error && ['DENIED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT'].includes(error.message)) return { status: 'wait' };
    throw error;
  }
}

function actionRequest(work: WorkLocation, now: Date): ActionRequest | undefined {
  const horizon = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
  const expires = work.mandateExpires < horizon ? work.mandateExpires : horizon;
  if (expires <= now.toISOString()) return undefined;
  const request = {
    work_id: work.workId, generation: work.generation, attempt_id: attemptId(work, 'start'),
    phase: work.phase, next_action: work.nextAction, expires_at: expires,
  };
  if (work.phase === 'judgment') return { ...request, allowed_effects: [] };
  if (work.phase === 'collect_evidence' && work.collectionId && work.nextAction === `collect:${work.collectionId}`) {
    return { ...request, allowed_effects: [work.nextAction], collection_id: work.collectionId };
  }
  if (work.phase === 'delivery' && work.nextAction === 'publish_pr') return { ...request, allowed_effects: ['publish_pr'] };
  return undefined;
}

function hasResumeKey(value: WorkLocation): value is WorkLocation & { key: ResumeKey } {
  if (!('key' in value)) return false;
  const key = (value as { key?: Partial<ResumeKey> }).key;
  return !!key && typeof key.work_id === 'string' && typeof key.question_id === 'string'
    && typeof key.answer_event_id === 'string' && (key.phase === 'answer' || key.phase === 'evidence_ready')
    && typeof key.generation === 'number';
}

function servicePrincipal(accountId: string, callerId: string, authEpoch: number, domains: readonly string[]): AdmissionPrincipal {
  return { account_id: accountId, caller_id: callerId, auth_epoch: authEpoch, domains: [...domains], operations: ['work.execute'] };
}

function attemptId(work: WorkLocation, phase: string): string {
  return `native:${work.workId}:${work.generation}:${phase}`;
}

function waitingForOwner(work: WorkLocation): boolean {
  if (work.awaiting === 1 || work.control === 'paused' || work.control === 'processing') return true;
  return work.control === 'stopped' && !(work.attemptClosed === 1 && work.treeStopped === 1 && work.effectsReconciled === 1);
}

function newerGeneration(db: SqliteDatabase, workId: string, generation: number): boolean {
  return db.prepare('SELECT 1 FROM work_generations WHERE work_id=? AND generation>?').get(workId, generation) !== undefined;
}

type ParsedJob =
  | { kind: 'source'; eventId: string; generation: number }
  | { kind: 'resume'; stageKey: string; generation: number; phase: ResumeKey['phase'] };

function parseJob(job: HubJob): ParsedJob | 'ambiguous' | undefined {
  const sourceEvents = job.context.events.filter((event) => event.source === HUB_SOURCE && event.type === 'source.changed');
  const resumeEvents = job.context.events.filter((event) => event.source === HUB_SOURCE
    && (event.type === 'answer.verified' || event.type === 'evidence.ready'));
  if (job.rule.name === SOURCE_CHANGE_RULE) {
    if (resumeEvents.length > 0 || sourceEvents.length !== 1) return sourceEvents.length === 0 ? undefined : 'ambiguous';
    return parseSource(sourceEvents[0]!);
  }
  if (sourceEvents.length > 0 || resumeEvents.length !== 1) return resumeEvents.length === 0 ? undefined : 'ambiguous';
  return parseResume(resumeEvents[0]!);
}

function parseSource(event: HubJob['context']['events'][number]): ParsedJob | 'ambiguous' | undefined {
  const detail = readDetail(event.detail);
  if (!detail || detail.kind !== 'work.requested' || detail.generation === undefined) return 'ambiguous';
  if (event.subject !== event.id || !event.id) return 'ambiguous';
  return { kind: 'source', eventId: event.id, generation: detail.generation };
}

function parseResume(event: HubJob['context']['events'][number]): ParsedJob | 'ambiguous' | undefined {
  const detail = readDetail(event.detail);
  const phase = event.type === 'answer.verified' ? 'answer' : event.type === 'evidence.ready' ? 'evidence_ready' : undefined;
  if (!detail || !phase || detail.kind !== event.type || detail.generation === undefined || detail.stage_key !== event.subject) return 'ambiguous';
  return { kind: 'resume', stageKey: event.subject, generation: detail.generation, phase };
}

function readDetail(value: string | undefined): { kind?: string; generation?: number; stage_key?: string | null } | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as { kind?: unknown; generation?: unknown; stage_key?: unknown };
    if (!parsed || typeof parsed !== 'object') return undefined;
    const generation = parsed.generation;
    if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) return undefined;
    return {
      kind: typeof parsed.kind === 'string' ? parsed.kind : undefined,
      generation,
      stage_key: typeof parsed.stage_key === 'string' || parsed.stage_key === null ? parsed.stage_key : undefined,
    };
  } catch {
    return undefined;
  }
}

function locateSource(db: SqliteDatabase, eventId: string): WorkLocation | undefined {
  return readLocation(db, `SELECT work.account_id, work.data_domain, work.work_id, work.generation, work.phase,
      work.next_action, work.awaiting_answer, work.control_state, work.attempt_closed, work.process_tree_stopped,
      work.effects_reconciled, work.collection_id, mandate.expires_at, basis.basis_hash, basis.evidence_watermark
    FROM work_refs ref
    JOIN work_generations work ON work.work_id=ref.work_id AND work.generation=ref.generation
    JOIN mandates mandate ON mandate.mandate_id=work.mandate_id
    LEFT JOIN judgment_bases basis ON basis.work_id=work.work_id AND basis.generation=work.generation
    WHERE ref.cause_event_id=?`, eventId);
}

function locateResume(db: SqliteDatabase, stageKey: string, phase: ResumeKey['phase']): (WorkLocation & { key: ResumeKey }) | undefined {
  const row = db.prepare(`SELECT work.account_id, work.data_domain, work.work_id, work.generation, work.phase,
      work.next_action, work.awaiting_answer, work.control_state, work.attempt_closed, work.process_tree_stopped,
      work.effects_reconciled, work.collection_id, mandate.expires_at, basis.basis_hash, basis.evidence_watermark,
      resume.question_id, resume.answer_event_id
    FROM hub_events hub
    JOIN domain_events event ON event.event_id=hub.event_id
    JOIN resume_intents resume ON resume.work_id=json_extract(event.payload,'$.work_id')
      AND resume.generation=hub.generation AND resume.question_id=json_extract(event.payload,'$.question_id')
      AND resume.answer_event_id=json_extract(event.payload,'$.answer_event_id') AND resume.phase=?
    JOIN work_generations work ON work.work_id=resume.work_id AND work.generation=resume.generation
    JOIN mandates mandate ON mandate.mandate_id=work.mandate_id
    LEFT JOIN judgment_bases basis ON basis.work_id=work.work_id AND basis.generation=work.generation
    WHERE hub.stage_key=? AND hub.kind=?`).get(phase, stageKey, phase === 'answer' ? 'answer.verified' : 'evidence.ready') as LocationRow & {
    question_id: string; answer_event_id: string;
  } | undefined;
  if (!row) return undefined;
  return { ...mapLocation(row), key: {
    work_id: row.work_id, generation: row.generation, question_id: row.question_id,
    answer_event_id: row.answer_event_id, phase,
  } };
}

type LocationRow = {
  account_id: string; data_domain: string; work_id: string; generation: number;
  phase: WorkLocation['phase']; next_action: string; awaiting_answer: number; control_state: string;
  attempt_closed: number; process_tree_stopped: number; effects_reconciled: number; collection_id: string | null;
  expires_at: string; basis_hash: string | null; evidence_watermark: number | null;
};

function readLocation(db: SqliteDatabase, sql: string, eventId: string): WorkLocation | undefined {
  const row = db.prepare(sql).get(eventId) as LocationRow | undefined;
  return row ? mapLocation(row) : undefined;
}

function mapLocation(row: LocationRow): WorkLocation {
  return {
    accountId: row.account_id, dataDomain: row.data_domain, workId: row.work_id, generation: row.generation,
    phase: row.phase, nextAction: row.next_action, awaiting: row.awaiting_answer, control: row.control_state,
    attemptClosed: row.attempt_closed, treeStopped: row.process_tree_stopped, effectsReconciled: row.effects_reconciled,
    collectionId: row.collection_id, mandateExpires: row.expires_at, basisHash: row.basis_hash, watermark: row.evidence_watermark,
  };
}

async function withLease<T>(options: NativeWorkClaimOptions, job: HubJob, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  const signals = [stop.signal, AbortSignal.timeout(10 * 60_000)];
  if (options.signal) signals.push(options.signal);
  const signal = AbortSignal.any(signals);
  const lease = keepLease(options, job, signal, stop).catch((error: unknown) => {
    if (!signal.aborted) options.onError?.(error);
  });
  try {
    return await run(signal);
  } finally {
    stop.abort();
    await lease;
  }
}

async function keepLease(options: NativeWorkClaimOptions, job: HubJob, signal: AbortSignal, stop: AbortController): Promise<void> {
  while (!signal.aborted) {
    await delay(HEARTBEAT_MS, undefined, { signal, ref: false });
    const cancelled = await options.hub.heartbeat(CLAIM_ID, job.run, signal);
    if (cancelled.includes(job.run)) stop.abort();
  }
}
