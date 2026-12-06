import { execFileSync } from 'node:child_process';
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { chmodSync, chownSync, closeSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, expect, test, vi } from 'vitest';
import { openDatabase, recoveryWriteAllowed, createRecoveryRuntimeGate } from '@patrick/storage';
import { createLocalHubPort } from '@patrick/integrations/autoloop/answers';
import { createGenerationReader, createGenerationStore, reserveServiceWriter, withConfirmedGeneration,
  type GenerationEnrollment, type InstalledGeneration } from '../../deploy/runtime/lifecycle-generation.js';
import { loadAutoloopKernel, replayAutoloopProjection } from '../../deploy/runtime/autoloop-kernel.js';
import { createLocalRecoveryRuntime } from '../../deploy/runtime/local-admission.js';
import * as installedCli from '../../deploy/runtime/cli.js';
import { canonicalize, sha256 } from '../../deploy/lib/release.mjs';
import { autoloopHub } from '../../deploy/lib/deployment-templates.mjs';
import { publishStagedDeployment, stageVerifiedEmittedRuntime, verifyEmittedRuntimeCandidate,
  type AdmittedDeployment, type EmittedReleaseExpectation, type EmittedReleaseTrustPolicy, type ExclusiveRuntimeStaging,
  type VerifiedEmittedRuntimeCandidate } from '../../deploy/lib/emitted-release.mjs';
import { autoloopCardIndexSql, autoloopFactsTableSql } from '../../packages/host/src/recovery/autoloop-schema.js';
import { createRecoveryBackup, readPinnedAutoloopRecoveryDatabase } from '../../packages/host/src/recovery/backup.js';
import { digest } from '../../packages/host/src/recovery/files.js';
import type { RecoveryReplayContext } from '../../packages/host/src/recovery/restore.js';
import { protectLocalPendingWithdrawals, readLocalWithdrawalJournal } from '../../packages/host/src/recovery/withdrawals.js';

const fixturePackageSha256 = vi.hoisted(() => 'b'.repeat(64));
const signedCandidateDirectory = process.env.PATRICK_T22_SIGNED_CANDIDATE_DIR;

