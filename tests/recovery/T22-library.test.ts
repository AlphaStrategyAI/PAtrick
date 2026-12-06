import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync, rmSync, renameSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { test, expect, vi, afterEach } from 'vitest';
import { openDatabase, createRecoveryRuntimeGate, recoveryWriteAllowed } from '@patrick/storage';
import { createRecoveryBackup } from '../../packages/host/src/recovery/backup.js';
import { createRecoveryRestorer, reconcileRecoveredDomain } from '../../packages/host/src/recovery/restore.js';
import { createRecoveryWithdrawalJournal, readLocalWithdrawalJournal, withdrawalEntryHash } from '../../packages/host/src/recovery/withdrawals.js';
import { createOwnerRecoveryImporter } from '../../packages/host/src/recovery/owner-import.js';
import { digest } from '../../packages/host/src/recovery/files.js';
import type { RecoveryScope, WithdrawalEntry } from '../../packages/host/src/recovery/types.js';

const filesystemBoundary = vi.hoisted(() => ({
  beforeRead: undefined as ((path: string) => void) | undefined,
  afterRead: undefined as ((path: string) => void) | undefined,
  beforeOpen: undefined as ((path: string) => void) | undefined,
  afterOpen: undefined as ((path: string) => void) | undefined,
  afterScan: undefined as ((path: string) => void) | undefined,
  afterSync: undefined as ((path: string) => void) | undefined,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const filesystem = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...filesystem,
    async readFile(...args: Parameters<typeof filesystem.readFile>) {
      filesystemBoundary.beforeRead?.(String(args[0]));
      const result = await filesystem.readFile(...args);
      filesystemBoundary.afterRead?.(String(args[0]));
      return result;
    },
    async readdir(...args: Parameters<typeof filesystem.readdir>) {
      const result = await filesystem.readdir(...args);
      filesystemBoundary.afterScan?.(String(args[0]));
      return result;
    },
    async open(...args: Parameters<typeof filesystem.open>) {
      filesystemBoundary.beforeOpen?.(String(args[0]));
      const handle = await filesystem.open(...args);
      filesystemBoundary.afterOpen?.(String(args[0]));
      const readFile = handle.readFile.bind(handle);
      vi.spyOn(handle, 'readFile').mockImplementation(async (...readArgs) => {
        filesystemBoundary.beforeRead?.(String(args[0]));
        const result = await readFile(...readArgs);
        filesystemBoundary.afterRead?.(String(args[0]));
        return result;
      });
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await sync();
        filesystemBoundary.afterSync?.(String(args[0]));
      };
      return handle;
    },
  };
});
afterEach(() => {
  filesystemBoundary.beforeRead = undefined;
  filesystemBoundary.afterRead = undefined;
  filesystemBoundary.beforeOpen = undefined;
  filesystemBoundary.afterOpen = undefined;
  filesystemBoundary.afterScan = undefined;
  filesystemBoundary.afterSync = undefined;
  vi.restoreAllMocks();
});

