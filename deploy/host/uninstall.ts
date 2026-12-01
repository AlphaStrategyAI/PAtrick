import { closeSync, fsyncSync, unlinkSync } from 'node:fs';
import { bindRegistration, projectIdentity, sameIdentity, type HostIdentity } from '../lib/doctor.mjs';
import type { ExclusiveRuntimeStaging } from '../lib/emitted-release.mjs';
import { canonical, digest } from '../../packages/host/src/recovery/files.js';
import {
  bindLifecycleHistoryRoot, createLifecycleJournal, createLifecycleJournalReader, installedLifecycleVolume, type LifecycleEvidenceSubject,
  type LifecycleRegistration, type LifecycleRequest,
} from '../runtime/lifecycle-journal.js';
import { withConfirmedGeneration, withStoppedGenerationWriters, type GenerationEnrollment } from '../runtime/lifecycle-generation.js';
import { bindInstalledVolume, type InstalledVolume } from '../lib/installed-volume.mjs';
import {
  checkedLaunchJob, createLaunchdLifecycleEvidence, createSystemLaunchdJobs, launchdEvidenceId, launchdStopOrder,
  openLaunchDirectory, validLaunchJobs, withStoppedLaunchdJobs, type LaunchdTarget,
} from './launchd.js';

export type UninstallEnrollment = LaunchdTarget & {
  operationId: string;
  journal: LifecycleRegistration;
  signer?: Parameters<typeof createLifecycleJournal>[1];
  controller?: {
    withStoppedWriters(use: (guard?: () => void) => Promise<void>, checkEnrollment: () => Promise<void>,
      subject: LifecycleEvidenceSubject): Promise<void>;
    absent(label: string): Promise<boolean>;
    recordRemoved(subject: LifecycleEvidenceSubject, evidenceId: string): Promise<void>;
  };
};

function requireUninstall(condition: unknown): asserts condition {
  if (!condition) throw new Error('UNINSTALL_ADMISSION_FAILED');
}

type UninstallController = NonNullable<UninstallEnrollment['controller']>;

export function createUninstallRemovalEvidence(root: LifecycleRegistration['root'], volume?: LifecycleRegistration['volume']) {
  const { record, evidence } = createLaunchdLifecycleEvidence(root, 'uninstall', volume);
  return { recordRemoved: record, evidence };
}

export function createDarwinUninstallEnrollment(
  enrollment: Omit<UninstallEnrollment, 'controller' | 'journal'> & { journal: Omit<LifecycleRegistration, 'evidence'> },
  generation: GenerationEnrollment, owner?: ExclusiveRuntimeStaging,
): UninstallEnrollment {
  const volume = enrollment.journal.volume ?? installedLifecycleVolume(generation, enrollment.journal.root.path);
  const removal = createUninstallRemovalEvidence(enrollment.journal.root, volume);
  return {
    ...enrollment, journal: { ...enrollment.journal, ...(volume && { volume }), evidence: removal.evidence },
    controller: createDarwinUninstallController(enrollment, generation, owner, removal.recordRemoved),
  };
}

export function createDarwinUninstallController(
  registration: LaunchdTarget,
  generation: GenerationEnrollment, owner: ExclusiveRuntimeStaging | undefined,
  recordRemoved: UninstallController['recordRemoved'],
): UninstallController {
  const configuration = { registration, generation };
  const binding = bindRegistration(() => configuration);
  const enrolled = binding.value.registration;
  const installed = binding.value.generation;
  const registered = new Set(enrolled.jobs.map(job => job.label));
  requireUninstall(installed.serviceRole?.controllerOwned === true && installed.hubRole &&
    ['com.patrick.service', 'com.patrick.autoloop-hub', 'com.patrick.autoloop-worker',
      'com.patrick.service-supervisor', 'com.patrick.autoloop-hub-supervisor'].every(label => registered.has(label)) &&
    validLaunchJobs(enrolled.jobs));
  const selected = launchdStopOrder.filter(label => registered.has(label));
  const volume = bindInstalledVolume(installed.root, installed.rootNode, installed.volume, process.geteuid!());
  const jobs = createSystemLaunchdJobs(enrolled, binding.validate, 'UNINSTALL_ADMISSION_FAILED', volume);
  function stopped(label: string) {
    return !jobs.inspect(label)?.loaded;
  }
  return {
    async withStoppedWriters(use, checkEnrollment, subject) {
      binding.validate();
      const { identity, plan } = subject.binding;
      requireUninstall(plan.command === 'uninstall' && plan.targetId === installed.installationId &&
        identity.installationId === installed.installationId && sameIdentity(identity, installed.identity) &&
        typeof plan.expectedGeneration === 'string' &&
        plan.planSha256 === uninstallPlanSha256(identity, plan.expectedGeneration, enrolled.launchDaemons, enrolled.jobs));
      let selectionSha256: string | undefined;
      await withStoppedLaunchdJobs(jobs, selected, {
        withCurrent: perform => withConfirmedGeneration(installed, owner, async (current, _deployment, checkGeneration) => {
          requireUninstall(current.order.generation.id === plan.expectedGeneration &&
            (selectionSha256 === undefined || selectionSha256 === current.sha256));
          selectionSha256 = current.sha256;
          await perform(() => { binding.validate(); checkGeneration(); });
        }),
        withWriterFences: perform => withStoppedGenerationWriters(installed, perform, owner),
        checkClaim: checkEnrollment,
        finish: use,
      }, 'UNINSTALL_ADMISSION_FAILED');
    },
    async absent(label) { return stopped(label); },
    recordRemoved,
  };
}

