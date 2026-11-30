import { randomUUID } from 'node:crypto';
import { bindLocalWithdrawalProtection, createRecoveryRuntimeGate, recoveryWriteAllowed, type SqliteDatabase } from '@patrick/storage';
import { protectLocalPendingWithdrawals } from '../../packages/host/src/recovery/withdrawals.js';

/** Single-machine writer admission. The local gate table is the only authority.
 * A copied database, a settings draft, or an environment string cannot install admission.
 */
export type LocalWriterAdmissionEnrollment = Readonly<{ domain: string; writerId: string }>;

export type LocalWriterAdmissionOutcome = 'admitted' | 'revoked' | 'blocked' | 'withdrawal_pending';

export type LocalWriterAdmissionController = Readonly<{
  reconcile(): Promise<Readonly<Record<string, LocalWriterAdmissionOutcome>>>;
  recheck(): Promise<Readonly<Record<string, LocalWriterAdmissionOutcome>>>;
  revoke(domain: string): void;
  stop(): void;
}>;

export type LocalRecoveryRuntime = Readonly<{
  attach(input: { database: SqliteDatabase; admission: ReturnType<typeof createRecoveryRuntimeGate> }): void;
  outcomes(): Readonly<Record<string, LocalWriterAdmissionOutcome>>;
  recheck(): Readonly<Record<string, LocalWriterAdmissionOutcome>>;
  revoke(domain: string): void;
  stop(): void;
}>;

type GateRow = {
  writer_epoch: string; status: string; activation_id: string | null; witness_revision: string | null;
};

const domainId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const token = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const closed = new Set(['blocked', 'protection_pending', 'importing', 'imported']);

function validEnrollment(enrollment: LocalWriterAdmissionEnrollment): boolean {
  return domainId.test(enrollment.domain) && token.test(enrollment.writerId);
}

function parseEnrollments(enrollments: readonly LocalWriterAdmissionEnrollment[]): Map<string, string> {
  if (enrollments.length < 1 || enrollments.length > 64) throw new Error('LOCAL_ADMISSION_ENROLLMENT_INVALID');
  const writers = new Map<string, string>();
  for (const enrollment of enrollments) {
    if (!validEnrollment(enrollment) || writers.has(enrollment.domain)) throw new Error('LOCAL_ADMISSION_ENROLLMENT_INVALID');
    writers.set(enrollment.domain, enrollment.writerId);
  }
  return writers;
}

function gate(database: SqliteDatabase, domain: string): GateRow | undefined {
  return database.prepare(`SELECT writer_epoch, status, activation_id, witness_revision FROM recovery_domain_gates
    WHERE data_domain = ?`).get(domain) as GateRow | undefined;
}

function pendingWithdrawal(database: SqliteDatabase, domain: string): boolean {
  return Boolean(database.prepare('SELECT event_id FROM recovery_withdrawal_pending WHERE data_domain=? LIMIT 1').get(domain));
}

function openIdentity(row: GateRow): boolean {
  return row.status === 'open' && Boolean(row.writer_epoch) && Boolean(row.activation_id) && Boolean(row.witness_revision);
}

function admitRow(
  database: SqliteDatabase,
  admission: ReturnType<typeof createRecoveryRuntimeGate>,
  domain: string,
  row: GateRow,
): boolean {
  try {
    admission.admit({
      domain, writerEpoch: row.writer_epoch, activationId: row.activation_id!, witnessRevision: row.witness_revision!,
    });
  } catch {
    admission.revoke(domain);
    return false;
  }
  return recoveryWriteAllowed(database, domain);
}