const stamp = '2026-11-17T06:00:00.000Z';
const versionLocks = { application: 'review-fixture' };
const keys = generateKeyPairSync('ed25519');
const authority = {
  keyId: 'review-fixture',
  sign: async (bytes: Uint8Array) => sign(null, bytes, keys.privateKey).toString('base64'),
  verify: async (bytes: Uint8Array, signature: string, keyId: string) =>
    keyId === 'review-fixture' && verify(null, bytes, keys.publicKey, Buffer.from(signature, 'base64')),
};
function entry(sequence: number, previousHash: string, id: string, writerEpoch = 'old-epoch'): WithdrawalEntry {
  const payload = {
    domain: 'personal', seq: sequence, writerEpoch, previousHash,
    event: { eventId: id, targetKind: 'knowledge', targetId: id, targetVersion: 1, epoch: sequence, reason: 'withdraw', createdAt: stamp },
  };
  return { ...payload, hash: withdrawalEntryHash(payload) };
}
function addEvent(database: ReturnType<typeof openDatabase>, value: WithdrawalEntry) {
  const event = value.event;
  database.prepare('INSERT INTO withdrawal_events VALUES (?,?,?,?,?,?,?,?)').run(
    event.eventId, value.domain, event.targetKind, event.targetId, event.targetVersion, event.epoch, event.reason, event.createdAt,
  );
}
function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'patrick-T22-library-'));
  const service = openDatabase(join(root, 'service.sqlite'));
  const hub = openDatabase(join(root, 'hub.sqlite'));
  for (const database of [service, hub]) database.prepare("INSERT INTO hub_snapshots VALUES ('hub',9,'{}',?)").run(stamp);
  service.prepare("INSERT INTO accounts VALUES ('owner',1,1,?)").run(stamp);
  const initial = entry(1, digest(''), 'initial');
  addEvent(service, initial);
  service.prepare('INSERT INTO recovery_withdrawal_log VALUES (?,?,?,?,?,?,?)').run(
    initial.domain, initial.seq, initial.writerEpoch, initial.previousHash, initial.hash, JSON.stringify(initial.event), 'protected',
  );
  service.prepare('DELETE FROM recovery_withdrawal_pending').run();
  service.prepare("UPDATE recovery_domain_gates SET writer_epoch='old-epoch',status='blocked'").run();
  const head = { seq: 1, hash: initial.hash };
  const freeze = {
    async acquire() {
      return { cutId: 'review-cut', ingressFrozen: true, claimsFrozen: true, receiptsFrozen: true,
        effectsFrozen: true, executionTreesStopped: true, uncertainCallsJournaled: true, durableHandoff: true,
        async release() {} };
    },
  };
  const scope: RecoveryScope = { setId: 'set-review', domains: [{ domain: 'personal', writerEpoch: 'old-epoch', withdrawal: head }],
    resources: [], versionLocks };
  return { root, service, hub, initial, head, freeze, scope, close() {
    service.close(); hub.close(); rmSync(root, { recursive: true, force: true });
  } };
}
function localWriter(database: Database.Database, stopped = () => true) {
  return { async verifyStopped(domain: string) {
    if (!stopped()) return { stopped: false };
    return { stopped: true, withdrawals: readLocalWithdrawalJournal(database, domain) };
  } };
}
function restoreOptions(local: ReturnType<typeof fixture>, stopped = true) {
  return {
    recoveryRoot: join(local.root, 'sets'), isolationRoot: join(local.root, 'isolated'), authority, versionLocks,
    localWriter: localWriter(local.service, () => stopped),
    replay: {
      externalAccess: 'read_only' as const,
      async reconcileHub() { return { confirmed: true }; },
      async recoverPendingIngest() { return { confirmed: true }; },
      async rebuildProjections() { return { confirmed: true }; },
    },
  };
}
async function capture(local: ReturnType<typeof fixture>) {
  return createRecoveryBackup({ root: join(local.root, 'sets'), databases: local, authority, freeze: local.freeze })
    .captureRecoverySet(local.scope);
}
function registerVault(local: ReturnType<typeof fixture>, name: string) {
  const root = join(local.root, name);
  mkdirSync(root);
  writeFileSync(join(root, 'draft.md'), name);
  local.service.prepare('INSERT INTO accounts VALUES (?,1,1,?)').run(name, stamp);
  local.service.prepare(`INSERT INTO source_configs VALUES (
    ?,?,'personal','directory',?,?,'{}','[]',NULL,'daily','none',0,1,'enabled',1,'1.0',?,?)`).run(
    `${name}-source`, name, root, root, stamp, stamp,
  );
  local.service.prepare(`INSERT INTO vaults VALUES (
    ?,?,?,'personal','fixture-host',?,?,?, ?,?,1,1,'connected','1.0',?,?)`).run(
    name, `${name}-source`, name, root, local.root, `${statSync(root).dev}:${statSync(root).ino}`, root, digest(root), stamp, stamp,
  );
  return root;
}
function uncertainNotification(database: ReturnType<typeof openDatabase>, id: string) {
  database.prepare(`INSERT INTO notification_intents (
    intent_id,account_id,data_domain,object_id,event_version,kind,channel,auth_epoch,binding_hash,expires_at,
    status,attempts,next_at,lease_until,evidence_hash,updated_at
  ) VALUES (?,'owner','personal','work',1,'progress','feishu',1,?,'2027-01-01','uncertain',1,NULL,NULL,NULL,?)`).run(id, digest('binding'), stamp);
}

function replaceVaultRoot(root: string, text = 'unrelated-replacement') {
  renameSync(root, `${root}-surviving-original`);
  mkdirSync(root);
  writeFileSync(join(root, 'draft.md'), text);
}

test.each(['unchanged', 'before_admission', 'database_backup', 'directory_scan', 'source_read', 'destination_sync', 'manifest_sign'] as const)(
  'R1: capture binds physical Vault identity across %s', async (boundary) => {
    const local = fixture();
    try {
      const root = registerVault(local, 'physical-vault');
      local.scope.resources.push({ kind: 'vault', domain: 'personal', root, vaultId: 'physical-vault' });
      if (boundary === 'before_admission') replaceVaultRoot(root);
      if (boundary === 'database_backup') {
        const backup = local.service.backup.bind(local.service);
        vi.spyOn(local.service, 'backup').mockImplementationOnce(async (...args) => {
          const result = await backup(...args);
          replaceVaultRoot(root);
          return result;
        });
      }
      if (boundary === 'directory_scan') filesystemBoundary.afterScan = (path) => {
        if (path === root) { filesystemBoundary.afterScan = undefined; replaceVaultRoot(root); }
      };
      if (boundary === 'source_read') filesystemBoundary.afterRead = (path) => {
        if (path === join(root, 'draft.md')) { filesystemBoundary.afterRead = undefined; replaceVaultRoot(root, 'physical-vault'); }
      };
      if (boundary === 'destination_sync') filesystemBoundary.afterSync = (path) => {
        if (path.endsWith('/resources/0/draft.md')) { filesystemBoundary.afterSync = undefined; replaceVaultRoot(root, 'physical-vault'); }
      };
      const signer = { ...authority, async sign(bytes: Uint8Array) {
        const signature = await authority.sign(bytes);
        if (boundary === 'manifest_sign') replaceVaultRoot(root);
        return signature;
      } };
      const outcome = await createRecoveryBackup({
        root: join(local.root, 'sets'), databases: local, authority: signer, freeze: local.freeze,
      }).captureRecoverySet(local.scope).then(
        (set) => ({ recoverable: set.manifest.completeness.recoverable }),
        (error: Error) => ({ recoverable: false, error: error.message }),
      );
      expect(outcome.recoverable).toBe(boundary === 'unchanged');
      expect(readFileSync(join(boundary === 'unchanged' ? root : `${root}-surviving-original`, 'draft.md'), 'utf8')).toBe('physical-vault');
    } finally { local.close(); }
  },
);

