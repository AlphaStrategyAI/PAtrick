import { hasVaultInitReadback, selectVaultInit } from './vault-init-cli.js';
export { applyHostRegistry, hostRegistryRoot, planHostRegistry, readHostRegistry } from '../host/registry.js';
export { createVaultInitController, vaultInitApproval } from './vault-init.js';
export { vaultEditorAccessApproval } from '../obsidian/install.mjs';
import {
  bindInstallPreviewEnrollment, installBootstrapRequirements, observeInstallSession,
  prepareFirstInstallGeneration, previewFirstInstall, runFirstInstallRelease,
} from './install-preview.js';
export { installReleaseApproval, prepareFirstInstallGeneration } from './install-preview.js';
export { runUpgradeResearchCanary } from './upgrade-research.js';
export {
  ownerBootstrapControlEndpoint, requestInstalledOwnerBootstrap, runInstalledHubRole, runInstalledHubSupervisor,
  runInstalledOwnerBootstrapControl, runInstalledRuntimeRole, runInstalledServiceSupervisor, runInstalledWorkerSupervisor,
  runSelectedServiceSupervisor, runSupervisedHubRole, runSupervisedServiceRole, runSupervisedWorkerRole,
  serveInstalledHubRole, serveInstalledOwnerBootstrapControl, serveInstalledWorkerTicks, startSelectedHubRole, startSelectedRuntimeRole,
  type OwnerBootstrapRequester, type ServiceSupervisorOwnerControl,
} from './role-launch.js';
import type { SelectedRuntimePaths } from './role-launch.js';
import { admitSupervisedServiceSelection, serviceIdentityDigest, type SupervisedServiceRegistration } from './service-handoff.js';
import { createBudgetApi } from '../../packages/domain/src/budget.js';
import { bindNativeExecutor, type NativeExecutorRegistration } from './native-executor.js';
export { nativeConsultationRouteSha256, nativeWorkRouteSha256, type NativeExecutorRegistration } from './native-executor.js';
export type {
  OwnerBootstrapUnavailableCode, ServiceHandoffAuthority, ServiceOwnerBootstrapResult, SupervisedServiceRegistration,
} from './service-handoff.js';
import { createLifecycleJournalReader } from './lifecycle-journal.js';
import { assertMaintenanceRecoverySet, createMaintenanceCutReader } from './maintenance-readback.js';
export { createMaintenanceCutReader } from './maintenance-readback.js';
import { createLocalRecoveryRuntime } from './local-admission.js';
export { createLocalRecoveryRuntime, createLocalWriterAdmissionController } from './local-admission.js';
export type {
  LocalRecoveryRuntime, LocalWriterAdmissionController, LocalWriterAdmissionEnrollment, LocalWriterAdmissionOutcome,
} from './local-admission.js';
import { runUninstall } from '../host/uninstall.js';
import { runRoleLifecycle } from '../host/role-lifecycle.js';
export { runInstalledRecovery, type InstalledRecoveryEnrollment } from '../host/restore.js';
import {
  createInstalledUpgradePreview, runInstalledUpgradeRelease as runGenerationUpgradeRelease, withConfirmedGeneration,
  type GenerationEnrollment, type UpgradePreview, type UpgradeReleaseAction, type UpgradeReleaseEnrollment,
} from './lifecycle-generation.js';
export { installedUpgradePlanSha256 } from './lifecycle-generation.js';
import { closeSync, existsSync, openSync, readdirSync, realpathSync, statSync } from 'node:fs';
import Database from 'better-sqlite3';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { captureReleaseData, createPatrickCli, type CliResult } from '../cli/patrick.mjs';
import { bindRegistration, sameIdentity, type HostIdentity, type RegisteredHost } from '../lib/doctor.mjs';
import type { ExclusiveRuntimeStaging } from '../lib/emitted-release.mjs';
import { createObsidianDoctor } from '../obsidian/doctor.mjs';
import { createVaultKitInstaller } from '../obsidian/install.mjs';
import { ServiceStartupError, createServiceRuntime, type CreateAppOptions, type ServiceCloseHold } from '@patrick/service/factory';
import { issueFirstOwnerBootstrapTicket, OWNER_DOMAIN, validateBrowserAuthority } from '../../apps/service/src/auth.js';
import { createLocalHubPort, validateLocalHubAnswers, validateVerifiedLocalAnswerReceipts } from '@patrick/integrations/autoloop/answers';
import { createAnswerGate } from '../../packages/domain/src/answer-gate.js';
import { assertHubIdentity, createHubClient, NATIVE_WORK_WORKER, PINNED_HUB_COMMIT, type HubKeys } from '@patrick/integrations/autoloop/client';
import type { NativeWorkClaimOptions } from '@patrick/integrations/autoloop/native-work-runtime';
import { readOptionalHubView } from '@patrick/integrations/autoloop/observer';
import { createRecoveryBackupReader, createRecoveryOperations } from '../../packages/host/src/recovery/operations.js';
import { assertDatabaseIntegrity, assertRecoveryBackupSource, readPinnedAutoloopRecoveryDatabase,
  verifyRecoverySet } from '../../packages/host/src/recovery/backup.js';
import { assertName, canonical, containedPath, fileHash } from '../../packages/host/src/recovery/files.js';
import type { RecoveryDatabaseReader, RecoveryFreezePort, RecoveryManifestAuthority, RecoveryScope } from '../../packages/host/src/recovery/types.js';
import { createNetworkInspector } from '../../packages/host/src/network/probes.js';
import { createNodeNetworkProbePorts } from '../../packages/host/src/network/node-probes.js';
import {
  openDatabase,
  createRecoveryRuntimeGate,
  recoveryWriteAllowed,
  type SqliteDatabase, type RecoveryRuntimeAdmission,
} from '@patrick/storage';

export type RuntimeListenerRegistration = Readonly<{
  host: '127.0.0.1' | '::1';
  port: number;
  origin: string;
}>;

export type RuntimeRegistration = Readonly<{
  identity: HostIdentity;
  captureHost: string;
  serviceUid: number;
  profile: string;
  dataRoot: string;
  minimumFreeBytes: number;
  origin: string;
  rpId: string;
  listener: RuntimeListenerRegistration;
  operationalHub?: Readonly<{ origin: string; commit: string }>;
}>;

type HostCapabilities = Omit<RegisteredHost,
  'identity' | 'captureHost' | 'serviceUid' | 'profile' | 'dataRoot' | 'minimumFreeBytes' |
  'origin' | 'rpId' | 'runtime'>;

export type OperationalRecoveryHubBinding = Readonly<{
  identity: HostIdentity;
  database: SqliteDatabase;
  physicalPath: string;
  readDatabase: RecoveryDatabaseReader;
}>;

export type RuntimeProvisioningInput = Readonly<{
  registration: RuntimeRegistration;
  hostCapabilities?: HostCapabilities;
  nativeExecutor?: NativeExecutorRegistration;
  nativeExecutorDoctor?: Readonly<{
    enrollment: GenerationEnrollment;
    owner?: ExclusiveRuntimeStaging;
    handoffPublicKey: string;
  }>;
  upgradePreview?: Readonly<{
    enrollment: GenerationEnrollment; owner?: ExclusiveRuntimeStaging; successorSchemas: Readonly<Record<string, number>>;
  }>;
  operationalRecoveryHub?: OperationalRecoveryHubBinding;
  maintenance?: MaintenanceRegistration;
  service: Readonly<Pick<CreateAppOptions,
    'databasePath' | 'credentialDirectory' | 'recoveryRuntime' | 'bindRecoveryOperations' |
    'networkRepair' | 'feishuCredentials' | 'feishuTestOutbound' | 'httpSources' |
    'settingsHandlers' | 'prDeliveryWorker' | 'productViewHub' | 'notificationMaintenance' |
    'workStopSupervisor' | 'httpSourceWorker' | 'githubApi' | 'sourceCredentialStore' | 'sourceWorkDispatch'>>;
  worker?: Readonly<{
    keys: Readonly<HubKeys>;
    weeklyMaintenanceKey?: string;
    nativeWorkKey?: string;
    backend?: NonNullable<CreateAppOptions['consultationWorker']>['backend'];
  }>;
}>;

export type RuntimeProvisioning = Readonly<{
  registration: RuntimeRegistration;
  host: RegisteredHost;
}>;

type NativeServicePorts = Readonly<{
  inspect: CreateAppOptions['executorProbes'];
  consultation: NonNullable<RuntimeProvisioningInput['worker']>['backend'];
  work: CreateAppOptions['nativeWork'];
  claim?: Pick<NativeWorkClaimOptions, 'inspect' | 'reconcile' | 'launch'>;
}>;

type RuntimeStorageOptions = Pick<CreateAppOptions, 'databasePath' | 'credentialDirectory' | 'recoveryRuntime' | 'assertStartupAllowed' | 'openMain' | 'signal'>;

type ProvisionedPorts = Readonly<{
  storageOptions: RuntimeStorageOptions;
  serviceOptions: CreateAppOptions;
  assertCliRecoveryCurrent(): void;
  upgradePreview?(packageSha256: string): Promise<UpgradePreview | undefined>;
  worker?: RuntimeProvisioningInput['worker'];
}>;

const provisioned = new WeakMap<RuntimeProvisioning, ProvisionedPorts>();
export function runInstalledUpgradeRelease(registration: UpgradeReleaseEnrollment, action: UpgradeReleaseAction, validate: () => void) {
  validate();
  return runGenerationUpgradeRelease(registration, action, validate, createMaintenanceCutReader(registration.cut), {
    migrateService(path, migrationsDir, manifest) {
      const database = openDatabase(path, { migrationsDir, manifest });
      try {
        if (database.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') throw new Error('UPGRADE_DATABASE_NOT_STANDALONE');
      } finally { database.close(); }
    },
    hubSequence(database, role) {
      if (role === 'hub') return readPinnedAutoloopRecoveryDatabase(database, 'hub').hubSeq;
      return readOptionalHubView(database)?.hub_seq ?? 0;
    },
    validateAnswers: validateLocalHubAnswers,
    validateVerifiedAnswers: validateVerifiedLocalAnswerReceipts,
  });
}

const firstInstall = Object.freeze({
  bindInstallPreviewEnrollment, installBootstrapRequirements, observeInstallSession,
  prepareFirstInstallGeneration, previewFirstInstall, runFirstInstallRelease, runUninstall, runRoleLifecycle,
  createLifecycleJournalReader, createMaintenanceCutReader, runInstalledUpgradeRelease,
});

export function requireRuntimeProvisioning(provisioning: RuntimeProvisioning): ProvisionedPorts {
  const ports = provisioned.get(provisioning);
  if (!ports) throw new Error('TRUSTED_PROVISIONING_REQUIRED');
  return ports;
}

function validToken(value: unknown, maximum = 128): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum && !Array.from(value).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
}

