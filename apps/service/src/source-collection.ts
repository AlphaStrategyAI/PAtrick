import { createTaskLifetime } from './lifecycle.js';
import { randomUUID } from 'node:crypto';
import { directoryReaderCapability, type SourceRegistry } from '@patrick/integrations/sources/registry';
import { recoveryWriteAllowed, withImmediateTransaction, type SqliteDatabase } from '@patrick/storage';

type Candidate = {
  source_id: string; config_revision: number; frequency: string; account_id: string; data_domain: string;
  connector_type: string; normalized_target: string; physical_root: string; scope_json: string;
};
type Claim = Candidate & { token: string };
const leaseMs = 45_000;
const min = 60_000;
const defaultDirectoryPollMs = 30_000;
const defaultRemotePollMs = 15 * min;
const interval: Record<string, number> = { poll: defaultRemotePollMs, '30m': 30 * min, '1h': 60 * min, '6h': 360 * min, '24h': 1440 * min };

export type SourceConnectorType = 'directory' | 'github' | 'rss' | 'webpage';
const ALL_CONNECTORS: readonly SourceConnectorType[] = ['directory', 'github', 'rss', 'webpage'];

export type HttpCollectionWorkerOptions = { signal: AbortSignal; pollMs?: number; onError?: (error: unknown) => void };

export type SourceCollectionWorkerOptions = {
  db: SqliteDatabase;
  registry: SourceRegistry;
  now?: () => Date;
  signal?: AbortSignal;
  pollMs?: number;
  connectors?: readonly SourceConnectorType[];
  directoryPollMs?: number;
  remotePollMs?: number;
  onError?: (error: unknown) => void;
};

/** Computes the next collection delay for a connector and configured frequency. */
export function sourceCollectionIntervalMs(
  connectorType: string,
  frequency: string,
  overrides?: { directoryPollMs?: number; remotePollMs?: number },
): number {
  const dirPoll = overrides?.directoryPollMs ?? defaultDirectoryPollMs;
  const remotePoll = overrides?.remotePollMs ?? defaultRemotePollMs;
  if (frequency === 'poll') {
    return connectorType === 'directory' ? dirPoll : remotePoll;
  }
  return interval[frequency] ?? (connectorType === 'directory' ? dirPoll : remotePoll);
}

export function createHttpCollectionWorker(db: SqliteDatabase, registry: SourceRegistry, now: () => Date, options: HttpCollectionWorkerOptions) {
  const lifetime = createTaskLifetime(options.signal);
  const signal = lifetime.signal;
  const { onError } = options;
  const pollMs = options.pollMs ?? 5_000;
  if (!Number.isSafeInteger(pollMs) || pollMs < 100 || pollMs > 60_000) throw new Error('SOURCE_WORKER_POLL_INVALID');
  let running = false;
  let started = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function claim(): Claim | undefined {
    const at = now();
    const stamp = at.toISOString();
    return withImmediateTransaction(db, () => {
      const candidates = db.prepare(`SELECT c.source_id,c.config_revision,c.frequency,c.account_id,c.data_domain,
        c.connector_type,c.normalized_target,c.physical_root,c.scope_json FROM source_configs c
        LEFT JOIN http_source_schedule s USING(source_id)
        WHERE c.connector_type IN ('rss','webpage') AND c.enabled=1 AND c.status='enabled'
        AND (s.lease_until IS NULL OR s.lease_until<=?)
        AND (s.source_id IS NULL OR s.config_revision<>c.config_revision OR s.next_at<=?)
        ORDER BY CASE WHEN s.config_revision=c.config_revision THEN s.next_at ELSE c.updated_at END,c.source_id`)
        .iterate(stamp, stamp) as IterableIterator<Candidate>;
      let row: Candidate | undefined;
      for (const candidate of candidates) {
        if (recoveryWriteAllowed(db, candidate.data_domain)) { row = candidate; break; }
      }
      if (!row) return;
      const token = randomUUID();
      db.prepare(`INSERT INTO http_source_schedule(source_id,config_revision,lease_token,lease_until,next_at)
        VALUES (?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET config_revision=excluded.config_revision,
        lease_token=excluded.lease_token,lease_until=excluded.lease_until,next_at=excluded.next_at`)
        .run(row.source_id, row.config_revision, token, new Date(+at + leaseMs).toISOString(), stamp);
      return { ...row, token };
    });
  }

  async function runTick() {
    if (running || signal.aborted) return false;
    running = true;
    try {
      const work = claim();
      if (!work) return false;
      const isLive = () => {
        if (signal.aborted) return false;
        const current = db.prepare(`SELECT c.data_domain FROM http_source_schedule s
          JOIN source_configs c USING(source_id)
          WHERE s.source_id=? AND s.config_revision=? AND s.lease_token=? AND s.lease_until>?
            AND c.config_revision=s.config_revision AND c.enabled=1 AND c.status='enabled'
            AND c.account_id=? AND c.data_domain=? AND c.connector_type=? AND c.normalized_target=?
            AND c.physical_root=? AND c.scope_json=? AND c.frequency=?`)
          .get(work.source_id, work.config_revision, work.token, now().toISOString(),
            work.account_id, work.data_domain, work.connector_type, work.normalized_target,
            work.physical_root, work.scope_json, work.frequency) as { data_domain: string } | undefined;
        return Boolean(current && recoveryWriteAllowed(db, current.data_domain));
      };
      try {
        await registry.collectSource(work.source_id, work.config_revision, { isLive, signal, trackAsync: lifetime.track });
      } finally {
        const nextAt = new Date(+now() + (signal.aborted ? 0 : interval[work.frequency] ?? interval.poll)).toISOString();
        withImmediateTransaction(db, () => {
          db.prepare(`UPDATE http_source_schedule SET lease_token=NULL,lease_until=NULL,next_at=?
            WHERE source_id=? AND config_revision=? AND lease_token=?`).run(nextAt, work.source_id, work.config_revision, work.token);
        });
      }
      return true;
    } finally { running = false; }
  }

  function tick() { return lifetime.run(runTick); }

  function start() {
    if (signal.aborted || started) return;
    started = true;
    signal.addEventListener('abort', () => { if (timer) clearTimeout(timer); }, { once: true });
    const schedule = () => {
      if (signal.aborted) return;
      timer = setTimeout(() => {
        void tick().catch((error: unknown) => {
          try { onError?.(error); } catch { /* Observer cannot stop scheduled reconciliation. */ }
        }).finally(schedule);
      }, pollMs);
      timer.unref();
    };
    schedule();
  }
  return { start, tick, stop: lifetime.stop, join: lifetime.join, errors: lifetime.errors, get active() { return lifetime.active; } };
}

