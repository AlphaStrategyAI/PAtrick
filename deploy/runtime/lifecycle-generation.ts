import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { chmodSync, chownSync, closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  readFileSync, readSync, realpathSync, renameSync, rmSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { MigrationEntry } from '@patrick/storage';
import { canonicalize, readRegularFile, sha256 } from '../lib/release.mjs';
import { upgradeAnswerReplayTrailer, upgradeResearchCanaryTrailer } from '../lib/deployment-templates.mjs';
import { checkRuntimeAcl, createInstalledRootOwner, deriveRuntimeStaging, leased, publishStagedDeployment, requireCurrentRuntimeInventory,
  stageVerifiedEmittedRuntime, verifyEmittedRuntimeCandidate, withPublishedDeployment } from '../lib/emitted-release.mjs';
import type { AdmittedDeployment, DarwinTarget, EmittedReleaseExpectation, EmittedReleaseTrustPolicy, ExclusiveRuntimeStaging, RuntimeLease } from '../lib/emitted-release.mjs';
import { bindRegistration, projectIdentity, type HostIdentity } from '../lib/doctor.mjs';
import { bindInstalledVolume, type InstalledVolume, type InstalledVolumeEnrollment } from '../lib/installed-volume.mjs';
import { loadAutoloopKernel, replayAutoloopProjection } from './autoloop-kernel.js';
import { isLifecycleRecordName } from './lifecycle-journal.js';
import type { createMaintenanceCutReader, MaintenanceCutReadbackRegistration, VerifiedCutMaterial } from './maintenance-readback.js';
import { containedPath, fileHash } from '../../packages/host/src/recovery/files.js';
import type { RecoveryRestoreReceipt } from '../../packages/host/src/recovery/types.js';

type Lease = RuntimeLease;

const format = 'patrick-installed-selection-v1' as const;
const maxRecords = 4096;
const maxInstallJournalFiles = 3;
const recordLimit = 8 * 1024;
const dataFiles = ['service.sqlite', 'answers.sqlite'] as const;
export const serviceDataDirectory = 'service';
export const autoloopHubDirectory = 'hub';
export const autoloopHubDatabase = 'hub/hub.db';
export const flatAutoloopHubDatabase = 'hub.db';
export const legacyHubDatabase = 'hub.sqlite';
const dataDirectories = ['credentials', 'blobs', 'projections'] as const;
const storeDirectories = ['releases', 'packages', 'data', 'history'] as const;
type DataRole = typeof dataFiles[number] | typeof dataDirectories[number];
type Store = typeof storeDirectories[number];
type HubDatabaseRole = typeof autoloopHubDatabase | typeof flatAutoloopHubDatabase | typeof legacyHubDatabase;

/** Provisioned outside the selected release. IDs are decimal strings from bigint lstat. */
export type GenerationNode = { device: string; inode: string; birthtimeNs: string };
export type InstalledGeneration = {
  id: string; schema: number; packageSha256: string;
  releaseRoot: GenerationNode; dataRoot: GenerationNode;
  roles: Record<DataRole, GenerationNode> & Partial<Record<HubDatabaseRole | typeof autoloopHubDirectory |
    typeof serviceDataDirectory, GenerationNode>>;
};
export type GenerationEnrollment = {
  installationId: string; hostId: string; identity: HostIdentity; target: DarwinTarget;
  root: string; rootNode: GenerationNode; stores: Record<Store, GenerationNode> & { lima?: GenerationNode };
  /** Retained by the install registrar. It can be enrolled without changing existing signed generation orders. */
  retiredLimaNode?: GenerationNode;
  volume?: InstalledVolumeEnrollment;
  ownerLockNode?: GenerationNode;
  hubOwner?: Readonly<{ uid: number; gid: number }>;
  hubRole?: Readonly<{ rootNode: GenerationNode; lockNode: GenerationNode; writerNode: GenerationNode }>;
  serviceRole?: Readonly<{ uid: number; gid: number; rootNode: GenerationNode; writerNode: GenerationNode; controllerOwned?: true }>;
  publicKey: string;
  releases: { expected: EmittedReleaseExpectation; policy: EmittedReleaseTrustPolicy }[];
  generations: InstalledGeneration[];
};
export type GenerationOrder = {
  format: typeof format; installationSha256: string; operationId: string;
  previous: string | null; generation: InstalledGeneration; hubRoleSha256?: string; serviceRoleSha256?: string;
};
export type SignedGenerationOrder = { order: GenerationOrder; signature: string };
export type GenerationRecordSigner = { signRecord(bytes: Uint8Array): Promise<string> };
type RecoverySelectionPlan = Readonly<{ operationId: string; sourceSelectionSha256: string; successorGenerationId: string }>;
type PrepareRecovery = (source: InstalledGeneration, successor: InstalledGeneration, guard: () => void) => Promise<{
  receipt: RecoveryRestoreReceipt;
  verifyBeforeCommit?: () => Promise<() => void>;
}>;
type UpgradeSelectionProof = Readonly<{ preparationSha256: string; generationSha256: string }>;
export type UpgradePreview = Readonly<{
  installationId: string; currentGenerationId: string; currentSelectionSha256: string; currentPackageSha256: string;
  currentSchema: number; targetSchema: number; packageSha256: string; manifestSha256: string;
  planSha256: string; activationAuthorized: false;
}>;
export type UpgradeReleaseEnrollment = Readonly<{
  enrollment: GenerationEnrollment;
  owner?: ExclusiveRuntimeStaging;
  cut: MaintenanceCutReadbackRegistration;
  targetSchema: number;
  stagingNode: GenerationNode;
  selection?: UpgradeSelectionProof & Readonly<{
    signer: GenerationRecordSigner;
    withCutFence<T>(subject: MaintenanceCutReadbackRegistration['subject'], receipt: Awaited<ReturnType<UpgradeCutReader['read']>>,
      use: (guard: () => void) => Promise<T>): Promise<T>;
  }>;
}>;
type UpgradeCutPlan = Omit<MaintenanceCutReadbackRegistration['subject'], 'claimSha256' | 'planSha256'>;
type UpgradeCutReader = ReturnType<typeof createMaintenanceCutReader>;
type UpgradeServiceMigrator = (databasePath: string, migrationsDir: string, manifest: readonly MigrationEntry[]) => void;
type UpgradeDatabasePorts = Readonly<{
  migrateService: UpgradeServiceMigrator;
  hubSequence(database: DatabaseSync, role: 'service' | 'hub'): number;
  validateAnswers(database: DatabaseSync, guard: () => void): void;
  validateVerifiedAnswers(service: DatabaseSync, answers: DatabaseSync, guard: () => void): number;
}>;
export type UpgradeReleaseAction = 'execute' | 'readback' | 'prepare-generation' | 'publish-generation' | 'select-generation';
export type UpgradeReleaseReceipt = Readonly<{ packageSha256: string; manifestSha256: string; cutManifestSha256: string }>;
type UpgradePreviewStorage = Readonly<{ dataRoot: string; databasePath: string; credentialDirectory: string }>;
type RecordBody = { format: 'patrick-installed-selection-record-v1'; authorization: SignedGenerationOrder; node: GenerationNode };
type Entry = { order: GenerationOrder; sha256: string };
type UseConfirmation<T> = (current: Entry, deployment: AdmittedDeployment, guard: () => void) => Promise<T>;
/** current is the observed pointer. Any pending entry forbids a successor, including when
 * the new pointer is visible but its directory flush has no authenticated confirmation. */
type State = { current: Entry | null; pending: Entry | null; historical: Entry | null };

function requireValue(value: unknown): asserts value {
  if (!value) throw new Error('GENERATION_BINDING_INVALID');
}

export function generationHubDatabase(roles: InstalledGeneration['roles']): HubDatabaseRole {
  if (Object.hasOwn(roles, autoloopHubDatabase)) return autoloopHubDatabase;
  return Object.hasOwn(roles, flatAutoloopHubDatabase) ? flatAutoloopHubDatabase : legacyHubDatabase;
}
export function generationServiceData(path: string, roles: InstalledGeneration['roles']) {
  return Object.hasOwn(roles, serviceDataDirectory) ? join(path, serviceDataDirectory) : path;
}
export function hubControlRoot(root: string) {
  return join(root, 'runtime', 'hub-control');
}
export function hubWriterFencePath(root: string) {
  return join(hubControlRoot(root), 'writer.sqlite');
}
export function generationHubRoleDigest(enrollment: GenerationEnrollment) {
  if (!enrollment.hubRole) return undefined;
  const owner = enrollment.hubOwner ?? { uid: process.geteuid!(), gid: process.getegid!() };
  return digest({ role: enrollment.hubRole, owner });
}
export function createInstalledHubRoleOwner(root: string, role: NonNullable<GenerationEnrollment['hubRole']>, volume?: InstalledVolume) {
  const runtime = join(root, 'runtime');
  const info = stat(runtime);
  requireValue(realpathSync.native(runtime) === runtime && info.isDirectory() &&
    info.uid === BigInt(process.geteuid!()) && (info.mode & 0o022n) === 0n);
  return createInstalledRootOwner({ root: hubControlRoot(root), rootNode: role.rootNode, lockNode: role.lockNode }, volume);
}
function token(value: unknown): asserts value is string {
  requireValue(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value));
}
// Capture only data-backed methods and the complete lookup chain. Rechecking
// descriptors must never invoke an accessor installed while an operation waits.
function captureMethod<T extends object, K extends keyof T>(object: T, key: K) {
  requireValue(object && (typeof object === 'object' || typeof object === 'function'));
  const chain: Array<{ object: object; prototype: object | null }> = [];
  let descriptor: PropertyDescriptor | undefined;
  for (let current: object | null = object; current; current = Object.getPrototypeOf(current)) {
    chain.push({ object: current, prototype: Object.getPrototypeOf(current) });
    descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor) break;
  }
  requireValue(descriptor && Object.hasOwn(descriptor, 'value') && typeof descriptor.value === 'function');
  const initial = descriptor;
  const value = initial.value as T[K];
  return { value, validate() {
    for (let index = 0; index < chain.length; index++) {
      const item = chain[index]!;
      requireValue(Object.getPrototypeOf(item.object) === item.prototype);
      const current = Object.getOwnPropertyDescriptor(item.object, key);
      if (index < chain.length - 1) requireValue(!current);
      else requireValue(current && Object.hasOwn(current, 'value') && Object.is(current.value, value) &&
        current.configurable === initial.configurable && current.enumerable === initial.enumerable && current.writable === initial.writable);
    }
  } };
}
function hash(value: unknown): asserts value is string {
  requireValue(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
}
const bytes = (value: unknown) => Buffer.from(canonicalize(value));
const digest = (value: unknown) => sha256(bytes(value));
const stat = (path: string) => lstatSync(path, { bigint: true });
function pin(info: ReturnType<typeof stat>, volume?: InstalledVolume): GenerationNode {
  requireValue(!volume || info.dev === volume.liveDevice);
  return { device: volume?.enrolledDevice ?? String(info.dev), inode: String(info.ino), birthtimeNs: String(info.birthtimeNs) };
}
function checkNode(path: string, expected: GenerationNode, directory: boolean, owner: number = process.geteuid!(), volume?: InstalledVolume) {
  const info = stat(path);
  requireValue(realpathSync.native(path) === path && (directory ? info.isDirectory() : info.isFile() && info.nlink === 1n) &&
    info.uid === BigInt(owner) && (info.mode & 0o022n) === 0n &&
    canonicalize(pin(info, volume)) === canonicalize(expected));
  return info;
}

export function serviceRoleDigest(role: GenerationEnrollment['serviceRole']) {
  if (role === undefined) return undefined;
  const fields = role?.controllerOwned === true ? 'controllerOwned gid rootNode uid writerNode' : 'gid rootNode uid writerNode';
  requireValue(role && Object.keys(role).sort().join(' ') === fields &&
    [role.uid, role.gid].every(value => Number.isInteger(value) && value >= 0 && value <= 0x7fffffff));
  if (role.controllerOwned) requireValue(role.uid > 0 && role.gid > 0);
  for (const node of [role.rootNode, role.writerNode]) {
    requireValue(node && Object.keys(node).sort().join(' ') === 'birthtimeNs device inode' &&
      Object.values(node).every(value => typeof value === 'string' && /^\d{1,32}$/.test(value)));
  }
  return digest(role);
}

function checkControllerWriterPath(root: string, control: string, writer: string) {
  const paths = [writer, control];
  for (let parent = dirname(control); ; parent = dirname(parent)) {
    const info = stat(parent);
    requireValue(info.isDirectory() && info.uid === 0n && realpathSync.native(parent) === parent &&
      ((info.mode & 0o022n) === 0n || (parent !== root && !parent.startsWith(root + sep) && (info.mode & 0o1000n) !== 0n)));
    paths.push(parent);
    if (parent === sep) break;
  }
  requireValue(paths.every(path => Array.from(path).every(character => {
    const code = character.charCodeAt(0);
    return code >= 32 && code !== 127;
  })));
  const permissions = execFileSync('/bin/ls', ['-ldneq', ...paths], {
    env: { LC_ALL: 'C' }, encoding: 'utf8', timeout: 2000, maxBuffer: 64 * 1024,
  }).trimEnd().split('\n');
  const entries = permissions.filter(line => /^[d-][rwxStTs-]{9}[@+]? +\d+ /.test(line));
  requireValue(entries.length === paths.length && permissions.every(line => entries.includes(line) ||
    /^ +\d+: [a-zA-Z0-9:_-]+ (inherited )?deny [a-z_,]+$/.test(line)));
}

type ServiceWriterEnrollment = Pick<GenerationEnrollment, 'root' | 'rootNode' | 'serviceRole' | 'volume'>;
type ServiceWriterPurpose = 'selection' | 'foreground' | 'other';
export type RetirePriorBootServiceSession = (assertStopped: () => void) => void;
type StoppedWritersUse<T> = (guard: () => void, retireSession?: RetirePriorBootServiceSession) => Promise<T>;
const serviceSessionContents = (selectionSha256: string, session: string) =>
  bytes({ format: 'patrick-service-session-v1', selectionSha256, session });

function readPriorBootServiceSession(path: string, selectionSha256: string, device: bigint) {
  const boot = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.boottime'], {
    env: { LC_ALL: 'C' }, encoding: 'utf8', timeout: 2000, maxBuffer: 1024,
  }).match(/^\{ sec = ([1-9]\d{0,11}), usec = (\d{1,6}) \}(?: [^\r\n]*)?\n$/u);
  if (!boot) throw new Error('INSTALLED_SERVICE_DRAIN_REQUIRED');
  const bootNs = BigInt(boot[1]!) * 1_000_000_000n + BigInt(boot[2]!) * 1_000n;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.uid !== 0n || info.gid !== 0n || info.dev !== device ||
        (info.mode & 0o7777n) !== 0o600n || info.size < 1n || info.size > BigInt(recordLimit) ||
        [info.birthtimeNs, info.mtimeNs, info.ctimeNs].some(time => time <= 0n || time >= bootNs)) {
      throw new Error('INSTALLED_SERVICE_DRAIN_REQUIRED');
    }
    const storage = Buffer.alloc(Number(info.size) + 1);
    let offset = 0;
    while (offset < storage.length) {
      const count = readSync(fd, storage, offset, storage.length - offset, offset);
      if (!count) break;
      offset += count;
    }
    const contents = storage.subarray(0, offset);
    const record: { session?: unknown } | null = JSON.parse(contents.toString('utf8'));
    if (BigInt(offset) !== info.size || typeof record?.session !== 'string' || !/^[a-f0-9]{32}$/u.test(record.session) ||
        !contents.equals(serviceSessionContents(selectionSha256, record.session))) {
      throw new Error('INSTALLED_SERVICE_DRAIN_REQUIRED');
    }
    checkRuntimeAcl([path]);
    return { node: pin(info), contents, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs };
  } finally { closeSync(fd); }
}