function validateIdentity(identity: HostIdentity): void {
  if (!identity || !validToken(identity.accountId) || !validToken(identity.scopeId) ||
      !validToken(identity.deviceId) || !validToken(identity.configRevision) ||
      !Array.isArray(identity.domains) || identity.domains.length < 1 || identity.domains.length > 16 ||
      identity.domains.some((domain) => !validToken(domain, 80)) ||
      new Set(identity.domains).size !== identity.domains.length) {
    throw new Error('HOST_IDENTITY_INVALID');
  }
}

function ownCapability<T extends object, K extends keyof T>(object: T, key: K): T[K] | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (descriptor && Object.hasOwn(descriptor, 'value')) return descriptor.value;
  if (key in object) throw new Error('HOST_IDENTITY_MISMATCH');
  return undefined;
}

function bindUpgradePreview(input: Pick<RuntimeProvisioningInput, 'upgradePreview'>, registration: Pick<RegisteredHost, 'identity' | 'dataRoot'>,
  databasePath: string, credentialDirectory: string) {
  const preview = ownCapability(input, 'upgradePreview');
  if (!preview) return;
  const enrollment = ownCapability(preview, 'enrollment');
  const owner = ownCapability(preview, 'owner');
  const successorSchemas = ownCapability(preview, 'successorSchemas');
  if (!enrollment || !successorSchemas || ![Object.prototype, null].includes(Object.getPrototypeOf(successorSchemas))) {
    throw new Error('HOST_IDENTITY_MISMATCH');
  }
  const binding = captureReleaseData({ enrollment, successorSchemas }, { plainRecords: true });
  let invalid = false;
  const { identity, dataRoot } = registration;
  const read = createInstalledUpgradePreview(binding.value.enrollment, owner, { dataRoot, databasePath, credentialDirectory },
    binding.value.successorSchemas, () => {
      try {
        if (invalid || ownCapability(input, 'upgradePreview') !== preview || ownCapability(preview, 'owner') !== owner ||
          ownCapability(preview, 'enrollment') !== enrollment || ownCapability(preview, 'successorSchemas') !== successorSchemas ||
          !sameIdentity(identity, binding.value.enrollment.identity)) throw new Error('HOST_IDENTITY_MISMATCH');
        binding.validate();
      } catch (error) {
        invalid = true;
        throw error;
      }
    });
  return Object.freeze({ packageSha256s: Object.freeze(Object.keys(binding.value.successorSchemas)), preview: read });
}

function validateNestedIdentities(host: HostCapabilities | undefined, identity: HostIdentity): void {
  const candidates: HostIdentity[] = [];
  if (host?.network?.identity) candidates.push(host.network.identity);
  for (const target of Object.values(host?.recovery?.targets ?? {})) candidates.push(target.identity);
  for (const target of Object.values(host?.backupReadback?.targets ?? {})) candidates.push(target.identity);
  const vaults = host?.vaults;
  if (host && Object.hasOwn(host, 'vaultInitOperations')) {
    for (const key of Object.keys(vaults ?? {})) {
      const vault = ownCapability(vaults!, key);
      if (!vault) throw new Error('HOST_IDENTITY_MISMATCH');
      candidates.push(ownCapability(vault, 'identity')!);
    }
  } else {
    for (const vault of Object.values(vaults ?? {})) candidates.push(vault.identity);
  }
  for (const release of Object.values(host?.releases ?? {})) candidates.push(release.identity);
  for (const readiness of Object.values(host?.readiness ?? {})) {
    if (readiness?.identity) candidates.push(readiness.identity);
  }
  if (candidates.some((candidate) => !sameIdentity(identity, candidate))) {
    throw new Error('HOST_IDENTITY_MISMATCH');
  }
}

function validateListener(listener: RuntimeListenerRegistration, profile: string, origin: string): void {
  if (!listener || !['127.0.0.1', '::1'].includes(listener.host) ||
      !Number.isSafeInteger(listener.port) || listener.port < 0 || listener.port > 65535 ||
      (listener.port === 0 && profile !== 'test')) {
    throw new Error('LISTENER_REGISTRATION_INVALID');
  }
  if (listener.origin !== origin) throw new Error('LISTENER_ORIGIN_INVALID');
}

function validateOperationalHub(registration: RuntimeRegistration, worker: RuntimeProvisioningInput['worker']): void {
  const hub = registration.operationalHub;
  if (!hub && !worker) return;
  if (!hub || hub.commit !== PINNED_HUB_COMMIT || !validToken(hub.origin, 512)) {
    throw new Error('OPERATIONAL_HUB_REGISTRATION_REQUIRED');
  }
  let origin: URL;
  try { origin = new URL(hub.origin); }
  catch { throw new Error('OPERATIONAL_HUB_ORIGIN_INVALID'); }
  if (origin.origin !== hub.origin || origin.origin === registration.origin ||
      (origin.protocol !== 'https:' && !(origin.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)))) {
    throw new Error('OPERATIONAL_HUB_ORIGIN_INVALID');
  }
  const keys = worker && [worker.keys?.owner, worker.keys?.worker, worker.keys?.source];
  if (worker?.weeklyMaintenanceKey !== undefined) keys?.push(worker.weeklyMaintenanceKey);
  if (!keys || keys.some((key) => !validToken(key, 4096) || /\s/.test(key)) || new Set(keys).size !== keys.length) {
    throw new Error('OPERATIONAL_HUB_ROLE_KEYS_REQUIRED');
  }
}

type DatabaseFile = { physical: string; device: bigint; inode: bigint };
type RecoveryConfiguration = Parameters<typeof createRecoveryOperations>[0];

function fileIdentity(path: string): DatabaseFile | undefined {
  try {
    const physical = realpathSync(path);
    const stat = statSync(physical, { bigint: true });
    if (stat.isFile()) return { physical, device: stat.dev, inode: stat.ino };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
  }
  throw new Error('OPERATIONAL_RECOVERY_STORAGE_MISMATCH');
}

function sameFile(left: DatabaseFile | undefined, right: DatabaseFile): boolean {
  return !!left && left.device === right.device && left.inode === right.inode;
}

function liveDatabaseFile(database: SqliteDatabase): DatabaseFile {
  if (database?.open) {
    const rows = database.pragma('database_list') as Array<{ name: string; file: string }>;
    const main = rows.filter((row) => row.name === 'main');
    if (main.length === 1 && isAbsolute(main[0].file)) {
      const result = fileIdentity(main[0].file);
      if (result) return result;
    }
  }
  throw new Error('OPERATIONAL_RECOVERY_STORAGE_MISMATCH');
}

function createRecoveryTargetBinding(
  identity: HostIdentity, databasePath: string, answerPath: string, input?: OperationalRecoveryHubBinding,
) {
  let operational: Readonly<{ database: SqliteDatabase; readDatabase: RecoveryDatabaseReader; file: DatabaseFile;
    domains: readonly string[] }> | undefined;
  if (input) {
    if (!sameIdentity(identity, input.identity)) throw new Error('HOST_IDENTITY_MISMATCH');
    if (typeof input.readDatabase !== 'function') throw new Error('OPERATIONAL_RECOVERY_HUB_REQUIRED');
    const file = liveDatabaseFile(input.database);
    if (file.physical !== input.physicalPath) throw new Error('OPERATIONAL_RECOVERY_STORAGE_MISMATCH');
    operational = { database: input.database, readDatabase: input.readDatabase, file, domains: Object.freeze([...input.identity.domains]) };
    assertHubFile(operational);
  }

  function assertHubFile(bound: NonNullable<typeof operational>, answer?: SqliteDatabase) {
    const current = liveDatabaseFile(bound.database);
    if (current.physical !== bound.file.physical || !sameFile(current, bound.file) ||
        current.physical === databasePath || current.physical === answerPath ||
        sameFile(fileIdentity(databasePath), current) || sameFile(fileIdentity(answerPath), current) ||
        (answer && sameFile(liveDatabaseFile(answer), current))) {
      throw new Error('OPERATIONAL_RECOVERY_STORAGE_MISMATCH');
    }
    return current;
  }

  function captureServiceFile(database: SqliteDatabase) {
    const file = liveDatabaseFile(database);
    let stale = false;
    return {
      database, file,
      assertCurrent() {
        if (!stale) {
          try {
            const current = liveDatabaseFile(database);
            if (current.physical === file.physical && sameFile(current, file) &&
                sameFile(fileIdentity(databasePath), file)) return;
          } catch {
            // Unavailable storage cannot authenticate the existing connection.
          }
          stale = true;
        }
        throw new Error('RECOVERY_SERVICE_HANDLE_MISMATCH');
      },
    };
  }

  // The installed CLI may be constructed more than once from the same provisioning.
  // Only initial provisioning can bind its original live handles and file identities.
  const cliServiceFiles = new Map<string, ReturnType<typeof captureServiceFile>>();
  function assertCliRecoveryCurrent() {
    for (const file of cliServiceFiles.values()) file.assertCurrent();
  }

  function bindTargets<T extends RecoveryConfiguration>(
    configuration: T, resources?: { database: SqliteDatabase; hubDatabase: SqliteDatabase }, captureCli = false,
  ): T {
    const targets = Object.fromEntries(Object.entries(configuration.targets).map(([name, target]) => {
      if (!sameIdentity(identity, target.identity)) throw new Error('HOST_IDENTITY_MISMATCH');
      const backup = target.backup;
      if (!backup) return [name, Object.freeze({ ...target, identity })];
      const { options } = backup;
      const { service, hub } = options.databases;
      if (!operational || operational.database !== hub || operational.readDatabase !== options.readDatabase) {
        throw new Error('OPERATIONAL_RECOVERY_HUB_REQUIRED');
      }
      if (resources && service !== resources.database) throw new Error('RECOVERY_SERVICE_HANDLE_MISMATCH');
      const bound = operational;
      const serviceBinding = resources || captureCli ? captureServiceFile(service) : cliServiceFiles.get(name);
      if (!serviceBinding || serviceBinding.database !== service) throw new Error('RECOVERY_SERVICE_HANDLE_MISMATCH');
      const registeredService = serviceBinding;
      function assertLiveFiles() {
        registeredService.assertCurrent();
        const hubFile = assertHubFile(bound, resources?.hubDatabase);
        if (sameFile(registeredService.file, hubFile)) throw new Error('RECOVERY_SERVICE_HANDLE_MISMATCH');
      }
      assertLiveFiles();
      if (captureCli) cliServiceFiles.set(name, registeredService);
      const freeze = options.freeze;
      const guardedFreeze = freeze && !captureCli ? Object.freeze({
        async acquire(domains: readonly string[]) {
          assertLiveFiles();
          const lease = await freeze.acquire(domains);
          try {
            assertLiveFiles();
            return lease;
          } catch (error) {
            await lease.release();
            throw error;
          }
        },
      }) : freeze;
      const boundOptions = Object.freeze({
        ...options,
        databases: Object.freeze({ service, hub }),
        nativeHubBinding: Object.freeze({ database: bound.database, domains: bound.domains }),
        ...(guardedFreeze ? { freeze: guardedFreeze } : {}),
      });
      return [name, Object.freeze({
        ...target, identity, backup: Object.freeze({ ...backup, scope: structuredClone(backup.scope), options: boundOptions }),
      })];
    }));
    return Object.freeze({ ...configuration, targets: Object.freeze(targets) });
  }

  return { bindTargets, assertCliRecoveryCurrent };
}