function reconcileDomainOnConnection(
  database: SqliteDatabase,
  admission: ReturnType<typeof createRecoveryRuntimeGate>,
  writers: ReadonlyMap<string, string>,
  domain: string,
): LocalWriterAdmissionOutcome {
  if (pendingWithdrawal(database, domain)) {
    admission.revoke(domain);
    return 'withdrawal_pending';
  }
  const existing = gate(database, domain);
  if (!existing) {
    if (database.readonly) {
      admission.revoke(domain);
      return 'revoked';
    }
    const openMissing = database.transaction((): LocalWriterAdmissionOutcome => {
      if (pendingWithdrawal(database, domain)) {
        admission.revoke(domain);
        return 'withdrawal_pending';
      }
      const current = gate(database, domain);
      if (current) {
        if (closed.has(current.status) || !openIdentity(current)) {
          admission.revoke(domain);
          return 'blocked';
        }
        return admitRow(database, admission, domain, current) ? 'admitted' : 'revoked';
      }
      const writerEpoch = randomUUID();
      const activationId = randomUUID();
      const revision = `local:${writers.get(domain)}`;
      const timestamp = new Date().toISOString();
      database.prepare(`INSERT INTO recovery_domain_gates
        (data_domain, writer_epoch, status, activation_id, witness_revision, reason, updated_at)
        VALUES (?, ?, 'blocked', ?, ?, 'local_writer_pending', ?)`).run(
        domain, writerEpoch, activationId, revision, timestamp,
      );
      const prepared = gate(database, domain);
      if (!prepared || prepared.status !== 'blocked' || !prepared.activation_id || !prepared.witness_revision) {
        admission.revoke(domain);
        return 'revoked';
      }
      admission.admit({
        domain, writerEpoch: prepared.writer_epoch, activationId: prepared.activation_id, witnessRevision: prepared.witness_revision,
      });
      database.prepare(`UPDATE recovery_domain_gates SET status='open', reason='local_writer_admitted', updated_at=?
        WHERE data_domain=? AND writer_epoch=? AND activation_id=? AND witness_revision=? AND status='blocked'`).run(
        new Date().toISOString(), domain, prepared.writer_epoch, prepared.activation_id, prepared.witness_revision,
      );
      const opened = gate(database, domain);
      if (!opened || !openIdentity(opened)) {
        admission.revoke(domain);
        return 'revoked';
      }
      return recoveryWriteAllowed(database, domain) ? 'admitted' : 'revoked';
    });
    try {
      return openMissing.immediate();
    } catch {
      admission.revoke(domain);
      return 'revoked';
    }
  }
  if (closed.has(existing.status) || !openIdentity(existing)) {
    admission.revoke(domain);
    return 'blocked';
  }
  return admitRow(database, admission, domain, existing) ? 'admitted' : 'revoked';
}

function recheckDomainOnConnection(
  database: SqliteDatabase,
  admission: ReturnType<typeof createRecoveryRuntimeGate>,
  domain: string,
): LocalWriterAdmissionOutcome {
  const row = gate(database, domain);
  if (pendingWithdrawal(database, domain) || !row || !openIdentity(row) || !recoveryWriteAllowed(database, domain)) {
    admission.revoke(domain);
    return pendingWithdrawal(database, domain) ? 'withdrawal_pending' : 'revoked';
  }
  return 'admitted';
}

/** Binds one service database to its enrolled local domains.
 * First start opens a missing gate. Restart reuses an open gate. A blocked or pending gate stays closed.
 */
