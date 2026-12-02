import { execFileSync } from 'node:child_process';
import { createPublicKey, verify } from 'node:crypto';
import { accessSync, chmodSync, chownSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync,
  readFileSync, realpathSync, renameSync, statfsSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { hostname, machine } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createLocalHubPort } from '@patrick/integrations/autoloop/answers';
import { openDatabase } from '@patrick/storage';
import { autoloopHubDatabase, autoloopHubDirectory, flatAutoloopHubDatabase, generationHubRoleDigest, legacyHubDatabase, serviceDataDirectory, serviceRoleDigest,
  withConfirmedGeneration, type GenerationEnrollment, type GenerationNode, type InstalledGeneration } from './lifecycle-generation.js';
import { bindRegistration, projectIdentity, sameIdentity, type HostIdentity } from '../lib/doctor.mjs';
import { publishLaunchdPlists, systemLaunchDaemons, type LaunchDirectory } from '../host/launchd.js';
import { applyHostRegistry, hostRegistryRoles, hostRegistryRoot, planHostRegistry, readHostRegistry,
  type HostRegistryPlan, type HostRegistryRegistration } from '../host/registry.js';
import { renderCaddyLaunchdPlist, renderDeploymentTemplates, deploymentPaths, legacyGuestTemplate,
  type DeploymentRegistration } from '../lib/deployment-templates.mjs';
import { bindInstalledVolume, matchesInstalledNode, type InstalledVolume, type InstalledVolumeEnrollment } from '../lib/installed-volume.mjs';
import {
  checkRuntimeAcl, createInstalledRootOwner, deriveRuntimeStaging, leased, requireCurrentRuntimeInventory, verifyEmittedRuntimeCandidate,
  stageVerifiedEmittedRuntime, publishStagedDeployment, withPublishedDeployment,
  type AdmittedDeployment, type ExclusiveRuntimeStaging, type RuntimeLease, type EmittedReleaseExpectation, type EmittedReleaseTrustPolicy,
} from '../lib/emitted-release.mjs';
import { admitReadRoot, canonicalize, readRegularFile, RELEASE_LIMITS, sha256 } from '../lib/release.mjs';
import { autoloopKernelSha256, loadAutoloopKernel } from './autoloop-kernel.js';
import { createLifecycleJournal, createLifecycleJournalReader, installedLifecycleVolume, lifecycleRecordName,
  type LifecycleRegistration, type LifecycleRequest, type LifecycleStatus } from './lifecycle-journal.ts';

const stores = ['packages', 'releases', 'data', 'history'] as const;
const budgets = ['releases', 'data'] as const;
type Store = typeof stores[number];
type Budget = typeof budgets[number];
type Stage = 'REGISTRATION' | 'HOST' | 'LAYOUT' | 'PACKAGE' | 'CAPACITY' | 'DEPLOYMENT' | 'SESSION' | 'LEASE';
type RoleOwner = Readonly<{ uid: number; gid: number }>;

/** Installed-controller input. The owner excludes changes to the registered installation and
 * its ancestry until the awaited callback ends. Session credentials are selected independently
 * for this origin and scope only after bootstrap. The enrollment pins the intended CA
 * digest, RP and deployment configuration before the endpoint exists. */
export type InstallPreviewEnrollment = {
  installationId: string; releaseId: string; identity: HostIdentity; hostname: string; uid: number;
  root: string; rootNode: GenerationNode; stores: Record<Store, GenerationNode> & { lima?: GenerationNode };
  volume?: InstalledVolumeEnrollment;
  owner?: ExclusiveRuntimeStaging; ownerLockNode?: GenerationNode;
  node: { path: string; sha256: string }; expected: EmittedReleaseExpectation; policy: EmittedReleaseTrustPolicy;
  targetSchema: number; reserveBytes: Record<Budget, number> & { lima?: number };
  firstGenerationId?: string;
  hubOwner?: RoleOwner;
  serviceOwner?: RoleOwner;
  deployment: DeploymentRegistration; templates: Record<'caddy' | 'service' | 'hub' | 'worker', string>;
  tls: { rpId: string; caSha256: string };
  session?: { bootstrapPlanSha256: string; ca: string; callerId: string; authEpoch: number; credentialRevision: string;
    readBearer(signal: AbortSignal): Promise<string> };
};
type AdmittedInstallEnrollment = InstallPreviewEnrollment & { volumeProof?: InstalledVolume };

export const installBootstrapRequirements = Object.freeze(['schema-bootstrap', 'fixed-origin-tls', 'owner-passkey', 'authenticated-session'] as const);
const bootstrapRequirements = installBootstrapRequirements;
export type InstallReleaseEnrollment = {
  releaseId: string; planSha256: string; journalPublicKey: string; journalKeyId: string; approvalPublicKey: string;
  approval?: string; signJournal?(bytes: Uint8Array): Promise<string>;
  generation?: { id: string; kernelPath?: string };
};
type LocalPlan = {
  installationId: string; releaseId: string; packageSha256: string; planSha256: string;
  firstGenerationId?: string;
  activeSchema: number; targetSchema: number; volumes: { roles: Budget[]; requiredBytes: string }[];
  activationAuthorized: false; delegationAuthorized: false;
};
export type InstallPreviewResult = { status: 'blocked'; code: `INSTALL_PREVIEW_${Stage}` } |
  LocalPlan & ({ status: 'preview'; phase: 'bootstrap'; outstanding: typeof bootstrapRequirements } |
    { status: 'session-observed'; phase: 'authenticated-session'; credentialBindingSha256: string;
      observed: readonly ['fixed-origin-tls', 'authenticated-session']; outstanding: readonly ['schema-bootstrap', 'owner-passkey'] });

