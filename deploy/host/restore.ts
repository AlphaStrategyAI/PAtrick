import { execFileSync } from 'node:child_process';
import { accessSync, constants, lstatSync, readdirSync, realpathSync, type BigIntStats } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import Database from 'better-sqlite3';
import { createRecoveryRuntimeGate, recoveryWriteAllowed, type SqliteDatabase } from '@patrick/storage';
import { validateLocalHubAnswers, validateVerifiedLocalAnswerReceipts } from '@patrick/integrations/autoloop/answers';
import { assertDatabaseIntegrity, readPinnedAutoloopRecoveryDatabase, readRecoveryDatabase,
  verifyRecoverySet } from '../../packages/host/src/recovery/backup.js';
import { digest } from '../../packages/host/src/recovery/files.js';
import { assertName, canonical, containedPath, durableCopy, fileHash } from '../../packages/host/src/recovery/files.js';
import { createRecoveryRestorer, type RecoveryRestoreOptions } from '../../packages/host/src/recovery/restore.js';
import { readLocalWithdrawalJournal, sameWithdrawalHead } from '../../packages/host/src/recovery/withdrawals.js';
import { bindRegistration } from '../lib/doctor.mjs';
import { checkRuntimeAcl, type ExclusiveRuntimeStaging } from '../lib/emitted-release.mjs';
import { readRegularFile } from '../lib/release.mjs';
import { generationHubDatabase, generationServiceData, legacyHubDatabase, runInstalledRecoverySelection,
  type GenerationEnrollment, type GenerationRecordSigner, type InstalledGeneration } from '../runtime/lifecycle-generation.js';
import { createLocalRecoveryRuntime } from '../runtime/local-admission.js';

export type InstalledRecoveryEnrollment = Readonly<{
  enrollment: GenerationEnrollment;
  owner?: ExclusiveRuntimeStaging;
  signer: GenerationRecordSigner;
  operationId: string;
  sourceSelectionSha256: string;
  successorGenerationId: string;
  setId: string;
  manifestHash: string;
  restore: Pick<RecoveryRestoreOptions, 'recoveryRoot' | 'isolationRoot' | 'authority' | 'versionLocks' | 'replay'>;
  assertQuiesced(): boolean;
}>;

function requireRecovery(value: unknown): asserts value {
  if (!value) throw new Error('INSTALLED_RECOVERY_ADMISSION_FAILED');
}

function privateFile(path: string) {
  const info = lstatSync(path, { bigint: true });
  requireRecovery(info.isFile() && info.nlink === 1n && (info.mode & 0o7777n) === 0o600n && realpathSync.native(path) === path);
  return info;
}

function fileIdentity(info: BigIntStats) {
  return [info.dev, info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs, info.size, info.uid, info.gid, info.mode, info.nlink]
    .map(String).join(':');
}

function noSidecars(path: string) {
  for (const suffix of ['-wal', '-shm', '-journal']) requireRecovery(!lstatSync(path + suffix, { throwIfNoEntry: false }));
}

function readDatabase<T>(path: string, use: (database: SqliteDatabase) => T): T {
  const database = new Database(path, { readonly: true, fileMustExist: true, timeout: 0 });
  try { return use(database); } finally { database.close(); }
}

function assertEmptyNativeHub(database: SqliteDatabase) {
  database.function('card_hash', { deterministic: true }, (_id: unknown, _createdAt: unknown) => {
    throw new Error('INSTALLED_RECOVERY_ADMISSION_FAILED');
  });
  requireRecovery(readPinnedAutoloopRecoveryDatabase(database, 'hub').hubSeq === 0 &&
    !database.prepare("SELECT 1 FROM projections WHERE collection='cards' LIMIT 1").get());
  assertDatabaseIntegrity(database);
}

