import { randomUUID } from 'node:crypto';
import {
  CONSULTATION_GROUP,
  CONSULTATION_RULE,
  CONSULTATION_WORKER,
  HUB_SOURCE,
  NATIVE_WORK_WORKER,
  NOTIFICATION_RULE,
  NOTIFICATION_WORKER,
  PINNED_HUB_COMMIT,
  RESUME_RULE,
  SOURCE_CHANGE_RULE,
  WEEKLY_MAINTENANCE_RULE,
  WEEKLY_MAINTENANCE_WORKER,
  type HubAnswerView,
  type HubClient,
  type HubEventAck,
  type HubEventOutcome,
  type HubJob,
  type HubWireEvent,
} from '@patrick/integrations/autoloop/client';
import type { HubCardView, HubRuleLine, HubRunEventView, HubRunView, HubStatePage } from '@patrick/integrations/autoloop/observer';
import { openDatabase, withImmediateTransaction, type SqliteDatabase } from '@patrick/storage';
import type { LocalHubHandle, LocalHubRoleKeys } from './local-hub-launcher.js';
import { createPassesPump, createSlotAdmitter, type PassesPump, type SlotAdmitter, type SlotUsage } from './local-passes.js';

export type WorkCausalityInput = {
  workId: string;
  generation?: number;
  runId?: number | null;
  parentTraceId?: number | null;
  kind: string;
  actor: string;
  summary: string;
  detail?: Record<string, unknown>;
  createdAt?: string;
};

export type WorkCausalityEntry = {
  trace_id: number;
  work_id: string;
  generation: number;
  run_id: number | null;
  parent_trace_id: number | null;
  kind: string;
  actor: string;
  summary: string;
  detail: Record<string, unknown>;
  created_at: string;
};

export type SpendLogStatus = 'ok' | 'quota_exceeded' | 'error';

export type SpendLogInput = {
  workId?: string | null;
  consultationId?: string | null;
  runId?: number | null;
  backend: string;
  provider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costMicros?: number;
  status?: SpendLogStatus;
  errorCode?: string | null;
  errorMessage?: string | null;
  createdAt?: string;
};

export type SpendLogRow = {
  spend_id: number;
  work_id: string | null;
  consultation_id: string | null;
  run_id: number | null;
  backend: string;
  provider: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_micros: number;
  status: SpendLogStatus;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
};

export type SpendTotals = {
  calls: number;
  ok_calls: number;
  quota_exceeded_calls: number;
  error_calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  cost_micros: number;
};

export type SpendSummary = {
  totals: SpendTotals;
  recent: SpendLogRow[];
};