function requireFact(value: unknown): asserts value {
  if (!value) throw new Error('unconfirmed');
}
const digest = (value: unknown) => sha256(Buffer.from(canonicalize(value)));
const id = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(value);
const stat = (path: string) => lstatSync(path, { bigint: true });
function physical(path: string, pin: GenerationNode, uid: number, volume?: InstalledVolume) {
  const info = stat(path);
  requireFact(path !== '/' && realpathSync.native(path) === path && info.isDirectory() &&
    info.uid === BigInt(uid) && (info.mode & 0o022n) === 0n && matchesInstalledNode(info, pin, volume));
  accessSync(path, constants.R_OK | constants.W_OK | constants.X_OK);
}
function syncStore(path: string, pin: GenerationNode, uid: number, volume?: InstalledVolume) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd, { bigint: true });
    requireFact(info.uid === BigInt(uid) && (info.mode & 0o022n) === 0n && matchesInstalledNode(info, pin, volume));
    fsyncSync(fd);
  } finally { closeSync(fd); }
}
function exactDirectory(path: string, expected: readonly string[]) {
  const remaining = new Set(expected);
  const dir = opendirSync(path);
  try {
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) requireFact(remaining.delete(entry.name));
    requireFact(!remaining.size);
  } finally { dir.closeSync(); }
}
function layout(e: AdmittedInstallEnrollment, root: string, empty: boolean, history: readonly string[] = []) {
  requireFact(root === e.root && e.deployment.instanceRoot === root);
  physical(root, e.rootNode, e.uid, e.volumeProof);
  // Preserve the registered directory without walking its contents.
  const retired = e.stores.lima;
  if (retired !== undefined) physical(join(root, 'lima'), retired, e.uid, e.volumeProof);
  if (empty) exactDirectory(root, retired === undefined ? stores : [...stores, 'lima']);
  for (const name of stores) {
    const path = join(root, name);
    physical(path, e.stores[name], e.uid, e.volumeProof);
    if (empty) exactDirectory(path, name === 'packages' ? [e.expected.packageSha256 + '.json'] : name === 'history' ? history : []);
  }
}
type VolumeReading = { device: string; required: bigint; available: bigint };
/** Pure arithmetic. Distinct Darwin device IDs cannot prove separate APFS allocation pools. */
export function budgetInstallVolume(readings: Record<Budget, VolumeReading>, checkAvailable = true) {
  const device = readings.releases.device;
  let available = readings.releases.available;
  let required = 0n;
  for (const role of budgets) {
    const reading = readings[role];
    requireFact(reading.device === device && reading.available >= 0n && reading.required > 0n);
    required += reading.required;
    if (reading.available < available) available = reading.available;
  }
  if (checkAvailable) requireFact(required <= available);
  return [{ roles: [...budgets], requiredBytes: String(required) }];
}
function capacity(e: InstallPreviewEnrollment, materialBytes: bigint, checkAvailable: boolean) {
  const read = (role: Budget): VolumeReading => {
    const reserve = e.reserveBytes[role];
    requireFact(Number.isSafeInteger(reserve) && reserve > 0);
    const disk = statfsSync(join(e.root, role), { bigint: true });
    requireFact(disk.bsize > 0n && disk.bavail >= 0n);
    return { device: e.stores[role].device, required: BigInt(reserve) + (role === 'releases' ? materialBytes : 0n),
      available: disk.bsize * disk.bavail };
  };
  return budgetInstallVolume({ releases: read('releases'), data: read('data') }, checkAvailable);
}
function nativeHost(e: InstallPreviewEnrollment) {
  requireFact(process.platform === 'darwin' && e.expected.target.os === process.platform &&
    e.expected.target.arch === process.arch && machine() === (process.arch === 'x64' ? 'x86_64' : 'arm64') &&
    e.expected.runtime.node === process.version &&
    e.expected.runtime.modules === process.versions.modules && hostname() === e.hostname &&
    process.geteuid?.() === e.uid && realpathSync.native(process.execPath) === e.node.path);
  // A translated x64 process cannot attest an Intel installation.
  if (process.arch === 'x64') requireFact(['', '0'].includes(
    execFileSync('/usr/sbin/sysctl', ['-in', 'sysctl.proc_translated'], { encoding: 'utf8', timeout: 2000 }).trim()));
}
async function checkSession(e: InstallPreviewEnrollment, credential: NonNullable<InstallPreviewEnrollment['session']>, guard: () => void) {
  const { origin } = e.deployment;
  const { ca, callerId, authEpoch } = credential;
  const { rpId, caSha256 } = e.tls;
  const url = new URL(origin);
  requireFact(url.origin === origin && url.protocol === 'https:' && url.hostname === rpId &&
    id(callerId) && id(credential.credentialRevision) && Number.isSafeInteger(authEpoch) && authEpoch >= 0 &&
    typeof ca === 'string' && ca.length > 0 && ca.length <= 64 * 1024 && sha256(Buffer.from(ca)) === caSha256);
  const signal = AbortSignal.timeout(5000);
  guard();
  const token = await Promise.race([credential.readBearer(signal), new Promise<never>((_, reject) =>
    signal.addEventListener('abort', () => reject(new Error('deadline')), { once: true }))]);
  guard();
  requireFact(typeof token === 'string' && /^[A-Za-z0-9._~-]{1,2048}$/.test(token));
  // A single verified HTTPS connection carries the credential and identity response.
  // No redirect, alternate origin, proxy, custom verifier or caller-supplied readiness port.
  const body = await new Promise<Buffer>((resolve, reject) => {
    const req = request(new URL('/api/v1/session', origin), { ca, rejectUnauthorized: true, minVersion: 'TLSv1.2',
      agent: false, method: 'GET', signal, headers: { authorization: 'Bearer ' + token, 'cache-control': 'no-store' } }, res => {
      const chunks: Buffer[] = [];
      let length = 0;
      res.on('error', reject);
      if (res.statusCode !== 200) { req.destroy(new Error('session')); return; }
      res.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > 64 * 1024) req.destroy(new Error('limit'));
        else chunks.push(chunk);
      });
      res.once('end', () => resolve(Buffer.concat(chunks)));
    });
    req.once('error', reject);
    req.end();
  });
  guard();
  const { schema_version, scope, data } = JSON.parse(body.toString('utf8'));
  requireFact(schema_version === '1.0' && scope.account_id === e.identity.accountId && scope.permission_epoch === authEpoch &&
    data.account_id === e.identity.accountId && data.caller_id === callerId && data.auth_epoch === authEpoch &&
    Array.isArray(data.domains) && scope.data_domain === data.domains[0] &&
    canonicalize([...data.domains].sort()) === canonicalize([...e.identity.domains].sort()));
}

/** Computes a deterministic digest for later independent rederivation. A preview is never
 * authorization to activate a release, create a generation or dispatch native jobs. */
type Registry = () => InstallPreviewEnrollment | undefined;
/**
 * Snapshot the plan's data fields as detached records, including fields on class-backed
 * registrations. Nested records use their own enumerable data fields. Only the two
 * executable ports keep their original method receivers.
 * Accessor-backed fields cannot provide a repeatable registration observation.
 */