vi.mock('../../deploy/lib/emitted-release.mjs', async importOriginal => {
  const actual = await importOriginal<typeof import('../../deploy/lib/emitted-release.mjs')>();
  return {
    ...actual,
    verifyEmittedRuntimeCandidate: async (path: string, options: {
      expected: EmittedReleaseExpectation; staging: ExclusiveRuntimeStaging; policy: EmittedReleaseTrustPolicy;
    }) => options.expected.packageSha256 === fixturePackageSha256
      ? actual.leased(options.staging, async () => options.expected, true)
      : actual.verifyEmittedRuntimeCandidate(path, options),
    withPublishedDeployment: async <T>(candidate: VerifiedEmittedRuntimeCandidate, options: {
      releasesRoot: string; staging: ExclusiveRuntimeStaging;
    }, use: (runtime: AdmittedDeployment) => Promise<T>) => candidate.packageSha256 === fixturePackageSha256
      ? actual.leased(options.staging, async () => use({
        packageSha256: candidate.packageSha256,
        root: join(options.releasesRoot, candidate.packageSha256),
      } as AdmittedDeployment), true)
      : actual.withPublishedDeployment(candidate, options, use),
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

type SignedCandidate = {
  path: string;
  pins: { expected: EmittedReleaseExpectation; policy: EmittedReleaseTrustPolicy };
};

async function fixture({ retainWal = false, signedCandidate, nativeState, newBoot = false }: {
  retainWal?: boolean; signedCandidate?: SignedCandidate; nativeState?: 'keyed' | 'empty'; newBoot?: boolean;
} = {}) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'installed-recovery-'));
  temporary.push(root);
  chownSync(root, process.geteuid!(), process.getegid!());
  const installation = join(root, 'installation');
  const rootNode = directory(installation);
  const stores = {
    data: directory(join(installation, 'data')), history: directory(join(installation, 'history')),
    packages: directory(join(installation, 'packages')), releases: directory(join(installation, 'releases')),
  };
  const target = { os: 'darwin', arch: process.arch } as GenerationEnrollment['target'];
  const release = signedCandidate?.pins ?? {
    expected: { profile: 'deployment-complete', target, packageSha256: fixturePackageSha256, schema: { min: 1, max: 24 }, activeSchema: 24 },
    policy: {},
  } as GenerationEnrollment['releases'][number];
  const { packageSha256, activeSchema } = release.expected;
  const stagingRoot = join(installation, 'staging');
  const releasesRoot = join(installation, 'releases');
  const temporaryOwner: ExclusiveRuntimeStaging = { async withExclusiveReadRoot(use) { return use(installation); } };
  const releasePath = join(releasesRoot, packageSha256);
  let ownerLockNode;
  if (signedCandidate) {
    expect(packageSha256).not.toBe(fixturePackageSha256);
    directory(stagingRoot);
    const archive = join(installation, 'packages', packageSha256 + '.json');
    copyFileSync(signedCandidate.path, archive);
    const staging = { ...temporaryOwner, publication: { stagingRoot, releasesRoot } };
    const checked = await verifyEmittedRuntimeCandidate(archive, { staging, ...signedCandidate.pins });
    const staged = await stageVerifiedEmittedRuntime(checked, { staging, destination: join(stagingRoot, 'deployment') });
    await publishStagedDeployment(checked, staged);
  } else directory(releasePath);
  if (signedCandidate || newBoot) {
    directory(installation + '.owner');
    ownerLockNode = fenceFile(join(installation + '.owner', 'lease.sqlite'));
  }
  const owner = ownerLockNode ? undefined : temporaryOwner;
  const releaseRoot = pin(releasePath);
  const hubKernel = signedCandidate && await loadAutoloopKernel(join(releasePath, autoloopHub.root, autoloopHub.initializer), () => {});
  const nativeHub = Boolean(hubKernel || nativeState);
  const hubDatabase = nativeHub ? 'hub/hub.db' : 'hub.sqlite';
  const hubKey = nativeHub && nativeState !== 'empty' ? randomBytes(32).toString('base64url') : undefined;
  const createGeneration = (id: string): InstalledGeneration => {
    const path = join(installation, 'data', id);
    const dataRoot = directory(path);
    const servicePath = join(path, 'service.sqlite');
    openDatabase(servicePath).close();
    const hubPath = join(path, hubDatabase);
    const hubRoot = nativeHub && directory(join(path, 'hub'));
    if (nativeHub) {
      const sqlite = new DatabaseSync(hubPath);
      try {
        if (hubKernel) hubKernel.initialize(sqlite);
        else sqlite.exec(`${autoloopFactsTableSql};
          CREATE TABLE projections(collection TEXT,key TEXT,data TEXT NOT NULL,PRIMARY KEY(collection,key));
          CREATE TABLE projection_meta(id INTEGER PRIMARY KEY,seq INTEGER NOT NULL,next TEXT NOT NULL,format TEXT NOT NULL);
          CREATE TABLE projection_refs(collection TEXT,key TEXT,seq INTEGER,PRIMARY KEY(collection,key,seq));
          CREATE TABLE projection_pending(key TEXT PRIMARY KEY,card_id INTEGER,channel TEXT);`);
      } finally { sqlite.close(); }
    } else openDatabase(hubPath).close();
    chmodSync(servicePath, 0o600);
    chmodSync(hubPath, 0o600);
    createLocalHubPort(join(path, 'answers.sqlite')).close();
    chmodSync(join(path, 'answers.sqlite'), 0o600);
    return { id, schema: activeSchema, packageSha256, releaseRoot, dataRoot, roles: {
      'service.sqlite': pin(servicePath), [hubDatabase]: pin(hubPath), ...(hubRoot && { hub: hubRoot }),
      'answers.sqlite': pin(join(path, 'answers.sqlite')), credentials: directory(join(path, 'credentials')),
      blobs: directory(join(path, 'blobs')), projections: directory(join(path, 'projections')),
    } };
  };
  const currentGeneration = createGeneration('current');
  const successor = createGeneration('recovered');
  if (hubKey) {
    for (const generation of [currentGeneration, successor]) {
      writeFileSync(join(installation, 'data', generation.id, 'hub', 'master.key'), hubKey + '\n', { mode: 0o600, flag: 'wx' });
    }
  }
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
  const enrollment: GenerationEnrollment = {
    installationId: 'installation-1', hostId: 'mac-1', root: installation, rootNode, stores, serviceRole, hubRole,
    ...(ownerLockNode && { ownerLockNode }),
    identity: { accountId: 'owner', scopeId: 'scope', domains: ['personal'], deviceId: 'mac-1', configRevision: '1' },
    publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(), target,
    releases: [release],
    generations: [currentGeneration, successor],
  };
  if (newBoot) {
    const source = fileURLToPath(new URL('../../deploy/host-controller/main.cc', import.meta.url));
    const controllerPath = join(root, 'controller');
    execFileSync('/usr/bin/xcrun', ['--sdk', 'macosx', 'clang++', '-std=c++17', '-Wall', '-Wextra', '-Werror',
      '-O2', source, '-o', controllerPath], { cwd: root, timeout: 30_000 });
    const fd = openSync(installation, 'r');
    try {
      enrollment.volume = {
        apfsUuid: execFileSync(controllerPath, ['read-volume-uuid'], {
          stdio: ['ignore', 'pipe', 'pipe', fd], encoding: 'utf8', timeout: 5000, env: {},
        }).trim(),
        controllerPath,
        controllerSha256: sha256(readFileSync(controllerPath)),
      };
    } finally { closeSync(fd); }
    const oldDevice = String(BigInt(rootNode.device) + 1n);
    for (const node of [rootNode, ownerLockNode!, ...Object.values(stores), ...Object.values(serviceRole).filter(
      (value): value is GenerationEnrollment['rootNode'] => typeof value === 'object'), ...Object.values(hubRole),
      ...enrollment.generations.flatMap(generation => [generation.releaseRoot, generation.dataRoot, ...Object.values(generation.roles)])]) {
      node.device = oldDevice;
    }
  }
  const store = createGenerationStore(enrollment, owner, signer);
  const order = store.order('initial', null, currentGeneration.id);
  const selected = await store.select(canonicalize({ order, signature: await signer.signRecord(Buffer.from(canonicalize(order))) }));
  const dataRoot = join(installation, 'data', currentGeneration.id);
  const nextRoot = join(installation, 'data', successor.id);
  const servicePath = join(dataRoot, 'service.sqlite');
  const service = openDatabase(servicePath);
  const hubPath = join(dataRoot, hubDatabase);
  const hub = nativeHub ? new Database(hubPath, { fileMustExist: true }) : openDatabase(hubPath);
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
    if (hubKey) {
      service.prepare("INSERT INTO hub_snapshots VALUES ('hub',1,'{}',?)").run(stamp);
      const card = { id: 1, created_at: Date.parse(stamp) };
      const fact = { version: 1, seq: 1, at: card.created_at, type: 'fixture',
        changes: [{ table: 'cards', key: String(card.id), row: card }] };
      hub.prepare('INSERT INTO facts VALUES (1,?)').run(JSON.stringify(fact));
      hub.prepare("INSERT INTO projection_meta VALUES (1,1,?,'fixture-format')").run(JSON.stringify({ cards: card.id }));
      hub.prepare("INSERT INTO projections VALUES ('cards','1',?)").run(JSON.stringify(card));
      hub.prepare("INSERT INTO projection_refs VALUES ('cards','1',1)").run();
    }
    service.prepare('INSERT INTO blobs (sha256,byte_length,created_at) VALUES (?,?,?)').run(blobId, Buffer.byteLength(blobText), stamp);
    service.prepare(`INSERT INTO knowledge_records VALUES
      ('old-fact', 'old-fact', 'owner', 'personal', 1, 'available', '旧事实', '先保留此事实', '1.0', ?, ?)`).run(stamp, stamp);
    const set = await createRecoveryBackup({
      root: recoveryRoot, databases: { service, hub }, authority,
      ...(nativeHub && { readDatabase: readPinnedAutoloopRecoveryDatabase, nativeHubBinding: { database: hub, domains: ['personal'] } }),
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
    const reconcileHub = vi.fn(async (context: RecoveryReplayContext) => {
      if (hubKernel) {
        const database = new DatabaseSync(context.hub.name, { readOnly: true });
        try { replayAutoloopProjection(hubKernel, database, hubKey ? 1 : 0, () => {}); }
        finally { database.close(); }
      }
      if (nativeHub) {
        context.hub.function('card_hash', { deterministic: true }, (id, at) => {
          if (!hubKey) throw new Error('EMPTY_HUB_UNEXPECTED_CARD');
          const credential = createHmac('sha256', hubKey).update(JSON.stringify(['card', id, at])).digest('base64url');
          return createHash('sha256').update(credential).digest('hex');
        });
        context.hub.exec(autoloopCardIndexSql);
      }
      return { confirmed: true };
    });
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
    return { enrollment, owner, registration, dataRoot, nextRoot, withdrawals, reconcileHub, blobShard, releasePath,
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

test.skipIf(process.platform !== 'darwin')('preserves signed selection history and writer fences after APFS renumbering', async () => {
  const host = await fixture({ newBoot: true });
  const history = join(host.enrollment.root, 'history');
  const retained = readFileSync(join(history, 'initial.json'));
  const legacy = { ...host.enrollment };
  delete legacy.volume;
  expect(() => createGenerationReader(legacy, host.owner)).toThrow('INSTALLED_ROOT_OWNER_INVALID');
  const before = await createGenerationReader(host.enrollment, host.owner).observe('initial');
  expect(before.current?.sha256).toBe(host.selectedSha256);
  expect(before.pending).toBeNull();

  const service = reserveServiceWriter(host.enrollment, 'foreground');
  try {
    await expect(installedCli.runInstalledRecovery(host.registration)).rejects.toThrow('INSTALLED_SERVICE_WRITER_BUSY');
  } finally { service.release(); }
  await expect(installedCli.runInstalledRecovery(host.registration)).resolves.toMatchObject({
    status: 'selected', generationId: 'recovered',
  });
  const after = await createGenerationReader(host.enrollment, host.owner).observe('initial');
  expect(after.current?.order.previous).toBe(host.selectedSha256);
  expect(after.historical?.sha256).toBe(host.selectedSha256);
  expect(readFileSync(join(history, 'initial.json'))).toEqual(retained);
}, 60_000);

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
  const host = await fixture({ retainWal: true });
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

test.skipIf(process.platform !== 'darwin')('uses the pre-provisioned Hub master key without rewriting it', async () => {
  const host = await fixture({ nativeState: 'keyed' });
  const path = join(host.nextRoot, 'hub/master.key');
  const before = lstatSync(path, { bigint: true });
  const result = await installedCli.runInstalledRecovery(host.registration);
  expect(result).toMatchObject({ status: 'selected', generationId: 'recovered' });
  const after = lstatSync(path, { bigint: true });
  expect(after.ino).toBe(before.ino);
  expect(after.ctimeNs).toBe(before.ctimeNs);
});

test.skipIf(process.platform !== 'darwin').each(['missing', 'mismatched', 'oversized', 'non-private', 'symlink'] as const)(
  'rejects a %s successor Hub key before replaying a RecoverySet', async (problem) => {
    const host = await fixture({ nativeState: 'keyed' });
    const currentKey = join(host.dataRoot, 'hub/master.key');
    const nextKey = join(host.nextRoot, 'hub/master.key');
    if (problem === 'missing' || problem === 'symlink') rmSync(nextKey);
    if (problem === 'mismatched') writeFileSync(nextKey, randomBytes(32).toString('base64url') + '\n');
    if (problem === 'oversized') writeFileSync(nextKey, Buffer.alloc(46));
    if (problem === 'non-private') chmodSync(nextKey, 0o640);
    if (problem === 'symlink') symlinkSync(currentKey, nextKey);
    await expect(installedCli.runInstalledRecovery(host.registration)).rejects.toThrow('INSTALLED_RECOVERY_ADMISSION_FAILED');
    expect(host.reconcileHub).not.toHaveBeenCalled();
    if (problem === 'missing') expect(lstatSync(nextKey, { throwIfNoEntry: false })).toBeUndefined();
    expect((await createGenerationReader(host.enrollment, host.owner).observe()).current?.sha256).toBe(host.selectedSha256);
  });

test.skipIf(process.platform !== 'darwin')('refuses to select a generation if its Hub key changes during signing', async () => {
  const host = await fixture({ nativeState: 'keyed' });
  const signer = { async signRecord(bytes: Uint8Array) {
    writeFileSync(join(host.nextRoot, 'hub/master.key'), randomBytes(32).toString('base64url') + '\n');
    return host.registration.signer.signRecord(bytes);
  } };
  await expect(installedCli.runInstalledRecovery({ ...host.registration, signer })).rejects.toThrow('INSTALLED_RECOVERY_ADMISSION_FAILED');
  expect((await createGenerationReader(host.enrollment, host.owner).observe()).current?.sha256).toBe(host.selectedSha256);
});

test.skipIf(process.platform !== 'darwin')('does not invoke the recovery callback after committing the selected generation', async () => {
  const host = await fixture({ nativeState: 'keyed' });
  const nextKey = join(host.nextRoot, 'hub/master.key');
  const before = lstatSync(nextKey, { bigint: true });
  host.registration.assertQuiesced.mockImplementation(() => {
    if (readdirSync(join(host.enrollment.root, 'history')).some(name => /^restore-.*\.durable$/.test(name))) {
      writeFileSync(nextKey, randomBytes(32).toString('base64url') + '\n');
    }
    return true;
  });
  expect(await installedCli.runInstalledRecovery(host.registration)).toMatchObject({ status: 'selected', generationId: 'recovered' });
  expect(lstatSync(nextKey, { bigint: true }).ctimeNs).toBe(before.ctimeNs);
});

test.skipIf(process.platform !== 'darwin')('selects an empty native Hub without provisioning a key during recovery', async () => {
  const host = await fixture({ nativeState: 'empty' });
  expect(await installedCli.runInstalledRecovery(host.registration)).toMatchObject({ status: 'selected', generationId: 'recovered' });
  for (const path of [host.dataRoot, host.nextRoot]) {
    expect(lstatSync(join(path, 'hub/master.key'), { throwIfNoEntry: false })).toBeUndefined();
  }
});

test.skipIf(process.platform !== 'darwin' || process.getuid?.() === 0)(
  'rejects a keyless successor Hub when an ACL prevents the Hub owner from creating its key', async () => {
    const host = await fixture({ nativeState: 'empty' });
    const hub = join(host.nextRoot, 'hub');
    execFileSync('/bin/chmod', ['+a', `user:${userInfo().username} deny add_file`, hub]);
    try {
      await expect(installedCli.runInstalledRecovery(host.registration)).rejects.toThrow('INSTALLED_RECOVERY_ADMISSION_FAILED');
    } finally { execFileSync('/bin/chmod', ['-N', hub]); }
    expect((await createGenerationReader(host.enrollment, host.owner).observe()).current?.sha256).toBe(host.selectedSha256);
  });

test.skipIf(process.platform !== 'darwin')('rejects keyless native Hub recovery when the predecessor already has facts', async () => {
  const host = await fixture({ nativeState: 'keyed' });
  for (const path of [host.dataRoot, host.nextRoot]) rmSync(join(path, 'hub/master.key'));
  await expect(installedCli.runInstalledRecovery(host.registration)).rejects.toThrow('INSTALLED_RECOVERY_ADMISSION_FAILED');
  expect(host.reconcileHub).not.toHaveBeenCalled();
  expect((await createGenerationReader(host.enrollment, host.owner).observe()).current?.sha256).toBe(host.selectedSha256);
});

test.skipIf(process.platform !== 'darwin' || !signedCandidateDirectory)(
  'selects a signed Darwin recovery generation with the native Hub runtime index', async () => {
    const candidateRoot = realpathSync.native(signedCandidateDirectory!);
    const pins = JSON.parse(readFileSync(join(candidateRoot, 'pins.json'), 'utf8')) as SignedCandidate['pins'];
    const archive = join(candidateRoot, `patrick-darwin-${process.arch}.signed.json`);
    const host = await fixture({ retainWal: true, signedCandidate: { path: archive, pins } });
    const entry = pathToFileURL(join(host.releasePath, 'runtime', 'cli.mjs')).href;
    const packagedCli = await import(entry) as typeof installedCli;
    const result = await packagedCli.runInstalledRecovery(host.registration);
    expect(result).toMatchObject({ status: 'selected', generationId: 'recovered',
      receipt: { external_writes: 0, channels: { feishu: 'requires_reauthorization' } } });
    const confirmed = await withConfirmedGeneration(host.enrollment, host.owner, async (current, deployment) => {
      expect(deployment.packageSha256).toBe(pins.expected.packageSha256);
      const restored = new Database(join(host.nextRoot, 'service.sqlite'), { readonly: true });
      const restoredHub = new Database(join(host.nextRoot, 'hub/hub.db'), { readonly: true });
      const secret = readFileSync(join(host.nextRoot, 'hub', 'master.key'), 'utf8').trim();
      restoredHub.function('card_hash', { deterministic: true }, (id, at) => {
        const credential = createHmac('sha256', secret).update(JSON.stringify(['card', id, at])).digest('base64url');
        return createHash('sha256').update(credential).digest('hex');
      });
      try {
        expect(readLocalWithdrawalJournal(restored, 'personal')).toEqual(host.withdrawals);
        expect(restoredHub.prepare("SELECT COUNT(*) AS count FROM projections WHERE collection='cards'").get()).toEqual({ count: 1 });
        expect(restoredHub.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(restoredHub.prepare("SELECT sql FROM sqlite_schema WHERE name = 'projection_card_hash'").get()).toEqual({ sql: autoloopCardIndexSql });
      } finally {
        restoredHub.close();
        restored.close();
      }
      return current.order.generation.id;
    });
    expect(confirmed).toBe('recovered');
    expect(await packagedCli.runInstalledRecovery(host.registration)).toMatchObject({ status: 'selected', generationId: 'recovered' });
  }, 120_000);