export function recordWorkCausality(db: SqliteDatabase, input: WorkCausalityInput): number {
  const result = db.prepare(`INSERT INTO work_causality
    (work_id, generation, run_id, parent_trace_id, kind, actor, summary, detail_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    input.workId,
    input.generation ?? 0,
    input.runId ?? null,
    input.parentTraceId ?? null,
    input.kind,
    input.actor,
    input.summary,
    JSON.stringify(input.detail ?? {}),
    input.createdAt ?? new Date().toISOString(),
  );
  return Number(result.lastInsertRowid);
}

export function listWorkCausality(
  db: SqliteDatabase,
  workId: string,
  options: { generation?: number; limit?: number } = {},
): WorkCausalityEntry[] {
  const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
  const hasGen = options.generation !== undefined;
  const sql = hasGen
    ? `SELECT trace_id, work_id, generation, run_id, parent_trace_id, kind, actor, summary, detail_json, created_at
       FROM work_causality WHERE work_id = ? AND generation = ? ORDER BY trace_id ASC LIMIT ?`
    : `SELECT trace_id, work_id, generation, run_id, parent_trace_id, kind, actor, summary, detail_json, created_at
       FROM work_causality WHERE work_id = ? ORDER BY trace_id ASC LIMIT ?`;
  const rows = (hasGen
    ? db.prepare(sql).all(workId, options.generation, limit)
    : db.prepare(sql).all(workId, limit)) as Array<{
    trace_id: number;
    work_id: string;
    generation: number;
    run_id: number | null;
    parent_trace_id: number | null;
    kind: string;
    actor: string;
    summary: string;
    detail_json: string;
    created_at: string;
  }>;
  return rows.map((row) => {
    let detail: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.detail_json) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        detail = parsed as Record<string, unknown>;
      }
    } catch { /* ignore invalid json */ }
    return {
      trace_id: row.trace_id,
      work_id: row.work_id,
      generation: row.generation,
      run_id: row.run_id,
      parent_trace_id: row.parent_trace_id,
      kind: row.kind,
      actor: row.actor,
      summary: row.summary,
      detail,
      created_at: row.created_at,
    };
  });
}

export function recordSpendLog(db: SqliteDatabase, input: SpendLogInput): number {
  const result = db.prepare(`INSERT INTO spend_logs
    (work_id, consultation_id, run_id, backend, provider, model, input_tokens, output_tokens,
     cache_read_tokens, cache_write_tokens, cost_micros, status, error_code, error_message, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    input.workId ?? null,
    input.consultationId ?? null,
    input.runId ?? null,
    input.backend,
    input.provider ?? '',
    input.model ?? '',
    Math.max(0, Math.trunc(input.inputTokens ?? 0)),
    Math.max(0, Math.trunc(input.outputTokens ?? 0)),
    Math.max(0, Math.trunc(input.cacheReadTokens ?? 0)),
    Math.max(0, Math.trunc(input.cacheWriteTokens ?? 0)),
    Math.max(0, Math.trunc(input.costMicros ?? 0)),
    input.status ?? 'ok',
    input.errorCode ?? null,
    input.errorMessage ?? null,
    input.createdAt ?? new Date().toISOString(),
  );
  return Number(result.lastInsertRowid);
}

export function summarizeSpendLogs(
  db: SqliteDatabase,
  options: { workId?: string; limit?: number } = {},
): SpendSummary {
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  const where = options.workId ? 'WHERE work_id = ?' : '';
  const aggArgs = options.workId ? [options.workId] : [];
  const agg = db.prepare(`SELECT
    COUNT(*) AS calls,
    COALESCE(SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END), 0) AS ok_calls,
    COALESCE(SUM(CASE WHEN status = 'quota_exceeded' THEN 1 ELSE 0 END), 0) AS quota_exceeded_calls,
    COALESCE(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END), 0) AS error_calls,
    COALESCE(SUM(input_tokens), 0) AS input_tokens,
    COALESCE(SUM(output_tokens), 0) AS output_tokens,
    COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
    COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
    COALESCE(SUM(cost_micros), 0) AS cost_micros
    FROM spend_logs ${where}`).get(...aggArgs) as {
    calls: number;
    ok_calls: number;
    quota_exceeded_calls: number;
    error_calls: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    cost_micros: number;
  };
  const recentArgs = options.workId ? [options.workId, limit] : [limit];
  const recent = db.prepare(`SELECT
    spend_id, work_id, consultation_id, run_id, backend, provider, model,
    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
    cost_micros, status, error_code, error_message, created_at
    FROM spend_logs ${where}
    ORDER BY spend_id DESC
    LIMIT ?`).all(...recentArgs) as SpendLogRow[];
  return {
    totals: {
      calls: agg.calls,
      ok_calls: agg.ok_calls,
      quota_exceeded_calls: agg.quota_exceeded_calls,
      error_calls: agg.error_calls,
      input_tokens: agg.input_tokens,
      output_tokens: agg.output_tokens,
      cache_read_tokens: agg.cache_read_tokens,
      cache_write_tokens: agg.cache_write_tokens,
      total_tokens: agg.input_tokens + agg.output_tokens + agg.cache_read_tokens + agg.cache_write_tokens,
      cost_micros: agg.cost_micros,
    },
    recent,
  };
}

export type WorkerRoleFilter = 'all' | 'native-work' | 'consultation' | 'notifications' | 'weekly-maintenance';

const ROLE_RULE_MAP: Readonly<Record<WorkerRoleFilter, readonly string[] | null>> = {
  all: null,
  'native-work': [SOURCE_CHANGE_RULE, RESUME_RULE],
  consultation: [CONSULTATION_RULE],
  notifications: [NOTIFICATION_RULE],
  'weekly-maintenance': [WEEKLY_MAINTENANCE_RULE],
};

const ENGINE_RULE_LINES: readonly HubRuleLine[] = [
  { name: SOURCE_CHANGE_RULE, group: 'work' },
  { name: CONSULTATION_RULE, group: CONSULTATION_GROUP },
  { name: RESUME_RULE, group: RESUME_RULE },
  { name: NOTIFICATION_RULE, group: NOTIFICATION_WORKER },
  { name: WEEKLY_MAINTENANCE_RULE, group: WEEKLY_MAINTENANCE_WORKER },
];

type RouteSpec = {
  ruleName: string;
  ruleGroup: string;
  priority: number;
  resumeSuspended: boolean;
};

function routeEventType(type: string): RouteSpec | null {
  if (type === 'source.changed') {
    return { ruleName: SOURCE_CHANGE_RULE, ruleGroup: 'work', priority: 0, resumeSuspended: false };
  }
  if (type === 'consultation.requested') {
    return { ruleName: CONSULTATION_RULE, ruleGroup: CONSULTATION_GROUP, priority: 10, resumeSuspended: true };
  }
  if (type === 'answer.verified' || type === 'evidence.ready' || type === 'draft.requested' || type === 'draft.ready') {
    return { ruleName: RESUME_RULE, ruleGroup: RESUME_RULE, priority: 10, resumeSuspended: true };
  }
  if (type.startsWith('notification.')) {
    return { ruleName: NOTIFICATION_RULE, ruleGroup: NOTIFICATION_WORKER, priority: 5, resumeSuspended: false };
  }
  if (type.startsWith('maintenance.')) {
    return { ruleName: WEEKLY_MAINTENANCE_RULE, ruleGroup: WEEKLY_MAINTENANCE_WORKER, priority: 0, resumeSuspended: false };
  }
  return null;
}

type ParsedEventMeta = {
  root: string | null;
  cause: string | null;
  generation: number | null;
  workId: string | null;
};

function parseEventDetailMeta(detail: string): ParsedEventMeta {
  try {
    const parsed = JSON.parse(detail) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const root = typeof rec.root === 'string' ? rec.root : null;
      const cause = typeof rec.cause === 'string' ? rec.cause : null;
      const generation = typeof rec.generation === 'number' && Number.isInteger(rec.generation) ? rec.generation : null;
      const workId = typeof rec.work_id === 'string' ? rec.work_id : null;
      return { root, cause, generation, workId };
    }
  } catch { /* plain text detail */ }
  return { root: null, cause: null, generation: null, workId: null };
}