test.each(['unchanged', 'before_admission', 'directory_scan', 'source_read', 'destination_read', 'destination_sync'] as const)(
  'R1: survivor merge binds physical Vault identity across %s', async (boundary) => {
    const local = fixture();
    try {
      const root = registerVault(local, 'physical-vault');
      local.scope.resources.push({ kind: 'vault', domain: 'personal', root, vaultId: 'physical-vault' });
      await capture(local);
      writeFileSync(join(root, 'draft.md'), 'newer-authorized-draft');
      if (boundary === 'before_admission') replaceVaultRoot(root);
      if (boundary === 'directory_scan') filesystemBoundary.afterScan = (path) => {
        if (path === root) { filesystemBoundary.afterScan = undefined; replaceVaultRoot(root); }
      };
      if (boundary === 'source_read' || boundary === 'destination_read') filesystemBoundary.afterRead = (path) => {
        if ((boundary === 'source_read' && path === join(root, 'draft.md'))
          || (boundary === 'destination_read' && path.endsWith(`/vault/personal/${digest('physical-vault')}/draft.md`))) {
          filesystemBoundary.afterRead = undefined;
          replaceVaultRoot(root);
        }
      };
      if (boundary === 'destination_sync') filesystemBoundary.afterRead = (path) => {
        if (path !== join(root, 'draft.md')) return;
        filesystemBoundary.afterRead = undefined;
        filesystemBoundary.afterSync = (destination) => {
          if (destination.endsWith(`/vault/personal/${digest('physical-vault')}/draft.md`)) {
            filesystemBoundary.afterSync = undefined;
            replaceVaultRoot(root);
          }
        };
      };
      const outcome = await createRecoveryRestorer({
        recoveryRoot: join(local.root, 'sets'), isolationRoot: join(local.root, 'isolated'), authority, versionLocks,
        survivors: [{ domain: 'personal', root, vaultId: 'physical-vault' }],
      }).restoreRecoverySet('set-review').then(
        (receipt) => ({ accepted: true as const, text: readFileSync(join(receipt.directory, 'vault/personal', digest('physical-vault'), 'draft.md'), 'utf8') }),
        (error: Error) => ({ accepted: false as const, error: error.message }),
      );
      expect(outcome.accepted).toBe(boundary === 'unchanged');
      if (outcome.accepted) expect(outcome.text).toBe('newer-authorized-draft');
      expect(readFileSync(join(boundary === 'unchanged' ? root : `${root}-surviving-original`, 'draft.md'), 'utf8')).toBe('newer-authorized-draft');
    } finally { local.close(); }
  },
);

test.each([
  ['capture', 'unchanged'], ['capture', 'persistent'], ['capture', 'transient'],
  ['survivor', 'unchanged'], ['survivor', 'persistent'], ['survivor', 'transient'],
] as const)('R1: %s retains full ancestor containment across source open: %s', async (operation, boundary) => {
  const local = fixture();
  try {
    const root = registerVault(local, 'nested-vault');
    const inside = join(root, 'inside');
    const outside = join(local.root, 'outside');
    const saved = join(local.root, 'saved-inside');
    mkdirSync(inside);
    mkdirSync(outside);
    writeFileSync(join(inside, 'draft.md'), 'authorized-original');
    writeFileSync(join(outside, 'draft.md'), 'unapproved-external-bytes');
    const identity = `${statSync(root).dev}:${statSync(root).ino}`;
    local.scope.resources.push({ kind: 'vault', domain: 'personal', root, vaultId: 'nested-vault' });
    if (operation === 'survivor') await capture(local);
    filesystemBoundary.beforeOpen = (path) => {
      if (boundary === 'unchanged' || path !== join(inside, 'draft.md')) return;
      filesystemBoundary.beforeOpen = undefined;
      renameSync(inside, saved);
      symlinkSync(outside, inside, 'dir');
    };
    filesystemBoundary.afterOpen = (path) => {
      if (boundary !== 'transient' || path !== join(inside, 'draft.md')) return;
      filesystemBoundary.afterOpen = undefined;
      unlinkSync(inside);
      renameSync(saved, inside);
    };
    const action = operation === 'capture' ? capture(local).then((set) => ({
      accepted: set.manifest.completeness.recoverable,
      copied: readFileSync(join(set.directory, 'resources/0/inside/draft.md'), 'utf8'),
    })) : createRecoveryRestorer({
      recoveryRoot: join(local.root, 'sets'), isolationRoot: join(local.root, 'isolated'), authority, versionLocks,
      survivors: [{ domain: 'personal', root, vaultId: 'nested-vault' }],
    }).restoreRecoverySet('set-review').then((receipt) => ({
      accepted: true, copied: readFileSync(join(receipt.directory, 'vault/personal', digest('nested-vault'), 'inside/draft.md'), 'utf8'),
    }));
    const outcome = await action.catch((error: Error) => ({ accepted: false, copied: undefined, error: error.message }));
    expect(`${statSync(root).dev}:${statSync(root).ino}`).toBe(identity);
    expect(outcome.accepted, `${operation} ${boundary} ${JSON.stringify(outcome)}`).toBe(boundary === 'unchanged');
    if (outcome.accepted) expect(outcome.copied).toBe('authorized-original');
    expect(readFileSync(join(boundary === 'persistent' ? saved : inside, 'draft.md'), 'utf8')).toBe('authorized-original');
  } finally {
    filesystemBoundary.beforeOpen = undefined;
    filesystemBoundary.afterOpen = undefined;
    local.close();
  }
});

