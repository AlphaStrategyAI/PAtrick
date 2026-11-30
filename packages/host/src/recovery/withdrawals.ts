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
  const db = options.database;
  const now = options.now ?? (() => new Date());
  return {
    async protectPending(domain: string, writerEpoch: string): Promise<'protected'> {
      requireRecoverySchema(db);
      const pending = db.prepare(`SELECT e.* FROM recovery_withdrawal_pending p
        JOIN withdrawal_events e ON e.event_id=p.event_id WHERE e.data_domain=? ORDER BY e.epoch,e.event_id`).all(domain) as WithdrawalRow[];
      for (const event of pending) {
        const entry = withImmediateTransaction(db, () => {
          const existing = db.prepare(`SELECT sequence,writer_epoch,previous_hash,entry_hash,event_json FROM recovery_withdrawal_log
            WHERE data_domain=? AND json_extract(event_json,'$.eventId')=?`).get(domain, event.event_id) as {
            sequence: number; writer_epoch: string; previous_hash: string; entry_hash: string; event_json: string;
          } | undefined;
          if (existing) {
            if (existing.writer_epoch !== writerEpoch) throw new Error('RECOVERY_WITHDRAWAL_WRITER_MISMATCH');
            return {
              domain, seq: existing.sequence, writerEpoch: existing.writer_epoch, previousHash: existing.previous_hash,
              hash: existing.entry_hash, event: JSON.parse(existing.event_json) as WithdrawalEntry['event'],
            };
          }
          const previous = db.prepare('SELECT sequence,entry_hash FROM recovery_withdrawal_log WHERE data_domain=? ORDER BY sequence DESC LIMIT 1').get(domain) as
            { sequence: number; entry_hash: string } | undefined;
          const payload: Omit<WithdrawalEntry, 'hash'> = {
            domain, seq: (previous?.sequence ?? 0) + 1, writerEpoch, previousHash: previous?.entry_hash ?? digest(''),
            event: { eventId: event.event_id, targetKind: event.target_kind, targetId: event.target_id, targetVersion: event.target_version,
              epoch: event.epoch, reason: event.reason, createdAt: event.created_at },
          };
          const result = { ...payload, hash: withdrawalEntryHash(payload) };
          db.prepare('INSERT INTO recovery_withdrawal_log VALUES (?,?,?,?,?,?,?)').run(
            domain, result.seq, writerEpoch, result.previousHash, result.hash, canonical(result.event), 'protected',
          );
          db.prepare('DELETE FROM recovery_withdrawal_pending WHERE event_id=?').run(event.event_id);
          return result;
        });
        if (entry.writerEpoch !== writerEpoch) throw new Error('RECOVERY_WITHDRAWAL_WRITER_MISMATCH');
      }
      const remaining = db.prepare('SELECT event_id FROM recovery_withdrawal_pending WHERE data_domain=? LIMIT 1').get(domain);
      if (remaining) throw new Error('RECOVERY_WITHDRAWAL_PENDING');
      db.prepare(`UPDATE recovery_domain_gates SET status='blocked',reason='withdrawal_recorded_requires_admission',updated_at=?
        WHERE data_domain=? AND status='protection_pending'`).run(now().toISOString(), domain);
      return 'protected';
    },
  };
}
