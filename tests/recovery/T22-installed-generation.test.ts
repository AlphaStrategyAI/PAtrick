import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import Database from 'better-sqlite3';
import { afterEach, expect, test, vi } from 'vitest';
import { openDatabase, recoveryWriteAllowed, createRecoveryRuntimeGate } from '@patrick/storage';
import { createLocalHubPort } from '@patrick/integrations/autoloop/answers';
import { createGenerationReader, createGenerationStore, reserveServiceWriter, withConfirmedGeneration,
  type GenerationEnrollment, type InstalledGeneration } from '../../deploy/runtime/lifecycle-generation.js';
import { createLocalRecoveryRuntime } from '../../deploy/runtime/local-admission.js';
import * as installedCli from '../../deploy/runtime/cli.js';
import { canonicalize } from '../../deploy/lib/release.mjs';
import type { AdmittedDeployment, EmittedReleaseExpectation, ExclusiveRuntimeStaging,
  VerifiedEmittedRuntimeCandidate } from '../../deploy/lib/emitted-release.mjs';
import { createRecoveryBackup } from '../../packages/host/src/recovery/backup.js';
import { digest } from '../../packages/host/src/recovery/files.js';
import { protectLocalPendingWithdrawals, readLocalWithdrawalJournal } from '../../packages/host/src/recovery/withdrawals.js';

vi.mock('../../deploy/lib/emitted-release.mjs', async importOriginal => {
  const actual = await importOriginal<typeof import('../../deploy/lib/emitted-release.mjs')>();
  return {
    ...actual,
    verifyEmittedRuntimeCandidate: async (_path: string, { expected, staging }: {
      expected: EmittedReleaseExpectation; staging: ExclusiveRuntimeStaging;
    }) => actual.leased(staging, async () => expected, true),
    withPublishedDeployment: async <T>(candidate: VerifiedEmittedRuntimeCandidate, { releasesRoot, staging }: {
      releasesRoot: string; staging: ExclusiveRuntimeStaging;
    }, use: (runtime: AdmittedDeployment) => Promise<T>) => actual.leased(staging, async () => use({
      packageSha256: candidate.packageSha256,
      root: join(releasesRoot, candidate.packageSha256),
    } as AdmittedDeployment), true),
  };
});

const temporary: string[] = [];
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

function pin(path: string) {
  const stat = lstatSync(path, { bigint: true });
  return { device: String(stat.dev), inode: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) };
}

function directory(path: string) {
  mkdirSync(path, { mode: 0o700 });
  return pin(path);
}

function fenceFile(path: string) {
  const database = new DatabaseSync(path);
  try { database.exec('PRAGMA journal_mode=DELETE; PRAGMA user_version=1'); }
  finally { database.close(); }
  chmodSync(path, 0o600);
  return pin(path);
}

