import { withDeferredTransaction, withImmediateTransaction, type SqliteDatabase } from '@patrick/storage';
import { canonical, digest } from './files.js';
import { requireRecoverySchema } from './restore.js';
import type { WithdrawalEntry, WithdrawalHead } from './types.js';

type WithdrawalRow = {
  event_id: string; target_kind: string; target_id: string; target_version: number; epoch: number; reason: string; created_at: string;
};

export type LocalWithdrawalJournal = Readonly<{ head: WithdrawalHead; entries: readonly WithdrawalEntry[] }>;

export function sameWithdrawalHead(left: WithdrawalHead, right: WithdrawalHead): boolean {
  return left.seq === right.seq && left.hash === right.hash;
}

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
  return sameWithdrawalHead(head, expected);
}

export function readLocalWithdrawalJournal(db: SqliteDatabase, domain: string): LocalWithdrawalJournal | undefined {
  return withDeferredTransaction(db, () => {
    if (db.prepare('SELECT 1 FROM recovery_withdrawal_pending WHERE data_domain=? LIMIT 1').get(domain)) return undefined;
    const rows = db.prepare(`SELECT sequence,writer_epoch,previous_hash,entry_hash,event_json,protection
      FROM recovery_withdrawal_log WHERE data_domain=? ORDER BY sequence`).all(domain) as Array<{
      sequence: number; writer_epoch: string; previous_hash: string; entry_hash: string; event_json: string; protection: string;
    }>;
    if (rows.some(row => row.protection !== 'protected')) return undefined;
    const entries: WithdrawalEntry[] = rows.map(row => ({
      domain, seq: row.sequence, writerEpoch: row.writer_epoch, previousHash: row.previous_hash,
      hash: row.entry_hash, event: JSON.parse(row.event_json) as WithdrawalEntry['event'],
    }));
    const last = entries.at(-1);
    const head = last ? { seq: last.seq, hash: last.hash } : { seq: 0, hash: digest('') };
    if (!verifyWithdrawalChain(domain, entries, head)) return undefined;
    const events = db.prepare('SELECT * FROM withdrawal_events WHERE data_domain=?').all(domain) as WithdrawalRow[];
    const logged = new Map(entries.map(entry => [entry.event.eventId, entry.event]));
    const complete = entries.length === events.length && events.every(row => {
      const event = logged.get(row.event_id);
      return event && event.targetKind === row.target_kind && event.targetId === row.target_id
        && event.targetVersion === row.target_version && event.epoch === row.epoch && event.reason === row.reason
        && event.createdAt === row.created_at;
    });
    return complete ? { head, entries } : undefined;
  });
}

export function replayLocalWithdrawalTail(db: SqliteDatabase, domain: string, prefix: WithdrawalHead,
  journal: LocalWithdrawalJournal): void {
  const prefixHash = prefix.seq === 0 ? digest('') : journal.entries[prefix.seq - 1]?.hash;
  if (!verifyWithdrawalChain(domain, journal.entries, journal.head) || prefixHash !== prefix.hash) {
    throw new Error('RECOVERY_WITHDRAWAL_HISTORY_MISMATCH');
  }
  withImmediateTransaction(db, () => {
    const current = readLocalWithdrawalJournal(db, domain);
    if (!current || !sameWithdrawalHead(current.head, prefix)) throw new Error('RECOVERY_WITHDRAWAL_HISTORY_MISMATCH');
    for (const entry of journal.entries.slice(prefix.seq)) {
      const event = entry.event;
      db.prepare('INSERT INTO withdrawal_events VALUES (?,?,?,?,?,?,?,?)').run(
        event.eventId, domain, event.targetKind, event.targetId, event.targetVersion, event.epoch, event.reason, event.createdAt,
      );
      db.prepare('INSERT INTO recovery_withdrawal_log VALUES (?,?,?,?,?,?,?)').run(
        domain, entry.seq, entry.writerEpoch, entry.previousHash, entry.hash, canonical(event), 'protected',
      );
      db.prepare('DELETE FROM recovery_withdrawal_pending WHERE event_id=? AND data_domain=?').run(event.eventId, domain);
      switch (event.targetKind) {
        case 'standard':
          db.prepare("UPDATE standard_versions SET status='withdrawn' WHERE data_domain=? AND standard_id=? AND version=?")
            .run(domain, event.targetId, event.targetVersion);
          break;
        case 'evidence':
          db.prepare("UPDATE evidence_refs SET status='retracted',withdrawal_epoch=? WHERE data_domain=? AND evidence_id=?")
            .run(event.epoch, domain, event.targetId);
          db.prepare(`UPDATE knowledge_records SET status=CASE WHEN EXISTS (
            SELECT 1 FROM evidence_refs AS support
            WHERE support.knowledge_id=knowledge_records.knowledge_id AND support.data_domain=knowledge_records.data_domain
            AND support.status='supported'
          ) THEN 'candidate' ELSE 'withdrawn' END, updated_at=MAX(updated_at, ?)
          WHERE data_domain=? AND status<>'withdrawn' AND knowledge_id=(
            SELECT knowledge_id FROM evidence_refs WHERE data_domain=? AND evidence_id=?
          )`).run(event.createdAt, domain, domain, event.targetId);
          break;
        case 'knowledge':
          db.prepare("UPDATE knowledge_records SET status='withdrawn',updated_at=MAX(updated_at, ?) WHERE data_domain=? AND knowledge_id=?")
            .run(event.createdAt, domain, event.targetId);
          break;
        default:
          throw new Error('RECOVERY_WITHDRAWAL_KIND_UNSUPPORTED');
      }
    }
    const final = readLocalWithdrawalJournal(db, domain);
    if (!final || !sameWithdrawalHead(final.head, journal.head)) throw new Error('RECOVERY_WITHDRAWAL_HISTORY_MISMATCH');
  });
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