type RecoveryAttachment = Parameters<NonNullable<CreateAppOptions['recoveryRuntime']>['attach']>[0];
type CutPhase = 'joining' | 'fencing' | 'capturing' | 'closing';
type CutFile = Readonly<{ path: string; device: string; inode: string }>;
type DomainWriter = Readonly<{ domain: string; writerId: string; writerEpoch: string; witnessRevision: string; activationId: string }>;
type CutRole = Readonly<{ ownerId: string; uid: number }>;
type CutPlan = {
  installationId: string; generationId: string; operationId: string; cutId: string; targetId: string;
  roles: Record<'service' | 'worker' | 'hub', CutRole>;
  writers: DomainWriter[]; scope: RecoveryScope;
  journalRoot: string; setRoot: string; handoffRoot: string;
  protection: 'local_only';
};

export type MaintenanceBinding = Readonly<CutPlan & {
  identity: HostIdentity; captureHost: string; signerId: string;
  files: Record<'service' | 'worker' | 'operationalHub' | 'localAnswers', CutFile>;
  roots: CutFile[];
  runtime: Pick<RuntimeRegistration, 'dataRoot' | 'profile' | 'origin' | 'rpId' | 'listener' | 'operationalHub'>;
}>;
export type MaintenanceObservation =
  | Readonly<{ status: 'absent' | 'blocked'; code: string }>
  | Readonly<{ status: 'unresolved'; phase: CutPhase; code: string }>
  | Readonly<{ status: 'verified'; operationId: string; setId: string; cutId: string; manifestHash: string; fenceReceiptId: string }>;

export type InstalledMaintenanceCut = Readonly<{
  capture(input: { operationId: string; timeoutMs?: number }): Promise<MaintenanceObservation>;
  read(operationId: string): MaintenanceObservation;
}>;

/** An independently enrolled controller denies restarts, new effects and credential handoffs
 * synchronously in begin. Its fence outlives the T22 freeze and any caller timeout. */
export type MaintenanceRegistration = Readonly<{
  plan: Omit<CutPlan, 'protection'> & { protection?: CutPlan['protection'] };
  storage: MaintenanceStorage;
  generation: Readonly<{
    /** The enrolled controller signals withdrawal before permitting a contrary business effect. */
    withdrawal: AbortSignal;
    cleared(binding: MaintenanceBinding, role: 'service' | 'worker'): boolean;
    stop(binding: MaintenanceBinding): void;
  }>;
  signer: RecoveryManifestAuthority;
  authorize(binding: MaintenanceBinding): boolean;
  begin(binding: MaintenanceBinding): {
    joinWorkerAndFence(): Promise<void>;
    /** False is definitive loss. An unavailable current probe can throw or return undefined. */
    current(binding: MaintenanceBinding): boolean | undefined;
    acquireInner: RecoveryFreezePort['acquire'];
    finish(binding: MaintenanceBinding, closed: boolean, manifestHash?: string): Promise<void>;
  };
  /** Independently verified continuous fence, exact closed owners and required protection. */
  readClose(binding: MaintenanceBinding, manifestHash: string): string | false | undefined;
}>;

function requireCut(condition: unknown): asserts condition {
  if (!condition) throw new Error('MAINTENANCE_BINDING_UNAVAILABLE');
}

function immutable<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const nested of Object.values(value)) immutable(nested);
    Object.freeze(value);
  }
  return value;
}

function pinPath(path: string, directory = false): CutFile {
  const stat = statSync(path, { bigint: true });
  requireCut(isAbsolute(path) && realpathSync(path) === path && (directory ? stat.isDirectory() : stat.isFile()));
  return Object.freeze({ path, device: String(stat.dev), inode: String(stat.ino) });
}

type StorageRole = 'service' | 'worker' | 'localAnswers' | 'operationalHub';
type OpeningEnrollment = Readonly<{
  installationId: string; generationId: string; identity: HostIdentity;
  roles: CutPlan['roles']; files: MaintenanceBinding['files']; ancestors: CutFile[];
}>;
type MaintenanceStorage = Readonly<{ openOperationalHub(): SqliteDatabase }>;
type OwnedDatabase = { db: SqliteDatabase; file: CutFile; assertLive(): void };
type OpeningOwner = {
  enrollment: OpeningEnrollment;
  lookup(role: StorageRole, database: SqliteDatabase): OwnedDatabase;
  main(role: 'service' | 'worker', path: string, checkGeneration: () => void): SqliteDatabase;
  answers(path: string, own: ((db: SqliteDatabase) => void) | undefined,
    checkGeneration: () => void): ReturnType<typeof createLocalHubPort>;
};
const openingOwners = new WeakMap<MaintenanceStorage, OpeningOwner>();
const provisionedStorage = new WeakSet<MaintenanceStorage>();

/** Register the actual opening owner. The enrolled authority holds exclusive pathname
 * ownership while SQLite opens the connection. SQLite's filename alone cannot identify
 * an externally opened pager. All references originate inside these fixed constructors. */
export function createMaintenanceStorage(input: {
  enrollment: OpeningEnrollment;
  acquire(enrollment: OpeningEnrollment, role: StorageRole): { current(): boolean; release(): void };
}): MaintenanceStorage {
  const enrollment = immutable(structuredClone(input.enrollment));
  const acquire = input.acquire.bind(input);
  const opened = new Map<StorageRole, OwnedDatabase>();
  let custodyLost = false;
  const required = new Set<string>();
  for (const file of Object.values(enrollment.files)) {
    requireCut(isAbsolute(file.path));
    for (let path = dirname(file.path); !required.has(path); path = dirname(path)) required.add(path);
  }
  requireCut(canonical([...required].sort()) === canonical(enrollment.ancestors.map((file) => file.path).sort()));
  requireCut(canonical(enrollment.files.service) === canonical(enrollment.files.worker));
  const distinct = [enrollment.files.service, enrollment.files.localAnswers, enrollment.files.operationalHub];
  requireCut(new Set(distinct.map((file) => file.device + ':' + file.inode)).size === 3);

  function open<T>(role: StorageRole, path: string, create: (own: (db: SqliteDatabase) => void) => T,
    checkGeneration?: () => void): T {
    const file = enrollment.files[role];
    requireCut(!custodyLost && path === file.path && !opened.has(role));
    function currentPath() {
      requireCut(!custodyLost);
      try {
        for (const parent of enrollment.ancestors) requireCut(canonical(pinPath(parent.path, true)) === canonical(parent));
        requireCut(canonical(pinPath(path)) === canonical(file));
      } catch (error) { custodyLost = true; throw error; }
    }
    const lease = acquire(enrollment, role);
    let database: SqliteDatabase | undefined;
    try {
      let result: T;
      try {
        checkGeneration?.();
        requireCut(lease.current() === true);
        currentPath();
        result = create((db) => { requireCut(!database); database = db; });
        checkGeneration?.();
        currentPath();
        requireCut(lease.current() === true && database?.open);
      } finally { lease.release(); }
      const db = database!;
      const owner = { db, file, assertLive() { requireCut(db.open); currentPath(); } };
      opened.set(role, owner);
      return result;
    } catch (error) {
      custodyLost = true;
      if (database?.open) database.close();
      throw error;
    }
  }
  const capability = Object.freeze({ openOperationalHub() {
    const path = enrollment.files.operationalHub.path;
    return open('operationalHub', path, (own) => {
      const db = new Database(path, { readonly: true, fileMustExist: true });
      own(db);
      return db;
    });
  } });
  openingOwners.set(capability, { enrollment,
    main(role, path, checkGeneration) {
      return open(role, path, (own) => { const db = openDatabase(path); own(db); return db; }, checkGeneration);
    },
    answers(path, onDatabase, checkGeneration) {
      return open('localAnswers', path, (own) => createLocalHubPort(path, (db) => { own(db); onDatabase?.(db); }), checkGeneration);
    },
    lookup(role, db) {
      const owner = opened.get(role);
      requireCut(owner && owner.db === db);
      owner.assertLive();
      return owner;
    },
  });
  return capability;
}

function disjoint(left: string, right: string) {
  const outside = (from: string, to: string) => {
    const path = relative(from, to);
    return path === '..' || path.startsWith('..' + sep) || isAbsolute(path);
  };
  return outside(left, right) && outside(right, left);
}