function normalizeAskItem(raw: unknown): { title: string; prompt: string; options: unknown[] } {
  if (typeof raw === 'string') {
    return { title: raw.slice(0, 120) || 'Action required', prompt: raw, options: [] };
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const title = typeof rec.title === 'string' && rec.title.trim()
      ? rec.title.trim()
      : typeof rec.question === 'string' && rec.question.trim()
        ? rec.question.trim()
        : 'Action required';
    const prompt = typeof rec.prompt === 'string'
      ? rec.prompt
      : typeof rec.summary === 'string'
        ? rec.summary
        : '';
    const options = Array.isArray(rec.options) ? rec.options : [];
    return { title, prompt, options };
  }
  return { title: 'Action required', prompt: '', options: [] };
}

function optionLabelAt(optionsJson: string, choice: number): string | null {
  try {
    const options = JSON.parse(optionsJson) as unknown;
    if (!Array.isArray(options)) return null;
    const picked = options[choice] ?? options[choice - 1];
    if (typeof picked === 'string') return picked;
    if (picked && typeof picked === 'object' && !Array.isArray(picked)) {
      const rec = picked as Record<string, unknown>;
      if (typeof rec.label === 'string') return rec.label;
      if (typeof rec.title === 'string') return rec.title;
      if (typeof rec.option_id === 'string') return rec.option_id;
    }
  } catch { /* ignore */ }
  return null;
}

function mapOutcomeState(state: string): HubEventOutcome['runs'][number]['state'] {
  if (state === 'queued' || state === 'awaiting_answer') return 'queued';
  if (state === 'claimed') return 'claimed';
  if (state === 'done' || state === 'nothing' || state === 'cancelled') return state;
  return 'unknown';
}

export type EmbeddedEngineOptions = {
  db: SqliteDatabase;
  now?: () => Date;
  maxBackgroundSlots?: number;
  humanPrioritySlots?: number;
  humanPriorityThreshold?: number;
  leaseMs?: number;
  onError?: (error: unknown) => void;
};

export type EmbeddedEngine = {
  readonly passes: PassesPump;
  readonly admitter: SlotAdmitter;
  sweep(nowDate?: Date): { expiredLeases: number; firedTimers: number };
  slotUsage(): SlotUsage;
  clientForRole(role?: WorkerRoleFilter): HubClient;
  cancelRun(runId: number): boolean;
  close(): Promise<void>;
};

