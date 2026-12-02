import { spawnSync } from 'node:child_process';
import {
  closeSync, constants, fsyncSync, fstatSync, lstatSync, openSync, readSync, realpathSync, writeFileSync, type Stats,
} from 'node:fs';
import { isAbsolute, join, parse, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { bindRegistration } from '../lib/doctor.mjs';
import { matchesInstalledDevice, type InstalledVolume } from '../lib/installed-volume.mjs';
import type { RetirePriorBootServiceSession } from '../runtime/lifecycle-generation.js';
import { bindLifecycleHistoryRoot, type LifecycleEvidenceSubject, type LifecycleRegistration } from '../runtime/lifecycle-journal.js';
import { canonical, digest } from '../../packages/host/src/recovery/files.js';

export const launchdStopOrder = Object.freeze([
  'com.patrick.caddy', 'com.patrick.autoloop-worker', 'com.patrick.service', 'com.patrick.autoloop-hub',
  'com.patrick.service-supervisor', 'com.patrick.autoloop-hub-supervisor',
] as const);
const labels = new Set<string>(launchdStopOrder);
const supervisors = new Set(['com.patrick.service-supervisor', 'com.patrick.autoloop-hub-supervisor']);
const writerContention = new Set([
  'INSTALLED_SERVICE_WRITER_BUSY', 'INSTALLED_HUB_WRITER_BUSY', 'INSTALLED_ROOT_OWNER_BUSY', 'INSTALLED_SERVICE_DRAIN_REQUIRED',
]);
const systemLaunchDaemons = '/Library/LaunchDaemons';
const maxPlistBytes = 64 * 1024;
const writerStopTimeoutMs = 60_000;

type FileIdentity = { device: number; inode: number };
export type LaunchDirectory = FileIdentity & { path: string };
type LaunchJob = FileIdentity & { label: string; sha256: string };
export type LaunchdTarget = { launchDaemons: LaunchDirectory; jobs: readonly LaunchJob[] };

export function isLaunchdSupervisor(label: string) {
  return supervisors.has(label);
}

function requireLaunchd(condition: unknown): asserts condition {
  if (!condition) throw new Error('LAUNCHD_ADMISSION_FAILED');
}

export function validLaunchJobs(jobs: readonly LaunchJob[]) {
  return jobs.length > 0 && jobs.length <= labels.size && new Set(jobs.map(job => job.label)).size === jobs.length &&
    jobs.every(job => labels.has(job.label) && Number.isSafeInteger(job.device) && job.device >= 0 &&
      Number.isSafeInteger(job.inode) && job.inode > 0 && typeof job.sha256 === 'string' && /^[a-f0-9]{64}$/.test(job.sha256));
}

function owned(info: Stats, binding: FileIdentity, volume?: InstalledVolume) {
  const device = volume ? matchesInstalledDevice(BigInt(info.dev), String(binding.device), volume) : info.dev === binding.device;
  return device && info.ino === binding.inode &&
    (info.uid === process.geteuid?.() || info.uid === 0) && (info.mode & 0o022) === 0;
}

function checkedDirectory(directory: LaunchDirectory, volume?: InstalledVolume) {
  const { path } = directory;
  requireLaunchd(isAbsolute(path) && resolve(path) === path && parse(path).root !== path && realpathSync.native(path) === path);
  const info = lstatSync(path);
  requireLaunchd(info.isDirectory() && owned(info, directory, volume));
}

export function openLaunchDirectory(directory: LaunchDirectory, volume?: InstalledVolume) {
  checkedDirectory(directory, volume);
  const fd = openSync(directory.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    requireLaunchd(owned(fstatSync(fd), directory, volume));
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function readBounded(fd: number, length: number) {
  const bytes = Buffer.alloc(length + 1);
  let size = 0;
  while (size < bytes.length) {
    const count = readSync(fd, bytes, size, bytes.length - size, size);
    if (!count) break;
    size += count;
  }
  return bytes.subarray(0, size);
}

export function checkedLaunchJob(directory: LaunchDirectory, job: LaunchJob, volume?: InstalledVolume) {
  checkedDirectory(directory, volume);
  requireLaunchd(labels.has(job.label));
  const path = join(directory.path, job.label + '.plist');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    requireLaunchd(info.isFile() && info.nlink === 1 && owned(info, job, volume) &&
      info.size > 0 && info.size <= maxPlistBytes);
    const bytes = readBounded(fd, info.size);
    const named = lstatSync(path);
    requireLaunchd(bytes.length === info.size && digest(bytes) === job.sha256 &&
      named.isFile() && owned(named, job, volume) && named.nlink === 1 && named.size === info.size &&
      named.mtimeMs === info.mtimeMs && named.ctimeMs === info.ctimeMs);
    return path;
  } finally { closeSync(fd); }
}

export function createSystemLaunchdJobs(target: LaunchdTarget, guard: () => void, errorCode: string, volume?: InstalledVolume) {
  const jobs = new Map(target.jobs.map(job => [job.label, job]));
  function requireJob(condition: unknown): asserts condition {
    if (!condition) throw new Error(errorCode);
  }
  function launchctl(action: 'print' | 'bootout' | 'bootstrap', label: string) {
    guard();
    requireJob(process.platform === 'darwin' && process.getuid?.() === 0 && process.geteuid?.() === 0 &&
      target.launchDaemons.path === systemLaunchDaemons);
    const job = jobs.get(label);
    requireJob(job && labels.has(label));
    const args = action === 'bootstrap' ? ['system', checkedLaunchJob(target.launchDaemons, job, volume)]
      : [`system/${label}`];
    const output = spawnSync('/bin/launchctl', [action, ...args], {
      encoding: 'utf8', env: { LC_ALL: 'C' }, timeout: action === 'bootout' ? 65_000 : 15_000, maxBuffer: 64 * 1024,
    });
    requireJob(!output.error && output.signal === null && output.status !== null);
    return output;
  }
  function inspect(label: string): { loaded: boolean; pid?: number } | undefined {
    const observed = launchctl('print', label);
    if (observed.status === 113 && observed.stderr ===
      `Bad request.\nCould not find service "${label}" in domain for system\n`) return;
    const lines = observed.stdout.split('\n');
    requireJob(observed.status === 0 && lines[0] === `system/${label} = {` &&
      lines.includes(`\tpath = ${systemLaunchDaemons}/${label}.plist`) && lines.includes('\ttype = LaunchDaemon'));
    const pid = lines.find(line => /^\tpid = [1-9]\d{0,9}$/.test(line));
    return { loaded: true, ...(pid && lines.includes('\tstate = running') ? { pid: Number(pid.slice('\tpid = '.length)) } : {}) };
  }
  return {
    inspect,
    load(label: string) { requireJob(launchctl('bootstrap', label).status === 0 && inspect(label)?.loaded); },
    unload(label: string) { requireJob(launchctl('bootout', label).status === 0 && !inspect(label)); },
  };
}

type GuardedOperation = (guard: () => void) => Promise<void>;

export async function withStoppedLaunchdJobs(
  jobs: ReturnType<typeof createSystemLaunchdJobs>, order: readonly string[], ports: {
    withCurrent(use: GuardedOperation): Promise<void>;
    withWriterFences(use: (guard: () => void, retireSession?: RetirePriorBootServiceSession) => Promise<void>): Promise<void>;
    checkClaim(): Promise<void>;
    finish: GuardedOperation;
  }, errorCode: string,
) {
  const roles = order.filter(label => !isLaunchdSupervisor(label));
  const supervisors = order.filter(isLaunchdSupervisor);
  async function unload(labels: readonly string[], guard: () => void) {
    for (const label of labels) {
      await ports.checkClaim();
      guard();
      if (jobs.inspect(label)?.loaded) jobs.unload(label);
    }
  }
  function requireUnloaded(labels: readonly string[]) {
    if (labels.some(label => jobs.inspect(label)?.loaded)) throw new Error(errorCode);
  }
  await ports.withCurrent(async guard => {
    await ports.checkClaim();
    guard();
    for (const label of order) jobs.inspect(label);
    await unload(roles, guard);
  });
  const deadline = performance.now() + writerStopTimeoutMs;
  for (;;) {
    let writersHeld = false;
    try {
      await ports.withWriterFences(async (checkWriters, retireSession) => {
        writersHeld = true;
        await ports.withCurrent(async checkGeneration => {
          const guard = () => { checkWriters(); checkGeneration(); };
          await ports.checkClaim();
          guard();
          requireUnloaded(roles);
          await unload(supervisors, guard);
          await ports.checkClaim();
          guard();
          requireUnloaded(order);
          retireSession?.(() => { guard(); requireUnloaded(order); });
          guard();
          await ports.finish(guard);
          guard();
        });
      });
      return;
    } catch (error) {
      if (writersHeld || !(error instanceof Error) || !writerContention.has(error.message) || performance.now() >= deadline) throw error;
      await delay(250);
    }
  }
}

type EvidenceCommand = 'start' | 'stop' | 'uninstall';
const evidenceVersions = { start: 'launchd-start-v1', stop: 'launchd-stop-v1', uninstall: 'uninstall-removal-v1' };
export const launchdEvidenceId = (command: EvidenceCommand, operationId: string) => `${command}-${digest(operationId)}`;

export function createLaunchdLifecycleEvidence(root: LaunchDirectory, command: EvidenceCommand, volume?: LifecycleRegistration['volume']) {
  const registration = { root, volume };
  const binding = bindRegistration(() => registration);
  const directory = binding.value.root;
  const history = bindLifecycleHistoryRoot(directory, binding.value.volume);
  const version = evidenceVersions[command];
  function openDirectory() {
    binding.validate();
    history.validate();
    const fd = openSync(directory.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const info = fstatSync(fd, { bigint: true });
      history.checkDirectory(info);
      requireLaunchd((info.mode & 0o077n) === 0n);
      return fd;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }
  function fact(subject: LifecycleEvidenceSubject, id: string) {
    const { plan, root: registeredRoot, operationId, evidenceVersion } = subject.binding;
    requireLaunchd(plan.command === command && evidenceVersion === version &&
      canonical(directory) === canonical(registeredRoot) && id === launchdEvidenceId(command, operationId));
    return { path: join(directory.path, id + '.json'), expected: Buffer.from(canonical({ subject, id })) };
  }
  return {
    async record(subject: LifecycleEvidenceSubject, id: string) {
      const { path, expected } = fact(subject, id);
      const dir = openDirectory();
      try {
        const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try {
          writeFileSync(fd, expected);
          fsyncSync(fd);
        } finally { closeSync(fd); }
        fsyncSync(dir);
      } finally { closeSync(dir); }
    },
    evidence: { version, async observe(subject: LifecycleEvidenceSubject, id: string) {
      const { path, expected } = fact(subject, id);
      const dir = openDirectory();
      try {
        const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
        try {
          const before = fstatSync(fd);
          requireLaunchd(before.isFile() && before.nlink === 1 && before.uid === process.geteuid?.() &&
            (before.mode & 0o7777) === 0o600 && before.size === expected.length);
          const bytes = readBounded(fd, expected.length);
          const after = lstatSync(path);
          requireLaunchd(expected.equals(bytes) && after.isFile() && after.dev === before.dev &&
            after.ino === before.ino && after.ctimeMs === before.ctimeMs);
          history.validate();
          return { evidenceId: id, claimSha256: subject.claimSha256, evidenceSha256: digest(bytes) };
        } finally { closeSync(fd); }
      } finally { closeSync(dir); }
    } } satisfies LifecycleRegistration['evidence'],
  };
}