test('R1: capture revalidates the final source hash through admitted ancestry', async () => {
  const local = fixture();
  try {
    const root = registerVault(local, 'hash-vault');
    const inside = join(root, 'inside');
    const outside = join(local.root, 'hash-outside');
    mkdirSync(inside);
    mkdirSync(outside);
    writeFileSync(join(inside, 'draft.md'), 'authorized-original');
    // Equal bytes still require admitted physical containment for revalidation.
    writeFileSync(join(outside, 'draft.md'), 'authorized-original');
    local.scope.resources.push({ kind: 'vault', domain: 'personal', root, vaultId: 'hash-vault' });
    filesystemBoundary.afterSync = (path) => {
      if (!path.endsWith('/resources/0/inside/draft.md')) return;
      filesystemBoundary.afterSync = undefined;
      renameSync(inside, join(local.root, 'saved-inside'));
      symlinkSync(outside, inside, 'dir');
    };
    const outcome = await capture(local).then((set) => ({
      accepted: set.manifest.completeness.recoverable,
      copied: readFileSync(join(set.directory, 'resources/0/inside/draft.md'), 'utf8'),
    }), (error: Error) => ({ accepted: false, error: error.message }));
    expect(outcome.accepted, JSON.stringify(outcome)).toBe(false);
    expect(readFileSync(join(local.root, 'saved-inside/draft.md'), 'utf8')).toBe('authorized-original');
  } finally { local.close(); }
});

test.each(['capture', 'survivor'] as const)('R1: %s refuses a substituted file handle even after the original root returns', async (operation) => {
  const local = fixture();
  try {
    const root = registerVault(local, 'physical-vault');
    local.scope.resources.push({ kind: 'vault', domain: 'personal', root, vaultId: 'physical-vault' });
    if (operation === 'survivor') await capture(local);
    const substitute = (path: string) => {
      if (path !== join(root, 'draft.md')) return;
      filesystemBoundary.beforeOpen = undefined;
      filesystemBoundary.beforeRead = undefined;
      replaceVaultRoot(root);
    };
    const restore = (path: string) => {
      if (path !== join(root, 'draft.md')) return;
      filesystemBoundary.afterOpen = undefined;
      filesystemBoundary.afterRead = undefined;
      renameSync(root, `${root}-rejected-replacement`);
      renameSync(`${root}-surviving-original`, root);
    };
    filesystemBoundary.beforeOpen = substitute;
    filesystemBoundary.beforeRead = substitute;
    filesystemBoundary.afterOpen = restore;
    filesystemBoundary.afterRead = restore;
    const action = operation === 'capture' ? capture(local) : createRecoveryRestorer({
      recoveryRoot: join(local.root, 'sets'), isolationRoot: join(local.root, 'isolated'), authority, versionLocks,
      survivors: [{ domain: 'personal', root, vaultId: 'physical-vault' }],
    }).restoreRecoverySet('set-review');
    await expect(action).rejects.toThrow();
    expect(readFileSync(join(root, 'draft.md'), 'utf8')).toBe('physical-vault');
  } finally { local.close(); }
});

test('C1: protected withdrawal during runtime enabling cannot reopen stale admission', async () => {
  const local = fixture();
    let runtime: Database.Database | undefined;
  try {
    await capture(local);
    const receipt = await createRecoveryRestorer({
      ...restoreOptions(local),
      activation: { async enableDomain(input) {
        runtime = new Database(join(input.directory, 'databases/service.sqlite'));
        createRecoveryRuntimeGate(runtime).admit(input);
        const next = entry(2, local.initial.hash, 'concurrent-withdrawal', input.writerEpoch);
        addEvent(runtime, next);
        const journal = createRecoveryWithdrawalJournal({ database: runtime });
        expect(await journal.protectPending('personal', input.writerEpoch)).toBe('protected');
        return { epochInstalled: true, credentialsScoped: true, runtimeGateVerified: true };
      } },
    }).restoreRecoverySet('set-review', 'activate');
    expect(recoveryWriteAllowed(runtime!, 'personal')).toBe(false);
    expect(receipt.data_domains.personal.status).toBe('blocked');
  } finally { runtime?.close(); local.close(); }
});

test('activation replays a newer protected withdrawal from the stopped local writer before rebuilding', async () => {
  const local = fixture();
  try {
    const later = entry(2, local.initial.hash, 'later-withdrawal');
    local.service.prepare(`INSERT INTO knowledge_records
      VALUES (?,?,'owner','personal',1,'available','example','example','1.0',?,?)`)
      .run(later.event.targetId, later.event.targetId, stamp, stamp);
    await capture(local);
    addEvent(local.service, later);
    await createRecoveryWithdrawalJournal({ database: local.service }).protectPending('personal', later.writerEpoch);
    const options = restoreOptions(local);
    const receipt = await createRecoveryRestorer({
      ...options,
      replay: { ...options.replay, async rebuildProjections({ service }) {
        expect(service.prepare('SELECT status FROM knowledge_records WHERE knowledge_id=?').get(later.event.targetId))
          .toEqual({ status: 'withdrawn' });
        return { confirmed: true };
      } },
      activation: { async enableDomain() { return { epochInstalled: true, credentialsScoped: true, runtimeGateVerified: true }; } },
    }).restoreRecoverySet('set-review', 'activate');
    expect(receipt.data_domains.personal.status).toBe('open');
    expect(receipt.external_writes).toBe(0);
    const restored = new Database(join(receipt.directory, 'databases/service.sqlite'), { readonly: true });
    try {
      expect(restored.prepare('SELECT entry_hash FROM recovery_withdrawal_log WHERE data_domain=? AND sequence=2').get('personal'))
        .toEqual({ entry_hash: later.hash });
    } finally { restored.close(); }
  } finally { local.close(); }
});