function createMaintenanceOwner(input: MaintenanceRegistration, registration: RuntimeRegistration,
  databasePath: string, hub: OperationalRecoveryHubBinding, attach: NonNullable<CreateAppOptions['recoveryRuntime']>['attach']) {
  const registeredPlan = structuredClone(input.plan);
  const plan = immutable<CutPlan>({
    ...registeredPlan,
    protection: registeredPlan.protection === undefined ? 'local_only' : registeredPlan.protection,
  });
  const { identity, captureHost, serviceUid } = registration;
  const { operationId, cutId, targetId, scope, journalRoot, setRoot, handoffRoot } = plan;
  const { setId } = scope;
  const { keyId } = input.signer;
  const signer = Object.freeze({ keyId, sign: input.signer.sign.bind(input.signer), verify: input.signer.verify.bind(input.signer) });
  const authorize = input.authorize.bind(input);
  const begin = input.begin.bind(input);
  const readClose = input.readClose.bind(input);
  const { readDatabase } = hub;
  const nativeHubBinding = Object.freeze({ database: hub.database, domains: Object.freeze([...hub.identity.domains]) });
  for (const name of [operationId, cutId, targetId, setId]) { requireCut(typeof name === 'string'); assertName(name); }
  requireCut(validToken(plan.installationId) && validToken(plan.generationId) && validToken(keyId));
  requireCut(plan.protection === 'local_only');
  requireCut(Object.keys(scope.versionLocks).length > 0 &&
    Object.entries(scope.versionLocks).every(([key, version]) => validToken(key) && validToken(version)));
  const domainNames = canonical([...identity.domains].sort());
  requireCut(domainNames === canonical(scope.domains.map((domain) => domain.domain).sort()) &&
    domainNames === canonical(plan.writers.map((writer) => writer.domain).sort()));
  for (const writer of plan.writers) {
    const domain = scope.domains.find((entry) => entry.domain === writer.domain)!;
    requireCut(Object.values(writer).every((value) => validToken(value)) && domain.writerEpoch === writer.writerEpoch &&
      writer.writerEpoch !== 'unregistered' && Number.isSafeInteger(domain.withdrawal.seq) && domain.withdrawal.seq >= 0 &&
      /^[a-f0-9]{64}$/.test(domain.withdrawal.hash));
  }
  const roles = [plan.roles.service, plan.roles.worker, plan.roles.hub];
  requireCut(roles.every((role) => validToken(role.ownerId) && Number.isSafeInteger(role.uid) && role.uid >= 0) &&
    new Set(roles.map((role) => role.ownerId)).size === roles.length &&
    plan.roles.service.uid === serviceUid && plan.roles.worker.uid === process.geteuid?.());
  const openingOwner = openingOwners.get(input.storage);
  requireCut(openingOwner);
  const opener: OpeningOwner = openingOwner;
  const enrollment = opener.enrollment;
  const localAnswersPath = enrollment.files.localAnswers.path;
  requireCut(enrollment.installationId === plan.installationId && enrollment.generationId === plan.generationId &&
    sameIdentity(identity, enrollment.identity) && canonical(enrollment.roles) === canonical(plan.roles) &&
    databasePath === enrollment.files.service.path && hub.physicalPath === enrollment.files.operationalHub.path);
  const dedicated = [journalRoot, setRoot, handoffRoot];
  const ordinaryRoots = scope.resources.map((resource) => resource.root);
  requireCut(dedicated.every((path, index) =>
    [...dedicated.slice(index + 1), ...ordinaryRoots, databasePath, localAnswersPath, hub.physicalPath]
      .every((other) => disjoint(path, other))));
  const ancestry = new Map<string, CutFile>();
  for (let parent of [...dedicated, ...ordinaryRoots, databasePath, localAnswersPath, hub.physicalPath].map((path) => dirname(path))) {
    while (!ancestry.has(parent)) {
      ancestry.set(parent, pinPath(parent, true));
      if (dirname(parent) === parent) break;
      parent = dirname(parent);
    }
  }
  const answerPath = join(handoffRoot, 'local-answers.sqlite');
  const roots = [...dedicated, ...ordinaryRoots].map((path) => pinPath(path, true));
  function assertPrivateRoot() {
    for (const root of dedicated) {
      const stat = statSync(root);
      requireCut(stat.uid === serviceUid && (stat.mode & 0o077) === 0);
    }
  }
  assertPrivateRoot();
  const operational = opener.lookup('operationalHub', hub.database);
  const { dataRoot, profile, origin, rpId, listener, operationalHub } = registration;
  const subject: MaintenanceBinding = immutable({ ...plan, identity, captureHost, signerId: keyId, roots,
    runtime: { dataRoot, profile, origin, rpId, listener, operationalHub }, files: enrollment.files });
  const clearance = input.generation.cleared.bind(input.generation);
  const stopGeneration = input.generation.stop.bind(input.generation);
  const withdrawal = input.generation.withdrawal;
  requireCut(withdrawal instanceof AbortSignal);
  type Participant = OwnedDatabase & Pick<RecoveryAttachment, 'admission'> & {
    admitted: Map<string, RecoveryRuntimeAdmission>;
  };
  const attached: Partial<Record<'service' | 'worker', Participant>> = {};
  let answers: OwnedDatabase | undefined;
  let reserved = false;
  let stale = false;
  let withdrawn = false;
  let started = false;
  const shutdown = new AbortController();
  let joinStoppedOwners: (() => void) | undefined;

  function quiesce() {
    if (withdrawn) return;
    withdrawn = true;
    stale = true;
    for (const owner of Object.values(attached)) {
      for (const { domain } of plan.writers) owner.admission.revoke(domain);
    }
    shutdown.abort();
    if (started) {
      try { stopGeneration(subject); } catch { /* Unknown external stop; local exclusion is permanent. */ }
    }
    joinStoppedOwners?.();
  }
  withdrawal.addEventListener('abort', quiesce, { once: true });

  function assertClearance(role: 'service' | 'worker') {
    requireCut(!reserved && !withdrawn);
    try {
      for (const root of [...roots, ...ancestry.values()]) requireCut(canonical(pinPath(root.path, true)) === canonical(root));
      assertPrivateRoot();
      requireCut(clearance(subject, role) === true && !withdrawn);
      // These three private roots are dedicated to this one old-generation cut.
      // A different operation name or a partial set cannot clear previous evidence.
      requireCut(!withdrawal.aborted && dedicated.every((path) => readdirSync(path).length === 0));
    } catch (error) { quiesce(); throw error; }
  }

  function guard(action: () => void) {
    requireCut(!stale);
    try { action(); }
    catch (error) { stale = true; throw error; }
  }
  function checkFiles(closed = false) {
    guard(() => {
      requireCut(answers && attached.service && attached.worker);
      for (const path of [...roots, ...ancestry.values()]) requireCut(canonical(pinPath(path.path, true)) === canonical(path));
      assertPrivateRoot();
      for (const source of [answers, attached.service, attached.worker, operational]) {
        requireCut(canonical(pinPath(source.file.path)) === canonical(source.file));
        if (source.db.open) source.assertLive();
      }
      requireCut(answers.db.open === !closed && attached.service.db.open === !closed && operational.db.open);
    });
  }
  function roleRuntime(role: 'service' | 'worker') {
    return { attach(connection: RecoveryAttachment) {
      requireCut(!reserved && !attached[role]);
      assertClearance(role);
      const { database, admission } = connection;
      const admitted = new Map<string, RecoveryRuntimeAdmission>();
      attached[role] = { ...opener.lookup(role, database), admission, admitted };
      attach({ database, admission: Object.freeze({
        admit(value: RecoveryRuntimeAdmission) {
          requireCut(!reserved && identity.domains.includes(value.domain));
          assertClearance(role);
          admission.admit(value);
          admitted.set(value.domain, Object.freeze({ ...value }));
        },
        revoke(domain: string) { admission.revoke(domain); admitted.delete(domain); },
      }) });
      assertClearance(role);
    } };
  }
  function bindAnswers(resources: { database: SqliteDatabase; hubDatabase: SqliteDatabase }) {
    requireCut(!answers && resources.database === attached.service?.db && resources.hubDatabase !== operational.db);
    answers = opener.lookup('localAnswers', resources.hubDatabase);
    const files = [answers.file, operational.file, attached.service.file];
    requireCut(new Set(files.map((file) => file.device + '-' + file.inode)).size === 3);
  }

  function assertPrivateTargets(configuration: RecoveryConfiguration) {
    const paths = [configuration.root];
    for (const [name, target] of Object.entries(configuration.targets)) {
      requireCut(name !== targetId);
      if (target.backup) paths.push(target.backup.options.root, ...target.backup.scope.resources.map((resource) => resource.root));
      if (target.drill) paths.push(target.drill.recoveryRoot, target.drill.isolationRoot);
    }
    for (const path of paths) requireCut(dedicated.every((root) => disjoint(resolve(path), root) &&
      (!existsSync(path) || disjoint(realpathSync(path), root))));
  }

  function install(reserve: () => ServiceCloseHold | undefined, stopIngress: () => Promise<boolean>,
    onClose: () => void, joinService: () => Promise<boolean>,
    joinWorker: () => Promise<'closed' | 'absent' | 'unresolved'>): InstalledMaintenanceCut {
    joinStoppedOwners = () => {
      void Promise.all([stopIngress(), joinService(), joinWorker()]).then(([ingress, service, worker]) => {
        if (ingress && service && worker !== 'unresolved') onClose();
      }).catch(() => {});
    };
    if (withdrawn) joinStoppedOwners();
    let attempt: Promise<void> | undefined;
    let recheck: (() => Promise<void>) | undefined;
    let rereading: Promise<void> | undefined;
    let closedReceipt: string | undefined;
    let rejectedEvidence = false;
    let observation: MaintenanceObservation = { status: 'absent', code: 'MAINTENANCE_ABSENT' };
    let deadline = Infinity;
    const withinDeadline = () => performance.now() < deadline;
    let lease: ReturnType<typeof begin> | undefined;
    let answerDigest: string | undefined;
    let snapshotFile: CutFile | undefined;
    let manifestHash: string | undefined;
    let phase: CutPhase = 'joining';
    function setPhase(value: CutPhase) {
      phase = value;
      observation = { status: 'unresolved', phase, code: 'MAINTENANCE_IN_PROGRESS' };
    }
    function preflight() {
      assertClearance('service');
      assertClearance('worker');
      requireCut(attached.service && attached.worker && answers);
      checkFiles();
      assertRecoveryBackupSource({ databases: { hub: operational.db }, readDatabase, nativeHubBinding },
        scope.domains.map(({ domain }) => domain));
      const service = attached.service, worker = attached.worker;
      requireCut(worker.db.open && worker.db !== service.db && canonical(worker.file) === canonical(service.file));
      for (const participant of [service, worker]) for (const writer of plan.writers) {
        const current = participant.admitted.get(writer.domain);
        requireCut(current?.writerEpoch === writer.writerEpoch && current.activationId === writer.activationId &&
          current.witnessRevision === writer.witnessRevision && recoveryWriteAllowed(participant.db, writer.domain));
      }
      requireCut(readdirSync(handoffRoot).length === 0);
      requireCut(authorize(subject) === true);
    }
    function current(closed = false) {
      checkFiles(closed);
      guard(() => {
        if (snapshotFile) requireCut(canonical(pinPath(answerPath)) === canonical(snapshotFile));
      });
      requireCut(!attached.worker!.db.open && lease);
      const continuous = lease.current(subject);
      if (continuous === undefined) throw new Error('MAINTENANCE_CLOSE_UNAVAILABLE');
      guard(() => { requireCut(continuous === true); });
    }
    function confirmedReceipt(hash: string) {
      const receipt = readClose(subject, hash);
      if (receipt === undefined) throw new Error('MAINTENANCE_CLOSE_UNAVAILABLE');
      if (!validToken(receipt) || (closedReceipt && receipt !== closedReceipt)) {
        stale = true;
        throw new Error('MAINTENANCE_CLOSE_INVALID');
      }
      closedReceipt = receipt;
      return receipt;
    }
    function read(id: string): MaintenanceObservation {
      if (id !== operationId) return { status: 'absent', code: 'MAINTENANCE_ABSENT' };
      if (withdrawn) return { status: 'unresolved', phase: 'closing', code: 'MAINTENANCE_GENERATION_WITHDRAWN' };
      if (observation.status === 'verified') {
        try {
          current(true);
          confirmedReceipt(observation.manifestHash);
        } catch { observation = { status: 'unresolved', phase: 'closing', code: 'MAINTENANCE_CLOSE_UNCONFIRMED' }; }
      }
      return { ...observation };
    }
    async function execute(hold: ServiceCloseHold, joinedIngress: Promise<boolean>) {
      const keepAlive = setInterval(() => {}, 60_000);
      let operations: ReturnType<typeof createRecoveryOperations> | undefined;
      const request = { operationId, targetId, mode: 'backup' } as const;
      const backupScope = { ...scope, resources: [...scope.resources, { kind: 'handoff' as const, root: handoffRoot }] };
      async function signedReadback() {
        const result = await operations!.read(request);
        requireCut(result.status === 'completed' && answerDigest);
        const set = await verifyRecoverySet(await containedPath(setRoot, setId), signer, scope.versionLocks, readDatabase);
        assertMaintenanceRecoverySet(set, { scope: backupScope, cutId, manifestHash: result.outcome.manifestHash,
          localAnswersSha256: answerDigest });
        return set.manifestHash;
      }
      async function verifyClosed() {
        requireCut(manifestHash);
        current(true);
        try { requireCut(await signedReadback() === manifestHash); }
        catch (error) { rejectedEvidence = true; throw error; }
        current(true);
        const fenceReceiptId = confirmedReceipt(manifestHash);
        observation = { status: 'verified', operationId, setId, cutId, manifestHash, fenceReceiptId };
      }
      try {
        // begin must exclude all new external effects before returning. Its worker join can run
        // concurrently with the actual local request, producer and socket finalizers.
        const acquired = begin(subject);
        lease = Object.freeze({
          current: acquired.current.bind(acquired), joinWorkerAndFence: acquired.joinWorkerAndFence.bind(acquired),
          acquireInner: acquired.acquireInner.bind(acquired), finish: acquired.finish.bind(acquired),
        });
        const joins = await Promise.allSettled([hold.joined, joinedIngress, joinWorker(), lease.joinWorkerAndFence()]);
        setPhase('fencing');
        requireCut(joins.every((entry) => entry.status === 'fulfilled') &&
          joins[1].status === 'fulfilled' && joins[1].value === true &&
          joins[2].status === 'fulfilled' && joins[2].value === 'closed');
        for (const { domain } of plan.writers) {
          attached.service!.admission.revoke(domain);
          attached.worker!.admission.revoke(domain);
          requireCut(!recoveryWriteAllowed(attached.service!.db, domain));
        }
        current();
        requireCut(withinDeadline() && readdirSync(handoffRoot).length === 0);
        const freeze: RecoveryFreezePort = { async acquire(domains) {
          current();
          requireCut(canonical([...domains].sort()) === domainNames);
          const inner = await lease!.acquireInner(domains);
          const release = inner.release.bind(inner);
          try {
            current();
            requireCut(inner.cutId === cutId);
            return { ...inner, async release() {
              try { current(); } finally { await release(); }
              current();
            } };
          } catch (error) { await release(); throw error; }
        } };
        operations = createRecoveryOperations({ root: journalRoot, authority: signer, targets: {
          [targetId]: { identity, backup: { scope: backupScope, options: { root: setRoot, authority: signer,
            databases: { service: attached.service!.db, hub: operational.db }, nativeHubBinding, readDatabase, freeze } } },
        } });
        requireCut((await operations.read(request)).status === 'absent');
        current();
        requireCut(withinDeadline());
        // Create-only in the pinned, exclusively held private directory. SQLite online
        // backup includes committed WAL state from the original local-answer connection.
        const fd = openSync(answerPath, 'wx', 0o600);
        closeSync(fd);
        snapshotFile = pinPath(answerPath);
        await answers!.db.backup(answerPath);
        current();
        const snapshot = new Database(answerPath, { fileMustExist: true });
        try {
          // Consolidate only the private destination; a read-only open of a WAL-mode copy
          // may leave -wal/-shm sidecars that T22 would otherwise inventory as handoffs.
          requireCut(snapshot.pragma('journal_mode=DELETE', { simple: true }) === 'delete');
          assertDatabaseIntegrity(snapshot);
        } finally { snapshot.close(); }
        requireCut(canonical(readdirSync(handoffRoot)) === canonical(['local-answers.sqlite']));
        answerDigest = (await fileHash(answerPath)).hash;
        current();
        requireCut(withinDeadline() && (await operations.reserve(request)).status === 'reserved');
        current();
        requireCut(withinDeadline());
        setPhase('capturing');
        try {
          await operations.run(request, () => { current(); requireCut(withinDeadline()); });
        } catch {
          // A lost response, a published set, and a signed terminal are distinct outcomes.
        }
        current();
        manifestHash = await signedReadback();
        current();
      } catch {
        observation = { status: 'unresolved', phase, code: 'MAINTENANCE_UNCONFIRMED' };
      } finally {
        // Even begin failure cannot close underneath a pending local producer or socket.
        const [, ingress] = await Promise.allSettled([hold.joined, joinedIngress]);
        const deferReadback = observation.status === 'unresolved' && observation.code === 'MAINTENANCE_UNCONFIRMED';
        setPhase('closing');
        try {
          if (manifestHash) current();
        } catch { manifestHash = undefined; }
        const result = await hold.finalize();
        const closed = result.status === 'closed';
        try {
          try { await lease?.finish(subject, closed, manifestHash); }
          catch { /* Only independent close readback can resolve a lost finish response. */ }
          requireCut(closed && manifestHash && !stale && !rejectedEvidence);
          try {
            // A recovered pre-close probe retains the signed hash. A matching observer
            // must still verify the terminal, all three artifacts and the close receipt.
            if (deferReadback) observation = { status: 'unresolved', phase, code: 'MAINTENANCE_CLOSE_UNCONFIRMED' };
            else await verifyClosed();
          } finally { if (!stale && !rejectedEvidence) recheck = verifyClosed; }
        } catch { observation = { status: 'unresolved', phase, code: 'MAINTENANCE_UNCONFIRMED' }; }
        if (closed && ingress.status === 'fulfilled' && ingress.value) { clearInterval(keepAlive); onClose(); }
      }
    }
    return Object.freeze({ read, async capture({ operationId: id, timeoutMs = 5000 }) {
      requireCut(Number.isSafeInteger(timeoutMs) && timeoutMs >= 0 && timeoutMs <= 2_147_483_647);
      if (id !== operationId) return { status: 'blocked' as const, code: 'MAINTENANCE_OPERATION_MISMATCH' };
      if (withdrawn) return read(id);
      const first = !reserved;
      if (first) {
        try { preflight(); }
        catch { return withdrawn ? read(id) : { status: 'blocked' as const, code: 'MAINTENANCE_BINDING_UNAVAILABLE' }; }
        reserved = true;
        const hold = reserve();
        if (!hold) {
          observation = { status: 'blocked', code: 'MAINTENANCE_OWNER_STOPPING' };
          return read(id);
        }
        deadline = performance.now() + timeoutMs;
        setPhase('joining');
        const ingress = stopIngress();
        attempt = execute(hold, ingress);
      }
      // A subsequent same-owner observation can re-read the actual signed records and
      // copied files even after both original local SQLite handles have closed.
      if (!first && recheck && !stale && !rejectedEvidence && !rereading) {
        setPhase('closing');
        rereading = recheck().catch(() => {
          observation = { status: 'unresolved', phase: 'closing', code: 'MAINTENANCE_READBACK_UNCONFIRMED' };
        }).finally(() => { rereading = undefined; });
      }
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([rereading ?? attempt, new Promise<void>((done) => {
          timer = setTimeout(done, timeoutMs);
        })]);
      } finally { clearTimeout(timer); }
      return read(id);
    } });
  }
  function assertStartupAllowed(role: 'worker' | 'service') {
    assertClearance(role);
    requireCut(!attached[role]);
    started = true;
  }
  return { roleRuntime, bindAnswers, assertPrivateTargets, assertStartupAllowed, install, signal: shutdown.signal,
    assertServiceCurrent(database: SqliteDatabase) {
      assertClearance('service');
      requireCut(attached.service?.db === database);
      attached.service.assertLive();
    },
    openMain(role: 'service' | 'worker', path: string) {
      try { return opener.main(role, path, () => assertClearance(role)); }
      catch (error) { quiesce(); throw error; }
    },
    openLocalAnswers(path: string, own?: (database: SqliteDatabase) => void) {
      try { return opener.answers(path, own, () => assertClearance('service')); }
      catch (error) { quiesce(); throw error; }
    },
  };
}