async function fixture(retainWal = false) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'installed-recovery-'));
  temporary.push(root);
  const installation = join(root, 'installation');
  const rootNode = directory(installation);
  const stores = {
    data: directory(join(installation, 'data')), history: directory(join(installation, 'history')),
    packages: directory(join(installation, 'packages')), releases: directory(join(installation, 'releases')),
  };
  const packageSha256 = 'b'.repeat(64);
  const releaseRoot = directory(join(installation, 'releases', packageSha256));
  const createGeneration = (id: string): InstalledGeneration => {
    const path = join(installation, 'data', id);
    const dataRoot = directory(path);
    for (const filename of ['service.sqlite', 'hub.sqlite']) {
      openDatabase(join(path, filename)).close();
      chmodSync(join(path, filename), 0o600);
    }
    createLocalHubPort(join(path, 'answers.sqlite')).close();
    chmodSync(join(path, 'answers.sqlite'), 0o600);
    return { id, schema: 24, packageSha256, releaseRoot, dataRoot, roles: {
      'service.sqlite': pin(join(path, 'service.sqlite')), 'hub.sqlite': pin(join(path, 'hub.sqlite')),
      'answers.sqlite': pin(join(path, 'answers.sqlite')), credentials: directory(join(path, 'credentials')),
      blobs: directory(join(path, 'blobs')), projections: directory(join(path, 'projections')),
    } };
  };
  const currentGeneration = createGeneration('current');
  const successor = createGeneration('recovered');
  const runtime = join(installation, 'runtime');
  directory(runtime);
  const serviceControl = join(runtime, 'service-control');
  const hubControl = join(runtime, 'hub-control');
  directory(hubControl + '.owner');
  const serviceRole = { uid: process.geteuid!(), gid: process.getegid!(), rootNode: directory(serviceControl),
    writerNode: fenceFile(join(serviceControl, 'writer.sqlite')) };
  const hubRole = { rootNode: directory(hubControl), writerNode: fenceFile(join(hubControl, 'writer.sqlite')),
    lockNode: fenceFile(join(hubControl + '.owner', 'lease.sqlite')) };
  const keys = generateKeyPairSync('ed25519');
  const signer = { async signRecord(value: Uint8Array) { return sign(null, value, keys.privateKey).toString('base64'); } };
  const target = { os: 'darwin', arch: process.arch } as GenerationEnrollment['target'];
  const enrollment = {
    installationId: 'installation-1', hostId: 'mac-1', root: installation, rootNode, stores, serviceRole, hubRole,
    identity: { accountId: 'owner', scopeId: 'scope', domains: ['personal'], deviceId: 'mac-1', configRevision: '1' },
    publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(), target,
    releases: [{ expected: { profile: 'deployment-complete', target, packageSha256, schema: { min: 1, max: 24 } }, policy: {} }],
    generations: [currentGeneration, successor],
  } as GenerationEnrollment;
  const owner = { async withExclusiveReadRoot<T>(use: (path: string) => Promise<T>) { return use(installation); } };
  const store = createGenerationStore(enrollment, owner, signer);
  const order = store.order('initial', null, currentGeneration.id);
  const selected = await store.select(canonicalize({ order, signature: await signer.signRecord(Buffer.from(canonicalize(order))) }));
  const dataRoot = join(installation, 'data', currentGeneration.id);
  const nextRoot = join(installation, 'data', successor.id);
  const servicePath = join(dataRoot, 'service.sqlite');
  const service = openDatabase(servicePath);
  const hub = openDatabase(join(dataRoot, 'hub.sqlite'));
  const recoveryRoot = join(root, 'sets');
  const isolationRoot = join(root, 'isolated');
  const handoff = join(root, 'handoff');
  directory(recoveryRoot);
  directory(isolationRoot);
  directory(handoff);
  const handoffAnswers = join(handoff, 'local-answers.sqlite');
  createLocalHubPort(handoffAnswers).close();
  const answers = new DatabaseSync(handoffAnswers);
  try { answers.exec('PRAGMA journal_mode=DELETE'); } finally { answers.close(); }
  const authority = { keyId: 'fixture-key', sign: signer.signRecord,
    async verify(value: Uint8Array, signature: string, keyId: string) {
      return keyId === 'fixture-key' && verify(null, value, keys.publicKey, Buffer.from(signature, 'base64'));
    } };
  const versionLocks = { application: 'installed-recovery-fixture' };
  const setId = 'earlier-backup';
  const blobText = 'verified blob bytes';
  const blobId = digest(blobText);
  const stageBlob = (root: string) => {
    const shard = join(root, 'blobs', blobId.slice(0, 2));
    directory(shard);
    writeFileSync(join(shard, blobId), blobText, { mode: 0o600 });
    return shard;
  };
  stageBlob(dataRoot);
  const blobShard = stageBlob(nextRoot);
  let retained: { main: Buffer; wal: Buffer } | undefined;
  try {
    const stamp = '2026-11-30T08:00:00.000Z';
    service.prepare('INSERT INTO blobs (sha256,byte_length,created_at) VALUES (?,?,?)').run(blobId, Buffer.byteLength(blobText), stamp);
    service.prepare(`INSERT INTO knowledge_records VALUES
      ('old-fact', 'old-fact', 'owner', 'personal', 1, 'available', '旧事实', '先保留此事实', '1.0', ?, ?)`).run(stamp, stamp);
    const set = await createRecoveryBackup({
      root: recoveryRoot, databases: { service, hub }, authority,
      freeze: { async acquire() { return {
        cutId: 'snapshot-1', ingressFrozen: true, claimsFrozen: true, receiptsFrozen: true, effectsFrozen: true,
        executionTreesStopped: true, uncertainCallsJournaled: true, durableHandoff: true, async release() {},
      }; } },
    }).captureRecoverySet({
      setId, domains: [{ domain: 'personal', writerEpoch: 'original-epoch', withdrawal: { seq: 0, hash: digest('') } }],
      versionLocks, resources: [{ kind: 'blob', root: join(dataRoot, 'blobs') }, { kind: 'handoff', root: handoff }],
    });
    if (retainWal) service.pragma('wal_autocheckpoint=0');
    service.prepare("UPDATE knowledge_records SET status='withdrawn' WHERE knowledge_id='old-fact'").run();
    service.prepare("INSERT INTO withdrawal_events VALUES ('new-withdrawal','personal','knowledge','old-fact',1,1,'owner withdrew',?)")
      .run(stamp);
    protectLocalPendingWithdrawals(service, 'personal', 'original-epoch');
    const withdrawals = readLocalWithdrawalJournal(service, 'personal');
    expect(withdrawals?.head.seq).toBe(1);
    if (retainWal) retained = { main: readFileSync(servicePath), wal: readFileSync(servicePath + '-wal') };
    const assertQuiesced = vi.fn(() => true);
    const reconcileHub = vi.fn(async () => ({ confirmed: true }));
    const registration = {
      enrollment, owner, signer, operationId: 'restore-1', sourceSelectionSha256: selected.current!.sha256,
      successorGenerationId: successor.id, setId, manifestHash: set.manifestHash, assertQuiesced,
      restore: {
        recoveryRoot, isolationRoot, authority, versionLocks,
        replay: {
          externalAccess: 'read_only' as const, reconcileHub,
          async recoverPendingIngest() { return { confirmed: true }; },
          async rebuildProjections() { return { confirmed: true }; },
        },
      },
    };
    return { enrollment, owner, registration, dataRoot, nextRoot, withdrawals, reconcileHub, blobShard,
      pointer: join(installation, 'current'), selectedSha256: selected.current!.sha256 };
  } finally {
    service.close();
    hub.close();
    if (retained) {
      writeFileSync(servicePath, retained.main);
      writeFileSync(servicePath + '-wal', retained.wal, { mode: 0o600, flag: 'wx' });
    }
  }
}