test('a stopped local writer without a complete withdrawal journal cannot activate', async () => {
  const local = fixture();
  try {
    await capture(local);
    addEvent(local.service, entry(2, local.initial.hash, 'pending-withdrawal'));
    const enableDomain = vi.fn(async () => ({ epochInstalled: true, credentialsScoped: true, runtimeGateVerified: true }));
    const receipt = await createRecoveryRestorer({
      ...restoreOptions(local),
      activation: { enableDomain },
    }).restoreRecoverySet('set-review', 'activate');
    expect(receipt.data_domains.personal).toMatchObject({ status: 'blocked', reasons: ['local_withdrawals_unconfirmed'] });
    expect(enableDomain).not.toHaveBeenCalled();
  } finally { local.close(); }
});

test('a withdrawal added to the local writer during runtime installation revokes candidate admission', async () => {
  const local = fixture();
  try {
    await capture(local);
    const revokeDomain = vi.fn(async () => {});
    const receipt = await createRecoveryRestorer({
      ...restoreOptions(local),
      activation: {
        async enableDomain() {
          const later = entry(2, local.initial.hash, 'late-local-withdrawal');
          addEvent(local.service, later);
          await createRecoveryWithdrawalJournal({ database: local.service }).protectPending('personal', later.writerEpoch);
          return { epochInstalled: true, credentialsScoped: true, runtimeGateVerified: true };
        },
        revokeDomain,
      },
    }).restoreRecoverySet('set-review', 'activate');
    expect(receipt.data_domains.personal).toMatchObject({ status: 'blocked', reasons: ['local_withdrawal_head_changed'] });
    expect(revokeDomain).toHaveBeenCalledOnce();
  } finally { local.close(); }
});

test('C2: unrelated same-domain root leaves the registered Vault missing', async () => {
  const local = fixture();
  try {
    registerVault(local, 'registered');
    const unrelated = join(local.root, 'unrelated');
    mkdirSync(unrelated);
    writeFileSync(join(unrelated, 'wrong.md'), 'wrong');
    local.scope.resources.push({ kind: 'vault', domain: 'personal', root: unrelated });
    const set = await capture(local);
    expect(set.manifest.completeness.recoverable).toBe(false);
  } finally { local.close(); }
});

test('H1: two owners Vaults in the same domain preserve identities and files', async () => {
  const local = fixture();
  try {
    for (const name of ['vault-a', 'vault-b']) {
      local.scope.resources.push({ kind: 'vault', domain: 'personal', root: registerVault(local, name) });
    }
    expect((await capture(local)).manifest.completeness.recoverable).toBe(true);
    const receipt = await createRecoveryRestorer({
      recoveryRoot: join(local.root, 'sets'), isolationRoot: join(local.root, 'isolated'), authority, versionLocks,
    }).restoreRecoverySet('set-review');
    const restored = new Database(join(receipt.directory, 'databases/service.sqlite'));
    try {
      const rows = restored.prepare('SELECT vault_id,physical_root FROM vaults ORDER BY vault_id').all() as Array<{ vault_id: string; physical_root: string }>;
      expect(new Set(rows.map((row) => row.physical_root)).size).toBe(2);
      for (const row of rows) expect(readFileSync(join(row.physical_root, 'draft.md'), 'utf8')).toBe(row.vault_id);
    } finally { restored.close(); }
  } finally { local.close(); }
});

test('C4: a rebuild-created uncertain intent invalidates reconciliation', async () => {
  const local = fixture();
  try {
    await capture(local);
        const base = restoreOptions(local);
    const receipt = await createRecoveryRestorer({
      ...base,
      replay: { ...base.replay, async rebuildProjections(context) {
        uncertainNotification(context.service, 'created-after-scan');
        return { confirmed: true };
      } },
      activation: { async enableDomain() { return { epochInstalled: true, credentialsScoped: true, runtimeGateVerified: true }; } },
    }).restoreRecoverySet('set-review', 'activate');
    expect(receipt.data_domains.personal.status).toBe('blocked');
  } finally { local.close(); }
});

test('H2: completed import replay returns durable receipt under owner read authorization', async () => {
  const local = fixture();
  try {
    const root = join(local.root, 'survivors');
    mkdirSync(root);
    writeFileSync(join(root, 'approved.md'), 'approved');
    let writes = 0;
    const importer = createOwnerRecoveryImporter({
      database: local.service, isolationRoot: join(local.root, 'imports'),
      control: { async authorizeRead(input) { return { authenticatedOwner: true, domain: input.domain }; }, async verify(input) {
        writes += 1;
        if (writes > 1) throw new Error('ONE_SHOT_ALREADY_CONSUMED');
        return { authenticatedOwner: true, trustedControl: true, domain: input.domain, controlReceiptRef: input.controlReceiptRef };
      } },
    });
    const request = { importId: 'stable-import', accountId: 'owner', domain: 'personal', controlReceiptRef: 'stable-control',
      root, approvedPaths: ['approved.md'], previousEpoch: 'lost-epoch' };
    const first = await importer.importSurvivors(request);
    rmSync(root, { recursive: true });
    const second = await importer.importSurvivors(request);
    expect(second).toEqual(first);
    expect(writes).toBe(1);
  } finally { local.close(); }
});