const maintenanceOwners = new WeakMap<RuntimeProvisioning, ReturnType<typeof createMaintenanceOwner>>();
type FactoryRuntime = ReturnType<typeof createServiceRuntime>;
const boundMaintenance = new WeakMap<FactoryRuntime, {
  owner: ReturnType<typeof createMaintenanceOwner>; provisioning: RuntimeProvisioning; reserve: () => ServiceCloseHold | undefined;
}>();

/** Lookup requires both the original factory owner and the successfully started listener. */
export async function installRuntimeMaintenance(runtime: FactoryRuntime,
  ingress: Readonly<{ stopIngress(): Promise<boolean>; onClose(): void }>) {
  const bound = boundMaintenance.get(runtime);
  if (!bound) return undefined;
  const { ownsMaintenanceIngress } = await import('./service.js');
  if (!ownsMaintenanceIngress(runtime, ingress) || runtime.read().status !== 'running') return undefined;
  boundMaintenance.delete(runtime);
  return bound.owner.install(bound.reserve, ingress.stopIngress, ingress.onClose,
    async () => (await runtime.drain({ timeoutMs: 2_147_483_647 })).status === 'closed',
    async () => {
      const { drainGenerationWorker } = await import('./worker.js');
      const worker = await drainGenerationWorker(bound.provisioning);
      if (!worker) return 'absent';
      return worker.status === 'closed' ? 'closed' : 'unresolved';
    });
}

