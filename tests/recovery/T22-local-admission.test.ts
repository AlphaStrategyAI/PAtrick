import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { createRecoveryRuntimeGate, openDatabase, recoveryWriteAllowed } from '@patrick/storage';
import { createLocalRecoveryRuntime, createLocalWriterAdmissionController } from '../../deploy/runtime/local-admission.js';

const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

function database() {
  const root = mkdtempSync(join(tmpdir(), 'patrick-local-admission-'));
  roots.push(root);
  return openDatabase(join(root, 'service.sqlite'));
}

test('a single machine admits a missing domain and reuses the same open gate after restart', async () => {
  const db = database();
  const first = createLocalWriterAdmissionController(db, [{ domain: 'personal', writerId: 'writer-1' }]);
  expect(await first.reconcile()).toEqual({ personal: 'admitted' });
  expect(recoveryWriteAllowed(db, 'personal')).toBe(true);
  const row = db.prepare('SELECT status,writer_epoch,activation_id,witness_revision FROM recovery_domain_gates').get();
  first.stop();
  expect(recoveryWriteAllowed(db, 'personal')).toBe(false);
  const second = createLocalWriterAdmissionController(db, [{ domain: 'personal', writerId: 'writer-1' }]);
  expect(await second.reconcile()).toEqual({ personal: 'admitted' });
  expect(db.prepare('SELECT status,writer_epoch,activation_id,witness_revision FROM recovery_domain_gates').get()).toEqual(row);
  expect(await second.recheck()).toEqual({ personal: 'admitted' });
  db.close();
});

test('a blocked gate, a pending withdrawal, and stop keep the local writer closed', async () => {
  const db = database();
  db.prepare(`INSERT INTO recovery_domain_gates
    (data_domain,writer_epoch,status,activation_id,witness_revision,reason,updated_at)
    VALUES ('personal','epoch','blocked','activation','local:writer','fixture',?)`).run(new Date().toISOString());
  const blocked = createLocalWriterAdmissionController(db, [{ domain: 'personal', writerId: 'writer-1' }]);
  expect(await blocked.reconcile()).toEqual({ personal: 'blocked' });
  expect(recoveryWriteAllowed(db, 'personal')).toBe(false);
  db.prepare("UPDATE recovery_domain_gates SET status='open'").run();
  db.prepare(`INSERT INTO withdrawal_events VALUES ('event','personal','knowledge','target',1,1,'withdraw',?)`).run(new Date().toISOString());
  const pending = createLocalWriterAdmissionController(db, [{ domain: 'personal', writerId: 'writer-1' }]);
  expect(await pending.reconcile()).toEqual({ personal: 'withdrawal_pending' });
  db.prepare('DELETE FROM recovery_withdrawal_pending').run();
  expect(await pending.reconcile()).toEqual({ personal: 'blocked' });
  db.prepare("UPDATE recovery_domain_gates SET status='open',reason='local_writer_admitted'").run();
  expect(await pending.reconcile()).toEqual({ personal: 'admitted' });
  pending.revoke('personal');
  expect(await pending.recheck()).toEqual({ personal: 'revoked' });
  pending.stop();
  expect(() => pending.reconcile()).toThrow('LOCAL_ADMISSION_STOPPED');
  db.close();
});

test('local recovery runtime opens missing gates across service handles, reuses open gates on restart, and revokes on withdrawal or stop', () => {
  const root = mkdtempSync(join(tmpdir(), 'patrick-local-recovery-runtime-'));
  roots.push(root);
  const path = join(root, 'service.sqlite');
  const firstDb = openDatabase(path);
  const secondDb = openDatabase(path);
  const runtime = createLocalRecoveryRuntime([{ domain: 'personal', writerId: 'mac-host-1' }]);
  expect(runtime.outcomes()).toEqual({ personal: 'revoked' });
  runtime.attach({ database: firstDb, admission: createRecoveryRuntimeGate(firstDb) });
  runtime.attach({ database: secondDb, admission: createRecoveryRuntimeGate(secondDb) });
  expect(runtime.outcomes()).toEqual({ personal: 'admitted' });
  expect(recoveryWriteAllowed(firstDb, 'personal')).toBe(true);
  expect(recoveryWriteAllowed(secondDb, 'personal')).toBe(true);
  const gateRow = firstDb.prepare('SELECT status,writer_epoch,activation_id,witness_revision FROM recovery_domain_gates WHERE data_domain=?').get('personal');
  expect(gateRow).toMatchObject({ status: 'open', witness_revision: 'local:mac-host-1' });
  expect(runtime.recheck()).toEqual({ personal: 'admitted' });

  firstDb.prepare(`INSERT INTO withdrawal_events VALUES ('evt-1','personal','knowledge','target',1,1,'withdraw',?)`).run(new Date().toISOString());
  expect(runtime.recheck()).toEqual({ personal: 'withdrawal_pending' });
  expect(recoveryWriteAllowed(firstDb, 'personal')).toBe(false);
  expect(recoveryWriteAllowed(secondDb, 'personal')).toBe(false);

  firstDb.prepare('DELETE FROM recovery_withdrawal_pending').run();
  firstDb.close();
  secondDb.close();
  expect(runtime.recheck()).toEqual({ personal: 'revoked' });

  const restartedDb = openDatabase(path);
  const restartedRuntime = createLocalRecoveryRuntime([{ domain: 'personal', writerId: 'mac-host-1' }]);
  restartedRuntime.attach({ database: restartedDb, admission: createRecoveryRuntimeGate(restartedDb) });
  expect(restartedRuntime.outcomes()).toEqual({ personal: 'blocked' });
  expect(recoveryWriteAllowed(restartedDb, 'personal')).toBe(false);

  restartedDb.prepare("UPDATE recovery_domain_gates SET status='open',reason='local_writer_admitted' WHERE data_domain='personal'").run();
  const reopenedRuntime = createLocalRecoveryRuntime([{ domain: 'personal', writerId: 'mac-host-1' }]);
  reopenedRuntime.attach({ database: restartedDb, admission: createRecoveryRuntimeGate(restartedDb) });
  expect(reopenedRuntime.outcomes()).toEqual({ personal: 'admitted' });
  expect(restartedDb.prepare('SELECT status,writer_epoch,activation_id,witness_revision FROM recovery_domain_gates WHERE data_domain=?').get('personal'))
    .toEqual(gateRow);
  reopenedRuntime.stop();
  expect(recoveryWriteAllowed(restartedDb, 'personal')).toBe(false);
  expect(() => reopenedRuntime.attach({ database: restartedDb, admission: createRecoveryRuntimeGate(restartedDb) }))
    .toThrow('LOCAL_ADMISSION_STOPPED');
  restartedDb.close();
});