function requireServiceAccountStopped(uid: number) {
  const rows = execFileSync('/bin/ps', ['-ax', '-o', 'uid=', '-o', 'ruid='], {
    env: { LC_ALL: 'C' }, encoding: 'utf8', timeout: 5000, maxBuffer: 512 * 1024,
  }).trim().split('\n');
  if (!rows.every(row => {
    const match = row.trim().match(/^(-?\d{1,10})[ \t]+(-?\d{1,10})$/u);
    return match && uid !== Number(match[1]) && uid !== Number(match[2]);
  })) throw new Error('INSTALLED_SERVICE_DRAIN_REQUIRED');
}

export function reserveServiceWriter(enrollment: ServiceWriterEnrollment, purpose: ServiceWriterPurpose,
  stopSelectionSha256?: string) {
  return openServiceWriter(enrollment, purpose, stopSelectionSha256);
}

export function reserveControllerServiceSession(enrollment: ServiceWriterEnrollment) {
  const fence = openServiceWriter(enrollment, 'supervisor');
  if (!fence.authorize) throw new Error('INSTALLED_SERVICE_CONTROLLER_REQUIRED');
  return { ...fence, authorize: fence.authorize };
}

function openServiceWriter(enrollment: ServiceWriterEnrollment, purpose: ServiceWriterPurpose | 'supervisor',
  stopSelectionSha256?: string) {
  const binding = bindRegistration(() => enrollment);
  const { root, rootNode, serviceRole: role } = binding.value;
  const roleSha256 = serviceRoleDigest(role);
  const runtime = join(root, 'runtime');
  const control = join(runtime, 'service-control');
  const path = join(control, 'writer.sqlite');
  const activePath = join(control, 'active-session.json');
  if ((purpose === 'supervisor' || stopSelectionSha256 !== undefined) && role?.controllerOwned !== true) {
    throw new Error('INSTALLED_SERVICE_CONTROLLER_REQUIRED');
  }
  if (stopSelectionSha256 !== undefined) {
    requireValue(purpose === 'selection');
    hash(stopSelectionSha256);
  }
  if (!role) {
    const guard = () => {
      binding.validate();
      if (lstatSync(control, { throwIfNoEntry: false })) throw new Error('INSTALLED_SERVICE_REGISTRATION_REQUIRED');
    };
    guard();
    return { roleSha256, guard, release() {} };
  }
  const controllerOwned = role.controllerOwned === true;
  const uid = controllerOwned ? 0 : role.uid;
  const gid = controllerOwned ? 0 : role.gid;
  if (controllerOwned) {
    if ((purpose !== 'selection' && purpose !== 'supervisor') || process.platform !== 'darwin' ||
        process.getuid!() !== 0 || process.geteuid!() !== 0) {
      throw new Error('INSTALLED_SERVICE_CONTROLLER_REQUIRED');
    }
  } else {
    if (purpose === 'other') throw new Error('INSTALLED_SERVICE_FOREGROUND_REQUIRED');
    if (process.geteuid!() !== uid) throw new Error('INSTALLED_SERVICE_CROSS_UID_UNSUPPORTED');
    if (purpose === 'foreground' && process.getegid!() !== gid) throw new Error('INSTALLED_SERVICE_REGISTRATION_REQUIRED');
  }
  const volume = bindInstalledVolume(root, rootNode, binding.value.volume, uid);
  const checkPath = () => {
    binding.validate();
    checkNode(root, rootNode, true, uid, volume);
    const parent = stat(runtime);
    requireValue(realpathSync.native(runtime) === runtime && parent.isDirectory() &&
      parent.uid === BigInt(uid) && (parent.mode & 0o022n) === 0n);
    const dir = checkNode(control, role.rootNode, true, uid, volume);
    requireValue((dir.mode & 0o7777n) === 0o700n);
    const writer = checkNode(path, role.writerNode, false, uid, volume);
    requireValue(writer.gid === BigInt(gid) && (writer.mode & 0o7777n) === 0o600n);
    if (controllerOwned) checkControllerWriterPath(root, control, path);
  };
  let active: { node: GenerationNode; contents: Buffer } | undefined;
  let priorBoot: ReturnType<typeof readPriorBootServiceSession> | undefined;
  let issued = false;
  function checkActive() {
    if (!controllerOwned) return;
    if (!active) {
      if (lstatSync(activePath, { throwIfNoEntry: false })) throw new Error('INSTALLED_SERVICE_DRAIN_REQUIRED');
      return;
    }
    const info = checkNode(activePath, active.node, false, 0);
    requireValue((info.mode & 0o7777n) === 0o600n && info.size === BigInt(active.contents.length));
    if (priorBoot) requireValue(info.gid === 0n && info.ctimeNs === priorBoot.ctimeNs && info.mtimeNs === priorBoot.mtimeNs);
    requireValue(readFileSync(activePath).equals(active.contents));
  }
  let database: DatabaseSync | undefined;
  try {
    checkPath();
    database = new DatabaseSync(path, { timeout: 0 });
    checkPath();
    database.exec('BEGIN IMMEDIATE');
    requireValue(database.prepare('PRAGMA journal_mode').get()?.journal_mode === 'delete' &&
      database.prepare('PRAGMA user_version').get()?.user_version === 1);
    checkPath();
    if (stopSelectionSha256 !== undefined && lstatSync(activePath, { throwIfNoEntry: false })) {
      priorBoot = readPriorBootServiceSession(activePath, stopSelectionSha256, stat(control).dev);
      active = priorBoot;
    }
    checkActive();
  } catch (error) {
    database?.close();
    if (error instanceof Error && error.message === 'INSTALLED_SERVICE_DRAIN_REQUIRED') throw error;
    const code = (error as { errcode?: number }).errcode;
    throw new Error(code !== undefined && [5, 6].includes(code & 0xff) ?
      'INSTALLED_SERVICE_WRITER_BUSY' : 'INSTALLED_SERVICE_WRITER_FENCE_INVALID', { cause: error });
  }
  const fence = database;
  function guard() {
    try { checkPath(); checkActive(); requireValue(fence.isTransaction); }
    catch (error) { throw new Error('INSTALLED_SERVICE_WRITER_FENCE_INVALID', { cause: error }); }
  }
  const retirePriorBootSession: RetirePriorBootServiceSession = assertStopped => {
    guard();
    requireValue(priorBoot && role);
    const archive = join(control, `retired-session-${sha256(priorBoot.contents)}.json`);
    requireValue(!lstatSync(archive, { throwIfNoEntry: false }));
    assertStopped();
    requireServiceAccountStopped(role.uid);
    guard();
    assertStopped();
    renameSync(activePath, archive);
    checkNode(archive, priorBoot.node, false, 0);
    active = undefined;
    priorBoot = undefined;
    syncDirectory(control, role.rootNode, volume);
    guard();
  };
  function authorize(selectionSha256: string, session: string) {
    guard();
    requireValue(!issued && /^[a-f0-9]{32}$/.test(session));
    hash(selectionSha256);
    issued = true;
    const contents = serviceSessionContents(selectionSha256, session);
    const descriptor = openSync(activePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      writeFileSync(descriptor, contents);
      fsyncSync(descriptor);
      active = { contents, node: pin(fstatSync(descriptor, { bigint: true })) };
    } finally { closeSync(descriptor); }
    syncDirectory(control, role!.rootNode, volume);
    guard();
    return () => {
      requireValue(active);
      guard();
      unlinkSync(activePath);
      active = undefined;
      syncDirectory(control, role!.rootNode, volume);
      guard();
    };
  }
  return { roleSha256, guard, release() { fence.close(); }, ...(purpose === 'supervisor' ? { authorize } : {}),
    ...(priorBoot ? { retirePriorBootSession } : {}) };
}

function syncDirectory(path: string, expected: GenerationNode, volume?: InstalledVolume) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    requireValue(canonicalize(pin(fstatSync(fd, { bigint: true }), volume)) === canonicalize(expected));
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function recordUpgradePublication(path: string, contents: Buffer, parent: GenerationNode, guard: () => void, volume?: InstalledVolume) {
  const scratch = path + '.' + randomUUID() + '.tmp';
  const fd = openSync(scratch, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    const node = pin(fstatSync(fd, { bigint: true }));
    writeFileSync(fd, contents);
    fsyncSync(fd);
    guard();
    checkNode(scratch, node, false);
    requireValue(!lstatSync(path, { throwIfNoEntry: false }));
    renameSync(scratch, path);
    syncDirectory(dirname(path), parent, volume);
  } finally { closeSync(fd); }
}

async function copyUpgradeArtifact(source: string, target: string, length: number, guard: () => void) {
  guard();
  const descriptor = await open(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    const targetNode = pin(await descriptor.stat({ bigint: true }));
    guard();
    requireValue((checkNode(target, targetNode, false).mode & 0o7777n) === 0o600n);
    checkRuntimeAcl([target]);
    const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const sourceInfo = await input.stat();
      requireValue(sourceInfo.isFile() && sourceInfo.size === length);
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, length));
      for (let offset = 0; offset < length;) {
        guard();
        const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, length - offset), offset);
        requireValue(bytesRead > 0);
        for (let written = 0; written < bytesRead;) {
          guard();
          const { bytesWritten } = await descriptor.write(buffer, written, bytesRead - written, offset + written);
          requireValue(bytesWritten > 0);
          written += bytesWritten;
        }
        offset += bytesRead;
      }
    } finally { await input.close(); }
    guard();
    await descriptor.sync();
  } finally { await descriptor.close(); }
}