export function createRuntimeProvisioning(input: RuntimeProvisioningInput): RuntimeProvisioning {
  return provisionRuntime(input);
}

export function createSelectedRuntimeProvisioning(input: RuntimeProvisioningInput, paths: SelectedRuntimePaths): RuntimeProvisioning {
  const registration = bindRegistration(() => input.registration).value;
  if (registration.profile !== 'test' || input.maintenance) {
    throw new Error('INSTALLED_ROLE_CONTROLLER_REQUIRED');
  }
  return provisionSelectedRuntime(input, registration, paths);
}

export function createControllerSelectedServiceProvisioning(input: RuntimeProvisioningInput, host: SupervisedServiceRegistration,
  challenge: string, signedSelection: unknown, assertRunning?: () => void): RuntimeProvisioning {
  const { paths, releaseRoot, signed, assertCurrent: assertSelection } = admitSupervisedServiceSelection(host, challenge, signedSelection);
  function assertCurrent() {
    assertRunning?.();
    assertSelection();
  }
  const registration = bindRegistration(() => input.registration).value;
  if (realpathSync.native(dirname(fileURLToPath(import.meta.url))) !== join(releaseRoot, 'runtime') ||
      registration.profile === 'test' || registration.serviceUid !== host.uid ||
      registration.captureHost !== host.captureHost || input.maintenance) {
    throw new Error('INSTALLED_ROLE_CONTROLLER_REQUIRED');
  }
  const arch = process.arch;
  const selection = signed.selection;
  const native = input.nativeExecutor && (arch === 'x64' || arch === 'arm64') ? bindNativeExecutor({
    registration: () => input.nativeExecutor, identity: paths.identity, publicKey: host.publicKey, assertCurrent,
    selection: {
      os: 'darwin', arch, hostId: selection.hostId, installationId: paths.installationId,
      identitySha256: selection.identitySha256, generationId: paths.generationId, selectionSha256: paths.selectionSha256,
      packageSha256: paths.packageSha256, serviceUid: selection.uid,
    },
  }) : undefined;
  const ledgerRoot = join(paths.dataRoot, 'native-executor-ledger');
  const publisher = input.service.prDeliveryWorker;
  const nativePublisher = native && input.worker?.nativeWorkKey && publisher?.callerId === NATIVE_WORK_WORKER &&
    publisher.accountId === registration.identity.accountId && registration.identity.domains.includes(publisher.domain)
    ? { ...publisher, nativeLedgerRoot: ledgerRoot } : undefined;
  const service = nativePublisher ? { ...input.service, prDeliveryWorker: nativePublisher } : input.service;
  return provisionSelectedRuntime({ ...input, service }, registration, paths, assertCurrent, native && {
    inspect: native.inspect, consultation: native.bindConsultation(() => input.worker?.backend),
    claim: native.bindWorkClaims(ledgerRoot, nativePublisher),
    work(work, runtime) {
      const paid = work.snapshot.paid;
      return native.runWork({
        ...work, snapshot: {
          ...work.snapshot, ledger_dir: ledgerRoot,
          paid: paid && { ...paid, bridge: createBudgetApi(runtime.db, runtime.principal, { now: runtime.now }) },
        },
      }, runtime);
    },
  });
}

function provisionSelectedRuntime(input: RuntimeProvisioningInput, registration: RuntimeRegistration,
  paths: SelectedRuntimePaths, assertServiceSelected?: () => void, nativeExecutor?: NativeServicePorts): RuntimeProvisioning {
  const service = { ...input.service };
  const { operationalRecoveryHub } = input;
  if (!sameIdentity(registration.identity, paths.identity) || registration.dataRoot !== paths.dataRoot ||
      service.databasePath !== paths.databasePath || service.credentialDirectory !== paths.credentialDirectory ||
      (operationalRecoveryHub && operationalRecoveryHub.physicalPath !== paths.operationalHubPath)) {
    throw new Error('INSTALLED_ROLE_PROVISIONING_MISMATCH');
  }
  return provisionRuntime({ ...input, registration, service, operationalRecoveryHub }, paths.localAnswersPath, assertServiceSelected, nativeExecutor);
}

function nativeExecutorDoctor(input: RuntimeProvisioningInput, identity: HostIdentity) {
  if (!input.nativeExecutor || !input.nativeExecutorDoctor) return;
  const binding = bindRegistration(() => input.nativeExecutorDoctor);
  return {
    identity,
    async inspect(signal: AbortSignal) {
      binding.validate();
      const { enrollment, owner, handoffPublicKey } = binding.value!;
      const service = enrollment.serviceRole;
      if (!sameIdentity(enrollment.identity, identity) || service?.controllerOwned !== true) {
        throw new Error('HOST_IDENTITY_MISMATCH');
      }
      return withConfirmedGeneration(enrollment, owner, async (current, _deployment, guard) => {
        const generation = current.order.generation;
        const native = bindNativeExecutor({
          registration: () => input.nativeExecutor, identity, publicKey: handoffPublicKey,
          assertCurrent() { binding.validate(); guard(); },
          selection: {
            os: enrollment.target.os, arch: enrollment.target.arch,
            hostId: enrollment.hostId, installationId: enrollment.installationId,
            identitySha256: serviceIdentityDigest(identity), generationId: generation.id, selectionSha256: current.sha256,
            packageSha256: generation.packageSha256, serviceUid: service.uid,
          },
        });
        const reports = await Promise.all(identity.domains.map(async dataDomain => ({
          dataDomain, items: await native.inspect({ accountId: identity.accountId, dataDomain }, signal),
        })));
        const operations = reports.flatMap(({ dataDomain, items }) => items.flatMap(item =>
          (item.operations ?? []).map(operation => ({ ...operation, backend: item.backend, dataDomain }))));
        return { capability: operations.some(item => item.status === 'verified') ? 'ready' as const : 'blocked' as const, operations };
      }, signal);
    },
  };
}

function nativeWorkHub(hub: Readonly<{ origin: string; commit: string }>, keys: HubKeys): NativeWorkClaimOptions['hub'] {
  const client = createHubClient(hub.origin, keys);
  return {
    async claim(id, signal) {
      await assertHubIdentity(hub.origin, hub.commit, signal);
      return client.claim(id, signal);
    },
    heartbeat: (id, run, signal) => client.heartbeat(id, run, signal),
    result: (run, token, body, signal) => client.result(run, token, body, signal),
  };
}