test('C1: clock callback after runtime enabling invalidates the cut and revokes its capability', async () => {
  const local = fixture();
    let runtime: Database.Database | undefined;
  let changed = false;
  let revoked = 0;
  try {
    await capture(local);
    const receipt = await createRecoveryRestorer({
      ...restoreOptions(local),
      now() {
        if (runtime && !changed) {
          changed = true;
          const next = entry(2, local.initial.hash, 'clock-withdrawal', 'activated-epoch');
          addEvent(runtime, next);
          runtime.prepare('INSERT INTO recovery_withdrawal_log VALUES (?,?,?,?,?,?,?)').run(
            next.domain, next.seq, next.writerEpoch, next.previousHash, next.hash, JSON.stringify(next.event), 'protected',
          );
          runtime.prepare('DELETE FROM recovery_withdrawal_pending').run();
          runtime.prepare("UPDATE recovery_domain_gates SET status='blocked',reason='withdrawal_protected_requires_admission'").run();
        }
        return new Date(stamp);
      },
      activation: {
        async enableDomain(input) {
          runtime = new Database(join(input.directory, 'databases/service.sqlite'));
          createRecoveryRuntimeGate(runtime).admit(input);
          return { epochInstalled: true, credentialsScoped: true, runtimeGateVerified: true };
        },
        async revokeDomain(input) { revoked += 1; createRecoveryRuntimeGate(runtime!).revoke(input.domain); },
      },
    }).restoreRecoverySet('set-review', 'activate');
    expect(receipt.data_domains.personal.status).toBe('blocked');
    expect(revoked).toBe(1);
    expect(recoveryWriteAllowed(runtime!, 'personal')).toBe(false);
    expect(runtime!.prepare('SELECT activation_id FROM recovery_domain_gates').get()).toEqual({ activation_id: null });
  } finally { runtime?.close(); local.close(); }
});

test('C1: a local writer that restarts during enabling blocks publication', async () => {
  const local = fixture();
  let revoked = 0;
  let checks = 0;
  try {
    await capture(local);
    const receipt = await createRecoveryRestorer({
      ...restoreOptions(local),
      localWriter: localWriter(local.service, () => ++checks < 2),
      activation: {
        async enableDomain() { return { epochInstalled: true, credentialsScoped: true, runtimeGateVerified: true }; },
        async revokeDomain() { revoked += 1; },
      },
    }).restoreRecoverySet('set-review', 'activate');
    expect(receipt.data_domains.personal.status).toBe('blocked');
    expect(receipt.data_domains.personal.reasons).toContain('local_writer_not_stopped');
    expect(revoked).toBe(0);
  } finally { local.close(); }
});

test('C1: a clock failure after enabling revokes the unpublished runtime capability', async () => {
  const local = fixture();
  let runtime: Database.Database | undefined;
  let revoked = 0;
  try {
    await capture(local);
    await expect(createRecoveryRestorer({
      ...restoreOptions(local, true),
      now() { if (runtime) throw new Error('CLOCK_FAILED'); return new Date(stamp); },
      activation: {
        async enableDomain(input) {
          runtime = new Database(join(input.directory, 'databases/service.sqlite'));
          createRecoveryRuntimeGate(runtime).admit(input);
          return { epochInstalled: true, credentialsScoped: true, runtimeGateVerified: true };
        },
        async revokeDomain(input) { revoked += 1; createRecoveryRuntimeGate(runtime!).revoke(input.domain); },
      },
    }).restoreRecoverySet('set-review', 'activate')).rejects.toThrow('CLOCK_FAILED');
    expect(revoked).toBe(1);
    expect(runtime!.prepare('SELECT status,activation_id FROM recovery_domain_gates').get()).toEqual({ status: 'blocked', activation_id: null });
    expect(recoveryWriteAllowed(runtime!, 'personal')).toBe(false);
  } finally { runtime?.close(); local.close(); }
});

test('C2: a declared Vault identity cannot substitute a different registered physical root', async () => {
  const local = fixture();
  try {
    const first = registerVault(local, 'vault-a');
    registerVault(local, 'vault-b');
    local.scope.resources.push({ kind: 'vault', domain: 'personal', root: first, vaultId: 'vault-b' });
    const set = await capture(local);
    expect(set.manifest.completeness.recoverable).toBe(false);
    expect(set.manifest.completeness.gaps).toContain('vault_missing_or_ambiguous:vault-b');
  } finally { local.close(); }
});

test('H1: each survivor replaces only its Vault and keeps identity-bound conflict and source mappings', async () => {
  const local = fixture();
  try {
    const roots = ['vault-a', 'vault-b'].map((name) => ({ name, root: registerVault(local, name) }));
    for (const vault of roots) local.scope.resources.push({ kind: 'vault', domain: 'personal', root: vault.root });
    await capture(local);
    for (const vault of roots) writeFileSync(join(vault.root, 'draft.md'), `new-${vault.name}`);
    const receipt = await createRecoveryRestorer({
      recoveryRoot: join(local.root, 'sets'), isolationRoot: join(local.root, 'isolated'), authority, versionLocks,
      survivors: roots.map((vault) => ({ domain: 'personal', root: vault.root, vaultId: vault.name })),
    }).restoreRecoverySet('set-review');
    expect(new Set(receipt.conflicts.map((conflict) => conflict.preservedBackupPath)).size).toBe(2);
    for (const conflict of receipt.conflicts) {
      expect(readFileSync(join(receipt.directory, conflict.preservedBackupPath), 'utf8')).toBe(conflict.vaultId);
    }
    const restored = new Database(join(receipt.directory, 'databases/service.sqlite'));
    try {
      const rows = restored.prepare(`SELECT v.vault_id,v.physical_root,s.physical_root AS source_root
        FROM vaults v JOIN source_configs s ON s.source_id=v.source_id`).all() as Array<{ vault_id: string; physical_root: string; source_root: string }>;
      for (const row of rows) {
        expect(row.source_root).toBe(row.physical_root);
        expect(readFileSync(join(row.physical_root, 'draft.md'), 'utf8')).toBe(`new-${row.vault_id}`);
      }
    } finally { restored.close(); }
  } finally { local.close(); }
});

