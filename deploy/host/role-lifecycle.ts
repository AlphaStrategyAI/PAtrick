import { setTimeout as delay } from 'node:timers/promises';
import { bindRegistration, projectIdentity, sameIdentity, type HostIdentity } from '../lib/doctor.mjs';
import type { ExclusiveRuntimeStaging } from '../lib/emitted-release.mjs';
import type { InstalledVolume } from '../lib/installed-volume.mjs';
import { canonical, digest } from '../../packages/host/src/recovery/files.js';
import { withConfirmedGeneration, withStoppedGenerationWriters, type GenerationEnrollment } from '../runtime/lifecycle-generation.js';
import {
  bindLifecycleHistoryRoot, createLifecycleJournal, createLifecycleJournalReader, installedLifecycleVolume, type LifecycleEvidenceSubject,
  type LifecycleRegistration, type LifecycleRequest, type LifecycleStatus,
} from '../runtime/lifecycle-journal.js';
import {
  checkedLaunchJob, createLaunchdLifecycleEvidence, createSystemLaunchdJobs, isLaunchdSupervisor,
  launchdEvidenceId, launchdStopOrder, requiredLaunchdJobs, validLaunchJobs, withStoppedLaunchdJobs, type LaunchdTarget,
} from './launchd.js';

type RoleCommand = 'start' | 'stop';
type RoleReadiness = (selection: Readonly<{
  generationId: string; selectionSha256: string; pids: Readonly<Record<string, number>>;
}>, signal: AbortSignal) => Promise<boolean>;
type AcquireRoleClaim = () => Promise<{ subject: LifecycleEvidenceSubject; checkClaim(): Promise<void> } | undefined>;
type RoleController = {
  apply(subject: LifecycleEvidenceSubject, evidenceId: string, checkClaim: () => Promise<void>): Promise<void>;
} | {
  start(evidenceId: string, acquireClaim: AcquireRoleClaim): Promise<void>;
};
type RoleTarget = LaunchdTarget & { operationId: string; selectionSha256: string };
export type RoleLifecycleEnrollment = RoleTarget & {
  journal: LifecycleRegistration;
  signer?: Parameters<typeof createLifecycleJournal>[1];
  controller?: RoleController;
};

const readinessTimeoutMs = 60_000;
const pollMs = 250;

function requireRoles(condition: unknown): asserts condition {
  if (!condition) throw new Error('ROLE_LIFECYCLE_ADMISSION_FAILED');
}

export function roleLifecyclePlanSha256(command: RoleCommand, identity: LifecycleRegistration['identity'],
  generation: string, selectionSha256: string, { launchDaemons, jobs }: LaunchdTarget) {
  return digest(canonical({
    protocol: 'patrick-role-lifecycle-v1', command,
    identity: { ...projectIdentity(identity), installationId: identity.installationId, domains: [...identity.domains].sort() },
    generation, selectionSha256, launchDaemons,
    jobs: [...jobs].sort((left, right) => left.label.localeCompare(right.label, 'en')),
  }));
}

function requirePlan(target: RoleTarget, command: RoleCommand, { identity, plan }: Pick<LifecycleRegistration, 'identity' | 'plan'>) {
  requireRoles(plan.command === command && plan.targetId === identity.installationId &&
    typeof plan.expectedGeneration === 'string' && plan.nextGeneration === null && plan.releaseSha256 === null &&
    /^[a-f0-9]{64}$/.test(target.selectionSha256) && validLaunchJobs(target.jobs) &&
    requiredLaunchdJobs.every(label => target.jobs.some(job => job.label === label)) &&
    plan.planSha256 === roleLifecyclePlanSha256(command, identity, plan.expectedGeneration, target.selectionSha256, target));
  return plan.expectedGeneration;
}

function checkInventory(target: LaunchdTarget, volume?: InstalledVolume) {
  for (const job of target.jobs) checkedLaunchJob(target.launchDaemons, job, volume);
}