export function uninstallPlanSha256(
  identity: LifecycleRegistration['identity'], generation: string,
  launchDaemons: LaunchdTarget['launchDaemons'], jobs: LaunchdTarget['jobs'],
) {
  return digest(canonical({
    protocol: 'patrick-uninstall-v1',
    identity: { ...projectIdentity(identity), installationId: identity.installationId, domains: [...identity.domains].sort() },
    generation, launchDaemons,
    jobs: [...jobs].sort((left, right) => left.label.localeCompare(right.label, 'en')),
  }));
}

function removeJobs(directory: LaunchdTarget['launchDaemons'], jobs: LaunchdTarget['jobs'], volume?: InstalledVolume) {
  const fd = openLaunchDirectory(directory, volume);
  try {
    for (const job of jobs) checkedLaunchJob(directory, job, volume);
    for (const job of jobs) unlinkSync(checkedLaunchJob(directory, job, volume));
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

export async function runUninstall(
  enrollment: UninstallEnrollment, identity: HostIdentity, operationId: string,
  action: 'preview' | 'execute' | 'readback', validate: () => void,
) {
  const { journal, launchDaemons, jobs, controller, signer } = enrollment;
  const plan = journal.plan;
  requireUninstall(enrollment.operationId === operationId && sameIdentity(identity, journal.identity) && plan.command === 'uninstall' &&
    plan.targetId === journal.identity.installationId && typeof plan.expectedGeneration === 'string' &&
    plan.nextGeneration === null && plan.releaseSha256 === null && validLaunchJobs(jobs) &&
    plan.planSha256 === uninstallPlanSha256(journal.identity, plan.expectedGeneration, launchDaemons, jobs));
  const request: LifecycleRequest = { operationId, command: 'uninstall', targetId: plan.targetId,
    expectedGeneration: plan.expectedGeneration, planSha256: plan.planSha256 };
  const current = () => { validate(); return journal; };
  const reader = createLifecycleJournalReader(current);
  const prior = await reader.read(request);
  validate();
  if (action === 'readback' || prior.status === 'completed') return prior;
  const evidenceId = launchdEvidenceId('uninstall', operationId);
  if (prior.status === 'running_or_uncertain') {
    if (action !== 'execute' || !signer) return prior;
    try {
      return await createLifecycleJournal(current, signer).reconcileCompleted(request, evidenceId);
    } catch {
      validate();
      return prior;
    }
  }

  const { volume } = bindLifecycleHistoryRoot(journal.root, journal.volume);
  function checkJobs() {
    for (const job of jobs) checkedLaunchJob(launchDaemons, job, volume);
  }
  if (action === 'preview') {
    checkJobs();
    return { status: 'preview' as const, labels: jobs.map(job => job.label) };
  }
  if (!controller || !signer) return { status: 'unavailable' as const };

  const operations = createLifecycleJournal(current, signer);
  try {
    checkJobs();
    await operations.reserve(request);
    validate();
    const claim = await operations.claim(request);
    if (claim.status !== 'claimed') return claim;
    let invoked = false;
    let recorded = false;
    let active = true;
    const checkEnrollment = async () => {
      await operations.readOwnedClaim(claim.token);
      validate();
      checkJobs();
    };
    try {
      await controller.withStoppedWriters(async guard => {
        requireUninstall(active && !invoked);
        invoked = true;
        await operations.readOwnedClaim(claim.token);
        validate();
        for (const job of jobs) requireUninstall(await controller.absent(job.label) === true);
        await operations.readOwnedClaim(claim.token);
        validate();
        requireUninstall(active);
        guard?.();
        removeJobs(launchDaemons, jobs, volume);
        await controller.recordRemoved(claim.subject, evidenceId);
        validate();
        guard?.();
        recorded = true;
      }, checkEnrollment, claim.subject);
    } finally { active = false; }
    requireUninstall(recorded);
    validate();
    return await operations.markCompleted(claim.token, evidenceId);
  } catch (error) {
    const observed = await reader.read(request);
    if (observed.status === 'running_or_uncertain' || observed.status === 'completed') return observed;
    throw error;
  }
}