export function createEmbeddedEngine(options: EmbeddedEngineOptions): EmbeddedEngine {
  const { db } = options;
  const now = options.now ?? (() => new Date());
  const leaseMs = Math.max(1_000, options.leaseMs ?? 60_000);
  const admitter = createSlotAdmitter({
    maxBackgroundSlots: options.maxBackgroundSlots ?? 4,
    humanPrioritySlots: options.humanPrioritySlots ?? 1,
    humanPriorityThreshold: options.humanPriorityThreshold ?? 10,
  });

  function sweepExpiredAndTimers(nowIso: string): { expiredLeases: number; firedTimers: number } {
    const leaseRes = db.prepare(`UPDATE local_runs
      SET state = 'queued', claim_id = NULL, claim_token = NULL, lease_expires_at = NULL, updated_at = ?
      WHERE state = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`).run(nowIso, nowIso);

    const dueTimers = db.prepare(`SELECT timer_key, run_id FROM local_timers
      WHERE state = 'pending' AND fire_at <= ?`).all(nowIso) as Array<{ timer_key: string; run_id: number }>;

    let firedTimers = 0;
    for (const timer of dueTimers) {
      db.prepare(`UPDATE local_timers SET state = 'fired', updated_at = ? WHERE timer_key = ?`).run(nowIso, timer.timer_key);
      firedTimers += 1;
      const runRow = db.prepare('SELECT run_id, rule_name, subject, state, priority FROM local_runs WHERE run_id = ?')
        .get(timer.run_id) as { run_id: number; rule_name: string; subject: string; state: string; priority: number } | undefined;
      if (!runRow) continue;
      if (runRow.state === 'awaiting_answer') {
        db.prepare(`UPDATE local_runs SET state = 'queued', priority = MAX(priority, 5), updated_at = ? WHERE run_id = ?`)
          .run(nowIso, runRow.run_id);
      } else if (runRow.state === 'done' || runRow.state === 'nothing') {
        const activeKey = `${runRow.rule_name}:${runRow.subject}`;
        const conflict = db.prepare('SELECT 1 FROM local_runs WHERE active_key = ?').get(activeKey);
        if (!conflict) {
          db.prepare(`UPDATE local_runs SET state = 'queued', priority = MAX(priority, 5), updated_at = ? WHERE run_id = ?`)
            .run(nowIso, runRow.run_id);
        }
      }
    }

    return {
      expiredLeases: leaseRes.changes,
      firedTimers,
    };
  }

  const passes = createPassesPump({
    runPass: () => {
      if (!db.open) return;
      const nowIso = now().toISOString();
      withImmediateTransaction(db, () => sweepExpiredAndTimers(nowIso));
    },
    onError: options.onError,
  });

  function slotUsage(): SlotUsage {
    const threshold = admitter.humanPriorityThreshold;
    const row = db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN priority < ? THEN 1 ELSE 0 END), 0) AS bg,
      COALESCE(SUM(CASE WHEN priority >= ? THEN 1 ELSE 0 END), 0) AS hu
      FROM local_runs WHERE state = 'claimed'`).get(threshold, threshold) as { bg: number; hu: number };
    return {
      backgroundActive: row.bg,
      humanActive: row.hu,
    };
  }

  function sweep(nowDate?: Date): { expiredLeases: number; firedTimers: number } {
    const nowIso = (nowDate ?? now()).toISOString();
    return withImmediateTransaction(db, () => sweepExpiredAndTimers(nowIso));
  }

  async function postEvent(body: HubWireEvent, signal?: AbortSignal): Promise<HubEventAck> {
    signal?.throwIfAborted();
    if (body.hops > 8) {
      throw new Error('HOPS_LIMIT');
    }
    const nowIso = now().toISOString();
    const meta = parseEventDetailMeta(body.detail);
    const ack = withImmediateTransaction(db, (): HubEventAck => {
      const existing = db.prepare('SELECT seq FROM local_events WHERE event_id = ?').get(body.id) as { seq: number } | undefined;
      if (existing) {
        const existingRuns = db.prepare(`SELECT r.rule_name FROM local_run_events lre
          JOIN local_runs r ON r.run_id = lre.run_id WHERE lre.event_seq = ? ORDER BY r.run_id ASC`)
          .all(existing.seq) as Array<{ rule_name: string }>;
        return {
          event: existing.seq,
          duplicate: true,
          routed: existingRuns.map((r) => r.rule_name),
        };
      }

      const eventResult = db.prepare(`INSERT INTO local_events
        (event_id, source, type, subject, summary, detail, root, cause, generation, hops, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        body.id,
        HUB_SOURCE,
        body.type,
        body.subject,
        body.summary,
        body.detail,
        meta.root,
        meta.cause,
        meta.generation,
        body.hops,
        nowIso,
      );
      const eventSeq = Number(eventResult.lastInsertRowid);
      const spec = routeEventType(body.type);
      const routed: string[] = [];

      if (spec) {
        const activeKey = `${spec.ruleName}:${body.subject}`;
        const activeRun = db.prepare('SELECT run_id, state, priority FROM local_runs WHERE active_key = ?')
          .get(activeKey) as { run_id: number; state: string; priority: number } | undefined;
        let runId: number;
        if (activeRun) {
          runId = activeRun.run_id;
          const nextPriority = Math.max(activeRun.priority, spec.priority);
          if (activeRun.state === 'awaiting_answer' && spec.resumeSuspended) {
            db.prepare(`UPDATE local_runs SET state = 'queued', priority = ?, updated_at = ? WHERE run_id = ?`)
              .run(nextPriority, nowIso, runId);
          } else if (nextPriority !== activeRun.priority) {
            db.prepare('UPDATE local_runs SET priority = ?, updated_at = ? WHERE run_id = ?')
              .run(nextPriority, nowIso, runId);
          }
        } else {
          const runInsert = db.prepare(`INSERT INTO local_runs
            (rule_name, rule_group, priority, subject, state, payload_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)`).run(
            spec.ruleName,
            spec.ruleGroup,
            spec.priority,
            body.subject,
            body.detail || '{}',
            nowIso,
            nowIso,
          );
          runId = Number(runInsert.lastInsertRowid);
        }
        db.prepare('INSERT OR IGNORE INTO local_run_events (run_id, event_seq) VALUES (?, ?)').run(runId, eventSeq);
        routed.push(spec.ruleName);

        const traceWorkId = meta.workId ?? (meta.root && !meta.root.startsWith('consult_') ? meta.root : null);
        if (traceWorkId) {
          recordWorkCausality(db, {
            workId: traceWorkId,
            generation: meta.generation ?? 0,
            runId,
            kind: `event.${body.type}`,
            actor: 'embedded-engine',
            summary: `${body.type} routed to ${spec.ruleName}`,
            detail: { event_id: body.id, seq: eventSeq, hops: body.hops, subject: body.subject },
            createdAt: nowIso,
          });
        }
      }

      return { event: eventSeq, duplicate: false, routed };
    });

    passes.wake();
    return ack;
  }

  async function eventOutcome(event: number, signal?: AbortSignal): Promise<HubEventOutcome> {
    signal?.throwIfAborted();
    const rows = db.prepare(`SELECT r.run_id, r.rule_name, r.state
      FROM local_run_events lre
      JOIN local_runs r ON r.run_id = lre.run_id
      WHERE lre.event_seq = ?
      ORDER BY r.run_id ASC`).all(event) as Array<{ run_id: number; rule_name: string; state: string }>;
    return {
      event,
      runs: rows.map((row) => ({
        run: row.run_id,
        rule: row.rule_name,
        state: mapOutcomeState(row.state),
      })),
    };
  }

  async function state(before?: number, signal?: AbortSignal): Promise<HubStatePage> {
    signal?.throwIfAborted();
    const PAGE_LIMIT = 50;
    const seqRow = db.prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM local_events').get() as { maxSeq: number };
    const runRows = (before !== undefined
      ? db.prepare(`SELECT run_id, rule_name, state, attempts, summary, error FROM local_runs
          WHERE run_id < ? ORDER BY run_id DESC LIMIT ?`).all(before, PAGE_LIMIT + 1)
      : db.prepare(`SELECT run_id, rule_name, state, attempts, summary, error FROM local_runs
          ORDER BY run_id DESC LIMIT ?`).all(PAGE_LIMIT + 1)) as Array<{
      run_id: number;
      rule_name: string;
      state: string;
      attempts: number;
      summary: string;
      error: string;
    }>;

    const hasMore = runRows.length > PAGE_LIMIT;
    const pageRuns = hasMore ? runRows.slice(0, PAGE_LIMIT) : runRows;
    const nextBefore = hasMore && pageRuns.length > 0 ? pageRuns[pageRuns.length - 1]!.run_id : null;

    const eventStmt = db.prepare(`SELECT e.source, e.type, e.subject, e.summary, e.detail
      FROM local_run_events lre
      JOIN local_events e ON e.seq = lre.event_seq
      WHERE lre.run_id = ?
      ORDER BY e.seq ASC`);

    const runs: HubRunView[] = pageRuns.map((r) => {
      const events = (eventStmt.all(r.run_id) as Array<{
        source: string;
        type: string;
        subject: string;
        summary: string;
        detail: string;
      }>).map((ev): HubRunEventView => ({
        source: ev.source,
        type: ev.type,
        subject: ev.subject,
        summary: ev.summary,
        ...(ev.detail ? { detail: ev.detail } : {}),
      }));
      return {
        id: r.run_id,
        rule: r.rule_name,
        state: r.state,
        attempts: r.attempts,
        summary: r.summary,
        error: r.error,
        events,
      };
    });

    const cardRows = db.prepare(`SELECT card_id, title, state, choice, COALESCE(answer_text, chosen) AS answer
      FROM local_cards ORDER BY card_id DESC LIMIT 100`).all() as Array<{
      card_id: number;
      title: string;
      state: string;
      choice: number | null;
      answer: string | null;
    }>;

    const cards: HubCardView[] = cardRows.map((c) => ({
      id: c.card_id,
      title: c.title,
      state: c.state,
      choice: c.choice,
      answer: c.answer,
    }));

    return {
      seq: seqRow.maxSeq,
      runs,
      cards,
      recentCardStates: cards.map((c) => ({ id: c.id, state: c.state })),
      lines: [...ENGINE_RULE_LINES],
      hasMore,
      nextBefore,
    };
  }

  async function answer(cardId: number, body: { text: string } | { choice: number }): Promise<{ changed: boolean; state: string }> {
    const nowIso = now().toISOString();
    const res = withImmediateTransaction(db, (): { changed: boolean; state: string } => {
      const card = db.prepare('SELECT card_id, run_id, options_json, state FROM local_cards WHERE card_id = ?')
        .get(cardId) as { card_id: number; run_id: number; options_json: string; state: string } | undefined;
      if (!card) return { changed: false, state: 'missing' };
      if (card.state !== 'open') return { changed: false, state: card.state };

      let choice: number | null;
      let chosen: string | null;
      let answerText: string | null;
      if ('choice' in body) {
        choice = body.choice;
        chosen = optionLabelAt(card.options_json, body.choice) ?? String(body.choice);
        answerText = chosen;
      } else {
        choice = null;
        chosen = null;
        answerText = body.text;
      }

      db.prepare(`UPDATE local_cards
        SET state = 'answered', choice = ?, chosen = ?, answer_text = ?, answered_at = ?
        WHERE card_id = ?`).run(choice, chosen, answerText, nowIso, cardId);

      const remainingOpen = db.prepare("SELECT COUNT(*) AS n FROM local_cards WHERE run_id = ? AND state = 'open'")
        .get(card.run_id) as { n: number };
      if (remainingOpen.n === 0) {
        db.prepare(`UPDATE local_runs
          SET state = 'queued', priority = MAX(priority, 10), updated_at = ?
          WHERE run_id = ? AND state = 'awaiting_answer'`).run(nowIso, card.run_id);
      }

      return { changed: true, state: 'answered' };
    });

    if (res.changed) passes.wake();
    return res;
  }

  async function claimForRole(role: WorkerRoleFilter, claimId: string, signal?: AbortSignal): Promise<HubJob | null> {
    signal?.throwIfAborted();
    const nowDate = now();
    const nowIso = nowDate.toISOString();
    const leaseExpiresAt = new Date(nowDate.getTime() + leaseMs).toISOString();
    const allowedRules = ROLE_RULE_MAP[role];

    return withImmediateTransaction(db, (): HubJob | null => {
      sweepExpiredAndTimers(nowIso);
      const usage = slotUsage();

      let candidates: Array<{ run_id: number; rule_name: string; priority: number }>;
      if (allowedRules) {
        const placeholders = allowedRules.map(() => '?').join(', ');
        candidates = db.prepare(`SELECT run_id, rule_name, priority FROM local_runs
          WHERE state = 'queued' AND rule_name IN (${placeholders})
          ORDER BY priority DESC, run_id ASC`).all(...allowedRules) as Array<{ run_id: number; rule_name: string; priority: number }>;
      } else {
        candidates = db.prepare(`SELECT run_id, rule_name, priority FROM local_runs
          WHERE state = 'queued' ORDER BY priority DESC, run_id ASC`).all() as Array<{ run_id: number; rule_name: string; priority: number }>;
      }

      const selected = candidates.find((c) => admitter.canAdmit(c.priority, usage));
      if (!selected) return null;

      const token = randomUUID();
      const updated = db.prepare(`UPDATE local_runs
        SET state = 'claimed', claim_id = ?, claim_token = ?, lease_expires_at = ?, attempts = attempts + 1, updated_at = ?
        WHERE run_id = ? AND state = 'queued'`).run(claimId, token, leaseExpiresAt, nowIso, selected.run_id);
      if (updated.changes !== 1) return null;

      const eventRows = db.prepare(`SELECT e.event_id, e.source, e.type, e.subject, e.summary, e.detail
        FROM local_run_events lre
        JOIN local_events e ON e.seq = lre.event_seq
        WHERE lre.run_id = ?
        ORDER BY e.seq ASC`).all(selected.run_id) as Array<{
        event_id: string;
        source: string;
        type: string;
        subject: string;
        summary: string;
        detail: string;
      }>;

      const cardAnswers = db.prepare(`SELECT card_id, choice, chosen, answer_text
        FROM local_cards WHERE run_id = ? AND state = 'answered' ORDER BY card_id ASC`).all(selected.run_id) as Array<{
        card_id: number;
        choice: number | null;
        chosen: string | null;
        answer_text: string | null;
      }>;

      const timerRows = db.prepare(`SELECT timer_key, about, fire_at
        FROM local_timers WHERE run_id = ? AND state IN ('pending', 'fired') ORDER BY fire_at ASC`).all(selected.run_id) as Array<{
        timer_key: string;
        about: string;
        fire_at: string;
      }>;

      const answers: HubAnswerView[] = cardAnswers.map((a) => ({
        card: a.card_id,
        choice: a.choice,
        chosen: a.chosen,
        text: a.answer_text,
      }));

      return {
        run: selected.run_id,
        token,
        rule: { name: selected.rule_name },
        context: {
          answers,
          events: eventRows.map((ev) => ({
            id: ev.event_id,
            source: ev.source,
            type: ev.type,
            subject: ev.subject,
            summary: ev.summary,
            ...(ev.detail ? { detail: ev.detail } : {}),
          })),
          timers: timerRows.map((t) => ({ key: t.timer_key, about: t.about, at: t.fire_at })),
        },
      };
    });
  }

  async function heartbeat(claimId: string, run: number, signal?: AbortSignal): Promise<number[]> {
    signal?.throwIfAborted();
    const nowDate = now();
    const nowIso = nowDate.toISOString();
    const nextExpiry = new Date(nowDate.getTime() + leaseMs).toISOString();
    return withImmediateTransaction(db, (): number[] => {
      db.prepare(`UPDATE local_runs SET lease_expires_at = ?, updated_at = ?
        WHERE run_id = ? AND state = 'claimed' AND claim_id = ?`).run(nextExpiry, nowIso, run, claimId);
      const row = db.prepare('SELECT state FROM local_runs WHERE run_id = ?').get(run) as { state: string } | undefined;
      return row?.state === 'cancelled' ? [run] : [];
    });
  }

  async function result(
    run: number,
    token: string,
    body: {
      outcome: 'done' | 'nothing' | 'failed' | 'cancelled';
      summary?: string;
      error?: string;
      ask?: unknown[];
      later?: Array<{ key: string; about: string; at: string } | { key: string; cancel: true }>;
    },
    signal?: AbortSignal,
  ): Promise<{ rejected: unknown[] }> {
    signal?.throwIfAborted();
    const nowIso = now().toISOString();
    const rejected: unknown[] = [];

    withImmediateTransaction(db, () => {
      const row = db.prepare('SELECT run_id, rule_name, subject, state, claim_token, payload_json FROM local_runs WHERE run_id = ?')
        .get(run) as {
        run_id: number;
        rule_name: string;
        subject: string;
        state: string;
        claim_token: string | null;
        payload_json: string;
      } | undefined;
      if (!row || row.state !== 'claimed' || row.claim_token !== token) {
        rejected.push({ run, reason: 'invalid_claim_token' });
        return;
      }

      if (Array.isArray(body.later)) {
        for (const item of body.later) {
          if ('cancel' in item && item.cancel) {
            db.prepare(`UPDATE local_timers SET state = 'cancelled', updated_at = ? WHERE timer_key = ?`).run(nowIso, item.key);
          } else if ('at' in item) {
            db.prepare(`INSERT INTO local_timers (timer_key, run_id, about, fire_at, state, created_at, updated_at)
              VALUES (?, ?, ?, ?, 'pending', ?, ?)
              ON CONFLICT(timer_key) DO UPDATE SET
                run_id = excluded.run_id,
                about = excluded.about,
                fire_at = excluded.fire_at,
                state = 'pending',
                updated_at = excluded.updated_at`).run(item.key, run, item.about, item.at, nowIso, nowIso);
          }
        }
      }

      const asks = Array.isArray(body.ask) ? body.ask : [];
      if (asks.length > 0) {
        for (const rawAsk of asks) {
          const normalized = normalizeAskItem(rawAsk);
          db.prepare(`INSERT INTO local_cards (run_id, title, prompt, options_json, state, created_at)
            VALUES (?, ?, ?, ?, 'open', ?)`).run(run, normalized.title, normalized.prompt, JSON.stringify(normalized.options), nowIso);
        }
        db.prepare(`UPDATE local_runs
          SET state = 'awaiting_answer', claim_id = NULL, claim_token = NULL, lease_expires_at = NULL,
              summary = ?, error = ?, updated_at = ?
          WHERE run_id = ?`).run(body.summary ?? '', body.error ?? '', nowIso, run);
      } else {
        db.prepare(`UPDATE local_runs
          SET state = ?, claim_id = NULL, claim_token = NULL, lease_expires_at = NULL,
              summary = ?, error = ?, updated_at = ?
          WHERE run_id = ?`).run(body.outcome, body.summary ?? '', body.error ?? '', nowIso, run);
      }

      const meta = parseEventDetailMeta(row.payload_json);
      const traceWorkId = meta.workId ?? (meta.root && !meta.root.startsWith('consult_') ? meta.root : null);
      if (traceWorkId) {
        recordWorkCausality(db, {
          workId: traceWorkId,
          generation: meta.generation ?? 0,
          runId: run,
          kind: asks.length > 0 ? 'run.awaiting_answer' : `run.${body.outcome}`,
          actor: row.rule_name,
          summary: body.error || body.summary || `${row.rule_name} -> ${asks.length > 0 ? 'awaiting_answer' : body.outcome}`,
          detail: { run_id: run, outcome: body.outcome, asked: asks.length },
          createdAt: nowIso,
        });
      }
    });

    passes.wake();
    return { rejected };
  }

  function cancelRun(runId: number): boolean {
    const nowIso = now().toISOString();
    const changed = withImmediateTransaction(db, () => {
      const res = db.prepare(`UPDATE local_runs
        SET state = 'cancelled', claim_id = NULL, claim_token = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE run_id = ? AND state IN ('queued', 'claimed', 'awaiting_answer')`).run(nowIso, runId);
      db.prepare(`UPDATE local_cards SET state = 'cancelled', answered_at = ?
        WHERE run_id = ? AND state = 'open'`).run(nowIso, runId);
      db.prepare(`UPDATE local_timers SET state = 'cancelled', updated_at = ?
        WHERE run_id = ? AND state = 'pending'`).run(nowIso, runId);
      return res.changes === 1;
    });
    if (changed) passes.wake();
    return changed;
  }

  function clientForRole(role: WorkerRoleFilter = 'all'): HubClient {
    return {
      health: async () => ({ ok: true, commit: PINNED_HUB_COMMIT }),
      postEvent,
      eventOutcome,
      state,
      answer,
      claim: (claimId, signal) => claimForRole(role, claimId, signal),
      heartbeat,
      result,
    };
  }

  async function close(): Promise<void> {
    await passes.flush();
    passes.stop();
  }

  return {
    passes,
    admitter,
    sweep,
    slotUsage,
    clientForRole,
    cancelRun,
    close,
  };
}