test('H1: a survivor Vault identity cannot consume another owners registered root', async () => {
  const local = fixture();
  try {
    const first = registerVault(local, 'vault-a');
    const second = registerVault(local, 'vault-b');
    local.scope.resources.push({ kind: 'vault', domain: 'personal', root: first }, { kind: 'vault', domain: 'personal', root: second });
    await capture(local);
    await expect(createRecoveryRestorer({
      recoveryRoot: join(local.root, 'sets'), isolationRoot: join(local.root, 'isolated'), authority, versionLocks,
      survivors: [{ domain: 'personal', root: second, vaultId: 'vault-a' }],
    }).restoreRecoverySet('set-review')).rejects.toThrow('RECOVERY_SURVIVOR_VAULT_AMBIGUOUS');
  } finally { local.close(); }
});

test('C4: a later notification batch cannot silently create an earlier consultation intent', async () => {
  const local = fixture();
  try {
    uncertainNotification(local.service, 'notification');
    await capture(local);
    const base = restoreOptions(local, true);
    const receipt = await createRecoveryRestorer({
      ...base,
      replay: { ...base.replay, async reconcileNotification(_intentId, context) {
        context.service.prepare(`INSERT INTO consultations (
          request_id,account_id,caller_id,data_domain,parent_work_id,result_version,status,domains_json,tools_json,
          deadline_at,budget_micros,permission_revision,cancelled_at,schema_version,created_at,updated_at) VALUES (
          'late-consultation','owner','web','personal',NULL,0,'pending','["personal"]','[]',
          '2027-01-01',1000,1,NULL,'1.0',?,?)`).run(stamp, stamp);
        return { confirmed: true };
      } },
      activation: { async enableDomain() { return { epochInstalled: true, credentialsScoped: true, runtimeGateVerified: true }; } },
    }).restoreRecoverySet('set-review', 'activate');
    expect(receipt.data_domains.personal.status).toBe('blocked');
    expect(receipt.data_domains.personal.reasons).toContain('reconciliation_inventory_changed:consultations');
  } finally { local.close(); }
});

test('C4: an uncertain intent created after replay during activation invalidates its durable cut', async () => {
  const local = fixture();
  try {
    await capture(local);
    const receipt = await createRecoveryRestorer({
      ...restoreOptions(local, true),
      activation: { async enableDomain(input) {
        const runtime = new Database(join(input.directory, 'databases/service.sqlite'));
        try { uncertainNotification(runtime, 'after-replay'); } finally { runtime.close(); }
        return { epochInstalled: true, credentialsScoped: true, runtimeGateVerified: true };
      } },
    }).restoreRecoverySet('set-review', 'activate');
    expect(receipt.data_domains.personal.status).toBe('blocked');
    expect(receipt.data_domains.personal.reasons).toContain('runtime_activation_unconfirmed');
  } finally { local.close(); }
});

test.each(['checkpoint', 'writer restart'] as const)(
  'a change during %s prevents local activation', async (boundary) => {
    const local = fixture();
    try {
      await capture(local);
      const enableDomain = vi.fn(async () => ({ epochInstalled: true, credentialsScoped: true, runtimeGateVerified: true }));
      let restoredDirectory: string | undefined;
      let changed = false;
      let checks = 0;
      function changeCut() {
        changed = true;
        const runtime = new Database(join(restoredDirectory!, 'databases/service.sqlite'), { fileMustExist: true });
        try { uncertainNotification(runtime, 'before-activation'); } finally { runtime.close(); }
      }
      filesystemBoundary.afterSync = (path) => {
        if (boundary !== 'checkpoint' || changed || !restoredDirectory || !path.startsWith(join(restoredDirectory, 'receipt-'))) return;
        const saved = JSON.parse(readFileSync(path, 'utf8'));
        if (saved.data_domains.personal?.activationId) changeCut();
      };
      const receipt = await createRecoveryRestorer({
        ...restoreOptions(local),
        localWriter: localWriter(local.service, () => ++checks === 1 || boundary !== 'writer restart'),
        replay: { ...restoreOptions(local).replay, async rebuildProjections(context) {
          restoredDirectory = context.directory;
          return { confirmed: true };
        } },
        activation: { enableDomain },
      }).restoreRecoverySet('set-review', 'activate');
      expect(changed || boundary === 'writer restart').toBe(true);
      expect(enableDomain).not.toHaveBeenCalled();
      expect(receipt.data_domains.personal).toMatchObject({ status: 'blocked', writerEpoch: null, activationId: null });
      expect(receipt.data_domains.personal.reasons).toContain(boundary === 'writer restart' ? 'local_writer_not_stopped' : 'activation_cut_changed');
    } finally { local.close(); }
  },
);

test('C4 control: a confirmed callback may settle its own row before a stable final cut', async () => {
  const local = fixture();
  try {
    uncertainNotification(local.service, 'notification');
    await capture(local);
    const base = restoreOptions(local, true);
    const receipt = await createRecoveryRestorer({
      ...base,
      replay: { ...base.replay, async reconcileNotification(intentId, context) {
        context.service.prepare("UPDATE notification_intents SET status='superseded' WHERE intent_id=?").run(intentId);
        return { confirmed: true };
      } },
      activation: { async enableDomain() { return { epochInstalled: true, credentialsScoped: true, runtimeGateVerified: true }; } },
    }).restoreRecoverySet('set-review', 'activate');
    expect(receipt.data_domains.personal.status).toBe('open');
  } finally { local.close(); }
});