export function bindInstallPreviewEnrollment(current: Registry) {
  const original = current();
  requireFact(original);
  const checks: (() => void)[] = [];
  function trackPrototype(object: object) {
    const prototype = Object.getPrototypeOf(object);
    checks.push(() => requireFact(Object.getPrototypeOf(object) === prototype));
  }
  trackPrototype(original);
  function field<T extends object, K extends keyof T>(object: T, key: K, optional = false): T[K] {
    const chain: Array<{ object: object; prototype: object | null }> = [];
    let first: PropertyDescriptor | undefined;
    for (let at: object | null = object; at; at = Object.getPrototypeOf(at)) {
      chain.push({ object: at, prototype: Object.getPrototypeOf(at) });
      first = Object.getOwnPropertyDescriptor(at, key);
      if (first) break;
    }
    requireFact(first ? Object.hasOwn(first, 'value') : optional);
    const initial = first;
    checks.push(() => {
      for (let index = 0; index < chain.length; index++) {
        const item = chain[index]!;
        requireFact(Object.getPrototypeOf(item.object) === item.prototype);
        const live = Object.getOwnPropertyDescriptor(item.object, key);
        if (index < chain.length - 1 || !initial) requireFact(!live);
        else requireFact(live && Object.hasOwn(live, 'value') && Object.is(live.value, initial.value) &&
          live.enumerable === initial.enumerable && live.configurable === initial.configurable && live.writable === initial.writable);
      }
    });
    return first?.value;
  }
  function copy<T>(value: T, depth = 0): T {
    if (value === null || typeof value !== 'object') {
      requireFact(typeof value !== 'function');
      return value;
    }
    requireFact(depth < 32);
    trackPrototype(value);
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    checks.push(() => {
      const currentKeys = Object.keys(record).sort();
      requireFact(currentKeys.length === keys.length && keys.every((key, i) => currentKeys[i] === key));
    });
    if (Array.isArray(value)) {
      const length = field(value, 'length');
      requireFact(keys.length === length);
      return Array.from({ length }, (_, i) => {
        requireFact(Object.hasOwn(value, i));
        return copy(field(value, i), depth + 1);
      }) as T;
    }
    return Object.fromEntries(keys.map(key => [key, copy(field(record, key), depth + 1)])) as T;
  }
  function dataFields<T extends object, K extends keyof T>(object: T, keys: readonly K[]): Pick<T, K> {
    return Object.fromEntries(keys.map(key => [key, copy(field(object, key))])) as Pick<T, K>;
  }
  const data = dataFields(original, ['installationId', 'releaseId', 'identity', 'hostname', 'uid', 'root', 'rootNode',
    'stores', 'node', 'expected', 'policy', 'targetSchema', 'reserveBytes', 'deployment', 'templates', 'tls']);
  const firstGenerationId = field(original, 'firstGenerationId', true);
  const hubOwner = copy(field(original, 'hubOwner', true));
  const serviceOwner = copy(field(original, 'serviceOwner', true));
  const volume = copy(field(original, 'volume', true));
  const volumeProof = bindInstalledVolume(data.root, data.rootNode, volume, data.uid);
  const ownerLockNode = copy(field(original, 'ownerLockNode', true)) as GenerationNode | undefined;
  const suppliedOwner = field(original, 'owner', true) as ExclusiveRuntimeStaging | undefined;
  requireFact((suppliedOwner === undefined) !== (ownerLockNode === undefined));
  if (suppliedOwner !== undefined) {
    trackPrototype(suppliedOwner);
    requireFact(typeof field(suppliedOwner, 'withExclusiveReadRoot') === 'function');
  }
  const owner = suppliedOwner ?? createInstalledRootOwner({ root: data.root, rootNode: data.rootNode, lockNode: ownerLockNode! }, volumeProof);
  const session = field(original, 'session', true);
  let credential: InstallPreviewEnrollment['session'];
  if (session !== undefined) {
    trackPrototype(session);
    const metadata = dataFields(session, ['bootstrapPlanSha256', 'ca', 'callerId', 'authEpoch', 'credentialRevision']);
    const readBearer = field(session, 'readBearer');
    requireFact(typeof readBearer === 'function');
    credential = { ...metadata, readBearer: signal => Reflect.apply(readBearer, session, [signal]) };
  }
  const value = { ...data, firstGenerationId, hubOwner, serviceOwner, session: credential, owner, ownerLockNode, volume, volumeProof };
  function validate() {
    requireFact(current() === original);
    for (const check of checks) check();
  }
  validate();
  return { value, validate };
}
export function previewFirstInstall(current: Registry, releaseId: string) {
  return inspectInstall(current, releaseId, 'bootstrap');
}
/** Read back the TLS endpoint and principal against a separately retained bootstrap plan.
 * Recheck the immutable installation, stores and package; their contents can now include
 * bootstrap data. This read makes no claim about that data, native jobs or passkey ownership. */
export function observeInstallSession(current: Registry, releaseId: string) {
  return inspectInstall(current, releaseId, 'authenticated-session');
}
async function inspectInstall(current: Registry, releaseId: string, phase: 'bootstrap' | 'authenticated-session'): Promise<InstallPreviewResult> {
  let stage: Stage = 'REGISTRATION';
  try {
    const reportStage = (next: Stage) => { stage = next; };
    return await withInstallLease(current, releaseId, reportStage, async (e, lease, guard) => {
      const bootstrap = phase === 'bootstrap';
      const { local, confirm } = await inspectLeasedInstall(e, lease, guard, reportStage, { empty: bootstrap, checkAvailable: bootstrap });
      if (phase === 'authenticated-session') {
        stage = 'SESSION';
        const credential = e.session;
        requireFact(credential && credential.bootstrapPlanSha256 === local.planSha256);
        await checkSession(e, credential, guard);
        guard();
        const credentialBindingSha256 = digest({ planSha256: local.planSha256, callerId: credential.callerId, authEpoch: credential.authEpoch,
          credentialRevision: credential.credentialRevision });
        confirm();
        return { ...local, status: 'session-observed' as const,
          phase: 'authenticated-session' as const, credentialBindingSha256, observed: ['fixed-origin-tls', 'authenticated-session'] as const,
          outstanding: ['schema-bootstrap', 'owner-passkey'] as const };
      }
      return { ...local, status: 'preview' as const, phase: 'bootstrap' as const, outstanding: [...bootstrapRequirements] as const };
    });
  } catch { return { status: 'blocked', code: `INSTALL_PREVIEW_${stage}` }; }
}

async function withInstallLease<T>(current: Registry, releaseId: string, reportStage: (stage: Stage) => void,
  work: (enrollment: AdmittedInstallEnrollment, lease: RuntimeLease, guard: () => void) => Promise<T>): Promise<T> {
  const { value: e, validate } = bindInstallPreviewEnrollment(current);
  requireFact(e && id(e.installationId) && id(releaseId) && releaseId === e.releaseId);
  projectIdentity(e.identity);
  requireFact(e.expected.profile === 'deployment-complete' && /^[a-f0-9]{64}$/.test(e.expected.packageSha256) &&
    Number.isSafeInteger(e.targetSchema) && e.targetSchema >= e.expected.activeSchema &&
    e.targetSchema >= e.expected.schema.min && e.targetSchema <= e.expected.schema.max);
  reportStage('HOST');
  nativeHost(e);
  reportStage('LEASE');
  const result = await leased(e.owner, async lease => {
    const guard = () => { validate(); lease.guard(); };
    guard();
    const outcome = await work(e, lease, guard);
    guard();
    return outcome;
  }, true, validate);
  validate();
  return result;
}