function assertHubAccess(path: string, mode: number, { uid, gid }: NonNullable<GenerationEnrollment['hubOwner']>) {
  const sameUser = uid === process.getuid!();
  const sameGroup = gid === process.getgid!();
  try {
    if (sameUser && sameGroup) accessSync(path, mode);
    else {
      execFileSync(process.execPath, ['--input-type=module', '--eval',
        'import { accessSync } from "node:fs"; accessSync(process.argv[1], Number(process.argv[2]));',
        '--', path, String(mode)], {
        ...(sameUser ? {} : { uid }), ...(sameGroup ? {} : { gid }),
        env: {}, stdio: 'ignore', timeout: 2000,
      });
    }
  } catch {
    throw new Error('INSTALLED_RECOVERY_ADMISSION_FAILED');
  }
}

async function admitNativeHubKeys(originalHub: string, nextHub: string,
  owner: NonNullable<GenerationEnrollment['hubOwner']>, guard: () => void) {
  const originalKey = join(dirname(originalHub), 'master.key');
  const nextKey = join(dirname(nextHub), 'master.key');
  const paths = [originalKey, nextKey];
  const present = paths.map(path => lstatSync(path, { throwIfNoEntry: false }) !== undefined);
  if (present.every(value => !value)) {
    const identity = fileIdentity(privateFile(originalHub));
    const validate = () => {
      guard();
      noSidecars(originalHub);
      requireRecovery(fileIdentity(privateFile(originalHub)) === identity &&
        paths.every(path => !lstatSync(path, { throwIfNoEntry: false })));
      assertHubAccess(dirname(nextHub), constants.W_OK | constants.X_OK, owner);
    };
    validate();
    readDatabase(originalHub, assertEmptyNativeHub);
    validate();
    return { secret: undefined, validate };
  }
  requireRecovery(present.every(Boolean));
  const identities = paths.map(path => {
    const info = privateFile(path);
    requireRecovery(info.uid === BigInt(owner.uid) && info.gid === BigInt(owner.gid) &&
      info.size >= 43n && info.size <= 45n);
    return fileIdentity(info);
  });
  checkRuntimeAcl(paths);
  const validate = () => {
    guard();
    requireRecovery(paths.every((path, index) => fileIdentity(privateFile(path)) === identities[index]));
  };
  const validateAccess = () => {
    validate();
    assertHubAccess(nextKey, constants.R_OK, owner);
    validate();
  };
  validateAccess();
  const original = await readRegularFile(originalKey, 45, { root: dirname(originalKey), validate });
  const next = await readRegularFile(nextKey, 45, { root: dirname(nextKey), validate });
  const secret = original.toString('utf8').trim();
  requireRecovery(original.equals(next) && /^[A-Za-z0-9_-]{43}$/.test(secret));
  validateAccess();
  return { secret, validate: validateAccess };
}

function consolidateSnapshot(path: string) {
  privateFile(path);
  const database = new Database(path, { fileMustExist: true, timeout: 0 });
  try { requireRecovery(database.pragma('journal_mode=DELETE', { simple: true }) === 'delete'); }
  finally { database.close(); }
  noSidecars(path);
}

function stoppedDatabaseFiles(path: string) {
  requireRecovery(!lstatSync(path + '-journal', { throwIfNoEntry: false }));
  const wal = path + '-wal';
  const source = privateFile(path);
  const paths = lstatSync(wal, { throwIfNoEntry: false }) ? [path, wal] : [path];
  return paths.map(file => {
    const info = privateFile(file);
    requireRecovery(info.uid === source.uid && info.gid === source.gid);
    return { file, identity: fileIdentity(info) };
  });
}