test.skipIf(process.platform !== 'darwin')('refuses recovery while the selected Service or Hub holds its writer lock', async () => {
  const host = await fixture();
  const before = readFileSync(host.pointer);
  const service = reserveServiceWriter(host.enrollment, 'foreground');
  try {
    await expect(installedCli.runInstalledRecovery(host.registration)).rejects.toThrow('INSTALLED_SERVICE_WRITER_BUSY');
  } finally { service.release(); }
  const hub = new DatabaseSync(join(host.enrollment.root, 'runtime/hub-control/writer.sqlite'));
  try {
    hub.exec('BEGIN IMMEDIATE');
    await expect(installedCli.runInstalledRecovery(host.registration)).rejects.toThrow('INSTALLED_HUB_WRITER_BUSY');
  } finally { hub.close(); }
  expect(readFileSync(host.pointer)).toEqual(before);
  expect(host.reconcileHub).not.toHaveBeenCalled();
});

test.skipIf(process.platform !== 'darwin')('keeps the signed current generation when read-only replay cannot reconcile the backup', async () => {
  const host = await fixture();
  const before = readFileSync(host.pointer);
  host.reconcileHub.mockResolvedValue({ confirmed: false });
  const result = await installedCli.runInstalledRecovery(host.registration);
  expect(result).toMatchObject({ status: 'blocked', receipt: { data_domains: { personal: {
    status: 'blocked', reasons: expect.arrayContaining(['hub_readback_unconfirmed']),
  } } } });
  expect(readFileSync(host.pointer)).toEqual(before);
  expect((await createGenerationReader(host.enrollment, host.owner).observe()).current?.sha256).toBe(host.selectedSha256);
});

test.skipIf(process.platform !== 'darwin')('refuses a successor database changed during selection signing', async () => {
  const host = await fixture();
  const before = readFileSync(host.pointer);
  const sign = host.registration.signer.signRecord;
  let signatures = 0;
  const signer = { async signRecord(data: Uint8Array) {
    if (++signatures === 2) writeFileSync(join(host.nextRoot, 'answers.sqlite'), 'changed during signing');
    return sign(data);
  } };
  await expect(installedCli.runInstalledRecovery({ ...host.registration, signer })).rejects.toThrow('INSTALLED_RECOVERY_ADMISSION_FAILED');
  expect(readFileSync(host.pointer)).toEqual(before);
  expect((await createGenerationReader(host.enrollment, host.owner).observe()).pending).toBeNull();
});