async function inspectLeasedInstall(e: AdmittedInstallEnrollment, lease: RuntimeLease, guard: () => void,
  reportStage: (stage: Stage) => void, options: { empty: boolean; history?: readonly string[]; checkAvailable?: boolean;
    publication?: NonNullable<ExclusiveRuntimeStaging['publication']> }) {
  reportStage('LAYOUT');
  layout(e, lease.root, options.empty, options.history);
  reportStage('HOST');
  const nodeRoot = admitReadRoot(dirname(e.node.path), { allowAncestorEntriesChange: true });
  const binary = stat(e.node.path);
  requireFact(binary.isFile() && (binary.mode & 0o111n) !== 0n && (binary.mode & 0o022n) === 0n);
  const nodeBytes = await readRegularFile(e.node.path, 256 * 1024 * 1024,
    { root: nodeRoot.root, validate() { guard(); nodeRoot.validate(); } });
  guard();
  requireFact(sha256(nodeBytes) === e.node.sha256);
  reportStage('PACKAGE');
  const staging = deriveRuntimeStaging(lease, lease.root, options.publication);
  const archive = join(e.root, 'packages', e.expected.packageSha256 + '.json');
  const artifact = stat(archive);
  const receipt = await verifyEmittedRuntimeCandidate(archive, { staging, expected: e.expected, policy: e.policy });
  if (options.empty) requireCurrentRuntimeInventory(receipt);
  guard();
  const materialBytes = receipt.materials.reduce((total, file) => total + BigInt(file.bytes), 0n);
  reportStage('CAPACITY');
  const volumes = capacity(e, materialBytes, options.checkAvailable ?? true);
  reportStage('DEPLOYMENT');
  const rendered = renderInstallDeployment(e);
  const { controllerPath, controllerSha256 } = e.deployment;
  const controllerRoot = admitReadRoot(dirname(controllerPath), { allowAncestorEntriesChange: true });
  const owner = BigInt(e.uid);
  const launchPath = [controllerPath];
  for (let path = controllerRoot.root; ; path = dirname(path)) {
    const directory = stat(path);
    requireFact(directory.isDirectory() && (directory.uid === owner || directory.uid === 0n) &&
      ((directory.mode & 0o022n) === 0n || (directory.uid === 0n && (directory.mode & 0o1000n) !== 0n)));
    launchPath.push(path);
    if (path === '/') break;
  }
  const controller = stat(controllerPath);
  requireFact(controller.isFile() && controller.nlink === 1n && controller.uid === owner &&
    ((controller.mode & 0o7777n) === 0o555n || (controller.mode & 0o7777n) === 0o755n));
  const confirmController = () => {
    guard();
    controllerRoot.validate();
    const current = stat(controllerPath);
    requireFact(current.dev === controller.dev && current.ino === controller.ino && current.ctimeNs === controller.ctimeNs);
  };
  function confirmLaunchPath() {
    confirmController();
    const permissions = execFileSync('/bin/ls', ['-ldneq', ...launchPath], {
      env: { LC_ALL: 'C' }, encoding: 'utf8', timeout: 2000, maxBuffer: 64 * 1024,
    }).trimEnd().split('\n');
    const entries = permissions.filter(line => /^[d-][rwxStTs-]{9}[@+]? +\d+ /.test(line));
    requireFact(entries.length === launchPath.length && permissions.every(line => entries.includes(line) ||
      /^ +\d+: [a-zA-Z0-9:_-]+ (inherited )?deny [a-z_,]+$/.test(line)));
    confirmController();
  }
  confirmLaunchPath();
  const controllerBytes = await readRegularFile(controllerPath, RELEASE_LIMITS.artifactBytes,
    { root: controllerRoot.root, validate: confirmController });
  requireFact(sha256(controllerBytes) === controllerSha256);
  confirmController();
  verifyRoleOwners(e);
  const descriptors = Object.values(deploymentPaths).map(path => {
    const row = receipt.materials.find(file => file.path === path);
    requireFact(row);
    return row;
  });
  requireFact(new URL(e.deployment.origin).hostname === e.tls.rpId && /^[0-9a-f]{64}$/.test(e.tls.caSha256));
  const identity = projectIdentity(e.identity);
  identity.domains.sort();
  const { installationId, releaseId } = e;
  requireFact(e.firstGenerationId === undefined || id(e.firstGenerationId));
  const plan = { installationId, releaseId, identity, uid: e.uid, hostname: e.hostname, node: e.node, root: e.root, rootNode: e.rootNode,
    policy: e.policy, expected: e.expected, manifestSha256: receipt.manifestSha256, targetSchema: e.targetSchema,
    deployment: e.deployment, renderedSha256: digest(rendered),
    required: bootstrapRequirements, tls: e.tls,
    ...(e.ownerLockNode === undefined ? {} : { ownerLockNode: e.ownerLockNode }),
    ...(e.hubOwner === undefined ? {} : { hubOwner: e.hubOwner }),
    ...(e.serviceOwner === undefined ? {} : { serviceOwner: e.serviceOwner }),
    ...(e.firstGenerationId === undefined ? {} : { firstGenerationId: e.firstGenerationId, autoloopKernelSha256 }) };
  const planSha256 = digest({ format: 'patrick-first-install-preview-v3', ...plan,
    stores: Object.fromEntries(stores.map(name => [name, e.stores[name]])),
    reserveBytes: { releases: e.reserveBytes.releases, data: e.reserveBytes.data }, volumes, descriptors });
  // Called only by journal evidence readback inside the verified published tree.
  function publishedLegacyPlanSha256() {
    const reserve = e.reserveBytes.lima;
    const guest = receipt.materials.find(file => file.path === legacyGuestTemplate.path);
    requireFact(guest && e.stores.lima?.device === e.stores.releases.device &&
      reserve !== undefined && Number.isSafeInteger(reserve) && reserve > 0);
    const requiredBytes = String(BigInt(volumes[0]!.requiredBytes) + BigInt(reserve));
    return digest({ format: 'patrick-first-install-preview-v2', ...plan, stores: e.stores, reserveBytes: e.reserveBytes,
      volumes: [{ roles: [...budgets, 'lima'], requiredBytes }], descriptors: [...descriptors, guest] });
  }
  const confirm = () => {
    reportStage('LAYOUT');
    layout(e, lease.root, options.empty, options.history);
    reportStage('HOST');
    nativeHost(e);
    nodeRoot.validate();
    const checked = stat(archive);
    requireFact(checked.dev === artifact.dev && checked.ino === artifact.ino && checked.ctimeNs === artifact.ctimeNs);
    const now = stat(e.node.path);
    requireFact(now.dev === binary.dev && now.ino === binary.ino && now.ctimeNs === binary.ctimeNs);
    reportStage('DEPLOYMENT');
    confirmLaunchPath();
    verifyRoleOwners(e);
    reportStage('CAPACITY');
    capacity(e, materialBytes, options.checkAvailable ?? true);
    reportStage('LEASE');
    guard();
  };
  confirm();
  const local: LocalPlan = { installationId, releaseId, planSha256, packageSha256: receipt.packageSha256,
    activeSchema: e.expected.activeSchema, targetSchema: e.targetSchema, volumes,
    ...(e.firstGenerationId === undefined ? {} : { firstGenerationId: e.firstGenerationId }),
    activationAuthorized: false, delegationAuthorized: false };
  return { local, staging, receipt, confirm, confirmLaunchPath, publishedLegacyPlanSha256 };
}

export function installReleaseApproval(input: Pick<LocalPlan, 'installationId' | 'releaseId' | 'planSha256'>, operationId: string) {
  const { installationId, releaseId, planSha256 } = input;
  return Buffer.from(canonicalize({ format: 'patrick-install-release-approval-v1', installationId, releaseId, operationId, planSha256 }));
}

function installVerificationKey(key: string) {
  requireFact(typeof key === 'string' && key.length <= 2048);
  const publicKey = createPublicKey(key);
  requireFact(publicKey.asymmetricKeyType === 'ed25519');
  return publicKey;
}

function verifyInstallSignature(publicKey: ReturnType<typeof installVerificationKey>, bytes: Uint8Array, signature: string) {
  if (typeof signature !== 'string' || signature.length !== 88) return false;
  const decoded = Buffer.from(signature, 'base64');
  return decoded.length === 64 && decoded.toString('base64') === signature && verify(null, bytes, publicKey, decoded);
}

export async function runFirstInstallRelease(current: Registry, releaseId: string, operationId: string,
  action: 'execute' | 'readback', operation: InstallReleaseEnrollment, validateOperation: () => void):
Promise<LifecycleStatus | { status: 'approval-required' }> {
  requireFact(action === 'execute' || action === 'readback');
  return runInstallOperation(current, releaseId, operationId, action, operation, validateOperation);
}

function renderInstallDeployment(e: InstallPreviewEnrollment) {
  const source = (role: keyof typeof e.templates) => Buffer.from(e.templates[role]);
  return renderDeploymentTemplates({ caddy: source('caddy'), service: source('service'),
    hub: source('hub'), worker: source('worker') }, e.deployment);
}