function provisionRuntime(input: RuntimeProvisioningInput, selectedAnswersPath?: string, assertServiceSelected?: () => void,
  nativeExecutor?: NativeServicePorts): RuntimeProvisioning {
  const { registration, hostCapabilities = {}, operationalRecoveryHub, service, worker } = input;
  const controlledService = assertServiceSelected !== undefined;
  if (!registration) throw new Error('HOST_REGISTRATION_REQUIRED');
  validateIdentity(registration.identity);
  const browserAuthority = validateBrowserAuthority(registration, registration.profile === 'test');
  validateListener(registration.listener, registration.profile, browserAuthority.origin);
  if (registration.captureHost !== hostname() || registration.serviceUid !== process.geteuid?.() ||
      !Number.isSafeInteger(registration.serviceUid) || registration.serviceUid < 0 ||
      !validToken(registration.profile, 80) || typeof registration.dataRoot !== 'string' ||
      !isAbsolute(registration.dataRoot) || !Number.isSafeInteger(registration.minimumFreeBytes) ||
      registration.minimumFreeBytes < 0) {
    throw new Error('HOST_REGISTRATION_INVALID');
  }
  if (!service || !isAbsolute(service.databasePath ?? '') ||
      !isAbsolute(service.credentialDirectory ?? '') ||
      (!controlledService && service.recoveryRuntime !== undefined && typeof service.recoveryRuntime?.attach !== 'function') ||
      typeof service.bindRecoveryOperations !== 'function') {
    throw new Error('SERVICE_RECOVERY_CAPABILITIES_REQUIRED');
  }
  const network = service.networkRepair;
  if (network && (network.accountId !== registration.identity.accountId ||
      !registration.identity.domains.includes(network.domain) || network.localDeviceId !== registration.identity.deviceId)) {
    throw new Error('NETWORK_REGISTRATION_MISMATCH');
  }
  validateOperationalHub(registration, worker);
  const domains = [...registration.identity.domains];
  Object.freeze(domains);
  const identity = Object.freeze({ ...registration.identity, domains });
  const hasVaultInit = Object.hasOwn(hostCapabilities, 'vaultInitOperations');
  if (hasVaultInit) {
    for (const key of ['vaultInitOperations', 'vaults', 'lifecycleReadbacks'] as const) ownCapability(hostCapabilities, key);
  }
  validateNestedIdentities(hostCapabilities, identity);
  const legacyAnswersPath = service.databasePath + '.hub';
  let localAnswersPath = selectedAnswersPath ?? legacyAnswersPath;
  if (input.maintenance) {
    const opener = openingOwners.get(input.maintenance.storage);
    requireCut(opener && operationalRecoveryHub && !provisionedStorage.has(input.maintenance.storage));
    localAnswersPath = opener.enrollment.files.localAnswers.path;
    requireCut(localAnswersPath === legacyAnswersPath || localAnswersPath === join(dirname(service.databasePath!), 'answers.sqlite'));
    opener.lookup('operationalHub', operationalRecoveryHub.database);
  }
  const { bindTargets: bindRecoveryTargets, assertCliRecoveryCurrent } =
    createRecoveryTargetBinding(identity, service.databasePath!, localAnswersPath, operationalRecoveryHub);
  const registeredRecovery = hostCapabilities.recovery && bindRecoveryTargets(hostCapabilities.recovery, undefined, true);
  const registrationData = Object.freeze({
    ...registration,
    identity,
    listener: Object.freeze({ ...registration.listener }),
    ...(registration.operationalHub ? { operationalHub: Object.freeze({ ...registration.operationalHub }) } : {}),
  });
  const readiness = { ...hostCapabilities.readiness };
  if (registration.profile !== 'test') {
    delete readiness.executor;
    const executor = !controlledService && nativeExecutorDoctor(input, identity);
    if (executor) readiness.executor = executor;
  }
  const host: RegisteredHost = {
    ...hostCapabilities,
    readiness: Object.freeze(readiness),
    get installPreviews() { return hostCapabilities.installPreviews; },
    get installOperations() { return ownCapability(hostCapabilities, 'installOperations'); },
    get uninstallOperations() { return ownCapability(hostCapabilities, 'uninstallOperations'); },
    get roleLifecycleOperations() { return ownCapability(hostCapabilities, 'roleLifecycleOperations'); },
    get upgradeCutReadbacks() { return ownCapability(hostCapabilities, 'upgradeCutReadbacks'); },
    get upgradeReleaseOperations() { return ownCapability(hostCapabilities, 'upgradeReleaseOperations'); },
    ...(registeredRecovery ? { recovery: registeredRecovery } : {}),
    identity,
    captureHost: registrationData.captureHost,
    serviceUid: registrationData.serviceUid,
    profile: registrationData.profile,
    dataRoot: registrationData.dataRoot,
    minimumFreeBytes: registrationData.minimumFreeBytes,
    origin: registrationData.origin,
    rpId: registrationData.rpId,
    runtime: Object.freeze({
      createRecoveryOperations(configuration: RecoveryConfiguration) { return createRecoveryOperations(bindRecoveryTargets(configuration)); },
      createRecoveryBackupReader,
      createLifecycleJournalReader,
      previewFirstInstall,
      observeInstallSession,
      prepareFirstInstallGeneration,
      runFirstInstallRelease,
      selectVaultInit,
      createNetworkInspector,
      createNodeNetworkProbePorts,
      createObsidianDoctor,
      createVaultKitInstaller,
    }),
  };
  if (hasVaultInit) Object.defineProperties(host, {
    vaultInitOperations: { enumerable: true, get: () => ownCapability(hostCapabilities, 'vaultInitOperations') },
    vaults: { enumerable: true, get: () => ownCapability(hostCapabilities, 'vaults') },
    lifecycleReadbacks: { enumerable: true, get: () => ownCapability(hostCapabilities, 'lifecycleReadbacks') },
  });
  Object.freeze(host);
  const {
    databasePath, credentialDirectory, bindRecoveryOperations, networkRepair,
    feishuCredentials, feishuTestOutbound, httpSources, settingsHandlers, prDeliveryWorker,
    productViewHub, notificationMaintenance, workStopSupervisor, httpSourceWorker,
    githubApi, sourceCredentialStore, sourceWorkDispatch,
  } = service;
  const recoveryRuntime = !controlledService && service.recoveryRuntime
    ? service.recoveryRuntime
    : createLocalRecoveryRuntime(domains.map(domain => ({ domain, writerId: identity.deviceId })));
  let maintenance: ReturnType<typeof createMaintenanceOwner> | undefined;
  if (input.maintenance) {
    requireCut(worker && operationalRecoveryHub);
    maintenance = createMaintenanceOwner(input.maintenance, registrationData, databasePath!, operationalRecoveryHub,
      recoveryRuntime.attach.bind(recoveryRuntime));
    if (registeredRecovery) maintenance.assertPrivateTargets(registeredRecovery);
  }
  const storageOptions = Object.freeze({ databasePath, credentialDirectory,
    signal: maintenance?.signal,
    openMain: maintenance && ((path: string) => maintenance.openMain('worker', path)),
    recoveryRuntime: maintenance?.roleRuntime('worker') ?? recoveryRuntime,
    assertStartupAllowed: maintenance && (() => maintenance.assertStartupAllowed('worker')) });
  const upgrades = bindUpgradePreview(input, registrationData, databasePath!, credentialDirectory!);
  const operationalHub = registrationData.operationalHub;
  let weeklyMaintenance: CreateAppOptions['weeklyMaintenance'];
  if (operationalHub && worker?.weeklyMaintenanceKey) {
    const { claim, heartbeat, result } = createHubClient(operationalHub.origin, { ...worker.keys, worker: worker.weeklyMaintenanceKey });
    weeklyMaintenance = {
      hub: { async claim(id, signal) {
        await assertHubIdentity(operationalHub.origin, operationalHub.commit, signal);
        return claim(id, signal);
      }, heartbeat, result },
      scope: identity, upgrades, assertCurrent: assertServiceSelected,
    };
  }
  const serviceOptions: CreateAppOptions = {
    ...storageOptions, browserAuthority, localAnswersPath, executorProbes: nativeExecutor?.inspect,
    localOwnerAccountId: identity.accountId,
    nativeWork: nativeExecutor?.work,
    openMain: maintenance && ((path) => maintenance.openMain('service', path)),
    openLocalAnswers: maintenance?.openLocalAnswers,
    recoveryRuntime: maintenance?.roleRuntime('service') ?? recoveryRuntime,
    assertStartupAllowed: maintenance && (() => maintenance.assertStartupAllowed('service')),
    networkRepair: networkRepair && Object.freeze({ ...networkRepair }), feishuCredentials, feishuTestOutbound,
    httpSources, httpSourceWorker, settingsHandlers, prDeliveryWorker, productViewHub, notificationMaintenance, weeklyMaintenance, workStopSupervisor,
    githubApi, sourceCredentialStore,
    sourceWorkDispatch: sourceWorkDispatch && { ...sourceWorkDispatch, continuationScope: identity, assertCurrent: assertServiceSelected },
    vaultReconciliation: Object.freeze({ accountId: identity.accountId, domains: identity.domains,
      captureHost: registrationData.captureHost }),
    ...(controlledService && worker && registrationData.operationalHub ? {
      consultationWorker: {
        mode: 'manual',
        hub: createHubClient(registrationData.operationalHub.origin, Object.freeze({ ...worker.keys })),
        backend: nativeExecutor?.consultation,
      },
    } : {}),
    ...(controlledService && worker?.nativeWorkKey && registrationData.operationalHub && nativeExecutor?.claim ? {
      nativeWorkClaim: {
        hub: nativeWorkHub(registrationData.operationalHub, { ...worker.keys, worker: worker.nativeWorkKey }),
        scope: { accountId: identity.accountId, domains: identity.domains },
        assertCurrent: assertServiceSelected,
        ...nativeExecutor.claim,
      },
    } : {}),
    bindRecoveryOperations(resources) {
      maintenance?.bindAnswers(resources);
      const operations = bindRecoveryOperations(resources);
      if (!operations || !validToken(operations.authority?.keyId) || typeof operations.authority.sign !== 'function' ||
          typeof operations.authority.verify !== 'function') throw new Error('OPERATIONAL_RECOVERY_BINDING_REQUIRED');
      maintenance?.assertPrivateTargets(operations);
      return bindRecoveryTargets(operations, resources);
    },
  };
  const result = Object.freeze({ registration: registrationData, host });
  if (maintenance && input.maintenance) {
    requireCut(!provisionedStorage.has(input.maintenance.storage));
    provisionedStorage.add(input.maintenance.storage);
    maintenanceOwners.set(result, maintenance);
  }
  provisioned.set(result, Object.freeze({
    storageOptions,
    serviceOptions: Object.freeze(serviceOptions),
    assertCliRecoveryCurrent,
    upgradePreview: upgrades?.preview,
    ...(worker && !controlledService ? {
      worker: Object.freeze({ ...worker, keys: Object.freeze({ ...worker.keys }),
        backend: registration.profile === 'test' ? worker.backend : undefined }),
    } : {}),
  }));
  return result;
}

export function createRuntimeCli(provisioning: RuntimeProvisioning) {
  const { assertCliRecoveryCurrent, upgradePreview } = requireRuntimeProvisioning(provisioning);
  const { host } = provisioning;
  const publicVaultInit = hasVaultInitReadback(host);
  if (!publicVaultInit) validateNestedIdentities(host, provisioning.registration.identity);
  if (!host.backupReadback && Object.getOwnPropertyNames(host.lifecycleReadbacks ?? {}).length === 0 &&
    Object.getOwnPropertyNames(host.upgradeCutReadbacks ?? {}).length === 0 &&
    Object.getOwnPropertyNames(host.upgradeReleaseOperations ?? {}).length === 0 &&
    Object.getOwnPropertyNames(host.installOperations ?? {}).length === 0 &&
    Object.getOwnPropertyNames(host.roleLifecycleOperations ?? {}).length === 0 &&
    Object.getOwnPropertyNames(host.uninstallOperations ?? {}).length === 0 && !publicVaultInit) assertCliRecoveryCurrent();
  return createPatrickCli(host, (): CliResult | undefined => {
    try {
      if (publicVaultInit) validateNestedIdentities(host, provisioning.registration.identity);
      assertCliRecoveryCurrent();
    }
    catch {
      return {
        status: 'blocked', code: 'RECOVERY_SERVICE_HANDLE_MISMATCH', exitCode: 5,
        nextStep: 'Provision a fresh controller binding for the current service database.',
      };
    }
  }, firstInstall, upgradePreview);
}

type FirstInstallCliRegistration = Readonly<Pick<RegisteredHost,
  'identity' | 'captureHost' | 'serviceUid' | 'profile' | 'dataRoot' | 'minimumFreeBytes' |
  'origin' | 'rpId' | 'dependencies' | 'installPreviews' | 'installOperations' | 'uninstallOperations' | 'roleLifecycleOperations' |
  'lifecycleReadbacks' | 'upgradeCutReadbacks' | 'upgradeReleaseOperations'>> & Pick<RuntimeProvisioningInput, 'upgradePreview'>;