test.skipIf(process.platform !== 'darwin')('keeps the original selection readable after loss of quiescence before publication', async () => {
  const host = await fixture();
  const sign = host.registration.signer.signRecord;
  let signatures = 0;
  const signer = { async signRecord(data: Uint8Array) {
    if (++signatures === 2) host.registration.assertQuiesced.mockReturnValue(false);
    return sign(data);
  } };
  await expect(installedCli.runInstalledRecovery({ ...host.registration, signer })).rejects.toThrow('INSTALLED_RECOVERY_ADMISSION_FAILED');
  expect((await createGenerationReader(host.enrollment, host.owner).observe()).current?.sha256).toBe(host.selectedSha256);
});

test.skipIf(process.platform !== 'darwin')('keeps startup blocked after the candidate changes during the durability signature', async () => {
  const host = await fixture();
  const sign = host.registration.signer.signRecord;
  let signatures = 0;
  const signer = { async signRecord(data: Uint8Array) {
    if (++signatures === 3) writeFileSync(join(host.nextRoot, 'service.sqlite-wal'), 'changed after pointer publication');
    return sign(data);
  } };
  await expect(installedCli.runInstalledRecovery({ ...host.registration, signer })).rejects.toThrow('GENERATION_SELECTION_UNCERTAIN');
  await expect(withConfirmedGeneration(host.enrollment, host.owner, async () => {})).rejects
    .toThrow('INSTALLED_ROLE_SELECTION_REQUIRED');
});

test.skipIf(process.platform !== 'darwin')('refuses an enrolled blob behind a shard the Service cannot traverse', async () => {
  const host = await fixture();
  chmodSync(host.blobShard, 0o600);
  try { await expect(installedCli.runInstalledRecovery(host.registration)).rejects.toThrow(); }
  finally { chmodSync(host.blobShard, 0o700); }
  expect((await createGenerationReader(host.enrollment, host.owner).observe()).current?.sha256).toBe(host.selectedSha256);
});

test.skipIf(process.platform !== 'darwin')('selects the restored generation with withdrawals committed in the fenced predecessor WAL', async () => {
  const host = await fixture(true);
  const originalFiles = readdirSync(host.dataRoot);
  const priorWal = readFileSync(join(host.dataRoot, 'service.sqlite-wal'));
  const result = await installedCli.runInstalledRecovery(host.registration);
  expect(result).toMatchObject({ status: 'selected', generationId: 'recovered' });
  expect(readdirSync(host.dataRoot)).toEqual(originalFiles);
  expect(readFileSync(join(host.dataRoot, 'service.sqlite-wal'))).toEqual(priorWal);
  expect(readdirSync(host.nextRoot).filter(name => /-(wal|shm|journal)$/.test(name))).toEqual([]);
  const current = await createGenerationReader(host.enrollment, host.owner).observe();
  expect(current.pending).toBeNull();
  expect(current.current?.order.generation.id).toBe('recovered');
  expect(current.current?.order.previous).toBe(host.selectedSha256);
  const database = new Database(join(host.nextRoot, 'service.sqlite'), { readonly: true });
  try {
    expect(readLocalWithdrawalJournal(database, 'personal')).toEqual(host.withdrawals);
    expect(database.prepare("SELECT status FROM knowledge_records WHERE knowledge_id='old-fact'").get()).toEqual({ status: 'withdrawn' });
    const runtime = createLocalRecoveryRuntime([{ domain: 'personal', writerId: 'mac-1' }]);
    runtime.attach({ database, admission: createRecoveryRuntimeGate(database) });
    expect(recoveryWriteAllowed(database, 'personal')).toBe(true);
    runtime.stop();
  } finally { database.close(); }
  const replayCount = host.reconcileHub.mock.calls.length;
  expect(await installedCli.runInstalledRecovery(host.registration)).toMatchObject({
    status: 'selected', generationId: 'recovered', selectionSha256: current.current?.sha256,
  });
  expect(host.reconcileHub).toHaveBeenCalledTimes(replayCount);
});