test('C4: late receipt status changes invalidate a previously reconciled effect', async () => {
  const service = new Database(':memory:');
  const hub = new Database(':memory:');
  service.exec(`CREATE TABLE effect_intents(intent_id TEXT PRIMARY KEY,data_domain TEXT);
    CREATE TABLE effect_receipts(intent_id TEXT PRIMARY KEY,status TEXT);
    CREATE TABLE notification_intents(intent_id TEXT PRIMARY KEY,data_domain TEXT,status TEXT);
    INSERT INTO effect_intents VALUES ('effect','personal');
    INSERT INTO effect_receipts VALUES ('effect','blocked');
    INSERT INTO notification_intents VALUES ('notice','personal','uncertain');`);
  try {
    const reasons = await reconcileRecoveredDomain({ service, hub, domain: 'personal', directory: '/unused', externalAccess: 'read_only' }, {
      externalAccess: 'read_only', async reconcileHub() { return { confirmed: true }; },
      async recoverPendingIngest() { return { confirmed: true }; }, async rebuildProjections() { return { confirmed: true }; },
      async reconcilePr() { return { confirmed: true }; }, async reconcileNotification() {
        service.prepare("UPDATE effect_receipts SET status='uncertain' WHERE intent_id='effect'").run();
        return { confirmed: true };
      },
    });
    expect(reasons).toContain('reconciliation_inventory_changed:effect_receipts');
  } finally { service.close(); hub.close(); }
});

test('H2: conflicting completed identities and unauthenticated readback never consume another write proof', async () => {
  const local = fixture();
  try {
    const root = join(local.root, 'survivors');
    mkdirSync(root);
    writeFileSync(join(root, 'approved.md'), 'approved');
    let writes = 0;
    let canRead = true;
    const importer = createOwnerRecoveryImporter({
      database: local.service, isolationRoot: join(local.root, 'imports'),
      control: {
        async authorizeRead(input) { return { authenticatedOwner: canRead, domain: input.domain }; },
        async verify(input) { writes += 1; return { authenticatedOwner: true, trustedControl: true, domain: input.domain, controlReceiptRef: input.controlReceiptRef }; },
      },
    });
    const request = { importId: 'stable-import', accountId: 'owner', domain: 'personal', controlReceiptRef: 'stable-control',
      root, approvedPaths: ['approved.md'], previousEpoch: 'lost-epoch' };
    await importer.importSurvivors(request);
    for (const changed of [{ root: `${root}-other` }, { approvedPaths: ['other.md'] }, { domain: 'company' },
      { controlReceiptRef: 'other-control' }, { previousEpoch: 'other-epoch' }]) {
      await expect(importer.importSurvivors({ ...request, ...changed })).rejects.toThrow('RECOVERY_IMPORT_ID_CONFLICT');
    }
    canRead = false;
    await expect(importer.importSurvivors(request)).rejects.toThrow('RECOVERY_OWNER_CONTROL_REQUIRED');
    expect(writes).toBe(1);
  } finally { local.close(); }
});

test('H2: interrupted import has a durable closed outcome under the original identity', async () => {
  const local = fixture();
  try {
    const root = join(local.root, 'survivors');
    mkdirSync(root);
    let writes = 0;
    const importer = createOwnerRecoveryImporter({
      database: local.service, isolationRoot: join(local.root, 'imports'),
      control: {
        async authorizeRead(input) { return { authenticatedOwner: true, domain: input.domain }; },
        async verify(input) { writes += 1; return { authenticatedOwner: true, trustedControl: true, domain: input.domain, controlReceiptRef: input.controlReceiptRef }; },
      },
    });
    const request = { importId: 'interrupted', accountId: 'owner', domain: 'personal', controlReceiptRef: 'stable-control',
      root, approvedPaths: ['missing.md'], previousEpoch: 'lost-epoch' };
    await expect(importer.importSurvivors(request)).rejects.toThrow('ENOENT');
    rmSync(root, { recursive: true });
    const outcome = await importer.importSurvivors(request);
    expect(outcome.data_domains.personal.status).toBe('blocked');
    expect(outcome.data_domains.personal.reasons).toContain('owner_import_incomplete');
    expect(writes).toBe(1);
  } finally { local.close(); }
});

test('H2: loss of the one-shot proof response remains a discoverable interrupted operation', async () => {
  const local = fixture();
  try {
    const root = join(local.root, 'survivors');
    mkdirSync(root);
    writeFileSync(join(root, 'approved.md'), 'approved');
    let writes = 0;
    const importer = createOwnerRecoveryImporter({
      database: local.service, isolationRoot: join(local.root, 'imports'),
      control: {
        async authorizeRead(input) { return { authenticatedOwner: true, domain: input.domain }; },
        async verify() { writes += 1; throw new Error('CONTROL_RESPONSE_LOST'); },
      },
    });
    const request = { importId: 'interrupted', accountId: 'owner', domain: 'personal', controlReceiptRef: 'one-shot',
      root, approvedPaths: ['approved.md'], previousEpoch: 'lost-epoch' };
    await expect(importer.importSurvivors(request)).rejects.toThrow('CONTROL_RESPONSE_LOST');
    const outcome = await importer.importSurvivors(request);
    expect(outcome.data_domains.personal.status).toBe('blocked');
    expect(writes).toBe(1);
  } finally { local.close(); }
});