export type EmbeddedHubOptions = {
  databasePath: string;
  now?: () => Date;
  maxBackgroundSlots?: number;
  humanPrioritySlots?: number;
  leaseMs?: number;
  onError?: (error: unknown) => void;
};

/**
 * Starts the zero-external-process embedded Hub backed directly by the unified `patrick.db`
 * SQLite database, preserving the full 8-method `HubClient` contract.
 */
export function createEmbeddedHub(options: EmbeddedHubOptions): LocalHubHandle {
  const db = openDatabase(options.databasePath);
  const engine = createEmbeddedEngine({
    db,
    now: options.now,
    maxBackgroundSlots: options.maxBackgroundSlots,
    humanPrioritySlots: options.humanPrioritySlots,
    leaseMs: options.leaseMs,
    onError: options.onError,
  });

  const keys: LocalHubRoleKeys = {
    owner: 'embedded-owner',
    worker: 'embedded-worker',
    source: 'embedded-source',
    nativeWork: NATIVE_WORK_WORKER,
    consultationWorker: CONSULTATION_WORKER,
    notificationWorker: NOTIFICATION_WORKER,
    weeklyMaintenance: WEEKLY_MAINTENANCE_WORKER,
  };

  let closed: Promise<void> | undefined;
  return {
    mode: 'embedded',
    baseUrl: 'embedded://patrick.db',
    commit: PINNED_HUB_COMMIT,
    home: null,
    source: null,
    keys,
    client: engine.clientForRole('all'),
    nativeWorkClient: engine.clientForRole('native-work'),
    consultationClient: engine.clientForRole('consultation'),
    notificationClient: engine.clientForRole('notifications'),
    weeklyMaintenanceClient: engine.clientForRole('weekly-maintenance'),
    close: () => (closed ??= (async () => {
      await engine.close();
      if (db.open) db.close();
    })()),
  };
}