export type FirstInstallRoleRegistration = {
  install: InstallPreviewEnrollment;
  operationId: string;
  operation: InstallReleaseEnrollment;
  generation: GenerationEnrollment;
  selectionSha256: string;
  launchDaemons: LaunchDirectory;
  registry: HostRegistryRegistration;
  caddy: { path: string; sha256: string };
  approval: string;
};

export function firstInstallRoleApproval(
  registration: Pick<FirstInstallRoleRegistration, 'operationId' | 'selectionSha256' | 'launchDaemons' | 'caddy'> & {
    install: Pick<InstallPreviewEnrollment, 'installationId' | 'releaseId'>;
    operation: Pick<InstallReleaseEnrollment, 'planSha256'>;
    generation: Pick<GenerationEnrollment, 'volume'>;
  }, plan: HostRegistryPlan,
) {
  const { install, operationId, operation, selectionSha256, launchDaemons, generation, caddy } = registration;
  return Buffer.from(canonicalize({
    format: 'patrick-first-install-role-approval-v2', installationId: install.installationId, releaseId: install.releaseId,
    operationId, planSha256: operation.planSha256, selectionSha256, launchDaemons, volume: generation.volume ?? null, caddy,
    registry: { root: plan.registryRoot, directories: plan.directories,
      files: plan.files.map(({ path, mode, sha256, bytes }) => ({ path, mode, sha256, bytes })) },
  }));
}

function bindCaddyFile(path: string, isAllowed: (info: ReturnType<typeof stat>) => boolean, guard: () => void) {
  const parent = admitReadRoot(dirname(path), { allowAncestorEntriesChange: true });
  const paths = [path];
  for (let directory = parent.root; ; directory = dirname(directory)) {
    const info = stat(directory);
    requireFact(info.isDirectory() && info.uid === 0n && (info.mode & 0o022n) === 0n);
    paths.push(directory);
    if (directory === '/') break;
  }
  const pinned = stat(path);
  function validate() {
    guard();
    parent.validate();
    const live = stat(path);
    requireFact(live.isFile() && live.nlink === 1n && isAllowed(live) && live.dev === pinned.dev &&
      live.ino === pinned.ino && live.ctimeNs === pinned.ctimeNs);
  }
  checkRuntimeAcl(paths);
  validate();
  return { validate, read: (limit: number) => readRegularFile(path, limit, { root: parent.root, validate }) };
}

async function verifyFirstInstallCaddy(install: InstallPreviewEnrollment, binary: FirstInstallRoleRegistration['caddy'],
  rendered: ReturnType<typeof renderInstallDeployment>, guard: () => void) {
  const uid = roleAccountId(install, 'caddy', '-u');
  const gid = roleAccountId(install, 'caddy', '-g');
  requireFact(hostRegistryRoles.every(role => roleAccountId(install, role, '-u') !== uid));
  const executable = bindCaddyFile(binary.path, info => info.uid === 0n && (info.mode & 0o7022n) === 0n &&
    (info.mode & 0o111n) !== 0n, guard);
  const config = bindCaddyFile(rendered.caddyProcess.configPath, info => info.uid === 0n && (info.mode & 0o7022n) === 0n, guard);
  const certificate = bindCaddyFile(install.deployment.certificatePath, info => info.uid === 0n && (info.mode & 0o7022n) === 0n, guard);
  const groupIsPrivate = hostRegistryRoles.every(role => {
    const groups = execFileSync('/usr/bin/id', ['-G', install.deployment.accounts[role]], {
      encoding: 'utf8', timeout: 2000, env: { LC_ALL: 'C' },
    }).trim().split(/\s+/);
    return !groups.includes(String(gid));
  });
  const key = bindCaddyFile(install.deployment.keyPath, info => {
    const mode = info.mode & 0o7777n;
    return (groupIsPrivate && info.uid === 0n && info.gid === BigInt(gid) && mode === 0o640n) ||
      (info.uid === BigInt(uid) && mode === 0o600n);
  }, guard);
  requireFact(sha256(await executable.read(64 << 20)) === binary.sha256 &&
    (await config.read(16 << 10)).equals(Buffer.from(rendered.caddy)));

  const { account, configPath, environment, workingDirectory } = rendered.caddyProcess;
  const statePaths = [environment.HOME, environment.XDG_DATA_HOME];
  function verifyStateDirectories() {
    for (const path of statePaths) {
      const info = stat(path);
      requireFact(info.isDirectory() && realpathSync.native(path) === path && info.uid === BigInt(uid) &&
        info.gid === BigInt(gid) && (info.mode & 0o7777n) === 0o700n);
    }
  }
  verifyStateDirectories();
  checkRuntimeAcl(statePaths);
  const checks = [['-x', binary.path], ['-r', configPath], ['-r', install.deployment.certificatePath],
    ['-r', install.deployment.keyPath], ['-x', workingDirectory], ['-w', environment.HOME], ['-w', environment.XDG_DATA_HOME]] as const;
  for (const [flag, path] of checks) {
    execFileSync('/usr/bin/sudo', ['-n', '-u', account, '--', '/bin/test', flag, path], {
      env: { LC_ALL: 'C' }, timeout: 2000, stdio: 'ignore',
    });
  }
  return () => { executable.validate(); config.validate(); certificate.validate(); key.validate(); verifyStateDirectories(); };
}

export function admitFirstInstallRoleRegistration(registration: FirstInstallRoleRegistration) {
  const { install, operation, generation, selectionSha256, launchDaemons, registry, caddy } = registration;
  const { deployment, firstGenerationId } = install;
  if (process.platform !== 'darwin' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 ||
      launchDaemons.path !== systemLaunchDaemons || registry.registryRoot !== hostRegistryRoot ||
      !install.ownerLockNode || install.owner || !firstGenerationId || operation.generation?.id !== firstGenerationId ||
      generation.root !== install.root || generation.installationId !== install.installationId ||
      !sameIdentity(generation.identity, install.identity) || generation.serviceRole?.controllerOwned !== true ||
      !generation.hubRole || !install.hubOwner || !install.serviceOwner || !registry.cli ||
      !registry.serviceSupervisor || !registry.workerSupervisor || deployment.workerSupervisorGid === undefined ||
      deployment.caddyListen !== 'loopback' || !caddy || !/^[a-f0-9]{64}$/.test(caddy.sha256) ||
      registry.node.sha256 !== install.node.sha256 || !/^[a-f0-9]{64}$/.test(selectionSha256)) {
    throw new Error('FIRST_INSTALL_LAUNCHD_ADMISSION_FAILED');
  }
  const { uid, gid } = generation.serviceRole;
  requireFact(uid === install.serviceOwner.uid && gid === install.serviceOwner.gid &&
    canonicalize(generation.hubOwner) === canonicalize(install.hubOwner) &&
    canonicalize(generation.ownerLockNode) === canonicalize(install.ownerLockNode) &&
    canonicalize(generation.rootNode) === canonicalize(install.rootNode) &&
    canonicalize(generation.stores) === canonicalize(install.stores) &&
    canonicalize(generation.volume ?? null) === canonicalize(install.volume ?? null) &&
    canonicalize(generation.target) === canonicalize(install.expected.target));

  const plan = planHostRegistry(registry);
  requireFact(verifyInstallSignature(installVerificationKey(operation.approvalPublicKey),
    firstInstallRoleApproval(registration, plan), registration.approval));
  return plan;
}