async function stageUpgradeData(set: VerifiedCutMaterial, path: string, parent: GenerationNode, guard: () => void,
  confirmCut: () => Promise<void>, onAttempt: () => void, volume?: InstalledVolume) {
  const staging = dirname(path);
  const scratch = path + '.partial';
  const { artifacts } = set;
  const entries = new Map<string, Set<string>>();
  for (const { path: artifact } of artifacts) {
    for (let entry = artifact; entry !== '.'; entry = dirname(entry)) {
      const parent = dirname(entry);
      const children = entries.get(parent) ?? new Set<string>();
      children.add(basename(entry));
      entries.set(parent, children);
    }
  }
  async function inspect(root: string) {
    const rootPin = pin(stat(root));
    const directories = new Map<string, GenerationNode>();
    const confirmDirectory = (directory: string, expected: GenerationNode) =>
      requireValue((checkNode(directory, expected, true).mode & 0o7777n) === 0o700n);
    guard();
    confirmDirectory(root, rootPin);
    for (const [relative, children] of entries) {
      const directory = join(root, relative);
      const expected = pin(stat(directory));
      confirmDirectory(directory, expected);
      requireValue(canonicalize(readdirSync(directory).sort()) === canonicalize([...children].sort()));
      directories.set(directory, expected);
    }
    checkRuntimeAcl([...directories.keys(), ...artifacts.map(artifact => join(root, artifact.path))]);
    for (const artifact of artifacts) {
      guard();
      const file = await containedPath(root, artifact.path);
      const expected = pin(stat(file));
      requireValue((checkNode(file, expected, false).mode & 0o7777n) === 0o600n);
      const actual = await fileHash(file);
      checkNode(file, expected, false);
      requireValue(actual.hash === artifact.hash && actual.bytes === artifact.bytes);
    }
    guard();
    for (const [directory, expected] of [...directories].sort(([left], [right]) => right.length - left.length)) {
      confirmDirectory(directory, expected);
      syncDirectory(directory, expected);
    }
    return rootPin;
  }
  guard();
  checkRuntimeAcl([dirname(staging), staging]);
  if (lstatSync(scratch, { throwIfNoEntry: false })) return false;
  if (lstatSync(path, { throwIfNoEntry: false })) {
    await inspect(path);
    await confirmCut();
    guard();
    syncDirectory(staging, parent, volume);
    return true;
  }
  const free = statfsSync(staging, { bigint: true });
  const needed = artifacts.reduce((total, file) => total + BigInt(file.bytes), 0n);
  requireValue(free.bsize > 0n && free.bavail * free.bsize >= needed);
  onAttempt();
  mkdirSync(scratch, { mode: 0o700 });
  const rootPin = pin(stat(scratch));
  const newDirectories = [...entries.keys()].filter(relative => relative !== '.')
    .sort((left, right) => left.length - right.length).map(relative => join(scratch, relative));
  for (const directory of newDirectories) mkdirSync(directory, { mode: 0o700 });
  checkRuntimeAcl([scratch, ...newDirectories]);
  for (const artifact of artifacts) {
    guard();
    checkNode(scratch, rootPin, true);
    const source = await containedPath(set.directory, artifact.path);
    await copyUpgradeArtifact(source, join(scratch, artifact.path), artifact.bytes, () => {
      guard();
      checkNode(scratch, rootPin, true);
    });
  }
  requireValue(canonicalize(await inspect(scratch)) === canonicalize(rootPin));
  await confirmCut();
  guard();
  checkNode(scratch, rootPin, true);
  requireValue(!lstatSync(path, { throwIfNoEntry: false }));
  renameSync(scratch, path);
  syncDirectory(staging, parent, volume);
  checkNode(path, rootPin, true);
  return true;
}

type ServiceFactTable = { name: string; columns: string[]; order: string[] };

function columnIdentifier(name: string) {
  return '"' + name.replaceAll('"', '""') + '"';
}

function withImmutableUpgradeDatabase<T>(path: string, use: (database: DatabaseSync) => T): T {
  const uri = pathToFileURL(path);
  uri.searchParams.set('immutable', '1');
  const database = new DatabaseSync(uri.href, { readOnly: true });
  try {
    database.exec('PRAGMA temp_store = MEMORY');
    requireValue(database.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok' &&
      !database.prepare('PRAGMA foreign_key_check').iterate().next().value);
    return use(database);
  } finally { database.close(); }
}

function observeServiceMigration(path: string, guard: () => void, expected?: ServiceFactTable[]) {
  return withImmutableUpgradeDatabase(path, database => {
    const available = new Map<string, ServiceFactTable>();
    for (const row of database.prepare(`SELECT name FROM main.sqlite_schema
      WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name <> 'schema_migrations' ORDER BY name`).all()) {
      const name = String(row.name);
      const columns = database.prepare('SELECT name, pk FROM pragma_table_info(?) ORDER BY cid').all(name)
        .map(column => ({ name: String(column.name), key: Number(column.pk) }));
      const keys = columns.filter(column => column.key > 0).sort((left, right) => left.key - right.key);
      available.set(name, { name, columns: columns.map(column => column.name),
        order: (keys.length ? keys : columns).map(column => column.name) });
    }
    const tables = expected ?? [...available.values()];
    const facts = createHash('sha256');
    for (const table of tables) {
      const current = available.get(table.name);
      requireValue(current && table.columns.every(column => current.columns.includes(column)));
      const columns = table.columns.map(columnIdentifier).join(', ');
      const order = table.order.map(column => `${columnIdentifier(column)} COLLATE BINARY`).join(', ');
      const statement = database.prepare(`SELECT ${columns} FROM ${columnIdentifier(table.name)} ORDER BY ${order}`);
      statement.setReadBigInts(true);
      facts.update(bytes(table));
      for (const row of statement.iterate()) {
        guard();
        const values = table.columns.map(column => {
          const value = row[column];
          if (value instanceof Uint8Array) return ['blob', Buffer.from(value).toString('base64')];
          return value === null ? ['null'] : [typeof value, String(value)];
        });
        facts.update(bytes(values));
      }
    }
    const history = database.prepare('SELECT file, sha256 FROM schema_migrations ORDER BY position').all();
    return { history: history.map(({ file, sha256 }) => ({ file, sha256 })), factsSha256: facts.digest('hex'), tables };
  });
}

async function replayStagedUpgradeCompanions(set: VerifiedCutMaterial, rawData: string, servicePath: string,
  initializer: string, databases: UpgradeDatabasePorts, guard: () => void) {
  guard();
  const hub = set.artifacts.find(artifact => artifact.path === 'databases/hub.sqlite' && artifact.kind === 'database');
  requireValue(hub);
  const kernel = await loadAutoloopKernel(initializer, guard);
  const hubSeq = withImmutableUpgradeDatabase(join(rawData, hub.path), database => {
    const sequence = databases.hubSequence(database, 'hub');
    replayAutoloopProjection(kernel, database, sequence, guard);
    return sequence;
  });
  guard();
  withImmutableUpgradeDatabase(servicePath, service => {
    requireValue(databases.hubSequence(service, 'service') === hubSeq);
    guard();
    withImmutableUpgradeDatabase(join(rawData, set.localAnswers.path), answers => {
      databases.validateAnswers(answers, guard);
      databases.validateVerifiedAnswers(service, answers, guard);
    });
  });
  guard();
}

async function runUpgradeContracts(deployment: AdmittedDeployment,
  composition: Readonly<{ bytes: number; sha256: string }>, stagingRoot: string, stagingNode: GenerationNode,
  guard: () => void, volume?: InstalledVolume): Promise<'hub-replayed' | 'answer-replayed' | 'research-canary-passed'> {
  const entry = await readRegularFile(deployment.entrypoints.composition, composition.bytes, { root: deployment.root, validate: guard });
  requireValue(entry.length === composition.bytes && sha256(entry) === composition.sha256);
  const source = entry.toString('utf8');
  if (!source.endsWith(upgradeAnswerReplayTrailer)) return 'hub-replayed';
  const research = source.endsWith(upgradeResearchCanaryTrailer + upgradeAnswerReplayTrailer);
  guard();
  const scratch = mkdtempSync(join(stagingRoot, '.answer-replay-'));
  const scratchNode = pin(stat(scratch));
  try {
    const output = execFileSync(process.execPath, ['--permission', '--allow-addons',
      `--allow-fs-read=${deployment.root}/*`, `--allow-fs-read=${scratch}/*`, `--allow-fs-write=${scratch}/*`,
      '--input-type=module', '--eval', `
        const [entry, answers, research] = process.argv.slice(1);
        const runtime = await import(entry);
        const answer = await runtime.replayUpgradeAnswerContract(answers);
        const canary = research ? await runtime.runUpgradeResearchCanary(research) : null;
        process.stdout.write(JSON.stringify({ answer, canary }));
      `, '--', pathToFileURL(deployment.entrypoints.composition).href, join(scratch, 'contract.sqlite'),
      ...(research ? [join(scratch, 'research.sqlite')] : [])], {
      cwd: scratch, env: {}, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL',
      maxBuffer: recordLimit, stdio: ['ignore', 'pipe', 'pipe'],
    });
    guard();
    const result: unknown = JSON.parse(output);
    requireValue(canonicalize(result) === canonicalize({
      answer: { validity: 'audit_only', receipts: 1, resumes: 0, verifiedEvents: 0 },
      canary: research ? { closedBefore: true, recovered: 'duplicate', hubCalls: 2, workGenerations: 1, closedAfter: true } : null,
    }));
    return research ? 'research-canary-passed' : 'answer-replayed';
  } finally {
    requireValue((checkNode(stagingRoot, stagingNode, true, undefined, volume).mode & 0o7777n) === 0o700n);
    checkNode(scratch, scratchNode, true);
    rmSync(scratch, { recursive: true });
  }
}

