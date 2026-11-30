import { withImmediateTransaction, type SqliteDatabase } from '@patrick/storage';
import { canonical, digest } from './files.js';
import { requireRecoverySchema } from './restore.js';
import type { WithdrawalEntry, WithdrawalHead } from './types.js';

type WithdrawalRow = {
  event_id: string; target_kind: string; target_id: string; target_version: number; epoch: number; reason: string; created_at: string;
};

export function withdrawalEntryHash(entry: Omit<WithdrawalEntry, 'hash'>): string {
  return digest(canonical(entry));
}

export function verifyWithdrawalChain(domain: string, entries: readonly WithdrawalEntry[], expected: WithdrawalHead): boolean {
  let head = { seq: 0, hash: digest('') };
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.domain !== domain || entry.seq !== head.seq + 1 || entry.previousHash !== head.hash || !entry.writerEpoch
      || seen.has(entry.event.eventId) || !Number.isSafeInteger(entry.event.epoch) || entry.event.epoch < 1) return false;
    const { hash, ...payload } = entry;
    if (hash !== withdrawalEntryHash(payload)) return false;
    seen.add(entry.event.eventId);
    head = { seq: entry.seq, hash };
  }
  return head.seq === expected.seq && head.hash === expected.hash;
}

/** A single machine protects pending withdrawals in its own hash chain.
 * There is no second host to witness or replicate the journal.
 */
export function createRecoveryWithdrawalJournal(options: { database: SqliteDatabase; now?: () => Date }) {
  return {
    async protectPending(domain: string, writerEpoch: string): Promise<'protected'> {
      return protectLocalPendingWithdrawals(options.database, domain, writerEpoch, options.now?.());
    },
  };
}

export function protectLocalPendingWithdrawals(
  db: SqliteDatabase, domain: string, writerEpoch: string, now = new Date(),
): 'protected' {
  requireRecoverySchema(db);
  return withImmediateTransaction(db, () => {
    const pending = db.prepare(`SELECT e.* FROM recovery_withdrawal_pending p
      JOIN withdrawal_events e ON e.event_id=p.event_id WHERE e.data_domain=? ORDER BY e.epoch,e.event_id`).all(domain) as WithdrawalRow[];
    for (const event of pending) {
      const existing = db.prepare(`SELECT writer_epoch FROM recovery_withdrawal_log
        WHERE data_domain=? AND json_extract(event_json,'$.eventId')=?`).get(domain, event.event_id) as { writer_epoch: string } | undefined;
      if (existing) {
        if (existing.writer_epoch !== writerEpoch) throw new Error('RECOVERY_WITHDRAWAL_WRITER_MISMATCH');
        continue;
      }
      const previous = db.prepare('SELECT sequence,entry_hash FROM recovery_withdrawal_log WHERE data_domain=? ORDER BY sequence DESC LIMIT 1').get(domain) as
        { sequence: number; entry_hash: string } | undefined;
      const payload: Omit<WithdrawalEntry, 'hash'> = {
        domain, seq: (previous?.sequence ?? 0) + 1, writerEpoch, previousHash: previous?.entry_hash ?? digest(''),
        event: { eventId: event.event_id, targetKind: event.target_kind, targetId: event.target_id, targetVersion: event.target_version,
          epoch: event.epoch, reason: event.reason, createdAt: event.created_at },
      };
      db.prepare('INSERT INTO recovery_withdrawal_log VALUES (?,?,?,?,?,?,?)').run(
        domain, payload.seq, writerEpoch, payload.previousHash, withdrawalEntryHash(payload), canonical(payload.event), 'protected',
      );
      db.prepare('DELETE FROM recovery_withdrawal_pending WHERE event_id=?').run(event.event_id);
    }
    if (db.prepare('SELECT event_id FROM recovery_withdrawal_pending WHERE data_domain=? LIMIT 1').get(domain)) {
      throw new Error('RECOVERY_WITHDRAWAL_PENDING');
    }
    db.prepare(`UPDATE recovery_domain_gates SET status='blocked',reason='withdrawal_recorded_requires_admission',updated_at=?
      WHERE data_domain=? AND status='protection_pending'`).run(now.toISOString(), domain);
    return 'protected';
  });
}