export function createLocalWriterAdmissionController(
  database: SqliteDatabase, enrollments: readonly LocalWriterAdmissionEnrollment[],
): LocalWriterAdmissionController {
  const writers = parseEnrollments(enrollments);
  const admission = createRecoveryRuntimeGate(database);
  let stopped = false;
  let running: Promise<void> | undefined;

  function revoke(domain: string) {
    admission.revoke(domain);
  }

  function run<T>(action: () => T): Promise<T> {
    if (stopped) throw new Error('LOCAL_ADMISSION_STOPPED');
    const pass = (running ?? Promise.resolve()).then(action, action);
    running = pass.then(() => undefined, () => undefined);
    return pass;
  }

  return Object.freeze({
    reconcile: () => run(() => {
      const outcomes: Record<string, LocalWriterAdmissionOutcome> = {};
      for (const domain of writers.keys()) outcomes[domain] = reconcileDomainOnConnection(database, admission, writers, domain);
      return Object.freeze(outcomes);
    }),
    recheck: () => run(() => {
      const outcomes: Record<string, LocalWriterAdmissionOutcome> = {};
      for (const domain of writers.keys()) outcomes[domain] = recheckDomainOnConnection(database, admission, domain);
      return Object.freeze(outcomes);
    }),
    revoke(domain: string) {
      if (stopped) throw new Error('LOCAL_ADMISSION_STOPPED');
      if (!writers.has(domain)) throw new Error('LOCAL_ADMISSION_ENROLLMENT_INVALID');
      revoke(domain);
    },
    stop() {
      stopped = true;
      for (const domain of writers.keys()) revoke(domain);
    },
  });
}

/** Synchronous RecoveryRuntimeConfiguration adapter for installed single-machine services.
 * Opens missing enrolled domain gates atomically on first start, reuses open gates on restart,
 * and keeps blocked or withdrawal-pending domains closed.
 */
export function createLocalRecoveryRuntime(
  enrollments: readonly LocalWriterAdmissionEnrollment[],
): LocalRecoveryRuntime {
  const writers = parseEnrollments(enrollments);
  const attached = new Map<SqliteDatabase, ReturnType<typeof createRecoveryRuntimeGate>>();
  const lastOutcomes: Record<string, LocalWriterAdmissionOutcome> = {};
  for (const domain of writers.keys()) lastOutcomes[domain] = 'revoked';
  let stopped = false;

  function pruneClosed() {
    for (const database of attached.keys()) {
      if (!database.open) attached.delete(database);
    }
  }

  function revokeAll(domain: string) {
    for (const admission of attached.values()) admission.revoke(domain);
  }

  return Object.freeze({
    attach({ database, admission }) {
      if (stopped) {
        for (const domain of writers.keys()) admission.revoke(domain);
        throw new Error('LOCAL_ADMISSION_STOPPED');
      }
      pruneClosed();
      attached.set(database, admission);
      bindLocalWithdrawalProtection(database, (domain, writerEpoch) => protectLocalPendingWithdrawals(database, domain, writerEpoch));
      for (const domain of writers.keys()) {
        const outcome = reconcileDomainOnConnection(database, admission, writers, domain);
        if (outcome !== 'admitted') revokeAll(domain);
        lastOutcomes[domain] = outcome;
      }
    },
    outcomes() {
      return Object.freeze({ ...lastOutcomes });
    },
    recheck() {
      if (stopped) throw new Error('LOCAL_ADMISSION_STOPPED');
      pruneClosed();
      if (attached.size === 0) {
        for (const domain of writers.keys()) lastOutcomes[domain] = 'revoked';
        return Object.freeze({ ...lastOutcomes });
      }
      for (const domain of writers.keys()) {
        let outcome: LocalWriterAdmissionOutcome = 'admitted';
        for (const [database, admission] of attached) {
          const current = recheckDomainOnConnection(database, admission, domain);
          if (current !== 'admitted') {
            outcome = current;
            revokeAll(domain);
            break;
          }
        }
        lastOutcomes[domain] = outcome;
      }
      return Object.freeze({ ...lastOutcomes });
    },
    revoke(domain: string) {
      if (stopped) throw new Error('LOCAL_ADMISSION_STOPPED');
      if (!writers.has(domain)) throw new Error('LOCAL_ADMISSION_ENROLLMENT_INVALID');
      pruneClosed();
      revokeAll(domain);
      lastOutcomes[domain] = 'revoked';
    },
    stop() {
      stopped = true;
      for (const domain of writers.keys()) {
        revokeAll(domain);
        lastOutcomes[domain] = 'revoked';
      }
      attached.clear();
    },
  });
}