async function migrateStagedService(input: {
  set: VerifiedCutMaterial; rawData: string; path: string; parent: GenerationNode;
  volume?: InstalledVolume;
  releaseRoot: string; manifestSha256: string; publicationSha256: string; migrate: UpgradeServiceMigrator;
  guard: () => void; confirmCut: () => Promise<void>; onAttempt: () => void;
}) {
  const { set, rawData, path, parent, volume, releaseRoot, manifestSha256, publicationSha256, migrate, guard, confirmCut, onAttempt } = input;
  const found = set.artifacts.find(file => file.path === 'databases/service.sqlite' && file.kind === 'database');
  if (!found) throw new Error('UPGRADE_SERVICE_SNAPSHOT_MISSING');
  const artifact = found;
  const migrationsDir = join(releaseRoot, 'migrations');
  const manifestBytes = await readRegularFile(join(migrationsDir, 'manifest.json'), 64 * 1024, { root: releaseRoot, validate: guard });
  requireValue(sha256(manifestBytes) === manifestSha256);
  const manifest = JSON.parse(manifestBytes.toString()) as MigrationEntry[];
  const source = join(rawData, artifact.path);
  const before = observeServiceMigration(source, guard);
  requireValue(before.history.length <= manifest.length &&
    canonicalize(before.history) === canonicalize(manifest.slice(0, before.history.length)));
  const scratch = path + '.partial';
  const receiptName = '.patrick-service-migration.json';
  async function observe(root: string, rootPin: GenerationNode, retained: boolean) {
    guard();
    requireValue((checkNode(root, rootPin, true, undefined, volume).mode & 0o7777n) === 0o700n &&
      canonicalize(readdirSync(root).sort()) === canonicalize(retained ? [receiptName, 'service.sqlite'] : ['service.sqlite']));
    const database = join(root, 'service.sqlite');
    const receiptFile = join(root, receiptName);
    checkRuntimeAcl(retained ? [root, database, receiptFile] : [root, database]);
    const databaseNode = pin(stat(database), volume);
    requireValue((checkNode(database, databaseNode, false, undefined, volume).mode & 0o7777n) === 0o600n);
    const after = observeServiceMigration(database, guard, before.tables);
    requireValue(canonicalize(after.history) === canonicalize(manifest) && after.factsSha256 === before.factsSha256);
    const output = await fileHash(database);
    guard();
    checkNode(database, databaseNode, false, undefined, volume);
    return bytes({
      format: 'patrick-upgrade-service-migration-v1', publicationSha256, manifestSha256,
      sourceSha256: artifact.hash, factsSha256: after.factsSha256, rootPin, databaseNode, output,
    });
  }
  guard();
  const partial = lstatSync(scratch, { throwIfNoEntry: false });
  const published = lstatSync(path, { throwIfNoEntry: false });
  requireValue(!partial || !published);
  async function publish(rootPin: GenerationNode) {
    guard();
    syncDirectory(scratch, rootPin, volume);
    await confirmCut();
    guard();
    checkNode(scratch, rootPin, true, undefined, volume);
    requireValue(!lstatSync(path, { throwIfNoEntry: false }));
    renameSync(scratch, path);
    syncDirectory(dirname(path), parent, volume);
    checkNode(path, rootPin, true, undefined, volume);
    return true;
  }
  if (partial || published) {
    const retained = partial ? scratch : path;
    const receiptFile = join(retained, receiptName);
    if (partial && !lstatSync(receiptFile, { throwIfNoEntry: false })) return undefined;
    const rootPin = pin(stat(retained), volume);
    const observed = await observe(retained, rootPin, true);
    requireValue((checkNode(receiptFile, pin(stat(receiptFile)), false).mode & 0o7777n) === 0o600n);
    requireValue(observed.equals(await readRegularFile(receiptFile, recordLimit, { root: retained, validate: guard })));
    if (partial) {
      onAttempt();
      await publish(rootPin);
      return observed;
    }
    await confirmCut();
    guard();
    syncDirectory(dirname(path), parent, volume);
    return observed;
  }
  const free = statfsSync(dirname(path), { bigint: true });
  requireValue(free.bsize > 0n && free.bavail * free.bsize >= BigInt(artifact.bytes));
  onAttempt();
  mkdirSync(scratch, { mode: 0o700 });
  const rootPin = pin(stat(scratch), volume);
  checkRuntimeAcl([scratch]);
  const database = join(scratch, 'service.sqlite');
  const checkScratch = () => { guard(); checkNode(scratch, rootPin, true, undefined, volume); };
  await copyUpgradeArtifact(source, database, artifact.bytes, checkScratch);
  const copied = await fileHash(database);
  requireValue(copied.hash === artifact.hash && copied.bytes === artifact.bytes);
  await confirmCut();
  checkScratch();
  migrate(database, migrationsDir, manifest);
  const receipt = await observe(scratch, rootPin, false);
  checkScratch();
  const fd = openSync(database, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
  recordUpgradePublication(join(scratch, receiptName), receipt, rootPin, checkScratch);
  await publish(rootPin);
  return receipt;
}

export function canRestoreOldRelease(input: {
  snapshotVerified: unknown; writerStopped: unknown; writesSinceSwitch: unknown;
}): boolean {
  return input.snapshotVerified === true && input.writerStopped === true && input.writesSinceSwitch === 0;
}

type UpgradeGenerationFile = { path: string; hash: string; bytes: number };
type UpgradeRoleOwner = Readonly<{ uid: number; gid: number }>;

async function publishUpgradeGeneration(input: {
  target: string; scratch: string; attempt: string; dataParent: GenerationNode; stagingParent: GenerationNode;
  volume?: InstalledVolume;
  sourceData: string; sourceServiceUid: number; sourceHub: string; serviceOwner?: UpgradeRoleOwner; hubOwner?: UpgradeRoleOwner;
  generation: Pick<InstalledGeneration, 'id' | 'packageSha256' | 'schema' | 'releaseRoot'>;
  preparationSha256: string; service: string; rawData: string; migration: Buffer; cut: VerifiedCutMaterial;
  guard: () => void; confirmCut: () => Promise<void>; onAttempt: () => void; requirePublished?: boolean;
}) {
  const { target, scratch, volume, sourceData, serviceOwner, hubOwner, guard, confirmCut, onAttempt } = input;
  const receiptName = '.patrick-upgrade-generation.json';
  const localUid = process.geteuid!();
  const prefix = serviceOwner ? serviceDataDirectory + '/' : '';
  const traversal = serviceOwner ? 0o711 : hubOwner ? 0o710 : 0o700;
  type Directory = { path: string; owner?: UpgradeRoleOwner };
  const directories: Directory[] = [{ path: autoloopHubDirectory, owner: hubOwner }];
  if (serviceOwner) directories.push({ path: serviceDataDirectory, owner: serviceOwner });
  const sources: (UpgradeGenerationFile & { source: string; owner?: UpgradeRoleOwner; node: GenerationNode; sourceUid: number })[] = [];
  async function addFile(file: UpgradeGenerationFile, source: string, owner?: UpgradeRoleOwner, sourceUid = localUid) {
    guard();
    const node = pin(stat(source));
    checkNode(source, node, false, sourceUid);
    const observed = await fileHash(source);
    checkNode(source, node, false, sourceUid);
    requireValue(observed.hash === file.hash && observed.bytes === file.bytes);
    sources.push({ ...file, source, owner, node, sourceUid });
  }
  async function captureLive(root: string, path: string, result: UpgradeGenerationFile[], dirs: Directory[]) {
    guard();
    const snapshot = pin(stat(root));
    checkNode(root, snapshot, true, input.sourceServiceUid);
    checkRuntimeAcl([root]);
    dirs.push({ path, owner: serviceOwner });
    for (const name of readdirSync(root).sort()) {
      const file = join(root, name);
      const child = join(path, name);
      const info = stat(file);
      if (info.isDirectory()) await captureLive(file, child, result, dirs);
      else {
        const node = pin(info);
        checkNode(file, node, false, input.sourceServiceUid);
        checkRuntimeAcl([file]);
        const observed = await fileHash(file);
        checkNode(file, node, false, input.sourceServiceUid);
        result.push({ path: child, ...observed });
      }
    }
    checkNode(root, snapshot, true, input.sourceServiceUid);
  }
  async function captureResources() {
    const files: UpgradeGenerationFile[] = [];
    const dirs: Directory[] = [];
    for (const name of dataDirectories) await captureLive(join(sourceData, name), prefix + name, files, dirs);
    return { files, dirs };
  }
  const resources = await captureResources();
  const resourceDigest = ({ dirs, files }: typeof resources) => digest({ dirs: dirs.map(item => item.path), files });
  directories.push(...resources.dirs);
  for (const file of resources.files) {
    await addFile(file, join(sourceData, file.path.slice(prefix.length)), serviceOwner, input.sourceServiceUid);
  }
  const hub = input.cut.artifacts.find(item => item.path === 'databases/hub.sqlite' && item.kind === 'database');
  requireValue(hub);
  const migration = JSON.parse(input.migration.toString()) as { output: { hash: string; bytes: number } };
  await addFile({ path: prefix + 'service.sqlite', ...migration.output }, input.service, serviceOwner);
  const hubDatabase = join(input.rawData, hub.path);
  await addFile({ path: autoloopHubDatabase, hash: hub.hash, bytes: hub.bytes }, hubDatabase, hubOwner);
  const masterKey = join(input.sourceHub, 'master.key');
  const keyInfo = lstatSync(masterKey, { bigint: true, throwIfNoEntry: false });
  if (keyInfo) {
    const uid = hubOwner?.uid ?? localUid;
    const info = checkNode(masterKey, pin(keyInfo), false, uid);
    requireValue((info.mode & 0o7777n) === 0o600n && info.size >= 43n && info.size <= 45n &&
      (!hubOwner || info.gid === BigInt(hubOwner.gid)));
    checkRuntimeAcl([masterKey]);
    await addFile({ path: join(autoloopHubDirectory, 'master.key'), ...await fileHash(masterKey) }, masterKey, hubOwner, uid);
  } else {
    requireValue(!withImmutableUpgradeDatabase(hubDatabase, database => database.prepare('SELECT 1 FROM facts LIMIT 1').get()));
  }
  const answers = input.cut.localAnswers;
  await addFile({ path: prefix + 'answers.sqlite', hash: answers.hash, bytes: answers.bytes },
    join(input.rawData, answers.path), serviceOwner);
  const byPath = new Map(sources.map(file => [file.path, file]));
  withImmutableUpgradeDatabase(input.service, database => {
    for (const row of database.prepare('SELECT sha256, byte_length FROM blobs').iterate()) {
      hash(row.sha256);
      const file = byPath.get(`${prefix}blobs/${row.sha256.slice(0, 2)}/${row.sha256}`);
      requireValue(file?.hash === row.sha256 && file.bytes === row.byte_length);
    }
  });
  const inventory = digest({ directories: directories.map(item => item.path),
    files: sources.map(({ path, hash, bytes }) => ({ path, hash, bytes })) });
  const expectedEntries = new Map<string, string[]>([['.', [receiptName]]]);
  for (const name of [...directories, ...sources].map(item => item.path)) {
    const parent = dirname(name);
    const entries = expectedEntries.get(parent);
    if (entries) entries.push(basename(name));
    else expectedEntries.set(parent, [basename(name)]);
  }
  function inspect(path: string, owner: UpgradeRoleOwner | undefined, directory: boolean, mode: number) {
    const node = pin(stat(path), volume);
    const info = checkNode(path, node, directory, owner?.uid ?? localUid, volume);
    requireValue((info.mode & 0o7777n) === BigInt(mode) && (!owner || info.gid === BigInt(owner.gid)));
    return node;
  }
  async function observe(root: string, withReceipt: boolean) {
    guard();
    const mode = stat(root).mode & 0o7777n;
    requireValue(mode === 0o700n || root === target && mode === BigInt(traversal));
    checkRuntimeAcl([root, ...directories.map(entry => join(root, entry.path))]);
    const dataRoot = inspect(root, hubOwner && { uid: localUid, gid: hubOwner.gid }, true, Number(mode));
    const roles = {} as InstalledGeneration['roles'];
    const roleNames = new Set<string>([...dataFiles, ...dataDirectories, serviceDataDirectory, autoloopHubDirectory, autoloopHubDatabase]);
    const retained = new Map([[root, dataRoot]]);
    for (const { path, owner } of directories) {
      const pathOnDisk = join(root, path);
      const node = inspect(pathOnDisk, owner, true, 0o700);
      retained.set(pathOnDisk, node);
      const role = path.startsWith(prefix) ? path.slice(prefix.length) : path;
      if (roleNames.has(role)) Object.assign(roles, { [role]: node });
    }
    for (const [relative, children] of expectedEntries) {
      const required = children.filter(name => relative !== '.' || name !== receiptName || withReceipt);
      requireValue(canonicalize(readdirSync(join(root, relative)).sort()) === canonicalize(required.sort()));
    }
    for (const entry of directories) {
      if (!expectedEntries.has(entry.path)) requireValue(readdirSync(join(root, entry.path)).length === 0);
    }
    for (const { path, owner, hash, bytes } of sources) {
      guard();
      const file = join(root, path);
      const node = inspect(file, owner, false, 0o600);
      checkRuntimeAcl([file]);
      const observed = await fileHash(file);
      requireValue(observed.hash === hash && observed.bytes === bytes && canonicalize(inspect(file, owner, false, 0o600)) === canonicalize(node));
      const role = path.startsWith(prefix) ? path.slice(prefix.length) : path;
      if (roleNames.has(role)) Object.assign(roles, { [role]: node });
    }
    const generation = { ...input.generation, dataRoot, roles };
    const receipt = bytes({ format: 'patrick-upgrade-generation-v1', preparationSha256: input.preparationSha256, generation, inventory });
    for (const [path, node] of [...retained].reverse()) syncDirectory(path, node, volume);
    return { receipt, generation };
  }
  async function readback(root: string) {
    const result = await observe(root, true);
    const path = join(root, receiptName);
    inspect(path, undefined, false, 0o600);
    requireValue(result.receipt.equals(await readRegularFile(path, recordLimit, { root, validate: guard })));
    return result;
  }
  guard();
  requireValue(input.dataParent.device === input.stagingParent.device);
  const partial = lstatSync(scratch, { throwIfNoEntry: false });
  const installed = lstatSync(target, { throwIfNoEntry: false });
  requireValue(!partial || !installed);
  if (input.requirePublished) requireValue(installed && (installed.mode & 0o7777) === traversal);
  const attempt = bytes({
    format: 'patrick-upgrade-generation-attempt-v1', preparationSha256: input.preparationSha256, generation: input.generation, inventory,
  });
  if (lstatSync(input.attempt, { throwIfNoEntry: false })) {
    inspect(input.attempt, undefined, false, 0o600);
    requireValue(attempt.equals(await readRegularFile(input.attempt, recordLimit, { root: dirname(scratch), validate: guard })));
    syncDirectory(dirname(scratch), input.stagingParent, volume);
  } else {
    requireValue(!partial && !installed);
    await confirmCut();
    guard();
    onAttempt();
    recordUpgradePublication(input.attempt, attempt, input.stagingParent, guard, volume);
  }
  const completePartial = partial && lstatSync(join(scratch, receiptName), { throwIfNoEntry: false });
  if (!completePartial && !installed) {
    if (partial) {
      const scratchNode = inspect(scratch, undefined, true, 0o700);
      checkRuntimeAcl([scratch]);
      await confirmCut();
      guard();
      checkNode(scratch, scratchNode, true, undefined, volume);
      onAttempt();
      rmSync(scratch, { recursive: true });
    }
    const free = statfsSync(dirname(scratch), { bigint: true });
    requireValue(free.bsize > 0n && free.bavail * free.bsize >= sources.reduce((total, file) => total + BigInt(file.bytes), 0n));
    onAttempt();
    mkdirSync(scratch, { mode: 0o700 });
    if (hubOwner) chownSync(scratch, localUid, hubOwner.gid);
    for (const { path, owner } of directories) {
      const child = join(scratch, path);
      mkdirSync(child, { mode: 0o700 });
      if (owner) chownSync(child, owner.uid, owner.gid);
    }
    for (const file of sources) {
      const targetFile = join(scratch, file.path);
      await copyUpgradeArtifact(file.source, targetFile, file.bytes, () => {
        guard();
        checkNode(file.source, file.node, false, file.sourceUid);
      });
      if (file.owner) {
        chownSync(targetFile, file.owner.uid, file.owner.gid);
        const fd = openSync(targetFile, constants.O_RDONLY | constants.O_NOFOLLOW);
        try { fsyncSync(fd); } finally { closeSync(fd); }
      }
    }
    const result = await observe(scratch, false);
    recordUpgradePublication(join(scratch, receiptName), result.receipt, result.generation.dataRoot, guard, volume);
  }
  const result = await readback(installed ? target : scratch);
  requireValue(resourceDigest(await captureResources()) === resourceDigest(resources));
  if (keyInfo) {
    const retainedKey = byPath.get(join(autoloopHubDirectory, 'master.key'))!;
    checkNode(masterKey, retainedKey.node, false, retainedKey.sourceUid);
    requireValue((await fileHash(masterKey)).hash === retainedKey.hash);
    checkNode(masterKey, retainedKey.node, false, retainedKey.sourceUid);
  } else requireValue(!lstatSync(masterKey, { throwIfNoEntry: false }));
  await confirmCut();
  guard();
  if (!installed) {
    onAttempt();
    requireValue(!lstatSync(target, { throwIfNoEntry: false }));
    checkNode(scratch, result.generation.dataRoot, true, undefined, volume);
    renameSync(scratch, target);
  }
  if (!installed || (installed.mode & 0o7777) === 0o700 && traversal !== 0o700) {
    onAttempt();
    chmodSync(target, traversal);
    syncDirectory(target, result.generation.dataRoot, volume);
  }
  syncDirectory(dirname(target), input.dataParent, volume);
  syncDirectory(dirname(scratch), input.stagingParent, volume);
  checkNode(target, result.generation.dataRoot, true, undefined, volume);
  return { generation: result.generation, generationSha256: sha256(result.receipt) };
}

export function installedUpgradePlanSha256(previewSha256: string, nextGeneration: string, cut: UpgradeCutPlan) {
  hash(previewSha256);
  token(nextGeneration);
  return digest({ format: 'patrick-installed-upgrade-plan-v1', previewSha256, nextGeneration, cut });
}

function describeUpgrade(installationId: string, current: Entry, targetSchema: number,
  candidate: Awaited<ReturnType<typeof verifyEmittedRuntimeCandidate>>): UpgradePreview {
  const generation = current.order.generation;
  const { min, max } = candidate.schema;
  requireValue(generation.schema >= min && Number.isSafeInteger(targetSchema) &&
    targetSchema >= generation.schema && targetSchema <= max);
  const plan = {
    installationId, currentGenerationId: generation.id, currentSelectionSha256: current.sha256,
    currentPackageSha256: generation.packageSha256, currentSchema: generation.schema, targetSchema,
    packageSha256: candidate.packageSha256, manifestSha256: candidate.manifestSha256, activationAuthorized: false as const,
  };
  return { ...plan, planSha256: digest({ format: 'patrick-upgrade-preview-v1', ...plan }) };
}

/**
 * Installed-controller construction only. The separately registered owner must exclude
 * all writers/renames to this physical root and its ancestry until callback completion.
 * Registration and release policy never come from the command, pointer or selected tree.
 * The controller signs an exact order only after its command claim and applicable
 * migration, snapshot, role stop and witness checks. This storage API does no admission.
 */
function installationRecord(e: GenerationEnrollment) {
  const key = createPublicKey(e.publicKey);
  requireValue(key.asymmetricKeyType === 'ed25519' && e.root !== sep && resolve(e.root) === e.root);
  token(e.installationId);
  token(e.hostId);
  const identity = projectIdentity(e.identity);
  requireValue(canonicalize(identity) === canonicalize(e.identity) && e.target.os === 'darwin' && ['arm64', 'x64'].includes(e.target.arch));
  return digest({ format, installationId: e.installationId, hostId: e.hostId, identity,
    target: e.target, root: e.root, rootNode: e.rootNode, stores: e.stores,
    ...(e.ownerLockNode === undefined ? {} : { ownerLockNode: e.ownerLockNode }),
    publicKeySha256: sha256(key.export({ format: 'der', type: 'spki' })) });
}

export function installedGenerationOrder(registration: GenerationEnrollment, operationId: string, previous: string | null,
  generationId: string): GenerationOrder {
  token(operationId);
  if (previous !== null) hash(previous);
  const generation = registration.generations.find(candidate => candidate.id === generationId);
  requireValue(generation);
  return { format, installationSha256: installationRecord(registration), operationId, previous, generation: structuredClone(generation),
    ...(registration.hubRole ? { hubRoleSha256: generationHubRoleDigest(registration) } : {}),
    ...(registration.serviceRole ? { serviceRoleSha256: serviceRoleDigest(registration.serviceRole) } : {}) };
}
function generationStorage(registration: GenerationEnrollment, suppliedOwner?: ExclusiveRuntimeStaging, signer?: GenerationRecordSigner,
  validateRegistration?: () => void) {
  const binding = bindRegistration(() => registration);
  const e = binding.value;
  requireValue((suppliedOwner === undefined) !== (e.ownerLockNode === undefined));
  const volume = bindInstalledVolume(e.root, e.rootNode, e.volume, process.geteuid!());
  const owner = suppliedOwner ?? createInstalledRootOwner({ root: e.root, rootNode: e.rootNode, lockNode: e.ownerLockNode! }, volume);
  const checkPinnedNode = (path: string, node: GenerationNode, directory: boolean, uid?: number) =>
    checkNode(path, node, directory, uid, volume);
  const ownerMethod = captureMethod(owner, 'withExclusiveReadRoot');
  const signerMethod = signer === undefined ? undefined : captureMethod(signer, 'signRecord');
  const registeredSign = signerMethod?.value;
  function enrolled() {
    validateRegistration?.();
    binding.validate();
    ownerMethod.validate();
    signerMethod?.validate();
  }
  enrolled();
  const key = createPublicKey(e.publicKey);
  requireValue(key.asymmetricKeyType === 'ed25519' && e.root !== sep && resolve(e.root) === e.root);
  token(e.installationId);
  token(e.hostId);
  if (e.hubOwner !== undefined) {
    requireValue(e.hubRole && canonicalize(Object.keys(e.hubOwner).sort()) === '["gid","uid"]' &&
      [e.hubOwner.uid, e.hubOwner.gid].every(value => Number.isInteger(value) && value > 0 && value <= 0x7fffffff));
  }
  const hubRoleOwner = e.hubRole && createInstalledHubRoleOwner(e.root, e.hubRole, volume);
  const hubRoleSha256 = generationHubRoleDigest(e);
  const serviceRoleSha256 = serviceRoleDigest(e.serviceRole);
  const serviceOwner = e.serviceRole?.controllerOwned ? e.serviceRole : undefined;
  if (serviceOwner) requireValue(serviceOwner.uid !== e.hubOwner?.uid);
  const identity = projectIdentity(e.identity);
  requireValue(canonicalize(identity) === canonicalize(e.identity) && e.target.os === 'darwin' && ['arm64', 'x64'].includes(e.target.arch));
  const installationSha256 = digest({ format, installationId: e.installationId, hostId: e.hostId, identity,
    target: e.target, root: e.root, rootNode: e.rootNode, stores: e.stores,
    ...(e.ownerLockNode === undefined ? {} : { ownerLockNode: e.ownerLockNode }),
    publicKeySha256: sha256(key.export({ format: 'der', type: 'spki' })) });
  const releases = new Map(e.releases.map(release => [release.expected.packageSha256, release]));
  const generations = new Map(e.generations.map(g => [g.id, g]));
  requireValue(releases.size === e.releases.length && new Set(e.generations.map(g => g.id.toLowerCase())).size === e.generations.length);
  const dataNodes = new Set<string>();
  for (const g of generations.values()) {
    token(g.id);
    hash(g.packageSha256);
    const r = releases.get(g.packageSha256)?.expected;
    requireValue(r?.profile === 'deployment-complete' && canonicalize(r.target) === canonicalize(e.target) &&
      Number.isSafeInteger(g.schema) && g.schema >= r.schema.min && g.schema <= r.schema.max);
    const hubName = generationHubDatabase(g.roles);
    const directories = hubName === autoloopHubDatabase ? [...dataDirectories, autoloopHubDirectory] : dataDirectories;
    const nestedService = Object.hasOwn(g.roles, serviceDataDirectory);
    requireValue(!nestedService || serviceOwner);
    const roles = [...dataFiles, hubName, ...directories, ...(nestedService ? [serviceDataDirectory] : [])];
    requireValue(canonicalize(Object.keys(g.roles).sort()) === canonicalize(roles.sort()));
    for (const node of [g.dataRoot, ...Object.values(g.roles)]) {
      const id = canonicalize(node);
      requireValue(!dataNodes.has(id));
      dataNodes.add(id);
    }
  }

  function buildOrder(operationId: string, previous: string | null, generationId: string,
    hubDigest: string | undefined, serviceDigest: string | undefined): GenerationOrder {
    enrolled();
    token(operationId);
    if (previous !== null) hash(previous);
    const generation = generations.get(generationId);
    requireValue(generation);
    if (hubDigest !== undefined) hash(hubDigest);
    if (serviceDigest !== undefined) hash(serviceDigest);
    return { format, installationSha256, operationId, previous, generation: structuredClone(generation),
      ...(hubDigest === undefined ? {} : { hubRoleSha256: hubDigest }),
      ...(serviceDigest === undefined ? {} : { serviceRoleSha256: serviceDigest }) };
  }
  function order(operationId: string, previous: string | null, generationId: string) {
    return buildOrder(operationId, previous, generationId, hubRoleSha256, serviceRoleSha256);
  }
  function signatureValid(payload: Buffer, signature: string) {
    return typeof signature === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(signature) &&
      Buffer.from(signature, 'base64').toString('base64') === signature && verify(null, payload, key, Buffer.from(signature, 'base64'));
  }
  function authenticate(signed: SignedGenerationOrder): Entry {
    const { operationId, previous, generation } = signed.order;
    const exact = buildOrder(operationId, previous, generation.id, signed.order.hubRoleSha256, signed.order.serviceRoleSha256);
    const payload = bytes(exact);
    requireValue(canonicalize(signed.order) === payload.toString() && signatureValid(payload, signed.signature) &&
      canonicalize(signed) === canonicalize({ order: exact, signature: signed.signature }) && bytes(signed).length <= recordLimit);
    return { order: exact, sha256: sha256(payload) };
  }
  function boundary(lease: Lease) {
    enrolled();
    lease.guard();
    requireValue(lease.root === e.root);
    checkPinnedNode(e.root, e.rootNode, true);
    for (const name of storeDirectories) checkPinnedNode(join(e.root, name), e.stores[name], true);
    requireValue(e.rootNode.device === e.stores.history.device);
  }
  function upgradeBoundary(lease: Lease) {
    boundary(lease);
    const { lima } = e.stores;
    if (lima !== undefined && e.retiredLimaNode !== undefined) {
      requireValue(canonicalize(lima) === canonicalize(e.retiredLimaNode));
    }
    const retired = lima === undefined ? e.retiredLimaNode : lima;
    if (retired !== undefined) checkPinnedNode(join(e.root, 'lima'), retired, true);
  }
  function physical(g: InstalledGeneration) {
    checkPinnedNode(join(e.root, 'releases', g.packageSha256), g.releaseRoot, true);
    const path = join(e.root, 'data', g.id);
    const dataRoot = checkPinnedNode(path, g.dataRoot, true);
    const servicePath = generationServiceData(path, g.roles);
    const dataOwner = servicePath === path ? undefined : serviceOwner;
    if (dataOwner) {
      requireValue((dataRoot.mode & 0o7777n) === 0o711n);
      const serviceDirectory = checkPinnedNode(servicePath, g.roles.service!, true, dataOwner.uid);
      requireValue(serviceDirectory.gid === BigInt(dataOwner.gid) && (serviceDirectory.mode & 0o7777n) === 0o700n);
    } else requireValue(!lstatSync(join(path, serviceDataDirectory), { throwIfNoEntry: false }));
    const hubName = generationHubDatabase(g.roles);
    const hubEntry = hubName === autoloopHubDatabase ? autoloopHubDirectory : hubName;
    for (const entry of [autoloopHubDirectory, flatAutoloopHubDatabase, legacyHubDatabase]) {
      if (entry !== hubEntry) requireValue(!lstatSync(join(path, entry), { throwIfNoEntry: false }));
    }
    if (hubEntry === autoloopHubDirectory) {
      const hubDirectory = checkPinnedNode(join(path, hubEntry), g.roles[hubEntry]!, true, e.hubOwner?.uid);
      const hubDatabase = checkPinnedNode(join(path, hubName), g.roles[hubName]!, false, e.hubOwner?.uid);
      requireValue((hubDirectory.mode & 0o7777n) === 0o700n &&
        (e.hubOwner === undefined || (hubDirectory.gid === BigInt(e.hubOwner.gid) &&
          hubDatabase.gid === BigInt(e.hubOwner.gid) && (hubDatabase.mode & 0o7777n) === 0o600n)));
    } else {
      checkPinnedNode(join(path, hubName), g.roles[hubName]!, false);
    }
    for (const name of [...dataFiles, ...dataDirectories]) {
      const directory = name !== 'service.sqlite' && name !== 'answers.sqlite';
      const node = checkPinnedNode(join(servicePath, name), g.roles[name], directory, dataOwner?.uid);
      if (dataOwner) {
        requireValue(node.gid === BigInt(dataOwner.gid) && (node.mode & 0o7777n) === (directory ? 0o700n : 0o600n) &&
          !lstatSync(join(path, name), { throwIfNoEntry: false }));
      }
    }
  }
  async function withGeneration<T>(lease: Lease, g: InstalledGeneration, use: (deployment: AdmittedDeployment) => Promise<T>,
    signal?: AbortSignal) {
    boundary(lease);
    signal?.throwIfAborted();
    requireValue(process.platform === e.target.os && process.arch === e.target.arch);
    physical(g);
    const release = releases.get(g.packageSha256)!;
    // Borrow the already-held outer owner. Both verifier calls see the same
    // private port. They cannot re-enter or acquire a different native lock.
    const staging = deriveRuntimeStaging(lease, lease.root);
    const receipt = await verifyEmittedRuntimeCandidate(join(e.root, 'packages', g.packageSha256 + '.json'), {
      staging, expected: release.expected, policy: release.policy,
    });
    boundary(lease);
    signal?.throwIfAborted();
    const deploymentOptions = { staging, releasesRoot: join(e.root, 'releases'), hubGroup: e.hubOwner?.gid,
      serviceGroup: g.roles.service ? serviceOwner?.gid : undefined };
    return withPublishedDeployment(receipt, deploymentOptions, async installed => {
      requireValue(installed.packageSha256 === g.packageSha256 && installed.root === join(e.root, 'releases', g.packageSha256));
      boundary(lease);
      physical(g);
      try { return await use(installed); } finally { boundary(lease); physical(g); }
    });
  }
  const history = join(e.root, 'history');
  const currentPath = join(e.root, 'current');
  function completionBytes(entry: Entry, selected: GenerationNode) {
    return bytes({ format: 'patrick-installed-owner-flush-v1', installationSha256, operationId: entry.order.operationId,
      orderSha256: entry.sha256, selected });
  }
  function uncertain(operationId: string) {
    return Object.assign(new Error('GENERATION_SELECTION_UNCERTAIN'), { code: 'GENERATION_SELECTION_UNCERTAIN', operationId });
  }
  function selectionHistory() {
    const entries = readdirSync(history, { withFileTypes: true });
    requireValue(entries.length <= maxRecords * 2 + maxInstallJournalFiles);
    const selection = entries.filter(entry => !entry.isFile() || !isLifecycleRecordName(entry.name));
    requireValue(selection.length <= maxRecords * 2);
    return selection.map(entry => entry.name);
  }
  async function readState(lease: Lease, operationId?: string, unusedGeneration?: string, ownedScratch?: GenerationNode): Promise<State> {
    boundary(lease);
    const entries = selectionHistory();
    const names = entries.filter(name => name.endsWith('.json'));
    requireValue(names.length <= maxRecords);
    const completions = new Map<string, { path: string; signature: string }>();
    for (const name of entries) {
      if (name.endsWith('.json')) continue;
      const match = /^([A-Za-z0-9][A-Za-z0-9_-]{0,79})\.([a-f0-9]{128})\.durable$/.exec(name);
      requireValue(match && !completions.has(match[1]));
      completions.set(match[1], { path: join(history, name), signature: Buffer.from(match[2], 'hex').toString('base64') });
    }
    const children = new Map<string | null, Entry>();
    const usedGenerations = new Set<string>();
    const nodes = new Map<string, ReturnType<typeof stat>>();
    let historical: Entry | null = null;
    for (const name of names) {
      requireValue(name.endsWith('.json'));
      const id = name.slice(0, -5);
      token(id);
      if (operationId?.toLowerCase() === id.toLowerCase()) requireValue(operationId === id);
      const path = join(history, name);
      const info = stat(path);
      requireValue(realpathSync.native(path) === path && info.isFile() && info.uid === BigInt(process.geteuid!()) &&
        (info.mode & 0o7777n) === 0o600n && info.nlink >= 1n && info.nlink <= 3n);
      const raw = await readRegularFile(path, recordLimit, { root: e.root, validate: () => boundary(lease) });
      boundary(lease);
      const stored = JSON.parse(raw.toString()) as { body: RecordBody; signature: string };
      const record = authenticate(stored.body.authorization);
      const node = pin(info, volume);
      const body: RecordBody = { format: 'patrick-installed-selection-record-v1', authorization: stored.body.authorization, node };
      requireValue(signatureValid(bytes(body), stored.signature) && raw.equals(bytes({ body, signature: stored.signature })) && id === record.order.operationId &&
        record.order.generation.id !== unusedGeneration && !children.has(record.order.previous) && !usedGenerations.has(record.order.generation.id));
      const completion = completions.get(id);
      if (completion) {
        const link = stat(completion.path);
        requireValue(realpathSync.native(completion.path) === completion.path && link.dev === info.dev && link.ino === info.ino &&
          signatureValid(completionBytes(record, node), completion.signature));
      }
      nodes.set(id, info);
      children.set(record.order.previous, record);
      usedGenerations.add(record.order.generation.id);
      if (id === operationId) historical = record;
    }
    for (const id of completions.keys()) requireValue(nodes.has(id));
    const chain: Entry[] = [];
    let predecessor: string | null = null;
    for (let i = 0; i < names.length; i++) {
      const entry = children.get(predecessor);
      requireValue(entry);
      chain.push(entry);
      predecessor = entry.sha256;
    }
    const tail = chain.at(-1) ?? null;
    const prior = chain.at(-2) ?? null;
    const observed = lstatSync(currentPath, { bigint: true, throwIfNoEntry: false });
    let current: Entry | null = null;
    if (observed) {
      requireValue(observed.isFile() && realpathSync.native(currentPath) === currentPath);
      // Current must be the very same inode as its authenticated retained record.
      for (const candidate of [tail, prior]) {
        if (!candidate) continue;
        const retained = nodes.get(candidate.order.operationId)!;
        if (retained.dev === observed.dev && retained.ino === observed.ino) current = candidate;
      }
      requireValue(current);
    } else requireValue(!prior);
    const pending = tail && !completions.has(tail.order.operationId) ? tail : null;
    // A confirmed tail must still own current. Earlier entries must have their
    // original completed links before a subsequent selection can be accepted.
    requireValue(pending || current === tail);
    for (const entry of chain) {
      const id = entry.order.operationId;
      const completed = completions.has(id);
      requireValue(completed || entry === pending);
      const info = nodes.get(id)!;
      const links = 1n + BigInt(completed) + BigInt(entry === current);
      if (entry === pending && entry !== current && info.nlink === links + 1n) {
        const scratch = stat(join(e.root, '.selection-' + id));
        requireValue(scratch.dev === info.dev && scratch.ino === info.ino);
      } else requireValue(info.nlink === links);
    }
    // A create may have succeeded even when its acknowledgement was lost.  A
    // scratch without its authenticated history link is not evidence of absence,
    // and it must block *all* later selections, not just the same operation ID.
    for (const name of readdirSync(e.root)) {
      if (!name.toLowerCase().startsWith('.selection-')) continue;
      const id = name.slice('.selection-'.length);
      if (name !== '.selection-' + id || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(id)) {
        throw uncertain(operationId ?? 'unknown');
      }
      const scratchPath = join(e.root, name);
      const scratch = lstatSync(scratchPath, { bigint: true, throwIfNoEntry: false });
      if (!scratch) throw uncertain(id);
      if (pending?.order.operationId === id) {
        const retained = nodes.get(id)!;
        if (scratch.dev !== retained.dev || scratch.ino !== retained.ino) throw uncertain(id);
      } else if (id === operationId && ownedScratch) {
        checkPinnedNode(scratchPath, ownedScratch, false);
      } else throw uncertain(id);
    }
    boundary(lease);
    return { current, pending, historical: historical === pending ? null : historical };
  }
  async function verifyObservation(lease: Lease, state: State, operationId?: string) {
    for (const entry of new Set([state.current, state.pending, state.historical])) {
      if (entry) await withGeneration(lease, entry.order.generation, async () => {});
      boundary(lease);
    }
    const observed = await readState(lease, operationId);
    boundary(lease);
    requireValue(canonicalize(observed) === canonicalize(state));
    return state;
  }
  async function observe(operationId?: string) {
    if (operationId !== undefined) token(operationId);
    enrolled();
    const result = await leased(owner, async lease => verifyObservation(lease, await readState(lease, operationId), operationId), true, enrolled);
    enrolled();
    return result;
  }
  async function useConfirmed<T>(use: UseConfirmation<T>, signal?: AbortSignal) {
    return leased(owner, async lease => {
      signal?.throwIfAborted();
      const state = await readState(lease);
      const current = state.current;
      if (!current || state.pending) throw new Error('INSTALLED_ROLE_SELECTION_REQUIRED');
      const generation = current.order.generation;
      const selectedSha256 = current.sha256;
      return withGeneration(lease, generation, async deployment => {
        function guard() {
          boundary(lease);
          physical(generation);
        }
        async function assertCurrent() {
          guard();
          const observed = await readState(lease);
          guard();
          if (observed.current?.sha256 !== selectedSha256 || observed.pending) {
            throw new Error('INSTALLED_ROLE_SELECTION_REQUIRED');
          }
        }
        await assertCurrent();
        signal?.throwIfAborted();
        const result = await use(structuredClone(current), deployment, guard);
        await assertCurrent();
        return result;
      }, signal);
    }, true, enrolled);
  }
  async function previewUpgrade(packageSha256: string, targetSchema: number, storage: UpgradePreviewStorage): Promise<UpgradePreview> {
    const release = releases.get(packageSha256);
    requireValue(release?.expected.profile === 'deployment-complete' &&
      canonicalize(release.expected.target) === canonicalize(e.target));
    return leased(owner, async lease => {
      upgradeBoundary(lease);
      const state = await readState(lease);
      const { current } = state;
      requireValue(current && !state.pending);
      const generation = current.order.generation;
      const dataRoot = generationServiceData(join(e.root, 'data', generation.id), generation.roles);
      requireValue(packageSha256 !== generation.packageSha256 && storage.dataRoot === dataRoot &&
        storage.databasePath === join(dataRoot, 'service.sqlite') && storage.credentialDirectory === join(dataRoot, 'credentials'));
      const candidate = await verifyEmittedRuntimeCandidate(join(e.root, 'packages', packageSha256 + '.json'),
        { ...release, staging: deriveRuntimeStaging(lease, lease.root) });
      requireCurrentRuntimeInventory(candidate);
      await verifyObservation(lease, state);
      upgradeBoundary(lease);
      return describeUpgrade(e.installationId, current, targetSchema, candidate);
    }, true, enrolled);
  }
  async function prepareUpgradeRelease(targetSchema: number, stagingNode: GenerationNode,
    cut: MaintenanceCutReadbackRegistration, action: UpgradeReleaseAction, backup: UpgradeCutReader, databases: UpgradeDatabasePorts,
    selection?: UpgradeReleaseEnrollment['selection']) {
    const { claimSha256, planSha256, ...cutPlan } = cut.subject;
    const { installationId, generationId, selectionSha256, releaseSha256, upgradeOperationId } = cutPlan;
    const nextGeneration = cut.lifecycle.plan.nextGeneration;
    token(nextGeneration);
    token(upgradeOperationId);
    hash(claimSha256);
    requireValue(installationId === e.installationId && canonicalize(projectIdentity(cut.target.identity)) === canonicalize(identity));
    const release = releases.get(releaseSha256);
    requireValue(release?.expected.profile === 'deployment-complete');
    const stagingRoot = join(e.root, 'staging');
    const releasesRoot = join(e.root, 'releases');
    const destination = join(stagingRoot, '.upgrade-' + upgradeOperationId);
    const publicationRecord = destination + '.published.json';
    const preparationRecord = destination + '.prepared.json';
    const canaryRecord = destination + '.prepared-canary.json';
    const selectionRecord = destination + '.selection.json';
    const published = join(releasesRoot, releaseSha256);
    const selectionOrder = selection && order(upgradeOperationId, selectionSha256, nextGeneration);
    const selectedResult = selectionOrder && selection && {
      status: 'generation-selected' as const, generationId: nextGeneration, selectionSha256: digest(selectionOrder),
      preparationSha256: selection.preparationSha256, generationSha256: selection.generationSha256,
    };
    const selectionHold = selection && captureMethod(selection, 'withCutFence');
    const selectionProof = selectedResult && bytes({
      format: 'patrick-upgrade-selection-proof-v1', installationSha256, operationId: upgradeOperationId,
      selectionSha256: selectedResult.selectionSha256, preparationSha256: selectedResult.preparationSha256,
      generationSha256: selectedResult.generationSha256,
    });
    if (selectionOrder && selectedResult) {
      hash(selectedResult.preparationSha256);
      hash(selectedResult.generationSha256);
      requireValue(selectionOrder.generation.packageSha256 === releaseSha256 && selectionOrder.generation.schema === targetSchema);
    }
    async function verifySelectionProof(guard: () => void) {
      const info = lstatSync(selectionRecord, { bigint: true, throwIfNoEntry: false });
      if (!info || !selectionProof) return false;
      const node = pin(info);
      const check = () => {
        guard();
        requireValue((checkNode(selectionRecord, node, false).mode & 0o7777n) === 0o600n);
      };
      const stored = await readRegularFile(selectionRecord, recordLimit, { root: stagingRoot, validate: check });
      const { proof, signature } = JSON.parse(stored.toString()) as { proof: unknown; signature: string };
      requireValue(stored.equals(bytes({ proof, signature })) && selectionProof.equals(bytes(proof)) &&
        signatureValid(selectionProof, signature));
      return true;
    }
    async function observeCompletedSelection(lease: Lease, state: State) {
      if (!selectedResult) return;
      if (state.pending?.sha256 === selectedResult.selectionSha256) throw uncertain(upgradeOperationId);
      if (state.historical) {
        requireValue(state.historical.sha256 === selectedResult.selectionSha256);
        requireValue(await verifySelectionProof(() => {
          upgradeBoundary(lease);
          requireValue((checkPinnedNode(stagingRoot, stagingNode, true).mode & 0o7777n) === 0o700n);
        }));
        await verifyObservation(lease, state, upgradeOperationId);
        upgradeBoundary(lease);
        return selectedResult;
      }
    }
    let attempted = false;
    try {
      if (selectedResult) {
        const completed = await leased(owner, async lease =>
          observeCompletedSelection(lease, await readState(lease, upgradeOperationId)), true, enrolled);
        if (completed) return completed;
      }
      const prepare = (checkWriters: () => void) => leased(owner, async lease => {
        const guard = () => {
          checkWriters();
          upgradeBoundary(lease);
          const info = checkPinnedNode(stagingRoot, stagingNode, true);
          requireValue(stagingNode.device === e.stores.releases.device && (info.mode & 0o7777n) === 0o700n);
        };
        const state = await readState(lease, selectionOrder?.operationId);
        const { current } = state;
        guard();
        if (selectedResult) {
          const completed = await observeCompletedSelection(lease, state);
          if (completed) return completed;
        }
        requireValue(current && !state.pending && current.sha256 === selectionSha256 &&
          current.order.generation.id === generationId && current.order.generation.packageSha256 !== releaseSha256 &&
          generationId.toLowerCase() !== nextGeneration.toLowerCase());
        await withGeneration(lease, current.order.generation, async () => {});
        const staging = deriveRuntimeStaging(lease, lease.root, { stagingRoot, releasesRoot });
        const candidate = await verifyEmittedRuntimeCandidate(join(e.root, 'packages', releaseSha256 + '.json'), { ...release, staging });
        // A historical candidate can only reach the exact, existing publication receipt.
        if (action !== 'readback' || !lstatSync(publicationRecord, { throwIfNoEntry: false })) requireCurrentRuntimeInventory(candidate);
        const preview = describeUpgrade(installationId, current, targetSchema, candidate);
        requireValue(installedUpgradePlanSha256(preview.planSha256, nextGeneration, cutPlan) === planSha256);
        const observeCut = async () => {
          const observed = await readState(lease);
          requireValue(observed.current?.sha256 === selectionSha256 && !observed.pending);
          const observedCut = await backup.read();
          guard();
          physical(current.order.generation);
          return observedCut;
        };
        const initialCut = await observeCut();
        const confirmCut = async () => requireValue(canonicalize(await observeCut()) === canonicalize(initialCut));
        const confirmCutForCommit = async () => {
          requireValue(canonicalize(await backup.read()) === canonicalize(initialCut));
          guard();
          physical(current.order.generation);
        };
        const access = { hubGroup: e.hubOwner?.gid, serviceGroup: serviceOwner?.gid };
        if (lstatSync(destination, { throwIfNoEntry: false })) return { status: 'interrupted' as const };
        if (!lstatSync(published, { throwIfNoEntry: false })) {
          requireValue(!lstatSync(publicationRecord, { throwIfNoEntry: false }));
          if (action !== 'execute') {
            requireValue(!selectionOrder);
            return { status: 'pending' as const };
          }
          const free = statfsSync(stagingRoot, { bigint: true });
          const needed = candidate.materials.reduce((total, file) => total + BigInt(file.bytes), 0n);
          requireValue(free.bsize > 0n && free.bavail * free.bsize >= needed);
          attempted = true;
          const stage = await stageVerifiedEmittedRuntime(candidate, { staging, destination, ...access });
          await publishStagedDeployment(candidate, stage, guard, confirmCut);
        }
        const receipt = { packageSha256: releaseSha256, manifestSha256: candidate.manifestSha256, cutManifestSha256: initialCut.manifestHash };
        let reverifyGeneration: (() => Promise<void>) | undefined;
        const result = await withPublishedDeployment(candidate, { staging, releasesRoot, ...access }, async deployment => {
          await confirmCut();
          guard();
          const releaseNode = pin(stat(published), volume);
          const effectiveReceipt = bytes({
            format: 'patrick-upgrade-publication-v1', claimSha256, planSha256,
            fenceReceiptId: initialCut.fenceReceiptId, releaseNode, receipt,
          });
          const existing = lstatSync(publicationRecord, { bigint: true, throwIfNoEntry: false });
          if (existing) {
            requireValue((checkNode(publicationRecord, pin(existing), false).mode & 0o7777n) === 0o600n);
            const observed = await readRegularFile(publicationRecord, recordLimit, { root: stagingRoot, validate: guard });
            requireValue(observed.equals(effectiveReceipt));
            if (action === 'prepare-generation' || action === 'publish-generation' || selectionOrder) {
              const manifest = candidate.materials.find(file => file.path === 'migrations/manifest.json');
              requireValue(manifest);
              const rawData = destination + '.data';
              const migratedService = destination + '.service';
              const nativeHub = generationHubDatabase(current.order.generation.roles) !== legacyHubDatabase;
              const initializer = deployment.autoloopHub?.initializer;
              if (nativeHub) requireValue(initializer);
              const onAttempt = () => {
                requireValue(!selectionOrder);
                attempted = true;
              };
              const publicationSha256 = sha256(effectiveReceipt);
              const prepared = await backup.useVerifiedSet(initialCut, async set => {
                if (!await stageUpgradeData(set, rawData, stagingNode, guard, confirmCut, onAttempt, volume)) return undefined;
                const migration = await migrateStagedService({ set, rawData, path: migratedService, parent: stagingNode, volume,
                  releaseRoot: deployment.root, manifestSha256: manifest.sha256, publicationSha256,
                  migrate: databases.migrateService, guard, confirmCut, onAttempt });
                if (!migration) return undefined;
                if (nativeHub && initializer) await replayStagedUpgradeCompanions(set, rawData,
                  join(migratedService, 'service.sqlite'), initializer, databases, guard);
                return migration;
              });
              if (!prepared) return { status: 'interrupted' as const };
              let status: 'service-migrated' | Awaited<ReturnType<typeof runUpgradeContracts>> = 'service-migrated';
              if (nativeHub) {
                await confirmCut();
                const composition = candidate.materials.find(file => file.path === 'runtime/composition.mjs');
                requireValue(composition);
                status = await runUpgradeContracts(deployment, composition, stagingRoot, stagingNode, guard, volume);
              }
              await confirmCut();
              guard();
              const preparationBody = {
                format: 'patrick-upgrade-preparation-v1', operationId: upgradeOperationId,
                generationId: nextGeneration, sourceSelectionSha256: selectionSha256, targetSchema,
                publicationSha256, release: receipt, serviceMigrationSha256: sha256(prepared), replay: status,
              };
              const preparation = bytes(preparationBody);
              async function verifyRetained(path: string, expected: Buffer) {
                const retained = lstatSync(path, { bigint: true, throwIfNoEntry: false });
                if (!retained) return false;
                const node = pin(retained);
                const checkPreparation = () => {
                  guard();
                  requireValue((checkNode(path, node, false).mode & 0o7777n) === 0o600n);
                };
                checkPreparation();
                requireValue(expected.equals(await readRegularFile(path, recordLimit, {
                  root: stagingRoot, validate: checkPreparation,
                })));
                return true;
              }
              const canary = status === 'research-canary-passed';
              if (canary) await verifyRetained(preparationRecord, bytes({ ...preparationBody, replay: 'answer-replayed' }));
              const preparedPath = canary ? canaryRecord : preparationRecord;
              if (!await verifyRetained(preparedPath, preparation)) {
                onAttempt();
                recordUpgradePublication(preparedPath, preparation, stagingNode, guard, volume);
              }
              const preparationSha256 = sha256(preparation);
              if (selectedResult) requireValue(canary && preparationSha256 === selectedResult.preparationSha256);
              if ((action === 'publish-generation' || selectionOrder) && canary) {
                const dataParent = join(e.root, 'data');
                const predecessor = current.order.generation;
                const predecessorRoot = join(dataParent, predecessor.id);
                const sourceData = generationServiceData(predecessorRoot, predecessor.roles);
                const readGeneration = (confirm: () => Promise<void>) => backup.useVerifiedSet(initialCut, cut => publishUpgradeGeneration({
                  target: join(dataParent, nextGeneration), scratch: destination + '.generation.partial',
                  attempt: destination + '.generation-attempt.json',
                  dataParent: e.stores.data, stagingParent: stagingNode, volume, sourceData, serviceOwner, hubOwner: e.hubOwner,
                  sourceServiceUid: sourceData === predecessorRoot ? process.geteuid!() : serviceOwner!.uid,
                  sourceHub: dirname(join(predecessorRoot, generationHubDatabase(predecessor.roles))),
                  generation: { id: nextGeneration, schema: targetSchema, packageSha256: releaseSha256, releaseRoot: releaseNode },
                  preparationSha256, service: join(migratedService, 'service.sqlite'), migration: prepared, rawData, cut,
                  guard, confirmCut: confirm, onAttempt, requirePublished: selectionOrder !== undefined,
                }));
                const result = await readGeneration(confirmCut);
                if (selectionOrder && selectedResult) {
                  const verifyGeneration = (observed: Awaited<ReturnType<typeof readGeneration>>) =>
                    requireValue(observed.generationSha256 === selectedResult.generationSha256 &&
                      canonicalize(observed.generation) === canonicalize(selectionOrder.generation));
                  verifyGeneration(result);
                  reverifyGeneration = async () => verifyGeneration(await readGeneration(confirmCutForCommit));
                }
                return { status: 'generation-published' as const, receipt, generationId: nextGeneration, preparationSha256, ...result };
              }
              return { status, receipt, generationId: nextGeneration, preparationSha256 };
            }
            if (action === 'execute') {
              attempted = true;
              syncDirectory(stagingRoot, stagingNode, volume);
            }
            return { status: 'published' as const, receipt };
          }
          requireValue(!selectionOrder);
          if (action !== 'execute') return { status: 'interrupted' as const };
          attempted = true;
          syncDirectory(stagingRoot, stagingNode, volume);
          syncDirectory(releasesRoot, e.stores.releases, volume);
          checkPinnedNode(published, releaseNode, true);
          recordUpgradePublication(publicationRecord, effectiveReceipt, stagingNode, guard, volume);
          return { status: 'published' as const, receipt };
        });
        await confirmCut();
        if (selectionOrder && selectedResult) {
          requireValue(reverifyGeneration && signer && registeredSign && selectionProof && selectionHold &&
            result.status === 'generation-published');
          const reverify = reverifyGeneration;
          const completion = Symbol();
          let active = true;
          let work: Promise<symbol> | undefined;
          try {
            selectionHold.validate();
            const completed = await Reflect.apply(selectionHold.value, selection, [cut.subject, initialCut, (guardFence: () => void) => {
              requireValue(active && !work && typeof guardFence === 'function');
              work = (async () => {
                const guardSelection = () => {
                  requireValue(active);
                  selectionHold.validate();
                  guard();
                  guardFence();
                };
                guardSelection();
                await confirmCut();
                if (!await verifySelectionProof(guardSelection)) {
                  const signature = await Reflect.apply(registeredSign, signer, [selectionProof]);
                  guardSelection();
                  requireValue(signatureValid(selectionProof, signature));
                  recordUpgradePublication(selectionRecord, bytes({ proof: JSON.parse(selectionProof.toString()), signature }),
                    stagingNode, guardSelection, volume);
                }
                guardSelection();
                syncDirectory(stagingRoot, stagingNode, volume);
                const signature = await Reflect.apply(registeredSign, signer, [bytes(selectionOrder)]);
                guardSelection();
                await selectReserved(canonicalize({ order: selectionOrder, signature }), guardSelection, lease, reverify, guard,
                  () => { attempted = true; });
                guardSelection();
                return completion;
              })();
              return work;
            }]);
            requireValue(work && completed === completion && await work === completion);
          } finally {
            active = false;
            await work?.catch(error => {
              if (error instanceof Error && error.message === 'GENERATION_SELECTION_UNCERTAIN') attempted = true;
            });
          }
          return selectedResult;
        }
        return result;
      }, true, enrolled);
      return await (action === 'readback' ? prepare(() => {}) : withStoppedWriters(prepare));
    } catch (error) {
      if (attempted || selectionOrder && error instanceof Error && error.message === 'GENERATION_SELECTION_UNCERTAIN') {
        return { status: 'interrupted' as const };
      }
      throw error;
    }
  }
  async function selectReserved(envelope: string, checkRole: () => void, heldLease?: Lease, verifyBeforeCommit?: () => Promise<void>,
    checkLocal?: () => void, onWrite?: () => void) {
    enrolled();
    requireValue(typeof envelope === 'string' && Buffer.byteLength(envelope) <= recordLimit);
    const signed = JSON.parse(envelope) as SignedGenerationOrder;
    requireValue(canonicalize(signed) === envelope);
    const next = authenticate(signed);
    const id = next.order.operationId;
    let attempted = false;
    function checkSelection(lease: Lease) {
      checkRole?.();
      boundary(lease);
    }
    try {
      const execute = async (lease: Lease) => {
        const state = await readState(lease, id);
        checkSelection(lease);
        if (state.pending?.sha256 === next.sha256) throw uncertain(id);
        if (state.historical) {
          requireValue(state.historical.sha256 === next.sha256);
          return verifyObservation(lease, state, id);
        }
        requireValue(!state.pending && (state.current?.sha256 ?? null) === next.order.previous);
        const currentRoleSha256 = state.current?.order.hubRoleSha256;
        if ((currentRoleSha256 !== undefined && currentRoleSha256 !== hubRoleSha256) ||
            next.order.hubRoleSha256 !== hubRoleSha256) throw new Error('INSTALLED_HUB_REGISTRATION_REQUIRED');
        const currentServiceRoleSha256 = state.current?.order.serviceRoleSha256;
        if (state.current && currentServiceRoleSha256 === undefined && serviceRoleSha256 !== undefined) {
          throw new Error('INSTALLED_SERVICE_FENCE_REQUIRES_FRESH_INSTALL');
        }
        if ((currentServiceRoleSha256 !== undefined && currentServiceRoleSha256 !== serviceRoleSha256) ||
            next.order.serviceRoleSha256 !== serviceRoleSha256) throw new Error('INSTALLED_SERVICE_REGISTRATION_REQUIRED');
        requireValue(selectionHistory().filter(name => name.endsWith('.json')).length < maxRecords);
        if (state.current) { await withGeneration(lease, state.current.order.generation, async () => {}); checkSelection(lease); }
        return withGeneration(lease, next.order.generation, async () => {
          const before = await readState(lease, id, next.order.generation.id);
          checkSelection(lease);
          requireValue(canonicalize(before) === canonicalize(state));
          const stage = join(e.root, '.selection-' + id);
          const record = join(history, id + '.json');
          requireValue(signer && registeredSign);
          attempted = true;
          const fd = openSync(stage, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
          try {
            const node = pin(fstatSync(fd, { bigint: true }), volume);
            let envelope: Buffer;
            try {
              const body: RecordBody = { format: 'patrick-installed-selection-record-v1', authorization: signed, node };
              const signature = await Reflect.apply(registeredSign, signer, [bytes(body)]);
              if (verifyBeforeCommit) await verifyBeforeCommit();
              checkSelection(lease);
              envelope = bytes({ body, signature });
              requireValue(signatureValid(bytes(body), signature) && envelope.length <= recordLimit);
              const confirmed = await readState(lease, id, next.order.generation.id, node);
              checkSelection(lease);
              requireValue(canonicalize(confirmed) === canonicalize(state));
              checkPinnedNode(stage, node, false);
            } catch (error) {
              if (checkLocal) {
                checkLocal();
                const empty = checkPinnedNode(stage, node, false);
                requireValue(empty.size === 0n && empty.nlink === 1n);
                unlinkSync(stage);
                syncDirectory(e.root, e.rootNode, volume);
                attempted = false;
              }
              throw error;
            }
            onWrite?.();
            writeFileSync(fd, envelope);
            fsyncSync(fd);
          } finally { closeSync(fd); }
          checkSelection(lease);
          linkSync(stage, record);
          syncDirectory(history, e.stores.history, volume);
          checkSelection(lease);
          // After this point the record forbids a second attempt even on restart.
          renameSync(stage, currentPath);
          syncDirectory(e.root, e.rootNode, volume);
          // Only a successful owner fsync can issue this signature. Its create-only
          // history name is a third link to the same authenticated inode. A visible
          // signature proves the earlier pointer barrier even if the final history
          // flush loses its acknowledgement. Disappearance of the link fails closed.
          const visible = await readState(lease, id);
          checkSelection(lease);
          requireValue(visible.current?.sha256 === next.sha256 && visible.pending?.sha256 === next.sha256);
          const selected = pin(stat(currentPath), volume);
          const payload = completionBytes(next, selected);
          const signature = await Reflect.apply(registeredSign, signer, [payload]);
          checkSelection(lease);
          const confirmed = await readState(lease, id);
          checkSelection(lease);
          requireValue(signatureValid(payload, signature) && canonicalize(confirmed) === canonicalize(visible));
          requireValue(canonicalize(pin(stat(currentPath), volume)) === canonicalize(selected));
          checkSelection(lease);
          linkSync(currentPath, join(history, id + '.' + Buffer.from(signature, 'base64').toString('hex') + '.durable'));
          syncDirectory(history, e.stores.history, volume);
          const observed = await readState(lease, id);
          boundary(lease);
          requireValue(observed.current?.sha256 === next.sha256 && !observed.pending);
          return observed;
        });
      };
      const result = await (heldLease ? execute(heldLease) : leased(owner, execute, true, enrolled));
      enrolled();
      return result;
    } catch (error) {
      if (attempted) throw uncertain(id);
      throw error;
    }
  }
  async function withStoppedHubWriter<T>(use: (guard: () => void) => Promise<T>): Promise<T> {
    if (!hubRoleOwner) {
      const guard = () => {
        if (lstatSync(hubControlRoot(e.root), { throwIfNoEntry: false })) throw new Error('INSTALLED_HUB_REGISTRATION_REQUIRED');
      };
      guard();
      return use(guard);
    }
    return leased(hubRoleOwner, async lease => {
      const path = hubWriterFencePath(e.root);
      const writerNode = e.hubRole!.writerNode;
      function checkWriter() {
        lease.guard();
        const info = checkPinnedNode(path, writerNode, false, e.hubOwner?.uid);
        requireValue((info.mode & 0o7777n) === 0o600n);
      }
      checkWriter();
      const fence = new DatabaseSync(path, { timeout: 0 });
      try {
        checkWriter();
        try { fence.exec('BEGIN IMMEDIATE'); }
        catch (error) {
          const code = (error as { errcode?: number })?.errcode;
          if (code !== undefined && [5, 6].includes(code & 0xff)) {
            throw new Error('INSTALLED_HUB_WRITER_BUSY', { cause: error });
          }
          throw error;
        }
        requireValue(fence.prepare('PRAGMA journal_mode').get()?.journal_mode === 'delete' &&
          fence.prepare('PRAGMA user_version').get()?.user_version === 1);
        return await use(() => { checkWriter(); requireValue(fence.isTransaction); });
      } finally { fence.close(); }
    }, true, enrolled);
  }
  async function withStoppedWriters<T>(use: StoppedWritersUse<T>, stopSelectionSha256?: string): Promise<T> {
    enrolled();
    const service = reserveServiceWriter(e, 'selection', stopSelectionSha256);
    try {
      return await withStoppedHubWriter(checkHub => use(() => { service.guard(); checkHub(); }, service.retirePriorBootSession));
    }
    finally { service.release(); }
  }
  function select(envelope: string) {
    return withStoppedWriters(guard => selectReserved(envelope, guard));
  }
  function selectRecovery(plan: RecoverySelectionPlan, checkQuiescence: () => void, prepare: PrepareRecovery) {
    requireValue(e.serviceRole && e.hubRole && signer && registeredSign);
    const { operationId, sourceSelectionSha256, successorGenerationId } = plan;
    hash(sourceSelectionSha256);
    checkQuiescence();
    const next = order(operationId, sourceSelectionSha256, successorGenerationId);
    const selectionSha256 = digest(next);
    const selected = { status: 'selected' as const, generationId: successorGenerationId, selectionSha256, operationId };
    let writingSelection = false;
    return withStoppedWriters(checkWriters => leased(owner, async lease => {
      function checkLocal() {
        checkWriters();
        boundary(lease);
      }
      const state = await readState(lease, operationId);
      checkQuiescence();
      checkLocal();
      if (state.pending?.sha256 === selectionSha256) throw uncertain(operationId);
      if (state.historical) {
        requireValue(state.historical.sha256 === selectionSha256);
        await verifyObservation(lease, state, operationId);
        checkQuiescence();
        checkLocal();
        return { ...selected, status: state.current?.sha256 === selectionSha256 ? 'selected' as const : 'superseded' as const };
      }
      const { current } = state;
      requireValue(!state.pending && current?.sha256 === sourceSelectionSha256 &&
        current.order.serviceRoleSha256 === serviceRoleSha256 && current.order.hubRoleSha256 === hubRoleSha256);
      const source = current.order.generation;
      const successor = next.generation;
      requireValue(source.schema === successor.schema && source.packageSha256 === successor.packageSha256 &&
        Object.hasOwn(source.roles, serviceDataDirectory) === Object.hasOwn(successor.roles, serviceDataDirectory) &&
        generationHubDatabase(source.roles) === generationHubDatabase(successor.roles));
      await readState(lease, operationId, successorGenerationId);
      const guard = () => {
        checkQuiescence();
        checkLocal();
        physical(source);
        physical(successor);
      };
      const { receipt, verifyBeforeCommit } = await withGeneration(lease, source, async () => {
        guard();
        return prepare(structuredClone(source), structuredClone(successor), guard);
      });
      guard();
      if (!verifyBeforeCommit) return { status: 'blocked' as const, receipt };
      const signature = await Reflect.apply(registeredSign, signer, [bytes(next)]);
      let checkRestoredFiles: (() => void) | undefined;
      const checkSelection = () => {
        guard();
        checkRestoredFiles?.();
      };
      await selectReserved(canonicalize({ order: next, signature }), checkSelection, lease, async () => {
        checkRestoredFiles = await verifyBeforeCommit();
      }, checkLocal, () => { writingSelection = true; });
      checkLocal();
      return { ...selected, receipt };
    }, true, enrolled)).catch(error => {
      if (writingSelection) throw uncertain(operationId);
      throw error;
    });
  }
  return { store: Object.freeze({ order, observe, select, useConfirmed }), previewUpgrade, prepareUpgradeRelease, withStoppedWriters,
    selectRecovery };
}

export function runInstalledUpgradeRelease(registration: UpgradeReleaseEnrollment, action: UpgradeReleaseAction,
  validate: () => void, backup: UpgradeCutReader, databases: UpgradeDatabasePorts) {
  requireValue(['execute', 'readback', 'prepare-generation', 'publish-generation', 'select-generation'].includes(action));
  validate();
  const { enrollment, owner, cut, targetSchema, stagingNode } = registration;
  const selection = action === 'select-generation' ? registration.selection : undefined;
  requireValue(action !== 'select-generation' || selection?.signer && selection.withCutFence);
  return generationStorage(enrollment, owner, selection?.signer, validate)
    .prepareUpgradeRelease(targetSchema, stagingNode, cut, action, backup, databases, selection);
}

export function createGenerationStore(registration: GenerationEnrollment, owner: ExclusiveRuntimeStaging | undefined, signer: GenerationRecordSigner) {
  requireValue(signer && (typeof signer === 'object' || typeof signer === 'function'));
  return generationStorage(registration, owner, signer).store;
}

/** Public-only restart surface. The controller provisions read-only filesystem access for this process. */
export function createGenerationReader(registration: GenerationEnrollment, owner?: ExclusiveRuntimeStaging) {
  const { observe } = generationStorage(registration, owner).store;
  return Object.freeze({ observe });
}

export function withConfirmedGeneration<T>(registration: GenerationEnrollment, owner: ExclusiveRuntimeStaging | undefined,
  use: UseConfirmation<T>, signal?: AbortSignal): Promise<T> {
  return generationStorage(registration, owner).store.useConfirmed(use, signal);
}

export function withStoppedGenerationWriters<T>(registration: GenerationEnrollment, use: StoppedWritersUse<T>,
  owner?: ExclusiveRuntimeStaging, stopSelectionSha256?: string): Promise<T> {
  return generationStorage(registration, owner).withStoppedWriters(use, stopSelectionSha256);
}

export function runInstalledRecoverySelection(registration: GenerationEnrollment, owner: ExclusiveRuntimeStaging | undefined,
  signer: GenerationRecordSigner, plan: RecoverySelectionPlan, guard: { validate(): void; checkQuiescence(): void },
  prepare: PrepareRecovery) {
  return generationStorage(registration, owner, signer, guard.validate).selectRecovery(plan, guard.checkQuiescence, prepare);
}

export function createInstalledUpgradePreview(registration: GenerationEnrollment, owner: ExclusiveRuntimeStaging | undefined,
  storage: UpgradePreviewStorage, successorSchemas: Readonly<Record<string, number>>, validateRegistration: () => void) {
  const ownerMethod = owner === undefined ? undefined : captureMethod(owner, 'withExclusiveReadRoot');
  const releases = new Map(registration.releases.map(({ expected }) => [expected.packageSha256, expected]));
  const successors = new Map(Object.entries(successorSchemas));
  for (const [packageSha256, targetSchema] of successors) {
    hash(packageSha256);
    const expected = releases.get(packageSha256);
    requireValue(expected?.profile === 'deployment-complete' &&
      canonicalize(expected.target) === canonicalize(registration.target) &&
      Number.isSafeInteger(targetSchema) && targetSchema >= 0 && targetSchema >= expected.schema.min && targetSchema <= expected.schema.max);
  }
  function validate() {
    validateRegistration();
    ownerMethod?.validate();
  }
  return async (packageSha256: string): Promise<UpgradePreview | undefined> => {
    const targetSchema = successors.get(packageSha256);
    if (targetSchema === undefined) return;
    validate();
    try {
      return await generationStorage(registration, owner, undefined, validate).previewUpgrade(packageSha256, targetSchema, storage);
    } finally { validate(); }
  };
}