async function copySnapshot(source: string, destination: string, size: number, guard: () => void) {
  const sourceInfo = privateFile(source);
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const pinned = await input.stat({ bigint: true });
    requireRecovery(pinned.dev === sourceInfo.dev && pinned.ino === sourceInfo.ino && pinned.size === BigInt(size));
    const output = await open(destination, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const descriptor = await output.stat({ bigint: true });
      guard();
      const target = privateFile(destination);
      requireRecovery(descriptor.dev === target.dev && descriptor.ino === target.ino && descriptor.birthtimeNs === target.birthtimeNs);
      noSidecars(destination);
      const buffer = Buffer.alloc(Math.min(256 * 1024, size));
      for (let offset = 0; offset < size;) {
        guard();
        const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
        requireRecovery(bytesRead > 0);
        for (let copied = 0; copied < bytesRead;) {
          const { bytesWritten } = await output.write(buffer, copied, bytesRead - copied, offset + copied);
          requireRecovery(bytesWritten > 0);
          copied += bytesWritten;
        }
        offset += bytesRead;
      }
      await output.truncate(size);
      guard();
      await output.sync();
    } finally { await output.close(); }
  } finally { await input.close(); }
}

function generationPaths(root: string, generation: InstalledGeneration) {
  const data = join(root, 'data', generation.id);
  const service = generationServiceData(data, generation.roles);
  return {
    service: join(service, 'service.sqlite'),
    answers: join(service, 'answers.sqlite'),
    credentials: join(service, 'credentials'),
    blobs: join(service, 'blobs'),
    hub: join(data, generationHubDatabase(generation.roles)),
  };
}