async function waitForReadiness<T>(poll: (signal: AbortSignal) => Promise<T | undefined>): Promise<T> {
  const controller = new AbortController();
  const { signal } = controller;
  const timeout = delay(readinessTimeoutMs, undefined, { signal }).then(() => {
    throw new Error('ROLE_LIFECYCLE_READINESS_TIMEOUT');
  });
  async function observe() {
    for (;;) {
      signal.throwIfAborted();
      const value = await poll(signal);
      signal.throwIfAborted();
      if (value !== undefined) return value;
      await delay(pollMs, undefined, { signal });
    }
  }
  try { return await Promise.race([observe(), timeout]); }
  finally { controller.abort(); }
}

export function createDarwinRoleLifecycleEnrollment(
  registration: Omit<RoleLifecycleEnrollment, 'journal' | 'controller'> & { journal: Omit<LifecycleRegistration, 'evidence'> },
  generation: GenerationEnrollment, owner?: ExclusiveRuntimeStaging, readReady?: RoleReadiness,
): RoleLifecycleEnrollment {
  const configuration = { registration, generation };
  const binding = bindRegistration(() => configuration);
  const target = binding.value.registration;
  const installed = binding.value.generation;
  const { command } = target.journal.plan;
  requireRoles(command === 'start' || command === 'stop');
  const expectedEvidenceId = launchdEvidenceId(command, target.operationId);
  const generationId = requirePlan(target, command, target.journal);
  requireRoles(installed.serviceRole?.controllerOwned === true && installed.hubRole &&
    target.journal.identity.installationId === installed.installationId &&
    sameIdentity(target.journal.identity, installed.identity));
  const volumeRegistration = target.journal.volume ?? installedLifecycleVolume(installed, target.journal.root.path);
  const { volume } = bindLifecycleHistoryRoot(target.journal.root, volumeRegistration);
  const evidence = createLaunchdLifecycleEvidence(target.journal.root, command, volumeRegistration);
  const jobs = createSystemLaunchdJobs(target, binding.validate, 'ROLE_LIFECYCLE_ADMISSION_FAILED', volume);
  const enrolledLabels = new Set(target.jobs.map(job => job.label));
  const stopOrder = launchdStopOrder.filter(label => enrolledLabels.has(label));

  function withCurrent<T>(use: (guard: () => void) => Promise<T>) {
    binding.validate();
    return withConfirmedGeneration(installed, owner, async (current, _deployment, guard) => {
      binding.validate();
      requireRoles(current.order.generation.id === generationId && current.sha256 === target.selectionSha256);
      return use(() => { binding.validate(); guard(); });
    });
  }
  function runningJobs() {
    const observed: Record<string, number> = {};
    for (const label of stopOrder) {
      const job = jobs.inspect(label);
      if (!job?.loaded) return;
      if (isLaunchdSupervisor(label)) continue;
      if (!job.pid) return;
      observed[label] = job.pid;
    }
    return observed;
  }
  function checkSubject(subject: LifecycleEvidenceSubject, evidenceId: string) {
    requireRoles(subject.binding.operationId === target.operationId && sameIdentity(subject.binding.identity, target.journal.identity) &&
      subject.binding.identity.installationId === installed.installationId &&
      canonical(subject.binding.plan) === canonical(target.journal.plan) &&
      evidenceId === expectedEvidenceId);
  }
  async function stop(subject: LifecycleEvidenceSubject, evidenceId: string, checkClaim: () => Promise<void>) {
    checkSubject(subject, evidenceId);
    await withStoppedLaunchdJobs(jobs, stopOrder, {
      withCurrent,
      withWriterFences: use => withStoppedGenerationWriters(installed, use, owner, target.selectionSha256),
      async checkClaim() { await checkClaim(); checkInventory(target, volume); },
      finish: () => evidence.record(subject, evidenceId),
    }, 'ROLE_LIFECYCLE_ADMISSION_FAILED');
  }
  async function start(evidenceId: string, acquireClaim: AcquireRoleClaim) {
    requireRoles(readReady);
    const order = [...stopOrder].reverse();
    const claim = await withCurrent(async guard => {
      guard();
      checkInventory(target, volume);
      for (const label of order) jobs.inspect(label);
      guard();
      const owned = await acquireClaim();
      if (!owned) return;
      checkSubject(owned.subject, evidenceId);
      for (const label of order) {
        await owned.checkClaim();
        guard();
        const observed = jobs.inspect(label);
        checkedLaunchJob(target.launchDaemons, target.jobs.find(job => job.label === label)!, volume);
        if (!observed?.loaded) {
          guard();
          jobs.load(label);
        }
      }
      return owned;
    });
    if (!claim) return;
    const pids = await waitForReadiness(async signal => {
      binding.validate();
      const observed = runningJobs();
      if (observed && await readReady(Object.freeze({
        generationId, selectionSha256: target.selectionSha256, pids: Object.freeze(observed),
      }), signal) === true) return observed;
    });
    await withCurrent(async guard => {
      await claim.checkClaim();
      guard();
      checkInventory(target, volume);
      const current = runningJobs();
      requireRoles(current && canonical(current) === canonical(pids));
      await evidence.record(claim.subject, evidenceId);
    });
  }
  const controller: RoleController | undefined = command === 'stop' ? { apply: stop } : readReady ? { start } : undefined;
  return { ...registration, journal: { ...registration.journal, ...(volumeRegistration && { volume: volumeRegistration }),
    evidence: evidence.evidence }, controller };
}