export async function registerFirstInstallRoleJobs(registration: FirstInstallRoleRegistration, validateRegistration?: () => void) {
  const binding = bindRegistration(() => registration);
  const { install, operationId, operation, generation, selectionSha256, launchDaemons, registry, caddy } = binding.value;
  function validate() {
    validateRegistration?.();
    binding.validate();
  }
  validate();
  const plan = admitFirstInstallRoleRegistration(binding.value);
  const publication = await runInstallOperation(() => install, install.releaseId, operationId, 'use-published-release', operation,
    validate, async admitted => renderInstallDeployment(admitted));
  requireFact('plists' in publication);
  const { plists } = publication;
  requireFact(plists.hubSupervisor && plists.serviceSupervisor && !plists.workerSupervisor);
  const jobs = {
    'com.patrick.service': plists.service,
    'com.patrick.autoloop-hub': plists.hub,
    'com.patrick.autoloop-worker': plists.worker,
    'com.patrick.service-supervisor': plists.serviceSupervisor,
    'com.patrick.autoloop-hub-supervisor': plists.hubSupervisor,
    'com.patrick.caddy': renderCaddyLaunchdPlist(caddy.path, publication.caddyProcess),
  };
  return withConfirmedGeneration(generation, undefined, async (current, release, guard) => {
    const confirm = () => { validate(); guard(); };
    confirm();
    requireFact(current.sha256 === selectionSha256 && current.order.previous === null &&
      current.order.serviceRoleSha256 === serviceRoleDigest(generation.serviceRole) &&
      current.order.hubRoleSha256 === generationHubRoleDigest(generation) &&
      current.order.generation.id === install.firstGenerationId && release.packageSha256 === install.expected.packageSha256);
    for (const role of hostRegistryRoles) {
      const identity = registry.roles[role];
      requireFact(identity.uid === roleAccountId(install, role, '-u') && identity.gid === roleAccountId(install, role, '-g'));
    }
    const volume = bindInstalledVolume(generation.root, generation.rootNode, generation.volume, 0);
    const confirmCaddy = await verifyFirstInstallCaddy(install, caddy, publication, confirm);
    return publishLaunchdPlists(launchDaemons, jobs, confirmCaddy, { volume, async beforePublish() {
      await applyHostRegistry(plan);
      await readHostRegistry(plan);
    } });
  });
}

async function runInstallOperation<T = never>(current: Registry, releaseId: string, operationId: string,
  action: 'execute' | 'readback' | 'use-published-release', operation: InstallReleaseEnrollment, validateOperation: () => void,
  usePublished?: (e: AdmittedInstallEnrollment, release: AdmittedDeployment, guard: () => void) => Promise<T>):
Promise<LifecycleStatus | { status: 'approval-required' } | T> {
  const { planSha256, journalKeyId, approval, signJournal } = operation;
  requireFact(id(operationId) && id(journalKeyId) && operation.releaseId === releaseId &&
    typeof planSha256 === 'string' && /^[0-9a-f]{64}$/.test(planSha256));
  const approvalKey = installVerificationKey(operation.approvalPublicKey);
  const journalKey = installVerificationKey(operation.journalPublicKey);
  requireFact(!approvalKey.equals(journalKey));
  if (action === 'execute' && (typeof signJournal !== 'function' || approval === undefined)) return { status: 'approval-required' };
  let attempted = false;
  try {
    return await withInstallLease(() => { validateOperation(); return current(); }, releaseId, () => {}, async (e, lease, guard) => {
      if (action === 'execute') {
        requireFact(approval && verifyInstallSignature(approvalKey,
          installReleaseApproval({ installationId: e.installationId, releaseId, planSha256 }, operationId), approval));
      }
      layout(e, lease.root, false);
      const history = join(e.root, 'history');
      const destination = join(history, `.release-${operationId}`);
      const releasesRoot = join(e.root, 'releases');
      const publication = { stagingRoot: history, releasesRoot };
      const hubGroup = e.hubOwner?.gid;
      const serviceGroup = e.serviceOwner?.gid;
      const req: LifecycleRequest = { operationId, command: 'install', targetId: releaseId, planSha256, expectedGeneration: null };
      const evidenceId = 'published-release';
      let material: Awaited<ReturnType<typeof inspectLeasedInstall>> | undefined;
      let reconciling = false;
      async function inspect(empty: boolean, records?: readonly string[]) {
        const checked = await inspectLeasedInstall(e, lease, guard, () => {}, { empty, history: records, publication, checkAvailable: empty });
        if (empty) requireFact(checked.local.planSha256 === planSha256);
        return checked;
      }
      const volume = installedLifecycleVolume(e, history);
      const registration: LifecycleRegistration = {
        root: { path: history, device: Number(e.stores.history.device), inode: Number(e.stores.history.inode) },
        ...(volume && { volume }),
        identity: { ...projectIdentity(e.identity), installationId: e.installationId },
        plan: { command: 'install', targetId: releaseId, planSha256, expectedGeneration: null,
          nextGeneration: null, releaseSha256: e.expected.packageSha256 },
        authority: { keyId: journalKeyId, async verify(bytes, signature, id) {
          return id === journalKeyId && verifyInstallSignature(journalKey, bytes, signature);
        } },
        evidence: { version: 'install-release-v1', async observe(subject, expectedId) {
          guard();
          requireFact(expectedId === evidenceId);
          const checked = material ??= await inspect(false);
          const { receipt, staging, confirmLaunchPath } = checked;
          return await withPublishedDeployment(receipt, { staging, releasesRoot, hubGroup, serviceGroup }, async () => {
            layout(e, lease.root, false);
            confirmLaunchPath();
            requireFact(checked.local.planSha256 === planSha256 || checked.publishedLegacyPlanSha256() === planSha256);
            if (reconciling) {
              requireFact(!lstatSync(destination, { throwIfNoEntry: false }));
              exactDirectory(releasesRoot, [receipt.packageSha256]);
              syncStore(releasesRoot, e.stores.releases, e.uid, e.volumeProof);
              syncStore(history, e.stores.history, e.uid, e.volumeProof);
            }
            return { evidenceId, claimSha256: subject.claimSha256,
              evidenceSha256: digest({ subject, packageSha256: receipt.packageSha256, manifestSha256: receipt.manifestSha256,
                materialSha256: receipt.materialSha256 }) };
          });
        } },
      };
      const journalRegistration = () => { guard(); return registration; };
      const previous = await createLifecycleJournalReader(journalRegistration).read(req);
      if (action === 'use-published-release') {
        requireFact(previous.status === 'completed' && usePublished);
        const checked = material ?? await inspect(false);
        requireFact(checked.local.planSha256 === planSha256);
        requireCurrentRuntimeInventory(checked.receipt);
        return withPublishedDeployment(checked.receipt, { staging: checked.staging, releasesRoot, hubGroup, serviceGroup }, async release => {
          checked.confirm();
          return usePublished(e, release, guard);
        });
      }
      if (action === 'readback' || previous.status === 'completed') return previous;
      requireFact(e.stores.history.device === e.stores.releases.device);
      const journal = createLifecycleJournal(journalRegistration, { sign: signJournal! });
      if (previous.status === 'running_or_uncertain') {
        attempted = true;
        reconciling = true;
        return await journal.reconcileCompleted(req, evidenceId);
      }
      const reservation = lifecycleRecordName(operationId, 'reservation');
      await inspect(true, previous.status === 'reserved' ? [reservation] : []);
      const reserved = await journal.reserve(req);
      if (reserved.status !== 'reserved') return reserved;
      attempted = true;
      const claim = await journal.claim(req);
      if (claim.status !== 'claimed') return claim;
      material = await inspect(true, [reservation, lifecycleRecordName(operationId, 'claim')]);
      const { receipt, staging, confirm, confirmLaunchPath } = material;
      await journal.readOwnedClaim(claim.token);
      confirm();
      const stage = await stageVerifiedEmittedRuntime(receipt, { staging, destination, hubGroup, serviceGroup });
      await journal.readOwnedClaim(claim.token);
      await publishStagedDeployment(receipt, stage, confirmLaunchPath);
      return await journal.markCompleted(claim.token, evidenceId);
    });
  } catch (error) {
    if (attempted) return { status: 'running_or_uncertain' };
    throw error;
  }
}