export function createFirstInstallCli(registration: FirstInstallCliRegistration) {
  const { identity, captureHost, serviceUid, profile, dataRoot, minimumFreeBytes, origin, rpId, dependencies } = registration;
  const host: RegisteredHost = Object.freeze({
    identity, captureHost, serviceUid, profile, dataRoot, minimumFreeBytes, origin, rpId, dependencies,
    get installPreviews() { return ownCapability(registration, 'installPreviews'); },
    get installOperations() { return ownCapability(registration, 'installOperations'); },
    get uninstallOperations() { return ownCapability(registration, 'uninstallOperations'); },
    get roleLifecycleOperations() { return ownCapability(registration, 'roleLifecycleOperations'); },
    get lifecycleReadbacks() { return ownCapability(registration, 'lifecycleReadbacks'); },
    get upgradeCutReadbacks() { return ownCapability(registration, 'upgradeCutReadbacks'); },
    get upgradeReleaseOperations() { return ownCapability(registration, 'upgradeReleaseOperations'); },
    runtime: firstInstall,
  });
  const upgrades = bindUpgradePreview(registration, host, join(dataRoot, 'service.sqlite'), join(dataRoot, 'credentials'));
  return createPatrickCli(host, undefined, firstInstall, upgrades?.preview);
}

export function createProvisionedServiceRuntime(provisioning: RuntimeProvisioning) {
  const { serviceOptions } = requireRuntimeProvisioning(provisioning);
  const { identity } = provisioning.registration;
  const owner = maintenanceOwners.get(provisioning);
  let database!: SqliteDatabase;
  let file!: DatabaseFile;
  let stale = false;
  let reserve!: () => ServiceCloseHold | undefined;
  function assertCurrent(live: SqliteDatabase, accountId: string) {
    if (stale || live !== database || accountId !== identity.accountId || !identity.domains.includes(OWNER_DOMAIN)) {
      throw new Error('OWNER_BOOTSTRAP_UNAVAILABLE');
    }
    try {
      owner?.assertServiceCurrent(database);
      if (!sameFile(liveDatabaseFile(database), file) || !sameFile(fileIdentity(serviceOptions.databasePath!), file)) {
        throw new Error('RECOVERY_SERVICE_HANDLE_MISMATCH');
      }
    } catch (error) {
      stale = true;
      throw error;
    }
  }
  const runtime = createServiceRuntime({
    ...serviceOptions,
    ownerBootstrapCurrent(live, accountId) {
      try { assertCurrent(live, accountId); return true; }
      catch { return false; }
    },
    bindRecoveryOperations(resources) {
      const recovery = serviceOptions.bindRecoveryOperations!(resources);
      database = resources.database;
      file = liveDatabaseFile(database);
      return recovery;
    },
    ...(owner ? { registerCloseHold(port: () => ServiceCloseHold | undefined) { reserve = port; } } : {}),
  });
  if (owner) boundMaintenance.set(runtime, { owner, reserve, provisioning });
  return Object.assign(runtime, {
    issueOwnerBootstrap() {
      if (runtime.read().status !== 'running') throw new Error('OWNER_BOOTSTRAP_UNAVAILABLE');
      assertCurrent(database, identity.accountId);
      return issueFirstOwnerBootstrapTicket(database, identity.accountId);
    },
  });
}

export async function cleanRuntimeStartup(error: unknown) {
  if (error instanceof ServiceStartupError) return {
    code: diagnosticCode(error.cause, 'SERVICE_START_FAILED'),
    cleanup: await error.cleanup.drain(),
    readCleanup: error.cleanup.read,
    drainCleanup: error.cleanup.drain,
  };
  return { code: diagnosticCode(error, 'SERVICE_START_FAILED') };
}

function diagnosticCode(error: unknown, fallback: string): string {
  // Keep diagnostics bounded and avoid reflecting arbitrary operational error messages.
  const known = ['TRUSTED_PROVISIONING_REQUIRED', 'OPERATIONAL_RECOVERY_BINDING_REQUIRED',
    'RECOVERY_SERVICE_HANDLE_MISMATCH', 'OPERATIONAL_RECOVERY_HUB_REQUIRED',
    'OPERATIONAL_RECOVERY_STORAGE_MISMATCH', 'HOST_IDENTITY_MISMATCH'];
  return error instanceof Error && known.includes(error.message) ? error.message : fallback;
}

export function isRuntimeMain(url: string): boolean {
  if (!process.argv[1]) return false;
  try { return url === pathToFileURL(realpathSync(process.argv[1])).href; }
  catch { return false; }
}

export function openRuntimeDatabase(path: string): SqliteDatabase {
  if (!isAbsolute(path)) throw new Error('DATABASE_PATH_INVALID');
  return openDatabase(path);
}

export async function replayUpgradeAnswerContract(path: string) {
  if (!isAbsolute(path)) throw new Error('DATABASE_PATH_INVALID');
  closeSync(openSync(path, 'wx', 0o600));
  const database = openRuntimeDatabase(path);
  try {
    const now = new Date('2026-01-01T00:00:00Z');
    const timestamp = now.toISOString();
    const domain = 'personal';
    const intentId = 'upgrade-answer-contract';
    const questionId = 'upgrade-answer-question';
    const cardId = 17;
    const eventId = `hub:${questionId}:${cardId}`;
    const optionsHash = 'b'.repeat(64);
    const basisHash = 'c'.repeat(64);
    const writer = { domain, writerEpoch: 'fixture-epoch', activationId: 'fixture-activation', witnessRevision: 'fixture-witness' };
    const recovery = createRecoveryRuntimeGate(database);
    database.prepare(`INSERT INTO recovery_domain_gates
      (data_domain, writer_epoch, status, activation_id, witness_revision, reason, updated_at)
      VALUES (?, ?, 'open', ?, ?, 'fixture', ?)`).run(domain, writer.writerEpoch, writer.activationId, writer.witnessRevision, timestamp);
    database.prepare(`INSERT INTO mandate_types VALUES
      ('fixture-type', 'fixture-account', ?, '[]', '[]', '[]', '["personal"]', 'low', 'L0', 0, 1, '1.0', ?)`)
      .run(domain, timestamp);
    database.prepare(`INSERT INTO mandates VALUES
      ('fixture-mandate', 'fixture-type', 'fixture-account', ?, 'active', '[]', '[]', '[]', '["personal"]',
      'low', 'L0', 0, '2027-01-01T00:00:00.000Z', 0, ?, 1, '1.0', ?, ?)`)
      .run(domain, basisHash, timestamp, timestamp);
    database.prepare(`INSERT INTO work_generations VALUES
      ('fixture-work', 1, 'fixture-account', ?, 'fixture-root', 'fixture-mandate', 'judgment', 'judge',
      1, 0, NULL, 'running', 0, 0, 0, NULL, 0, '1.0', ?, ?)`).run(domain, timestamp, timestamp);
    database.prepare(`INSERT INTO judgment_bases VALUES
      ('fixture-work', 1, 'fixture-account', ?, ?, '[]', NULL, NULL, 0, ?)`).run(domain, basisHash, timestamp);
    database.prepare(`INSERT INTO question_bindings VALUES
      (?, 1, 'fixture-work', 1, 'fixture-account', ?, 1, ?, ?, ?, '[]', '[]', 0, 'open',
      NULL, NULL, NULL, 0, '1.0', 0, ?, ?)`).run(questionId, domain, optionsHash, cardId, basisHash, timestamp, timestamp);
    database.prepare("INSERT INTO question_locks VALUES (?, 'sending', ?, ?)").run(questionId, intentId, timestamp);
    database.prepare(`INSERT INTO answer_intents (
      intent_id, account_id, caller_id, data_domain, client_request_id, command_fingerprint, question_id,
      question_version, work_id, generation, proposal_revision, options_hash, entry, answer_kind, option_id,
      option_index, disposition, next_action, missing_json, send_status, hub_card_id, hub_answer_event_id, schema_version,
      created_at, updated_at
    ) VALUES (?, 'fixture-account', 'fixture-owner', ?, ?, ?, ?, 1, 'fixture-work', 1, 1, ?, 'web', 'option',
      'approve', 0, 'proceed', 'judge', '[]', 'accepted', ?, ?, '1.0', ?, ?)`)
      .run(intentId, domain, intentId, 'a'.repeat(64), questionId, optionsHash, cardId, eventId, timestamp, timestamp);
    const localAnswers = createLocalHubPort(path + '.hub');
    try {
      await localAnswers.accept(questionId, cardId, { choice: 0 });
      const count = (sql: string) => (database.prepare(sql).get() as { count: number }).count;
      async function replay(admitted: boolean) {
        let reads = 0;
        const gate = createAnswerGate(database, {
          domain, now: () => now,
          hub: {
            async read(requested) {
              if (requested !== questionId) throw new Error('UPGRADE_ANSWER_REPLAY_INVALID');
              reads++;
              return localAnswers.read(requested);
            },
            async accept() { throw new Error('UPGRADE_ANSWER_REPLAY_DISPATCH'); },
          },
          encode() { throw new Error('UPGRADE_ANSWER_REPLAY_ENCODE'); },
        });
        const receipt = await gate.recoverAnswer(intentId);
        const retry = await gate.recoverAnswer(intentId);
        const receipts = count('SELECT count(*) AS count FROM answer_receipts');
        const resumes = count('SELECT count(*) AS count FROM resume_intents');
        const verifiedEvents = count("SELECT count(*) AS count FROM domain_events WHERE json_extract(payload, '$.type') = 'answer.verified'");
        const expectedCount = admitted ? 1 : 0;
        if (receipt.validity !== (admitted ? 'verified' : 'audit_only') || receipt.intent_id !== intentId ||
            receipt.question_id !== questionId || receipt.hub_answer_event_id !== (admitted ? eventId : null) ||
            receipt.receipt_id !== retry.receipt_id || reads !== 1 || receipts !== 1 ||
            resumes !== expectedCount || verifiedEvents !== expectedCount) throw new Error('UPGRADE_ANSWER_REPLAY_INVALID');
        return { validity: receipt.validity, receipts, resumes, verifiedEvents };
      }
      database.exec('BEGIN IMMEDIATE');
      try {
        recovery.admit(writer);
        await replay(true);
      } finally {
        recovery.revoke(domain);
        database.exec('ROLLBACK');
      }
      return await replay(false);
    } finally { localAnswers.close(); }
  } finally { database.close(); }
}

export function runtimeRecoveryWriteAllowed(database: SqliteDatabase, domain: string): boolean {
  return recoveryWriteAllowed(database, domain);
}

export function unavailableRuntimeDiagnostic(
  nextStep = 'Invoke this entry from the independently enrolled in-process host controller.',
) {
  return Object.freeze({
    status: 'unavailable',
    code: 'TRUSTED_PROVISIONING_REQUIRED',
    nextStep,
    exitCode: 3,
  });
}
