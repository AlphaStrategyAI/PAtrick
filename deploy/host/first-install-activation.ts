import { createPublicKey, verify } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { bindRegistration, projectIdentity } from '../lib/doctor.mjs';
import { canonicalize, sha256 } from '../lib/release.mjs';
import { admitFirstInstallRoleRegistration, prepareFirstInstallGeneration, registerFirstInstallRoleJobs,
  type FirstInstallRoleRegistration } from '../runtime/install-preview.js';
import {
  createGenerationStore, type GenerationNode, type GenerationRecordSigner, type SignedGenerationOrder,
} from '../runtime/lifecycle-generation.js';
import { bindLifecycleHistoryRoot, installedLifecycleVolume, type LifecycleRegistration } from '../runtime/lifecycle-journal.js';
import { createDarwinRoleLifecycleEnrollment, roleLifecyclePlanSha256, runRoleLifecycle, type RoleLifecycleEnrollment } from './role-lifecycle.js';

export type FirstInstallActivationRegistration = Readonly<{
  roles: FirstInstallRoleRegistration;
  selection: Readonly<{ authorization: SignedGenerationOrder; signer: GenerationRecordSigner }>;
  start: Readonly<Pick<LifecycleRegistration, 'root' | 'authority'> & {
    operationId: string;
    rootNode?: GenerationNode;
    signer: NonNullable<RoleLifecycleEnrollment['signer']>;
    readReady: NonNullable<Parameters<typeof createDarwinRoleLifecycleEnrollment>[3]>;
  }>;
}>;

function requireActivation(condition: unknown): asserts condition {
  if (!condition) throw new Error('FIRST_INSTALL_ACTIVATION_FAILED');
}

export async function activateDarwinFirstInstall(registration: FirstInstallActivationRegistration) {
  const binding = bindRegistration(() => registration);
  const { roles, selection, start } = binding.value;
  const { install, operation, operationId, generation, selectionSha256 } = roles;
  const generationId = install.firstGenerationId;
  const { order, signature } = selection.authorization;
  requireActivation(generationId && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(start.operationId) &&
    order.operationId !== operationId && start.operationId !== operationId && start.operationId !== order.operationId &&
    typeof start.signer?.sign === 'function' && typeof start.authority?.verify === 'function' && typeof start.readReady === 'function');
  admitFirstInstallRoleRegistration(roles);
  requireActivation(start.root.path !== join(generation.root, 'history'));
  requireActivation(Boolean(start.rootNode) === Boolean(generation.volume));
  const volume = installedLifecycleVolume(generation, start.root.path, start.rootNode);
  const startHistory = bindLifecycleHistoryRoot(start.root, volume);
  function validate() {
    binding.validate();
    startHistory.validate();
    requireActivation((lstatSync(start.root.path).mode & 0o077) === 0);
  }
  validate();
  const store = createGenerationStore(generation, undefined, selection.signer, validate);
  const expectedOrder = store.order(order.operationId, null, generationId);
  const orderBytes = Buffer.from(canonicalize(expectedOrder));
  const decoded = Buffer.from(signature, 'base64');
  const publicKey = createPublicKey(generation.publicKey);
  requireActivation(orderBytes.equals(Buffer.from(canonicalize(order))) && sha256(orderBytes) === selectionSha256 &&
    publicKey.asymmetricKeyType === 'ed25519' && decoded.length === 64 && decoded.toString('base64') === signature &&
    verify(null, orderBytes, publicKey, decoded));

  let observed = await store.observe(order.operationId);
  validate();
  requireActivation(!observed.pending);
  if (!observed.current) {
    const prepared = await prepareFirstInstallGeneration(() => install, install.releaseId, operationId, operation, validate);
    validate();
    requireActivation(canonicalize(prepared) === canonicalize(expectedOrder.generation));
    observed = await store.select(canonicalize({ order: expectedOrder, signature }));
  }
  validate();
  requireActivation(!observed.pending && observed.current?.sha256 === selectionSha256);
  const target = await registerFirstInstallRoleJobs(roles, validate);
  validate();
  const identity = { ...projectIdentity(install.identity), installationId: install.installationId };
  const enrollment = createDarwinRoleLifecycleEnrollment({
    ...target, operationId: start.operationId, selectionSha256, signer: start.signer,
    journal: {
      root: start.root, authority: start.authority, identity, ...(volume && { volume }),
      plan: { command: 'start', targetId: identity.installationId, expectedGeneration: generationId, nextGeneration: null,
        releaseSha256: null, planSha256: roleLifecyclePlanSha256('start', identity, generationId, selectionSha256, target) },
    },
  }, generation, undefined, start.readReady);
  const startup = await runRoleLifecycle(enrollment, install.identity, 'start', start.operationId, 'execute', validate);
  return { generationId, selectionSha256, target, startup };
}