const firstDatabases = ['service.sqlite', autoloopHubDatabase, 'answers.sqlite'] as const;
const firstDirectories = ['credentials', 'blobs', 'projections'] as const;
const firstServiceEntries = ['service.sqlite', 'answers.sqlite', ...firstDirectories] as const;
const generationReceiptName = '.patrick-bootstrap.json';
const interruptedGeneration = 'INSTALL_GENERATION_INTERRUPTED';

function roleAccountId(enrollment: InstallPreviewEnrollment, role: keyof DeploymentRegistration['accounts'], flag: '-u' | '-g') {
  const observed = execFileSync('/usr/bin/id', [flag, enrollment.deployment.accounts[role]], {
    encoding: 'utf8', timeout: 2000, env: { LC_ALL: 'C' },
  }).trim();
  requireFact(/^[1-9][0-9]{0,9}$/.test(observed) && Number(observed) <= 0x7fffffff);
  return Number(observed);
}

function verifyRoleOwner(enrollment: InstallPreviewEnrollment, role: 'hub' | 'service', owner?: RoleOwner) {
  if (owner === undefined) return;
  const group = role === 'hub' ? enrollment.deployment.hubSupervisorGid : enrollment.deployment.serviceSupervisorGid;
  requireFact(owner && canonicalize(Object.keys(owner).sort()) === '["gid","uid"]' && enrollment.uid === 0 &&
    [owner.uid, owner.gid].every(value => Number.isInteger(value) && value > 0 && value <= 0x7fffffff) &&
    group === owner.gid);
  requireFact(roleAccountId(enrollment, role, '-u') === owner.uid && roleAccountId(enrollment, role, '-g') === owner.gid);
}

function verifyRoleOwners(enrollment: InstallPreviewEnrollment) {
  const { hubOwner, serviceOwner, root } = enrollment;
  verifyRoleOwner(enrollment, 'hub', hubOwner);
  verifyRoleOwner(enrollment, 'service', serviceOwner);
  const workerGid = enrollment.deployment.workerSupervisorGid;
  if (workerGid !== undefined) {
    requireFact(enrollment.uid === 0 && roleAccountId(enrollment, 'worker', '-g') === workerGid);
    const workerUid = roleAccountId(enrollment, 'worker', '-u');
    requireFact(workerUid !== serviceOwner?.uid && workerUid !== hubOwner?.uid);
  }
  if (serviceOwner) {
    requireFact(serviceOwner.uid !== hubOwner?.uid);
    for (const directory of [root, join(root, 'data'), join(root, 'releases')]) {
      requireFact((stat(directory).mode & 0o007n) === 0o001n);
      execFileSync('/usr/bin/sudo', ['-n', '-u', enrollment.deployment.accounts.service, '--', '/bin/test', '-x', directory], {
        env: { LC_ALL: 'C' }, timeout: 2000, stdio: 'ignore',
      });
    }
  }
}

function initialNode(path: string, uid: number, directory: boolean, gid?: number,
  mode = directory ? 0o700n : 0o600n, volume?: InstalledVolume): GenerationNode {
  const info = stat(path);
  requireFact(realpathSync.native(path) === path && info.uid === BigInt(uid) &&
    (gid === undefined || info.gid === BigInt(gid)) && (info.mode & 0o7777n) === mode &&
    (directory ? info.isDirectory() : info.isFile() && info.nlink === 1n) && (!volume || info.dev === volume.liveDevice));
  return { device: volume?.enrolledDevice ?? String(info.dev), inode: String(info.ino), birthtimeNs: String(info.birthtimeNs) };
}

function configureInitialDatabases(root: string, migrationsDir: string, initializeHub: (database: DatabaseSync) => void) {
  for (const name of firstDatabases) closeSync(openSync(join(root, name), 'wx', 0o600));
  openDatabase(join(root, 'service.sqlite'), { migrationsDir }).close();
  createLocalHubPort(join(root, 'answers.sqlite')).close();
  const hub = new DatabaseSync(join(root, autoloopHubDatabase));
  try { initializeHub(hub); } finally { hub.close(); }
  for (const name of firstDatabases) {
    const database = new DatabaseSync(join(root, name));
    try { database.exec('PRAGMA journal_mode = DELETE'); } finally { database.close(); }
  }
}

function verifyInitialSchemas(root: string, migrationsDir: string, uid: number) {
  const manifest = JSON.parse(readFileSync(join(migrationsDir, 'manifest.json'), 'utf8'));
  for (const name of firstDatabases) {
    const path = join(root, name);
    initialNode(path, uid, false);
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      requireFact(database.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok' &&
        database.prepare('PRAGMA journal_mode').get()?.journal_mode === 'delete');
      if (name === 'service.sqlite') {
        const history = database.prepare('SELECT file, sha256 FROM schema_migrations ORDER BY position').all()
          .map(({ file, sha256 }) => ({ file, sha256 }));
        requireFact(canonicalize(history) === canonicalize(manifest));
        database.prepare('SELECT seq FROM domain_events LIMIT 0').all();
      } else if (name === autoloopHubDatabase) {
        requireFact(!database.prepare('SELECT seq, fact FROM facts LIMIT 1').get());
        database.prepare('SELECT id, seq, next, format FROM projection_meta LIMIT 0').all();
        database.prepare('SELECT collection, key, data FROM projections LIMIT 0').all();
        database.prepare('SELECT collection, key, seq FROM projection_refs LIMIT 0').all();
        database.prepare('SELECT key, card_id, channel FROM projection_pending LIMIT 0').all();
      } else {
        requireFact(!database.prepare('SELECT question_id, card_id, body_json, answer_event_id FROM hub_answers LIMIT 1').get());
      }
    } finally { database.close(); }
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
}