export async function runInstalledRecovery(registration: InstalledRecoveryEnrollment) {
  const binding = bindRegistration(() => registration);
  const { enrollment, operationId, sourceSelectionSha256, successorGenerationId, setId, manifestHash, restore, assertQuiesced } = binding.value;
  const domains = [...enrollment.identity.domains].sort();
  const selectionId = 'restore-' + digest(canonical({ operationId, sourceSelectionSha256, successorGenerationId, setId, manifestHash }));
  const checkQuiescence = () => {
    binding.validate();
    requireRecovery(Reflect.apply(assertQuiesced, registration, []) === true);
    binding.validate();
  };
  assertName(operationId);
  assertName(setId);
  requireRecovery(/^[a-f0-9]{64}$/.test(manifestHash));
  let predecessorDirectory: string | undefined;
  return runInstalledRecoverySelection(enrollment, registration.owner, registration.signer, {
    operationId: selectionId, sourceSelectionSha256, successorGenerationId,
  }, { validate: binding.validate, checkQuiescence }, async (source, successor, guard) => {
    const original = generationPaths(enrollment.root, source);
    const next = generationPaths(enrollment.root, successor);
    const isolation = lstatSync(restore.isolationRoot, { bigint: true });
    const dataRoot = join(enrollment.root, 'data');
    requireRecovery(isolation.isDirectory() && isolation.uid === BigInt(process.geteuid!()) &&
      (isolation.mode & 0o7777n) === 0o700n && realpathSync.native(restore.isolationRoot) === restore.isolationRoot &&
      restore.isolationRoot !== dataRoot && !restore.isolationRoot.startsWith(dataRoot + sep));
    checkRuntimeAcl([restore.isolationRoot]);
    const nativeHub = generationHubDatabase(source.roles) !== legacyHubDatabase;
    const reader = nativeHub ? readPinnedAutoloopRecoveryDatabase : readRecoveryDatabase;
    const set = await verifyRecoverySet(await containedPath(restore.recoveryRoot, setId), restore.authority, restore.versionLocks, reader);
    guard();
    requireRecovery(set.manifest.setId === setId && set.manifestHash === manifestHash &&
      canonical(set.manifest.domains.map(domain => domain.domain).sort()) === canonical(domains));
    const hubOwner = enrollment.hubOwner ?? { uid: process.geteuid!(), gid: process.getegid!() };
    const hubKeys = nativeHub ? await admitNativeHubKeys(original.hub, next.hub, hubOwner, guard) : undefined;

    const predecessorFiles = stoppedDatabaseFiles(original.service);
    const predecessorFingerprint = canonical(predecessorFiles);
    function assertPredecessor() {
      guard();
      requireRecovery(canonical(stoppedDatabaseFiles(original.service)) === predecessorFingerprint);
    }
    predecessorDirectory = await mkdtemp(join(restore.isolationRoot, 'predecessor-'));
    const predecessor = join(predecessorDirectory, 'service.sqlite');
    for (const { file } of predecessorFiles) {
      assertPredecessor();
      await durableCopy(file, predecessor + file.slice(original.service.length));
    }
    assertPredecessor();
    consolidateSnapshot(predecessor);

    const originalSchema = readDatabase(predecessor, database => reader(database, 'service').schemaHistory);
    requireRecovery(canonical(originalSchema) === canonical(set.manifest.databases.service.schemaHistory));
    const survivors = readDatabase(predecessor, database => database.prepare(
      'SELECT vault_id AS vaultId, data_domain AS domain, root_path AS root, account_id AS accountId FROM vaults',
    ).all() as Array<{ vaultId: string; domain: string; root: string; accountId: string }>);
    requireRecovery(survivors.length === set.manifest.vaults.length && survivors.every(survivor => set.manifest.vaults.some(vault =>
      vault.vaultId === survivor.vaultId && vault.domain === survivor.domain && vault.accountId === survivor.accountId &&
      vault.canonicalRoot === survivor.root)));

    function assertScopedCredentials() {
      guard();
      checkRuntimeAcl([next.credentials]);
      requireRecovery(readdirSync(next.credentials).length === 0);
    }
    function currentWithdrawals(domain: string) {
      assertPredecessor();
      requireRecovery(domains.includes(domain));
      let journal: ReturnType<typeof readLocalWithdrawalJournal>;
      try { journal = readDatabase(predecessor, database => readLocalWithdrawalJournal(database, domain)); }
      catch { journal = undefined; }
      assertPredecessor();
      return journal;
    }
    assertScopedCredentials();
    const receipt = await createRecoveryRestorer({
      ...restore, readDatabase: reader, survivors,
      localWriter: { async verifyStopped(domain) { return { stopped: true, withdrawals: currentWithdrawals(domain) }; } },
      activation: { async enableDomain({ domain, writerEpoch, activationId, witnessRevision, directory }) {
        assertScopedCredentials();
        readDatabase(join(directory, 'databases/service.sqlite'), database => {
          const gate = createRecoveryRuntimeGate(database);
          gate.admit({ domain, writerEpoch, activationId, witnessRevision });
          gate.revoke(domain);
        });
        guard();
        return { epochInstalled: true, credentialsScoped: true, runtimeGateVerified: true };
      } },
    }).restoreRecoverySet(setId, 'activate', manifestHash);
    guard();
    if (domains.some(domain => receipt.data_domains[domain]?.status !== 'open')) return { receipt };
    requireRecovery(receipt.external_writes === 0 && receipt.channels.feishu === 'requires_reauthorization');

    const answerArtifacts = set.manifest.artifacts.filter(artifact => artifact.kind === 'handoff' && artifact.domain === null &&
      /^resources\/\d+\/local-answers\.sqlite$/.test(artifact.path));
    requireRecovery(answerArtifacts.length === 1);
    const answers = answerArtifacts[0];
    const snapshots = [
      { source: join(receipt.directory, 'databases/service.sqlite'), destination: next.service },
      { source: join(receipt.directory, nativeHub ? 'databases/hub/hub.db' : 'databases/hub.sqlite'), destination: next.hub },
      { source: await containedPath(receipt.directory, answers.path), destination: next.answers },
    ];
    consolidateSnapshot(snapshots[0].source);
    consolidateSnapshot(snapshots[1].source);
    noSidecars(snapshots[2].source);
    requireRecovery(readDatabase(snapshots[2].source, database => database.pragma('journal_mode', { simple: true })) === 'delete');
    const expected: Array<typeof snapshots[number] & { hash: string; bytes: number }> = [];
    for (const snapshot of snapshots) {
      noSidecars(snapshot.source);
      expected.push({ ...snapshot, ...await fileHash(snapshot.source) });
    }
    requireRecovery(expected[2].hash === answers.hash && expected[2].bytes === answers.bytes);
    hubKeys?.validate();

    async function verifyBeforeCommit() {
      const pinnedFiles = new Map<string, string>();
      function pin(path: string, info: BigIntStats) {
        const identity = fileIdentity(info);
        requireRecovery(!pinnedFiles.has(path) || pinnedFiles.get(path) === identity);
        pinnedFiles.set(path, identity);
      }
      pin(next.credentials, lstatSync(next.credentials, { bigint: true }));
      assertScopedCredentials();
      for (const { destination, hash, bytes } of expected) {
        noSidecars(destination);
        pin(destination, privateFile(destination));
        checkRuntimeAcl([destination]);
        const actual = await fileHash(destination);
        requireRecovery(actual.hash === hash && actual.bytes === bytes);
        guard();
      }
      const blobs = readDatabase(next.service, database => {
        assertDatabaseIntegrity(database);
        const admission = createLocalRecoveryRuntime(domains.map(domain => ({ domain, writerId: enrollment.identity.deviceId })));
        try {
          admission.attach({ database, admission: createRecoveryRuntimeGate(database) });
          for (const domain of domains) {
            const current = currentWithdrawals(domain);
            const recovered = readLocalWithdrawalJournal(database, domain);
            requireRecovery(current && recovered && sameWithdrawalHead(current.head, recovered.head) && recoveryWriteAllowed(database, domain));
          }
        } finally { admission.stop(); }
        readDatabase(next.answers, answerDatabase => {
          assertDatabaseIntegrity(answerDatabase);
          validateLocalHubAnswers(answerDatabase, guard);
          validateVerifiedLocalAnswerReceipts(database, answerDatabase, guard);
        });
        requireRecovery(canonical(reader(database, 'service').schemaHistory) === canonical(originalSchema));
        return database.prepare('SELECT sha256, byte_length FROM blobs').all() as Array<{ sha256: string; byte_length: number }>;
      });
      const service = privateFile(next.service);
      pin(next.blobs, lstatSync(next.blobs, { bigint: true }));
      checkRuntimeAcl([next.blobs]);
      for (const { sha256, byte_length } of blobs) {
        requireRecovery(/^[a-f0-9]{64}$/.test(sha256) && set.manifest.artifacts.some(artifact =>
          artifact.kind === 'blob' && artifact.hash === sha256 && artifact.bytes === byte_length));
        const path = await containedPath(next.blobs, `${sha256.slice(0, 2)}/${sha256}`);
        const shard = dirname(path);
        const parent = lstatSync(shard, { bigint: true });
        const blob = privateFile(path);
        requireRecovery(parent.isDirectory() && (parent.mode & 0o7777n) === 0o700n &&
          parent.uid === service.uid && parent.gid === service.gid && blob.uid === service.uid && blob.gid === service.gid);
        pin(shard, parent);
        pin(path, blob);
        checkRuntimeAcl([shard, path]);
        const actual = await fileHash(path);
        requireRecovery(actual.hash === sha256 && actual.bytes === byte_length);
        guard();
      }
      hubKeys?.validate();
      readDatabase(next.hub, database => {
        if (hubKeys?.secret) assertDatabaseIntegrity(database, { autoloopCardSecret: hubKeys.secret });
        else if (nativeHub) assertEmptyNativeHub(database);
        else assertDatabaseIntegrity(database);
      });
      function checkRestoredFiles() {
        assertPredecessor();
        hubKeys?.validate();
        for (const [path, identity] of pinnedFiles) {
          requireRecovery(fileIdentity(lstatSync(path, { bigint: true })) === identity && realpathSync.native(path) === path);
        }
        for (const { destination } of expected) noSidecars(destination);
      }
      checkRestoredFiles();
      return checkRestoredFiles;
    }
    for (const { source, destination, bytes } of expected) await copySnapshot(source, destination, bytes, guard);
    return { receipt, verifyBeforeCommit };
  }).finally(async () => {
    if (predecessorDirectory) await rm(predecessorDirectory, { recursive: true, force: true });
  });
}