export async function runRoleLifecycle(enrollment: RoleLifecycleEnrollment, identity: HostIdentity,
  command: RoleCommand, operationId: string, action: 'preview' | 'execute' | 'readback', validate: () => void) {
  const { journal, controller, signer } = enrollment;
  requireRoles(enrollment.operationId === operationId && sameIdentity(identity, journal.identity));
  const expectedGeneration = requirePlan(enrollment, command, journal);
  const { targetId, planSha256 } = journal.plan;
  const request: LifecycleRequest = { operationId, command, targetId, planSha256, expectedGeneration };
  const current = () => { validate(); return journal; };
  const reader = createLifecycleJournalReader(current);
  const prior = await reader.read(request);
  validate();
  if (action === 'readback' || prior.status === 'completed') return prior;
  const evidenceId = launchdEvidenceId(command, operationId);
  if (prior.status === 'running_or_uncertain') {
    if (action !== 'execute' || !signer) return prior;
    try { return await createLifecycleJournal(current, signer).reconcileCompleted(request, evidenceId); }
    catch { return prior; }
  }
  checkInventory(enrollment, bindLifecycleHistoryRoot(journal.root, journal.volume).volume);
  if (action === 'preview') return { status: 'preview' as const, labels: enrollment.jobs.map(job => job.label), generationId: expectedGeneration };
  if (!controller || !signer) return { status: 'unavailable' as const };

  const operations = createLifecycleJournal(current, signer);
  let claimed = false;
  let finish = () => reader.read(request);
  const acquireClaim: AcquireRoleClaim = async () => {
    requireRoles(!claimed);
    const claim = await operations.claim(request);
    if (claim.status !== 'claimed') return;
    claimed = true;
    finish = () => operations.markCompleted(claim.token, evidenceId);
    const checkClaim = async () => { await operations.readOwnedClaim(claim.token); validate(); };
    await checkClaim();
    return { subject: claim.subject, checkClaim };
  };
  try {
    await operations.reserve(request);
    if ('start' in controller) await controller.start(evidenceId, acquireClaim);
    else {
      const claim = await acquireClaim();
      if (claim) await controller.apply(claim.subject, evidenceId, claim.checkClaim);
    }
    validate();
    return await finish();
  } catch (error) {
    try {
      const observed = await reader.read(request);
      if (observed.status === 'running_or_uncertain' || observed.status === 'completed') return observed;
      if (!claimed && command === 'start' && observed.status === 'reserved' &&
        error instanceof Error && error.message === 'INSTALLED_ROOT_OWNER_BUSY') return observed;
    } catch (readError) {
      if (!claimed) throw readError;
    }
    if (claimed) return { status: 'running_or_uncertain' } satisfies LifecycleStatus;
    throw error;
  }
}
