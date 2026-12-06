import { withImmediateTransaction, type SqliteDatabase } from '@patrick/storage';
import type { StopReport } from '../../../packages/domain/src/work-control.js';
import type { StopWorkResult } from './work-orchestrator.js';
import type { WorkStopRequest, WorkStopSupervisor } from './work-stop.js';

export type LocalWorkStopOptions = {
  db: SqliteDatabase;
  now?: () => Date;
  /** The running orchestrator. Its stopWork aborts in-flight AI requests and stops every child process tree. */
  orchestrator: { stopWork(workId: string, generation: number): Promise<StopWorkResult> };
  signal?: AbortSignal;
};

type IntentRow = { intent_id: string; status: string | null; dispatches: number };

/** Settles the PR effects of a stopped work item.
 *
 * An intent that never reached GitHub (no dispatch row, receipt still pending) is blocked, so it can
 * never be sent later. An intent with a dispatch already in flight, or whose outcome is unknown,
 * stays unreconciled: the stop stays in `processing` until the delivery service observes the remote
 * result. Verified, blocked and conflict receipts need no further work.
 */
export function reconcileStoppedEffects(db: SqliteDatabase, request: WorkStopRequest, now: () => Date): boolean {
  return withImmediateTransaction(db, () => {
    const intents = db.prepare(`SELECT i.intent_id, r.status,
        (SELECT COUNT(*) FROM effect_dispatches d WHERE d.intent_id = i.intent_id) AS dispatches
      FROM effect_intents i LEFT JOIN effect_receipts r ON r.intent_id = i.intent_id
      WHERE i.account_id = ? AND i.data_domain = ? AND i.work_id = ? AND i.generation = ?`)
      .all(request.accountId, request.dataDomain, request.workId, request.generation) as IntentRow[];
    let reconciled = true;
    const stamped = now().toISOString();
    for (const intent of intents) {
      if (intent.status === 'verified' || intent.status === 'blocked' || intent.status === 'conflict') continue;
      if (intent.dispatches === 0 && (intent.status === 'pending' || intent.status === null)) {
        if (intent.status === null) {
          db.prepare(`INSERT INTO effect_receipts (intent_id, status, reason, updated_at) VALUES (?, 'blocked', 'work_stopped', ?)`)
            .run(intent.intent_id, stamped);
        } else {
          db.prepare(`UPDATE effect_receipts SET status = 'blocked', reason = 'work_stopped', updated_at = ?
            WHERE intent_id = ? AND status = 'pending'`).run(stamped, intent.intent_id);
        }
        continue;
      }
      reconciled = false;
    }
    return reconciled;
  });
}

/** Wires the Stop control on /work/:id to the local orchestrator.
 *
 * A repeated delivery of the same stop event re-runs the same idempotent steps, so the supervisor
 * can safely be retried until the process tree is gone and the effects are settled.
 */
export function createLocalWorkStopSupervisor(options: LocalWorkStopOptions): WorkStopSupervisor {
  const now = options.now ?? (() => new Date());
  return {
    signal: options.signal,
    async reconcile(request, signal): Promise<StopReport | null> {
      signal.throwIfAborted();
      const stopped = await options.orchestrator.stopWork(request.workId, request.generation);
      signal.throwIfAborted();
      return {
        process_tree_stopped: stopped.processTreeStopped,
        effects_reconciled: reconcileStoppedEffects(options.db, request, now),
      };
    },
  };
}
