import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { openDatabase, recoveryWriteAllowed } from '@patrick/storage';
import { createLocalWriterAdmissionController } from '../../deploy/runtime/local-admission.js';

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