/** Unified background collector polling all enabled source connectors (`directory`, `github`, `rss`, `webpage`)
 * with durable lease tracking in `source_schedule` (falling back to `http_source_schedule` on legacy schemas). */
export function createSourceCollectionWorker(options: SourceCollectionWorkerOptions) {
  const { db, registry, onError } = options;
  const now = options.now ?? (() => new Date());
  const lifetime = createTaskLifetime(options.signal);
  const signal = lifetime.signal;
  const pollMs = options.pollMs ?? 5_000;
  if (!Number.isSafeInteger(pollMs) || pollMs < 50 || pollMs > 60_000) throw new Error('SOURCE_WORKER_POLL_INVALID');
  const connectors = [...new Set(options.connectors ?? ALL_CONNECTORS)];
  if (connectors.length === 0 || connectors.some((value) => !ALL_CONNECTORS.includes(value))) {
    throw new Error('SOURCE_WORKER_CONNECTORS_INVALID');
  }
  const hasUnifiedSchedule = Boolean(
    db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'source_schedule'").get(),
  );
  const effectiveConnectors = hasUnifiedSchedule
    ? connectors
    : connectors.filter((value) => value === 'rss' || value === 'webpage');
  const placeholders = effectiveConnectors.map(() => '?').join(',');
  const intervalOverrides = { directoryPollMs: options.directoryPollMs, remotePollMs: options.remotePollMs };

  let running = false;
  let started = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function claim(): Claim | undefined {
    if (effectiveConnectors.length === 0) return undefined;
    const at = now();
    const stamp = at.toISOString();
    const leaseUntil = new Date(+at + leaseMs).toISOString();
    return withImmediateTransaction(db, () => {
      const table = hasUnifiedSchedule ? 'source_schedule' : 'http_source_schedule';
      const candidates = db.prepare(`SELECT c.source_id,c.config_revision,c.frequency,c.account_id,c.data_domain,
        c.connector_type,c.normalized_target,c.physical_root,c.scope_json FROM source_configs c
        LEFT JOIN ${table} s USING(source_id)
        WHERE c.connector_type IN (${placeholders}) AND c.enabled=1 AND c.status='enabled'
        AND (s.lease_until IS NULL OR s.lease_until<=?)
        AND (s.source_id IS NULL OR s.config_revision<>c.config_revision OR s.next_at<=?)
        ORDER BY CASE WHEN s.config_revision=c.config_revision THEN s.next_at ELSE c.updated_at END,c.source_id`)
        .iterate(...effectiveConnectors, stamp, stamp) as IterableIterator<Candidate>;
      let row: Candidate | undefined;
      for (const candidate of candidates) {
        if (candidate.connector_type === 'directory' && directoryReaderCapability.state !== 'available') continue;
        if (recoveryWriteAllowed(db, candidate.data_domain)) { row = candidate; break; }
      }
      if (!row) return;
      const token = randomUUID();
      if (hasUnifiedSchedule) {
        db.prepare(`INSERT INTO source_schedule(
          source_id,account_id,data_domain,connector_type,config_revision,lease_token,lease_until,next_at,updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(source_id) DO UPDATE SET
          account_id=excluded.account_id,
          data_domain=excluded.data_domain,
          connector_type=excluded.connector_type,
          config_revision=excluded.config_revision,
          lease_token=excluded.lease_token,
          lease_until=excluded.lease_until,
          next_at=excluded.next_at,
          updated_at=excluded.updated_at`).run(
          row.source_id,
          row.account_id,
          row.data_domain,
          row.connector_type,
          row.config_revision,
          token,
          leaseUntil,
          stamp,
          stamp,
        );
      } else {
        db.prepare(`INSERT INTO http_source_schedule(source_id,config_revision,lease_token,lease_until,next_at)
          VALUES (?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET config_revision=excluded.config_revision,
          lease_token=excluded.lease_token,lease_until=excluded.lease_until,next_at=excluded.next_at`)
          .run(row.source_id, row.config_revision, token, leaseUntil, stamp);
      }
      return { ...row, token };
    });
  }

  async function runTick() {
    if (running || signal.aborted) return false;
    running = true;
    try {
      const work = claim();
      if (!work) return false;
      const table = hasUnifiedSchedule ? 'source_schedule' : 'http_source_schedule';
      const isLive = () => {
        if (signal.aborted) return false;
        const current = db.prepare(`SELECT c.data_domain FROM ${table} s
          JOIN source_configs c USING(source_id)
          WHERE s.source_id=? AND s.config_revision=? AND s.lease_token=? AND s.lease_until>?
            AND c.config_revision=s.config_revision AND c.enabled=1 AND c.status='enabled'
            AND c.account_id=? AND c.data_domain=? AND c.connector_type=? AND c.normalized_target=?
            AND c.physical_root=? AND c.scope_json=? AND c.frequency=?`)
          .get(work.source_id, work.config_revision, work.token, now().toISOString(),
            work.account_id, work.data_domain, work.connector_type, work.normalized_target,
            work.physical_root, work.scope_json, work.frequency) as { data_domain: string } | undefined;
        return Boolean(current && recoveryWriteAllowed(db, current.data_domain));
      };
      try {
        await registry.collectSource(work.source_id, work.config_revision, { isLive, signal, trackAsync: lifetime.track });
      } finally {
        const finishedAt = now();
        const delayMs = signal.aborted ? 0 : sourceCollectionIntervalMs(work.connector_type, work.frequency, intervalOverrides);
        const nextAt = new Date(+finishedAt + delayMs).toISOString();
        const updatedAt = finishedAt.toISOString();
        withImmediateTransaction(db, () => {
          if (hasUnifiedSchedule) {
            db.prepare(`UPDATE source_schedule SET lease_token=NULL,lease_until=NULL,next_at=?,updated_at=?
              WHERE source_id=? AND config_revision=? AND lease_token=?`)
              .run(nextAt, updatedAt, work.source_id, work.config_revision, work.token);
          } else {
            db.prepare(`UPDATE http_source_schedule SET lease_token=NULL,lease_until=NULL,next_at=?
              WHERE source_id=? AND config_revision=? AND lease_token=?`)
              .run(nextAt, work.source_id, work.config_revision, work.token);
          }
        });
      }
      return true;
    } finally { running = false; }
  }

  function tick() { return lifetime.run(runTick); }

  function start() {
    if (signal.aborted || started) return;
    started = true;
    signal.addEventListener('abort', () => { if (timer) clearTimeout(timer); }, { once: true });
    const schedule = () => {
      if (signal.aborted) return;
      timer = setTimeout(() => {
        void tick().catch((error: unknown) => {
          try { onError?.(error); } catch { /* Observer cannot stop scheduled reconciliation. */ }
        }).finally(schedule);
      }, pollMs);
      timer.unref();
    };
    schedule();
  }

  return {
    start,
    tick,
    stop: lifetime.stop,
    join: lifetime.join,
    errors: lifetime.errors,
    get active() { return lifetime.active; },
  };
}