async function observeGenerationFiles(root: string, uid: number, existing: boolean, guard: () => void,
  hubOwner?: RoleOwner, serviceOwner?: RoleOwner, volume?: InstalledVolume) {
  const roles = {} as InstalledGeneration['roles'];
  const databaseSha256: Record<string, string> = {};
  const hubPath = join(root, autoloopHubDirectory);
  const servicePath = serviceOwner ? join(root, serviceDataDirectory) : root;
  let hubDatabase: typeof autoloopHubDatabase | typeof flatAutoloopHubDatabase | typeof legacyHubDatabase = autoloopHubDatabase;
  if (existing && !lstatSync(hubPath, { throwIfNoEntry: false })) {
    hubDatabase = lstatSync(join(root, flatAutoloopHubDatabase), { throwIfNoEntry: false })
      ? flatAutoloopHubDatabase : legacyHubDatabase;
  }
  const nested = hubDatabase === autoloopHubDatabase;
  requireFact(nested || !hubOwner);
  exactDirectory(root, [...(serviceOwner ? [serviceDataDirectory] : firstServiceEntries),
    nested ? autoloopHubDirectory : hubDatabase, ...(existing ? [generationReceiptName] : [])]);
  if (serviceOwner) {
    roles.service = initialNode(servicePath, serviceOwner.uid, true, serviceOwner.gid, undefined, volume);
    exactDirectory(servicePath, firstServiceEntries);
    syncStore(servicePath, roles.service, serviceOwner.uid, volume);
  }
  if (nested) {
    roles[autoloopHubDirectory] = initialNode(hubPath, hubOwner?.uid ?? uid, true, hubOwner?.gid, undefined, volume);
    exactDirectory(hubPath, [flatAutoloopHubDatabase]);
    syncStore(hubPath, roles[autoloopHubDirectory], hubOwner?.uid ?? uid, volume);
  }
  const databases = ['service.sqlite', 'answers.sqlite', hubDatabase] as const;
  for (const name of databases) {
    const path = join(name === hubDatabase ? root : servicePath, name);
    const owner = name === hubDatabase ? hubOwner : serviceOwner;
    roles[name] = initialNode(path, owner?.uid ?? uid, false, owner?.gid, undefined, volume);
    databaseSha256[name] = sha256(await readRegularFile(path, 64 * 1024 * 1024, { root, validate: guard }));
  }
  for (const name of firstDirectories) {
    const path = join(servicePath, name);
    roles[name] = initialNode(path, serviceOwner?.uid ?? uid, true, serviceOwner?.gid, undefined, volume);
    exactDirectory(path, []);
    syncStore(path, roles[name], serviceOwner?.uid ?? uid, volume);
  }
  return { roles, databaseSha256 };
}

export async function prepareFirstInstallGeneration(current: Registry, releaseId: string, operationId: string,
  operation: InstallReleaseEnrollment, validateOperation: () => void): Promise<InstalledGeneration> {
  validateOperation();
  const generationId = operation.generation?.id;
  const kernelPath = operation.generation?.kernelPath;
  requireFact(typeof generationId === 'string' && id(generationId));
  let writing = false;
  try {
    const prepared = await runInstallOperation(current, releaseId, operationId, 'use-published-release', operation, validateOperation,
      async (e, release, guard) => {
        requireFact(e.firstGenerationId === generationId);
        requireFact(!lstatSync(join(e.root, 'current'), { throwIfNoEntry: false }));
        exactDirectory(join(e.root, 'history'), [
          lifecycleRecordName(operationId, 'reservation'), lifecycleRecordName(operationId, 'claim'), lifecycleRecordName(operationId, 'terminal'),
        ]);
        const data = join(e.root, 'data');
        const path = join(data, generationId);
        const migrations = join(release.root, 'migrations');
        const existing = lstatSync(path, { throwIfNoEntry: false });
        const stagingPath = join(data, '.bootstrap-' + generationId);
        if (lstatSync(stagingPath, { throwIfNoEntry: false })) throw new Error(interruptedGeneration);
        exactDirectory(data, existing ? [generationId] : []);
        const stage = existing ? path : stagingPath;
        const journalKey = installVerificationKey(operation.journalPublicKey);
        guard();
        if (!existing) {
          if (typeof operation.signJournal !== 'function') throw new Error('INSTALL_GENERATION_SIGNER_REQUIRED');
          const initializer = kernelPath ?? release.autoloopHub?.initializer;
          requireFact(typeof initializer === 'string');
          const { initialize } = await loadAutoloopKernel(initializer, guard);
          const disk = statfsSync(data, { bigint: true });
          requireFact(disk.bsize > 0n && disk.bavail * disk.bsize >= BigInt(e.reserveBytes.data));
          writing = true;
          mkdirSync(stage, { mode: 0o700 });
          for (const name of [...firstDirectories, autoloopHubDirectory]) mkdirSync(join(stage, name), { mode: 0o700 });
          configureInitialDatabases(stage, migrations, initialize);
          verifyInitialSchemas(stage, migrations, e.uid);
          verifyRoleOwners(e);
          if (e.hubOwner) {
            const { uid, gid } = e.hubOwner;
            chownSync(join(stage, autoloopHubDatabase), uid, gid);
            chownSync(join(stage, autoloopHubDirectory), uid, gid);
            chownSync(stage, e.uid, gid);
          }
          if (e.serviceOwner) {
            const { uid, gid } = e.serviceOwner;
            const servicePath = join(stage, serviceDataDirectory);
            mkdirSync(servicePath, { mode: 0o700 });
            for (const name of firstServiceEntries) {
              renameSync(join(stage, name), join(servicePath, name));
              chownSync(join(servicePath, name), uid, gid);
            }
            chownSync(servicePath, uid, gid);
          }
        }
        const traversalMode = e.serviceOwner ? 0o711 : e.hubOwner ? 0o710 : 0o700;
        const traversalEnabled = existing && (existing.mode & 0o7777) === traversalMode;
        const dataRoot = initialNode(stage, e.uid, true, e.hubOwner?.gid, traversalEnabled ? BigInt(traversalMode) : 0o700n, e.volumeProof);
        const { roles, databaseSha256 } = await observeGenerationFiles(stage, e.uid, !!existing, guard, e.hubOwner, e.serviceOwner, e.volumeProof);
        const groups = new Set([e.hubOwner?.gid, e.serviceOwner?.gid].filter(group => group !== undefined));
        const releaseMode = groups.size > 1 ? 0o711n : groups.size === 1 ? 0o710n : 0o700n;
        const releaseGroup = groups.size === 1 ? groups.values().next().value : undefined;
        const generation: InstalledGeneration = { id: generationId, schema: e.targetSchema, packageSha256: release.packageSha256,
          dataRoot, roles, releaseRoot: initialNode(release.root, e.uid, true, releaseGroup, releaseMode, e.volumeProof) };
        const body = { format: 'patrick-first-generation-v1', operationId, planSha256: operation.planSha256, generation, databaseSha256 };
        const payload = Buffer.from(canonicalize(body));
        const receipt = join(stage, generationReceiptName);
        if (existing) {
          initialNode(receipt, e.uid, false, undefined, undefined, e.volumeProof);
          const retained = await readRegularFile(receipt, 8192, { root: stage, validate: guard });
          const { signature } = JSON.parse(retained.toString());
          requireFact(verifyInstallSignature(journalKey, payload, signature) && retained.equals(Buffer.from(canonicalize({ body, signature }))));
        } else {
          const signature = await operation.signJournal!(payload);
          guard();
          requireFact(verifyInstallSignature(journalKey, payload, signature));
          const fd = openSync(receipt, 'wx', 0o600);
          try {
            writeFileSync(fd, canonicalize({ body, signature }));
            fsyncSync(fd);
          } finally { closeSync(fd); }
        }
        syncStore(stage, dataRoot, e.uid, e.volumeProof);
        guard();
        verifyRoleOwners(e);
        if (!existing) renameSync(stage, path);
        if (traversalMode !== 0o700 && !traversalEnabled) {
          chmodSync(path, traversalMode);
          syncStore(path, dataRoot, e.uid, e.volumeProof);
        }
        syncStore(data, e.stores.data, e.uid, e.volumeProof);
        physical(path, dataRoot, e.uid, e.volumeProof);
        return generation;
      });
    requireFact('id' in prepared);
    return prepared;
  } catch (error) {
    if (writing) throw new Error(interruptedGeneration, { cause: error });
    throw error;
  }
}
